"""Paired Host history controls. The Desktop never handles session paths."""
import re

from PySide6.QtWidgets import QCheckBox, QDialog, QHBoxLayout, QSpinBox, QVBoxLayout

from desktop_widgets import QLabel, QPushButton
from ui_text import translate


def _valid_status(data, cleared):
    if not isinstance(data, dict):
        return False
    totals = ("eligible_bytes", "eligible_count", "skipped_count")
    if "total_bytes" in data:
        totals += ("total_bytes",)
    if cleared:
        totals += ("deleted_bytes", "deleted_count")
    return (type(data.get("enabled")) is bool and data.get("profile") in ("public", "test")
            and type(data.get("limit_mib")) is int and 1 <= data["limit_mib"] <= 1048576
            and all(type(data.get(key)) is int and data[key] >= 0 for key in totals)
            and isinstance(data.get("warning", ""), str)
            and isinstance(data.get("preview_token"), str)
            and (not data["eligible_count"] or re.fullmatch(
                r"[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}",
                data["preview_token"], re.I) is not None))


class HistorySettingsDialog(QDialog):
    def __init__(self, parent, request, ready, font):
        super().__init__(parent)
        self.setWindowTitle(translate("主机历史记录"))
        self.setFont(font)
        self.setMinimumWidth(max(480, min(self.fontMetrics().height() * 26,
                                         self.screen().availableGeometry().width() - 32)))
        self.request = request
        self.ready = ready
        self.pending = self.saved = self.preview_token = None
        self.connected = None
        layout = QVBoxLayout(self)
        self.profile = QLabel()
        layout.addWidget(self.profile)
        self.automatic = QCheckBox(translate("自动清理历史记录"))
        layout.addWidget(self.automatic)
        row = QHBoxLayout()
        row.addWidget(QLabel("容量上限"))
        self.limit = QSpinBox()
        self.limit.setRange(1, 1048576)
        self.limit.setValue(1024)
        self.limit.setSuffix(" MiB")
        row.addWidget(self.limit)
        self.save = QPushButton("保存到主机")
        row.addWidget(self.save)
        layout.addLayout(row)
        for source in (
            "默认上限为 1024 MiB（1 GiB），只计算可清理的记录。启用后，每次会话开始或完整退出时，若达到上限，就先清理最早结束的会话。",
            "仅清理已完整结束的会话记录。保留正在使用和状态不明的记录、存档、知识与经验。",
        ):
            hint = QLabel(source)
            hint.setWordWrap(True)
            layout.addWidget(hint)
        self.summary = QLabel()
        self.notice = QLabel()
        for label in (self.summary, self.notice):
            label.setWordWrap(True)
            layout.addWidget(label)
        confirmation = QHBoxLayout()
        buttons = QHBoxLayout()
        self.reload = QPushButton("刷新状态")
        self.preview = QPushButton("预览清理…")
        self.confirm = QPushButton("确认永久删除")
        self.cancel = QPushButton("取消")
        self.dismiss = QPushButton("关闭")
        for button, action in ((self.reload, self.refresh), (self.preview, self._preview),
                               (self.confirm, self._clear), (self.cancel, self._cancel),
                               (self.dismiss, self.reject)):
            button.setAutoDefault(False)
            button.clicked.connect(action)
            (confirmation if button in (self.confirm, self.cancel) else buttons).addWidget(button)
        layout.addLayout(confirmation)
        layout.addLayout(buttons)
        self.save.setAutoDefault(False)
        self.save.clicked.connect(self._configure)
        self.automatic.toggled.connect(self._controls)
        self.limit.valueChanged.connect(self._controls)
        self.update_connection()

    def retire(self):
        # Pending replies may outlive the dialog or the connection.
        self.pending = self.saved = self.preview_token = None

    def update_connection(self):
        ready = self.ready()
        if self.connected == ready:
            return
        self.connected = ready
        if not ready:
            self.retire()
            self.profile.setText("")
            self.summary.setText("")
            self.notice.setText("请先连接主机，再刷新状态。未完成的操作结果未知。")
        self._controls()

    def _controls(self):
        idle = self.ready() and self.pending is None
        confirming = self.preview_token is not None
        editable = idle and not confirming and self.saved is not None
        dirty = (self.automatic.isChecked(), self.limit.value()) != self.saved
        self.automatic.setEnabled(editable)
        self.limit.setEnabled(editable)
        self.save.setEnabled(editable and dirty)
        self.reload.setEnabled(idle and not confirming)
        self.preview.setEnabled(editable and not dirty)
        self.confirm.setVisible(confirming)
        self.confirm.setEnabled(idle and confirming)
        self.cancel.setVisible(confirming)
        if confirming:
            self.cancel.setFocus()
        # Qt's minimumSizeHint allows wrapped labels to collapse to a single
        # line. Keep the full preview and the irreversible-action notice visible.
        self.layout().activate()
        self.setMinimumHeight(self.layout().totalHeightForWidth(self.width()))
        if self.isVisible():
            screen = self.screen().availableGeometry()
            frame = self.frameGeometry()
            if frame.bottom() > screen.bottom():
                self.move(frame.left(), max(screen.top(), screen.bottom() - frame.height() + 1))

    def refresh(self):
        self._send("history_status", {})

    def _configure(self):
        self._send("history_configure", {"enabled": self.automatic.isChecked(), "limit_mib": self.limit.value()})

    def _preview(self):
        self._send("history_status", {}, preview=True)

    def _cancel(self):
        self.preview_token = None
        self.notice.setText("")
        self._controls()

    def _clear(self):
        if self.preview_token:
            self._send("history_clear", {"preview_token": self.preview_token})

    def _send(self, op, args, *, preview=False):
        if not self.ready():
            self.update_connection()
            return
        if self.pending is not None:
            return
        ticket = self.pending = object()
        self.preview_token = None
        self.notice.setText("正在等待主机响应…")
        self._controls()

        def received(response):
            if self.pending is not ticket:
                return
            self.pending = None
            if not self.ready():
                self.update_connection()
                return
            data = response.get("result") if isinstance(response, dict) and response.get("ok") is True else None
            if not _valid_status(data, op == "history_clear") or (
                    op == "history_configure" and any(data[key] != value for key, value in args.items())):
                self.saved = None
                self.summary.setText("")
                error = response.get("error") if isinstance(response, dict) else None
                if isinstance(error, dict) and error.get("code") == "history_preview_expired":
                    self.notice.setText("历史记录已变化，预览已失效。请刷新状态并重新预览。")
                else:
                    self.notice.setText("操作结果未确认。请刷新状态，清理前需重新预览。")
            else:
                self._display(data, op, preview)
            self._controls()

        if self.request(op, args, received) is None:
            received(None)

    def _display(self, data, op, preview):
        self.profile.setText("内部测试版 · 默认关闭自动清理" if data["profile"] == "test" else
                             "公开版 · 默认开启自动清理")
        self.automatic.setChecked(data["enabled"])
        self.limit.setValue(data["limit_mib"])
        self.saved = (data["enabled"], data["limit_mib"])
        total = (translate("历史总占用 {size:,} 字节（含受保护的记录）。").format(size=data["total_bytes"]) + "\n"
                 if "total_bytes" in data else "")
        self.summary.setText(total + translate("可清理 {count} 个会话，共 {size:,} 字节。跳过 {skip} 项。").format(
            count=data["eligible_count"], size=data["eligible_bytes"], skip=data["skipped_count"]))
        messages = []
        if data.get("warning") == "history_cleanup_incomplete":
            messages.append(translate("清理未全部完成。部分文件可能已删除，请刷新状态。"))
        elif data.get("warning"):
            messages.append(translate("部分历史记录或设置无法读取，已保留受影响的数据。"))
        if op == "history_clear":
            messages.append(translate("已清理 {count} 个会话，共 {size:,} 字节。").format(
                count=data["deleted_count"], size=data["deleted_bytes"]))
        elif op == "history_configure":
            messages.append(translate("设置已保存到主机。"))
        elif preview and data["eligible_count"]:
            self.preview_token = data["preview_token"]
            messages.append(translate("永久删除以上全部可清理记录？此操作无法撤销。"))
        elif preview:
            messages.append(translate("没有可清理的历史记录。"))
        self.notice.setText("\n".join(messages))
