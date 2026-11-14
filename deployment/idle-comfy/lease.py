#!/usr/bin/python3
"""Root-owned GPU handoff helper. Configuration is root-owned JSON.

Only `lease 0` and `lease 1` are exposed through sudo. Recovery runs from
systemd after the corresponding ComfyUI service has stopped.
"""
import fcntl
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

CONFIG = Path("/etc/obtv-idle-comfy.json")
STATE = Path("/var/lib/obtv-idle-comfy")


def run(*args):
    result = subprocess.run(args, capture_output=True, text=True)
    if result.returncode:
        # Do not echo command output: unrelated services can log credentials.
        raise RuntimeError(f"{args[0]} failed with status {result.returncode}")
    return result.stdout.strip()


def atomic(path, data):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(data))
    os.chmod(temporary, 0o600)
    os.replace(temporary, path)


def container_running(name):
    return run("docker", "inspect", "-f", "{{.State.Running}}", name) == "true"


def active(unit):
    return subprocess.run(
        ["systemctl", "is-active", "--quiet", unit],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    ).returncode == 0


def gpu_processes(uuid):
    output = run(
        "nvidia-smi", "--query-compute-apps=gpu_uuid,pid,used_gpu_memory",
        "--format=csv,noheader,nounits",
    )
    result = {}
    for line in output.splitlines():
        fields = [v.strip() for v in line.split(",")]
        if len(fields) == 3 and fields[0] == uuid:
            result[int(fields[1])] = int(fields[2])
    return result


def validate_caller(worker):
    pid = int(run("systemctl", "show", worker["comfy_unit"], "-p", "MainPID", "--value"))
    if pid <= 1:
        raise RuntimeError("Managed ComfyUI service is not running")
    ancestor = os.getpid()
    while ancestor > 1:
        if ancestor == pid:
            return pid
        stat = Path(f"/proc/{ancestor}/stat").read_text()
        ancestor = int(stat[stat.rfind(")") + 2:].split()[1])
    raise RuntimeError("Lease requests must originate from the managed ComfyUI service")


def drain(record):
    # Uvicorn waits for accepted BackgroundTasks; Celery TERM performs warm
    # shutdown. Neither path has a kill timeout.
    for unit in record["units"]:
        run("systemctl", "stop", unit)
    for name in record["containers"]:
        run("docker", "stop", "--timeout=-1", name)


def restore(record):
    errors = []
    for name in record["containers"]:
        try:
            run("docker", "start", name)
        except Exception:
            errors.append(name)
    for unit in record["units"]:
        try:
            run("systemctl", "start", unit)
        except Exception:
            errors.append(unit)
    if errors:
        raise RuntimeError("Could not restore workers: " + ", ".join(errors))


def recover(worker, path):
    if not path.exists():
        return
    if active(worker["comfy_unit"]):
        raise RuntimeError("Refusing recovery while ComfyUI is active")
    record = json.loads(path.read_text())
    # An interrupted `docker stop` can still be executing in dockerd. Finish
    # the same warm drain before restarting; never race it with docker start.
    drain(record)
    if gpu_processes(worker["gpu_uuid"]):
        raise RuntimeError("GPU still has processes; recovery requires inspection")
    restore(record)
    path.unlink()


def lease(worker, path, holder):
    cooldown = path.with_suffix(".released")
    if cooldown.exists():
        time.sleep(max(0, worker.get("cooldown_seconds", 60) -
                       (time.time() - cooldown.stat().st_mtime)))
    if path.exists():
        raise RuntimeError("Unrecovered handoff exists; refusing a new lease")
    record = {
        "holder": holder,
        "units": [u for u in worker["units"] if active(u)],
        "containers": [c for c in worker["containers"] if container_running(c)],
    }
    for name in record["containers"]:
        policy = run("docker", "inspect", "-f", "{{.HostConfig.RestartPolicy.Name}}", name)
        if policy != "no":
            raise RuntimeError("Container auto-restart must be coordinated before leasing")
    atomic(path, record)
    released = False
    try:
        print("DRAINING", flush=True)
        drain(record)
        for _ in range(60):
            others = set(gpu_processes(worker["gpu_uuid"])) - {holder}
            if not others:
                break
            time.sleep(1)
        else:
            raise RuntimeError("Unmanaged GPU processes remain; render was not allowed")
        print("READY", flush=True)
        command = sys.stdin.readline().strip()
        if command != "RELEASE":
            raise RuntimeError("Lease owner disconnected without releasing GPU memory")
        processes = gpu_processes(worker["gpu_uuid"])
        if processes.get(holder, 0) > worker.get("idle_context_mib", 1536):
            raise RuntimeError("ComfyUI retained model memory after rendering")
        released = True
    finally:
        if not released and Path(f"/proc/{holder}").exists():
            # Do not restart competitors into a still-active render. The unit's
            # ExecStopPost performs recovery once its whole cgroup has exited.
            os.kill(holder, signal.SIGTERM)
        else:
            restore(record)
            path.unlink()
            cooldown.touch()
            print("RESTORED", flush=True)


def main():
    if os.geteuid() != 0:
        raise RuntimeError("Root privileges are required")
    if len(sys.argv) != 3 or sys.argv[1] not in ("lease", "recover"):
        raise RuntimeError("Usage: lease.py lease|recover worker-index")
    workers = json.loads(CONFIG.read_text())["workers"]
    key = sys.argv[2]
    if key not in workers:
        raise RuntimeError("Unknown worker")
    worker = workers[key]
    STATE.mkdir(mode=0o700, exist_ok=True)
    with (STATE / f"{key}.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        path = STATE / f"{key}.json"
        if sys.argv[1] == "recover":
            recover(worker, path)
        else:
            lease(worker, path, validate_caller(worker))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"ERROR {type(error).__name__}: {error}", flush=True)
        sys.exit(1)
