# Additional dual RTX 5090 — staged, not enabled

## Target and scope

- SSH endpoint: `98.191.147.191:225`, host `obtv-llm-2`.
- Credentials: `GPU_DUAL_5090_SSH_USERNAME` and `GPU_DUAL_5090_SSH_PASSWORD`;
  values belong only in Secrets.
- GPU 0: RTX 5090, UUID `GPU-c9b70648-9d22-558e-7976-a0ea9a320d64`.
- GPU 1: RTX 5090, UUID `GPU-c78da02a-b89e-5b61-a1b2-d6836d52a25c`.
- Operator selected ComfyUI **only when GPUs are idle**.
- Port 226 is a separate RTX PRO 4500/H100 host, explicitly excluded.

## Preserved workloads

`captionforge-worker.service`, `obtv-main-ingest.service`, and the three
`obtv-ingest-*` containers were left running and unmodified.

CaptionForge retains XTTS on GPU 0 and accepts requests through its own HTTP
API. Ingestion GPU workers retain CUDA contexts on both cards and consume their
own queues. No shared reservation mechanism was found in the inspected entry
points. Zero instantaneous utilization does not establish safe exclusivity.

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

Validation passed for native MiniMax H3 image-to-video, ReferenceLatent,
UNET/CLIP/VAE loaders, and GGUF loader. No GPU render has been tested.
The source worker uses later frontend/kitchen patch versions than the v0.35.0
release tag; this is not an exact runtime clone.

## Remaining before use

1. Coordinate job intake with existing workers so ongoing jobs finish before
   ComfyUI obtains a GPU. Determine safe model unloading/reloading and failure
   recovery; GPU telemetry alone is not a lock.
2. Copy or download and checksum-verify the source worker's model set.
   Inventory found 21 of 24 loader-listed filenames missing, with three existing
   filenames not yet checksum verified. No model weights were downloaded.
   The source's two H3 NVFP4 diffusion filenames were not found in the inspected
   official MiniMax H3 repository; verify their actual provenance or transfer
   the original files rather than silently substituting another quantization.
3. Establish private, authenticated connectivity, then pin one service per
   physical GPU and test actual image/video workloads after reserving the GPU.
4. Register only verified capabilities in the application environment that
   actually dispatches production jobs.

This staging work is **not a ready-to-render installation**.
