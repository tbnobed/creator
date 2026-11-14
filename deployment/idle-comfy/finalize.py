#!/usr/bin/python3
"""Enable private-network workers only after both real video checks passed."""
import json
from pathlib import Path
import subprocess
import time
import urllib.request

ROOT = Path("/opt/comfyui/obtv-idle")
BIND = "192.168.200.165"


def main():
    for port in (8188, 8189):
        result = json.loads((ROOT / f"verification/video-{port}-result.json").read_text())
        if result["status"]["status_str"] != "success":
            raise RuntimeError("Video qualification did not pass")
        probe = json.loads((ROOT / f"verification/video-{port}-probe.json").read_text())
        if not any(s["codec_type"] == "video" and s["width"] == 768 and s["height"] == 512
                   for s in probe["streams"]):
            raise RuntimeError("Video dimensions were not verified")
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/queue", timeout=10) as response:
            queue = json.load(response)
        if queue["queue_running"] or queue["queue_pending"]:
            raise RuntimeError("Worker still has queued work")
    for index in (0, 1):
        if Path(f"/var/lib/obtv-idle-comfy/{index}.json").exists():
            raise RuntimeError("GPU handoff not released")
    subprocess.run([
        "python3", str(Path(__file__).with_name("install.py")),
        "--listen", BIND, "--restart-on-failure",
    ], check=True)
    units = ["obtv-idle-comfy@0", "obtv-idle-comfy@1"]
    subprocess.run(["systemctl", "enable", *units], check=True)
    subprocess.run(["systemctl", "restart", *units], check=True)
    for port in (8188, 8189):
        for _ in range(90):
            try:
                with urllib.request.urlopen(f"http://{BIND}:{port}/system_stats", timeout=2) as response:
                    stats = json.load(response)
                print(port, stats["system"]["comfyui_version"], stats["devices"][0]["name"])
                break
            except OSError:
                time.sleep(1)
        else:
            raise RuntimeError(f"Private endpoint {port} failed readiness")
    print("Private endpoints enabled. No public routing or app registration changed.")


if __name__ == "__main__":
    main()
