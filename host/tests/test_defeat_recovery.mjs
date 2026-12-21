import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {ThreeRoleClient} from '../coordinator.mjs';
import {toolResult} from '../protocol.mjs';
import {scanSaveFiles} from '../save_context_store.mjs';

const save = {save_name: 'ai_gettysburg_south_siege', profile_name: 'nova'};
const oldRun = 'run:before-defeat';
const newRun = 'run:after-defeat';

function health(run, paused) {
  return {
    status: 'healthy', run_ref: run,
    session: {pid: 123, process_creation: '123456789012345678', epoch: run === oldRun ? 1 : 2},
    capture_generation: 1, control: 'player', paused, menu_open: false,
    api_healthy: true, capture_healthy: true, startup_complete: true, information_pending: false,
  };
}

async function fixture(t, {withSave = false, currentMissionSave = false, sameRunLabel = false} = {}) {
  // Coordinator tools, readiness and episode retirement run normally. The
  // screenshot, worker, native and role receipts below come from this fixture.
  const directory = await mkdtemp(join(tmpdir(), 'scapi-defeat-recovery-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const saveDir = join(directory, 'saves');
  await mkdir(join(saveDir, save.profile_name), {recursive: true});
  if (withSave) await writeFile(join(saveDir, save.profile_name, `${save.save_name}.sng`), 'fixture');

  const trace = [], rows = [], responses = new Map();
  const deliveries = {interaction: [], tactics: [], operator: []};
  let imageNumber = 0, callNumber = 0;
  const cu = {
    generation: 0, episodeId: null, state: 'released', admission: false, lastImageReceipt: null,
    async enable({episodeId, reason, phase}) {
      trace.push(['cu_enable', reason]);
      Object.assign(this, {episodeId, phase, generation: this.generation + 1, state: 'ready', admission: true, lastImageReceipt: null});
      return this.status();
    },
    async release({reason}) {
      trace.push(['cu_release', reason]);
      Object.assign(this, {state: 'released', admission: false});
      return this.status();
    },
    async close() { return this.release({reason: 'stop'}); },
    async status() {
      const {generation, episodeId, phase, state, admission, lastImageReceipt} = this;
      const pending = this.pendingStatus;
      this.pendingStatus = null;
      if (pending) await pending;
      return structuredClone({generation, episodeId, phase, state, admission, lastImageReceipt});
    },
  };
  const previousRun = sameRunLabel ? newRun : oldRun;
  const loadedHealth = health(newRun, false);
  const defeatedHealth = health(previousRun, true);
  defeatedHealth.session.epoch = 1;
  function pipe(state) {
    return {
      async endInput() {
        return {code: 0, signal: null, native_cleanup_status: 'cleaned',
          native_cleanup_verified: true, native_cleanup: {fully_withdrawn: true}};
      },
      async sessionControl({phase, run_ref, generation}) {
        trace.push([phase, run_ref]);
        assert.equal(run_ref, state.run_ref);
        if (phase === 'observe') return {...state, visible_phase: {available: false, reason: 'native_visible_phase_unavailable'}};
        if (state.menu_state && ['hold', 'health', 'release'].includes(phase)) {
          const released = phase === 'release';
          if (released) {
            assert.equal(cu.admission, false);
            assert.equal(state.control === 'player' || state.handoff_pause_owned, true);
            setScene(state, 'playing');
          }
          return structuredClone({generation, handoff_held: !released, gameplay_allowed: released,
            compaction_blocked: false, role_protection_blocked: false, ...state,
            status: released ? 'released' : phase === 'hold' ? 'held' : 'healthy'});
        }
        if (phase === 'health') return structuredClone(state);
        if (phase === 'freeze') return {actions_frozen: true, in_flight: 0};
        if (phase === 'release') {
          assert.equal(cu.admission, false);
          return {status: 'released', gameplay_allowed: true};
        }
        if (phase === 'end') return {status: 'ended'};
        return {status: 'held', gameplay_allowed: false};
      },
    };
  }
  const oldPipe = pipe(defeatedHealth);
  const oldPreparation = {runRoot: join(directory, 'old-run')};
  const nextCleanup = join(directory, 'cleanup.json');
  const client = new ThreeRoleClient({
    rpc: {respond(id, {contentItems}) { responses.get(id)(JSON.parse(contentItems[0].text)); }},
    store: {async append(type, data) { rows.push({type, data}); }},
    computerUse: {backend: 'native', lifecycle: cu}, saveDir, saveContextDir: join(directory, 'contexts'),
    createGamePreparation(options) {
      assert.equal(options.nextFrom, trace.filter(([phase]) => phase === 'worker_exit').length === 1
        ? oldPreparation.runRoot : join(directory, 'new-run'));
      assert.equal(options.nextCleanup, nextCleanup);
      trace.push(['prepare', newRun]);
      return {
        runRoot: join(directory, 'new-run'),
        async stop({nativeExit}) { return nativeExit; },
        async start() { return {config: 'fixture-config', episode: 'fixture-episode', python: 'fixture-python'}; },
      };
    },
  });
  client.runtimeRoot = directory;
  client.operatorRpc = {emit(_event, {id, params}) {
    trace.push(['action', client.runRef, params.arguments.op]);
    client.respondTool(id, toolResult({status: 'fixture_action_forwarded', run_ref: client.runRef}));
  }};
  client.captureLastEndedContext = () => ({status: 'skipped', reason: 'fixture_without_save_context'});
  const deliver = role => async (input, {guard} = {}) => {
    if (guard && !guard()) return {status: 'superseded'};
    deliveries[role].push(...structuredClone(typeof input === 'string' ? JSON.parse(input) : input));
    return {status: 'accepted', turnId: `${role}-${deliveries[role].length}`};
  };
  client.roles = Object.fromEntries(Object.keys(deliveries).map(role => [role, {
    threadId: role, phase: 'active', deliver: deliver(role), async close() {},
  }]));
  client.operator = {
    transport: oldPipe, transportReady: Promise.resolve(), deliver: deliver('operator'),
    async suspendNativeControl() { this.nativeControlSuspended = true; },
    async resumeNativeControl() { this.nativeControlSuspended = false; },
    async retireGameHost({transport}) {
      assert.equal(transport, trace.some(([phase]) => phase === 'connect') ? this.transport : oldPipe);
      trace.push(['worker_exit', previousRun]);
      this.transport = this.transportReady = null;
    },
    async connect() {
      trace.push(['connect', newRun]);
      this.transport = pipe(loadedHealth);
      client.currentGameEvidence = {transport: this.transport, preparation: client.nativeGamePreparation,
        runRef: newRun, episodeId: client.session.episodeId,
        evidence: {completion: Promise.resolve({nextCleanup, proof: {worker_exit: {worker_exit_observed: true}}})}};
      this.transportReady = Promise.resolve();
      client.runRef = newRun;
    },
    async close() {},
  };
  client.nativeGamePreparation = oldPreparation;
  client.currentGameEvidence = {runRef: previousRun, transport: oldPipe, preparation: oldPreparation,
    evidence: {completion: Promise.resolve({nextCleanup, proof: {worker_exit: {worker_exit_observed: true}}})}};
  client.createSessionSupervisor();
  client.startPhaseObservation = () => {};
  const session = client.session;
  Object.assign(session, {phase: 'playing', actionsAllowed: true, runRef: previousRun, health: structuredClone(defeatedHealth)});
  client.runRef = previousRun;
  client.gameConfigurationReady = true;
  if (currentMissionSave) {
    // Seed the already-playing fixture with the Host's verified-save record.
    const [file] = scanSaveFiles(saveDir);
    assert.ok(file);
    client.rememberMissionSave(file);
  }

  function tool(role, name, args) {
    const id = ++callNumber;
    return new Promise(resolve => {
      responses.set(id, resolve);
      client.handleTool(role, {id, params: {threadId: role, tool: name, arguments: args}});
    }).finally(() => responses.delete(id));
  }
  async function photograph(request = {}) {
    cu.lastImageReceipt = {id: `fixture-image-${++imageNumber}`, generation: cu.generation, has_image: true};
    const result = await tool('interaction', 'scapi_session_observation', {event: 'current_observation', ...request});
    assert.equal(result.status, 'observed', JSON.stringify(result));
    return {observation_id: result.observation.id, cu_generation: result.observation.generation};
  }
  async function observe(event, args = {}) {
    return tool('interaction', 'scapi_session_observation', {event, ...await photograph(), ...args});
  }
  function instruction(authorization) {
    const result = deliveries.interaction.findLast(row => row.authorization === authorization);
    assert.ok(result, `missing ${authorization}: ${JSON.stringify(deliveries.interaction)}`);
    return result;
  }
  async function beginProbe() {
    await client.observeSessionPhase();
    assert.equal(session.phase, 'awaiting_outcome');
    return instruction('current_outcome_observation').outcome_request_id;
  }
  async function outcome(outcomeValue, outcomeRequestId, extra = {}) {
    return observe('outcome_observed', {outcome: outcomeValue, outcome_request_id: outcomeRequestId, ...extra});
  }
  async function defeat() {
    const result = await outcome('defeat', await beginProbe(), {scene: 'defeat_dialog'});
    expectAccepted(result);
    return instruction('defeat_recovery_acknowledge');
  }
  function decision() {
    const request = deliveries.tactics.findLast(row => row.type === 'defeat_recovery_request');
    assert.ok(request, `missing Tactics decision: ${JSON.stringify(deliveries.tactics)}`);
    return request;
  }
  function readyArgs(run = session.challenge?.run) {
    const challenge = session.challenge;
    assert.ok(challenge, `missing readiness challenge in ${session.phase}`);
    return {challenge_id: challenge.id, generation: challenge.generation, run_ref: run, ready: true};
  }
  function assertFrozen() {
    assert.equal(session.actionsAllowed, false);
    assert.equal(trace.some(([phase]) => phase === 'release'), false);
  }
  const action = () => tool('operator', 'scapi_action', {op: 'camera', args: {x: 123, y: 456}});
  return {client, session, cu, trace, rows, deliveries, defeatedHealth, tool, photograph, observe, instruction, beginProbe,
    outcome, defeat, decision, readyArgs, assertFrozen, action};
}

const expectAccepted = result => assert.ok(!['rejected', 'unavailable', 'failed', 'protected'].includes(result.status), JSON.stringify(result));

async function recoveryScene(h, executionId, scene, extra = {}) {
  return h.observe('defeat_recovery_observed', {execution_id: executionId, scene, input_confirmed: true, ...extra});
}

async function reachRestartTips(h, acknowledge) {
  const executionId = acknowledge.execution_id;
  assert.match(acknowledge.instruction, /OK/u);
  const score = {event: 'defeat_recovery_observed', execution_id: executionId, scene: 'defeat_score', ...await h.photograph()};
  assert.equal((await h.tool('interaction', 'scapi_session_observation', score)).status, 'rejected');
  expectAccepted(await h.tool('interaction', 'scapi_session_observation', {...score, input_confirmed: true}));
  const restart = h.instruction('defeat_recovery_restart');
  assert.equal(restart.execution_id, executionId);
  assert.match(restart.instruction, /只点.*OK一次/u);
  assert.equal((await h.tool('interaction', 'scapi_session_observation', {...score, scene: 'restart_tips', input_confirmed: true})).status,
    'rejected', 'the before-click score screenshot cannot confirm the next scene');
  expectAccepted(await recoveryScene(h, executionId, 'restart_tips'));
  h.assertFrozen();
  return executionId;
}

async function assertOperatorGate(h) {
  const challenge = h.session.challenge;
  assert.ok(challenge);
  assert.deepEqual(challenge.requiredRoles, ['operator']);
  assert.equal(challenge.run, newRun);
  assert.equal((await h.tool('operator', 'scapi_session_ready', h.readyArgs(oldRun))).status, 'rejected');
  assert.equal((await h.action()).reason, 'session_gameplay_not_released');
  h.assertFrozen();
  expectAccepted(await h.tool('operator', 'scapi_session_ready', h.readyArgs()));
}

async function authorizeExistingTacticalLoad(h, structured = false) {
  const request = await h.tool('tactics', 'scapi_send', {
    to: 'interaction', kind: 'intent',
    ...(structured ? {text: 'Load the selected tactical save.', checkpoint: {action: 'load', ...save}} :
      {text: `tactical_checkpoint action=load save_name=${save.save_name} profile_name=${save.profile_name}`}),
  });
  assert.equal(request.status, 'queued', JSON.stringify(request));
  await nextTurn();
  const navigation = h.instruction('load_save_navigation');
  assert.deepEqual(h.trace.filter(([phase]) => phase === 'worker_exit'), [['worker_exit', oldRun]]);
  const load = await h.tool('interaction', 'scapi_tactical_checkpoint', {action: 'load', request_message_id: request.message_id, ...save});
  assert.equal(load.status, 'control_authorized', JSON.stringify(load));
  assert.equal(navigation.execution_id, load.execution_id);
  assert.equal(h.deliveries.interaction.filter(row => row.authorization === 'load_save_navigation').length, 1);
  return load;
}

test('explicit restart after defeat rebinds the restarted game with current Operator readiness', async t => {
  const h = await fixture(t);
  const oldEpisode = h.session.episodeId;
  const acknowledge = await h.defeat();
  assert.notEqual(h.session.episodeId, oldEpisode);
  assert.deepEqual(h.trace.filter(([phase]) => ['end', 'worker_exit'].includes(phase)), [['end', oldRun], ['worker_exit', oldRun]]);
  const request = h.decision();
  assert.deepEqual(request.save_files, []);
  assert.equal((await h.tool('interaction', 'scapi_defeat_recovery', {recovery_id: request.recovery_id, decision: 'restart'})).status, 'rejected');
  expectAccepted(await h.tool('tactics', 'scapi_defeat_recovery', {recovery_id: request.recovery_id, decision: 'restart'}));
  const id = await reachRestartTips(h, acknowledge);
  assert.equal(h.deliveries.interaction.some(row => row.authorization === 'defeat_recovery_load_save'), false);
  await assertOperatorGate(h);
  h.instruction('tips_close_after_roles_ready');
  h.assertFrozen();
  expectAccepted(await h.observe('tips_dismissed', {execution_id: id, input_confirmed: true}));
  assert.equal(h.session.phase, 'playing');
  assert.equal(h.session.actionsAllowed, true);
  assert.deepEqual(await h.action(), {status: 'fixture_action_forwarded', run_ref: newRun});
  assert.deepEqual(h.trace.filter(([phase]) => ['connect', 'release'].includes(phase)), [['connect', newRun], ['release', newRun]]);
});

for (const timing of ['earlier structured request', 'earlier authorized legacy request', 'later tactical decision']) {
  test(`defeat recovery honors the ${timing} and loads the save after both OKs and intervening Tips`, async t => {
    const later = timing === 'later tactical decision';
    const h = await fixture(t, {withSave: true, currentMissionSave: later});
    let acknowledge;
    if (!later) {
      const load = await authorizeExistingTacticalLoad(h, timing === 'earlier structured request');
      assert.equal(h.session.runRef, null);
      assert.deepEqual(h.trace.filter(([phase]) => phase === 'worker_exit'), [['worker_exit', oldRun]]);
      expectAccepted(await h.observe('outcome_observed', {outcome: 'defeat', scene: 'defeat_dialog', execution_id: load.execution_id}));
      acknowledge = h.instruction('defeat_recovery_acknowledge');
      assert.notEqual(acknowledge.execution_id, load.execution_id);
      assert.equal((await h.observe('game_loaded', {execution_id: load.execution_id, scene: 'gameplay'})).status, 'rejected');
    } else {
      acknowledge = await h.defeat();
    }
    const id = await reachRestartTips(h, acknowledge);
    assert.equal(h.session.challenge, null);
    assert.equal(h.trace.some(([phase]) => phase === 'connect'), false);
    assert.equal((await h.observe('game_loaded', {execution_id: id, scene: 'tips', input_confirmed: true})).status, 'rejected');
    assert.equal(h.rows.some(({data}) => data.event === 'defeat_recovery_save_loaded'), false);
    h.assertFrozen();

    if (later) {
      const request = h.decision();
      assert.deepEqual(request.save_files.map(({save_name, profile_name}) => ({save_name, profile_name})), [save]);
      assert.equal((await h.tool('tactics', 'scapi_defeat_recovery', {
        recovery_id: request.recovery_id, decision: 'load', ...save, save_name: 'missing',
      })).status, 'rejected');
      expectAccepted(await h.tool('tactics', 'scapi_defeat_recovery', {recovery_id: request.recovery_id, decision: 'load', ...save}));
      assert.equal((await h.tool('tactics', 'scapi_defeat_recovery', {recovery_id: request.recovery_id, decision: 'restart'})).status, 'rejected');
    } else {
      assert.equal(h.deliveries.tactics.some(row => row.type === 'defeat_recovery_request'), false);
    }

    assert.equal(h.instruction('defeat_recovery_close_interim_tips').execution_id, id);
    assert.equal(h.deliveries.interaction.some(row => row.authorization === 'defeat_recovery_load_save'), false);
    expectAccepted(await recoveryScene(h, id, 'restart_gameplay'));
    const navigation = h.instruction('defeat_recovery_load_save');
    assert.equal(navigation.execution_id, id);
    assert.match(navigation.instruction, /Game Menu\s*→\s*Load Game/u);
    assert.deepEqual({save_name: navigation.save_name, profile_name: navigation.profile_name}, save);
    assert.equal((await h.observe('game_loaded', {execution_id: id, scene: 'gameplay', input_confirmed: true})).status, 'rejected');
    assert.equal((await recoveryScene(h, id, 'save_selected', {save_name: 'wrong-save'})).status, 'rejected');
    assert.equal((await recoveryScene(h, id, 'save_selected', {...save, profile_name: 'wrong-profile'})).status, 'rejected');
    expectAccepted(await recoveryScene(h, id, 'save_selected', save));
    assert.equal(h.instruction('defeat_recovery_confirm_load').execution_id, id);
    if (later) expectAccepted(await recoveryScene(h, id, 'load_confirmation'));
    h.assertFrozen();
    h.client.roles.tactics.phase = 'compacting';
    expectAccepted(await h.observe('game_loaded', {execution_id: id, scene: 'gameplay', input_confirmed: true}));
    assert.equal(h.rows.filter(({data}) => data.event === 'defeat_recovery_save_loaded').length, 1);
    await assertOperatorGate(h);
    assert.equal(h.session.phase, 'playing');
    assert.equal(h.session.actionsAllowed, true);
    assert.deepEqual(await h.action(), {status: 'fixture_action_forwarded', run_ref: newRun});
    assert.deepEqual(h.trace.filter(([phase]) => ['end', 'connect', 'release'].includes(phase)), [['end', oldRun], ['connect', newRun], ['release', newRun]]);
  });
}

test('Stop after Defeat rejects delayed screen evidence and tactical decision', async t => {
  const h = await fixture(t);
  const acknowledge = await h.defeat(), request = h.decision();
  const report = {execution_id: acknowledge.execution_id, event: 'defeat_recovery_observed',
    scene: 'defeat_score', input_confirmed: true, ...await h.photograph()};
  let resumeStatus;
  h.cu.pendingStatus = new Promise(resolve => { resumeStatus = resolve; });
  const inFlight = h.tool('interaction', 'scapi_session_observation', report);
  assert.equal(h.cu.pendingStatus, null, 'the recovery report has entered the CU status wait');
  const stop = h.client.stop();
  resumeStatus();
  assert.equal((await inFlight).status, 'rejected');
  assert.equal((await h.tool('tactics', 'scapi_defeat_recovery', {recovery_id: request.recovery_id, decision: 'restart'})).status, 'rejected');
  await stop;
  assert.equal(h.session.phase, 'stopped');
  assert.equal(h.cu.admission, false);
  assert.equal(h.deliveries.interaction.some(row => row.authorization === 'defeat_recovery_restart'), false);
  h.assertFrozen();
});

for (const readOnly of [true, false]) {
  test(`defeat seen during ${readOnly ? 'a player screen check' : 'player-owned CU'} preserves the authorized control`, async t => {
    const h = await fixture(t);
    const sourceText = readOnly ? '请查看当前画面。' : '请打开游戏菜单并保持暂停。';
    assert.equal((await h.client.send({text: sourceText})).status, 'accepted');
    const message = h.deliveries.interaction.findLast(row => row.type === 'player_message');
    assert.ok(message);
    let binding, photo;
    if (readOnly) {
      binding = {observation_request_id: message.session_observation_request.observation_request_id};
      const authorization = await h.tool('interaction', 'scapi_session_observation', {
        event: 'request_observation', source_text: sourceText, ...binding,
      });
      assert.equal(authorization.status, 'observation_authorized', JSON.stringify(authorization));
      photo = await h.photograph(binding);
    } else {
      const authorization = await h.tool('interaction', 'scapi_player_command', {
        command_request_id: message.player_command_request.command_request_id, source_text: sourceText,
        decision: 'execute', control: 'computer_use', executor: 'interaction', task_text: sourceText,
      });
      assert.equal(authorization.status, 'control_authorized', JSON.stringify(authorization));
      binding = {execution_id: authorization.execution_id};
      photo = await h.photograph();
    }
    const episode = h.session.episodeId;
    const playerControl = structuredClone(h.session.playerControl);
    const result = await h.tool('interaction', 'scapi_session_observation', {
      event: 'outcome_observed', outcome: 'defeat', scene: 'defeat_dialog', ...binding, ...photo,
    });
    assert.equal(result.status, 'outcome_observed', JSON.stringify(result));
    assert.equal(result.outcome, 'defeat');
    assert.equal(result.api_handoff_required, false);
    assert.equal(h.session.phase, 'player_control');
    assert.equal(h.session.episodeId, episode);
    assert.equal(h.session.runRef, oldRun);
    assert.deepEqual(h.session.playerControl, playerControl);
    assert.equal(h.cu.generation, photo.cu_generation);
    assert.equal(h.cu.admission, true);
    assert.equal(h.trace.some(([phase]) => phase === 'end' || phase === 'worker_exit'), false);
    assert.equal(h.deliveries.interaction.some(row => row.authorization?.startsWith('defeat_recovery')), false);
    assert.equal(h.deliveries.tactics.some(row => row.type === 'defeat_recovery_request'), false);
    h.assertFrozen();
  });
}

test('automatic outcome can correct a malformed defeat scene with the same current screenshot', async t => {
  const h = await fixture(t);
  const probe = await h.beginProbe();
  const report = {event: 'outcome_observed', outcome: 'defeat', outcome_request_id: probe, ...await h.photograph()};
  const invalid = await h.tool('interaction', 'scapi_session_observation', {...report, scene: 'gameplay'});
  assert.equal(invalid.reason, 'actual_defeat_scene_required', JSON.stringify(invalid));
  assert.equal(invalid.status, 'rejected');
  assert.equal(h.session.phase, 'awaiting_outcome');
  assert.equal(h.trace.some(([phase]) => phase === 'end'), false);
  expectAccepted(await h.tool('interaction', 'scapi_session_observation', {...report, scene: 'defeat_dialog'}));
  h.instruction('defeat_recovery_acknowledge');
  assert.deepEqual(h.trace.filter(([phase]) => ['end', 'worker_exit'].includes(phase)), [['end', oldRun], ['worker_exit', oldRun]]);
  h.assertFrozen();
});

test('visual victory still waits for the player without defeat recovery or episode retirement', async t => {
  const h = await fixture(t);
  const result = await h.outcome('victory', await h.beginProbe());
  assert.equal(result.status, 'waiting_for_player', JSON.stringify(result));
  assert.equal(h.session.phase, 'victory_wait');
  assert.equal(h.cu.admission, false);
  h.assertFrozen();
  assert.equal(h.trace.some(([phase]) => phase === 'end'), false);
  assert.equal(h.deliveries.tactics.some(row => row.type === 'defeat_recovery_request'), false);
});

function setScene(state, scene) {
  const menu_open = scene === 'host' || scene === 'player';
  const paused = scene !== 'playing';
  const control = scene === 'script' ? 'script' : paused ? 'paused' : 'player';
  Object.assign(state, {paused, menu_open, control, handoff_pause_owned: scene === 'host',
    handoff_pause_sampled: scene === 'host', menu_state: {status: 'observed', active: true, paused, menu_open, control},
    visible_phase: {available: false, phase: 'unknown', fresh: false, reason: 'native_observer_unavailable'}});
}

async function cutscene(t, scene = 'host', outcome = 'non_victory') {
  const h = await fixture(t);
  setScene(h.defeatedHealth, 'script');
  const id = await h.beginProbe();
  setScene(h.defeatedHealth, scene);
  const result = outcome === 'failed' ? await h.tool('interaction', 'scapi_session_observation',
    {event: 'outcome_failed', outcome_request_id: id, failure_reason: 'image_unavailable'}) : await h.outcome(outcome, id);
  assert.equal(result.status, 'waiting_for_player_resume', JSON.stringify(result));
  h.assertFrozen();
  return h;
}

for (const scene of ['host', 'playing']) {
  test(`cutscene / ${scene}: two fresh role declarations before the first same-run camera receipt`, async t => {
    const h = await cutscene(t, scene);
    h.defeatedHealth.information_pending = true;
    await h.client.observeSessionPhase();
    assert.equal(h.session.phase, 'outcome_pause_wait');
    h.defeatedHealth.information_pending = false;
    await h.client.observeSessionPhase();
    assert.deepEqual(h.session.challenge?.requiredRoles, ['tactics', 'operator']);
    const current = h.readyArgs();
    for (const role of ['tactics', 'operator']) {
      const request = h.deliveries[role].findLast(input => input.type === 'session_readiness_request');
      assert.equal(request.challenge_id, current.challenge_id);
      assert.doesNotMatch(request.instruction, /开局|startup Tips/);
    }
    const [first, second] = scene === 'host' ? ['operator', 'tactics'] : ['tactics', 'operator'];
    expectAccepted(await h.tool(first, 'scapi_session_ready', current));
    for (const stale of [{generation: 'old'}, {challenge_id: 'old'}, {run_ref: 'old'}]) {
      assert.equal((await h.tool(second, 'scapi_session_ready', {...current, ...stale})).status, 'rejected');
    }
    await h.action();
    h.assertFrozen();
    assert.equal(h.trace.some(([phase]) => phase === 'action'), false);
    expectAccepted(await h.tool(second, 'scapi_session_ready', current));
    assert.equal(h.session.phase, 'playing');
    assert.deepEqual(await h.action(), {status: 'fixture_action_forwarded', run_ref: oldRun});
    assert.deepEqual(h.trace.filter(([phase]) => ['release', 'action', 'end'].includes(phase)),
      [['release', oldRun], ['action', oldRun, 'camera']]);
  });
}

test('cutscene lock and player menu never trigger automatic close, Tactics preparation retains both roles', async t => {
  const h = await cutscene(t, 'script');
  for (const scene of ['script', 'player']) {
    setScene(h.defeatedHealth, scene);
    await h.client.observeSessionPhase();
    assert.equal(h.session.phase, 'outcome_pause_wait');
    h.assertFrozen();
  }
  h.client.roles.tactics.phase = 'compacting';
  setScene(h.defeatedHealth, 'playing');
  await h.client.observeSessionPhase();
  assert.equal(h.session.phase, 'role_preparation_wait');
  h.client.roles.tactics.phase = 'active';
  await h.session.rolePrepared();
  assert.deepEqual(h.session.challenge?.requiredRoles, ['tactics', 'operator']);
  h.assertFrozen();
});

for (const outcome of ['failed', 'unknown']) {
  test(`cutscene ${outcome} observation cannot start an automatic handoff`, async t => {
    const h = await cutscene(t, 'playing', outcome);
    await h.client.observeSessionPhase();
    assert.equal(h.session.phase, 'outcome_pause_wait');
    h.assertFrozen();
  });
}

test('cutscene late readiness after Stop or a replacement capture cannot release a menu', async t => {
  for (const change of ['stop', 'epoch', 'capture', 'generation', 'player', 'script']) {
    const h = await cutscene(t);
    await h.client.observeSessionPhase();
    const current = h.readyArgs();
    expectAccepted(await h.tool('operator', 'scapi_session_ready', current));
    if (change === 'stop') h.session.stop();
    if (change === 'epoch') h.defeatedHealth.session.epoch++;
    if (change === 'capture') h.defeatedHealth.capture_generation++;
    if (change === 'generation') h.defeatedHealth.generation = 'old';
    if (change === 'player' || change === 'script') setScene(h.defeatedHealth, change);
    await h.tool('tactics', 'scapi_session_ready', current);
    h.assertFrozen();
  }
});

test('cutscene rejects stale native evidence and rechecks an unowned menu without reusing readiness', async t => {
  const h = await cutscene(t);
  for (const visible_phase of [
    {available: false, fresh: false, phase: 'unknown', reason: 'stale_observation'},
    {available: true, fresh: false, phase: 'victory_visible', sequence: 10},
  ]) {
    h.defeatedHealth.visible_phase = visible_phase;
    await h.client.observeSessionPhase();
    assert.equal(h.session.phase, 'outcome_pause_wait');
    h.assertFrozen();
  }
  setScene(h.defeatedHealth, 'host');
  h.defeatedHealth.handoff_pause_sampled = false; // prewarm is optional
  await h.client.observeSessionPhase();
  const old = h.readyArgs();
  expectAccepted(await h.tool('operator', 'scapi_session_ready', old));
  setScene(h.defeatedHealth, 'player');
  await h.tool('tactics', 'scapi_session_ready', old);
  assert.equal(h.session.phase, 'outcome_pause_wait');
  h.assertFrozen();
  setScene(h.defeatedHealth, 'playing');
  await h.client.observeSessionPhase();
  const current = h.readyArgs();
  assert.notEqual(current.challenge_id, old.challenge_id);
  assert.equal((await h.tool('operator', 'scapi_session_ready', old)).status, 'rejected');
  expectAccepted(await h.tool('tactics', 'scapi_session_ready', current));
  h.assertFrozen();
  expectAccepted(await h.tool('operator', 'scapi_session_ready', current));
  assert.equal(h.session.phase, 'playing');
});

test('cutscene Tactics delivery acknowledgement cannot release an interrupted challenge', async t => {
  for (const stop of [false, true]) {
    const h = await cutscene(t);
    let accept;
    const delivery = new Promise(resolve => { accept = resolve; });
    const tactics = h.client.roles.tactics;
    const deliver = tactics.deliver;
    tactics.deliver = async (...args) => { await delivery; return deliver(...args); };
    await h.client.observeSessionPhase();
    const current = h.readyArgs();
    for (const role of ['operator', 'tactics']) expectAccepted(await h.tool(role, 'scapi_session_ready', current));
    h.assertFrozen();
    if (stop) h.session.stop();
    accept();
    await nextTurn();
    if (stop) h.assertFrozen();
    else {
      assert.equal(h.session.phase, 'playing');
      assert.deepEqual(await h.action(), {status: 'fixture_action_forwarded', run_ref: oldRun});
    }
  }
});

test('cutscene yields to a fresh victory, or to the normal defeat review if the script ends in defeat', async t => {
  const victory = await cutscene(t);
  await victory.client.observeSessionPhase();
  const current = victory.readyArgs();
  expectAccepted(await victory.tool('operator', 'scapi_session_ready', current));
  victory.defeatedHealth.visible_phase = {available: true, fresh: true, phase: 'victory_visible', sequence: 2};
  await victory.tool('tactics', 'scapi_session_ready', current);
  assert.equal(victory.session.phase, 'victory_wait');
  victory.assertFrozen();

  const defeat = await cutscene(t, 'script');
  defeat.session.outcomeReprobeIntervalMs = 0;
  defeat.defeatedHealth.visible_phase = {available: true, fresh: true, phase: 'defeat_visible', sequence: 3};
  const next = await defeat.beginProbe();
  expectAccepted(await defeat.outcome('defeat', next, {scene: 'defeat_dialog'}));
  defeat.instruction('defeat_recovery_acknowledge');
  defeat.assertFrozen();
});

test('cutscene rechecks identity at binding and requires a matching native release receipt', async t => {
  for (const change of ['binding', 'release']) {
    const h = await cutscene(t);
    const pipe = h.client.operator.transport;
    const control = pipe.sessionControl.bind(pipe);
    let reads = 0;
    pipe.sessionControl = async args => {
      const state = await control(args);
      if (change === 'binding' && args.phase === 'health' && ++reads === 2) state.session.epoch++;
      if (change === 'release' && args.phase === 'release') state.generation = 'retired';
      return state;
    };
    await h.client.observeSessionPhase();
    if (change === 'release') {
      const current = h.readyArgs();
      for (const role of ['tactics', 'operator']) await h.tool(role, 'scapi_session_ready', current);
    } else h.assertFrozen();
    assert.equal(h.session.phase, 'fault');
    await h.action();
    assert.equal(h.trace.some(([phase]) => phase === 'action'), false);
  }
});

test('ordinary non-victory pause still waits for resume and restores Operator control in the same run', async t => {
  const h = await fixture(t);
  const result = await h.outcome('non_victory', await h.beginProbe());
  assert.equal(result.status, 'waiting_for_player_resume', JSON.stringify(result));
  h.defeatedHealth.menu_open = true;
  await h.client.observeSessionPhase();
  assert.equal(h.session.phase, 'outcome_pause_wait');
  assert.equal(h.cu.admission, false);
  h.assertFrozen();
  h.client.roles.tactics.phase = 'compacting';
  Object.assign(h.defeatedHealth, {paused: false, menu_open: false});
  await h.client.observeSessionPhase();
  assert.deepEqual(h.session.challenge?.requiredRoles, ['operator']);
  expectAccepted(await h.tool('operator', 'scapi_session_ready', h.readyArgs()));
  assert.equal(h.session.phase, 'playing');
  assert.deepEqual(await h.action(), {status: 'fixture_action_forwarded', run_ref: oldRun});
  assert.equal(h.trace.some(([phase]) => phase === 'end'), false);
  assert.equal(h.deliveries.tactics.some(row => row.type === 'defeat_recovery_request'), false);
});

test('ordinary tactical load keeps the existing menu navigation and handoff', async t => {
  const h = await fixture(t, {withSave: true});
  const load = await authorizeExistingTacticalLoad(h);
  expectAccepted(await h.observe('game_loaded', {execution_id: load.execution_id, scene: 'gameplay'}));
  await assertOperatorGate(h);
  assert.equal(h.session.phase, 'playing');
  assert.deepEqual(await h.action(), {status: 'fixture_action_forwarded', run_ref: newRun});
  assert.deepEqual(h.trace.filter(([phase]) => ['end', 'connect', 'release'].includes(phase)), [['end', oldRun], ['connect', newRun], ['release', newRun]]);
  assert.equal(h.deliveries.tactics.some(row => row.type === 'defeat_recovery_request'), false);
});

// Model a worker replacement where both connections use the same public label.
// The episode, epoch, original delivered challenge and worker still have to match.
const relayFixture = (t, options = {}) => fixture(t, {...options, sameRunLabel: true});
const message = {text: '请问操作组保留这些单位的原因。只问原因。'};
const asked = {executor: 'operator', task_text: '请解释保留单位的原因，无需行动。'};
async function send(h, text=message.text, executor=asked.executor){
  assert.equal((await h.client.send({text})).status,'accepted');
  const input=h.deliveries.interaction.findLast(row=>row.type==='player_message');
  return {command_request_id:input.player_command_request.command_request_id,source_text:text,
    decision:'execute',control:'none',executor,task_text:asked.task_text};
}
const submit=(h,args)=>h.tool('interaction','scapi_player_command',args);
function credentials(h){
  const requests=h.deliveries.operator.filter(m=>m.type==='session_readiness_request');
  assert.equal(requests.length,1);
  const {challenge_id,generation,run_ref}=requests[0];
  assert.equal(run_ref,newRun);
  return {challenge_id,generation,run_ref,ready:true};
}
async function verifyPlay(h,ready,tipId){
  const accept=args=>h.tool('operator','scapi_session_ready',args);
  for(const args of [{...ready,generation:'previous'},{...ready,challenge_id:'previous'},{...ready,run_ref:'wrong'}])
    assert.equal((await accept(args)).status,'rejected');
  assert.equal((await h.tool('tactics','scapi_session_ready',ready)).status,'rejected');
  assert.equal((await h.action()).reason,'session_gameplay_not_released');
  h.assertFrozen();
  const reply=await accept(ready);
  assert.equal(reply.status,'ready',JSON.stringify(reply));
  if(tipId){
    h.instruction('tips_close_after_roles_ready');h.assertFrozen();
    expectAccepted(await h.observe('tips_dismissed',{execution_id:tipId,input_confirmed:true}));
  }
  assert.equal(h.session.phase,'playing');
  assert.equal(h.session.actionsAllowed,true);
  assert.deepEqual(await h.action(),{status:'fixture_action_forwarded',run_ref:newRun});
  assert.equal((await accept(ready)).status,'rejected');
  assert.deepEqual(h.trace.filter(([op])=>['worker_exit','connect','release'].includes(op)).map(([op])=>op),['worker_exit','connect','release']);
}
async function loaded(t,whileBinding=false){
  const h=await relayFixture(t,{withSave:true,currentMissionSave:true});
  const old=h.session.episodeId, ack=await h.defeat();
  expectAccepted(await h.tool('tactics','scapi_defeat_recovery',{recovery_id:h.decision().recovery_id,decision:'load',...save}));
  const id=await reachRestartTips(h,ack);
  expectAccepted(await recoveryScene(h,id,'restart_gameplay'));
  expectAccepted(await recoveryScene(h,id,'save_selected',save));
  const connect=h.client.operator.connect.bind(h.client.operator);
  let args;
  h.client.operator.connect=async(...a)=>{
    assert.equal(h.session.phase,'binding');
    args=await send(h);
    if(whileBinding)assert.equal((await submit(h,args)).status,'player_command_dispatched');
    await connect(...a);
  };
  const receipt=await h.observe('game_loaded',{execution_id:id,scene:'gameplay',input_confirmed:true,...save});
  expectAccepted(receipt);
  assert.notEqual(h.session.episodeId,old);
  assert.equal(h.session.phase,'handoff_ready');
  assert.ok(args);
  return {h,args,ready:credentials(h),id};
}
test('question received during binding and delivered at handoff preserves original readiness and first action',async t=>{
  const {h,args,ready,id}=await loaded(t);
  const goal=h.client.goalVersion,rev=h.session.playerExecutionRevision;
  const sent=await submit(h,args);
  assert.equal(sent.status,'player_command_dispatched');
  assert.equal(h.client.goalVersion,goal);assert.equal(h.session.currentExecution().id,id);assert.equal(h.session.currentDefeatRecovery().execution.id,id);assert.notEqual(sent.execution_id,id);
  const tasks=h.deliveries.operator.filter(m=>m.type==='player_command');
  assert.equal(tasks.length,1);assert.equal(tasks[0].task_text,asked.task_text);
  assert.equal(tasks[0].control,'none');
  assert.ok(!JSON.stringify(tasks).includes(message.text));
  assert.ok(!h.deliveries.tactics.some(m=>m.type==='player_command'||m.type==='player_command_update'));
  assert.equal((await submit(h,args)).status,'rejected');
  assert.equal((await submit(h,{...args,control:'api',execution_id:sent.execution_id})).status,'rejected');
  await verifyPlay(h,ready);
  assert.equal(h.session.playerExecutionRevision,rev);
});
test('directed question delivered inside binding preserves load, before identity exists',async t=>{
  const {h,ready}=await loaded(t,true);
  await verifyPlay(h,ready);
});
test('restart from scratch, Tactics question during Tips, no plan, no release until dismissal',async t=>{
  const h=await fixture(t),ack=await h.defeat();
  expectAccepted(await h.tool('tactics','scapi_defeat_recovery',{recovery_id:h.decision().recovery_id,decision:'restart'}));
  const id=await reachRestartTips(h,ack), ready=credentials(h);
  const args=await send(h,'只向战术组提问','tactics');
  const reply=await submit(h,{...args,goal_effect:'preserve',lifecycle_action:'none'});
  assert.equal(reply.status,'player_command_dispatched');
  assert.doesNotMatch(reply.command.instruction,/制定\/调整计划|转交operator执行/);
  assert.equal(h.deliveries.tactics.filter(row=>row.type==='player_command').length,1);
  await verifyPlay(h,ready,id);
});
test('Stop while Operator relay pending blocks late receipt and readiness',async t=>{
  const {h,args,ready}=await loaded(t);
  const pending=Promise.withResolvers(),entered=Promise.withResolvers();
  const deliver=h.session.deliver.bind(h.session);
  h.session.deliver=async(role,m,opts)=>{
    if(m[0].type==='player_command'){entered.resolve();await pending.promise;}
    return deliver(role,m,opts);
  };
  const reply=submit(h,args);await entered.promise;
  const stop=h.client.stop();pending.resolve();
  assert.equal((await reply).status,'rejected');await stop;
  assert.equal((await h.tool('operator','scapi_session_ready',ready)).status,'rejected');
  assert.equal(h.session.phase,'stopped');h.assertFrozen();
  assert.ok(!h.deliveries.operator.some(row=>row.type==='player_command'));
});
test('relay error is visible and leaves original readiness usable',async t=>{
  const {h,args,ready}=await loaded(t);
  const deliver=h.session.deliver.bind(h.session);
  h.session.deliver=async(role,m,opts)=>{
    if(m[0].type==='player_command')throw Error('test_receiver_unavailable');
    return deliver(role,m,opts);
  };
  const result=await submit(h,args);
  assert.equal(result.status,'failed');assert.equal(result.reason,'test_receiver_unavailable');
  await verifyPlay(h,ready);
});
test('unbound, duplicate and wrong role rejected, notifications addressed, explicit CU still supersedes',async t=>{
  const {h,args,ready}=await loaded(t);
  assert.equal((await submit(h,{...args,source_text:'fake'})).status,'rejected');
  assert.equal((await h.tool('tactics','scapi_player_command',args)).status,'rejected');
  const notify=await send(h,'只告诉战术组','interaction');
  assert.equal((await submit(h,args)).status,'rejected');
  assert.equal((await submit(h,{...notify,notify_roles:['tactics'],notification_text:'测试消息'})).status,'player_command_dispatched');
  assert.equal(h.deliveries.tactics.filter(m=>m.type==='player_notice').length,1);
  assert.equal(h.deliveries.operator.filter(m=>m.type==='player_notice').length,0);
  assert.deepEqual(credentials(h),ready);
  const take=await send(h,'请交流组接手游戏菜单','interaction');
  const result=await submit(h,{...take,control:'computer_use',lifecycle_action:'none',task_text:'接手游戏菜单'});
  expectAccepted(result);
  assert.equal((await h.tool('operator','scapi_session_ready',ready)).status,'rejected');
  h.assertFrozen();
});
test('an accepted CU command survives an unrelated relay and its own continuation still has a distinct identity',async t=>{
  const h=await relayFixture(t);
  const take=await send(h,'请接手查看菜单','interaction');
  const result=await submit(h,{...take,control:'computer_use',task_text:'查看菜单'});
  expectAccepted(result);
  const owner=h.session.currentExecution(), control=h.session.playerControl;
  assert.ok(owner);assert.equal(owner.id,result.execution_id);
  assert.equal((await submit(h,await send(h))).status,'player_command_dispatched');
  assert.equal(h.session.currentExecution()?.id,owner.id);
  assert.equal(h.session.playerControl,control);
  assert.equal(h.session.executionOwnsCu(),true);
  h.assertFrozen();
});

test('late response after owner changes and explicit superseded receipts cannot be reported as delivery',async t=>{
  const {h,args}=await loaded(t);
  const deliver=h.session.deliver.bind(h.session);
  h.session.deliver=async(role,m,opts)=>m[0].type==='player_command'?{status:'superseded'}:deliver(role,m,opts);
  assert.equal((await submit(h,args)).reason,'superseded_player_command');
  const pending=Promise.withResolvers(),entered=Promise.withResolvers();
  h.session.deliver=async(role,m,opts)=>{
    if(m[0].type==='player_command'){entered.resolve();await pending.promise;}
    return deliver(role,m,opts);
  };
  const delayed=submit(h,await send(h));await entered.promise;
  const take=await send(h,'接手菜单','interaction');
  expectAccepted(await submit(h,{...take,control:'computer_use',lifecycle_action:'none',task_text:'接手菜单'}));
  pending.resolve();
  assert.equal((await delayed).reason,'superseded_player_command');
  assert.equal(h.session.executionOwnsCu(),true);
  assert.ok(!h.deliveries.operator.some(row=>row.type==='player_command'));
  h.assertFrozen();
});
test('a question during outcome observation preserves the same probe and both subsequent OKs',async t=>{
  const h=await fixture(t), probe=await h.beginProbe();
  const query=await send(h);
  assert.equal((await submit(h,query)).status,'player_command_dispatched');
  assert.equal(h.session.phase,'awaiting_outcome');
  expectAccepted(await h.outcome('defeat',probe,{scene:'defeat_dialog'}));
  const ack=h.instruction('defeat_recovery_acknowledge');
  expectAccepted(await h.tool('tactics','scapi_defeat_recovery',{recovery_id:h.decision().recovery_id,decision:'restart'}));
  const id=await reachRestartTips(h,ack);await verifyPlay(h,credentials(h),id);
});
test('player controls a genuine goal change, hidden chat stays private and normal instructions still dispatch',async t=>{
  const h=await relayFixture(t);
  const goal=h.client.goalVersion;
  const source=await send(h,'请调整目标并告诉战术组。其他是私聊','tactics');
  const result=await submit(h,{...source,goal_effect:'replace',task_text:'调整目标'});
  assert.equal(result.status,'player_command_dispatched');
  assert.equal(h.client.goalVersion,goal+1);
  for(const rows of [h.deliveries.operator,h.deliveries.tactics]){
    assert.equal(rows.filter(m=>m.type==='player_command_update').length,1);
    assert.ok(!JSON.stringify(rows).includes('其他是私聊'));
  }
  assert.equal(h.session.actionsAllowed,true);
});

async function chooseLoad(h){
  const ack=await h.defeat();
  expectAccepted(await h.tool('tactics','scapi_defeat_recovery',{recovery_id:h.decision().recovery_id,decision:'load',...save}));
  return ack;
}
async function restartPlayer(h){
  const args=await send(h,'从头重开，不读存档','interaction');
  return submit(h,{...args,control:'computer_use',lifecycle_action:'restart_mission',task_text:'从头重开，不读存档'});
}
async function tryOverride(h){
  const result=await h.session.startTacticalLoad({request_message_id:'other-request',save_name:'other',profile_name:'nova'});
  assert.equal(result.reason,'player_command_in_progress');
}
for(const stage of ['before score','after restart Tips','cancel load','cancel confirmation','load finished','bound load']){
 test('player restart wins over Tactics load: '+stage,async t=>{
  const h=await relayFixture(t,{withSave:true,currentMissionSave:true});
  const ack=await chooseLoad(h), id=ack.execution_id;
  const fromStart=['before score','after restart Tips'].includes(stage);
  if(stage==='before score'){expectAccepted(await restartPlayer(h));await tryOverride(h);}
  await reachRestartTips(h,ack);
  if(stage==='before score'){
    assert.ok(!h.deliveries.interaction.some(m=>m.authorization==='defeat_recovery_close_interim_tips'));
    return verifyPlay(h,credentials(h),id);
  }
  if(stage==='after restart Tips'){expectAccepted(await restartPlayer(h));await tryOverride(h);}
  expectAccepted(await recoveryScene(h,id,'restart_gameplay'));
  if(stage==='after restart Tips'){
    assert.ok(!h.deliveries.interaction.some(m=>m.authorization==='defeat_recovery_load_save'));
    return verifyPlay(h,credentials(h));
  }
  if(stage!=='cancel load')expectAccepted(await recoveryScene(h,id,'save_selected',save));
  if(stage==='cancel confirmation')expectAccepted(await recoveryScene(h,id,'load_confirmation'));
  if(stage!=='bound load'){
    const change=await restartPlayer(h);
    assert.equal(change.authorization,'player_restart_recheck',JSON.stringify(change));
    await tryOverride(h);
    assert.equal((await recoveryScene(h,id,'save_selected',save)).status,'rejected');
    if(stage.startsWith('cancel')){
      expectAccepted(await recoveryScene(h,id,'restart_gameplay'));
      return verifyPlay(h,credentials(h));
    }
  }
  const complete=await h.observe('game_loaded',{execution_id:id,scene:'gameplay',input_confirmed:true,...save});
  const stale=stage==='bound load'?credentials(h):null;
  const navigation=stale?await restartPlayer(h):complete;
  assert.equal(navigation.authorization,'restart_mission_navigation',JSON.stringify(navigation));
  assert.notEqual(navigation.execution_id,id);
  if(stale)assert.equal((await h.tool('operator','scapi_session_ready',stale)).status,'rejected');
  assert.equal(h.trace.filter(([op])=>op==='worker_exit').length,2);
  await tryOverride(h);h.assertFrozen();
  assert.equal(h.deliveries.operator.filter(m=>m.type==='session_readiness_request').length,stale?1:0);
});
}
test('one fresh observation on shared CU does not replace recovery or confer a click',async t=>{
  const h=await fixture(t),ack=await h.defeat();
  const args=await send(h,'再看一下画面');
  const obs=h.deliveries.interaction.findLast(row=>row.type==='player_message').session_observation_request;
  const req={event:'request_observation',source_text:args.source_text,observation_request_id:obs.observation_request_id};
  const before=h.session.playerExecutionRevision;
  assert.equal((await h.tool('interaction','scapi_session_observation',req)).status,'observation_authorized');
  assert.equal((await h.tool('interaction','scapi_session_observation',req)).status,'rejected');
  const receipt=await h.photograph({observation_request_id:req.observation_request_id});
  assert.equal(receipt.cu_generation,h.cu.generation);
  assert.equal(h.session.playerExecutionRevision,before);
  assert.equal(h.session.currentDefeatRecovery().execution.id,ack.execution_id);
  expectAccepted(await h.tool('tactics','scapi_defeat_recovery',{recovery_id:h.decision().recovery_id,decision:'restart'}));
  const id=await reachRestartTips(h,ack);await verifyPlay(h,credentials(h),id);
});
test('notices respect real receipt shapes, same-episode independence, failed recipient and retirement',async t=>{
 const h=await relayFixture(t);
 const tactics=h.client.roles.tactics, original=tactics.deliver;
 const pending=Promise.withResolvers(),entered=Promise.withResolvers();
 tactics.deliver=async(m,o)=>{
   if(m[0].type!=='player_notice')return original(m,o);
   if(m[0].text==='pending'){entered.resolve();await pending.promise;}
   if(m[0].text==='fail')throw Error('receiver failed');
   if(o.guard())return {turn:{id:'tactics-turn'}};
   return {status:'superseded'};
 };
 const notice=async text=>submit(h,{...await send(h,text,'interaction'),notify_roles:['tactics'],notification_text:text});
 const a=notice('pending');await entered.promise;
 const b=await notice('next');
 assert.equal(b.notices[0].accepted,true);
 pending.resolve();assert.equal((await a).notices[0].accepted,true);
 assert.equal((await notice('fail')).reason,'player_notice_unconfirmed');
 const wait=Promise.withResolvers(),started=Promise.withResolvers();
 tactics.deliver=async(m,o)=>{
   if(m[0].type!=='player_notice')return original(m,o);
   started.resolve();await wait.promise;return original(m,o);
 };
 const previous=notice('old');await started.promise;await h.defeat();wait.resolve();
 assert.equal((await previous).status,'rejected');
 assert.ok(!h.deliveries.tactics.some(m=>m.type==='player_notice'&&m.text==='old'));
});
test('Operator player answer returns via Tactics independently of faults, and feedback never loads the quoted save',async t=>{
 const h=await relayFixture(t,{withSave:true,currentMissionSave:true});
 const ask=(from,to,text,kind='information')=>h.tool(from,'scapi_send',{to,kind,text});
 assert.equal((await ask('interaction','tactics','玩家代问 Operator：为何潜地？')).status,'queued');
 assert.equal((await ask('tactics','operator','玩家代问：为何潜地？')).status,'queued');
 assert.equal((await ask('operator','tactics','玩家答复，请转交交流组：保留兵力。','feedback')).status,'queued');
 assert.equal((await ask('tactics','interaction','玩家答复：保留兵力。','feedback')).status,'queued');
 assert.equal((await ask('tactics','interaction','读档 ai_gettysburg_south_siege。 这是引用的旧答复。','feedback')).status,'queued');
 await nextTurn();await nextTurn();
 assert.equal(h.session.phase,'playing');
 assert.ok(h.deliveries.interaction.some(m=>m.text==='玩家答复：保留兵力。'));
 assert.equal(h.trace.some(([op])=>op==='worker_exit'),false);
});

function ownedMenuWorker(h){
 const transport=h.client.operator.transport,control=transport.sessionControl.bind(transport);
 h.defeatedHealth.paused=false;
 transport.sessionControl=async args=>{
   if(['freeze','player_control_observe'].includes(args.phase))
     return {...h.defeatedHealth,status:args.phase==='freeze'?'frozen':'observed',generation:args.generation,
       player_control_owned:true,handoff_held:true,actions_frozen:true,in_flight:0,
       actions_armed:false,gameplay_allowed:false,role_protection_blocked:false};
   return control(args);
 };
}
test('same player source cannot take control after a second call consumed it while menu probe waited',async t=>{
 const h=await relayFixture(t);
 ownedMenuWorker(h);
 const take=await send(h,'让交流控制菜单','interaction');
 expectAccepted(await submit(h,{...take,control:'computer_use',task_text:'等待'}));
 const owner=h.session.currentExecution();
 assert.ok(h.session.playerMenu);
 const query=await send(h);
 const pending=Promise.withResolvers(), entered=Promise.withResolvers();
 h.session.observeFrozenMenu=async()=>{entered.resolve();return pending.promise};
 const call=submit(h,{...query,control:'api'});
 await entered.promise;
 assert.equal((await submit(h,query)).status,'player_command_dispatched');
 pending.resolve({paused:false,menu_open:false});
 assert.equal((await call).reason,'stale_or_unbound_player_command');
 assert.equal(h.session.currentExecution(),owner);
 h.assertFrozen();
});
test('original CU task still continues after a separate question, question ID is not a control capability',async t=>{
 const h=await relayFixture(t);
 ownedMenuWorker(h);
 const take={...await send(h,'交流接手后恢复游戏','interaction'),control:'computer_use',task_text:'接手后恢复游戏'};
 const owner=await submit(h,take);expectAccepted(owner);
 const query=await send(h);const answer=await submit(h,query);
 const resume={command_request_id:take.command_request_id,source_text:take.source_text,decision:'execute',control:'api',executor:'operator'};
 assert.equal((await submit(h,{...resume,execution_id:answer.execution_id})).status,'rejected');
 const menu=h.session.playerMenu;
 assert.ok(menu);
 const receipt=await submit(h,{...resume,execution_id:owner.execution_id});
 expectAccepted(receipt);
 assert.equal(h.session.currentExecution().apiRequested,true);
 assert.equal(h.session.currentExecution().id,owner.execution_id);
 assert.equal(h.session.currentExecution().executor,'operator');
});
test('stop after pending Load recheck cancels the previous authority and the restart',async t=>{
 const h=await relayFixture(t,{withSave:true,currentMissionSave:true});
 const ack=await chooseLoad(h),id=await reachRestartTips(h,ack);
 expectAccepted(await recoveryScene(h,id,'restart_gameplay'));
 expectAccepted(await recoveryScene(h,id,'save_selected',save));
 assert.equal((await restartPlayer(h)).authorization,'player_restart_recheck');
 const picture=await h.photograph();
 await h.client.stop();
 assert.equal((await h.tool('interaction','scapi_session_observation',{event:'game_loaded',scene:'gameplay',execution_id:id,input_confirmed:true,...picture})).status,'rejected');
 assert.ok(!h.trace.some(([op])=>op==='connect'));
 h.assertFrozen();
});

test('queued tactical load sees the score already visible without clicking the missing failure dialog', async t => {
  const h = await fixture(t, {withSave: true});
  const probe = await h.beginProbe();
  const oldImage = await h.photograph();
  const load = await authorizeExistingTacticalLoad(h, true);
  const late = await h.tool('interaction', 'scapi_session_observation', {
    event: 'outcome_observed', outcome_request_id: probe, outcome: 'defeat', scene: 'defeat_dialog', ...oldImage,
  });
  assert.equal(late.reason, 'stale_or_unbound_outcome_request');
  expectAccepted(await h.observe('outcome_observed', {execution_id: load.execution_id, outcome: 'defeat', scene: 'defeat_dialog'}));
  const id = h.instruction('defeat_recovery_acknowledge').execution_id;
  const score = {event: 'defeat_recovery_observed', execution_id: id, scene: 'defeat_score',
    input_confirmed: false, ...await h.photograph()};
  const report = fields => h.tool('interaction', 'scapi_session_observation', {...score, ...fields});
  for (const invalid of [{execution_id: load.execution_id}, {cu_generation: score.cu_generation - 1},
      {observation_id: 'old'}, {scene: 'restart_gameplay'}, {input_confirmed: 'false'}])
    assert.equal((await report(invalid)).status, 'rejected');
  const granted = await report();
  assert.equal(granted.authorization, 'defeat_recovery_restart', JSON.stringify(granted));
  assert.equal(h.session.challenge, null);
  const step = h.rows.find(({data}) => data.event === 'defeat_recovery_score_observed');
  assert.equal(step.data.input_confirmed, false);
  assert.equal(step.data.observation_id, score.observation_id);
  assert.equal((await report()).status, 'rejected');
  assert.equal(h.deliveries.interaction.filter(m => m.authorization === 'defeat_recovery_restart').length, 1);
  assert.equal((await recoveryScene(h, id, 'restart_tips', {input_confirmed: false})).status, 'rejected');
  expectAccepted(await recoveryScene(h, id, 'restart_tips'));
  expectAccepted(await recoveryScene(h, id, 'restart_gameplay'));
  const navigation = h.instruction('defeat_recovery_load_save');
  assert.equal(navigation.save_name, save.save_name);
  assert.equal(navigation.profile_name, save.profile_name);
  assert.equal(h.trace.filter(([phase]) => phase === 'worker_exit').length, 1);
  h.assertFrozen();
  expectAccepted(await recoveryScene(h, id, 'save_selected', save));
  expectAccepted(await h.observe('game_loaded', {execution_id: id, scene: 'gameplay', input_confirmed: true, ...save}));
  await verifyPlay(h, credentials(h));
});

async function playerLoadFromScore(h, scene = 'defeat_score') {
  const requests = () => h.deliveries.tactics.filter(m => m.type === 'defeat_recovery_request').length;
  const priorRequests = requests();
  const command = {...await send(h, '离开当前结算画面，自动重开后读入指定存档并继续', 'interaction'),
    control: 'computer_use', lifecycle_action: 'load_save', task_text: '离开结算并按指定存档读档继续'};
  const granted = await submit(h, command);
  assert.equal(granted.status, 'control_authorized', JSON.stringify(granted));
  const execution_id = granted.execution_id;
  const result = await h.observe('outcome_observed', {outcome: 'defeat', execution_id, scene});
  assert.equal(result.authorization, scene === 'defeat_score' ? 'defeat_recovery_restart' : 'defeat_recovery_acknowledge',
    JSON.stringify(result));
  assert.equal(result.execution_id, execution_id);
  assert.equal(result.cu_generation, granted.cu_generation);
  assert.equal(requests(), priorRequests, 'a player load never requests another tactical decision');
  return {command, execution_id};
}

for (const tips of [true, false]) test('after a blocked defeat, player load resumes its original CU execution from score, tips=' + tips, async t => {
  const h = await fixture(t, {withSave: true});
  const old = await chooseLoad(h);
  const failure = await h.tool('interaction', 'scapi_session_observation', {event: 'defeat_recovery_failed',
    execution_id: old.execution_id, cu_generation: h.cu.generation, failure_reason: 'unconfirmed dialog'});
  assert.equal(failure.status, 'failed');
  assert.equal(h.session.phase, 'cleanup_blocked');
  const {command, execution_id} = await playerLoadFromScore(h);
  assert.notEqual(execution_id, old.execution_id);
  const resume = {command_request_id: command.command_request_id, source_text: command.source_text,
    decision: 'execute', execution_id, control: 'api', executor: 'tactics'};
  assert.equal((await submit(h, resume)).status, 'rejected');
  assert.equal((await recoveryScene(h, old.execution_id, 'restart_gameplay')).status, 'rejected');
  assert.equal((await h.observe('game_loaded', {scene:'tips',execution_id,input_confirmed:true})).status, 'rejected');
  if (tips) {
    const close = await recoveryScene(h, execution_id, 'restart_tips');
    assert.equal(close.authorization, 'defeat_recovery_close_interim_tips');
    assert.equal(close.execution_id, execution_id);
  }
  const restarted = await h.photograph();
  const nav = await h.tool('interaction', 'scapi_session_observation',
    {event:'defeat_recovery_observed',scene:'restart_gameplay',execution_id,input_confirmed:true,...restarted});
  assert.equal(nav.authorization, 'load_save_navigation', JSON.stringify(nav));
  assert.equal(nav.execution_id, execution_id);
  assert.equal(nav.task_text, command.task_text);
  assert.equal(h.trace.filter(([op])=>op==='worker_exit').length, 1);
  assert.equal(h.trace.filter(([op])=>op==='connect').length, 0);
  assert.equal((await h.tool('interaction', 'scapi_session_observation',
    {event:'game_loaded',execution_id,scene:'gameplay',input_confirmed:true,...restarted})).status, 'rejected');
  h.assertFrozen();
  expectAccepted(await h.observe('game_loaded', {execution_id, scene:'gameplay',input_confirmed:true,...save}));
  const ready = credentials(h);
  assert.equal((await h.tool('operator','scapi_session_ready',ready)).status,'ready');
  h.assertFrozen();
  h.instruction('roles_ready_cu_retained');
  expectAccepted(await submit(h, resume));
  assert.equal(h.session.phase,'playing');
  assert.deepEqual(await h.action(), {status:'fixture_action_forwarded',run_ref:newRun});
});

test('player load can enter from the failure dialog and Stop supersedes an in-flight score report', async t=>{
  const h=await fixture(t);
  const {execution_id}=await playerLoadFromScore(h,'defeat_dialog');
  const next=await recoveryScene(h,execution_id,'defeat_score',{input_confirmed:false});
  assert.equal(next.authorization,'defeat_recovery_restart');
  const picture=await h.photograph();
  const gate=Promise.withResolvers();
  h.cu.pendingStatus=gate.promise;
  const waiting=h.tool('interaction','scapi_session_observation',{
    event:'defeat_recovery_observed',scene:'restart_gameplay',execution_id,input_confirmed:true,...picture});
  const stopping=h.client.stop();gate.resolve();
  assert.equal((await waiting).status,'rejected');
  await stopping;
  assert.ok(!h.trace.some(([op])=>op==='connect'));
  assert.equal(h.session.phase,'stopped');
});
