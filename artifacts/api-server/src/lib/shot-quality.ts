import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ShotFrameMetrics, ShotQuality } from "@workspace/api-zod";
import { mediaStorage } from "./storage-service";
import { logger } from "./logger";

const exec = promisify(execFile);
type Node = { class_type: string; inputs: Record<string, unknown> };
type Stage = "first" | "middle" | "last";
const scalar = (v: unknown) => typeof v === "string" || typeof v === "number" ? String(v) : "Unknown";

// Read the submitted graph, not the preset or a subsequently edited template.
export function shotConfig(model: string, width: number, height: number, graph?: Record<string, unknown>) {
  const nodes = graph as Record<string, Node> | undefined;
  const find = (...types: string[]) => Object.values(nodes ?? {}).find(n => types.includes(n.class_type));
  const linked = (link: unknown) => Array.isArray(link) ? nodes?.[String(link[0])] : undefined;
  const encoder = linked(find("SaveVideo")?.inputs.video) ?? find("CreateVideo", "VHS_VideoCombine");
  const decode = linked(encoder?.inputs.images);
  const sample = linked(decode?.inputs.samples) ?? find("SamplerCustomAdvanced", "KSampler", "KSamplerAdvanced");
  const guider = linked(sample?.inputs.guider);
  const schedule = linked(sample?.inputs.sigmas) ?? find("BasicScheduler");
  const loader = linked(guider?.inputs.model ?? sample?.inputs.model) ?? find("UNETLoader", "CheckpointLoaderSimple");
  const checkpoint = scalar(loader?.inputs.unet_name ?? loader?.inputs.ckpt_name);
  const dtype = scalar(loader?.inputs.weight_dtype);
  const format = checkpoint.match(/(?:^|[_-])(nvfp4|int8|fp8|fp16|bf16|fp32)(?=[_.-])/i)?.[1];
  return {
    Backend: graph ? "Local Comfy" : "Cloud API", Model: model.replace(/^fal-ai\//, ""),
    Checkpoint: checkpoint, Precision: format ? `${format.toUpperCase()} (filename), loader: ${dtype}` : dtype,
    Resolution: `${width} × ${height}`, Steps: scalar(schedule?.inputs.steps ?? sample?.inputs.steps),
    CFG: guider?.class_type === "BasicGuider" ? "Off (BasicGuider)" : scalar(guider?.inputs.cfg ?? sample?.inputs.cfg),
    Sampler: scalar(linked(sample?.inputs.sampler)?.inputs.sampler_name ?? sample?.inputs.sampler_name),
    Scheduler: scalar(schedule?.inputs.scheduler ?? sample?.inputs.scheduler),
    "Tiled VAE": decode?.class_type === "VAEDecodeTiled" ? "Yes" : decode?.class_type === "VAEDecode" ? "No (standard node)" : "Unknown",
  };
}

/** Full-frame BT.709 Y' in 0–255; Laplacian variance on the central half of each axis. */
function metrics(rgb: Buffer, w: number, h: number): ShotFrameMetrics {
  if (rgb.length !== w * h * 3 || w < 8 || h < 8) throw new Error("Incomplete quality sample");
  const y = new Uint8Array(w * h), bins = new Uint32Array(256);
  let total = 0;
  for (let i = 0, j = 0; i < y.length; i++, j += 3) {
    const luma = Math.round(.2126 * rgb[j] + .7152 * rgb[j + 1] + .0722 * rgb[j + 2]);
    y[i] = luma; bins[luma]++; total += luma;
  }
  function percentile(p: number) {
    let count = 0;
    for (let v = 0; v < bins.length; v++) if ((count += bins[v]) >= y.length * p) return v;
    return 255;
  }
  let sum = 0, square = 0, count = 0;
  for (let row = Math.floor(h / 4) + 1; row < Math.floor(3 * h / 4) - 1; row++) {
    for (let x = Math.floor(w / 4) + 1; x < Math.floor(3 * w / 4) - 1; x++) {
      const i = row * w + x;
      const lap = y[i - 1] + y[i + 1] + y[i - w] + y[i + w] - 4 * y[i];
      sum += lap; square += lap * lap; count++;
    }
  }
  return { mean: total / y.length, p5: percentile(.05), p95: percentile(.95), sharpness: square / count - (sum / count) ** 2 };
}

async function sample(file: string, width: number, height: number, index = 0) {
  const { stdout } = await exec("ffmpeg", ["-v", "error", "-threads", "2", "-i", file, "-map", "0:v:0",
    "-vf", `select=eq(n\\,${index}),scale=${width}:${height}:flags=lanczos,format=rgb24`,
    "-vsync", "0", "-frames:v", "1", "-f", "rawvideo", "pipe:1"],
  { encoding: "buffer", timeout: 90_000, maxBuffer: width * height * 3 + 1024 });
  return metrics(stdout, width, height);
}

function changes(from: ShotFrameMetrics | undefined, to: ShotFrameMetrics | undefined, encoder = false) {
  if (!from || !to) return [];
  const issues: string[] = [];
  const delta = to.mean - from.mean;
  if (Math.abs(delta) > Math.max(encoder ? 3 : 8, from.mean * (encoder ? .05 : .22))) {
    issues.push(`mean luma ${delta > 0 ? "+" : ""}${delta.toFixed(1)}`);
  }
  if (from.sharpness > 1 && to.sharpness < from.sharpness * (encoder ? .8 : .45)) {
    issues.push(`sharpness down ${Math.round(100 * (1 - to.sharpness / from.sharpness))}%`);
  }
  return issues;
}

export async function startQuality(shotId: string, config: Record<string, string>, width: number, height: number,
  key?: string, scene?: string): Promise<ShotQuality> {
  const report: ShotQuality = { config, warnings: [], notes: [] };
  logger.info({ shotId, config }, "Shot render configuration");
  for (const [stage, source] of [["scene", scene], ["keyframe", key]] as const) {
    if (!source) continue;
    try { report[stage] = await sample(mediaStorage.resolvePath(source), width, height); }
    catch (err) { logger.warn({ shotId, stage, err }, "Input measurement unavailable"); report.notes.push(`${stage} unavailable`); }
  }
  const difference = changes(report.scene, report.keyframe);
  if (difference.length) report.notes.push(`Keyframe vs scene: ${difference.join(", ")}. Framing may differ.`);
  return report;
}

export async function finishQuality(shotId: string, report: ShotQuality, output: string,
  width: number, height: number, frames?: Partial<Record<Stage, Buffer>>) {
  if (!frames) report.notes.push("Cloud does not expose decoded tensors or private model settings.");
  for (const stage of ["first", "middle", "last"] as const) {
    if (!frames) break;
    const bytes = frames[stage];
    if (!bytes) { report.notes.push(`Decoded ${stage} unavailable`); continue; }
    try {
      const dir = await mkdtemp(path.join(tmpdir(), "shot-sample-"));
      try {
        const file = path.join(dir, "frame.png");
        await writeFile(file, bytes);
        report[stage] = await sample(file, width, height);
      } finally { await rm(dir, { recursive: true, force: true }); }
    } catch (err) { logger.warn({ shotId, stage, err }, "Tensor measurement unavailable"); report.notes.push(`Decoded ${stage} unavailable`); }
  }
  try {
    const file = mediaStorage.resolvePath(output);
    // Count presentation frames rather than approximating the last timestamp.
    const { stdout } = await exec("ffprobe", ["-v", "error", "-select_streams", "v:0", "-count_frames",
      "-show_entries", "stream=codec_name,nb_read_frames", "-of", "json", file], { timeout: 90_000 });
    const stream = JSON.parse(stdout).streams[0];
    const count = Number(stream.nb_read_frames);
    report.config.Codec = stream.codec_name === "h264" ? "H.264" : scalar(stream.codec_name);
    if (!Number.isSafeInteger(count) || count < 1) throw new Error("Cannot count output frames");
    report.encoded = await sample(file, width, height, count - 1);
  } catch (err) { logger.warn({ shotId, err }, "Encoded measurement unavailable"); report.notes.push("Encoded last frame unavailable"); }
  for (const [label, a, b, encoder] of [
    ["Frame 0 → middle", report.first, report.middle, false], ["Frame 0 → last", report.first, report.last, false],
    ["Middle → last", report.middle, report.last, false], ["Encoder loss", report.last, report.encoded, true],
  ] as const) {
    const issues = changes(a, b, encoder);
    if (issues.length) report.warnings.push(`${label}: ${issues.join(", ")}`);
  }
  logger.info({ shotId, report }, "Shot quality measurements");
  return report;
}
