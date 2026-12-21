"""Desktop-only role activity and user-requested, read-only script snapshots."""
from __future__ import annotations

import time

from PySide6.QtCore import QSignalBlocker, QTimer, Qt
from PySide6.QtGui import QFontDatabase, QPalette, QTextCursor
from PySide6.QtWidgets import (
    QListWidget, QListWidgetItem, QSplitter, QWidget, QComboBox, QDialog, QHBoxLayout, QPlainTextEdit, QPushButton as QtButton, QVBoxLayout,
)

from desktop_widgets import ChoiceBox, QLabel, QPushButton
from ui_text import localize, localize_script_receipt, translate


PHASES = {
    "idle": "空闲", "receiving": "接收信息", "waiting_model": "等待模型响应",
    "reasoning": "推理中", "script": "执行脚本", "game_action": "执行游戏操作",
    "waiting_game": "等待游戏条件", "compacting": "压缩中", "recovering": "恢复中",
    "unavailable": "角色不可用", "stopped": "stopped",
}
VIEWS = {"current": "当前脚本", "calls": "调用历史", "saved": "已保存函数", "versions": "所有版本"}


def _text(value):
    return isinstance(value, str) and bool(value)


class RoleActivityButton(QPushButton):
    """Retain the Host status independently from transient activity."""

    def __init__(self, window, role, label):
        self.window = window
        self.role = role
        self.label = label
        self.dialog = None
        self.sequence = 0
        self.thread = self.phase = self.priority = self.mode = None
        super().__init__("未创建")
        self.timer = QTimer(self)
        self.timer.setInterval(500)
        self.timer.timeout.connect(self.render)
        palette = self.palette()
        palette.setColor(QPalette.ColorGroup.Disabled, QPalette.ColorRole.ButtonText,
                         palette.color(QPalette.ColorGroup.Active, QPalette.ColorRole.ButtonText))
        self.setPalette(palette)
        self.clicked.connect(self.inspect)
        self.allow_view(False)

    def retranslate(self):
        self.setToolTip(translate("查看此角色的公开脚本和历史") if self.isEnabled() else "")
        self.render()
        if self.dialog:
            self.dialog.retranslate()

    def render(self):
        text = localize(self.source_text)
        if self.phase and self.priority in (None, self.phase):
            text = translate(PHASES[self.phase])
            if self.mode and self.mode != "normal":
                text += " · " + str(self.mode)
            seconds = max(0, int(time.monotonic() - self.since))
            text += " · " + translate("{seconds} 秒").format(seconds=seconds)
        if self.text() != text:
            QtButton.setText(self, text)

    def role_status(self, phase, mode):
        # Unknown, failure and recovery statuses must remain visible until the
        # Host explicitly returns this role to normal.
        self.priority = None if phase in ("active", "ready", "running", "handover_accepted") else phase
        self.mode = mode
        if self.priority != self.phase and (self.priority or self.phase in ("compacting", "recovering", "unavailable")):
            self.phase = None
            self.timer.stop()
        self.setText(" · ".join(str(value) for value in (phase, mode) if value))

    def created(self):
        if not self.priority:
            self.setText("已创建")

    def receive(self, event):
        seq, elapsed = event.get("sequence"), event.get("elapsed_ms")
        phase, thread = event.get("phase"), event.get("thread_id")
        if (type(seq) is not int or seq <= self.sequence or type(elapsed) is not int or elapsed < 0
                or elapsed > 2**53 - 1 or not _text(thread) or not _text(phase) or phase not in PHASES):
            return
        if self.thread and self.thread != thread:
            self.clear_activity()
        self.sequence, self.thread = seq, thread
        if phase == "stopped":
            self.clear_activity()
            self.priority = phase
            self.setText("stopped")
            return
        if self.priority == "stopped":
            return
        # A new phase can precede the matching legacy status. Retain the
        # timestamp while render() continues to show the higher-priority label.
        self.phase = phase
        self.since = time.monotonic() - elapsed / 1000
        self.render()
        if not self.timer.isActive():
            self.timer.start()

    def clear_activity(self, *, reset_session=False):
        self.timer.stop()
        had_activity = self.thread is not None or self.phase is not None
        self.phase = self.thread = self.priority = self.mode = None
        if reset_session:
            self.sequence = 0
            self.allow_view(False)
        if self.dialog:
            self.dialog.reject()
        if had_activity:
            self.setText("已创建" if self.window.roles_started else "未创建")

    def allow_view(self, enabled):
        if self.isEnabled() != enabled:
            self.setEnabled(enabled)
            self.setFlat(not enabled)
            self.retranslate()
        if not enabled and self.dialog:
            self.dialog.reject()

    def inspect(self):
        if not self.isEnabled():
            return
        if self.dialog:
            self.dialog.raise_()
            self.dialog.activateWindow()
            return
        self.dialog = ScriptViewer(self)
        self.dialog.show()
        self.dialog.refresh()


class _ScriptControls:
    """One read-only protocol and one set of validation rules for both views."""

    def build_controls(self, owner, *, page=False):
        self.page = page
        self.owner = owner
        self.serial = 0
        self.cursors = [None]
        self.entry = None
        self.next_cursor = self.next_offset = None
        layout = QVBoxLayout(self)
        toolbar = QHBoxLayout()
        layout.addLayout(toolbar)
        if page:
            self.roles = ChoiceBox()
            for role, (_, _, row) in owner.window.role_widgets.items():
                self.roles.add_ui_item(row.label, role)
            self.roles.setCurrentIndex(self.roles.findData(owner.role))
            self.roles.currentIndexChanged.connect(self.select_role)
            toolbar.addWidget(self.roles)
        self.view = ChoiceBox()
        for key, label in VIEWS.items():
            self.view.add_ui_item(label, key)
        if page:
            self.view.setCurrentIndex(self.view.findData("calls"))
        self.view.currentIndexChanged.connect(self.refresh)
        toolbar.addWidget(self.view, 1)
        self.refresh_button = QPushButton("刷新脚本")
        self.refresh_button.clicked.connect(self.refresh)
        toolbar.addWidget(self.refresh_button)
        self.previous = QPushButton("上一页")
        self.previous.clicked.connect(self.previous_page)
        toolbar.addWidget(self.previous)
        self.next = QPushButton("下一页")
        self.next.clicked.connect(self.next_page)
        toolbar.addWidget(self.next)
        if page:
            split = QSplitter(Qt.Orientation.Horizontal)
            layout.addWidget(split, 1)
            self.items = QListWidget()
            self.items.setMinimumWidth(145)
            self.items.currentRowChanged.connect(self.open_item)
            split.addWidget(self.items)
            details = QWidget()
            split.addWidget(details)
            split.setCollapsible(0, False)
            split.setCollapsible(1, False)
            split.setSizes([285, 660])
            layout = QVBoxLayout(details)
            layout.setContentsMargins(4, 0, 0, 0)
        else:
            self.items = ChoiceBox()
            self.items.activated.connect(self.open_item)
            layout.addWidget(self.items)
        self.hint = QLabel()
        self.hint.setWordWrap(True)
        layout.addWidget(self.hint)
        self.metadata = QPlainTextEdit()
        self.metadata.setReadOnly(True)
        self.metadata.setMaximumHeight(85 if page else 115)
        self.metadata.setMinimumHeight(38)
        layout.addWidget(self.metadata)
        self.source = QPlainTextEdit()
        self.source.setReadOnly(True)
        self.source.setLineWrapMode(QPlainTextEdit.LineWrapMode.NoWrap)
        self.source.setFont(QFontDatabase.systemFont(QFontDatabase.SystemFont.FixedFont))
        layout.addWidget(self.source, 1)
        footer = QHBoxLayout()
        layout.addLayout(footer)
        self.dependencies = QComboBox()
        footer.addWidget(self.dependencies, 1)
        self.follow = QPushButton("查看引用函数")
        self.follow.clicked.connect(self.open_dependency)
        footer.addWidget(self.follow)
        self.more = QPushButton("加载后续源码")
        self.more.clicked.connect(self.load_more)
        footer.addWidget(self.more)
        if not page:
            close = QPushButton("关闭")
            close.clicked.connect(self.reject)
            footer.addWidget(close)
            self.finished.connect(self.retire)
        self.retranslate()

    def retranslate(self):
        if not self.page:
            self.setWindowTitle(translate(self.owner.label) + " · " + translate("公开脚本（只读）"))
        if self.entry:
            self.render_metadata()

    def clear_entry(self):
        self.entry = self.next_offset = None
        self.metadata.clear()
        self.source.clear()
        self.dependencies.clear()
        self.dependencies.hide()
        self.follow.hide()
        self.more.hide()

    def refresh(self):
        self.cursors = [None]
        self.load_page()

    def previous_page(self):
        self.cursors.pop()
        self.load_page()

    def next_page(self):
        self.cursors.append(self.next_cursor)
        self.load_page()

    def load_page(self):
        self.clear_entry()
        self.next_cursor = None
        # Removing the selected row can transiently select its neighbour.
        # A reset must never issue a get against the next role or scope.
        with QSignalBlocker(self.items):
            self.items.clear()
        view = self.view.currentData()
        listing = view != "current"
        for widget in (self.items, self.previous, self.next):
            widget.setVisible(listing)
        if not listing:
            self.fetch({"operation": "current"})
            return
        args = {"operation": "list", "view": view}
        if self.cursors[-1] is not None:
            args["cursor"] = self.cursors[-1]
        self.fetch(args)

    def open_item(self, index):
        if index < 0:
            return
        entry_id = (self.items.item(index).data(Qt.ItemDataRole.UserRole) if self.page
                    else self.items.itemData(index))
        self.clear_entry()
        if entry_id:
            self.fetch({"operation": "get", "id": entry_id})
        else:
            self.hint.setText("选择记录查看源码")

    def open_dependency(self):
        entry_id = self.dependencies.currentData()
        if entry_id:
            self.clear_entry()
            self.fetch({"operation": "get", "id": entry_id})

    def load_more(self):
        self.fetch({"operation": self.operation, "id": self.entry["id"], "offset": self.next_offset})

    def fetch(self, args):
        self.serial += 1
        serial = self.serial
        self.hint.setText("正在读取脚本…")
        for widget in (self.previous, self.next, self.items, self.follow, self.more, self.refresh_button):
            widget.setEnabled(False)

        def received(response):
            if serial != self.serial:
                return
            self.serial += 1
            result = response.get("result") if response.get("ok") is True else None
            if not isinstance(result, dict) or not self.display(args, result):
                self.hint.setText("脚本读取未确认，请刷新重试。")
            self.previous.setEnabled(len(self.cursors) > 1)
            self.next.setEnabled(bool(self.next_cursor))
            for widget in (self.items, self.follow, self.more, self.refresh_button):
                widget.setEnabled(True)

        if self.owner.window.request("role_scripts", {"role": self.owner.role, **args}, received) is None:
            received({"ok": False})

    def valid_entry(self, entry):
        return (isinstance(entry, dict) and entry.get("role") == self.owner.role
                and _text(entry.get("id")) and entry.get("kind") in ("script", "call"))

    def display(self, args, result):
        op = args["operation"]
        if result.get("status") == "empty" and op == "current":
            self.clear_entry()
            self.hint.setText("当前没有公开脚本。")
            return True
        if result.get("status") == "unavailable":
            reason = result.get("reason")
            if reason in ("private_content", "script_metadata_too_large"):
                self.clear_entry()
                self.hint.setText("脚本可能包含敏感信息，主机已隐藏内容。" if reason == "private_content"
                                  else "脚本元数据过大，无法显示。")
                return True
        if result.get("status") != "ok":
            return False
        if op == "list":
            entries, cursor = result.get("entries"), result.get("next_cursor")
            if (not isinstance(entries, list) or not all(self.valid_entry(e) for e in entries)
                    or (cursor is not None and (not _text(cursor) or cursor in self.cursors))):
                return False
            self.next_cursor = cursor
            if not self.page:
                self.items.add_ui_item("选择记录查看源码")
            for entry in entries:
                if self.page:
                    title = entry.get("name") or "exec"
                    if entry.get("version"):
                        title += " v" + str(entry["version"])
                    if entry.get("retired"):
                        title += " · " + translate("已淘汰")
                    date = str(entry.get("created_at") or "").replace("T", " ")
                    item = QListWidgetItem(f"{title} · {entry.get('model') or ''}\n{date}")
                    item.setData(Qt.ItemDataRole.UserRole, entry["id"])
                    item.setToolTip(self.caption(entry))
                    self.items.addItem(item)
                else:
                    self.items.addItem(self.caption(entry), entry["id"])
            self.hint.setText("选择记录查看源码" if entries else "没有相关记录。")
            return True

        entry, offset = result.get("entry"), result.get("next_offset")
        if (not self.valid_entry(entry) or not isinstance(entry.get("source"), str)
                or ("id" in args and args["id"] != entry["id"])
                or (op == "current" and entry.get("session_id") != self.owner.window._activity_session)
                or (offset is not None and (offset == args.get("offset")
                    or not (_text(offset) or type(offset) is int and offset > 0)))):
            return False
        if "offset" not in args:
            self.operation = op
            self.entry = {k: entry.get(k) for k in (
                "id", "name", "version", "retired", "model", "effort", "session_id", "episode_id",
                "created_at", "description", "op", "detail")}
            self.render_metadata()
            dependencies = entry.get("dependencies")
            if isinstance(dependencies, list):
                for item in dependencies:
                    if _text(item):
                        self.dependencies.addItem(item, item)
            self.dependencies.setVisible(bool(self.dependencies.count()))
            self.follow.setVisible(bool(self.dependencies.count()))
            self.source.setPlainText(entry["source"])
        else:
            cursor = self.source.textCursor()
            cursor.movePosition(QTextCursor.MoveOperation.End)
            cursor.insertText(entry["source"])
        self.next_offset = offset
        self.more.setVisible(offset is not None)
        self.hint.setText("只读快照，刷新可查看最新状态。调用记录不代表执行成功。")
        return True

    @staticmethod
    def caption(entry):
        name = entry.get("name") or "exec"
        version = " v" + str(entry["version"]) if entry.get("version") else ""
        retired = " · " + translate("已淘汰") if entry.get("retired") else ""
        return f"{name}{version}{retired} · {entry.get('created_at') or ''} · {entry['id']}"

    def render_metadata(self):
        entry = self.entry
        lines = [self.caption(entry)]
        for label, fields in (("来源", ("model", "effort", "session_id", "episode_id")),
                              ("回执", ("op", "detail")), ("说明", ("description",))):
            values = [localize_script_receipt(entry[k]) if k == "detail" else entry[k]
                      for k in fields if _text(entry.get(k))]
            if values:
                lines.append(translate(label) + " · " + " · ".join(values))
        self.metadata.setPlainText("\n".join(lines))


class ScriptViewer(QDialog, _ScriptControls):
    def __init__(self, owner):
        super().__init__(owner.window)
        self.resize(820, 560)
        self.build_controls(owner)

    def retire(self):
        self.serial += 1
        self.owner.dialog = None
        self.deleteLater()


class ScriptLibraryPage(QWidget, _ScriptControls):
    """The player selects one role. All rows and outstanding responses are scope-bound."""

    def __init__(self, window):
        super().__init__(window)
        self.client = window
        self.scope = None
        self.build_controls(window.role_widgets["operator"][2], page=True)
        self.invalidate()

    def select_role(self):
        self.owner = self.client.role_widgets[self.roles.currentData()][2]
        self.refresh()

    def invalidate(self):
        self.serial += 1
        self.scope = None
        self.cursors = [None]
        self.next_cursor = None
        with QSignalBlocker(self.items):
            self.items.clear()
        self.clear_entry()
        self.hint.setText("连接主机后可查看脚本库。")
        for w in (self.roles, self.view, self.items, self.next, self.previous, self.refresh_button):
            w.setEnabled(False)

    def sync(self, *_):
        w = self.client
        available = (w.tabs.currentWidget() is self and w._read_ready() and w._activity_session
                     and not w._knowledge_mode_pending and not w._stop_pending and not w._restart_pending)
        key = (w._activity_session, w.knowledge_mode, w._session_generation) if available else None
        if key == self.scope:
            return
        self.invalidate()
        if key is not None:
            self.scope = key
            self.roles.setEnabled(True)
            self.view.setEnabled(True)
            self.refresh()

    def refresh(self):
        if self.scope is not None:
            _ScriptControls.refresh(self)
