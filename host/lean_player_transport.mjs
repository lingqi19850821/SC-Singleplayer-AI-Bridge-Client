// One parent-owned Python process, real pipes, and one outstanding public request.
// No shell per request, request files, response archives, polling, or retries.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = fileURLToPath(new URL('.', import.meta.url));

// A normal worker exit is necessary, never sufficient, for native withdrawal.
export function nativeCleanupConfirmed(exit){
  return exit?.code===0&&exit.signal===null&&exit.native_cleanup_status==='cleaned'&&
    exit.native_cleanup_verified===true&&exit.native_cleanup?.fully_withdrawn===true;
}

export class LeanPlayerTransport {
  constructor(child, { timeoutMs = 45000, startupTimeoutMs = timeoutMs, emitText = null, onHostNotice = null, onRequestTiming = null } = {}) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('positive timeoutMs required');
    if (!Number.isFinite(startupTimeoutMs) || startupTimeoutMs <= 0) throw new Error('positive startupTimeoutMs required');
    this.child = child;
    this.timeoutMs = timeoutMs;
    this.startupTimeoutMs = startupTimeoutMs;
    this.sequence = 0;
    this.pending = null;
    this.controls = new Map();
    this.deliveryThrough = 0;
    this.deliveryWaiters = new Set();
    this.stopped = false;
    this.blocked = false;
    this.notices = [];
    this.startup = [];
    this.readySeen = false;
    this.completionMarkers = false;
    this.lastResponse = null;
    this.emitText = emitText;
    this.onHostNotice = onHostNotice;
    this.onRequestTiming = onRequestTiming;
    this.hostNoticeTail = Promise.resolve();
    this.deliveryTail = Promise.resolve();
    this.deliveryError = null;
    this.automaticDelivery = false;
    this.deferredInformation = null;
    this.informationReady = true;
    this.startupPromise = new Promise((resolveReady, rejectReady) => {
      this.resolveReady = resolveReady;
      this.rejectReady = rejectReady;
    });
    this.exitPromise = new Promise(resolveExit => { this.resolveExit = resolveExit; });
    // Keep consuming stdout after a response: newly unlocked Tips follow it.
    this.output = createInterface({ input: child.stdout });
    this.output.on('line', line => this.receive(line));
    this.errors = createInterface({ input: child.stderr });
    this.errors.on('line', line => {
      try {
        const notice=JSON.parse(line);
        this.notices.push(notice);
        if (notice.type==='host_action_required' && typeof this.onHostNotice==='function') {
          // A host supervisor receives this immediately, independently of an
          // Agent request. It owns menu execution and any human notification.
          this.hostNoticeTail=this.hostNoticeTail.then(()=>this.onHostNotice(notice))
            .catch(error=>{this.hostNoticeError=error;this.fail(error);});
        }
      }
      catch { this.notices.push({ type: 'host_stderr', text: line }); }
    });
    child.on('error', error => this.fail(error));
    child.stdin.on('error', error => this.fail(error));
    child.on('close', (code, signal) => {
      this.stopped = true;
      this.fail(new Error('player process exited; inspect host cleanup before continuing'));
      const receipt=this.hostCleanupReceipt;
      const cleanReceipt=receipt?.status==='cleaned'&&receipt.native_cleanup_verified===true&&
        receipt.native_cleanup?.fully_withdrawn===true;
      const verified=code===0&&signal===null&&cleanReceipt;
      this.resolveExit({code,signal,worker_exit_observed:true,native_cleanup_status:receipt?.status??'unavailable',
        native_cleanup_verified:verified,
        native_cleanup:receipt?.native_cleanup??null,
        native_cleanup_reason:verified?null:
          cleanReceipt?(receipt?.reason??'worker_exit_nonzero_after_verified_cleanup'):
          (receipt?.reason??(receipt?'cleanup_not_confirmed':'cleanup_receipt_missing'))});
    });
  }

  fail(error,{keepResponse=false}={}) {
    this.blocked = true;
    if (!this.readySeen) this.rejectReady(error);
    if (!keepResponse && this.pending && !this.pending.settled) {
      this.pending.settled = true;
      this.pending.reject(error);
    }
    for(const pending of this.controls.values())pending.reject(error);
    this.controls.clear();
    for(const waiter of this.deliveryWaiters)waiter.reject(error);
    this.deliveryWaiters.clear();
  }

  deliveryAck(message,receipt) {
    // A superseded/deferred model sink did not actually accept this batch.
    // Never acknowledge it: the durable host message must remain unacked.
    if(receipt?.status==='superseded'||receipt?.status==='deferred')return null;
    const ack={type:'delivery_ack',delivery_id:message.delivery_id};
    if(receipt?.omitted_records===undefined)return ack;
    if(receipt.key!==JSON.stringify([message.delivery_id])||!receipt.omitted_records||
      typeof receipt.omitted_records!=='object'||Array.isArray(receipt.omitted_records))
      throw new Error('model delivery receipt does not match the host batch');
    const omitted=Object.hasOwn(receipt.omitted_records,message.delivery_id)?receipt.omitted_records[message.delivery_id]:[];
    if(!Array.isArray(omitted))throw new Error('invalid omitted-record receipt mask');
    const seen=new Set(),records=message.records??message.observations??[];
    for(const item of omitted) {
      const record=records[item?.index];
      if(!item||Object.keys(item).sort().join(',')!=='feedback_revision,index,source'||
        !Number.isSafeInteger(item.index)||item.index<0||seen.has(item.index)||
        !['current_selection','command_card'].includes(item.source)||
        !Number.isSafeInteger(item.feedback_revision)||item.feedback_revision<0||
        record?.source!==item.source||record?.feedback_revision!==item.feedback_revision)
        throw new Error('omitted-record receipt does not match original records');
      seen.add(item.index);
    }
    if(omitted.length)ack.omitted_records=omitted;
    return ack;
  }
  requestTiming(phase,current) {
    if(typeof this.onRequestTiming!=='function')return;
    try{this.onRequestTiming({phase,id:current.id,op:current.op,monotonic_ms:performance.now()});}
    catch{this.notices.push({type:'timing_unavailable',reason:'timing_callback_failed'});}
  }

  receive(line) {
    let message;
    try { message = JSON.parse(line); }
    catch { this.fail(new Error('invalid host output; do not resend the pending operation')); return; }
    if(message.type==='native_cleanup_result'){
      const result=message.result;
      if(!result||typeof result!=='object'||Array.isArray(result)||!['cleaned','cleanup_unconfirmed'].includes(result.status)||
          typeof result.native_cleanup_verified!=='boolean'){
        this.fail(new Error('invalid native cleanup receipt'));return;
      }
      // Private process-lifecycle evidence. Never publish cleanup internals as
      // gameplay information or a model-delivered action response.
      this.hostCleanupReceipt=structuredClone(result);return;
    }
    if (['host_control_result','session_control_result','role_protection_control_result','interrupt_action_result'].includes(message.type)) {
      const pending=this.controls.get(message.id);
      if(!pending||pending.responseType!==message.type){this.fail(new Error('unexpected host control result; do not resend'));return;}
      this.controls.delete(message.id);pending.resolve(message.result);return;
    }
    if (message.type === 'delivery_acked') {
      const sequence=Number(message.delivery_id);
      if(!Number.isSafeInteger(sequence)||sequence<0){this.fail(new Error('invalid delivery barrier receipt'));return;}
      this.deliveryThrough=Math.max(this.deliveryThrough,sequence);
      for(const waiter of this.deliveryWaiters)if(this.deliveryThrough>=waiter.through){
        this.deliveryWaiters.delete(waiter);waiter.resolve();
      }
      return;
    }
    if (typeof message.delivery_id === 'string') {
      this.automaticDelivery = true;
      if(this.pending && !this.pending.received)this.pending.precedingInput=message.delivery_id;
      if (message.type === 'context') {
        this.informationReady = false;
        this.informationReadyPromise = new Promise(resolve => { this.resolveInformationReady = resolve; });
      }
      if (!this.readySeen) this.startup.push(message);
      // This queue is independent of Agent requests, including before ready
      // and while the Agent submits no command. Receipt goes back only after
      // the model-output callback has completed successfully.
      this.deliveryTail = this.deliveryTail.then(async () => {
        if (this.deliveryError) return;
        if (typeof this.emitText !== 'function') throw new Error('automatic information requires model-output emitter');
        let receipt;
        try { receipt=await this.emitText(JSON.stringify([message])); }
        catch (error) {
          if (error?.code === 'MODEL_OUTPUT_DEFERRED' ||
              /node_repl exec context not found/.test(error?.message ?? '')) {
            // Codex Node REPL has no output context between tool executions.
            // This is NOT model delivery. Keep the durable host batch unacked;
            // a real host model-input sink can attach without replaying actions.
            this.deferredInformation = message;
            return;
          }
          throw error;
        }
        await new Promise((resolveAck, rejectAck) => {
          const ack=this.deliveryAck(message,receipt);
          if(ack===null){
            // The model sink did not accept this batch. Keep the durable host
            // message unacknowledged; a deferred sink may be attached later,
            // while a superseded generation must never confirm delivery.
            if(receipt?.status==='deferred')this.deferredInformation=message;
            resolveAck();
            return;
          }
          this.child.stdin.write(JSON.stringify(ack) + '\n',
            error => error ? rejectAck(error) : resolveAck());
        });
      }).catch(error => {
        this.deliveryError = error;
        error.publicMessages = [message];
        error.transport = this;
        // The action may already have executed. Keep reading its independent
        // result/marker until the original timeout or a real channel failure.
        this.fail(error,{keepResponse:true});
      });
      return;
    }
    if (message.type === 'ready') {
      this.informationReady = true;
      this.resolveInformationReady?.();
      if (this.readySeen) return;
    }
    if (!this.readySeen) {
      this.startup.push(message);
      if (message.type === 'ready') {
        this.completionMarkers = message.request_completion === 'delivery_complete';
        this.readySeen = true;
        this.resolveReady(this.startup);
        this.startup = [];
      } else if (message.type === 'error') {
        this.fail(new Error(message.result?.reason || 'player startup failed'));
      }
      return;
    }
    if (message.type === 'delivery_complete') {
      const current = this.pending;
      if (!this.completionMarkers || !current || message.id !== current.id || !current.received || current.complete) {
        this.fail(new Error('unexpected delivery completion; do not resend'));
        return;
      }
      current.complete = true;
      this.resolveRequest(current);
      return;
    }
    if (message.type !== 'response') {
      this.notices.push(message);
      if (message.type === 'error') this.fail(new Error(message.result?.reason || 'host error'));
      return;
    }
    const current = this.pending;
    if (!current || message.id !== current.id || current.received) {
      this.fail(new Error('unexpected or duplicate response; do not resend'));
      return;
    }
    current.received = true;
    this.requestTiming('response_received',current);
    current.message = message;
    this.precedingInput={id:current.id,delivery:current.precedingInput??null};
    this.lastResponse = message;
    const unknown = message.result?.status === 'outcome_unknown';
    if (unknown) this.blocked = true;
    // Fatal unknown outcomes deliberately have no delivery marker. Publish the
    // known response promptly while keeping all subsequent requests blocked.
    if (unknown || !this.completionMarkers) this.resolveRequest(current);
    // The marker closes this command response; background information has its
    // own durable receipts. A timed out request remains inspectable, not resent.
  }

  inputBeforeResult(id) {
    return id!=null && this.precedingInput?.id===id ? this.precedingInput.delivery : null;
  }

  resolveRequest(current) {
    if (!current.settled) {
      // A definite command response/marker is independent of background model
      // input acceptance. Pending information remains durable and unacknowledged.
      current.settled = true;
      this.pending = null;
      current.resolve(current.message);
    }
  }

  async wait(promise, description, timeoutMs = this.timeoutMs) {
    let timer;
    try {
      return await Promise.race([promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(description)), timeoutMs);
      })]);
    } finally { clearTimeout(timer); }
  }

  async ready() {
    try { return await this.wait(this.startupPromise, 'startup not observed; no automatic relaunch', this.startupTimeoutMs); }
    catch (error) { this.blocked = true; throw error; }
  }

  async request(request,{signal}={}) {
    if (this.deliveryError) throw this.deliveryError;
    if (this.deferredInformation)
      throw new Error('automatic information awaits a real model-input sink; no command sent');
    if (!this.informationReady)
      await this.wait(this.informationReadyPromise, 'current information delivery not confirmed; no command sent');
    if (this.stopped || this.blocked || this.pending || !this.readySeen)
      throw new Error('player unavailable or previous outcome unresolved; do not resend');
    if (!request || typeof request !== 'object' || Array.isArray(request) ||
        typeof request.op !== 'string' || 'id' in request)
      throw new Error('public op required; transport owns request id');
    if(signal?.aborted)return {result:{status:'interrupted',reason:signal.reason,
      command_sent:false,automatic_retry:false,...(request.op==='action_chain'?
        {interrupted_by:signal.reason,completed_steps:0,total_steps:request.args?.steps?.length,steps:[]}:
        {triggered_by:signal.reason,elapsed_ms:0,events:[]})}};
    const id = `lean-${++this.sequence}`;
    const wire = JSON.stringify({ ...request, id }) + '\n';
    let current;
    const promise = new Promise((resolveResult, rejectResult) => {
      this.pending = current = { id, op:request.op, resolve: resolveResult, reject: rejectResult, settled: false, received: false };
    });
    // Serialization completed BEFORE publication; there is exactly one write.
    this.requestTiming('transport_publish',current);
    this.child.stdin.write(wire, error => { if (error) this.fail(error); });
    // This lane can only ask the current operation to stop. The ordinary
    // response remains the sole authority on how many steps actually ran.
    const interrupt=()=>{
      if(this.pending!==current||current.received||current.settled)return;
      this.privateControl('interrupt_action',{request_id:id,reason:signal.reason})
        .catch(error=>this.fail(error));
    };
    signal?.addEventListener('abort',interrupt,{once:true});
    if(signal?.aborted)interrupt();
    try {
      const response = await this.wait(promise, `response ${id} not observed; use result(), never resend`);
      return response;
    }
    catch (error) {
      this.blocked = true;
      if (this.pending?.id === id) this.pending.settled = true;
      throw error;
    }finally{signal?.removeEventListener('abort',interrupt);}
  }

  async control(args) {
    return this.privateControl('host_control',args);
  }
  sessionControl(args){return this.privateControl('session_control',args);}
  roleProtectionControl(args){return this.privateControl('role_protection_control',args);}
  async privateControl(type,args) {
    // This lane bypasses action pacing, pending information acceptance and an
    // ordinary request. Python prioritizes it at the next native-safe boundary.
    // It still never shares the native mailbox across threads or retries input.
    if(this.stopped||this.blocked)throw new Error('host control unavailable; do not resend');
    const id=`control-${++this.sequence}`;
    const wire=JSON.stringify({type,id,args})+'\n';
    const pending={responseType:type+'_result'};
    const result=new Promise((resolve,reject)=>Object.assign(pending,{resolve,reject}));
    this.controls.set(id,pending);
    this.child.stdin.write(wire,error=>{if(error)this.fail(error);});
    try{return await this.wait(result,'host compaction control result missing; do not resend');}
    catch(error){this.blocked=true;throw error;}
    finally{this.controls.delete(id);}
  }

  async deliveredThrough(through) {
    if(!Number.isSafeInteger(through)||through<0)throw new Error('invalid host delivery barrier');
    if(this.deliveryError)throw this.deliveryError;
    if(this.deliveryThrough>=through)return;
    if(this.stopped||this.blocked)throw new Error('delivery barrier unavailable');
    const waiter={through};
    const pending=new Promise((resolve,reject)=>Object.assign(waiter,{resolve,reject}));
    this.deliveryWaiters.add(waiter);
    try{await this.wait(pending,'pre-recovery information delivery not confirmed');}
    finally{this.deliveryWaiters.delete(waiter);}
  }

  result() {
    if (this.pending?.received) return this.pending.message;
    if (!this.pending && this.lastResponse) return this.lastResponse;
    return {
      type: 'response_pending', id: this.pending?.id ?? null,
      result: { status: 'outcome_unknown', automatic_retry: false }
    };
  }

  takeNotices() { const answer = this.notices; this.notices = []; return answer; }

  setInformationEmitter(emitText) {
    if (typeof emitText !== 'function') throw new Error('model-input emitter required');
    this.emitText = emitText;
  }

  async flushInformation() {
    await this.deliveryTail;
    if (this.deliveryError) throw this.deliveryError;
    const message = this.deferredInformation;
    if (!message) return {delivered:true};
    // The host driver calls this after attaching a genuine model-input sink.
    // No information query or game command is sent or repeated here.
    const receipt=await this.emitText(JSON.stringify([message]));
    const ack=this.deliveryAck(message,receipt);
    if(ack===null){
      // Keep the durable host batch pending: deferred output may be retried by
      // a real sink, but superseded output must never become a delivered ack.
      return {delivered:false,status:receipt?.status??'not_delivered'};
    }
    await new Promise((resolveAck,rejectAck)=>this.child.stdin.write(
      JSON.stringify(ack)+'\n',
      error=>error?rejectAck(error):resolveAck()));
    this.deferredInformation=null;
    return {delivered:true,delivery_id:message.delivery_id};
  }

  async endInput() {
    // EOF runs PlayerSession.finally. Exit alone is not native cleanup proof.
    this.child.stdin.end();
    return this.wait(this.exitPromise, 'host exit not confirmed; inspect before continuing');
  }
}

// Model-facing facade: serialize the complete public payload as actual text.
// The emitter must await the caller's text-output mechanism; object inspectors
// that abbreviate nested Tips to [Object] must not be used here.
export class AgentPlayer {
  #transport; #startup; #emitText; #available; #busy; #startupAttempted; #undelivered;
  constructor({ transport, startup }, emitText) {
    if (typeof emitText !== 'function') throw new Error('emitText function required');
    const context = startup?.find(item => item.type === 'context');
    if (!transport?.completionMarkers || context?.schema !== 'scapi.player-context.v1' ||
        context.reference?.tool !== 'scapi_reference' ||
        !context.settings || typeof context.settings !== 'object' || Array.isArray(context.settings))
      throw new Error('complete player context and delivery protocol required');
    this.#transport = transport;
    this.#startup = startup;
    this.#emitText = emitText;
    this.#available = false;
    this.#busy = false;
    this.#startupAttempted = false;
    this.#undelivered = null;
  }

  async publish(messages) {
    if (!messages.length) return;
    this.#undelivered = messages;
    try { await this.#emitText(JSON.stringify(messages)); }
    catch (error) {
      this.#available = false;
      this.#transport.blocked = true;
      error.transport = this.#transport;
      error.publicMessages = messages;
      throw error;
    }
    this.#undelivered = null;
  }

  async ready() {
    if (this.#startupAttempted) throw new Error('startup delivery already attempted');
    this.#startupAttempted = true;
    this.#busy = true;
    try {
      if (this.#transport.automaticDelivery) {
        await this.#transport.deliveryTail;
        if (this.#transport.deliveryError) throw this.#transport.deliveryError;
      } else await this.publish(this.#startup);
      this.#startup = [];
      this.#available = true;
      return this;
    } finally { this.#busy = false; }
  }

  async request(request) {
    if (!this.#available || this.#busy) throw new Error('player unavailable or delivery in progress; do not resend');
    this.#busy = true;
    try {
      const response = await this.#transport.request(request);
      await this.publish([response, ...this.#transport.takeNotices()]);
      return response;
    } catch (error) {
      this.#available = false;
      error.transport = this.#transport;
      // Preserve a response already received before a host/output failure.
      // result() inspects it; no request is repeated here.
      throw error;
    } finally { this.#busy = false; }
  }

  result() { return this.#transport.result(); }
  async endInput() { this.#available = false; return this.#transport.endInput(); }
}

export async function connectLeanPlayer({ config, episode, root = DEFAULT_ROOT, python = 'py', timeoutMs = 45000, startupTimeoutMs = timeoutMs, emitText = null, onHostNotice = null, onTransport = null, onRequestTiming = null, requireHandoff = false }) {
  if (![config, episode, root].every(value => typeof value === 'string' && isAbsolute(value)))
    throw new Error('absolute config, episode and root required');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('positive timeoutMs required');
  if (!Number.isFinite(startupTimeoutMs) || startupTimeoutMs <= 0) throw new Error('positive startupTimeoutMs required');
  if(typeof requireHandoff!=='boolean')throw new Error('requireHandoff must be boolean');
  const child = spawn(python, ['-X', 'utf8', '-u', resolve(DEFAULT_ROOT, 'player_session.py'), '--config', config, '--episode', episode,
    ...(requireHandoff?['--require-handoff']:[])], {
    cwd: DEFAULT_ROOT, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
  });
  const transport = new LeanPlayerTransport(child, { timeoutMs, startupTimeoutMs, emitText, onHostNotice, onRequestTiming });
  try {
    if (onTransport !== null) {
      if (typeof onTransport!=='function') throw new Error('onTransport must be a host callback');
      onTransport(transport);
    }
    const startup = await transport.ready();
    return { transport, startup };
  } catch (error) {
    // Expose the original process even on startup timeout; never orphan it or
    // relaunch a second host whose first host may already have armed actions.
    error.transport = transport;
    throw error;
  }
}

export async function connectAgentPlayer(options) {
  if (typeof options?.emitText !== 'function') throw new Error('emitText function required');
  const connection = await connectLeanPlayer(options);
  try { return await new AgentPlayer(connection, options.emitText).ready(); }
  catch (error) { error.transport = connection.transport; throw error; }
}
