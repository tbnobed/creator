# Image generation models: setup and download (handoff for Claude Code)

Goal: install the OBTV local image-generation models on the **RTX 5090** GPU workers, including
**Ming-Image-0.2-Design**. Read the whole file before starting.

## Ground rules (from the operator)

- **Only RTX 5090 GPUs are used.** Do not install on, or plan around, the A100 / H100 machines.
- **Download every model from Hugging Face.** Do not copy model files from any existing server.
- Never print, log, or write passwords or `HF_TOKEN` into files. SSH details are in `replit.md` under
  "GPU worker access"; credentials are in workspace secrets.
- Before touching a worker: check the real GPU (`nvidia-smi` must report RTX 5090), the running
  ComfyUI process, the models directory, system RAM (`free -g`), and the ComfyUI queue. Do not restart
  an occupied worker.
- Preserve existing video (MiniMax H3), voice, CaptionForge and ingestion workloads and their Python
  environments. Do not upgrade ComfyUI's Python/Torch to install an image model.
- On `obtv-llm-2`, ComfyUI runs only when the GPUs are idle (existing gate). Respect it.
- Do not connect new workers to the app, assign capability tags, or submit test renders to the app
  until the operator asks. Do not run paid Cloud jobs.
- Check free disk space first. Keep a 5 GiB reserve after all downloads.

## RTX 5090 hosts

| Host | Access | GPUs | ComfyUI |
| --- | --- | --- | --- |
| `obtv-llm3` | SSH `192.168.201.221:22` via the dual-H100 host's internal network | 2× RTX 5090 32 GB | `:8188`, `:8189` |
| `obtv-llm-2` | SSH `98.191.147.191:225` | 2× RTX 5090 32 GB | `192.168.200.165:8188` / `:8189`, idle-only, not connected to the app |

Port 226 on `98.191.147.191` is a different machine (`ai-gpu-svr1`). Do not install there.
Find each ComfyUI models directory from the running process (`ps`, service unit, `extra_model_paths.yaml`);
do not guess.

## Part A: ComfyUI image models (already supported by the app)

The app's Image Studio runs these through ComfyUI. Filenames are exact; the app checks them by name.
All three run on RTX 5090 (Blackwell) with the existing ComfyUI that already runs MiniMax H3.

| Capability tag | `diffusion_models/` | `text_encoders/` | `vae/` |
| --- | --- | --- | --- |
| `flux2-klein` | `flux-2-klein-4b.safetensors` | `qwen_3_4b.safetensors` | `flux2-vae.safetensors` |
| `qwen-image-2512` | `qwen_image_2512_fp8_e4m3fn.safetensors` | `qwen_2.5_vl_7b_fp8_scaled.safetensors` | `qwen_image_vae.safetensors` |
| `z-image-turbo` | `z_image_turbo_bf16.safetensors` | `qwen_3_4b.safetensors` | `ae.safetensors` |

Use the existing installer. It downloads pinned Comfy-Org revisions from Hugging Face, resumes `.part`
files, verifies SHA-256 for every file (including ones already present), refuses to overwrite files
that differ, and never restarts services:

```bash
scp -P <port> scripts/provision-image-studio-models.py <user>@<host>:/tmp/obtv-provision-image-models.py
# then, on the worker, as the owner of the models directory:
python3 /tmp/obtv-provision-image-models.py --models-dir <ComfyUI>/models
```

The script must finish with `ALL IMAGE STUDIO MODEL FILES VERIFIED`. Then confirm ComfyUI lists
the files (`GET /object_info/UNETLoader`, `/object_info/CLIPLoader`, `/object_info/VAELoader`). A
running ComfyUI may need a model-list refresh, not a restart.

## Part B: Ming-Image-0.2-Design (new, NOT a ComfyUI model)

- Source: https://huggingface.co/inclusionAI/Ming-Image-0.2-Design (MIT licence, public, no token needed).
- What it is: a 6B visual-design text-to-image model (posters, product hero images, UI mockups,
  strong text rendering). It is a Diffusers-format multi-folder checkpoint (MLLM + connector + DiT + VAE),
  **not** single ComfyUI `.safetensors` files. Do not put it in `ComfyUI/models/` and do not try to load
  it with ComfyUI loader nodes.

### B1. Runtime for RTX 5090: DiffSynth-Studio

- **Do not use** the official `inclusionAI/Ming-Image` repo's `requirements.txt`: it pins Torch 2.4.0,
  which has no RTX 5090 (sm_120) support, and it was validated only on 80 GB GPUs.
- Use **DiffSynth-Studio** (https://github.com/modelscope/DiffSynth-Studio), which officially supports
  Ming-Image-0.2-Design with VRAM management ("minimum 3 GB VRAM" by offloading). Reference scripts:
  `examples/ming_image/model_inference_low_vram/Ming-Image-0.2-Design.py`, and the doc
  `docs/en/Model_Details/Ming-Image.md`.
- Memory reality on a 32 GB card: the BF16 DiT is ~12.3 GB and fits; the MLLM condition encoder is
  ~34 GB and does not. It must be offloaded to CPU RAM or disk. Check `free -g`: CPU offload
  needs roughly 50 GB of free system RAM; otherwise use the disk-offload config from the example.
- Use one GPU per Ming process. Only run when that GPU is idle (no H3 render, no CaptionForge/ingestion job).

### B2. Separate environment (never ComfyUI's venv)

```bash
sudo mkdir -p /opt/ming-image && sudo chown "$USER" /opt/ming-image
cd /opt/ming-image
git clone https://github.com/modelscope/DiffSynth-Studio.git diffsynth
cd diffsynth && git rev-parse HEAD          # record the commit; Ming support landed 2026-11-27
python3 -m venv /opt/ming-image/venv
/opt/ming-image/venv/bin/pip install --upgrade pip
# Blackwell needs a CUDA 12.8+ Torch build. DiffSynth's entropack quantization needs torch >= 2.10.
/opt/ming-image/venv/bin/pip install torch torchvision --index-url https://download.pytorch.org/whl/cu130
/opt/ming-image/venv/bin/pip install -e .
/opt/ming-image/venv/bin/python -c "import torch; print(torch.__version__, torch.cuda.get_device_capability(0))"
```

The last line must print a Torch ≥ 2.10 build and `(12, 0)`. If not, stop and report.

### B3. Download the weights (pinned revision, ~52.9 GB, Hugging Face only)

```bash
/opt/ming-image/venv/bin/pip install -U "huggingface_hub[cli]"
/opt/ming-image/venv/bin/hf download inclusionAI/Ming-Image-0.2-Design \
  --revision 0d203f806e99f4979d26ea3d19f60a7bd4f2292b \
  --local-dir /opt/ming-image/models/Ming-Image-0.2-Design \
  --exclude "assets/*"
```

Re-run the same command to resume after an interruption. Then verify every weight file
(`sha256sum`) against this list:

| File | Bytes | SHA-256 |
| --- | --- | --- |
| `connector/model-00001-of-00002.safetensors` | 4996670464 | `61de36bbaeb01ea90e951e83c5e51d796212a853cbb3bc46bdda145e14580b15` |
| `connector/model-00002-of-00002.safetensors` | 1178224960 | `00791834d06a42457fb6f2d54ce20157edee41091da4bdc830b63095be4cefcc` |
| `mllm/model-00001-of-00007.safetensors` | 4998661520 | `7cf3d5e41fb13a949e86608409ca1189750aa707c1d15629be96230d676547fb` |
| `mllm/model-00002-of-00007.safetensors` | 4998900968 | `5680a7125f2fe651477965aaa2b6915b86a1c7a29290c352de0aa3b3a024d8af` |
| `mllm/model-00003-of-00007.safetensors` | 4998900968 | `98b2769083e814bdf1fdb70005ac3283319c13a8e0d0e0f9aceb610e3072550c` |
| `mllm/model-00004-of-00007.safetensors` | 4998902480 | `aa782d99765ec843e1ea9760b6f0b274a66a36c761b7de9ee36a1e32485df19d` |
| `mllm/model-00005-of-00007.safetensors` | 4998903352 | `92210b0acbca03b224498f8e1bad0fc17ed1898f38cfc5fead5247cb2bcdc3e3` |
| `mllm/model-00006-of-00007.safetensors` | 4998903352 | `66c4092e8235aabbfc44ff230bce613f7e31a75f0b14fe7a6532e05889d5dd31` |
| `mllm/model-00007-of-00007.safetensors` | 4011054224 | `139c1952cde5680460d02eb1a8ad8d96273f0472afff0460bb39cbbeb43b4692` |
| `mllm/tokenizer.json` | 12210709 | `e7ff01708d504f7bf4dbf7f5815adde57bab9a40e7f563ab6ad1acace4464917` |
| `mlp/model.safetensors` | 124837576 | `7bb7e09c8f56cc568a22afb9e4dfebfdf1efca06586c7dfcb995588cc984ca44` |
| `transformer/diffusion_pytorch_model-00001-of-00005.safetensors` | 2990953408 | `ed3d06ee23f3262cce711ab28474f1d89849c14092c71de26570fcab0f89dd61` |
| `transformer/diffusion_pytorch_model-00002-of-00005.safetensors` | 2924069536 | `efb606d8e090a294a30b8ff6543619f47fef38e0651c415fc1d3ec9805e78739` |
| `transformer/diffusion_pytorch_model-00003-of-00005.safetensors` | 2973221624 | `209c3e966b4277a8a2e10bb2d5da705b5a2d38acb0edefe94ccbcc3673f026fa` |
| `transformer/diffusion_pytorch_model-00004-of-00005.safetensors` | 2973221616 | `f2119547bc314265cd1822ed85bcc1922de0187929c21c200f151f20313fc28c` |
| `transformer/diffusion_pytorch_model-00005-of-00005.safetensors` | 448391960 | `73a34df0a36e328912c3c9450f06f94e96885bb6e5d335bfc1c52ba99ad65b7f` |
| `vae/diffusion_pytorch_model.safetensors` | 253817336 | `06520463778e64dca1039c7447890065ee220bc408d15412182e5c3e06f304f1` |

The small JSON configs (`config.json`, `*/config.json`, index files, `scheduler/`, tokenizer configs,
`preprocessor_config.json`) must also be present.

DiffSynth downloads from ModelScope by default. Never let it do that. Load from the local folder
above with `ModelConfig(path=[...])` (a list of the shard files per component, and the `mllm/` folder for
`tokenizer_config`), and set `DIFFSYNTH_SKIP_DOWNLOAD=True` before importing `diffsynth` so it cannot
fetch anything.

### B4. One smoke test (only on an idle GPU, only with operator approval)

Copy `examples/ming_image/model_inference_low_vram/Ming-Image-0.2-Design.py` to
`/opt/ming-image/smoke.py`, keep its `vram_config` / `disk_vram_config`, change every `ModelConfig`
to the local `path=` lists, and use a short prompt at **1024×1024**, 12 steps, `cfg_scale=1.0`, `seed=0`:

```bash
cd /opt/ming-image
DIFFSYNTH_SKIP_DOWNLOAD=True CUDA_VISIBLE_DEVICES=<idle gpu> /opt/ming-image/venv/bin/python smoke.py
```

Record: load time, generation time, peak GPU memory (`nvidia-smi --query-gpu=memory.used --format=csv -l 1`),
peak system RAM, and whether the text in the image is legible. If it works, try 2048×2048 (the model's
default) and report the same numbers. If it runs out of memory, switch the DiT from CPU offload to the
disk config before trying anything else, and report.

### B5. Serving (prepare only, do not connect to the app)

The app cannot call Ming yet. It has no adapter for it, because Ming is not a ComfyUI workflow.
Adding it to Image Studio is a separate app change, built after the smoke-test numbers are known.
Do not start a long-running service or open a network port unless the operator asks.

## Report back

For each host: hostname, `nvidia-smi` GPU model, system RAM, ComfyUI models directory, Part A script
result, DiffSynth commit, Torch/CUDA version and device capability, Ming checksum results, disk free
after install, smoke-test timings and peak memory (if approved), and anything skipped or failed with
the exact error.
