# Additional dual RTX 5090 — image handoffs verified, rollout incomplete

## Target and scope

- SSH endpoint: `98.191.147.191:225`, host `obtv-llm-2`.
- Credentials: `GPU_DUAL_5090_SSH_USERNAME` and `GPU_DUAL_5090_SSH_PASSWORD`;
  values belong only in Secrets.
- GPU 0: RTX 5090, UUID `GPU-c9b70648-9d22-558e-7976-a0ea9a320d64`.
- GPU 1: RTX 5090, UUID `GPU-c78da02a-b89e-5b61-a1b2-d6836d52a25c`.
- Operator selected ComfyUI **only when GPUs are idle**.
- Port 226 is a separate RTX PRO 4500/H100 host, explicitly excluded.

## Preserved workloads

The operator authorized coordinated scheduling. CaptionForge and ingestion
remain installed and are restored after guarded renders.

CaptionForge retains XTTS on GPU 0 and accepts requests through its own HTTP
API. Ingestion GPU workers retain CUDA contexts on both cards and consume their
own queues. Zero instantaneous utilization does not establish safe exclusivity.
The new execution gate gracefully drains the relevant workers, waits for their
GPU contexts to disappear, renders, unloads model/output caches, then restores
the previously running workers. A per-GPU cooldown gives ingestion time between
renders. Idle ComfyUI CUDA contexts remain resident (about 734 MiB observed);
the policy prevents competing render workloads, not every CUDA context.

The existing `comfyui-image.service` and `comfyui-video.service` masks were
preserved. Do not remove these masks or register a new live worker before the
sharing policy is enforceable.

## Separate staging installation

`/opt/comfyui/obtv-idle` contains:

- `app`: ComfyUI v0.35.0, commit
  `40c4fcdf513a4523e39d54a9d391908af8df8171`.
- `runtime`: isolated Python environment, Torch 2.14.0+cu130,
  torchaudio 2.11.0+cu130, torchvision 0.29.1+cu130.
  Torchaudio 2.14.0 is not available in the CUDA 13.0 index; the installed
  combination resolved successfully and passed `pip check`.
- GGUF node revision `6ea2651e7df66d7585f6ffee804b20e92fb38b8a`.
- `verification`: source endpoint snapshots, model-gap report, CPU startup log,
  and CPU validation report.

`prepare-idle-comfy.sh` stages the runtime. `verify-comfy-cpu.py` starts a
temporary **loopback, CPU-only** instance, validates required node availability,
and terminates that instance. Neither script enables a production service.

Initial CPU validation passed for native MiniMax H3 image-to-video,
ReferenceLatent, UNET/CLIP/VAE loaders, and GGUF loader. Both GPUs subsequently
completed a real FLUX render through the gate and restored their workers.
Images are in each worker's output/idle-handoff directory.
The source worker uses later frontend/kitchen patch versions than the v0.35.0
release tag; this is not an exact runtime clone.

## Remaining before use

1. Failure recovery has six mock-based tests; normal handoff has real GPU tests.
   Forced-crash recovery has not been exercised on the live services.
2. Copy or download and checksum-verify the source worker's model set.
   FLUX Klein, Qwen Image, and Z-Image weights/encoders/VAEs are now installed
   with upstream SHA-256 verification. Only FLUX has been render-tested here.
   Video weights and exact source parity remain incomplete.
   The source's two H3 NVFP4 diffusion filenames were not found in the inspected
   official MiniMax H3 repository; verify their actual provenance or transfer
   the original files rather than silently substituting another quantization.
3. Establish private, authenticated connectivity, then pin one service per
   physical GPU and test actual image/video workloads after reserving the GPU.
4. Register only verified capabilities in the application environment that
   actually dispatches production jobs.

This staging work is **not a ready-to-render installation**.

## Services and incident

`obtv-idle-comfy@0` and `@1` are running on loopback ports 8188 and 8189 for
verification only. They are not enabled at boot or registered in the application.
The helper and gate are root-owned under `/usr/local/lib/obtv-idle-comfy`.
The helper only grants leases to descendants of the matching managed service.
Original ComfyUI masks remain intact.

`deployment/idle-comfy` contains the installation, gate, recovery helper, tests,
and real-render verification script. A durable handoff record is kept under
`/var/lib/obtv-idle-comfy`; service ExecStopPost recovers interrupted handoffs.
CaptionForge now has an infinite graceful stop timeout so accepted dubbing
BackgroundTasks are not killed to make room for a render.

During the initial supervisor update, killing only the docker CLI parent left
the compose plugin alive; it initiated a group shutdown and all three ingestion
containers restarted once. This was reported to the operator. Logs in that
window showed three task successes and no WorkerLostError, but this does not
prove that no job was interrupted. The installer now refuses this migration
when the old abort-on-container-exit supervisor is still active.

The running supervisor no longer uses abort-on-container-exit. Subsequent
individual GPU handoffs left the CPU worker running and restored GPU workers.
Do not repeat the former parent-only supervisor replacement procedure.
