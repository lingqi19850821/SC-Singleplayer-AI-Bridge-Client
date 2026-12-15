"""Game computer host window and graceful shutdown entry point."""
import argparse
from collections import deque
import ctypes
import json
import os
from pathlib import Path
import shutil
import sys

from host_language import LANGUAGES, load_language, save_language, system_language, translate
from host_text import HOST_TEXT


def show_startup_error(message, **values):
    """Keep startup failures visible even with pythonw or a missing Qt install."""
    try:
        from host_settings import settings_directory
        language = load_language(settings_directory() / 'host-ui.json')
    except (ImportError, OSError, RuntimeError):
        language = system_language()
    title = translate(language, HOST_TEXT, 'SCAPI 游戏电脑宿主启动失败')
    message = translate(language, HOST_TEXT, message, **values)
    try:
        from PySide6.QtWidgets import QApplication, QMessageBox
        application = QApplication.instance() or QApplication(sys.argv[:1])
        QMessageBox.critical(None, title, str(message))
        # Keep the QApplication alive through the modal dialog above.
        del application
    except Exception:
        if os.name == 'nt':
            ctypes.windll.user32.MessageBoxW(None, str(message), title, 0x10)
        else:
            print(f'{title}: {message}', file=sys.stderr)


try:
    from PySide6.QtCore import QProcess, QProcessEnvironment, QTimer
    from PySide6.QtGui import QFont
    from PySide6.QtWidgets import (QApplication, QComboBox, QDialog, QFileDialog, QFormLayout, QHBoxLayout,
                                   QLabel, QLineEdit, QMainWindow, QPlainTextEdit, QPushButton,
                                   QVBoxLayout, QWidget)
    from host_firewall_ui import FirewallControls
    from host_pairing import HostPairingDialog, IdentityRunner
    from host_settings import read_paths, save_paths, settings_directory, version_matches
except Exception as error:
    if __name__ == '__main__':
        show_startup_error('无法导入 PySide6：{error}', error=error)
        raise SystemExit(2)
    raise


PACKAGE_ROOT = (Path(sys._MEIPASS) if getattr(sys, 'frozen', False)
                else Path(__file__).resolve().parents[1])
HOST_ENTRY = PACKAGE_ROOT / 'host' / 'host.mjs'
PAIRING_ENTRY = PACKAGE_ROOT / 'shared' / 'desktop_identity.mjs'

SERVICE_STATES = {
    'listening': '等待台式机连接', 'connected': '已连接', 'ready': '已连接',
    'cleanup': '收尾中', 'blocked': '失败', 'stopped': '未启动',
}

BLOCKED_REASONS = {
    'address_in_use': '端口已被占用，可能已有宿主运行；请检查后重试。',
    'EADDRINUSE': '端口已被占用，可能已有宿主运行；请检查后重试。',
    'node_missing': '找不到 Node.js，请检查本机安装或指定 --node。',
    'config_missing': '宿主配置文件不存在，请检查配置路径。',
    'host_start_failed': '后台启动失败，请检查本机配置。',
    'listener_unavailable': '监听服务不可用，请检查网络和端口。',
    'cleanup_unconfirmed': '后台收尾未确认，请检查后台状态。',
    'cleanup_timeout': '后台收尾超时，请检查后台状态。',
    'game_paths_unavailable': '无法读取游戏与公开 API 路径设置，请重新选择。',
    'api_root_invalid': '公开 API 路径无效，请选择包含 scapi 与 tools 的公开 API 根文件夹。',
    'game_executable_invalid': '找不到所选的 StarCraft.exe，请重新选择。',
    'absolute_game_settings_required': '请选择 StarCraft.exe 和公开 API 根文件夹。',
    'game_state_must_be_outside_api': '游戏资料目录不能位于公开 API 根文件夹中。',
}


def default_node():
    preferred = PACKAGE_ROOT / 'runtime' / 'node.exe'
    return str(preferred) if preferred.is_file() else (shutil.which('node') or 'node')


def default_config():
    return str(settings_directory() / 'host-identity' / 'host.json')


class HostWindow(QMainWindow):
    def __init__(self, node=None, host_config=None, autostart=True, process_factory=QProcess,
                 shutdown_timeout_ms=15000, force_kill_timeout_ms=250, paths_config=None):
        super().__init__()
        self.language_config = settings_directory() / 'host-ui.json'
        self.language = load_language(self.language_config)
        self.node = node or default_node()
        self.host_config = str(Path(host_config or default_config()).absolute())
        self.paths_config = Path(paths_config or settings_directory() / 'host-paths.json').absolute()
        api, exe = read_paths(self.paths_config)
        self.process_factory = process_factory
        self.process = None
        self.buffer = b''
        self.closing = False
        self.stopping = False
        self.failed = False
        self.shutdown_timeout_ms = shutdown_timeout_ms
        self.force_kill_timeout_ms = max(0, int(force_kill_timeout_ms))
        self.force_killing = False
        self.last_launch_env = {}
        self.resize(660, 456)
        self.language_label = QLabel()
        self.ui_language = QComboBox()
        self.ui_language.setObjectName('host_language')
        for code, name in LANGUAGES.items():
            self.ui_language.addItem(name, code)
        self.ui_language.setCurrentIndex(self.ui_language.findData(self.language))
        self.language_label.setBuddy(self.ui_language)
        self.language_warning = QLabel()
        self.language_warning.setWordWrap(True)
        self.language_warning.hide()
        self.api_label = QLabel()
        self.game_path = QLineEdit(exe)
        self.api_path = QLineEdit(api)
        self.game_path.setReadOnly(True)
        self.api_path.setReadOnly(True)
        self.game_pick = QPushButton()
        self.api_pick = QPushButton()
        self.version_label = QLabel()
        self.version_label.setObjectName('version_notice')
        self.game_pick.clicked.connect(self.pick_game)
        self.api_pick.clicked.connect(self.pick_api)
        self.pair_button = QPushButton()
        self.pair_button.clicked.connect(self.pair_devices)
        self.status = QLabel()
        self.detail = QLabel()
        self._service_state = 'stopped'
        self._detail = ('启动后台后等待台式机连接。', {})
        self.detail.setWordWrap(True)
        self.firewall = FirewallControls(PACKAGE_ROOT, self.node, self, language=self.language)
        self.start_button = QPushButton()
        self.stop_button = QPushButton()
        self.close_button = QPushButton()
        self.log = QPlainTextEdit()
        self.log.setReadOnly(True)
        self.log.document().setMaximumBlockCount(200)
        self._log_rows = deque(maxlen=self.log.document().maximumBlockCount())
        paths = QFormLayout()
        paths.addRow(self.language_label, self.ui_language)
        paths.addRow(self.language_warning)
        for label, field, pick in [('StarCraft.exe', self.game_path, self.game_pick),
                                   (self.api_label, self.api_path, self.api_pick)]:
            row = QHBoxLayout()
            row.addWidget(field, 1)
            row.addWidget(pick)
            paths.addRow(label, row)
            if field is self.game_path:
                paths.addRow('', self.version_label)
        panel = QWidget()
        layout = QVBoxLayout(panel)
        layout.addLayout(paths)
        for widget in (self.pair_button, self.status, self.detail, self.firewall, self.start_button,
                       self.stop_button, self.close_button, self.log):
            layout.addWidget(widget)
        self.setCentralWidget(panel)
        self.start_button.clicked.connect(self.start_host)
        self.stop_button.clicked.connect(self.stop_host)
        self.close_button.clicked.connect(self.close)
        self.timer = QTimer(self)
        self.timer.setSingleShot(True)
        self.timer.timeout.connect(self.shutdown_timed_out)
        self.refresh_version()
        self._render_language()
        self.ui_language.currentIndexChanged.connect(self._change_language)
        self.update_buttons()
        if autostart and api and exe and Path(self.host_config).is_file():
            QTimer.singleShot(0, self.start_host)

    def _text(self, source, **values):
        return translate(self.language, HOST_TEXT, source, **values)

    def _change_language(self, index):
        language = self.ui_language.itemData(index)
        if language not in LANGUAGES or language == self.language:
            return
        self.language = language
        self._render_language()
        try:
            save_language(self.language_config, language)
        except OSError:
            self.language_warning.setText(self._text('无法保存语言设置。当前窗口仍会使用所选语言。'))
            self.language_warning.show()
        else:
            self.language_warning.hide()

    def _render_language(self):
        # Only redraw text. Switching language must never trigger a probe or a new connection.
        self.setWindowTitle(self._text('SCAPI 游戏电脑宿主') + ' Beta')
        self.language_label.setText(self._text('界面语言'))
        self.api_label.setText(self._text('公开 API 根文件夹'))
        self.game_pick.setText(self._text('选择文件…'))
        self.api_pick.setText(self._text('选择文件夹…'))
        self.pair_button.setText(self._text('双机配对…'))
        self.start_button.setText(self._text('启动后台'))
        self.stop_button.setText(self._text('停止后台'))
        self.close_button.setText(self._text('关闭窗口'))
        self.firewall.set_language(self.language)
        self.version_label.setText(self._text(self._version_notice))
        self.status.setText(self._state_label(self._service_state))
        source, values = self._detail
        self.detail.setText(self._text(source, **values))
        if self._log_rows:
            bar = self.log.verticalScrollBar()
            position = bar.value() if bar.value() < bar.maximum() else None
            self.log.setPlainText('\n'.join(self._render_log(*row) for row in self._log_rows))
            bar.setValue(bar.maximum() if position is None else position)

    def _state_label(self, state):
        return self._text('启动中' if state == 'starting' else SERVICE_STATES[state])

    def _set_status(self, state):
        self._service_state = state
        self.status.setText(self._state_label(state))

    def _set_detail(self, source, **values):
        self._detail = (source, values)
        self.detail.setText(self._text(source, **values))

    def _render_log(self, message, state, raw):
        if raw:
            return message
        if state:
            return self._text('后台状态：{status}', status=self._state_label(state))
        return self._text(message)

    def _append_log(self, message='', *, state=None, raw=False):
        # Keep raw stderr distinct even if its contents happen to match an interface string.
        self._log_rows.append((message, state, raw))
        self.log.appendPlainText(self._render_log(message, state, raw))

    def update_buttons(self):
        running = self.process is not None
        self.start_button.setEnabled(not running and not self.closing)
        self.stop_button.setEnabled(running and not self.stopping)
        for button in (self.game_pick, self.api_pick, self.pair_button):
            button.setEnabled(not running and not self.closing)

    def refresh_version(self):
        self._version_notice = ('与已知 1.05 程序特征匹配' if version_matches(self.game_path.text())
                                else '无法自动确认版本')
        self.version_label.setText(self._text(self._version_notice))

    def pick_game(self):
        value, _ = QFileDialog.getOpenFileName(
            self, self._text('选择 StarCraft.exe'), self.game_path.text(), self._text('可执行文件 (*.exe)'))
        if value and Path(value).name.casefold() != 'starcraft.exe':
            self._set_detail('请选择名为 StarCraft.exe 的游戏程序。')
        elif value:
            self.game_path.setText(value)
            self.refresh_version()
            self.persist_paths()

    def pick_api(self):
        value = QFileDialog.getExistingDirectory(self, self._text('选择公开 API 根文件夹'), self.api_path.text())
        if value:
            self.api_path.setText(value)
            self.persist_paths()

    def persist_paths(self):
        try:
            save_paths(self.paths_config, self.api_path.text(), self.game_path.text())
            return True
        except OSError:
            self._set_status('blocked')
            self._set_detail('保存路径设置失败，请检查本地用户目录的访问权限。')
            return False

    def pair_devices(self):
        directory = Path(self.host_config).parent
        runner = IdentityRunner(Path(self.node), PAIRING_ENTRY, directory, self, language=self.language)
        try:
            dialog = HostPairingDialog(runner, parent=self, language=self.language)
            if dialog.exec() == QDialog.DialogCode.Accepted:
                self.host_config = dialog.connection_config_path
                self._set_detail('双机配对已保存。')
        finally:
            runner.cancel()
            runner.deleteLater()

    @staticmethod
    def console_python():
        executable = Path(sys.executable)
        if executable.name.lower() == 'pythonw.exe':
            sibling = executable.with_name('python.exe')
            if sibling.is_file():
                return str(sibling)
        return sys.executable

    @staticmethod
    def preferred_python():
        candidates = [os.environ.get('SCAPI_PYTHON'), PACKAGE_ROOT / 'runtime' / 'python' / 'python.exe',
                      PACKAGE_ROOT / '.venv' / 'Scripts' / 'python.exe']
        if not getattr(sys, 'frozen', False):
            candidates.append(HostWindow.console_python())
        else:
            candidates.append(shutil.which('python.exe'))
        for value in filter(None, candidates):
            path = Path(value)
            if path.is_absolute() and path.is_file() and path.name.lower() != 'pythonw.exe':
                return str(path)
        return None

    def build_host_environment(self):
        """Return the overrides recorded for the next managed host launch."""
        python = self.preferred_python()
        self.last_launch_env = {'SCAPI_PYTHON': python} if python else {}
        return dict(self.last_launch_env)

    def process_environment(self):
        environment = QProcessEnvironment.systemEnvironment()
        for key, value in self.last_launch_env.items():
            environment.insert(key, value)
        return environment

    def start_host(self):
        if self.process is not None or self.closing:
            return
        if not self.game_path.text() or not self.api_path.text():
            self._set_detail('请先选择 StarCraft.exe 和公开 API 根文件夹。')
            return
        if not self.persist_paths():
            return
        if not Path(self.host_config).is_file():
            self._set_status('blocked')
            self._set_detail('请先在「双机配对」中完成身份交换并保存连接设置。')
            return
        if not self.build_host_environment():
            self._set_status('blocked')
            self._set_detail('未找到用于后台游戏会话的 Python 解释器。')
            return
        self.buffer = b''
        self.stopping = self.failed = self.force_killing = False
        self.firewall.clear_listener()
        process = self.process_factory(self)
        self.process = process
        process.readyReadStandardOutput.connect(self.read_output)
        process.readyReadStandardError.connect(self.read_error)
        process.errorOccurred.connect(self.process_error)
        process.finished.connect(self.process_finished)
        if hasattr(process, 'setProcessEnvironment'):
            process.setProcessEnvironment(self.process_environment())
        self._set_status('starting')
        self._set_detail('正在启动宿主后台。')
        self._append_log('正在启动宿主后台。')
        self.update_buttons()
        process.start(self.node, [str(HOST_ENTRY),
                                  '--managed', '--config', self.host_config, '--paths', str(self.paths_config)])

    def read_output(self):
        if self.process is None:
            return
        self.buffer += bytes(self.process.readAllStandardOutput())
        # Process every complete newline-terminated line before applying the cap
        # to the remaining partial line. A large burst must not discard an
        # earlier host_state=blocked receipt.
        lines = self.buffer.split(b'\n')
        self.buffer = lines.pop()
        for line in lines:
            self._process_output_line(line)
        if len(self.buffer) > 65536:
            self.buffer = b''

    def _process_output_line(self, line):
        try:
            event = json.loads(line)
        except (ValueError, UnicodeDecodeError):
            return
        if not isinstance(event, dict) or event.get('event') != 'host_state':
            return
        state = event.get('state')
        if not isinstance(state, str):
            return
        if self.stopping and state not in ('cleanup', 'blocked', 'stopped'):
            return
        if state in SERVICE_STATES:
            self._append_log(state=state)
            self._set_status(state)
            if state == 'listening':
                address, port = event.get('host'), event.get('port')
                if isinstance(address, str) and type(port) is int:
                    self._set_detail('等待操作电脑连接 {address}:{port}。', address=address, port=port)
                else:
                    self._set_detail('等待操作电脑连接。')
                if self.process is not None:
                    self.firewall.set_listener(address, port)
            elif state in ('connected', 'ready'):
                self._set_detail('台式机已连接。')
            elif state == 'cleanup':
                self._set_detail('等待后台完成安全收尾。')
                self.firewall.clear_listener()
            elif state == 'blocked':
                self.failed = True
                reason = event.get('reason')
                key = reason if isinstance(reason, str) else ''
                self._set_detail(BLOCKED_REASONS.get(key, '后台无法完成操作，请检查本机配置。'))
                self.firewall.clear_listener()
            elif state == 'stopped':
                self.firewall.clear_listener()

    def read_error(self):
        if self.process is not None:
            # The managed host emits bounded diagnostic metadata, not identity data.
            data = bytes(self.process.readAllStandardError())[:65536]
            for line in data.decode('utf-8', errors='replace').splitlines()[:200]:
                self._append_log(line[:1000], raw=True)

    def stop_host(self):
        if self.process is None or self.stopping:
            return
        self.stopping = True
        self.firewall.clear_listener()
        self.force_killing = False
        self._set_status('cleanup')
        self._set_detail('等待后台完成安全收尾。')
        self.update_buttons()
        self.process.write(b'{"op":"shutdown"}\n')
        self.timer.start(self.shutdown_timeout_ms)

    def shutdown_timed_out(self):
        if self.process is None:
            self.timer.stop()
            return
        if not self.force_killing:
            self.force_killing = True
            self._set_detail('后台收尾超时，正在强制结束进程。')
            self._append_log('后台收尾超时，正在强制结束进程。')
            try:
                self.process.kill()
            except Exception:
                self._append_log('无法发送强制结束请求，等待后台退出。')
            if self.process is not None:
                self.timer.start(self.force_kill_timeout_ms)
            return
        self.force_close()

    def force_close(self):
        self.timer.stop()
        self.firewall.clear_listener()
        process = self.process
        self.process = None
        if process is not None:
            try:
                process.kill()
            except Exception:
                pass
            process.deleteLater()
        self.stopping = self.force_killing = False
        self.closing = False
        self.failed = True
        self._set_status('blocked')
        self._set_detail('后台进程未响应强制结束，已关闭窗口。')
        self._append_log('后台进程未响应强制结束，已关闭窗口。')
        self.update_buttons()
        self.close()

    def process_error(self, error):
        if error == QProcess.ProcessError.FailedToStart:
            self.firewall.clear_listener()
            self.failed = True
            self._set_status('blocked')
            self._set_detail('无法启动 Node.js；请检查安装或指定 --node。')
            self._append_log('无法启动 Node.js。')
            self.timer.stop()
            self.process.deleteLater()
            self.process = None
            self.stopping = self.force_killing = False
            self.closing = False
            self.update_buttons()

    def process_finished(self, exit_code, exit_status):
        self.timer.stop()
        self.firewall.clear_listener()
        forced = self.force_killing
        expected = self.stopping and exit_code == 0 and exit_status == QProcess.ExitStatus.NormalExit
        process = self.process
        self.process = None
        if process is not None:
            process.deleteLater()
        self.stopping = self.force_killing = False
        if not expected:
            self.failed = True
        if self.failed:
            already_blocked = self._service_state == 'blocked'
            self._set_status('blocked')
            if not already_blocked:
                self._set_detail('后台已退出；请检查本机配置及是否已有宿主占用端口，然后重试。')
            self._append_log('后台已退出，可检查后重试。')
            # A graceful close must not dismiss an unreported blocked state.
            # Once a forced child has actually exited, closing is safe.
            if not forced:
                self.closing = False
        else:
            self._set_status('stopped')
            self._set_detail('后台已停止。')
        self.update_buttons()
        if self.closing:
            self.closing = False
            self.close()

    def closeEvent(self, event):
        if self.process is not None:
            self.closing = True
            self.stop_host()
            event.ignore()
        else:
            self.firewall.clear_listener()
            event.accept()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--node', default=None)
    parser.add_argument('--host-config', default=None)
    parser.add_argument('--no-autostart', action='store_true')
    parser.add_argument('--paths', default=None)
    parser.add_argument('--smoke-test', metavar='JSON', type=Path)
    args = parser.parse_args()
    if args.smoke_test:
        os.environ['QT_QPA_PLATFORM'] = 'offscreen'
    app = QApplication(sys.argv[:1])
    app.setFont(QFont('Microsoft YaHei', 10))
    if args.smoke_test:
        checks = smoke_test(app)
        args.smoke_test.write_text(json.dumps(checks, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        return 0 if all(checks.values()) else 1
    window = HostWindow(args.node, args.host_config, not args.no_autostart, paths_config=args.paths)
    window.show()
    return app.exec()


def smoke_test(app):
    from tempfile import TemporaryDirectory

    with TemporaryDirectory(prefix='scapi-host-smoke-') as directory:
        window = HostWindow(autostart=False, host_config=Path(directory) / 'host.json',
                            paths_config=Path(directory) / 'host-paths.json')
        window.show()
        app.processEvents()
        checks = {
            'host_entry': HOST_ENTRY.is_file(),
            'pairing_entry': PAIRING_ENTRY.is_file(),
            'native_worker': (PACKAGE_ROOT / 'host' / 'player_session_native.py').is_file(),
            'native_cu_service': (PACKAGE_ROOT / 'host' / 'starcraft_cu_mcp.py').is_file(),
            'node_runtime': Path(window.node).is_file(),
            'console_python': window.preferred_python() is not None,
            'game_path_control': window.game_pick.isVisible() and window.game_path.isReadOnly(),
            'api_root_control': window.api_pick.isVisible() and window.api_path.isReadOnly(),
            'version_notice': window.version_label.isVisible(),
            'pairing_control': window.pair_button.isVisible(),
            'firewall_control_idle': (window.firewall.button.objectName() == 'allow_desktop_connection'
                                      and window.firewall.isHidden()),
            'firewall_helper': (not getattr(sys, 'frozen', False) or
                                (window.firewall.uses_bundled_node and window.firewall.helper.is_file())),
            'host_idle': window.process is None,
        }
        window.close()
        return checks


if __name__ == '__main__':
    sys.exit(main())
