"""Offscreen Qt event delivery through the Desktop's normal signal and button paths."""
from dataclasses import replace
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
from types import SimpleNamespace
from uuid import uuid4

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_public_desktop import QApplication, FixtureBackend, app
from PySide6.QtCore import Qt
from PySide6.QtTest import QTest
from role_activity import PHASES


class RoleActivityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.qt = QApplication.instance() or QApplication([])
        app.configure_application(cls.qt)

    def setUp(self):
        profile = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, {"LOCALAPPDATA": str(profile)}))
        options = app.parse_args(["--remote-config", str(profile / "connection.json")])
        options.preferences_path = profile / "desktop-ui.json"
        self.backend = FixtureBackend()
        self.window = app.MainWindow(options, self.backend)
        self.addCleanup(self.window.close)
        self.addCleanup(setattr, self.backend, "running", False)
        self.session = str(uuid4())
        self.rows = {role: widgets[2] for role, widgets in self.window.role_widgets.items()}
        self.row = self.rows["operator"]
        self.window.show()

    def start(self, legacy=False, pending=False):
        w, b = self.window, self.backend
        w.initialize_button.click()
        b.resolve("initialize", {"logged_in": True, **({} if legacy else {"role_activity": {"session_id": self.session}})})
        w.models_button.click()
        b.resolve("models", {"data": [{"model": "fixture-model", "supportedReasoningEfforts": ["high"],
                                       "contextWindowRange": {"base": 272000, "max": 872000}}]})
        for role, (combo, effort, _) in w.role_widgets.items():
            combo.setCurrentIndex(1)
            effort.setCurrentIndex(1)
            w.context_boxes[role].click()
        w.create_button.click()
        self.assertTrue(w.roles_pending)
        if not pending:
            b.resolve("start_roles", {"roles": {}})
        self.qt.processEvents()

    def emit(self, seq=1, phase="script", role="operator", **fields):
        self.backend.event.emit({"event": "role_activity", "role": role, "sequence": seq, "phase": phase,
                                 "thread_id": str(role) + "-thread", "elapsed_ms": 4000,
                                 "session_id": self.session, **fields})

    def entry(self, **fields):
        return {"id": str(uuid4()), "role": "operator", "kind": "call", "session_id": self.session,
                "model": "fixture-model", "effort": "high", "created_at": "2026-12-21T01:00:00Z",
                "source": "await waitForGame();", "dependencies": [], "op": "wait", "detail": "completed",
                **fields}

    def resolve(self, **fields):
        self.backend.resolve("role_scripts", {"status": "ok", **fields})

    def click(self, button):
        QTest.mouseClick(button, Qt.MouseButton.LeftButton)
        self.qt.processEvents()

    def test_script_tab_before_roles_and_late_reply_after_role_switch(self):
        w, b = self.window, self.backend
        page = w.script_library
        w.tabs.setCurrentWidget(page)
        self.assertFalse(page.roles.isEnabled())
        self.assertFalse(b.requests)
        w.initialize_button.click()
        b.resolve("initialize", {"logged_in": True, "role_activity": {"session_id": self.session}})
        self.qt.processEvents()
        self.assertTrue(page.roles.isEnabled())
        self.assertFalse(w.roles_started)
        self.assertEqual(b.requests[-1][:2],
                         ("role_scripts", {"role": "operator", "operation": "list", "view": "calls"}))
        old_reply = b.requests[-1][2]
        page.roles.setCurrentIndex(page.roles.findData("tactics"))
        self.assertEqual(b.requests[-1][1]["role"], "tactics")
        self.resolve(entries=[])
        old_reply({"ok": True, "result": {"status": "ok", "entries": [self.entry()]}})
        self.assertEqual(page.items.count(), 0)
        self.assertFalse(page.source.toPlainText())
        self.assertEqual([request[0] for request in b.requests], ["initialize", "role_scripts", "role_scripts"])

    def test_save_pause_notice_uses_only_the_supervisor_receipt(self):
        self.start()
        slot = "Test {1}"
        base = {"event": "assistant", "role": "interaction", "source": "session_supervisor",
                "phase": "final_answer"}
        for language, success, saved, unsaved, paused, uncertain in [
            ("en", "Saved", "Save confirmed", "Save unconfirmed", "Game paused", "Pause unconfirmed"),
            ("zh-Hans", "已确认保存", "已确认存档", "尚未确认存档", "游戏已暂停", "游戏暂停未确认"),
            ("zh-Hant", "已確認儲存", "已確認存檔", "尚未確認存檔", "遊戲已暫停", "遊戲暫停未確認"),
        ]:
            self.window.preferences = replace(self.window.preferences, language=language)
            self.window.apply_preferences()
            for wrote, held in [(True, True), (True, False), (False, True), (False, False)]:
                text = (f"已确认保存「{slot}」并暂停游戏。等待你的继续指令。" if wrote and held else
                        (f"已确认存档「{slot}」写入。" if wrote else f"尚未确认存档「{slot}」写入。")
                        + ("游戏已暂停。" if held else "游戏暂停未确认。") + "未自动重复输入。")
                receipt = {"save_name": slot, "save_confirmed": wrote, "pause_confirmed": held}
                event = {**base, "text": text, "save_pause": receipt}
                self.backend.event.emit(event)
                line = self.window.chat.toPlainText().splitlines()[-1]
                self.assertIn(slot, line)
                self.assertIn(success if wrote and held else saved if wrote else unsaved, line)
                if not (wrote and held):
                    self.assertIn(paused if held else uncertain, line)
                self.assertEqual(event["text"], text)
                for altered in (dict(event, source="other"), dict(event, text=text + " extra"),
                                dict(event, save_pause=None), dict(event, save_pause=dict(receipt, save_confirmed=1)),
                                dict(event, save_pause=dict(receipt, save_name="other")),
                                {k: v for k, v in event.items() if k != "source"}):
                    self.backend.event.emit(altered)
                    self.assertTrue(self.window.chat.toPlainText().endswith(altered["text"]))

    def test_old_host_no_requests_no_activity(self):
        self.start(legacy=True)
        count = len(self.backend.requests)
        self.emit()
        self.row.click()
        self.assertFalse(self.row.isEnabled())
        self.assertEqual(self.row.text(), "Created")
        self.assertEqual(len(self.backend.requests), count)
        self.backend.event.emit({"event": "status", "role": "operator", "phase": "recovering", "mode": "protected"})
        self.assertEqual(self.row.text(), "recovering · protected")

    def test_supervisor_outcome_notices_preserve_reason_and_original_model_text(self):
        self.start()
        self.emit(1, "waiting_model")
        event = {"event": "assistant", "role": "interaction", "source": "session_supervisor",
                 "phase": "final_answer"}
        restored = "剧情结束，战术和操作均已就绪，已恢复 API 控制。"
        ordinary = "终局核查恢复完成，操作组已就绪并恢复 API 控制。"
        unconfirmed = "终局核查未确认当前画面：{}。保留当前暂停，等待明确指令。"
        reason = "screen_unavailable {test} · 原始提示"
        count = len(self.backend.requests)
        for language, ready, paused, unknown, single in (
                ("en", "Tactics and Operator are ready", "remains paused", "unidentified screen", "Operator is ready"),
                ("zh-Hans", "战术和操作均已就绪", "保留当前暂停", "画面不明", "操作组已就绪"),
                ("zh-Hant", "戰術和操作均已就緒", "保留目前暫停", "畫面不明", "操作組已就緒")):
            self.window.preferences = replace(self.window.preferences, language=language)
            self.window.apply_preferences()
            for text, expected in ((restored, ready), (ordinary, single),
                                   (unconfirmed.format(reason), paused), (unconfirmed.format("画面不明"), unknown)):
                original = {**event, "text": text}
                self.backend.event.emit(original)
                chat = self.window.chat.toPlainText().splitlines()[-1]
                self.assertIn(expected, chat)
                if reason in text:
                    self.assertIn(reason, chat)
                self.assertEqual(original["text"], text)
            for original in ({**event, "text": restored + " 其他"},
                             {**event, "text": unconfirmed.format(reason) + " 其他"},
                             {**event, "source": "unrelated", "text": restored},
                             {"event": "assistant", "role": "interaction", "text": restored}):
                self.backend.event.emit(original)
                self.assertTrue(self.window.chat.toPlainText().endswith(original["text"]))
            self.assertIn(app.translate(PHASES["waiting_model"]), self.row.text())
        self.assertEqual(self.window.diagnostics.toPlainText(), "")
        self.assertEqual(len(self.backend.requests), count)

    def test_receipt_localization_keeps_raw_source_and_tool_names(self):
        self.start()
        self.click(self.row)
        dialog = self.row.dialog
        script = "const status = 'completed';"
        for index, (detail, english, simplified, traditional) in enumerate((
                ("running", "Script running", "脚本运行中", "腳本執行中"),
                ("yielded", "result pending", "等待最终结果", "等待最終結果"),
                ("completed", "Script completed", "脚本已完成", "腳本已完成"),
                ("failed", "Script failed", "脚本执行失败", "腳本執行失敗"),
                ("interrupted", "Script interrupted", "脚本已中断", "腳本已中斷"),
                ("unknown_code", "unknown_code", "unknown_code", "unknown_code"))):
            item = self.entry(source=script, op="running", detail=detail, description="completed")
            if index == 1:
                dialog.refresh_button.click()
            elif index >= 2:
                if index == 2:
                    dialog.view.setCurrentIndex(dialog.view.findData("calls"))
                else:
                    dialog.refresh_button.click()
                self.resolve(entries=[{k: item[k] for k in ("id", "kind", "role", "created_at")}])
                dialog.items.activated.emit(1)
                self.assertEqual(self.backend.requests[-1][1]["id"], item["id"])
            self.resolve(entry=item)
            count = len(self.backend.requests)
            for language, expected in (("en", english), ("zh-Hans", simplified), ("zh-Hant", traditional)):
                self.window.preferences = replace(self.window.preferences, language=language)
                self.window.apply_preferences()
                text = dialog.metadata.toPlainText()
                self.assertIn(expected, text)
                self.assertIn(" · running · ", text)
                self.assertTrue(text.endswith(" · completed"))
                self.assertEqual(dialog.entry["detail"], detail)
                self.assertEqual(dialog.source.toPlainText(), script)
                self.assertEqual(len(self.backend.requests), count)

    def test_pending_receipt_model_status_priority_and_local_clock(self):
        self.start(pending=True)
        with patch("role_activity.time.monotonic", return_value=20.0):
            self.emit(phase="waiting_model")
            self.backend.resolve("start_roles", {"roles": {}})
            self.assertEqual(self.row.text(), "Waiting for model · 4 s")
        with patch("role_activity.time.monotonic", return_value=22.0):
            self.row.timer.timeout.emit()
            self.assertEqual(self.row.text(), "Waiting for model · 6 s")
        for seq, phase in enumerate(("recovering", "unavailable", "configuration_unconfirmed", "fault"), 2):
            self.backend.event.emit({"event": "status", "role": "operator", "phase": phase})
            self.emit(seq)
            self.assertEqual(self.row.text(), phase)
        self.backend.event.emit({"event": "status", "role": "operator", "phase": "ready"})
        self.emit(6, "reasoning", detail="PRIVATE", reasoning="PRIVATE", op="PRIVATE")
        self.assertEqual(self.row.text(), "Reasoning · 4 s")
        for widget in self.window.chat, self.window.diagnostics:
            self.assertNotIn("PRIVATE", widget.toPlainText())

    def test_bad_identity_order_unknown_payload_and_new_thread(self):
        self.start()
        self.emit(5)
        for seq, changes in [(4, {}), (5, {}), (6, {"thread_id": ""}), (6, {"elapsed_ms": True}),
                             (6, {"session_id": "other"}), (6, {"role": []}), (6, {"phase": "private"}),
                             (6, {"phase": None}), ("6", {}), (True, {})]:
            self.emit(seq, **{"phase": "reasoning", **changes})
            self.assertEqual(self.row.text(), "Running script · 4 s")
        self.row.click()
        self.emit(6, "compacting", thread_id="replacement")
        self.assertIsNone(self.row.dialog)
        self.assertEqual(self.row.text(), "Compacting · 4 s")
        self.emit(5)
        self.assertEqual(self.row.text(), "Compacting · 4 s")

    def test_backend_script_errors_never_copy_private_payload_to_diagnostics(self):
        messages = [
            {"id": "a", "ok": False, "error": {"source": "PRIVATE"}},
            {"id": "b", "ok": False, "error": "ordinary failure"},
        ]
        raw = b"".join(json.dumps(message).encode() + b"\n" for message in messages)
        errors, replies = [], []
        backend = SimpleNamespace(
            process=SimpleNamespace(readAllStandardOutput=lambda: raw),
            error=SimpleNamespace(emit=errors.append), buffer=bytearray(), wait_ready=False,
            pending={"a": ("role_scripts", replies.append), "b": ("other", replies.append)})
        app.JsonBackend._read_stdout(backend)
        self.assertEqual(errors, ["other: ordinary failure"])
        self.assertEqual(replies, messages)

    def test_critical_mode_and_terminal_receipt_survive_other_events(self):
        self.start()
        self.backend.event.emit({"event": "status", "role": "operator", "phase": "recovering",
                                 "operator_mode": "protected"})
        self.emit(1, "recovering")
        self.assertEqual(self.row.text(), "Recovering · protected · 4 s")
        self.backend.event.emit({"event": "status", "phase": "fault"})
        self.assertIn("Recovering", self.row.text())
        self.emit(2, "idle")
        self.assertIn("recovering", self.row.text())
        self.backend.event.emit({"event": "status", "role": "operator", "phase": "ready"})
        self.assertIn("Idle", self.row.text())
        self.emit(3, "stopped")
        self.emit(4, "receiving")
        self.assertEqual(self.row.text(), "Stopped")
        self.backend.event.emit({"event": "status", "phase": "stopped"})
        self.assertEqual(self.row.text(), "Stopped")
        self.assertFalse(self.row.timer.isActive())

    def test_phase_labels_and_layout_in_three_languages(self):
        self.start()
        self.click(self.row)
        self.resolve(entry=self.entry(detail="running"))
        d = self.row.dialog
        for lang, sample in (("zh-Hans", "等待游戏条件"), ("zh-Hant", "等待遊戲條件"), ("en", "Waiting for game")):
            self.window.preferences = replace(self.window.preferences, language=lang)
            self.window.apply_preferences()
            for seq, phase in enumerate(PHASES, self.row.sequence + 1):
                if phase != "stopped":
                    self.emit(seq, phase)
                    self.assertIn(app.translate(PHASES[phase]), self.row.text())
            self.emit(self.row.sequence + 1, "waiting_game", elapsed_ms=12345000)
            self.emit(self.rows["tactics"].sequence + 1, "waiting_model", "tactics")
            self.emit(self.rows["interaction"].sequence + 1, "compacting", "interaction")
            self.qt.processEvents()
            self.assertIn(sample, self.row.text())
            self.assertIn(app.translate("公开脚本（只读）"), d.windowTitle())
            self.assertIn(app.translate("回执"), d.metadata.toPlainText())
            for role, button in self.rows.items():
                self.assertGreaterEqual(button.width(), button.fontMetrics().horizontalAdvance(button.text()))
                self.assertGreater(button.x(), self.window.context_boxes[role].geometry().right())
                self.assertLess(button.geometry().right(), self.window.width())
            if os.environ.get("ROLE_TEST_IMAGES"):
                root = Path(os.environ["ROLE_TEST_IMAGES"])
                self.assertTrue(self.window.grab().save(str(root / (lang + ".png"))))
                self.assertTrue(d.grab().save(str(root / (lang + "-viewer.png"))))
        self.emit(self.row.sequence + 1, "stopped")
        self.assertEqual(self.row.text(), "Stopped")
        self.assertIsNone(self.row.dialog)

    def test_specific_script_denials_clear_partial_content_without_leaking_payload(self):
        self.start()
        self.click(self.row)
        dialog = self.row.dialog
        self.resolve(entry=self.entry(), next_offset=20)
        dialog.more.click()
        self.resolve(status="unavailable", reason="private_content", detail="PRIVATE")
        self.assertEqual(dialog.source.toPlainText(), "")
        self.assertFalse(dialog.more.isVisible())
        self.assertIn("sensitive information", dialog.hint.text())
        self.assertNotIn("PRIVATE", dialog.hint.text())
        dialog.refresh_button.click()
        self.resolve(status="unavailable", reason="script_metadata_too_large")
        self.assertIn("too large", dialog.hint.text())
        for language, text in (("zh-Hans", "元数据过大"), ("zh-Hant", "中繼資料過大")):
            self.window.preferences = replace(self.window.preferences, language=language)
            self.window.apply_preferences()
            self.assertIn(text, dialog.hint.text())

    def test_manual_current_paging_and_dependencies_are_read_only_and_role_bound(self):
        self.start()
        self.click(self.row)
        d = self.row.dialog
        self.assertEqual(self.backend.requests[-1][:2], ("role_scripts", {"role": "operator", "operation": "current"}))
        dependency = str(uuid4())
        item = self.entry(source="<b>literal</b> ", dependencies=[dependency], reasoning="HIDDEN", token="HIDDEN")
        self.resolve(entry=item, next_offset="opaque")
        self.assertTrue(d.metadata.isReadOnly() and d.source.isReadOnly())
        self.assertNotIn("HIDDEN", d.metadata.toPlainText())
        self.assertIn("completed", d.metadata.toPlainText())
        self.click(d.more)
        self.assertEqual(self.backend.requests[-1][1], {"role": "operator", "operation": "current",
                                                      "id": item["id"], "offset": "opaque"})
        self.resolve(entry={**item, "source": "🐍\n  𠀀"})
        self.assertEqual(d.source.toPlainText(), "<b>literal</b> 🐍\n  𠀀")
        self.click(d.follow)
        self.assertEqual(self.backend.requests[-1][1], {"role": "operator", "operation": "get", "id": dependency})
        self.resolve(entry=self.entry(id=dependency, name="w", kind="script", version=2,
                                      session_id="older", retired=True, source="() => 1"))
        self.assertIn("w v2 · Retired", d.metadata.toPlainText())
        self.assertEqual(d.source.toPlainText(), "() => 1")
        self.click(d.refresh_button)
        self.resolve(status="empty")
        self.assertEqual(d.source.toPlainText(), "")
        self.assertFalse(d.more.isVisible())
        self.assertFalse(d.follow.isVisible())

    def test_history_pages_errors_and_snapshot_replacement(self):
        self.start()
        self.row.click()
        d = self.row.dialog
        old = self.backend.requests[-1][2]
        for view in ("calls", "saved", "versions"):
            d.view.setCurrentIndex(d.view.findData(view))
            self.assertEqual(self.backend.requests[-1][1], {"operation": "list", "role": "operator", "view": view})
            item = self.entry(name="w", kind="script", version=1, session_id="previous")
            self.resolve(entries=[item], next_cursor=item["id"])
            self.assertTrue(d.next.isEnabled())
            d.next.click()
            self.assertEqual(self.backend.requests[-1][1]["cursor"], item["id"])
            self.resolve(entries=[])
            self.assertFalse(d.next.isEnabled())
            d.previous.click()
            self.assertNotIn("cursor", self.backend.requests[-1][1])
            self.resolve(entries=[item])
            d.items.setCurrentIndex(1)
            d.items.activated.emit(1)
            self.resolve(entry=item, next_offset=7)
            d.more.click()
            self.assertEqual(self.backend.requests[-1][1]["offset"], 7)
            self.resolve(entry={**item, "source": " // next"})
            old({"ok": True, "result": {"status": "ok", "entry": self.entry(source="STALE")}})
            self.assertEqual(d.source.toPlainText(), item["source"] + " // next")
        d.refresh_button.click()
        self.resolve(entries=[self.entry(role="tactics")])
        self.assertEqual(d.items.count(), 0)
        self.assertIn("retry", d.hint.text())
        d.refresh_button.click()
        self.backend.requests[-1][2]({"ok": False, "error": "PRIVATE"})
        self.assertNotIn("PRIVATE", d.hint.text())
        d.view.setCurrentIndex(0)
        self.resolve(entry=self.entry(session_id="previous"))
        self.assertEqual(d.source.toPlainText(), "")
        d.refresh_button.click()
        self.resolve(entry=self.entry(role="tactics"))
        self.assertEqual(d.source.toPlainText(), "")

    def test_mid_page_change_does_not_mix_source_or_repeat_a_cursor(self):
        self.start()
        self.row.click()
        d = self.row.dialog
        item = self.entry(source="漢字" * 32000)
        self.resolve(entry=item, next_offset=64000)
        d.more.click()
        self.resolve(entry=self.entry(source="replacement"))
        self.assertEqual(d.source.toPlainText(), item["source"])
        self.assertIn("retry", d.hint.text())
        d.more.click()
        self.resolve(entry=item, next_offset=64000)
        self.assertEqual(d.source.toPlainText(), item["source"])
        d.more.click()
        self.resolve(entry={**item, "source": "終"})
        self.assertEqual(d.source.toPlainText(), item["source"] + "終")
        d.view.setCurrentIndex(1)
        self.resolve(entries=[item], next_cursor=item["id"])
        d.next.click()
        self.resolve(entries=[item], next_cursor=item["id"])
        self.assertFalse(d.next.isEnabled())
        self.assertIn("retry", d.hint.text())

    def test_late_snapshot_after_knowledge_change_episode_and_manual_stop_restart(self):
        self.start()
        self.emit()
        self.row.click()
        callback = self.backend.requests[-1][2]
        self.window.toggle_knowledge_mode(True)
        self.assertIsNone(self.row.dialog)
        self.backend.resolve("set_knowledge_mode", {"knowledge_mode": "isolated_scope"})
        self.row.click()
        callback({"ok": True, "result": {"status": "ok", "entry": self.entry()}})
        self.assertEqual(self.row.dialog.source.toPlainText(), "")
        self.resolve(entry=self.entry())
        self.backend.event.emit({"event": "status", "phase": "session_phase_updated",
                                 "session": {"episode_id": "new", "phase": "binding"}})
        self.assertIsNone(self.row.dialog)
        self.emit()
        self.assertEqual(self.row.text(), "Created")
        self.emit(2)
        self.row.click()
        self.click(self.window.stop_button)
        self.assertIsNone(self.row.dialog)
        self.assertFalse(self.row.timer.isActive())
        self.assertFalse(self.row.isEnabled())
        self.backend.resolve("stop", {"status": "stopped", "restart_allowed": True})
        self.emit(3)
        self.assertEqual(self.row.text(), "Stopped")
        self.window.initialize_button.click()
        self.backend.resolve("restart_session", {"status": "session_reset"})
        old = self.session
        self.session = str(uuid4())
        self.backend.resolve("initialize", {"logged_in": True, "role_activity": {"session_id": self.session}})
        self.window.start_roles()
        self.backend.resolve("start_roles", {"roles": {}})
        self.emit(4, session_id=old)
        self.assertEqual(self.row.text(), "Created")
        self.emit(1)
        self.assertEqual(self.row.text(), "Running script · 4 s")

    def test_concurrent_viewers_disconnect_exit_and_late_callbacks(self):
        self.start()
        self.row.click()
        old = self.backend.requests[-1][2]
        for role, button in self.rows.items():
            self.emit(1, "receiving", role)
            if button != self.row:
                button.click()
                self.assertEqual(self.backend.requests[-1][1]["role"], role)
                self.resolve(entry=self.entry(role=role, source=role))
                self.assertEqual(button.dialog.source.toPlainText(), role)
        self.backend.event.emit({"event": "remote_disconnected"})
        self.backend.exited.emit()
        old({"ok": True, "result": {"status": "ok", "entry": self.entry()}})
        for button in self.rows.values():
            self.assertFalse(button.timer.isActive())
            self.assertIsNone(button.dialog)
            self.assertFalse(button.isEnabled())

    def test_nine_waits_and_desktop_dispatch_cost_with_and_without_viewer(self):
        self.start()
        self.emit(1, "receiving", "interaction")
        self.emit(1, "compacting", "tactics")
        for open_viewer in (False, True):
            if open_viewer:
                self.row.click()
                self.resolve(entry=self.entry(source="for (let i=0; i<9; i++) await waitForGame();"))
            count = len(self.backend.requests)
            durations = []
            for _ in range(9):
                for phase in ("script", "waiting_game"):
                    start = time.perf_counter_ns()
                    self.emit(self.row.sequence + 1, phase)
                    durations.append((time.perf_counter_ns() - start) / 1000)
                    self.assertEqual(self.row.phase, phase)
                    self.assertEqual(self.rows["interaction"].phase, "receiving")
                    self.assertEqual(self.rows["tactics"].phase, "compacting")
            self.assertEqual(len(self.backend.requests), count)
            print(f"Desktop signal to Qt text, viewer={open_viewer}, n={len(durations)}, "
                  f"mean_us={sum(durations)/len(durations):.2f}, max_us={max(durations):.2f}")
