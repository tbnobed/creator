import test from "node:test";
import assert from "node:assert/strict";
import { comfyPromptTerminalFailure } from "./generation-service";

const id = "abc";
test("reports ComfyUI execution errors", () => {
  const history = { [id]: { outputs: {}, status: { status_str: "error", completed: false, messages: [["execution_error", { node_type: "KSampler", exception_message: "CUDA out of memory" }]] } } };
  assert.match(comfyPromptTerminalFailure(history, null, id)!, /KSampler: CUDA out of memory/);
});
test("reports finished prompts with no video", () => {
  assert.match(comfyPromptTerminalFailure({ [id]: { outputs: {}, status: { status_str: "success", completed: true } } }, null, id)!, /without producing a video/);
});
test("waits while the prompt is queued or running", () => {
  assert.equal(comfyPromptTerminalFailure({}, { queue_running: [[0, id]], queue_pending: [] }, id), null);
  assert.equal(comfyPromptTerminalFailure({}, { queue_running: [], queue_pending: [[1, id]] }, id), null);
});
test("reports prompts the worker lost", () => {
  assert.match(comfyPromptTerminalFailure({}, { queue_running: [], queue_pending: [] }, id)!, /no longer has this render/);
});
