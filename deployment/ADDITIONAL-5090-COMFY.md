# Additional dual RTX 5090 — ComfyUI ready on the private LAN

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
preserved. The new services use the coordinated execution gate instead.

## Separate staging installation

`/opt/comfyui/obtv-idle` contains:

- `app`: ComfyUI v0.35.0, commit
  `36da3ff763687eab86a35e1019995dd1fb369b0d`, matching the source's upstream revision.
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
After revision alignment, both also completed native H3 FL2VA tests at
768×512, 56 frames, 24 fps, 20 steps. MP4 streams decoded fully; sampled frames
showed a coherent red teapot with steam and stable lighting. The sixth contact
sheet cell is empty padding, not a black frame in the video.
Images are in each worker's output/idle-handoff directory.
Frontend, templates, and kitchen dependencies were subsequently aligned to the
source revision; pip check passed. The source has a local StringFormat change
that returns empty text unless a marker is present; that change was deliberately
not copied. These are short smoke tests, not sustained-load, full-resolution,
speech, or universal model-family qualification.

## Verification boundaries and application connection

1. Failure recovery has six mock-based tests; normal handoff has real GPU tests.
   Forced-crash recovery has not been exercised on the live services.
2. Copy or download and checksum-verify the source worker's model set.
   All 26 model files now match the source's SHA-256 values, including H3
   NVFP4, LTX, Wan, SAM, and image models. File parity is not render
   qualification for every model family.
   The operator authorized the same SSH login on the source at
   `192.168.201.221:22` (`obtv-llm3`). A read-only copy with source SHA-256
   verification completed through `copy_models.py`, producing
   `verification/model-parity.json`. Do not substitute another H3 quantization.
3. Both services are pinned to physical GPU UUIDs and reachable on the private
   LAN. ComfyUI itself is unauthenticated; keep it on the trusted network or use
   an authenticated gateway. Do not forward these ports publicly.
4. Register only verified capabilities in the application environment that
   actually dispatches production jobs.

The server is ready for private-network image/video rendering. Application
worker registration and connectivity from the actual application host have not
been performed; do not equate LAN checks with production-app integration.

## Services and incident

`obtv-idle-comfy@0` and `@1` are enabled at boot with bounded failure restarts:

- GPU 0: `http://192.168.200.165:8188`
- GPU 1: `http://192.168.200.165:8189`

Both returned HTTP 200 from the existing 5090 server over the LAN after final
configuration. Existing ingestion containers remained running through the final
configuration; CaptionForge health returned HTTP 200. No public routing or
application registration changed.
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
