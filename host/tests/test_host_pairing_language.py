"""Pairing UI and helper protocol tests. No helper or file picker is launched."""
import json
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from PySide6.QtCore import QProcess
from PySide6.QtWidgets import QApplication, QDialog, QFileDialog

from host_pairing import HostPairingDialog, IdentityRunner, PAIRING_TEXT


class PairingLanguageTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app = QApplication.instance() or QApplication([])

    def setUp(self):
        self.directory = Path(__file__).resolve().parent / "模拟 配对"
        self.enterContext(patch.object(QProcess, "start"))
        self.write = self.enterContext(patch.object(QProcess, "write"))
        self.enterContext(patch.object(QProcess, "closeWriteChannel"))
        self.enterContext(patch.object(QProcess, "readAllStandardOutput", return_value=b""))
        self.enterContext(patch.object(QProcess, "readAllStandardError", return_value=b""))

    def make_dialog(self, **kwargs):
        runner = IdentityRunner(Path("node.exe"), Path("identity.mjs"), self.directory, **kwargs)
        dialog = HostPairingDialog(runner, {"config_error": True}, **kwargs)
        self.addCleanup(dialog.close)
        self.addCleanup(runner.cancel)
        return dialog

    def assert_request(self, dialog, operation, **fields):
        runner = dialog.runner
        self.assertTrue(runner.busy)
        self.assertFalse(dialog.cancel_button.isEnabled())
        self.assertFalse(dialog.save_button.isEnabled())
        runner.process.started.emit()
        self.write.assert_called_once()
        self.assertEqual(json.loads(self.write.call_args.args[0]), {
            "role": "host", "op": operation, "directory": str(self.directory), **fields
        })
        self.write.reset_mock()

    def finish(self, dialog, **result):
        runner = dialog.runner
        runner.output.extend(json.dumps({"ok": True, "result": result}).encode())
        runner.process.finished.emit(0, QProcess.ExitStatus.NormalExit)
        self.assertFalse(runner.busy)
        if dialog.result() != QDialog.DialogCode.Accepted:
            self.assertTrue(dialog.cancel_button.isEnabled())

    def test_old_signature_and_saved_port(self):
        dialog = self.make_dialog()
        self.assertEqual(dialog.windowTitle(), "SCAPI · 连接设置")
        self.assertEqual(dialog.port.value(), 47631)
        dialog.perform("status")
        self.assert_request(dialog, "status")
        self.finish(dialog, config_valid=True, identity_ready=True, peer_ready=True,
                    host="192.168.2.10", port=48123)
        self.assertEqual(dialog.message.text(), "现有配对可继续使用。")
        dialog.save_button.click()
        self.assert_request(dialog, "save_config", host="192.168.2.10", port=48123)

    def test_pairing_flow(self):
        for language, title, save, file_filter, host_file, import_title in (
            ("en", "Connection settings", "Save connection settings", "Identity files (*.pem)",
             "SCAPI-Host.pem", "Select Desktop identity file"),
            ("zh-Hans", "连接设置", "保存连接设置", "身份文件 (*.pem)",
             "SCAPI-游戏电脑身份.pem", "选择操作电脑身份文件"),
            ("zh-Hant", "連線設定", "儲存連線設定", "身分檔案 (*.pem)",
             "SCAPI-遊戲電腦身分.pem", "選擇操作電腦身分檔案"),
        ):
            with self.subTest(language=language):
                dialog = self.make_dialog(language=language)
                self.assertEqual(dialog.windowTitle(), f"SCAPI · {title}")
                self.assertEqual(dialog.save_button.text(), save)
                self.assertIn("no longer valid" if language == "en" else title, dialog.message.text())
                dialog.prepare_button.click()
                self.assert_request(dialog, "prepare")
                self.assertFalse(dialog.close())
                self.finish(dialog, identity_ready=True)
                self.assertFalse(dialog.prepare_button.isEnabled())
                pem = str(self.directory / "导出.pem")
                with patch.object(QFileDialog, "getSaveFileName", return_value=(pem, "")) as pick:
                    dialog.export_button.click()
                    self.assertEqual(pick.call_args.args[2:], (host_file, file_filter))
                self.assert_request(dialog, "export_public", path=pem)
                self.finish(dialog)
                peer = str(self.directory / "另一台.pem")
                with patch.object(QFileDialog, "getOpenFileName", side_effect=[("", ""), (peer, "")]) as pick:
                    dialog.import_button.click()
                    self.assertFalse(dialog.runner.busy)
                    dialog.import_button.click()
                    self.assertEqual(pick.call_args.args[1:], (import_title, "", file_filter))
                self.assert_request(dialog, "import_peer", path=peer)
                self.finish(dialog, peer_ready=True)
                self.assertFalse(dialog.import_button.isEnabled())
                dialog.host.setText("127.0.0.1")
                self.assertFalse(dialog.save_button.isEnabled())
                dialog.save()
                self.assertIn("192.168.1.20", dialog.message.text())
                dialog.host.setText("192.168.1.20")
                dialog.save_button.click()
                self.assert_request(dialog, "save_config", host="192.168.1.20", port=47631)
                self.finish(dialog, connection_config_path="relative.json")
                self.assertFalse(dialog.connection_config_path)
                self.assertTrue(dialog.save_button.isEnabled())
                config = str(self.directory / "host.json")
                dialog.save_button.click()
                self.assert_request(dialog, "save_config", host="192.168.1.20", port=47631)
                self.finish(dialog, connection_config_path=config)
                self.assertEqual(dialog.connection_config_path, config)
                self.assertEqual(dialog.result(), QDialog.DialogCode.Accepted)

    def test_helper_errors_and_unknown_codes(self):
        for language, private_key, failed in (
            ("en", "private key", "Connection setup failed"),
            ("zh-Hans", "私钥", "连接设置未完成"),
            ("zh-Hant", "私密金鑰", "連線設定未完成"),
        ):
            dialog = self.make_dialog(language=language)
            runner = dialog.runner
            for code, source in [*runner.ERROR_MESSAGES.items(), ("future_error", None)]:
                with self.subTest(language=language, code=code):
                    dialog.perform("status")
                    error = {"code": code, "message": code}
                    runner.output.extend(json.dumps({"ok": False, "error": error}).encode())
                    runner.process.finished.emit(1, QProcess.ExitStatus.NormalExit)
                    self.assertFalse(runner.busy)
                    self.assertTrue(dialog.prepare_button.isEnabled())
                    if source:
                        en, hant = PAIRING_TEXT[source]
                        self.assertEqual(dialog.message.text(), {"en": en, "zh-Hant": hant, "zh-Hans": source}[language])
                        if code == "private_material_forbidden":
                            self.assertIn(private_key, dialog.message.text())
                    else:
                        self.assertIn(failed, dialog.message.text())
                        self.assertIn(code, dialog.message.text())

    def test_request_validation_and_start_failure(self):
        dialog = self.make_dialog(language="zh-Hant")
        runner = dialog.runner
        with self.assertRaisesRegex(ValueError, "不支援"):
            runner.request("status", language="en")
        dialog.perform("status")
        runner.process.errorOccurred.emit(QProcess.ProcessError.FailedToStart)
        self.assertIn("無法啟動", dialog.message.text())
        self.assertFalse(runner.busy)
        dialog.perform("status")
        runner.output.extend(b'{"ok":false,"error":{}}')
        runner.process.finished.emit(1, QProcess.ExitStatus.NormalExit)
        self.assertIn("操作未完成", dialog.message.text())
        self.assertTrue(dialog.prepare_button.isEnabled())

    def test_timeout_late_reply_and_output_limits(self):
        dialog = self.make_dialog(language="en")
        runner = dialog.runner
        dialog.prepare_button.click()
        previous = runner.process
        with self.assertRaisesRegex(ValueError, "Wait"):
            runner.request("status")
        runner.timer.timeout.emit()
        self.assertIn("timed out", dialog.message.text())
        dialog.perform("status")
        current = runner.process
        previous.finished.emit(0, QProcess.ExitStatus.NormalExit)
        self.assertIs(runner.process, current)
        with patch.object(current, "readAllStandardOutput", return_value=b" " * 65536):
            current.readyReadStandardOutput.emit()
            self.assertTrue(runner.busy)
        with patch.object(current, "readAllStandardOutput", return_value=b"x"):
            current.readyReadStandardOutput.emit()
        self.assertIn("too much data", dialog.message.text())
        self.assertFalse(runner.busy)
        dialog.perform("status")
        runner.process.finished.emit(1, QProcess.ExitStatus.NormalExit)
        self.assertIn("setup tool failed", dialog.message.text())
        self.assertTrue(dialog.close())


if __name__ == "__main__":
    unittest.main()
