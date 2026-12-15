"""Virtual time through PlayerSession.pump, real API scheduler, cursor and outbox."""

from collections import Counter
from copy import deepcopy
import os
from types import SimpleNamespace
import unittest

if not os.environ.get('SCAPI_API_ROOT'):
    raise unittest.SkipTest('select the paired API for the scheduler')
import test_action_observation as fixture


class PumpTests(unittest.TestCase):
    def setUp(self):
        fixture.WorkerTests.setUp(self)
        self.counts=Counter()
        self.token='entity:0123456789abcdef'
        self.state.update(selection_generation=1,selection_count=1,camera_x=0,camera_y=8)
        self.ticket=self.s.current_session|{'count':1,'generation':1}
        self.db.execute('CREATE TABLE lifecycle_slot (id,name,created,profile)')
        self.db.commit()
        self.s.lifecycle=self.s.runtime.lifecycle=SimpleNamespace(db=self.db,status=lambda:{'gameplay_allowed':True})
        self.s.runtime.profile_id='test'
        self.journal=[]
        self.s.runtime.events=SimpleNamespace(head=lambda:{'last_sequence':len(self.journal)},read=self.events)
        self.api._knowledge=SimpleNamespace(_names={})
        self.api._building_memory=SimpleNamespace(session_key='b')
        self.api.control_state=lambda:{'control':'player','status':'observed'}
        self.api.session=lambda:{'session_changed':False,'active':True}
        self.api.minimap_geometry=lambda:{'status':'unavailable'}
        self.api.resources=lambda:self.read('resources',{'status':'observed','minerals':18})
        self.api.own_units=self.own
        self.api.current_selection=self.selected
        self.api.selected_members_for_ticket=self.selected
        self.api.observe_view=lambda **kw:self.view(True)
        self.api._observe_units=lambda **kw:self.view(False)
        self.api.building_memory_status=lambda:{'status':'ok'}
        self.api.remembered_building_changes=lambda **kw:{'status':'observed','buildings':[]}
        self.api.list_views=lambda **kw:{'status':'observed','views':[]}
        self.s.runtime.dispatch=lambda op,args:self.read(op,{'status':'unavailable','reason':'fixture'})
        self.position_tick=0
        self.auto=self.s.automatic
        self.auto.tick(force=True)
        self.ack()
        self.counts.clear()

    # WorkerTests.setUp binds the two callables before this fixture replaces
    # observation with the independent full/light readers below.
    handle=fixture.WorkerTests.handle
    observe=fixture.WorkerTests.observe

    def events(self,*,limit,cursor):
        start=cursor or 0
        rows=self.journal[start:start+limit]
        return dict(status='ok',events=deepcopy(rows),next_cursor=start+len(rows),
                    has_more=len(self.journal)>start+len(rows))

    def read(self,name,result):
        self.counts[name]+=1
        self.clock.sleep(.012)
        return result

    def tick(self):
        return int(self.clock.t*1000)

    def row(self,x):
        return dict(entity_token=self.token,relation='own',position={'x':x,'y':60},
                    type_token='type:example',bounds_px=[11,11,11,11],name='worker')

    def view(self,full):
        if full:self.clock.sleep(.06)
        return self.read('full' if full else 'light',dict(status='observed',observed_tick_ms=self.tick(),
             terrain={'entity_identity':'scope_salted_entity_token'},units=[self.row(self.tick()//100%300)]))

    def own(self,**kw):
        self.position_tick=self.tick()
        return self.read('roster',dict(status='observed',observed_tick_ms=self.position_tick,
                              units=[self.row(self.position_tick//100%300)]))

    def selected(self,**kw):
        self.assertTrue(kw['reuse_own_snapshot'])
        row=self.row(self.position_tick//100%300)|{'hp':40,'shields':self.tick()//300%40}
        return self.read('selection',dict(selection=self.ticket.copy(),owned=True,
                              positions_observed_tick_ms=self.position_tick,members=[row]))

    def ack(self):
        while self.s._emitted:
            ident=next(iter(self.s._emitted))
            self.s.delivery_ack({'type':'delivery_ack','delivery_id':ident})

    def run_for(self,seconds,*,accept=True):
        until=self.clock.t+seconds
        loops=0
        while self.clock.t<until:
            loops+=1
            self.assertLess(loops,1000)
            delay=self.s.input_wait_seconds()
            self.assertGreaterEqual(delay,0)
            self.clock.sleep(delay)
            self.s.pump(cooperative=True)
            if accept:self.ack()

    def test_actual_reassignment_bypasses_calm_deadline_but_respects_held_receipt_and_control(self):
        depot='entity:123456789abcdef0'
        self.client.harvest_revision=lambda:self.revision
        self.revision=1
        def roster(**kwargs):
            row=self.row(182)
            if self.revision==1:
                row.update(gathering='mineral',position_basis='gathering_site',position=dict(x=306,y=76))
            home=dict(entity_token=depot,name='base',position=dict(x=210,y=80),
                      gatherers={'mineral':int(self.revision==1),'gas':0})
            return self.read('roster',dict(status='observed',observed_tick_ms=self.tick(),
                  unassigned_gatherers={'mineral':0,'gas':0},units=[row,home]))
        self.api.own_units=roster
        self.api.current_selection=lambda **kw:dict(selection={},members=[],owned=False)
        self.state['selection_count']=0
        self.auto.tick(force=True)
        self.ack()
        self.messages.clear()
        self.counts.clear()
        del self.s._apply_delivery  # Exercise real receipt effects for this test.
        delivered=[]
        self.s.runtime.after_public_delivery=lambda result,source:delivered.append(source)
        self.s._publish_information([{'source':'resources','update':'replace',
                                      'result':{'status':'observed','minerals':18}}])
        first=self.s.outbox.pending()[0]
        self.auto.schedule.roster_at=self.clock.now()+2
        self.auto.schedule.hint_at=self.clock.now()+.1
        self.revision=2
        self.s.compaction_guard=SimpleNamespace(blocked=True)
        self.clock.sleep(.11)
        self.s.pump(cooperative=True)
        self.assertFalse(self.counts)
        self.s.compaction_guard=None
        self.s.pump(cooperative=True)
        self.assertEqual(self.counts,{'roster':1})
        pending=self.s.outbox.pending()
        self.assertEqual(len(pending),2)
        self.assertEqual(first,pending[0])
        self.assertEqual(len(self.s._emitted),1)
        self.assertFalse(delivered)
        self.ack()
        self.assertEqual(delivered,['resources','own_units'])
        self.assertFalse(self.s.outbox.has_pending())
        change=next(m for m in reversed(self.messages) if m.get('type')=='information')['records'][0]['result']
        self.assertEqual(change['set']['/units/'+depot+'/gatherers/mineral'],0)
        self.assertEqual(change['set']['/units/'+self.token+'/position/x'],182)
        self.assertIn('/units/'+self.token+'/gathering',change['remove'])

    def test_hot_without_enemy_and_independent_dynamic_and_periodic_deadlines(self):
        for _ in range(10):
            self.auto.mark_action_completed()
            self.run_for(.5)
        self.assertGreaterEqual(self.counts['light'],28)
        self.assertGreaterEqual(self.counts['full'],1)
        self.assertLess(self.counts['full'],5)
        self.assertGreater(self.counts['resources'],self.counts['full'])
        self.assertGreater(self.counts['roster'],self.counts['full'])
        self.assertGreater(self.counts['selection'],self.counts['roster'])
        self.assertGreater(self.counts['selected_panel'],0)
        self.assertLessEqual(len(self.auto.delivery.pending),2)
        self.assertFalse(self.s.outbox.has_pending())
        records=[r for m in self.messages for r in m.get('records',[]) if r['source']=='observe_view']
        self.assertGreater(len(records),10)
        self.assertLess(len(records),self.counts['light'])
        self.assertTrue(all('bounds_px' not in str(r) for r in records[1:]))
        self.assertTrue(all('motion' not in str(r) for r in records))
        self.assertEqual(self.api._epoch,3)
        self.assertEqual(self.auto.period,.5)
        self.assertEqual(self.s.ACTION_INTERVAL_MS,334)
        self.assertTrue(all(r['positions_observed_tick_ms']<=self.position_tick
            for m in self.messages for item in m.get('records',[]) if item['source']=='current_selection'
            for r in (item['result'],)))

    def test_slow_receipt_does_not_freeze_observation_or_reorder_discrete_journal(self):
        self.auto.mark_action_completed()
        self.run_for(.7,accept=False)
        self.assertTrue(self.s._emitted)
        first=self.s.outbox.pending()[0]
        called=self.counts['light']
        self.run_for(1.5,accept=False)
        self.assertEqual(len(self.s.outbox.pending()),1)
        self.assertGreater(self.counts['light'],called)
        self.assertEqual(first,self.s.outbox.pending()[0])
        self.journal.extend(dict(sequence=n,kind='own_under_attack',observed_tick_ms=45+n)
                            for n in range(1,69))
        self.run_for(.55,accept=False)
        self.assertEqual(self.s.outbox.cursor('events:run'),68)
        self.assertEqual(len(self.s._emitted),1)
        self.assertEqual(first,self.s.outbox.pending()[0])
        self.ack()
        self.run_for(1.5)
        seq=[e['sequence'] for m in self.messages for r in m.get('records',[])
             if r['source']=='events' for e in r['result']['events']]
        self.assertEqual(seq,list(range(1,69)))

    def test_no_dynamic_during_handoff_protection_or_foreground_loss(self):
        for what in ('_handoff_hold','compaction_guard','_foreground_wait_reason'):
            before=getattr(self.s,what,None)
            setattr(self.s,what,True if what=='_handoff_hold' else
                    (lambda:'game_window_background') if what.startswith('_') else SimpleNamespace(blocked=True))
            self.s._maybe_ready=lambda:None
            self.s.pump(cooperative=True)
            self.assertFalse(self.counts)
            setattr(self.s,what,before)

    def test_read_only_hints_do_not_keep_miner_movement_hot_forever(self):
        self.run_for(11)
        self.counts.clear()
        self.run_for(5)
        self.assertEqual(self.counts['light'],0)
        self.assertGreater(self.counts['full'],0)
        self.state['cargo_serial']=3
        self.run_for(.6)
        self.assertGreater(self.counts['light'],0)

    def test_slow_continuous_movements_allow_periodic_reads_behind_one_pending_pose(self):
        self.api.current_selection=lambda **kw:dict(selection={},members=[],owned=False)
        self.state['selection_count']=0
        self.auto.feedback_cache.clear()
        self.auto.mark_action_completed()
        # A receipt slower than 300 ms must not let each newly flushed
        # position take the next census's slot forever.
        self.run_for(.25)
        self.counts.clear()
        for _ in range(9):
            self.auto.mark_action_completed()
            self.run_for(.55,accept=False)
            self.assertLessEqual(len(self.s._emitted),1)
            self.ack()
        self.assertGreaterEqual(self.counts['full'],2)
        self.assertGreaterEqual(self.counts['roster'],4)
        self.assertGreaterEqual(self.counts['light'],25)

    def test_restart_rebases_a_durable_current_patch_without_reissuing_a_command(self):
        self.auto.mark_action_completed()
        self.run_for(.8,accept=False)
        self.assertEqual(len(self.s._emitted),1)
        self.ack()
        self.run_for(.75,accept=False)
        self.assertTrue(any(r['update']=='patch' for r in self.s.outbox.pending()[0][1]['records']))
        self.s._emitted.clear()
        self.s._replay_through=self.s.outbox.high_water()
        self.s._flush_outbox()
        replay=self.messages[-1]
        self.assertTrue(replay['historical'] and replay['replayed'])
        self.assertFalse(any(r['update']=='patch' for r in replay['records']))
        self.assertTrue(self.s.outbox.has_pending())
        self.assertFalse(self.steps)
