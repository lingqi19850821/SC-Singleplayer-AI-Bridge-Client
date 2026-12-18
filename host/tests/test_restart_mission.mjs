import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp, mkdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as settle} from 'node:timers/promises';
import {SerializedTransport, ThreeRoleClient} from '../coordinator.mjs';
import {ComputerUseLifecycle} from '../computer_use_lifecycle.mjs';
import {CodexPlayerDriver} from '../codex_player_driver.mjs';

const run = 'current:1';
const identity = {pid: 123, process_creation: '123456789012345678', epoch: 1};
const sourceText = '请从头重打当前关。';

async function fixture(t, {
  failEnd = false, preparationProof = true, sameProcess = true, tips = false,
  coldLoad = false, initialHealth = null, afterFreezeSession = identity,
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'scapi-restart-mission-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const oldRoot = join(directory, 'old');
  await mkdir(join(oldRoot, 'profile'), {recursive: true});
  const nextCleanup = join(oldRoot, 'cleanup.json');
  const trace = [], deliveries = {interaction: [], tactics: [], operator: []}, actions = [];
  let image = 0, call = 0, showTips = tips;
  const pending = new Map();
  const cu = {
    generation: 1, state: 'released', admission: false,
    async enable({episodeId, phase}) {
      trace.push('cu_open');
      Object.assign(this, {episodeId, phase, generation: this.generation + 1,
        state: 'ready', admission: true, lastImageReceipt: null});
      return this.status();
    },
    async release() {
      trace.push('cu_close');
      Object.assign(this, {state: 'released', admission: false});
      return this.status();
    },
    async status() { return {...this}; },
  };
  const health = (fresh = false) => ({
    status: 'healthy', run_ref: run, session: fresh && !sameProcess ? {...identity, pid: 124} : identity,
    capture_generation: 1, control: 'player', paused: fresh && showTips, menu_open: false,
    api_healthy: true, capture_healthy: true, startup_complete: true, information_pending: false,
  });
  const makeWorker = fresh => new SerializedTransport({
    freezeGeneration: null,
    releasedGeneration: null,
    async request(command) {
      assert.ok(this.releasedGeneration, 'A held, frozen or ended worker must never receive a gameplay command');
      assert.deepEqual(command, {op: 'camera', args: {x: 20, y: 30}});
      const id = actions.length + 1;
      actions.push({id, worker: fresh ? 'replacement' : 'loaded', generation: this.releasedGeneration, command});
      return {type: 'response', id, result: {status: 'applied', camera: {...command.args}}};
    },
    async sessionControl({phase, run_ref, generation}) {
      assert.equal(run_ref, run);
      trace.push(phase);
      if (phase === 'health') {
        if (!fresh && initialHealth && !await initialHealth) return {status: 'unhealthy'};
        const result = health(fresh);
        return this.freezeGeneration ? {...result, session: afterFreezeSession} : result;
      }
      if (phase === 'freeze') {
        this.freezeGeneration = generation;
        this.releasedGeneration = null;
        return {status: 'frozen', actions_frozen: true, in_flight: 0, session: identity};
      }
      if (phase === 'hold' && this.freezeGeneration === generation)
        return {status: 'rejected', reason: 'fresh_handoff_generation_required'};
      if (phase === 'end') {
        this.releasedGeneration = null;
        return failEnd ? {status: 'failed', reason: 'worker_cleanup_unverified'} : {status: 'ended'};
      }
      if (phase === 'release') {
        assert.equal(cu.admission, false);
        this.releasedGeneration = generation;
        return {status: 'released', gameplay_allowed: true};
      }
      if (phase === 'hold') this.releasedGeneration = null;
      return {status: 'held', gameplay_allowed: false};
    },
  });
  const oldWorker = makeWorker(false);
  const oldPreparation = {runRoot: oldRoot, async start() { return {config: 'fixture', episode: 'current'}; }};
  const oldEvidence = {runRef: run, transport: oldWorker, preparation: oldPreparation,
    evidence: {completion: Promise.resolve({nextCleanup, proof: {worker_exit: {worker_exit_observed: true}}})}};
  const client = new ThreeRoleClient({
    rpc: {respond(id, {contentItems}) { pending.get(id)(JSON.parse(contentItems[0].text)); }},
    store: {
      async append() {},
      async rotateCommunication() { assert.fail('same-mission restart rotated role communication'); },
    },
    computerUse: {backend: 'native', lifecycle: cu},
    saveDir: directory,
    createGamePreparation(options) {
      if (coldLoad && !options.nextFrom) return oldPreparation;
      assert.equal(options.nextFrom, oldRoot);
      assert.equal(options.nextCleanup, nextCleanup);
      assert.deepEqual(options.inheritKnowledgeFrom, [join(oldRoot, 'profile')]);
      trace.push('prepared');
      return {runRoot: join(directory, 'new'), async start() { return {config: 'fixture', episode: 'current'}; }};
    },
  });
  client.runtimeRoot = directory;
  client.captureLastEndedContext = () => ({status: 'skipped', reason: 'fixture'});
  client.rotateGameplayThreads = () => assert.fail('same-mission restart rotated gameplay roles');
  const deliver = role => async (input, {guard} = {}) => {
    if (guard && !guard()) return {status: 'superseded'};
    deliveries[role].push(...(typeof input === 'string' ? JSON.parse(input) : input));
    return {status: 'accepted', turnId: role};
  };
  client.roles = Object.fromEntries(Object.keys(deliveries).map(role => [role, {
    phase: 'active', threadId: role, deliver: deliver(role), retire() {},
  }]));
  client.operatorRpc = new EventEmitter();
  client.operatorRpc.respond = (id, result) => client.respondTool(id, result);
  client.operator = Object.assign(new CodexPlayerDriver(client.operatorRpc), {
    threadId: 'operator',
    transport: coldLoad ? null : oldWorker,
    transportReady: coldLoad ? null : Promise.resolve(), deliver: deliver('operator'),
    async suspendNativeControl() {},
    async resumeNativeControl() {},
    async retireGameHost({transport}) {
      assert.equal(transport, oldWorker);
      trace.push('worker_exit');
      this.transport = this.transportReady = null;
    },
    async connect() {
      if (client.nativeGamePreparation === oldPreparation) {
        trace.push('connected_load');
        this.transport = oldWorker;
        this.transportReady = Promise.resolve();
        client.runRef = run;
        client.currentGameEvidence = oldEvidence;
        return;
      }
      trace.push('connected');
      this.transport = makeWorker(true);
      this.transportReady = Promise.resolve();
      client.runRef = run;
      client.currentGameEvidence = {transport: this.transport, preparation: client.nativeGamePreparation,
        episodeId: preparationProof ? client.session.episodeId : 'old-episode'};
    },
  });
  client.nativeGamePreparation = coldLoad ? null : oldPreparation;
  client.currentGameEvidence = coldLoad ? null : oldEvidence;
  client.runRef = coldLoad ? null : run;
  client.gameConfigurationReady = true;
  client.episodeBriefing = {briefing_text: 'Current mission briefing'};
  client.recentRoleComms = [{text: 'Context from the previous attempt'}];
  client.plans.set('old-plan', {run_ref: run, goal_version: client.goalVersion});
  client.createSessionSupervisor();
  const session = client.session;
  if (!coldLoad) Object.assign(session, {phase: 'playing', actionsAllowed: true, runRef: run,
    health: health(), briefing: 'Current mission briefing'});
  const oldEpisode = session.episodeId;
  function tool(role, name, args) {
    const id = ++call;
    return new Promise(resolve => {
      pending.set(id, resolve);
      client.handleTool(role, {id, method: 'item/tool/call', params: {threadId: role, tool: name, arguments: args}});
    }).finally(() => pending.delete(id));
  }
  async function playerArguments(text = sourceText) {
    await session.playerMessage(text, {goal_version: client.goalVersion});
    const request = session.playerCommandRequest();
    return {command_request_id: request.command_request_id, source_text: text, decision: 'execute',
      control: 'computer_use', executor: 'interaction', task_text: text, lifecycle_action: 'restart_mission'};
  }
  const request = (extra = {}) => ({to: 'interaction', kind: 'intent', text: sourceText,
    mission_action: 'restart_mission', run_ref: run, episode_id: session.episodeId, goal_version: client.goalVersion, ...extra});
  const photograph = click => {
    cu.lastImageReceipt = {id: 'image-'+ ++image, generation: cu.generation, has_image: true,
      ...(click ? {confirmed_click_id: click} : {})};
    return {observation_id: cu.lastImageReceipt.id, cu_generation: cu.generation};
  };
  const report = (execution_id, scene, click) => tool('interaction', 'scapi_session_observation', {
    event: 'restart_mission_observed', execution_id, scene, ...photograph(click), input_confirmed: true,
  });
  const action = () => tool('operator', 'scapi_action', {op: 'camera', args: {x: 20, y: 30}});
  const dismissTips = execution_id => {
    showTips = false;
    return tool('interaction', 'scapi_session_observation', {
      event: 'tips_dismissed', execution_id, ...photograph('tips-ok'), input_confirmed: true,
    });
  };
  async function loadColdSave() {
    const message = '载入ai_hammer_rim_ready,然后按照tactic的决定，重新开始游戏。注意重开以后会有tips界面需要按ok。';
    const args = {...await playerArguments(message), lifecycle_action: 'load_save'};
    const started = await tool('interaction', 'scapi_player_command', args);
    assert.equal(started.status, 'control_authorized');
    const execution_id = started.execution_id;
    const reportLoaded = () => tool('interaction', 'scapi_session_observation', {
      event: 'game_loaded', scene: 'game_menu', execution_id, ...photograph('load-ok'),
    });
    const continueToApi = () => tool('interaction', 'scapi_player_command', {
      command_request_id: args.command_request_id, source_text: args.source_text, decision: 'execute',
      execution_id, control: 'api', executor: 'tactics',
    });
    return {reportLoaded, continueToApi};
  }
  return {client, session, oldEpisode, trace, actions, cu, deliveries, tool, playerArguments,
    request, photograph, report, action, dismissTips, loadColdSave};
}

test('the recorded missing lifecycle field requests classification before CU and permits correcting the same command', async t => {
  const h = await fixture(t, {coldLoad: true});
  const load = await h.loadColdSave();
  assert.equal((await load.reportLoaded()).status, 'awaiting_role_readiness');
  const args = await h.playerArguments('我说重新开始游戏');
  const {lifecycle_action, ...recorded} = args;
  recorded.task_text = '从本关开头重新开始；就绪后关闭Tips并交给tactics';
  const old = h.session.challenge;
  const answer = await h.tool('interaction', 'scapi_player_command', recorded);
  assert.equal(answer.reason, 'explicit_load_handoff_lifecycle_required');
  assert.equal(h.session.challenge, old);
  assert.equal(h.session.playerCommandRequest().command_request_id, args.command_request_id);
  assert.ok(!h.trace.includes('freeze'));
  const start = await h.tool('interaction', 'scapi_player_command', {...recorded, lifecycle_action});
  assert.equal(start.authorization, 'restart_mission_navigation');
  assert.ok(h.trace.includes('worker_exit'));
});

test('an ordinary CU task returns to the same loaded game on a fresh generation and rejects a different identity', async t => {
  for (const changed of [false, true]) {
    const h = await fixture(t, {coldLoad: true, afterFreezeSession: changed ? {...identity, epoch: 2} : identity});
    const load = await h.loadColdSave();
    assert.equal((await load.reportLoaded()).status, 'awaiting_role_readiness');
    const args = {...await h.playerArguments('看一下菜单里的设置，然后继续当前存档。'), lifecycle_action: 'none'};
    const generic = await h.tool('interaction', 'scapi_player_command', args);
    assert.equal(generic.status, 'control_authorized');
    const freezeGeneration = h.session.generation;
    const report = await h.tool('interaction', 'scapi_session_observation', {
      event: 'game_loaded', scene: 'gameplay', execution_id: generic.execution_id, ...h.photograph('settings-done'),
    });
    assert.notEqual(h.session.generation, freezeGeneration);
    assert.equal(h.session.episodeId, h.oldEpisode);
    assert.ok(!h.trace.includes('worker_exit'));
    if (changed) {
      assert.equal(report.reason, 'handoff_health_or_identity_changed');
      assert.ok(!h.trace.includes('release'));
      continue;
    }
    assert.equal(report.status, 'awaiting_role_readiness');
    const ch = h.session.challenge;
    const continuation = await h.tool('interaction', 'scapi_player_command', {
      command_request_id: args.command_request_id, source_text: args.source_text, decision: 'execute',
      execution_id: generic.execution_id, control: 'api', executor: 'tactics',
    });
    assert.equal(continuation.status, 'player_command_dispatched');
    for (const role of ch.requiredRoles)
      await h.tool(role, 'scapi_session_ready', {challenge_id: ch.id, generation: ch.generation, run_ref: run, ready: true});
    assert.equal(h.session.phase, 'playing');
    assert.equal((await h.action()).result.status, 'applied');
    assert.equal(h.actions[0].worker, 'loaded');
  }
});

test('a restart message received during cold save binding can supersede the bound load before readiness', async t => {
  const initial = Promise.withResolvers();
  const h = await fixture(t, {coldLoad: true, initialHealth: initial.promise, tips: true});
  const load = await h.loadColdSave();
  const loading = load.reportLoaded();
  await settle();
  assert.equal(h.session.phase, 'binding');
  assert.equal(h.session.status().run_ref, null);
  const args = await h.playerArguments('我说重新开始游戏');
  initial.resolve(true);
  assert.equal((await loading).status, 'awaiting_role_readiness');
  const old = h.session.challenge;
  assert.equal(h.session.phase, 'handoff_ready');
  assert.ok(old);
  const start = await h.tool('interaction', 'scapi_player_command', args);
  assert.equal(start.authorization, 'restart_mission_navigation', start.reason);
  assert.deepEqual(h.trace.slice(-3), ['end', 'worker_exit', 'cu_open']);
  assert.ok(!h.trace.includes('freeze'));
  assert.notEqual(h.session.episodeId, h.oldEpisode);
  const ready = (challenge) => h.tool('operator', 'scapi_session_ready', {
    challenge_id: challenge.id, generation: challenge.generation, run_ref: run, ready: true,
  });
  assert.equal((await ready(old)).status, 'rejected');
  assert.equal((await load.continueToApi()).status, 'rejected');
  const id = start.execution_id;
  assert.equal((await h.report(id, 'restart_menu')).authorization, 'restart_mission_select');
  assert.equal((await h.report(id, 'restart_tips', 'restart-ok')).status, 'awaiting_role_readiness');
  assert.equal((await ready(h.session.challenge)).status, 'ready');
  assert.equal((await h.dismissTips(id)).status, 'playing');
  assert.deepEqual(await h.action(), {type: 'response', id: 1, result: {status: 'applied', camera: {x: 20, y: 30}}});
  assert.equal(h.actions[0].worker, 'replacement');
  assert.equal(h.actions[0].generation, h.session.generation);
});

test('a restart tool call made before cold save identity waits without reusing the old API control', async t => {
  const initial = Promise.withResolvers();
  const h = await fixture(t, {coldLoad: true, initialHealth: initial.promise});
  const load = await h.loadColdSave();
  const loading = load.reportLoaded();
  await settle();
  assert.equal(h.session.phase, 'binding');
  const args = await h.playerArguments('我说重新开始游戏');
  const restart = h.tool('interaction', 'scapi_player_command', args);
  await settle();
  const duplicate = await h.tool('interaction', 'scapi_player_command', args);
  assert.equal(duplicate.reason, 'restart_mission_already_pending');
  assert.equal(h.session.canConnectObservedGame(), false);
  const continuing = load.continueToApi();
  initial.resolve(true);
  assert.equal((await continuing).reason, 'restart_mission_pending_after_load');
  assert.equal((await loading).status, 'awaiting_role_readiness');
  assert.equal((await restart).authorization, 'restart_mission_navigation');
  assert.deepEqual(h.trace.slice(-3), ['end', 'worker_exit', 'cu_open']);
  assert.ok(!h.trace.includes('release'));
});

test('a bound player load can restart while the old Operator is preparing', async t => {
  const h = await fixture(t, {coldLoad: true});
  const load = await h.loadColdSave();
  h.client.roles.operator.phase = 'compacting';
  assert.equal((await load.reportLoaded()).status, 'awaiting_role_readiness');
  assert.equal(h.session.phase, 'role_preparation_wait');
  const start = await h.tool('interaction', 'scapi_player_command', await h.playerArguments());
  assert.equal(start.authorization, 'restart_mission_navigation');
  assert.deepEqual(h.trace.slice(-3), ['end', 'worker_exit', 'cu_open']);
  assert.ok(!h.trace.includes('release'));
});

test('a restart during binding wins over an already requested API continuation and a late ready', async t => {
  const initial = Promise.withResolvers();
  const h = await fixture(t, {coldLoad: true, initialHealth: initial.promise});
  const load = await h.loadColdSave();
  const loading = load.reportLoaded();
  await settle();
  const returning = load.continueToApi();
  await settle();
  assert.equal(h.session.execution.apiRequested, true);
  const restart = h.tool('interaction', 'scapi_player_command', await h.playerArguments());
  await settle();
  const originalDeliver = h.client.operator.deliver;
  let lateReady;
  h.client.operator.deliver = async (...args) => {
    const result = await originalDeliver(...args);
    const ch = h.session.challenge;
    if (ch && !lateReady) lateReady = h.tool('operator', 'scapi_session_ready', {
      challenge_id: ch.id, generation: ch.generation, run_ref: run, ready: true,
    });
    return result;
  };
  initial.resolve(true);
  await Promise.all([loading, returning]);
  assert.equal((await restart).authorization, 'restart_mission_navigation');
  await lateReady;
  assert.ok(!h.trace.includes('release'));
  assert.ok(!h.deliveries.tactics.some(item => item.type === 'player_command'));
});

test('a current Tactics decision after the player load supersedes its pending handoff and opens the replacement to Operator', async t => {
  const h = await fixture(t, {coldLoad: true});
  const load = await h.loadColdSave();
  assert.equal((await load.reportLoaded()).status, 'awaiting_role_readiness');
  const old = h.session.challenge;
  const send = fields => h.tool('tactics', 'scapi_send', h.request(fields));
  assert.equal((await send({episode_id: 'stale'})).status, 'rejected');
  assert.equal((await send({goal_version: h.client.goalVersion + 1})).status, 'rejected');
  assert.equal((await send({})).status, 'queued');
  await settle();
  const grant = h.deliveries.interaction.find(item => item.authorization === 'restart_mission_navigation');
  assert.equal(grant?.restart_source, 'tactics');
  assert.ok(!h.trace.includes('release'));
  const ready = ch => h.tool('operator', 'scapi_session_ready', {
    challenge_id: ch.id, generation: ch.generation, run_ref: run, ready: true,
  });
  assert.equal((await ready(old)).status, 'rejected');
  assert.equal((await h.report(grant.execution_id, 'restart_menu')).authorization, 'restart_mission_select');
  assert.equal((await h.report(grant.execution_id, 'restart_gameplay', 'restart-ok')).status, 'awaiting_role_readiness');
  assert.equal((await ready(h.session.challenge)).status, 'ready');
  assert.equal((await h.action()).result.status, 'applied');
  assert.equal(h.actions[0].worker, 'replacement');
});

test('Tactics can use a verified current binding before the old readiness delivery, but cannot guess an unbound save identity', async t => {
  const initial = Promise.withResolvers(), bound = Promise.withResolvers(), resume = Promise.withResolvers();
  const h = await fixture(t, {coldLoad: true, initialHealth: initial.promise});
  const load = await h.loadColdSave();
  const beforeReady = h.session.onBeforeHandoffReady;
  h.session.onBeforeHandoffReady = async details => {
    await beforeReady(details);
    bound.resolve();
    await resume.promise;
  };
  const loading = load.reportLoaded();
  await settle();
  const send = () => h.tool('tactics', 'scapi_send', h.request());
  await send();
  await settle();
  assert.ok(!h.trace.includes('end'));
  initial.resolve(true);
  await bound.promise;
  assert.equal(h.session.phase, 'binding');
  assert.equal(h.session.runRef, run);
  await send();
  await settle();
  resume.resolve();
  await loading;
  await settle();
  assert.ok(h.deliveries.interaction.some(item => item.authorization === 'restart_mission_navigation'));
  assert.equal(h.trace.filter(entry => entry === 'end').length, 1);
  assert.ok(!h.trace.includes('release'));
});

test('Stop, a superseding player message and failed health cancel a restart waiting on save binding', async t => {
  for (const outcome of ['stop', 'superseded', 'unhealthy']) {
    const initial = Promise.withResolvers();
    const h = await fixture(t, {coldLoad: true, initialHealth: initial.promise});
    const load = await h.loadColdSave();
    const loading = load.reportLoaded();
    await settle();
    const restart = h.tool('interaction', 'scapi_player_command', await h.playerArguments('我说重新开始游戏'));
    await settle();
    if (outcome === 'stop') h.session.stop();
    if (outcome === 'superseded') await h.playerArguments('撤回重开，继续当前存档。');
    initial.resolve(outcome !== 'unhealthy');
    await loading;
    const result = await restart;
    assert.equal(result.reason, {
      stop: 'session_stopped', superseded: 'superseded_restart_mission', unhealthy: 'current_episode_health_unconfirmed',
    }[outcome]);
    assert.ok(!h.trace.includes('end'), outcome);
    assert.ok(!h.trace.includes('worker_exit'), outcome);
    assert.ok(!h.deliveries.interaction.some(item => item.authorization === 'restart_mission_navigation'), outcome);
    if (outcome === 'superseded') {
      const old = h.session.challenge;
      assert.notEqual((await load.continueToApi()).status, 'rejected');
      assert.equal((await h.tool('operator', 'scapi_session_ready', {
        challenge_id: old.id, generation: old.generation, run_ref: run, ready: true,
      })).status, 'ready');
      assert.equal(h.session.phase, 'playing');
      assert.equal((await h.action()).result.status, 'applied');
      assert.equal(h.actions[0].worker, 'loaded');
    }
  }
});

test('player restart retires the old worker, retains the roles and releases a verified new episode with the same run_ref', async t => {
  const h = await fixture(t, {tips: true});
  const oldGeneration = h.session.generation;
  const threads = {...h.client.roles};
  const args = await h.playerArguments();
  assert.equal((await h.tool('interaction', 'scapi_player_command', {...args, source_text: '重开'})).status, 'rejected');
  const start = await h.tool('interaction', 'scapi_player_command', args);
  assert.equal(start.authorization, 'restart_mission_navigation');
  assert.deepEqual(h.trace, ['end', 'worker_exit', 'cu_open']);
  assert.notEqual(h.session.episodeId, h.oldEpisode);
  const id = start.execution_id;
  assert.equal((await h.report(id, 'restart_gameplay', 'menu')).status, 'rejected');
  assert.equal((await h.report(id, 'restart_menu', 'navigation')).authorization, 'restart_mission_select');
  assert.equal((await h.report(id, 'restart_confirmation', 'navigation')).status, 'rejected');
  assert.equal((await h.report(id, 'restart_confirmation')).status, 'rejected');
  assert.equal((await h.report(id, 'restart_confirmation', 'menu')).authorization, 'restart_mission_confirm');
  assert.equal((await h.report(id, 'restart_tips', 'menu')).status, 'rejected');
  assert.equal((await h.report(id, 'restart_tips')).status, 'rejected');
  assert.equal(h.trace.includes('connected'), false);
  assert.equal((await h.report(id, 'restart_tips', 'confirm')).status, 'awaiting_role_readiness');
  assert.equal(h.client.runRef, run);
  assert.equal(h.session.briefing, 'Current mission briefing');
  assert.equal(h.client.recentRoleComms[0].text, 'Context from the previous attempt');
  assert.equal(h.client.plans.has('old-plan'), false);
  for (const role of Object.keys(threads)) assert.equal(h.client.roles[role], threads[role]);
  assert.ok(h.deliveries.tactics.some(item => item.type === 'mission_restart_bound' && item.episode_id === h.session.episodeId));
  assert.equal((await h.action()).reason, 'session_gameplay_not_released');
  const {id: challenge_id, generation} = h.session.challenge;
  const ready = {challenge_id, generation, run_ref: run, ready: true};
  assert.equal((await h.tool('operator', 'scapi_session_ready', {...ready, generation: oldGeneration})).status, 'rejected');
  assert.equal((await h.tool('operator', 'scapi_session_ready', ready)).status, 'ready');
  assert.equal(h.session.phase, 'awaiting_tips_close');
  assert.equal((await h.dismissTips(id)).status, 'playing');
  assert.equal((await h.action()).result.status, 'applied');
  assert.equal(h.actions.length, 1);
  const currentPlan = await h.tool('tactics', 'scapi_send', {
    to: 'operator', kind: 'plan', text: 'New mission plan', run_ref: run,
    goal_version: h.client.goalVersion, action_seq: h.client.actionSeq,
  });
  const handover = plan_id => h.tool('operator', 'scapi_accept_handover', {
    plan_id, run_ref: run, goal_version: h.client.goalVersion,
  });
  assert.equal((await handover('old-plan')).status, 'rejected');
  assert.equal((await handover(currentPlan.message_id)).status, 'accepted');
  assert.equal((await h.tool('tactics', 'scapi_send', h.request({episode_id: h.oldEpisode}))).status, 'rejected');
});

test('only a current structured Tactics intent restarts and two concurrent requests withdraw once', async t => {
  const h = await fixture(t);
  assert.equal((await h.tool('tactics', 'scapi_send', {to: 'interaction', kind: 'intent', text: 'Consider restarting.'})).status, 'queued');
  const suggestion = await h.playerArguments('要不要考虑重开？');
  assert.equal((await h.tool('interaction', 'scapi_player_command', {...suggestion, decision: 'withhold'})).status, 'withheld');
  assert.equal((await h.tool('tactics', 'scapi_send', h.request({kind: 'information'}))).status, 'rejected');
  assert.equal((await h.tool('tactics', 'scapi_send', h.request({run_ref: 'stale'}))).status, 'rejected');
  assert.deepEqual(h.trace, []);
  const request = h.request();
  await Promise.all([h.tool('tactics', 'scapi_send', request), h.tool('tactics', 'scapi_send', request)]);
  await settle();
  assert.deepEqual(h.trace, ['end', 'worker_exit', 'cu_open']);
  const navigation = h.deliveries.interaction.find(item => item.authorization === 'restart_mission_navigation');
  assert.equal(navigation.restart_source, 'tactics');
  const id = navigation.execution_id;
  assert.equal((await h.report(id, 'defeat_dialog')).authorization, 'restart_mission_acknowledge_defeat');
  assert.equal((await h.report(id, 'defeat_score', 'ack')).authorization, 'restart_mission_confirm_defeat_score');
  assert.ok(h.deliveries.interaction.every(item => !['defeat_recovery_acknowledge','defeat_recovery_restart'].includes(item.authorization)));
  assert.equal((await h.report(id, 'restart_gameplay', 'restart')).status, 'awaiting_role_readiness');
  const {id: challenge_id, generation} = h.session.challenge;
  assert.equal((await h.tool('operator', 'scapi_session_ready', {challenge_id, generation, run_ref: run, ready: true})).status, 'ready');
  assert.equal(h.session.phase, 'playing');
});

test('legacy restart reports give an exact correction without consuming the image, replaying a click, or binding', async t => {
  const h = await fixture(t, {tips: true});
  const {execution_id} = await h.tool('interaction', 'scapi_player_command', await h.playerArguments());
  const sceneTool = args => h.tool('interaction', 'scapi_session_observation', args);
  assert.equal((await h.report(execution_id, 'defeat_dialog')).authorization, 'restart_mission_acknowledge_defeat');
  const score = {...h.photograph('ack'), scene: 'defeat_score', input_confirmed: true};
  const stale = await sceneTool({...score, event: 'defeat_recovery_observed', execution_id: 'old-execution'});
  assert.equal(stale.reason, 'stale_or_unbound_player_execution');
  const result = await sceneTool({...score, event: 'defeat_recovery_observed', execution_id});
  assert.deepEqual([result.status, result.expected_event, result.execution_id, result.cu_generation,
    result.observation_id, result.expected_scenes],
    ['rejected', 'restart_mission_observed', execution_id, score.cu_generation, score.observation_id, ['defeat_score']]);
  assert.equal(h.session.actionsAllowed, false);
  assert.equal(h.session.phase, 'player_control');
  assert.equal(h.trace.includes('connected'), false);
  assert.equal(h.deliveries.interaction.some(item => item.authorization==='restart_mission_confirm_defeat_score'), false);
  assert.equal((await sceneTool({...score, event: result.expected_event, execution_id})).authorization,
    'restart_mission_confirm_defeat_score');
  const restart = {...h.photograph('score-confirm'), scene: 'restart_tips', input_confirmed: true};
  const recorded = {event: 'game_loaded', scene: 'tips', execution_id,
    observation_id: restart.observation_id, cu_generation: restart.cu_generation};
  assert.equal((await sceneTool({...recorded, execution_id: 'wrong'})).reason, 'stale_or_unbound_player_execution');
  assert.equal((await sceneTool({...recorded, execution_id: undefined})).reason, 'stale_or_unbound_player_execution');
  const correction = await sceneTool(recorded);
  assert.equal(correction.expected_event, 'restart_mission_observed');
  assert.ok(correction.expected_scenes.includes('restart_tips'));
  assert.equal(correction.observation_id, restart.observation_id);
  assert.equal(h.trace.includes('connected'), false);
  const mistaken = await sceneTool({...restart, event: 'unexpected_gameplay'});
  assert.equal(mistaken.expected_event, 'restart_mission_observed');
  assert.equal(mistaken.execution_id, execution_id);
  assert.equal(h.trace.includes('connected'), false);
  assert.equal((await sceneTool({...restart, event: mistaken.expected_event, execution_id})).status, 'awaiting_role_readiness');
  assert.equal(h.trace.filter(entry => entry==='connected').length, 1);
  const repeat = await sceneTool({...restart, event: 'unexpected_gameplay', execution_id});
  assert.equal(repeat.reason, 'fresh_bound_cu_image_required');
  assert.equal(h.session.actionsAllowed, false);
});

test('tactical restart leaves the player menu alone while a player can explicitly request restart there', async t => {
  const h = await fixture(t);
  const pause = await h.playerArguments('暂停。');
  assert.equal((await h.tool('interaction', 'scapi_player_command', {...pause, lifecycle_action: 'none'})).status, 'control_authorized');
  assert.equal(h.session.phase, 'player_control');
  await h.tool('tactics', 'scapi_send', h.request());
  await settle();
  assert.equal(h.trace.includes('end'), false);
  const args = await h.playerArguments();
  assert.equal((await h.tool('interaction', 'scapi_player_command', args)).authorization, 'restart_mission_navigation');
  assert.equal(h.trace.filter(entry => entry === 'end').length, 1);
});

test('cleanup failure leaves CU closed and Stop rejects a late confirmation', async t => {
  const failing = await fixture(t, {failEnd: true});
  const failed = await failing.tool('interaction', 'scapi_player_command', await failing.playerArguments());
  assert.equal(failed.reason, 'worker_cleanup_unverified');
  assert.deepEqual(failing.trace, ['end']);
  assert.equal(failing.cu.admission, false);

  const stopped = await fixture(t);
  const {execution_id: id} = await stopped.tool('interaction', 'scapi_player_command', await stopped.playerArguments());
  await stopped.report(id, 'restart_menu');
  assert.equal((await stopped.report(id, 'restart_confirmation', 'menu')).authorization, 'restart_mission_confirm');
  stopped.session.stop();
  stopped.client.stopped = true;
  await stopped.cu.release();
  assert.equal((await stopped.report(id, 'restart_gameplay', 'late')).status, 'rejected');
  assert.equal(stopped.trace.includes('connected'), false);
});

test('new worker episode and the StarCraft process identity are both required', async t => {
  for (const option of [{preparationProof: false}, {sameProcess: false}]) {
    const h = await fixture(t, option);
    const {execution_id: id} = await h.tool('interaction', 'scapi_player_command', await h.playerArguments());
    assert.equal((await h.report(id, 'restart_menu')).authorization, 'restart_mission_select');
    await h.report(id, 'restart_gameplay', 'confirm');
    assert.equal(h.session.phase, 'fault');
    assert.equal(h.session.actionsAllowed, false);
    assert.equal(h.trace.includes('release'), false);
  }
});

test('native CU image receipts distinguish successful single clicks from failure, double click and stale generation', async () => {
  const lifecycle = new ComputerUseLifecycle({emit() {}, spawnOriginal() {}});
  lifecycle.checkpoint = async () => {};
  Object.assign(lifecycle, {state: 'ready', admission: true, generation: 1});
  const send = async (name, status, args = {}) => {
    lifecycle.requestOriginal = async () => ({content: [
      {type: 'text', text: JSON.stringify({status})}, {type: 'image', data: 'AQ=='},
    ]});
    await lifecycle.handle({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name, arguments: args}});
    return lifecycle.status().lastImageReceipt;
  };
  assert.equal((await send('starcraft_screenshot', 'captured')).confirmed_click_id, undefined);
  const click = (await send('starcraft_click', 'clicked')).confirmed_click_id;
  assert.ok(click);
  assert.equal((await send('starcraft_screenshot', 'captured')).confirmed_click_id, click);
  assert.equal((await send('starcraft_click', 'clicked', {double_click: true})).confirmed_click_id, undefined);
  assert.equal((await send('starcraft_click', 'failed')).confirmed_click_id, undefined);
  await send('starcraft_click', 'clicked');
  lifecycle.admission = false;
  await lifecycle.enable({generation: 2, phase: 'player_control', reason: 'fixture', episodeId: 'new'});
  assert.equal((await send('starcraft_screenshot', 'captured')).confirmed_click_id, undefined);
});

test('identical native ticket fields across workers still require the new Host ticket scope', async () => {
  const selection = {...identity, generation: 1, count: 1};
  const button = {...selection, card_generation: 1, slot: 1};
  const requests = [];
  const base = {async request(value) {
    requests.push(value);
    return {id: requests.length, result: {status: 'observed', selection, buttons: [{button}]}};
  }};
  const old = new SerializedTransport(base);
  const current = new SerializedTransport(base, {ticketScope: 'replacement-worker'});
  const later = new SerializedTransport(base, {ticketScope: 'later-worker'});
  const select = {op: 'select_at', args: {x: 25, y: 20}};
  const before = await old.request(select);
  const after = await current.request(select);
  assert.deepEqual(before.result.selection, selection);
  const currentSelection = after.result.selection;
  const currentButton = after.result.buttons[0].button;
  assert.deepEqual(currentSelection, {...selection, host_ticket_scope: 'replacement-worker'});
  const move = ticket => ({op: 'move_selected', args: {ticket, x: 30, y: 31}});
  assert.equal((await current.request(move(before.result.selection))).result.reason, 'stale_episode_ticket');
  assert.equal((await later.request(move(currentSelection))).result.reason, 'stale_episode_ticket');
  assert.equal((await current.request({op: 'activate_button', args: {button}})).result.reason, 'stale_episode_ticket');
  const chain = steps => ({op: 'action_chain', args: {steps}});
  assert.equal((await current.request(chain([move(selection)]))).result.reason, 'stale_episode_ticket');
  assert.equal(requests.length, 2);
  assert.equal((await current.request(chain([move(currentSelection), {op: 'activate_button', args: {button: currentButton}}]))).result.status, 'observed');
  assert.deepEqual(requests.at(-1), chain([move(selection), {op: 'activate_button', args: {button}}]));
});

test('automatic Operator selection and command card carry the same ticket scope as action replies', async t => {
  const h = await fixture(t);
  const selection = {...identity, generation: 1, count: 1};
  const button = {...selection, card_generation: 1, slot: 1};
  const wire = JSON.stringify([{type: 'information', run_ref: run, records: [
    {source: 'current_selection', result: {selection}},
    {source: 'command_card', result: {buttons: [{button}]}},
  ]}]);
  let delivered;
  await h.client.fanout(wire, async input => { delivered = JSON.parse(input); }, {ticketScope: 'new-worker'});
  assert.equal(delivered[0].records[0].result.selection.host_ticket_scope, 'new-worker');
  assert.equal(delivered[0].records[1].result.buttons[0].button.host_ticket_scope, 'new-worker');
  assert.equal(selection.host_ticket_scope, undefined);
});

test('normal Tactics digest and context recovery carry the current episode and goal required by restart routing', async t => {
  const h = await fixture(t);
  const tactics = h.client.roles.tactics;
  tactics.deliver = async (messages, options) => {
    const digest = options?.appendTacticsDigest?.();
    if (digest) messages = [...messages, digest.message];
    h.deliveries.tactics.push(...messages);
    return {status: 'accepted', turnId: 'tactics-turn'};
  };
  h.client.tacticsDigest.runRef = run;
  h.client.tacticsDigest.takeDigest = args => args.preview || {knowledgeUpdates: [], result: {}, commit() {}};
  h.client.queueTacticsDigest([], null);
  const digest = h.deliveries.tactics.find(item => item.records?.some(record => record.source==='tactics_macro_digest'));
  assert.equal(digest.episode_id, h.session.episodeId);
  assert.equal(digest.goal_version, h.client.goalVersion);
  assert.equal(digest.run_ref, run);
  h.client.deliverRoleRecovery('tactics', tactics, {episodeId: h.session.episodeId, generation: 'recovery', run});
  const recovery = h.deliveries.tactics.find(item => item.type === 'role_recovery');
  assert.equal(recovery.episode_id, h.session.episodeId);
  assert.equal(recovery.goal_version, h.client.goalVersion);
  assert.equal(recovery.run_ref, run);
});

test('explicit mission restart can observe a score that already replaced the dialog, then needs a real new OK', async t => {
  const h = await fixture(t);
  const {execution_id} = await h.tool('interaction', 'scapi_player_command', await h.playerArguments());
  assert.equal((await h.report(execution_id, 'defeat_dialog')).authorization, 'restart_mission_acknowledge_defeat');
  const score = {execution_id, event:'restart_mission_observed', scene:'defeat_score',
    input_confirmed:false, ...h.photograph()};
  const report = fields => h.tool('interaction','scapi_session_observation',{...score,...fields});
  assert.equal((await report({observation_id:'stale'})).status, 'rejected');
  assert.equal((await report()).authorization, 'restart_mission_confirm_defeat_score');
  assert.equal((await report()).status, 'rejected');
  assert.equal((await report({...h.photograph(),scene:'restart_gameplay'})).status, 'rejected');
  assert.equal((await h.report(execution_id,'restart_gameplay','new-ok')).status,'awaiting_role_readiness');
  assert.equal(h.session.actionsAllowed,false);
});
