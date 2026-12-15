"""Exercise the actual JSONL worker against a disposable v63 ExperienceStore."""

from contextlib import closing
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


HOST = Path(os.environ.get('SCAPI_TEST_HOST_ROOT', Path(__file__).resolve().parents[1])).resolve()
WORKER = HOST / 'rag_notes.py'
OFFICIAL = 'official_standard'


class NotebookTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        root = os.environ.get('SCAPI_API_ROOT')
        if not root:
            raise unittest.SkipTest('set SCAPI_API_ROOT to a standalone v63 API')
        sys.path.insert(0, root)
        cls.addClassCleanup(sys.path.remove, root)
        from scapi.experience import ExperienceStore, execute_role_experience
        cls.Store = ExperienceStore
        cls.execute = staticmethod(execute_role_experience)

    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix='经验 # ')
        self.addCleanup(temp.cleanup)
        self.run_dir = Path(temp.name).resolve() / '测试 episode'
        self.profile = self.run_dir / 'profile'
        self.profile.mkdir(parents=True)
        self.shared = self.run_dir.parent / 'shared'
        self.shared.mkdir()
        self.episode = self.profile / 'experience-operator.sqlite3'
        self.global_db = self.shared / 'operator.sqlite3'
        self.store = self.Store(self.episode, profile_id='current', shared_store=self.global_db)
        self.addCleanup(self.store.close)
        self.manifest()
        self.request = dict(run_root=str(self.run_dir), shared_experience_dir=str(self.shared),
                            knowledge_mode=OFFICIAL, role='operator')
        self.worker = subprocess.Popen([sys.executable, '-B', '-u', str(WORKER)],
                                       stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        self.addCleanup(self.close_worker)
        self.serial = 0

    def close_worker(self):
        self.worker.stdin.close()
        try:
            self.assertEqual(self.worker.wait(timeout=5), 0)
        finally:
            self.worker.stdout.close()
            if self.worker.poll() is None:
                self.worker.kill()
                self.worker.wait()

    def manifest(self, **extra):
        cfg = dict(profile_id='current', knowledge_mode=OFFICIAL, profile_dir=str(self.profile),
                   role_experience_paths={'operator': str(self.episode)},
                   shared_experience_paths={'operator': str(self.global_db)})
        cfg.update(extra)
        (self.run_dir / 'profile-manifest.json').write_text(json.dumps(cfg), encoding='utf-8-sig')

    def ask(self, operation='search', **fields):
        self.serial += 1
        request = dict(self.request, id=str(self.serial), args=dict(operation=operation, **fields))
        self.worker.stdin.write((json.dumps(request, ensure_ascii=False) + '\n').encode())
        self.worker.stdin.flush()
        reply = json.loads(self.worker.stdout.readline())
        self.chunks = []
        while 'chunk' in reply:
            self.assertEqual(reply['id'], request['id'])
            self.assertLessEqual(len(reply['chunk']), 32)
            self.assertTrue(reply['chunk'])
            self.chunks.append(reply['chunk'])
            reply = json.loads(self.worker.stdout.readline())
        self.assertEqual(reply['id'], request['id'])
        self.assertNotIn(str(self.run_dir), str(reply))
        return reply

    def write(self, content, *, operation='record', role='operator', **fields):
        result = self.execute(self.store, role=role, runtime_run_ref='active',
                              args=dict(operation=operation, content=content, **fields))
        self.assertEqual(result['status'], 'recorded', result)
        return result['entry_id']

    def test_bilingual_scoring_tag_filter_and_nonmatches(self):
        save = self.write('Choose Save Game', scope='global', tags=['Menu', 'F10'])
        load = self.write('Load Game', tags=['menu'])
        other = self.write('建造顺序', tags=['supply_depot'])
        for phrase, hit, miss in [('存档', save, load), ('如何保存？', save, load),
                                  ('载入存档', load, save), ('读档', load, save),
                                  ('Save Game', save, load), ('补给站', other, save)]:
            rows = self.ask(query=phrase, limit=1)['entries']
            scores = {item['entry_id']: item['lexical_score'] for item in rows}
            self.assertEqual(len(scores), 3)
            self.assertGreater(scores[hit], 0)
            self.assertEqual(scores[miss], 0)
        rows = self.ask(tags=['MENU', 'f10'])['entries']
        self.assertEqual([x['entry_id'] for x in rows], [save])
        self.assertEqual(rows[0]['scope'], 'global')
        self.assertEqual(len(self.ask(query='无关', tags=['menu'])['entries']), 2)

    def test_stream_pages_and_tag_hits_after_empty_page(self):
        keys = [self.write('entry ' + str(i)) for i in range(33)]
        keys.append(self.write('字' * 16000, tags=['last']))
        keys.append(self.write('文' * 15000, tags=['last']))
        self.request.update(stream=True)
        self.assertEqual(self.ask(query='字')['entries'], [])
        self.assertEqual([len(chunk) for chunk in self.chunks], [32, 2, 1])
        self.assertEqual([x['entry_id'] for chunk in self.chunks for x in chunk], keys)
        self.assertEqual(self.ask(tags=['last'])['status'], 'ok')
        self.assertEqual([x['entry_id'] for chunk in self.chunks for x in chunk], keys[-2:])
        self.assertEqual(self.ask('get', entry_id=keys[0])['entries'][0]['content'], 'entry 0')
        self.assertFalse(self.chunks)
        self.store.db.execute("UPDATE experience_entry_v1 SET content='bad' WHERE seq=34")
        self.store.db.commit()
        self.assertEqual(self.ask(query='text')['status'], 'unavailable')
        self.assertEqual(len(self.chunks), 1)

    def test_search_releases_read_locks_before_writing_each_chunk(self):
        # Exercise the helper's exact pre-write boundary, without depending
        # on pipe buffer size or wall-clock sleeps to create backpressure.
        spec = importlib.util.spec_from_file_location('rag_notes', WORKER)
        reader = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(reader)
        for i in range(65):
            self.write(f'page example {i}')
        sizes = []

        def emit(message):
            self.store.db.execute('BEGIN EXCLUSIVE')
            self.store.db.rollback()
            sizes.append(len(message['chunk']))

        self.store.db.execute('PRAGMA busy_timeout=0')
        request = dict(self.request, stream=True, id='probe',
                       args=dict(operation='search', scope='episode', query='page'))
        self.assertEqual(reader.retrieve(request, emit)['status'], 'ok')
        self.assertEqual(sizes, [32, 32, 1])

    def test_only_matching_author_can_supply_history(self):
        original = self.write('initial')
        version = self.write('current', operation='revise', entry_id=original)
        self.store.db.execute("UPDATE experience_entry_v1 SET author_role='legacy_unassigned' "
                              "WHERE entry_id=?", (original,))
        self.store.db.commit()
        result = self.ask(query='current')['entries']
        self.assertEqual([row['entry_id'] for row in result], [version])
        self.assertFalse(result[0]['has_history'])
        self.assertEqual(self.ask('get', entry_id=original, history=True)['entries'], [])

    def test_warm_pages_are_private_current_and_bounded(self):
        self.write('global', scope='global')
        keys = [self.write('第' + str(i)) for i in range(10)]
        self.write('private', role='interaction')
        keys.append(self.write('new', operation='revise', entry_id=keys.pop(0)))
        self.request.update(warm_after=0)
        self.assertEqual(self.ask(scope='all')['status'], 'rejected')
        first = self.ask(scope='episode')
        self.assertEqual(len(first['entries']), 8)
        self.assertEqual(first['warm_next'], 9)
        self.assertNotIn('lexical_score', first['entries'][0])
        self.request.update(warm_after=first['warm_next'])
        last = self.ask(scope='episode')
        self.assertIsNone(last['warm_next'])
        self.assertEqual([x['entry_id'] for x in first['entries'] + last['entries']], keys)
        self.request.update(warm_after=0, run_root=None)
        self.assertEqual([x['content'] for x in self.ask(scope='global')['entries']], ['global'])
        self.assertEqual(self.ask(scope='episode')['reason'], 'game_not_connected')

    def test_late_revisions_refutation_paging_and_deletion(self):
        self.store.db.execute('PRAGMA journal_mode=WAL')
        first = self.write('原文', tags=['old'])
        self.assertFalse(self.ask(query='原文')['entries'][0]['has_history'])
        self.assertEqual(self.ask(query='原文')['entries'][0]['entry_id'], first)
        middle = self.write('修正', operation='revise', entry_id=first, tags=['new'])
        self.assertEqual(self.ask(tags=['old'])['entries'], [])
        last = self.write('反例', operation='refute', entry_id=middle)
        self.assertTrue(self.ask(query='反例')['entries'][0]['has_history'])
        self.assertEqual(self.ask(query='原文')['entries'][0]['status'], 'refuted')
        latest = self.ask('get', entry_id=first)
        self.assertEqual([x['entry_id'] for x in latest['entries']], [last])
        history = dict(entry_id=middle, history=True, limit=2)
        page = self.ask('get', **history)
        expected = self.store.read(**history, author_role='operator', text_budget_bytes=65536)
        self.assertEqual({k: v for k, v in page.items() if k != 'id'}, expected)
        self.assertTrue(page['has_more'])
        self.assertGreater(page['next_cursor'], 10**9)
        more = self.ask('get', **history, cursor=page['next_cursor'])
        self.assertFalse(more['has_more'])
        self.assertEqual(more['entries'][0]['relation'], 'counterexample')
        size = page['text_bytes']
        short = self.ask('get', **history, text_budget_bytes=size-1)
        self.assertEqual(short['required_text_budget_bytes'], size)
        self.assertEqual((short['entries'], short['next_cursor']), ([], 0))
        self.assertEqual(self.ask('get', **history, text_budget_bytes=size)['entries'], page['entries'])
        self.store.delete(last, author_role='operator')
        self.assertEqual(self.ask('get', **history)['entries'], [])
        self.assertEqual(self.ask(query='原文')['entries'], [])

    def test_legacy_rows_are_not_assigned_or_migrated_on_read(self):
        key = self.write('old notebook', tags=['operator'])
        self.store.db.execute("UPDATE experience_entry_v1 SET author_role='legacy_unassigned'")
        self.store.db.commit()
        for scope in ('all', 'episode'):
            self.assertEqual(self.ask(query='operator', scope=scope)['entries'], [])
            self.assertEqual(self.ask('get', scope=scope, entry_id=key, history=True)['entries'], [])
        self.store.db.execute('DROP INDEX experience_role_v1')
        self.store.db.execute('ALTER TABLE experience_entry_v1 DROP COLUMN author_role')
        self.store.db.commit()
        before = self.episode.read_bytes()
        self.assertEqual(self.ask(query='old')['entries'], [])
        self.assertEqual(self.ask('get', entry_id=key)['entries'], [])
        self.assertEqual(self.episode.read_bytes(), before)

    def test_bilingual_opposites_and_shared_generic_words(self):
        pause = self.write('Pause the game.')
        resume = self.write('Resume the game.')
        depot = self.write('Supply Depot')
        for query, expected in [('暂停', pause), ('继续游戏', resume), ('补给站', depot),
                                ('where are the missing files?', None)]:
            rows = self.ask(query=query)['entries']
            hits = [r['entry_id'] for r in rows if r['lexical_score'] > 0]
            self.assertEqual(hits, [expected] if expected else [])

    def test_command_aliases_in_both_directions_and_all_fields(self):
        groups = [
            ('探测器', '探测', '反隐', 'Detector', 'detection', 'detectors'),
            ('维修', '修理', 'Repair', 'repairing', 'repairs', 'repaired'),
            ('攻城模式', '架炮', 'Siege Mode', 'SIEGE_MODE'),
            ('坦克模式', '收炮', '机动形态', 'Tank Mode', 'tank-mode'),
            ('原地坚守', '坚守', 'Hold Position', 'hold   position'),
            ('雷达扫描', '扫描', 'Scanner Sweep', 'scanner_sweep'),
            ('升空', '起飞', 'Liftoff', 'Lift Off', 'lift-off'),
        ]
        ids = {}
        for group in groups:
            for i, term in enumerate(group):
                text = f'使用{term}。' if i % 3 == 0 else 'example'
                ids[term] = self.write(text, tags=[term] if i % 3 == 1 else [],
                                       applicability=term if i % 3 == 2 else 'example')
        for group in groups:
            for term in group:
                with self.subTest(term=term):
                    rows = self.ask(query=term)['entries']
                    self.assertEqual({r['entry_id'] for r in rows if r['lexical_score'] > 0},
                                     {ids[name] for name in group})

    def test_command_phrases_require_whole_adjacent_words(self):
        for text in ['undetected nonrepairing predetector misdetection repairable',
                     'threshold position, oversiege mode, tank model, scanner sweepstakes, lift office',
                     'The tank is still in the test mode. Hold the current position.',
                     'A scanner is ready to sweep. Lift the cover off.']:
            self.write(text)
        self.write('placeholder', tags=['siege', 'mode', 'hold', 'position'])
        self.write('scanner', applicability='sweep')
        self.write('机动部队切回视角。攻城坦克的移动模式和外观形态。')
        for term in ['探测', '修理', '攻城模式', '收炮', '坚守', '扫描', '升空',
                     '坦克模式', '机动形态',
                     'Detector', 'Repair', 'Siege Mode', 'Tank Mode', 'Hold Position',
                     'Scanner Sweep', 'Lift Off', 'How to hold position?']:
            with self.subTest(term=term):
                rows = self.ask(query=term)['entries']
                self.assertEqual([r['content'] for r in rows if r['lexical_score'] > 0], [])

    def test_opposite_modes_do_not_leak_through_unit_names(self):
        siege = self.write('Siege Tank', tags=['Siege Mode'])
        tank = self.write('Siege Tank', tags=['Tank Mode'])
        both = self.write('比较架炮和收炮。')
        for query, match, conflict in [('Tank Mode', tank, siege), ('攻城模式', siege, tank),
                                       ('Siege Tank 收炮', tank, siege)]:
            with self.subTest(query=query):
                rows = self.ask(query=query)['entries']
                self.assertEqual({r['entry_id'] for r in rows if r['lexical_score'] > 0},
                                 {match, both})
                self.assertEqual([r['entry_id'] for r in rows if r.get('_conflict')], [conflict])
        for query in ['Siege Tank', 'Siege Mode or Tank Mode']:
            rows = self.ask(query=query)['entries']
            self.assertFalse(any(r.get('_conflict') for r in rows))
            self.assertTrue({siege, tank} <= {r['entry_id'] for r in rows if r['lexical_score']})

    def test_excerpt_windows_do_not_create_words_at_their_edges(self):
        for query, offset, near_miss, tail in [
                ('Scanner Sweep', 187, 'scanner sweepstakes', '扫描'),
                ('Hold Position', 195, 'threshold position', '坚守'),
                ('Repair', 194, 'repairable', '维修'),
                ('Detector', 192, 'detectorx', '反隐')]:
            with self.subTest(query=query):
                text = '.' * offset + near_miss + '.' * 450 + tail
                key = self.write(text)
                row = next(r for r in self.ask(query=query)['entries'] if r['entry_id'] == key)
                self.assertGreater(row['lexical_score'], 0)
                start = min(len(text)-300, max(0, row['_anchor']-150))
                self.assertIn(tail, text[start:start+300])

    def test_menu_and_isolation(self):
        self.write('local')
        shared = self.write('shared', scope='global')
        self.request['run_root'] = None
        self.assertEqual([x['content'] for x in self.ask(query='x')['entries']], ['shared'])
        self.assertEqual(self.ask(query='x', scope='episode')['reason'], 'game_not_connected')
        self.assertLess(self.ask('get', entry_id=shared)['next_cursor'], 10**9)
        self.request.update(knowledge_mode='isolated_scope', run_root=str(self.run_dir))
        self.assertEqual(self.ask(query='x')['status'], 'rejected')
        self.manifest(knowledge_mode='isolated_scope')
        self.assertEqual(self.ask(query='x', scope='global')['entries'], [])
        self.assertEqual(self.ask('get', entry_id=shared)['entries'], [])
        self.assertEqual([x['content'] for x in self.ask(query='x')['entries']], ['local'])

    def test_promote_invalidates_episode_and_preserves_current_global(self):
        key = self.write('共享经验')
        self.assertEqual(self.ask(query='经验')['entries'][0]['scope'], 'episode')
        result = self.execute(self.store, role='operator', runtime_run_ref='active',
                              args=dict(operation='promote', entry_id=key))
        self.assertEqual(result['status'], 'promoted', result)
        self.assertEqual(self.ask('get', entry_id=key, history=True)['entries'], [])
        current = self.ask(query='经验')['entries']
        self.assertEqual([(x['entry_id'], x['scope']) for x in current],
                         [(result['entry_id'], 'global')])

    def test_manifest_role_profile_and_redirect_boundaries(self):
        own = self.write('mine')
        other = self.write('hidden', role='tactics')
        self.assertEqual(self.ask('get', entry_id=other, history=True)['entries'], [])
        self.assertEqual([x['entry_id'] for x in self.ask(query='hidden')['entries']], [own])
        self.manifest(profile_id='different')
        self.assertEqual(self.ask('get', entry_id=own)['entries'], [])
        self.manifest(role_experience_paths={'operator': str(self.global_db)})
        self.assertEqual(self.ask(query='x')['status'], 'rejected')
        self.manifest(shared_experience_paths={'operator': str(self.episode)})
        self.assertEqual(self.ask(query='x')['status'], 'rejected')
        self.manifest()
        self.request['role'] = '../operator'
        self.assertEqual(self.ask(query='x')['status'], 'rejected')
        self.request.update(role='operator', run_root='.')
        self.assertEqual(self.ask(query='x')['status'], 'rejected')

    def test_missing_files_and_all_roles_read_only(self):
        self.request.update(run_root=None)
        for role in ('operator', 'tactics', 'interaction'):
            self.request.update(role=role)
            db = self.shared / (role + '.sqlite3')
            if role != 'operator':
                self.assertEqual(self.ask(query='query')['entries'], [])
                self.assertFalse(db.exists())
            with closing(self.Store(self.episode, profile_id='current', shared_store=db)) as store:
                self.execute(store, role=role, runtime_run_ref='active',
                             args=dict(operation='record', scope='global', content=role))
            before = db.read_bytes()
            self.assertEqual([x['content'] for x in self.ask(query='x')['entries']], [role])
            self.assertEqual(db.read_bytes(), before)

    def test_corruption_lock_and_recovery(self):
        self.write('private')
        self.store.db.execute('BEGIN EXCLUSIVE')
        try:
            self.assertEqual(self.ask(query='x')['reason'], 'experience_storage_busy')
        finally:
            self.store.db.rollback()
        self.assertEqual(self.ask(query='x')['status'], 'ok')
        self.store.db.execute("UPDATE experience_entry_v1 SET content='not payload'")
        self.store.db.commit()
        response = self.ask(query='x')
        self.assertEqual(set(response), {'id', 'reason', 'status'})
        self.assertEqual(response['status'], 'unavailable')
        self.request.update(role='interaction', run_root=None)
        (self.shared / 'interaction.sqlite3').write_bytes(b'not a database')
        self.assertEqual(self.ask(query='x')['status'], 'unavailable')

    def test_jsonl_recovery_limits_and_long_text(self):
        self.worker.stdin.write(b'invalid json\n')
        self.worker.stdin.flush()
        self.assertEqual(json.loads(self.worker.stdout.readline())['id'], None)
        for invalid in ({}, {'query':'x', 'role':'tactics'}, {'query':'x', 'limit':65},
                        {'query':'x', 'limit':True}, {'query':'x', 'cursor':-1},
                        {'query':'x', 'history':True}, {'tags':[1]}):
            self.assertEqual(self.ask(**invalid)['status'], 'rejected')
        text = '正文\n' * 8100 + '最后一行'
        key = self.write(text)
        self.assertEqual(self.ask(query='最后一行', limit=64)['entries'][0]['content'], text)
        self.assertEqual(self.ask('get', entry_id=key)['entries'][0]['content'], text)


if __name__ == '__main__':
    unittest.main()
