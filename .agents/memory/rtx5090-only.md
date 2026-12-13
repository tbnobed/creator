---
name: RTX 5090-only GPU fleet
description: Operator uses only RTX 5090 GPUs; model setup and runtime choices must target Blackwell 32 GB cards.
---
The operator stated (2026-12-13): "we are only using rtx 5090 gpus."

**Why:** the A100/H100 hosts listed in replit.md are not in use for new model work.

**How to apply:** pick runtimes with Blackwell (sm_120, CUDA 12.8+) support and plan for 32 GB VRAM.
Models validated only on 80 GB cards or on old Torch pins (e.g. the official Ming-Image repo uses Torch 2.4)
need an offloading runtime such as DiffSynth-Studio. Do not recommend A100/H100 hosts.
