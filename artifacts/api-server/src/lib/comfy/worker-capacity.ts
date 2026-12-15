import { and, eq, inArray } from "drizzle-orm";
import { db, generationJobsTable as video, imageStudioJobsTable as image, type ComfyServer } from "@workspace/db";
import { ComfyUIClient } from "./client";
import { logger } from "../logger";

// Multiple scheduling attempts in one tick are not independent observations.
const missing = new Map<string, { first: number; last: number; count: number }>();
function repeatedlyAbsent(key: string) {
  const now = Date.now();
  for (const [id, observation] of missing) {
    if (now - observation.last > 300_000) missing.delete(id);
  }
  const prior = missing.get(key);
  if (!prior) {
    missing.set(key, { first: now, last: now, count: 1 });
    return false;
  }
  if (now - prior.last >= 10_000) {
    prior.last = now;
    prior.count++;
  }
  return prior.count >= 3 && now - prior.first >= 30_000;
}

/** A scheduling hint outside the worker lock; always check again under the
 * submission lock. Never change job state here: monitors own output recovery,
 * retries and failure reporting. Only release the GPU reservation. */
export async function workerBlock(server: ComfyServer): Promise<string | null> {
  const client = new ComfyUIClient(server);
  const prefix = `${server.id}:`;
  function reset() {
    for (const key of missing.keys()) if (key.startsWith(prefix)) missing.delete(key);
  }
  try {
    const queue = await client.getQueue(3500);
    if (!Array.isArray(queue?.queue_running) || !Array.isArray(queue?.queue_pending)) {
      reset();
      return "invalid worker queue";
    }
    const running = queue.queue_running.length, pending = queue.queue_pending.length;
    if (running || pending) {
      reset();
      return `${running} running, ${pending} queued`;
    }
  } catch {
    reset();
    return "cannot verify worker queue";
  }
  const [videos, images] = await Promise.all([
    db.select({ id: video.id, status: video.status, prompt: video.comfyPromptId,
      date: video.queuedAt, created: video.createdAt, updated: video.updatedAt, voice: video.voiceCloningEnabled,
      metadata: video.providerTaskMetadata }).from(video).where(and(
      eq(video.comfyServerId, server.id), eq(video.provider, "COMFYUI"),
      inArray(video.status, ["UPLOADING", "QUEUED", "RUNNING", "DOWNLOADING"]))),
    db.select({ id: image.id, status: image.status, prompt: image.providerRequestId,
      date: image.submittedAt, created: image.createdAt }).from(image).where(and(
      eq(image.comfyServerId, server.id), eq(image.provider, "LOCAL"),
      inArray(image.status, ["QUEUED", "RUNNING"]))),
  ]);
  for (const job of [...videos, ...images]) {
    const kind = "voice" in job ? "video" : "image";
    const key = `${prefix}${job.id}:${job.prompt ?? "upload"}`;
    // Multi-stage operations can submit another GPU pass after the first ends.
    if ("metadata" in job && job.metadata.operation === "garment-studio") return "garment processing";
    // A normal download no longer needs the GPU. Give finalization time to
    // settle, and never reuse it during a possible voice-cloning pass.
    if ("voice" in job && job.status === "DOWNLOADING" &&
        (job.voice || Date.now() - job.updated.getTime() < 60_000)) return "finishing video";
    const age = Date.now() - (job.date ?? job.created).getTime();
    if (!job.prompt) {
      // The submission lock also guards slow uploads; allow for interrupted submissions.
      if (age < 600_000 || !repeatedlyAbsent(key)) return `preparing ${kind}`;
      continue;
    }
    try {
      const history = await client.getHistory(job.prompt, 3500);
      const entry = history[job.prompt] as {status?: {completed?: boolean; status_str?: string}} | undefined;
      if (entry) {
        missing.delete(key);
        if (entry.status?.status_str === "error") continue;
        if (entry.status?.completed === true || entry.status?.status_str === "success") {
          if ("voice" in job && job.voice) return "finishing video and audio";
          continue;
        }
        return `waiting for ${kind} result`;
      }
      if (Object.keys(history).length) {
        missing.delete(key);
        return `unexpected ${kind} history`;
      }
    } catch {
      missing.delete(key);
      return `cannot verify ${kind} history`;
    }
    if (age < 60_000 || !repeatedlyAbsent(key)) return `checking ${kind} reservation`;
    if (missing.get(key)?.count === 4) logger.warn({ serverId: server.id, jobId: job.id }, "Ignoring stale reservation absent from ComfyUI queue and history");
  }
  return null;
}

export async function workerBlocks(servers: ComfyServer[]) {
  const unique = new Map(servers.map(server => [server.id, server]));
  return new Map(await Promise.all([...unique.values()].map(async server =>
    [server.id, await workerBlock(server)] as const)));
}
