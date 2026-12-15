"""Focused worker tests for the native handoff pause and prewarm sample.

The public API/harness is supplied by the operator, so this test loads the real
``player_session.py`` against tiny import stubs. No collector, game process or
native DLL is touched.
"""
import importlib.util
import json
from pathlib import Path
import queue
import sys
import threading
import time
import types
import unittest
from unittest.mock import Mock, patch


HOST = Path(__file__).resolve().parents[1]
if str(HOST) not in sys.path:
    sys.path.insert(0, str(HOST))
RUN = 'run:handoff-fixture'
SESSION = {'pid': 123, 'process_creation': '123456789012345678', 'epoch': 1}


def _module(name, **attributes):
    value = types.ModuleType(name)
    for key, item in attributes.items():
        setattr(value, key, item)
    return value


class FixtureMailboxBusyError(ValueError):
    pass


def _load_player_session():
    class Stage5:
        pass

    class EventLog:
        pass

    class Lifecycle:
        pass

    class ReadyRuntime:
        pass

    class AutomaticInformation:
        pass

    class DeliveryOutbox:
        pass

    class ExperienceStore:
        pass

    scapi = _module('scapi')
    scapi.__path__ = []
    tools = _module('tools')
    tools.__path__ = []
    modules = {
        'api_context': _module('api_context', install_public_api=lambda: None),
        'scapi': scapi,
        'scapi.stage5': _module('scapi.stage5', Stage5=Stage5),
        'scapi.minimap_display': _module('scapi.minimap_display',
            read_minimap_display=lambda *args, **kwargs: {'status': 'unavailable'}),
        'scapi.events': _module('scapi.events', EventLog=EventLog),
        'scapi.lifecycle': _module('scapi.lifecycle', Lifecycle=Lifecycle),
        'scapi.player_runtime': _module('scapi.player_runtime', ReadyRuntime=ReadyRuntime),
        'scapi.player_context': _module('scapi.player_context',
            startup_context=lambda *args, **kwargs: {}, validate_armed_settings=lambda *args: None),
        'scapi.automatic_information': _module('scapi.automatic_information',
            AutomaticInformation=AutomaticInformation, DeliveryOutbox=DeliveryOutbox,
            INFORMATION_OPS=(), text_read=lambda method, **kwargs: method(**kwargs)),
        'scapi.experience': _module('scapi.experience',
            ExperienceStore=ExperienceStore, AUTHOR_ROLES=('tactics', 'operator'),
            ROLE_EXPERIENCE_OPERATIONS=(), execute_role_experience=lambda *args, **kwargs: {}),
        'scapi.wire_identity': _module('scapi.wire_identity',
            encode_public_frame=lambda value: value, decode_request=lambda value: value),
        'tools': tools,
        'tools.stage3_client': _module('tools.stage3_client',
            MailboxBusyError=FixtureMailboxBusyError),
        'game_window_focus': _module('game_window_focus', exact_game_foreground=lambda *args: True),
        'starcraft_screen': _module('starcraft_screen', capture_game_frame=lambda *args: {}),
    }
    for name, value in modules.items():
        if '.' not in name:
            continue
        parent = modules.get(name.rsplit('.', 1)[0])
        if parent is not None:
            setattr(parent, name.rsplit('.', 1)[1], value)
    spec = importlib.util.spec_from_file_location(
        'player_session_handoff_pause_test', HOST / 'player_session.py')
    module = importlib.util.module_from_spec(spec)
    with patch.dict(sys.modules, modules):
        spec.loader.exec_module(module)
    return module


PLAYER = _load_player_session()
MailboxBusyError = FixtureMailboxBusyError


class FakeClient:
    def __init__(self, api):
        self.api = api

    def peek(self):
        return {'state': 3, 'serial': 1, 'epoch': 1, 'enable_actions': 0,
                'active': True, 'tile_pointer': 1}


class FakeApi:
    def __init__(self, *, paused=False, menu_open=False):
        self.paused = paused
        self.menu_open = menu_open
        self.active = True
        self.control = None
        self.menu_actions = []
        self.busy_open_once = False
        self.busy_state_reads = 0
        self.state_reads = 0
        self.state_results = []
        self._client = FakeClient(self)

    def menu_state(self):
        self.state_reads += 1
        if self.state_results:
            return self.state_results.pop(0)
        if self.busy_state_reads:
            self.busy_state_reads -= 1
            raise MailboxBusyError('fixture state busy')
        return {'status': 'observed', 'active': self.active, 'paused': self.paused,
                'menu_open': self.menu_open,
                'control': self.control or ('paused' if self.paused else 'player'),
                'observed_tick_ms': 5}

    def menu_control(self, *, action):
        self.menu_actions.append(action)
        if action == 'open' and self.busy_open_once:
            self.busy_open_once = False
            raise MailboxBusyError('fixture open busy')
        if self.control == 'script':
            return {'status': 'rejected', 'reason': 'script_controlled'}
        if action == 'open':
            self.paused = True
            self.menu_open = True
        elif action == 'close':
            self.paused = False
            self.menu_open = False
        return {'status': 'applied', 'action': action}

    def visible_phase(self, *, max_age_ms):
        return {'available': False, 'phase': 'unknown', 'reason': 'fixture'}


class FakeAutomatic:
    def __init__(self):
        self.calls = 0
        self.busy = 0
        self.failure = None

    def tick(self, *, force=False):
        self.calls += 1
        if self.busy:
            self.busy -= 1
            raise MailboxBusyError('fixture sample busy')
        if self.failure is not None:
            raise self.failure


class FakeOutbox:
    def __init__(self, pending=False):
        self.pending = pending

    def has_pending(self):
        return self.pending

    def public_high_water(self):
        return 4


class FakeLifecycle:
    def status(self):
        return {'gameplay_allowed': True, 'pending': None}


def make_session(*, paused=False, menu_open=False, automatic=None, pending=False):
    session = PLAYER.PlayerSession.__new__(PLAYER.PlayerSession)
    api = FakeApi(paused=paused, menu_open=menu_open)
    session.runtime = types.SimpleNamespace(api=api, run_ref=RUN, startup_complete=True,
                                            failed=False, finished=False)
    session.current_session = dict(SESSION)
    session.run_id = 1
    session._arming_capture = {'capture_generation': 1}
    session._handoff_hold = True
    session._handoff_failure = None
    session._handoff_generation = 'g1'
    session._handoff_run_ref = RUN
    session._handoff_generations = {'g1'}
    session._handoff_pause = None
    session._handoff_baseline = False
    session._handoff_briefing = None
    session._player_control_owned = False
    session._armed = False
    session._quiescing = threading.Event()
    session.closed = False
    session._incoming_queue = None
    session._readonly_wait = None
    session._emitted = set()
    session._health_snapshot = {'view_wait_ms': 500}
    session.automatic = automatic if automatic is not None else FakeAutomatic()
    session.outbox = FakeOutbox(pending)
    session.lifecycle = FakeLifecycle()
    session.compaction_guard = PLAYER.CompactionGuard()
    session.role_protection_guard = PLAYER.RoleProtectionGuard()
    session._private = Mock()
    session._emit = Mock()
    session._new_tips = Mock()
    session._maybe_ready = Mock()
    session._session_health = Mock(return_value={'capture_generation': 1})
    session._session_identity = Mock(return_value=dict(SESSION))
    session._clear_pending_target_meta = Mock()
    session._arm = Mock(side_effect=lambda capture: setattr(session, '_armed', True))
    return session, api


def control(phase, generation='g1'):
    return {'type': 'session_control', 'id': phase,
            'args': {'phase': phase, 'run_ref': RUN, 'generation': generation}}


def busy_menu_state(phase='mutex_acquire'):
    return {'status': 'rejected', 'reason': 'busy', 'diagnostic': {
        'operation': 'menu-state', 'phase': phase,
        'mutex_wait_ms': 200 if phase == 'mutex_acquire' else 0,
        'publication': 'not_started', 'automatic_retry': False}}


class HandoffPauseTest(unittest.TestCase):
    def test_unpaused_hold_samples_once_then_opens_and_release_is_atomic(self):
        session, api = make_session()
        held = session.session_control(control('hold'))
        self.assertEqual(held['status'], 'held', held)
        self.assertTrue(held['handoff_pause_owned'])
        self.assertTrue(held['paused'])
        self.assertTrue(held['menu_open'])
        self.assertEqual(session.automatic.calls, 1)
        self.assertEqual(api.menu_actions, ['open'])
        self.assertTrue(session._handoff_pause['owned'])

        again = session.session_control(control('hold'))
        self.assertTrue(again['handoff_pause_owned'])
        self.assertEqual(session.automatic.calls, 1, 'a repeated hold must not resample')
        self.assertEqual(api.menu_actions, ['open'], 'a repeated hold must not toggle Menu')

        released = session.session_control(control('release'))
        self.assertEqual(released['status'], 'released', released)
        self.assertFalse(released['handoff_pause_owned'])
        self.assertFalse(released['paused'])
        self.assertFalse(released['menu_open'])
        self.assertTrue(released['gameplay_allowed'])
        self.assertEqual(api.menu_actions, ['open', 'close'])
        self.assertIsNone(session._handoff_pause)
        self.assertFalse(session._handoff_hold)
        self.assertEqual(session.automatic.calls, 2, 'release samples once after arming')

    def test_tips_and_human_pause_are_never_owned_or_toggled(self):
        cases = [
            dict(paused=True, menu_open=False, reason='pre_existing_pause'),
            dict(paused=True, menu_open=True, reason='pre_existing_pause'),
            dict(paused=False, menu_open=True, reason='pre_existing_menu'),
        ]
        for case in cases:
            with self.subTest(case=case):
                session, api = make_session(paused=case['paused'], menu_open=case['menu_open'])
                held = session.session_control(control('hold'))
                self.assertEqual(held['status'], 'held', held)
                self.assertFalse(held['handoff_pause_owned'])
                self.assertFalse(held['handoff_pause_sampled'])
                self.assertEqual(session.automatic.calls, 0)
                self.assertEqual(api.menu_actions, [])
                self.assertEqual(session._handoff_pause['reason'], case['reason'])

        # A human pause must not be closed by release either.
        session, api = make_session(paused=True, menu_open=True)
        session.session_control(control('hold'))
        rejected = session.session_control(control('release'))
        self.assertEqual(rejected['status'], 'rejected')
        self.assertEqual(rejected['reason'], 'player_control_not_confirmed')
        self.assertEqual(api.menu_actions, [])
        self.assertTrue(session._handoff_hold)
        self.assertTrue(api.paused)

    def test_transient_mailbox_busy_retries_only_the_read_sample(self):
        automatic = FakeAutomatic()
        automatic.busy = 1
        session, api = make_session(automatic=automatic)
        held = session.session_control(control('hold'))
        self.assertTrue(held['handoff_pause_owned'])
        self.assertEqual(automatic.calls, 2, 'one bounded sample retry')
        self.assertEqual(api.menu_actions, ['open'])

    def test_busy_open_is_observed_once_and_never_retried(self):
        session, api = make_session()
        api.busy_open_once = True
        held = session.session_control(control('hold'))
        self.assertEqual(held['status'], 'failed', held)
        self.assertEqual(held['reason'], 'handoff_pause_menu_busy')
        self.assertEqual(api.menu_actions, ['open'], 'a duplicate open would close the Menu')
        self.assertTrue(session._handoff_hold)
        self.assertEqual(session._handoff_failure, 'handoff_pause_menu_busy')

    def test_unpaused_opening_script_holds_without_input_until_player_control(self):
        session, api = make_session()
        api.control = 'script'

        held = session.session_control(control('hold'))
        self.assertEqual(held['status'], 'held', held)
        self.assertEqual(held['control'], 'script')
        self.assertFalse(held['handoff_pause_owned'])
        self.assertFalse(held['gameplay_allowed'])
        self.assertEqual(session.automatic.calls, 0)
        self.assertEqual(api.menu_actions, [])
        self.assertEqual(session.session_control(control('release'))['reason'],
                         'player_control_not_confirmed')
        session._arm.assert_not_called()

        api.control = 'player'
        healthy = session.session_control(control('health'))
        self.assertEqual(healthy['status'], 'healthy', healthy)
        self.assertEqual(healthy['control'], 'player')
        released = session.session_control(control('release'))
        self.assertEqual(released['status'], 'released', released)
        self.assertTrue(released['gameplay_allowed'])
        self.assertEqual(api.menu_actions, [])
        session._arm.assert_called_once()

    def test_script_that_starts_during_prewarm_is_not_sent_a_menu_input(self):
        session, api = make_session()
        session.automatic.tick = Mock(side_effect=lambda **_: setattr(api, 'control', 'script'))
        held = session.session_control(control('hold'))
        self.assertEqual(held['status'], 'held', held)
        self.assertEqual(held['control'], 'script')
        self.assertFalse(held['handoff_pause_owned'])
        self.assertEqual(api.menu_actions, [])
        session._arm.assert_not_called()

    def test_native_script_rejection_after_last_read_keeps_handoff_held(self):
        session, api = make_session()

        def script_starts(*, action):
            api.control = 'script'
            return FakeApi.menu_control(api, action=action)

        api.menu_control = script_starts
        held = session.session_control(control('hold'))
        self.assertEqual(held['status'], 'held', held)
        self.assertEqual(held['control'], 'script')
        self.assertFalse(held['handoff_pause_owned'])
        self.assertEqual(api.menu_actions, ['open'])
        session._arm.assert_not_called()

    def test_public_busy_retries_unpublished_menu_state_during_hold_and_health(self):
        session, api = make_session()
        api.state_results.append(busy_menu_state())
        held = session.session_control(control('hold'))
        self.assertEqual(held['status'], 'held', held)
        self.assertTrue(held['handoff_pause_owned'])
        self.assertEqual(api.menu_actions, ['open'])

        reads_before = api.state_reads
        api.state_results.append(busy_menu_state('existing_request_in_flight'))
        healthy = session.session_control(control('health'))
        self.assertEqual(healthy['status'], 'healthy', healthy)
        self.assertTrue(healthy['handoff_pause_owned'])
        self.assertEqual(api.state_reads - reads_before, 2)
        released = session.session_control(control('release'))
        self.assertEqual(released['status'], 'released', released)
        self.assertEqual(api.menu_actions, ['open', 'close'])

    def test_public_busy_is_bounded_and_retains_its_diagnostic(self):
        session, api = make_session()
        busy = busy_menu_state()
        api.state_results = [busy] * 4
        held = session.session_control(control('hold'))
        self.assertEqual(held['status'], 'failed', held)
        self.assertEqual(held['reason'], 'native_menu_state_unconfirmed')
        self.assertEqual(held['menu_state_failure'], busy)
        self.assertEqual(api.state_reads, 3)
        self.assertEqual(api.menu_actions, [])
        session._arm.assert_not_called()

    def test_unknown_or_unproven_menu_state_is_not_replayed(self):
        uncertain = [
            {'status': 'outcome_unknown', 'diagnostic': {
                'operation': 'menu-state', 'phase': 'published_wait', 'publication': 'unknown'}},
            {'status': 'rejected', 'reason': 'busy'},
            {'status': 'rejected', 'reason': 'stale_epoch'},
        ]
        for result in uncertain:
            with self.subTest(result=result):
                session, api = make_session()
                api.state_results.append(result)
                held = session.session_control(control('hold'))
                self.assertEqual(held['status'], 'failed', held)
                self.assertEqual(held['menu_state_failure'], result)
                self.assertEqual(api.state_reads, 1)
                self.assertEqual(api.menu_actions, [])

    def test_stop_during_busy_backoff_prevents_further_reads_or_input(self):
        session, api = make_session()
        api.state_results.append(busy_menu_state())
        with patch.object(PLAYER.time, 'sleep', side_effect=lambda _: session._quiescing.set()):
            held = session.session_control(control('hold'))
        self.assertEqual(held['reason'], 'host_session_quiescing')
        self.assertEqual(api.state_reads, 1)
        self.assertEqual(api.menu_actions, [])
        session._arm.assert_not_called()

    def test_human_menu_after_a_failed_open_is_never_claimed_or_closed(self):
        failures = [
            MailboxBusyError('another client owns mailbox'),
            {'status': 'rejected', 'reason': 'busy'},
            {'status': 'rejected', 'reason': 'paused'},
            {'status': 'outcome_unknown'},
        ]
        for failure in failures:
            with self.subTest(failure=failure):
                session, api = make_session()

                def human_opens(*, action):
                    api.menu_actions.append(action)
                    api.paused = api.menu_open = True
                    if isinstance(failure, Exception):
                        raise failure
                    return failure

                api.menu_control = human_opens
                held = session.session_control(control('hold'))
                self.assertEqual(held['status'], 'failed', held)
                self.assertFalse(session._handoff_pause_owned())
                self.assertEqual(session.session_control(control('release'))['status'], 'failed')
                self.assertEqual(api.menu_actions, ['open'])
                session._arm.assert_not_called()

    def test_concurrent_observe_ack_drain_and_busy_sample_do_not_deadlock(self):
        automatic = FakeAutomatic()
        automatic.busy = 1
        session, api = make_session(automatic=automatic, pending=True)
        ack = {'type': 'delivery_ack', 'delivery_id': 7}
        waiting_control = {'type': 'session_control', 'id': 'c-next',
                           'args': control('health')['args']}
        incoming = queue.PriorityQueue()
        incoming.put((0, 0, (time.perf_counter_ns(), json.dumps(waiting_control))))
        incoming.put((1, 1, (time.perf_counter_ns(), json.dumps(ack))))
        session._incoming_queue = incoming
        session.delivery_ack = Mock(side_effect=lambda value: setattr(session.outbox, 'pending', False))
        observed_reasons = []
        stop = threading.Event()

        def observe_loop():
            while not stop.is_set():
                observed_reasons.append(session._readonly_control_interrupt_reason({
                    'status': 'healthy', 'paused': True, 'menu_open': True,
                    'control': 'paused', 'gameplay_allowed': False,
                    'handoff_pause_owned': True,
                    'visible_phase': {'available': True, 'fresh': True, 'phase': 'paused'},
                    'menu_state': {'active': True, 'paused': True, 'menu_open': True,
                                   'control': 'paused'}}))
                time.sleep(0.001)

        worker = threading.Thread(target=observe_loop, daemon=True)
        worker.start()
        time.sleep(0.01)
        try:
            held = session.session_control(control('hold'))
            self.assertTrue(held['handoff_pause_owned'])
            drained = session._drain_queued_delivery_acks()
            self.assertEqual(drained, 1)
            self.assertFalse(session.outbox.has_pending())
            self.assertEqual(incoming.qsize(), 1, 'the priority-0 control stays queued')
            released = session.session_control(control('release'))
            self.assertEqual(released['status'], 'released', released)
        finally:
            stop.set()
            worker.join(2)
        self.assertFalse(worker.is_alive(), 'the observe thread must not deadlock')
        self.assertTrue(observed_reasons)
        self.assertTrue(all(reason is None for reason in observed_reasons))
        self.assertEqual(api.menu_actions, ['open', 'close'])
        self.assertEqual(automatic.calls, 3, 'one busy retry plus the post-arm sample')

    def test_owned_pause_skip_is_not_applied_to_human_pause(self):
        session, _api = make_session(paused=True, menu_open=True)
        reason = session._readonly_control_interrupt_reason({
            'status': 'healthy', 'paused': True, 'menu_open': True, 'control': 'paused',
            'menu_state': {'active': True, 'paused': True, 'menu_open': True, 'control': 'paused'}})
        self.assertEqual(reason, 'paused', 'human pause must still interrupt')
        session._handoff_pause = {'owned': True, 'run_ref': RUN, 'generation': 'g1',
                                  'reason': 'native_menu_owned', 'sampled': True}
        owned = session._readonly_control_interrupt_reason({
            'status': 'healthy', 'paused': True, 'menu_open': True, 'control': 'paused',
            'handoff_pause_owned': True,
            'menu_state': {'active': True, 'paused': True, 'menu_open': True, 'control': 'paused'}})
        self.assertIsNone(owned)

    def test_release_waits_for_protection_without_closing_the_owned_pause(self):
        session, api = make_session()
        session.session_control(control('hold'))
        session.compaction_guard.blocked = True
        rejected = session.session_control(control('release'))
        self.assertEqual(rejected['status'], 'rejected')
        self.assertEqual(rejected['reason'], 'session_protection_active')
        self.assertEqual(api.menu_actions, ['open'])
        self.assertTrue(session._handoff_pause_owned())
        session.compaction_guard.blocked = False
        released = session.session_control(control('release'))
        self.assertEqual(released['status'], 'released', released)
        self.assertEqual(api.menu_actions, ['open', 'close'])
        self.assertFalse(session.compaction_guard.blocked)
        self.assertFalse(session.role_protection_guard.blocked)


if __name__ == '__main__':
    unittest.main()
