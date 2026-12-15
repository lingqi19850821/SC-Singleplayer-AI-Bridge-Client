"""Run against the installed or standalone API selected by SCAPI_API_ROOT."""

from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest


HELPER = Path(__file__).resolve().parents[1] / 'retired_episode_notes.py'
PROFILE = 'episode-from-manifest'


class RetiredEpisodeNotesTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        root = os.environ.get('SCAPI_API_ROOT')
        if not root:
            raise unittest.SkipTest('SCAPI_API_ROOT must point to the API under test')
        cls.api = Path(root).resolve()
        sys.path.insert(0, str(cls.api))
        from scapi.experience import ExperienceStore, execute_role_experience
        cls.Store = ExperienceStore
        cls.execute = staticmethod(execute_role_experience)
        cls.addClassCleanup(sys.path.remove, str(cls.api))

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.run = self.root / 'retired'
        self.profile = self.run / 'profile'
        self.profile.mkdir(parents=True)
        self.shared = self.root / 'shared'
        self.shared.mkdir()
        self.episode_db = self.profile / 'experience-tactics.sqlite3'
        self.shared_db = self.shared / 'tactics.sqlite3'
        self.manifest('official_standard')

    def manifest(self, mode):
        (self.run / 'profile-manifest.json').write_text(
            json.dumps({'profile_id': PROFILE, 'knowledge_mode': mode}), encoding='utf-8')

    def write(self, store, operation, content, *, scope, role='tactics', **extra):
        result = self.execute(store, role=role, runtime_run_ref='current:1',
                              args=dict(operation=operation, content=content, scope=scope, **extra))
        self.assertEqual(result['status'], 'recorded', result)
        return result['entry_id']

    def call(self, *, mode='official_standard', **data):
        command = [sys.executable, '-E', '-B', str(HELPER), '--api-root', str(self.api),
                   '--run-root', str(self.run), '--role', 'tactics', '--knowledge-mode', mode]
        if mode == 'official_standard':
            command.extend(('--shared-experience-dir', str(self.shared)))
        request = {'operation': 'list', **data}
        process = subprocess.run(command, input=json.dumps(request).encode(),
                                 capture_output=True, timeout=10, check=True)
        self.assertEqual(process.stderr, b'')
        return json.loads(process.stdout)

    def snapshot(self):
        return {str(path.relative_to(self.root)): path.read_bytes()
                for path in self.root.rglob('*') if path.is_file()}

    def test_lists_same_role_and_profile_with_normal_latest_cursor_and_budget(self):
        store = self.Store(self.episode_db, profile_id=PROFILE, shared_store=self.shared_db)
        try:
            initial = self.write(store, 'record', 'old episode note', scope='episode')
            self.write(store, 'revise', '西北更新后的局内记录', scope='episode', entry_id=initial)
            self.write(store, 'record', 'other role', scope='episode', role='operator')
            self.write(store, 'record', 'global note', scope='global')
            foreign_profile = self.Store(self.episode_db, profile_id='another-profile')
            try:
                self.write(foreign_profile, 'record', 'other episode', scope='episode')
            finally:
                foreign_profile.close()
        finally:
            store.close()

        before = self.snapshot()
        budget = self.call(scope='episode', text_budget_bytes=2)
        self.assertEqual(budget['status'], 'budget_required', budget)
        episode = self.call(scope='episode', text_budget_bytes=budget['required_text_budget_bytes'])
        self.assertEqual([entry['content'] for entry in episode['entries']], ['西北更新后的局内记录'])
        page = self.call(scope='all', limit=1)
        self.assertTrue(page['has_more'], page)
        tail = self.call(scope='all', limit=1, cursor=page['next_cursor'])
        self.assertFalse(tail['has_more'], tail)
        self.assertEqual({row['content'] for row in page['entries'] + tail['entries']},
                         {'global note', '西北更新后的局内记录'})
        self.assertEqual(self.call(operation='delete', entry_id=initial)['status'], 'rejected')
        self.assertEqual(self.call(scope='episode', role='operator')['reason'],
                         'invalid_experience_author_role')
        self.assertEqual(self.snapshot(), before)

    def test_absent_and_uninitialized_notebooks_are_empty_without_creating_files(self):
        for setup in (lambda: None, self.episode_db.touch):
            setup()
            before = self.snapshot()
            result = self.call(scope='all')
            self.assertEqual((result['status'], result['entries']), ('ok', []))
            self.assertEqual(self.snapshot(), before)

    def test_isolated_scope_lists_episode_and_does_not_read_shared_data(self):
        self.manifest('isolated_scope')
        store = self.Store(self.episode_db, profile_id=PROFILE, shared_store=self.shared_db)
        try:
            self.write(store, 'record', 'isolated episode', scope='episode')
            self.write(store, 'record', 'global note', scope='global')
        finally:
            store.close()
        before = self.snapshot()
        isolated = self.call(mode='isolated_scope', scope='all')
        self.assertEqual([item['content'] for item in isolated['entries']], ['isolated episode'])
        self.assertEqual(self.call(mode='isolated_scope', scope='global')['entries'], [])
        self.assertEqual(self.call(scope='all')['reason'], 'role_experience_storage_unavailable')
        self.assertEqual(self.snapshot(), before)

    def test_reads_committed_wal_notes_without_changing_main_database_or_wal(self):
        with closing(sqlite3.connect(self.episode_db)) as writer:
            writer.execute('PRAGMA journal_mode=WAL')
            writer.execute('PRAGMA wal_autocheckpoint=0')
            store = self.Store(writer, profile_id=PROFILE)
            writer.commit()
            self.write(store, 'record', 'committed WAL note', scope='episode')
            files = [self.episode_db, Path(str(self.episode_db) + '-wal')]
            before = [file.read_bytes() for file in files]
            result = self.call(scope='episode')
            self.assertEqual([item['content'] for item in result['entries']], ['committed WAL note'])
            self.assertEqual([file.read_bytes() for file in files], before)


if __name__ == '__main__':
    unittest.main()
