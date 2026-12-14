import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

// Every frame is measured at the same small size so sharpness values are
// comparable between the approved scene image and rendered frames.
const MEASURE_WIDTH = 320;
const MEASURE_HEIGHT = 180;

export type FrameStats = { luma: number; sharpness: number };

async function decodeGray(file: string, seekFromEnd = false): Promise<Buffer> {
  const { stdout } = await exec("ffmpeg", [
    "-v", "error", ...(seekFromEnd ? ["-sseof", "-0.2"] : []), "-i", file, "-frames:v", "1",
    "-vf", `scale=${MEASURE_WIDTH}:${MEASURE_HEIGHT}:flags=area,format=gray`, "-f", "rawvideo", "pipe:1",
  ], { encoding: "buffer", timeout: 60000, maxBuffer: 8 * 1024 * 1024 });
  if (stdout.length !== MEASURE_WIDTH * MEASURE_HEIGHT) throw new Error("Could not decode the frame for exposure verification.");
  return stdout;
}

/** Mean luminance plus variance of a 4-neighbour Laplacian (higher = sharper). */
export function grayFrameStats(gray: Uint8Array, width = MEASURE_WIDTH, height = MEASURE_HEIGHT): FrameStats {
  let sum = 0;
  for (const value of gray) sum += value;
  let lapSum = 0, lapSq = 0, count = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const lap = gray[i - 1] + gray[i + 1] + gray[i - width] + gray[i + width] - 4 * gray[i];
      lapSum += lap; lapSq += lap * lap; count++;
    }
  }
  const mean = lapSum / count;
  return { luma: sum / gray.length, sharpness: lapSq / count - mean * mean };
}

export async function imageFrameStats(file: string): Promise<FrameStats> {
  return grayFrameStats(await decodeGray(file));
}

export async function videoFirstFrameStats(file: string): Promise<FrameStats> {
  return grayFrameStats(await decodeGray(file));
}

/** Only for measurement of legacy outputs; never used as a continuation frame. */
export async function videoLastFrameStats(file: string): Promise<FrameStats> {
  return grayFrameStats(await decodeGray(file, true));
}

export type DriftVerdict = { drifted: boolean; reason?: string };

// Cumulative thresholds against the approved scene image, not per-step drops.
export const driftThresholds = { minLumaRatio: 0.78, maxLumaRatio: 1.3, minSharpnessRatio: 0.45 } as const;

export function cumulativeDrift(anchor: FrameStats, first: FrameStats, last: FrameStats): DriftVerdict {
  const all = [anchor, first, last].flatMap(s => [s.luma, s.sharpness]);
  if (!all.every(Number.isFinite)) throw new Error("Could not measure production exposure reliably.");
  const reasons: string[] = [];
  // Near-black references make ratios meaningless; only sharpness applies there.
  if (anchor.luma >= 24) {
    for (const [label, frame] of [["first", first], ["last", last]] as const) {
      const ratio = frame.luma / anchor.luma;
      if (ratio < driftThresholds.minLumaRatio) reasons.push(`${label} frame is ${Math.round((1 - ratio) * 100)}% darker than the approved scene image`);
      if (ratio > driftThresholds.maxLumaRatio) reasons.push(`${label} frame is ${Math.round((ratio - 1) * 100)}% brighter than the approved scene image`);
    }
  }
  if (anchor.sharpness > 1) {
    for (const [label, frame] of [["first", first], ["last", last]] as const) {
      const ratio = frame.sharpness / anchor.sharpness;
      if (ratio < driftThresholds.minSharpnessRatio) reasons.push(`${label} frame has ${Math.round(ratio * 100)}% of the approved image's sharpness`);
    }
  }
  return reasons.length ? { drifted: true, reason: reasons.join("; ") } : { drifted: false };
}

async function decodeRgb(file: string, width: number, height: number): Promise<Buffer> {
  const { stdout } = await exec("ffmpeg", [
    "-v", "error", "-i", file, "-frames:v", "1",
    "-vf", `scale=${width}:${height}:flags=lanczos,format=rgb24`, "-f", "rawvideo", "pipe:1",
  ], { encoding: "buffer", timeout: 60000, maxBuffer: 256 * 1024 * 1024 });
  if (stdout.length !== width * height * 3) throw new Error("Could not decode the image for colour matching.");
  return stdout;
}

/** Per-channel histogram specification: map each source CDF onto the reference CDF. */
export function matchHistogramRgb(source: Uint8Array, reference: Uint8Array): Uint8Array {
  const out = new Uint8Array(source.length);
  for (let channel = 0; channel < 3; channel++) {
    const srcHist = new Float64Array(256), refHist = new Float64Array(256);
    for (let i = channel; i < source.length; i += 3) srcHist[source[i]]++;
    for (let i = channel; i < reference.length; i += 3) refHist[reference[i]]++;
    const cdf = (hist: Float64Array) => {
      const total = hist.reduce((a, b) => a + b, 0) || 1;
      const result = new Float64Array(256);
      let running = 0;
      for (let v = 0; v < 256; v++) { running += hist[v]; result[v] = running / total; }
      return result;
    };
    const srcCdf = cdf(srcHist), refCdf = cdf(refHist);
    const lut = new Uint8Array(256);
    let r = 0;
    for (let v = 0; v < 256; v++) {
      while (r < 255 && refCdf[r] < srcCdf[v]) r++;
      lut[v] = r;
    }
    for (let i = channel; i < source.length; i += 3) out[i] = lut[source[i]];
  }
  return out;
}

/** Colour/histogram-match a lossless frame to the approved scene image and write a PNG. */
export async function colourMatchFrame(sourcePng: string, referenceImage: string, outputPng: string, width: number, height: number): Promise<void> {
  const [source, reference] = await Promise.all([
    decodeRgb(sourcePng, width, height),
    decodeRgb(referenceImage, width, height),
  ]);
  const matched = matchHistogramRgb(source, reference);
  await new Promise<void>((resolve, reject) => {
    const child = execFile("ffmpeg", [
      "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${width}x${height}`, "-i", "pipe:0",
      "-frames:v", "1", outputPng,
    ], { timeout: 60000 }, (error) => error ? reject(error) : resolve());
    child.stdin?.end(Buffer.from(matched.buffer, matched.byteOffset, matched.byteLength));
  });
}
