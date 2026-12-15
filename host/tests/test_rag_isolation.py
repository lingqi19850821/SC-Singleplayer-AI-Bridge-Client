"""Offline isolation and packaging checks using only temporary fixture data."""
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "host"), str(ROOT / "packaging")]

from PySide6.QtWidgets import QApplication
import build_windows
from host_app import HostWindow, default_config
from host_pairing import HostPairingDialog, IdentityRunner
from host_settings import read_paths, save_paths


class RagIsolationTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app = QApplication.instance() or QApplication([])

    def setUp(self):
        self.local = Path(self.enterContext(TemporaryDirectory(prefix="Host 升级 "))).resolve()
        self.enterContext(patch.dict(os.environ, LOCALAPPDATA=str(self.local)))
        self.normal = self.local / "SCAPI"

    def test_upgrade_reuses_pairing_and_explicit_paths_without_resetting_defaults(self):
        standard = self.normal / "host-paths.json"
        active = self.normal / "host-paths-v63.json"
        save_paths(standard, self.local / "older API", self.local / "earlier.exe")
        save_paths(active, self.local / "API v63", self.local / "StarCraft.exe")
        before = {path: path.read_bytes() for path in (standard, active)}
        for requested, expected in ((None, standard), (active, active)):
            window = HostWindow(autostart=False, paths_config=requested)
            self.addCleanup(window.close)
            self.assertEqual(Path(default_config()), self.normal / "host-identity/host.json")
            self.assertEqual(window.host_config, default_config())
            self.assertEqual(window.paths_config, expected)
            self.assertEqual((window.api_path.text(), window.game_path.text()), read_paths(expected))
        self.assertEqual(before, {path: path.read_bytes() for path in before})
        self.assertFalse((self.local / "SCAPI-Hybrid-RAG").exists())

    def test_first_pairing_and_explicit_saved_port(self):
        runner = IdentityRunner(Path("node.exe"), Path("identity.mjs"), Path(default_config()).parent)
        dialog = HostPairingDialog(runner, initial_status={})
        self.addCleanup(dialog.close)
        self.assertEqual(dialog.port.value(), 47631)
        dialog.completed("status", {})
        self.assertEqual(dialog.port.value(), 47631)
        dialog.completed("status", {"port": 48123, "host": "192.168.2.10",
                                     "identity_ready": True, "peer_ready": True})
        self.assertEqual(dialog.port.value(), 48123)
        self.assertTrue(dialog.save_button.isEnabled())
        with patch.object(runner, "request", autospec=True) as request:
            dialog.save_button.click()
        request.assert_called_once_with("save_config", host="192.168.2.10", port=48123)

    @unittest.skipUnless(os.name == "nt", "Windows directory junction")
    def test_junction_cannot_supply_runtime_assets(self):
        from _winapi import CreateJunction

        self.normal.mkdir()
        assets = self.local / "assets"
        assets.mkdir()
        link = assets / "external"
        CreateJunction(str(self.normal), str(link))
        with self.assertRaisesRegex(ValueError, "Unexpected link"):
            build_windows.rag_files(assets)
        self.assertEqual(list(self.normal.iterdir()), [])

    def test_runtime_required_files_cache_and_private_inputs(self):
        for name in build_windows.RAG_REQUIRED:
            path = self.local / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"fixture")
        cache = self.local / "__pycache__"
        cache.mkdir()
        (cache / "temp.pyc").write_bytes(b"ignored")
        self.assertEqual(set(build_windows.rag_files(self.local)), build_windows.RAG_REQUIRED)
        for name in ("private.pfx", "data.SQLite", "auth.json", "profile.jsonl", "host.log"):
            file = self.local / name
            file.write_bytes(b"private fixture")
            with self.subTest(name=name), self.assertRaises(ValueError):
                build_windows.rag_files(self.local)
            file.unlink()
        (self.local / "model.onnx").unlink()
        with self.assertRaisesRegex(ValueError, "model.onnx"):
            build_windows.rag_files(self.local)

    def test_host_only_and_no_overwrite(self):
        version = (ROOT / "VERSION").read_text("ascii").strip()
        self.assertNotIn("-rag.", version)
        node = self.local / "node.exe"
        with self.assertRaisesRegex(ValueError, "only"):
            build_windows.build("Desktop", node, self.local, version, self.local)
        with self.assertRaisesRegex(ValueError, "--rag-runtime"):
            build_windows.build("Host", node, self.local, version)
        previous = self.local / f"SCAPI-Host-{version}-windows-x64.zip"
        previous.write_bytes(b"earlier release")
        with self.assertRaises(FileExistsError):
            build_windows.build("Host", node, self.local, version, self.local)
        self.assertEqual(previous.read_bytes(), b"earlier release")


if __name__ == "__main__":
    unittest.main()
