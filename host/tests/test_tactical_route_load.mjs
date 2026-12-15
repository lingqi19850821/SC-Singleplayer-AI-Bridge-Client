import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {ThreeRoleClient} from '../coordinator.mjs';

const save = {save_name: 'ai_hammer_central_h0', profile_name: 'nova'};
const roleRoute = {to: 'interaction', kind: 'intent'};
const checkpoint = {action: 'load', ...save};

async function fixture(t, {phase = 'playing', runRef = 'current:1'} = {}) {
  const saveDir = await mkdtemp(join(tmpdir(), 'scapi-tactical-route-load-'));
  t.after(() => rm(saveDir, {recursive: true, force: true}));
  const addSave = async (profile, name) => {
    await mkdir(join(saveDir, profile), {recursive: true});
    await writeFile(join(saveDir, profile, name + '.sng'), 'fixture');
  };
  await addSave(save.profile_name, save.save_name);
  const rows = [], starts = [], deliveries = [];
  const client = new ThreeRoleClient({
    saveDir, store: {async append(type, data) { rows.push({type, data}); }},
  });
  client.runRef = runRef;
  client.roles.tactics = {phase: 'active', threadId: 'tactics', async deliver(messages) {
    deliveries.push(...messages);
    return {status: 'accepted', turnId: 'tactics-turn'};
  }};
  client.roles.interaction = {phase: 'active', threadId: 'interaction', async deliver(messages) {
    deliveries.push(...messages);
    return {status: 'accepted', turnId: 'interaction-turn'};
  }};
  client.session = {phase, episodeId: 'episode-id', async startTacticalLoad(args) {
    starts.push(args);
    return {status: 'control_authorized', execution_id: 'load-execution'};
  }};
  return {client, rows, starts, deliveries, addSave};
}

test('a structured Tactics load dispatches before the role delivery receipt and accepts no duplicate retirement', async t => {
  const {client, starts, rows} = await fixture(t);
  const delivery = Promise.withResolvers(), grant = Promise.withResolvers();
  client.roles.interaction.deliver = () => delivery.promise;
  client.session.startTacticalLoad = async args => {
    starts.push(args);
    return grant.promise;
  };
  const routed = await client.route('tactics', {...roleRoute, text: 'Load the tactical checkpoint.', checkpoint});
  const args = {...checkpoint, request_message_id: routed.message_id};
  assert.equal(routed.status, 'queued');
  assert.deepEqual(starts, [{...save, request_message_id: routed.message_id, task_text: 'Load the tactical checkpoint.'}]);
  assert.equal(rows.some(row => row.type === 'route_accepted'), false);
  assert.equal((await client.tacticalCheckpoint('interaction', args)).status, 'queued');
  assert.equal((await client.tacticalCheckpoint('interaction', {...args, profile_name: 'alternate'})).reason,
    'tactical_checkpoint_request_target_mismatch');
  const result = {status: 'control_authorized', execution_id: 'load-execution'};
  grant.resolve(result);
  await nextTurn();
  assert.deepEqual(await client.tacticalCheckpoint('interaction', args), result);
  assert.equal(starts.length, 1);
  delivery.resolve({status: 'accepted', turnId: 'interaction-turn'});
  await nextTurn();
  assert.equal(rows.filter(row => row.type === 'tactical_checkpoint_load_started').length, 1);
});

for (const [phase, runRef, text] of [
  ['playing', 'current:1', 'Load tactical checkpoint ai_hammer_central_h0 (nova). Adapt on fresh observations.'],
  ['awaiting_outcome', 'current:1', 'tactical_checkpoint action=load save_name=ai_hammer_central_h0 profile_name=nova'],
  ['main_menu', null, '请加载存档「ai_hammer_central_h0」'],
  ['outcome_pause_wait', 'current:1', 'Load ai_hammer_central_h0.sng'],
]) {
  test(`a named load routes during ${phase} from ${text}`, async t => {
    const {client, starts} = await fixture(t, {phase, runRef});
    const routed = await client.route('tactics', {...roleRoute, text});
    assert.equal(routed.status, 'queued');
    assert.deepEqual(starts, [{...save, request_message_id: routed.message_id, task_text: text}]);
  });
}

test('chatter stays a conversation and only the named save from Tactics can dispatch', async t => {
  const {client, starts, deliveries, addSave} = await fixture(t);
  await addSave('alternate', save.save_name);
  for (const text of ['We may need to load ai_hammer_central_h0.', 'If defeated, load ai_hammer_central_h0.',
    'Load the most recent one', 'Load balancing works.', '读档会失去刚才的操作。']) {
    assert.equal((await client.route('tactics', {...roleRoute, text})).status, 'queued');
  }
  assert.equal((await client.route('interaction', {to: 'tactics', text: 'Load the save.', checkpoint})).status, 'rejected');
  assert.equal((await client.route('tactics', {...roleRoute, text: 'Load the save.', checkpoint, run_ref: 'old'})).reason,
    'stale_or_unbound_tactical_request');
  const ambiguous = await client.route('tactics', {...roleRoute, text: 'Load ai_hammer_central_h0'});
  const missing = await client.route('tactics', {...roleRoute, text: '请读取存档：missing'});
  await nextTurn();
  assert.equal(starts.length, 0);
  for (const [request, reason] of [[ambiguous, 'tactical_save_profile_required'], [missing, 'save_file_not_found']]) {
    assert.ok(deliveries.some(message => message.type === 'host_route_notice' &&
      message.message_id === request.message_id && message.reason === reason));
  }
});

test('Stop and an episode change fence a tactical load queued while recording its route', async t => {
  for (const change of ['stop', 'episode']) {
    const {client, starts} = await fixture(t);
    const audit = Promise.withResolvers();
    client.store.append = () => audit.promise;
    const pending = client.route('tactics', {...roleRoute, text: 'Load the named save.', checkpoint});
    if (change === 'stop') client.stopped = true;
    else client.session.episodeId = 'replacement';
    audit.resolve();
    await pending;
    assert.equal(starts.length, 0);
  }
});

test('a save still waits for an Interaction tool request, and only a load skips Operator compaction protection', async t => {
  const {client, starts} = await fixture(t);
  let saves = 0;
  client.session.startTacticalSave = async () => {
    ++saves;
    return {status: 'control_authorized', execution_id: 'save-execution'};
  };
  const {message_id} = await client.route('tactics', {...roleRoute, text: 'Save the current position.',
    checkpoint: {...checkpoint, action: 'save'}});
  assert.equal(saves, 0);
  assert.equal((await client.tacticalCheckpoint('interaction', {...save, action: 'save', request_message_id: message_id})).status,
    'control_authorized');
  assert.equal(saves, 1);
  assert.equal(starts.length, 0);

  client.session = null;
  client.computerUse = {lifecycle: {}};
  client.operator = {blocksTacticalCheckpoint: () => true};
  client.createSessionSupervisor();
  client.pendingLoadBundle = {staged: true};
  assert.equal(client.session.game.reserveTacticalCheckpoint('save'), false);
  assert.equal(client.session.game.reserveTacticalCheckpoint('load'), true);
  assert.equal(client.pendingLoadBundle, null);
});
