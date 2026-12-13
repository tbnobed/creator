---
name: Lost or failed ComfyUI prompts
description: How to diagnose a local render stuck at RUNNING 0% and why the monitor must check history status and queue.
---
ComfyUI records failed prompts in /history with status_str "error" (no outputs), and a worker restart drops prompts from both queue and history. Checking only for a video output leaves the job RUNNING until the 6-hour timeout.

**Why:** an operator saw a MiniMax H3 job at RUNNING 0% for 15+ minutes while the worker card showed 0 active / 0 queued.

**How to apply:** the admin worker card's "Active jobs (+queued)" is ComfyUI's own /queue, so 0/0 with an app job RUNNING means the prompt errored or was lost. Read /history/<prompt_id> on the worker for the execution_error. Keep the monitor failing such jobs with the ComfyUI error text.
