#!/usr/bin/env python3
"""Submit neutral FLUX smoke tests through both real execution gates."""
import argparse
import json
from pathlib import Path
import time
import urllib.request


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--ports", nargs="+", type=int, default=[8189, 8188])
    args = parser.parse_args()
    root = Path("/opt/comfyui/obtv-idle/verification")
    for port in args.ports:
        base = f"http://127.0.0.1:{port}"

        def call(path, body=None):
            data = json.dumps(body).encode() if body is not None else None
            request = urllib.request.Request(base + path, data=data, headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(request, timeout=30) as response:
                return json.load(response)

        queue = call("/queue")
        if queue["queue_running"] or queue["queue_pending"]:
            raise RuntimeError("ComfyUI already has work; refusing to interfere")
        graph = {
            "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "flux-2-klein-4b.safetensors", "weight_dtype": "default"}},
            "2": {"class_type": "CLIPLoader", "inputs": {"clip_name": "qwen_3_4b.safetensors", "type": "flux2", "device": "default"}},
            "3": {"class_type": "VAELoader", "inputs": {"vae_name": "flux2-vae.safetensors"}},
            "4": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": "A red ceramic teapot on a pale wooden table, studio product photograph, soft daylight."}},
            "5": {"class_type": "ConditioningZeroOut", "inputs": {"conditioning": ["4", 0]}},
            "6": {"class_type": "EmptyFlux2LatentImage", "inputs": {"width": 768, "height": 512, "batch_size": 1}},
            "7": {"class_type": "Flux2Scheduler", "inputs": {"steps": 4, "width": 768, "height": 512}},
            "8": {"class_type": "KSamplerSelect", "inputs": {"sampler_name": "euler"}},
            "9": {"class_type": "RandomNoise", "inputs": {"noise_seed": 421}},
            "10": {"class_type": "CFGGuider", "inputs": {"model": ["1", 0], "positive": ["4", 0], "negative": ["5", 0], "cfg": 1}},
            "11": {"class_type": "SamplerCustomAdvanced", "inputs": {"noise": ["9", 0], "guider": ["10", 0], "sampler": ["8", 0], "sigmas": ["7", 0], "latent_image": ["6", 0]}},
            "12": {"class_type": "VAEDecode", "inputs": {"samples": ["11", 0], "vae": ["3", 0]}},
            "13": {"class_type": "SaveImage", "inputs": {"images": ["12", 0], "filename_prefix": f"idle-handoff/gpu-{port}"}},
        }
        receipt = call("/prompt", {"prompt": graph, "client_id": "idle-handoff-verification"})
        (root / f"render-{port}-receipt.json").write_text(json.dumps(receipt))
        print(f"Submitted to {port}: {receipt['prompt_id']}; waiting for graceful handoff", flush=True)
        for _ in range(720):
            history = call("/history/" + receipt["prompt_id"]).get(receipt["prompt_id"])
            if history:
                (root / f"render-{port}-result.json").write_text(json.dumps(history, indent=2))
                if history["status"]["status_str"] != "success":
                    raise RuntimeError(f"Render on {port} failed; inspect saved history")
                print(f"Render on {port} succeeded; workers restored", flush=True)
                break
            time.sleep(5)
        else:
            raise RuntimeError("Handoff or render timed out; inspect before retrying")


if __name__ == "__main__":
    main()
