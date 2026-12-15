import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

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
