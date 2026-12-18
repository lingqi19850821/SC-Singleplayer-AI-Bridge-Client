import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import test from 'node:test';
import {RoleInput, ThreeRoleClient} from '../coordinator.mjs';
import {attachGateway} from '../gateway.mjs';

function setup(t) {
  const sent = [], rows = [];
  const client = new ThreeRoleClient({rpc: {}, store: {async append(type, data) { rows.push({type, ...data}); }}});
  const peer = new EventEmitter();
  peer.send = value => sent.push(value);
  const gateway = attachGateway(peer, {client});
  t.after(() => gateway.detach());
  for (const role of ['interaction', 'tactics', 'operator']) {
    client.bindings.set(role, role);
    if (role === 'operator') {
      const binding = client.createOperatorBinding({thread: {id: role}, instructionSources: []}, {});
      client.operatorRpc = binding.facade;
      client.roles.operator = binding.role;
      client.operator = binding.driver;
    } else client.roles[role] = new RoleInput(client, role, role);
    client.receive({method: 'turn/started', params: {threadId: role, turn: {id: 'turn-1'}}});
  }
  function overload(threadId = 'operator', params = {}) {
    client.receive({method: 'error', params: {threadId, turnId: 'turn-1', willRetry: true,
      error: {message: 'Reconnecting... 1/5', codexErrorInfo: 'serverOverloaded',
        additionalDetails: 'Selected model is at capacity. Please try a different model.'}, ...params}});
  }
  return {client, sent, rows, overload};
}

test('capacity wait reaches the player once per affected role without exposing raw details or triggering a turn', t => {
  const {client, sent, rows, overload} = setup(t);
  const priorStop = client.stopped;
  for (const role of ['operator', 'tactics', 'interaction']) {
    overload(role);
    client.receive({method: 'item/completed', params: {threadId: role, turnId: 'turn-1',
      item: {type: 'userMessage', content: []}}});
    overload(role);
  }
  assert.deepEqual(sent, ['operator', 'tactics', 'interaction'].map(role => ({event: 'model_overloaded', role})));
  assert.equal(rows.filter(r => r.kind === 'server_error').length, 2);
  assert.equal(client.operator.activeTurn, 'turn-1');
  assert.deepEqual(client.recentPlayerChat, []);
  assert.equal(client.stopped, priorStop);
});

test('unrelated errors and stale, unbound or stopped turns cannot post a capacity notice', t => {
  const {client, sent, overload} = setup(t);
  overload('old');
  overload('operator', {turnId: 'stale'});
  overload('operator', {turnId: null});
  overload('operator', {error: {codexErrorInfo: 'usageLimitExceeded', message: 'at capacity'}});
  overload('operator', {error: {codexErrorInfo: 'httpConnectionFailed', httpStatusCode: 429}});
  client.roles.tactics.retire();
  overload('tactics');
  client.stopped = true;
  overload();
  assert.deepEqual(sent, []);
});

test('terminal errors still follow the existing failure path', t => {
  const {client, sent, overload} = setup(t);
  const failures = [];
  client.roleUnavailable = (role, error) => failures.push([role, error.message]);
  overload('tactics', {willRetry: false});
  assert.deepEqual(failures, [['tactics', 'Reconnecting... 1/5']]);
  assert.deepEqual(sent, []);
});

test('the next actual tool call re-arms the notice while a stale call cannot', t => {
  const {client, sent, overload} = setup(t);
  const tools = [];
  client.handleTool = (role, message) => tools.push([role, message.id]);
  overload();
  for (const [id, turnId] of [[1, 'old'], [2, 'turn-1']]) {
    client.receive({id, method: 'item/tool/call', params: {threadId: 'operator', turnId, tool: 'scapi_action'}});
    overload();
    assert.equal(sent.length, id);
  }
  assert.deepEqual(tools, [['operator', 1], ['operator', 2]]);
});

test('new model output in one long turn and a new turn can each be followed by another capacity incident', t => {
  const {client, sent, overload} = setup(t);
  overload();
  client.receive({method: 'item/completed', params: {threadId: 'operator', turnId: 'turn-1',
    item: {type: 'agentMessage', text: 'progress', phase: 'commentary'}}});
  overload();
  client.receive({method: 'turn/completed', params: {threadId: 'operator', turn: {id: 'turn-1', status: 'completed'}}});
  overload();
  client.receive({method: 'turn/started', params: {threadId: 'operator', turn: {id: 'turn-2'}}});
  overload('operator', {turnId: 'turn-2'});
  assert.equal(sent.filter(x => x.event === 'model_overloaded').length, 3);
});
