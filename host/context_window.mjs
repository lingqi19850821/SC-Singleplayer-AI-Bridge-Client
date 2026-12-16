import {readFile} from 'node:fs/promises';
import {join} from 'node:path';

const positive=value=>Number.isSafeInteger(value)&&value>0;

function windowRange(row){
  const base=row?.context_window??row?.contextWindow;
  const max=row?.max_context_window??row?.maxContextWindow;
  if(!positive(base)||!positive(max)||max<=base)return null;
  const percent=row.effective_context_window_percent??row.effectiveContextWindowPercent;
  // Codex reports usable input tokens, not the configured (nominal) window.
  const effective=positive(percent)&&percent<=100?Number(BigInt(max)*BigInt(percent)/100n):null;
  return {base,max,effective};
}

// model/list on Codex 0.177.1 lacks window sizes. Only supplement models
// returned by that RPC, from this session's initially empty CODEX_HOME.
export async function withContextWindows(rows,runtimeHome){
  const cached=new Map();
  if(runtimeHome){
    try{
      const {models}=JSON.parse(await readFile(join(runtimeHome,'models_cache.json'),'utf8'));
      if(Array.isArray(models))for(const row of models){
        if(typeof row?.slug==='string')cached.set(row.slug,cached.has(row.slug)?null:windowRange(row));
      }
    }catch{
      // A missing or partially written cache must not break default startup.
    }
  }
  return rows.map(row=>{
    const direct=['context_window','contextWindow','max_context_window','maxContextWindow'].some(key=>Object.hasOwn(row,key));
    const range=direct?windowRange(row):cached.get(row.model??row.id??row.slug);
    return {...row,contextWindowRange:range??null};
  });
}

export function contextStatus(state){
  const range=state.selection?.contextWindowRange;
  if(!range)return null;
  const actual=state.effectiveContextWindow??null;
  const status=actual===null?'pending':range.effective===null?'reported':
    actual===range.effective?'confirmed':'mismatch';
  return {requested:range.max,expected:range.effective,actual,status};
}
