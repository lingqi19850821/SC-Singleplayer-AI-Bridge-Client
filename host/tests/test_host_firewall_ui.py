import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from PySide6.QtCore import QObject, QProcess, Signal
from PySide6.QtWidgets import QApplication, QLineEdit, QWidget

import host_app
from host_firewall_ui import FirewallControls


class HelperChild(QObject):
    errorOccurred = Signal(object)
    finished = Signal(int, object)

    def __init__(self, parent):
        super().__init__(parent)
        self.killed = False

    def setStandardOutputFile(self, path):
        pass

    def setStandardErrorFile(self, path):
        pass

    def start(self, program, arguments):
        self.launch = program, arguments

    def kill(self):
        self.killed = True

    def complete(self, code):
        self.finished.emit(code, QProcess.ExitStatus.NormalExit)


class HostChild(QObject):
    readyReadStandardOutput = Signal()
    readyReadStandardError = Signal()
    errorOccurred = Signal(object)
    finished = Signal(int, object)

    def start(self, program, arguments):
        self.launch = program, arguments

    def write(self, data):
        self.shutdown = data

    def notify(self, state, **details):
        self.message = json.dumps(dict(event='host_state', state=state, **details)).encode() + b'\n'
        self.readyReadStandardOutput.emit()

    def readAllStandardOutput(self):
        return self.message


@unittest.skipUnless(os.name == 'nt', 'Windows Firewall controls')
class HostFirewallTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app = QApplication.instance() or QApplication([])

    def setUp(self):
        directory = TemporaryDirectory(prefix='SCAPI 防火墙测试 ')
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name) / '_internal'
        self.node = self.root / 'runtime' / 'node.exe'
        self.node.parent.mkdir(parents=True)
        self.node.touch()
        self.helper = self.node.with_name('SCAPI-Firewall.exe')
        self.helper.touch()
        self.children = []
        self.window = QWidget()
        self.addCleanup(self.window.close)
        self.ui = FirewallControls(self.root, str(self.node), self.window, self.helper_factory)
        self.addCleanup(self.ui.clear_listener)
        self.window.show()

    def helper_factory(self, parent):
        child = HelperChild(parent)
        self.children.append(child)
        return child

    def listen(self, port=47632):
        self.ui.set_listener('192.168.1.5', port)
        return self.children[-1]

    def enter_peer(self, peer):
        self.ui.button.click()
        dialog = self.ui._dialog
        dialog.peer_input.setText(peer)
        dialog.accept()
        return dialog

    def test_existing_rule_is_advisory_and_allows_a_specific_other_peer(self):
        self.assertTrue(self.ui.isHidden())
        child = self.listen()
        self.assertEqual(child.launch, (str(self.helper), ['check', '192.168.1.5', '47632']))
        child.complete(0)
        self.assertIn('已检测到', self.ui.status.text())
        self.assertEqual(self.ui.button.text(), '允许指定台式机…')
        self.ui.button.click()
        dialog = self.ui._dialog
        self.assertIn(str(self.node), [field.text() for field in dialog.findChildren(QLineEdit)])
        dialog.reject()
        self.assertEqual(len(self.children), 1)
        self.assertTrue(self.ui.button.isEnabled())

    def test_missing_rule_validates_peer_and_cancel_allows_retry(self):
        self.listen().complete(10)
        self.assertEqual(self.ui.button.text(), '允许台式机连接…')
        dialog = self.enter_peer('192.168.1.5')
        for invalid in ('8.8.8.8', '192.168.1.6/24', '192.168.1.6,192.168.1.7', '192.168.1.06'):
            dialog.peer_input.setText(invalid)
            dialog.accept()
            self.assertIs(self.ui._dialog, dialog)
            self.assertEqual(len(self.children), 1)
        self.assertIn('地址须与本机', dialog.feedback.text())
        self.assertFalse(self.ui.button.isEnabled())
        dialog.peer_input.setText(' 192.168.1.6 ')
        dialog.accept()
        child = self.children[-1]
        self.assertEqual(child.launch, (str(self.helper), ['request', '192.168.1.5', '47632', '192.168.1.6']))
        self.ui.button.click()
        self.assertEqual(len(self.children), 2)
        child.complete(11)
        self.assertIn('已取消', self.ui.status.text())
        self.enter_peer('192.168.1.6')
        self.children[-1].complete(0)
        self.assertIn('192.168.1.6', self.ui.status.text())
        self.ui.button.click()
        self.assertEqual(self.ui._dialog.peer_input.text(), '192.168.1.6')

    def test_failed_launch_timeout_and_unexpected_exit_can_recheck(self):
        self.listen().errorOccurred.emit(QProcess.ProcessError.FailedToStart)
        self.assertIn('无法启动', self.ui.status.text())
        self.ui.button.click()
        child = self.children[-1]
        self.ui._timer.timeout.emit()
        self.assertTrue(child.killed)
        self.assertIn('超时', self.ui.status.text())
        self.assertFalse(self.ui.button.isEnabled())
        child.complete(0)
        self.assertIn('超时', self.ui.status.text())
        self.assertTrue(self.ui.button.isEnabled())
        self.enter_peer('192.168.1.6')
        self.children[-1].complete(12)
        self.assertIn('不符', self.ui.status.text())
        self.enter_peer('192.168.1.6')
        self.children[-1].finished.emit(0, QProcess.ExitStatus.CrashExit)
        self.assertIn('异常退出', self.ui.status.text())

    def test_check_failure_offers_administrator_request_only_after_peer_confirmation(self):
        self.listen().complete(13)
        self.assertIn('无法读取', self.ui.status.text())
        self.assertEqual(self.ui.button.text(), '允许台式机连接…')
        self.ui.button.click()
        self.assertEqual(len(self.children), 1)
        self.ui._dialog.reject()
        self.assertEqual(len(self.children), 1)
        self.enter_peer('192.168.1.6')
        child = self.children[-1]
        self.assertEqual(child.launch[1], ['request', '192.168.1.5', '47632', '192.168.1.6'])
        child.complete(13)
        self.assertIn('未能确认', self.ui.status.text())
        self.enter_peer('192.168.1.6')
        self.children[-1].complete(0)
        self.assertIn('192.168.1.6', self.ui.status.text())

    def test_external_node_and_missing_helper_never_launch_a_check_for_another_path(self):
        external = FirewallControls(self.root, str(self.node.parent.parent / 'node.exe'), self.window,
                                    self.helper_factory)
        external.set_listener('192.168.1.5', 47632)
        self.assertIn('外部 Node.js', external.status.text())
        self.assertTrue(external.button.isHidden())
        self.helper.unlink()
        self.ui.set_listener('192.168.1.5', 47632)
        self.assertEqual(self.ui.button.text(), '重试防火墙检查')
        self.assertIn('找不到', self.ui.status.text())
        self.assertEqual(self.children, [])
        self.helper.touch()
        self.ui.button.click()
        self.assertEqual(len(self.children), 1)

    def test_old_request_result_after_restart_cannot_apply_to_new_ui(self):
        self.listen().complete(10)
        self.enter_peer('192.168.1.6')
        old = self.children[-1]
        self.ui.clear_listener()
        self.assertTrue(old.killed)
        self.assertTrue(self.ui.isHidden())
        self.listen()  # Same endpoint, a different managed listener.
        self.assertEqual(len(self.children), 2)
        old.complete(0)
        new = self.children[-1]
        self.assertEqual(new.launch, (str(self.helper), ['check', '192.168.1.5', '47632']))
        new.complete(10)
        self.ui.button.click()
        self.assertEqual(self.ui._dialog.peer_input.text(), '')
        self.ui.clear_listener()
        self.assertIsNone(self.ui._dialog)
        self.assertTrue(self.ui.isHidden())

    def test_managed_host_uses_listener_receipt_and_stops_while_firewall_is_open(self):
        config = self.root / 'host.json'
        config.write_text('{"host":"192.168.1.1","port":47631}', encoding='utf-8')
        with (patch.object(host_app, 'PACKAGE_ROOT', self.root),
              patch.object(host_app, 'load_language', return_value='zh-Hans')):
            window = host_app.HostWindow(host_config=config, autostart=False, process_factory=HostChild,
                                         paths_config=self.root / 'paths.json')
        self.addCleanup(window.close)
        window.firewall.process_factory = self.helper_factory
        window.game_path.setText(str(self.root / 'StarCraft.exe'))
        window.api_path.setText(str(self.root / 'api'))
        window.start_host()
        managed = window.process
        self.assertEqual(managed.launch[0], str(self.node))
        self.assertEqual(self.children, [])
        managed.notify('listening', host='192.168.1.5', port=47632)
        self.assertEqual(self.children[-1].launch[1], ['check', '192.168.1.5', '47632'])
        self.children[-1].complete(10)
        window.firewall.button.click()
        self.assertIsNotNone(window.firewall._dialog)
        managed.notify('connected')
        self.assertEqual(window.status.text(), '已连接')
        managed.notify('cleanup')
        self.assertTrue(window.firewall.isHidden())
        self.assertIsNone(window.firewall._dialog)
        managed.notify('listening', host='192.168.1.5', port=47632)
        self.assertEqual(self.children[-1].launch[1], ['check', '192.168.1.5', '47632'])
        self.children[-1].complete(10)
        window.firewall.button.click()
        self.assertIsNotNone(window.firewall._dialog)
        self.assertTrue(window.stop_button.isEnabled())
        window.stop_button.click()
        self.assertTrue(window.firewall.isHidden())
        self.assertIsNone(window.firewall._dialog)
        self.assertEqual(managed.shutdown, b'{"op":"shutdown"}\n')
        managed.notify('listening', host='192.168.1.5', port=47632)
        self.assertEqual(len(self.children), 2)
        managed.finished.emit(0, QProcess.ExitStatus.NormalExit)
        self.assertEqual(window.status.text(), '未启动')
        self.assertTrue(window.pair_button.isEnabled())


if __name__ == '__main__':
    unittest.main()
