import assert from 'node:assert/strict';
import test from 'node:test';
import {ThreeRoleClient, SerializedTransport} from '../coordinator.mjs';
import {readPlayerReference} from '../player_reference.mjs';
import {roleTools} from '../protocol.mjs';

const png = data => ({encoding: 'png_base64', data});
const sample = {
  status: 'observed', source: 'player_visible_minimap', raster: png('MAP'),
  markers: [{pixel: {x: 26, y: 405}}], player_colors: {slots: [{player_slot: 3}]},
  last_seen_buildings: [{last_seen_tick_ms: 123}],
  viewport_appearance: {raster: png('MAIN'), candidates: [{name: 'viewport only'}]},
};

function setup(result) {
  const calls = new Map();
  let id = 0;
  const client = new ThreeRoleClient({
    rpc: {respond(key, value) { calls.get(key)(value); }}, store: {async append() {}},
  });
  for (const role of ['tactics', 'operator']) client.bindings.set(role, role);
  client.roles.tactics = {threadId: 'tactics', phase: 'active'};
  const binding = client.createOperatorBinding({thread: {id: 'operator'}, instructionSources: []}, {});
  client.operatorRpc = binding.facade;
  client.roles.operator = binding.role;
  client.operator = Object.assign(binding.driver, {transportReady: Promise.resolve(),
    transport: new SerializedTransport({async request(request) {
      assert.deepEqual(request, {op: 'reference_read', args: {source: 'minimap'}});
      return {type: 'response', result};
    }})});
  return role => new Promise(resolve => {
    calls.set(++id, resolve);
    client.receive({id, method: 'item/tool/call', params: {threadId: role,
      callId: 'same-id', tool: 'scapi_reference', arguments: {source: 'minimap'}}});
  });
}

test('same minimap result through both Host routes isolates Tactics and preserves Operator', async () => {
  const ask = setup(sample);
  const [macro, full] = await Promise.all([ask('tactics'), ask('operator')]);
  const {raster, viewport_appearance, ...map} = sample;
  assert.equal(macro.success, true);
  assert.deepEqual(JSON.parse(macro.contentItems[0].text), map);
  assert.deepEqual(macro.contentItems.slice(1), [{type: 'inputImage', imageUrl: 'data:image/png;base64,MAP'}]);
  assert.deepEqual(JSON.parse(full.contentItems[0].text), {...map, viewport_appearance: {candidates: [{name: 'viewport only'}]}});
  assert.deepEqual(full.contentItems.slice(1).map(row => row.imageUrl), ['data:image/png;base64,MAP', 'data:image/png;base64,MAIN']);
  assert.deepEqual(await ask('tactics'), macro);
  assert.match(roleTools('tactics').find(t => t.name === 'scapi_reference').description, /first line/i);
});

test('map-only and unavailable responses do not invent images or leak viewport details', async () => {
  const {viewport_appearance, ...only} = sample;
  const ask = setup(only);
  assert.deepEqual(await ask('tactics'), await ask('operator'));
  for (const role of ['operator', 'tactics']) {
    const failure = await setup({status: 'unavailable', reason: 'menu', viewport_appearance})(role);
    assert.equal(failure.success, false);
    assert.equal(failure.contentItems.length, 1);
    assert.deepEqual(JSON.parse(failure.contentItems[0].text), {status: 'unavailable', reason: 'menu'});
  }
});

test('Agent reference describes actual image order and the two authorized save paths', () => {
  const topic = query => readPlayerReference({mode: 'topic', query}).excerpts.map(row => row.text).join(' ');
  assert.match(topic('automatic-information'), /Tactics keeps the minimap.*neither the main viewport.*first line as JSON/);
  const lifecycle = topic('lifecycle-and-results');
  assert.match(lifecycle, /check_save.*scapi_tactical_checkpoint.*scapi_save_context.*retry_save/);
  assert.match(lifecycle, /overwrite_confirmation/);
});
