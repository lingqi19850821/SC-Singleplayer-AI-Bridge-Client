"""Small, opt-in three-role client. Constructing the window starts nothing."""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import re
import time
import unicodedata
from collections import deque
from pathlib import Path

from PySide6.QtCore import QObject, QProcess, Qt, QTimer, QUrl, Signal
from PySide6.QtGui import QCloseEvent, QDesktopServices, QFont, QFontDatabase, QPalette
from PySide6.QtWidgets import (
    QApplication, QCheckBox, QComboBox, QDialog, QDialogButtonBox, QFormLayout, QHBoxLayout,
    QLineEdit, QMainWindow, QMessageBox, QPlainTextEdit, QSplitter,
    QVBoxLayout, QWidget,
)
from voice_desktop import DesktopConfig, VoiceController, VoiceError, resolve_desktop_config
from voice_settings import discover_whisper, load_voice_config, save_voice_config, voice_config_path, voice_data_directory
from desktop_widgets import (ChoiceBox, DesktopSettingsDialog, DraftEditor, QLabel, QPushButton,
                             TabWidget, localize_placeholder, retranslate_children)
from preferences import load_preferences, preferences_path, resource_root, save_preferences
from history_settings import HistorySettingsDialog
from role_activity import RoleActivityButton, ScriptLibraryPage
from ui_text import localize, localize_outcome_notice, localize_review, set_language, translate


def activate_exact_game(target):
    # This entry remains for source-only local diagnosis.
    from importlib import import_module
    return import_module("host.game_window_focus").activate_exact_game(target)

ROLES = {"interaction": "交流 / 剧情", "tactics": "战术", "operator": "操作"}
ALERT_ROLES = {"interaction": "交流组", "tactics": "战术组", "operator": "操作组", None: "未指定角色"}
OUTSIDE_GAMEPLAY_PHASES = frozenset({"menu", "navigating", "briefing", "briefing_wait",
                                     "victory_wait", "awaiting_start"})
GAMEPLAY_PHASES = frozenset({"playing", "binding", "loading", "handoff_ready", "releasing_cu",
                             "outcome_probe", "awaiting_outcome", "outcome_pause_wait",
                             "ending_episode", "fault", "stopped"})
HUMAN_TAKEOVER_PHASE = "human_takeover"
PHASE_LABELS = {HUMAN_TAKEOVER_PHASE: "人工接管中（局外）"}
MAX_AUTO_PAGES = 200
COMMUNICATION_STATES = {
    "route_queued": "排队中", "route_accepted": "已送达",
    "route_unresponsive": "回执超时", "route_unresolved": "送达未确认",
}
MAX_EXPERIENCE_TEXT_BUDGET_BYTES = 1024 * 1024
TRANSPORT_CODES = frozenset({"peer_closed", "transport_error", "receive_buffer_limit", "heartbeat_timeout",
    "heartbeat_queue_limit", "local_closed", "send_backpressure_timeout", "frame_size_limit", "message_rate_limit",
    "invalid_frame", "message_must_be_object", "invalid_heartbeat", "invalid_json", "unexpected_pong",
    "incomplete_frame_timeout", "json_complexity_limit", "message_too_large", "invalid_json_value"})


def configure_application(application):
    # Qt's offscreen platform can omit Windows' normal font fallback.
    font_path = Path("C:/Windows/Fonts/msyh.ttc")
    if font_path.is_file():
        font_id = QFontDatabase.addApplicationFont(str(font_path))
        families = QFontDatabase.applicationFontFamilies(font_id)
        if families:
            application.setFont(QFont(families[0], 9))


def pretty(value):
    return json.dumps(value, ensure_ascii=False, indent=2)


def excess_line_breaks(body: str) -> tuple[int, int] | None:
    # Count a Windows line ending once. Some replies contain literal escape
    # sequences. Normalize only the copy used for counting.
    text = body.replace("\r\n", "\n").replace("\r", "\n")
    text = text.replace(r"\r\n", "\n").replace(r"\n", "\n")
    breaks = text.count("\n")
    if breaks:
        # Invisible format controls such as U+2063 can alternate with every
        # newline. Exclude them only from the count, preserving the message.
        characters = sum(not char.isspace() and unicodedata.category(char) != "Cf" for char in text)
        if breaks > characters:
            return breaks, characters
    return None


def catalog_rows(result):
    if isinstance(result, list):
        return result
    return result.get("data", result.get("models", [])) if isinstance(result, dict) else []


def model_id(row):
    slugs = row.get("slugs")
    return row.get("model") or row.get("id") or row.get("slug") or (
        slugs[0] if isinstance(slugs, list) and slugs else slugs if isinstance(slugs, str) else None)


def model_efforts(row):
    values = row.get("supportedReasoningEfforts", row.get("supported_reasoning_efforts", []))
    return [entry.get("reasoningEffort", entry.get("effort")) if isinstance(entry, dict) else entry
            for entry in values]


def context_range(row):
    value = row.get("contextWindowRange")
    if isinstance(value, dict):
        base, maximum = value.get("base"), value.get("max")
        if type(base) is int and type(maximum) is int and 0 < base < maximum <= 2**53 - 1:
            return base, maximum
    return None


def window_size(tokens):
    return f"{tokens // 1000}K" if tokens % 1000 == 0 else f"{tokens:,}"


def _page_next_cursor(result):
    if not isinstance(result, dict) or result.get("has_more") is False:
        return None
    cursor = result.get("next_cursor")
    return cursor if cursor is not None and cursor != "" else None


class JsonBackend(QObject):
    started = Signal()
    event = Signal(dict)
    error = Signal(str)
    exited = Signal()

    def __init__(self, node, script, parent=None, extra_args=None, wait_ready=False):
        super().__init__(parent)
        # Launchers (pythonw.exe, IDE runners, shortcuts) may leave a bundled or
        # unrelated python.exe first on PATH. Hand the audited interpreter to the
        # Node child so native Computer Use never selects that unrelated Python.
        if not getattr(sys, "frozen", False) and not os.environ.get("SCAPI_PYTHON"):
            executable = Path(sys.executable)
            sibling = executable.with_name("python.exe")
            os.environ["SCAPI_PYTHON"] = str(
                sibling if executable.name.lower() == "pythonw.exe" and sibling.is_file() else executable)
        self.node, self.script = node, str(script)
        self.process = QProcess(self)
        self.process.setProgram(node)
        self.process.setArguments([self.script, *(extra_args or [])])
        self.process.setWorkingDirectory(str(Path(script).parent.parent))
        self.wait_ready = wait_ready
        if not wait_ready:
            self.process.started.connect(self.started)
        self.process.readyReadStandardOutput.connect(self._read_stdout)
        self.process.readyReadStandardError.connect(self._read_stderr)
        self.process.errorOccurred.connect(lambda error: self.error.emit(self.process.errorString()))
        self.process.finished.connect(self._finished)
        self.buffer = bytearray()
        self.next_id = 0
        self.pending = {}

    def is_running(self):
        return self.process.state() != QProcess.ProcessState.NotRunning

    def start(self):
        if not self.is_running():
            self.buffer.clear()
            self.process.start()

    def request(self, op, args=None, callback=None):
        if self.process.state() != QProcess.ProcessState.Running:
            self.error.emit("后台尚未运行。请先初始化。")
            return None
        self.next_id += 1
        request_id = str(self.next_id)
        self.pending[request_id] = (op, callback)
        self.process.write((json.dumps({"id": request_id, "op": op, "args": args or {}},
                                       ensure_ascii=False) + "\n").encode("utf-8"))
        return request_id

    def _read_stdout(self):
        self.buffer.extend(bytes(self.process.readAllStandardOutput()))
        while b"\n" in self.buffer:
            raw, _, self.buffer = self.buffer.partition(b"\n")
            if not raw.strip():
                continue
            try:
                message = json.loads(raw.decode("utf-8"))
                if not isinstance(message, dict):
                    raise ValueError("JSON response must be an object")
            except (ValueError, UnicodeError) as exc:
                self.error.emit(f"后台协议错误：{exc}")
                continue
            if self.wait_ready and message.get("event") == "remote_ready":
                self.started.emit()
            elif "event" in message:
                self.event.emit(message)
            else:
                op, callback = self.pending.pop(str(message.get("id")), ("unknown", None))
                # Script failures have their own localized, payload-free notice.
                if message.get("ok") is not True and op != "role_scripts":
                    self.error.emit(f"{op}: {message.get('error', 'request failed')}")
                if callback:
                    callback(message)

    def _read_stderr(self):
        text = bytes(self.process.readAllStandardError()).decode("utf-8", errors="replace").strip()
        if text:
            self.error.emit(text)

    def _finished(self, exit_code, exit_status):
        self._read_stderr()
        self._read_stdout()
        status = ("normal" if exit_status == QProcess.ExitStatus.NormalExit else
                  "crash" if exit_status == QProcess.ExitStatus.CrashExit else "unknown")
        code = str(exit_code) if type(exit_code) is int else "unknown"
        self.error.emit(f"后台进程退出：exit_code={code}, exit_status={status}")
        for op, callback in list(self.pending.values()):
            if callback:
                callback({"ok": False, "error": f"后台退出，{op}结果未确认"})
        self.pending.clear()
        self.exited.emit()


class MainWindow(QMainWindow):
    def __init__(self, options, backend=None, voice_factory=VoiceController):
        super().__init__()
        self.options = options
        self.connection_settings = None
        self._history_dialog = None
        self._activity_session = None
        self._activity_episode = None
        self.preferences_path = Path(getattr(options, "preferences_path", "") or preferences_path())
        self.preferences = load_preferences(self.preferences_path)
        set_language(self.preferences.language)
        self.remote_mode = bool(getattr(options, "remote_config", ""))
        resources = resource_root()
        script = resources / ("shared/remote_frontend.mjs" if self.remote_mode else "host/backend.mjs")
        extra_args = ["--remote-config", options.remote_config] if self.remote_mode else []
        self.backend = backend or JsonBackend(options.node, script, self,
                                             extra_args=extra_args, wait_ready=self.remote_mode)
        self.initialized = False
        self.roles_started = False
        self.roles_pending = False
        self.game_connected = False
        self.game_target = None
        self.model_locked = False
        self.model_lock_phase = "idle"
        self.knowledge_mode = "official_standard"
        self._knowledge_mode_pending = False
        self.session_phase = None
        self._session_phase_revision = 0
        self._clear_victory()
        self._flow_action_pending = False
        self.session_terminal = False
        self.restart_available = False
        self._stop_pending = False
        self._restart_pending = False
        self._initialize_pending = False
        self._session_generation = 0
        self.transport_failed = False
        self._provider_retries = {}
        self._provider_retry_finished = deque(maxlen=1024)
        self._human_takeover_pending = False
        self.communication_cursor = None
        self.communication_pages = []
        self.communication_page_index = -1
        self.communication_generation = 0
        self.communication_loading = False
        self.communication_live = False
        self.communication_id = None
        self.communication_version = self.communication_pending = 0
        self.communication_legacy_updates = {}
        self.logged_in = False
        self._auth_phase = "signed_out"
        self._auth_generation = 0
        self._auth_command = None
        self._auth_retired = False
        self._auth_failure_message = ""
        self._init_requested = False
        self._closing = False
        self._allow_close = False
        self._approval_stopped = False
        self._approval_dialogs = {}
        self.models = []
        self.learning_cursor = None
        self.learning_pages = []
        self.learning_page_index = -1
        self.learning_loading = False
        self.learning_generation = 0
        self.experience_cursor = None
        self.experience_pages = []
        self.experience_page_index = -1
        self.experience_loading = False
        self.learning_rows = []
        self.learning_detail_generation = 0
        self.experience_generation = 0
        self.save_context_entries = []
        self.save_context_loading = False
        self.save_context_deleting = False
        self.save_context_binding = False
        self.save_context_generation = 0
        self.auto_context = None
        self.auto_save_files = []
        self.auto_save_files_total = 0
        self.auto_context_loading = False
        self.voice = voice_factory(directory=voice_data_directory() / "voice-recordings", parent=self)
        self._voice_accepting = False
        self._voice_config_path = voice_config_path(getattr(options, "voice_config", ""))
        self._voice_config_error = ""
        try:
            self.voice_config = load_voice_config(self._voice_config_path)
        except (VoiceError, OSError) as error:
            self.voice_config = DesktopConfig()
            self._voice_config_error = str(error)
        self.setWindowTitle("SCAPI Beta")
        self.resize(1050, 800)
        root = QWidget()
        layout = QVBoxLayout(root)
        self.application_name = QLabel("SCAPI Beta")
        self.application_name.setStyleSheet("font-size: 17px; font-weight: 600;")
        title = QHBoxLayout()
        title.addWidget(self.application_name)
        title.addStretch()
        self.openai_status_button = self.button("OpenAI 服务状态", self.open_openai_status, title)
        self.settings_button = self.button("设置…", self.open_settings, title)
        layout.addLayout(title)
        bar = QHBoxLayout()
        self.initialize_button = self.button("初始化后台", self.initialize, bar)
        self.login_button = self.button("ChatGPT 登录", self.login, bar)
        self.models_button = self.button("刷新可用模型", self.load_models, bar)
        self.stop_button = self.button("立即停止", self.stop, bar)
        layout.addLayout(bar)
        self.account_label = QLabel("未初始化 · 未启动模型或游戏")
        layout.addWidget(self.account_label)
        self.computer_use_label = QLabel("交流 Computer Use：未就绪 · 控制主机：交流 Agent 所在端（远程模式为笔记本）")
        layout.addWidget(self.computer_use_label)
        self.provider_retry_label = QLabel("")
        self.provider_retry_label.setVisible(False)
        layout.addWidget(self.provider_retry_label)
        self.device_login = QPlainTextEdit()
        self.device_login.setReadOnly(True)
        self.device_login.setMaximumHeight(90)
        self.device_login.setVisible(False)
        layout.addWidget(self.device_login)
        self.device_verification_url = ""
        self._device_user_code = ""
        self.device_browser_button = self.button("打开设备授权网页", self.open_device_login, layout)
        self.device_browser_button.setVisible(False)
        form = QFormLayout()
        self.role_widgets = {}
        self.context_boxes = {}
        self.context_ranges = {}
        self.context_receipts = {}
        for role, label in ROLES.items():
            row = QHBoxLayout()
            model, effort = ChoiceBox(), ChoiceBox()
            model.setMinimumWidth(260)
            model.add_ui_item("请选择模型")
            effort.add_ui_item("请选择推理强度")
            row.addWidget(model)
            row.addWidget(effort)
            box = QCheckBox()
            # Once locked, the label still carries live window confirmations.
            palette = box.palette()
            palette.setColor(QPalette.ColorGroup.Disabled, QPalette.ColorRole.WindowText,
                             palette.color(QPalette.ColorGroup.Active, QPalette.ColorRole.WindowText))
            box.setPalette(palette)
            self.context_boxes[role] = box
            row.addWidget(box)
            status = RoleActivityButton(self, role, label)
            row.addWidget(status)
            self.role_widgets[role] = (model, effort, status)
            model.currentIndexChanged.connect(lambda index, r=role: self.populate_efforts(r))
            effort.currentIndexChanged.connect(self.update_controls)
            form.addRow(QLabel(label), row)
        layout.addLayout(form)
        actions = QHBoxLayout()
        self.create_button = self.button("按所选配置创建三个角色", self.start_roles, actions)
        self.start_mission_button = self.button("开始本关", self.confirm_start_mission, actions)
        self.next_mission_button = self.button("进入下一关", self.continue_next_mission, actions)
        self.human_takeover_button = self.button("人工接管(局外)", self.enter_human_takeover, actions)
        self.end_human_takeover_button = self.button("结束接管并同步", self.exit_human_takeover, actions)
        layout.addLayout(actions)
        self.isolated_scope_checkbox = QCheckBox("独立知识库 Scope（自制/魔改地图隔离，不读写官方标准库）")
        self.isolated_scope_checkbox.setChecked(False)
        self.isolated_scope_checkbox.toggled.connect(self.toggle_knowledge_mode)
        layout.addWidget(self.isolated_scope_checkbox)
        self.game_label = QLabel("远程模式 · 将按实际加载画面自动准备本轮 API" if self.remote_mode else
                                 "将按实际加载画面自动准备本轮 API")
        layout.addWidget(self.game_label)
        self.tabs = TabWidget()
        self.chat = QPlainTextEdit()
        self.chat.setReadOnly(True)
        chat_page, chat_layout = self.page()
        chat_layout.addWidget(self.chat)
        self.draft = DraftEditor()
        self.draft.send_requested.connect(self.send)
        localize_placeholder(self.draft, "输入离散消息；支持多行，点击发送后交给交流角色。")
        self.draft.setMaximumHeight(110)
        chat_layout.addWidget(self.draft)
        voice_row = QHBoxLayout()
        self.voice_button = self.button("录音", self.toggle_voice, voice_row)
        self.voice_cancel_button = self.button("取消语音", self.cancel_voice, voice_row)
        self.voice_settings_button = self.button("Whisper Desktop 设置", self.configure_voice, voice_row)
        self.voice_label = QLabel("转录只进入草稿，修改后手动发送")
        voice_row.addWidget(self.voice_label, 1)
        chat_layout.addLayout(voice_row)
        self.send_button = self.button("发送给交流角色", self.send, chat_layout)
        self.tabs.addTab(chat_page, "交流")
        self._build_communication()
        self._build_learning()
        self._build_experience()
        self._build_save_contexts()
        self.script_library = ScriptLibraryPage(self)
        self.tabs.addTab(self.script_library, "脚本库")
        self.tabs.currentChanged.connect(self.script_library.sync)
        self.diagnostics = QPlainTextEdit()
        self.diagnostics.setReadOnly(True)
        self.diagnostics.setMaximumBlockCount(2000)
        localize_placeholder(self.diagnostics, "程序诊断；与玩家聊天分开显示。")
        splitter = QSplitter()
        splitter.setOrientation(Qt.Orientation.Vertical)
        splitter.addWidget(self.tabs)
        splitter.addWidget(self.diagnostics)
        splitter.setSizes([500, 120])
        layout.addWidget(splitter)
        self.setCentralWidget(root)
        self.backend.started.connect(self._backend_started)
        self.backend.event.connect(self.on_event)
        self.backend.error.connect(self._backend_error)
        self.backend.exited.connect(self._backend_exited)
        self.draft.textChanged.connect(self.update_controls)
        self.close_timer = QTimer(self)
        self.close_timer.setSingleShot(True)
        self.close_timer.timeout.connect(self._close_timeout)
        self.stop_timer = QTimer(self)
        self.stop_timer.setSingleShot(True)
        self.stop_timer.timeout.connect(self._stop_timeout)
        self.provider_retry_timer = QTimer(self)
        self.provider_retry_timer.setInterval(1000)
        self.provider_retry_timer.timeout.connect(self._render_provider_retries)
        self.voice.state_changed.connect(self._voice_state_changed)
        self.voice.transcript_ready.connect(self._voice_transcript)
        self.voice.failed.connect(self._voice_failed)
        if hasattr(self.voice, "limit_reached"):
            self.voice.limit_reached.connect(self._voice_limit_reached)
        if self._voice_config_error:
            self.voice_label.setText(self._voice_config_error)
        self.apply_preferences()
        self.update_controls()

    def apply_preferences(self):
        set_language(self.preferences.language)
        interface_font = QFont(QApplication.instance().font())
        interface_font.setPointSize(self.preferences.ui_font_size)
        self.setFont(interface_font)
        chat_font = QFont(interface_font)
        chat_font.setPointSize(self.preferences.chat_font_size)
        self.chat.setFont(chat_font)
        self.draft.setFont(chat_font)
        self.draft.send_mode = self.preferences.send_mode
        retranslate_children(self)
        self.script_library.retranslate()
        self.communication_details.setText(translate("显示详细信息"))
        self._redisplay_communication()
        for role in ROLES:
            self._render_context(role)
        self._render_provider_retries()
        self._render_device_login()
        self._render_auto_save_targets()
        for index, entry in enumerate(self.save_context_entries):
            item = self.save_context_list.item(index)
            if item is not None:
                item.setText(self._save_context_item_text(entry))
        self.isolated_scope_checkbox.setText(translate(
            "独立知识库 Scope（自制/魔改地图隔离，不读写官方标准库）"))
        self.update_controls()

    def open_openai_status(self):
        if not QDesktopServices.openUrl(QUrl("https://status.openai.com/")):
            self.diagnostic("无法打开浏览器，请访问 https://status.openai.com/ 。")

    def open_settings(self):
        if self._closing:
            return
        dialog = DesktopSettingsDialog(self.voice_config, self, preferences=self.preferences)
        dialog.voice_panel.setEnabled(not self.voice.active)
        dialog.history_button.setVisible(self.remote_mode)
        if self.remote_mode:
            dialog.history_button.clicked.connect(lambda: self.open_history(dialog))
        if self.connection_settings is not None:
            dialog.connection_button.setVisible(True)
            dialog.connection_button.setEnabled(not self.backend.is_running())
            dialog.connection_button.clicked.connect(self.edit_connection)
        if dialog.exec() != QDialog.DialogCode.Accepted:
            return
        config = dialog.config()
        try:
            if not self.voice.active and (config.program_path, config.model_path, config.language) != (
                    self.voice_config.program_path, self.voice_config.model_path, self.voice_config.language):
                self.save_voice_configuration(config)
            preferences = dialog.preferences()
            save_preferences(self.preferences_path, preferences)
        except (VoiceError, OSError, ValueError) as error:
            self.diagnostic(translate("无法保存设置。") + " " + str(error))
            QMessageBox.warning(self, translate("设置"), str(error))
            return
        self.preferences = preferences
        self.apply_preferences()

    def _history_ready(self):
        return (self._log_ready() and self.backend.is_running()
                and not self._stop_pending and not self._restart_pending)

    def open_history(self, parent):
        if self._history_dialog is not None or self._closing:
            return
        dialog = HistorySettingsDialog(parent, self.request, self._history_ready, self.font())
        self._history_dialog = dialog

        def finished():
            self._history_dialog = None
            dialog.retire()
            dialog.deleteLater()

        dialog.finished.connect(finished)
        dialog.open()
        dialog.refresh()

    def edit_connection(self):
        if self.connection_settings is None or self.backend.is_running() or self._closing:
            return
        try:
            config = self.connection_settings()
        except (OSError, ValueError) as error:
            QMessageBox.warning(self, translate("设置"), localize(str(error)))
            return
        if config:
            self.options.remote_config = config
            self.backend.process.setArguments([self.backend.script, "--remote-config", config])
            self.update_controls()

    @staticmethod
    def button(label, handler, layout):
        button = QPushButton(label)
        button.clicked.connect(handler)
        layout.addWidget(button)
        return button

    @staticmethod
    def page():
        widget = QWidget()
        return widget, QVBoxLayout(widget)

    def diagnostic(self, text):
        self.diagnostics.appendPlainText(localize(str(text)))

    def _backend_error(self, text):
        self.diagnostic(text)
        if not self.backend.is_running():
            self._init_requested = self._initialize_pending = False
        # A backend transport failure must release one-shot UI gates; otherwise
        # Start/Next/Knowledge controls remain disabled with no reply to clear them.
        self._flow_action_pending = False
        self._knowledge_mode_pending = False
        self.update_controls()

    def request(self, op, args=None, callback=None):
        generation = self._session_generation
        def received(response):
            if generation == self._session_generation and callback:
                callback(response)
        return self.backend.request(op, args, received if callback else None)

    def _can_reconnect_remote(self):
        return self.remote_mode and self.transport_failed and not self.backend.is_running() and not self._closing

    def initialize(self):
        if (self._closing or self._stop_pending or self._init_requested or
                self._initialize_pending or self._restart_pending):
            return
        if self._can_reconnect_remote() or (
                self.session_terminal and self.restart_available and not self.backend.is_running()):
            # A new frontend only establishes a connection. Its host still decides
            # whether the previous session has retired and a new one can start.
            self._reset_session_state()
        if self.transport_failed:
            return
        if self.session_terminal:
            if not self.restart_available:
                return
            self._restart_pending = True
            self.update_controls()
            if self.request("restart_session", {}, self._restarted) is None:
                self._restarted({"ok": False, "error": {"message": "restart_request_not_sent"}})
            return
        if self.initialized:
            return
        self._init_requested = True
        self._initialize_pending = True
        if self.remote_mode:
            self.account_label.setText("正在连接笔记本")
        self.update_controls()
        if self.backend.is_running():
            self._backend_started()
        else:
            self.backend.start()

    def _backend_started(self):
        self.game_target = None
        if not self._init_requested:
            return
        self._init_requested = False
        args = {}
        if not self.remote_mode and self.options.runtime_dir:
            args["runtime_dir"] = self.options.runtime_dir
        if not self.remote_mode and self.options.codex_executable:
            args["codex_executable"] = self.options.codex_executable
        if self.request("initialize", args, self._initialized) is None:
            self._initialized({"ok": False})
        self.update_controls()

    def _initialized(self, response):
        self._initialize_pending = False
        self.initialized = response.get("ok") is True
        if self.initialized:
            result = response.get("result") or {}
            activity = result.get("role_activity")
            identity = activity.get("session_id") if isinstance(activity, dict) else None
            self._activity_session = identity if isinstance(identity, str) and identity else None
            capability = result.get("communication_log")
            self.communication_live = isinstance(capability, dict) and capability.get("newest_first") is True
            self.communication_id = capability.get("communication_id") if self.communication_live else None
            self._show_latest_communication()
            self._computer_use_status(result.get("roles"))
            self._accept_model_lock(result.get("model_lock"))
            if self.remote_mode:
                self.game_label.setText("已连接笔记本 · 游戏 API 将按实际加载画面自动准备")
            if isinstance(result.get("logged_in", result.get("loggedIn")), bool):
                self.set_account(result)
            else:
                self.account_label.setText("已连接笔记本 · 正在检查 ChatGPT 登录状态" if self.remote_mode else
                                           "后台已初始化 · 正在检查登录状态；尚未启动模型或游戏")
                auth_generation = self._auth_generation
                def account_received(account_response):
                    if self._auth_generation == auth_generation and account_response.get("ok"):
                        self.set_account(account_response.get("result") or {})
                self.request("account", callback=account_received)
        elif self.remote_mode:
            self.account_label.setText("笔记本后台初始化未确认；请查看程序诊断")
        self.update_controls()

    def _restarted(self, response):
        self._restart_pending = False
        if response.get("ok") is not True or (response.get("result") or {}).get("status") != "session_reset":
            self.diagnostic("新会话未建立；旧会话保持停止，可重试。" + pretty(response))
            self.update_controls()
            return
        self._reset_session_state()
        self.game_label.setText("新会话已建立，请刷新模型并选择角色配置")
        self.initialize()

    def _reset_session_state(self):
        self._clear_activity(reset_session=True)
        self._clear_provider_retries()
        self._provider_retry_finished.clear()
        self._session_generation += 1
        self.session_terminal = self.restart_available = False
        self.initialized = self.transport_failed = False
        self._human_takeover_pending = False
        self.game_target = None
        self.roles_started = self.roles_pending = self.game_connected = False
        self.model_locked = False
        self.model_lock_phase = "setup"
        self.knowledge_mode = "official_standard"
        self._knowledge_mode_pending = False
        self.session_phase = None
        self._session_phase_revision = 0
        self._clear_victory()
        self._flow_action_pending = False
        self.isolated_scope_checkbox.blockSignals(True)
        self.isolated_scope_checkbox.setChecked(False)
        self.isolated_scope_checkbox.blockSignals(False)
        self.logged_in = False
        self._auth_generation += 1
        self._auth_phase = "signed_out"
        self._auth_command = None
        self._auth_failure_message = ""
        self._auth_retired = False
        self._clear_device_login()
        self._approval_stopped = False
        self._reset_pagination_state()
        self.models = []
        self.context_ranges.clear()
        self.context_receipts.clear()
        for role, box in self.context_boxes.items():
            box.setChecked(False)
            self._render_context(role)
        for model, effort, status in self.role_widgets.values():
            model.blockSignals(True)
            model.clear()
            model.add_ui_item("请选择模型")
            model.blockSignals(False)
            effort.clear()
            effort.add_ui_item("请选择推理强度")
            status.setText("未创建")

    def set_account(self, account):
        confirmed = bool(account.get("logged_in", account.get("loggedIn", False)))
        if confirmed:
            if self._auth_retired:
                return
            self.logged_in = True
            self._auth_generation += 1
            self._auth_command = None
            self._auth_phase = "signed_in"
            self._clear_device_login()
            self.account_label.setText("ChatGPT 已登录")
        else:
            self.logged_in = False
            if self._auth_phase not in {"starting", "waiting", "canceling", "verifying", "cancel_unconfirmed", "failed"}:
                self._auth_phase = "signed_out"
                self.account_label.setText(self._auth_failure_message or (
                    "已连接笔记本 · 尚未登录，请点击「ChatGPT 登录」" if self.remote_mode else "尚未登录 ChatGPT"))
        self.update_controls()

    def login(self):
        if (not self.initialized or self._closing or self.transport_failed or self.session_terminal or
                self.logged_in or self._auth_command):
            return
        if self._auth_phase == "waiting":
            self._cancel_auth()
            return
        if self._auth_phase not in {"signed_out", "failed"}:
            return
        self._auth_generation += 1
        generation = self._auth_generation
        self._auth_retired = False
        self._auth_failure_message = ""
        self._auth_phase = "starting"
        self._auth_command = "login"
        self.account_label.setText("正在发起 ChatGPT 登录…")
        self.update_controls()
        def received(response):
            if generation != self._auth_generation or self._closing or self._auth_retired:
                return
            self._auth_command = None
            if not response.get("ok"):
                self._auth_event({"phase": "failed", "message": self._auth_error(response, "登录请求失败")})
                return
            result = response.get("result") or {}
            if self.remote_mode:
                if (result.get("type") != "chatgptDeviceCode" or
                        not isinstance(result.get("verificationUrl"), str) or
                        not QUrl(result["verificationUrl"]).isValid() or
                        QUrl(result["verificationUrl"]).scheme() != "https" or
                        not isinstance(result.get("userCode"), str) or not result["userCode"]):
                    self._cancel_auth("远程登录未返回有效的设备授权信息")
                    return
                self._auth_phase = "waiting"
                self.account_label.setText("请在台式机浏览器打开下方链接并输入一次性码；完成本人授权后等待账号核实")
                self.device_verification_url = result["verificationUrl"]
                self._device_user_code = result["userCode"]
                self._render_device_login()
                self.device_login.setVisible(True)
                self.device_browser_button.setVisible(True)
                self.update_controls()
                return
            url = result.get("authUrl")
            if not url:
                self._cancel_auth("登录未返回可用的浏览器地址")
                return
            self._auth_phase = "waiting"
            self.account_label.setText("请在浏览器完成 ChatGPT 登录；关闭网页后可点击取消登录重试")
            self.update_controls()
            try:
                opened = QDesktopServices.openUrl(QUrl(url))
            except (RuntimeError, ValueError):
                opened = False
            if not opened:
                self._cancel_auth("无法打开登录浏览器，请重试")
        self.request("login", {"mode": "device_code"} if self.remote_mode else {}, callback=received)

    def _clear_device_login(self):
        self.device_login.clear()
        self.device_login.setVisible(False)
        self.device_verification_url = ""
        self._device_user_code = ""
        self.device_browser_button.setVisible(False)

    def _render_device_login(self):
        if self._device_user_code:
            self.device_login.setPlainText(translate("浏览器链接：") + self.device_verification_url +
                                           translate("\n一次性码：") + self._device_user_code)

    def open_device_login(self):
        if self._auth_phase != "waiting" or not self.device_verification_url or self.transport_failed:
            return
        try:
            opened = QDesktopServices.openUrl(QUrl(self.device_verification_url))
        except (RuntimeError, ValueError):
            opened = False
        if not opened:
            self.account_label.setText("无法打开浏览器，请复制上方链接到台式机浏览器；或取消后重试")

    @staticmethod
    def _auth_error(response, fallback):
        error = response.get("error")
        return str(error.get("message") or fallback) if isinstance(error, dict) else str(error or fallback)

    def _cancel_auth(self, reason=""):
        self._clear_device_login()
        self._auth_generation += 1
        generation = self._auth_generation
        self._auth_retired = True
        self._auth_phase = "canceling"
        self._auth_command = "cancel_login"
        if reason:
            self._auth_failure_message = reason
        self.account_label.setText((reason + "；" if reason else "") + "正在取消登录…")
        self.update_controls()
        def received(response):
            if generation != self._auth_generation or self._closing or self.logged_in or self._auth_phase == "signed_in":
                return
            self._auth_command = None
            result = response.get("result")
            status = result.get("status") if isinstance(result, dict) else None
            if response.get("ok") and status == "canceled":
                self._auth_event({"phase": "signed_out"})
            else:
                self._auth_event({"phase": "cancel_unconfirmed",
                                  "message": self._auth_error(response, "取消登录未确认")})
        self.request("cancel_login", callback=received)

    def _retire_auth(self, message):
        self._clear_device_login()
        self._auth_generation += 1
        self._auth_command = None
        if self._auth_phase in {"starting", "waiting", "canceling", "verifying", "cancel_unconfirmed"}:
            self._auth_retired = True
            self._auth_phase = "signed_out"
            self.logged_in = False
            self.account_label.setText(message)

    def _auth_event(self, event):
        phase = event.get("phase")
        message = event.get("message") or ""
        if phase in {"starting", "waiting"}:
            if self._auth_retired or self._auth_phase in {"canceling", "cancel_unconfirmed", "signed_in", "verifying"}:
                return
            self._auth_phase = phase
            self.account_label.setText(message or ("正在发起 ChatGPT 登录…" if phase == "starting" else
                                       "请在浏览器完成 ChatGPT 登录；关闭网页后可点击取消登录重试"))
        elif phase == "canceling":
            if self._auth_phase != "canceling":
                self._auth_generation += 1
                self._auth_command = None
            self._auth_retired = True
            self._auth_phase = phase
            self.account_label.setText((self._auth_failure_message + "；" if self._auth_failure_message else "") +
                                       (message or "正在取消登录…"))
        elif phase in {"signed_out", "failed", "cancel_unconfirmed"}:
            self._clear_device_login()
            self._auth_generation += 1
            self._auth_command = None
            self._auth_retired = True
            self._auth_phase = phase
            self.logged_in = False
            if phase == "failed":
                self._auth_failure_message = message or self._auth_failure_message or "登录失败，请重试"
            if phase == "cancel_unconfirmed":
                self.account_label.setText((self._auth_failure_message + "；" if self._auth_failure_message else "") +
                                           (message or "取消登录未确认"))
            else:
                self.account_label.setText(self._auth_failure_message or message or "尚未登录 ChatGPT，可重新登录")
        elif phase == "signed_in":
            if self._auth_retired:
                return
            self._auth_generation += 1
            generation = self._auth_generation
            self._auth_command = None
            if self.logged_in:
                self._auth_phase = phase
                self.account_label.setText("ChatGPT 已登录")
            else:
                self._auth_phase = "verifying"
                self.account_label.setText("正在核实 ChatGPT 账号…")
                def received(response):
                    if generation != self._auth_generation or self._closing:
                        return
                    account = response.get("result") or {}
                    if response.get("ok") and account.get("logged_in", account.get("loggedIn", False)):
                        self.set_account(account)
                    else:
                        self._auth_event({"phase": "failed", "message": self._auth_error(response, "账号登录尚未确认，请重试")})
                self.request("account", callback=received)
        self.update_controls()

    def load_models(self):
        if (self.model_locked or self.transport_failed or self.session_terminal or
                self.roles_pending or self.roles_started):
            return
        self.request("models", callback=self._models_response)

    def _models_response(self, response):
        if (not response.get("ok") or self.model_locked or self.transport_failed or self.session_terminal or
                self.roles_pending or self.roles_started):
            return
        self.models = [row for row in catalog_rows(response.get("result"))
                       if isinstance(row, dict) and model_id(row)]
        for role, (combo, _, _) in self.role_widgets.items():
            selected = combo.currentData()
            combo.blockSignals(True)
            combo.clear()
            combo.add_ui_item("请选择模型")
            for row in self.models:
                combo.addItem(row.get("displayName") or row.get("display_name") or model_id(row), model_id(row))
            index = combo.findData(selected)
            combo.setCurrentIndex(max(0, index))
            combo.blockSignals(False)
            self.populate_efforts(role)
        self.update_controls()

    def populate_efforts(self, role):
        combo, effort, _ = self.role_widgets[role]
        previous = effort.currentData()
        effort.blockSignals(True)
        effort.clear()
        effort.add_ui_item("请选择推理强度")
        row = next((row for row in self.models if model_id(row) == combo.currentData()), {})
        for value in dict.fromkeys(value for value in model_efforts(row) if isinstance(value, str) and value):
            effort.addItem(value, value)
        effort.setCurrentIndex(max(0, effort.findData(previous)))
        effort.blockSignals(False)
        sizes = context_range(row)
        choice = (combo.currentData(), *sizes) if sizes else None
        if not choice or choice != self.context_ranges.get(role):
            self.context_boxes[role].setChecked(False)
            self.context_receipts.pop(role, None)
        self.context_ranges[role] = choice
        self._render_context(role)
        self.update_controls()

    def _render_context(self, role):
        box = self.context_boxes[role]
        choice = self.context_ranges.get(role)
        label = translate("最大上下文窗口")
        if not choice:
            box.setText(label)
            box.setToolTip(translate("请选择支持扩展窗口的模型。若缺少窗口信息，请刷新可用模型。"))
            return
        _, base, maximum = choice
        sizes = f"{window_size(base)} → {window_size(maximum)}"
        tip = translate("使用此模型的最大上下文窗口。较长的对话可能增加用量和响应时间。")
        receipt = self.context_receipts.get(role)
        if receipt and box.isChecked():
            status = "待确认"
            size = window_size(maximum)
            actual = receipt.get("actual")
            if type(actual) is int and actual > 0:
                status = {"confirmed": "已确认", "mismatch": "窗口不符"}.get(receipt.get("status"), "已回报")
                tip = translate("有效输入窗口") + f" · {actual:,} tokens"
                if status != "已确认":
                    label = translate("有效输入")
                    size = f"{actual:,}"
            else:
                tip = translate("等待此角色的首份窗口用量回执。")
            box.setText(f"{label} {size} · {translate(status)}")
            tip = f"{sizes}\n{tip}"
        else:
            box.setText(f"{label} {sizes}")
        box.setToolTip(tip)

    def selections(self):
        return {role: {"model": combo.currentData(), "effort": effort.currentData(),
                       **({"use_max_context": True} if self.context_ranges.get(role)
                          and self.context_boxes[role].isChecked() else {})}
                for role, (combo, effort, _) in self.role_widgets.items()}

    def start_roles(self):
        if self.roles_pending or self.roles_started or self.transport_failed or self.session_terminal:
            return
        self.roles_pending = True
        self.starting_selections = self.selections()
        self.create_button.setEnabled(False)
        self.update_controls()
        self.request("start_roles", {"selections": self.starting_selections}, self._roles_response)

    def _roles_response(self, response):
        self.roles_pending = False
        if response.get("ok"):
            roles = (response.get("result") or {}).get("roles")
            self._computer_use_status(roles)
            self.roles_started = True
            for role, (_, _, status) in self.role_widgets.items():
                status.created()
                if self.context_boxes[role].isChecked():
                    state = roles.get(role) if isinstance(roles, dict) else None
                    context = state.get("context") if isinstance(state, dict) else None
                    self.context_receipts.setdefault(role, context if isinstance(context, dict) else {"status": "pending"})
                    self._render_context(role)
        else:
            self._clear_activity()
        self.update_controls()

    def _clear_activity(self, *, reset_session=False):
        self.script_library.invalidate()
        if reset_session:
            self._activity_session = self._activity_episode = None
        for _, _, status in self.role_widgets.values():
            status.clear_activity(reset_session=reset_session)

    def send(self):
        if not self.send_button.isEnabled():
            return
        text = self.draft.toPlainText().strip()
        if not text:
            return
        self.draft.clear()
        self.chat.appendPlainText(translate("你：") + text)
        def received(response):
            if not response.get("ok"):
                self.diagnostic("消息未确认送达；不会自动重发。原消息仍保留在聊天显示中。")
        self.request("send", {"text": text}, received)

    def stop(self):
        self._clear_activity(reset_session=True)
        self._clear_victory()
        self._clear_provider_retries()
        self._invalidate_loads()
        # Independent of outstanding send callbacks or ordinary UI work.
        if self._stop_pending:
            return
        self._restart_pending = False
        self._human_takeover_pending = False
        self._session_generation += 1
        self.session_terminal = self.backend.is_running() or self.initialized or self.transport_failed
        self.restart_available = False
        self._stop_pending = self.backend.is_running()
        self._initialize_pending = self._init_requested = False
        self._retire_approvals()
        self._retire_auth("登录操作已停止")
        self.cancel_voice()
        self.game_label.setText("正在停止；等待后台确认收尾" if self.backend.is_running() else
                                "后台未运行；语音已停止")
        self.update_controls()
        if self.backend.is_running():
            self._focus_game_for_stop()
            self.stop_timer.start(30000)
            if self.request("stop", callback=self._stopped) is None:
                self._stopped({"ok": False, "error": {"message": "stop_request_not_sent"}})

    def _focus_game_for_stop(self):
        target=getattr(self,"game_target",None)
        if self.remote_mode or target is None:
            return {"status":"not_applicable"}
        try:result=activate_exact_game(target)
        except Exception as error:result={"status":"activation_unconfirmed","reason":str(error)}
        self.diagnostic("停止窗口调度："+pretty(result))
        return result

    def _stopped(self, response):
        self.stop_timer.stop()
        self._stop_pending = False
        self._human_takeover_pending = False
        result = response.get("result") if isinstance(response.get("result"), dict) else {}
        error = response.get("error") if isinstance(response.get("error"), dict) else {}
        ok = response.get("ok") is True
        status = result.get("status")
        warnings = result.get("warnings", error.get("warnings"))
        if not isinstance(warnings, list):
            warnings = []
        persistence = result.get("persistence", error.get("persistence"))
        self.restart_available = ok and result.get("restart_allowed") is True
        self.diagnostic("停止结果：" + pretty(response))
        for warning in warnings[:16]:
            self.diagnostic("停止提示：" + pretty(warning))
        confirmed = ok and status in {"stopped", "stopped_with_warnings"}
        if confirmed:
            if warnings:
                message = "已停止；游戏收尾已确认，非关键提示见诊断"
            elif self.restart_available:
                message = "已停止，可点击「开始新会话」重新配置角色"
            elif "restart_allowed" not in result:
                message = "已收到停止回执；当前后台不支持新会话入口，游戏收尾以停止结果为准"
            else:
                message = "已停止；后台未提供新会话入口，游戏收尾以停止结果为准"
        elif not ok:
            message = "停止未确认；后台报告失败，请查看停止结果"
        elif status != "stopped":
            message = "停止尚未确认；请查看后台停止结果"
        elif "restart_allowed" not in result:
            message = "已收到停止回执；当前后台不支持新会话入口，游戏收尾以停止结果为准"
        else:
            message = "角色会话已停止；游戏收尾尚未确认，请查看停止结果"
        if confirmed:
            self._sync_stopped_role_labels(result.get("roles"))
            if isinstance(persistence, dict) and persistence.get("status") == "unavailable":
                self.diagnostic("停止时存档快照未确认：" + pretty(persistence))
        self.game_label.setText(message)
        self.update_controls()

    def _sync_stopped_role_labels(self, roles=None):
        if isinstance(roles, dict):
            for role, (_, _, status) in self.role_widgets.items():
                state = roles.get(role)
                if isinstance(state, dict) and state.get("phase"):
                    status.setText(str(state["phase"]))
                elif self.roles_started:
                    status.setText("stopped")
        elif self.roles_started:
            for _, _, status in self.role_widgets.values():
                status.setText("stopped")

    def _stop_timeout(self):
        if not self._stop_pending:
            return
        self.stop_timer.stop()
        self._stop_pending = False
        self._human_takeover_pending = False
        self.restart_available = False
        self.game_label.setText("停止回执超时；停止结果未确认")
        self.diagnostic("停止请求尚未取得回执；不会把超时当作已停止。可重试立即停止以读取后台结果。")
        self.update_controls()

    def configure_voice(self):
        if self.voice.active or self._closing:
            return
        dialog = DesktopSettingsDialog(self.voice_config, self)
        if dialog.exec() != QDialog.DialogCode.Accepted:
            return
        try:
            self.save_voice_configuration(dialog.config())
        except (VoiceError, OSError, ValueError) as error:
            self._voice_failed(str(error))

    def save_voice_configuration(self, config):
        config = resolve_desktop_config(config)
        save_voice_config(self._voice_config_path, config)
        self.voice_config = config
        self.voice_label.setText("Whisper Desktop 已配置；录音后转录到草稿")

    def toggle_voice(self):
        if self._closing:
            return
        if self.voice.state == "recording":
            self.voice.stop()
            return
        if self.voice.active:
            return
        if not self.voice_config.program_path or not self.voice_config.model_path:
            if not self._voice_config_path.exists():
                self.voice_config = discover_whisper()
            if not self.voice_config.program_path or not self.voice_config.model_path:
                self.configure_voice()
                if not self.voice_config.program_path or not self.voice_config.model_path:
                    return
        self._voice_accepting = True
        try:
            self.voice.start(self.voice_config)
        except (VoiceError, OSError, RuntimeError, ValueError) as error:
            self._voice_failed(str(error))

    def cancel_voice(self):
        self._voice_accepting = False
        self.voice.cancel()

    def _voice_state_changed(self, state):
        self.voice_button.setText({"recording": "结束录音并转录", "transcribing": "正在转录…"}.get(state, "录音"))
        self.voice_label.setText({"recording": "正在录音 · 最长2分钟", "transcribing": "Whisper Desktop 本地转录中"}.get(
            state, "转录只进入草稿，修改后手动发送"))
        self.update_controls()

    def _voice_transcript(self, text):
        if not self._voice_accepting or self._closing:
            return
        self._voice_accepting = False
        if not isinstance(text, str) or not text.strip():
            return
        # Append at the end, preserving both the existing draft and edits made
        # while the isolated worker was running. No backend message is sent.
        from PySide6.QtGui import QTextCursor
        cursor = self.draft.textCursor()
        cursor.movePosition(QTextCursor.MoveOperation.End)
        cursor.insertText(("\n" if self.draft.toPlainText() else "") + text.strip())
        self.draft.setTextCursor(cursor)
        self.voice_label.setText("转录已加入草稿，请检查改字后手动发送")
        self.update_controls()

    def _voice_failed(self, message):
        self._voice_accepting = False
        self.voice_label.setText("语音失败：" + str(message))
        self.diagnostic("Whisper Desktop：" + str(message))
        self.update_controls()

    def _voice_limit_reached(self, message):
        self.voice_label.setText("录音已达到2分钟，正在转录已有内容")
        self.diagnostic("Whisper Desktop：" + str(message))

    def toggle_knowledge_mode(self, checked):
        target = "isolated_scope" if checked else "official_standard"
        if target == self.knowledge_mode:
            return
        if (not self.initialized or self.model_locked or self.game_connected
                or self.session_terminal or self.transport_failed or self._knowledge_mode_pending):
            self.isolated_scope_checkbox.blockSignals(True)
            self.isolated_scope_checkbox.setChecked(self.knowledge_mode == "isolated_scope")
            self.isolated_scope_checkbox.blockSignals(False)
            return
        self._knowledge_mode_pending = True
        self._clear_activity()
        self.update_controls()
        def received(response):
            self._knowledge_mode_pending = False
            result = response.get("result") or {}
            if response.get("ok") is True and result.get("knowledge_mode") in {"official_standard", "isolated_scope"}:
                self.knowledge_mode = result["knowledge_mode"]
                # Official and isolated views must never mix; drop any page that
                # was rendered under the previous mode before it can be mistaken
                # for the new mode's notes.
                self._clear_experience_view()
            else:
                self.diagnostic("切换知识库模式未确认：" + pretty(response))
            self.isolated_scope_checkbox.blockSignals(True)
            self.isolated_scope_checkbox.setChecked(self.knowledge_mode == "isolated_scope")
            self.isolated_scope_checkbox.blockSignals(False)
            self.update_controls()
        if self.request("set_knowledge_mode", {"mode": target}, received) is None:
            self._knowledge_mode_pending = False
            self.isolated_scope_checkbox.blockSignals(True)
            self.isolated_scope_checkbox.setChecked(self.knowledge_mode == "isolated_scope")
            self.isolated_scope_checkbox.blockSignals(False)
            self.diagnostic("切换知识库模式请求未发送；已恢复当前模式")
            self.update_controls()

    def confirm_start_mission(self):
        if (not self.initialized or self.session_terminal or self.transport_failed
                or self._flow_action_pending or self.session_phase != "briefing_wait"):
            return
        self._flow_action_pending = True
        requested_revision = self._session_phase_revision
        self.update_controls()
        def received(response):
            self._flow_action_pending = False
            result = response.get("result") or {}
            if response.get("ok") is True:
                if isinstance(result.get("phase"), str):
                    self.session_phase = result["phase"]
                    self._session_phase_revision += 1
                self.game_label.setText("已确认开始本关，等待战术与操作角色就绪")
            else:
                if isinstance(result.get("phase"), str):
                    self.session_phase = result["phase"]
                    self._session_phase_revision += 1
                elif self._session_phase_revision == requested_revision:
                    # No authoritative post-click phase arrived. Do not leave a
                    # stale briefing_wait button enabled after a rejected click.
                    self.session_phase = None
                self.diagnostic("确认开始本关未通过：" + pretty(response))
            self.update_controls()
        if self.request("confirm_start", {}, received) is None:
            self._flow_action_pending = False
            self.diagnostic("确认开始本关请求未发送；按钮已恢复")
            self.update_controls()

    def _clear_victory(self):
        self._victory_identity = None
        self._next_mission_ready = False

    @staticmethod
    def _victory_key(session):
        if session.get("phase") != "victory_wait":
            return None
        episode, generation, run = (session.get(k) for k in ("episode_id", "generation", "run_ref"))
        if not all(isinstance(value, str) and value for value in (episode, generation)):
            return None
        # A restored victory can explicitly have a null run after worker retirement.
        if "run_ref" not in session or (run is not None and not (isinstance(run, str) and run)):
            return None
        return episode, generation, run

    def _can_continue_next_mission(self):
        return (self._read_ready() and not self._flow_action_pending and not self._stop_pending
                and not self._restart_pending and not self._human_takeover_pending
                and self.session_phase == "victory_wait" and self._next_mission_ready)

    def _review_completed(self, event):
        # A review can finish after a restart. It can update readiness for
        # the current victory, never establish a phase or supersede a receipt.
        session = event.get("session")
        if (self.session_phase != "victory_wait" or self._victory_identity is None
                or not isinstance(session, dict) or self._victory_key(session) != self._victory_identity):
            return
        review = session.get("experience_finalize")
        if any(key in event and event[key] != session[key] for key in ("episode_id", "run_ref")):
            return
        if isinstance(review, dict) and "review_id" in event and event["review_id"] != review.get("review_id"):
            return
        self._next_mission_ready = session.get("next_mission_ready") is True
        self.update_controls()

    def continue_next_mission(self):
        if not self._can_continue_next_mission():
            return
        self._flow_action_pending = True
        requested_revision = self._session_phase_revision
        self.update_controls()
        def received(response):
            self._flow_action_pending = False
            result = response.get("result") or {}
            if self._session_phase_revision == requested_revision:
                self._clear_victory()
                if isinstance(result.get("phase"), str):
                    self.session_phase = result["phase"]
                    self._session_phase_revision += 1
                elif response.get("ok") is not True:
                    # A rejected continue must not keep offering the next level.
                    self.session_phase = None
            if response.get("ok") is True:
                self.game_label.setText("已确认进入下一关，正在收尾旧局并导航")
            else:
                self.diagnostic("进入下一关未通过：" + pretty(response))
            self.update_controls()
        if self.request("continue_next_mission", {}, received) is None:
            self._flow_action_pending = False
            self.diagnostic("进入下一关请求未发送；按钮已恢复")
            self.update_controls()

    def _human_takeover_base_ready(self):
        stopped = (self.session_terminal or self.session_phase in {"stopped", "closed", "ended"}
                   or self.model_lock_phase in {"stopped", "stopping", "cleanup_unconfirmed"})
        return (self.initialized and self.roles_started and not self._closing and not stopped
                and not self._stop_pending and not self.transport_failed
                and not self._human_takeover_pending)

    def _human_takeover_allowed(self):
        return self._human_takeover_base_ready() and (
            self.session_phase in OUTSIDE_GAMEPLAY_PHASES or
            (self.session_phase == "player_control" and not self.game_connected))

    @staticmethod
    def _human_takeover_result_phase(result):
        if not isinstance(result, dict):
            return None
        phase = result.get("phase")
        if isinstance(phase, str):
            return phase
        session = result.get("session")
        if isinstance(session, dict) and isinstance(session.get("phase"), str):
            return session["phase"]
        return None

    def enter_human_takeover(self):
        if not self._human_takeover_allowed():
            return
        self._human_takeover_pending = True
        self.game_label.setText("正在进入局外人工接管…")
        self.update_controls()
        def received(response):
            self._human_takeover_pending = False
            if self.session_terminal or self.transport_failed or self._closing:
                self.update_controls()
                return
            result = self._response_result(response)
            if not isinstance(result, dict):
                result = {}
            accepted = response.get("ok") is True and result.get("status") in (None, "accepted")
            phase = self._human_takeover_result_phase(result)
            if accepted:
                self.session_phase = phase if phase is not None else HUMAN_TAKEOVER_PHASE
                self._session_phase_revision += 1
                self.game_label.setText(PHASE_LABELS.get(self.session_phase, "已进入人工接管（局外）"))
                self.diagnostic("人工接管已进入：" + pretty(result))
            else:
                if phase is not None:
                    self.session_phase = phase
                    self._session_phase_revision += 1
                self.game_label.setText("进入人工接管未确认；可重试")
                self.diagnostic("进入人工接管未通过：" + pretty(response))
            self.update_controls()
        if self.request("enter_human_takeover", {}, received) is None:
            self._human_takeover_pending = False
            self.game_label.setText("进入人工接管请求未发送；请先初始化后台")
            self.update_controls()

    def exit_human_takeover(self):
        if not (self._human_takeover_base_ready() and self.session_phase == HUMAN_TAKEOVER_PHASE):
            return
        self._human_takeover_pending = True
        self.game_label.setText("正在结束人工接管并同步…")
        self.update_controls()
        def received(response):
            self._human_takeover_pending = False
            if self.session_terminal or self.transport_failed or self._closing:
                self.update_controls()
                return
            result = self._response_result(response)
            if not isinstance(result, dict):
                result = {}
            accepted = response.get("ok") is True and result.get("status") in (None, "accepted")
            phase = self._human_takeover_result_phase(result)
            if accepted:
                self.session_phase = phase if phase is not None else "menu"
                self._session_phase_revision += 1
                self.game_label.setText("已结束人工接管并同步，可重新开始本关")
                self.diagnostic("人工接管已结束：" + pretty(result))
            else:
                if phase is not None:
                    self.session_phase = phase
                    self._session_phase_revision += 1
                self.game_label.setText("结束人工接管未确认；请重试")
                self.diagnostic("结束人工接管未通过：" + pretty(response))
            self.update_controls()
        if self.request("exit_human_takeover", {}, received) is None:
            self._human_takeover_pending = False
            self.game_label.setText("结束接管请求未发送；请先初始化后台")
            self.update_controls()

    def _accept_model_lock(self, state):
        if not isinstance(state, dict) or not isinstance(state.get("locked"), bool):
            return
        self.model_lock_phase = str(state.get("phase", "unknown"))
        self.model_locked = state["locked"]
        # An ended session must be replaced, never silently resumed from old UI state.
        if self.model_lock_phase in {"stopped", "closed", "ended", "terminal"}:
            self._clear_activity(reset_session=True)
            self.session_terminal = True
            self.game_label.setText("本次会话已结束，请重新启动客户端建立新会话")
        if self.transport_failed:
            self.model_locked = True

    @staticmethod
    def _page_next_cursor(result):
        return _page_next_cursor(result)

    @staticmethod
    def _response_result(response):
        result = response.get("result")
        return {} if result is None else result

    @staticmethod
    def _page_entries(result):
        if isinstance(result, list):
            return result
        if not isinstance(result, dict):
            return []
        rows = result.get("entries", result.get("items", result.get("data", [])))
        return rows if isinstance(rows, list) else []

    def _page_is_empty(self, result):
        if self._page_entries(result):
            return False
        return not (isinstance(result, dict) and result.get("record_fragment"))

    @staticmethod
    def _page_text(index, total, has_more=False):
        if not total or not 0 <= index < total:
            return "第 0 / 0 页"
        suffix = "（后面还有）" if has_more else ""
        return f"第 {index + 1} / {total} 页{suffix}"

    @staticmethod
    def _communication_notice(result):
        fragment = result.get("record_fragment") if isinstance(result, dict) else None
        if isinstance(fragment, dict) and not fragment.get("complete"):
            return "超大单条记录按连续片段显示；点击下一页查看后续，正文未截断"
        if isinstance(fragment, dict):
            return "超大单条记录的最后片段；全部片段可依次查看"
        return "最新消息在上，每页最多32条"

    def _communication_label_text(self, index, total, result, has_more=False):
        notice = self._communication_notice(result)
        if self.communication_pending > self.communication_version or self.communication_legacy_updates:
            notice += " · 有更新，刷新可回到最新消息"
        return self._page_text(index, total, has_more=has_more) + " · " + notice

    def _read_ready(self):
        return (self.initialized and not self._closing and not self.transport_failed and not self.session_terminal
                and self.model_lock_phase not in {"stopping", "cleanup_unconfirmed"})

    def _log_ready(self):
        return self.initialized and not self._closing and not self.transport_failed

    def _invalidate_loads(self):
        self.learning_generation += 1
        self.experience_generation += 1
        self.communication_generation += 1
        self.communication_legacy_updates.clear()
        self.communication_pending = self.communication_version
        self.save_context_generation += 1
        self.learning_loading = self.experience_loading = self.communication_loading = False
        self.save_context_loading = self.save_context_deleting = self.save_context_binding = False
        self.auto_context_loading = False

    def _reset_pagination_state(self):
        self._invalidate_loads()
        self._human_takeover_pending = False
        self.learning_detail_generation += 1
        self.learning_cursor = self.experience_cursor = self.communication_cursor = None
        self.learning_pages = []
        self.experience_pages = []
        self.communication_pages = []
        self.communication_live = False
        self.communication_id = None
        self.communication_version = self.communication_pending = 0
        self.learning_page_index = self.experience_page_index = self.communication_page_index = -1
        self.learning_rows = []
        self.learning_list.blockSignals(True)
        self.learning_list.clear()
        self.learning_list.blockSignals(False)
        self.learning_json.clear()
        self.experience_json.clear()
        self.communication_json.clear()
        self.learning_page_label.setText(self._page_text(-1, 0))
        self.experience_page_label.setText(self._page_text(-1, 0))
        self.communication_label.setText(self._communication_label_text(-1, 0, None))
        self.save_context_entries = []
        self.save_context_list.blockSignals(True)
        self.save_context_list.clear()
        self.save_context_list.blockSignals(False)
        self.save_context_detail.clear()
        self.save_context_summary_label.setText("未刷新")
        self.auto_context = None
        self.auto_save_files = []
        self.auto_save_files_total = 0
        self._render_auto_save_targets()
        self._render_auto_save_status()

    def _build_communication(self):
        page, layout = self.page()
        bar = QHBoxLayout()
        self.communication_refresh = self.button("刷新交流记录", lambda: self.load_communication(False), bar)
        self.communication_prev = self.button("上一页", self.prev_communication, bar)
        self.communication_next = self.button("下一页", lambda: self.load_communication(True), bar)
        self.communication_details = QCheckBox()
        self.communication_details.toggled.connect(self._redisplay_communication)
        bar.addWidget(self.communication_details)
        layout.addLayout(bar)
        self.communication_label = QLabel(self._communication_label_text(-1, 0, None))
        self.communication_label.setWordWrap(True)
        layout.addWidget(self.communication_label)
        self.communication_json = QPlainTextEdit()
        self.communication_json.setReadOnly(True)
        localize_placeholder(self.communication_json, "按页查看角色之间的完整交流记录；每页32条。")
        layout.addWidget(self.communication_json)
        self.communication_page = page
        self.tabs.addTab(page, "交流记录")
        self.tabs.currentChanged.connect(self._show_latest_communication)
        self.communication_json.verticalScrollBar().valueChanged.connect(self._communication_scrolled)

    def _communication_scrolled(self, value):
        if value == 0 and (self.communication_pending > self.communication_version or self.communication_legacy_updates):
            QTimer.singleShot(0, self, self._show_latest_communication)

    def _redisplay_communication(self):
        if self.communication_pages:
            scroll = self.communication_json.verticalScrollBar()
            position = scroll.value()
            self._render_communication_page()
            scroll.setValue(position)

    def _communication_tab_active(self):
        return self.tabs.currentWidget() is self.communication_page

    def _reset_communication_pagination(self, communication_id=None):
        # Rotation is scoped to the communication pager: learning, experience
        # and save-context views keep their caches and selections.
        self.communication_generation += 1
        self.communication_loading = False
        self.communication_id = communication_id
        self.communication_version = self.communication_pending = 0
        self.communication_legacy_updates.clear()
        self.communication_cursor = None
        self.communication_pages = []
        self.communication_page_index = -1
        self.communication_json.clear()
        self.communication_label.setText(self._page_text(-1, 0) + " · 新关卡已开始，交流记录已重置")
        self.update_controls()

    def _retry_stale_communication(self, retried, communication_id=None):
        self._reset_communication_pagination(communication_id)
        if retried:
            self.communication_loading = False
            self.communication_label.setText(
                self._page_text(-1, 0) + " · 交流记录游标仍失效，已停止自动重试，请手动刷新")
            self.diagnostic("交流记录游标再次失效；已停止自动重试，避免无限刷新。")
            self.update_controls()
            return
        self._refresh_communication(retried=True)

    def _following_communication(self):
        return (self.communication_page_index <= 0 and self.communication_json.verticalScrollBar().value() == 0
                and not self.communication_json.textCursor().hasSelection())

    def _show_latest_communication(self):
        if (not self._read_ready() or self._stop_pending or self._restart_pending
                or self.communication_loading or not self._communication_tab_active()):
            return
        if not self.communication_pages:
            self._refresh_communication()
        elif self.communication_pending > self.communication_version or self.communication_legacy_updates:
            if not self._following_communication():
                index = self.communication_page_index
                self.communication_label.setText(self._communication_label_text(
                    index, len(self.communication_pages), self.communication_pages[index],
                    has_more=self.communication_cursor is not None))
            elif self.communication_live:
                self._fetch_communication_page(None, automatic=True)
            else:
                self._apply_legacy_notices()

    def _communication_changed(self, event):
        if not self._read_ready() or self._stop_pending or self._restart_pending:
            return
        if self.communication_live:
            version = event.get("version")
            if (event.get("communication_id") != self.communication_id or type(version) is not int
                    or version <= self.communication_pending):
                return
            self.communication_pending = version
        else:
            # An older Host only pushes final/timeout notices. Keep them while
            # a manual forward crawl is in flight, without repeating that crawl.
            identity, status = event.get("message_id"), event.get("status")
            if (not isinstance(identity, str) or not identity or f"route_{status}" not in COMMUNICATION_STATES
                    or not isinstance(event.get("text"), str)):
                return
            self.communication_legacy_updates[identity] = {
                **{k: v for k, v in event.items() if k not in ("event", "status")}, "type": f"route_{status}"}
        self._show_latest_communication()

    def _communication_body(self, result):
        fragment = result.get("record_fragment")
        items = result.get("items", [])
        if fragment:
            if "fields" not in fragment:
                return fragment["text"]
            items = [{**fragment["fields"], "text": fragment["text"], "receipts": result["order"][0]["receipts"]}]
        records = []
        for item in items:
            receipts = item.get("receipts") or []
            state = (receipts[-1] if receipts else item).get("type")
            sender, target = item.get("from"), item.get("to")
            stamp = item.get("created_at_utc") or item.get("at_utc") or ""
            if re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z", stamp):
                stamp = stamp[:19].replace("T", " ") + " UTC"
            heading = " · ".join(filter(None, (stamp,
                translate(ALERT_ROLES.get(sender, sender)) + " → " + translate(ALERT_ROLES.get(target, target)),
                translate(COMMUNICATION_STATES.get(state, state or "")))))
            record = heading + "\n" + item.get("text", "")
            if self.communication_details.isChecked():
                metadata = {k: v for k, v in item.items() if k != "text"}
                record += "\n" + pretty(metadata)
            records.append(record)
        return "\n\n".join(records)

    def _render_communication_page(self):
        index = self.communication_page_index
        if not 0 <= index < len(self.communication_pages):
            self.communication_label.setText(self._communication_label_text(-1, 0, None))
            self.update_controls()
            return
        result = self.communication_pages[index]
        self.communication_json.setPlainText(self._communication_body(result))
        self.communication_label.setText(self._communication_label_text(
            index, len(self.communication_pages), result, has_more=self.communication_cursor is not None))
        self.update_controls()

    @staticmethod
    def _legacy_communication_pages(collected):
        # Legacy pages contain raw lifecycle rows in oldest-first order.
        # Keep consecutive pieces of one oversized row in reading order.
        by_id, groups, fragments = {}, [], []
        for page in collected:
            if page.get("record_fragment"):
                if not page["record_fragment"].get("continued") or not fragments:
                    fragments = []
                    groups.append(fragments)
                fragments.append(page)
            for item in page.get("items", []):
                identity = item.get("message_id")
                if identity and identity in by_id:
                    by_id[identity].setdefault("receipts", []).append(
                        {key: value for key, value in item.items() if key != "text"})
                else:
                    row = dict(item)
                    groups.append(row)
                    if identity:
                        by_id[identity] = row
        pages = []
        for group in reversed(groups):
            if isinstance(group, list):
                pages.extend(group)
            else:
                if not pages or pages[-1].get("record_fragment") or len(pages[-1]["items"]) >= 32:
                    pages.append({"items": []})
                pages[-1]["items"].append(group)
        return pages or [{"items": []}]

    def _apply_legacy_notices(self):
        for identity, notice in self.communication_legacy_updates.items():
            prior = next((row for page in self.communication_pages for row in page.get("items", [])
                          if row.get("message_id") == identity), None)
            if prior is not None:
                if (prior.get("receipts") or [prior])[-1].get("type") != notice["type"]:
                    prior.setdefault("receipts", []).append({k: v for k, v in notice.items() if k != "text"})
            else:
                first = self.communication_pages[0]
                if first.get("record_fragment") or len(first["items"]) >= 32:
                    first = {"items": []}
                    self.communication_pages.insert(0, first)
                first["items"].insert(0, notice)
        self.communication_legacy_updates.clear()
        self._render_communication_page()

    def _finish_communication_refresh(self, generation, collected, continuation):
        if generation != self.communication_generation:
            return
        self.communication_pages = self._legacy_communication_pages(collected)
        self.communication_page_index = 0
        self.communication_cursor = continuation
        self.communication_loading = False
        self._render_communication_page()
        self._show_latest_communication()

    def _crawl_communication(self, generation, cursor, collected, seen, retried=False):
        if generation != self.communication_generation:
            return
        args = {"limit": 32}
        if cursor is not None:
            args["cursor"] = cursor
        def received(response):
            if generation != self.communication_generation:
                return
            if response.get("ok") is not True:
                self.communication_loading = False
                self.update_controls()
                return
            result = self._response_result(response)
            if isinstance(result, dict) and result.get("stale_cursor") is True:
                self._retry_stale_communication(retried)
                return
            collected.append(result)
            next_cursor = self._page_next_cursor(result)
            if next_cursor is None:
                self._finish_communication_refresh(generation, collected, None)
                return
            if next_cursor in seen:
                self._finish_communication_refresh(generation, collected, None)
                return
            if len(collected) >= MAX_AUTO_PAGES:
                self._finish_communication_refresh(generation, collected, next_cursor)
                return
            seen.add(next_cursor)
            self._crawl_communication(generation, next_cursor, collected, seen, retried)
        if self.request("communication_log", args, received) is None:
            if generation == self.communication_generation:
                self.communication_loading = False
                self.update_controls()

    def _refresh_communication(self, retried=False):
        if self.communication_live:
            self._fetch_communication_page(None, retried)
            return
        self.communication_generation += 1
        generation = self.communication_generation
        self.communication_loading = True
        self.update_controls()
        self._crawl_communication(generation, None, [], set(), retried)

    def _fetch_communication_page(self, cursor, retried=False, automatic=False):
        self.communication_generation += 1
        generation = self.communication_generation
        self.communication_loading = True
        self.update_controls()
        args = {"limit": 32}
        if cursor is not None:
            args["cursor"] = cursor
        cached = {}
        if self.communication_live:
            args["newest_first"] = True
            if automatic:
                cached = {row["sequence"]: row for row in self.communication_pages[0]["items"]}
                args["known_sequences"] = list(cached)

        def received(response):
            if generation != self.communication_generation:
                return
            self.communication_loading = False
            if response.get("ok") is not True:
                self.communication_label.setText("交流记录更新失败，请手动刷新")
                self.update_controls()
                return
            result = self._response_result(response)
            if result.get("stale_cursor") is True:
                self._retry_stale_communication(retried, result.get("communication_id"))
                return
            if automatic and (not self._following_communication() or not self._communication_tab_active()):
                self.update_controls()
                self._show_latest_communication()
                return
            if self.communication_live:
                if result.get("communication_id") != self.communication_id:
                    self.communication_label.setText("交流记录更新失败，请手动刷新")
                    self.update_controls()
                    return
                if not result.get("record_fragment"):
                    cached.update({row["sequence"]: row for row in result["items"]})
                    result["items"] = [{**cached[ref["sequence"]], "receipts": ref["receipts"]}
                                       for ref in result["order"]]
                if cursor is None:
                    self.communication_version = result["version"]
                    self.communication_pages = []
            self.communication_pages.append(result)
            self.communication_page_index = len(self.communication_pages) - 1
            next_cursor = self._page_next_cursor(result)
            self.communication_cursor = None if next_cursor == cursor else next_cursor
            self._render_communication_page()
            self._show_latest_communication()

        if self.request("communication_log", args, received) is None:
            if generation == self.communication_generation:
                self.communication_loading = False
                self.update_controls()

    def load_communication(self, next_page=False):
        if self.communication_loading or self._stop_pending or self._restart_pending or not self._log_ready():
            return
        if next_page:
            if 0 <= self.communication_page_index < len(self.communication_pages) - 1:
                self.communication_page_index += 1
                self._render_communication_page()
                return
            if self.communication_cursor is not None:
                self._fetch_communication_page(self.communication_cursor)
            return
        self._refresh_communication()

    def prev_communication(self):
        if self.communication_loading or self._stop_pending or self._restart_pending or not self._log_ready():
            return
        if 0 < self.communication_page_index < len(self.communication_pages):
            self.communication_page_index -= 1
            self._render_communication_page()
            self._show_latest_communication()

    def _build_learning(self):
        from PySide6.QtWidgets import QListWidget
        page, layout = self.page()
        bar = QHBoxLayout()
        self.learning_refresh = self.button("刷新已学习对象", lambda: self.load_learning(False), bar)
        self.learning_prev = self.button("上一页", self.prev_learning, bar)
        self.learning_next = self.button("下一页", lambda: self.load_learning(True), bar)
        self.learning_page_label = QLabel(self._page_text(-1, 0))
        bar.addWidget(self.learning_page_label)
        layout.addLayout(bar)
        self.learning_list = QListWidget()
        self.learning_list.currentRowChanged.connect(self.learning_selected)
        self.learning_json = QPlainTextEdit()
        self.learning_json.setReadOnly(True)
        layout.addWidget(self.learning_list)
        layout.addWidget(self.learning_json)
        self.tabs.addTab(page, "学习资料")

    def _render_learning_page(self):
        index = self.learning_page_index
        if not 0 <= index < len(self.learning_pages):
            self.learning_page_label.setText(self._page_text(-1, 0))
            self.update_controls()
            return
        self.learning_detail_generation += 1
        result = self.learning_pages[index]
        self.learning_json.setPlainText(pretty(result))
        self.learning_rows = self._page_entries(result)
        self.learning_list.blockSignals(True)
        try:
            self.learning_list.clear()
            for row in self.learning_rows:
                if isinstance(row, dict):
                    label = str(row.get("name") or row.get("label") or row.get("token") or
                                row.get("knowledge_token") or "已识别对象")
                    if "learning_status" in row:
                        label += " · " + str(row["learning_status"])
                    elif "fully_known" in row:
                        label += " · fully_known=" + str(row["fully_known"])
                    elif "status" in row:
                        label += " · " + str(row["status"])
                    self.learning_list.addItem(label)
                else:
                    self.learning_list.addItem(str(row))
            self.learning_list.setCurrentRow(-1)
        finally:
            self.learning_list.blockSignals(False)
        self.learning_page_label.setText(self._page_text(
            index, len(self.learning_pages), has_more=self.learning_cursor is not None))
        self.update_controls()

    def _finish_learning_refresh(self, generation, collected, continuation, trim=False):
        if generation != self.learning_generation:
            return
        pages = list(collected)
        if trim and len(pages) > 1:
            while len(pages) > 1 and self._page_is_empty(pages[-1]):
                pages.pop()
        self.learning_pages = pages
        self.learning_page_index = len(pages) - 1
        self.learning_cursor = continuation
        self.learning_loading = False
        self._render_learning_page()

    def _crawl_learning(self, generation, cursor, collected, seen):
        if generation != self.learning_generation:
            return
        args = {"limit": 32}
        if cursor is not None:
            args["cursor"] = cursor
        def received(response):
            if generation != self.learning_generation:
                return
            if response.get("ok") is not True:
                self.learning_loading = False
                self.update_controls()
                return
            result = self._response_result(response)
            collected.append(result)
            next_cursor = self._page_next_cursor(result)
            if next_cursor is None:
                self._finish_learning_refresh(generation, collected, None, trim=True)
                return
            if next_cursor in seen:
                self._finish_learning_refresh(generation, collected, None)
                return
            if len(collected) >= MAX_AUTO_PAGES:
                self._finish_learning_refresh(generation, collected, next_cursor)
                return
            seen.add(next_cursor)
            self._crawl_learning(generation, next_cursor, collected, seen)
        if self.request("learning_list", args, received) is None:
            if generation == self.learning_generation:
                self.learning_loading = False
                self.update_controls()

    def _refresh_learning(self):
        self.learning_generation += 1
        generation = self.learning_generation
        self.learning_loading = True
        self.update_controls()
        self._crawl_learning(generation, None, [], set())

    def _fetch_learning_page(self, cursor):
        self.learning_generation += 1
        generation = self.learning_generation
        self.learning_loading = True
        self.update_controls()
        def received(response):
            if generation != self.learning_generation:
                return
            self.learning_loading = False
            if response.get("ok") is True:
                result = self._response_result(response)
                self.learning_pages.append(result)
                self.learning_page_index = len(self.learning_pages) - 1
                next_cursor = self._page_next_cursor(result)
                self.learning_cursor = None if next_cursor == cursor else next_cursor
                self._render_learning_page()
            else:
                self.update_controls()
        if self.request("learning_list", {"limit": 32, "cursor": cursor}, received) is None:
            if generation == self.learning_generation:
                self.learning_loading = False
                self.update_controls()

    def load_learning(self, next_page=False):
        if self.learning_loading or self.transport_failed or not self._read_ready():
            return
        if next_page:
            if 0 <= self.learning_page_index < len(self.learning_pages) - 1:
                self.learning_page_index += 1
                self._render_learning_page()
                return
            if self.learning_cursor is not None:
                self._fetch_learning_page(self.learning_cursor)
            return
        self._refresh_learning()

    def prev_learning(self):
        if self.learning_loading or self.transport_failed or not self._read_ready():
            return
        if 0 < self.learning_page_index < len(self.learning_pages):
            self.learning_page_index -= 1
            self._render_learning_page()

    def _learning_response(self, response):
        if not response.get("ok"):
            return
        result = self._response_result(response)
        self.learning_loading = False
        self.learning_pages = [result]
        self.learning_page_index = 0
        self.learning_cursor = self._page_next_cursor(result)
        self._render_learning_page()

    def learning_selected(self, index):
        self.learning_detail_generation += 1
        generation = self.learning_detail_generation
        if not 0 <= index < len(self.learning_rows):
            return
        row = self.learning_rows[index]
        token = (row.get("token") or row.get("knowledge_token")) if isinstance(row, dict) else None
        if token:
            def received(response):
                if generation == self.learning_detail_generation:
                    self.learning_json.setPlainText(pretty(response.get("result", response)))
            self.request("learning_detail", {"token": token},
                                 received)
        else:
            self.learning_json.setPlainText(pretty(row))

    def _build_experience(self):
        page, layout = self.page()
        bar = QHBoxLayout()
        self.experience_role = ChoiceBox()
        for role, label in ROLES.items():
            self.experience_role.add_ui_item(label, role)
        self.experience_role.currentIndexChanged.connect(self._experience_role_changed)
        bar.addWidget(self.experience_role)
        self.experience_scope = ChoiceBox()
        self.experience_scope.add_ui_item("全部笔记", "all")
        self.experience_scope.add_ui_item("全局通用", "global")
        self.experience_scope.add_ui_item("本关临时", "episode")
        self.experience_scope.currentIndexChanged.connect(self._experience_scope_changed)
        bar.addWidget(self.experience_scope)
        self.experience_refresh = self.button("刷新此角色经验", lambda: self.load_experience(False), bar)
        self.experience_prev = self.button("上一页", self.prev_experience, bar)
        self.experience_next = self.button("下一页", lambda: self.load_experience(True), bar)
        self.experience_page_label = QLabel(self._page_text(-1, 0))
        bar.addWidget(self.experience_page_label)
        layout.addLayout(bar)
        self.experience_json = QPlainTextEdit()
        self.experience_json.setReadOnly(True)
        layout.addWidget(self.experience_json)
        self.tabs.addTab(page, "角色经验")

    def _clear_experience_view(self):
        self.experience_generation += 1
        self.experience_loading = False
        self.experience_cursor = None
        self.experience_pages = []
        self.experience_page_index = -1
        if hasattr(self, "experience_json"):
            self.experience_json.clear()
            self.experience_page_label.setText(self._page_text(-1, 0))
            self.update_controls()

    def _experience_role_changed(self):
        self._clear_experience_view()

    def _experience_scope_changed(self):
        self._clear_experience_view()
        if hasattr(self, "experience_json") and self.experience_refresh.isEnabled():
            self.load_experience(False)

    def _render_experience_page(self):
        index = self.experience_page_index
        if not 0 <= index < len(self.experience_pages):
            self.experience_page_label.setText(self._page_text(-1, 0))
            self.update_controls()
            return
        self.experience_json.setPlainText(pretty(self.experience_pages[index]))
        self.experience_page_label.setText(self._page_text(
            index, len(self.experience_pages), has_more=self.experience_cursor is not None))
        self.update_controls()

    def _experience_args(self):
        args = {"role": self.experience_role.currentData(), "limit": 32}
        scope = self.experience_scope.currentData()
        if scope and scope != "all":
            args["scope"] = scope
        return args

    @staticmethod
    def _experience_budget_retry(result, cursor, retried):
        if not isinstance(result, dict) or result.get("status") != "budget_required":
            return None
        required = result.get("required_text_budget_bytes")
        if isinstance(required, bool) or not isinstance(required, int):
            return None
        if not 1 <= required <= MAX_EXPERIENCE_TEXT_BUDGET_BYTES:
            return None
        return None if cursor in retried else required

    def _finish_experience_refresh(self, generation, collected, continuation, trim=False):
        if generation != self.experience_generation:
            return
        pages = list(collected)
        if trim and len(pages) > 1:
            while len(pages) > 1 and self._page_is_empty(pages[-1]):
                pages.pop()
        self.experience_pages = pages
        self.experience_page_index = len(pages) - 1
        self.experience_cursor = continuation
        self.experience_loading = False
        self._render_experience_page()

    def _crawl_experience(self, generation, cursor, collected, seen, base_args, budget_retried=None):
        if generation != self.experience_generation:
            return
        budget_retried = set() if budget_retried is None else budget_retried
        args = dict(base_args)
        if cursor is not None:
            args["cursor"] = cursor
        def received(response):
            if generation != self.experience_generation:
                return
            if response.get("ok") is not True:
                self.experience_loading = False
                self.update_controls()
                return
            result = self._response_result(response)
            required = self._experience_budget_retry(result, cursor, budget_retried)
            if required is not None:
                budget_retried.add(cursor)
                retry_args = dict(base_args)
                if cursor is not None:
                    retry_args["cursor"] = cursor
                retry_args["text_budget_bytes"] = required
                if self.request("experience_list", retry_args, received) is None:
                    if generation == self.experience_generation:
                        self.experience_loading = False
                        self.update_controls()
                return
            collected.append(result)
            next_cursor = self._page_next_cursor(result)
            if next_cursor is None:
                self._finish_experience_refresh(generation, collected, None, trim=True)
                return
            if next_cursor in seen:
                self._finish_experience_refresh(generation, collected, None)
                return
            if len(collected) >= MAX_AUTO_PAGES:
                self._finish_experience_refresh(generation, collected, next_cursor)
                return
            seen.add(next_cursor)
            self._crawl_experience(generation, next_cursor, collected, seen, base_args, budget_retried)
        if self.request("experience_list", args, received) is None:
            if generation == self.experience_generation:
                self.experience_loading = False
                self.update_controls()

    def _refresh_experience(self):
        self.experience_generation += 1
        generation = self.experience_generation
        base_args = self._experience_args()
        self.experience_loading = True
        self.update_controls()
        self._crawl_experience(generation, None, [], set(), base_args)

    def _fetch_experience_page(self, cursor):
        self.experience_generation += 1
        generation = self.experience_generation
        base_args = self._experience_args()
        self.experience_loading = True
        self.update_controls()
        args = dict(base_args)
        args["cursor"] = cursor
        budget_retried = set()
        def received(response):
            if generation != self.experience_generation:
                return
            if response.get("ok") is not True:
                self.experience_loading = False
                self.update_controls()
                return
            result = self._response_result(response)
            required = self._experience_budget_retry(result, cursor, budget_retried)
            if required is not None:
                budget_retried.add(cursor)
                retry_args = dict(base_args)
                retry_args["cursor"] = cursor
                retry_args["text_budget_bytes"] = required
                if self.request("experience_list", retry_args, received) is None:
                    if generation == self.experience_generation:
                        self.experience_loading = False
                        self.update_controls()
                return
            self.experience_loading = False
            self.experience_pages.append(result)
            self.experience_page_index = len(self.experience_pages) - 1
            next_cursor = self._page_next_cursor(result)
            self.experience_cursor = None if next_cursor == cursor else next_cursor
            self._render_experience_page()
        if self.request("experience_list", args, received) is None:
            if generation == self.experience_generation:
                self.experience_loading = False
                self.update_controls()

    def load_experience(self, next_page=False):
        if self.experience_loading or self.transport_failed or not self._log_ready():
            return
        if next_page:
            if 0 <= self.experience_page_index < len(self.experience_pages) - 1:
                self.experience_page_index += 1
                self._render_experience_page()
                return
            if self.experience_cursor is not None:
                self._fetch_experience_page(self.experience_cursor)
            return
        self._refresh_experience()

    def prev_experience(self):
        if self.experience_loading or self.transport_failed or not self._log_ready():
            return
        if 0 < self.experience_page_index < len(self.experience_pages):
            self.experience_page_index -= 1
            self._render_experience_page()

    def _experience_response(self, response):
        if response.get("ok"):
            result = self._response_result(response)
            self.experience_loading = False
            self.experience_pages = [result]
            self.experience_page_index = 0
            self.experience_cursor = self._page_next_cursor(result)
            self._render_experience_page()

    def _build_save_contexts(self):
        from PySide6.QtWidgets import QListWidget
        page, layout = self.page()
        self.auto_save_status_label = QLabel(self._auto_save_status_text())
        self.auto_save_status_label.setWordWrap(True)
        layout.addWidget(self.auto_save_status_label)
        auto_row = QHBoxLayout()
        auto_row.addWidget(QLabel("绑定目标 .sng 存档："))
        self.auto_save_target_combo = QComboBox()
        self.auto_save_target_combo.setMinimumWidth(420)
        self.auto_save_target_combo.currentIndexChanged.connect(self.update_controls)
        auto_row.addWidget(self.auto_save_target_combo, 1)
        self.bind_auto_save_button = self.button("绑定到所选存档", self.bind_auto_save, auto_row)
        layout.addLayout(auto_row)
        self._render_auto_save_targets()
        bar = QHBoxLayout()
        self.save_context_refresh = self.button("刷新存档列表", self.load_save_contexts, bar)
        self.save_context_delete = self.button("删除选中上下文", self.delete_selected_save_context, bar)
        self.save_context_summary_label = QLabel("未刷新")
        bar.addWidget(self.save_context_summary_label)
        layout.addLayout(bar)
        body = QHBoxLayout()
        self.save_context_list = QListWidget()
        self.save_context_list.currentRowChanged.connect(self.save_context_selected)
        body.addWidget(self.save_context_list, 1)
        self.save_context_detail = QPlainTextEdit()
        self.save_context_detail.setReadOnly(True)
        localize_placeholder(self.save_context_detail, "选择左侧存档上下文查看详情。")
        body.addWidget(self.save_context_detail, 1)
        layout.addLayout(body)
        self.tabs.addTab(page, "存档管理")

    @staticmethod
    def _auto_save_preview(value, limit=160):
        text = " ".join(str(value).split())
        return text if len(text) <= limit else text[:limit - 1] + "…"

    def _auto_save_status_text(self):
        context = self.auto_context
        if not isinstance(context, dict):
            return "暂无最近结束对局的自动上下文"
        outcome = {"normal": "正常结束", "abnormal": "异常中断"}.get(
            context.get("outcome"), "结束状态未知")
        reason = context.get("reason")
        reason_text = str(reason).strip() if reason not in (None, "") else ""
        ended = context.get("ended_at_utc") or context.get("updated_at_utc") or "时间未知"
        count = context.get("snapshot_count")
        if isinstance(count, bool) or not isinstance(count, int) or count < 0:
            count = 0
        first = f"最近结束对局：{ended} · {outcome}"
        if reason_text:
            first += f"（{reason_text}）"
        first += f" · 快照 {count} 个"
        if context.get("worker_closed") is True:
            first += " · 角色已关闭"
        lines = [first]
        mission = context.get("mission_summary")
        if mission not in (None, ""):
            lines.append("任务：" + self._auto_save_preview(mission))
        briefing = context.get("briefing_preview")
        if briefing not in (None, ""):
            lines.append("简报：" + self._auto_save_preview(briefing))
        bound_key = context.get("bound_save_key")
        if isinstance(bound_key, str) and bound_key:
            bound_line = "绑定状态：已绑定至 " + bound_key
            bound_at = context.get("bound_at_utc")
            if bound_at not in (None, ""):
                bound_line += f"（{bound_at}）"
            lines.append(bound_line)
        else:
            lines.append("绑定状态：未绑定")
        return "\n".join(lines)

    def _render_auto_save_status(self, notice=""):
        text = self._auto_save_status_text()
        self.auto_save_status_label.setText((notice + "\n" if notice else "") + text)

    @staticmethod
    def _auto_save_target_text(entry):
        save_key = entry.get("save_key")
        save_name = entry.get("save_name")
        stamp = entry.get("modified_at_utc") or translate("修改时间未知")
        tag = translate("已有上下文（将覆盖）" if entry.get("has_context_bundle") is True else "无上下文")
        prefix = f"{save_name} · " if save_name not in (None, "") else ""
        return f"{prefix}{save_key} · {stamp} · {tag}"

    def _render_auto_save_targets(self):
        previous = self.auto_save_target_combo.currentData()
        self.auto_save_target_combo.blockSignals(True)
        try:
            self.auto_save_target_combo.clear()
            for entry in self.auto_save_files:
                save_key = entry.get("save_key")
                if isinstance(save_key, str) and save_key:
                    self.auto_save_target_combo.addItem(self._auto_save_target_text(entry), save_key)
            if self.auto_save_target_combo.count() == 0:
                self.auto_save_target_combo.addItem(translate("暂无可用 .sng 存档"), None)
            elif isinstance(previous, str) and previous:
                index = self.auto_save_target_combo.findData(previous)
                if index >= 0:
                    self.auto_save_target_combo.setCurrentIndex(index)
        finally:
            self.auto_save_target_combo.blockSignals(False)

    def _selected_auto_save_target(self):
        if not hasattr(self, "auto_save_target_combo"):
            return None
        save_key = self.auto_save_target_combo.currentData()
        if not isinstance(save_key, str) or not save_key:
            return None
        for entry in self.auto_save_files:
            if entry.get("save_key") == save_key:
                return entry
        return {"save_key": save_key}

    def _confirm_bind_auto_save(self, target):
        save_key = target.get("save_key") if isinstance(target, dict) else ""
        save_name = target.get("save_name") if isinstance(target, dict) else ""
        label = save_name or save_key or "所选存档"
        lines = [
            "确认将最近结束对局的自动上下文绑定到以下星际争霸 .sng 存档？",
            "",
            f"{label}（{save_key}）",
            "",
        ]
        if isinstance(target, dict) and target.get("has_context_bundle") is True:
            lines.append("警告：所选目标已有上下文存档，绑定后会覆盖该上下文存档。")
        else:
            lines.append("所选目标尚无上下文存档，将新增一份 Agent 上下文存档。")
        lines.append("本操作不会修改或删除星际争霸 .sng 存档文件"
                     "（.sng 原档不会被修改）；所有磁盘读写都由后台执行。")
        lines.append("")
        lines.append("确认绑定？")
        answer = QMessageBox.question(
            self,
            translate("绑定自动上下文"),
            "\n".join(translate(line) for line in lines),
            QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No,
            QMessageBox.StandardButton.No,
        )
        return answer == QMessageBox.StandardButton.Yes or answer is True

    def bind_auto_save(self):
        target = self._selected_auto_save_target()
        if (not isinstance(self.auto_context, dict) or target is None or self.save_context_loading
                or self.auto_context_loading or self.save_context_binding or self.save_context_deleting
                or self.transport_failed or not self._log_ready()):
            return
        save_key = target.get("save_key")
        if not isinstance(save_key, str) or not save_key:
            self._render_auto_save_status("绑定失败：所选存档缺少 save_key")
            return
        if not self._confirm_bind_auto_save(target):
            self.save_context_summary_label.setText("已取消绑定；未发送绑定请求")
            self.update_controls()
            return
        self.save_context_generation += 1
        generation = self.save_context_generation
        self.save_context_binding = True
        self.save_context_summary_label.setText("正在绑定自动上下文到所选存档…")
        self.update_controls()
        def received(response):
            if generation != self.save_context_generation:
                return
            self.save_context_binding = False
            result = self._response_result(response)
            if not isinstance(result, dict):
                result = {}
            status = result.get("status")
            if response.get("ok") is True and status == "bound":
                bound_key = result.get("save_key")
                if not isinstance(bound_key, str) or not bound_key:
                    bound_key = save_key
                context = result.get("auto_context")
                if isinstance(context, dict):
                    self.auto_context = context
                elif isinstance(self.auto_context, dict):
                    updated = dict(self.auto_context)
                    updated["bound_save_key"] = bound_key
                    bound_at = result.get("updated_at_utc") or result.get("saved_at_utc")
                    if bound_at not in (None, ""):
                        updated["bound_at_utc"] = bound_at
                    for field in ("snapshot_count", "snapshot_names", "mission_summary", "briefing_preview"):
                        if field in result:
                            updated[field] = result[field]
                    self.auto_context = updated
                self._render_auto_save_status("绑定成功：已绑定至 " + bound_key)
                self.update_controls()
                self.refresh_save_contexts("已绑定至 " + bound_key)
                return
            if status == "not_found":
                reason = result.get("reason")
                detail = "not_found；" + str(reason) if reason not in (None, "") else "not_found"
                self._render_auto_save_status("绑定失败：未找到所选存档或可用自动上下文（" + detail +
                                              "）；请刷新存档列表后重试")
                self.save_context_summary_label.setText(
                    "绑定失败（not_found）：未找到所选存档或可用自动上下文；列表保持不变")
            elif response.get("ok") is not True:
                self.diagnostic("绑定自动上下文失败：" + pretty(response))
                self._render_auto_save_status("绑定失败：后台请求失败；详细原因见程序诊断")
                self.save_context_summary_label.setText("绑定失败；列表保持不变")
            else:
                self._render_auto_save_status(f"绑定未确认（状态：{status}）；列表保持不变")
                self.save_context_summary_label.setText("绑定未确认；列表保持不变")
            self.update_controls()
        if self.request("save_context_bind_auto", {"save_key": save_key}, received) is None:
            if generation == self.save_context_generation:
                self.save_context_binding = False
                self._render_auto_save_status("绑定请求未发送；请先初始化后台")
                self.save_context_summary_label.setText("绑定请求未发送；请先初始化后台")
                self.update_controls()

    @staticmethod
    def _save_context_item_text(entry):
        sng_exists = entry.get("sng_exists") if isinstance(entry, dict) else None
        tag = translate("[原档已删]" if sng_exists is False else "[有效]" if sng_exists is True else "[状态未知]")
        if not isinstance(entry, dict):
            return tag + " " + str(entry)
        profile = entry.get("profile_name")
        profile_text = str(profile).strip() if profile not in (None, "") else ""
        save_name = entry.get("save_name") or entry.get("save_key") or translate("未命名存档")
        stamp = entry.get("saved_at_utc") or entry.get("updated_at_utc") or translate("时间未知")
        parts = [tag]
        if profile_text:
            parts.append(profile_text)
        parts.append(str(save_name))
        parts.append(str(stamp))
        return " · ".join(parts)

    def _render_save_context_list(self):
        self.save_context_list.blockSignals(True)
        try:
            self.save_context_list.clear()
            for entry in self.save_context_entries:
                self.save_context_list.addItem(self._save_context_item_text(entry))
            self.save_context_list.setCurrentRow(-1)
        finally:
            self.save_context_list.blockSignals(False)
        self.save_context_detail.clear()

    def _selected_save_context(self):
        if not hasattr(self, "save_context_list"):
            return None
        index = self.save_context_list.currentRow()
        if 0 <= index < len(self.save_context_entries):
            entry = self.save_context_entries[index]
            return entry if isinstance(entry, dict) else None
        return None

    def save_context_selected(self, index):
        entry = self._selected_save_context()
        self.save_context_detail.setPlainText(pretty(entry) if entry is not None else "")
        self.update_controls()

    def _save_context_summary_text(self, result, notice=""):
        total = result.get("total", len(self.save_context_entries)) if isinstance(result, dict) else len(
            self.save_context_entries)
        if isinstance(total, bool) or not isinstance(total, int) or total < 0:
            total = len(self.save_context_entries)
        missing = sum(1 for entry in self.save_context_entries if entry.get("sng_exists") is False)
        parts = [notice] if notice else []
        parts.append(f"共 {total} 个上下文存档")
        parts.append(f"原档已删 {missing} 个")
        if isinstance(result, dict) and result.get("has_more") is True:
            parts.append("列表最多显示 200 个")
        return " · ".join(parts)

    def load_save_contexts(self):
        self.refresh_save_contexts()

    def refresh_save_contexts(self, notice=""):
        self._refresh_save_contexts(notice)

    def _request_auto_save_status(self, generation):
        answered = False
        def received(response):
            nonlocal answered
            answered = True
            if generation != self.save_context_generation:
                return
            self.auto_context_loading = False
            if response.get("ok") is not True:
                self.auto_context = None
                self.auto_save_files = []
                self.auto_save_files_total = 0
                self._render_auto_save_targets()
                self._render_auto_save_status()
                self.diagnostic("自动上下文状态读取失败：" + pretty(response))
                self.update_controls()
                return
            result = self._response_result(response)
            if not isinstance(result, dict):
                result = {}
            context = result.get("auto_context")
            self.auto_context = context if isinstance(context, dict) else None
            rows = result.get("save_files")
            if not isinstance(rows, list):
                rows = result.get("entries")
            self.auto_save_files = ([entry for entry in rows if isinstance(entry, dict)]
                                    if isinstance(rows, list) else [])
            total = result.get("save_files_total")
            if total is None:
                total = result.get("total")
            self.auto_save_files_total = (total if isinstance(total, int) and not isinstance(total, bool)
                                          and total >= 0 else len(self.auto_save_files))
            self._render_auto_save_targets()
            self._render_auto_save_status()
            self.update_controls()
        try:
            request_id = self.request("save_context_auto_status",
                                      {"limit": 200, "offset": 0, "query": ""}, received)
        except Exception as error:
            request_id = None
            self.diagnostic("自动上下文状态请求未发送：" + str(error))
        if request_id is None and not answered and generation == self.save_context_generation:
            self.auto_context_loading = False
            self.auto_context = None
            self.auto_save_files = []
            self.auto_save_files_total = 0
            self._render_auto_save_targets()
            self._render_auto_save_status()
            self.update_controls()

    def _refresh_save_contexts(self, notice=""):
        if (self.save_context_loading or self.save_context_deleting or self.save_context_binding
                or self.transport_failed or not self._log_ready()):
            return
        self.save_context_generation += 1
        generation = self.save_context_generation
        self.save_context_loading = True
        self.auto_context_loading = True
        self.save_context_summary_label.setText((notice + "；" if notice else "") + "正在刷新存档列表…")
        self.update_controls()
        def received(response):
            if generation != self.save_context_generation:
                return
            self.save_context_loading = False
            if response.get("ok") is not True:
                self.save_context_summary_label.setText(
                    (notice + "；" if notice else "") + "刷新失败；请查看程序诊断后重试")
                self.update_controls()
                return
            result = self._response_result(response)
            self.save_context_entries = [entry for entry in self._page_entries(result) if isinstance(entry, dict)]
            self._render_save_context_list()
            self.save_context_summary_label.setText(self._save_context_summary_text(result, notice))
            self.update_controls()
        self._request_auto_save_status(generation)
        if self.request("save_context_list", {"limit": 200}, received) is None:
            if generation == self.save_context_generation:
                self.save_context_loading = False
                self.save_context_summary_label.setText(
                    (notice + "；" if notice else "") + "刷新请求未发送；请先初始化后台")
                self.update_controls()

    def _confirm_delete_save_context(self, entry):
        name = entry.get("save_name") or entry.get("save_key") or "所选上下文"
        answer = QMessageBox.question(
            self,
            translate("删除 Agent 上下文存档"),
            translate("仅删除 Agent 上下文存档（不会删除星际原版 .sng 存档），确认删除？\n\n") + str(name),
            QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No,
            QMessageBox.StandardButton.No,
        )
        return answer == QMessageBox.StandardButton.Yes or answer is True

    def delete_selected_save_context(self):
        entry = self._selected_save_context()
        if (entry is None or self.save_context_loading or self.save_context_deleting
                or self.save_context_binding or self.transport_failed or not self._log_ready()):
            return
        save_key = entry.get("save_key")
        if not isinstance(save_key, str) or not save_key:
            self.save_context_summary_label.setText("所选存档缺少 save_key，无法删除")
            return
        if not self._confirm_delete_save_context(entry):
            self.save_context_summary_label.setText("已取消删除；未发送删除请求")
            self.update_controls()
            return
        self.save_context_generation += 1
        generation = self.save_context_generation
        self.auto_context_loading = False
        self.save_context_deleting = True
        self.save_context_summary_label.setText("正在删除所选上下文存档…")
        self.update_controls()
        def received(response):
            if generation != self.save_context_generation:
                return
            self.save_context_deleting = False
            result = self._response_result(response)
            if response.get("ok") is True and result.get("deleted") is True:
                self.save_context_entries = [entry for entry in self.save_context_entries
                                             if entry.get("save_key") != save_key]
                self._render_save_context_list()
                self.save_context_summary_label.setText("已删除所选上下文存档；正在刷新列表…")
                self.update_controls()
                self._refresh_save_contexts("已删除所选上下文存档")
                return
            if response.get("ok") is not True:
                message = "删除失败；列表保持不变"
            else:
                status = result.get("status")
                message = (f"删除未完成（{status}）；列表保持不变" if status in {"not_found", "rejected"}
                           else "删除未完成；列表保持不变")
            self.save_context_summary_label.setText(message)
            self.update_controls()
        if self.request("save_context_delete", {"save_key": save_key}, received) is None:
            if generation == self.save_context_generation:
                self.save_context_deleting = False
                self.save_context_summary_label.setText("删除请求未发送；请先初始化后台")
                self.update_controls()

    def on_event(self, event):
        kind = event.get("event")
        role = event.get("role")
        if self.transport_failed:
            if kind == "diagnostic":
                self.diagnostic(pretty(event))
            return
        if kind == "role_activity":
            if (isinstance(role, str) and role in ROLES and self._read_ready()
                    and self._activity_session and event.get("session_id") == self._activity_session
                    and (self.roles_started or self.roles_pending) and not self._knowledge_mode_pending):
                self.role_widgets[role][2].receive(event)
            return
        if kind == "model_overloaded":
            if (isinstance(role, str) and role in ROLES
                    and not (self.session_terminal or self._stop_pending or self._closing)):
                self.chat.appendPlainText(translate(
                    "【系统提示】{role}的模型服务已满载，正在等待重试。"
                ).format(role=translate(ALERT_ROLES[role])))
            return
        if kind == "provider_retry_status":
            self._provider_retry_event(event)
            return
        if kind == "role_context":
            receipt = event.get("context")
            choice = self.context_ranges.get(role)
            if (not self.session_terminal and (self.roles_started or self.roles_pending) and choice
                    and self.context_boxes[role].isChecked() and isinstance(receipt, dict)
                    and receipt.get("requested") == choice[2]):
                self.context_receipts[role] = receipt
                self._render_context(role)
                self.diagnostic(pretty(event))
            return
        if kind == "game_target":
            self.game_target = event.get("process") if not self.remote_mode else None
            return
        if kind == "status" and event.get("phase") == "experience_finalize_completed":
            self._review_completed(event)
            self.diagnostic(pretty(event))
            return
        self._accept_model_lock(event.get("model_lock"))
        if kind == "remote_disconnected":
            self._clear_activity(reset_session=True)
            self._clear_victory()
            self._clear_provider_retries()
            self.game_target = None
            self._session_generation += 1
            self._invalidate_loads()
            self._human_takeover_pending = False
            self._retire_approvals()
            self.transport_failed = True
            self.model_locked = True
            self._retire_auth("远程连接已断开")
            self.game_label.setText("远程连接断开：未完成命令结果未知；连接进程退出后可手动重连")
            reason = event.get("reason")
            if not isinstance(reason, str) or reason not in {"session_closed", "connection_closed", "connection_failed", "configuration_failed"}:
                reason = "unknown"
            code = event.get("transport_code")
            if not isinstance(code, str) or code not in TRANSPORT_CODES:
                code = "unknown"
            unknown = event.get("result_unknown")
            unknown = "true" if unknown is True else "false" if unknown is False else "unknown"
            self.diagnostic(f"远程连接断开：reason={reason}, transport_code={code}, result_unknown={unknown}；游戏及停止状态请在笔记本核实。")
            self.update_controls()
            return
        if kind == "game_connected":
            self.game_connected = True
            self.model_locked = True
        if kind == "computer_use_approval":
            self._show_computer_use_approval(event)
        elif kind == "computer_use_approval_resolved":
            self._close_approval(event.get("request_id"))
        elif kind == "assistant":
            if event.get("phase") not in (None, "final_answer"):
                self.diagnostic(pretty(event))
            else:
                body = event.get("text")
                if role == "interaction" and event.get("source") in (
                    "experience_finalize_started", "experience_finalize_progress",
                    "experience_finalize_error", "experience_finalize_completed",
                ):
                    body = localize_review(body, event.get("review_parts"))
                elif role == "interaction" and event.get("source") == "session_supervisor":
                    body = localize_outcome_notice(body, event.get("save_pause"))
                self._show_reply(role, body, from_model="source" not in event)
        elif kind == "account":
            account = event.get("account", event.get("result", event))
            # An asynchronous read can complete after sign-in has been confirmed.
            # Sign-out is applied by an auth transition or a session reset.
            if not self.logged_in or account.get("logged_in", account.get("loggedIn", False)) is True:
                self.set_account(account)
        elif kind == "auth":
            self._auth_event(event)
        elif kind == "status":
            event_phase = event.get("phase")
            session_state = event.get("session") if isinstance(event.get("session"), dict) else {}
            episode = session_state.get("episode_id")
            if event_phase in {"stopping", "cleanup_unconfirmed", "stopped", "closed", "ended"}:
                self._clear_activity(reset_session=True)
            elif event_phase == "session_phase_updated" and isinstance(episode, str) and episode:
                if episode != self._activity_episode:
                    self._clear_activity()
                    self._activity_episode = episode
            elif event_phase == "knowledge_mode_updated":
                self._clear_activity()
            if "session" in event or event_phase == "session_phase_updated":
                identity = self._victory_key(session_state)
                if event_phase == "session_phase_updated":
                    self._victory_identity = identity
                if identity is None or identity != self._victory_identity:
                    self._clear_victory()
                else:
                    self._next_mission_ready = session_state.get("next_mission_ready") is True
            if event_phase in {"game_starting", "game_connecting", "fault", "stopping", "cleanup_unconfirmed",
                               "stopped", "closed", "ended", HUMAN_TAKEOVER_PHASE}:
                self._clear_victory()
            if isinstance(session_state.get("phase"), str):
                self.session_phase = session_state["phase"]
                self._session_phase_revision += 1
            if event_phase == "communication_log_rotated":
                # A new communication log invalidates only its cursors and
                # rendered pages; cached learning/experience/save views stay.
                if self._read_ready() and (not self.communication_live or
                                           event.get("previous_communication_id") in (None, self.communication_id)):
                    self._reset_communication_pagination(event.get("communication_id"))
                    self._show_latest_communication()
            if event_phase == HUMAN_TAKEOVER_PHASE:
                if self.session_phase != HUMAN_TAKEOVER_PHASE:
                    self.session_phase = HUMAN_TAKEOVER_PHASE
                    self._session_phase_revision += 1
                self.game_label.setText(PHASE_LABELS[HUMAN_TAKEOVER_PHASE])
            elif session_state.get("phase") == HUMAN_TAKEOVER_PHASE:
                self.game_label.setText(PHASE_LABELS[HUMAN_TAKEOVER_PHASE])
            if (event_phase == "game_handoff_completed" and
                    session_state.get("phase") == "playing" and
                    session_state.get("actions_allowed") is True):
                self.game_connected = True
                self.game_label.setText("本轮交接已确认，战术和操作已接管")
            if event_phase == "fault":
                self.game_connected = False
                self.game_label.setText("本轮游戏接管发生故障，请查看程序诊断")
            self._computer_use_status(event.get("roles"))
            if event_phase in {"stopped", "closed", "ended"}:
                self._clear_provider_retries()
                self._retire_approvals()
                self.session_terminal = True
                self._human_takeover_pending = False
                if role is None:
                    self._sync_stopped_role_labels(event.get("roles"))
                self.game_label.setText("本次会话已结束；游戏停止/撤权结果以后台诊断为准，请用新客户端会话继续")
                if (event_phase == "stopped" and not self._stop_pending and
                        not self._restart_pending and not self._closing and not self.restart_available):
                    # Internal failures can also stop the coordinator. Obtain
                    # the idempotent stop receipt before offering a new session.
                    self.stop()
            if role in self.role_widgets and not self.session_terminal:
                phase = event.get("phase", event.get("status", ""))
                mode = event.get("operator_mode", event.get("mode"))
                self.role_widgets[role][2].role_status(phase, mode)
            self.diagnostic(pretty(event))
        elif kind in ("route_notice", "communication_changed"):
            if self.communication_live == (kind == "communication_changed"):
                self._communication_changed(event)
            return
        else:
            self.diagnostic(pretty(event))
        self.update_controls()

    def _show_reply(self, role, body, *, from_model):
        if not isinstance(role, str) or role not in ROLES or not isinstance(body, str):
            return
        excess = excess_line_breaks(body) if from_model else None
        # Leave real text in its usual channel, even when the reply also
        # triggers an alert. A run of escaped newlines alone has no text.
        if body.strip() and (excess is None or excess[1] > 0):
            if role == "interaction":
                self.chat.appendPlainText(translate("交流：") + body)
            else:
                self.diagnostics.appendPlainText(translate(ROLES[role]) + translate("：") + body)
        if excess and not (self.session_terminal or self._stop_pending or self._closing):
            breaks, characters = excess
            self.chat.appendPlainText(translate(
                "【系统提示】{role}的回复换行过多（{breaks} 个换行，{characters} 个正文字符）。"
            ).format(role=translate(ALERT_ROLES[role]), breaks=breaks, characters=characters))

    def _provider_retry_event(self, event):
        role, request_id, phase = event.get("role"), event.get("request_id"), event.get("phase")
        if role not in (*ROLES, None) or not isinstance(request_id, str) or not request_id:
            return
        # Request identity remains stable even if a thread is bound to a role
        # after its first status was emitted.
        key = request_id
        attempt, elapsed = event.get("attempt"), event.get("elapsed_ms")
        valid = type(attempt) is int and attempt > 0 and type(elapsed) is int and elapsed >= 0
        active = not (self.session_terminal or self._stop_pending or self._closing)
        finished = key in self._provider_retry_finished
        # A non-retryable 429 (e.g. exhausted quota) has only a failed summary.
        # Transport failures without a rejection have no positive attempt count.
        if active and valid and not finished and key not in self._provider_retries and phase in ("waiting", "failed"):
            self.chat.appendPlainText(translate("【系统提示】{role}触发了 HTTP 429。").format(
                role=translate(ALERT_ROLES[role])))
        if phase in ("recovered", "aborted", "failed"):
            self._provider_retries.pop(key, None)
            self._provider_retry_finished.append(key)
        elif phase == "waiting":
            if not active or not valid or finished:
                return
            now = time.monotonic()
            previous = self._provider_retries.get(key)
            if previous:
                elapsed = max(elapsed, previous[2] + int((now - previous[3]) * 1000))
                attempt = max(attempt, previous[1])
            self._provider_retries[key] = (role, attempt, elapsed, now)
        else:
            return
        self._render_provider_retries()

    def _clear_provider_retries(self):
        self._provider_retries.clear()
        self._render_provider_retries()

    def _render_provider_retries(self):
        now = time.monotonic()
        lines = []
        for role, attempt, elapsed, received in self._provider_retries.values():
            seconds = (elapsed + int((now - received) * 1000)) // 1000
            lines.append(translate("{role}：429 已拒绝 {count} 次，持续 {seconds} 秒").format(
                role=translate(ROLES[role]) if role else translate("未指定角色"),
                count=attempt, seconds=seconds))
        self.provider_retry_label.setText("\n".join(lines))
        self.provider_retry_label.setVisible(bool(lines))
        if lines and not self.provider_retry_timer.isActive():
            self.provider_retry_timer.start()
        elif not lines:
            self.provider_retry_timer.stop()

    def _computer_use_status(self, roles):
        if self._approval_stopped or self._closing or self.transport_failed or self.session_terminal:
            return
        if not isinstance(roles, dict) or not isinstance(roles.get("interaction"), dict):
            return
        state = roles["interaction"].get("computer_use")
        if not isinstance(state, dict):
            return
        ready = state.get("available") is True and state.get("host") == "agent_host"
        self.computer_use_label.setText("交流 Computer Use：" + ("可用" if ready else "未就绪") +
            " · 控制主机：交流 Agent 所在端" + ("（笔记本）" if self.remote_mode else "（本机）"))

    def _close_approval(self, request_id):
        dialog = self._approval_dialogs.pop(request_id, None)
        if dialog:
            dialog.blockSignals(True)
            dialog.close()
            dialog.deleteLater()

    def _retire_approvals(self):
        self._approval_stopped = True
        for request_id in list(self._approval_dialogs):
            self._close_approval(request_id)
        self.computer_use_label.setText("交流 Computer Use：未就绪 · 会话已停止或断开")

    def _show_computer_use_approval(self, event):
        request_id, request = event.get("request_id"), event.get("request")
        if (self._approval_stopped or self._closing or self.transport_failed or self.session_terminal or
                event.get("server_name") != "node_repl" or not isinstance(request_id, str) or
                not re.fullmatch(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}", request_id) or
                request_id in self._approval_dialogs or not isinstance(request, dict)):
            return
        meta = request.get("_meta") if isinstance(request.get("_meta"), dict) else {}
        app_form = (request.get("mode") == "form" and isinstance(request.get("requestedSchema"), dict) and
                    request["requestedSchema"].get("type") == "object" and
                    request["requestedSchema"].get("properties") == {} and
                    not request["requestedSchema"].get("required") and
                    meta.get("connector_id") == "computer-use")
        if request.get("mode") in {"openaiForm", "openai/form"} or app_form:
            display = meta.get("tool_params_display")
            if (meta.get("codex_approval_kind") != "mcp_tool_call" or meta.get("connector_id") != "computer-use" or
                    (not app_form and request.get("requestedSchema") not in (None, {})) or
                    not isinstance(request.get("message"), str) or not isinstance(display, list) or not display or
                    len(display) > 16 or any(not isinstance(item, dict) or
                    not isinstance(item.get("display_name"), str) or not isinstance(item.get("value"), str) or
                    len(item["display_name"]) > 128 or len(item["value"]) > 4096 for item in display) or
                    not any(item.get("name") == "app" for item in display)):
                self.diagnostic("Computer Use 应用授权信息不完整，已取消该请求。")
                self.request("computer_use_approval", {"request_id": request_id, "action": "cancel"})
                return
            dialog = QDialog(self)
            dialog.setWindowTitle(translate("交流 Agent 的 Computer Use 应用授权"))
            dialog.resize(650, 350)
            layout = QVBoxLayout(dialog)
            layout.addWidget(QLabel("控制主机：交流 Agent 所在端" + ("（笔记本，并非台式机）" if self.remote_mode else "（本机）")))
            detail = QPlainTextEdit()
            detail.setReadOnly(True)
            detail.setPlainText(request["message"] + "\n\n" + "\n".join(
                item["display_name"] + "：" + item["value"] for item in display) +
                "\n\n允许仅用于本次会话；未选择永久授权。")
            layout.addWidget(detail)
            buttons = QDialogButtonBox()
            allow = buttons.addButton("允许", QDialogButtonBox.ButtonRole.AcceptRole)
            deny = buttons.addButton("拒绝", QDialogButtonBox.ButtonRole.DestructiveRole)
            cancel = buttons.addButton("取消", QDialogButtonBox.ButtonRole.RejectRole)
            layout.addWidget(buttons)
            self._approval_dialogs[request_id] = dialog
            def respond(action):
                if request_id not in self._approval_dialogs:
                    return
                self._close_approval(request_id)
                args = {"request_id": request_id, "action": action}
                if action == "accept" and app_form:
                    args["content"] = {}
                self.request("computer_use_approval", args)
            allow.clicked.connect(lambda: respond("accept"))
            deny.clicked.connect(lambda: respond("decline"))
            cancel.clicked.connect(lambda: respond("cancel"))
            dialog.rejected.connect(lambda: respond("cancel"))
            dialog.show()
            return
        schema = request.get("requestedSchema")
        properties = schema.get("properties") if isinstance(schema, dict) else None
        required = schema.get("required", []) if isinstance(schema, dict) else None
        valid = (request.get("mode") in (None, "form") and isinstance(schema, dict) and schema.get("type") == "object"
                 and isinstance(properties, dict) and len(properties) <= 16 and isinstance(required, list)
                 and all(isinstance(key, str) and key in properties for key in required))
        if valid:
            for name, spec in properties.items():
                if (not isinstance(name, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,63}", name) or
                        not isinstance(spec, dict) or spec.get("type") not in {"boolean", "string", "integer", "number"} or
                        any(key not in {"type", "title", "description", "enum", "default", "minimum", "maximum", "minLength", "maxLength"} for key in spec) or
                        ("enum" in spec and (not isinstance(spec["enum"], list) or not spec["enum"] or len(spec["enum"]) > 32))):
                    valid = False
                    break
        if not valid:
            self.diagnostic("Computer Use 授权格式暂不受支持，已取消该请求。")
            self.request("computer_use_approval", {"request_id": request_id, "action": "cancel"})
            return
        dialog = QDialog(self)
        dialog.setWindowTitle(translate("交流 Agent 的 Computer Use 授权"))
        dialog.resize(650, 400)
        layout = QVBoxLayout(dialog)
        host = QLabel("控制主机：交流 Agent 所在端" + ("（笔记本，并非台式机）" if self.remote_mode else "（本机）"))
        layout.addWidget(host)
        detail = QPlainTextEdit()
        detail.setReadOnly(True)
        meta = request.get("_meta") if isinstance(request.get("_meta"), dict) else {}
        detail.setPlainText(str(request.get("message") or "") + "\n" +
                            "工具：" + str(meta.get("tool_name") or "node_repl") + "\n" +
                            "授权类型：" + str(meta.get("codex_approval_kind") or "未提供") + "\n" +
                            "风险等级：" + str(meta.get("riskLevel") or "未提供"))
        layout.addWidget(detail)
        form, fields = QFormLayout(), {}
        for name, spec in properties.items():
            if "enum" in spec:
                field = QComboBox()
                for value in spec["enum"]:
                    field.addItem(str(value), value)
            elif spec["type"] == "boolean":
                field = QCheckBox()
                field.setChecked(spec.get("default") is True)
            else:
                field = QLineEdit()
                field.setMaxLength(min(4096, spec.get("maxLength", 4096)) if isinstance(spec.get("maxLength", 4096), int) and spec.get("maxLength", 4096) >= 0 else 4096)
            field.setToolTip(str(spec.get("description") or ""))
            form.addRow(str(spec.get("title") or name) + ("（必填）" if name in required else ""), field)
            fields[name] = (field, spec)
        layout.addLayout(form)
        error_label = QLabel("")
        layout.addWidget(error_label)
        buttons = QDialogButtonBox()
        allow = buttons.addButton("允许", QDialogButtonBox.ButtonRole.AcceptRole)
        deny = buttons.addButton("拒绝", QDialogButtonBox.ButtonRole.RejectRole)
        layout.addWidget(buttons)
        self._approval_dialogs[request_id] = dialog
        def reply(action):
            if request_id not in self._approval_dialogs:
                return
            content = {}
            if action == "accept":
                try:
                    for name, (field, spec) in fields.items():
                        if isinstance(field, QComboBox): value = field.currentData()
                        elif isinstance(field, QCheckBox): value = field.isChecked()
                        else:
                            value = field.text()
                            if not value and name not in required: continue
                            if spec["type"] == "integer": value = int(value)
                            elif spec["type"] == "number": value = float(value)
                        if spec["type"] == "string" and (not isinstance(value, str) or len(value) < spec.get("minLength", 0) or len(value.encode("utf-8")) > 4096): raise ValueError()
                        if spec["type"] in {"integer", "number"} and (isinstance(value, bool) or not isinstance(value, (int, float)) or not __import__("math").isfinite(value) or value < spec.get("minimum", value) or value > spec.get("maximum", value)): raise ValueError()
                        if spec["type"] == "boolean" and not isinstance(value, bool): raise ValueError()
                        content[name] = value
                except (ValueError, TypeError, OverflowError):
                    error_label.setText("请按字段要求填写有效值。")
                    return
            self._close_approval(request_id)
            args = {"request_id": request_id, "action": action}
            if action == "accept": args["content"] = content
            self.request("computer_use_approval", args)
        allow.clicked.connect(lambda: reply("accept"))
        deny.clicked.connect(lambda: reply("decline"))
        dialog.rejected.connect(lambda: reply("cancel"))
        dialog.show()

    def update_controls(self, *_):
        if not hasattr(self, "experience_next"):
            return
        if hasattr(self, "script_library"):
            self.script_library.sync()
        if self._history_dialog is not None:
            self._history_dialog.update_connection()
        ready = (self.initialized and not self._closing and not self.transport_failed and not self.session_terminal
                 and self.model_lock_phase not in {"stopping", "cleanup_unconfirmed"})
        can_retry_connection = self._can_reconnect_remote()
        if can_retry_connection:
            initialize_label = "重新连接笔记本"
        elif self.remote_mode and self.transport_failed:
            initialize_label = "笔记本连接已断开"
        elif self._restart_pending:
            initialize_label = "正在建立新会话…"
        elif self.session_terminal:
            initialize_label = "开始新会话"
        elif self.remote_mode:
            initialize_label = ("已连接笔记本" if self.initialized else
                                "正在连接笔记本…" if self._initialize_pending else "连接笔记本")
        else:
            initialize_label = "初始化后台"
        self.initialize_button.setText(initialize_label)
        self.initialize_button.setEnabled(can_retry_connection or ((self.restart_available if self.session_terminal else not self.initialized)
                                          and not self._closing and not self.transport_failed
                                          and not self._init_requested and not self._initialize_pending
                                          and not self._stop_pending and not self._restart_pending))
        self.login_button.setText({"starting": "正在发起登录…", "waiting": "取消登录", "canceling": "正在取消登录…",
                                   "verifying": "正在核实账号…", "signed_in": "ChatGPT 已登录",
                                   "cancel_unconfirmed": "取消未确认"}.get(self._auth_phase, "ChatGPT 登录"))
        self.login_button.setEnabled(ready and not self.logged_in and not self._auth_command and
                                     self._auth_phase in {"signed_out", "failed", "waiting"})
        can_select = (ready and not self.model_locked and not self.roles_pending
                      and not self.roles_started)
        self.models_button.setEnabled(can_select)
        self.stop_button.setEnabled((self.backend.is_running() or self.voice.active) and not self._closing
                                    and not self._stop_pending)
        valid = all(item["model"] and item["effort"] for item in self.selections().values())
        self.create_button.setEnabled(can_select and self.logged_in and valid and not self.roles_started
                                      and not self.roles_pending)
        for role, (model, effort, status) in self.role_widgets.items():
            status.allow_view(ready and bool(self._activity_session) and self.roles_started
                              and not self._knowledge_mode_pending)
            model.setEnabled(can_select)
            effort.setEnabled(can_select and bool(model.currentData()))
            self.context_boxes[role].setEnabled(can_select and bool(self.context_ranges.get(role)))
        self.send_button.setEnabled(ready and self.roles_started and not self.voice.active and bool(self.draft.toPlainText().strip()))
        self.voice_button.setEnabled(not self._closing and self.voice.state != "transcribing")
        self.voice_cancel_button.setEnabled(self.voice.active and not self._closing)
        self.voice_settings_button.setEnabled(not self.voice.active and not self._closing)
        self.isolated_scope_checkbox.setEnabled(ready and not self.model_locked and not self.game_connected
                                                and not self._knowledge_mode_pending)
        self.start_mission_button.setEnabled(ready and self.session_phase == "briefing_wait" and not self._flow_action_pending)
        self.next_mission_button.setEnabled(self._can_continue_next_mission())
        can_takeover_base = self._human_takeover_base_ready()
        self.human_takeover_button.setEnabled(
            can_takeover_base and (self.session_phase in OUTSIDE_GAMEPLAY_PHASES or
                                   (self.session_phase == "player_control" and not self.game_connected)))
        self.end_human_takeover_button.setEnabled(
            can_takeover_base and self.session_phase == HUMAN_TAKEOVER_PHASE)
        self.learning_refresh.setEnabled(ready and not self.learning_loading)
        self.learning_prev.setEnabled(ready and not self.learning_loading and self.learning_page_index > 0)
        self.learning_next.setEnabled(ready and not self.learning_loading and
                                      (self.learning_page_index < len(self.learning_pages) - 1 or
                                       self.learning_cursor is not None))
        can_read_log = self.initialized and not self._closing and not self.transport_failed
        can_manage_save = can_read_log
        self.experience_refresh.setEnabled(can_read_log and not self.experience_loading)
        self.experience_prev.setEnabled(can_read_log and not self.experience_loading and self.experience_page_index > 0)
        self.experience_next.setEnabled(can_read_log and not self.experience_loading and
                                        (self.experience_page_index < len(self.experience_pages) - 1 or
                                         self.experience_cursor is not None))
        can_page = can_read_log and not (self.communication_loading or self._stop_pending or self._restart_pending)
        self.communication_refresh.setEnabled(can_page)
        self.communication_prev.setEnabled(can_page and self.communication_page_index > 0)
        self.communication_next.setEnabled(can_page and
                                           (self.communication_page_index < len(self.communication_pages) - 1 or
                                            self.communication_cursor is not None))
        self.save_context_refresh.setEnabled(can_manage_save and not self.save_context_loading
                                             and not self.save_context_deleting
                                             and not self.save_context_binding)
        self.save_context_delete.setEnabled(can_manage_save and not self.save_context_loading
                                            and not self.save_context_deleting
                                            and not self.save_context_binding
                                            and self._selected_save_context() is not None)
        save_idle = (can_manage_save and not self._stop_pending
                     and not self.save_context_loading and not self.auto_context_loading
                     and not self.save_context_deleting and not self.save_context_binding)
        self.auto_save_target_combo.setEnabled(save_idle and bool(self.auto_save_files))
        self.bind_auto_save_button.setEnabled(
            save_idle and isinstance(self.auto_context, dict)
            and self._selected_auto_save_target() is not None)

    def closeEvent(self, event: QCloseEvent):
        self._clear_activity()
        self._retire_approvals()
        self._retire_auth("登录窗口正在关闭")
        self.cancel_voice()
        if self._allow_close or not self.backend.is_running():
            self.voice.close()
            event.accept()
            return
        event.ignore()
        if self._closing:
            return
        self._closing = True
        self._clear_victory()
        self.diagnostic("正在请求后台收尾并退出；窗口保持响应。")
        self.request("close")
        self.close_timer.start(8000)
        self.update_controls()

    def _close_timeout(self):
        self._closing = False
        self.diagnostic("后台尚未确认退出。窗口保留；不会强杀或声称游戏已安全撤权。可立即停止后重试关闭。")
        self.update_controls()

    def _backend_exited(self):
        self._clear_activity(reset_session=True)
        self._clear_victory()
        self._clear_provider_retries()
        self.game_target = None
        self._session_generation += 1
        self._invalidate_loads()
        self._init_requested = self._initialize_pending = False
        self._stop_pending = self._restart_pending = False
        self._human_takeover_pending = False
        self._flow_action_pending = False
        self._knowledge_mode_pending = False
        self._retire_approvals()
        self._retire_auth("后台已退出")
        self.close_timer.stop()
        self.stop_timer.stop()
        self.initialized = self.roles_started = self.logged_in = False
        self.roles_pending = self.game_connected = False
        if self._closing:
            self._allow_close = True
            self.close()
        else:
            if self.remote_mode:
                self.transport_failed = True
                self.model_locked = True
                self.game_label.setText("远程前端已退出：未完成命令结果未知，游戏状态请在笔记本核实")
            self.account_label.setText("后台已退出，模型/游戏状态须依据后台诊断核对")
            self.update_controls()


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", default=shutil.which("node") or "node")
    parser.add_argument("--codex-executable", default="")
    parser.add_argument("--runtime-dir", default="")
    parser.add_argument("--config", default="")
    parser.add_argument("--episode", default="")
    parser.add_argument("--voice-config", default="")
    parser.add_argument("--remote-config", default="")
    options = parser.parse_args(argv)
    if options.remote_config:
        if not Path(options.remote_config).is_absolute():
            parser.error("--remote-config 必须为台式机上的绝对路径")
        if any((options.codex_executable, options.runtime_dir, options.config, options.episode)):
            parser.error("远程模式不得传入笔记本 Codex、runtime、config 或 episode 路径")
    return options


def main():
    # Direct source use is the local diagnostic entry.
    if str(resource_root()) not in sys.path:
        sys.path.insert(0, str(resource_root()))
    options = parse_args()
    application = QApplication(sys.argv[:1])
    configure_application(application)
    window = MainWindow(options)
    window.show()
    return application.exec()


if __name__ == "__main__":
    raise SystemExit(main())
