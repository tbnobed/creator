type Graph = Record<string, { class_type: string; inputs: Record<string, unknown> }>;
import type { NativeComposition } from "./image-native-composition";
export const portraitRemovalModel = "birefnet.safetensors";
export const portraitPlacementNodes = ["LoadImage", "ImageScale", "LoadBackgroundRemovalModel", "RemoveBackground",
  "SolidMask", "MaskComposite", "MaskToImage", "ImageCompositeMasked", "SaveImage"];

export function hasPortraitPlacementSchemas(info: Record<string, any>): boolean {
  const combo = info.LoadBackgroundRemovalModel?.input?.required?.bg_removal_name;
  const options = Array.isArray(combo?.[0]) ? combo[0] : combo?.[1]?.options;
  return portraitPlacementNodes.every(name => info[name])
    && Array.isArray(options) && options.includes(portraitRemovalModel)
    && info.RemoveBackground?.input?.required?.image?.[0] === "IMAGE"
    && info.RemoveBackground?.output?.[0] === "MASK";
}

/** Segment approved pixels, fit without stretching, and composite. No diffusion or pose inference. */
export function applyPortraitPlacement(graph: Graph, plan: NativeComposition, encodings: string[],
  width: number, height: number, dimensions: Array<{ width: number; height: number } | null>) {
  let next = 2000;
  const add = (class_type: string, inputs: Record<string, unknown>) => {
    const id = String(next++); graph[id] = { class_type, inputs }; return [id, 0];
  };
  const model = add("LoadBackgroundRemovalModel", { bg_removal_name: portraitRemovalModel });
  let composite = add("ImageScale", { image: ["14", 0], width, height, crop: "disabled", upscale_method: "lanczos" });
  if (plan.backgroundReferenceIndexes.length !== 1) throw new Error("Pose-preserving placement requires one approved location reference.");
  for (const [index, subject] of plan.subjects.entries()) {
    const size = dimensions[subject.referenceIndex];
    const encode = graph[encodings[subject.referenceIndex]];
    const resize = encode && graph[(encode.inputs.pixels as string[])[0]];
    const source = resize?.inputs.image;
    if (!size || !source) throw new Error(`Approved reference dimensions are missing for ${subject.name}.`);
    const ratio = Math.min(subject.width / size.width, subject.height / size.height);
    const w = Math.max(1, Math.round(size.width * ratio)), h = Math.max(1, Math.round(size.height * ratio));
    const dx = Math.floor((subject.width - w) / 2), dy = subject.height - h;
    const image = add("ImageScale", { image: source, width: w, height: h, crop: "disabled", upscale_method: "lanczos" });
    const mask = add("RemoveBackground", { bg_removal_model: model, image });
    const empty = add("SolidMask", { value: 0, width: subject.width, height: subject.height });
    const padded = add("MaskComposite", { destination: empty, source: mask, x: dx, y: dy, operation: "add" });
    const maskImage = add("MaskToImage", { mask: padded });
    add("SaveImage", { images: maskImage, filename_prefix: `obtv-composition-mask-${index}` });
    composite = add("ImageCompositeMasked", { destination: composite, source: image,
      x: subject.x + dx, y: subject.y + dy, resize_source: false, mask });
  }
  graph["18"].inputs.images = composite;
  // Remove every unused diffusion loader/encoder/sampler, not just output links.
  const keep = new Set<string>();
  const visit = (id: string) => {
    if (keep.has(id)) return;
    keep.add(id);
    for (const value of Object.values(graph[id].inputs)) {
      if (Array.isArray(value) && typeof value[0] === "string" && graph[value[0]]) visit(value[0]);
    }
  };
  for (const [id, node] of Object.entries(graph)) if (node.class_type === "SaveImage") visit(id);
  for (const id of Object.keys(graph)) if (!keep.has(id)) delete graph[id];
}
