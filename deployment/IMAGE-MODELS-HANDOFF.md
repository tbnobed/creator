# Image generation models — setup and download (handoff for Claude Code)

Goal: install the OBTV local image-generation models on a GPU worker, including
**Ming-Image-0.2-Design**. Read the whole file before starting.

## Ground rules (from the operator)

- **Download every model from Hugging Face.** Do not copy model files from any existing server.
- Never print, log, or write passwords or `HF_TOKEN` into files. SSH details are in `replit.md` under
  "GPU worker access"; credentials are in workspace secrets.
- Before touching a worker: check the real GPU (`nvidia-smi`), the running ComfyUI process, the models
  directory, and the ComfyUI queue. Do not restart an occupied worker.
- Preserve existing video, voice, CaptionForge and ingestion workloads and their Python environments.
  Do not upgrade ComfyUI's Python/Torch to install an image model.
- Do not connect new workers to the app, assign capability tags, or submit test renders to the app
  until the operator asks. Do not run paid Cloud jobs.
- Check free disk space first. Keep a 5 GiB reserve after all downloads.

## Part A — ComfyUI image models (already supported by the app)

The app's Image Studio runs these through ComfyUI. Filenames are exact; the app checks them by name.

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

Known model directories: A100 port 225 → `/home/ubuntu/ComfyUI/models`;
port 226 → `sudo -u comfyui ... --models-dir /srv/comfyui/models`. For any other host, find the
directory from the running ComfyUI process rather than guessing.

The script must finish with `ALL IMAGE STUDIO MODEL FILES VERIFIED`. Then confirm ComfyUI lists
the files (`GET /object_info/UNETLoader`, `/object_info/CLIPLoader`, `/object_info/VAELoader`) —
a running ComfyUI may need a model-list refresh, not a restart.

## Part B — Ming-Image-0.2-Design (new, NOT a ComfyUI model)

- Source: https://huggingface.co/inclusionAI/Ming-Image-0.2-Design (MIT licence, public, no token needed).
- Code: https://github.com/inclusionAI/Ming-Image (same inference code as 0.1).
- What it is: a 6B visual-design text-to-image model (posters, product hero images, UI mockups,
  strong text rendering). It is a Diffusers-format multi-folder checkpoint (MLLM + connector + DiT + VAE),
  **not** single ComfyUI `.safetensors` files. Do not put it in `ComfyUI/models/` and do not try to load
  it with ComfyUI loader nodes.

### B1. Pick the right GPU

- Validated configuration: **one CUDA GPU with ≥ 80 GiB memory, BF16**. Use one of the A100 80GB
  workers (SSH ports 225/226 — both verified as A100 80GB PCIe).
- Its pinned environment is **Torch 2.4.0**, which does not support RTX 5090 / Blackwell (sm_120).
  Do not install it on the 5090 machines. If the operator later wants it on a 5090, that needs the
  DiffSynth-Studio low-VRAM path (https://github.com/modelscope/DiffSynth-Studio/tree/main/examples/ming_image)
  with a newer Torch, and it must be tested separately. Report back instead of improvising.
- Only use a GPU that is idle; Ming takes most of an 80 GB card while it runs.

### B2. Separate environment (never ComfyUI's venv)

```bash
sudo mkdir -p /opt/ming-image && sudo chown "$USER" /opt/ming-image
cd /opt/ming-image
git clone https://github.com/inclusionAI/Ming-Image code
cd code && git rev-parse HEAD          # record the commit in your report
python3 -m venv /opt/ming-image/venv
/opt/ming-image/venv/bin/pip install --upgrade pip
/opt/ming-image/venv/bin/pip install -r requirements.txt
```

`requirements.txt` pins torch 2.4.0, transformers 4.57.1, diffusers 0.36.0,
transformer-engine[pytorch] 1.11.0. If `transformer-engine` fails to build, stop and report — upstream
says it is optional in recent commits, but confirm in `README.md` before skipping it.
FlashAttention 2 (`flash-attn==2.7.3`) is optional; the default `eager` attention works without it.

### B3. Download the weights (pinned revision, ~52.9 GB)

```bash
export HF_HUB_ENABLE_HF_TRANSFER=0
/opt/ming-image/venv/bin/huggingface-cli download inclusionAI/Ming-Image-0.2-Design \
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

### B4. One smoke test (only on an idle GPU, only with operator approval)

```bash
cd /opt/ming-image/code
CUDA_VISIBLE_DEVICES=<idle gpu> /opt/ming-image/venv/bin/python infer.py \
  --model /opt/ming-image/models/Ming-Image-0.2-Design \
  --task text-to-image \
  --prompt "A clean editorial poster with the headline 'OBTV Studio' in bold sans-serif, warm studio lighting" \
  --width 1024 --height 1024 \
  --output-dir /opt/ming-image/outputs/smoke
```

Recommended settings: 12 steps, CFG 1.0, BF16; 2048×2048 default, 1024×1024 for faster drafts,
2560×1440 for 16:9. Record load time, generation time, peak `nvidia-smi` memory, and confirm the text
in the image is legible.

### B5. Serving (prepare only — do not connect to the app)

The app cannot call Ming yet: it has no adapter for it, because Ming is not a ComfyUI workflow.
Adding it to Image Studio is a separate app change. Upstream's recommended server is vLLM-Omni
(OpenAI-style `/v1/chat/completions`, recipe:
https://github.com/vllm-project/vllm-omni/blob/main/recipes/inclusionAI/Ming-Image.md). Do not
install vLLM-Omni into the Ming venv or ComfyUI's venv, and do not start a long-running service
unless the operator asks.

## Report back

For each host: hostname, GPU model from `nvidia-smi`, models directory, Part A script result,
Ming repo commit, Ming venv Torch/CUDA version, checksum results, disk free after install, smoke-test
timings (if approved), and anything skipped or failed with the exact error.
