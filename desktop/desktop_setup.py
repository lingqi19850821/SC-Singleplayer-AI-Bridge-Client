"""Local first-run pairing. Only public identity files are exchanged."""
from __future__ import annotations

import ipaddress
import json
import os
from pathlib import Path

from PySide6.QtCore import QObject, QProcess, QTimer, Signal
from PySide6.QtWidgets import (
    QDialog, QFileDialog, QFormLayout, QHBoxLayout, QLineEdit, QSpinBox, QVBoxLayout,
)
from desktop_widgets import QLabel, QPushButton
from ui_text import translate


def default_identity_dir() -> Path:
    base = os.environ.get("LOCALAPPDATA")
    if not base:
        raise ValueError("无法找到此 Windows 用户的本地应用目录。请正常登录 Windows 后重试。")
    return (Path(base) / "SCAPI" / "desktop-identity").resolve()


def desktop_identity_directory() -> Path:
    return default_identity_dir()


def valid_private_host(value: str) -> bool:
    try:
        address = ipaddress.IPv4Address(value)
    except ipaddress.AddressValueError:
        return False
    return any(address in ipaddress.IPv4Network(network) for network in
               ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))


class IdentityRunner(QObject):
    """Fixed local helper, bounded output/time, no shell or interactive console."""
    completed = Signal(str, dict)
    failed = Signal(str)
    OPERATIONS = {"prepare", "status", "import_peer", "export_public", "save_config"}
    ERROR_MESSAGES = {
        "private_ipv4_required": "请输入笔记本的局域网 IPv4 地址，例如 192.168.1.20。",
        "invalid_port": "端口须为 1024 到 65535 之间的整数。",
        "private_material_forbidden": "所选文件含私钥，请改选笔记本导出的公有身份文件。",
        "single_public_pem_required": "请选择笔记本导出的公有身份文件（.pem）。",
        "invalid_public_certificate": "身份文件无法读取，请重新导出并传送。",
        "certificate_expired_or_not_yet_valid": "身份文件已过期或尚未生效。请检查两台电脑的日期和时间。",
        "peer_must_be_other_device": "这是此台式机自己的身份文件，请选择笔记本的文件。",
        "peer_trust_already_exists": "此台式机已配对另一份笔记本身份。请保留原文件并联系维护者处理。",
        "partial_identity_requires_manual_recovery": "本机身份文件不完整。请保留现有文件并联系维护者处理。",
        "identity_directory_must_be_empty": "身份目录已有其他文件。请保留现有文件并联系维护者处理。",
        "identity_owner_acl_invalid": "本机身份文件的 Windows 访问权限不符合要求，请联系维护者处理。",
        "identity_creation_failed": "Windows 未能完成本机身份准备。请检查系统日期及当前用户权限后重试。",
        "invalid_private_identity": "本机身份文件无法读取。请保留现有文件并联系维护者处理。",
        "identity_public_private_mismatch": "本机身份文件不匹配。请保留现有文件并联系维护者处理。",
        "pairing_required": "请先完成此台式机身份准备和笔记本身份文件导入。",
        "local_identity_required": "请先生成此台式机的身份。",
        "certificate_name_mismatch": "所选文件不是 SCAPI Beta 的设备身份，请选择笔记本导出的文件。",
        "public_certificate_extension_required": "请选择 .pem 格式的公有身份文件。",
        "EEXIST": "目标文件已存在。请另选名称保存，避免覆盖原身份文件。",
        "ENOENT": "找不到所选文件。请确认文件仍在原位置后重试。",
        "EACCES": "无法访问所选文件或目录。请换到当前 Windows 用户可以访问的位置。",
    }

    def __init__(self, node: Path, script: Path, directory: Path, parent=None):
        super().__init__(parent)
        self.node, self.script, self.directory = map(Path, (node, script, directory))
        self.process = None
        self.timer = QTimer(self)
        self.timer.setSingleShot(True)
        self.timer.timeout.connect(lambda: self._fail("操作超时，已停止本地准备程序。请重试。"))

    @property
    def busy(self):
        return self.process is not None

    def request(self, operation: str, **fields):
        if self.busy:
            raise ValueError("请等待当前操作完成。")
        allowed = {"import_peer": {"path"}, "export_public": {"path"},
                   "save_config": {"host", "port"}}
        if operation not in self.OPERATIONS or set(fields) - allowed.get(operation, set()):
            raise ValueError("不支持的连接设置操作。")
        if not self.directory.is_absolute():
            raise ValueError("本地身份目录无效。")
        request = {"op": operation, "directory": str(self.directory), **fields}
        self.operation = operation
        self.output, self.errors = bytearray(), bytearray()
        self.process = process = QProcess(self)
        process.setProgram(str(self.node))
        process.setArguments([str(self.script)])
        process.setWorkingDirectory(str(self.script.parent))
        process.readyReadStandardOutput.connect(lambda: self._read(process, False))
        process.readyReadStandardError.connect(lambda: self._read(process, True))
        process.errorOccurred.connect(lambda error: self._fail("无法启动本地准备程序。请重新完整解压 SCAPI Beta。")
                                     if process is self.process and error == QProcess.ProcessError.FailedToStart else None)
        process.finished.connect(lambda code, status: self._finished(process, code, status))
        payload = json.dumps(request, ensure_ascii=False).encode("utf-8")

        def started():
            if process is self.process:
                process.write(payload)
                process.closeWriteChannel()
        process.started.connect(started)
        self.timer.start(120000 if operation == "prepare" else 30000)
        process.start()

    def _read(self, process, stderr):
        if process is not self.process:
            return
        chunk = bytes(process.readAllStandardError() if stderr else process.readAllStandardOutput())
        destination = self.errors if stderr else self.output
        if len(destination) + len(chunk) > (16384 if stderr else 65536):
            self._fail("本地准备程序返回的数据过大，操作已停止。")
            return
        destination.extend(chunk)

    def _finished(self, process, code, status):
        if process is not self.process:
            return
        self._read(process, False)
        self._read(process, True)
        if process is not self.process:
            return
        try:
            value = json.loads(self.output.decode("utf-8"))
            if not isinstance(value, dict):
                raise ValueError()
            if value.get("ok") is not True:
                error = value.get("error", {})
                message = error.get("message") if isinstance(error, dict) else None
                code = error.get("code") if isinstance(error, dict) else None
                message = self.ERROR_MESSAGES.get(code, message)
                if message == code:
                    message = f"连接设置未完成（{code}）。请检查身份文件后重试。"
                raise RuntimeError(message if isinstance(message, str) and message else "操作未完成，请检查选择的身份文件后重试。")
            if code or status != QProcess.ExitStatus.NormalExit or not isinstance(value.get("result"), dict):
                raise ValueError()
        except (ValueError, UnicodeError):
            self._fail("本地准备程序未正常完成。请重新完整解压 SCAPI Beta 后重试。")
            return
        except RuntimeError as error:
            self._fail(str(error))
            return
        operation = self.operation
        self._cleanup()
        self.completed.emit(operation, value["result"])

    def _cleanup(self):
        self.timer.stop()
        process, self.process = self.process, None
        if process:
            if process.state() != QProcess.ProcessState.NotRunning:
                # Keep the QProcess alive until Windows confirms its exit.
                process.finished.connect(process.deleteLater)
                process.started.connect(process.kill)
                process.kill()
            else:
                process.deleteLater()

    def _fail(self, message):
        self._cleanup()
        self.failed.emit(message)

    def cancel(self):
        self._cleanup()


class DesktopSetupDialog(QDialog):
    def __init__(self, runner: IdentityRunner, initial_status=None, parent=None):
        super().__init__(parent)
        self.runner = runner
        self.state = dict(initial_status or {})
        self.connection_config_path = ""
        self.setWindowTitle(translate("SCAPI Beta · 连接设置"))
        self.resize(580, 410)
        layout = QVBoxLayout(self)
        introduction = QLabel("首次使用，请按顺序将此台式机与笔记本配对。\n只传身份文件，不传私钥。")
        introduction.setWordWrap(True)
        layout.addWidget(introduction)
        self.prepare_button = QPushButton("1  生成此台式机的身份")
        self.export_button = QPushButton("2  导出身份文件，交给笔记本")
        self.import_button = QPushButton("3  导入笔记本的身份文件")
        for button in (self.prepare_button, self.export_button, self.import_button):
            layout.addWidget(button)
        self.prepare_button.clicked.connect(lambda: self.perform("prepare"))
        self.export_button.clicked.connect(self.export_identity)
        self.import_button.clicked.connect(self.import_identity)
        form = QFormLayout()
        self.host = QLineEdit(str(self.state.get("host", "")))
        self.host.setMaxLength(15)
        self.host.setPlaceholderText(translate("例如 192.168.1.20"))
        self.port = QSpinBox()
        self.port.setRange(1024, 65535)
        self.port.setValue(self.state.get("port", 47631))
        form.addRow(translate("4  笔记本的局域网 IPv4 地址"), self.host)
        form.addRow(translate("端口"), self.port)
        layout.addLayout(form)
        self.message = QLabel()
        self.message.setWordWrap(True)
        if self.state.get("config_error"):
            self.message.setText("原连接设置已失效，请核对身份文件和笔记本地址后重新保存。")
        layout.addWidget(self.message)
        row = QHBoxLayout()
        self.cancel_button = QPushButton("取消")
        self.save_button = QPushButton("保存连接设置")
        row.addWidget(self.cancel_button)
        row.addStretch()
        row.addWidget(self.save_button)
        layout.addLayout(row)
        self.cancel_button.clicked.connect(self.reject)
        self.save_button.clicked.connect(self.save)
        self.host.textChanged.connect(self.refresh)
        runner.completed.connect(self.completed)
        runner.failed.connect(self.failed)
        self.refresh()

    def refresh(self, *_):
        busy = self.runner.busy
        identity = self.state.get("identity_ready") is True
        peer = self.state.get("peer_ready") is True
        self.prepare_button.setEnabled(not busy and not identity)
        self.prepare_button.setText("1  此台式机的身份已就绪" if identity else "1  生成此台式机的身份")
        self.export_button.setEnabled(not busy and identity)
        self.import_button.setEnabled(not busy and identity and not peer)
        self.import_button.setText("3  笔记本身份文件已导入" if peer else "3  导入笔记本的身份文件")
        self.host.setEnabled(not busy)
        self.port.setEnabled(not busy)
        self.save_button.setEnabled(not busy and identity and peer and valid_private_host(self.host.text().strip()))
        # Cancelling certificate generation mid-write could leave a partial identity.
        self.cancel_button.setEnabled(not busy)

    def perform(self, operation, **fields):
        try:
            self.runner.request(operation, **fields)
        except (ValueError, OSError) as error:
            self.failed(str(error))
            return
        self.message.setText("正在本机准备，请稍候…")
        self.refresh()

    def completed(self, operation, result):
        self.state.update(result)
        if operation == "save_config":
            path = result.get("connection_config_path", "")
            if not isinstance(path, str) or not Path(path).is_absolute():
                self.failed("连接设置没有保存成功，请重试。")
                return
            self.connection_config_path = path
            self.accept()
            return
        self.message.setText({"prepare": "此台式机身份已准备好。请导出身份文件并交给笔记本。",
                              "export_public": "身份文件已导出。请在笔记本导入，然后取得笔记本的身份文件。",
                              "import_peer": "笔记本身份文件已导入。填写其局域网地址后保存。"}.get(operation, ""))
        self.refresh()

    def failed(self, message):
        self.message.setText(str(message)[:2000])
        self.refresh()

    def export_identity(self):
        path, _ = QFileDialog.getSaveFileName(self, translate("导出台式机身份文件"),
                                              translate("SCAPI-台式机身份.pem"), translate("身份文件 (*.pem)"))
        if path:
            self.perform("export_public", path=str(Path(path).resolve()))

    def import_identity(self):
        path, _ = QFileDialog.getOpenFileName(self, translate("选择笔记本身份文件"), "", translate("身份文件 (*.pem)"))
        if path:
            self.perform("import_peer", path=str(Path(path).resolve()))

    def save(self):
        if not valid_private_host(self.host.text().strip()):
            self.failed("请输入笔记本的局域网 IPv4 地址，例如 192.168.1.20。")
            return
        self.perform("save_config", host=self.host.text().strip(), port=self.port.value())

    def reject(self):
        if not self.runner.busy:
            super().reject()

    def closeEvent(self, event):
        if self.runner.busy:
            event.ignore()
        else:
            super().closeEvent(event)
