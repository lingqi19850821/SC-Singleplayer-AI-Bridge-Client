// Exercise the Host's final lexical filtering and excerpts with no encoder installed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';

const host = process.env.SCAPI_TEST_HOST_DIR ?? join(import.meta.dirname, '..');
const {NotebookRetrieval} = await import(pathToFileURL(join(host, 'rag_client.mjs')).href);

test('English commands find Chinese v63 notes in lexical mode without partial or opposite hits', async t => {
  const python = process.env.SCAPI_TEST_PYTHON, api = process.env.SCAPI_TEST_API_ROOT;
  assert.ok(api && python, 'Set SCAPI_TEST_API_ROOT and SCAPI_TEST_PYTHON');
  const dir = await mkdtemp(join(tmpdir(), 'SCAPI 词法 '));
  t.after(() => rm(dir, {recursive:true, force:true, maxRetries:3}));
  const seed = spawnSync(python, ['-B', '-X', 'utf8', '-c', String.raw`
from contextlib import closing
from pathlib import Path
import sys, json
sys.path.insert(0, sys.argv[1])
from scapi.experience import ExperienceStore, execute_role_experience
root = Path(sys.argv[2])
with closing(ExperienceStore(root/'local.sqlite3', profile_id='fixture',
                             shared_store=root/'operator.sqlite3')) as store:
    def add(content, **extra):
        row = execute_role_experience(store, role='operator', runtime_run_ref='fixture',
            args=dict(operation='record', scope='global', content=content, **extra))
        assert row['status']=='recorded', row
        return row['entry_id']
    ids = [add('由反隐单位提供。'), add('停靠修理。'),
           add('核实架炮。', tags=['siege tank']), add('收炮。', tags=['siege tank']),
           add('护卫指令', applicability='原地坚守'),
           add('.'*187 + 'Scanner sweepstakes. ' + '📜旧文。'*240 + '改用雷达扫描。'),
           add('建筑', tags=['升空']), add('Save Game'), add('Load Game')]
    add('Threshold position, tank model, lift office, oversiege mode, repairable, misdetection.')
    add('A scanner is ready to sweep. Hold the current position.')
    print(json.dumps(ids))
`, api, dir], {encoding:'utf8', windowsHide:true});
  assert.equal(seed.status, 0, seed.stderr);
  const ids = JSON.parse(seed.stdout);
  const service = new NotebookRetrieval({assets:join(dir,'absent-encoder')});
  t.after(() => service.close());
  const binding = {role:'operator', knowledge_mode:'official_standard', python,
    shared_experience_dir:dir, run_root:null};
  for (const [query, target] of [
    ['Detector',0], ['Detection',0], ['Repair',1], ['Repairing',1],
    ['Siege Mode',2], ['Siege Tank Tank Mode',3], ['Tank Mode',3],
    ['How to hold position?',4], ['Scanner Sweep',5], ['Lift Off',6], ['Liftoff',6],
    ['存档',7], ['载入存档',8], ['unrelated',null]
  ]) {
    const row = await service.read(binding, {operation:'search', scope:'global', query});
    assert.equal(row.mode, 'lexical', JSON.stringify(row));
    assert.equal(row.degraded, true);
    assert.deepEqual(row.entries.map(e => e.entry_id), target === null ? [] : [ids[target]], query);
    assert.equal(row.has_more, false);
    if (target === 5) {
      const hit = row.entries[0];
      assert.ok(hit.excerpt && hit.content.includes('雷达扫描'), hit.content);
      const full = await service.read(binding, {operation:'get', entry_id:hit.entry_id});
      assert.ok(full.entries[0].content.includes(hit.content));
    }
  }
});
