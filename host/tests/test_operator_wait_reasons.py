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

    def test_invalid_supplied_purpose_or_missing_finish_reason_never_runs_or_disarms(self):
        for op in ('wait_until', 'finish'):
            request = dict(op=op, args={'timeout_ms': 250} if op == 'wait_until' else {})
            samples = [{'purpose': v} for v in (
                    None, 1, False, [], {}, '', ' \r\n\t', '\u2063\n\ufeff', '\u3164',
                    r'\r\n\n', r'\\n\t', r'\u2063\x0a', '\u200b\\n', '—')]
            if op == 'finish':
                samples.append({})
            for value in samples:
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

    def test_alert_reaches_automatic_outbox_before_wait_returns(self):
        import test_action_observation as actions
        fixture = actions.WorkerTests()
        self.addCleanup(fixture.doCleanups)
        fixture.setUp()
        fixture.api.control_state = self.control
        hit = dict(kind='own_under_attack', sequence=1, offscreen=True, location_alert=True,
                   minimap_pixel={'x': 9, 'y': 7}, camera_target={'x': 120, 'y': 96})

        def read(*, limit, cursor):
            return dict(events=[hit] if cursor is None else [], next_cursor=1,
                        last_sequence=1, has_more=False)

        s = fixture.s
        s.runtime.events = SimpleNamespace(head=lambda: {'last_sequence': 1}, read=read)
        result = s.request(dict(op='wait_until', args=dict(timeout_ms=250, wake_on_threat=False)))
        self.assertEqual(result['status'], 'timeout')
        self.assertEqual(result['events'], [hit])
        self.assertEqual([msg['type'] for msg in fixture.messages],
                         ['information', 'response', 'delivery_complete'])
        records = fixture.messages[0]['records']
        self.assertEqual([ev for row in records if row['source'] == 'events'
                          for ev in row['result']['events']], [hit])
        self.assertEqual(s.outbox.cursor('events:run'), 1)
        self.assertEqual(len(list(s.outbox.pending())), 1)
        self.assertFalse(fixture.steps)

    def test_opt_out_is_local_to_one_wait_and_keeps_events_until_timeout(self):
        hit = {'sequence': 1, 'kind': 'own_under_attack'}
        contact = {'sequence': 2, 'kind': 'enemy_in_view'}
        pages = Mock(side_effect=[
            {'events': [hit], 'next_cursor': 1},
            {'events': [contact], 'next_cursor': 2},
            {'events': [], 'next_cursor': 2},
            {'events': [hit, contact, dict(hit, sequence=3)], 'next_cursor': 3}])
        self.s.runtime.events.read = pages
        now = 0.0

        def advance(delay):
            nonlocal now
            now += delay

        with patch('time.perf_counter', lambda: now), patch('time.sleep', advance):
            result = self.s.request({'op': 'wait_until', 'args': {
                'timeout_ms': 250, 'wake_on_threat': False}})
            self.assertEqual((result['status'], result['elapsed_ms']), ('timeout', 250))
            self.assertEqual(result['events'], [hit, contact])
            self.assertFalse(result['command_sent'] or result['automatic_retry'])
            self.assertEqual([c.kwargs['cursor'] for c in pages.call_args_list], [None, 1, 2])
            # A new wait reads from the public cursor. A private read never ACKs it.
            result = self.s.request({'op': 'wait_until', 'args': {'timeout_ms': 250, 'wake_on_threat': True}})
            self.assertEqual(result['triggered_by'], 'threat_event')
            self.assertEqual(result['events'], [dict(hit, sequence=3)])
            self.assertIsNone(pages.call_args.kwargs['cursor'])

    def test_building_wait_accepts_old_script_spelling_and_preserves_public_event(self):
        for i, names in enumerate((['construction_completed'], ['building_completed'],
                                   ['construction_completed', 'building_completed']), 734):
            self.events[:] = [dict(sequence=i, kind='building_completed', building_name='Zerg Hatchery')]
            result = self.s.request({'op': 'wait_until', 'args': {'timeout_ms': 250, 'event_kinds': names}})
            self.assertEqual(result['triggered_by'], 'event_kind')
            self.assertEqual(result['events'], self.events)
            self.assertFalse(result['command_sent'])

    def test_opt_out_keeps_named_threats_other_events_and_resource_conditions(self):
        sequence = 0
        for kind in ('own_under_attack', 'offscreen_enemy_contact', 'ui_error'):
            args = dict(timeout_ms=250, wake_on_threat=False, event_kinds=[kind])
            for reason in ({}, {'purpose': 'Expected attack'}):
                sequence += 1
                self.events[:] = [{'sequence': sequence, 'kind': kind}]
                result = self.s.request({'op': 'wait_until', 'args': args, **reason})
                self.assertEqual(result['triggered_by'], 'event_kind')
                self.assertEqual(result['events'], self.events)
        args = dict(timeout_ms=250, wake_on_threat=False, minerals_at_least=50)
        self.assertEqual(self.s.request(dict(self.wait, args=args))['triggered_by'], 'minerals_at_least')

    def test_wake_flag_is_boolean_and_wait_cannot_be_a_chain_step(self):
        for flag in (None, 0, 1, 'false', [], {}):
            args = dict(self.wait['args'], wake_on_threat=flag)
            self.assertEqual(self.s.request(dict(self.wait, args=args))['reason'],
                             'invalid_wait_until_arguments')
        self.control.assert_not_called()
        for step in (self.wait, {'op': 'finish', 'args': {}}):
            nested = {key: value for key, value in step.items() if key != 'id'}
            _, error = self.s._validate_action_chain({'args': {'steps': [nested]}})
            self.assertEqual(error, 'unsupported_action_chain_step_op')

    def test_threat_wake_is_opt_in_and_named_events_remain_additive(self):
        sequence = 0
        for options in ({}, {'wake_on_threat': True}):
            args = dict(timeout_ms=250, event_kinds=['building_completed'], **options)
            threat = 'threat_event' if options else 'timeout'
            for kind, expected in [('own_under_attack', threat), ('enemy_in_view', threat),
                                   ('building_completed', 'event_kind')]:
                sequence += 1
                self.events[:] = [{'sequence': sequence, 'kind': kind}]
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
        result = fixture.s.request(dict(self.wait, args=dict(self.wait['args'], wake_on_threat=True)))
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

    def test_opt_out_cannot_delay_pause_or_stop(self):
        request = {'op': 'wait_until', 'args': {'timeout_ms': 30000, 'wake_on_threat': False}}
        self.enqueue('observe')
        self.s.session_control = Mock(return_value=dict(status='observed', paused=True))
        self.assertEqual(self.s.request(request)['reason'], 'paused')
        self.events[:] = [{'sequence': 1, 'kind': 'own_under_attack'}]
        with patch('time.sleep', lambda delay: self.s._quiescing.set()):
            result = self.s.request(request)
        self.assertEqual((result['status'], result['reason']), ('interrupted', 'host_session_quiescing'))
        self.assertEqual(result['events'], self.events)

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
