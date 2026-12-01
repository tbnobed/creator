# [Project name]

_Replace the heading above with the project's name, and this line with one sentence describing what this app does for users._

## Run & Operate

- `pnpm --filter @workspace/api-server run dev` — run the API server (port 5000)
- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from the OpenAPI spec
- `pnpm --filter @workspace/db run push` — push DB schema changes (dev only)
- Required env: `DATABASE_URL` — Postgres connection string

## Stack

- pnpm workspaces, Node.js 24, TypeScript 5.9
- API: Express 5
- DB: PostgreSQL + Drizzle ORM
- Validation: Zod (`zod/v4`), `drizzle-zod`
- API codegen: Orval (from OpenAPI spec)
- Build: esbuild (CJS bundle)

## Where things live

_Populate as you build — short repo map plus pointers to the source-of-truth file for DB schema, API contracts, theme files, etc._

## Architecture decisions

_Populate as you build — non-obvious choices a reader couldn't infer from the code (3-5 bullets)._

## Product

_Describe the high-level user-facing capabilities of this app once they exist._

## External repository for comparison

- The creator's specified comparison repository is **https://github.com/wide-trace/open-higgsfield**. When asked to compare "the repo" with this app, inspect that repository rather than assuming "repo" means this workspace or its Git remote.

## User preferences

- The UI must call the external provider **Cloud**, never fal.ai; API errors shown in the UI follow the same branding. Keep internal provider IDs, enum values, endpoint URLs, credential keys, and technical documentation unchanged.

## Gotchas

_Populate as you build — sharp edges, "always run X before Y" rules._

## GPU worker access

These SSH connection details were confirmed by the operator. Keep them available for future worker maintenance; do not ask the operator to supply them again.

- **A100:** `ssh ubuntu@107.180.212.240 -p 225` — password supplied through `GPU_A100_SSH_PASSWORD`.
- **GB10 / Asus:** SSH `76.219.194.165`, port **225**, using `GPU_BLACKWELL_SSH_USERNAME` and `GPU_BLACKWELL_SSH_PASSWORD`. Operator confirmed this endpoint. Hardware verification reports NVIDIA GB10 on `gx10-28e4`, not the separate RTX PRO 6000 host. See `deployment/GB10-STORY-WRITER.md` for the writer integration.
- **H100:** `ssh ubuntu@107.180.212.240 -p 226` — password supplied through `GPU_H100_SSH_PASSWORD`.
- **Dual H100 (separate host):** `98.191.147.191`, SSH port **229** — username and password supplied through `GPU_DUAL_H100_SSH_USERNAME` and `GPU_DUAL_H100_SSH_PASSWORD`. Operator reconfirmed this address on 2026-09-30. Do not confuse it with the older A100 labelled H100 above. Previously shut down after overheating/ECC/PCIe faults; inspect health before considering any workload or service startup.
- SSH inspection confirmed `/home/ubuntu/ComfyUI` on port 225 (runs as `ubuntu`) and `/opt/ComfyUI` on port 226 (systemd `comfyui.service`, runs as `comfyui`, models in `/srv/comfyui/models`).
- **Dual RTX 5090:** the operator requires both workers included in first-frame workflow updates. Verified on 2026-10-22 at `192.168.201.221:8188` and `:8189` through the dual-H100 host's internal network. Both advertise RTX 5090, superseding the old 6000/5090 hardware notes. See `deployment/BLACKWELL-WORKER.md`; model inventory is not render qualification.
- The operator authorized using `GPU_DUAL_5090_SSH_USERNAME` and `GPU_DUAL_5090_SSH_PASSWORD` for SSH to the current 5090 server at `192.168.201.221:22` through the additional server. Verified hostname: `obtv-llm3`. Keep source services unchanged when copying models.
- **Additional dual RTX 5090:** operator-confirmed SSH `98.191.147.191:225`, using `GPU_DUAL_5090_SSH_USERNAME` and `GPU_DUAL_5090_SSH_PASSWORD`. Verified hostname `obtv-llm-2`, two RTX 5090 32 GB GPUs. Existing CaptionForge and ingestion workers must be preserved; the operator selected **ComfyUI only when GPUs idle**, not simultaneous workloads. Port **226 is a different machine** (`ai-gpu-svr1`, two RTX PRO 4500 Blackwell GPUs plus H100); the operator explicitly excluded that machine from this installation. ComfyUI is installed there with private-LAN endpoints `192.168.200.165:8188` (GPU0) and `:8189` (GPU1), with no authentication. Keep them off the public internet. An idle-only gate drains and restores the existing workers around renders. The operator said **not yet** to connecting these workers to the application, so do not register them until they ask.
- Both machines reported **NVIDIA A100 80GB PCIe** during SSH verification on 2026-09-10; “H100” remains the operator's label for port 226, not a verified hardware specification.
- Passwords and Hugging Face credentials belong only in workspace secrets, never in files or logs.
- Check the actual GPU, ComfyUI process, model directory, and active queue on each SSH host before maintenance. App display labels and API port mappings alone are not proof of worker identity.
- Preserve existing video/voice workloads and Python environments; do not restart an occupied worker.

### Dual-H100 restricted operation

- The host was partitioned into four MIG instances on 2026-10-07. Three CreatorAI workers are configured; GPU 1's 3g.40gb instance is reserved and must remain unassigned. See `deployment/H100-MIG.md` for verified mapping, boot behavior, rollback, and the still-unverified live portal integration.

- On 2026-10-07 the operator requested removal of the custom wattage cap to test thermal throttling. Both cards now use their **310 W NVIDIA default**, rather than the former 250 W cap; the supported 350 W maximum was not selected. Persistence remains enabled. `obtv-h100-power.service` applies the default limits at boot; ComfyUI service drop-ins require this service and a safety precheck. Do not silently restore the old cap during maintenance.
- `obtv-comfy@0`, `obtv-comfy@1`, and `obtv-comfy@2` use `/opt/obtv/venv` and explicit allowed MIG assignments resolved at startup. They listen on **0.0.0.0:8188**, **8189**, and **8190**, respectively, on LAN host **192.168.203.4**. All three are enabled for automatic startup after the MIG layout is applied.
- The operator requested no added access restrictions for these ComfyUI listeners: no authentication, IP allowlists, or firewall restrictions were added. Router port forwarding was not changed. Network reachability does not authorize enabling automatic app dispatch; backend-to-worker connectivity still needs verification from the actual deployed API host.
- `obtv-h100-guard.timer` runs `/usr/local/sbin/obtv-h100-guard` every 10 seconds. Its power ceiling matches the 310 W default; it still stops both workers for an enforced power limit above that value, uncorrectable volatile ECC errors, or unreadable/missing GPU telemetry.
- The operator requested disabling the custom GPU ≥70°C / memory ≥80°C shutdown cutoffs and explicitly instructed: **"do not reenable until I tell you to"**. The root-owned `/etc/obtv/h100-thermal-cutoffs-disabled` marker bypasses only those temperature conditions, persists across reboot, and has no automatic expiration. Do not remove that marker or restore the custom cutoffs without explicit authorization. NVIDIA's built-in protections are unchanged. **Why:** the user requested manual-only restoration, not a timed bypass.
- Do not change routing/capability tags, enable automatic job assignment, or submit test renders without authorization. LAN-address API checks from the GPU host passed; those checks alone do not establish sustained rendering stability or reachability from the deployed API host.
- Controlled short Wan renders completed individually and concurrently on 2026-10-01, but visual output was severely distorted at both 8 and 20 steps. **Not approved for automatic jobs.** Sustained simultaneous stability remains unverified. Evidence and historical cleanup state: `reports/h100-validation-2026-10-01/README.md`.
- During that recorded validation, both workers were localhost-only on **127.0.0.1:8188/8189**, with the custom **70°C GPU / 80°C memory** cutoffs active and the **250 W** enforced limit preserved. Those are historical test conditions, not a statement of current listener or cutoff configuration. The operator-authorized network and thermal-marker instructions above govern current operation; this validation does not authorize reversing them or running further tests under different safety conditions.

## Pointers

- See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details
