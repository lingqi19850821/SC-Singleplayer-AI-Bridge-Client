"""Advisory Windows Firewall controls for an active bundled Host listener."""

from dataclasses import dataclass
from ipaddress import IPv4Address, IPv4Network
import os
from pathlib import Path

from PySide6.QtCore import QProcess, QTimer, Qt
from PySide6.QtWidgets import (QDialog, QDialogButtonBox, QFormLayout, QLabel, QLineEdit,
                               QPushButton, QVBoxLayout, QWidget)

from host_language import translate


_RULE_SCOPE = ('此次规则仅放行下方这一台操作电脑到指定入站 TCP 端口的连接。'
               '规则仅适用于监听网卡的当前 Windows 网络配置文件。'
               '每个地址使用独立规则，其他已放行的地址仍保留。相同设置会复用已有规则。'
               '继续后，Windows 可能要求管理员批准。')
_INVALID_PEER = '请输入一台操作电脑的局域网 IPv4，地址须与本机监听地址不同。'
FIREWALL_TEXT = {
    '允许台式机连接': ('Allow Desktop connection', '允許操作電腦連線'),
    _RULE_SCOPE: (
        'This rule allows only the Desktop computer below to connect to the specified inbound TCP port. '
        'It applies only to the current Windows network profile of the listening adapter. '
        'Each address has its own rule. Other allowed addresses stay in place. '
        'Matching rules are reused. Windows may ask for administrator approval when you continue.',
        '此規則僅允許下方這台操作電腦連線至指定的 TCP 輸入連接埠。'
        '規則僅適用於接聽網路介面卡目前的 Windows 網路設定檔。'
        '每個位址各有獨立的規則，其他已允許的位址仍會保留。設定相同時會沿用現有規則。'
        '繼續後，Windows 可能會要求系統管理員核准。'),
    '例如 192.168.1.42': ('For example, 192.168.1.42', '例如 192.168.1.42'),
    '继续': ('Continue', '繼續'),
    '取消': ('Cancel', '取消'),
    '本机监听': ('Host address and port', '遊戲電腦的接聽位址和連接埠'),
    '放行程序': ('Allowed program', '允許的程式'),
    '操作电脑的局域网 IPv4': ('Desktop LAN IPv4 address', '操作電腦的區域網路 IPv4 位址'),
    _INVALID_PEER: (
        'Enter the LAN IPv4 address of one Desktop computer. It must differ from the Host address.',
        '請輸入一台操作電腦的區域網路 IPv4 位址，位址須與遊戲電腦的接聽位址不同。'),
    '允许台式机连接…': ('Allow Desktop connection…', '允許操作電腦連線…'),
    '允许指定台式机…': ('Allow a specific Desktop…', '允許指定的操作電腦連線…'),
    '重试防火墙检查': ('Retry firewall check', '重新檢查防火牆'),
    '无法确认当前监听的局域网地址和端口。': (
        'Could not verify the LAN address and port Host is listening on.',
        '無法確認遊戲電腦目前接聽的區域網路位址和連接埠。'),
    '当前使用外部 Node.js，随包防火墙工具不可用于此监听。': (
        'Host is using an external Node.js installation. The bundled firewall tool cannot manage this listener.',
        '遊戲電腦目前使用外部的 Node.js，隨附的防火牆工具無法管理此接聽程式。'),
    '正在检查 Windows 防火墙规则…': ('Checking Windows Firewall rules…', '正在檢查 Windows 防火牆規則…'),
    '正在等待 Windows 管理员批准和规则设置…': (
        'Waiting for Windows administrator approval and firewall setup…',
        '正在等候 Windows 系統管理員核准並設定防火牆規則…'),
    '找不到随 Host 安装的防火墙工具。': (
        'Could not find the firewall tool installed with Host.', '在遊戲電腦上找不到隨附的防火牆工具。'),
    '防火墙工具等待超时。可指定台式机后重新检查规则。': (
        'The firewall tool timed out. Specify a Desktop computer to check the rules again.',
        '等候防火牆工具逾時。可指定操作電腦後重新檢查規則。'),
    '无法启动防火墙工具。': ('Could not start the firewall tool.', '無法啟動防火牆工具。'),
    '防火墙工具异常退出。': ('The firewall tool exited unexpectedly.', '防火牆工具意外結束。'),
    '已检测到此监听的局域网防火墙规则。': (
        'Found a LAN firewall rule for this listener.', '已偵測到此接聽程式的區域網路防火牆規則。'),
    '已确认当前监听有允许 {peer} 的防火墙规则。': (
        'Confirmed that a firewall rule allows {peer} to connect to this listener.',
        '已確認防火牆規則允許 {peer} 連線至此接聽程式。'),
    '未检测到此监听的局域网防火墙规则。': (
        'No LAN firewall rule was found for this listener.', '未偵測到此接聽程式的區域網路防火牆規則。'),
    '已取消防火墙设置。': ('Firewall setup was canceled.', '已取消防火牆設定。'),
    '当前地址、端口、网络类型或已有规则与设置条件不符。': (
        'The current address, port, network type or existing rule does not meet the setup requirements.',
        '目前的位址、連接埠、網路類型或現有規則不符合設定條件。'),
    '无法读取 Windows 防火墙规则。可指定台式机并在管理员权限下检查或设置规则。': (
        'Could not read Windows Firewall rules. Specify a Desktop computer to check or set up rules '
        'with administrator privileges.',
        '無法讀取 Windows 防火牆規則。可指定操作電腦，並以系統管理員權限檢查或設定規則。'),
    '未能确认防火墙规则。': ('Could not verify the firewall rule.', '無法確認防火牆規則。'),
}


LAN_NETWORKS = tuple(IPv4Network(network) for network in ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'))
CHECK_TIMEOUT_MS = 20000
REQUEST_TIMEOUT_MS = 120000


def private_ipv4(value):
    if not isinstance(value, str):
        return None
    try:
        address = IPv4Address(value)
    except ValueError:
        return None
    return str(address) if any(address in network for network in LAN_NETWORKS) else None


class PeerDialog(QDialog):
    def __init__(self, endpoint, program, peer, parent, *, language='zh-Hans'):
        super().__init__(parent)
        self.resize(540, 220)
        host, port = endpoint
        self.host = host
        self.peer = None
        self.explanation = QLabel()
        self.explanation.setWordWrap(True)
        program_value = QLineEdit(str(program))
        program_value.setReadOnly(True)
        self.peer_input = QLineEdit(peer or '')
        self.feedback = QLabel()
        self.feedback.setWordWrap(True)
        buttons = QDialogButtonBox(QDialogButtonBox.StandardButton.Ok | QDialogButtonBox.StandardButton.Cancel)
        self.ok_button = buttons.button(QDialogButtonBox.StandardButton.Ok)
        self.cancel_button = buttons.button(QDialogButtonBox.StandardButton.Cancel)
        buttons.accepted.connect(self.accept)
        buttons.rejected.connect(self.reject)
        fields = QFormLayout()
        endpoint_value = QLabel(f'{host}:{port}')
        fields.addRow('本机监听', endpoint_value)
        fields.addRow('放行程序', program_value)
        fields.addRow('操作电脑的局域网 IPv4', self.peer_input)
        self.host_label = fields.labelForField(endpoint_value)
        self.program_label = fields.labelForField(program_value)
        self.peer_label = fields.labelForField(self.peer_input)
        layout = QVBoxLayout(self)
        layout.addWidget(self.explanation)
        layout.addLayout(fields)
        layout.addWidget(self.feedback)
        layout.addWidget(buttons)
        self.set_language(language)
        self.peer_input.setFocus()

    def set_language(self, language):
        self.language = language

        def text(source):
            return translate(language, FIREWALL_TEXT, source)

        self.setWindowTitle(text('允许台式机连接'))
        self.explanation.setText(text(_RULE_SCOPE))
        self.peer_input.setPlaceholderText(text('例如 192.168.1.42'))
        self.ok_button.setText(text('继续'))
        self.cancel_button.setText(text('取消'))
        self.host_label.setText(text('本机监听'))
        self.program_label.setText(text('放行程序'))
        self.peer_label.setText(text('操作电脑的局域网 IPv4'))
        if self.feedback.text():
            self.feedback.setText(text(_INVALID_PEER))
        self._fit_text()

    def _fit_text(self):
        # A language switch or validation error can add lines to a visible dialog.
        self.layout().activate()
        height = self.layout().totalHeightForWidth(self.width())
        if height > self.height():
            self.resize(self.width(), height)

    def accept(self):
        peer = private_ipv4(self.peer_input.text().strip())
        if not peer or peer == self.host:
            self.feedback.setText(translate(self.language, FIREWALL_TEXT, _INVALID_PEER))
            self._fit_text()
            return
        self.peer = peer
        super().accept()


@dataclass
class _FirewallOperation:
    process: QProcess
    endpoint: tuple[str, int]
    mode: str
    peer: str | None
    timed_out: bool = False


class FirewallControls(QWidget):
    def __init__(self, package_root, node, parent, process_factory=QProcess, *, language='zh-Hans'):
        super().__init__(parent)
        self.program = package_root / 'runtime' / 'node.exe'
        self.helper = self.program.with_name('SCAPI-Firewall.exe')
        self.uses_bundled_node = (os.name == 'nt' and os.path.isabs(node) and
                                  os.path.normcase(os.path.normpath(node)) ==
                                  os.path.normcase(os.path.normpath(self.program)))
        self.process_factory = process_factory
        self._endpoint = None
        self._operation = None
        self._dialog = None
        self._action = None
        self._last_peer = None
        self._timer = QTimer(self)
        self._timer.setSingleShot(True)
        self._timer.timeout.connect(self._timed_out)
        self.status = QLabel()
        self.status.setTextFormat(Qt.TextFormat.PlainText)
        self.status.setWordWrap(True)
        self._status_source = None
        self._status_values = {}
        self._button_source = '允许台式机连接…'
        self.button = QPushButton()
        self.button.setObjectName('allow_desktop_connection')
        self.button.clicked.connect(self._clicked)
        layout = QVBoxLayout(self)
        layout.setContentsMargins(0, 0, 0, 0)
        layout.addWidget(self.status)
        layout.addWidget(self.button, alignment=Qt.AlignmentFlag.AlignLeft)
        self.set_language(language)
        self.hide()

    def set_language(self, language):
        self.language = language
        self._render_text()
        if self._dialog is not None:
            self._dialog.set_language(language)

    def _render_text(self):
        if self._status_source is not None:
            self.status.setText(translate(self.language, FIREWALL_TEXT, self._status_source, **self._status_values))
        self.button.setText(translate(self.language, FIREWALL_TEXT, self._button_source))

    def set_listener(self, host, port):
        if os.name != 'nt':
            return
        address = private_ipv4(host)
        if not address or type(port) is not int or not 1024 <= port <= 65535:
            self.clear_listener()
            self._show_status('无法确认当前监听的局域网地址和端口。')
            return
        endpoint = (address, port)
        if self._endpoint == endpoint:
            return
        self.clear_listener()
        self._endpoint = endpoint
        self._check()

    def clear_listener(self):
        self._endpoint = None
        self._action = None
        self.hide()
        if self._dialog is not None:
            self._dialog.reject()
        if self._operation is not None:
            self._timer.stop()
            self._operation.process.kill()

    def _show_status(self, message, action=None, button_text=None, **values):
        self._action = action
        self._status_source = message
        self._status_values = values
        if button_text:
            self._button_source = button_text
        self._render_text()
        self.button.setVisible(action is not None)
        self._update_button()
        self.show()

    def _update_button(self):
        self.button.setEnabled(self._action is not None and self._operation is None and self._dialog is None)

    def _check(self):
        if not self.uses_bundled_node:
            self._show_status('当前使用外部 Node.js，随包防火墙工具不可用于此监听。')
            return
        self._show_status('正在检查 Windows 防火墙规则…')
        if self._operation is None:
            self._launch('check')

    def _clicked(self):
        if self._endpoint is None or self._dialog is not None or self._operation is not None:
            return
        if self._action == 'check':
            self._check()
        elif self._action == 'request':
            endpoint = self._endpoint
            dialog = PeerDialog(endpoint, self.program, self._last_peer, self.window(), language=self.language)
            self._dialog = dialog
            self._update_button()
            dialog.finished.connect(lambda _code: self._peer_chosen(dialog, endpoint))
            dialog.show()

    def _peer_chosen(self, dialog, endpoint):
        self._dialog = None
        self._update_button()
        dialog.deleteLater()
        if self._endpoint is endpoint and dialog.peer is not None:
            self._show_status('正在等待 Windows 管理员批准和规则设置…')
            self._launch('request', dialog.peer)

    def _launch(self, mode, peer=None):
        try:
            helper_available = self.helper.is_file()
        except OSError:
            helper_available = False
        if not helper_available:
            self._retry(mode, '找不到随 Host 安装的防火墙工具。')
            return
        host, port = self._endpoint
        process = self.process_factory(self)
        operation = _FirewallOperation(process, self._endpoint, mode, peer)
        self._operation = operation
        process.setStandardOutputFile(QProcess.nullDevice())
        process.setStandardErrorFile(QProcess.nullDevice())
        process.finished.connect(lambda code, status: self._finished(operation, code, status))
        process.errorOccurred.connect(lambda error: self._process_error(operation, error))
        arguments = [mode, host, str(port)]
        if peer is not None:
            arguments.append(peer)
        self._timer.start(CHECK_TIMEOUT_MS if mode == 'check' else REQUEST_TIMEOUT_MS)
        process.start(str(self.helper), arguments)

    def _process_error(self, operation, error):
        if error == QProcess.ProcessError.FailedToStart:
            self._finished(operation, None, QProcess.ExitStatus.CrashExit)

    def _timed_out(self):
        if self._operation is not None:
            self._operation.timed_out = True
            self._show_status('防火墙工具等待超时。可指定台式机后重新检查规则。',
                              'request', '允许台式机连接…')
            self._operation.process.kill()

    def _finished(self, operation, code, status):
        if self._operation is not operation:
            return
        self._operation = None
        self._timer.stop()
        operation.process.deleteLater()
        if self._endpoint is not operation.endpoint:
            if self._endpoint is not None:
                self._check()
            return
        mode = operation.mode
        if operation.timed_out:
            self._update_button()
        elif code is None:
            self._retry(mode, '无法启动防火墙工具。')
        elif status != QProcess.ExitStatus.NormalExit:
            self._retry(mode, '防火墙工具异常退出。')
        elif code == 0:
            if mode == 'request':
                self._last_peer = operation.peer
                self._show_status('已确认当前监听有允许 {peer} 的防火墙规则。', 'request', '允许指定台式机…',
                                  peer=operation.peer)
            else:
                self._show_status('已检测到此监听的局域网防火墙规则。', 'request', '允许指定台式机…')
        elif code == 10 and mode == 'check':
            self._show_status('未检测到此监听的局域网防火墙规则。', 'request', '允许台式机连接…')
        elif code == 11:
            self._retry(mode, '已取消防火墙设置。')
        elif code == 12:
            self._retry(mode, '当前地址、端口、网络类型或已有规则与设置条件不符。')
        elif code == 13 and mode == 'check':
            self._show_status('无法读取 Windows 防火墙规则。可指定台式机并在管理员权限下检查或设置规则。',
                              'request', '允许台式机连接…')
        else:
            self._retry(mode, '未能确认防火墙规则。')

    def _retry(self, mode, message):
        text = '重试防火墙检查' if mode == 'check' else '允许台式机连接…'
        self._show_status(message, mode, text)
