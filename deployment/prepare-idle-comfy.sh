#!/usr/bin/env bash
# Run on the remote Ubuntu GPU host, never in the Replit runtime.
# Stages an isolated ComfyUI runtime; does not start services or use a GPU.
set -euo pipefail
ROOT="${1:?Usage: prepare-idle-comfy.sh /absolute/staging/path}"
COMMIT="40c4fcdf513a4523e39d54a9d391908af8df8171"
case "$ROOT" in /*) ;; *) echo "An absolute path is required" >&2; exit 1;; esac
mkdir -p "$ROOT"
if [ ! -d "$ROOT/app/.git" ]; then
  git clone --depth 1 --branch v0.35.0 https://github.com/comfyanonymous/ComfyUI.git "$ROOT/app"
fi
test "$(git -C "$ROOT/app" rev-parse HEAD)" = "$COMMIT"
if [ ! -x "$ROOT/runtime/bin/python" ]; then
  python3 -m venv "$ROOT/runtime"
fi
"$ROOT/runtime/bin/python" -m pip install --upgrade pip
"$ROOT/runtime/bin/python" -m pip install \
  torch==2.14.0 torchaudio==2.11.0 torchvision==0.29.1 \
  --index-url https://download.pytorch.org/whl/cu130
"$ROOT/runtime/bin/python" -m pip install -r "$ROOT/app/requirements.txt"
GGUF="$ROOT/app/custom_nodes/ComfyUI-GGUF"
if [ ! -d "$GGUF/.git" ]; then
  git clone --depth 1 https://github.com/city96/ComfyUI-GGUF.git "$GGUF"
fi
test "$(git -C "$GGUF" rev-parse HEAD)" = 6ea2651e7df66d7585f6ffee804b20e92fb38b8a
"$ROOT/runtime/bin/python" -m pip install -r "$GGUF/requirements.txt"
"$ROOT/runtime/bin/python" -m pip check
mkdir -p "$ROOT/models" "$ROOT/verification"
echo "STAGED ComfyUI v0.35.0. No services started; no GPUs claimed."
