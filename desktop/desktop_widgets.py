"""Localized native Qt controls and the desktop preferences dialog."""
from PySide6.QtCore import Qt, QTimer, Signal
from PySide6.QtWidgets import (
    QComboBox, QDialog, QDialogButtonBox, QFileDialog, QFormLayout, QGroupBox,
    QHBoxLayout, QLabel as QtLabel, QLineEdit, QPlainTextEdit,
    QPushButton as QtPushButton, QSpinBox, QTabWidget as QtTabWidget, QVBoxLayout, QWidget,
)

from preferences import LANGUAGES, SEND_MODES, Preferences
from ui_text import localize, translate
from voice_desktop import DesktopConfig
from voice_settings import companion_model


class QLabel(QtLabel):
    def __init__(self, source="", parent=None):
        super().__init__(parent)
        self.setTextFormat(Qt.TextFormat.PlainText)
        self.setText(source)

    def setText(self, source):
        self.source_text = source
        self.retranslate()

    def retranslate(self):
        super().setText(localize(self.source_text))


class QPushButton(QtPushButton):
    def __init__(self, source="", parent=None):
        super().__init__(parent)
        self.setText(source)

    def setText(self, source):
        self.source_text = source
        self.retranslate()

    def retranslate(self):
        super().setText(translate(self.source_text))


class TabWidget(QtTabWidget):
    def addTab(self, page, source):
        page.setProperty("ui_tab", source)
        return super().addTab(page, translate(source))

    def retranslate(self):
        for index in range(self.count()):
            self.setTabText(index, translate(self.widget(index).property("ui_tab")))


class ChoiceBox(QComboBox):
    """Translate display labels only for entries explicitly owned by the UI."""
    UI_SOURCE = Qt.ItemDataRole.UserRole + 1

    def add_ui_item(self, source, value=None):
        self.addItem(translate(source), value)
        self.setItemData(self.count() - 1, source, self.UI_SOURCE)

    def retranslate(self):
        for index in range(self.count()):
            source = self.itemData(index, self.UI_SOURCE)
            if source is not None:
                self.setItemText(index, translate(source))


def localize_placeholder(widget, source):
    widget.setProperty("ui_placeholder", source)
    widget.setPlaceholderText(translate(source))


def retranslate_children(root):
    for widget in root.findChildren(QWidget):
        if isinstance(widget, (QLabel, QPushButton, TabWidget, ChoiceBox)):
            widget.retranslate()
        source = widget.property("ui_placeholder")
        if source is not None:
            widget.setPlaceholderText(translate(source))


class DraftEditor(QPlainTextEdit):
    send_requested = Signal()
    MODIFIERS = {
        "enter": Qt.KeyboardModifier.NoModifier,
        "ctrl_enter": Qt.KeyboardModifier.ControlModifier,
        "shift_enter": Qt.KeyboardModifier.ShiftModifier,
    }

    def __init__(self, parent=None):
        super().__init__(parent)
        self._preedit_active = False
        self._commit_guard = False
        self.send_mode = "enter"

    def inputMethodEvent(self, event):
        if self._preedit_active and event.commitString():
            self._commit_guard = True
            QTimer.singleShot(0, self._clear_commit_guard)
        self._preedit_active = bool(event.preeditString())
        super().inputMethodEvent(event)

    def _clear_commit_guard(self):
        self._commit_guard = False

    def keyPressEvent(self, event):
        if event.key() in (Qt.Key.Key_Return, Qt.Key.Key_Enter):
            if self._preedit_active or self._commit_guard:
                event.accept()
                return
            modifiers = event.modifiers() & ~Qt.KeyboardModifier.KeypadModifier
            if modifiers == self.MODIFIERS[self.send_mode]:
                if not event.isAutoRepeat():
                    self.send_requested.emit()
                event.accept()
                return
        super().keyPressEvent(event)


class DesktopSettingsDialog(QDialog):
    def __init__(self, voice, parent=None, *, preferences=None):
        super().__init__(parent)
        voice_only = preferences is None
        self.setWindowTitle(translate("Whisper Desktop 设置" if voice_only else "设置"))
        self.setMinimumWidth(480)
        self.original_voice = voice
        layout = QVBoxLayout(self)
        if not voice_only:
            group = QGroupBox(translate("界面与聊天"))
            form = QFormLayout(group)
            self.ui_language = QComboBox()
            for code, name in LANGUAGES.items():
                self.ui_language.addItem(name, code)
            self.ui_language.setCurrentIndex(self.ui_language.findData(preferences.language))
            self.ui_font_size = self.font_size(9, 16, preferences.ui_font_size)
            self.chat_font_size = self.font_size(10, 28, preferences.chat_font_size)
            self.send_mode = QComboBox()
            for mode, name in SEND_MODES.items():
                self.send_mode.addItem(name, mode)
            self.send_mode.setCurrentIndex(self.send_mode.findData(preferences.send_mode))
            form.addRow(translate("界面语言"), self.ui_language)
            form.addRow(translate("界面字号"), self.ui_font_size)
            form.addRow(translate("聊天字号"), self.chat_font_size)
            form.addRow(translate("发送快捷键"), self.send_mode)
            hint = QLabel("选字时回车只用于输入法确认。")
            hint.setWordWrap(True)
            form.addRow(hint)
            layout.addWidget(group)
        self.voice_panel = QGroupBox("Whisper Desktop")
        form = QFormLayout(self.voice_panel)
        self.program = QLineEdit(voice.program_path)
        self.model = QLineEdit(voice.model_path)
        for label, edit, file_filter in (("Desktop 程序", self.program, "Whisper Desktop (*.exe)"),
                                         ("本地模型", self.model, "Whisper 模型 (*.bin)")):
            row = QHBoxLayout()
            row.addWidget(edit)
            choose = QPushButton("选择")
            choose.clicked.connect(lambda checked=False, field=edit, pattern=file_filter: self.choose_file(field, pattern))
            row.addWidget(choose)
            form.addRow(translate(label), row)
        self.program.editingFinished.connect(self.detect_model)
        self.language = QComboBox()
        for label, code in (("自动识别", "auto"), ("中文", "zh"), ("英语", "en")):
            self.language.addItem(translate(label), code)
        self.language.setCurrentIndex(max(0, self.language.findData(voice.language)))
        form.addRow(translate("识别语言"), self.language)
        layout.addWidget(self.voice_panel)
        self.connection_button = QPushButton("更新连接设置")
        self.connection_button.setVisible(False)
        tools = QHBoxLayout()
        tools.addWidget(self.connection_button)
        if not voice_only:
            self.history_button = QPushButton("历史记录…")
            self.history_button.setAutoDefault(False)
            tools.addWidget(self.history_button)
        layout.addLayout(tools)
        self.error_label = QLabel()
        self.error_label.setWordWrap(True)
        layout.addWidget(self.error_label)
        buttons = QDialogButtonBox(QDialogButtonBox.StandardButton.Save | QDialogButtonBox.StandardButton.Cancel)
        buttons.button(QDialogButtonBox.StandardButton.Save).setText(translate("保存"))
        buttons.button(QDialogButtonBox.StandardButton.Cancel).setText(translate("取消"))
        buttons.accepted.connect(self.accept)
        buttons.rejected.connect(self.reject)
        layout.addWidget(buttons)

    @staticmethod
    def font_size(minimum, maximum, value):
        spin = QSpinBox()
        spin.setRange(minimum, maximum)
        spin.setSuffix(" pt")
        spin.setValue(value)
        return spin

    def choose_file(self, field, pattern):
        path, _ = QFileDialog.getOpenFileName(self, translate("选择本地文件"), field.text(), translate(pattern))
        if path:
            field.setText(path)
            if field is self.program:
                self.detect_model()

    def detect_model(self):
        if (self.program.text().strip() != self.original_voice.program_path and
                self.model.text().strip() in {"", self.original_voice.model_path}):
            model = companion_model(self.program.text().strip())
            if model:
                self.model.setText(model)

    def config(self):
        return DesktopConfig(program_path=self.program.text().strip(), model_path=self.model.text().strip(),
                             language=self.language.currentData())

    def preferences(self):
        return Preferences(self.ui_language.currentData(), self.ui_font_size.value(),
                           self.chat_font_size.value(), self.send_mode.currentData())
