"""Stay consistent across both distribution names and the frozen voice entry point."""
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'desktop'))
sys.path.insert(0, str(ROOT / 'packaging'))
import build_windows
from voice_desktop import controller


class BetaIdentity(unittest.TestCase):
    def test_shared_version_and_client_identity(self):
        version = (ROOT / 'VERSION').read_text(encoding='ascii').strip()
        self.assertRegex(version, r'^\d+\.\d+\.\d+-beta\.\d+$')
        for role in ('Host', 'Desktop'):
            self.assertEqual(build_windows.package_stem(role, version),
                             f'SCAPI-{role}-{version}-windows-x64')
        driver = (ROOT / 'host/codex_player_driver.mjs').read_text(encoding='utf-8')
        self.assertIn(f"name:'scapi',title:'SCAPI Beta',version:'{version}'", driver)

    def test_frozen_worker_path_matches_distribution(self):
        with TemporaryDirectory() as tmp, patch.object(sys, 'frozen', True, create=True), \
                patch.object(sys, 'executable', str(Path(tmp) / 'SCAPI-Desktop.exe')), \
                patch.object(controller, 'resolve_desktop_config', side_effect=lambda c: c):
            worker = Path(tmp) / 'SCAPI Voice Worker.exe'
            args = (Path(tmp) / 'audio.wav', Path(tmp) / 'output')
            with self.assertRaisesRegex(controller.VoiceError, 'SCAPI Beta'):
                controller.build_transcription_command(controller.DesktopConfig(), *args)
            worker.touch()
            for backend, mode in (('whisper_cpp_native', 'cpp'), ('whisper_desktop', 'desktop')):
                config = controller.DesktopConfig(desktop_implementation=backend)
                cmd, argv, _ = controller.build_transcription_command(config, *args)
                self.assertEqual(Path(cmd), worker)
                self.assertEqual(argv, ['--voice-worker', mode])
            for path in ('packaging/client.spec', 'packaging/test_packages.py', 'desktop/desktop_entry.py'):
                self.assertIn(worker.stem, (ROOT / path).read_text(encoding='utf-8'))
