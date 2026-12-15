// Optional developer events have their own file and sequence in the session's
// logs directory. Synchronous writes here do not use the Host event loop,
// its EventStore tail, or its shared asynchronous filesystem thread pool.
import {closeSync,openSync,writeFileSync} from 'node:fs';
import {parentPort,workerData} from 'node:worker_threads';

const file=openSync(workerData.path,'wx');
let sequence=0;
parentPort.on('message',data=>{
  if(data===null){
    closeSync(file);
    parentPort.close();
    return;
  }
  writeFileSync(file,JSON.stringify({...data,type:'api_feedback',sequence:++sequence})+'\n');
});
