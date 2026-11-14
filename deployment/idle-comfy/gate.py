"""Execution gate for the separately staged ComfyUI installation."""
import gc
import os
import subprocess


def install(execution):
    index = os.environ["OBTV_IDLE_WORKER"]
    if index not in ("0", "1"):
        raise RuntimeError("Invalid idle worker configuration")
    original = execution.PromptExecutor.execute

    def execute(self, prompt, prompt_id, extra_data=None, execute_outputs=None):
        import comfy.model_management as mm
        import nodes
        extra_data = extra_data or {}
        execute_outputs = execute_outputs or []
        self.status_messages = []
        self.history_result = {"outputs": {}, "meta": {}}
        self.success = False
        self.server.client_id = extra_data.get("client_id")
        nodes.interrupt_processing(False)
        helper = subprocess.Popen(
            ["sudo", "-n", "/usr/local/lib/obtv-idle-comfy/lease.py", "lease", index],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
        )
        acquired = False
        try:
            self.add_message("execution_start", {"prompt_id": prompt_id}, broadcast=False)
            for line in helper.stdout:
                if line.strip() == "READY":
                    acquired = True
                    break
                if line.startswith("ERROR"):
                    raise RuntimeError(line.strip())
            if not acquired:
                raise RuntimeError("GPU handoff failed before rendering")
            if mm.processing_interrupted():
                raise mm.InterruptProcessingException()
            original(self, prompt, prompt_id, extra_data, execute_outputs)
        except Exception as error:
            self.success = False
            event = ("execution_interrupted" if isinstance(error, mm.InterruptProcessingException)
                     else "execution_error")
            self.add_message(event, {
                "prompt_id": prompt_id, "node_id": None, "node_type": "GPU handoff",
                "executed": [], "exception_message": str(error),
                "exception_type": type(error).__name__, "traceback": [],
            }, broadcast=False)
        finally:
            if acquired:
                try:
                    # CacheSet can retain GPU outputs even after model unload.
                    self.caches = execution.CacheSet(cache_type=self.cache_type, cache_args=self.cache_args)
                    gc.collect()
                    mm.unload_all_models()
                    mm.soft_empty_cache(force=True)
                    helper.stdin.write("RELEASE\n")
                    helper.stdin.flush()
                except BaseException:
                    # A possibly live CUDA workload must never be released.
                    # systemd stops the cgroup and runs the recovery helper.
                    os._exit(1)
            helper.stdin.close()
            for line in helper.stdout:
                if line.startswith("ERROR"):
                    self.success = False
                    self.add_message("execution_error", {
                        "prompt_id": prompt_id, "node_id": None,
                        "exception_message": line.strip(),
                        "exception_type": "GPUHandoffRecoveryError",
                    }, broadcast=False)
            if helper.wait() != 0:
                self.success = False
                # Force unit-level recovery if a worker could not be restored.
                # Leaving the process alive would strand the durable lease.
                os._exit(1)

    execution.PromptExecutor.execute = execute
