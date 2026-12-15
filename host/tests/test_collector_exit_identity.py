"""Verify collector shutdown using ordinary short-lived Windows child processes."""
import ctypes as C
from ctypes import wintypes as W
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, os.environ.get("SCAPI_TEST_HOST_ROOT", str(Path(__file__).resolve().parents[1])))
from player_session_native import wait_collector_exit
from tools.stage2_readprobe import WinAPI


@unittest.skipUnless(os.name == "nt", "Windows process waits")
class OwnedCollectorExit(unittest.TestCase):
    def child(self):
        child = subprocess.Popen([sys.executable, "-c", "import sys; sys.stdin.buffer.read(1)"],
                                 stdin=subprocess.PIPE, creationflags=subprocess.CREATE_NO_WINDOW)
        self.addCleanup(self.release, child)
        times = [W.FILETIME() for _ in range(4)]
        self.assertTrue(WinAPI().k.GetProcessTimes(int(child._handle), *(C.byref(t) for t in times)))
        created = times[0].dwHighDateTime << 32 | times[0].dwLowDateTime
        return child, created

    @staticmethod
    def release(child):
        if not child.stdin.closed:
            child.stdin.close()
        child.wait(5)

    def record(self, child, created):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        (root / "collector-process.json").write_text(json.dumps({"process": {
            "pid": child.pid, "path": sys.executable, "creation_time_filetime": created}}), encoding="utf8")
        return root

    def test_exiting_child_needs_no_new_image_query(self):
        from threading import Timer
        child, created = self.child()
        root = self.record(child, created)
        timer = Timer(.25, child.stdin.close)
        with patch.object(WinAPI, "image_path", side_effect=RuntimeError("QueryFullProcessImageNameW failed")) as query:
            timer.start()
            try:
                receipt = wait_collector_exit(root)
            finally:
                timer.join()
            self.assertTrue(receipt["exited"])
            self.assertTrue(receipt["creation_time_verified"])
            query.assert_not_called()

    def test_same_running_child_times_out_without_query(self):
        child, created = self.child()
        with patch.object(WinAPI, "image_path", side_effect=AssertionError("unexpected image query")):
            with self.assertRaisesRegex(RuntimeError, "owned collector exit unconfirmed"):
                wait_collector_exit(self.record(child, created), timeout_ms=5)
        self.assertIsNone(child.poll())

    def test_changed_creation_time_rejected(self):
        child, created = self.child()
        with self.assertRaisesRegex(ValueError, "owned collector identity changed"):
            wait_collector_exit(self.record(child, created + 1), timeout_ms=0)

    def test_already_signaled_child(self):
        child, created = self.child()
        root = self.record(child, created)
        self.release(child)
        self.assertTrue(wait_collector_exit(root)["exited"])


if __name__ == "__main__":
    unittest.main()
