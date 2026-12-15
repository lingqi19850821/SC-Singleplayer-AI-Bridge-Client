// Source-only JSONL UI diagnostics. No game, login or model runtime.
import {EventEmitter} from 'node:events';
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
import {attachGateway} from './gateway.mjs';

export function serve({input=process.stdin,output=process.stdout}={}){
  const lines=createInterface({input});
  const client=Object.assign(new EventEmitter(),{
    initialized:false,stopped:false,status:()=>({}),
    initialize(){this.initialized=true;},
    account:()=>({logged_in:false,phase:'signed_out'}),
    models:()=>({data:[]}),
    stop(){this.stopped=true;return Promise.resolve({status:'stopped',native_cleanup_verified:false});},
    close:()=>({status:'closed',native_cleanup_verified:false}),
  });
  const peer=new EventEmitter();
  peer.send=value=>{
    output.write(JSON.stringify(value)+'\n');
    if(value?.result?.status==='closed')lines.close();
  };
  peer.close=()=>lines.close();
  const gateway=attachGateway(peer,{client,hostSettings:{gameSupportReason:'local_diagnostics_only'}});
  lines.on('line',line=>{
    if(line.length>128*1024){lines.close();return;}
    try{peer.emit('message',JSON.parse(line));}
    catch{peer.send({id:null,ok:false,error:{message:'Invalid diagnostics request.'}});}
  });
  lines.on('close',()=>{peer.emit('close');gateway.detach();input.pause();});
  return {client,lines};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)serve();
