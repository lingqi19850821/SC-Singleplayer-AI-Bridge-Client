"""Host localization on real Qt widgets, with no child processes or real user data."""
import ast
import json
import os
from pathlib import Path
from string import Formatter
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from PySide6.QtCore import QProcess, Qt
from PySide6.QtTest import QTest
from PySide6.QtWidgets import QApplication, QMessageBox

import host_app
from host_app import HostWindow
from host_language import LANGUAGES, load_language, save_language, system_language
from host_settings import read_paths, save_paths
from host_text import HOST_TEXT


class ManagedProcess(QProcess):
    def __init__(self, parent):
        super().__init__(parent)
        self.starts, self.requests = [], []
        self.kills = 0
        self.output = self.diagnostics = b""

    def start(self, program, arguments):
        self.starts.append((program, arguments))

    def write(self, data):
        self.requests.append(data)
        return len(data)

    def kill(self):
        self.kills += 1

    def notify(self, state, **fields):
        self.output = json.dumps(dict(event="host_state", state=state, **fields)).encode() + b"\n"
        self.readyReadStandardOutput.emit()

    def readAllStandardOutput(self):
        data, self.output = self.output, b""
        return data

    def readAllStandardError(self):
        data, self.diagnostics = self.diagnostics, b""
        return data


class HostLanguageTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app = QApplication.instance() or QApplication([])

    def setUp(self):
        self.local = Path(self.enterContext(TemporaryDirectory(prefix="SCAPI 语言 "))).resolve()
        self.enterContext(patch.dict(os.environ, LOCALAPPDATA=str(self.local)))
        self.root = self.local / "SCAPI"
        self.prefs = self.root / "host-ui.json"
        self.paths = self.root / "host-paths.json"
        self.config = self.root / "host-identity" / "host.json"
        self.config.parent.mkdir(parents=True)
        self.config.write_text("{}", encoding="utf8")
        save_paths(self.paths, self.local / "公开 API", self.local / "游戏" / "StarCraft.exe")

    def window(self, lang="en", autostart=False):
        if lang:
            save_language(self.prefs, lang)
        w = HostWindow(node="mock-node", autostart=autostart, process_factory=ManagedProcess)
        self.addCleanup(self.dispose, w)
        w.show()
        self.app.processEvents()
        return w

    def dispose(self, window):
        if window.process is not None:
            window.stop_host()
            window.process.finished.emit(0, QProcess.ExitStatus.NormalExit)
        window.close()

    def switch(self, window, language):
        self.assertTrue(window.ui_language.isEnabled())
        window.ui_language.setCurrentIndex(window.ui_language.findData(language))
        self.app.processEvents()
        self.assertEqual(window.language, language)
        self.assertEqual(window.firewall.language, language)

    def test_first_run_matches_desktop_and_saved_language_overrides_locale(self):
        with patch("PySide6.QtCore.QLocale.system") as locale:
            for tags, expected in [
                (["en-CA", "zh-Hant"], "en"), (["zh-Hans-CN"], "zh-Hans"),
                (["zh-SG"], "zh-Hans"), (["zh-Hant"], "zh-Hant"),
                (["zh-TW"], "zh-Hant"), (["zh-HK"], "zh-Hant"),
                (["zh-MO"], "zh-Hant"), (["ja-JP"], "en"), ([], "en"),
            ]:
                locale.return_value.uiLanguages.return_value = tags
                self.assertEqual(system_language(), expected)
            locale.return_value.uiLanguages.return_value = ["zh-TW"]
            w = self.window(None)
            self.assertEqual(w.ui_language.currentText(), "繁體中文")
            self.assertFalse(self.prefs.exists())
            self.assertEqual([w.ui_language.itemText(i) for i in range(w.ui_language.count())],
                             ["English", "简体中文", "繁體中文"])
            # Exercise the actual combobox notification path with keyboard navigation.
            QTest.keyClick(w.ui_language, Qt.Key.Key_Home)
            self.assertEqual(w.language, "en")
            self.assertEqual(self.window(None).language, "en")
            self.assertEqual(json.loads(self.prefs.read_text()), {"language": "en"})

    def test_invalid_language_settings_and_save_failure_preserve_files_and_status(self):
        with patch("host_language.system_language", return_value="zh-Hant"):
            for payload in (b"\xff", b"{", b"[]", b'{"language":[]}', b'{"language":"ko"}',
                            b"[" * 1200 + b"]" * 1200, b" " * 4097):
                self.prefs.write_bytes(payload)
                self.assertEqual(load_language(self.prefs), "zh-Hant")
                self.assertEqual(self.prefs.read_bytes(), payload)
            self.prefs.write_bytes(b'{"language":"en"}'.ljust(4096))
            self.assertEqual(load_language(self.prefs), "en")
        w = self.window()
        w._process_output_line(b'{"event":"host_state","state":"blocked","reason":"address_in_use"}')
        files = {f: f.read_bytes() for f in (self.config, self.paths, self.prefs)}
        with patch.object(Path, "replace", side_effect=PermissionError):
            self.switch(w, "zh-Hant")
        self.assertTrue(w.language_warning.isVisible())
        self.assertIn("無法儲存", w.language_warning.text())
        self.assertIn("連接埠", w.detail.text())
        self.assertFalse(list(self.root.glob("host-ui-*.tmp")))
        self.assertEqual(files, {f: f.read_bytes() for f in files})
        self.switch(w, "zh-Hans")
        self.assertTrue(w.language_warning.isHidden())
        self.assertEqual(load_language(self.prefs), "zh-Hans")

    def test_static_labels_and_file_dialog_parameters(self):
        w = self.window()
        original = self.paths.read_bytes()
        for lang, start, folder, select, file_filter in (
            ("en", "Start Host service", "Public API root folder", "Choose", "Executable files (*.exe)"),
            ("zh-Hans", "启动后台", "公开 API 根文件夹", "选择", "可执行文件 (*.exe)"),
            ("zh-Hant", "啟動背景服務", "公開 API 根資料夾", "選擇", "可執行檔 (*.exe)"),
        ):
            self.switch(w, lang)
            self.assertEqual(w.start_button.text(), start)
            self.assertEqual(w.api_label.text(), folder)
            with patch.object(host_app.QFileDialog, "getOpenFileName", return_value=("invalid.exe", "")) as choose:
                w.game_pick.click()
                _, title, path, filter_text = choose.call_args.args
                self.assertTrue(title.startswith(select))
                self.assertEqual(path, w.game_path.text())
                self.assertEqual(filter_text, file_filter)
                self.assertIn("StarCraft.exe", w.detail.text())
            with patch.object(host_app.QFileDialog, "getExistingDirectory", return_value="") as choose:
                w.api_pick.click()
                self.assertTrue(choose.call_args.args[1].startswith(select))
            self.assertEqual(self.paths.read_bytes(), original)
        exe = str(self.local / "星际 1.05" / "StarCraft.exe")
        api = str(self.local / "Bridge API")
        with patch.object(host_app.QFileDialog, "getOpenFileName", return_value=(exe, "")), \
                patch.object(host_app.QFileDialog, "getExistingDirectory", return_value=api), \
                patch.object(host_app, "version_matches", return_value=True) as version:
            w.game_pick.click()
            w.api_pick.click()
            self.switch(w, "en")
            self.assertIn("1.05", w.version_label.text())
            version.assert_called_once_with(exe)
            self.assertEqual((api, exe), read_paths(self.paths))

    def test_pairing_button_forwards_language_without_identity_io(self):
        w = self.window()
        for lang in LANGUAGES:
            self.switch(w, lang)
            seen = []
            def report_status(runner, operation):
                dialog = self.app.activeModalWidget()
                seen.append((dialog.language, runner.language, operation, runner.directory))
                dialog.reject()

            # Close even if the automatic status request stops firing.
            timeout = host_app.QTimer(w)
            timeout.setSingleShot(True)
            timeout.timeout.connect(lambda: self.app.activeModalWidget().reject())
            with patch.object(host_app.IdentityRunner, "request", autospec=True, side_effect=report_status):
                timeout.start(2000)
                w.pair_button.click()
                timeout.stop()
            self.assertEqual(seen, [(lang, lang, "status", self.config.parent)])
            self.assertEqual(self.config.read_text(), "{}")

    def test_connected_switch_preserves_protocol_status_logs_and_stop_retry(self):
        w = self.window(autostart=True)
        process = w.process
        self.assertEqual(process.starts[0][1][1:], ["--managed", "--config", str(self.config),
                                                  "--paths", str(self.paths)])
        before = (self.config.read_bytes(), self.paths.read_bytes())
        with patch.object(w.firewall, "set_listener", wraps=w.firewall.set_listener) as listen:
            process.notify("listening", host="192.168.1.20", port=47631)
            self.switch(w, "zh-Hans")
            self.assertIn("192.168.1.20:47631", w.detail.text())
            self.assertEqual(w.status.text(), "等待台式机连接")
            process.notify("connected")
            process.notify("ready")
            process.diagnostics = '失败\n{"reason":"原始 {value}"}\n'.encode()
            process.readyReadStandardError.emit()
            self.switch(w, "zh-Hant")
            self.assertEqual(w.status.text(), "已連線")
            self.assertIn("背景服務狀態：已連線", w.log.toPlainText())
            self.switch(w, "en")
            self.assertEqual(w.status.text(), "Connected")
            log = w.log.toPlainText()
            self.assertIn("Host service status: Waiting for Desktop", log)
            self.assertTrue(log.endswith('失败\n{"reason":"原始 {value}"}'))
            listen.assert_called_once_with("192.168.1.20", 47631)
        self.assertIs(w.process, process)
        self.assertEqual((len(process.starts), process.requests, process.kills), (1, [], 0))
        self.assertEqual((self.config.read_bytes(), self.paths.read_bytes()), before)
        self.assertFalse(w.pair_button.isEnabled())
        QTest.mouseClick(w.stop_button, Qt.MouseButton.LeftButton)
        self.switch(w, "zh-Hant")
        self.assertTrue(w.timer.isActive())
        self.assertFalse(w.stop_button.isEnabled())
        process.notify("listening", host="192.168.1.20", port=47631)
        self.assertEqual(w.status.text(), "收尾中")
        self.assertEqual(process.requests, [b'{"op":"shutdown"}\n'])
        process.finished.emit(0, QProcess.ExitStatus.NormalExit)
        self.assertEqual(w.status.text(), "未啟動")
        self.assertTrue(w.pair_button.isEnabled())
        QTest.mouseClick(w.start_button, Qt.MouseButton.LeftButton)
        self.assertIsNot(w.process, process)
        self.assertEqual(w.status.text(), "啟動中")

    def test_blocked_reason_survives_switch_and_abnormal_exit(self):
        w = self.window(autostart=True)
        process = w.process
        process.output = b'{"event":"host_state","state":"blo'
        process.readyReadStandardOutput.emit()
        self.switch(w, "zh-Hans")
        process.output = b'cked","reason":"address_in_use"}\n' + b"x" * 65537
        process.readyReadStandardOutput.emit()
        self.assertEqual(w.buffer, b"")
        self.assertIn("端口已被占用", w.detail.text())
        self.switch(w, "en")
        expected = w.detail.text()
        self.assertIn("port is in use", expected)
        process.finished.emit(1, QProcess.ExitStatus.NormalExit)
        self.assertEqual(w.detail.text(), expected)
        self.switch(w, "zh-Hant")
        self.assertIn("連接埠已被占用", w.detail.text())
        self.assertEqual(w.status.text(), "失敗")
        self.assertTrue(w.start_button.isEnabled())
        w.start_button.click()
        w.process.notify("blocked", reason={"unexpected": True})
        self.assertIn("無法完成操作", w.detail.text())

    def test_launch_failure_abnormal_exit_and_timeout_are_distinct(self):
        w = self.window(autostart=True)
        w.process.errorOccurred.emit(QProcess.ProcessError.FailedToStart)
        self.assertIsNone(w.process)
        self.assertIn("Node.js", w.detail.text())
        self.switch(w, "zh-Hant")
        w.start_button.click()
        w.process.finished.emit(1, QProcess.ExitStatus.CrashExit)
        self.assertIn("背景服務已結束", w.detail.text())
        self.switch(w, "en")
        w.start_button.click()
        process = w.process
        w.close_button.click()
        self.assertTrue(w.closing)
        self.switch(w, "zh-Hans")
        w.shutdown_timed_out()
        self.assertIn("超时", w.detail.text())
        self.switch(w, "en")
        self.assertIn("timed out", w.detail.text())
        self.assertEqual(process.kills, 1)
        w.shutdown_timed_out()
        self.assertIsNone(w.process)
        self.assertTrue(w.failed)
        self.assertFalse(w.isVisible())
        self.assertIn("forced termination", w.detail.text())

    def test_no_autostart_without_identity_and_path_save_error(self):
        self.config.unlink()
        w = self.window(autostart=True)
        self.assertIsNone(w.process)
        w.start_button.click()
        self.assertIn("Pair computers", w.detail.text())
        with patch.object(host_app, "save_paths", side_effect=PermissionError):
            w.start_button.click()
        self.switch(w, "zh-Hant")
        self.assertIn("無法儲存路徑", w.detail.text())
        self.assertIsNone(w.process)

    def test_startup_error_even_when_qt_is_missing(self):
        save_language(self.prefs, "zh-Hant")
        with patch.object(QMessageBox, "critical") as error:
            host_app.show_startup_error("无法导入 PySide6：{error}", error="raw {diagnostic}")
            self.assertIn("啟動失敗", error.call_args.args[1])
            self.assertIn("raw {diagnostic}", error.call_args.args[2])
        if os.name == "nt":
            save_language(self.prefs, "en")
            with patch.dict(sys.modules, {"PySide6.QtWidgets": None, "PySide6.QtCore": None}), \
                    patch.object(host_app.ctypes.windll.user32, "MessageBoxW") as box:
                host_app.show_startup_error("无法导入 PySide6：{error}", error="Qt missing")
                self.assertIn("Qt missing", box.call_args.args[1])
                self.assertEqual(box.call_args.args[2], "SCAPI Host could not start")

    def test_raw_log_retains_limit_and_does_not_translate_diagnostics(self):
        w = self.window(autostart=True)
        lines = [f"{n} 失败" for n in range(199)] + ["失败", "ignored"]
        w.process.diagnostics = "\n".join(lines).encode()
        w.process.readyReadStandardError.emit()
        self.switch(w, "zh-Hant")
        self.assertEqual(w.log.toPlainText().splitlines(), lines[:200])
        self.assertEqual(len(w._log_rows), 200)
        self.assertEqual(w.log.document().maximumBlockCount(), 200)
        w.process.notify("connected")
        self.switch(w, "en")
        self.assertEqual(w.log.toPlainText().splitlines()[:-1], lines[1:200])
        self.assertTrue(w.log.toPlainText().endswith("Host service status: Connected"))

    def test_window_catalog_covers_ui_templates_and_preserves_parameters(self):
        tree = ast.parse(Path(host_app.__file__).read_text(encoding="utf8"))
        strings = {n.value for n in ast.walk(tree) if isinstance(n, ast.Constant)
                   and isinstance(n.value, str) and any("\u4e00" <= c <= "\u9fff" for c in n.value)}
        self.assertEqual(strings, set(HOST_TEXT))
        def fields(text):
            return sorted(n for _, n, _, _ in Formatter().parse(text) if n is not None)
        for source, pair in HOST_TEXT.items():
            self.assertEqual(len(pair), 2)
            self.assertNotRegex(pair[0], r"[\u4e00-\u9fff]")
            for translation in pair:
                self.assertTrue(translation.strip())
                self.assertEqual(fields(translation), fields(source))


if __name__ == "__main__":
    unittest.main()
