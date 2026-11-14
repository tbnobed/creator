#!/usr/bin/env python3
"""Qualify the supplied app-built H3 graph without clearing any queued work."""
import argparse
import json
from pathlib import Path
import shutil
import subprocess
import time
import urllib.request


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("graph", type=Path)
    parser.add_argument("--ports", nargs="+", type=int, default=[8189, 8188])
    args = parser.parse_args()
    root = Path("/opt/comfyui/obtv-idle")
    for port in args.ports:
        index = port - 8188
        worker = root / f"worker-{index}"
        source = worker / f"output/idle-handoff/gpu-{port}_00001_.png"
        shutil.copyfile(source, worker / "input/handoff-teapot.png")
        base = f"http://127.0.0.1:{port}"

        def call(path, body=None):
            data = json.dumps(body).encode() if body is not None else None
            request = urllib.request.Request(base + path, data=data, headers={"Content-Type": "application/json"})
            try:
                with urllib.request.urlopen(request, timeout=60) as response:
                    return json.load(response)
            except urllib.error.HTTPError as error:
                raise RuntimeError(error.read().decode()) from error

        queue = call("/queue")
        if queue["queue_running"] or queue["queue_pending"]:
            raise RuntimeError("Worker already has work")
        graph = json.loads(args.graph.read_text())
        receipt = call("/prompt", {"prompt": graph, "client_id": "idle-handoff-video-verification"})
        (root / f"verification/video-{port}-receipt.json").write_text(json.dumps(receipt))
        print(f"Submitted H3 to {port}: {receipt['prompt_id']}", flush=True)
        for _ in range(720):
            history = call("/history/" + receipt["prompt_id"]).get(receipt["prompt_id"])
            if history:
                (root / f"verification/video-{port}-result.json").write_text(json.dumps(history, indent=2))
                if history["status"]["status_str"] != "success":
                    raise RuntimeError(f"H3 failed on {port}; inspect saved result")
                videos = [
                    v for output in history["outputs"].values()
                    for values in output.values() if isinstance(values, list)
                    for v in values if isinstance(v, dict)
                    and str(v.get("filename", "")).endswith(".mp4")
                ]
                if not videos:
                    raise RuntimeError("No MP4 output")
                video = videos[0]
                path = worker / "output" / video.get("subfolder", "") / video["filename"]
                subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-f", "null", "-"], check=True)
                probe = subprocess.check_output(["ffprobe", "-v", "error", "-show_streams", "-of", "json", str(path)])
                (root / f"verification/video-{port}-probe.json").write_bytes(probe)
                subprocess.run([
                    "ffmpeg", "-y", "-v", "error", "-i", str(path),
                    "-vf", "fps=2,scale=384:-1,tile=3x2", "-frames:v", "1",
                    str(root / f"verification/video-{port}-contact.png"),
                ], check=True)
                print(f"H3 {port} completed and decoded; contact sheet needs inspection", flush=True)
                break
            time.sleep(10)
        else:
            raise RuntimeError("Observation timed out; job not cancelled. Reconcile receipt.")


if __name__ == "__main__":
    main()
