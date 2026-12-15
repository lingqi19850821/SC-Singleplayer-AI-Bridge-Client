import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {after, before, test} from 'node:test';
import {prepareComputerUse} from '../computer_use.mjs';
import {ThreeRoleClient} from '../coordinator.mjs';

let directory, cu;
const requests = {};

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'scapi-role-contract-'));
  // Build the native instructions and tool inventory without opening a control socket or a game.
  cu = await prepareComputerUse({runtimeHome: directory,
    createLifecycleControl: async () => ({endpoint: 'fixture', token: 'fixture'})});
  let role;
  const rpc = {async request(method, params) {
    assert.equal(method, 'thread/start');
    requests[role] = params;
    return {thread: {id: role}, model: params.model, reasoningEffort: params.config.model_reasoning_effort,
      instructionSources: []};
  }};
  const client = new ThreeRoleClient({rpc, computerUse: cu, saveContextDir: directory});
  client.workspace = directory;
  for (role of ['interaction', 'tactics', 'operator'])
    await client.startRoleThread(role, {model: 'fixture', effort: 'low'});
});

after(async () => {
  if (!directory) return;
  assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
  assert.ok(basename(directory).startsWith('scapi-role-contract-'));
  await rm(directory, {recursive: true, force: true});
});

const tool = (role, name) => requests[role].dynamicTools.find(item => item.name === name);
const includes = (text, terms) => { for (const term of terms) assert.ok(text.includes(term), `Missing ${term}`); };
function interactionInstructions() {
  const text = requests.interaction.baseInstructions;
  assert.ok(text.endsWith('\n' + cu.instructions), 'Native CU guidance must reach the Interaction thread');
  return text.slice(0, -cu.instructions.length - 1);
}

test('Interaction receives the dedicated player restart contract during a pending save handoff', () => {
  const paragraph = interactionInstructions().split(/\r?\n\s*\r?\n/).find(p => p.includes('lifecycle_action=restart_mission'));
  assert.ok(paragraph, 'Interaction needs an explicit restart command before any computer-use grant');
  includes(paragraph, ['scapi_player_command', 'control=computer_use', 'executor=interaction', 'allow_start=false',
    'command_request_id', 'source_text', 'binding', 'readiness', 'Tactics', 'lifecycle_action=load_save',
    'restart_mission_navigation', 'restart_mission_observed', 'execution_id', 'cu_generation', 'observation_id']);
  const command = tool('interaction', 'scapi_player_command');
  assert.ok(command.inputSchema.properties.lifecycle_action.enum.includes('restart_mission'));
  includes(command.description, ['lifecycle_action=restart_mission', 'control=computer_use', 'executor=interaction']);
});

test('Interaction receives the live CU restart grants and matching observation tools', () => {
  interactionInstructions();
  includes(cu.instructions, ['restart_mission_navigation', 'restart_mission_select', 'restart_mission_confirm',
    'starcraft_click', 'restart_mission_observed', 'Tips close separately']);
  const {event, scene} = tool('interaction', 'scapi_session_observation').inputSchema.properties;
  for (const value of ['restart_mission_observed', 'restart_mission_failed']) assert.ok(event.enum.includes(value));
  for (const value of ['restart_menu', 'restart_confirmation', 'restart_tips', 'restart_gameplay'])
    assert.ok(scene.enum.includes(value));
  const nativeTools = requests.interaction.config['mcp_servers.node_repl'].tools;
  for (const name of ['starcraft_screenshot', 'starcraft_click']) assert.ok(nativeTools[name]);
});

test('Tactics receives its structured restart route with current episode, run and goal', () => {
  const paragraph = requests.tactics.baseInstructions.split(/\r?\n\s*\r?\n/).find(p => p.includes('mission_action=restart_mission'));
  assert.ok(paragraph, 'The permitted Tactics coordination routes must include an explicit restart decision');
  includes(paragraph, ['scapi_send', 'interaction', 'kind=intent', 'episode_id', 'run_ref', 'goal_version']);
  const {mission_action, episode_id, run_ref, goal_version} = tool('tactics', 'scapi_send').inputSchema.properties;
  assert.ok(mission_action.enum.includes('restart_mission') && episode_id && run_ref && goal_version);
});

test('ordinary load, prestart surprises, direct tactical loads, defeat and role isolation remain available', () => {
  const base = interactionInstructions();
  includes(base, ['game_loaded', 'unexpected_gameplay', 'start_after_current_prestart_ready', 'tips_close_after_roles_ready']);
  const unexpected = base.split(/\r?\n/).find(line => line.includes('report scapi_session_observation(event=unexpected_gameplay)'));
  assert.ok(unexpected?.includes('outside a load_save or restart_mission execution'), 'Keep prestart reporting outside both lifecycle flows');
  includes(tool('interaction', 'scapi_player_command').inputSchema.properties.lifecycle_action.enum, ['load_save', 'continue_episode']);
  assert.ok(tool('tactics', 'scapi_send').inputSchema.properties.checkpoint);
  includes(requests.tactics.baseInstructions, ['host initiates takeover directly', 'defeat_recovery_request', 'scapi_defeat_recovery']);
  includes(tool('tactics', 'scapi_defeat_recovery').inputSchema.properties.decision.enum, ['load', 'restart']);
  for (const role of ['tactics', 'operator']) {
    assert.equal(tool(role, 'scapi_player_command'), undefined);
    assert.equal(tool(role, 'scapi_session_observation'), undefined);
    assert.equal(requests[role].config['mcp_servers.node_repl'], undefined);
  }
});
