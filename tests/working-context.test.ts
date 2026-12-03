import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Application } from '../src/application.js';
import { SQLiteStore } from '../src/adapters/sqlite.js';
import { ByteTokenCounter } from '../src/context.js';
import { wireMessages } from '../src/adapters/chat-completions.js';
import { RequestError } from '../src/errors.js';
import type { Prompt, ModelTool } from '../src/domain.js';
import { DEFAULT_INSTRUCTIONS } from '../src/prompt-template.js';
const LEAN = DEFAULT_INSTRUCTIONS.replace(' {{features}}', ''); // the budgets below were tuned for the prompt without the feature list
const schema: ModelTool = {type:'function',function:{name:'lookup',description:'Read state',parameters:{type:'object',properties:{step:{type:'integer'}},required:['step']}}};
const checkpoint = '{"goal":"finish the task","constraints":[],"decisions":[],"disagreements":[],"progress":["Earlier reads completed; keep their recorded results."],"artifacts":[],"pending_actions":[]}';
const message = {server:'s',channel:'t',taskId:'t',author:'alice',id:'request',text:'Finish the task',addressed:true};

test('long active native-tool loops checkpoint complete pairs and retain original results', async t => {
  const store = new SQLiteStore(); t.after(()=>store.close());
  const prompts: Prompt[] = []; let rounds = 0, reads = 0, checkpoints = 0;
  const counter = new ByteTokenCounter();
  const app = new Application(store,{async *stream(prompt){
    prompts.push(prompt);
    if(prompt.purpose === 'checkpoint'){assert.ok(prompt.maxOutputTokens! > 1024 && prompt.maxOutputTokens! <= 8192);checkpoints++;yield {kind:'text',payload:{text:checkpoint}};return;}
    const items=wireMessages(prompt);
    for(const [index,item] of items.entries()) if(item.tool_calls) {
      assert.ok(items.slice(index+1,index+1+item.tool_calls.length).every(result=>result.role==='tool'));
    }
    if(++rounds<=8) yield {kind:'tool_call',payload:[{id:`call_${rounds}`,name:'lookup',arguments:{step:rounds}}]};
    else yield {kind:'text',payload:{text:'Finished all eight reads.'}};
  }},{allowedChannels:[{server:'s',channel:'t'}],maxInputChars:8000,maxOutputTokens:1024},undefined,
  {harness:store,tools:{catalog:()=>'',schemas:()=>[schema],execute:async()=>{reads++;return {text:`Read ${reads} completed. `+'x'.repeat(4000)};}}});
  const reply=await app.handle(message);
  assert.equal(reply?.text,'Finished all eight reads.'); assert.equal(reads,8); assert.ok(checkpoints>0);
  for(const prompt of prompts) {
    const schemas=prompt.tools?counter.count([{role:'system',content:JSON.stringify(prompt.tools)}]):0;
    assert.ok(counter.count([...prompt.prefix,...prompt.history,...prompt.inputs])+schemas<=8000);
  }
  assert.equal(store.agentTurns(message).length,8);
  for(const turn of store.agentTurns(message)) assert.ok((turn.results['0'] as {text:string}).text.length>4000);
  assert.ok(store.historyArchive(JSON.stringify(['s','t','t'])).some(item=>item.content.includes('working_checkpoint')));
});

test('history is checkpointed before selection so the first successful tool has working space', async t => {
  const store = new SQLiteStore(); t.after(()=>store.close()); let main = 0, reads = 0, checkpoints = 0;
  const app = new Application(store,{async *stream(prompt){
    if(prompt.purpose==='checkpoint'){checkpoints++;yield {kind:'text',payload:{text:checkpoint}};return;}
    main++;
    if(main===1) yield {kind:'text',payload:{text:'Previous task evidence: '+'h'.repeat(6000)}};
    else if(main===2) yield {kind:'tool_call',payload:[{id:'call_profile',name:'lookup',arguments:{step:1}}]};
    else yield {kind:'text',payload:{text:'Profile checked.'}};
  }},{allowedChannels:[{server:'s',channel:'t'}],maxInputChars:8000,maxOutputTokens:1024,instructions:LEAN},undefined,
  {tools:{catalog:()=>'',schemas:()=>[schema],execute:async()=>{reads++;return 'Profile: alice. '+'p'.repeat(2000);}}});
  await app.handle({...message,id:'earlier',text:'Earlier task'});
  const reply=await app.handle(message);
  assert.equal(reply?.text,'Profile checked.'); assert.equal(reads,1); assert.ok(checkpoints>0);
});

test('task checkpoints quote archived turns and end with a fresh JSON request', async t => {
  const store = new SQLiteStore(); t.after(() => store.close());
  let checkpoints = 0, replies = 0;
  const app = new Application(store, { async *stream(prompt) {
    if (prompt.purpose === 'checkpoint') {
      checkpoints++;
      const wire = wireMessages(prompt);
      assert.ok(wire.every(item => item.role === 'system' || item.role === 'user'));
      const final = JSON.parse(String(wire.at(-1)?.content));
      assert.match(final.instruction, /Produce the JSON checkpoint now/);
      assert.ok(final.checkpoint_limits.max_utf8_bytes > 0);
      const evidence = prompt.inputs.slice(0, -1).map(item => JSON.parse(item.content).recorded_evidence);
      assert.ok(evidence.every(item => item && typeof item.content === 'string'));
      if (checkpoints === 1) assert.ok(evidence.some(item => item.role === 'assistant' && item.content.includes('Earlier answer')));
      assert.ok(new ByteTokenCounter().count([...prompt.prefix, ...prompt.inputs]) <= 8000);
      yield { kind: 'text', payload: { text: checkpoint } }; return;
    }
    yield { kind: 'text', payload: { text: ++replies <= 7 ? 'Earlier answer: ' + 'h'.repeat(2200) : 'Task continued.' } };
  } }, { allowedChannels: [{ server: 's', channel: 't' }], maxInputChars: 8000, maxOutputTokens: 1024 });
  for (let index = 0; index < 9; index++) await app.handle({ ...message, id: `request_${index}` });
  assert.ok(checkpoints > 1, 'Exercise summarizing both original turns and an existing checkpoint');
  assert.equal((await store.history(JSON.stringify(['s', 't', 't']))).at(-1)?.content, 'Task continued.');
  assert.ok(store.historyArchive(JSON.stringify(['s', 't', 't'])).some(item => item.content.includes('Earlier answer')));
});

for (const invalid of ['prose', 'tool call'] as const) test(`a ${invalid} checkpoint retains original task history`, async t => {
  const store = new SQLiteStore(); t.after(() => store.close());
  const app = new Application(store, { async *stream(prompt) {
    if (prompt.purpose === 'checkpoint') {
      yield { kind: 'text', payload: { text: invalid === 'prose' ? 'Continue the discussion.' : checkpoint } };
      if (invalid === 'tool call') yield { kind: 'tool_call', payload: [{ name: 'lookup', arguments: {} }] };
      return;
    }
    yield { kind: 'text', payload: { text: 'Original evidence: ' + 'h'.repeat(6000) } };
  } }, { allowedChannels: [{ server: 's', channel: 't' }], maxInputChars: 8000, maxOutputTokens: 1024 }, undefined,
  { tools: { schemas: () => [], catalog: () => '', execute: async () => { assert.fail('Checkpoint tool calls must never execute'); } } });
  await app.handle({ ...message, id: 'earlier' });
  const key = JSON.stringify(['s', 't', 't']);
  const original = await store.taskContext(key);
  await assert.rejects(app.handle(message), error => error instanceof RequestError && error.code === 'CHECKPOINT_INVALID');
  assert.deepEqual(await store.taskContext(key), original);
});


test('restart reconstructs checkpointed rounds without executing completed tools again', async t => {
  const store=new SQLiteStore();t.after(()=>store.close());let reads=0,requests=0,failed=false;
  const llm: import('../src/ports.js').LLM={async *stream(prompt){
    if(prompt.purpose==='checkpoint'){yield {kind:'text',payload:{text:checkpoint}};return;}
    requests++;
    if(reads===4 && !failed){failed=true;throw new TypeError('temporary stream failure');}
    if(reads<8)yield {kind:'tool_call',payload:[{id:`call_${reads+1}`,name:'lookup',arguments:{step:reads+1}}]};
    else yield {kind:'text',payload:{text:'Recovered and finished.'}};
  }};
  const policy={allowedChannels:[{server:'s',channel:'t'}],maxInputChars:8000,maxOutputTokens:1024};
  const services={harness:store,tools:{catalog:()=>'',schemas:()=>[schema],execute:async()=>{reads++;return {text:'Completed read '+reads+'x'.repeat(4000)};}}};
  await assert.rejects(new Application(store,llm,policy,undefined,services).handle(message),/temporary stream failure/);
  assert.equal(reads,4);
  const reply=await new Application(store,llm,policy,undefined,services).handle(message,true);
  assert.equal(reply?.text,'Recovered and finished.');assert.equal(reads,8);assert.equal(store.agentTurns(message).length,8);
  assert.equal(reply?.toolActivity?.filter(item=>item.reused).length,4);assert.ok(requests>8);
});

/** Nine replies fill a task's history; the checkpoint model answers with `progress` of the given size. */
async function runWithCheckpointOf(t: { after(fn: () => void): void }, progressChars: number, maxInputChars: number, replyChars: number) {
  const store = new SQLiteStore(); t.after(() => store.close());
  let checkpoints = 0, replies = 0;
  const big = JSON.stringify({ goal: 'g', constraints: [], decisions: [], disagreements: [], progress: ['p'.repeat(progressChars)], artifacts: [], pending_actions: [] });
  const app = new Application(store, { async *stream(prompt) {
    if (prompt.purpose === 'checkpoint') { checkpoints++; yield { kind: 'text', payload: { text: big } }; return; }
    yield { kind: 'text', payload: { text: ++replies <= 7 ? 'Earlier answer: ' + 'h'.repeat(replyChars) : 'Task continued.' } };
  } }, { allowedChannels: [{ server: 's', channel: 't' }], maxInputChars, maxOutputTokens: 1024 });
  let last: string | undefined;
  for (let index = 0; index < 9; index++) last = (await app.handle({ ...message, id: `request_${index}` }))?.text;
  return { checkpoints, last };
}

test('checkpoint summary larger than 2048 tokens is accepted', async t => {
  const { checkpoints, last } = await runWithCheckpointOf(t, 3000, 20000, 5000);
  assert.ok(checkpoints > 0);
  assert.equal(last, 'Task continued.');
});

test('checkpoint that does not free context is rejected', async t => {
  await assert.rejects(runWithCheckpointOf(t, 30000, 8000, 2200), (error: unknown) => (error as { code?: string }).code === 'CHECKPOINT_TOO_LARGE');
});
