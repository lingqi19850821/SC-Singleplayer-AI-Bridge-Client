"""Exercise the real Qt log tab with a remote backend fixture, no user profile."""
import os
import sys
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_public_desktop import FixtureBackend, QApplication, Preferences, app, save_preferences
from PySide6.QtCore import QEvent


def row(number, text=None, state="queued"):
    return {"sequence": number, "message_id": f"id{number}", "from": "tactics", "to": "operator",
            "text": text or f"message {number}", "type": f"route_{state}"}


def page(version, numbers, *, identity="A", known=(), receipts=None, cursor=None):
    return {"communication_id": identity, "version": version, "next_cursor": cursor,
            "items": [row(number) for number in numbers if number not in known],
            "order": [{"sequence": number, "receipts": (receipts or {}).get(number, [])} for number in numbers]}


class CommunicationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.qt = QApplication.instance() or QApplication([])
        app.configure_application(cls.qt)

    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, {"LOCALAPPDATA": str(root)}))
        options = app.parse_args(["--remote-config", str(root / "fixture.json")])
        options.preferences_path = root / "preferences.json"
        save_preferences(options.preferences_path, Preferences())
        self.backend = FixtureBackend()
        self.window = app.MainWindow(options, self.backend)
        self.addCleanup(self.close_window)
        self.window.show()
        self.log = self.window.communication_json
        self.requests = self.backend.requests
        self.window.initialize_button.click()

    def close_window(self):
        # FixtureBackend retains callbacks (including the window) after a
        # reply. Dispose the two Qt objects while the application still lives.
        self.backend.running = False
        self.backend.requests.clear()
        self.window.close()
        for obj in (self.window, self.backend):
            obj.deleteLater()
            self.qt.sendPostedEvents(obj, QEvent.Type.DeferredDelete)

    def start(self, legacy=False):
        capability = {} if legacy else {"communication_log": {"newest_first": True, "communication_id": "A"}}
        self.backend.resolve("initialize", {"logged_in": True, **capability})
        self.assertEqual(len(self.requests), 1)
        self.window.tabs.setCurrentWidget(self.window.communication_page)
        self.assertEqual(self.requests[-1][0], "communication_log")
        self.assertEqual(self.requests[-1][1], {"limit": 32} if legacy else {"limit": 32, "newest_first": True})

    def receive(self, data):
        self.backend.resolve("communication_log", data)
        self.qt.processEvents()

    def change(self, version, identity="A"):
        self.backend.event.emit({"event": "communication_changed", "version": version, "communication_id": identity})

    def test_incremental_merge_during_refresh_and_no_chat_or_diagnostic_leak(self):
        self.start()
        self.change(2)
        self.change(3)
        self.assertEqual(len(self.requests), 2)
        self.receive(page(1, [1], cursor="more"))
        self.assertIn("Queued", self.log.toPlainText())
        self.assertEqual(self.requests[-1][1], {"limit": 32, "newest_first": True, "known_sequences": [1]})
        self.receive(page(3, [2, 1], known=[1], receipts={1: [{"type": "route_unresponsive"}]}))
        self.assertIn("Receipt timed out", self.log.toPlainText())
        self.assertLess(self.log.toPlainText().index("message 2"), self.log.toPlainText().index("message 1"))
        self.change(4)
        self.receive(page(4, [2, 1], known=[1, 2],
                          receipts={1: [{"type": "route_unresponsive"}, {"type": "route_accepted"}],
                                    2: [{"type": "route_unresolved", "error": {"message": "offline"}}]}))
        self.change(3)
        self.change(4)
        self.assertEqual(len(self.requests), 4)
        text = self.log.toPlainText()
        self.assertEqual(text.count("message 1"), 1)
        self.assertIn("Delivered", text)
        self.assertIn("Delivery unconfirmed", text)
        self.assertNotIn("offline", text)
        self.assertNotIn("message_id", text)
        self.window.communication_details.click()
        self.assertIn("offline", self.log.toPlainText())
        self.assertIn("message_id", self.log.toPlainText())
        self.assertEqual(self.log.toPlainText().count("message 1"), 1)
        self.window.communication_details.click()
        self.assertNotIn("message 1", self.window.chat.toPlainText() + self.window.diagnostics.toPlainText())
        self.window.communication_refresh.click()
        self.assertNotIn("known_sequences", self.requests[-1][1])
        self.change(5)
        self.receive(page(5, [3, 2, 1]))
        self.assertEqual(len(self.requests), 5)
        self.assertIn("message 3", self.log.toPlainText())

    def test_history_and_scroll_position_survive_pushes_and_inflight_refresh(self):
        self.start()
        self.receive(page(2, [2], cursor="older"))
        self.window.communication_next.click()
        self.assertEqual(self.requests[-1][1]["cursor"], "older")
        self.change(3)
        self.receive(page(2, [1]))
        self.change(4)
        self.assertEqual(len(self.requests), 3)
        self.assertIn("message 1", self.log.toPlainText())
        self.assertIn("Updates available", self.window.communication_label.text())
        self.window.communication_prev.click()
        self.assertEqual(self.requests[-1][1]["known_sequences"], [2])
        long = page(4, [4, 3, 2], known=[2])
        long["items"][0]["text"] = "line\n" * 250
        self.receive(long)
        self.change(5)
        self.assertEqual(len(self.requests), 5)
        scroll = self.log.verticalScrollBar()
        scroll.setValue(40)
        self.receive(page(5, [5, 4, 3, 2], known=[4, 3, 2]))
        self.change(6)
        self.assertEqual(scroll.value(), 40)
        self.assertEqual(len(self.requests), 5)
        self.assertIn("line\nline", self.log.toPlainText())
        scroll.setValue(0)
        self.qt.processEvents()
        self.assertEqual(len(self.requests), 6)
        self.receive(page(6, [6, 5, 4, 3, 2], known=[4, 3, 2]))
        self.assertIn("message 6", self.log.toPlainText())
        self.window.tabs.setCurrentIndex(0)
        self.change(7)
        self.assertEqual(len(self.requests), 6)
        self.window.tabs.setCurrentWidget(self.window.communication_page)
        self.assertEqual(len(self.requests), 7)

    def test_rotation_and_stop_reject_late_callbacks_but_keep_manual_stopped_reads(self):
        self.start()
        old = self.requests[-1][2]
        self.window.learning_pages = [{"items": ["untouched"]}]
        self.backend.event.emit({"event": "status", "phase": "communication_log_rotated",
                                 "previous_communication_id": "A", "communication_id": "B"})
        self.assertEqual(self.window.learning_pages, [{"items": ["untouched"]}])
        old({"ok": True, "result": page(1, [1])})
        self.change(500)
        self.assertEqual(self.log.toPlainText(), "")
        self.receive(page(3, [3], identity="B"))
        self.assertEqual(len(self.requests), 3)
        self.change(4, "B")
        pending = self.requests[-1][2]
        self.window.stop()
        self.assertFalse(self.window.communication_loading)
        pending({"ok": True, "result": page(4, [4], identity="B")})
        self.change(5, "B")
        self.assertIn("message 3", self.log.toPlainText())
        self.backend.resolve("stop", {"status": "stopped"})
        self.change(6, "B")
        self.assertEqual(len(self.requests), 5)
        self.window.communication_refresh.click()
        self.receive(page(6, [6], identity="B"))
        self.assertIn("message 6", self.log.toPlainText())

    def test_failure_does_not_spin_and_stale_cursor_retries_once(self):
        self.start()
        self.receive(page(1, [1], cursor="old"))
        self.change(2)
        self.requests[-1][2]({"ok": False})
        self.assertEqual(len(self.requests), 3)
        self.assertIn("message 1", self.log.toPlainText())
        self.assertTrue(self.window.communication_refresh.isEnabled())
        self.window.communication_next.click()
        self.receive({"stale_cursor": True, "communication_id": "B"})
        self.receive({"stale_cursor": True, "communication_id": "C"})
        self.assertEqual(len(self.requests), 5)
        self.assertFalse(self.window.communication_loading)
        self.assertIn("Refresh manually", self.window.communication_label.text())
        self.window.communication_refresh.click()
        self.receive(page(7, [7], identity="C"))
        self.assertIn("message 7", self.log.toPlainText())

    def test_fragment_with_receipts_shows_plain_text_then_exact_details(self):
        self.start()
        chunk = ("中文 🌙 \\ quote \"\n" * 8000)
        fields = row(1)
        del fields["text"]
        for version, label in ((1, "Queued"), (2, "Receipt timed out"), (3, "Delivered")):
            if version > 1:
                self.change(version)
            receipts = [{"type": "route_unresponsive"}, {"type": "route_accepted"}][:version - 1]
            part = page(version, [1], known=[1], cursor="more", receipts={1: receipts})
            part["record_fragment"] = {"text": chunk, "continued": False, "complete": False, "fields": fields}
            self.receive(part)
            self.assertIn(label, self.log.toPlainText())
            self.assertTrue(self.log.toPlainText().endswith(chunk))
            self.assertNotIn("message_id", self.log.toPlainText())
        self.window.communication_details.click()
        self.assertIn("route_unresponsive", self.log.toPlainText())
        self.assertIn("route_accepted", self.log.toPlainText())
        self.assertEqual(self.log.toPlainText().count(chunk), 1)

    def test_legacy_raw_pages_and_notice_coalesce_across_boundaries_in_three_languages(self):
        self.start(legacy=True)
        self.receive({"items": [row(1), {**row(2), "at_utc": "2026-12-15T23:12:10.065Z"}], "next_cursor": "legacy"})
        self.assertEqual(self.requests[-1][1], {"limit": 32, "cursor": "legacy"})
        self.backend.event.emit({"event": "route_notice", "status": "accepted", "message_id": "id2",
                                 "from": "tactics", "to": "operator", "text": "message 2"})
        self.receive({"items": [row(1, state="accepted")], "next_cursor": None})
        for language, label, details in (("zh-Hans", "已送达", "显示详细信息"), ("zh-Hant", "已送達", "顯示詳細資訊"),
                                         ("en", "Delivered", "Show details")):
            self.window.preferences = replace(self.window.preferences, language=language)
            self.window.apply_preferences()
            text = self.log.toPlainText()
            self.assertEqual(self.window.communication_details.text(), details)
            self.assertIn("2026-12-15 23:12:10 UTC", text)
            self.assertNotIn("23:12:10.065Z", text)
            self.window.communication_details.click()
            self.assertIn("2026-12-15T23:12:10.065Z", self.log.toPlainText())
            self.window.communication_details.click()
            self.assertEqual(text.count(label), 2)
            self.assertEqual(text.count("message 1"), 1)
            self.assertLess(text.index("message 2"), text.index("message 1"))
        self.backend.event.emit({"event": "route_notice", "status": "unresponsive", "message_id": "id3",
                                 "from": "operator", "to": "tactics", "text": "original\n全文"})
        self.assertIn("original\n全文", self.log.toPlainText())
        self.assertEqual(len(self.requests), 3)

    def test_long_original_fragment_and_history_buttons(self):
        self.start()
        for index in range(2):
            part = page(1, [1], known=[1], cursor="part" if not index else None)
            part["record_fragment"] = {"text": ("片段" + str(index)) * 1000,
                                       "continued": bool(index), "complete": bool(index)}
            self.receive(part)
            self.assertEqual(self.log.toPlainText(), part["record_fragment"]["text"])
            if not index:
                self.window.communication_next.click()
        self.assertFalse(self.window.communication_next.isEnabled())
        self.window.communication_prev.click()
        self.assertEqual(self.log.toPlainText(), "片段0" * 1000)


if __name__ == "__main__":
    unittest.main()
