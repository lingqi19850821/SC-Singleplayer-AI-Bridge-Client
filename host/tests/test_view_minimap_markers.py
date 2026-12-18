"""Automatic viewport clues through the paired API scheduler and durable queue."""
import json
import os
import unittest
from unittest.mock import Mock, patch

if not os.environ.get('SCAPI_API_ROOT'):
    raise unittest.SkipTest('select a paired public API')
import test_delivery_schedule as scheduler
import player_session as host


@unittest.skipUnless(hasattr(host.minimap_display, 'read_viewport_candidates'),
                     'paired API predates the structured minimap reader')
class MarkerTests(unittest.TestCase):
    def setUp(self):
        w = self.worker = scheduler.PumpTests()
        self.addCleanup(w.doCleanups)
        w.setUp()
        s = self.session = w.s
        w.messages.clear()
        w.state.update(camera_x=1216, camera_y=3328, width_tiles=128, height_tiles=128,
                       camera_max_x=4096-640, camera_max_y=4096-376, menu_open=False)
        w.api.minimap_geometry = Mock(return_value={
            'status':'available', 'map_image':{'left':6,'top':348,'width':128,'height':128},
            'world_pixels':{'width_px':4096,'height_px':4096}})
        w.api._knowledge._learning_schemas = lambda: ()
        w.api._client.reader = Mock()
        w.api._client.reader.metadata.return_value = {'path':'fixture'}
        w.api.observe_view = Mock(side_effect=lambda **kw:self.view())
        w.api._observe_units = lambda **kw:self.view()
        s._session_identity = lambda:dict(s.current_session)
        s.episode, s.run_id = 'fixture', 5
        s._arming_capture = {'capture_generation':3}
        s._capture = Mock(return_value={'capture_generation':3})
        self.foreground = self.enterContext(patch.object(host, 'exact_game_foreground', return_value=True))
        self.frame = bytearray(640*480*3)
        self.capture = self.enterContext(patch.object(host, 'capture_game_frame', side_effect=self.capture_frame))
        self.store = Mock()
        self.store.samples.return_value = []
        s._appearance_store = Mock(return_value=self.store)
        self.auto = s.automatic = w.auto = host._PlayerInformation(s)
        self.auto.configure({'view_wait_ms':500}, calm_interval_ms=2000)

    def view(self):
        return {'status':'observed','observed_tick_ms':self.worker.tick(),
                'terrain':{'camera':self.session._minimap_camera(),
                           'entity_identity':'scope_salted_entity_token','cells':[]},
                'units':[], 'count':0}

    def capture_frame(self, target):
        return {'status':'captured','width':640,'height':480,'rgb':bytes(self.frame)}

    def dot(self, x, y, size=2):
        for i in range(size):
            for j in range(size):
                p = ((348+y+i)*640+6+x+j)*3
                self.frame[p:p+3] = bytes([32,80,220])

    def markers(self):
        return [r['result'] for m in self.worker.messages for r in m.get('records', [])
                if r['source']=='view_minimap_markers' and r['update']=='replace']

    def scan(self):
        self.auto.tick(force=True)
        self.worker.ack()

    def test_empty_roster_after_pan_and_stationary_marker_changes(self):
        self.worker.state.update(camera_x=0,camera_y=0)
        self.dot(46,110)
        self.dot(48,108)
        self.scan()
        self.assertEqual(self.markers()[-1]['candidates'], [])
        self.worker.state.update(camera_x=1216,camera_y=3328)
        self.worker.run_for(1.5)
        self.assertEqual(len(self.markers()),2)
        result = self.markers()[-1]
        self.assertEqual(result['candidate_count'],2)
        self.assertEqual({tuple(c['screen_position'][k] for k in ('x','y'))
                          for c in result['candidates']},{(288,224),(352,160)})
        self.assertTrue(all(c['type_status']=='unknown' for c in result['candidates']))
        self.assertEqual(self.auto.last_view['count'],0)
        for forbidden in ('entity_token','raster','image_data','visual_match'):
            self.assertNotIn(forbidden,json.dumps(result))
        self.worker.run_for(2.6)
        self.assertEqual(len(self.markers()),2)
        self.dot(38,104,1)
        self.worker.run_for(3.0)
        self.assertEqual(self.markers()[-1]['candidate_count'],3)
        self.frame[:] = bytes(len(self.frame))
        self.worker.run_for(3.0)
        self.assertEqual(self.markers()[-1]['candidates'],[])
        self.assertEqual(len(self.markers()),4)
        self.assertEqual(self.capture.call_count,self.worker.api.observe_view.call_count)
        self.assertEqual(self.capture.call_count,self.worker.api.minimap_geometry.call_count)
        self.assertEqual(self.store.close.call_count,self.capture.call_count)
        self.store.remember.assert_not_called()

    def test_rapid_pan_then_stop_moving_recovers_after_transient_failure(self):
        self.dot(46,110)
        self.scan()
        self.worker.run_for(.3)
        for x in (192,384,832,0,1216):
            self.worker.state['camera_x']=x
            self.auto.mark_action_completed()
            self.worker.run_for(.18)
        self.worker.run_for(1.0)
        self.assertEqual(self.markers()[-1]['camera']['x'],1216)
        self.assertEqual(self.markers()[-1]['candidate_count'],1)
        self.capture.side_effect=OSError('lost frame')
        self.worker.run_for(3)
        self.assertEqual(self.markers()[-1]['status'],'unavailable')
        self.capture.side_effect=self.capture_frame
        self.worker.run_for(3)
        self.assertEqual(self.markers()[-1]['candidate_count'],1)

    def test_failed_durable_enqueue_cannot_suppress_the_next_observation(self):
        self.scan()
        self.dot(46,110)
        with patch.object(self.session.outbox,'enqueue',side_effect=RuntimeError('disk failure')):
            with self.assertRaisesRegex(RuntimeError,'disk failure'):
                self.auto.tick(force=True)
        self.assertEqual(self.auto.marker_snapshot['candidate_count'],0)
        self.scan()
        self.assertEqual(self.markers()[-1]['candidate_count'],1)

    def test_camera_process_generation_and_foreground_during_capture(self):
        self.dot(46,110)
        for change in ('camera','session','generation','foreground'):
            with self.subTest(change=change):
                self.worker.state['camera_x']=1216
                self.session.current_session['pid']=77
                self.session._capture.return_value['capture_generation']=3
                self.foreground.return_value=True
                self.capture.side_effect=self.capture_frame
                self.scan()
                self.assertEqual(self.markers()[-1]['candidate_count'],1)
                def interrupt(target):
                    if change=='camera':self.worker.state['camera_x']=0
                    if change=='session':self.session.current_session['pid']=78
                    if change=='generation':self.session._capture.return_value['capture_generation']=4
                    if change=='foreground':self.foreground.return_value=False
                    return self.capture_frame(target)
                self.capture.side_effect=interrupt
                self.scan()
                self.assertEqual(self.markers()[-1]['status'],'unavailable')
                self.assertNotIn('candidates',self.markers()[-1])

    def test_held_ack_no_blind_action_scan_and_priority_stop(self):
        self.dot(46,110)
        self.auto.tick(force=True)
        self.assertTrue(self.session._emitted)
        self.worker.ack()
        self.assertFalse(self.session.outbox.has_pending())
        self.assertEqual(self.markers()[0]['candidate_count'],1)
        self.auto._observe_dynamic_view()
        self.capture.assert_called_once()
        self.session._quiescing.set()
        self.session.pump(cooperative=True)
        self.capture.assert_called_once()

    def test_capture_failure_optional_store_and_older_reader(self):
        self.dot(46,110)
        with patch.object(host.minimap_display,'read_viewport_candidates',None):
            self.scan()
            self.assertEqual(self.markers(),[])
            self.assertTrue(any(r['source']=='observe_view'
                                for m in self.worker.messages for r in m.get('records',[])))
            self.capture.assert_not_called()
        self.session._appearance_store.side_effect=OSError('index offline')
        self.scan()
        self.assertEqual(self.markers()[-1]['candidate_count'],1)
        self.capture.side_effect=OSError('frame lost')
        self.scan()
        self.assertEqual(self.markers()[-1]['status'],'unavailable')
        self.capture.side_effect=self.capture_frame
        self.scan()
        self.assertEqual(self.markers()[-1]['candidate_count'],1)
