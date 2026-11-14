---
name: Idle GPU coordination
description: Shared-worker handoffs and Docker Compose supervisor hazards.
---

Treat idle-only GPU sharing as coordinated job admission, not a utilization
threshold. Resident workers can accept new tasks at any moment.

**Why:** Ingestion and CaptionForge keep CUDA contexts while awaiting work;
zero utilization neither frees their model memory nor reserves the GPU.

**How to apply:** Drain accepted jobs without kill deadlines, prevent new
intake during the render, release render memory, and restore only previously
running workers. Keep recovery state across process failure.

Never replace an attached Docker Compose supervisor by killing only its Docker
CLI parent while containers are busy.

**Why:** The surviving compose plugin initiated a graceful group shutdown after
its parent was killed, causing all ingestion containers to restart. Immediate
PID checks returned before the delayed shutdown and missed the incident.

**How to apply:** Drain the whole group before migrating its supervisor, or use
a separately verified non-disruptive procedure. Inspect supervisor exit policy:
abort-on-container-exit is incompatible with independent per-GPU worker pauses.
