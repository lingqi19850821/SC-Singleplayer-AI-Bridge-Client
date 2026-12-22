import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm, utimes, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as settle} from 'node:timers/promises';
import test from 'node:test';
import {rolePrompt, roleTools} from '../protocol.mjs';
import {ThreeRoleClient, SerializedTransport} from '../coordinator.mjs';
import {ComputerUseLifecycle, createPrivateLifecycleControl, connectLifecycleControl, NATIVE_CU_TOOLS}
  from '../computer_use_lifecycle.mjs';

const run = 'current:1';
const identity = {pid: 111, process_creation: '133969114204560347', epoch: 1};
const readyArgs = ch => ({challenge_id: ch.id, generation: ch.generation, run_ref: ch.run, ready: true});

// Real Host tool routing, Operator driver, save-context store and supervisor.
// Only the game, CU, model deliveries and outer RPC are test doubles.
async function fixture(t, lifecycle = null) {
  const root = await mkdtemp(join(tmpdir(), 'scapi-menu-resume-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const saves = join(root, 'saves'), profile = join(saves, 'Pilot');
  await mkdir(profile, {recursive: true});
  let image = 0, call = 0;
  const calls = new Map(), actions = [], trace = [];
  const messages = {interaction: [], operator: [], tactics: []};
  const cu = lifecycle ?? {
    generation: 0, state: 'released', admission: false,
    async enable({episodeId, phase}) {
      // Production reuses the CU generation and last image while admission is open.
      if (!this.admission) this.generation++;
      Object.assign(this, {episodeId, phase, state: 'ready', admission: true});
      return this.status();
    },
    async release() {
      this.admission = false;
      this.state = 'released';
      await this.onRelease?.();
      return this.status();
    },
    async status() { return {...this}; },
  };
  const game = {
    session: {...identity}, capture_generation: 4, menu: false, protected: false,
    frozen: null, held: null, owned: false, armed: true,
    state() {
      return {status: 'healthy', run_ref: run, session: {...this.session},
        capture_generation: this.capture_generation, control: this.menu ? 'paused' : 'player',
        paused: this.menu, menu_open: this.menu, handoff_pause_owned: this.owned,
        api_healthy: true, capture_healthy: true, startup_complete: true, information_pending: false,
        role_protection_blocked: this.protected, actions_armed: this.armed, compaction_blocked: false,
        visible_phase: {available: true, fresh: true, phase: this.menu ? 'paused' : 'playing'},
        menu_state: {active: true, control: this.menu ? 'paused' : 'player', paused: this.menu, menu_open: this.menu},
        gameplay_allowed: this.armed, handoff_held: !this.armed};
    },
    async sessionControl({phase, generation, run_ref}) {
      trace.push(phase);
      assert.equal(run_ref, run);
      if (phase === 'freeze') {
        this.armed = false;
        this.frozen = generation;
        this.owned = false;
        return {...this.state(), status: 'frozen', generation, player_control_owned: true,
          actions_frozen: true, in_flight: 0};
      }
      if (phase === 'player_control_observe') {
        assert.equal(this.frozen, generation);
        const result = {...this.state(), status: 'observed', generation, player_control_owned: true};
        await this.probe?.();
        return result;
      }
      if (phase === 'hold') {
        assert.notEqual(generation, this.frozen);
        this.frozen = null;
        this.held = generation;
        this.armed = false;
        if (!this.menu) this.menu = this.owned = true;
        return {...this.state(), status: 'held', generation};
      }
      if (phase === 'health') return {...this.state(), generation};
      assert.equal(phase, 'release');
      assert.equal(generation, this.held);
      assert.equal((await cu.status()).admission, false);
      assert.equal(this.protected, false);
      assert.ok(!this.menu || this.owned, 'never close a player or external menu');
      this.armed = true;
      this.menu = this.owned = false;
      return {...this.state(), status: 'released', generation};
    },
    async request(command) {
      assert.ok(this.armed && !this.menu);
      actions.push({generation: this.held, ...command});
      return {type: 'response', id: actions.length, result: {status: 'applied', camera: command.args}};
    },
  };
  const client = new ThreeRoleClient({
    rpc: {respond(id, {contentItems}) { calls.get(id)(JSON.parse(contentItems[0].text)); }},
    store: {async append() {}},
    computerUse: {backend: 'native', lifecycle: cu}, saveDir: saves, saveContextDir: join(root, 'contexts'),
  });
  client.runtimeRoot = root;
  client.startPhaseObservation = () => {};
  client.runRef = run;
  client.gameConfigurationReady = true;
  const accept = role => async input => {
    const payload = typeof input === 'string' ? JSON.parse(input) : input;
    messages[role].push(...payload);
    if (role === 'tactics' && payload.some(message => message.type === 'player_command'))
      await game.tacticsDelivery;
    if (role === 'operator' && payload.some(message => message.type === 'session_readiness_request'))
      await game.operatorDelivery;
    return {status: 'accepted'};
  };
  for (const role of Object.keys(messages)) {
    client.bindings.set(role, role);
    client.roles[role] = {threadId: role, phase: 'active', deliver: accept(role)};
  }
  const binding = client.createOperatorBinding({thread: {id: 'operator'}, instructionSources: []}, {});
  client.operatorRpc = binding.facade;
  client.roles.operator = binding.role;
  client.operator = Object.assign(binding.driver, {hostRun: run, transport: new SerializedTransport(game),
    transportReady: Promise.resolve(), deliver: accept('operator')});
  client.createSessionSupervisor();
  const s = client.session;
  Object.assign(s, {phase: 'playing', actionsAllowed: true, runRef: run, health: game.state()});
  function tool(role, name, args) {
    const id = ++call;
    return new Promise(resolve => {
      calls.set(id, resolve);
      client.receive({id, method: 'item/tool/call', params: {threadId: role, tool: name, arguments: args}});
    }).finally(() => calls.delete(id));
  }
  const command = args => tool('interaction', 'scapi_player_command', args);
  const observe = args => tool('interaction', 'scapi_session_observation', args);
  const action = () => tool('operator', 'scapi_action', {op: 'camera', args: {x: 20, y: 30}});
  const ready = (ch = s.challenge, role = 'operator') => tool(role, 'scapi_session_ready', readyArgs(ch));
  const compact = state => client.receive({method: 'item/' + state, params: {threadId: 'operator',
    turnId: 'turn', item: {id: 'compact', type: 'contextCompaction'}}});
  async function request(source_text) {
    await s.playerMessage(source_text);
    return {command_request_id: s.playerCommandRequest().command_request_id, source_text,
      decision: 'execute', control: 'computer_use', executor: 'interaction', task_text: source_text};
  }
  function photo() {
    cu.lastImageReceipt = {id: 'image-' + ++image, generation: cu.generation, has_image: true};
    return {observation_id: cu.lastImageReceipt.id, cu_generation: cu.generation};
  }
  async function open(text, extra = {}) {
    const args = {...await request(text), ...extra};
    const grant = await command(args);
    assert.equal(grant.status, 'control_authorized', JSON.stringify(grant));
    return {...args, execution_id: grant.execution_id};
  }
  async function holdMenu(save) {
    if (save) {
      await writeFile(join(profile, 'now.sng'), 'fixture');
      const result = await tool('interaction', 'scapi_save_context',
        {action: 'record_save', save_name: 'now', profile_name: 'Pilot'});
      assert.equal(result.status, 'recorded', JSON.stringify(result));
      assert.equal(s.execution.savedGame, true);
    }
    game.menu = true;
    photo();
  }
  async function pause(save = false, text = save ? '存一份，然后保持暂停。' : '请先暂停。') {
    const task = await open(text);
    await holdMenu(save);
    return task;
  }
  const api = (task, executor = 'operator') => command({...task, control: 'api', executor});
  const report = ({execution_id}, image = photo()) => observe({event: 'playing_observed', execution_id, ...image});
  async function resume(text = '继续。', extra = {}) {
    const task = await open(text, extra);
    game.menu = false;
    const result = await report(task);
    assert.equal(result.status, 'awaiting_role_readiness', JSON.stringify(result));
    return task;
  }
  return {client, s, game, cu, profile, trace, messages, actions, command, observe, ready, compact, action,
    request, photo, open, pause, holdMenu, api, report, resume, tool};
}

for (const [save, text] of [[false, '继续'], [true, '把菜单关掉，接着打。提醒战术组留意东侧。']]) {
  test((save ? 'saved' : 'plain') + ' player pause survives chat; explicit resume needs only current Operator', async t => {
    const h = await fixture(t), {s, game, messages} = h;
    const old = await h.pause(save);
    assert.equal((await h.command({...await h.request('先别继续。为什么还在菜单？'), decision: 'withhold'})).status,
      'withheld');
    assert.ok(game.menu && !game.armed && !s.actionsAllowed);
    assert.equal((await h.action()).reason, 'session_gameplay_not_released');
    h.client.roles.tactics.phase = 'compacting';
    const resumed = await h.resume(text, save ? {notify_roles: ['tactics'], notification_text: '留意东侧'} : {});
    assert.notEqual(old.execution_id, resumed.execution_id);
    assert.deepEqual(s.challenge?.requiredRoles, ['operator']);
    const challenge = s.challenge;
    assert.equal((await h.api(old)).status, 'rejected');
    assert.equal((await h.ready(challenge, 'tactics')).status, 'rejected');
    assert.equal((await h.ready()).status, 'ready');
    assert.ok(game.menu && game.owned && !game.armed && h.cu.admission, 'ready alone cannot grant API');
    const slow = Promise.withResolvers();
    game.tacticsDelivery = slow.promise;
    const continuation = h.api(resumed, save ? 'tactics' : 'operator');
    await settle();
    try {
      assert.equal(s.phase, 'playing', 'Tactics delivery may still be pending');
      assert.ok(!game.menu && game.armed && !h.cu.admission);
      assert.equal((await h.action()).result.status, 'applied');
      assert.equal(h.actions[0].generation, challenge.generation);
    } finally { slow.resolve(); }
    await continuation;
    assert.equal(messages.tactics.filter(m => m.type === 'session_readiness_request').length, 0);
    assert.equal(messages.tactics.filter(m => m.type === 'player_notice').length, save ? 1 : 0);
    assert.equal(messages.tactics.filter(m => m.type === 'player_command').length, save ? 1 : 0);
    assert.equal(h.trace.filter(p => p === 'release').length, 1);
    assert.equal((await h.ready(challenge)).status, 'rejected');
  });
}

test('API continuation before Operator ready reuses the challenge without waiting for Tactics or an old receipt', async t => {
  const h = await fixture(t);
  await h.pause();
  const task = await h.resume('Resume when ready and pass the new objective to Tactics.');
  const original = h.s.challenge;
  assert.deepEqual(original.requiredRoles, ['operator']);
  const slow = Promise.withResolvers();
  h.game.tacticsDelivery = slow.promise;
  const continuation = h.api(task, 'tactics');
  await settle();
  try {
    assert.equal(h.s.challenge, original);
    assert.ok(!h.game.armed && h.game.menu);
    await h.s.rolePreparing('tactics');
    assert.equal(h.s.challenge, original);
    await h.ready();
    assert.equal(h.s.phase, 'playing');
    assert.equal(h.messages.tactics.filter(m => m.type === 'player_command').length, 1);
    await h.pause();
    const second = await h.resume('接着来吧');
    assert.equal((await h.ready(original)).status, 'rejected');
    assert.equal((await h.api(task)).status, 'rejected');
    assert.ok(!h.game.armed);
    await h.api(second);
    await h.ready();
    assert.ok(h.game.armed);
  } finally { slow.resolve(); }
  await continuation;
});

test('a compound pause, inspect and resume command stays on the same execution and fresh gameplay receipt', async t => {
  const h = await fixture(t);
  const task = await h.open('暂停看任务目标，再回游戏继续。');
  h.game.menu = true;
  assert.equal((await h.report(task)).status, 'rejected');
  assert.ok(h.game.menu && !h.game.armed);
  h.game.menu = false;
  await h.report(task);
  assert.deepEqual(h.s.challenge.requiredRoles, ['operator']);
  assert.equal((await h.s.connectObservedGame()).status, 'rejected');
  await h.api(task);
  await h.ready();
  assert.equal(h.s.phase, 'playing');
});

test('a direct save that did not request a continuing pause retains the existing checkpoint return', async t => {
  const h = await fixture(t);
  const task = await h.pause(true, '存一份以后直接继续。');
  h.game.menu = false;
  assert.equal((await h.api(task)).status, 'awaiting_role_readiness');
  assert.deepEqual(h.s.challenge.requiredRoles, ['operator']);
  await h.ready();
  assert.equal(h.s.phase, 'playing');
  assert.equal((await h.action()).result.status, 'applied');
});

async function loadHandoff(h, tactical = true) {
  const {s, game} = h;
  s.game.endEpisode = async () => ({native_cleanup_verified: true, worker_exit_verified: true});
  const load = tactical ? await s.startTacticalLoad({request_message_id: 'tactical', save_name: 'old'}) :
    await h.command({...await h.request('读旧档'), lifecycle_action: 'load_save'});
  assert.equal(load.status, 'control_authorized', JSON.stringify(load));
  // The new worker has a distinct epoch. Bind and actually hold the new game.
  game.session.epoch++;
  game.armed = false;
  const ack = await h.observe({event: 'game_loaded', scene: 'gameplay', execution_id: load.execution_id,
    ...await h.photo()});
  assert.equal(ack.status, 'awaiting_role_readiness', JSON.stringify(ack));
  assert.ok(game.owned && game.menu);
  assert.deepEqual(s.challenge.requiredRoles, ['operator']);
  return s.challenge;
}

test('player takes the verified load menu during handoff and resumes this game with Operator only', async t => {
  for (const tactical of [true, false]) {
    const h = await fixture(t), old = await loadHandoff(h, tactical);
    await h.open('存一下然后保持暂停', {lifecycle_action: 'none'});
    assert.equal((await h.ready(old)).status, 'rejected');
    await h.holdMenu(true);
    assert.ok(h.game.menu && !h.game.armed && !h.game.owned);
    const task = await h.resume();
    assert.deepEqual(h.s.challenge.requiredRoles, ['operator']);
    assert.equal((await h.ready(old)).status, 'rejected');
    await h.api(task);
    await h.ready();
    assert.equal(h.s.phase, 'playing');
    assert.equal((await h.action()).result.status, 'applied');
    assert.equal(h.trace.filter(x => x === 'release').length, 1);
  }
});

// Exercise the real, authenticated local CU proxy/controller, including the
// asynchronous Host callbacks. The original game process and inputs are fake.
async function savePauseFixture(t, {load = false, existing = false} = {}) {
  const controller = await createPrivateLifecycleControl();
  const h = await fixture(t, controller), events = [], inputs = [], responses = new Map();
  h.client.on('event', event => { if (event.event === 'assistant') events.push(event); });
  const file = join(h.profile, 'current.sng');
  if (existing) await writeFile(file, 'old');
  const game = h.game;
  let nextId = 0;
  const image = {type: 'image', mimeType: 'image/png', data: 'fixture'};
  const response = (payload, captured = true) => ({content: [
    {type: 'text', text: JSON.stringify(payload)}, ...(captured ? [image] : [])]});
  const lifecycle = new ComputerUseLifecycle({emit: value => responses.set(value.id, value),
    spawnOriginal: async ({onMessage}) => ({
      send(message) {
        const handle = async () => {
          if (message.method === 'initialize') return {};
          if (message.method === 'tools/list') return {tools: NATIVE_CU_TOOLS.map(name => ({name, inputSchema: {type: 'object'}}))};
          const {name, arguments: args} = message.params;
          if (name === 'starcraft_screenshot') return response({status: 'captured'});
          if (name === 'starcraft_briefing_record_stop') return response({status: 'idle'}, false);
          inputs.push({name, args});
          const shot = {status: 'captured'};
          if (name === 'starcraft_type_text') return response({status: 'sent', after_screenshot: shot});
          if (name === 'starcraft_click') {
            if (args.expected_target) await game.save();
            return response({status: game.clickUnknown ? 'unknown' : 'clicked',
              first_click: {status: 'clicked', sent: 2}, after_screenshot: shot}, !game.noImage);
          }
          if (name === 'starcraft_key') {
            await game.key();
            return response({status: game.keyUnknown ? 'failed' : 'sent', after_screenshot: shot});
          }
          throw new Error('unexpected input');
        };
        if (message.id !== undefined) void handle().then(
          result => onMessage({id: message.id, result}),
          error => onMessage({id: message.id, error: {message: error.message}}));
      },
      async stop() { return {verified: true, remaining: []}; },
    })});
  async function rpc(method, params) {
    const id = ++nextId;
    await lifecycle.handle({jsonrpc: '2.0', id, method, params});
    const reply = responses.get(id);
    assert.ok(reply);
    return reply.error ? {error: reply.error.message} :
      reply.result.content ? JSON.parse(reply.result.content[0].text) : reply.result;
  }
  const tool = (name, args = {}) => rpc('tools/call', {name, arguments: args});
  await controller.enable({phase: 'menu', episodeId: h.s.episodeId, reason: 'bootstrap'});
  const link = connectLifecycleControl({...controller, lifecycle});
  t.after(async () => { await controller.close(); link.close(); });
  await link.ready;
  await rpc('initialize', {clientInfo: {name: 'fixture'}});
  await controller.release();
  h.photo = async () => {
    await tool('starcraft_screenshot');
    const {observation} = await h.observe({event: 'current_observation'});
    return {observation_id: observation.id, cu_generation: observation.generation};
  };
  const text = '请保存当前进度并保持暂停。';
  const target = {save_name: 'current', profile_name: 'Pilot'};
  const fields = {lifecycle_action: 'none', save_and_pause: {...target, evidence_text: text}};
  let command;
  if (load === 'binding') {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    h.s.game.endEpisode = async () => ({native_cleanup_verified: true, worker_exit_verified: true});
    const loadGrant = await h.s.startTacticalLoad({request_message_id: 'tactical', save_name: 'old'});
    const previousLoad = h.s.onLoad;
    h.s.onLoad = async input => { entered.resolve(); await release.promise; return previousLoad(input); };
    game.session.epoch++;
    game.armed = false;
    const loading = h.observe({event: 'game_loaded', scene: 'gameplay', execution_id: loadGrant.execution_id,
      ...await h.photo()});
    await entered.promise;
    assert.equal(h.s.phase, 'binding');
    assert.equal(h.s.runRef, null);
    const pending = h.open(text, fields);
    await settle();
    assert.ok(!h.trace.includes('freeze'));
    release.resolve();
    assert.equal((await loading).status, 'awaiting_role_readiness');
    command = await pending;
  } else {
    if (load) h.previous = await loadHandoff(h);
    command = await h.open(text, fields);
  }
  game.menu = true;
  game.save = async () => { await writeFile(file, 'new state'); game.menu = false; };
  game.key = async () => { game.menu = true; };
  const binding = {execution_id: command.execution_id, ...target};
  const mark = {...binding, scene: 'save_game', dialog_save_name: 'current',
    observation_id: (await h.photo()).observation_id};
  const click = (extra = {}) => tool('starcraft_click', {x: 170, y: 280, save_confirmation: {...mark, ...extra}});
  const save = args => h.tool('interaction', 'scapi_save_context', {...binding, ...args});
  const check = async scene => {
    mark.observation_id = (await h.observe({event: 'current_observation'})).observation.id;
    return save({...mark, action: 'check_save', scene});
  };
  return {...h, events, inputs, click, command, mark, tool, save, check, file, lifecycle};
}

test('save-pause click pauses before returning, then a fresh resume after tactical load needs only Operator', async t => {
  const h = await savePauseFixture(t, {load: true});
  const {game, s} = h;
  assert.equal((await h.ready(h.previous)).status, 'rejected');
  const reply = await h.click();
  assert.equal(reply.save_and_pause?.status, 'paused', JSON.stringify(reply));
  assert.ok(reply.save_and_pause.pause_confirmed && reply.save_and_pause.save_confirmed);
  assert.deepEqual(h.inputs.map(x => x.name), ['starcraft_click', 'starcraft_key']);
  assert.equal(h.inputs[1].args.key, 'f10');
  for (const {args} of h.inputs) assert.deepEqual(args.expected_target,
    {pid: identity.pid, process_creation: identity.process_creation});
  assert.ok(game.menu && !game.armed && !s.actionsAllowed);
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].phase, 'final_answer');
  assert.equal(h.events[0].role, 'interaction');
  assert.equal(h.events[0].source, 'session_supervisor');
  assert.deepEqual(h.events[0].save_pause, {save_name: 'current', save_confirmed: true, pause_confirmed: true});
  assert.match(h.events[0].text, /保存「current」并暂停/);
  assert.equal((await h.save({action: 'record_save'})).status, 'recorded');
  assert.equal((await h.click()).error, 'CU_SAVE_PAUSE_INPUT_CLOSED');
  assert.equal((await h.tool('starcraft_key', {key: 'f10'})).error, 'CU_SAVE_PAUSE_INPUT_CLOSED');
  assert.equal((await h.api(h.command)).reason, 'save_pause_requires_new_player_resume');
  assert.equal(h.inputs.length, 2);
  const task = await h.open('继续打。');
  game.menu = false;
  const loaded = await h.report(task, await h.photo());
  assert.equal(loaded.status, 'awaiting_role_readiness', JSON.stringify(loaded));
  assert.deepEqual(s.challenge.requiredRoles, ['operator']);
  assert.equal((await h.ready(h.previous)).status, 'rejected');
  const api = await h.api(task);
  const ready = await h.ready();
  const action = await h.action();
  assert.equal(action.result?.status, 'applied', JSON.stringify({api,ready,action,state:s.status()}));
  assert.ok(!game.menu && game.armed);
});

test('save-pause needs an explicit bound decision, exact fresh dialog and name, not keywords or ordinary clicks', async t => {
  const base = await fixture(t);
  const args = await base.request('保存并暂停是什么意思？');
  assert.equal((await base.command({...args, save_and_pause: {save_name: 'slot', evidence_text: '请执行'}})).reason,
    'invalid_save_pause_request');
  assert.equal((await base.command({...args, decision: 'withhold'})).status, 'withheld');
  assert.equal(base.trace.length, 0);
  const h = await savePauseFixture(t);
  for (const extra of [{execution_id: 'other'}, {save_name: 'other'}, {profile_name: 'other'},
    {dialog_save_name: 'other'}, {observation_id: 'stale'}, {scene: 'overwrite_confirmation'}])
    assert.ok((await h.click(extra)).error);
  assert.equal(h.inputs.length, 0);
  const ordinary = await h.tool('starcraft_click', {x: 60, y: 70});
  assert.equal(ordinary.save_and_pause, undefined);
  assert.equal(h.inputs.length, 1);
  assert.equal((await h.click()).error, 'CU_SAVE_CONFIRMATION_UNBOUND');
  const {observation_id} = await h.photo();
  await writeFile(h.file, 'unrelated change before Save');
  assert.equal((await h.click({observation_id})).error, 'save_pause_target_changed');
  assert.equal(h.inputs.length, 1);
  assert.equal(h.events.length, 0);
});

test('save-pause requires the bound confirmation after entry, without guessing an arbitrary click or Enter', async t => {
  const h = await savePauseFixture(t);
  await h.tool('starcraft_type_text', {text: 'current', clear_backspaces: 8});
  assert.equal((await h.tool('starcraft_click', {x: 180, y: 201})).error, 'CU_SAVE_CONFIRMATION_REQUIRED');
  assert.equal((await h.tool('starcraft_key', {key: 'enter'})).error, 'CU_SAVE_CONFIRMATION_REQUIRED');
  assert.equal((await h.tool('starcraft_key', {key: 'Return'})).error, 'CU_SAVE_CONFIRMATION_REQUIRED');
  assert.equal(h.inputs.length, 1);
  const {observation} = await h.observe({event: 'current_observation'});
  const result = await h.click({observation_id: observation.id});
  assert.equal(result.save_and_pause?.status, 'paused');
  assert.equal(h.inputs.length, 3);
});

test('save-pause during load binding waits for the worker and handles a delayed file with 1.05 observer receipts', async t => {
  const h = await savePauseFixture(t, {load: 'binding'});
  const {game} = h;
  const original = game.state.bind(game);
  game.state = () => ({...original(), visible_phase: {available: false, fresh: true, reason: 'visible_boundary_unverified'}});
  const later = Promise.withResolvers();
  game.save = async () => {
    game.menu = false;
    setTimeout(() => later.resolve(writeFile(h.file, 'new')), 20);
  };
  const result = await h.click();
  await later.promise;
  assert.equal(result.save_and_pause?.status, 'paused', JSON.stringify(result));
  assert.equal(h.trace.filter(x => x === 'freeze').length, 1);
  assert.equal(h.inputs.length, 2);
  assert.ok(game.menu && !game.armed);
});

test('save-pause keeps modal Save and overwrite separate from the root Game Menu and guards the retry', async t => {
  const h = await savePauseFixture(t, {existing: true});
  const {game} = h;
  const originalState = game.state.bind(game), originalSave = game.save;
  let dialog = true;
  game.state = () => {
    const state = originalState();
    if (dialog) state.menu_open = state.menu_state.menu_open = false;
    return state;
  };
  game.save = async () => {};
  assert.equal((await h.click()).save_and_pause.status, 'check_save');
  assert.equal((await h.save({action: 'record_save'})).reason, 'save_file_not_updated');
  assert.equal((await h.check('save_game')).next, 'retry_save');
  assert.equal((await h.click({save_name: 'other'})).error, 'save_pause_target_mismatch');
  assert.equal((await h.click()).save_and_pause.status, 'check_save');
  assert.equal((await h.check('overwrite_confirmation')).next, 'verify_overwrite');
  assert.equal((await h.click()).error, 'save_pause_click_not_authorized');
  assert.equal(h.inputs.length, 2);
  game.save = async () => { dialog = false; await originalSave(); };
  const reply = await h.click({scene: 'overwrite_confirmation'});
  assert.equal(reply.save_and_pause?.status, 'paused', JSON.stringify(reply));
  assert.equal(h.inputs.filter(i => i.name === 'starcraft_key').length, 1);
  assert.equal((await h.save({action: 'record_save', execution_id: 'wrong'})).status, 'rejected');
  assert.equal((await h.save({action: 'record_save'})).status, 'recorded');
  await writeFile(h.file, 'another unrelated write');
  assert.equal((await h.save({action: 'record_save'})).reason, 'save_pause_target_changed');
});

test('save-pause does not toggle an open menu and does not confuse a modal pause with Game Menu', async t => {
  for (const modal of [true, false]) {
    const h = await savePauseFixture(t);
    h.game.save = async () => {
      await writeFile(h.file, 'saved');
      if (!modal) return;
      const original = h.game.state.bind(h.game);
      h.game.state = () => {
        const state = original();
        state.menu_open = state.menu_state.menu_open = false;
        return state;
      };
    };
    const {save_and_pause: actual} = await h.click();
    assert.equal(actual.save_confirmed, true);
    assert.equal(actual.pause_confirmed, !modal);
    assert.equal(h.inputs.length, 1);
    assert.equal(h.events.length, 1);
    assert.equal(h.events[0].save_pause.pause_confirmed, !modal);
    assert.ok(!h.game.armed);
  }
});

test('save-pause needs observed gameplay and actual post-key pause, without replaying unknown input', async t => {
  for (const fault of ['script', 'terminal', 'noImage', 'clickUnknown', 'keyUnknown', 'keyIgnored', 'changedIdentity']) {
    const h = await savePauseFixture(t), {game} = h;
    const save = game.save;
    game.save = async () => {
      await save();
      if (fault === 'changedIdentity') game.session.process_creation = '133969114204560348';
      if (fault === 'script' || fault === 'terminal') {
        const original = game.state.bind(game);
        game.state = () => {
          const state = original();
          if (fault === 'script') state.control = state.menu_state.control = 'script';
          else state.visible_phase.phase = 'victory_visible';
          return state;
        };
      }
    };
    game[fault] = true;
    game.key = async () => {};
    const {save_and_pause: actual} = await h.click();
    assert.equal(actual?.pause_confirmed, false, fault);
    assert.equal(actual.save_confirmed, fault !== 'clickUnknown', fault);
    assert.equal(h.events.length, 1);
    assert.equal(h.events[0].save_pause.pause_confirmed, false);
    assert.equal((await h.click()).error, 'CU_SAVE_PAUSE_INPUT_CLOSED');
    assert.equal(h.inputs.length, fault.startsWith('key') ? 2 : 1, fault);
    assert.equal(h.trace.includes('release'), false);
    assert.ok(!game.armed);
  }
});

test('save-pause supersession, Stop and concurrent click never replay the old input or release the game', async t => {
  for (const cancel of ['stop', 'supersede', 'release']) {
    const h = await savePauseFixture(t);
    const saved = Promise.withResolvers(), unblock = Promise.withResolvers(), original = h.game.save;
    h.game.save = async () => { await original(); saved.resolve(); await unblock.promise; };
    const input = h.click();
    await saved.promise;
    try {
      assert.equal((await h.click()).error, 'CU_SAVE_PAUSE_INPUT_CLOSED');
      if (cancel === 'stop') h.s.stop();
      if (cancel === 'supersede') await h.open('只查看画面');
      if (cancel === 'release') await h.cu.release({phase: 'stopped'});
    } finally { unblock.resolve(); }
    const result = await input;
    assert.ok(result.error || result.save_and_pause?.status === 'rejected');
    assert.equal(h.inputs.length, 1, cancel);
    assert.equal(h.events.length, 0);
    assert.equal(h.trace.includes('release'), false);
    assert.ok(!h.game.armed);
  }
});

test('unowned or changed handoff menu cannot transfer to a player save-pause', async t => {
  for (const fault of ['ownership', 'identity', 'compaction']) {
    const h = await fixture(t);
    const old = await loadHandoff(h);
    if (fault === 'ownership') h.game.owned = false;
    if (fault === 'identity') h.game.capture_generation++;
    if (fault === 'compaction') h.client.operator.protection = {phase: 'compacting'};
    const result = await h.command({...await h.request('存档并暂停'),
      save_and_pause: {save_name: 'slot', evidence_text: '存档并暂停'}});
    assert.equal(result.reason, 'load_menu_ownership_unconfirmed', fault);
    assert.ok(!h.cu.admission && h.game.menu && !h.game.armed);
    assert.equal((await h.ready(old)).status, 'rejected');
    assert.equal(h.trace.includes('freeze'), false);
  }
});

test('pre-existing Operator protection defers ordinary CU without touching the native menu', async t => {
  const h = await fixture(t);
  const request = await h.request('暂停一下');
  h.client.operator.protection = {phase: 'compacting'};
  assert.equal((await h.command(request)).status, 'waiting_for_operator_compaction');
  assert.ok(!h.cu.admission && h.trace.length === 0);
  h.client.operator.protection = null;
  await h.s.rolePrepared();
  assert.equal(h.messages.interaction.at(-1).command_request_id, request.command_request_id);
  assert.equal((await h.command(request)).status, 'control_authorized');
  assert.ok(h.cu.admission && !h.game.armed);
});

// Exercise the real ready -> driver notice -> coordinator -> supervisor path.
// Calling rolePrepared by hand after clearing protection misses the ordering bug.
async function compactDuringPlay(t, {external = false} = {}) {
  const h = await fixture(t);
  const driver = h.client.operator;
  driver.informationState.run = run;
  const phases = [];
  h.game.control = async ({phase, thread_id, run_ref, generation}) => {
    assert.equal(thread_id, 'operator');
    assert.equal(run_ref, run);
    assert.equal(generation, driver.protection.generation);
    phases.push(phase);
    if (phase === 'start') {
      h.game.menu = true;
      return {status: 'compacting', pause_confirmed: true};
    }
    if (phase === 'complete')
      return {status: 'awaiting_ready', pause_confirmed: true, delivery_barrier: '1'};
    if (external && phase === 'ready') return {status: 'preserved_pause', ready_confirmed: true};
    assert.equal(phase, external ? 'observe_pause' : 'ready');
    if (external) assert.equal(h.game.menu, false);
    else h.game.menu = false;
    return {status: external ? 'externally_resumed' : 'resumed', native_resume_confirmed: true,
      gameplay_allowed: true};
  };
  h.game.deliveredThrough = async id => { assert.equal(id, '1'); phases.push('barrier'); };
  h.compact('started');
  await driver.protectionTail;
  const retries = () => h.messages.interaction.filter(m => m.authorization === 'retry_player_menu_command');
  const contextReady = () => h.tool('operator', 'scapi_context_ready',
    {run_ref: run, generation: driver.protection.generation, ready: true});
  async function finishCompaction() {
    h.compact('completed');
    await driver.recoveryTask;
    assert.deepEqual(phases, ['start', 'complete', 'barrier']);
    assert.equal(retries().length, 0);
    assert.equal(h.cu.admission, false);
  }
  async function recover() {
    await finishCompaction();
    const reply = await contextReady();
    await settle();
    return reply;
  }
  return {...h, driver, phases, retries, contextReady, finishCompaction, recover};
}

test('one player message during Operator compaction wakes the original pause and save after ready', async t => {
  const h = await compactDuringPlay(t);
  const task = await h.request('等operator压缩完，暂停并存档');
  assert.equal((await h.command(task)).status, 'waiting_for_operator_compaction');
  assert.equal((await h.recover()).status, 'resumed');
  assert.equal((await h.contextReady()).status, 'resumed');
  await settle();
  assert.equal(h.retries().length, 1);
  assert.equal(h.cu.admission, false);
  const {command_request_id, source_text} = h.retries()[0];
  assert.equal(command_request_id, task.command_request_id);
  assert.equal(source_text, task.source_text);
  assert.equal(h.messages.operator.concat(h.messages.tactics).some(m => m.authorization === 'retry_player_menu_command'), false);
  assert.equal((await h.command({...task, source_text: '继续'})).status, 'rejected');
  assert.equal((await h.command({...task, command_request_id, source_text})).status, 'control_authorized');
  assert.equal((await h.command(task)).status, 'rejected');
  await h.holdMenu(true);
  assert.ok(h.cu.admission && h.game.menu && !h.game.armed && !h.s.actionsAllowed);
  assert.equal((await h.action()).reason, 'session_gameplay_not_released');
});

test('native ready wakes only the latest pending request and never fabricates a request', async t => {
  for (const pending of [false, true]) {
    const h = await compactDuringPlay(t);
    const expected = [];
    if (pending) {
      for (const text of ['先存档', '改为只暂停']) {
        const task = await h.request(text);
        assert.equal((await h.command(task)).status, 'waiting_for_operator_compaction');
        expected[0] = task.command_request_id;
      }
    }
    assert.equal((await h.recover()).status, 'resumed');
    assert.deepEqual(h.retries().map(m => m.command_request_id), expected);
    assert.equal(h.cu.admission, false);
    if (!pending) assert.equal((await h.action()).result.status, 'applied');
  }
});

test('preserved pause waits for external resume before waking Interaction', async t => {
  const h = await compactDuringPlay(t, {external: true});
  const task = await h.request('压缩完先保存');
  assert.equal((await h.command(task)).status, 'waiting_for_operator_compaction');
  t.mock.timers.enable({apis: ['setTimeout']});
  assert.equal((await h.recover()).status, 'preserved_pause');
  assert.ok(h.game.menu && !h.cu.admission && !h.retries().length);
  h.game.menu = false;
  t.mock.timers.tick(h.driver.preservedPauseCheckMs);
  await h.driver.protection.pauseObservationTask;
  await settle();
  assert.equal(h.phases.at(-1), 'observe_pause');
  assert.deepEqual(h.retries().map(m => m.command_request_id), [task.command_request_id]);
  assert.equal((await h.contextReady()).status, 'externally_resumed');
});

test('a new compaction supersedes late native ready without waking the waiting request early', async t => {
  const h = await compactDuringPlay(t);
  const task = await h.request('压缩好后暂停');
  assert.equal((await h.command(task)).status, 'waiting_for_operator_compaction');
  await h.finishCompaction();
  const started = Promise.withResolvers(), unblock = Promise.withResolvers();
  const control = h.game.control;
  h.game.control = async args => {
    const result = await control(args);
    if (args.phase === 'ready') { started.resolve(); await unblock.promise; }
    return result;
  };
  const late = h.contextReady();
  await started.promise;
  const params = {threadId: 'operator', turnId: 'turn', item: {id: 'next', type: 'contextCompaction'}};
  h.client.receive({method: 'item/started', params});
  unblock.resolve();
  assert.equal((await late).reason, 'superseded_context_readiness');
  await h.driver.protectionTail;
  assert.equal(h.client.roles.operator.phase, 'compacting');
  assert.equal(h.retries().length, 0);
  h.client.receive({method: 'item/completed', params});
  await h.driver.recoveryTask;
  assert.equal((await h.contextReady()).status, 'resumed');
  await settle();
  assert.deepEqual(h.retries().map(m => m.command_request_id), [task.command_request_id]);
});

test('Stop before native ready returns revokes the pending menu wakeup', async t => {
  const h = await compactDuringPlay(t);
  const task = await h.request('暂停并存档');
  assert.equal((await h.command(task)).status, 'waiting_for_operator_compaction');
  const control = h.game.control;
  h.game.control = async args => {
    const result = await control(args);
    if (args.phase === 'ready') {
      h.client.stopped = true;
      h.s.stop();
    }
    return result;
  };
  await h.recover();
  assert.equal(h.s.phase, 'stopped');
  assert.ok(!h.cu.admission && !h.retries().length);
});

test('unowned menu or blocked protection before CU grant cannot become a player pause', async t => {
  for (const field of ['menu', 'protected']) {
    const h = await fixture(t);
    h.game[field] = true;
    assert.equal((await h.command(await h.request('请暂停'))).status, 'failed');
    assert.ok(!h.cu.admission && !h.game.armed && !h.s.playerMenuOwnsCu());
    assert.equal(h.trace.includes('release'), false);
  }
});

test('Stop during an ownership probe rejects the delayed grant and never reopens gameplay', async t => {
  const h = await fixture(t);
  await h.pause();
  const pause = Promise.withResolvers(), entered = Promise.withResolvers();
  h.game.probe = () => { entered.resolve(); return pause.promise; };
  const pending = h.command(await h.request('接着打'));
  await entered.promise;
  h.s.stop();
  pause.resolve();
  assert.equal((await pending).status, 'rejected');
  assert.ok(!h.s.playerMenuOwnsCu() && !h.s.actionsAllowed && h.game.menu);
  assert.equal(h.trace.includes('release'), false);
});

test('old CU image, open or protected Menu, wrong player and direct API requests cannot release pause', async t => {
  const h = await fixture(t);
  const pause = await h.pause();
  assert.equal((await h.api(pause)).status, 'rejected');
  const request = await h.request('继续执行前面的指示');
  assert.equal((await h.command({...request, source_text: '继续'})).status, 'rejected');
  assert.equal((await h.command({...request, control: 'api', executor: 'operator'})).status, 'rejected');
  const previous = h.photo();
  const task = {...request, execution_id: (await h.command(request)).execution_id};
  assert.ok(task.execution_id);
  assert.equal((await h.report(task, previous)).reason, 'fresh_bound_cu_image_required');
  assert.equal((await h.report(task)).status, 'rejected');
  assert.equal((await h.api(task)).status, 'rejected');
  assert.equal(h.s.phase, 'player_control');
  assert.ok(h.game.menu && !h.game.armed && h.cu.admission);
  h.game.protected = true;
  h.game.menu = false;
  assert.equal((await h.report(task)).status, 'rejected');
  assert.equal(h.trace.includes('release'), false);
});

test('same run_ref cannot hide mismatched process, epoch, capture or CU owner at resume', async t => {
  for (const change of [
    h => h.game.session.pid++,
    h => h.game.session.process_creation = '133969114204560348',
    h => h.game.session.epoch++,
    h => h.game.capture_generation++,
    h => h.cu.generation++,
    h => h.game.protected = true,
  ]) {
    const h = await fixture(t);
    await h.pause();
    change(h);
    const result = await h.command(await h.request('继续'));
    assert.notEqual(result.status, 'control_authorized', String(change));
    assert.ok(!h.s.actionsAllowed && !h.game.armed && h.game.menu);
    assert.equal(h.trace.includes('release'), false);
  }
});

test('after binding, a changed capture or CU generation still cannot use an accepted challenge', async t => {
  for (const change of [h => h.game.capture_generation++, h => h.cu.generation++]) {
    const h = await fixture(t);
    await h.pause();
    const task = await h.resume();
    await h.api(task);
    change(h);
    await h.ready();
    assert.ok(!h.game.armed && !h.s.actionsAllowed);
    assert.equal(h.s.phase, 'fault');
    assert.equal(h.trace.includes('release'), false);
  }
});

test('Operator compaction while paused defers a new CU authorization and wakes the current request only', async t => {
  const h = await fixture(t);
  await h.pause();
  h.compact('started');
  const old = await h.request('继续');
  assert.equal((await h.command(old)).status, 'waiting_for_operator_compaction');
  const request = await h.request('按之前计划继续吧。');
  assert.equal((await h.command(request)).status, 'waiting_for_operator_compaction');
  assert.equal(h.trace.filter(p => p === 'freeze').length, 1);
  assert.ok(h.game.menu && !h.game.armed);
  h.compact('completed');
  await settle();
  const notices = h.messages.interaction.filter(m => m.authorization === 'retry_player_menu_command');
  assert.deepEqual(notices.map(m => m.command_request_id), [request.command_request_id]);
  assert.equal((await h.command(old)).status, 'rejected');
  const current = await h.command(request);
  assert.equal(current.status, 'control_authorized');
  h.game.menu = false;
  await h.report(current);
  await h.api({...request, execution_id: current.execution_id});
  await h.ready();
  assert.ok(h.game.armed);
});

test('Operator compaction after CU grant withdraws admission, protects any in-flight close and needs fresh CU', async t => {
  for (const inFlight of [false, true]) {
    const h = await fixture(t);
    await h.pause();
    const task = await h.open('现在继续吧');
    const old = h.photo();
    if (inFlight) h.game.menu = false;
    h.compact('started');
    await settle();
    assert.ok(!h.cu.admission && !h.game.armed && h.game.menu);
    assert.equal((await h.report(task, old)).status, 'rejected');
    assert.equal((await h.api(task)).status, 'rejected');
    h.compact('completed');
    await settle();
    assert.ok(h.cu.admission && h.cu.generation !== old.cu_generation && h.game.menu);
    assert.equal(h.messages.interaction.at(-1).authorization, 'resume_player_menu_command');
    h.game.menu = false;
    assert.equal((await h.report(task, old)).status, 'rejected');
    assert.equal((await h.report(task)).status, 'awaiting_role_readiness');
    await h.api(task);
    await h.ready();
    assert.ok(h.game.armed);
  }
});

test('Operator compaction after the gameplay image retains native hold and replaces the old challenge', async t => {
  const h = await fixture(t);
  await h.pause();
  const task = await h.resume();
  await h.api(task);
  const old = h.s.challenge;
  h.compact('started');
  await settle();
  assert.equal(h.s.phase, 'role_preparation_wait');
  assert.ok(h.game.menu && h.game.owned && !h.game.armed);
  h.compact('completed');
  await settle();
  assert.notEqual(h.s.challenge, old);
  assert.equal((await h.ready(old)).status, 'rejected');
  assert.deepEqual(h.s.challenge.requiredRoles, ['operator']);
  await h.ready();
  assert.ok(h.game.armed);
});

test('compaction during the actual menu probe cannot turn into a self-wait or bypass a new grant', async t => {
  const h = await fixture(t);
  await h.pause();
  h.game.probe = () => {
    h.game.probe = null;
    h.compact('started');
  };
  const args = await h.request('继续');
  const grant = await h.command(args);
  assert.equal(grant.status, 'waiting_for_operator_compaction');
  assert.ok(h.game.menu && !h.cu.admission);
  h.compact('completed');
  await settle();
  assert.ok(h.cu.admission && h.game.menu);
  const task = {...args, execution_id: grant.execution_id};
  h.game.menu = false;
  await h.report(task);
  await h.api(task);
  await h.ready();
  assert.ok(h.game.armed);
});

test('compaction during CU release retains handoff protection and does not need a phantom CU owner', async t => {
  const h = await fixture(t);
  await h.pause();
  const task = await h.resume();
  await h.api(task);
  h.cu.onRelease = () => {
    h.cu.onRelease = null;
    h.compact('started');
  };
  await h.ready();
  assert.ok(!h.cu.admission && h.game.menu && !h.game.armed);
  h.compact('completed');
  await settle();
  await h.ready();
  assert.equal(h.s.phase, 'playing');
  assert.ok(h.game.armed);
});

test('a newer instruction during interrupted resume supersedes the older CU task', async t => {
  const h = await fixture(t);
  await h.pause();
  const old = await h.open('继续');
  h.compact('started');
  const later = await h.request('暂停并打开存档菜单');
  assert.equal((await h.command(later)).status, 'waiting_for_operator_compaction');
  h.compact('completed');
  await settle();
  const authorizations = h.messages.interaction.map(m => m.authorization);
  assert.ok(!authorizations.includes('resume_player_menu_command'));
  assert.ok(authorizations.includes('retry_player_menu_command'));
  assert.equal((await h.command(later)).status, 'control_authorized');
  assert.equal((await h.api(old)).status, 'rejected');
  assert.ok(h.game.menu && !h.game.armed);
});

test('Stop or fault revokes pending Operator acceptance; a late ACK or ready never releases native hold', async t => {
  for (const stop of [true, false]) {
    const h = await fixture(t);
    await h.pause();
    const late = Promise.withResolvers();
    h.game.operatorDelivery = late.promise;
    const task = await h.resume();
    await h.api(task);
    const old = h.s.challenge;
    assert.equal((await h.ready()).status, 'ready');
    assert.equal(h.trace.includes('release'), false);
    if (stop) h.s.stop();
    else await h.s.fault('test_fault');
    late.resolve();
    await settle();
    assert.equal(h.s.phase, stop ? 'stopped' : 'fault');
    assert.equal(h.s.playerMenuOwnsCu(), false);
    if (!stop) assert.equal((await h.ready(old)).status, 'rejected');
    assert.equal(h.trace.includes('release'), false);
    assert.equal((await h.action()).reason, 'session_gameplay_not_released');
  }
});

test('Start remains dual-ready and uses task search; a normal in-game command still keeps API control', async t => {
  const h = await fixture(t);
  const task = await h.request('请操作组继续侦察');
  assert.equal((await h.command({...task, control: 'api', executor: 'operator'})).status, 'player_command_dispatched');
  assert.equal(h.s.phase, 'playing');
  assert.equal(h.trace.length, 0);
  h.s.phase = 'preparing';
  h.s.runRef = null;
  await h.s.requestReady('prestart');
  assert.deepEqual(h.s.challenge.requiredRoles, ['tactics', 'operator']);
  await h.ready();
  assert.equal(h.s.phase, 'prestart_ready');
  const request = h.messages.operator.find(m => m.type === 'session_readiness_request');
  assert.match(request.instruction, /operation:"search"/u);
  assert.match(request.instruction, /隔离/u);
  await h.ready(h.s.challenge, 'tactics');
  assert.equal(h.s.phase, 'awaiting_start');
});

test('continuing from victory, even with a repeated run_ref, requires a fresh double Start and Tips challenge', async t => {
  const h = await fixture(t);
  const {s} = h;
  const episode = s.episodeId;
  let signal;
  // This fixture has no model turn callbacks. Complete the actual victory signal below.
  s.onExperienceFinalize = request => { signal = request; };
  await h.pause();
  const task = await h.resume();
  const old = s.challenge;
  await h.api(task);
  await h.ready();
  assert.equal(s.phase, 'playing');
  s.game.endEpisode = async () => ({native_cleanup_verified: true, worker_exit_verified: true, next_episode_prepared: true});
  await s.nativePhase({...h.game.state(), available: true, fresh: true, phase: 'victory_visible', sequence: 1});
  assert.equal(s.phase, 'victory_wait');
  await s.playerMessage('继续');
  assert.equal(s.phase, 'victory_wait');
  assert.equal(s.episodeId, episode);
  assert.equal(signal.episode_id, episode);
  s.setExperienceFinalizeCompleted({...signal, status: 'completed',
    unavailable_roles: [], timed_out_roles: [],
    all_completed: true, partial: false, timed_out: false, pending_writes: 0,
    roles: Object.fromEntries(['interaction', 'operator', 'tactics'].map(role => [role, {
      done: true, status: 'completed', turn_status: 'completed',
      failed_writes: 0, unknown_writes: 0, written: 0
    }]))
  });
  assert.equal(s.status().next_mission_ready, true);
  await s.playerMessage('继续');
  assert.equal(s.phase, 'navigating');
  assert.notEqual(s.episodeId, episode);
  const execution_id = s.currentExecution().id;
  assert.equal((await h.observe({event: 'briefing_started', execution_id, ...h.photo()})).status, 'accepted');
  await h.observe({event: 'briefing_finished', execution_id, avatars_visible: 0, briefing_text: 'Next', ...h.photo()});
  assert.equal(s.phase, 'briefing_wait');
  await s.playerMessage('开始');
  const prestart = s.challenge;
  assert.deepEqual(prestart.requiredRoles, ['tactics', 'operator']);
  await h.ready();
  assert.equal(s.phase, 'prestart_ready');
  await h.ready(prestart, 'tactics');
  assert.equal(s.phase, 'awaiting_start');
  h.game.session.epoch++;
  h.game.menu = h.game.owned = false;
  // Simulate a replacement worker under native Tips, not an open Game Menu.
  const state = h.game.state.bind(h.game);
  h.game.state = () => ({...state(), paused: true, control: 'paused'});
  const sessionControl = h.game.sessionControl.bind(h.game);
  h.game.sessionControl = async input => {
    if (input.phase === 'briefing') return {status: 'briefing_queued'};
    if (input.phase === 'hold') {
      h.game.held = input.generation;
      return {...h.game.state(), status: 'held', generation: input.generation};
    }
    return sessionControl(input);
  };
  await h.observe({event: 'start_applied', input_confirmed: true, scene: 'tips', ...h.photo()});
  assert.deepEqual(s.challenge.requiredRoles, ['tactics', 'operator']);
  assert.equal((await h.ready(old)).status, 'rejected');
  assert.equal((await h.ready(prestart)).status, 'rejected');
  await h.ready();
  assert.equal(s.tipsCloseAuthorized, false);
  await h.ready(s.challenge, 'tactics');
  assert.equal(s.tipsCloseAuthorized, true);
  h.game.state = state;
  const result = await h.observe({event: 'tips_dismissed', input_confirmed: true, ...h.photo()});
  assert.equal(result.status, 'playing', JSON.stringify(result));
  assert.equal((await h.action()).result.status, 'applied');
});

// Real tool dispatch and save directory. Only Interaction interprets the CU image.
async function saveTask(t, tactical, {existing = false} = {}) {
  const h = await fixture(t);
  const name = 'ai_z4_push';
  const path = join(h.profile, name + '.sng');
  if (existing) await writeFile(path, 'old');
  const call = (tool, args) => h.tool('interaction', tool, args);
  const tool = tactical ? 'scapi_tactical_checkpoint' : 'scapi_save_context';
  let task;
  if (tactical) {
    const route = await h.client.route('tactics', {to: 'interaction', kind: 'intent', text: 'Save ' + name,
      checkpoint: {action: 'save', save_name: name, profile_name: 'Pilot'}});
    task = await call(tool, {action: 'save', request_message_id: route.message_id, save_name: name, profile_name: 'Pilot'});
    assert.equal(task.status, 'control_authorized', JSON.stringify(task));
    assert.match(task.instruction, /check_save.*retry_save/);
  } else task = await h.open('存档 ai_z4_push，保留暂停。');
  const target = {save_name: name, profile_name: 'Pilot'};
  const execution = {execution_id: task.execution_id};
  const complete = () => call(tool, tactical ? {action: 'complete_save', ...execution, ...target}
    : {action: 'record_save', ...target});
  const list = () => call('scapi_save_context', {action: 'list_saves', profile_name: 'Pilot'});
  let clicks = 0;
  function clicked() {
    h.photo();
    h.cu.lastImageReceipt.confirmed_click_id = 'click-' + ++clicks;
  }
  const check = async (extra = {}) => {
    const image = await h.observe({event: 'current_observation'});
    return call(tool, {action: 'check_save', ...execution, ...target,
      observation_id: image.observation?.id, scene: 'save_game', dialog_save_name: name, ...extra});
  };
  h.game.menu = true;
  clicked();
  return {...h, task, path, check, complete, list, clicked};
}

for (const tactical of [true, false]) {
  const kind = tactical ? 'tactical' : 'player';
  test(kind + ' Save still open, correct name, no write: retry once then finish without resetting the baseline', async t => {
    const h = await saveTask(t, tactical);
    assert.equal((await h.check()).next, 'retry_save');
    h.clicked();
    await writeFile(h.path, 'second click worked');
    assert.equal((await h.list()).save_files.length, 1);
    assert.equal((await h.check({scene: 'other'})).next, 'saved');
    h.game.menu = !tactical;
    const result = await h.complete();
    if (tactical) {
      assert.equal(result.save_confirmed, true, JSON.stringify(result));
      assert.equal(h.s.checkTacticalSaveCooldown().ready, false);
      assert.equal((await h.list()).context_bundles.total, 0);
      await h.ready();
      assert.equal(h.s.phase, 'playing');
    } else {
      assert.equal(result.status, 'recorded');
      assert.equal(h.s.execution.savedGame, true);
      assert.equal(h.s.phase, 'player_control');
      assert.equal(h.game.menu, true);
      assert.equal((await h.list()).context_bundles.total, 1);
    }
  });

  test(kind + ' overwrite: unchanged target is not success; no extra Save on confirmation or after write', async t => {
    const h = await saveTask(t, tactical, {existing: true});
    assert.equal((await h.complete()).reason, 'save_file_not_updated');
    assert.equal((await h.list()).context_bundles.total, 0);
    assert.equal((await h.check({scene: 'overwrite_confirmation'})).next, 'verify_overwrite');
    h.clicked();
    await writeFile(h.path, 'overwritten');
    assert.equal((await h.check()).next, 'saved');
    await h.list();
    if (tactical) assert.equal((await h.complete()).reason, 'save_menu_still_open');
    h.game.menu = !tactical;
    const result = await h.complete();
    assert.equal(tactical ? result.save_confirmed : result.status, tactical ? true : 'recorded', JSON.stringify(result));
  });

  test(kind + ' first click and intervening list_saves preserve confirmation even without check_save', async t => {
    const h = await saveTask(t, tactical);
    await writeFile(h.path, 'first');
    await h.list();
    h.game.menu = !tactical;
    const result = await h.complete();
    assert.equal(tactical ? result.save_confirmed : result.status, tactical ? true : 'recorded', JSON.stringify(result));
  });

  test(kind + ' retry requires current click, matching scene/name and execution; no loop or Stop replay', async t => {
    const h = await saveTask(t, tactical);
    for (const invalid of [{observation_id: 'old'}, {execution_id: 'other'}, {scene: 'other'},
      {dialog_save_name: 'different'}, {dialog_save_name: ''}]) {
      assert.notEqual((await h.check(invalid)).next, 'retry_save');
    }
    const receipt = h.cu.lastImageReceipt;
    delete receipt.confirmed_click_id;
    assert.notEqual((await h.check()).next, 'retry_save');
    h.clicked();
    assert.equal((await h.check()).next, 'retry_save');
    h.clicked();
    assert.equal((await h.check()).next, 'stop_retry');
    assert.equal(h.s.checkTacticalSaveCooldown().ready, true);
    h.s.stop();
    assert.equal((await h.check()).status, 'rejected');
  });
}

test('Interaction receives save instructions and both check_save schemas with no new tools for other roles', () => {
  const prompt = rolePrompt('interaction');
  for (const field of ['save_and_pause', 'save_confirmation', 'pause_confirmed']) assert.ok(prompt.includes(field));
  assert.deepEqual(roleTools('interaction').find(tool => tool.name === 'scapi_player_command')
    .inputSchema.properties.save_and_pause.required, ['save_name', 'evidence_text']);
  assert.match(prompt, /retry_save/);
  assert.match(prompt, /overwrite_confirmation/);
  for (const name of ['scapi_save_context', 'scapi_tactical_checkpoint']) {
    const tool = roleTools('interaction').find(row => row.name === name);
    const props = tool.inputSchema.properties;
    assert.ok(props.action.enum.includes('check_save'));
    for (const key of ['observation_id', 'dialog_save_name', 'execution_id', 'scene']) assert.ok(props[key]);
    for (const role of ['tactics', 'operator']) assert.ok(!roleTools(role).some(row => row.name === name));
  }
});

test('a save probe never retries on an unreadable directory, incomplete file or ambiguous player', async t => {
  const h = await saveTask(t, false);
  const saves = h.client.saveDir;
  h.client.saveDir = join(saves, 'missing');
  assert.equal((await h.check()).reason, 'save_scan_failed');
  h.client.saveDir = saves;
  await writeFile(h.path, '');
  assert.equal((await h.check()).reason, 'save_file_incomplete');
  await mkdir(join(saves, 'Second'));
  await writeFile(join(saves, 'Second', 'ai_z4_push.sng'), 'another pilot');
  assert.equal((await h.check({profile_name: undefined})).reason, 'ambiguous_save_profile');
  await writeFile(h.path, 'ready');
  assert.equal((await h.check()).next, 'saved');
});

test('pending save check cannot outlive its CU generation or a cancelled checkpoint', async t => {
  const h = await saveTask(t, true);
  const status = h.cu.status.bind(h.cu);
  const check = () => h.tool('interaction', 'scapi_tactical_checkpoint', {action: 'check_save',
    execution_id: h.task.execution_id, observation_id: h.cu.lastImageReceipt.id, scene: 'save_game',
    save_name: 'ai_z4_push', dialog_save_name: 'ai_z4_push'});
  h.cu.status = async () => {
    const before = await status();
    h.s.cuGeneration++;
    return before;
  };
  assert.equal((await check()).reason, 'fresh_cu_image_required');
  h.cu.status = status;
  h.s.cuGeneration = h.cu.generation;
  assert.equal((await h.check({save_name: 'other', dialog_save_name: 'other'})).reason, 'stale_or_unbound_save');
  assert.equal((await h.check({profile_name: 'Other'})).reason, 'save_profile_mismatch');
  h.game.menu = false;
  const result = await h.tool('interaction', 'scapi_tactical_checkpoint', {
    action: 'cancel_save', execution_id: h.task.execution_id});
  assert.equal(result.status, 'awaiting_role_readiness');
  assert.equal((await check()).reason, 'stale_or_unbound_save');
  assert.equal(h.s.checkTacticalSaveCooldown().ready, true);
  await h.ready();
  assert.equal(h.s.phase, 'playing');
});

test('concurrent reports of the same ignored Save allow just one retry instruction', async t => {
  const h = await saveTask(t, true);
  const replies = await Promise.all([h.check(), h.check()]);
  assert.deepEqual(replies.map(r => r.next).sort(), ['retry_save', 'stop_retry']);
  assert.equal(h.s.phase, 'player_control');
  assert.equal(h.cu.admission, true);
});

test('first save can create the missing save root, without guessing on an unreadable baseline', async t => {
  const h = await fixture(t);
  h.client.saveDir = join(h.client.saveDir, 'first use');
  await h.open('存档 first，保持暂停。');
  const profile = join(h.client.saveDir, 'Pilot');
  await mkdir(profile, {recursive: true});
  await writeFile(join(profile, 'first.sng'), 'first');
  const result = await h.tool('interaction', 'scapi_save_context',
    {action: 'record_save', profile_name: 'Pilot', save_name: 'first'});
  assert.equal(result.status, 'recorded', JSON.stringify(result));
});

test('same-size overwrite and another profile listing do not mask the requested file', async t => {
  const h = await saveTask(t, true, {existing: true});
  await writeFile(h.path, 'new');
  const stamp = new Date(Date.now() + 5000);
  await utimes(h.path, stamp, stamp);
  await h.tool('interaction', 'scapi_save_context', {action: 'list_saves', profile_name: 'Other'});
  assert.equal((await h.check()).next, 'saved');
  h.game.menu = false;
  const done = await h.tool('interaction', 'scapi_tactical_checkpoint', {action: 'complete_save',
    execution_id: h.task.execution_id, save_name: 'AI_Z4_PUSH.sng'});
  assert.equal(done.save_confirmed, true, JSON.stringify(done));
});

test('an invalid save root at grant is not proof of an empty save list', async t => {
  const h = await fixture(t);
  const root = h.client.saveDir;
  h.client.saveDir = join(root, 'not a directory');
  await writeFile(h.client.saveDir, 'fixture');
  await h.open('存档 first，保持暂停。');
  h.client.saveDir = root;
  await writeFile(join(h.profile, 'first.sng'), 'first');
  const result = await h.tool('interaction', 'scapi_save_context',
    {action: 'record_save', profile_name: 'Pilot', save_name: 'first'});
  assert.equal(result.reason, 'save_scan_failed');
  assert.equal(h.s.phase, 'player_control');
});
