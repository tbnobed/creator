#!/usr/bin/python3
"""Install isolated per-GPU execution gates on the verified additional host."""
import argparse
import ipaddress
import json
import os
from pathlib import Path
import pwd
import shutil
import subprocess
import sys

HERE = Path(__file__).resolve().parent
ROOT = Path("/opt/comfyui/obtv-idle")
LIB = Path("/usr/local/lib/obtv-idle-comfy")
UNITS = Path("/etc/systemd/system")


def run(*args):
    return subprocess.check_output(args, text=True).strip()


def write(path, content, mode=0o644):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content)
    path.chmod(mode)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--listen", default="127.0.0.1")
    parser.add_argument("--restart-on-failure", action="store_true")
    args = parser.parse_args()
    address = ipaddress.ip_address(args.listen)
    if address.is_unspecified or not address.is_private:
        raise RuntimeError("Bind to an explicit private or loopback address")
    if os.geteuid() != 0:
        raise RuntimeError("Run as root")
    if run("hostname") != "obtv-llm-2":
        raise RuntimeError("This configuration belongs to the verified additional server")
    command = run("systemctl", "show", "obtv-main-ingest.service", "-p", "ExecStart", "--value")
    if "--abort-on-container-exit" in command:
        raise RuntimeError(
            "Ingestion supervisor still uses abort-on-container-exit. "
            "Migrate it during a fully drained maintenance window before installing gates; "
            "killing only the docker CLI parent can trigger the compose plugin's shutdown."
        )
    user = pwd.getpwuid(ROOT.stat().st_uid)
    guids = [
        "GPU-c9b70648-9d22-558e-7976-a0ea9a320d64",
        "GPU-c78da02a-b89e-5b61-a1b2-d6836d52a25c",
    ]
    actual = run("nvidia-smi", "--query-gpu=uuid", "--format=csv,noheader").splitlines()
    if set(actual) != set(guids):
        raise RuntimeError("GPU UUIDs do not match the approved target")
    names = ["obtv-ingest-cpu", "obtv-ingest-gpu0", "obtv-ingest-gpu1"]
    before = {n: run("docker", "inspect", "-f", "{{.State.StartedAt}} {{.State.Pid}}", n)
              for n in names}
    for name in names:
        if run("docker", "inspect", "-f", "{{.State.Running}}", name) != "true":
            raise RuntimeError("Existing ingestion workers must be running during supervisor update")
    LIB.mkdir(exist_ok=True)
    for name in ("lease.py", "gate.py"):
        shutil.copy2(HERE / name, LIB / name)
        os.chown(LIB / name, 0, 0)
        (LIB / name).chmod(0o755 if name == "lease.py" else 0o644)
    workers = {}
    for index, guid in enumerate(guids):
        workers[str(index)] = {
            "gpu_uuid": guid, "containers": [f"obtv-ingest-gpu{index}"],
            "units": ["captionforge-worker.service"] if index == 0 else [],
            "comfy_unit": f"obtv-idle-comfy@{index}.service",
            "cooldown_seconds": 60, "idle_context_mib": 1536,
        }
        path = ROOT / f"worker-{index}"
        for folder in ("input", "output", "temp", "user"):
            target = path / folder
            target.mkdir(parents=True, exist_ok=True)
            os.chown(target, user.pw_uid, user.pw_gid)
        write(Path(f"/etc/obtv-idle-comfy-{index}.env"),
              f"OBTV_IDLE_WORKER={index}\nCUDA_VISIBLE_DEVICES={guid}\nPORT={8188+index}\n")
    write(Path("/etc/obtv-idle-comfy.json"), json.dumps({"workers": workers}, indent=2), 0o600)
    sudoers = Path("/etc/sudoers.d/obtv-idle-comfy")
    write(sudoers, (
        f"{user.pw_name} ALL=(root) NOPASSWD: "
        "/usr/local/lib/obtv-idle-comfy/lease.py lease 0, "
        "/usr/local/lib/obtv-idle-comfy/lease.py lease 1\n"
    ), 0o440)
    run("visudo", "-cf", str(sudoers))
    # Keep application models and the two original installations unchanged.
    mainpy = ROOT / "app/main.py"
    marker = "# OBTV_IDLE_GATE"
    if marker not in mainpy.read_text():
        source = mainpy.read_text()
        if source.count("\nimport execution\n") != 1:
            raise RuntimeError("Unexpected upstream entrypoint")
        shutil.copy2(mainpy, ROOT / "verification/main.py.before-idle-gate")
        source = source.replace("\nimport execution\n", (
            "\nimport execution\n"
            "import sys as _obtv_sys\n"
            "_obtv_sys.path.insert(0, '/usr/local/lib/obtv-idle-comfy')\n"
            "from gate import install as _obtv_install_gate\n"
            "_obtv_install_gate(execution)  # OBTV_IDLE_GATE\n"
        ))
        mainpy.write_text(source)
    # Uvicorn's graceful shutdown waits for BackgroundTasks. Never force-kill
    # a dubbing job just because a render is waiting.
    write(UNITS / "captionforge-worker.service.d/obtv-idle.conf",
          "[Service]\nTimeoutStopSec=infinity\n")
    write(UNITS / "obtv-idle-comfy@.service", f"""[Unit]
Description=Idle-only ComfyUI GPU %i
After=network-online.target docker.service
Wants=network-online.target
StartLimitIntervalSec=600
StartLimitBurst=2

[Service]
Type=simple
User={user.pw_name}
Group={user.pw_name}
WorkingDirectory={ROOT}/app
Environment=PYTHONUNBUFFERED=1
EnvironmentFile=/etc/obtv-idle-comfy-%i.env
ExecStartPre=+/usr/local/lib/obtv-idle-comfy/lease.py recover %i
ExecStart={ROOT}/runtime/bin/python {ROOT}/app/main.py --listen {args.listen} --port ${{PORT}} --disable-auto-launch --cache-none --input-directory {ROOT}/worker-%i/input --output-directory {ROOT}/worker-%i/output --temp-directory {ROOT}/worker-%i/temp --user-directory {ROOT}/worker-%i/user
ExecStopPost=+/usr/local/lib/obtv-idle-comfy/lease.py recover %i
Restart={'on-failure' if args.restart_on_failure else 'no'}
RestartSec=15
TimeoutStopSec=infinity
KillMode=control-group
LimitNOFILE=1048576

[Install]
WantedBy=multi-user.target
""")
    override = UNITS / "obtv-main-ingest.service.d/obtv-independent-exits.conf"
    write(override, (
        "[Service]\nExecStart=\n"
        "ExecStart=/usr/bin/docker compose -f /etc/obtv-main-ingest/compose.json "
        "up --no-color --no-recreate\n"
    ))
    run("systemctl", "daemon-reload")
    after = {n: run("docker", "inspect", "-f", "{{.State.StartedAt}} {{.State.Pid}}", n)
             for n in names}
    if before != after:
        raise RuntimeError("Unexpected ingestion restart during supervisor reattachment")
    print("Installed gates. Existing ingestion process IDs/start times unchanged.")
    print("Service configuration installed; existing running services were not restarted.")


if __name__ == "__main__":
    main()
