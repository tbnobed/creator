import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("lease", Path(__file__).with_name("lease.py"))
lease = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lease)


class HandoffTests(unittest.TestCase):
    worker = {
        "gpu_uuid": "test-gpu", "units": ["speech"], "containers": ["ingest"],
        "comfy_unit": "comfy", "cooldown_seconds": 0, "idle_context_mib": 1536,
    }

    def test_drain_waits_without_kill_timeout(self):
        with patch.object(lease, "run") as run:
            lease.drain({"units": ["speech"], "containers": ["ingest"]})
            self.assertEqual(run.call_args_list[0].args, ("systemctl", "stop", "speech"))
            self.assertEqual(run.call_args_list[1].args, ("docker", "stop", "--timeout=-1", "ingest"))

    def test_success_restores_original_workers(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "state.json"
            with patch.object(lease, "active", return_value=True), \
                 patch.object(lease, "container_running", return_value=True), \
                 patch.object(lease, "run", return_value="no"), \
                 patch.object(lease, "drain") as drain, \
                 patch.object(lease, "restore") as restore, \
                 patch.object(lease, "gpu_processes", return_value={123: 400}), \
                 patch.object(lease.sys, "stdin", io.StringIO("RELEASE\n")):
                lease.lease(self.worker, path, 123)
                drain.assert_called_once()
                restore.assert_called_once()
                self.assertFalse(path.exists())
                self.assertTrue(path.with_suffix(".released").exists())

    def test_auto_restart_container_is_rejected_before_drain(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "state.json"
            with patch.object(lease, "active", return_value=False), \
                 patch.object(lease, "container_running", return_value=True), \
                 patch.object(lease, "run", return_value="always"), \
                 patch.object(lease, "drain") as drain:
                with self.assertRaisesRegex(RuntimeError, "auto-restart"):
                    lease.lease(self.worker, path, 123)
                drain.assert_not_called()
                self.assertFalse(path.exists())

    def test_keeps_recovery_record_when_models_not_unloaded(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "state.json"
            with patch.object(lease, "active", return_value=True), \
                 patch.object(lease, "container_running", return_value=True), \
                 patch.object(lease, "run", return_value="no"), \
                 patch.object(lease, "drain"), patch.object(lease, "restore") as restore, \
                 patch.object(lease, "gpu_processes", return_value={123: 9000}), \
                 patch.object(lease.sys, "stdin", io.StringIO("RELEASE\n")), \
                 patch.object(lease.os, "kill") as kill:
                # Override only the two initial path checks and the holder check.
                with patch.object(Path, "exists", side_effect=[False, False, True]):
                    with self.assertRaisesRegex(RuntimeError, "retained model"):
                        lease.lease(self.worker, path, 123)
                restore.assert_not_called()
                kill.assert_called_once_with(123, lease.signal.SIGTERM)
            self.assertTrue(path.exists())

    def test_recovery_refuses_live_comfy(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "state.json"
            path.write_text("{}")
            with patch.object(lease, "active", return_value=True), \
                 patch.object(lease, "drain") as drain:
                with self.assertRaisesRegex(RuntimeError, "active"):
                    lease.recover(self.worker, path)
                drain.assert_not_called()

    def test_crash_recovery_finishes_pending_stop_before_restart(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "state.json"
            record = {"units": ["speech"], "containers": ["ingest"]}
            path.write_text(json.dumps(record))
            events = []
            with patch.object(lease, "active", return_value=False), \
                 patch.object(lease, "drain", side_effect=lambda _: events.append("drain")), \
                 patch.object(lease, "gpu_processes", return_value={}), \
                 patch.object(lease, "restore", side_effect=lambda _: events.append("restore")):
                lease.recover(self.worker, path)
            self.assertEqual(events, ["drain", "restore"])
            self.assertFalse(path.exists())


if __name__ == "__main__":
    unittest.main()
