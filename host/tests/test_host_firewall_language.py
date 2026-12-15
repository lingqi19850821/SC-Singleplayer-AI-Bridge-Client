import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from PySide6.QtCore import QProcess
from PySide6.QtWidgets import QApplication, QLabel, QLineEdit, QWidget

from host_firewall_ui import FirewallControls, PeerDialog


class FakeHelper(QProcess):
    """No subprocess, sockets, Windows rules or elevation."""
    killed = False

    def start(self, program, arguments):
        self.launches.append((program, arguments))

    def kill(self):
        self.killed = True

    def complete(self, code):
        self.finished.emit(code, QProcess.ExitStatus.NormalExit)


@unittest.skipUnless(os.name == 'nt', 'Windows Firewall controls')
class FirewallLanguageTest(unittest.TestCase):
    endpoint = ('192.168.1.5', 47632)
    peer = '192.168.1.6'

    @classmethod
    def setUpClass(cls):
        cls.app = QApplication.instance() or QApplication([])

    def setUp(self):
        directory = TemporaryDirectory(prefix='Host 防火牆 ')
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.node = self.root / 'runtime' / 'node.exe'
        self.node.parent.mkdir()
        self.helper = self.node.with_name('SCAPI-Firewall.exe')
        self.helper.touch()
        self.launches = []
        self.window = QWidget()
        self.addCleanup(self.window.close)
        self.ui = FirewallControls(self.root, str(self.node), self.window, self.factory, language='en')
        self.addCleanup(self.ui.clear_listener)
        self.window.show()

    def factory(self, parent):
        child = FakeHelper(parent)
        child.launches = self.launches
        return child

    def listen(self):
        self.ui.set_listener(*self.endpoint)
        return self.ui._operation.process

    def check_status(self, english, traditional):
        count = len(self.launches)
        for language, fragment in [('en', english), ('zh-Hant', traditional), ('en', english)]:
            self.ui.set_language(language)
            self.assertIn(fragment, self.ui.status.text())
            self.assertEqual(len(self.launches), count)

    def test_live_switch_keeps_input_validation_buttons_and_one_explicit_request(self):
        ui = self.ui
        child = self.listen()
        self.assertEqual(ui.status.text(), 'Checking Windows Firewall rules…')
        timer_id = ui._timer.timerId()
        ui.set_language('zh-Hant')
        self.assertEqual(ui.status.text(), '正在檢查 Windows 防火牆規則…')
        self.assertIs(ui._operation.process, child)
        self.assertFalse(child.killed)
        self.assertEqual(ui._timer.timerId(), timer_id)
        child.complete(10)
        self.assertIn('未偵測到', ui.status.text())
        self.assertEqual(ui.button.text(), '允許操作電腦連線…')
        ui.button.click()
        dialog = ui._dialog
        self.assertIn('系統管理員', dialog.explanation.text())
        self.assertEqual(dialog.ok_button.text(), '繼續')
        self.assertEqual(dialog.host_label.text(), '遊戲電腦的接聽位址和連接埠')
        self.assertEqual(dialog.program_label.text(), '允許的程式')
        self.assertIn('區域網路', dialog.peer_label.text())
        dialog.peer_input.setText(self.endpoint[0])
        dialog.ok_button.click()
        self.assertIn('須與遊戲電腦', dialog.feedback.text())
        dialog.peer_input.selectAll()
        ui.set_language('en')
        self.assertIs(ui._dialog, dialog)
        self.assertEqual(dialog.peer_input.selectedText(), self.endpoint[0])
        self.assertIn('192.168.1.5:47632', [label.text() for label in dialog.findChildren(QLabel)])
        self.assertIn(str(self.node), [field.text() for field in dialog.findChildren(QLineEdit)])
        self.assertIn('must differ', dialog.feedback.text())
        self.assertIn('administrator approval', dialog.explanation.text())
        self.assertEqual(dialog.windowTitle(), 'Allow Desktop connection')
        self.assertIn('For example', dialog.peer_input.placeholderText())
        self.assertEqual(dialog.cancel_button.text(), 'Cancel')
        self.assertFalse(ui.button.isEnabled())
        self.assertEqual(self.launches, [(str(self.helper), ['check', '192.168.1.5', '47632'])])
        dialog.peer_input.setText(self.peer)
        dialog.ok_button.click()
        self.assertIn('Waiting for Windows', ui.status.text())
        request = ui._operation.process
        ui.set_language('zh-Hant')
        self.assertIn('正在等候', ui.status.text())
        self.assertFalse(request.killed)
        self.assertIs(ui._operation.process, request)
        self.assertEqual(self.launches[-1], (str(self.helper), ['request', '192.168.1.5', '47632', self.peer]))
        request.complete(0)
        self.assertIn('已確認防火牆', ui.status.text())
        for language, fragment in [('en', 'Confirmed'), ('zh-Hans', '已确认'), ('zh-Hant', '已確認')]:
            ui.set_language(language)
            self.assertIn(fragment, ui.status.text())
            self.assertIn(self.peer, ui.status.text())
        ui.set_language('en')
        self.assertEqual(ui.button.text(), 'Allow a specific Desktop…')
        ui.button.click()
        self.assertEqual(ui._dialog.peer_input.text(), self.peer)
        ui._dialog.cancel_button.click()
        self.assertTrue(ui.button.isEnabled())
        self.assertEqual(len(self.launches), 2)

    def test_legacy_dialog_and_hidden_state_after_stop(self):
        dialog = PeerDialog(self.endpoint, self.node, self.peer, self.window)
        self.assertEqual(dialog.windowTitle(), '允许台式机连接')
        dialog.reject()
        child = self.listen()
        self.ui.clear_listener()
        self.ui.set_language('zh-Hant')
        child.complete(0)
        self.ui.set_language('en')
        self.assertTrue(child.killed)
        self.assertTrue(self.ui.isHidden())
        self.assertIsNone(self.ui._endpoint)
        self.assertEqual(len(self.launches), 1)

    def test_dialog_fits_wrapped_explanation_and_error_after_switch(self):
        dialog = PeerDialog(self.endpoint, self.node, self.endpoint[0], self.window)
        self.addCleanup(dialog.reject)
        dialog.show()
        self.assertIs(dialog.peer_label.buddy(), dialog.peer_input)
        dialog.accept()
        for language in ('zh-Hans', 'en', 'zh-Hant'):
            dialog.set_language(language)
            self.app.processEvents()
            for label in (dialog.explanation, dialog.feedback):
                self.assertGreaterEqual(label.height(), label.heightForWidth(label.width()), language)

    def test_check_results_and_retry_are_rendered_without_replaying(self):
        for code, english, traditional in [
                (0, 'Found a LAN', '已偵測到'),
                (10, 'No LAN', '未偵測到'),
                (11, 'canceled', '已取消防火牆設定'),
                (12, 'requirements', '不符合設定條件'),
                (13, 'administrator privileges', '系統管理員權限'),
                (99, 'Could not verify', '無法確認防火牆規則')]:
            with self.subTest(code=code):
                self.ui.clear_listener()
                self.listen().complete(code)
                self.check_status(english, traditional)
                self.assertTrue(self.ui.button.isEnabled())
        self.ui.clear_listener()
        self.listen().errorOccurred.emit(QProcess.ProcessError.FailedToStart)
        self.check_status('Could not start', '無法啟動')
        self.assertEqual(self.ui.button.text(), 'Retry firewall check')
        self.ui.button.click()
        self.ui._operation.process.finished.emit(0, QProcess.ExitStatus.CrashExit)
        self.check_status('unexpectedly', '意外結束')
        self.ui.button.click()
        child = self.ui._operation.process
        self.ui._timer.timeout.emit()
        self.check_status('timed out', '逾時')
        self.assertTrue(child.killed)
        self.assertFalse(self.ui.button.isEnabled())
        child.complete(0)
        self.assertIn('timed out', self.ui.status.text())
        self.assertTrue(self.ui.button.isEnabled())

    def test_invalid_endpoint_external_node_and_absent_tool_never_launch(self):
        self.ui.set_listener('127.0.0.1', 47632)
        self.check_status('LAN address and port', '區域網路位址和連接埠')
        external = FirewallControls(self.root, str(self.root / 'node.exe'), self.window, self.factory, language='en')
        external.set_listener(*self.endpoint)
        self.assertIn('external Node.js', external.status.text())
        external.set_language('zh-Hant')
        self.assertIn('外部的 Node.js', external.status.text())
        self.helper.unlink()
        self.ui.set_listener(*self.endpoint)
        self.check_status('Could not find', '在遊戲電腦上找不到隨附的防火牆工具')
        self.assertEqual(self.launches, [])


if __name__ == '__main__':
    unittest.main()
