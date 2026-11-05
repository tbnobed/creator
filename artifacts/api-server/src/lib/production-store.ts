import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db, pool, productionProjectsTable, type ProductionProjectRow } from "@workspace/db";
import { emptyProduction, numberIn, text, validateScenes, type ProductionState } from "./production-types";
import { openingInputs } from "./production-openings";

export class ProductionConflict extends Error {}
export function stateOf(row: ProductionProjectRow): ProductionState { return row.state as unknown as ProductionState; }
export function presentProduction(row: ProductionProjectRow) {
  const state=structuredClone(stateOf(row));
  for(const scene of state.story.scenes) if(scene.opening) {
    let stale=false;
    try {
      const inputs=openingInputs(state,scene);
      scene.opening.reviewKey=inputs.approvalKey;
      stale=scene.opening.approvedInputsKey
        ? scene.opening.approvedInputsKey!==inputs.approvalKey
        : scene.opening.sourceKey!==inputs.sourceKey;
    } catch {stale=true;}
    if(stale){scene.opening.approvedAssetId=undefined;scene.opening.status="STALE";}
  }
  for(const scene of state.story.scenes) for(const candidate of scene.openingHistory??[]) {
    try {
      const inputs=openingInputs(state,scene);
      candidate.reviewKey=inputs.approvalKey;
      if(candidate.sourceKey!==inputs.sourceKey && ["READY","STALE"].includes(candidate.status))candidate.status="STALE";
    }
    catch { candidate.status="STALE"; }
  }
  return { id: row.id, title: row.title, revision: row.revision, state, renderProjectId: row.renderProjectId, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() };
}
export async function ownedProduction(id: string, tenantId: string) {
  const [row] = await db.select().from(productionProjectsTable).where(and(eq(productionProjectsTable.id, id), eq(productionProjectsTable.tenantId, tenantId)));
  return row;
}
export async function productionLock<T>(id: string, work: () => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    const lock = await client.query("SELECT pg_try_advisory_lock(hashtext($1)) AS locked", [`production:${id}`]);
    if (!lock.rows[0]?.locked) throw new ProductionConflict("This project is being updated. Please retry in a moment.");
    try { return await work(); }
    finally { await client.query("SELECT pg_advisory_unlock(hashtext($1))", [`production:${id}`]); }
  } finally { client.release(); }
}
export async function saveProduction(row: ProductionProjectRow, state: ProductionState, extra: { title?: string; renderProjectId?: string | null } = {}) {
  const [saved] = await db.update(productionProjectsTable).set({
    ...extra,
    // Cancellation is an out-of-band control message: preserve it atomically
    // even when the inference worker saves an older in-memory snapshot.
    state: sql`(${JSON.stringify(state)}::jsonb - 'storyCancelTaskId') || jsonb_build_object('storyCancelTaskId', coalesce(${productionProjectsTable.state}->'storyCancelTaskId', 'null'::jsonb))`,
    revision: sql`${productionProjectsTable.revision} + 1`, updatedAt: new Date(),
  }).where(and(eq(productionProjectsTable.id, row.id), eq(productionProjectsTable.revision, row.revision))).returning();
  if (!saved) throw new ProductionConflict("This project changed in another tab. Reload it before saving.");
  return saved;
}
export function applyProductionPatch(state: ProductionState, patch: Record<string, unknown>): ProductionState {
  const next = structuredClone(state);
  if (patch.step !== undefined) next.step = numberIn(patch.step, "Step", 0, 5);
  if (patch.story && typeof patch.story === "object") {
    const story = patch.story as Record<string, unknown>;
    const busy = state.tasks.some(t => t.type === "story" && ["QUEUED", "RUNNING"].includes(t.status));
    if (busy && ["summary", "script", "targetMinutes", "sourceMode"].some(key => story[key] !== undefined && story[key] !== (state.story as unknown as Record<string, unknown>)[key])) throw new ProductionConflict("Cancel writing before changing its source or duration.");
    if (story.summary !== undefined) next.story.summary = text(story.summary, "Summary", 20000, false);
    if (story.script !== undefined) next.story.script = text(story.script, "Script", 100000, false);
    if (story.targetMinutes !== undefined) {
      const minutes = story.targetMinutes;
      if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes < 2 / 60 || minutes > 90)
        throw new Error("Duration must be from 2 seconds to 90 minutes.");
      next.story.targetMinutes = Math.round(minutes * 60) / 60;
    }
    if (story.sourceMode !== undefined) {
      if (!["summary", "script"].includes(String(story.sourceMode))) throw new Error("Choose Summary or Script.");
      next.story.sourceMode = story.sourceMode as "summary" | "script";
    }
    if (Array.isArray(story.scenes) && story.scenes.length && !busy) {
      const scenes = validateScenes(story.scenes);
      // Keep drafted shot plans only if the producer has not changed that scene.
      next.story.scenes = scenes.map((scene, i) => {
        const prior = state.story.scenes[i];
        return prior && prior.action === scene.action && prior.dialogue === scene.dialogue && prior.location === scene.location && prior.timeOfDay === scene.timeOfDay ? { ...scene, shots: prior.shots, opening: prior.opening, openingHistory: prior.openingHistory } : { ...scene, openingHistory: prior?.openingHistory };
      });
      if (next.settings.sceneReferences) {
        for (const key of Object.keys(next.settings.sceneReferences)) {
          const scene = next.story.scenes.find(s => String(s.sceneNumber) === key), prior = state.story.scenes.find(s => String(s.sceneNumber) === key);
          if (!scene) delete next.settings.sceneReferences[key];
          else if (prior && (scene.location !== prior.location || scene.timeOfDay !== prior.timeOfDay)) next.settings.sceneReferences[key] = null;
        }
      }
    }
  }
  if (patch.settings && typeof patch.settings === "object") {
    const settings = patch.settings as Record<string, unknown>;
    if (settings.storyModel !== undefined) next.settings.storyModel = text(settings.storyModel, "Story model", 100);
    if (settings.videoModel !== undefined) next.settings.videoModel = text(settings.videoModel, "Video model", 100, false);
    if (settings.videoProvider !== undefined) {
      if (!["COMFYUI", "FAL"].includes(String(settings.videoProvider))) throw new Error("Unsupported video provider.");
      next.settings.videoProvider = settings.videoProvider as "COMFYUI" | "FAL";
    }
    // Spending permission can only be granted by the explicit create action.
    if (next.settings.videoProvider !== state.settings.videoProvider || next.settings.videoModel !== state.settings.videoModel) delete next.settings.videoConfirmed;
    if (settings.imageModels && typeof settings.imageModels === "object") {
      next.settings.imageModels = { ...next.settings.imageModels, ...Object.fromEntries(
        Object.entries(settings.imageModels).filter(([key]) => ["characters", "referenceSheet", "wardrobe", "places", "variants"].includes(key))
          .map(([key, value]) => [key, text(value, "Image model", 100)]),
      ) };
    }
    if (settings.generationMode !== undefined) next.settings.generationMode = text(settings.generationMode, "Workflow", 100, false);
    if (settings.sceneReferences !== undefined) {
      if (!settings.sceneReferences || typeof settings.sceneReferences !== "object" || Array.isArray(settings.sceneReferences)) throw new Error("Choose scenery for each scene.");
      const assignments = { ...next.settings.sceneReferences };
      for (const [sceneNumber, raw] of Object.entries(settings.sceneReferences)) {
        if (!/^[1-9]\d{0,2}$/.test(sceneNumber) || !next.story.scenes.some(s => String(s.sceneNumber) === sceneNumber)) throw new Error("Choose an existing scene for scenery assignment.");
        if (raw === null) { assignments[sceneNumber] = null; continue; }
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid scenery assignment.");
        const ref = raw as Record<string, unknown>, placeId = text(ref.placeId, "Place ID", 100);
        const place = next.places.find(p => p.id === placeId);
        if (!place) throw new Error("Choose a place from this production.");
        const variantId = ref.variantId === undefined ? undefined : text(ref.variantId, "Variant ID", 100);
        if (variantId && !place.variants.some(v => v.id === variantId)) throw new Error("Choose a variant belonging to the selected place.");
        assignments[sceneNumber] = { placeId, ...(variantId ? { variantId } : {}) };
      }
      next.settings.sceneReferences = assignments;
    }
    for (const key of ["width", "height"] as const) if (settings[key] !== undefined) next.settings[key] = numberIn(settings[key], key, 64, 4096);
    if (settings.shotDurationSeconds !== undefined) next.settings.shotDurationSeconds = numberIn(settings.shotDurationSeconds, "Shot duration", 2, 30);
    if (settings.fps !== undefined) {
      if (![24, 25, 30].includes(Number(settings.fps))) throw new Error("Unsupported frame rate.");
      next.settings.fps = Number(settings.fps) as 24 | 25 | 30;
    }
    if (settings.qualityPreset !== undefined) {
      if (!["DRAFT", "STANDARD", "HIGH"].includes(String(settings.qualityPreset))) throw new Error("Unsupported quality preset.");
      next.settings.qualityPreset = settings.qualityPreset as "DRAFT" | "STANDARD" | "HIGH";
    }
  }
  return next;
}
export async function createProduction(tenantId: string, userId: string, title: unknown, patch: Record<string, unknown>) {
  const state = applyProductionPatch(emptyProduction(), patch);
  const [row] = await db.insert(productionProjectsTable).values({
    id: randomUUID(), tenantId, createdByUserId: userId, title: text(title, "Title", 180), state: state as unknown as Record<string, unknown>,
  }).returning();
  return row;
}
