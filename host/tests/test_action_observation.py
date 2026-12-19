"""Action chain timing with a virtual clock, the worker and the selected API."""

import json
import os
from pathlib import Path
import queue
import sqlite3
import sys
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

HOST = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HOST))
if not os.environ.get('SCAPI_API_ROOT'):
    raise unittest.SkipTest('select the public API to test the paired worker')
from player_session import PlayerSession, AutomaticInformation, DeliveryOutbox


class Clock:
    def __init__(self):
        self.t = 1000.0

    def now(self):
        return self.t

    def sleep(self, delay):
        self.t += max(.000001, delay)


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        for key in ('time.perf_counter','time.monotonic','time.sleep'):
            target = self.clock.sleep if key.endswith('.sleep') else self.clock.now
            self.enterContext(patch(key, new=target))
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.messages, self.times, self.steps, self.samples = [], [], [], []
        s = self.s = PlayerSession.__new__(PlayerSession)
        s._quiescing = threading.Event()
        s._incoming_queue = queue.PriorityQueue()
        s._foreground_wait_reason = lambda:None
        s._ready_emitted = s._armed = True
        s._replay_through, s._emitted = 0, set()
        s._timing = self.times.append
        s._private = Mock()
        s._emit = self.messages.append
        s._learn_delivered_buildings = Mock()
        s._new_tips = s._startup = s._maybe_ready = Mock()
        s._apply_delivery = Mock()
        s._automatic_objectives = Mock()
        s.outbox = DeliveryOutbox(self.db, 'test')
        s.current_session = dict(epoch=3,pid=77,process_creation=134389552027987843)
        self.state = dict(epoch=3,state=3,active=1,tile_pointer=3,action_count=0,
                          width_tiles=64,height_tiles=64,serial=7,operation=15,completed_serial=7)
        self.client = SimpleNamespace(peek=lambda:self.state.copy())
        self.api = SimpleNamespace(_client=self.client, _epoch=3, _pid=77, _creation=134389552027987843,
                                   drain_observations=lambda:{'status':'ok'},_observe_units=self.observe)
        s.runtime = SimpleNamespace(api=self.api, run_ref='run',failed=False,finished=False,
                                    handle=self.handle,_ready=lambda:True,buttons={'original':'untouched'})
        a = s.automatic = AutomaticInformation(s.runtime,s.outbox,s._publish_information)
        a.configure({'view_wait_ms':500},calm_interval_ms=2000)
        a.action_feedback = lambda *args,**kwargs: {'revision':1,'units':{'fresh':False}}
        a.schedule.measured(.04)
        s.pending_operation = None
        self.request = {'op':'action_chain','id':'lean-1','args':{'steps':[
            {'op':'select_at','args':{'x':2,'y':12}},
            {'op':'move_selected','args':{'ticket':'$prev_selection','x':32,'y':32}}]}}

    def handle(self, request):
        self.assertEqual(self.client._audit_public_request_id,request['id'])
        self.state['action_count']+=1
        count = self.state['action_count']
        self.client._completed_action = (request['id'], 3, count, 200*count)
        self.steps.append((self.clock.now(),request))
        if request['op']=='select_at':
            return dict(status='selected',selection=self.s.current_session|dict(generation=5,count=1))
        return {'status':'enqueued'}

    def observe(self,**kwargs):
        self.samples.append((self.clock.now(),kwargs))
        self.clock.sleep(.035)
        x = self.state['action_count']
        return dict(status='observed', observed_tick_ms=200*x+1,
                    terrain={'entity_identity':'scope_salted_entity_token'},units=[{
            'entity_token':'entity:0123456789abcdef','relation':'enemy',
            'position':{'x':x,'y':4},'bounds_px':[8,9,8,10]}])

    def test_one_interval_then_tail_preserve_ticket_buttons_and_chain_rate(self):
        self.s.request(self.request)
        self.assertEqual(len(self.steps),2)
        self.assertEqual(len(self.samples),2)
        self.assertGreaterEqual(round(self.steps[1][0]-self.steps[0][0],6),.334)
        self.assertLess(self.steps[1][0]-self.steps[0][0],.34)
        self.assertEqual(self.steps[1][1]['args']['ticket']['process_creation'],134389552027987843)
        self.assertEqual(self.s.runtime.buttons,{'original':'untouched'})
        self.assertEqual([v['type'] for v in self.messages],['information','response','delivery_complete'])
        self.assertEqual(self.messages[-2]['result']['status'],'completed')
        self.assertTrue(self.messages[-2]['feedback']['units']['fresh'])
        checks=[v['action_observation'] for v in self.times if 'action_observation' in v]
        self.assertEqual([x['phase'] for x in checks],['interval','tail'])
        self.assertEqual([x['finished_tick_ms'] for x in checks],[200,400])
        self.assertEqual(self.messages[-2]['feedback']['units']['result']['observed_tick_ms'],401)
        self.s._apply_delivery.assert_not_called()
        self.assertEqual(len(self.s.outbox.pending()),1)
        self.assertIn('observe_view',self.s.automatic.delivery.pending)
        self.s.delivery_ack({'type':'delivery_ack','delivery_id':'1'})
        self.s._apply_delivery.assert_called_once()
        self.assertTrue(self.s.automatic.delivery.flush())
        self.assertEqual(self.messages[-1]['delivery_id'],'2')

    def test_short_slack_defers_interval_but_keeps_tail(self):
        self.s.automatic.schedule.measured(.2)
        self.s.request(self.request)
        self.assertEqual(len(self.steps),2)
        self.assertEqual(len(self.samples),1)
        self.assertTrue(self.messages[-2]['feedback']['units']['fresh'])

    def test_screen_orders_follow_view_changes_with_the_original_selection(self):
        for view, args in (('camera', {'x': 320, 'y': 160}),
                           ('focus_selected', {'ticket': '$prev_selection'}),
                           ('recall_view', {'slot': 2})):
            for order in ('attack_move', 'patrol'):
                with self.subTest(view=view, order=order):
                    start = len(self.steps)
                    self.s.request({'op': 'action_chain', 'id': f'{view}-{order}', 'args': {'steps': [
                        {'op': 'select_at', 'args': {'x': 32, 'y': 32}},
                        {'op': view, 'args': args},
                        {'op': order, 'args': {'ticket': '$prev_selection', 'x': 352, 'y': 192}},
                    ]}})
                    result = self.messages[-2]['result']
                    self.assertEqual(result['status'], 'completed', result)
                    steps = self.steps[start:]
                    self.assertEqual([step['op'] for _, step in steps], ['select_at', view, order])
                    self.assertGreaterEqual(round(steps[2][0] - steps[1][0], 6), .334)
                    self.assertEqual(steps[-1][1]['args'], {
                        'ticket': result['steps'][0]['result']['selection'], 'x': 352, 'y': 192})

    def test_failed_view_change_stops_before_attack(self):
        self.s.runtime.handle = Mock(return_value={'status': 'rejected', 'reason': 'empty_slot'})
        self.s.request({'op': 'action_chain', 'id': 'empty-view', 'args': {'steps': [
            {'op': 'recall_view', 'args': {'slot': 2}},
            {'op': 'attack_move', 'args': {'ticket': self.s.current_session | dict(generation=5, count=1),
                                           'x': 352, 'y': 192}},
        ]}})
        self.s.runtime.handle.assert_called_once()
        self.assertEqual(self.s.runtime.handle.call_args.args[0]['op'], 'recall_view')
        result = self.messages[-2]['result']
        self.assertEqual((result['reason'], result['completed_steps']), ('empty_slot', 0))
        self.assertFalse(result['automatic_retry'])

    def test_pending_control_stays_queued_and_stops_chain_before_next_read(self):
        handle = self.s.runtime.handle
        def inject(request):
            result = handle(request)
            control = dict(type='session_control',id='freeze',args={'phase':'freeze'})
            self.s._incoming_queue.put((0,1,(0,json.dumps(control))))
            return result
        self.s.runtime.handle = inject
        self.s.request(self.request)
        self.assertEqual(len(self.steps),1)
        self.assertEqual(len(self.samples),0)
        self.assertEqual(self.s._incoming_queue.qsize(),1)
        self.assertEqual(self.messages[-2]['result']['status'],'partial')
        self.assertEqual(self.messages[-2]['result']['completed_steps'],1)

    def test_stop_and_retired_runtime_do_not_read_or_wait_for_ack(self):
        self.s._quiescing.set()
        self.s.request(self.request)
        self.s.pump(cooperative=True)
        self.assertEqual(self.clock.now(),1000)
        self.assertFalse(self.steps or self.samples)
        self.assertEqual(self.messages[0]['result']['reason'],'host_session_quiescing')
        self.s._quiescing.clear()
        self.s.runtime.failed=True
        self.assertIsNone(self.s._opportunistic_observation('a',.33))
        self.assertFalse(self.samples)

    def test_unresolved_read_holds_only_exact_serial_and_does_not_repeat_action(self):
        def pending(**kwargs):
            self.state.update(state=2,serial=8,completed_serial=7)
            return {'status':'outcome_unknown'}
        self.api._observe_units = pending
        self.s.request(self.request)
        self.assertEqual(len(self.steps),1)
        self.assertEqual(self.messages[-2]['result']['reason'],'readonly_probe_pending')
        self.assertEqual(self.messages[-2]['result']['steps'][0]['result']['status'],'selected')
        self.assertFalse(self.s._poll_readonly_wait())
        self.state.update(state=3,completed_serial=8,action_count=2)
        self.assertFalse(self.s._poll_readonly_wait())
        self.state.update(action_count=1)
        self.assertTrue(self.s._poll_readonly_wait())
        self.assertEqual(len(self.steps),1)

    def test_journal_events_reach_outbox_once_and_urgent_action_hints_remain_available(self):
        rows=[{'sequence':1,'kind':'own_under_attack','offscreen':True},
              {'sequence':2,'kind':'notification','camera_target':{'x':32,'y':32}},
              {'sequence':3,'kind':'own_under_attack','offscreen':True,'location_alert':True},
              {'sequence':4,'kind':'production_completed','unit_name':'worker'}]
        self.s.runtime.events=SimpleNamespace(head=lambda:{'last_sequence':len(rows)},read=lambda cursor,limit:
            {'events':rows[cursor or 0:],'next_cursor':len(rows),'has_more':False})
        self.s.request(self.request)
        self.assertEqual(self.messages[-2]['result']['urgent_events'],rows[:2])
        self.assertEqual(self.s.outbox.cursor('events:run'),4)
        self.assertEqual([v for _,msg,_,_ in self.s.outbox.pending() for r in msg['records']
                          if r['source']=='events' for v in r['result']['events']],rows)
        self.assertEqual(len(self.steps),2)

    def test_known_result_survives_failure_to_queue_tail(self):
        self.s.outbox.enqueue = Mock(side_effect=OSError('fixture storage failure'))
        with self.assertRaisesRegex(RuntimeError,'observation handoff failed'):
            self.s.request({'op':'camera','id':'lean-a','args':{'x':0,'y':0}})
        self.assertEqual([v['type'] for v in self.messages],['response','delivery_complete'])
        self.assertEqual(self.messages[0]['result']['status'],'enqueued')
        self.assertEqual(len(self.steps),1)
        self.assertFalse(self.s.automatic.delivery.queued)
        self.assertFalse(self.s.outbox.has_pending())
