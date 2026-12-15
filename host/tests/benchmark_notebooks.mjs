// Offline comparison. Every run creates pristine, disposable v63 role stores.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
const host=resolve(process.env.SCAPI_TEST_HOST_DIR??join(import.meta.dirname,'..'));
const load=name=>import(pathToFileURL(join(host,name)).href);
const {ThreeRoleClient,SerializedTransport}=await load('coordinator.mjs');
const {NotebookRetrieval}=await load('rag_client.mjs');
const root=process.env.SCAPI_TEST_API_ROOT,python=process.env.SCAPI_TEST_PYTHON;
assert.ok(root&&python);
const roles=['interaction','operator','tactics'];
const samples=[
  ['interaction','存档','interaction'],['operator','兵营','operator:barracks'],
  ['tactics','用飞机运送乘客越过湖面','tactics'],
  ['interaction','读档','interaction:load'],['operator','如何修复受损建筑？','operator'],
  ['tactics','north crossing high tide','tactics:counter'],
  ['interaction','暂停','interaction:pause'],['operator','eastern port storms','operator:tail'],
  ['tactics','bridge unsafe floods','tactics:long'],
  ['interaction','月球表面的重力是多少',null],['operator','种植向日葵',null],
  ['tactics','quantum superconductivity',null]
];
function distribution(ms){
  const a=ms.slice().sort((x,y)=>x-y);
  const at=p=>+a[Math.ceil(a.length*p)-1].toFixed(2);
  return {n:a.length,p50:at(.5),p95:at(.95),max:at(1)};
}
const dir=await mkdtemp(join(tmpdir(),'SCAPI retrieval comparison '));
const shared=join(dir,'shared');
const client=new ThreeRoleClient({root,pythonExecutable:python,sharedExperienceDir:shared,
  saveContextDir:join(dir,'contexts')});
const diagnostics=[];
const events=x=>diagnostics.push(x);
const vector=new NotebookRetrieval({assets:process.env.SCAPI_RAG_RUNTIME,onDiagnostic:events});
const lexical=new NotebookRetrieval({assets:join(dir,'absent'),onDiagnostic:events});
function memory(){
  const pids=[...new Set(diagnostics.filter(e=>e.pid).map(e=>e.pid))];
  const stats=process.platform!=='win32'?null:spawnSync('powershell.exe',['-NoProfile','-Command',
    'Get-Process -Id '+pids.join(',')+' -ErrorAction SilentlyContinue | Select-Object Id,WorkingSet64,CPU | ConvertTo-Json -Compress'],
    {encoding:'utf8',windowsHide:true});
  return {host_rss:process.memoryUsage().rss,helpers:stats?.stdout?JSON.parse(stats.stdout):null};
}
try{
  const seed=spawnSync(python,['-B',join(import.meta.dirname,'rag_fixtures.py'),root,dir,'--benchmark'],{encoding:'utf8'});
  assert.equal(seed.status,0,seed.stderr);
  const ids=JSON.parse(seed.stdout);
  const wanted=samples.filter(x=>x[2]).length;
  const first={},all={},listMs=[];
  for(const role of roles){
    all[role]=new Set();
    let cursor=0,pages=0;
    const started=performance.now();
    do{
      const t=performance.now();
      const result=await client.experience(role,{operation:'list',scope:'global',cursor});
      assert.equal(result.status,'ok',JSON.stringify(result).slice(0,240));
      listMs.push(performance.now()-t);
      if(!pages++)first[role]=new Set(result.entries.map(x=>x.entry_id));
      for(const x of result.entries)all[role].add(x.entry_id);
      if(!result.has_more)break;
      assert.ok(result.next_cursor>cursor);cursor=result.next_cursor;
    }while(true);
    console.log(JSON.stringify({mode:'list',role,pages,entries:all[role].size,wall_ms:performance.now()-started}));
  }
  const contained=set=>samples.filter(([role,,key])=>key&&set[role].has(ids[key])).length;
  console.log(JSON.stringify({mode:'list',first32:contained(first),allPages:contained(all),wanted,
    per_page_ms:distribution(listMs),false_positive_rate:null,reason:'No relevance ranking or empty-answer decision in list'}));
  assert.equal(contained(all),wanted);
  const wire=[];
  const game=new SerializedTransport({async request(request){wire.push(request.op);return {result:{status:'ok'}};}});
  const run=async (service,mode,rounds)=>{
    client.notebooks=service;
    const ready=performance.now(),modes={},hits=new Map();
    if(mode==='hybrid'){
      await Promise.all(roles.map(r=>client.warmNotebook(r)));
      while(new Set(diagnostics.filter(e=>e.event==='index_ready'&&e.scope==='global'&&e.count>=1000).map(e=>e.role)).size<3){
        if(performance.now()-ready>180000)throw Error(JSON.stringify(diagnostics.slice(-6)));
        await delay(50);
      }
    }
    const warm=performance.now()-ready,ms=[],camera=[],observed=[],before=memory();
    let early=0;
    for(let n=0;n<rounds;n++){
      const slot=(n%4)*3;
      let done=0;
      const batch=samples.slice(slot,slot+3).map(async ([role,query,key])=>{
        const start=performance.now();
        const row=await client.experience(role,{operation:'search',scope:'global',query});
        ms.push(performance.now()-start);done++;
        assert.equal(row.status,'ok',JSON.stringify({role,query,row}));
        modes[row.mode]=(modes[row.mode]??0)+1;
        const rank=key?row.entries.findIndex(e=>e.entry_id===ids[key])+1:null;
        if(n<4)observed.push({role,query,rank,count:row.entries.length,top:row.entries[0]?.content.slice(-90)});
        const metric=hits.get(query)??{key,attempts:0,top1:0,top5:0,wrong:0};
        metric.attempts++;
        if(rank===1)metric.top1++;
        if(rank>0)metric.top5++;
        if(!key&&row.entries.length)metric.wrong++;
        hits.set(query,metric);
      });
      const t=performance.now();
      await game.request({op:'camera'});
      camera.push(performance.now()-t);
      if(!done)early++;
      await Promise.all(batch);
    }
    const sum=(k,answer)=>[...hits.values()].filter(m=>!!m.key===answer).reduce((s,m)=>s+m[k],0);
    console.log(JSON.stringify({mode,modes,warm_ms:warm,ms:distribution(ms),camera_fixture_ms:distribution(camera),
      camera_before_search:early,rounds,observed,positive:sum('attempts',true),top1:sum('top1',true),
      top5:sum('top5',true),empty:sum('attempts',false),false_positives:sum('wrong',false),before,after:memory()}));
    assert.equal(early,rounds);
  };
  await run(lexical,'lexical',4);
  await lexical.close();
  await run(vector,'hybrid',process.argv.includes('--soak')?200:4);
  assert.ok(wire.every(op=>op==='camera'));
}finally{
  await Promise.all([lexical.close(),vector.close()]);
  await rm(dir,{recursive:true,force:true,maxRetries:4});
}
