import assert from 'node:assert/strict';
import test from 'node:test';
import {actionToolResult} from '../codex_player_driver.mjs';
import {projectActionFeedback, projectWaitAction} from '../delivery_feedback.mjs';
import {RoleDelivery} from '../role_delivery.mjs';

function only(...enabled) {
  const policy = new RoleDelivery();
  assert.ok(policy.change({all: false, enable: enabled}));
  return policy;
}
const wait = {op: 'wait_until', id: 'lean-1', purpose: 'Hold',
  args: {timeout_ms: 30000, minerals_at_least: 0, gas_at_least: 75, supply_available_at_least: 1,
    wake_on_threat: true, event_kinds: ['own_under_attack', 'construction_completed', 'visible_death',
      'building_completed', 'vespene_geyser_depleted', 'future_event']}};
const events = [
  {kind: 'own_under_attack', offscreen: true, sequence: 4},
  {kind: 'building_completed', sequence: 5},
  {kind: 'visible_death', sequence: 6},
  {kind: 'future_event', sequence: 7},
];
const ticket = {pid: 8, process_creation: '123456789012345678', generation: 4, epoch: 2, count: 1};
const feedback = {
  schema: 'scapi.action-feedback.v1', non_atomic: true, revision: 22, status: 'ok',
  state: {fresh: false, result: {control: 'player'}}, resources: {fresh: true, result: {minerals: 77}},
  resource_sites: {fresh: true, result: {count: 2}}, own_units: {fresh: false, result: {count: 5}},
  units: {fresh: false, result: {count: 18}}, selection: {fresh: true, result: {selection: ticket, members: []}},
  command_card: {fresh: true, result: {status: 'observed', buttons: []}},
  placement_preview: {request_id: 'lean-1'}, mode: 'placing', target: {...ticket, target_generation: 5},
  placement_grid: {status: 'observed', grid: ['GR'], raster: {encoding: 'png_base64', data: 'private'}},
  knowledge_updates: {items: [1]}, future_sample: {value: 4},
};

test('unconfigured and fully enabled leave the original request and receipt intact', () => {
  const response = {type: 'response', result: {status: 'woken', events}, feedback};
  for (const policy of [undefined, {allEnabled: true}]) {
    assert.equal(projectWaitAction(wait, policy), wait);
    assert.equal(projectActionFeedback(response, policy), response);
  }
  const chain = {op: 'action_chain', args: {steps: [wait]}};
  assert.equal(projectWaitAction(chain, only()), chain);
  assert.deepEqual(projectActionFeedback({status: 'rejected', reason: 'busy'}, only()),
    {status: 'rejected', reason: 'busy'});
});

test('wait removes only disabled triggers, preserving timeout, purpose, aliases and worker validation', () => {
  const before = structuredClone(wait);
  assert.deepEqual(projectWaitAction(wait, only()), {...wait, args: {
    timeout_ms: 30000, wake_on_threat: false, event_kinds: []}});
  assert.deepEqual(projectWaitAction(wait, only('production', 'losses')).args, {
    timeout_ms: 30000, wake_on_threat: false,
    event_kinds: ['construction_completed', 'visible_death', 'building_completed']});
  assert.deepEqual(projectWaitAction(wait, only('resources', 'threats', 'other')).args, {
    ...wait.args, event_kinds: ['own_under_attack', 'vespene_geyser_depleted', 'future_event']});
  assert.deepEqual(wait, before);
  const sixteen = Array(16).fill('own_under_attack');
  const narrow = args => projectWaitAction({op: 'wait_until', args}, only()).args;
  assert.deepEqual(narrow({event_kinds: sixteen}).event_kinds, []);
  for (const args of [null, [], {event_kinds: [...sixteen, 'text']}, {event_kinds: [null, '', ' ', '\u0085']},
    {event_kinds: 'text'}, {wake_on_threat: 1}, {minerals_at_least: -2}, {gas_at_least: 0.5},
    {supply_available_at_least: false}, {gas_at_least: 1e21}, {timeout_ms: 249, unknown: 1}]) {
    assert.deepEqual(narrow(args), args);
  }
});

test('all off keeps action identity and errors but no automatic data or optional placement PNG', () => {
  const failure = {status: 'rejected', reason: 'unavailable_button', error_text: 'Unavailable',
    command_sent: false, available_buttons: [{slot: 1, name: 'Move'}]};
  const result = {status: 'partial', completed_steps: 1, failed_step: 1, total_steps: 2, automatic_retry: false,
    steps: [{index: 0, op: 'select_at', result: {status: 'selected', selection: ticket}},
      {index: 1, op: 'activate_button', result: failure}]};
  const response = {type: 'response', id: 'lean-9', result: structuredClone(result), feedback};
  response.result.steps[0].result.urgent_events = [events[0]];
  response.result.steps[1].result.feedback = feedback;
  const original = structuredClone(response);
  const metadata = {schema: feedback.schema, status: 'ok', non_atomic: true, revision: 22};
  const projected = projectActionFeedback(response, only());
  result.steps[1].result.feedback = metadata;
  assert.deepEqual(projected, {type: 'response', id: 'lean-9', result, feedback: metadata});
  const tool = actionToolResult(projected, true, true, true);
  assert.equal(tool.contentItems.length, 1);
  assert.deepEqual(JSON.parse(tool.contentItems[0].text), projected);
  assert.deepEqual(response, original);
});

test('disabling only resources and threats blocks gas depletion and legacy camera hints', () => {
  const policy = new RoleDelivery();
  policy.change({disable: ['resources', 'threats']});
  const events = [{kind: 'notification', camera_target: {x: 12, y: 15}},
    {kind: 'vespene_geyser_depleted'}, {kind: 'ui_error'}, {kind: 'future_event'}];
  const action = {...wait, args: {timeout_ms: 250, event_kinds: events.map(row => row.kind)}};
  assert.deepEqual(projectWaitAction(action, policy).args.event_kinds, ['ui_error', 'future_event']);
  const projected = projectActionFeedback({result: {events, urgent_events: events.slice(0, 1)}}, policy);
  assert.deepEqual(projected.result, {events: events.slice(2)});
});

test('independent categories keep allowed samples, placement tickets and mixed event order', () => {
  const urgent_events = [events[0], {kind: 'notification', camera_target: {x: 33}}];
  const response = {result: {status: 'woken', triggered_by: 'event_kind', events, urgent_events,
    state: {control: 'player'}, resources: {gas: 16}, view_refresh: {status: 'fresh', event_tick_ms: 5}}, feedback};
  const p = projectActionFeedback(response, only('production', 'other', 'own', 'selection', 'view'));
  assert.deepEqual(p.result, {status: 'woken', triggered_by: 'event_kind', events: [events[1], events[3]]});
  assert.equal(p.feedback.units, feedback.units);
  assert.equal(p.feedback.own_units, feedback.own_units);
  assert.equal(p.feedback.future_sample, feedback.future_sample);
  assert.equal(p.feedback.target, feedback.target);
  assert.equal(actionToolResult(p, true, true).contentItems[1].type, 'inputImage');
  for (const key of ['knowledge_updates', 'state', 'resources', 'resource_sites']) assert.ok(!(key in p.feedback));
  const q = projectActionFeedback(response, only('threats', 'knowledge', 'resources', 'status'));
  assert.deepEqual(q.result.events, [events[0]]);
  assert.deepEqual(q.result.urgent_events, urgent_events);
  assert.equal(q.result.state, response.result.state);
  assert.equal(q.result.resources, response.result.resources);
  assert.equal(q.feedback.resource_sites, feedback.resource_sites);
  assert.equal(q.feedback.knowledge_updates, feedback.knowledge_updates);
  assert.ok(!('view_refresh' in q.result));
  for (const key of ['selection', 'command_card', 'placement_grid', 'target', 'own_units', 'units'])
    assert.ok(!(key in q.feedback));
});

test('time, control changes, operator and role interruptions survive even with every sample off', () => {
  for (const reason of ['role_message', 'operator_interrupt', 'control_changed', 'timeout']) {
    const result = {status: reason === 'timeout' ? 'timeout' : 'interrupted', triggered_by: reason,
      reason, elapsed_ms: 250, command_sent: false, automatic_retry: false};
    assert.deepEqual(projectActionFeedback({result: {...result, events, resources: {}, state: {}}}, only()),
      {result: {...result, events: []}});
  }
  for (const triggered_by of ['gas_at_least', 'threat_event', 'event_kind']) {
    assert.deepEqual(projectActionFeedback({result: {status: 'woken', triggered_by, events}}, only()),
      {result: {status: 'woken', events: []}});
  }
});

test('a reopened category can reject stale cache even with all switches on', () => {
  const policy = new RoleDelivery();
  const revision = policy.revision;
  policy.change({disable: ['view', 'threats']});
  policy.change({all: true});
  assert.ok(policy.allEnabled);
  const cached = projectActionFeedback({feedback}, policy);
  assert.equal(cached.feedback.own_units, feedback.own_units);
  assert.ok(!('units' in cached.feedback));
  const units = {...feedback.units, fresh: true};
  assert.equal(projectActionFeedback({feedback: {...feedback, units}}, policy).feedback.units, units);
  const late = projectActionFeedback({result: {events}, feedback: {...feedback, units}}, policy.since(revision));
  assert.ok(!('units' in late.feedback));
  assert.deepEqual(late.result.events, events.slice(1));
});
