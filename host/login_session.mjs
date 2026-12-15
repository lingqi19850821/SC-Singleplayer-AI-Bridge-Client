// One host-owned ChatGPT browser/device login. IDs/URLs/codes stay in the direct RPC path;
// state events and program records contain only redacted status information.
import {safeErrorMetadata} from './codex_player_driver.mjs';

const busy=new Set(['starting','waiting','canceling','cancel_unconfirmed','signed_in','logged_in']);
const nonempty=value=>typeof value==='string'&&value.trim().length>0;
function canceled(){return Object.assign(new Error('ChatGPT sign-in was canceled.'),{code:'login_canceled'});}
const automaticFailure={login_timeout:'ChatGPT sign-in timed out; the login was canceled. You can retry.',
  invalid_login_response:'Invalid ChatGPT login response; expected a matching login type, login ID and HTTPS authorization URL (plus a device code when requested).',
  invalid_login_completion:'Conflicting early login completions; the login was canceled. You can retry.'};
function canceledAttempt(attempt){return automaticFailure[attempt.cancelReason]
  ?Object.assign(new Error(automaticFailure[attempt.cancelReason]),{code:attempt.cancelReason}):canceled();}
function safeError(error,attempt,extraId){
  const meta=safeErrorMetadata(error)??{message:'ChatGPT sign-in failed.'};
  const scrub=value=>{
    let result=String(value);
    if(nonempty(attempt?.userCode))result=result.replaceAll(attempt.userCode,'[DEVICE CODE OMITTED]');
    result=result.replace(/https?:\/\/[^\s<>"']+/gi,'[URL OMITTED]')
      .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,'[EMAIL OMITTED]')
      .replace(/((?:login[_-]?id|user[_-]?code|device[_-]?code|token)\s*[:=]\s*)[^\s,;"'}]+/gi,'$1[REDACTED]');
    for(const id of [attempt?.loginId,extraId])if(nonempty(id))result=result.replaceAll(id,'[LOGIN ID OMITTED]');
    return result;
  };
  return {message:scrub(meta.message),...(typeof meta.code==='number'?{code:meta.code}:
    typeof meta.code==='string'?{code:scrub(meta.code)}:{}),...(meta.outcomeUnknown===true?{outcomeUnknown:true}:{})};
}
function responseValid(value,type){
  if(value?.type!==type||!nonempty(value.loginId))return false;
  const url=type==='chatgptDeviceCode'?value.verificationUrl:value.authUrl;
  if(!nonempty(url)||(type==='chatgptDeviceCode'&&!nonempty(value.userCode)))return false;
  try{return new URL(url).protocol==='https:';}catch{return false;}
}

export class ChatGPTLoginSession {
  constructor({rpc,onState=()=>{},onAccount=()=>{},record=async()=>{},isStopped=()=>false,timeoutMs=300000}){
    if(typeof rpc?.request!=='function'||!Number.isFinite(timeoutMs)||timeoutMs<=0)throw new Error('Invalid login session configuration');
    Object.assign(this,{rpc,onState,onAccount,record,isStopped,timeoutMs});this.phase='idle';this.attempt=null;
  }
  async state(phase,extra={}){
    this.phase=phase;const event={phase,...extra};
    // Logging/callback failures must never produce unhandled notification errors.
    await Promise.allSettled([Promise.resolve().then(()=>this.onState(event)),
      Promise.resolve().then(()=>this.record('login_state',event))]);
  }
  clearTimer(attempt){if(attempt?.timer)clearTimeout(attempt.timer);if(attempt)attempt.timer=null;}
  current(attempt){return this.attempt===attempt&&attempt.active&&!attempt.cancelRequested&&!this.isStopped();}
  async fail(attempt,error,reason='login_failed',extraId){
    if(!this.current(attempt))return {status:'ignored',phase:this.phase};
    attempt.active=false;attempt.finished=true;this.clearTimer(attempt);
    await this.state('failed',{reason,error:safeError(error,attempt,extraId)});
    return {status:'failed',phase:this.phase};
  }
  async start({mode='browser'}={}){
    if(!['browser','device_code'].includes(mode))throw new Error('Unsupported ChatGPT login mode.');
    if(this.isStopped())throw new Error('Client stopped; ChatGPT sign-in is unavailable.');
    if(busy.has(this.phase))return {status:'ignored',phase:this.phase};
    let settle;
    const type=mode==='device_code'?'chatgptDeviceCode':'chatgpt';
    const attempt={active:true,loginId:null,userCode:null,early:null,accepting:false,requestSent:false,cancelRequested:false,
      settled:new Promise(resolve=>{settle=resolve;}),settle:outcome=>settle(outcome)};
    this.attempt=attempt;
    attempt.timer=setTimeout(()=>{this.cancel('login_timeout').catch(()=>{});},this.timeoutMs);attempt.timer.unref?.();
    await this.state('starting');
    try{
      if(attempt.cancelRequested||this.isStopped()){
        attempt.settle({notStarted:true});if(!attempt.cancelRequested)await this.cancel('client_stopped');throw canceled();
      }
      attempt.requestSent=true;
      const result=await this.rpc.request('account/login/start',type==='chatgptDeviceCode'?{type}:{
        type,useHostedLoginSuccessPage:false,codexStreamlinedLogin:false});
      // A trusted response ID is useful for cancellation even if its URL is invalid.
      if(result?.type===type&&nonempty(result.loginId))attempt.loginId=result.loginId;
      if(result?.type===type&&type==='chatgptDeviceCode'&&nonempty(result.userCode))attempt.userCode=result.userCode;
      attempt.settle({result});
      if(attempt.cancelRequested)throw canceledAttempt(attempt);
      if(this.isStopped()){await this.cancel('client_stopped');throw canceled();}
      if(!responseValid(result,type)){await this.cancel('invalid_login_response');throw canceledAttempt(attempt);}
      await this.state('waiting');
      if(!this.current(attempt))throw canceledAttempt(attempt);
      attempt.accepting=true;
      const early=attempt.early;attempt.early=null;
      if(early?.loginId===attempt.loginId)await this.complete(attempt,early);
      if(attempt.cancelRequested||this.isStopped())throw canceledAttempt(attempt);
      if(this.phase==='signed_in')return {status:'signed_in',phase:this.phase};
      if(this.phase==='failed')throw new Error('ChatGPT sign-in failed; see login status.');
      return type==='chatgptDeviceCode'
        ?{type,loginId:attempt.loginId,verificationUrl:result.verificationUrl,userCode:result.userCode}
        :{type,loginId:attempt.loginId,authUrl:result.authUrl};
    }catch(error){
      attempt.settle({error});
      if(attempt.cancelRequested)throw canceledAttempt(attempt);
      if(error.outcomeUnknown===true){
        attempt.active=false;this.clearTimer(attempt);
        await this.state('cancel_unconfirmed',{reason:'login_start_unconfirmed',error:safeError(error,attempt)});
        throw Object.assign(new Error('ChatGPT login start outcome is unknown; another login cannot be started safely.'),{code:'login_start_unconfirmed'});
      }
      const metadata=safeError(error,attempt);await this.fail(attempt,error);
      throw Object.assign(new Error(metadata.message),{code:metadata.code??'login_failed'});
    }
  }
  async cancel(reason='user_cancel'){
    const attempt=this.attempt;
    if(attempt?.cancelTask)return attempt.cancelTask;
    if(!attempt||attempt.finished||!attempt.active)return {status:'ignored',phase:this.phase};
    // Invalidate completion/account-read work synchronously, before any await.
    attempt.cancelRequested=true;attempt.active=false;attempt.early=null;this.clearTimer(attempt);
    const publicReason=['user_cancel','client_stopped',...Object.keys(automaticFailure)].includes(reason)?reason:'user_cancel';
    attempt.cancelReason=publicReason;
    attempt.cancelTask=(async()=>{
      await this.state('canceling',{reason:publicReason});
      const outcome=await attempt.settled;
      try{
        if(!outcome.notStarted){
          if(!nonempty(attempt.loginId))throw new Error('Login cancellation could not be confirmed: start returned no trusted login ID.');
          const result=await this.rpc.request('account/login/cancel',{loginId:attempt.loginId});
          if(result?.status!=='canceled')throw new Error('Login cancellation was not confirmed by the server.');
        }
        attempt.finished=true;
        if(automaticFailure[publicReason])await this.state('failed',{reason:publicReason,
          error:{message:automaticFailure[publicReason]}});
        else await this.state('canceled',{reason:publicReason});
        return {status:'canceled',phase:this.phase};
      }catch(error){
        await this.state('cancel_unconfirmed',{reason:publicReason,error:safeError(error,attempt)});
        return {status:'cancel_unconfirmed',phase:this.phase};
      }
    })();
    return attempt.cancelTask;
  }
  receive(params){
    // This entry point is deliberately safe to invoke without an await from an
    // RPC event emitter. Only the matching current server ID can change state.
    return this.receiveCompletion(params).catch(async error=>{
      const attempt=this.attempt;
      if(attempt)await this.fail(attempt,error);
      return {status:'failed',phase:this.phase};
    });
  }
  async receiveCompletion(params){
    const attempt=this.attempt;
    if(!attempt||!this.current(attempt)||!nonempty(params?.loginId))return {status:'ignored',phase:this.phase};
    if(!attempt.accepting){
      // Deduplicate a single early completion. Conflicting IDs cannot be
      // authenticated before start returns: cancel explicitly instead of
      // silently dropping a potentially legitimate completion.
      if(attempt.early&&attempt.early.loginId!==params.loginId){
        this.cancel('invalid_login_completion').catch(()=>{});
        return {status:'canceling',phase:this.phase};
      }
      if(!attempt.early)attempt.early={loginId:params.loginId,success:params.success,error:safeError(params.error,attempt,params.loginId)};
      return {status:'pending',phase:this.phase};
    }
    if(params.loginId!==attempt.loginId)return {status:'ignored',phase:this.phase};
    return this.complete(attempt,params);
  }
  async complete(attempt,params){
    if(!this.current(attempt)||attempt.verifying)return {status:'ignored',phase:this.phase};
    if(params.success!==true)return this.fail(attempt,params.error??new Error('ChatGPT sign-in was not successful.'),'login_failed',params.loginId);
    attempt.verifying=true;
    try{
      const result=await this.rpc.request('account/read',{refreshToken:false});
      if(!this.current(attempt))return {status:'ignored',phase:this.phase};
      if(result?.account?.type!=='chatgpt')return this.fail(attempt,new Error('ChatGPT login completed but the account is not signed in with ChatGPT.'));
      const account={logged_in:true,authMode:'chatgpt',planType:result.account.planType??null};
      // Commit before external callbacks; cancellation cannot resurrect an
      // invalidated account-read result or race a later signed-in state.
      attempt.active=false;attempt.finished=true;this.clearTimer(attempt);this.phase='signed_in';
      await Promise.allSettled([Promise.resolve().then(()=>this.onAccount(account))]);
      await this.state('signed_in');return {status:'signed_in',phase:this.phase};
    }catch(error){return this.fail(attempt,error);}
  }
}
