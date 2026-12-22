"""Offline capture tests with synthetic frames and the PNG encoder from SCAPI_API_ROOT."""
from importlib.util import module_from_spec, spec_from_file_location
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import threading
import unittest
from unittest.mock import patch
from uuid import uuid4

HOST = Path(__file__).resolve().parents[1]
FRAME = dict(status="captured", width=640, height=480, geometry={}, rgb=bytes(640 * 480 * 3))


class CaptureHistory(unittest.TestCase):
    def setUp(self):
        self.local = Path(self.enterContext(TemporaryDirectory(prefix="Host 录制 "))).resolve()
        self.state = self.local / "state"
        self.root = self.local / "prototype" / str(uuid4()) / "cu_captures"
        api = Path(os.environ.get("SCAPI_API_ROOT", HOST.parents[1] / "SC-Singleplayer-AI-Bridge"))
        if not (api / "scapi/stage5.py").is_file():
            self.skipTest("Set SCAPI_API_ROOT to the public API checkout")
        self.enterContext(patch.dict(os.environ, SCAPI_STATE_ROOT=str(self.state),
                                     SCAPI_API_ROOT=str(api.resolve()),
                                     SCAPI_GAME_EXE=str(self.local / "StarCraft.exe"),
                                     SCAPI_BRIEFING_CAPTURE_ENABLED="1"))
        self.enterContext(patch.dict(sys.modules))
        self.enterContext(patch.object(sys, "path", [str(HOST), *sys.path]))

    def load(self, root=None):
        if root is None:
            os.environ.pop("SCAPI_SESSION_CAPTURE_ROOT", None)
        else:
            os.environ["SCAPI_SESSION_CAPTURE_ROOT"] = str(root)
        spec = spec_from_file_location("starcraft_cu_mcp", HOST / "starcraft_cu_mcp.py")
        cu = module_from_spec(spec)
        spec.loader.exec_module(cu)
        cu._require_unique_game = lambda: {"pid": 1, "hwnd": 2}
        cu.capture_game_frame = lambda target: FRAME
        return cu

    def test_save_pause_click_and_f10_must_target_the_same_exact_process(self):
        cu = self.load()
        target = {"pid": 7, "creation_time_filetime": 133969114204560347}
        cu._require_unique_game = lambda: target
        expected = {"pid": 7, "process_creation": "133969114204560347"}
        click = {"x": 100, "y": 200, "expected_target": expected}
        key = {"key": "f10", "expected_target": expected}
        with patch.object(cu, "send_key_safe", return_value={"status": "sent"}) as send, \
             patch.object(cu, "click_logical", return_value={"status": "clicked"}) as press:
            self.assertEqual(cu._tool_click(click)[0]["status"], "clicked")
            self.assertEqual(cu._tool_key(key)[0]["status"], "sent")
            send.assert_called_once_with(target, 0x79, close_ime=True, shift=False)
            target["creation_time_filetime"] += 1
            for method, args in [(cu._tool_click, click), (cu._tool_key, key)]:
                with self.assertRaisesRegex(RuntimeError, "save_pause_game_identity_changed"):
                    method(args)
            with self.assertRaisesRegex(ValueError, "requires_host_grant"):
                cu._tool_click({"x": 1, "y": 1, "save_confirmation": {}})
            self.assertEqual(press.call_count, 1)
            self.assertEqual(send.call_count, 1)
            self.assertEqual(cu._tool_key({"key": "enter"})[0]["status"], "sent")
        schema = next(row for row in cu.visible_tools() if row["name"] == "starcraft_click")["inputSchema"]
        self.assertIn("save_confirmation", schema["properties"])
        self.assertNotIn("expected_target", schema["properties"])

    @staticmethod
    def seed(root):
        root.mkdir(parents=True)
        for i in range(81):
            (root / f"capture-{i}.png").write_bytes(b"old")
        for i in range(13):
            folder = root / f"briefing-{i}"
            folder.mkdir()
            (folder / "briefing-manifest.json").write_text("{}", encoding="utf-8")

    def test_session_screenshots_and_fixed_duration_briefings_skip_legacy_pruning(self):
        cu = self.load(self.root)
        self.seed(self.root)
        before = set(self.root.iterdir())
        with patch.object(cu, "_prune_captures", side_effect=AssertionError("legacy retention")):
            shot, image = cu._tool_screenshot({"focus_first": False})
            self.assertEqual(Path(shot["saved_path"]).parent, self.root)
            self.assertEqual(Path(shot["saved_path"]).read_bytes(), image)
            report, _ = cu._collect_briefing_result({"focus_first": False, "duration_seconds": 1,
                                                     "max_frames": 1, "include_digest_images": False})
        self.assertEqual(Path(report["manifest_path"]).parent.parent, self.root)
        self.assertTrue(before <= set(self.root.iterdir()))
        self.assertFalse((self.state / "cu_captures").exists())

    def test_recorder_thread_stop_and_new_process_read_stay_in_session(self):
        cu = self.load(self.root)
        tick = threading.Event()
        main = threading.current_thread()

        def frame(target):
            if threading.current_thread() is main:
                return FRAME
            tick.set()
            return {**FRAME, "rgb": b"\xff" * len(FRAME["rgb"])}

        cu.capture_game_frame = frame
        with patch.object(cu, "_prune_captures", side_effect=AssertionError("legacy retention")):
            started = cu._tool_briefing_record_start({"interval_ms": 200})
            try:
                self.assertEqual(started["status"], "recording")
                self.assertTrue(tick.wait(5))
            finally:
                stopped, images = cu._briefing_record_stop_result({"include_digest_images": False})
        self.assertTrue(stopped["thread_exited"])
        self.assertEqual(images, [])
        self.assertTrue(stopped["digest_deferred"])
        manifest = Path(stopped["manifest_path"])
        self.assertTrue(manifest.is_file())
        self.assertEqual(manifest.parent.parent, self.root)
        cu._tool_screenshot({"focus_first": False})
        reader = """
import starcraft_cu_mcp as cu
report, images = cu._briefing_read_result({"mode":"frames", "frame_indices":[1,2]})
assert report["frame_indices_returned"] == [1,2] and len(images) == 2, report
digest, _ = cu._briefing_read_result({"mode":"digest"})
assert digest["status"] == "ok", digest
print(report["manifest_path"])
"""
        output = subprocess.check_output([sys.executable, "-B", "-X", "utf8", "-c", reader],
                                         cwd=HOST, encoding="utf-8")
        self.assertEqual(Path(output.strip()), manifest)
        other = self.load(self.local / "prototype/other/cu_captures")
        self.assertIsNone(other._resolve_briefing_read_dir(None))
        with self.assertRaisesRegex(ValueError, "outside_capture_root"):
            other._briefing_read_result({"mode": "frames", "output_dir": str(manifest.parent)})

        # Match actual writer filenames against the cleanup inventory before and after closure.
        scan = """
          import {HistoryStore} from './history.mjs';
          const store = new HistoryStore({root:process.argv[1],profile:'public'});
          const active = await store.status();
          await store.markClosed(process.argv[2]);
          console.log(JSON.stringify([active,await store.status()]));
        """
        active, closed = json.loads(subprocess.check_output(
            ["node", "--input-type=module", "-e", scan, self.local, self.root.parent], cwd=HOST))
        size = sum(item.stat().st_size for item in self.root.rglob("*") if item.is_file())
        self.assertEqual((active["total_bytes"], active["eligible_bytes"]), (size, 0))
        self.assertEqual((closed["total_bytes"], closed["eligible_bytes"]), (size, size))

    def test_standalone_keeps_count_limits_and_current_image(self):
        cu = self.load()
        root = self.state / "cu_captures"
        self.seed(root)
        meta, _ = cu._tool_screenshot({"focus_first": False})
        self.assertTrue(Path(meta["saved_path"]).is_file())
        self.assertEqual(len(list(root.glob("capture-*.png"))), 81)  # 80 prior files plus current
        self.assertEqual(len(list(root.glob("briefing-*"))), 12)

    def test_relative_session_root_raises_before_any_capture(self):
        with self.assertRaisesRegex(ValueError, "absolute_scapi_session_capture_root_required"):
            self.load("relative")


if __name__ == "__main__":
    unittest.main()
