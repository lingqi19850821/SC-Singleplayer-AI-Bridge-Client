"""Worker FIFO interrupts, journal replay and current-frame boundaries on ABI 27."""

from contextlib import closing
import json
import os
from pathlib import Path
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

if not os.environ.get('SCAPI_API_ROOT'):
    raise unittest.SkipTest('select the paired API')
import test_action_observation as fixture
from player_session import EventLog, read_player_input
from scapi.wire_identity import encode_public_frame
from tools.stage4_event_journal import Event, Journal, JournalOrderError


class InterruptTests(unittest.TestCase):
    def setUp(self):
        f = self.f = fixture.WorkerTests()
        self.addCleanup(f.doCleanups)
        f.setUp()
        self.s = f.s
        self.queue = f.s._incoming_queue
        self.auto = f.s.automatic
        self.api = f.api
        self.api.control_state = Mock(return_value=dict(status='observed', control='player', actions_allowed=True))
        self.api.resources = lambda: dict(status='observed', minerals=99, gas=42, supply=[{'available': 6}])
        self.wait = dict(op='wait_until', id='lean-1', args=dict(timeout_ms=250))
        self.control = dict(type='interrupt_action', id='control-2',
                            args=dict(request_id='lean-1', reason='operator_interrupt'))
        self.sequence = 0
        self.journal = []
        self.s.runtime.events = SimpleNamespace(read=self.read)

    def read(self, *, limit, cursor):
        # Real cursors are opaque. The later page sorts before the first.
        self.assertEqual(limit, 64)
        start = 0 if cursor is None else int(cursor.split('/')[1])
        rows = self.journal[start:start + limit]
        end = start + len(rows)
        return dict(status='ok', events=list(rows), has_more=end < len(self.journal),
                    next_cursor=('Z/' if end <= 2 else 'A/') + str(end))

    def enqueue(self, message, priority=2):
        self.sequence += 1
        self.queue.put((priority, self.sequence, (0, json.dumps(message))))

    def control_results(self):
        return [m['result'] for m in self.f.messages if m['type'] == 'interrupt_action_result']

    def test_21338_21342_and_18152_18156_private_wait_does_not_ack_a_page(self):
        wait = dict(self.wait, args=dict(timeout_ms=250, wake_on_threat=True,
                                        event_kinds=['ui_error', 'visible_death']))
        self.journal.extend(dict(sequence=n, kind='offscreen_enemy_contact') for n in (2046, 2047))
        self.assertEqual(self.s.request(wait)['events'], self.journal)
        self.journal.extend(dict(sequence=n, kind='production_completed') for n in (2048, 2049, 2050))
        again = self.s.request(wait)
        self.assertEqual((again['status'], again['events']), ('timeout', self.journal[2:]))
        self.assertIsNone(self.s.outbox.cursor('events:run'))
        self.assertFalse(self.f.samples)
        self.auto.pump_events_only()
        self.assertEqual(self.s.outbox.cursor('events:run'), 'A/5')
        self.assertEqual([ev for m in self.f.messages for row in m.get('records', [])
                          if row['source'] == 'events' for ev in row['result']['events']], self.journal)
        self.s._apply_delivery.assert_not_called()
        self.s.delivery_ack(dict(type='delivery_ack', delivery_id='1'))
        self.s._apply_delivery.assert_called_once()
        self.s.runtime.run_ref = 'next'
        self.journal[:] = [dict(sequence=1572, kind='offscreen_enemy_contact')]
        self.assertEqual(self.s.request(wait)['triggered_by'], 'threat_event')
        self.journal.extend([
            dict(sequence=1573, kind='own_under_attack', feedback='visible_weapon_impact', observed_tick_ms=0),
            dict(sequence=1574, kind='own_under_attack', feedback='visible_weapon_impact', observed_tick_ms=1),
            dict(sequence=1575, kind='visible_death')])
        hit = self.s.request(wait)
        self.assertEqual(hit['triggered_by'], 'threat_event')
        self.assertEqual(hit['events'], self.journal[1:])
        self.assertEqual(hit['view_refresh']['status'], 'fresh')
        duplicate = self.s.request(wait)
        self.assertEqual((duplicate['status'], duplicate['events']), ('timeout', []))
        self.api._epoch += 1
        self.assertEqual(self.s.request(wait)['events'], self.journal)
        self.s.runtime.run_ref = 'another'
        self.assertEqual(self.s.request(wait)['events'], self.journal)

    def test_ordered_journal_never_skips_pages_or_accumulates_returned_ids(self):
        folder = self.enterContext(tempfile.TemporaryDirectory(dir=os.environ.get('SCAPI_STATE_ROOT')))
        path = Path(folder) / 'journal.sqlite3'
        writer = self.enterContext(closing(Journal(path)))
        run = writer.start_run(3)
        def event(n, kind):
            return Event(n, 3, n, kind, 0, 0, 0, b'')
        with self.assertRaises(JournalOrderError):
            writer.append(run, [event(2, 6)])
        # An obsolete invisible alert page, followed by a page of research
        # and two contacts on separate pages. Head already reports 194.
        writer.append(run, (event(n, 20 if n <= 64 else 3 if n in (129, 194) else 6)
                            for n in range(1, 195)))
        log = self.enterContext(closing(EventLog(path, run, encoding='cp1252')))
        self.s.runtime.events = log
        first = log.read(limit=64)
        self.assertEqual((first['events'], first['last_sequence']), ([], 194))
        self.assertIsInstance(first['next_cursor'], str)
        self.s.automatic = None  # Let the private reader run ahead of automatic delivery.
        wait = dict(self.wait, args=dict(timeout_ms=250, wake_on_threat=True))
        for start, stop in [(65, 192), (193, 194)]:
            result = self.s.request(wait)
            self.assertEqual(result['triggered_by'], 'threat_event')
            self.assertEqual([e['sequence'] for e in result['events']], list(range(start, stop + 1)))
            self.assertEqual(self.s._wait_event_through, stop)
            self.assertFalse(self.s._wait_event_sequences)
        self.assertEqual(self.s.request(wait)['events'], [])
        self.assertIsNone(self.s.outbox.cursor('events:run'))
        self.s.automatic = self.auto
        for _ in range(4):
            self.auto.pump_events_only()
        self.s._apply_delivery.assert_not_called()
        while self.s._emitted:
            self.s.delivery_ack(dict(type='delivery_ack', delivery_id=next(iter(self.s._emitted))))
        sent = [e['sequence'] for m in self.f.messages for r in m.get('records', [])
                if r['source'] == 'events' for e in r['result']['events']]
        self.assertEqual(sent, list(range(65, 195)))
        self.assertIsInstance(self.s.outbox.cursor('events:run'), str)
        writer.append(run, [event(195, 3)])
        self.assertEqual([e['sequence'] for e in self.s.request(wait)['events']], [195])
        # Loading a new run can reuse the same epoch and event numbers.
        next_run = writer.start_run(3)
        writer.append(next_run, [event(1, 3)])
        self.s.runtime.run_ref = 'loaded'
        self.s.runtime.events = self.enterContext(closing(EventLog(path, next_run, encoding='cp1252')))
        self.assertEqual([e['sequence'] for e in self.s.request(wait)['events']], [1])

    def test_multiple_receipts_preserve_heartbeat_priority_and_matching_interrupt(self):
        self.journal.append(dict(sequence=1, kind='research_completed'))
        self.auto.pump_events_only()
        receipt = dict(type='delivery_ack', delivery_id=next(iter(self.s._emitted)))
        for _ in range(3):
            self.enqueue(receipt, 1)
        self.enqueue(self.control)
        self.enqueue(dict(type='session_control', id='observe',
                          args=dict(phase='observe', run_ref='run', generation='g')), 0)
        self.s.session_control = Mock(return_value=dict(status='observed', gameplay_allowed=True))
        self.assertIsNone(self.s._take_action_interrupt(self.wait))
        self.assertEqual(self.queue.qsize(), 5)
        self.assertEqual(self.s.request(self.wait)['reason'], 'operator_interrupt')
        self.s.session_control.assert_called_once()
        self.assertEqual(self.control_results(), [{'status': 'accepted'}])
        while not self.queue.empty():
            self.s.delivery_ack(self.s._queued_control_value(self.queue.get_nowait()))
        self.assertEqual([m['delivery_id'] for m in self.f.messages if m['type'] == 'delivery_acked'],
                         [receipt['delivery_id']] * 3)
        self.assertEqual(sum(1 for call in self.s._apply_delivery.call_args_list
                             if any(row['op'] == 'events' for row in call.args[0]['public_results'])), 1)

    def test_same_batch_gaps_and_opaque_page_continuation_preserve_new_wakes(self):
        wait = dict(self.wait, args=dict(timeout_ms=250, event_kinds=['ui_error']))
        self.journal[:] = [dict(sequence=20, kind='ui_error')]
        self.assertEqual(self.s.request(wait)['events'], self.journal)
        self.journal.extend(dict(sequence=n, kind='production_completed') for n in range(21, 84))
        self.journal.append(dict(sequence=19, kind='ui_error'))
        self.journal.append(dict(sequence=19, kind='ui_error'))
        result = self.s.request(wait)
        self.assertEqual(result['triggered_by'], 'event_kind')
        self.assertEqual(result['events'], self.journal[1:-1])
        self.assertEqual(result['elapsed_ms'], 0)
        self.assertEqual(self.s.request(wait)['events'], [])

    def test_12460_current_view_is_published_without_waiting_for_event_ack(self):
        self.journal.append(dict(sequence=891, kind='enemy_in_view', observed_tick_ms=0xffffffff))
        self.s.runtime.events.head = lambda: dict(last_sequence=891)
        result = self.s.request(dict(self.wait, args=dict(timeout_ms=250, wake_on_threat=True)))
        self.assertEqual(result['view_refresh'], dict(status='fresh', event_tick_ms=0xffffffff, observed_tick_ms=1))
        self.assertEqual(len(self.f.samples), 1)
        self.assertLess(result['elapsed_ms'], 100)
        self.assertTrue(self.f.messages[-2]['feedback']['units']['fresh'])
        self.assertEqual(self.f.messages[0]['type'], 'information')
        self.s._apply_delivery.assert_not_called()
        self.assertEqual(len(self.s.outbox.pending()), 2)
        self.s.delivery_ack(dict(type='delivery_ack', delivery_id='1'))
        row = next(r for r in self.f.messages[-1]['records'] if r['source'] == 'observe_view')
        self.assertEqual(row['result']['observed_tick_ms'], 1)

    def test_visible_impact_stale_and_offscreen_or_unrequested_never_claim_new_view(self):
        wait = dict(self.wait, args=dict(timeout_ms=250, event_kinds=['own_under_attack']))
        self.journal.append(dict(sequence=1, kind='own_under_attack', offscreen=True))
        self.assertNotIn('view_refresh', self.s.request(wait))
        self.journal.append(dict(sequence=2, kind='enemy_in_view', observed_tick_ms=0))
        self.assertNotIn('view_refresh', self.s.request(self.wait))
        self.assertFalse(self.f.samples)
        self.journal.append(dict(sequence=3, kind='own_under_attack', feedback='visible_weapon_impact',
                                 observed_tick_ms=2))
        result = self.s.request(wait)
        self.assertEqual(result['view_refresh']['status'], 'not_ready')
        self.assertEqual(len(self.f.samples), 1)
        self.assertFalse(self.f.messages[-2]['feedback']['units']['fresh'])
        self.f.state['menu_open'] = 1
        self.journal.append(dict(sequence=4, kind='own_under_attack', offscreen=False, observed_tick_ms=1))
        self.assertEqual(self.s.request(wait)['view_refresh']['status'], 'not_ready')
        self.assertEqual(len(self.f.samples), 1)

    def test_reader_keeps_early_signal_behind_target_and_does_not_repeat_it(self):
        lines_ready, release, eof = threading.Event(), threading.Event(), object()
        def stream():
            yield json.dumps(self.wait)
            yield json.dumps(dict(self.control, args=dict(self.control['args'], reason='role_message')))
            yield json.dumps(dict(self.control, id='control-3'))
            lines_ready.set()
            release.wait(3)
        reader = threading.Thread(target=read_player_input, args=(stream(), self.queue, eof, self.s._quiescing))
        reader.start()
        try:
            self.assertTrue(lines_ready.wait(2))
            target = self.s._queued_control_value(self.queue.get_nowait())
            self.assertEqual(target, self.wait)
            self.assertEqual(self.s.request(target)['reason'], 'role_message')
            self.assertFalse(self.f.samples)
            self.s._answer_interrupt(self.s._queued_control_value(self.queue.get_nowait()))
            self.assertEqual([r['status'] for r in self.control_results()], ['accepted', 'rejected'])
            self.assertEqual(self.s.request(dict(self.wait, id='lean-4'))['status'], 'timeout')
        finally:
            release.set()
            reader.join(3)
        self.assertTrue(self.s._is_quiescing())
        self.assertIs(self.queue.get_nowait()[2], eof)

    def test_role_interrupt_while_asleep_keeps_events_and_resources(self):
        self.journal.append(dict(sequence=1, kind='enemy_in_view'))
        def signal(delay):
            self.f.clock.sleep(delay)
            self.enqueue(dict(self.control, args=dict(self.control['args'], reason='role_message')))
        with patch('time.sleep', signal):
            result = self.s.request(self.wait)
        self.assertEqual((result['status'], result['reason']), ('interrupted', 'role_message'))
        self.assertEqual(result['events'], self.journal)
        self.assertEqual(result['resources']['gas'], 42)
        self.assertEqual(result['state']['control'], 'player')
        self.assertFalse(self.f.steps or self.f.samples)
        self.assertEqual(self.control_results(), [{'status': 'accepted'}])

    def test_stale_bad_and_role_interrupt_do_not_cancel_chain_or_steal_ack(self):
        self.enqueue(dict(type='delivery_ack', delivery_id='9'), 1)
        self.enqueue(dict(self.control, args=dict(self.control['args'], request_id='lean-0')))
        self.enqueue(dict(self.control, id='control-3', extra=True))
        self.enqueue(dict(self.control, id='control-4', args=dict(self.control['args'], reason='role_message')))
        self.assertEqual(self.s.request(self.f.request)['status'], 'completed')
        self.assertEqual(len(self.f.steps), 2)
        self.assertGreaterEqual(round(self.f.steps[1][0] - self.f.steps[0][0], 6), .334)
        self.assertEqual([r['reason'] for r in self.control_results()],
                         ['request_not_active', 'invalid_interrupt_arguments', 'request_not_interruptible'])
        self.assertEqual(self.s._queued_control_value(self.queue.get_nowait())['type'], 'delivery_ack')

    def use_actual_feedback(self, mode):
        del self.auto.action_feedback
        self.f.state.update(selection_generation=8, selection_count=1, target_serial=19)
        self.api._request = Mock(return_value=dict(result='ok', developer_after=self.f.state))
        current = self.s.current_session | dict(generation=8, count=1)
        self.auto.pending_target = current | dict(target_generation=19, queued_order=1)
        self.auto.target_mode = 'placing' if mode == 'ready' else mode

        def dispatch(op, args):
            self.assertEqual(op, 'command_card')
            self.assertEqual(args['ticket'], current)
            return dict(status='observed', mode=mode, buttons=[])
        self.s.runtime.dispatch = dispatch

    def test_operator_interrupt_during_step_preserves_result_and_samples_current_mode(self):
        self.use_actual_feedback('targeting')
        def handle(request):
            result = self.f.handle(request)
            self.enqueue(self.control)
            return result
        self.s.runtime.handle = handle
        result = self.s.request(self.f.request)
        self.assertEqual((result['status'], result['reason'], result['completed_steps'],
                          result['failed_step']), ('partial', 'operator_interrupt', 1, 1))
        self.assertEqual(result['steps'][0]['result']['selection']['generation'], 5)
        self.assertEqual([r['op'] for _, r in self.f.steps], ['select_at'])
        self.assertEqual(self.control_results(), [{'status': 'accepted'}])
        feedback = encode_public_frame(self.f.messages[-2])['feedback']
        self.assertEqual(feedback['selection']['result']['selection']['generation'], 8)
        self.assertTrue(feedback['command_card']['fresh'])
        self.assertEqual(feedback['mode'], 'targeting')
        self.assertEqual(feedback['target']['process_creation'], '134389552027987843')
        self.assertTrue(feedback['units']['fresh'])
        self.assertEqual(self.f.messages[-1]['type'], 'delivery_complete')

    def test_interrupt_wait_ready_mode_clears_stale_target(self):
        self.use_actual_feedback('ready')
        self.enqueue(self.control)
        result = self.s.request(self.wait)
        self.assertEqual(result['reason'], 'operator_interrupt')
        self.assertEqual(result['view_refresh']['status'], 'fresh')
        feedback = self.f.messages[-2]['feedback']
        self.assertEqual(feedback['mode'], 'ready')
        self.assertIsNone(feedback['target'])
        self.assertFalse(self.f.steps)

    def test_signal_during_preview_interrupts_before_first_step_without_esc(self):
        self.use_actual_feedback('placing')
        self.auto.preview_command = lambda _: self.enqueue(self.control)
        result = self.s.request(self.f.request)
        self.assertEqual((result['status'], result['completed_steps']), ('interrupted', 0))
        feedback = self.f.messages[-2]['feedback']
        self.assertEqual(feedback['mode'], 'placing')
        self.assertEqual(feedback['target']['target_generation'], 19)
        self.assertFalse(self.f.steps)

    def test_preempted_or_unarmed_refresh_never_reads_selection_or_view(self):
        self.use_actual_feedback('placing')
        self.api.control_state.return_value['actions_allowed'] = False
        self.enqueue(self.control)
        result = self.s.request(self.wait)
        self.assertEqual(result['view_refresh']['status'], 'not_ready')
        self.assertEqual(self.f.messages[-2]['feedback']['status'], 'unavailable')
        self.api._request.assert_not_called()
        self.assertFalse(self.f.steps or self.f.samples)
        self.enqueue(dict(self.control, id='control-4'))
        self.enqueue(dict(type='session_control', id='freeze',
                          args=dict(phase='freeze', run_ref='run', generation='g')), 0)
        self.assertEqual(self.s.request(self.f.request)['reason'], 'session_control_pending:freeze')
        self.assertEqual(self.queue.qsize(), 2)
        self.s._quiescing.set()
        self.assertEqual(self.s.request(self.wait)['reason'], 'host_session_quiescing')
        self.assertEqual(self.control_results(), [{'status': 'accepted'}])
        self.assertFalse(self.f.steps or self.f.samples)

    def test_pause_during_step_beats_interrupt(self):
        def handle(request):
            result = self.f.handle(request)
            self.enqueue(self.control)
            self.enqueue(dict(type='session_control', id='observe',
                              args=dict(phase='observe', run_ref='run', generation='g')), 0)
            return result
        self.s.runtime.handle = handle
        self.s.session_control = Mock(return_value=dict(status='observed', paused=True))
        result = self.s.request(self.f.request)
        self.assertEqual((result['completed_steps'], result['reason']), (1, 'paused'))
        self.assertFalse(self.control_results() or self.f.samples)
        self.api.control_state.assert_not_called()

    def test_expired_target_serial_is_not_returned_as_current(self):
        self.use_actual_feedback('placing')
        self.f.state['target_serial'] += 1
        self.enqueue(self.control)
        self.s.request(self.f.request)
        feedback = self.f.messages[-2]['feedback']
        self.assertEqual(feedback['mode'], 'placing')
        self.assertIsNone(feedback['target'])
        self.assertFalse(self.f.steps)

    def test_unresolved_view_holds_exact_read_no_repeat_no_feedback_probe(self):
        def timeout(**kwargs):
            self.f.state.update(state=1, operation=15, serial=8)
            raise TimeoutError('unresolved read')
        self.api._observe_units = Mock(side_effect=timeout)
        self.auto.action_feedback = Mock(side_effect=AssertionError('no probe on a held mailbox'))
        self.journal.append(dict(sequence=891, kind='enemy_in_view', observed_tick_ms=115882375))
        result = self.s.request(dict(self.wait, args=dict(timeout_ms=250, event_kinds=['enemy_in_view'])))
        self.assertEqual(result['events'], self.journal)
        self.assertEqual(result['view_refresh']['reason'], 'readonly_probe_pending')
        self.assertEqual(self.s._readonly_wait['serial'], 8)
        self.assertEqual(self.s.request(self.f.request)['reason'], 'readonly_probe_pending')
        self.api._observe_units.assert_called_once()
        self.assertFalse(self.f.steps)

    def test_interrupt_during_interval_does_not_start_next_step(self):
        self.use_actual_feedback('ready')
        def sleep(delay):
            self.f.clock.sleep(delay)
            self.enqueue(self.control)
        with patch('time.sleep', sleep):
            result = self.s.request(self.f.request)
        self.assertEqual(result['completed_steps'], 1)
        self.assertEqual(result['reason'], 'operator_interrupt')
        self.assertEqual(len(self.f.steps), 1)
        self.assertLess(self.f.clock.now() - self.f.steps[0][0], .334)

    def test_gas_and_supply_still_wake_without_threat_opt_in(self):
        for key, minimum in [('gas_at_least', 42), ('supply_available_at_least', 6)]:
            result = self.s.request(dict(self.wait, args={'timeout_ms': 250, key: minimum}))
            self.assertEqual(result['triggered_by'], key)

    def test_feedback_failure_never_loses_completed_steps_or_replays_command(self):
        def handle(request):
            result = self.f.handle(request)
            self.enqueue(self.control)
            return result
        self.s.runtime.handle = handle
        self.api.control_state.side_effect = RuntimeError('fixture read unavailable')
        with self.assertRaisesRegex(RuntimeError, 'no automatic retry'):
            self.s.request(self.f.request)
        result = self.f.messages[-2]['result']
        self.assertEqual((result['reason'], result['completed_steps']), ('operator_interrupt', 1))
        self.assertEqual(result['view_refresh']['status'], 'not_ready')
        self.assertEqual(self.f.messages[-1]['type'], 'delivery_complete')
        self.assertEqual(len(self.f.steps), 1)

    def test_interrupt_cannot_label_pre_control_view_or_old_selection_target_fresh(self):
        self.use_actual_feedback('targeting')
        self.auto.pending_target['generation'] = 7
        self.api.control_state.return_value['observed_tick_ms'] = 3
        self.enqueue(self.control)
        result = self.s.request(self.wait)
        self.assertEqual(result['view_refresh']['status'], 'not_ready')
        feedback = self.f.messages[-2]['feedback']
        self.assertIsNone(feedback['target'])
        self.assertFalse(feedback['units']['fresh'])
