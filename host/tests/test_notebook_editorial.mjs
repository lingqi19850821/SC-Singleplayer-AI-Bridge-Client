import test from 'node:test';
import assert from 'node:assert/strict';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {readFileSync} from 'node:fs';

const host = resolve(process.env.SCAPI_TEST_HOST_DIR ?? join(import.meta.dirname,'..'));
const fromHost = name => import(pathToFileURL(join(host,name)).href);
const {rolePrompt,roleTools} = await fromHost('protocol.mjs');
const {ThreeRoleClient} = await fromHost('coordinator.mjs');
const manual = readFileSync(join(host,'ai-player-manual.md'),'utf8');
const episode = {outcome:'victory',run_ref:'example',episode_id:'mission',review_id:'review'};
for (const role of ['interaction','operator','tactics']) {
  test(role+' receives the right source-preservation rules at startup and final review',()=>{
    const prompt = rolePrompt(role).replace(/\s+/g,' ');
    const tool = roleTools(role).find(t=>t.name==='scapi_experience');
    const msg = ThreeRoleClient.prototype.experienceFinalizeReviewMessage.call(
      {experienceFinalizeTimeoutMs:1200},episode,role);
    assert.equal(msg.review_id,episode.review_id);
    assert.equal(msg.run_ref,episode.run_ref);
    assert.equal(msg.scope,'global');
    assert.equal(msg.actions_frozen,true);
    assert.match(msg.instruction,/review_id .*scope: "global"/);
    assert.match(msg.instruction,/search.*get/);
    assert.match(tool.description,/key=value/);
    assert.match(tool.description,/verbatim.*repeated lines/);
    assert.match(prompt,/compact, self-explanatory key=value/);
    assert.match(prompt,/API fields, status codes/);
    assert.match(prompt,/exempt from lesson compression, timestamp removal and deduplication/);
    if(role==='interaction'){
      assert.match(prompt,/entire original text verbatim.*punctuation, line breaks/);
      assert.match(prompt,/repeated line on restart/);
      assert.match(prompt,/partial frame stays partial/);
      assert.doesNotMatch(prompt,/record or revise your story note/);
      assert.match(msg.instruction,/完整原文.*重复.*逐字.*正文不变.*另记/);
      assert.doesNotMatch(msg.instruction,/键值|revise|流水账/);
    }else{
      assert.match(msg.instruction,/键值.*英文专名.*API 字段.*状态码.*测量.*反例.*revise.*refute/);
      assert.doesNotMatch(msg.instruction,/剧情观察/);
      assert.doesNotMatch(prompt,/record the observed briefing/);
      if(role==='operator')assert.match(prompt,/command card label and slot.*disabled_text.*error_text/);
      else assert.match(prompt,/digest field names.*measurements.*incidental rosters/);
    }
  });
}
test('the queried manual retains story sources and preserves exact lesson identifiers',()=>{
  assert.match(manual,/compact .key=value.*API fields, status codes/);
  assert.match(manual,/each story observation verbatim.*repeated dialogue.*without changing the text/);
  assert.match(manual,/history:true/);
});
