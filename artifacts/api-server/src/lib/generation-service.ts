import { workerBlock, workerBlocks } from "./comfy/worker-capacity";
import { and, asc, desc, eq, inArray, like, or, sql } from "drizzle-orm";
import { spawn } from "node:child_process";
import { shotConfig, startQuality, finishQuality } from "./shot-quality";
import { localVideoDurationLimit, type ShotQuality } from "@workspace/api-zod";
import {
  characterAssetsTable,
  charactersTable,
  comfyServersTable,
  db,
  generationCharactersTable,
  generationJobsTable,
  generationSettingsTable,
  settingAssetsTable,
  settingsTable,
  tenantsTable,
  workflowTemplatesTable,
  pool,
  type GenerationJob,
} from "@workspace/db";
import { logger } from "./logger";
import { h3DialogueTurns, separateSoundCues } from "./h3-dialogue";
import { attachFalVideoReferences } from "./fal/client";
import { comfyServerLockKey, getAssignableWorker, liveWorker, liveWorkerById } from "./worker-lifecycle";
import { ComfyUIClient, isTransientComfyUIRequestError } from "./comfy/client";
import { hasRequiredTags } from "./comfy/scheduler";
import { addQualityOutputs, qualityNodes, buildWorkflow, type ParameterMappings } from "./comfy/workflow-builder";
import { getWorkflowReferenceRequirements } from "./comfy/workflow-references";
import { isTenantGenerationReferenceKey, mediaStorage } from "./storage-service";
import { normalizeLtx25OutputDimension } from "./seed-data/ltx-25";
import { miniMaxH3R2vSeed } from "./seed-data/minimax-h3-r2v";
import { generateClonedSpeech, muxClonedSpeech } from "./voice-cloning-service";
import { assertOwnedAssetSelections, ResourceNotFoundError } from "./resource-errors";
import {
  falModels,
  falModelFromEndpoint,
  applyFalSeedanceTask,
  falSeedanceReferenceModels,
  falKlingImageModel,
  falVeoImageModels,
  klingImageElements,
  FalHttpError,
  FalQueueClient,
  getFalVideoUrl,
  normalizeFalRequest,
  selectFalGenerationEndpoint,
  validateFalReferenceMediaLimits,
  validateFalQueueUrl,
  type FalModel,
  type FalQueueEndpoints,
} from "./fal/client";
import { uploadFalStorageFile, usesInlineSeedanceImages, verifyFalStorageRead } from "./fal/storage";
import { FAL_MOV_FINALIZATION_ERROR, TOPAZ_FINALIZATION_ERROR, isRecoverableFalOutputFailure, remuxMp4ToMov } from "./fal/remux";
import { measuredVideoJobMetrics, probeVideoMediaProperties } from "./video-media-probe";
import { quoteVideoSpend } from "./spending-pricing";
import { reserveSpend, settleSpend } from "./spending-service";
import { preserveReplacementAudio } from "./video-replacement-media";
import { finalizeTopazOutput, type TopazPlan } from "./topaz-video";
import { CLEANUP_FINALIZATION_ERROR, finalizeCleanupOutput, type CleanupPlan } from "./video-cleanup";

const activeGenerationStatuses = ["UPLOADING", "QUEUED", "RUNNING", "DOWNLOADING"];
const generationTimeoutMessage = "Timed out while waiting for ComfyUI";
const generationTimeoutMs = 6 * 60 * 60 * 1000;
const maxConsecutiveMonitorErrors = 3;
// A worker keeps rendering while the API briefly loses its network path
// (proxy/NAT/LAN blips, ComfyUI busy writing output). Only give up after the
// worker has been unreachable for a sustained period, not three quick polls.
const maxMonitorUnreachableMs = 10 * 60_000;
const FAL_SPEND_LIFECYCLE_VERSION = 1;
const MINIMAX_H3_FPS = 24;
const MINIMAX_H3_DIMENSION_MULTIPLE = 32;
const MINIMAX_H3_MIN_FRAMES = 5;
const MINIMAX_H3_FRAME_STEP = 17;
// Keep this in lockstep with the ComfyMathExpression in the seeded H3 graph.
// The expression is the model's input-length contract; it is not a generic
// video frame rounding rule.
const MINIMAX_H3_LENGTH_EXPRESSION =
  "max(5, round(a * 24)) + (5 - (max(5, round(a * 24)) % 17)) % 17";

type MiniMaxH3SubmissionGeometry = {
  width: number;
  height: number;
  frameCount: number;
  requestedDurationSeconds: number;
  effectiveDurationSeconds: number;
};

function ceilToMultiple(value: number, multiple: number): number {
  return Math.ceil(value / multiple) * multiple;
}

/**
 * Return the dimensions and frame grid accepted by the seeded MiniMax H3
 * workflow. H3 emits the effective dimensions; the long-form project keeps
 * its authored target dimensions for final assembly.
 */
export function normalizeMiniMaxH3SubmissionGeometry(input: {
  width: number;
  height: number;
  durationSeconds: number;
  fps: number;
}): MiniMaxH3SubmissionGeometry {
  if (
    !Number.isFinite(input.width)
    || !Number.isFinite(input.height)
    || input.width <= 0
    || input.height <= 0
  ) {
    throw new Error("MiniMax H3 requires positive output dimensions");
  }
  if (!Number.isFinite(input.durationSeconds) || input.durationSeconds <= 0) {
    throw new Error("MiniMax H3 requires a positive duration");
  }
  // The seeded node 131 expression is hard-coded to 24fps. Rejecting other
  // rates avoids submitting a graph whose model length would be shorter than
  // the requested duration.
  if (input.fps !== MINIMAX_H3_FPS) {
    throw new Error("MiniMax H3 long-form renders require 24 fps");
  }

  const requestedFrames = Math.max(
    MINIMAX_H3_MIN_FRAMES,
    Math.round(input.durationSeconds * MINIMAX_H3_FPS),
  );
  // This mirrors node 131 exactly: valid lengths are 5 + 17n, with the
  // smallest valid length at or above the requested 24fps frame count.
  const frameCount = requestedFrames
    + (
      MINIMAX_H3_MIN_FRAMES
      - (requestedFrames % MINIMAX_H3_FRAME_STEP)
      + MINIMAX_H3_FRAME_STEP
    ) % MINIMAX_H3_FRAME_STEP;

  return {
    width: ceilToMultiple(input.width, MINIMAX_H3_DIMENSION_MULTIPLE),
    height: ceilToMultiple(input.height, MINIMAX_H3_DIMENSION_MULTIPLE),
    frameCount,
    requestedDurationSeconds: input.durationSeconds,
    effectiveDurationSeconds: frameCount / MINIMAX_H3_FPS,
  };
}

type WorkflowNodeForGeometry = {
  class_type?: unknown;
  inputs?: Record<string, unknown>;
};

function workflowNodeForGeometry(
  workflow: Record<string, unknown>,
  nodeId: string | undefined,
): WorkflowNodeForGeometry | null {
  if (!nodeId) return null;
  const node = workflow[nodeId];
  if (!node || typeof node !== "object" || Array.isArray(node)) return null;
  const candidate = node as WorkflowNodeForGeometry;
  return candidate.inputs && typeof candidate.inputs === "object" && !Array.isArray(candidate.inputs)
    ? candidate
    : null;
}

function isLinkTo(value: unknown, nodeId: string): boolean {
  return Array.isArray(value) && value[0] === nodeId && typeof value[1] === "number";
}

/**
 * H3 dimensions and length are only normalized when the imported workflow
 * exposes the actual seeded H3 nodes. This fails closed for an incomplete or
 * incompatible workflow rather than guessing at a model's geometry contract.
 */
export function validateMiniMaxH3WorkflowCapabilities(
  apiWorkflow: Record<string, unknown>,
  mappings: ParameterMappings,
): void {
  const widthMapping = mappings.width;
  const heightMapping = mappings.height;
  const durationMapping = mappings.durationSeconds;
  const fpsMapping = mappings.fps;
  if (!widthMapping || !heightMapping || !durationMapping || !fpsMapping) {
    throw new Error("MiniMax H3 workflow is missing its geometry input mappings");
  }

  const outputNode = workflowNodeForGeometry(apiWorkflow, widthMapping.nodeId);
  const heightNode = workflowNodeForGeometry(apiWorkflow, heightMapping.nodeId);
  const durationNode = workflowNodeForGeometry(apiWorkflow, durationMapping.nodeId);
  const fpsNode = workflowNodeForGeometry(apiWorkflow, fpsMapping.nodeId);
  if (
    !outputNode
    || !["MiniMaxH3ReferenceToVideo", "MiniMaxH3ImageToVideo"].includes(String(outputNode.class_type))
    || !(widthMapping.input in outputNode.inputs!)
    || heightNode !== outputNode
    || !(heightMapping.input in outputNode.inputs!)
    || !durationNode
    || !(durationMapping.input in durationNode.inputs!)
    || !fpsNode
    || fpsNode.class_type !== "CreateVideo"
    || !(fpsMapping.input in fpsNode.inputs!)
  ) {
    throw new Error("MiniMax H3 workflow does not expose the supported geometry nodes");
  }

  const lengthExpression = Object.entries(apiWorkflow).find(([nodeId]) => {
    const node = workflowNodeForGeometry(apiWorkflow, nodeId);
    return node?.class_type === "ComfyMathExpression"
      && node.inputs?.expression === MINIMAX_H3_LENGTH_EXPRESSION;
  });
  const lengthNodeId = lengthExpression?.[0];
  const lengthNode = workflowNodeForGeometry(apiWorkflow, lengthNodeId);
  const lengthValue = lengthNode?.inputs?.["values.a"];
  if (!lengthNodeId || !lengthNode || !isLinkTo(lengthValue, durationMapping.nodeId)) {
    throw new Error("MiniMax H3 workflow is missing its official 24fps frame-grid expression");
  }
  if (!isLinkTo(outputNode.inputs?.length, lengthNodeId)) {
    throw new Error("MiniMax H3 workflow does not connect its frame-grid expression to length");
  }
}

export function validateMiniMaxH3WorkerModelPair(
  apiWorkflow: Record<string, unknown>,
  serverTags: string[],
): void {
  const tags = new Set(serverTags.map((tag) => tag.trim().toLowerCase()));
  const expected = tags.has("blackwell") ? miniMaxH3R2vSeed.blackwell
    : tags.has("a100") ? miniMaxH3R2vSeed.a100 : null;
  if (!expected) return;
  const unet = workflowNodeForGeometry(apiWorkflow, "127")?.inputs?.unet_name;
  const clip = workflowNodeForGeometry(apiWorkflow, "128")?.inputs?.clip_name;
  const knownUnets: string[] = [miniMaxH3R2vSeed.a100.unetName, miniMaxH3R2vSeed.blackwell.unetName];
  const knownClips: string[] = [miniMaxH3R2vSeed.a100.clipName, miniMaxH3R2vSeed.blackwell.clipName];
  if ((typeof unet === "string" && knownUnets.includes(unet) && unet !== expected.unetName)
    || (typeof clip === "string" && knownClips.includes(clip) && clip !== expected.clipName)) {
    throw new Error("MiniMax H3 workflow model files do not match the selected GPU worker. Check its UNET and CLIP configuration.");
  }
}

function cloudProviderErrorDetail(value: unknown): string {
  return String(value)
    .replace(/(?:https?:\/\/)?(?:[\w-]+\.)*fal\.(?:ai|run|media)[^\s"'<>]*/gi, "Cloud")
    .replace(/\bfal(?:\.ai)?\b/gi, "Cloud");
}

function repeatedComfyRequestFailureMessage(error: unknown): string {
  const detail = error instanceof Error ? error.message : "Unknown ComfyUI request error";
  return `The GPU worker could not be reached for ${Math.round(maxMonitorUnreachableMs / 60_000)} minutes, so this render was stopped. Last error: ${detail}`;
}

async function withServerSlotLock<T>(serverId: string, work: () => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    const lock = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock(hashtext($1)) AS locked",
      [comfyServerLockKey(serverId)],
    );
    if (!lock.rows[0]?.locked) {
      throw new Error("The selected GPU is being reserved by another render. Try again shortly.");
    }
    try {
      return await work();
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [comfyServerLockKey(serverId)]);
    }
  } finally {
    client.release();
  }
}

export type GenerationRequest = {
  /** Internal idempotency key for Video Replacement; not exposed by the composer API. */
  jobId?: string;
  videoReplacement?: {
    fingerprint: string;
    sourceStorageKey: string;
    preparedKey: string;
    target: string;
    startSeconds: number;
    durationSeconds: number;
  };
  tenantId: string;
  createdByUserId: string;
  provider?: "COMFYUI" | "FAL";
  model?: FalModel;
  voiceCloningEnabled?: boolean;
  nativeAudioEnabled?: boolean;
  /** Deliberately selected consented voice identity; never inferred from text. */
  speakerCharacterId?: string;
  characterIds?: string[];
  /** Ordered image storage keys. Long-form continuity puts its approved still first. */
  referenceImageKeys?: string[];
  klingElements?: Array<{ frontalImageKey: string; referenceImageKeys?: string[] }>;
  klingCfgScale?: number;
  seedanceTask?: "reference" | "editing" | "extension";
  aspectRatio?: "16:9" | "4:3" | "1:1" | "3:4" | "9:16" | "21:9";
  outputResolution?: "480p" | "720p" | "1080p" | "4k";
  outputFormat?: "mp4" | "mov";
  startFrameKey?: string;
  endFrameKey?: string;
  referenceVideoKeys?: string[];
  referenceAudioKeys?: string[];
  /** Required continuity references (still plus assigned wardrobes); cast refs may be capped. */
  mandatoryReferenceImageCount?: number;
  /** Production owns complete appearance snapshots; never append older library looks. */
  explicitReferenceImagesOnly?: boolean;
  /** Production-owned display names by character ID; screenplay labels use these, not library names. */
  characterNames?: Record<string, string>;
  /** Save the last decoded frame as a lossless PNG (before video encoding) for continuous shots. */
  captureLastFrame?: boolean;
  /** Backend the caller asked for; recorded so a local fallback is visible on the job. */
  requestedBackend?: "CLOUD" | "LOCAL";
  /** Start-frame provenance for long-form shots, recorded on the job for diagnostics. */
  startFrameSource?: "opening" | "keyframe" | "lossless-last-frame";
  continuityContext?: string;
  settingId?: string | null;
  prompt: string;
  negativePrompt?: string;
  cameraInstructions?: string;
  dialogue?: string;
  motionInstructions?: string;
  audioInstructions?: string;
  generationMode: string;
  durationSeconds: number;
  fps: number;
  width: number;
  height: number;
  qualityPreset: string;
  seedMode: string;
  seed?: number | null;
  referenceVideoKey?: string;
  preferredServerId?: string;
  longFormShotId?: string;
  onJobCreated?: (job: GenerationJob) => Promise<void>;
};

function composerRestoreMetadata(input: GenerationRequest): Record<string, unknown> {
  return {
    ...(input.videoReplacement ? { videoReplacement: input.videoReplacement } : {}),
    ...(input.requestedBackend ? { requestedBackend: input.requestedBackend } : {}),
    ...(input.startFrameSource ? { startFrameSource: input.startFrameSource } : {}),
    ...(input.captureLastFrame ? { captureLastFrame: true } : {}),
    composerRequest: {
      characterIds: input.characterIds ?? [],
      settingId: input.settingId ?? null,
      referenceVideoKey: input.referenceVideoKey ?? null,
      seedanceTask: input.seedanceTask ?? null,
      aspectRatio: input.aspectRatio ?? null,
      outputResolution: input.outputResolution ?? null,
      outputFormat: input.outputFormat ?? null,
      startFrameKey: input.startFrameKey ?? null,
      endFrameKey: input.endFrameKey ?? null,
      referenceImageKeys: input.referenceImageKeys ?? [],
      explicitReferenceImagesOnly: input.explicitReferenceImagesOnly === true,
      klingElements: input.klingElements ?? [],
      klingCfgScale: input.klingCfgScale ?? null,
      referenceVideoKeys: input.referenceVideoKeys ?? [],
      referenceAudioKeys: input.referenceAudioKeys ?? [],
      cameraInstructions: input.cameraInstructions ?? "",
      motionInstructions: input.motionInstructions ?? "",
      requestedWidth: input.width,
      requestedHeight: input.height,
      requestedDurationSeconds: input.seedanceTask === "editing" ? null : input.durationSeconds,
      seedMode: input.seedMode,
    },
  };
}

function falOutputDurationMetadata(model: FalModel, task?: GenerationRequest["seedanceTask"]): Record<string, unknown> {
  if (model !== "seedance-2.5" || task !== "editing") return {};
  return {
    outputDuration: {
      mode: "provider-auto",
      status: "awaiting-output-probe",
      maximumSeconds: 30,
    },
  };
}

function falEndpointsFromMetadata(metadata: Record<string, unknown>): FalQueueEndpoints {
  const submission = metadata.submission && typeof metadata.submission === "object"
    ? metadata.submission as Record<string, unknown>
    : metadata;
  return {
    statusUrl: validateFalQueueUrl(submission.status_url ?? submission.statusUrl, "status URL"),
    responseUrl: validateFalQueueUrl(submission.response_url ?? submission.responseUrl, "response URL"),
    cancelUrl: validateFalQueueUrl(submission.cancel_url ?? submission.cancelUrl, "cancel URL"),
  };
}

function mergeFalMetadata(
  metadata: Record<string, unknown>,
  update: Record<string, unknown>,
): Record<string, unknown> {
  return { ...metadata, ...update };
}

export function falSpendQuoteInput(
  normalized: ReturnType<typeof normalizeFalRequest>,
  references: { referenceVideoDuration?: number; referenceAudioDuration?: number; referenceImageCount?: number } = {},
): {
  duration: number;
  resolution?: string;
  width: number;
  height: number;
  generateAudio?: boolean;
  referenceVideoDuration?: number;
  referenceAudioDuration?: number;
  referenceImageCount?: number;
} {
  const submittedDuration = normalized.input.duration;
  const parsedDuration = typeof submittedDuration === "number"
    ? submittedDuration
    : typeof submittedDuration === "string"
      ? Number.parseFloat(submittedDuration)
      : Number.NaN;
  const resolution = normalized.input.resolution;
  const generateAudio = normalized.input.generate_audio;
  return {
    duration: Number.isFinite(parsedDuration) ? parsedDuration : normalized.durationSeconds,
    width: normalized.width,
    height: normalized.height,
    ...(typeof resolution === "string" ? { resolution } : {}),
    ...(typeof generateAudio === "boolean" ? { generateAudio } : {}),
    ...references,
  };
}

function probeMediaDuration(bytes: Buffer): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const process = spawn("ffprobe", [
      "-v", "error",
      "-show_entries", "format=duration",
      "-of", "default=noprint_wrappers=1:nokey=1",
      "-i", "pipe:0",
    ]);
    let output = "";
    let errorOutput = "";
    let finished = false;
    const timeout = setTimeout(() => {
      process.kill("SIGKILL");
      finish(new Error("Reference media duration probe timed out"));
    }, 15_000);
    const finish = (error?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else {
        const seconds = Number(output.trim());
        if (!Number.isFinite(seconds) || seconds <= 0) reject(new Error("Reference media duration could not be determined"));
        else resolve(seconds);
      }
    };
    process.stdout.on("data", (chunk) => {
      if (output.length < 256) output += String(chunk).slice(0, 256 - output.length);
    });
    process.stderr.on("data", (chunk) => {
      if (errorOutput.length < 1024) errorOutput += String(chunk).slice(0, 1024 - errorOutput.length);
    });
    process.on("error", () => finish(new Error("Reference media duration could not be determined")));
    process.on("close", (code) => finish(code === 0
      ? undefined
      : new Error(errorOutput.trim() || "Reference media duration could not be determined")));
    process.stdin.on("error", () => finish(new Error("Reference media could not be inspected")));
    process.stdin.end(bytes);
  });
}

function falSubmissionDefinitelyRejected(error: unknown): boolean {
  if (!(error instanceof FalHttpError) || error.status === null) return false;
  return error.status >= 400
    && error.status < 500
    && ![408, 409, 425, 429].includes(error.status);
}

async function settleVideoSpendIfReserved(
  jobId: string,
  outcome: "estimated" | "released" | "uncertain",
  note: string,
): Promise<void> {
  try {
    await settleSpend("video", jobId, outcome, note);
  } catch (error) {
    // Jobs accepted before spending ledgers were introduced must remain recoverable.
    if (
      error
      && typeof error === "object"
      && "statusCode" in error
      && error.statusCode === 404
    ) return;
    logger.error(
      { err: error, jobId, outcome },
      "Could not settle Cloud video spend; restart reconciliation will retry",
    );
  }
}

function hasFalSpendLifecycle(metadata: Record<string, unknown>): boolean {
  return metadata.spendLifecycleVersion === FAL_SPEND_LIFECYCLE_VERSION;
}

function latestFalStatus(metadata: Record<string, unknown>): string {
  const latest = metadata.latestStatus;
  return latest && typeof latest === "object"
    ? String((latest as { status?: unknown }).status ?? "").toUpperCase()
    : "";
}

function compileGenericPrompt(
  characters: { name: string; promptDescription: string }[],
  setting: { name: string; promptDescription: string } | undefined,
  input: GenerationRequest,
): string {
  const sections = [
    characters.length
      ? `CHARACTERS\n${characters.map((character) => `${character.name}: ${character.promptDescription}`).join("\n\n")}`
      : "",
    setting?.promptDescription ? `SETTING\n${setting.promptDescription}` : "",
    input.dialogue ? `DIALOGUE\n${input.dialogue}` : "",
    input.continuityContext ? `CONTINUITY\n${input.continuityContext}` : "",
    `ACTION\n${input.prompt}`,
    input.cameraInstructions ? `CAMERA\n${input.cameraInstructions}` : "",
    input.motionInstructions ? `MOTION\n${input.motionInstructions}` : "",
    input.audioInstructions ? `AUDIO\n${input.audioInstructions}` : "",
  ];
  return sections.filter(Boolean).join("\n\n");
}

type SeedanceAsset = {
  storageKey: string;
  mimeType: string;
  label?: string | null;
  angle?: string | null;
  characterId?: string;
  isPrimary?: boolean;
};
type SeedanceReferenceModel = keyof typeof falSeedanceReferenceModels;

/** Resolve one primary reference per selected subject, without silent text-only fallback. */
export function planSeedanceReferences(
  characters: Array<{ id: string; name: string }>,
  characterAssets: SeedanceAsset[],
  setting: { name: string } | undefined,
  settingAssets: SeedanceAsset[],
  model: SeedanceReferenceModel | "kling-v3-standard" | "veo-3.1-fast",
  additionalImageCount = 0,
): Array<SeedanceAsset & { subject: string; kind: "character" | "setting" }> {
  const references: Array<SeedanceAsset & { subject: string; kind: "character" | "setting" }> = characters.map((character) => {
    const asset = characterAssets
      .filter((item) => item.characterId === character.id && item.label !== "wardrobe" && item.angle !== "wardrobe")
      .sort((a, b) => Number(Boolean(b.isPrimary)) - Number(Boolean(a.isPrimary)))[0];
    if (!asset) throw new Error(`${character.name} has no character reference image. Add one before using Cloud references.`);
    return { ...asset, subject: character.name, kind: "character" as const };
  });
  if (setting) {
    if (!settingAssets[0]) throw new Error(`${setting.name} has no environment reference image. Add one before using Cloud references.`);
    references.push({ ...settingAssets[0], subject: setting.name, kind: "setting" as const });
  }
  const maximumImages = model === "kling-v3-standard" ? 4 : model === "veo-3.1-fast" ? 3 : model === "seedance-2.5" ? 30 : 9;
  if (references.length + additionalImageCount > maximumImages) {
    throw new Error(`${model} accepts at most ${maximumImages} image references including primary and extra images.`);
  }
  return references;
}

export function seedanceReferencePrompt(
  prompt: string,
  references: ReturnType<typeof planSeedanceReferences>,
): string {
  if (!references.length) return prompt;
  return [
    "REFERENCE IMAGES",
    ...references.map((reference, index) => reference.kind === "character"
      ? `@Image${index + 1} is ${reference.subject}'s appearance reference. Keep their face, hair, skin tone, and clothing consistent with this image.`
      : `@Image${index + 1} is the visual reference for ${reference.subject}. Match the studio layout, decor, and lighting to this image.`),
    prompt,
  ].join("\n");
}

async function seedanceReferenceInput(references: ReturnType<typeof planSeedanceReferences>): Promise<string[]> {
  let totalBytes = 0;
  const imageUrls: string[] = [];
  for (const reference of references) {
    if (!["image/jpeg", "image/png", "image/webp"].includes(reference.mimeType)) {
      throw new Error(`${reference.subject}'s reference must be a JPEG, PNG, or WebP image for Seedance.`);
    }
    const bytes = await mediaStorage.readBuffer(reference.storageKey);
    totalBytes += bytes.length;
    if (totalBytes > 25 * 1024 * 1024) {
      throw new Error("Selected Seedance reference images exceed 25 MB combined. Use smaller images.");
    }
    imageUrls.push(`data:${reference.mimeType};base64,${bytes.toString("base64")}`);
  }
  return imageUrls;
}

function compactPromptText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function escapedWordPattern(value: string): RegExp {
  const escaped = value.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${escaped}\\b`, "i");
}

function shotPromptOnly(prompt: string): string {
  return prompt.split(/\bPROJECT\s+VISUAL\s+DIRECTION\b/i)[0].trim();
}

function ensureSentenceEnding(value: string): string {
  return /[.!?]$/.test(value) ? value : `${value}.`;
}

function extractPromptAudio(prompt: string): { soundscape: string | null; music: string | null } {
  const audioSentence = prompt
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .find((sentence) => /\b(ambience|ambient|room tone|soundscape|equipment sounds?|music|score)\b/i.test(sentence));
  if (!audioSentence) return { soundscape: null, music: null };

  const musicIndex = audioSentence.search(/\b(?:music|score)\b/i);
  const beforeMusic = musicIndex >= 0 ? audioSentence.slice(0, musicIndex) : "";
  const separatorCandidates = [" and ", ", ", "; "]
    .map((separator) => ({ separator, index: beforeMusic.lastIndexOf(separator) }))
    .filter((candidate) => candidate.index >= 0)
    .sort((left, right) => right.index - left.index);
  const musicStart = separatorCandidates[0]
    ? separatorCandidates[0].index + separatorCandidates[0].separator.length
    : 0;
  const sentenceWithoutMusic = audioSentence
    .slice(0, musicIndex >= 0 ? musicStart : audioSentence.length)
    .replace(/^(?:add|include|use)\s+/i, "")
    .replace(/\s+(?:and|,|;)\s*$/i, "")
    .replace(/[,\s;]+$/i, "")
    .trim();
  const soundscape = sentenceWithoutMusic.match(
    /\b(?:[\w-]+\s+){0,4}(?:ambience|ambient|room tone|soundscape|equipment sounds?|static)[^.?!]*/i,
  )?.[0]?.replace(/^[,\s]+|[,\s]+$/g, "") ?? null;
  const music = musicIndex >= 0
    ? audioSentence.slice(musicStart).replace(/^(?:add|include|use|a|an|the)\s+/i, "").trim()
    : null;

  return {
    soundscape: soundscape ? compactPromptText(soundscape) : null,
    music: music ? compactPromptText(music) : null,
  };
}

function compileMiniMaxH3StandardPrompt(
  characters: { id: string; name: string; promptDescription: string }[],
  setting: { name: string; promptDescription: string } | undefined,
  input: GenerationRequest,
): string {
  const settingSubjectNumber = setting ? characters.length + 1 : null;
  const { speech, soundCues } = separateSoundCues(input.dialogue ?? "");
  const dialogue = speech || undefined;
  const dialogueTurns = dialogue ? h3DialogueTurns(dialogue, characters.map(c => c.name)) : null;
  const shotPrompt = shotPromptOnly(input.prompt);
  // A single-video creator deliberately selected these assets. Long-form
  // projects may select a cast/set for the whole project while individual
  // shots (such as B-roll) omit them.
  const referencedCharacters = input.longFormShotId
    ? characters.filter((character) => (
      dialogueTurns?.some(turn => turn.speakerIndex === characters.indexOf(character)) ||
      escapedWordPattern(character.name).test(shotPrompt) ||
      /\b(?:presenter|character|woman|man|actor|person|subject|host|guest)\b/i.test(shotPrompt)
    ))
    : characters;
  const usesSettingReference = Boolean(
    setting && (
      !input.longFormShotId ||
      escapedWordPattern(setting.name).test(shotPrompt) ||
      /\b(?:TBN|studio|control room|broadcast facility|broadcast studio|production room)\b/i.test(shotPrompt)
    ),
  );
  const subjectDefinitions = referencedCharacters.map((character) => (
    `<Subject ${characters.indexOf(character) + 1}> is ${character.name}, whose appearance and identity are defined by the supplied reference images: ${compactPromptText(character.promptDescription)}`
  ));
  if (setting && settingSubjectNumber && usesSettingReference) {
    subjectDefinitions.push(
      `<Subject ${settingSubjectNumber}> is the referenced environment: ${compactPromptText(setting.promptDescription)}`,
    );
  }
  const selectedSpeaker = input.speakerCharacterId
    ? characters.find((character) => input.speakerCharacterId === character.id)
    : undefined;
  const primarySpeaker = selectedSpeaker
    ? `<Subject ${characters.indexOf(selectedSpeaker) + 1}>`
    : referencedCharacters[0]
    ? `<Subject ${characters.indexOf(referencedCharacters[0]) + 1}>`
    : "The on-screen speaker";
  const hasOnScreenSpeech = /\b(speaks?|talks?|says?|addresses?|looks directly into (?:the )?camera)\b/i.test(shotPrompt);
  const isVoiceover = !hasOnScreenSpeech && /\b(off[- ]screen|voice[- ]?over|narration)\b/i.test(shotPrompt);
  const hasAuthoredCamera = /\bcamera\s*:/i.test(shotPrompt);
  const hasAuthoredMotion = /\bmotion\s*:/i.test(shotPrompt);
  const spokenAction = dialogueTurns
    ? dialogueTurns.map(turn => {
      const speaker = turn.speakerIndex === null ? primarySpeaker : `<Subject ${turn.speakerIndex + 1}>`;
      if (turn.voiceover) return `The off-screen narrator (S0) says in an off-screen voiceover: <d>[English] ${turn.text}</d> while the on-screen characters' lips remain closed.`;
      return `${speaker} (S${turn.speakerIndex === null ? 1 : turn.speakerIndex + 1}) says clearly at a natural speaking rate: <d>[English] ${turn.text}</d>`;
    }).join(" Then ")
    : dialogue
    ? isVoiceover
      ? `${primarySpeaker} (S1) says in an off-screen voiceover: <d>[English] ${dialogue}</d> while the corresponding on-screen character's lips remain completely closed.`
      : `${primarySpeaker} (S1) says clearly at a natural speaking rate: <d>[English] ${dialogue}</d>`
    : "";
  const characterPlacement = referencedCharacters
    .map((character) => `<Subject ${characters.indexOf(character) + 1}>`)
    .join(", ");
  const timeline = [
    "[Shot 1]",
    characterPlacement
      ? `${characterPlacement} ${referencedCharacters.length === 1 ? "appears" : "appear"} with ${referencedCharacters.length === 1 ? "the referenced identity" : "their referenced identities"} fully preserved.`
      : "",
    usesSettingReference && settingSubjectNumber ? `The shot takes place in <Subject ${settingSubjectNumber}>.` : "",
    dialogueTurns ? "" : spokenAction,
    input.continuityContext ? `Continuity locks for this shot: ${compactPromptText(input.continuityContext)}` : "",
    compactPromptText(shotPrompt),
    input.cameraInstructions && !hasAuthoredCamera ? `Camera: ${compactPromptText(input.cameraInstructions)}` : "",
    input.motionInstructions && !hasAuthoredMotion ? `Motion: ${compactPromptText(input.motionInstructions)}` : "",
  ].filter(Boolean).join(" ");
  const promptAudio = extractPromptAudio(shotPrompt);
  const cueSoundscape = soundCues.length ? ` ${soundCues.map((cue) => ensureSentenceEnding(compactPromptText(cue))).join(" ")}` : "";
  const baseSoundscape = input.audioInstructions?.trim()
    ? compactPromptText(input.audioInstructions)
    : promptAudio.soundscape
      ? `${ensureSentenceEnding(promptAudio.soundscape)}${dialogue ? " The spoken dialogue remains clear and intelligible." : ""}`
      : dialogue
        ? "Natural room tone and subtle sounds from the visible action; the spoken dialogue remains clear and intelligible."
        : "Natural ambient sound and subtle sounds from the visible action.";
  const soundscape = `${baseSoundscape}${cueSoundscape}`;
  const music = promptAudio.music ?? "N/A";
  const summarySubjects = [
    ...referencedCharacters.map((character) => `<Subject ${characters.indexOf(character) + 1}>`),
    ...(usesSettingReference && settingSubjectNumber ? [`<Subject ${settingSubjectNumber}>`] : []),
  ].join(", ");
  const retention = [
    ...referencedCharacters.map((character) => (
      `<Subject ${characters.indexOf(character) + 1}> (appears in [Shot 1]): fully_preserved - preserve the referenced identity, appearance, clothing, and recognizable features.`
    )),
    ...(usesSettingReference && settingSubjectNumber
      ? [`<Subject ${settingSubjectNumber}> (appears in [Shot 1]): fully_preserved - preserve the referenced environment, layout, lighting, and production design.`]
      : []),
  ];

  return [
    dialogue ? `exact_dialogue:\n${dialogueTurns ? `${spokenAction}\nSpeak each utterance once, in order. Speaker identities are metadata, not spoken words. Only the designated speaker moves their lips during their turn; the others listen silently.` : dialogue}` : "",
    `subject_definitions:\n${subjectDefinitions.join("\n") || "No supplied reference subject is required to appear in this shot."}`,
    `summary:\n[reference generation] Create a single-shot target video using ${summarySubjects || "the described scene"}.`,
    `retention_analysis:\n${retention.join("\n") || "No supplied subject is required to appear in this shot; prioritize the described scene."}`,
    `detailed_description:\n${timeline}`,
    `overall_soundscape:\n${soundscape}`,
    `non_diegetic_music:\n${music}`,
  ].join("\n\n");
}

function compileMiniMaxH3ReferenceVideoPrompt(
  characters: { id: string; name: string; promptDescription: string }[],
  setting: { name: string; promptDescription: string } | undefined,
  input: GenerationRequest,
): string {
  if (!input.referenceVideoKey) {
    throw new Error("Reference-video prompt compilation requires an uploaded reference video");
  }
  const settingSubjectNumber = setting ? characters.length + 1 : null;
  const dialogue = input.voiceCloningEnabled ? separateSoundCues(input.dialogue ?? "").speech || undefined : undefined;
  const replacesReferenceAudio = Boolean(input.referenceVideoKey && dialogue);
  const reusesReferenceAudio = Boolean(input.referenceVideoKey && !replacesReferenceAudio);
  const shotPrompt = shotPromptOnly(input.prompt);
  const visualShotPrompt = replacesReferenceAudio
    ? shotPrompt
      .replace(
        /\bclone\s+(?:the\s+)?voice\s+(?:to|and)\s+(?:just\s+|only\s+)?say\s+(?:the\s+)?exact\s+dialogue\s+provided\b[.!]?/gi,
        "",
      )
      .replace(/\s+/g, " ")
      .trim()
    : shotPrompt;
  const referencedCharacters = input.longFormShotId
    ? characters.filter((character) => (
      escapedWordPattern(character.name).test(shotPrompt) ||
      /\b(?:presenter|character|woman|man|actor|person|subject|host|guest)\b/i.test(shotPrompt)
    ))
    : characters;
  const usesSettingReference = Boolean(
    setting && (
      !input.longFormShotId ||
      escapedWordPattern(setting.name).test(shotPrompt) ||
      /\b(?:TBN|studio|control room|broadcast facility|broadcast studio|production room)\b/i.test(shotPrompt)
    ),
  );
  const subjectDefinitions = referencedCharacters.map((character) => (
    `<Subject ${characters.indexOf(character) + 1}> is ${character.name}, whose appearance and identity are defined by the supplied reference images: ${compactPromptText(character.promptDescription)}`
  ));
  if (setting && settingSubjectNumber && usesSettingReference) {
    subjectDefinitions.push(
      `<Subject ${settingSubjectNumber}> is the referenced environment: ${compactPromptText(setting.promptDescription)}`,
    );
  }
  if (input.referenceVideoKey) {
    subjectDefinitions.push(
      replacesReferenceAudio
        ? "<Video 1> is the source presenter video providing body movement, camera behavior, framing, and temporal structure. The presenter's mouth and facial speech articulation must be regenerated for the replacement dialogue."
        : "<Video 1> is the source presenter video providing the target timing, movement, camera behavior, and temporal structure.",
      replacesReferenceAudio
        ? "<Audio 1> is the synchronized source audio from <Video 1>, used only as a reference for the presenter's voice identity, tone, and speaking characteristics. Its original words must not be copied."
        : "<Audio 1> is the synchronized original audio track from <Video 1>, reused directly in the target video.",
    );
  }
  const selectedSpeaker = input.speakerCharacterId
    ? characters.find((character) => input.speakerCharacterId === character.id)
    : undefined;
  const primarySpeaker = selectedSpeaker
    ? `<Subject ${characters.indexOf(selectedSpeaker) + 1}>`
    : referencedCharacters[0]
    ? `<Subject ${characters.indexOf(referencedCharacters[0]) + 1}>`
    : input.referenceVideoKey
      ? "The presenter from <Video 1>"
      : "The on-screen speaker";
  const hasOnScreenSpeech = /\b(speaks?|talks?|says?|addresses?|looks directly into (?:the )?camera)\b/i.test(shotPrompt);
  const isVoiceover = !hasOnScreenSpeech && /\b(off[- ]screen|voice[- ]?over|narration)\b/i.test(shotPrompt);
  const hasAuthoredCamera = /\bcamera\s*:/i.test(shotPrompt);
  const hasAuthoredMotion = /\bmotion\s*:/i.test(shotPrompt);
  const spokenAction = dialogue
    ? isVoiceover
      ? `${primarySpeaker} (S1) says in an off-screen voiceover: <d>[English] ${dialogue}</d> while the corresponding on-screen character's lips remain completely closed.`
      : `${primarySpeaker} (S1) says clearly at a natural speaking rate: <d>[English] ${dialogue}</d>`
    : "";
  const characterPlacement = referencedCharacters
    .map((character) => `<Subject ${characters.indexOf(character) + 1}>`)
    .join(", ");
  const timeline = [
    "[Shot 1]",
    characterPlacement
      ? `${characterPlacement} ${referencedCharacters.length === 1 ? "appears" : "appear"} with ${referencedCharacters.length === 1 ? "the referenced identity" : "their referenced identities"} fully preserved.`
      : "",
    usesSettingReference && settingSubjectNumber ? `The shot takes place in <Subject ${settingSubjectNumber}>.` : "",
    input.referenceVideoKey
      ? replacesReferenceAudio
        ? "Preserve the body movement, camera behavior, framing, and overall timing of <Video 1>, but replace the original mouth movement and facial speech articulation so they synchronize precisely with the supplied dialogue."
        : "Follow the timing, movement, and temporal structure of <Video 1>."
      : "",
    replacesReferenceAudio
      ? "Clone the presenter's voice characteristics from <Audio 1>, replace the original spoken content completely, and speak only the exact dialogue supplied below."
      : "",
    spokenAction,
    input.continuityContext ? `Continuity locks for this shot: ${compactPromptText(input.continuityContext)}` : "",
    visualShotPrompt ? compactPromptText(visualShotPrompt) : "",
    input.cameraInstructions && !hasAuthoredCamera ? `Camera: ${compactPromptText(input.cameraInstructions)}` : "",
    input.motionInstructions && !hasAuthoredMotion ? `Motion: ${compactPromptText(input.motionInstructions)}` : "",
  ].filter(Boolean).join(" ");
  const promptAudio = extractPromptAudio(shotPrompt);
  const soundscape = input.audioInstructions?.trim()
    ? compactPromptText(input.audioInstructions)
    : promptAudio.soundscape
      ? `${ensureSentenceEnding(promptAudio.soundscape)}${dialogue ? " The spoken dialogue remains clear and intelligible." : ""}`
      : dialogue
        ? "Natural room tone and subtle sounds from the visible action; the spoken dialogue remains clear and intelligible."
        : "Natural ambient sound and subtle sounds from the visible action.";
  const music = promptAudio.music ?? "N/A";
  const taskTypes = replacesReferenceAudio
    ? "[reference generation + voice cloning + dialogue replacement]"
    : reusesReferenceAudio
      ? "[reference generation + audio reuse]"
      : "[reference generation]";
  const summarySubjects = [
    ...referencedCharacters.map((character) => `<Subject ${characters.indexOf(character) + 1}>`),
    ...(usesSettingReference && settingSubjectNumber ? [`<Subject ${settingSubjectNumber}>`] : []),
  ].join(", ");
  const retention = [
    ...referencedCharacters.map((character) => (
      `<Subject ${characters.indexOf(character) + 1}> (appears in [Shot 1]): fully_preserved - preserve the referenced identity, appearance, clothing, and recognizable features.`
    )),
    ...(usesSettingReference && settingSubjectNumber
      ? [`<Subject ${settingSubjectNumber}> (appears in [Shot 1]): fully_preserved - preserve the referenced environment, layout, lighting, and production design.`]
      : []),
    ...(input.referenceVideoKey
      ? [
        replacesReferenceAudio
          ? "<Video 1> (body movement, camera behavior, framing, and temporal structure): selectively_preserved - preserve the source performance except for mouth movement and facial speech articulation, which must be regenerated to lip-sync the supplied dialogue."
          : "<Video 1> (timing, movement, and temporal structure): fully_preserved - follow the source presenter's performance timing and motion.",
        replacesReferenceAudio
          ? "<Audio 1> (voice identity only): voice_preserved_content_replaced - clone the presenter's voice characteristics, discard the original spoken words, and generate only the supplied dialogue."
          : "<Audio 1>: copied - reuse the synchronized original audio signal without regenerating or rewriting it.",
      ]
      : []),
  ];
  const summaryAudio = replacesReferenceAudio
    ? " while cloning the presenter voice from <Audio 1> to speak only the supplied dialogue"
    : reusesReferenceAudio
      ? " while reusing <Audio 1>"
      : "";
  const outputSoundscape = replacesReferenceAudio
    ? `${soundscape} Do not copy or repeat the original spoken words from <Audio 1>.`
    : reusesReferenceAudio
      ? "Reuse <Audio 1> as the synchronized output audio."
      : soundscape;
  const outputMusic = reusesReferenceAudio
    ? "Reuse any music contained in <Audio 1> as part of the synchronized source audio."
    : music;

  return [
    dialogue ? `exact_dialogue:\n${dialogue}` : "",
    `subject_definitions:\n${subjectDefinitions.join("\n") || "No supplied reference subject is required to appear in this shot."}`,
    `summary:\n${taskTypes} Create a single-shot target video using ${summarySubjects || "the described scene"}${summaryAudio}.`,
    `retention_analysis:\n${retention.join("\n") || "No supplied subject is required to appear in this shot; prioritize the described scene."}`,
    `detailed_description:\n${timeline}`,
    `overall_soundscape:\n${outputSoundscape}`,
    `non_diegetic_music:\n${outputMusic}`,
  ].join("\n\n");
}

function routeMiniMaxReferenceVideoAudio(
  workflow: Record<string, unknown>,
  generateReplacementDialogue: boolean,
): void {
  type WorkflowNode = { class_type?: unknown; inputs?: Record<string, unknown> };
  const nodes = workflow as Record<string, WorkflowNode>;
  const createVideo = Object.values(nodes).find((node) => node.class_type === "CreateVideo");
  if (!createVideo?.inputs) {
    throw new Error("MiniMax H3 reference-video workflow is missing its CreateVideo output node");
  }

  const audioNode = Object.entries(nodes).find(([, node]) => (
    node.class_type === (generateReplacementDialogue ? "VAEDecodeAudio" : "GetVideoComponents")
  ));
  if (!audioNode) {
    throw new Error(
      generateReplacementDialogue
        ? "MiniMax H3 reference-video workflow cannot output replacement dialogue because it has no VAEDecodeAudio node"
        : "MiniMax H3 reference-video workflow cannot preserve source audio because it has no GetVideoComponents node",
    );
  }

  createVideo.inputs.audio = [audioNode[0], generateReplacementDialogue ? 0 : 1];
}

function compilePrompt(
  modelFamily: string,
  characters: { id: string; name: string; promptDescription: string }[],
  setting: { name: string; promptDescription: string } | undefined,
  input: GenerationRequest,
): string {
  if (input.explicitReferenceImagesOnly) {
    characters = characters.map(character => ({
      ...character, promptDescription: "Use this production's explicit approved appearance reference; do not infer wardrobe from the shared character biography.",
    }));
  }
  if (modelFamily.trim().toLowerCase() !== "minimax h3") {
    return compileGenericPrompt(characters, setting, input);
  }
  return input.referenceVideoKey
    ? compileMiniMaxH3ReferenceVideoPrompt(characters, setting, input)
    : compileMiniMaxH3StandardPrompt(characters, setting, input);
}

/** Pure prompt compiler entry point for selected-reference regression tests. */
export function compileMiniMaxH3PromptForTest(
  characters: { id: string; name: string; promptDescription: string }[],
  setting: { name: string; promptDescription: string } | undefined,
  input: GenerationRequest,
): string {
  return compilePrompt("MiniMax H3", characters, setting, input);
}

/** Pure, mockable contract for continuity reference ordering. */
export function planContinuityReferenceSlots(
  mappings: ParameterMappings,
  approvedStillKeys: string[],
  canonicalCharacterKeys: string[],
  mandatoryReferenceImageCount = approvedStillKeys.length,
  explicitOnly = false,
): Array<{ field: string; storageKey: string }> {
  const fields = Object.keys(mappings)
    .filter((field) => /^referenceImage\d+$/.test(field))
    .sort((left, right) => Number(left.slice(14)) - Number(right.slice(14)));
  if (approvedStillKeys.length && !mappings.referenceImage1) {
    throw new Error("This workflow lacks referenceImage1 required by the approved continuity still");
  }
  if (mandatoryReferenceImageCount > fields.length) {
    throw new Error("This workflow does not have enough reference image slots for the approved still and assigned wardrobe references");
  }
  const keys = explicitOnly ? [...approvedStillKeys] : [...approvedStillKeys, ...canonicalCharacterKeys];
  // Imported fixed-arity graphs can retain connected LoadImage placeholders.
  // Repeating an authoritative input is safer than reviving a conflicting
  // library portrait or leaving a missing-file placeholder in that branch.
  if (explicitOnly && keys.length) while (keys.length < fields.length) keys.push(keys[0]);
  return keys
    .slice(0, fields.length)
    .map((storageKey, index) => ({ field: fields[index]!, storageKey }));
}

/** The voice snapshot, not cast order, is authoritative during local and Cloud completion. */
export function completionVoiceCharacterId(
  voiceCharacterId: string | null,
  castCharacterIds: string[],
): string | null {
  if (voiceCharacterId && !castCharacterIds.includes(voiceCharacterId)) {
    throw new Error("The saved voice speaker is not part of this generation cast");
  }
  return voiceCharacterId ?? castCharacterIds[0] ?? null;
}

export function compileLongFormPromptForTest(
  characters: { id: string; name: string; promptDescription: string }[],
  input: GenerationRequest,
): string {
  return compilePrompt("MiniMax H3", characters, undefined, input);
}

async function uploadMappedReferences(
  client: ComfyUIClient,
  mappings: ParameterMappings,
  characterIds: string[] = [],
  settingId?: string | null,
  referenceImageKeys: string[] = [],
  mandatoryReferenceImageCount?: number,
  explicitOnly = false,
): Promise<Record<string, string>> {
  const [characterAssets, settingAssets] = await Promise.all([
    characterIds.length
      ? db
        .select()
        .from(characterAssetsTable)
        .where(inArray(characterAssetsTable.characterId, characterIds))
        .orderBy(asc(characterAssetsTable.sortOrder))
      : Promise.resolve([]),
    settingId
      ? db
        .select()
        .from(settingAssetsTable)
        .where(eq(settingAssetsTable.settingId, settingId))
        .orderBy(asc(settingAssetsTable.sortOrder))
      : Promise.resolve([]),
  ]);
  const approvedStillAssets = referenceImageKeys.map((storageKey, index) => ({
    storageKey,
    originalName: `continuity-still-${index + 1}`,
    mimeType: storageKey.endsWith(".webp") ? "image/webp" : storageKey.match(/\.jpe?g$/i) ? "image/jpeg" : "image/png",
  }));
  const canonicalCharacterAssets = characterIds.flatMap((characterId) => {
    const first = (characterAssets as Array<{
      characterId: string;
      storageKey: string;
      originalName: string;
      mimeType: string;
      label?: string | null;
      angle?: string | null;
    }>).find((asset) => (
      asset.characterId === characterId
      && asset.label !== "wardrobe"
      && asset.angle !== "wardrobe"
    ));
    return first ? [first] : [];
  });
  // The reference mapping is positional. Keep approved continuity stills first;
  // canonical character references fill any remaining workflow capacity.
  const referenceAssets = new Map(
    [...approvedStillAssets, ...canonicalCharacterAssets].map((asset) => [asset.storageKey, asset]),
  );
  const fields: Array<readonly [string, { storageKey: string; originalName: string; mimeType: string }]> = [
    ...planContinuityReferenceSlots(
      mappings,
      referenceImageKeys,
      canonicalCharacterAssets.map((asset) => asset.storageKey),
      mandatoryReferenceImageCount,
      explicitOnly,
    ).map(({ field, storageKey }) => [field, referenceAssets.get(storageKey)!] as const),
    ...settingAssets.map((asset, index) => [`settingImage${index + 1}`, asset] as const),
  ];
  const mapped: Record<string, string> = {};
  for (const [field, asset] of fields) {
    if (!mappings[field]) continue;
    const uploaded = await client.uploadImage({
      name: asset.originalName,
      mimeType: asset.mimeType,
      bytes: await mediaStorage.readBuffer(asset.storageKey),
    });
    mapped[field] = uploaded.name;
  }
  return mapped;
}

async function selectedVoiceSpeaker(jobId: string, voiceCharacterId: string | null) {
  // Both local and Cloud completion call this shared resolver. The persisted
  // explicit speaker wins over cast order, and a corrupt snapshot fails closed.
  const speakers = await db.select({
    id: charactersTable.id,
    voiceStorageKey: charactersTable.voiceStorageKey,
    voiceConsentAt: charactersTable.voiceConsentAt,
  }).from(generationCharactersTable)
    .innerJoin(charactersTable, eq(generationCharactersTable.characterId, charactersTable.id))
    .where(eq(generationCharactersTable.generationJobId, jobId))
    .orderBy(asc(generationCharactersTable.sortOrder))
  const selectedId = completionVoiceCharacterId(voiceCharacterId, speakers.map((speaker) => speaker.id));
  return speakers.find((speaker) => speaker.id === selectedId);
}

type ComfyOutputFile = {
  filename?: unknown;
  subfolder?: unknown;
  type?: unknown;
};

function chooseOutput(
  history: Record<string, unknown>,
  promptId: string,
): { filename: string; subfolder: string; type: string } | null {
  const records = Object.values(history);
  const requested = history[promptId] ?? (records.length === 1 ? records[0] : null);
  if (!requested || typeof requested !== "object" || Array.isArray(requested)) return null;
  const outputs = (requested as { outputs?: unknown }).outputs;
  if (!outputs || typeof outputs !== "object" || Array.isArray(outputs)) return null;
  for (const output of Object.values(outputs)) {
    if (!output || typeof output !== "object" || Array.isArray(output)) continue;
    for (const collectionName of ["gifs", "videos", "images"]) {
      const collection = (output as Record<string, unknown>)[collectionName];
      if (!Array.isArray(collection)) continue;
      for (const file of collection as unknown[]) {
        if (!file || typeof file !== "object" || Array.isArray(file)) continue;
        const candidate = file as ComfyOutputFile;
        if (typeof candidate.filename === "string" && candidate.filename.match(/\.(mp4|webm|mov|mkv)$/i)) {
          return {
            filename: candidate.filename,
            subfolder: typeof candidate.subfolder === "string" ? candidate.subfolder : "",
            type: typeof candidate.type === "string" ? candidate.type : "output",
          };
        }
      }
    }
  }
  return null;
}

function chooseQualityOutput(
  nodeId: string,
  history: Record<string, unknown>,
  promptId: string,
): { filename: string; subfolder: string; type: string } | null {
  const records = Object.values(history);
  const requested = history[promptId] ?? (records.length === 1 ? records[0] : null);
  const outputs = requested && typeof requested === "object" ? (requested as { outputs?: Record<string, unknown> }).outputs : undefined;
  const node = outputs?.[nodeId] as { images?: ComfyOutputFile[] } | undefined;
  const file = node?.images?.find(image => typeof image?.filename === "string" && /\.png$/i.test(image.filename));
  return file ? {
    filename: file.filename as string,
    subfolder: typeof file.subfolder === "string" ? file.subfolder : "",
    type: typeof file.type === "string" ? file.type : "output",
  } : null;
}

export async function resumeActiveGenerations(): Promise<void> {
  const terminalCloudJobs = await db
    .select()
    .from(generationJobsTable)
    .where(and(
      eq(generationJobsTable.provider, "FAL"),
      inArray(generationJobsTable.status, ["COMPLETED", "FAILED", "CANCELLED"]),
    ));
  for (const job of terminalCloudJobs) {
    if (!hasFalSpendLifecycle(job.providerTaskMetadata)) continue;
    if (job.status === "CANCELLED" && ["topaz-upscale", "video-cleanup"].includes(String(job.providerTaskMetadata.operation))
      && job.providerRequestId && !job.providerTaskMetadata.cancellationConfirmed) {
      try {
        await new FalQueueClient(job.providerTaskMetadata.operation === "video-cleanup" ? "video-cleanup" : "topaz-upscale").cancel(falEndpointsFromMetadata(job.providerTaskMetadata));
        await db.update(generationJobsTable).set({
          providerTaskMetadata: { ...job.providerTaskMetadata, cancellationRequested: true, cancellationConfirmed: true },
        }).where(eq(generationJobsTable.id, job.id));
      } catch (error) {
        logger.warn({ err: error, jobId: job.id }, "Topaz cancellation is still unconfirmed");
      }
    }
    if (job.status === "COMPLETED" || latestFalStatus(job.providerTaskMetadata) === "COMPLETED") {
      await settleVideoSpendIfReserved(
        job.id,
        "estimated",
        "Cloud completion was confirmed by durable job metadata.",
      );
    } else if (
      job.providerRequestId
      || (
        job.providerTaskMetadata.submissionIntent === true
        && !["not-submitted", "rejected"].includes(
          String(job.providerTaskMetadata.submissionOutcome ?? ""),
        )
      )
    ) {
      await settleVideoSpendIfReserved(
        job.id,
        "uncertain",
        "Paid Cloud execution cannot be ruled out for this terminal job.",
      );
    } else {
      await settleVideoSpendIfReserved(
        job.id,
        "released",
        "Durable job metadata confirms the Cloud request was never submitted.",
      );
    }
  }
  const jobs = await db
    .select()
    .from(generationJobsTable)
    .where(inArray(generationJobsTable.status, ["QUEUED", "RUNNING", "DOWNLOADING"]));
  for (const job of jobs) {
    if (job.providerTaskMetadata.operation === "garment-studio") continue;
    if (job.provider === "FAL" && job.providerModelId && job.providerRequestId) {
      const model = falModelFromEndpoint(job.providerModelId);
      if (model) {
        try {
          const endpoints = falEndpointsFromMetadata(job.providerTaskMetadata);
          void monitorFalGeneration(job.id, new FalQueueClient(model), job.providerRequestId, endpoints);
        } catch (error) {
          logger.error({ err: error, jobId: job.id }, "Cannot resume Cloud generation with invalid queue endpoints");
          const [failed] = await db.update(generationJobsTable).set({
            status: "FAILED",
            errorMessage: error instanceof Error ? cloudProviderErrorDetail(error.message) : "Invalid Cloud queue endpoints",
            failedAt: new Date(),
          }).where(and(
            eq(generationJobsTable.id, job.id),
            inArray(generationJobsTable.status, activeGenerationStatuses),
          )).returning({ id: generationJobsTable.id });
          if (failed) {
            await settleVideoSpendIfReserved(
              job.id,
              "uncertain",
              "Cloud accepted the job, but its persisted queue receipt could not be recovered.",
            );
          }
        }
      }
      continue;
    }
    if (!job.comfyPromptId || !job.comfyServerId) continue;
    const [server] = await db
      .select()
      .from(comfyServersTable)
      .where(liveWorkerById(job.comfyServerId));
    if (!server) {
      logger.warn({ jobId: job.id, serverId: job.comfyServerId }, "Cannot resume generation: ComfyUI server is missing");
      await db.update(generationJobsTable).set({
        status: "FAILED",
        currentNode: null,
        errorMessage: "The ComfyUI server assigned to this generation no longer exists.",
        failedAt: new Date(),
      }).where(and(eq(generationJobsTable.id, job.id), inArray(generationJobsTable.status, activeGenerationStatuses)));
      continue;
    }
    void monitorGeneration(job.id, new ComfyUIClient(server), job.comfyPromptId);
  }
  const interruptedCloudJobs = await db
    .select({
      id: generationJobsTable.id,
      providerTaskMetadata: generationJobsTable.providerTaskMetadata,
    })
    .from(generationJobsTable)
    .where(and(
      eq(generationJobsTable.provider, "FAL"),
      eq(generationJobsTable.status, "UPLOADING"),
      sql`${generationJobsTable.providerRequestId} IS NULL`,
    ));
  for (const job of interruptedCloudJobs) {
    const wasSubmitted = job.providerTaskMetadata.submissionIntent === true
      && !["not-submitted", "rejected"].includes(
        String(job.providerTaskMetadata.submissionOutcome ?? ""),
      );
    await settleVideoSpendIfReserved(
      job.id,
      wasSubmitted ? "uncertain" : "released",
      wasSubmitted
        ? "Cloud submission was interrupted before its acceptance outcome could be persisted."
        : "Durable job metadata confirms the Cloud request was never submitted.",
    );
  }
  await db
    .update(generationJobsTable)
    .set({ status: "FAILED", errorMessage: "Generation submission was interrupted before the provider returned a request ID.", failedAt: new Date() })
    .where(and(
      eq(generationJobsTable.status, "UPLOADING"),
      sql`${generationJobsTable.comfyPromptId} IS NULL`,
      sql`${generationJobsTable.providerRequestId} IS NULL`,
    ));
}

export async function createAndSubmitGeneration(input: GenerationRequest): Promise<GenerationJob> {
  if (input.referenceVideoKey && !input.referenceVideoKey.startsWith(`tenants/${input.tenantId}/`)) {
    const [tenant] = await db.select({ isDefault: tenantsTable.isDefault })
      .from(tenantsTable)
      .where(eq(tenantsTable.id, input.tenantId))
      .limit(1);
    if (input.referenceVideoKey.startsWith("tenants/") || !tenant?.isDefault) {
      throw new ResourceNotFoundError("Reference video not found");
    }
  }
  if (input.referenceImageKeys?.some((key) => !key.startsWith(`tenants/${input.tenantId}/`))) {
    throw new ResourceNotFoundError("Continuity reference image not found");
  }
  if ((input.klingElements?.length || input.klingCfgScale !== undefined) && (input.provider !== "FAL" || input.model !== "kling-v3-standard")) {
    throw new Error("Kling elements and CFG scale require the Kling 3 Standard Cloud model");
  }
  const klingImageKeys = (input.klingElements ?? []).flatMap((element) => [
    element.frontalImageKey,
    ...(element.referenceImageKeys ?? []),
  ]);
  const ownedReferenceMediaKeys = [
    ...(input.referenceVideoKeys ?? []),
    ...(input.referenceAudioKeys ?? []),
    ...(input.startFrameKey ? [input.startFrameKey] : []),
    ...(input.endFrameKey ? [input.endFrameKey] : []),
    ...klingImageKeys,
  ];
  if (ownedReferenceMediaKeys.some((key) => !isTenantGenerationReferenceKey(key, input.tenantId))) {
    throw new ResourceNotFoundError("Reference media not found");
  }
  if (new Set(ownedReferenceMediaKeys).size !== ownedReferenceMediaKeys.length) {
    throw new Error("A reference media file cannot be selected more than once");
  }
  if (
    (input.referenceImageKeys?.length ?? 0) > 30
    || (input.referenceVideoKeys?.length ?? 0) > 10
    || (input.referenceAudioKeys?.length ?? 0) > 10
  ) {
    throw new Error("Seedance accepts at most 30 image, 10 video, and 10 audio references");
  }
  for (const key of ownedReferenceMediaKeys) {
    try {
      const file = await mediaStorage.readGenerationReferenceMedia(key);
      const expectedGroup = input.referenceVideoKeys?.includes(key) ? "video/"
        : input.referenceAudioKeys?.includes(key) ? "audio/" : "image/";
      if (!file.mimeType.startsWith(expectedGroup)) throw new Error("Reference media has the wrong media type");
    } catch {
      throw new ResourceNotFoundError("Reference media not found");
    }
  }
  for (const key of input.referenceImageKeys ?? []) {
    try {
      if (key.includes("/generation-references/")) {
        if (!isTenantGenerationReferenceKey(key, input.tenantId)) {
          throw new Error("Reference image not owned by tenant");
        }
        const file = await mediaStorage.readGenerationReferenceMedia(key);
        if (!file.mimeType.startsWith("image/")) throw new Error("Reference media has the wrong media type");
      } else {
        await mediaStorage.readBuffer(key);
      }
    } catch {
      throw new ResourceNotFoundError("Reference image not found");
    }
  }
  const [foundCharacters, setting] = await Promise.all([
    input.characterIds?.length
      ? db.select().from(charactersTable).where(and(
        inArray(charactersTable.id, input.characterIds),
        eq(charactersTable.tenantId, input.tenantId),
      ))
      : Promise.resolve([]),
    input.settingId
      ? db.select().from(settingsTable).where(and(
        eq(settingsTable.id, input.settingId),
        eq(settingsTable.tenantId, input.tenantId),
      ))
      : Promise.resolve([]),
  ]);
  const charactersById = new Map(foundCharacters.map((character) => [character.id, character]));
  const characters = (input.characterIds ?? [])
    .map((id) => charactersById.get(id))
    .filter((character): character is typeof foundCharacters[number] => Boolean(character))
    .map((character) => input.characterNames?.[character.id]?.trim()
      ? { ...character, name: input.characterNames[character.id].trim() }
      : character);
  const wantsReferenceVideo = Boolean(input.referenceVideoKey);
  assertOwnedAssetSelections({
    characterIds: input.characterIds ?? [],
    foundCharacterIds: foundCharacters.map((character) => character.id),
    settingId: input.settingId,
    settingFound: Boolean(setting[0]),
    message: "One or more selected studio assets no longer exist",
  });
  if (input.voiceCloningEnabled) {
    if (!input.dialogue?.trim()) {
      throw new Error("Voice cloning requires dialogue");
    }
    const speaker = input.speakerCharacterId
      ? characters.find((character) => character.id === input.speakerCharacterId)
      : characters[0];
    if (!speaker?.voiceStorageKey || !speaker.voiceConsentAt) {
      throw new Error("Voice cloning requires the selected speaker Character to have a consented voice sample");
    }
  }
  if ((input.provider ?? "COMFYUI") === "FAL") {
    return createAndSubmitFalGeneration(input, characters, setting[0]);
  }
  if (
    input.seedanceTask
    || input.referenceVideoKeys?.length
    || input.referenceAudioKeys?.length
  ) {
    throw new Error("These reference modes are supported only by Seedance Cloud generations");
  }
  const workflows = await db
    .select()
    .from(workflowTemplatesTable)
    .where(and(eq(workflowTemplatesTable.generationMode, input.generationMode), eq(workflowTemplatesTable.active, true)))
    .orderBy(desc(workflowTemplatesTable.version));
  if (input.startFrameKey && !workflows.some(w => (w.mappings as ParameterMappings).firstFrame)) {
    throw new Error("This local workflow has no explicit firstFrame mapping for shot continuation. Import a compatible image-to-video workflow.");
  }
  if (input.endFrameKey && !workflows.some(w => (w.mappings as ParameterMappings).lastFrame)) {
    throw new Error("This local workflow has no lastFrame mapping. Select a first/last-frame workflow.");
  }
  const inputTypeWorkflows = workflows.filter((candidate) => (
    wantsReferenceVideo
      ? Boolean(candidate.apiWorkflow && (candidate.mappings as ParameterMappings).referenceVideo)
      : Boolean(candidate.apiWorkflow && !(candidate.mappings as ParameterMappings).referenceVideo)
  ));
  if (inputTypeWorkflows.length === 0) {
    throw new Error(wantsReferenceVideo
      ? "No active workflow accepting a reference video is configured for this generation mode"
      : "No active prompt-only workflow is configured for this generation mode");
  }
  const compatibleWorkflows = inputTypeWorkflows.filter((candidate) => {
    const required = getWorkflowReferenceRequirements(candidate.apiWorkflow, candidate.mappings);
    return (!input.startFrameKey || Boolean((candidate.mappings as ParameterMappings).firstFrame))
      && (!input.endFrameKey || Boolean((candidate.mappings as ParameterMappings).lastFrame))
      && (!required.requiresCharacterReferences || characters.length > 0 || Boolean(input.referenceImageKeys?.length))
      && (!required.requiresSettingReference || setting.length > 0)
      && (!input.referenceImageKeys?.length || Boolean((candidate.mappings as ParameterMappings).referenceImage1))
      && (!input.mandatoryReferenceImageCount || Object.keys(candidate.mappings)
        .filter((field) => /^referenceImage\d+$/.test(field)).length >= input.mandatoryReferenceImageCount);
  });
  if (inputTypeWorkflows.length > 0 && compatibleWorkflows.length === 0) {
    throw new Error("This pipeline requires reference inputs. Choose a prompt-only pipeline or add the required references.");
  }
  if (input.referenceImageKeys?.length && !compatibleWorkflows.some((candidate) =>
    Boolean((candidate.mappings as ParameterMappings).referenceImage1),
  )) {
    throw new Error("No active workflow supports the approved continuity still reference");
  }
  const servers = await db.select().from(comfyServersTable).where(liveWorker());
  const requestedServer = input.preferredServerId
    ? servers.find((server) => server.id === input.preferredServerId)
    : undefined;
  const candidates = compatibleWorkflows.flatMap((candidate, workflowIndex) =>
    servers
      .filter((server) => (
        server.enabled &&
        server.status === "ONLINE" &&
        hasRequiredTags(server.tags, candidate.compatibleServerTags)
      ))
      .map((server) => ({ workflow: candidate, server, workflowIndex })),
  );
  const eligible = candidates.filter(({ server }) => !input.longFormShotId || !input.preferredServerId || server.id === input.preferredServerId);
  // The long-form scheduler has already probed its preferred worker. Recheck
  // that single worker under lock rather than silently switching assignments.
  const blocks = input.longFormShotId && input.preferredServerId
    ? null : await workerBlocks(eligible.map(({ server }) => server));
  const selected = eligible
    .filter(({ server }) => !blocks || blocks.get(server.id) === null)
    .sort((a, b) => (
      Number(a.server.id !== requestedServer?.id) - Number(b.server.id !== requestedServer?.id) ||
      a.server.priority - b.server.priority ||
      a.workflowIndex - b.workflowIndex
    ))[0];
  const workflow = selected?.workflow ?? compatibleWorkflows[0];
  if (!workflow?.apiWorkflow) {
    throw new Error("No active imported API workflow is configured for this generation mode");
  }
  const isLtx25Workflow = workflow.modelFamily.trim().toLowerCase() === "ltx 2.5";
  const durationLimit = localVideoDurationLimit(workflow.modelFamily, input.fps);
  if (input.durationSeconds > durationLimit) {
    throw new Error(`${workflow.modelFamily} supports up to ${durationLimit} seconds per clip in this app at ${input.fps} fps.`);
  }
  const isMiniMaxH3Workflow = workflow.modelFamily.trim().toLowerCase() === "minimax h3";
  const apiWorkflow = workflow.apiWorkflow;
  if (!apiWorkflow) {
    throw new Error("No active imported API workflow is configured for this generation mode");
  }
  const h3Geometry = isMiniMaxH3Workflow
    ? normalizeMiniMaxH3SubmissionGeometry(input)
    : null;
  if (isMiniMaxH3Workflow) {
    validateMiniMaxH3WorkflowCapabilities(
      apiWorkflow,
      workflow.mappings as ParameterMappings,
    );
  }
  const outputWidth = isLtx25Workflow
    ? normalizeLtx25OutputDimension(input.width)
    : h3Geometry?.width ?? input.width;
  const outputHeight = isLtx25Workflow
    ? normalizeLtx25OutputDimension(input.height)
    : h3Geometry?.height ?? input.height;
  if ((workflow.mappings as ParameterMappings).referenceVideo && !input.referenceVideoKey) {
    throw new Error("No active workflow without reference-video input is configured for this generation mode");
  }
  const server = selected?.server;
  if (!server) {
    const compatibleServerNames = [...new Set(candidates.map(({ server: candidate }) => candidate.displayName))];
    if (compatibleServerNames.length > 0) {
      throw new Error(`All compatible GPUs are at their safe render capacity: ${compatibleServerNames.join(", ")}.`);
    }
    throw new Error("No healthy, compatible ComfyUI server is available. Configure and test a server first.");
  }
  if (isMiniMaxH3Workflow) {
    validateMiniMaxH3WorkerModelPair(apiWorkflow, server.tags);
  }
  try {
    return await withServerSlotLock(server.id, async () => {
    const currentServer = await getAssignableWorker(server.id);
    if (!currentServer) {
      throw new Error("The selected GPU worker is no longer available. Try again with a live, enabled worker.");
    }
    // Refresh capacity and connection configuration under the reservation lock.
    Object.assign(server, currentServer);
    const blocked = await workerBlock(server);
    if (blocked) throw new Error(`${server.displayName} is at its safe render capacity: ${blocked}.`);
  const compiledPrompt = compilePrompt(workflow.modelFamily, characters, setting[0], input);
    const frameCount = h3Geometry?.frameCount ?? Math.round(input.durationSeconds * input.fps);
  const [job] = await db
    .insert(generationJobsTable)
    .values({
      tenantId: input.tenantId,
      createdByUserId: input.createdByUserId,
      title: characters[0]?.name && setting[0]?.name
        ? `${characters[0].name} — ${setting[0].name}`
        : characters[0]?.name ?? setting[0]?.name ?? workflow.modelFamily,
      status: "UPLOADING",
      workflowTemplateId: workflow.id,
      longFormShotId: input.longFormShotId ?? null,
      comfyServerId: server.id,
      prompt: input.prompt,
      compiledPrompt,
      dialogue: input.dialogue?.trim() ?? "",
      negativePrompt: input.negativePrompt ?? null,
      width: outputWidth,
      height: outputHeight,
      fps: input.fps,
      frameCount,
      durationSeconds: input.durationSeconds,
      seed: input.seedMode === "FIXED" && input.seed != null ? Math.floor(input.seed) : null,
      generationMode: input.generationMode,
      qualityPreset: input.qualityPreset,
      provider: "COMFYUI",
      providerTaskMetadata: composerRestoreMetadata(input),
      voiceCloningEnabled: input.voiceCloningEnabled ?? false,
      voiceCharacterId: input.speakerCharacterId ?? null,
      referenceImageKeys: input.referenceImageKeys ?? [],
    })
    .returning();
  await input.onJobCreated?.(job);
  if (characters.length > 0) {
    const voiceFirstCharacters = [...characters].sort((left, right) =>
      Number(right.id === input.speakerCharacterId) - Number(left.id === input.speakerCharacterId),
    );
    await db.insert(generationCharactersTable).values(
      voiceFirstCharacters.map((character, index) => ({ generationJobId: job.id, characterId: character.id, sortOrder: index })),
    );
  }
  if (setting[0]) {
    await db.insert(generationSettingsTable).values({ generationJobId: job.id, settingId: setting[0].id });
  }
  try {
    const client = new ComfyUIClient(server);
    const assetParameters = await uploadMappedReferences(
      client,
      workflow.mappings as ParameterMappings,
      input.characterIds,
      input.settingId,
      input.referenceImageKeys,
      input.mandatoryReferenceImageCount,
      input.explicitReferenceImagesOnly,
    );
    const requiredReferences = getWorkflowReferenceRequirements(apiWorkflow, workflow.mappings);
    if (input.startFrameKey) {
      const uploaded = await client.uploadImage({
        name: "production-first-frame.png",
        mimeType: "image/png",
        bytes: await mediaStorage.readBuffer(input.startFrameKey),
      });
      assetParameters.firstFrame = uploaded.name;
    }
    if (input.endFrameKey) {
      const uploaded = await client.uploadImage({
        name: "generation-last-frame.png",
        mimeType: "image/png",
        bytes: await mediaStorage.readBuffer(input.endFrameKey),
      });
      assetParameters.lastFrame = uploaded.name;
    }
    if (
      requiredReferences.requiresCharacterReferences &&
      !Object.keys(assetParameters).some((field) => /^referenceImage\d+$/.test(field))
    ) {
      throw new Error("This imported image-conditioned workflow needs an input image. Choose a text-to-video pipeline to render without one.");
    }
    if (
      requiredReferences.requiresSettingReference &&
      !Object.keys(assetParameters).some((field) => /^settingImage\d+$/.test(field))
    ) {
      throw new Error("Select an environment with a reference image for this pipeline.");
    }
    const referenceVideo = input.referenceVideoKey
      ? await mediaStorage.readReferenceVideo(input.referenceVideoKey)
      : null;
    const referenceVideoParameters = referenceVideo
      ? { referenceVideo: (await client.uploadVideo(referenceVideo)).name }
      : {};
    const submittedWorkflow = buildWorkflow(apiWorkflow, workflow.mappings as ParameterMappings, {
      prompt: compiledPrompt,
      negativePrompt: input.negativePrompt,
      width: outputWidth,
      height: outputHeight,
      frames: frameCount,
      durationSeconds: input.durationSeconds,
      fps: input.fps,
      seed: input.seedMode === "FIXED" ? input.seed ?? 0 : Math.floor(Math.random() * 2_147_483_647),
      ...assetParameters,
      ...referenceVideoParameters,
    });
    if (referenceVideo && workflow.modelFamily.trim().toLowerCase() === "minimax h3") {
      routeMiniMaxReferenceVideoAudio(
        submittedWorkflow,
        Boolean(input.voiceCloningEnabled && input.dialogue?.trim()),
      );
    }
    if (input.longFormShotId) {
      const config = shotConfig(workflow.modelFamily, outputWidth, outputHeight, submittedWorkflow);
      const quality = await startQuality(input.longFormShotId, config, outputWidth, outputHeight,
        input.startFrameKey, input.startFrameSource ? input.referenceImageKeys?.[0] : undefined);
      if (!addQualityOutputs(submittedWorkflow, frameCount)) {
        quality.notes.push("No accessible decoded image batch in this workflow.");
      }
      await db.update(generationJobsTable).set({
        providerTaskMetadata: sql`${generationJobsTable.providerTaskMetadata} || ${JSON.stringify({ quality })}::jsonb`,
      }).where(eq(generationJobsTable.id, job.id));
    }
    const submitted = await client.submitWorkflow(submittedWorkflow, job.id);
    const [queuedJob] = await db
      .update(generationJobsTable)
      .set({ status: "QUEUED", comfyPromptId: submitted.prompt_id, queuedAt: new Date() })
      .where(eq(generationJobsTable.id, job.id))
      .returning();
    void monitorGeneration(job.id, client, submitted.prompt_id);
    return queuedJob;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Generation submission failed";
    await db
      .update(generationJobsTable)
      .set({ status: "FAILED", errorMessage: message, failedAt: new Date() })
      .where(eq(generationJobsTable.id, job.id));
    throw error;
  }
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (!input.longFormShotId && input.preferredServerId && (message.includes("safe render capacity") || message.includes("being reserved by another render"))) {
      logger.info(
        { preferredServerId: input.preferredServerId, rejectedServer: server.displayName },
        "GPU unavailable; retrying generation on another compatible server",
      );
      return createAndSubmitGeneration({ ...input, preferredServerId: undefined });
    }
    throw error;
  }
}

async function referenceImageDataUri(key: string): Promise<string> {
  const { mimeType, bytes } = await mediaStorage.readGenerationReferenceMedia(key);
  if (!mimeType.startsWith("image/")) throw new Error("Seedance frame guidance requires an image file");
  return `data:${mimeType};base64,${bytes.toString("base64")}`;
}

async function createAndSubmitFalGeneration(
  input: GenerationRequest,
  characters: Array<typeof charactersTable.$inferSelect>,
  setting: typeof settingsTable.$inferSelect | undefined,
): Promise<GenerationJob> {
  if (!input.model || !(input.model in falModels)) {
    throw new Error("A supported Cloud model is required");
  }
  if (input.referenceVideoKey) {
    throw new Error("Legacy referenceVideoKey is not accepted for Cloud generations; upload and select it as Seedance reference media");
  }
  if (!process.env.FAL_KEY?.trim()) {
    throw new FalHttpError("FAL_KEY is not configured", null, false);
  }
  const model = input.model;
  if (model === "gemini-omni-flash" && input.nativeAudioEnabled === false) {
    throw new FalHttpError("Gemini Omni Flash always generates audio; audio cannot be disabled", null, false);
  }
  if (model === "gemini-omni-flash" && input.seedMode === "FIXED") {
    throw new FalHttpError("Gemini Omni Flash does not support a fixed seed", null, false);
  }
  if (input.outputFormat && !model.startsWith("seedance") && model !== "kling-o3-edit") {
    throw new Error("Output format selection is available for Seedance only");
  }
  const outputDurationMetadata = falOutputDurationMetadata(model, input.seedanceTask);
  const explicitImages = (input.referenceImageKeys ?? []).filter((key) =>
    key.includes("/generation-references/"),
  );
  const continuityImages = (input.referenceImageKeys ?? []).filter((key) =>
    !key.includes("/generation-references/"),
  );
  const klingImageKeys = (input.klingElements ?? []).flatMap((element) => [
    element.frontalImageKey,
    ...(element.referenceImageKeys ?? []),
  ]);
  const referenceModel = model in falSeedanceReferenceModels || model === "kling-v3-standard" || model === "veo-3.1-fast"
    ? model as SeedanceReferenceModel | "kling-v3-standard" | "veo-3.1-fast"
    : null;
  const referenceAssets = referenceModel && !input.explicitReferenceImagesOnly
    ? planSeedanceReferences(
      characters,
      characters.length
        ? await db.select().from(characterAssetsTable)
          .where(inArray(characterAssetsTable.characterId, characters.map((character) => character.id)))
          .orderBy(asc(characterAssetsTable.sortOrder))
        : [],
      setting,
      setting
        ? await db.select().from(settingAssetsTable)
          .where(eq(settingAssetsTable.settingId, setting.id))
          .orderBy(asc(settingAssetsTable.sortOrder))
        : [],
      referenceModel,
      explicitImages.length + continuityImages.length + (input.klingElements?.length ?? 0),
    )
    : [];
  const totalReferenceCount = explicitImages.length
    + (input.referenceVideoKeys?.length ?? 0)
    + (input.referenceAudioKeys?.length ?? 0)
    + referenceAssets.length
    + continuityImages.length
    + klingImageKeys.length
    + Number(Boolean(input.startFrameKey))
    + Number(Boolean(input.endFrameKey));
  if (totalReferenceCount > 50) throw new Error("Cloud accepts at most 50 total image, video, and audio references");
  if ((input.referenceAudioKeys?.length ?? 0) > 0 && explicitImages.length + continuityImages.length + referenceAssets.length + (input.referenceVideoKeys?.length ?? 0) === 0) {
    throw new Error("Seedance audio references require at least one image or video reference");
  }
  // Data URIs let the provider fetch private character images without making
  // tenant media publicly accessible. Never persist these data URIs to the job.
  const cloudImageUrl = async (key: string) => {
    const isPrivateUpload = key.includes("/generation-references/");
    const media = isPrivateUpload ? await mediaStorage.readGenerationReferenceMedia(key) : null;
    const bytes = media?.bytes ?? await mediaStorage.readBuffer(key);
    const extension = key.split(".").at(-1)?.toLowerCase();
    const mimeType = media?.mimeType ?? (extension === "png" ? "image/png" : extension === "webp" ? "image/webp" : "image/jpeg");
    if (!["image/png", "image/jpeg", "image/webp"].includes(mimeType)) throw new Error("Cloud reference images must be PNG, JPEG, or WebP");
    if (model === "kling-v3-standard" && mimeType === "image/webp") throw new Error("Kling 3 reference images must be JPEG or PNG");
    const keyValue = process.env.FAL_KEY?.trim();
    if (!keyValue) throw new FalHttpError("FAL_KEY is not configured", null, false);
    const url = await uploadFalStorageFile(bytes, mimeType, key.split("/").at(-1) ?? "reference-image", keyValue);
    if ((model === "seedance-2.5" && input.seedanceTask === "editing") || model === "kling-o3-edit") await verifyFalStorageRead(url);
    return url;
  };
  const referenceVideoKeys = input.referenceVideoKeys ?? [];
  const referenceAudioKeys = input.referenceAudioKeys ?? [];
  const modelId = selectFalGenerationEndpoint(model, {
    hasStartFrame: Boolean(input.startFrameKey),
    hasEndFrame: Boolean(input.endFrameKey),
    imageCount: referenceAssets.length + explicitImages.length + continuityImages.length + (input.klingElements?.length ?? 0),
    videoCount: referenceVideoKeys.length,
    audioCount: referenceAudioKeys.length,
    task: input.seedanceTask,
  });
  if (modelId === falVeoImageModels.reference && (input.negativePrompt || input.seedMode === "FIXED")) {
    throw new FalHttpError("Veo reference-to-video does not support a negative prompt or fixed seed", null, false);
  }
  if (model.startsWith("seedance") && (input.negativePrompt || input.seedMode === "FIXED")) {
    throw new FalHttpError("Seedance does not support a negative prompt or fixed seed", null, false);
  }
  if (model === "kling-v3-standard" && input.seedMode === "FIXED") {
    throw new FalHttpError("Kling 3 Standard does not support a fixed seed", null, false);
  }
  if (input.klingElements?.length && !input.startFrameKey) {
    throw new FalHttpError("Kling elements require a start frame", null, false);
  }
  const imageUrls = usesInlineSeedanceImages(model, input.seedanceTask) ? [
    ...(referenceAssets.length ? await seedanceReferenceInput(referenceAssets) : []),
    ...await Promise.all([...continuityImages, ...explicitImages].map(async (key) => {
      const isPrivateUpload = key.includes("/generation-references/");
      const bytes = isPrivateUpload
        ? (await mediaStorage.readGenerationReferenceMedia(key)).bytes
        : await mediaStorage.readBuffer(key);
      const extension = key.split(".").at(-1)?.toLowerCase();
      const mimeType = extension === "png" ? "image/png" : extension === "webp" ? "image/webp" : "image/jpeg";
      return `data:${mimeType};base64,${bytes.toString("base64")}`;
    })),
  ] : await Promise.all([...referenceAssets.map((asset) => asset.storageKey), ...continuityImages, ...explicitImages].map(cloudImageUrl));
  const imageReferenceKeysForLimits = [
    ...referenceAssets.map((asset) => asset.storageKey),
    ...(input.referenceImageKeys ?? []),
    ...(input.startFrameKey ? [input.startFrameKey] : []),
    ...(input.endFrameKey ? [input.endFrameKey] : []),
    ...klingImageKeys,
  ];
  const imageStats = await Promise.all(imageReferenceKeysForLimits.map(async (key) => ({
    sizeBytes: key.includes("/generation-references/")
      ? (await mediaStorage.readGenerationReferenceMedia(key)).bytes.length
      : (await mediaStorage.readBuffer(key)).length,
  })));
  const videoStats = await Promise.all((input.referenceVideoKeys ?? []).map(async (key) => {
    const { bytes } = await mediaStorage.readGenerationReferenceMedia(key);
    return { sizeBytes: bytes.length, ...await probeVideoMediaProperties(bytes) };
  }));
  const audioStats = await Promise.all((input.referenceAudioKeys ?? []).map(async (key) => {
    const { bytes } = await mediaStorage.readGenerationReferenceMedia(key);
    return { sizeBytes: bytes.length, durationSeconds: await probeMediaDuration(bytes) };
  }));
  validateFalReferenceMediaLimits(model, {
    images: imageStats,
    videos: videoStats,
    audios: audioStats,
  }, input.seedanceTask);
  const toFalMediaUrl = async (key: string) => {
    const { mimeType, bytes } = await mediaStorage.readGenerationReferenceMedia(key);
    if (!mimeType.startsWith("video/") && !mimeType.startsWith("audio/")) {
      throw new Error("Only private video and audio references are uploaded to the Cloud media store");
    }
    const keyValue = process.env.FAL_KEY?.trim();
    if (!keyValue) throw new FalHttpError("FAL_KEY is not configured", null, false);
    const url = await uploadFalStorageFile(bytes, mimeType, key.split("/").at(-1) ?? "reference-media", keyValue);
    if ((model === "seedance-2.5" && input.seedanceTask === "editing") || model === "kling-o3-edit") await verifyFalStorageRead(url);
    return url;
  };
  const referenceVideoDuration = videoStats.reduce((total, video) => total + video.durationSeconds, 0);
  const referenceAudioDuration = audioStats.reduce((total, audio) => total + audio.durationSeconds, 0);
  const basePrompt = compileGenericPrompt(characters, setting, input);
  const describedReferences = [
    ...referenceAssets.map((asset) => `appearance reference for ${asset.subject}`),
    ...[...continuityImages, ...explicitImages].map(() => "additional selected image reference"),
    ...(input.klingElements ?? []).map(() => "selected multi-view element"),
  ];
  const compiledPrompt = model.startsWith("seedance")
    ? seedanceReferencePrompt(basePrompt, referenceAssets)
    : describedReferences.length
      ? `${describedReferences.map((description, index) =>
        `${model === "kling-v3-standard" ? `@Element${index + 1}` : `Reference image ${index + 1}`} is the ${description}.`
      ).join("\n")}\n${basePrompt}`
      : basePrompt;
  const normalized = normalizeFalRequest(model, {
    prompt: compiledPrompt,
    negativePrompt: input.negativePrompt,
    width: input.width,
    height: input.height,
    durationSeconds: input.durationSeconds,
    fps: input.fps,
    qualityPreset: input.qualityPreset,
    aspectRatio: input.aspectRatio,
    outputResolution: input.outputResolution,
    seed: input.seedMode === "FIXED" ? input.seed : null,
    nativeAudioEnabled: input.nativeAudioEnabled,
    dialogue: input.dialogue,
    seedanceTask: input.seedanceTask,
    ...(input.startFrameKey ? {
      startFrameUrl: model.startsWith("seedance") ? await referenceImageDataUri(input.startFrameKey) : await cloudImageUrl(input.startFrameKey),
    } : {}),
    ...(input.endFrameKey ? {
      endFrameUrl: model.startsWith("seedance") ? await referenceImageDataUri(input.endFrameKey) : await cloudImageUrl(input.endFrameKey),
    } : {}),
  });
  if (modelId === falVeoImageModels.reference) {
    // This endpoint renders eight seconds regardless of the text/frame mode duration.
    normalized.durationSeconds = 8;
    normalized.frameCount = 8 * normalized.fps;
    normalized.input.duration = "8s";
  }
  if (model === "kling-v3-standard") {
    const extraElements = await Promise.all((input.klingElements ?? []).map(async (element) => ({
      frontalUrl: await cloudImageUrl(element.frontalImageKey),
      ...(element.referenceImageKeys?.length
        ? { referenceUrls: await Promise.all(element.referenceImageKeys.map(cloudImageUrl)) }
        : {}),
    })));
    if (imageUrls.length || extraElements.length) normalized.input.elements = klingImageElements(imageUrls, extraElements);
  } else if (imageUrls.length) {
    normalized.input.image_urls = imageUrls;
  }
  if (input.klingCfgScale !== undefined) normalized.input.cfg_scale = input.klingCfgScale;
  if (modelId === falKlingImageModel && !input.startFrameKey) {
    throw new FalHttpError("Kling 3 image elements require a start frame", null, false);
  }
  applyFalSeedanceTask(normalized.input, model, modelId, input.seedanceTask);
  const quality = input.longFormShotId ? await startQuality(input.longFormShotId,
    { ...shotConfig(modelId, normalized.width, normalized.height), CFG: String(normalized.input.cfg_scale ?? "Unknown") },
    normalized.width, normalized.height, input.startFrameKey, input.startFrameSource ? input.referenceImageKeys?.[0] : undefined) : undefined;
  const audioMetadata = { nativeAudioEnabled: normalized.input.generate_audio, ...(quality ? { quality } : {}) };
  const [job] = await db.insert(generationJobsTable).values({
    ...(input.jobId ? { id: input.jobId } : {}),
    tenantId: input.tenantId,
    createdByUserId: input.createdByUserId,
    title: characters[0]?.name && setting?.name
      ? `${characters[0].name} — ${setting.name}`
      : characters[0]?.name ?? setting?.name ?? model,
    status: "UPLOADING",
    provider: "FAL",
    providerModelId: modelId,
    providerTaskMetadata: {
      ...composerRestoreMetadata(input),
      ...outputDurationMetadata,
      ...audioMetadata,
      model,
      spendLifecycleVersion: FAL_SPEND_LIFECYCLE_VERSION,
      submissionIntent: false,
      submissionOutcome: "not-submitted",
    },
    voiceCloningEnabled: input.voiceCloningEnabled ?? false,
    voiceCharacterId: input.speakerCharacterId ?? null,
    referenceImageKeys: [...referenceAssets.map((asset) => asset.storageKey), ...(input.referenceImageKeys ?? []), ...klingImageKeys],
    longFormShotId: input.longFormShotId ?? null,
    prompt: input.prompt,
    compiledPrompt,
    dialogue: input.dialogue?.trim() ?? "",
    negativePrompt: input.negativePrompt ?? null,
    width: normalized.width,
    height: normalized.height,
    fps: normalized.fps,
    frameCount: normalized.frameCount,
    durationSeconds: normalized.durationSeconds,
    seed: input.seedMode === "FIXED" && input.seed != null ? Math.floor(input.seed) : null,
    generationMode: input.generationMode,
    qualityPreset: input.qualityPreset,
  }).returning();
  await input.onJobCreated?.(job);
  if (characters.length) {
    const voiceFirstCharacters = [...characters].sort((left, right) =>
      Number(right.id === input.speakerCharacterId) - Number(left.id === input.speakerCharacterId),
    );
    await db.insert(generationCharactersTable).values(
      voiceFirstCharacters.map((character, index) => ({ generationJobId: job.id, characterId: character.id, sortOrder: index })),
    );
  }
  if (setting) {
    await db.insert(generationSettingsTable).values({ generationJobId: job.id, settingId: setting.id });
  }

  let reserved = false;
  let submissionAttempted = false;
  try {
    const quoteInput = falSpendQuoteInput(normalized, model.startsWith("seedance")
      ? {
        referenceVideoDuration,
        referenceAudioDuration,
        referenceImageCount: imageStats.length,
      }
      : {});
    if (input.seedanceTask === "editing" || input.seedanceTask === "extension") {
      // The provider ignores aspect_ratio for editing/extension and inherits its source.
      // Quote the allowed 2.5:1 extreme instead of the creator's stale canvas.
      const short = normalized.input.resolution === "1080p" ? 1080
        : normalized.input.resolution === "480p" ? 480 : 720;
      quoteInput.width = Math.round(short * 2.5);
      quoteInput.height = short;
    }
    const quote = await quoteVideoSpend(modelId, quoteInput);
    await reserveSpend({
      tenantId: input.tenantId,
      userId: input.createdByUserId,
      sourceType: "video",
      sourceId: job.id,
      modelId,
      estimatedUsd: quote.estimatedUsd,
      pricingNote: quote.pricingNote,
    });
    reserved = true;
    const videoUrls = await Promise.all(referenceVideoKeys.map(toFalMediaUrl));
    const audioUrls = await Promise.all(referenceAudioKeys.map(toFalMediaUrl));
    attachFalVideoReferences(normalized.input, model, videoUrls, audioUrls);
    const submissionIntentAt = new Date().toISOString();
    const [intentReady] = await db.update(generationJobsTable).set({
      providerTaskMetadata: {
        ...composerRestoreMetadata(input),
        ...outputDurationMetadata,
        ...audioMetadata,
        model,
        spendLifecycleVersion: FAL_SPEND_LIFECYCLE_VERSION,
        submissionIntent: true,
        submissionIntentAt,
        submissionOutcome: "unknown",
      },
    }).where(and(
      eq(generationJobsTable.id, job.id),
      eq(generationJobsTable.status, "UPLOADING"),
    )).returning({ id: generationJobsTable.id });
    if (!intentReady) {
      throw new Error("Generation was cancelled before Cloud submission");
    }
    const client = new FalQueueClient(model);
    submissionAttempted = true;
    const submitted = await client.submit(normalized.input, modelId);
    const taskMetadata = {
      ...composerRestoreMetadata(input),
        ...outputDurationMetadata,
      ...audioMetadata,
      model,
      spendLifecycleVersion: FAL_SPEND_LIFECYCLE_VERSION,
      submissionIntent: true,
      submissionIntentAt,
      submissionOutcome: "accepted",
      submission: submitted.metadata,
    };
    const [queued] = await db.update(generationJobsTable).set({
      status: "QUEUED",
      providerRequestId: submitted.requestId,
      providerTaskMetadata: taskMetadata,
      queuedAt: new Date(),
      currentNode: "Waiting in Cloud queue",
    }).where(and(eq(generationJobsTable.id, job.id), eq(generationJobsTable.status, "UPLOADING"))).returning();
    if (!queued) {
      const [current] = await db.update(generationJobsTable).set({
        providerRequestId: submitted.requestId,
        providerTaskMetadata: taskMetadata,
      }).where(eq(generationJobsTable.id, job.id)).returning();
      await client.cancel(submitted.endpoints).catch((error) => {
        logger.warn({ err: error, jobId: job.id }, "Could not cancel Cloud request after local cancellation");
      });
      await settleVideoSpendIfReserved(
        job.id,
        "uncertain",
        "Cloud accepted the job before local cancellation was observed.",
      );
      if (!current) throw new Error("Generation job disappeared after Cloud submission");
      return current;
    }
    void monitorFalGeneration(job.id, client, submitted.requestId, submitted.endpoints);
    return queued;
  } catch (error) {
    const message = error instanceof Error ? cloudProviderErrorDetail(error.message) : "Cloud submission failed";
    const definitivelyUnbilled = reserved
      && (!submissionAttempted || falSubmissionDefinitelyRejected(error));
    if (definitivelyUnbilled) {
      await db.update(generationJobsTable).set({
        providerTaskMetadata: {
          ...composerRestoreMetadata(input),
          ...outputDurationMetadata,
          ...audioMetadata,
          model,
          spendLifecycleVersion: FAL_SPEND_LIFECYCLE_VERSION,
          submissionIntent: submissionAttempted,
          submissionOutcome: submissionAttempted ? "rejected" : "not-submitted",
        },
      }).where(and(
        eq(generationJobsTable.id, job.id),
        sql`${generationJobsTable.providerRequestId} IS NULL`,
      ));
    }
    await db.update(generationJobsTable).set({
      status: "FAILED",
      errorMessage: message,
      failedAt: new Date(),
      ...(reserved ? {
        providerTaskMetadata: {
          ...composerRestoreMetadata(input),
          ...outputDurationMetadata,
          ...audioMetadata,
          model,
          spendLifecycleVersion: FAL_SPEND_LIFECYCLE_VERSION,
          submissionIntent: submissionAttempted,
          submissionOutcome: definitivelyUnbilled
            ? submissionAttempted ? "rejected" : "not-submitted"
            : "unknown",
        },
      } : {}),
    }).where(and(
      eq(generationJobsTable.id, job.id),
      eq(generationJobsTable.status, "UPLOADING"),
    ));
    if (reserved) {
      await settleVideoSpendIfReserved(
        job.id,
        definitivelyUnbilled ? "released" : "uncertain",
        definitivelyUnbilled
          ? "The Cloud request definitively did not enter paid execution."
          : "Cloud submission acceptance could not be determined.",
      );
    }
    throw error;
  }
}

async function completeFalOutput(
  jobId: string,
  client: FalQueueClient,
  requestId: string,
  endpoints: FalQueueEndpoints,
  metadata: Record<string, unknown>,
): Promise<void> {
  const result = await client.result(endpoints);
  const videoUrl = getFalVideoUrl(result);
  let response: Response;
  try {
    response = await fetch(videoUrl, { signal: AbortSignal.timeout(120_000) });
  } catch {
    throw new FalHttpError("Could not reach Cloud output storage", null, true);
  }
  if (!response.ok) {
    throw new FalHttpError(
      `Could not download Cloud output (${response.status})`,
      response.status,
      response.status === 429 || response.status >= 500,
    );
  }
  let bytes: Buffer;
  try {
    bytes = Buffer.from(await response.arrayBuffer());
  } catch {
    throw new FalHttpError("Cloud output download was interrupted", response.status, true);
  }
  let mimeType: "video/mp4" | "video/webm" | "video/quicktime" = response.headers.get("content-type")?.includes("webm")
    || /\.webm(?:\?|$)/i.test(videoUrl) ? "video/webm" : "video/mp4";
  let outputName = `fal-${requestId}.${mimeType === "video/webm" ? "webm" : "mp4"}`;

  const [job] = await db.select({
    tenantId: generationJobsTable.tenantId,
    shotId: generationJobsTable.longFormShotId,
    width: generationJobsTable.width,
    height: generationJobsTable.height,
    dialogue: generationJobsTable.dialogue,
    voiceCloningEnabled: generationJobsTable.voiceCloningEnabled,
    voiceCharacterId: generationJobsTable.voiceCharacterId,
    durationSeconds: generationJobsTable.durationSeconds,
    fps: generationJobsTable.fps,
    seed: generationJobsTable.seed,
  }).from(generationJobsTable).where(eq(generationJobsTable.id, jobId));
  if (!job) return;
  const probeOutput = async (outputBytes: Buffer) => {
    try {
      return await probeVideoMediaProperties(outputBytes);
    } catch (error) {
      logger.warn({ err: error, jobId }, "Could not measure completed Cloud video duration");
      return undefined;
    }
  };
  let outputProperties = await probeOutput(bytes);
  if (metadata.videoReplacement) {
    const replacement = metadata.videoReplacement as NonNullable<GenerationRequest["videoReplacement"]>;
    try {
      const source = await mediaStorage.readGenerationReferenceMedia(replacement.preparedKey);
      bytes = await preserveReplacementAudio(bytes, source.bytes);
      outputProperties = await probeOutput(bytes);
      mimeType = "video/mp4";
      outputName = `replacement-${requestId}.mp4`;
    } catch (error) {
      // Recover the accepted provider result; never launch another paid render.
      throw new FalHttpError(`Video replacement audio finalization failed: ${error instanceof Error ? error.message : "unknown error"}`, null, true);
    }
  }
  if (metadata.operation === "video-cleanup") {
    try {
      const cleanup = metadata.cleanup as CleanupPlan & { sourceStorageKey: string };
      if (!cleanup?.sourceStorageKey) throw new Error("Cleanup source metadata is missing.");
      const finalized = await finalizeCleanupOutput(bytes, await mediaStorage.readBuffer(cleanup.sourceStorageKey), cleanup);
      bytes = finalized.bytes;
      outputProperties = finalized.properties;
      mimeType = "video/mp4";
      outputName = `cleanup-${requestId}.mp4`;
    } catch (error) {
      throw new Error(`${CLEANUP_FINALIZATION_ERROR}: ${error instanceof Error ? error.message : "verification failed"}`);
    }
  }
  if (metadata.operation === "topaz-upscale") {
    try {
      const topaz = metadata.topaz as TopazPlan & { sourceStorageKey: string };
      if (!topaz?.sourceStorageKey) throw new Error("Topaz source metadata is missing.");
      const finalized = await finalizeTopazOutput(bytes, await mediaStorage.readBuffer(topaz.sourceStorageKey), topaz);
      bytes = finalized.bytes;
      outputProperties = finalized.properties;
      mimeType = "video/mp4";
      outputName = `topaz-${requestId}.mp4`;
    } catch (error) {
      throw new Error(`${TOPAZ_FINALIZATION_ERROR}: ${error instanceof Error ? error.message : "Could not preserve the source audio and timing."}`);
    }
  }
  if (job.voiceCloningEnabled && job.dialogue.trim()) {
    const [speaker, [server]] = await Promise.all([
      selectedVoiceSpeaker(jobId, job.voiceCharacterId),
      db.select().from(comfyServersTable)
        .where(and(liveWorker(), eq(comfyServersTable.enabled, true), eq(comfyServersTable.status, "ONLINE")))
        .orderBy(asc(comfyServersTable.priority))
        .limit(1),
    ]);
    if (!speaker?.voiceStorageKey || !speaker.voiceConsentAt) {
      throw new Error("Voice cloning could not complete because the selected speaker's consented voice sample is unavailable");
    }
    if (!server) throw new Error("Voice cloning was requested, but no online ComfyUI voice worker is available");
    await db.update(generationJobsTable).set({ currentNode: "Cloning character voice" })
      .where(eq(generationJobsTable.id, jobId));
    const speech = await generateClonedSpeech({
      client: new ComfyUIClient(server),
      dialogue: job.dialogue,
      referenceAudio: await mediaStorage.readBuffer(speaker.voiceStorageKey),
      seed: job.seed,
    });
    bytes = await muxClonedSpeech({
      video: bytes,
      videoMimeType: mimeType,
      speech,
      targetDurationSeconds: outputProperties?.durationSeconds ?? job.durationSeconds,
    });
    outputProperties = await probeOutput(bytes) ?? outputProperties;
    mimeType = "video/mp4";
    outputName = `fal-${requestId}-voiced.mp4`;
  }
  const composerRequest = metadata.composerRequest && typeof metadata.composerRequest === "object"
    ? metadata.composerRequest as Record<string, unknown> : {};
  if (composerRequest.outputFormat === "mov") {
    try {
      if (mimeType !== "video/mp4") throw new Error("Cloud did not return an MP4 for MOV conversion");
      bytes = await remuxMp4ToMov(bytes);
      // A remux failure must never store bytes with a misleading .mov extension.
      outputProperties = await probeVideoMediaProperties(bytes);
      mimeType = "video/quicktime";
      outputName = `fal-${requestId}${job.voiceCloningEnabled && job.dialogue.trim() ? "-voiced" : ""}.mov`;
    } catch (error) {
      throw new Error(`${FAL_MOV_FINALIZATION_ERROR}: ${error instanceof Error ? error.message : "conversion could not complete"}`);
    }
  }
  const measuredMetrics = outputProperties ? measuredVideoJobMetrics(outputProperties, job.fps) : undefined;
  const outputFps = measuredMetrics?.fps ?? job.fps;
  const durationMetadata = metadata.outputDuration
    && typeof metadata.outputDuration === "object"
    && (metadata.outputDuration as { mode?: unknown }).mode === "provider-auto"
    ? {
      outputDuration: {
        mode: "provider-auto",
        status: outputProperties ? "measured" : "unknown",
        maximumSeconds: 30,
        ...(measuredMetrics ? {
          durationSeconds: measuredMetrics.durationSeconds,
          fps: measuredMetrics.fps,
          frameCount: measuredMetrics.frameCount,
          fpsMeasured: outputProperties?.fps !== undefined,
        } : {}),
      },
    }
    : {};
  const storageKey = await mediaStorage.storeOutput(outputName, mimeType, bytes, job.tenantId);
  if (job.shotId && metadata.quality) {
    await finishQuality(job.shotId, metadata.quality as ShotQuality, storageKey, job.width, job.height);
  }
  await db.update(generationJobsTable).set({
    status: "COMPLETED",
    outputStorageKey: storageKey,
    outputMimeType: mimeType,
    ...(outputProperties ? {
      durationSeconds: measuredMetrics!.durationSeconds,
      ...(metadata.operation === "video-cleanup" ? {
        width: outputProperties.width,
        height: outputProperties.height,
      } : {}),
      fps: ["topaz-upscale", "video-cleanup"].includes(String(metadata.operation)) ? Math.round(measuredMetrics!.fps) : measuredMetrics!.fps,
      frameCount: measuredMetrics!.frameCount,
    } : {}),
    providerTaskMetadata: mergeFalMetadata(metadata, { result, ...durationMetadata,
      ...(metadata.operation === "video-cleanup" && outputProperties ? { cleanupOutput: outputProperties } : {}),
    }),
    progress: 1,
    currentNode: null,
    errorMessage: null,
    completedAt: new Date(),
  }).where(and(eq(generationJobsTable.id, jobId), eq(generationJobsTable.status, "DOWNLOADING")));
}

export async function monitorFalGeneration(
  jobId: string,
  client: FalQueueClient,
  requestId: string,
  endpoints: FalQueueEndpoints,
): Promise<void> {
  const timeoutAt = Date.now() + generationTimeoutMs;
  let retryablePollFailures = 0;
  while (Date.now() < timeoutAt) {
    let nextPollDelayMs = 5_000;
    const [job] = await db.select({
      status: generationJobsTable.status,
      providerTaskMetadata: generationJobsTable.providerTaskMetadata,
    })
      .from(generationJobsTable).where(eq(generationJobsTable.id, jobId));
    if (!job || job.status === "CANCELLED") return;
    try {
      const status = await client.status(endpoints);
      retryablePollFailures = 0;
      const normalized = String(status.status ?? "").toUpperCase();
      if (normalized === "COMPLETED") {
        const metadata = mergeFalMetadata(job.providerTaskMetadata, { latestStatus: status });
        await db.update(generationJobsTable).set({
          providerTaskMetadata: metadata,
        }).where(eq(generationJobsTable.id, jobId));
        await settleVideoSpendIfReserved(
          jobId,
          "estimated",
          "Cloud confirmed upstream video generation completed.",
        );
        const [claimed] = await db.update(generationJobsTable).set({
          status: "DOWNLOADING",
          progress: 0.99,
          currentNode: "Retrieving Cloud output",
          providerTaskMetadata: metadata,
        }).where(and(eq(generationJobsTable.id, jobId), inArray(generationJobsTable.status, activeGenerationStatuses)))
          .returning({ id: generationJobsTable.id });
        if (claimed) {
          let outputAttempts = 0;
          while (outputAttempts < 3) {
            try {
              await completeFalOutput(jobId, client, requestId, endpoints, metadata);
              return;
            } catch (error) {
              outputAttempts += 1;
              if (!(error instanceof FalHttpError && error.retryable)) {
                const message = error instanceof Error ? cloudProviderErrorDetail(error.message) : "Cloud output finalization failed";
                await db.update(generationJobsTable).set({
                  status: "FAILED", errorMessage: message, failedAt: new Date(), currentNode: null,
                }).where(and(eq(generationJobsTable.id, jobId), eq(generationJobsTable.status, "DOWNLOADING")));
                return;
              }
              if (outputAttempts >= 3) {
                await db.update(generationJobsTable).set({
                  currentNode: "Cloud output temporarily unavailable; retrying",
                  errorMessage: null,
                }).where(and(eq(generationJobsTable.id, jobId), eq(generationJobsTable.status, "DOWNLOADING")));
                logger.warn({ err: error, jobId }, "Cloud output remains temporarily unavailable");
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, 5_000 * outputAttempts));
            }
          }
        }
        if (!claimed) return;
      }
      if (["FAILED", "ERROR", "CANCELLED", "CANCELED"].includes(normalized)) {
        const message = `Cloud generation failed${status.error ? `: ${cloudProviderErrorDetail(status.error)}` : ""}`;
        const [failed] = await db.update(generationJobsTable).set({
          status: "FAILED", errorMessage: message, failedAt: new Date(), currentNode: null,
        }).where(and(
          eq(generationJobsTable.id, jobId),
          inArray(generationJobsTable.status, activeGenerationStatuses),
        )).returning({ id: generationJobsTable.id });
        if (failed) {
          await settleVideoSpendIfReserved(
            jobId,
            "uncertain",
            "Cloud ended the accepted request without confirming that no paid execution occurred.",
          );
        }
        return;
      }
      const running = normalized === "IN_PROGRESS";
      await db.update(generationJobsTable).set({
        status: running ? "RUNNING" : "QUEUED",
        progress: running ? 0.5 : 0.05,
        currentNode: running ? "Cloud processing" : "Waiting in Cloud queue",
        providerTaskMetadata: mergeFalMetadata(job.providerTaskMetadata, { latestStatus: status }),
        startedAt: running ? new Date() : undefined,
      }).where(and(eq(generationJobsTable.id, jobId), inArray(generationJobsTable.status, activeGenerationStatuses)));
    } catch (error) {
      const message = error instanceof Error ? cloudProviderErrorDetail(error.message) : "Cloud monitor failed";
      const retryable = error instanceof FalHttpError && error.retryable;
      if (!retryable) {
        const [failed] = await db.update(generationJobsTable).set({
          status: "FAILED", errorMessage: message, failedAt: new Date(), currentNode: null,
        }).where(and(
          eq(generationJobsTable.id, jobId),
          inArray(generationJobsTable.status, activeGenerationStatuses),
        )).returning({ id: generationJobsTable.id });
        if (failed) {
          await settleVideoSpendIfReserved(
            jobId,
            "uncertain",
            "Cloud monitoring ended without confirmation that no paid execution occurred.",
          );
        }
        return;
      }
      retryablePollFailures += 1;
      nextPollDelayMs = Math.min(60_000, 5_000 * (2 ** Math.min(retryablePollFailures - 1, 4)));
      if (retryablePollFailures >= 5) {
        await db.update(generationJobsTable).set({
          currentNode: "Cloud temporarily unreachable; retrying",
          errorMessage: null,
        }).where(and(eq(generationJobsTable.id, jobId), inArray(generationJobsTable.status, activeGenerationStatuses)));
      }
      logger.warn({ err: error, jobId }, "Could not poll Cloud generation");
    }
    await new Promise((resolve) => setTimeout(resolve, nextPollDelayMs));
  }
  const [timedOut] = await db.update(generationJobsTable).set({
    status: "FAILED",
    errorMessage: "Timed out while waiting for Cloud",
    failedAt: new Date(),
    currentNode: null,
  }).where(and(eq(generationJobsTable.id, jobId), inArray(generationJobsTable.status, activeGenerationStatuses)))
    .returning({ id: generationJobsTable.id });
  if (timedOut) {
    await settleVideoSpendIfReserved(
      jobId,
      "uncertain",
      "Cloud polling timed out after the provider accepted the request.",
    );
  }
}

export async function cancelGeneration(jobId: string) {
  const [job] = await db.select().from(generationJobsTable).where(eq(generationJobsTable.id, jobId));
  if (!job) {
    throw new Error("Generation job not found");
  }
  const alreadyCancelled = job.status === "CANCELLED";
  if (!activeGenerationStatuses.includes(job.status) && !alreadyCancelled) {
    throw new Error("Only active generation jobs can be cancelled");
  }
  if (["topaz-upscale", "video-cleanup"].includes(String(job.providerTaskMetadata.operation))) {
    // Persist intent first: a restart must not resume a cancelled paid operation.
    const [cancelled] = await db.update(generationJobsTable).set({
      status: "CANCELLED", currentNode: null, errorMessage: "Cloud processing cancellation requested. Charges may still apply.",
      providerTaskMetadata: sql`${generationJobsTable.providerTaskMetadata} || '{"cancellationRequested":true}'::jsonb`,
    }).where(and(eq(generationJobsTable.id, jobId),
      inArray(generationJobsTable.status, [...activeGenerationStatuses, "CANCELLED"]))).returning();
    if (!cancelled) throw new Error("Generation job finished before it could be cancelled");
    if (cancelled.providerRequestId) {
      try {
        await new FalQueueClient(job.providerTaskMetadata.operation === "video-cleanup" ? "video-cleanup" : "topaz-upscale").cancel(falEndpointsFromMetadata(cancelled.providerTaskMetadata));
        await db.update(generationJobsTable).set({
          providerTaskMetadata: { ...cancelled.providerTaskMetadata, cancellationConfirmed: true },
        }).where(eq(generationJobsTable.id, jobId));
      } catch (error) {
        logger.warn({ err: error, jobId }, "Topaz cancellation receipt will be retried after restart");
      }
    }
    await settleVideoSpendIfReserved(job.id,
      cancelled.providerRequestId || cancelled.providerTaskMetadata.submissionIntent ? "uncertain" : "released",
      "Topaz cancellation preserves the estimate whenever paid execution cannot be ruled out.");
    return cancelled;
  }

  let cancellationNote = "Cancelled by user.";
  if (job.provider === "FAL" && job.providerModelId && job.providerRequestId) {
    const model = falModelFromEndpoint(job.providerModelId);
    if (model) {
      try {
        await new FalQueueClient(model).cancel(falEndpointsFromMetadata(job.providerTaskMetadata));
      } catch (error) {
        logger.warn({ err: error, jobId }, "Could not confirm cancellation with Cloud");
        cancellationNote = "Cancelled in OBTV. Cloud could not be reached to confirm cancellation.";
      }
    }
  }
  if (job.comfyServerId && job.comfyPromptId) {
    const [server] = await db.select().from(comfyServersTable).where(liveWorkerById(job.comfyServerId));
    if (server) {
      try {
        const client = new ComfyUIClient(server);
        await client.removeQueuedPrompt(job.comfyPromptId);
        if (job.status === "RUNNING" || alreadyCancelled) {
          await client.interrupt(job.comfyPromptId);
        }
      } catch (error) {
        logger.warn({ err: error, jobId }, "Could not cancel generation on ComfyUI worker");
        cancellationNote = "Cancelled in OBTV. The ComfyUI worker could not be reached to confirm cancellation.";
      }
    }
  }

  if (alreadyCancelled) {
    const [retried] = await db
      .update(generationJobsTable)
      .set({ errorMessage: cancellationNote })
      .where(eq(generationJobsTable.id, jobId))
      .returning();
    if (job.provider === "FAL") {
      await settleVideoSpendIfReserved(
        job.id,
        "uncertain",
        "Cancellation does not confirm that Cloud performed no paid execution.",
      );
    }
    return retried ?? job;
  }

  const [cancelled] = await db
    .update(generationJobsTable)
    .set({ status: "CANCELLED", currentNode: null, errorMessage: cancellationNote })
    .where(and(eq(generationJobsTable.id, jobId), inArray(generationJobsTable.status, activeGenerationStatuses)))
    .returning();
  if (!cancelled) {
    throw new Error("Generation job finished before it could be cancelled");
  }
  if (job.provider === "FAL") {
    await settleVideoSpendIfReserved(
      job.id,
      "uncertain",
      "Cancellation does not confirm that Cloud performed no paid execution.",
    );
  }
  return cancelled;
}

async function downloadCompletedOutput(
  jobId: string,
  client: ComfyUIClient,
  promptId: string,
  allowTimedOutFailure = false,
): Promise<boolean> {
  const history = await client.getHistory(promptId);
  const output = chooseOutput(history, promptId);
  if (!output) return false;

  const eligibleStatus = allowTimedOutFailure
    ? or(
      inArray(generationJobsTable.status, activeGenerationStatuses),
      and(eq(generationJobsTable.status, "FAILED"), eq(generationJobsTable.errorMessage, generationTimeoutMessage)),
    )
    : inArray(generationJobsTable.status, activeGenerationStatuses);
  const [downloading] = await db
    .update(generationJobsTable)
    .set({ status: "DOWNLOADING", currentNode: "Retrieving output", errorMessage: null })
    .where(and(eq(generationJobsTable.id, jobId), eligibleStatus))
    .returning({
      id: generationJobsTable.id,
      shotId: generationJobsTable.longFormShotId,
      metadata: generationJobsTable.providerTaskMetadata,
      width: generationJobsTable.width,
      height: generationJobsTable.height,
      tenantId: generationJobsTable.tenantId,
      dialogue: generationJobsTable.dialogue,
      durationSeconds: generationJobsTable.durationSeconds,
      seed: generationJobsTable.seed,
      voiceCloningEnabled: generationJobsTable.voiceCloningEnabled,
      voiceCharacterId: generationJobsTable.voiceCharacterId,
    });
  if (!downloading) return false;

  try {
    let bytes = await client.getOutputFile(output.filename, output.subfolder, output.type);
    let mimeType: "video/mp4" | "video/webm" = output.filename.toLowerCase().endsWith(".webm")
      ? "video/webm"
      : "video/mp4";
    let outputName = output.filename;

    if (downloading.voiceCloningEnabled && downloading.dialogue.trim()) {
      const speaker = await selectedVoiceSpeaker(jobId, downloading.voiceCharacterId);
      if (!speaker?.voiceStorageKey || !speaker.voiceConsentAt) {
        throw new Error("Voice cloning could not complete because the selected speaker's consented voice sample is unavailable");
      }
      await db
        .update(generationJobsTable)
        .set({ currentNode: "Cloning character voice" })
        .where(and(eq(generationJobsTable.id, jobId), eq(generationJobsTable.status, "DOWNLOADING")));
      const referenceAudio = await mediaStorage.readBuffer(speaker.voiceStorageKey);
      const speech = await generateClonedSpeech({
        client,
        dialogue: downloading.dialogue,
        referenceAudio,
        seed: downloading.seed,
      });
      await db
        .update(generationJobsTable)
        .set({ currentNode: "Adding character voice" })
        .where(and(eq(generationJobsTable.id, jobId), eq(generationJobsTable.status, "DOWNLOADING")));
      bytes = await muxClonedSpeech({
        video: bytes,
        videoMimeType: mimeType,
        speech,
        targetDurationSeconds: downloading.durationSeconds,
      });
      mimeType = "video/mp4";
      outputName = output.filename.replace(/\.(webm|mp4)$/i, "-voiced.mp4");
    }

    const storageKey = await mediaStorage.storeOutput(outputName, mimeType, bytes, downloading.tenantId);
    const extra: Record<string, unknown> = {};
    if (downloading.shotId) {
      const frames: Partial<Record<keyof typeof qualityNodes, Buffer>> = {};
      for (const stage of ["last", "first", "middle"] as const) {
        const file = chooseQualityOutput(qualityNodes[stage], history, promptId);
        if (!file) continue;
        try {
          const png = await client.getOutputFile(file.filename, file.subfolder, file.type);
          frames[stage] = png;
          if (stage === "last" && downloading.metadata.captureLastFrame) {
            extra.lastFrameStorageKey = await mediaStorage.storeGenerationReferenceMedia("image/png", png, downloading.tenantId);
          }
        } catch (err) {
          logger.warn({ err, jobId, stage }, "Could not retrieve or store decoded sample");
        }
      }
      if (downloading.metadata.quality) {
        extra.quality = await finishQuality(downloading.shotId, downloading.metadata.quality as ShotQuality,
          storageKey, downloading.width, downloading.height, frames);
      }
    }
    await db
      .update(generationJobsTable)
      .set({
        ...(Object.keys(extra).length ? {
          providerTaskMetadata: sql`${generationJobsTable.providerTaskMetadata} || ${JSON.stringify(extra)}::jsonb`,
        } : {}),
        status: "COMPLETED",
        outputStorageKey: storageKey,
        outputMimeType: mimeType,
        progress: 1,
        currentNode: null,
        errorMessage: null,
        failedAt: null,
        completedAt: new Date(),
      })
      .where(and(eq(generationJobsTable.id, jobId), eq(generationJobsTable.status, "DOWNLOADING")));
    return true;
  } catch (error) {
    try {
      await db
        .update(generationJobsTable)
        .set({
          status: allowTimedOutFailure ? "FAILED" : "RUNNING",
          currentNode: null,
          errorMessage: error instanceof Error ? error.message : "Output finalization failed",
          failedAt: allowTimedOutFailure ? new Date() : null,
        })
        .where(and(eq(generationJobsTable.id, jobId), eq(generationJobsTable.status, "DOWNLOADING")));
    } catch (statusError) {
      logger.error({ err: statusError, jobId }, "Could not restore generation status after output finalization failed");
    }
    throw error;
  }
}

export async function recoverTimedOutGeneration(jobId: string): Promise<boolean> {
  const [job] = await db
    .select()
    .from(generationJobsTable)
    .where(eq(generationJobsTable.id, jobId));
  if (!job || job.status !== "FAILED") {
    return false;
  }
  if (
    job.provider === "FAL" &&
    job.errorMessage !== null &&
    isRecoverableFalOutputFailure(job.errorMessage) &&
    job.providerModelId &&
    job.providerRequestId
  ) {
    const model = falModelFromEndpoint(job.providerModelId);
    if (!model) return false;
    try {
      const client = new FalQueueClient(model);
      const endpoints = falEndpointsFromMetadata(job.providerTaskMetadata);
      const status = await client.status(endpoints);
      const normalizedStatus = String(status.status ?? "").toUpperCase();
      if (["FAILED", "ERROR", "CANCELLED", "CANCELED"].includes(normalizedStatus)) {
        throw new FalHttpError(
          `Cloud generation failed${status.error ? `: ${cloudProviderErrorDetail(status.error)}` : ""}`,
          null,
          false,
        );
      }
      if (normalizedStatus !== "COMPLETED") return false;
      const completedMetadata = mergeFalMetadata(job.providerTaskMetadata, { latestStatus: status });
      await db.update(generationJobsTable).set({
        providerTaskMetadata: completedMetadata,
      }).where(eq(generationJobsTable.id, jobId));
      await settleVideoSpendIfReserved(
        jobId,
        "estimated",
        "Cloud confirmed upstream video generation completed during recovery.",
      );
      const [claimed] = await db.update(generationJobsTable).set({
        status: "DOWNLOADING",
        currentNode: "Recovering Cloud output",
        errorMessage: null,
        failedAt: null,
      }).where(and(
        eq(generationJobsTable.id, jobId),
        eq(generationJobsTable.status, "FAILED"),
        or(
          inArray(generationJobsTable.errorMessage, ["Timed out while waiting for Cloud", "Timed out while waiting for fal.ai"]),
          like(generationJobsTable.errorMessage, `${FAL_MOV_FINALIZATION_ERROR}%`),
          like(generationJobsTable.errorMessage, `${TOPAZ_FINALIZATION_ERROR}%`),
          like(generationJobsTable.errorMessage, `${CLEANUP_FINALIZATION_ERROR}%`),
        ),
      )).returning({ id: generationJobsTable.id });
      if (!claimed) return false;
      await completeFalOutput(
        jobId,
        client,
        job.providerRequestId,
        endpoints,
        completedMetadata,
      );
      return true;
    } catch (error) {
      const retryable = error instanceof FalHttpError && error.retryable;
      await db.update(generationJobsTable).set({
        status: "FAILED",
        errorMessage: retryable
          ? "Timed out while waiting for Cloud"
          : error instanceof Error ? cloudProviderErrorDetail(error.message) : "Cloud recovery failed",
        failedAt: new Date(),
        currentNode: null,
      }).where(and(
        eq(generationJobsTable.id, jobId),
        inArray(generationJobsTable.status, ["FAILED", "DOWNLOADING"]),
      ));
      logger.warn({ err: error, jobId }, "Could not recover timed-out Cloud output");
      return false;
    }
  }
  if (
    job.errorMessage !== generationTimeoutMessage ||
    !job.comfyPromptId ||
    !job.comfyServerId
  ) return false;
  const [server] = await db
    .select()
    .from(comfyServersTable)
    .where(liveWorkerById(job.comfyServerId));
  if (!server) return false;

  try {
    // Recovery can reactivate a FAILED job. Serialize that claim just like a
    // new submission so deletion cannot tombstone the worker in between.
    return await withServerSlotLock(server.id, async () => {
      const currentServer = await getAssignableWorker(server.id);
      if (!currentServer) return false;
      return downloadCompletedOutput(job.id, new ComfyUIClient(currentServer), job.comfyPromptId!, true);
    });
  } catch (error) {
    logger.warn({ err: error, jobId }, "Could not recover timed-out generation output");
    return false;
  }
}

/**
 * Explains why a ComfyUI prompt that has produced no video is no longer
 * going to produce one, or returns null while it may still be running.
 * ComfyUI keeps failed prompts in history with status_str "error"; a prompt
 * missing from both history and the queue was lost (for example a worker restart).
 */
export function comfyPromptTerminalFailure(
  history: Record<string, unknown>,
  queue: { queue_running?: unknown[]; queue_pending?: unknown[] } | null,
  promptId: string,
): string | null {
  const entry = history[promptId];
  if (entry && typeof entry === "object" && !Array.isArray(entry)) {
    const status = (entry as { status?: unknown }).status;
    if (status && typeof status === "object" && !Array.isArray(status)) {
      const { status_str: statusStr, completed, messages } = status as {
        status_str?: unknown; completed?: unknown; messages?: unknown;
      };
      if (statusStr === "error") {
        let detail = "";
        if (Array.isArray(messages)) {
          for (const message of messages) {
            if (!Array.isArray(message) || message[0] !== "execution_error") continue;
            const data = message[1] as { exception_message?: unknown; node_type?: unknown } | undefined;
            const text = typeof data?.exception_message === "string" ? data.exception_message.trim() : "";
            const node = typeof data?.node_type === "string" ? data.node_type : "";
            detail = [node, text].filter(Boolean).join(": ").slice(0, 500);
          }
        }
        return detail ? `ComfyUI failed this render (${detail})` : "ComfyUI failed this render without an error message.";
      }
      if (completed === true || statusStr === "success") {
        return "ComfyUI finished this render without producing a video file.";
      }
    }
    return null;
  }
  if (!queue) return null;
  const listed = [...(queue.queue_running ?? []), ...(queue.queue_pending ?? [])]
    .some((row) => Array.isArray(row) && row[1] === promptId);
  return listed
    ? null
    : "The GPU worker no longer has this render in its queue or history; it was likely restarted or cleared.";
}

async function monitorGeneration(jobId: string, client: ComfyUIClient, promptId: string) {
  const timeoutAt = Date.now() + generationTimeoutMs;
  const nodeProgress = new Map<string, number>();
  let lastProgressWriteAt = 0;
  let lastProgress = -1;
  let consecutiveMonitorErrors = 0;
  let unreachableSince: number | null = null;
  let missingPromptChecks = 0;
  const persistProgress = (progress: number, currentNode: string | null) => {
    const normalized = Math.min(0.99, Math.max(0, progress));
    const now = Date.now();
    if (
      now - lastProgressWriteAt < 400 &&
      Math.abs(normalized - lastProgress) < 0.01 &&
      currentNode
    ) {
      return;
    }
    lastProgressWriteAt = now;
    lastProgress = normalized;
    void db
      .update(generationJobsTable)
      .set({ progress: normalized, currentNode })
      .where(and(eq(generationJobsTable.id, jobId), inArray(generationJobsTable.status, activeGenerationStatuses)))
      .catch((error) => logger.warn({ err: error, jobId }, "Could not persist ComfyUI progress"));
  };

  let disconnectProgress: (() => void) | null = null;
  try {
    disconnectProgress = client.connectProgress(jobId, (message) => {
      const data = message.data;
      if (!data || typeof data !== "object") return;
      const payload = data as Record<string, unknown>;
      if (typeof payload.prompt_id === "string" && payload.prompt_id !== promptId) return;

      if (message.type === "execution_start") {
        persistProgress(0, "ComfyUI processing");
        return;
      }

      if (message.type === "progress") {
        const value = typeof payload.value === "number" ? payload.value : null;
        const max = typeof payload.max === "number" ? payload.max : null;
        if (value === null || max === null || max <= 0) return;
        const node = typeof payload.node === "string" ? payload.node : "current";
        nodeProgress.set(node, Math.min(1, Math.max(0, value / max)));
        persistProgress(nodeProgress.get(node) ?? 0, typeof payload.node === "string" ? `ComfyUI node ${payload.node}` : "ComfyUI processing");
        return;
      }

      if (message.type === "progress_state" && payload.nodes && typeof payload.nodes === "object") {
        const entries = Object.entries(payload.nodes as Record<string, unknown>);
        if (!entries.length) return;
        let total = 0;
        let activeNode: string | null = null;
        for (const [nodeId, rawNode] of entries) {
          if (!rawNode || typeof rawNode !== "object") continue;
          const node = rawNode as Record<string, unknown>;
          const state = typeof node.state === "string" ? node.state : "";
          const value = typeof node.value === "number" ? node.value : 0;
          const max = typeof node.max === "number" && node.max > 0 ? node.max : 1;
          const nodeValue = state === "finished" ? 1 : Math.min(1, Math.max(0, value / max));
          total += nodeValue;
          if (state === "running") activeNode = nodeId;
        }
        const progress = total / entries.length;
        persistProgress(progress, activeNode ? `ComfyUI node ${activeNode}` : "ComfyUI processing");
        return;
      }

      if (message.type === "executing" && typeof payload.node === "string") {
        persistProgress(nodeProgress.get(payload.node) ?? 0, `ComfyUI node ${payload.node}`);
      }
    });
  } catch (error) {
    logger.warn({ err: error, jobId }, "ComfyUI progress WebSocket unavailable; using HTTP monitor");
  }

  try {
    while (Date.now() < timeoutAt) {
      try {
        const [currentJob] = await db
          .select({ status: generationJobsTable.status })
          .from(generationJobsTable)
          .where(eq(generationJobsTable.id, jobId));
        if (!currentJob || currentJob.status === "CANCELLED") return;
      } catch (error) {
        logger.warn({ err: error, jobId }, "Generation monitor could not read job state");
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        continue;
      }

      try {
        if (await downloadCompletedOutput(jobId, client, promptId)) return;
        consecutiveMonitorErrors = 0;
        unreachableSince = null;
        const history = await client.getHistory(promptId);
        const listedInHistory = Object.prototype.hasOwnProperty.call(history, promptId);
        const failure = comfyPromptTerminalFailure(history, listedInHistory ? null : await client.getQueue(), promptId);
        // A prompt can briefly sit between the queue and history, so require
        // repeated "missing" observations before treating it as lost.
        missingPromptChecks = failure && !listedInHistory ? missingPromptChecks + 1 : 0;
        if (failure && (listedInHistory || missingPromptChecks >= 3)) {
          await db
            .update(generationJobsTable)
            .set({ status: "FAILED", currentNode: null, errorMessage: failure, failedAt: new Date() })
            .where(and(eq(generationJobsTable.id, jobId), inArray(generationJobsTable.status, activeGenerationStatuses)));
          logger.error({ jobId, promptId, failure }, "ComfyUI render ended without output");
          return;
        }
      } catch (error) {
        const transientWorkerFailure = isTransientComfyUIRequestError(error);
        if (!transientWorkerFailure) {
          const message = error instanceof Error ? error.message : "Generation output processing failed";
          await db
            .update(generationJobsTable)
            .set({
              status: "FAILED",
              currentNode: null,
              errorMessage: message,
              failedAt: new Date(),
            })
            .where(and(eq(generationJobsTable.id, jobId), inArray(generationJobsTable.status, activeGenerationStatuses)));
          logger.error({ err: error, jobId }, "Generation output finalization failed");
          return;
        }
        consecutiveMonitorErrors += 1;
        unreachableSince ??= Date.now();
        logger.warn(
          { err: error, jobId, consecutiveMonitorErrors, unreachableMs: Date.now() - unreachableSince },
          "Generation monitor could not reach ComfyUI",
        );
        if (consecutiveMonitorErrors >= maxConsecutiveMonitorErrors && Date.now() - unreachableSince >= maxMonitorUnreachableMs) {
          const failureMessage = repeatedComfyRequestFailureMessage(error);
          await db
            .update(generationJobsTable)
            .set({
              status: "FAILED",
              currentNode: null,
              errorMessage: failureMessage,
              failedAt: new Date(),
            })
            .where(and(eq(generationJobsTable.id, jobId), inArray(generationJobsTable.status, activeGenerationStatuses)))
            .returning({ id: generationJobsTable.id });
          logger.error({ err: error, jobId }, failureMessage);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(30_000, 5_000 * consecutiveMonitorErrors)));
        continue;
      }

      try {
        const [running] = await db
          .update(generationJobsTable)
          .set({ status: "RUNNING", currentNode: "ComfyUI processing" })
          .where(and(eq(generationJobsTable.id, jobId), inArray(generationJobsTable.status, activeGenerationStatuses)))
          .returning({ id: generationJobsTable.id });
        if (!running) return;
      } catch (error) {
        logger.warn({ err: error, jobId }, "Generation monitor could not persist running state");
      }
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  } finally {
    disconnectProgress?.();
  }
  await db
    .update(generationJobsTable)
    .set({ status: "FAILED", errorMessage: generationTimeoutMessage, failedAt: new Date() })
    .where(and(eq(generationJobsTable.id, jobId), inArray(generationJobsTable.status, activeGenerationStatuses)));
}