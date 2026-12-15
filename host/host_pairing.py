"""Local first-run pairing. Only public identity files are exchanged."""
from __future__ import annotations

from functools import partial
import ipaddress
import json
from pathlib import Path

from PySide6.QtCore import QObject, QProcess, QTimer, Signal
from PySide6.QtWidgets import (
    QDialog, QFileDialog, QFormLayout, QHBoxLayout, QLabel, QLineEdit,
    QPushButton, QSpinBox, QVBoxLayout,
)

from host_language import translate


PAIRING_TEXT = {
    "请输入此游戏电脑的局域网 IPv4 地址，例如 192.168.1.20。": (
        "Enter the Host’s IPv4 address on your local network, for example 192.168.1.20.",
        "請輸入此遊戲電腦的區域網路 IPv4 位址，例如 192.168.1.20。",
    ),
    "端口须为 1024 到 65535 之间的整数。": (
        "Enter a whole number from 1024 to 65535 for the port.",
        "連接埠須為 1024 到 65535 之間的整數。",
    ),
    "所选文件含私钥，请改选操作电脑导出的公有身份文件。": (
        "This file contains a private key. Select the public identity file exported by Desktop.",
        "所選檔案含有私密金鑰，請改選操作電腦匯出的公開身分檔案。",
    ),
    "请选择操作电脑导出的公有身份文件（.pem）。": (
        "Select the public identity file (.pem) exported by Desktop.",
        "請選擇操作電腦匯出的公開身分檔案（.pem）。",
    ),
    "身份文件无法读取，请重新导出并传送。": (
        "Unable to read the identity file. Export it again and transfer the new copy.",
        "無法讀取身分檔案，請重新匯出並傳送。",
    ),
    "身份文件已过期或尚未生效。请检查两台电脑的日期和时间。": (
        "The identity file has expired or is not yet valid. Check the date and time on both computers.",
        "身分檔案已過期或尚未生效。請檢查兩台電腦的日期和時間。",
    ),
    "这是此游戏电脑自己的身份文件，请选择操作电脑的文件。": (
        "This is the Host’s own identity file. Select the file exported by Desktop.",
        "這是此遊戲電腦自己的身分檔案，請選擇操作電腦的檔案。",
    ),
    "此游戏电脑已配对另一份操作电脑身份。请保留原文件并联系维护者处理。": (
        "This Host is already paired with another Desktop identity. Keep the original files and contact the maintainer.",
        "此遊戲電腦已與另一個操作電腦身分配對。請保留原有檔案並聯絡維護人員。",
    ),
    "本机身份文件不完整。请保留现有文件并联系维护者处理。": (
        "The local identity files are incomplete. Keep the existing files and contact the maintainer.",
        "本機身分檔案不完整。請保留現有檔案並聯絡維護人員。",
    ),
    "身份目录已有其他文件。请保留现有文件并联系维护者处理。": (
        "The identity folder contains other files. Keep the existing files and contact the maintainer.",
        "身分資料夾中已有其他檔案。請保留現有檔案並聯絡維護人員。",
    ),
    "本机身份文件的 Windows 访问权限不符合要求，请联系维护者处理。": (
        "The local identity files have incorrect Windows permissions. Contact the maintainer.",
        "本機身分檔案的 Windows 存取權限不符合要求，請聯絡維護人員。",
    ),
    "Windows 未能完成本机身份准备。请检查系统日期及当前用户权限后重试。": (
        "Windows could not create the local identity. Check the system date and your account permissions, then try again.",
        "Windows 無法建立本機身分。請檢查系統日期和目前帳戶的權限後再試一次。",
    ),
    "本机身份文件无法读取。请保留现有文件并联系维护者处理。": (
        "Unable to read the local identity files. Keep the existing files and contact the maintainer.",
        "無法讀取本機身分檔案。請保留現有檔案並聯絡維護人員。",
    ),
    "本机身份文件不匹配。请保留现有文件并联系维护者处理。": (
        "The local identity files do not match. Keep the existing files and contact the maintainer.",
        "本機身分檔案不相符。請保留現有檔案並聯絡維護人員。",
    ),
    "请先完成此游戏电脑身份准备和操作电脑身份文件导入。": (
        "Create the Host identity and import the Desktop identity file first.",
        "請先建立此遊戲電腦的身分並匯入操作電腦的身分檔案。",
    ),
    "请先生成此游戏电脑的身份。": (
        "Create the Host identity first.",
        "請先建立此遊戲電腦的身分。",
    ),
    "所选文件不是 SCAPI 的设备身份，请选择操作电脑导出的文件。": (
        "This file is not a SCAPI device identity. Select the file exported by Desktop.",
        "所選檔案不是 SCAPI 的裝置身分檔案，請選擇操作電腦匯出的檔案。",
    ),
    "请选择 .pem 格式的公有身份文件。": (
        "Select a public identity file in .pem format.",
        "請選擇 .pem 格式的公開身分檔案。",
    ),
    "目标文件已存在。请另选名称保存，避免覆盖原身份文件。": (
        "A file with this name already exists. Choose another name to avoid overwriting the original identity file.",
        "目的地已有同名檔案。請使用其他名稱儲存，避免覆寫原有的身分檔案。",
    ),
    "找不到所选文件。请确认文件仍在原位置后重试。": (
        "The selected file could not be found. Check that it is still in the same location, then try again.",
        "找不到所選檔案。請確認檔案仍在原來的位置後再試一次。",
    ),
    "无法访问所选文件或目录。请换到当前 Windows 用户可以访问的位置。": (
        "Unable to access the selected file or folder. Choose a location accessible to your Windows account.",
        "無法存取所選檔案或資料夾。請改選目前 Windows 帳戶可以存取的位置。",
    ),
    "操作超时，已停止本地准备程序。请重试。": (
        "The operation timed out and the local setup tool stopped. Try again.",
        "操作逾時，已停止本機設定程式。請再試一次。",
    ),
    "请等待当前操作完成。": (
        "Wait for the current operation to finish.",
        "請等候目前的操作完成。",
    ),
    "不支持的连接设置操作。": (
        "This connection setup operation is not supported.",
        "不支援此連線設定操作。",
    ),
    "本地身份目录无效。": (
        "The local identity folder is invalid.",
        "本機身分資料夾無效。",
    ),
    "无法启动本地准备程序。请重新完整解压 SCAPI。": (
        "Unable to start the local setup tool. Extract the entire SCAPI archive again.",
        "無法啟動本機設定程式。請重新完整解壓縮 SCAPI。",
    ),
    "本地准备程序返回的数据过大，操作已停止。": (
        "The local setup tool returned too much data. The operation stopped.",
        "本機設定程式傳回的資料過多，操作已停止。",
    ),
    "连接设置未完成（{code}）。请检查身份文件后重试。": (
        "Connection setup failed ({code}). Check the identity files and try again.",
        "連線設定未完成（{code}）。請檢查身分檔案後再試一次。",
    ),
    "操作未完成，请检查选择的身份文件后重试。": (
        "The operation failed. Check the selected identity file and try again.",
        "操作未完成，請檢查所選的身分檔案後再試一次。",
    ),
    "本地准备程序未正常完成。请重新完整解压 SCAPI 后重试。": (
        "The local setup tool failed. Extract the entire SCAPI archive again and retry.",
        "本機設定程式未正常完成。請重新完整解壓縮 SCAPI 後再試一次。",
    ),
    "SCAPI · 连接设置": (
        "SCAPI · Connection settings",
        "SCAPI · 連線設定",
    ),
    "游戏电脑和操作电脑各生成一份本机身份并交换导出的公有身份文件。": (
        "Create a local identity on each computer, then exchange the public identity files exported by Host and Desktop.",
        "請分別在遊戲電腦和操作電腦建立本機身分，再交換各自匯出的公開身分檔案。",
    ),
    "生成此游戏电脑的身份": (
        "Create Host identity",
        "建立此遊戲電腦的身分",
    ),
    "导出身份文件，交给操作电脑": (
        "Export Host identity file for Desktop",
        "匯出身分檔案，交給操作電腦",
    ),
    "导入操作电脑的身份文件": (
        "Import Desktop identity file",
        "匯入操作電腦的身分檔案",
    ),
    "例如 192.168.1.20": (
        "e.g. 192.168.1.20",
        "例如 192.168.1.20",
    ),
    "此游戏电脑的局域网 IPv4 地址": (
        "Host IPv4 address on the local network",
        "此遊戲電腦的區域網路 IPv4 位址",
    ),
    "端口": (
        "Port",
        "連接埠",
    ),
    "原连接设置已失效，请核对身份文件和游戏电脑地址后重新保存。": (
        "The previous settings are no longer valid. Check the identity files and Host address, then save again.",
        "原有的連線設定已失效，請確認身分檔案與遊戲電腦的位址後重新儲存。",
    ),
    "取消": (
        "Cancel",
        "取消",
    ),
    "保存连接设置": (
        "Save connection settings",
        "儲存連線設定",
    ),
    "此游戏电脑的身份已就绪": (
        "Host identity ready",
        "此遊戲電腦的身分已就緒",
    ),
    "操作电脑身份文件已导入": (
        "Desktop identity file imported",
        "已匯入操作電腦的身分檔案",
    ),
    "正在本机准备，请稍候…": (
        "Setting up on this computer. Please wait…",
        "正在本機進行設定，請稍候…",
    ),
    "现有配对可继续使用。": (
        "You can keep using the existing pairing.",
        "可繼續使用現有的配對。",
    ),
    "请先完成两台电脑的身份交换。": (
        "Exchange identity files between the two computers first.",
        "請先在兩台電腦之間交換身分檔案。",
    ),
    "连接设置没有保存成功，请重试。": (
        "Unable to save connection settings. Try again.",
        "無法儲存連線設定，請再試一次。",
    ),
    "此游戏电脑身份已准备好。请导出身份文件并交给操作电脑。": (
        "The Host identity is ready. Export the identity file and transfer it to the computer running Desktop.",
        "此遊戲電腦的身分已就緒。請匯出身分檔案並交給操作電腦。",
    ),
    "身份文件已导出。请在操作电脑导入，然后取得操作电脑的身份文件。": (
        "Identity file exported. Import it in Desktop, then get the identity file exported by Desktop.",
        "身分檔案已匯出。請在操作電腦匯入，再取得操作電腦匯出的身分檔案。",
    ),
    "操作电脑身份文件已导入。填写此游戏电脑的局域网地址后保存。": (
        "Desktop identity file imported. Enter the Host’s local IPv4 address and save the settings.",
        "已匯入操作電腦的身分檔案。請輸入此遊戲電腦的區域網路位址後儲存。",
    ),
    "导出游戏电脑身份文件": (
        "Export Host identity file",
        "匯出遊戲電腦身分檔案",
    ),
    "SCAPI-游戏电脑身份.pem": (
        "SCAPI-Host.pem",
        "SCAPI-遊戲電腦身分.pem",
    ),
    "身份文件 (*.pem)": (
        "Identity files (*.pem)",
        "身分檔案 (*.pem)",
    ),
    "选择操作电脑身份文件": (
        "Select Desktop identity file",
        "選擇操作電腦身分檔案",
    ),
}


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
        "private_ipv4_required": "请输入此游戏电脑的局域网 IPv4 地址，例如 192.168.1.20。",
        "invalid_port": "端口须为 1024 到 65535 之间的整数。",
        "private_material_forbidden": "所选文件含私钥，请改选操作电脑导出的公有身份文件。",
        "single_public_pem_required": "请选择操作电脑导出的公有身份文件（.pem）。",
        "invalid_public_certificate": "身份文件无法读取，请重新导出并传送。",
        "certificate_expired_or_not_yet_valid": "身份文件已过期或尚未生效。请检查两台电脑的日期和时间。",
        "peer_must_be_other_device": "这是此游戏电脑自己的身份文件，请选择操作电脑的文件。",
        "peer_trust_already_exists": "此游戏电脑已配对另一份操作电脑身份。请保留原文件并联系维护者处理。",
        "partial_identity_requires_manual_recovery": "本机身份文件不完整。请保留现有文件并联系维护者处理。",
        "identity_directory_must_be_empty": "身份目录已有其他文件。请保留现有文件并联系维护者处理。",
        "identity_owner_acl_invalid": "本机身份文件的 Windows 访问权限不符合要求，请联系维护者处理。",
        "identity_creation_failed": "Windows 未能完成本机身份准备。请检查系统日期及当前用户权限后重试。",
        "invalid_private_identity": "本机身份文件无法读取。请保留现有文件并联系维护者处理。",
        "identity_public_private_mismatch": "本机身份文件不匹配。请保留现有文件并联系维护者处理。",
        "pairing_required": "请先完成此游戏电脑身份准备和操作电脑身份文件导入。",
        "local_identity_required": "请先生成此游戏电脑的身份。",
        "certificate_name_mismatch": "所选文件不是 SCAPI 的设备身份，请选择操作电脑导出的文件。",
        "public_certificate_extension_required": "请选择 .pem 格式的公有身份文件。",
        "EEXIST": "目标文件已存在。请另选名称保存，避免覆盖原身份文件。",
        "ENOENT": "找不到所选文件。请确认文件仍在原位置后重试。",
        "EACCES": "无法访问所选文件或目录。请换到当前 Windows 用户可以访问的位置。",
    }

    def __init__(self, node: Path, script: Path, directory: Path, parent=None, *, language="zh-Hans"):
        super().__init__(parent)
        self.language = language
        self._text = partial(translate, language, PAIRING_TEXT)
        self.node, self.script, self.directory = map(Path, (node, script, directory))
        self.process = None
        self.timer = QTimer(self)
        self.timer.setSingleShot(True)
        self.timer.timeout.connect(lambda: self._fail(self._text("操作超时，已停止本地准备程序。请重试。")))

    @property
    def busy(self):
        return self.process is not None

    def request(self, operation: str, **fields):
        if self.busy:
            raise ValueError(self._text("请等待当前操作完成。"))
        allowed = {"import_peer": {"path"}, "export_public": {"path"},
                   "save_config": {"host", "port"}}
        if operation not in self.OPERATIONS or set(fields) - allowed.get(operation, set()):
            raise ValueError(self._text("不支持的连接设置操作。"))
        if not self.directory.is_absolute():
            raise ValueError(self._text("本地身份目录无效。"))
        request = {"op": operation, "role": "host", "directory": str(self.directory), **fields}
        self.operation = operation
        self.output, self.errors = bytearray(), bytearray()
        self.process = process = QProcess(self)
        process.setProgram(str(self.node))
        process.setArguments([str(self.script)])
        process.setWorkingDirectory(str(self.script.parent))
        process.readyReadStandardOutput.connect(lambda: self._read(process, False))
        process.readyReadStandardError.connect(lambda: self._read(process, True))
        process.errorOccurred.connect(lambda error: self._fail(self._text("无法启动本地准备程序。请重新完整解压 SCAPI。"))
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
            self._fail(self._text("本地准备程序返回的数据过大，操作已停止。"))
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
                if isinstance(code, str) and code in self.ERROR_MESSAGES:
                    message = self._text(self.ERROR_MESSAGES[code])
                elif isinstance(code, str) and message == code:
                    message = self._text("连接设置未完成（{code}）。请检查身份文件后重试。", code=code)
                if not isinstance(message, str) or not message:
                    message = self._text("操作未完成，请检查选择的身份文件后重试。")
                raise RuntimeError(message)
            if code or status != QProcess.ExitStatus.NormalExit or not isinstance(value.get("result"), dict):
                raise ValueError()
        except (ValueError, UnicodeError):
            self._fail(self._text("本地准备程序未正常完成。请重新完整解压 SCAPI 后重试。"))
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


class HostPairingDialog(QDialog):
    def __init__(self, runner: IdentityRunner, initial_status=None, parent=None, *, language="zh-Hans"):
        super().__init__(parent)
        self.language = language
        self._text = partial(translate, language, PAIRING_TEXT)
        self.runner = runner
        self.state = dict(initial_status or {})
        self.connection_config_path = ""
        self.setWindowTitle(self._text("SCAPI · 连接设置"))
        self.resize(580, 410)
        layout = QVBoxLayout(self)
        introduction = QLabel(self._text("游戏电脑和操作电脑各生成一份本机身份并交换导出的公有身份文件。"))
        introduction.setWordWrap(True)
        layout.addWidget(introduction)
        self.prepare_button = QPushButton()
        self.export_button = QPushButton(self._text("导出身份文件，交给操作电脑"))
        self.import_button = QPushButton()
        for button in (self.prepare_button, self.export_button, self.import_button):
            layout.addWidget(button)
        self.prepare_button.clicked.connect(lambda: self.perform("prepare"))
        self.export_button.clicked.connect(self.export_identity)
        self.import_button.clicked.connect(self.import_identity)
        form = QFormLayout()
        self.host = QLineEdit(str(self.state.get("host", "")))
        self.host.setMaxLength(15)
        self.host.setPlaceholderText(self._text("例如 192.168.1.20"))
        self.port = QSpinBox()
        self.port.setRange(1024, 65535)
        self.port.setValue(self.state.get("port", 47631))
        form.addRow(self._text("此游戏电脑的局域网 IPv4 地址"), self.host)
        form.addRow(self._text("端口"), self.port)
        layout.addLayout(form)
        self.message = QLabel()
        self.message.setWordWrap(True)
        if self.state.get("config_error"):
            self.message.setText(self._text("原连接设置已失效，请核对身份文件和游戏电脑地址后重新保存。"))
        layout.addWidget(self.message)
        row = QHBoxLayout()
        self.cancel_button = QPushButton(self._text("取消"))
        self.save_button = QPushButton(self._text("保存连接设置"))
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
        if initial_status is None:
            QTimer.singleShot(0, lambda: self.perform("status"))

    def refresh(self, *_):
        busy = self.runner.busy
        identity = self.state.get("identity_ready") is True
        peer = self.state.get("peer_ready") is True
        self.prepare_button.setEnabled(not busy and not identity)
        self.prepare_button.setText(self._text("此游戏电脑的身份已就绪" if identity else "生成此游戏电脑的身份"))
        self.export_button.setEnabled(not busy and identity)
        self.import_button.setEnabled(not busy and identity and not peer)
        self.import_button.setText(self._text("操作电脑身份文件已导入" if peer else "导入操作电脑的身份文件"))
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
        self.message.setText(self._text("正在本机准备，请稍候…"))
        self.refresh()

    def completed(self, operation, result):
        self.state.update(result)
        if operation == "status":
            self.host.setText(str(result.get("host", "")))
            self.port.setValue(result.get("port", 47631))
            self.message.setText(self._text(
                "现有配对可继续使用。" if result.get("config_valid") else "请先完成两台电脑的身份交换。"
            ))
            self.refresh()
            return
        if operation == "save_config":
            path = result.get("connection_config_path", "")
            if not isinstance(path, str) or not Path(path).is_absolute():
                self.failed(self._text("连接设置没有保存成功，请重试。"))
                return
            self.connection_config_path = path
            self.accept()
            return
        message = {
            "prepare": "此游戏电脑身份已准备好。请导出身份文件并交给操作电脑。",
            "export_public": "身份文件已导出。请在操作电脑导入，然后取得操作电脑的身份文件。",
            "import_peer": "操作电脑身份文件已导入。填写此游戏电脑的局域网地址后保存。",
        }.get(operation, "")
        self.message.setText(self._text(message))
        self.refresh()

    def failed(self, message):
        self.message.setText(str(message)[:2000])
        self.refresh()

    def export_identity(self):
        path, _ = QFileDialog.getSaveFileName(
            self, self._text("导出游戏电脑身份文件"), self._text("SCAPI-游戏电脑身份.pem"), self._text("身份文件 (*.pem)")
        )
        if path:
            self.perform("export_public", path=str(Path(path).resolve()))

    def import_identity(self):
        path, _ = QFileDialog.getOpenFileName(
            self, self._text("选择操作电脑身份文件"), "", self._text("身份文件 (*.pem)")
        )
        if path:
            self.perform("import_peer", path=str(Path(path).resolve()))

    def save(self):
        if not valid_private_host(self.host.text().strip()):
            self.failed(self._text("请输入此游戏电脑的局域网 IPv4 地址，例如 192.168.1.20。"))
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
