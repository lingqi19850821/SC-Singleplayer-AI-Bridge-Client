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

    def select_context_models(self):
        window = self.window
        window.show()
        window.initialize_button.click()
        self.backend.resolve("initialize", {"logged_in": True})
        rows = [{"model": name, "supportedReasoningEfforts": ["high"],
                 "contextWindowRange": {"base": base, "max": maximum}}
                for name, base, maximum in [("alpha", 272000, 872000), ("beta", 500000, 872000),
                                            ("fixed", 500000, 500000), ("invalid", True, 900000)]]
        rows.append({"model": "old-host", "supportedReasoningEfforts": ["high"]})
        window.models_button.click()
        self.backend.resolve("models", {"data": rows})
        for role, (combo, effort, _) in window.role_widgets.items():
            self.assertFalse(window.context_boxes[role].isEnabled())
            combo.setCurrentIndex(1)
            effort.setCurrentIndex(1)
        self.qt.processEvents()
        return rows

    def test_context_choices_are_independent_and_follow_model_changes_and_refresh(self):
        rows = self.select_context_models()
        window = self.window
        for role, box in window.context_boxes.items():
            self.assertTrue(box.isEnabled())
            self.assertFalse(box.isChecked())
            self.assertIn("272K → 872K", box.text())
            QTest.mouseClick(box, Qt.MouseButton.LeftButton)
            self.assertTrue(box.isChecked())
            self.assertEqual([key for key, entry in window.selections().items() if entry.get("use_max_context")], [role])
            QTest.mouseClick(box, Qt.MouseButton.LeftButton)
        box = window.context_boxes["operator"]
        model = window.role_widgets["operator"][0]
        box.click()
        window.models_button.click()
        self.backend.resolve("models", {"data": rows})
        self.assertTrue(box.isChecked())
        model.setCurrentIndex(2)
        self.assertFalse(box.isChecked())
        self.assertIn("500K → 872K", box.text())
        box.click()
        for index in [3, 4, 5]:
            model.setCurrentIndex(index)
            self.assertFalse(box.isEnabled())
            self.assertFalse(box.isChecked())
            self.assertEqual(set(window.selections()["operator"]), {"model", "effort"})
        self.assertTrue(window.create_button.isEnabled())
        model.setCurrentIndex(1)
        box.click()
        rows[0]["contextWindowRange"]["max"] = 999999
        window.models_button.click()
        self.backend.resolve("models", {"data": rows})
        self.assertFalse(box.isChecked())
        self.assertIn("999,999", box.text())

    def test_context_creation_and_live_receipts_survive_language_switch_without_affecting_chat(self):
        self.select_context_models()
        window = self.window
        tactics, operator = window.context_boxes["tactics"], window.context_boxes["operator"]
        tactics.click()
        operator.click()
        QTest.mouseClick(window.create_button, Qt.MouseButton.LeftButton)
        selections = self.backend.requests[-1][1]["selections"]
        self.assertEqual(selections["interaction"], {"model": "alpha", "effort": "high"})
        self.assertEqual(selections["operator"], {**selections["interaction"], "use_max_context": True})
        self.assertEqual(selections["tactics"], selections["operator"])
        self.assertTrue(all(not b.isEnabled() for b in window.context_boxes.values()))
        def report(role, status, actual=None):
            self.backend.event.emit({"event": "role_context", "role": role, "thread_id": role,
                                     "context": {"requested": 872000, "status": status, "actual": actual}})
        report("operator", "confirmed", 828400)
        self.backend.resolve("start_roles", {"roles": {}})
        self.assertIn("Confirmed", operator.text())
        self.assertIn("828,400", operator.toolTip())
        self.assertIn("Pending", tactics.text())
        report("tactics", "mismatch", 258400)
        self.assertIn("Mismatch", tactics.text())
        self.assertIn("258,400", tactics.text())
        self.assertEqual(window.chat.toPlainText(), "")
        for lang, expected in [("zh-Hant", "已確認"), ("zh-Hans", "已确认")]:
            window.preferences = replace(window.preferences, language=lang)
            window.apply_preferences()
            self.assertIn(expected, operator.text())
            self.assertEqual(window.selections(), selections)
            self.assertFalse(operator.isEnabled())
        report("operator", "pending")
        self.assertIn("待确认", operator.text())
        window.stop_button.click()
        report("operator", "confirmed", 828400)
        self.assertIn("待确认", operator.text())
        window._reset_session_state()
        self.assertTrue(all(not b.isChecked() and not b.isEnabled() for b in window.context_boxes.values()))
        self.assertEqual(window.context_receipts, {})

    def test_context_lock_and_failed_request_preserve_editable_legacy_choices(self):
        self.select_context_models()
        window = self.window
        box = window.context_boxes["interaction"]
        box.click()
        window.create_button.click()
        self.backend.requests[-1][2]({"ok": False})
        self.assertTrue(box.isEnabled() and box.isChecked())
        window.on_event({"event": "status", "model_lock": {"phase": "playing", "locked": True}})
        self.assertFalse(box.isEnabled())
        self.assertFalse(window.create_button.isEnabled())
        self.assertTrue(box.isChecked())

    def test_model_overload_is_localized_and_separate_from_http_retries(self):
        window = self.window
        send = self.backend.event.emit
        for language, role, expected in (
            ("en", "operator", "[System] Operator is waiting to retry because the model is at capacity."),
            ("zh-Hans", "tactics", "【系统提示】战术组的模型服务已满载，正在等待重试。"),
            ("zh-Hant", "interaction", "【系統提示】交流組的模型服務已滿載，正在等待重試。"),
        ):
            window.preferences = replace(window.preferences, language=language)
            window.apply_preferences()
            send({"event": "model_overloaded", "role": role, "text": "private detail"})
            self.assertTrue(window.chat.toPlainText().endswith(expected), window.chat.toPlainText())
        for role in (None, "unknown", []):
            send({"event": "model_overloaded", "role": role})
        for flag in ("_stop_pending", "session_terminal", "_closing", "transport_failed"):
            with patch.object(window, flag, True):
                send({"event": "model_overloaded", "role": "operator"})
        self.assertEqual(len(window.chat.toPlainText().splitlines()), 3)
        self.assertEqual(window.provider_retry_label.text(), "")
        self.assertFalse(window.provider_retry_timer.isActive())
        self.assertEqual(window.diagnostics.toPlainText(), "")
        self.assertEqual(self.backend.requests, [])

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
            self.assertEqual(window.chat.toPlainText().splitlines(), [
                "[System] Tactics received HTTP 429.",
                "[System] Unassigned role received HTTP 429.",
            ])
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
        self.backend.event.emit({"event": "provider_retry_status", "role": "operator",
            "request_id": "late", "phase": "failed", "attempt": 1, "elapsed_ms": 0})
        self.backend.event.emit({"event": "assistant", "role": "operator", "text": "\n"})
        self.assertEqual(window.chat.toPlainText().splitlines(), ["[System] Operator received HTTP 429."] * 2)

    def test_provider_retry_role_binding_can_change_during_request(self):
        for role, phase in ((None, "waiting"), ("tactics", "waiting"), ("tactics", "recovered")):
            self.backend.event.emit({"event": "provider_retry_status", "role": role,
                "request_id": "same", "phase": phase, "attempt": 1, "elapsed_ms": 0})
        self.assertEqual(self.window.provider_retry_label.text(), "")
        self.assertEqual(self.window._provider_retries, {})
        self.assertEqual(self.window.chat.toPlainText().count("HTTP 429"), 1)

    def test_chat_reports_first_429_only_including_non_retryable_rejection(self):
        send = self.backend.event.emit
        event = {"event": "provider_retry_status", "role": "operator", "request_id": "one",
                 "attempt": 1, "elapsed_ms": 0, "phase": "waiting"}
        send(event)
        self.assertEqual(self.window.chat.toPlainText(), "[System] Operator received HTTP 429.")
        for phase in ("waiting", "waiting", "failed", "failed", "waiting"):
            send({**event, "phase": phase, "attempt": 3})
        for _ in range(2):
            send({**event, "request_id": "quota", "phase": "failed", "role": "interaction"})
        for phase in ("waiting", "recovered", "waiting"):
            send({**event, "request_id": "two", "phase": phase})
        self.assertEqual(self.window.chat.toPlainText().splitlines(), [
            "[System] Operator received HTTP 429.",
            "[System] Interaction received HTTP 429.",
            "[System] Operator received HTTP 429.",
        ])
        self.assertEqual(self.window.provider_retry_label.text(), "")
        self.assertEqual(self.backend.requests, [])

    def test_chat_ignores_invalid_retries_and_late_alerts(self):
        send = self.backend.event.emit
        event = {"event": "provider_retry_status", "role": "operator", "request_id": "x",
                 "attempt": 1, "elapsed_ms": 0, "phase": "waiting"}
        for phase in ("waiting", "failed"):
            for index, invalid in enumerate(({"attempt": 0}, {"attempt": True}, {"elapsed_ms": -1},
                                             {"role": "invalid"}, {"request_id": ""})):
                send({**event, "phase": phase, "request_id": f"{phase}-{index}", **invalid})
        for phase in ("aborted", "recovered", "other"):
            send({**event, "request_id": phase, "phase": phase})
        self.backend.running = True
        self.window.stop()
        send(event)
        send({**event, "phase": "failed"})
        send({"event": "assistant", "role": "interaction", "text": "\n\n"})
        self.assertEqual(self.window.chat.toPlainText(), "")
        self.assertEqual(self.window.provider_retry_label.text(), "")

    def test_chat_counts_each_completed_reply_without_a_minimum(self):
        send = self.backend.event.emit
        reply = {"event": "assistant", "role": "interaction", "phase": "final_answer"}
        send({**reply, "text": "\n"})
        send({**reply, "role": "operator", "text": " \r\n\t" * 4000})
        send({"event": "assistant", "role": "tactics", "text": r"\n" * 3000})
        send({**reply, "text": "好\n\n"})
        self.assertEqual(self.window.chat.toPlainText().splitlines(), [
            "[System] Interaction sent more line breaks than text characters (1 vs. 0).",
            "[System] Operator sent more line breaks than text characters (4000 vs. 0).",
            "[System] Tactics sent more line breaks than text characters (3000 vs. 0).",
            "Interaction: 好", "", "",
            "[System] Interaction sent more line breaks than text characters (2 vs. 1).",
        ])
        self.assertEqual(self.window.diagnostics.toPlainText(), "")
        self.assertEqual(self.backend.requests, [])

    def test_invisible_format_separators_are_not_reply_text(self):
        send = self.backend.event.emit
        reply = {"event": "assistant", "role": "tactics", "phase": "final_answer"}
        send({**reply, "text": "\u2063\n" * 1751 + "\u2063"})
        send({**reply, "text": "\u2063\n"})
        send({**reply, "text": "\u200b\r\n\u2005\r\n"})
        self.assertEqual(self.window.chat.toPlainText().splitlines(), [
            "[System] Tactics sent more line breaks than text characters (1751 vs. 0).",
            "[System] Tactics sent more line breaks than text characters (1 vs. 0).",
            "[System] Tactics sent more line breaks than text characters (2 vs. 0).",
        ])
        self.assertEqual(self.window.diagnostics.toPlainText(), "")
        send({**reply, "text": "甲\u2063\n"})
        send({**reply, "text": "\u2063\nx\n"})
        self.assertEqual(self.window.chat.toPlainText().count("[System]"), 4)
        self.assertIn("(2 vs. 1)", self.window.chat.toPlainText())
        self.assertIn("甲\u2063", self.window.diagnostics.toPlainText())
        self.assertIn("\u2063\nx\n", self.window.diagnostics.toPlainText())

    def test_chat_ignores_equal_counts_normal_text_and_non_replies(self):
        send = self.backend.event.emit
        reply = {"event": "assistant", "role": "interaction"}
        for body in ("", " \t", None, 10, "甲\n乙\n", "好\r\n", "🙂\n", "一二\n三四", "一行\n" * 2500):
            send({**reply, "text": body})
        send({**reply, "role": "tactics", "text": "机密\n\n\n"})
        send({**reply, "role": "operator", "text": "OK\n\n"})
        send({**reply, "phase": "commentary", "text": "a\n\n"})
        send({**reply, "event": "route_notice", "text": "\n\n"})
        send({**reply, "event": "diagnostic", "type": "agent_reasoning", "text": "\n\n"})
        send({**reply, "source": "role_compaction", "text": "A\n\n"})
        chat = self.window.chat.toPlainText()
        self.assertEqual(chat.count("[System]"), 1)
        self.assertIn("[System] Tactics sent more line breaks than text characters (3 vs. 2).", chat)
        self.assertIn("一行\n" * 2500, chat)
        self.assertNotIn("机密", chat)
        self.assertIn("Tactics: 机密", self.window.diagnostics.toPlainText())
        self.assertIn("Operator: OK", self.window.diagnostics.toPlainText())

    def test_chat_alerts_follow_selected_language(self):
        for language, notice, ratio in (
            ("zh-Hans", "【系统提示】战术组触发了 HTTP 429。", "【系统提示】交流组的回复换行过多（2 个换行，1 个正文字符）。"),
            ("zh-Hant", "【系統提示】戰術組觸發了 HTTP 429。", "【系統提示】交流組的回覆換行過多（2 個換行，1 個正文字元）。"),
        ):
            self.window.preferences = replace(self.window.preferences, language=language)
            self.window.apply_preferences()
            self.backend.event.emit({"event": "provider_retry_status", "role": "tactics",
                "request_id": language, "phase": "waiting", "attempt": 1, "elapsed_ms": 0})
            self.backend.event.emit({"event": "assistant", "role": "interaction", "text": r"好\n\n"})
            self.assertEqual(self.window.chat.toPlainText().splitlines()[-3:], [notice, r"交流：好\n\n", ratio])

    def test_review_error_and_independent_results_follow_the_chat_language(self):
        send = self.backend.event.emit
        event = {"event": "assistant", "role": "interaction", "phase": "final_answer"}
        issue = {"where": "本局", "role": "战术组", "status": "复盘遇到问题",
                 "problem": "这次写入缺少复盘编号，未保存，可在本回合补交"}
        parts = [["{where}{role}{status}。{problem}。", issue],
                 ["{waiting}仍在复盘。", {"waiting": "操作组"}], ["此时接管可能中断复盘。"]]
        summary = [["本局"], ["复盘仅部分完成，确认保存 {written} 项经验变更。", {"written": 4}],
                   ["{role}{status}，已保存 {written} 项。", {"role": "交流组", "status": "已完成复盘", "written": 1}],
                   ["{role}{status}，已保存 {written} 项。", {"role": "战术组", "status": "复盘失败", "written": 1}],
                   ["有 {missing} 项因缺少复盘编号未保存，尚无补交成功回执。", {"missing": 1}],
                   ["{role}{status}，已保存 {written} 项。", {"role": "操作组", "status": "复盘中断", "written": 2}]]
        def notice(source, phrases):
            body = "".join(part[0].format(**part[1]) if len(part) == 2 else part[0] for part in phrases)
            send({**event, "source": source, "review_parts": phrases, "text": body})
            return self.window.chat.toPlainText().splitlines()[-1]
        for language, warning, results in (
            ("en", ("Tactics", "review ID", "Review still in progress for Operator", "interrupt"),
             ("4", "Interaction finished", "Tactics failed", "Missing review ID", "Operator was interrupted", "2")),
            ("zh-Hant", ("戰術組", "編號", "未儲存", "操作組仍在復盤", "接管可能中斷"),
             ("4 項", "交流組已完成", "戰術組復盤失敗", "未儲存", "操作組復盤中斷", "2 項")),
            ("zh-Hans", ("战术组", "编号", "未保存", "操作组仍在复盘", "接管可能中断"),
             ("4 项", "交流组已完成", "战术组复盘失败", "未保存", "操作组复盘中断", "2 项")),
        ):
            self.window.preferences = replace(self.window.preferences, language=language)
            self.window.apply_preferences()
            first = notice("experience_finalize_error", parts)
            last = notice("experience_finalize_completed", summary)
            for word in warning:
                self.assertIn(word, first)
            for word in results:
                self.assertIn(word, last)
        self.assertEqual(self.window.diagnostics.toPlainText(), "")
        self.assertEqual(self.backend.requests, [])

    def test_review_fallback_preserves_legacy_host_messages_and_model_prose(self):
        send = self.backend.event.emit
        event = {"event": "assistant", "role": "interaction", "text": "原文不变"}
        for parts in (None, [], [["新版本消息"]], [["{waiting}仍在复盘。"]], [[{}]], [["现在可以安全关闭。"]]):
            send({**event, "source": "experience_finalize_error", "review_parts": parts})
        send({**event, "review_parts": [["现在可以安全关闭。"]]})
        send({**event, "source": "session_supervisor", "review_parts": [["现在可以安全关闭。"]]})
        self.assertEqual(self.window.chat.toPlainText().count("原文不变"), 8)
        self.assertNotIn("close safely", self.window.chat.toPlainText())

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

    def test_six_tabs_preserve_meaningful_finals_and_route_notice_stays_paged(self):
        window = self.window
        self.assertEqual([window.tabs.tabText(index) for index in range(window.tabs.count())],
                         ["Chat", "Communication log", "Learning", "Role experience", "Save management", "Script library"])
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
