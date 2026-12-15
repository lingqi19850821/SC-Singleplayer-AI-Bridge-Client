"""Desktop integration checks using an isolated profile and Qt test events."""
import os
from dataclasses import replace
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from PySide6.QtCore import QObject, Qt, QUrl, Signal
from PySide6.QtGui import QInputMethodEvent, QKeyEvent
from PySide6.QtTest import QTest
from PySide6.QtWidgets import QApplication, QDialog

import app
import desktop_entry
import desktop_setup
from desktop_widgets import DraftEditor
from preferences import Preferences, load_preferences, save_preferences
from ui_text import set_language
from voice_desktop import DesktopConfig
from voice_settings import WHISPER_MODEL, WHISPER_PROGRAM, load_voice_config, save_voice_config


class FixtureBackend(QObject):
    started = Signal()
    exited = Signal()
    event = Signal(dict)
    error = Signal(str)

    def __init__(self):
        super().__init__()
        self.running = False
        self.requests = []

    def start(self):
        self.running = True
        self.started.emit()

    def is_running(self):
        return self.running

    def request(self, op, args=None, callback=None):
        self.requests.append((op, args, callback))
        return str(len(self.requests))

    def resolve(self, op, result):
        name, _, callback = self.requests[-1]
        if op != name:
            raise AssertionError((op, name))
        callback({"ok": True, "result": result})


class PublicDesktopTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.qt = QApplication.instance() or QApplication([])
        app.configure_application(cls.qt)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.profile = Path(self.temp.name).resolve()
        self.environment = patch.dict(os.environ, {"LOCALAPPDATA": str(self.profile)})
        self.environment.start()
        self.addCleanup(self.temp.cleanup)
        self.addCleanup(self.environment.stop)
        self.backend = FixtureBackend()
        self.options = app.parse_args(["--remote-config", str(self.profile / "connection.json")])
        self.options.preferences_path = self.profile / "desktop-ui.json"
        save_preferences(self.options.preferences_path, Preferences())
        self.window = app.MainWindow(self.options, self.backend)
        self.addCleanup(self.close_window)

    def close_window(self):
        self.backend.running = False
        self.window.close()

    def test_beta_window_and_heading_match(self):
        self.assertEqual(self.window.windowTitle(), "SCAPI Beta")
        self.assertEqual(self.window.application_name.text(), self.window.windowTitle())

    def test_provider_retry_remote_concurrency_clock_language_and_cleanup(self):
        window = self.window
        self.backend.running = True
        window.update_controls()
        with patch.object(app.time, "monotonic", return_value=100.0) as clock:
            self.backend.event.emit({"event": "provider_retry_status", "role": "tactics",
                "request_id": "a", "phase": "waiting", "attempt": 2, "elapsed_ms": 3000})
            self.backend.event.emit({"event": "provider_retry_status", "role": None,
                "request_id": "b", "phase": "waiting", "attempt": 1, "elapsed_ms": 0})
            self.assertIn("Tactics: 429 rejected 2 times, elapsed 3 s", window.provider_retry_label.text())
            self.assertIn("Unassigned role", window.provider_retry_label.text())
            clock.return_value = 105.0
            window._render_provider_retries()
            self.assertIn("elapsed 8 s", window.provider_retry_label.text())
            self.backend.event.emit({"event": "provider_retry_status", "role": "tactics",
                "request_id": "a", "phase": "recovered"})
            self.assertNotIn("Tactics", window.provider_retry_label.text())
            self.assertIn("Unassigned role", window.provider_retry_label.text())
            self.backend.event.emit({"event": "provider_retry_status", "role": "tactics",
                "request_id": "a", "phase": "waiting", "attempt": 2, "elapsed_ms": 3000})
            self.assertNotIn("Tactics", window.provider_retry_label.text())
            for language, expected in (("zh-Hans", "未指定角色：429 已拒绝 1 次"),
                                       ("zh-Hant", "未指定角色：429 已拒絕 1 次"),
                                       ("en", "Unassigned role: 429 rejected 1 times")):
                window.preferences = replace(window.preferences, language=language)
                window.apply_preferences()
                self.assertIn(expected, window.provider_retry_label.text())
            self.assertEqual(window.chat.toPlainText(), "")
            self.assertEqual(window.diagnostics.toPlainText(), "")
            self.assertTrue(window.stop_button.isEnabled())
            window.stop_button.click()
            self.assertFalse(window.provider_retry_timer.isActive())
            self.assertEqual(window.provider_retry_label.text(), "")
            self.backend.event.emit({"event": "provider_retry_status", "role": "operator",
                "request_id": "c", "phase": "waiting", "attempt": 1, "elapsed_ms": 0})
            self.assertEqual(window.provider_retry_label.text(), "")
            self.assertEqual(self.backend.requests[-1][0], "stop")

    def test_provider_retry_independent_terminal_and_disconnect(self):
        window = self.window
        for request_id in ("a", "b"):
            self.backend.event.emit({"event": "provider_retry_status", "role": "operator",
                "request_id": request_id, "phase": "waiting", "attempt": 1, "elapsed_ms": 0})
        self.backend.event.emit({"event": "provider_retry_status", "role": "operator",
            "request_id": "a", "phase": "failed"})
        self.assertEqual(len(window._provider_retries), 1)
        self.backend.event.emit({"event": "remote_disconnected"})
        self.assertEqual(len(window._provider_retries), 0)
        self.assertFalse(window.provider_retry_timer.isActive())

    def test_provider_retry_role_binding_can_change_during_request(self):
        for role, phase in ((None, "waiting"), ("tactics", "waiting"), ("tactics", "recovered")):
            self.backend.event.emit({"event": "provider_retry_status", "role": role,
                "request_id": "same", "phase": phase, "attempt": 1, "elapsed_ms": 0})
        self.assertEqual(self.window.provider_retry_label.text(), "")
        self.assertEqual(self.window._provider_retries, {})

    def test_hot_switch_preserves_session_draft_and_role_selections(self):
        window = self.window
        window.initialize_button.click()
        self.backend.resolve("initialize", {"logged_in": True})
        window._models_response({"ok": True, "result": [
            {"model": "fixture-model", "supportedReasoningEfforts": ["high"]}
        ]})
        for model, effort, _ in window.role_widgets.values():
            model.setCurrentIndex(1)
            effort.setCurrentIndex(1)
        window.tabs.setCurrentWidget(window.communication_page)
        window.draft.setPlainText("未发送的文字\nDraft")
        window.chat.setPlainText("Conversation text")
        cursor = window.draft.textCursor()
        cursor.setPosition(3)
        window.draft.setTextCursor(cursor)
        before = window.selections(), list(self.backend.requests), window._session_generation

        def select_settings(dialog):
            dialog.ui_language.setCurrentIndex(dialog.ui_language.findData("zh-Hant"))
            dialog.ui_font_size.setValue(12)
            dialog.chat_font_size.setValue(16)
            dialog.send_mode.setCurrentIndex(dialog.send_mode.findData("ctrl_enter"))
            return QDialog.DialogCode.Accepted

        with patch.object(app.DesktopSettingsDialog, "exec", select_settings):
            window.settings_button.click()
        self.assertEqual(window.settings_button.text(), "設定…")
        self.assertIn("已連接遊戲電腦", window.game_label.text())
        self.assertEqual(window.tabs.tabText(window.tabs.currentIndex()), "交流記錄")
        self.assertTrue(window._communication_tab_active())
        self.assertEqual(window.font().pointSize(), 12)
        self.assertEqual(window.chat.font().pointSize(), 16)
        self.assertEqual(window.draft.font().pointSize(), 16)
        self.assertEqual(window.draft.send_mode, "ctrl_enter")
        self.assertEqual(window.draft.toPlainText(), "未发送的文字\nDraft")
        self.assertEqual(window.draft.textCursor().position(), 3)
        self.assertEqual(window.chat.toPlainText(), "Conversation text")
        self.assertEqual((window.selections(), self.backend.requests, window._session_generation), before)
        self.assertEqual(load_preferences(self.options.preferences_path), window.preferences)

        for code, button in (("zh-Hans", "设置…"), ("en", "Settings…")):
            window.preferences = replace(window.preferences, language=code)
            window.apply_preferences()
            self.assertEqual(window.settings_button.text(), button)
            self.assertEqual(window.draft.toPlainText(), "未发送的文字\nDraft")

    def test_five_tabs_preserve_meaningful_finals_and_route_notice_stays_paged(self):
        window = self.window
        self.assertEqual([window.tabs.tabText(index) for index in range(window.tabs.count())],
                         ["Chat", "Communication log", "Learning", "Role experience", "Save management"])
        for event in (
            {"event": "assistant", "role": "interaction", "phase": "final_answer", "text": "Reply"},
            {"event": "assistant", "role": "operator", "phase": "final_answer", "text": "Action complete"},
            {"event": "assistant", "role": "tactics", "text": "Legacy tactical text"},
            {"event": "assistant", "role": "operator", "phase": "final_answer", "text": "   "},
            {"event": "assistant", "role": "tactics", "phase": "commentary", "text": "Intermediate"},
            {"event": "reasoning", "role": "interaction", "text": "Diagnostic reasoning"},
            {"event": "route_notice", "role": "operator", "text": "Only in the log"},
        ):
            self.backend.event.emit(event)
        self.assertEqual(window.chat.toPlainText(), "Interaction: Reply")
        diagnostics = window.diagnostics.toPlainText()
        self.assertIn("Operator: Action complete", diagnostics)
        self.assertIn("Tactics: Legacy tactical text", diagnostics)
        self.assertIn("Intermediate", diagnostics)
        self.assertIn("Diagnostic reasoning", diagnostics)
        self.assertNotIn("Operator:    ", diagnostics)
        self.assertNotIn("Only in the log", diagnostics)

    def test_ime_candidate_return_does_not_send_or_insert_line_in_all_modes(self):
        for mode, modifiers in DraftEditor.MODIFIERS.items():
            with self.subTest(mode=mode):
                draft = DraftEditor()
                draft.send_mode = mode
                sent = []
                draft.send_requested.connect(lambda: sent.append(draft.toPlainText()))
                QApplication.sendEvent(draft, QInputMethodEvent("ni", []))
                QTest.keyClick(draft, Qt.Key.Key_Return, Qt.KeyboardModifier.NoModifier)
                self.assertEqual(draft.toPlainText(), "")
                commit = QInputMethodEvent()
                commit.setCommitString("你")
                QApplication.sendEvent(draft, commit)
                QTest.keyClick(draft, Qt.Key.Key_Return, modifiers)
                self.assertEqual(draft.toPlainText(), "你")
                self.assertEqual(sent, [])
                self.qt.processEvents()
                QTest.keyClick(draft, Qt.Key.Key_Enter, modifiers | Qt.KeyboardModifier.KeypadModifier)
                self.assertEqual(sent, ["你"])
                repeated = QKeyEvent(QKeyEvent.Type.KeyPress, Qt.Key.Key_Return, modifiers, "\r", True)
                QApplication.sendEvent(draft, repeated)
                self.assertEqual(sent, ["你"])
                other = Qt.KeyboardModifier.ShiftModifier if mode == "enter" else Qt.KeyboardModifier.NoModifier
                QTest.keyClick(draft, Qt.Key.Key_Return, other)
                self.assertEqual(draft.toPlainText(), "你\n")

    def test_shortcut_sends_only_when_current_session_allows_the_button(self):
        window = self.window
        window.draft.setPlainText("unfinished")
        QTest.keyClick(window.draft, Qt.Key.Key_Return)
        self.assertEqual(self.backend.requests, [])
        self.assertEqual(window.draft.toPlainText(), "unfinished")
        window.initialize_button.click()
        self.backend.resolve("initialize", {"logged_in": True})
        window.roles_started = True
        window._voice_accepting = True
        window._voice_transcript("spoken text")
        self.assertEqual(window.draft.toPlainText(), "unfinished\nspoken text")
        self.assertEqual(self.backend.requests[-1][0], "initialize")
        window.draft.setPlainText("edited speech")
        QTest.keyClick(window.draft, Qt.Key.Key_Return)
        self.assertEqual(self.backend.requests[-1][:2], ("send", {"text": "edited speech"}))
        self.assertEqual(window.draft.toPlainText(), "")

    def test_official_status_opens_only_the_requested_url(self):
        with patch.object(app.QDesktopServices, "openUrl", return_value=True) as browser:
            self.window.openai_status_button.click()
        browser.assert_called_once_with(QUrl("https://status.openai.com/"))
        self.assertEqual(self.backend.requests, [])

    def test_first_pairing_and_scapi_reuse_ignore_old_local_appdata_roots(self):
        setups = []

        class Runner(QObject):
            completed = Signal(str, dict)
            failed = Signal(str)
            busy = False

            def __init__(self, node, script, directory, parent=None):
                super().__init__(parent)
                self.directory = directory

            def request(self, operation):
                configured = self.directory.name == "desktop-identity" and (self.directory / "connection.json").is_file()
                self.completed.emit(operation, {"config_valid": configured, "identity_ready": configured,
                    "connection_config_path": str(self.directory / "connection.json") if configured else ""})

        def accept_setup(dialog):
            setups.append(dialog.runner.directory)
            dialog.connection_config_path = str(dialog.runner.directory / "connection.json")
            return QDialog.DialogCode.Accepted

        expected = (self.profile / "SCAPI" / "desktop-identity").resolve()
        custom_config = self.profile / "custom" / "connection.json"
        old_roots = (self.profile / "SCAPI-Alpha" / "desktop-identity",
                     self.profile / "SAPI-Alpha" / "desktop-identity")
        for old_root in old_roots:
            old_root.mkdir(parents=True)
            (old_root / "connection.json").touch()

        with patch.object(desktop_setup, "IdentityRunner", Runner), \
                patch.object(desktop_setup.DesktopSetupDialog, "exec", accept_setup):
            self.assertEqual(desktop_entry.default_remote_config(), expected / "connection.json")
            self.assertEqual(desktop_entry.identity_candidates(), [expected])
            self.assertEqual(desktop_entry.identity_candidates(str(custom_config)), [custom_config.parent])
            self.assertEqual(desktop_setup.default_identity_dir(), expected)

            self.assertEqual(desktop_entry.select_connection("node"), str(expected / "connection.json"))
            self.assertEqual(setups, [expected])

            expected.mkdir(parents=True)
            self.assertEqual(desktop_entry.select_connection("node"), str(expected / "connection.json"))
            self.assertEqual(setups, [expected, expected])

            (expected / "connection.json").touch()
            self.assertEqual(desktop_entry.select_connection("node"), str(expected / "connection.json"))
            self.assertEqual(setups, [expected, expected])

            self.assertEqual(desktop_entry.select_connection("node", setup=True), str(expected / "connection.json"))
            self.assertEqual(setups[-1], expected)

        for old_root in old_roots:
            self.assertTrue((old_root / "connection.json").is_file())

    def test_default_identity_dir_requires_local_appdata(self):
        with patch.dict(os.environ, {"LOCALAPPDATA": ""}):
            with self.assertRaisesRegex(ValueError, "本地应用目录"):
                desktop_setup.default_identity_dir()

    def test_pairing_does_not_accept_public_ip_or_overwrite_peer(self):
        set_language("en")
        runner = desktop_setup.IdentityRunner("node", "desktop_identity.mjs", self.profile)
        dialog = desktop_setup.DesktopSetupDialog(runner, {"identity_ready": True, "peer_ready": True})
        self.assertFalse(dialog.import_button.isEnabled())
        dialog.host.setText("8.8.8.8")
        self.assertFalse(dialog.save_button.isEnabled())
        dialog.host.setText("192.168.0.4")
        self.assertTrue(dialog.save_button.isEnabled())

    @unittest.skipUnless(shutil.which("node"), "Node is required for the local helper pipe")
    def test_local_identity_status_checks_fresh_profile_without_creating_files(self):
        directory = self.profile / "fresh identity"
        runner = desktop_setup.IdentityRunner(
            shutil.which("node"), desktop_entry.bundled_client_dir() / "desktop_identity.mjs", directory)
        status, failures = desktop_entry.identity_status(runner)
        self.assertEqual(failures, [])
        self.assertIs(status["identity_ready"], False)
        self.assertIs(status["config_valid"], False)
        self.assertFalse(directory.exists())

    def test_clean_profile_discovers_only_supported_companion_and_existing_paths_win(self):
        package = self.profile / "frozen"
        local = self.profile / "Programs" / "Whisper Desktop"
        local.mkdir(parents=True)
        installed = local / WHISPER_PROGRAM
        installed.touch()
        (local / "other-model.bin").touch()
        target = self.profile / "SCAPI" / "voice-desktop.json"
        with patch.object(sys, "frozen", True, create=True), patch.object(sys, "_MEIPASS", str(package), create=True), \
                patch.dict(os.environ, {"ProgramW6432": "", "ProgramFiles": ""}):
            self.assertEqual(load_voice_config(target), DesktopConfig())
            model = local / WHISPER_MODEL
            model.touch()
            self.assertEqual(load_voice_config(target), DesktopConfig(str(installed), str(model)))
            previous = DesktopConfig(str(installed), str(local / "other-model.bin"), "zh")
            save_voice_config(target, previous)
            self.assertEqual(load_voice_config(target), previous)

    def test_node_discovery_prefers_compatible_install_and_rejects_wrong_major(self):
        location = self.profile / "Program Files"
        versioned = location / "nodejs" / "node.exe"
        versioned.parent.mkdir(parents=True)
        versioned.touch()
        with patch.dict(os.environ, {"ProgramW6432": str(location), "ProgramFiles": ""}), \
                patch.object(desktop_entry, "node_major_version", return_value=24), \
                patch.object(desktop_entry.shutil, "which") as lookup:
            self.assertEqual(desktop_entry.resolve_node(), str(versioned))
            lookup.assert_not_called()
        with patch.object(desktop_entry, "node_major_version", return_value=20):
            with self.assertRaisesRegex(desktop_entry.StartupError, "v20"):
                desktop_entry.resolve_node(str(versioned))


if __name__ == "__main__":
    unittest.main()
