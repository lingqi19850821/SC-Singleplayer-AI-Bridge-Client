"""Pair the real worker's wait path and read-only knowledge query with a selected API."""

from contextlib import closing
import os
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
if not os.environ.get('SCAPI_API_ROOT'):
    raise unittest.SkipTest('select an API to test the paired worker')
from player_session import PlayerSession
from scapi.panel_knowledge import PanelKnowledge
from scapi.stage4 import Stage4


class OwnUpgradeWorker(unittest.TestCase):
    def setUp(self):
        s = self.session = PlayerSession.__new__(PlayerSession)
        s._armed = True
        s.automatic = None
        s._is_quiescing = lambda: False
        s._wait_state_reason = lambda: None
        s._drain_readonly_controls = lambda **kwargs: None
        s._poll_attack_locations = lambda: False
        s.outbox = SimpleNamespace(cursor=lambda key: None)
        self.events = [{'kind': 'upgrade_completed', 'sequence': 5}]
        self.api = Stage4.__new__(Stage4)
        self.api._knowledge = self.enterContext(closing(PanelKnowledge('worker')))
        self.api._epoch = 4
        self.api._client = SimpleNamespace(peek=lambda: dict(epoch=4, state=3))
        self.api.control_state = lambda: dict(status='observed', control='player')
        self.api.resources = lambda: dict(status='observed', minerals=0,gas=0)
        s.runtime = SimpleNamespace(api=self.api, run_ref='test',
            events=SimpleNamespace(read=lambda **args: {'events':self.events, 'next_cursor':5}))
        self.request = {'op':'wait_until','purpose':'Wait for the current upgrade to complete',
                        'args':{'timeout_ms':500,'event_kinds':['upgrade_completed']}}

    def test_wait_refreshes_levels_before_releasing_the_completion(self):
        if not hasattr(self.api,'refresh_own_grades'):
            self.skipTest('requires current grade-aware API')
        k=self.api._knowledge
        k.remember_name(44,'Zerg Guardian')
        rule={'format':1,'group':12,'weapon':46,'base':20,'increment':2}
        k.learn(44,'ground_attack',dict(base=20,bonus=0,upgrade=0),rule)
        self.api._sync_own_grades((3,(0,)*61))
        k.project(44,3,{'ground_attack':12},{'ground_attack':rule})
        k.commit()
        after=[0]*61
        after[12]=2
        self.api._rules=SimpleNamespace(own_completed_grades=lambda:(3,tuple(after)))
        s=self.session
        self.assertEqual(s._execute_wait_until(self.request)['status'],'woken')
        by_name=s.reference_read({'source':'knowledge','name':'Zerg Guardian'})
        by_token=s.reference_read({'source':'knowledge','token':k.token('type',44)})
        self.assertEqual(by_name,by_token)
        self.assertEqual(by_name['entry']['own_upgrades']['ground_attack_upgrade'],2)
        self.assertNotIn('details',by_name['entry']['own_upgrades'])

    def test_old_api_and_stop_do_not_require_or_force_a_new_observation(self):
        self.session.runtime.api=SimpleNamespace(control_state=self.api.control_state)
        self.assertEqual(self.session._execute_wait_until(self.request)['status'],'woken')
        self.session.runtime.api=self.api
        self.api.refresh_own_grades=lambda: self.fail('refresh after stop')
        self.session._is_quiescing=lambda: True
        self.assertEqual(self.session._execute_wait_until(self.request)['status'],'interrupted')
