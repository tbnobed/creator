#!/usr/bin/env python3
"""Validate staged ComfyUI on loopback without acquiring a CUDA device."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import time
import urllib.request


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--port", type=int, default=28188)
    args = parser.parse_args()
    root = args.root.resolve()
    results = root / "verification"
    results.mkdir(exist_ok=True)
    env = {**os.environ, "CUDA_VISIBLE_DEVICES": "", "PYTHONUNBUFFERED": "1"}
    with (results / "cpu-startup.log").open("w") as log:
        proc = subprocess.Popen(
            [str(root / "runtime/bin/python"), str(root / "app/main.py"),
             "--cpu", "--listen", "127.0.0.1", "--port", str(args.port),
             "--disable-auto-launch"],
            cwd=root / "app", env=env, stdout=log, stderr=subprocess.STDOUT,
        )
        try:
            for _ in range(90):
                if proc.poll() is not None:
                    raise RuntimeError("CPU validation server exited; inspect cpu-startup.log")
                try:
                    with urllib.request.urlopen(
                        f"http://127.0.0.1:{args.port}/system_stats", timeout=2
                    ) as response:
                        stats = json.load(response)
                    break
                except (OSError, ValueError):
                    time.sleep(1)
            else:
                raise RuntimeError("CPU validation server did not become ready")
            if not stats["devices"] or any(d["type"] != "cpu" for d in stats["devices"]):
                raise RuntimeError("Validation server is not CPU-only")
            with urllib.request.urlopen(
                f"http://127.0.0.1:{args.port}/object_info", timeout=30
            ) as response:
                nodes = json.load(response)
            required = ("MiniMaxH3ImageToVideo", "UNETLoader", "CLIPLoader",
                        "VAELoader", "UnetLoaderGGUF", "ReferenceLatent")
            missing = [node for node in required if node not in nodes]
            report = {
                "comfyui_version": stats["system"]["comfyui_version"],
                "pytorch_version": stats["system"]["pytorch_version"],
                "devices": stats["devices"],
                "required_nodes_missing": missing,
                "gpu_render_tested": False,
                "model_parity_verified": False,
            }
            (results / "cpu-validation.json").write_text(json.dumps(report, indent=2))
            print(json.dumps(report, indent=2), flush=True)
            if missing:
                raise RuntimeError("Required nodes did not load")
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=30)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


if __name__ == "__main__":
    main()
