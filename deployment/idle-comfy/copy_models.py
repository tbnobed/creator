#!/usr/bin/env python3
"""Read-only source copy with SHA-256 parity. Credentials arrive only on stdin."""
import hashlib
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys

ROOT = Path("/opt/comfyui/obtv-idle")
HOST = "192.168.201.221"
SOURCE = "/srv/comfyui/models"


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(8 * 1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def main():
    credentials = json.load(sys.stdin)
    env = {**os.environ, "SSHPASS": credentials["password"]}
    remote = credentials["username"] + "@" + HOST
    credentials.clear()
    known = ROOT / "verification/source-known-hosts"
    if not known.is_file():
        raise RuntimeError("Verified source host key file is required")
    options = ["-o", f"UserKnownHostsFile={known}", "-o", "StrictHostKeyChecking=yes"]
    code = (
        "import pathlib,hashlib,json\n"
        f"root=pathlib.Path({SOURCE!r})\n"
        "rows=[]\n"
        "for p in sorted(root.rglob('*')):\n"
        " if not p.is_file() or p.suffix not in ('.safetensors','.gguf'): continue\n"
        " h=hashlib.sha256()\n"
        " with p.open('rb') as f:\n"
        "  for b in iter(lambda:f.read(8*1024*1024),b''): h.update(b)\n"
        " rows.append({'path':str(p.relative_to(root)),'size':p.stat().st_size,'sha256':h.hexdigest()})\n"
        "print(json.dumps(rows))\n"
    )
    print("Hashing source models without changing the source server", flush=True)
    result = subprocess.run(
        ["sshpass", "-e", "ssh", *options, remote,
         "nice -n 10 ionice -c 3 python3 -c " + shlex.quote(code)],
        env=env, capture_output=True, text=True,
    )
    if result.returncode:
        raise RuntimeError(f"Source inventory failed (exit {result.returncode})")
    rows = json.loads(result.stdout)
    (ROOT / "verification/source-model-manifest.json").write_text(json.dumps(rows, indent=2))
    destination = ROOT / "app/models"
    missing = sum(x["size"] for x in rows if not (destination / x["path"]).exists())
    if shutil.disk_usage(destination).free < missing + 20 * 1024**3:
        raise RuntimeError("Not enough disk space with a 20 GiB reserve")
    for entry in rows:
        relative = Path(entry["path"])
        if relative.is_absolute() or ".." in relative.parts:
            raise RuntimeError("Unsafe source path")
        target = destination / relative
        if target.exists():
            if target.stat().st_size != entry["size"] or digest(target) != entry["sha256"]:
                raise RuntimeError(f"Existing file differs; refusing overwrite: {relative}")
            print(f"VERIFIED existing {relative}", flush=True)
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        temporary = target.with_suffix(target.suffix + ".part")
        print(f"COPY {relative} ({entry['size']/1e9:.2f} GB)", flush=True)
        result = subprocess.run(
            ["sshpass", "-e", "scp", *options,
             f"{remote}:{SOURCE}/{relative}", str(temporary)],
            env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
        )
        if result.returncode:
            raise RuntimeError(f"Copy failed for {relative} (exit {result.returncode})")
        if temporary.stat().st_size != entry["size"] or digest(temporary) != entry["sha256"]:
            raise RuntimeError(f"Checksum mismatch: {relative}")
        temporary.replace(target)
        print(f"VERIFIED copied {relative}", flush=True)
    (ROOT / "verification/model-parity.json").write_text(json.dumps({
        "source": HOST, "verified_files": len(rows), "all_sha256_equal": True,
        "render_qualification": False,
    }, indent=2))
    print(f"ALL {len(rows)} MODEL FILES MATCH SOURCE SHA-256", flush=True)


if __name__ == "__main__":
    main()
