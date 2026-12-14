import { parseApiWorkflow } from "./workflow-parser";

export type ParameterMappings = Record<string, { nodeId: string; input: string }>;

type WorkflowNode = {
  class_type?: unknown;
  inputs?: Record<string, unknown>;
};

function isNodeLink(value: unknown, nodeId: string): boolean {
  return Array.isArray(value) && value.length >= 2 && value[0] === nodeId;
}

function removeUnusedImageNodes(
  workflow: Record<string, WorkflowNode>,
  mappings: ParameterMappings,
  parameters: Record<string, string | number | undefined>,
): void {
  for (const [field, mapping] of Object.entries(mappings)) {
    if (!/^(?:(referenceImage|settingImage)\d+|firstFrame|lastFrame)$/.test(field) || parameters[field] !== undefined) continue;

    const mappedNode = workflow[mapping.nodeId];
    if (!mappedNode?.inputs) continue;

    if (mappedNode.class_type !== "LoadImage") {
      delete mappedNode.inputs[mapping.input];
      continue;
    }

    delete workflow[mapping.nodeId];
    for (const node of Object.values(workflow)) {
      if (!node.inputs) continue;
      for (const [inputName, value] of Object.entries(node.inputs)) {
        if (isNodeLink(value, mapping.nodeId)) {
          delete node.inputs[inputName];
        }
      }
    }
  }
}

// MiniMaxH3AddGuide outputs (positive, latent) and fails at run time when its
// image/audio anchor is missing. When the optional first-frame image was
// removed above, route its consumers back to the unguided inputs instead.
const guidePassThroughInputs = ["positive", "latent"];

function bypassUnanchoredGuides(workflow: Record<string, WorkflowNode>): void {
  for (const [guideId, guide] of Object.entries(workflow)) {
    if (guide.class_type !== "MiniMaxH3AddGuide" || !guide.inputs) continue;
    if (guide.inputs.image !== undefined || guide.inputs.audio !== undefined) continue;
    for (const node of Object.values(workflow)) {
      if (!node.inputs) continue;
      for (const [inputName, value] of Object.entries(node.inputs)) {
        if (!isNodeLink(value, guideId)) continue;
        const source = guide.inputs[guidePassThroughInputs[Number((value as unknown[])[1])] ?? ""];
        if (source === undefined) {
          throw new Error(`MiniMaxH3AddGuide node ${guideId} has no anchor and its output cannot be bypassed`);
        }
        node.inputs[inputName] = source;
      }
    }
    delete workflow[guideId];
  }
}

export function buildWorkflow(
  masterWorkflow: Record<string, unknown>,
  mappings: ParameterMappings,
  parameters: Record<string, string | number | undefined>,
): Record<string, unknown> {
  const { workflow } = parseApiWorkflow(masterWorkflow);
  const clone = structuredClone(workflow) as Record<string, WorkflowNode>;
  removeUnusedImageNodes(clone, mappings, parameters);
  bypassUnanchoredGuides(clone);
  for (const [field, value] of Object.entries(parameters)) {
    if (value === undefined) continue;
    const mapping = mappings[field];
    if (!mapping) continue;
    const node = clone[mapping.nodeId];
    if (!node?.inputs || !(mapping.input in node.inputs)) {
      throw new Error(`Workflow mapping for ${field} does not match the imported API workflow`);
    }
    node.inputs[mapping.input] = value;
  }
  return clone;
}
export const LAST_FRAME_SELECT_NODE_ID = "obtv_last_frame_select";
export const LAST_FRAME_SAVE_NODE_ID = "obtv_last_frame_save";
const videoEncoderInputs: Record<string, string> = {
  CreateVideo: "images",
  VHS_VideoCombine: "images",
  SaveAnimatedWEBP: "images",
  SaveAnimatedPNG: "images",
};

/**
 * Add a lossless PNG of the final decoded frame, taken from the same IMAGE
 * batch the video encoder receives, so continuation never re-decodes H.264.
 * ComfyUI's ImageFromBatch clamps batch_index to the last frame.
 */
export function addLosslessLastFrameOutput(workflow: Record<string, unknown>): boolean {
  const nodes = workflow as Record<string, WorkflowNode>;
  let frames: unknown;
  for (const node of Object.values(nodes)) {
    const input = typeof node.class_type === "string" ? videoEncoderInputs[node.class_type] : undefined;
    const link = input ? node.inputs?.[input] : undefined;
    if (Array.isArray(link) && link.length >= 2) { frames = link; break; }
  }
  if (!frames) return false;
  nodes[LAST_FRAME_SELECT_NODE_ID] = {
    class_type: "ImageFromBatch",
    inputs: { image: frames, batch_index: 4095, length: 1 },
  };
  nodes[LAST_FRAME_SAVE_NODE_ID] = {
    class_type: "SaveImage",
    inputs: { images: [LAST_FRAME_SELECT_NODE_ID, 0], filename_prefix: "obtv/last-frame" },
  };
  return true;
}
