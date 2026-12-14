import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db, imageStudioAssetsTable, longFormShotsTable, type LongFormShot, type ProductionProjectRow } from "@workspace/db";
import { createImageJob, getImageJob } from "./image-studio-service";
import { getImageModel } from "./image-studio-models";
import { productionAppearance } from "./production-appearance";
import { resolveProductionCast } from "./production-cast";
import type { ProductionCharacter, ProductionScene, ProductionState } from "./production-types";

const KEYFRAME_MODEL = "local-flux2-klein-4b";
const MAX_REFERENCES = 4;

/** The start frame is still being built; dispatch should retry later, not fail the shot. */
export class ProductionStartFramePending extends Error {}

function uuidFromHash(hex: string): string {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Characters named in this shot; falls back to the scene cast for unnamed group shots. */
export function keyframeCast(state: ProductionState, scene: ProductionScene, shot: Pick<LongFormShot, "prompt" | "dialogue">): ProductionCharacter[] {
  const sceneCast = resolveProductionCast(state, scene);
  const named = resolveProductionCast(state, {
    ...scene, characters: [], action: shot.prompt, dialogue: shot.dialogue, shots: [],
  }, sceneCast.map(c => c.id));
  return named.length ? named : sceneCast;
}

export function keyframeInputs(state: ProductionState, scene: ProductionScene, shot: Pick<LongFormShot, "prompt" | "dialogue" | "retryCount">, sceneImageAssetId: string) {
  const cast = keyframeCast(state, scene, shot);
  if (1 + cast.length > MAX_REFERENCES) {
    throw new Error(`Scene ${scene.sceneNumber}: this cut names ${cast.length} characters, but a start keyframe supports at most ${MAX_REFERENCES - 1} character references with the scene image. Split the shot or name fewer characters; no references were dropped.`);
  }
  const ids = [sceneImageAssetId, ...cast.map(c => productionAppearance(state, c, scene.sceneNumber).assetId)];
  const castInstruction = cast.length
    ? `${cast.map((c, i) => `Image ${i + 2} is ${c.name}'s approved identity reference; preserve its exact face, body, markings, proportions, materials and clothes.`).join(" ")} Each character appears once.`
    : "";
  const prompt = `One sharp, clean film frame in the location shown in image 1, the approved scene image. Match image 1's environment, lighting, exposure, white balance and colour palette exactly. Recompose the camera framing for this shot. ${castInstruction} Shot: ${shot.prompt}. ${cast.map(c => productionAppearance(state, c, scene.sceneNumber).description).join(" ")}`.replace(/\s+/g, " ").trim();
  const sourceKey = createHash("sha256").update(JSON.stringify({
    ids, prompt, retry: shot.retryCount, width: state.settings.width, height: state.settings.height,
  })).digest("hex");
  return { ids, prompt, sourceKey };
}

/**
 * Builds (or reuses) a fresh start keyframe for a "cut" shot from the approved
 * scene image, character references and the shot's visual description.
 * Returns the keyframe's image-studio storage key once complete.
 */
export async function cutKeyframeStorageKey(
  row: ProductionProjectRow, state: ProductionState, scene: ProductionScene, shot: LongFormShot, sceneImageAssetId: string,
): Promise<{ storageKey: string; mimeType: string }> {
  const inputs = keyframeInputs(state, scene, shot, sceneImageAssetId);
  const existing = shot.continuity?.keyframe;
  if (existing?.sourceKey === inputs.sourceKey) {
    if (existing.storageKey) return { storageKey: existing.storageKey, mimeType: existing.mimeType ?? "image/png" };
    const job = await getImageJob(row.tenantId, existing.jobId);
    if (!job) throw new Error("The start keyframe job for this cut could not be found. Re-render the shot.");
    if (["FAILED", "CANCELLED"].includes(job.status)) {
      throw new Error(`The start keyframe for this cut failed: ${job.errorMessage || "image generation failed"}. Re-render the shot to build a new keyframe.`);
    }
    if (job.status !== "COMPLETED") throw new ProductionStartFramePending("Building the start keyframe for this cut.");
    const assetId = job.assets[0]?.id;
    if (!assetId) throw new Error("The start keyframe job completed without an image. Re-render the shot.");
    const [asset] = await db.select().from(imageStudioAssetsTable).where(and(
      eq(imageStudioAssetsTable.id, assetId), eq(imageStudioAssetsTable.tenantId, row.tenantId),
    ));
    if (!asset) throw new Error("The start keyframe image was removed. Re-render the shot.");
    await db.update(longFormShotsTable).set({
      continuity: { ...shot.continuity, keyframe: { ...existing, assetId, storageKey: asset.storageKey, mimeType: asset.mimeType } },
    }).where(eq(longFormShotsTable.id, shot.id));
    return { storageKey: asset.storageKey, mimeType: asset.mimeType };
  }
  const model = getImageModel(KEYFRAME_MODEL);
  const seedSource = parseInt(inputs.sourceKey.slice(0, 8), 16) % 2147483647;
  const job = await createImageJob({
    tenantId: row.tenantId, userId: row.createdByUserId,
    referenceMode: "native-reference-edit",
    request: {
      modelId: KEYFRAME_MODEL, cloudConfirmed: false, operation: "edit",
      prompt: inputs.prompt, width: state.settings.width, height: state.settings.height, count: 1,
      ...(model?.supportsSeed ? { seed: seedSource } : {}),
      referenceAssetIds: inputs.ids, requestKey: uuidFromHash(inputs.sourceKey),
    },
  });
  await db.update(longFormShotsTable).set({
    continuity: { ...shot.continuity, keyframe: { jobId: job.id, sourceKey: inputs.sourceKey } },
  }).where(eq(longFormShotsTable.id, shot.id));
  throw new ProductionStartFramePending("Building the start keyframe for this cut.");
}
