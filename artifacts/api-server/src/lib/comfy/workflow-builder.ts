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
export const qualityNodes = {
  first: "obtv_first_frame_save", middle: "obtv_middle_frame_save", last: LAST_FRAME_SAVE_NODE_ID,
};

/** Branch directly from the IMAGE tensor feeding the selected video output.
 * SaveImage gives the API lossless PNG transport at the encoder's 8-bit input
 * depth. Never reconstruct a missing tensor sample from compressed video. */
export function addQualityOutputs(workflow: Record<string, unknown>, frameCount: number) {
  const nodes = workflow as Record<string, WorkflowNode>;
  const output = Object.values(nodes).find(n => n.class_type === "SaveVideo");
  const video = output?.inputs?.video;
  const encoder = Array.isArray(video) ? nodes[String(video[0])] :
    Object.values(nodes).find(n => n.class_type === "VHS_VideoCombine" || n.class_type === "CreateVideo");
  const frames = encoder?.inputs?.images;
  if (!Array.isArray(frames)) return false;
  // H3's normalized count mirrors the workflow's 5 + 17n length expression.
  // ImageFromBatch clamps the sentinel to the actual final batch element.
  for (const [name, index] of [["first", 0], ["middle", Math.floor(frameCount / 2)], ["last", 4095]] as const) {
    const select = name === "last" ? LAST_FRAME_SELECT_NODE_ID : `obtv_${name}_frame_select`;
    nodes[select] = { class_type: "ImageFromBatch", inputs: { image: frames, batch_index: index, length: 1 } };
    nodes[qualityNodes[name]] = {
      class_type: "SaveImage",
      inputs: { images: [select, 0], filename_prefix: `obtv/${name}-frame` },
    };
  }
  return true;
}
