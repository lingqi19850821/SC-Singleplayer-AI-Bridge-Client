"""Qt next-mission checks with an isolated profile and the public Desktop fixture."""
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_public_desktop import QApplication, FixtureBackend, app


class ReviewReadyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.qt = QApplication.instance() or QApplication([])
        app.configure_application(cls.qt)

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        env = patch.dict(os.environ, {"LOCALAPPDATA": temp.name})
        env.start()
        self.addCleanup(env.stop)
        options = app.parse_args(["--remote-config", str(Path(temp.name) / "connection.json")])
        options.preferences_path = Path(temp.name) / "desktop-ui.json"
        self.backend = FixtureBackend()
        self.window = app.MainWindow(options, self.backend)
        self.addCleanup(self.window.close)
        self.addCleanup(setattr, self.backend, "running", False)
        self.window.initialize()
        self.backend.resolve("initialize", {"logged_in": False})
        self.window.roles_started = True
        self.victory = dict(phase="victory_wait", episode_id="ep", generation="gen", run_ref="run")

    def status(self, event_phase="session_phase_updated", **session):
        self.backend.event.emit({"event": "status", "phase": event_phase, "session": session})

    def complete(self, **changes):
        self.status("experience_finalize_completed",
                    **{**self.victory, "next_mission_ready": True, **changes})

    def assert_blocked(self):
        count = len(self.backend.requests)
        self.assertFalse(self.window.next_mission_button.isEnabled())
        self.window.next_mission_button.click()
        self.window.continue_next_mission()
        self.assertEqual(len(self.backend.requests), count)

    def test_requires_explicit_host_boolean_and_victory(self):
        self.status(**self.victory)
        self.assert_blocked()
        self.assertTrue(self.window.human_takeover_button.isEnabled())
        for ready in (None, False, 1, "true"):
            self.status(**self.victory, next_mission_ready=ready,
                        experience_finalize={"status": "completed"})
            self.assert_blocked()
        self.status(**self.victory, next_mission_ready=True)
        self.assertTrue(self.window.next_mission_button.isEnabled())
        self.status(**self.victory)
        self.assert_blocked()
        self.status(**{**self.victory, "phase": "briefing_wait"}, next_mission_ready=True)
        self.assert_blocked()
        self.assertTrue(self.window.start_mission_button.isEnabled())

    def test_completion_can_only_update_the_current_victory(self):
        self.complete()
        self.assert_blocked()
        self.status(**self.victory, next_mission_ready=False)
        for field in ("episode_id", "generation", "run_ref"):
            self.complete(**{field: "old"})
            self.assert_blocked()
        self.complete()
        self.backend.event.emit({"event": "status", "phase": "roles_ready"})
        self.assertTrue(self.window.next_mission_button.isEnabled())
        self.window.next_mission_button.click()
        self.assertEqual(self.backend.requests[-1][:2], ("continue_next_mission", {}))
        self.assert_blocked()
        self.status(phase="navigating", episode_id="new", generation="new", run_ref=None)
        self.backend.resolve("continue_next_mission", dict(self.victory, status="accepted"))
        self.complete()
        self.assert_blocked()
        self.assertEqual(self.window.session_phase, "navigating")

    def test_stop_and_restart_invalidate_review_and_delayed_result(self):
        self.status(**self.victory, next_mission_ready=True)
        self.window.next_mission_button.click()
        reply = self.backend.requests[-1][2]
        self.window.stop_button.click()
        self.complete()
        self.assert_blocked()
        self.backend.resolve("stop", {"status": "stopped", "restart_allowed": True})
        self.window.initialize_button.click()
        self.backend.resolve("restart_session", {"status": "session_reset"})
        self.backend.resolve("initialize", {"logged_in": False})
        reply({"ok": True, "result": self.victory})
        self.complete()
        self.assert_blocked()
        self.status(**dict(self.victory, episode_id="new"), next_mission_ready=False)
        self.complete()
        self.assert_blocked()
        self.complete(episode_id="new")
        self.assertTrue(self.window.next_mission_button.isEnabled())
        self.backend.event.emit({"event": "remote_disconnected"})
        self.assert_blocked()

    def test_unsent_retry_and_unconfirmed_request(self):
        self.status(**self.victory, next_mission_ready=True)
        with patch.object(self.backend, "request", return_value=None):
            self.window.next_mission_button.click()
        self.assertTrue(self.window.next_mission_button.isEnabled())
        self.window.next_mission_button.click()
        self.complete()
        self.backend.requests[-1][2]({"ok": False, "result": {"phase": "victory_wait"}})
        self.complete()
        self.assert_blocked()

    def test_review_envelope_and_session_must_agree(self):
        self.status(**self.victory, next_mission_ready=False)
        completed = {"event": "status", "phase": "experience_finalize_completed",
                     "episode_id": "ep", "run_ref": "run", "review_id": "current",
                     "session": dict(self.victory, next_mission_ready=True,
                                     experience_finalize={"review_id": "current"})}
        for field in ("episode_id", "run_ref", "review_id"):
            self.backend.event.emit({**completed, field: "old"})
            self.assert_blocked()
        self.backend.event.emit(completed)
        self.assertTrue(self.window.next_mission_button.isEnabled())
        self.backend.event.emit({"event": "status", "phase": "stopping"})
        self.complete()
        self.assert_blocked()

    def test_human_takeover_and_restored_victory(self):
        self.status(**self.victory, next_mission_ready=False)
        self.window.human_takeover_button.click()
        self.assertEqual(self.backend.requests[-1][0], "enter_human_takeover")
        self.complete()
        self.assert_blocked()
        self.backend.resolve("enter_human_takeover", {"status": "accepted"})
        self.complete()
        self.assert_blocked()
        self.assertTrue(self.window.end_human_takeover_button.isEnabled())
        self.status(**dict(self.victory, run_ref=None), next_mission_ready=True)
        self.assertTrue(self.window.next_mission_button.isEnabled())
        self.complete(next_mission_ready=False)
        self.assertTrue(self.window.next_mission_button.isEnabled())


if __name__ == "__main__":
    unittest.main()
