"""Offline Operator action admission and wait execution with the selected API."""
import json
import os
from pathlib import Path
import queue
import sys
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
if not os.environ.get('SCAPI_API_ROOT'):
    raise unittest.SkipTest('select an API to test the paired worker')
from player_session import PlayerSession


class OperatorWaitTests(unittest.TestCase):
    def setUp(self):
        s = self.s = PlayerSession.__new__(PlayerSession)
        s._quiescing = threading.Event()
        s._incoming_queue = queue.PriorityQueue()
        s._foreground_wait_reason = lambda: None
        s._ready_emitted = s._armed = True
        s.automatic = None
        self.frames = []
        s._emit = self.frames.append
        s._timing = Mock()
        s.outbox = SimpleNamespace(cursor=lambda key: None)
        self.control = Mock(return_value={'status': 'observed', 'control': 'player'})
        self.events = []
        s.runtime = SimpleNamespace(
            run_ref='r', failed=False, finished=False, handle=Mock(), suspend=Mock(),
            api=SimpleNamespace(control_state=self.control,
                                resources=lambda: {'status': 'observed', 'minerals': 50}),
            events=SimpleNamespace(read=lambda **kw: {'events': self.events, 'next_cursor': 1}))
        self.wait = dict(id='wait', op='wait_until', purpose='等矿', args={'timeout_ms': 30000})

    def test_missing_or_format_only_purpose_never_runs_or_disarms(self):
        for op in ('wait_until', 'finish'):
            request = dict(op=op, args={'timeout_ms': 250} if op == 'wait_until' else {})
            for value in ({}, *({'purpose': v} for v in (
                    None, 1, False, [], {}, '', ' \r\n\t', '\u2063\n\ufeff', '\u3164',
                    r'\r\n\n', r'\\n\t', r'\u2063\x0a', '\u200b\\n', '—'))):
                with self.subTest(op=op, value=value):
                    result = self.s.request({**request, **value})
                    reason = 'wait_purpose_required' if op == 'wait_until' else 'finish_purpose_required'
                    self.assertEqual(result, dict(status='rejected', reason=reason,
                                                  command_sent=False, automatic_retry=False))
                    self.assertEqual(self.frames[-1]['type'], 'delivery_complete')
        self.control.assert_not_called()
        self.s.runtime.handle.assert_not_called()
        self.s.runtime.suspend.assert_not_called()
        self.assertTrue(self.s._armed)

    def test_no_opt_out_even_with_purpose_or_named_events(self):
        for extra in ({}, {'event_kinds': ['own_under_attack']}, {'minerals_at_least': 1}):
            args = dict(self.wait['args'], wake_on_threat=False, **extra)
            result = self.s.request(dict(self.wait, args=args, purpose='Expected attack'))
            self.assertEqual(result['reason'], 'threat_wake_required')
            self.assertFalse(result['command_sent'] or result['automatic_retry'])
        for flag in (None, 0, 1, 'false', [], {}):
            args = dict(self.wait['args'], wake_on_threat=flag)
            self.assertEqual(self.s.request(dict(self.wait, args=args))['reason'],
                             'invalid_wait_until_arguments')
        self.control.assert_not_called()
        for step in (self.wait, {'op': 'finish', 'args': {}}):
            nested = {key: value for key, value in step.items() if key != 'id'}
            _, error = self.s._validate_action_chain({'args': {'steps': [nested]}})
            self.assertEqual(error, 'unsupported_action_chain_step_op')

    def test_attack_always_wakes_and_named_events_are_additive(self):
        for options in ({}, {'wake_on_threat': True}):
            args = dict(timeout_ms=250, event_kinds=['building_completed'], **options)
            for kind, expected in [('own_under_attack', 'threat_event'), ('enemy_in_view', 'threat_event'),
                                   ('building_completed', 'event_kind')]:
                self.events[:] = [{'sequence': 1, 'kind': kind}]
                result = self.s.request(dict(self.wait, args=args, purpose='等'))
                self.assertEqual(result['triggered_by'], expected)
                self.assertEqual(result['events'], self.events)
        self.assertEqual(self.s.request(dict(self.wait, args=dict(timeout_ms=250, minerals_at_least=50)))
                         ['triggered_by'], 'minerals_at_least')

    def enqueue(self, phase):
        line = json.dumps(dict(type='session_control', id=phase,
                               args=dict(phase=phase, run_ref='r', generation='g')))
        self.s._incoming_queue.put((0, 1, (0, line)))

    def test_pause_victory_freeze_and_stop_have_priority_over_wait(self):
        for state, reason in [({'paused': True}, 'paused'), ({'menu_open': True}, 'menu_open'),
                              ({'visible_phase': dict(available=True, fresh=True, phase='victory_visible')},
                               'visible_victory')]:
            self.enqueue('observe')
            self.s.session_control = Mock(return_value=dict(status='observed', **state))
            self.assertEqual(self.s.request(self.wait)['reason'], reason)
        self.enqueue('freeze')
        self.assertEqual(self.s.request(self.wait)['reason'], 'session_control_pending:freeze')
        self.assertEqual(self.s._incoming_queue.qsize(), 1)
        self.s._quiescing.set()
        self.assertEqual(self.s.request({'op': 'finish'})['reason'], 'host_session_quiescing')
        self.control.assert_not_called()

    def test_readonly_heartbeats_do_not_cut_short_a_real_deadline(self):
        now = 0.0
        def advance(delay):
            nonlocal now
            previous = now
            now += delay
            if int(now) != int(previous) and now < 30:
                self.enqueue('observe')

        self.s.session_control = Mock(return_value=dict(status='observed', gameplay_allowed=True))
        with patch('time.perf_counter', lambda: now), patch('time.sleep', advance):
            result = self.s.request(self.wait)
        self.assertEqual(result['status'], 'timeout')
        self.assertEqual(result['elapsed_ms'], 30000)
        self.assertEqual(self.s.session_control.call_count, 29)
        self.assertEqual(self.frames[-1]['type'], 'delivery_complete')

    def test_busy_read_then_attack_does_not_hide_following_chain_feedback(self):
        import test_action_observation as actions
        fixture = actions.WorkerTests()
        self.addCleanup(fixture.doCleanups)
        fixture.setUp()
        fixture.api.control_state = Mock(side_effect=[
            {'status': 'rejected', 'reason': 'busy'},
            {'status': 'observed', 'control': 'player'}])
        fixture.s.runtime.events = SimpleNamespace(read=Mock(return_value={
            'events': [{'sequence': 1, 'kind': 'own_under_attack'}], 'next_cursor': 1}))
        result = fixture.s.request(self.wait)
        self.assertEqual(result['triggered_by'], 'threat_event')
        self.assertEqual(fixture.api.control_state.call_count, 2)
        fixture.s.runtime.events = None
        self.assertEqual(fixture.s.request(fixture.request)['status'], 'completed')
        self.assertEqual(len(fixture.steps), 2)
        self.assertEqual(fixture.messages[-2]['feedback']['revision'], 1)
        self.assertEqual(fixture.messages[-1]['type'], 'delivery_complete')

    def test_stop_interrupts_an_already_running_wait(self):
        with patch('time.sleep', lambda delay: self.s._quiescing.set()):
            result = self.s.request(self.wait)
        self.assertEqual((result['status'], result['reason']), ('interrupted', 'host_session_quiescing'))

    def test_reasoned_finish_reaches_session_end(self):
        def finish(request):
            self.assertEqual(request['purpose'], 'End the session')
            self.s.runtime.finished = True
            return {'status': 'finishing'}
        self.s.runtime.handle = finish
        self.s.automatic = Mock()
        result = self.s.request(dict(op='finish', args={}, purpose='End the session'))
        self.assertEqual(result['status'], 'finished')
        self.assertFalse(self.s._armed)
        self.s.runtime.suspend.assert_called_once_with()
