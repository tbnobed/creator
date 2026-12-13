# MiniMax H3 on RTX 5090 — required models (handoff for Claude Code)

Goal: make the OBTV MiniMax H3 **Blackwell (NVFP4)** workflows run on an RTX 5090 ComfyUI worker.
These filenames are exact; the app's workflow JSON loads them by name. Do not rename them
and do not substitute a different quantization.

## 1. ComfyUI version and nodes

- ComfyUI **v0.35.0 or newer** (known-good: commit `36da3ff763687eab86a35e1019995dd1fb369b0d`).
- These nodes are built into that version, so no custom node is required for H3:
  `MiniMaxH3ImageToVideo`, `MiniMaxH3ReferenceToVideo`, `MiniMaxH3AddGuide`,
  `UNETLoader`, `CLIPLoader` (type `minimax`), `VAELoader`, `VAEDecodeAudio`,
  `LoadVideo`, `GetVideoComponents`, `CreateVideo`, `SaveVideo`, `ResolutionSelector`,
  `ComfyMathExpression`, `SamplerCustomAdvanced`, `BasicGuider`, `BasicScheduler`,
  `KSamplerSelect`, `RandomNoise`.
- Torch with CUDA 12.8+ (Blackwell / sm_120). Known-good: Torch 2.14.0+cu130.
  NVFP4 weights need Blackwell; they will not run on A100/H100.

## 2. Required model files (5 files, about 46.6 GB total)

Paths are relative to `ComfyUI/models/`.

| Folder | Filename | Size (bytes) | SHA-256 | Used by |
|---|---|---|---|---|
| `diffusion_models/` | `minimax_h3_ref2va_pruned_nvfp4.safetensors` | 12528636800 | `c813c5eabd85e275daccbf45e6f8ac4d9d14a1827d425e5be5070c92c60b78ac` | Reference-to-video (image ref, video/audio ref, production) |
| `diffusion_models/` | `minimax_h3_fl2va_pruned_nvfp4.safetensors` | 12528636800 | `72fa9269ce551fb63ff42a32d9b46d0c122e84b4b2c511e22fa698287b088f70` | First/last-frame (FL2VA) |
| `text_encoders/` | `qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors` | 15687142551 | `35a88d51044231fe332301d7a62aa81e3f2cba62febeb446e2c1e3e0ef76f2c6` | All H3 workflows |
| `vae/` | `minimax_h3_video_vae_fp16.safetensors` | 5207808496 | `7c1f131492e7eddacaac9069a61b81bdd39de5cc96561e677c5eab1cdce5e522` | All H3 workflows |
| `vae/` | `minimax_h3_audio_vae_fp32.safetensors` | 605254808 | `8e505d95dd1561d47abd43d4238fd40d9bb1ae9e147ed0a4cba778d76ae4db48` | All H3 workflows |

FL2VA and Ref2VA share the encoder and both VAEs.

Optional, not loaded by the current OBTV Blackwell graphs:
`loras/minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors` (1956193000 bytes).

## 3. Where to get them

**Preferred: copy from the existing working 5090 server.** It has run these workflows.
- Source: `obtv-llm3`, `192.168.201.221:22`, directory `/srv/comfyui/models`
  (also mirrored on `obtv-llm-2` at `/opt/comfyui/obtv-idle/app/models`).
- Use the `GPU_DUAL_5090_SSH_USERNAME` / `GPU_DUAL_5090_SSH_PASSWORD` login. Read only;
  do not restart or modify services on the source.

**Download sources (Hugging Face):**
- Official Comfy-Org repo, `https://huggingface.co/Comfy-Org/MiniMax-H3`:
  - `text_encoders/qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors`
  - `vae/minimax_h3_video_vae_fp16.safetensors`
  - `vae/minimax_h3_audio_vae_fp32.safetensors`
  - Download URL pattern: `https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/main/<path>`
- The two **NVFP4 diffusion models are not in the official Comfy-Org repo.** Files with these
  exact names and identical SHA-256 values are in community mirrors, for example
  `https://huggingface.co/vonkaiser/MiniMax-H3-NVFP4` (also `lilcheaty/`, `xvmrjxc/`,
  `naiwen888/MiniMax-H3-NVFP4`; all four publish identical checksums):
  - `https://huggingface.co/vonkaiser/MiniMax-H3-NVFP4/resolve/main/minimax_h3_ref2va_pruned_nvfp4.safetensors`
  - `https://huggingface.co/vonkaiser/MiniMax-H3-NVFP4/resolve/main/minimax_h3_fl2va_pruned_nvfp4.safetensors`
  These mirrors are unofficial. Before using a download, run `sha256sum` on the existing
  server's copy and confirm that it matches. If the checksums differ, copy from the server.
- Use `HF_TOKEN` from secrets if a download needs authentication. Never write it into files,
  commands, or logs.

## 4. Verify before use

1. `sha256sum` every file and compare with the table above.
2. Restart only the target ComfyUI instance after checking its `/queue` is empty.
3. `GET /object_info/UNETLoader` must list both `*_pruned_nvfp4` files;
   `GET /object_info/CLIPLoader` must list the `nvfp4_awq` encoder; `MiniMaxH3ImageToVideo`
   and `MiniMaxH3ReferenceToVideo` must appear in `/object_info`.
4. Run one short FL2VA render and one Ref2VA render, for example 768×512, 56 frames, 24 fps,
   20 steps. Inspect the frames and listen to the audio. Seeing the files listed by
   `/object_info` does not prove that renders work.

Do not register the worker in the OBTV application, and do not change routing or capability tags,
without operator approval.
