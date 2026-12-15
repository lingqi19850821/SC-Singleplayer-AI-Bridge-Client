"""Offscreen Qt controls with an isolated profile and simulated paired Host replies."""
import os
from dataclasses import replace
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from PySide6.QtCore import Qt, QTimer
from PySide6.QtTest import QTest
from PySide6.QtWidgets import QApplication, QDialog

import app
from preferences import Preferences, save_preferences
from test_public_desktop import FixtureBackend

INITIAL = "fd7741c1-cd89-4e53-8d6d-14a2db04284e"
CURRENT = "34431a93-2e56-44fe-b04e-c87417c8399a"


def status(**changes):
    return dict({"enabled": True, "profile": "public", "limit_mib": 1024, "eligible_count": 3,
                 "eligible_bytes": 1073741824, "skipped_count": 4, "preview_token": INITIAL}, **changes)


class HistoryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.qt = QApplication.instance() or QApplication([])
        app.configure_application(cls.qt)

    def setUp(self):
        profile = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, {"LOCALAPPDATA": str(profile)}))
        self.backend = FixtureBackend()
        options = app.parse_args(["--remote-config", str(profile / "pair.json")])
        options.preferences_path = profile / "desktop-ui.json"
        save_preferences(options.preferences_path, Preferences())
        self.window = app.MainWindow(options, self.backend)
        self.addCleanup(self.close_window)
        self.window.initialize_button.click()
        self.backend.resolve("initialize", {"logged_in": False})
        self.assertEqual([req[0] for req in self.backend.requests], ["initialize"])

    def close_window(self):
        self.backend.running = False
        self.window.close()

    def open_dialog(self):
        # Only the outer settings event loop is substituted to allow delayed replies.
        def choose(settings):
            settings.show()
            settings.history_button.click()
            return QDialog.DialogCode.Rejected

        with patch.object(app.DesktopSettingsDialog, "exec", choose):
            self.window.settings_button.click()
        return self.window._history_dialog

    def test_preview_is_fresh_cancel_and_confirm_once(self):
        dialog = self.open_dialog()
        self.assertEqual(self.backend.requests[-1][:2], ("history_status", {}))
        self.assertFalse(dialog.preview.isEnabled())
        self.backend.resolve("history_status", status())
        self.assertFalse(dialog.confirm.isEnabled())
        dialog.preview.click()
        self.assertEqual(self.backend.requests[-1][:2], ("history_status", {}))
        self.backend.resolve("history_status", status(total_bytes=2147483648, eligible_count=8))
        self.assertIn("8", dialog.summary.text())
        self.assertIn("2,147,483,648", dialog.summary.text())
        self.assertIn("1,073,741,824", dialog.summary.text())
        self.assertIn("Skipped: 4", dialog.summary.text())
        self.assertIn("cannot be undone", dialog.notice.text())
        self.assertFalse(dialog.save.isEnabled())
        dialog.cancel.click()
        dialog.confirm.click()
        self.assertFalse(any(op == "history_clear" for op, *_ in self.backend.requests))
        dialog.preview.click()
        self.backend.resolve("history_status", status(preview_token=CURRENT))
        QTest.mouseClick(dialog.confirm, Qt.MouseButton.LeftButton)
        dialog.confirm.click()
        self.assertEqual(self.backend.requests[-1][:2], ("history_clear", {"preview_token": CURRENT}))
        self.assertEqual(sum(op == "history_clear" for op, *_ in self.backend.requests), 1)
        self.backend.resolve("history_clear", status(eligible_count=0, eligible_bytes=0, preview_token="",
                                                     deleted_count=2, deleted_bytes=4096, warning="partial"))
        self.assertIn("deleted: 2", dialog.notice.text())
        self.assertIn("4,096", dialog.notice.text())
        self.assertIn("kept", dialog.notice.text())
        self.assertFalse(dialog.confirm.isEnabled())

    def test_modal_settings_entry_and_local_diagnostics(self):
        observed = []

        def inspect():
            settings = self.qt.activeModalWidget()
            try:
                observed.append(settings.history_button.isVisible())
                if settings.history_button.isVisible():
                    settings.history_button.click()
                    self.backend.resolve("history_status", status())
                    history = self.qt.activeModalWidget()
                    observed.append(history.preview.isEnabled())
                    history.dismiss.click()
            finally:
                settings.reject()

        for mode in (True, False):
            self.window.remote_mode = mode
            QTimer.singleShot(0, inspect)
            self.window.settings_button.click()
        self.assertEqual(observed, [True, True, False])
        self.assertIsNone(self.window._history_dialog)
        self.assertEqual([req[0] for req in self.backend.requests], ["initialize", "history_status"])

    def test_configure_after_stop_honors_host_profile_and_boundaries(self):
        self.window.stop_button.click()
        self.backend.resolve("stop", {"status": "stopped", "restart_allowed": True})
        dialog = self.open_dialog()
        self.backend.resolve("history_status", status(profile="test", enabled=False))
        self.assertIn("Internal test", dialog.profile.text())
        self.assertFalse(dialog.automatic.isChecked())
        self.assertEqual(dialog.limit.value(), 1024)
        self.assertEqual((dialog.limit.minimum(), dialog.limit.maximum()), (1, 1048576))
        for enabled, limit in ((True, 1), (False, 1048576)):
            dialog.automatic.click()
            dialog.limit.setValue(limit)
            self.assertFalse(dialog.preview.isEnabled())
            dialog.save.click()
            self.assertEqual(self.backend.requests[-1][:2], ("history_configure", {"enabled": enabled, "limit_mib": limit}))
            self.backend.resolve("history_configure", status(profile="test", enabled=enabled, limit_mib=limit))
            self.assertFalse(dialog.save.isEnabled())
            self.assertTrue(dialog.preview.isEnabled())
        self.assertFalse(any(op == "history_clear" for op, *_ in self.backend.requests))

    def test_unconfirmed_settings_and_partial_cleanup_do_not_show_full_success(self):
        dialog = self.open_dialog()
        self.backend.resolve("history_status", status())
        dialog.limit.setValue(160)
        dialog.save.click()
        self.backend.resolve("history_configure", status())
        self.assertIn("unconfirmed", dialog.notice.text())
        dialog.reload.click()
        self.backend.resolve("history_status", status())
        dialog.preview.click()
        self.backend.resolve("history_status", status())
        dialog.confirm.click()
        self.backend.resolve("history_clear", status(deleted_count=0, deleted_bytes=128,
                                                     warning="history_cleanup_incomplete"))
        self.assertIn("incomplete", dialog.notice.text())
        self.assertIn("128", dialog.notice.text())
        self.assertFalse(dialog.confirm.isEnabled())

    def test_disconnected_open_is_read_only_and_makes_no_request(self):
        self.backend.event.emit({"event": "remote_disconnected"})
        dialog = self.open_dialog()
        self.assertIn("Connect", dialog.notice.text())
        for button in (dialog.automatic, dialog.save, dialog.preview, dialog.confirm, dialog.reload):
            self.assertFalse(button.isEnabled())
        self.assertEqual([req[0] for req in self.backend.requests], ["initialize"])

    def test_rejected_preview_must_be_refreshed_and_validated(self):
        dialog = self.open_dialog()
        self.backend.resolve("history_status", status())
        dialog.preview.click()
        self.backend.resolve("history_status", status())
        dialog.confirm.click()
        self.backend.requests[-1][2]({"ok": False, "error": {"code": "history_preview_expired"}})
        self.assertIn("preview expired", dialog.notice.text())
        self.assertFalse(dialog.confirm.isEnabled())
        self.assertFalse(dialog.preview.isEnabled())
        for bad in ({"limit_mib": 0}, {"limit_mib": 1048577}, {"enabled": "false"}, {"profile": "other"},
                    {"eligible_bytes": -1}, {"eligible_count": True}, {"preview_token": ""},
                    {"total_bytes": "1234"}, {"preview_token": "invalid"}):
            dialog.reload.click()
            self.backend.resolve("history_status", status(**bad))
            self.assertFalse(dialog.preview.isEnabled())
        dialog.reload.click()
        self.backend.resolve("history_status", status())
        dialog.preview.click()
        self.backend.resolve("history_status", status(eligible_bytes=0, eligible_count=0, preview_token=""))
        self.assertIn("no eligible", dialog.notice.text())
        self.assertFalse(dialog.confirm.isEnabled())

    def test_stop_late_reply_and_disconnect_never_reuse_preview(self):
        dialog = self.open_dialog()
        self.backend.resolve("history_status", status())
        dialog.preview.click()
        late = self.backend.requests[-1][2]
        self.window.stop()
        self.backend.resolve("stop", {"status": "stopped"})
        late({"ok": True, "result": status()})
        self.assertFalse(dialog.confirm.isEnabled())
        dialog.reload.click()
        self.backend.resolve("history_status", status())
        dialog.preview.click()
        self.backend.resolve("history_status", status())
        self.assertTrue(dialog.confirm.isEnabled())
        self.backend.event.emit({"event": "remote_disconnected"})
        self.assertFalse(dialog.confirm.isEnabled())
        self.assertFalse(dialog.reload.isEnabled())
        self.assertIsNone(dialog.preview_token)
        dialog.confirm.click()
        self.assertFalse(any(op == "history_clear" for op, *_ in self.backend.requests))

    def test_closed_dialog_ignores_late_replies_and_send_failure_is_recoverable(self):
        dialog = self.open_dialog()
        late = self.backend.requests[-1][2]
        dialog.dismiss.click()
        self.assertIsNone(self.window._history_dialog)
        self.qt.processEvents()
        with patch.object(self.backend, "request", return_value=None):
            current = self.open_dialog()
        late({"ok": True, "result": status()})
        self.assertIn("unconfirmed", current.notice.text())
        self.assertFalse(current.preview.isEnabled())
        current.reload.click()
        self.backend.resolve("history_status", status())
        self.assertTrue(current.preview.isEnabled())

    def test_languages_large_font_and_keyboard_default(self):
        for language, expected in (("zh-Hans", "确认永久删除"), ("zh-Hant", "確認永久刪除"),
                                   ("en", "Delete permanently")):
            self.window.preferences = replace(self.window.preferences, language=language, ui_font_size=16)
            self.window.apply_preferences()
            dialog = self.open_dialog()
            self.backend.resolve("history_status", status())
            dialog.preview.click()
            self.backend.resolve("history_status", status(total_bytes=2147483648, warning="partial"))
            self.qt.processEvents()
            self.assertEqual(dialog.confirm.text(), expected)
            self.assertFalse(dialog.confirm.autoDefault())
            self.assertTrue(dialog.confirm.isVisible())
            self.assertEqual(dialog.font().pointSize(), 16)
            for label in dialog.findChildren(app.QLabel):
                self.assertGreaterEqual(label.height(), label.heightForWidth(label.width()), label.text())
            self.assertGreaterEqual(dialog.confirm.width(), dialog.confirm.minimumSizeHint().width())
            self.assertFalse(dialog.confirm.geometry().intersects(dialog.preview.geometry()))
            QTest.keyClick(dialog.cancel, Qt.Key.Key_Return)
            self.assertFalse(any(op == "history_clear" for op, *_ in self.backend.requests))
            dialog.close()
