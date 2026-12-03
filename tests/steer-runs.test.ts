import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SQLiteStore } from '../src/adapters/sqlite.js';
import { ToolRegistry } from '../src/tools.js';
import { Application } from '../src/application.js';
import { ChatCompletionsLLM } from '../src/adapters/chat-completions.js';
import type { Json, Message } from '../src/domain.js';

const options = {baseUrl:'https://example.com/v1',apiKey:'test',model:'test'};
const response = (choices: unknown[]) => new Response(choices.map(choice => `data: ${JSON.stringify({choices:[choice]})}\n\n`).join('') + 'data: [DONE]\n\n');
const oneCall = () => response([{index:0,delta:{tool_calls:[{index:0,id:'call_one',type:'function',function:{name:'change',arguments:'{"query":"one"}'}}]},finish_reason:'tool_calls'}]);
const done = () => response([{index:0,delta:{content:'Done.'},finish_reason:'stop'}]);
const request: Message = {server:'s',channel:'c',id:'request',author:'alice',text:'Change the thing',addressed:true};
const queued = (patch: Partial<Message>): Message => ({server:'s',channel:'c',id:'later',author:'alice',text:'Actually use blue, not red. Keep it short and friendly.',addressed:true,...patch});

// A run with one write tool. The callback runs during the call, as a user sending a message would.
const run = async (store: SQLiteStore, during: () => Promise<void>, second: () => Response = done) => {
  await store.enqueueJob(request);
  const job = await store.claimJob('s');
  assert.equal(job?.message.id, 'request');
  const registry = new ToolRegistry(store, async () => true);
  const ran: string[] = [];
  registry.register({name:'change',surface:'top',description:'Change it',fields:{query:{type:'string',description:'What',required:true}},access:'member',effect:'write',retrySafe:true,
    async execute(_context, args){ ran.push(String(args.query)); await during(); return {text:'Changed '+String(args.query)}; }});
  const tools = {
    catalog: () => registry.catalog(), schemas: () => registry.schemas(),
    execute: (m: Message, call: {name:string;arguments:Record<string,Json>}, id: string) => registry.invokeResult(m, call.name, call.arguments, id, 'agent'),
  };
  const bodies: string[] = [];
  const llm = new ChatCompletionsLLM(options, async (_url, init) => { bodies.push(String(init?.body)); return bodies.length === 1 ? oneCall() : second(); });
  const steering = { claim: async (m: Message) => store.steerJobs(m.server, m.channel, m.author, m.id), release: async (m: Message, ids: readonly string[]) => store.unsteerJobs(m.server, ids) };
  const app = new Application(store, llm, {allowedChannels:[{server:'s',channel:'c'}]}, undefined, {tools, harness: store, steering});
  const reply = await app.handle(request, true).catch(error => error as Error);
  return { ran, bodies, reply, job: job! };
};

test('queued_message_of_the_same_user_steers_the_run', async t => {
  const store = new SQLiteStore(); t.after(() => store.close());
  const result = await run(store, async () => { await store.ingest(queued({})); await store.enqueueJob(queued({})); });
  assert.deepEqual(result.ran, ['one']);
  assert.ok(!(result.reply instanceof Error));
  assert.equal(result.reply?.text, 'Done.');
  assert.deepEqual(result.reply?.steered, ['later']);
  // The model sees the whole text once, not the 200 character line.
  assert.match(result.bodies[1]!, /sent a new message while you were working[\s\S]*Keep it short and friendly\./);
  assert.ok(!result.bodies[1]!.includes('new message from'));
  // Once the reply is linked (as bot.send does), the transcript marks the steered message as used by the reply run.
  const sent: Message = {server:'s',channel:'c',id:'reply',author:'slopbot',isBot:true,text:'Done.',timestamp:2,addressed:false};
  await store.ingest(sent);
  await store.linkOutput(sent, result.reply!.runId, 'request');
  await store.linkOutput(sent, result.reply!.runId, 'later');
  assert.deepEqual(await store.usedSourceIds('s', 'c', ['later']), ['later']);
  // The steered job is not run again.
  await store.finishJob(result.job.id);
  assert.equal(await store.claimJob('s'), undefined);
  assert.equal((await store.jobs('s', 'c')).find(job => job.message.id === 'later')?.status, 'steered');
});

test('write_tool_runs_while_another_users_message_is_queued_and_that_message_still_runs', async t => {
  const store = new SQLiteStore(); t.after(() => store.close());
  const other = queued({id: 'other', author: 'bob', authorName: 'Bob', text: 'What is for lunch?'});
  const result = await run(store, async () => { await store.ingest(other); await store.enqueueJob(other); });
  assert.deepEqual(result.ran, ['one']);
  assert.equal(result.reply instanceof Error ? result.reply.message : result.reply?.text, 'Done.');
  assert.ok(!result.bodies.join('').includes('New contributions are queued'));
  assert.ok(result.bodies[1]!.includes('new message from Bob'));
  await store.finishJob(result.job.id);
  assert.equal((await store.claimJob('s'))?.message.id, 'other');
});

test('message_after_the_last_round_runs_as_a_normal_job', async t => {
  const store = new SQLiteStore(); t.after(() => store.close());
  const result = await run(store, async () => {}, () => { void store.enqueueJob(queued({})); return done(); });
  assert.equal(result.reply instanceof Error ? result.reply.message : result.reply?.text, 'Done.');
  assert.equal(result.reply instanceof Error ? undefined : result.reply?.steered, undefined);
  await store.finishJob(result.job.id);
  assert.equal((await store.claimJob('s'))?.message.id, 'later');
});

test('steered_messages_return_to_the_queue_when_the_run_fails', async t => {
  const store = new SQLiteStore(); t.after(() => store.close());
  const result = await run(store, async () => { await store.enqueueJob(queued({})); }, () => new Response('no', {status: 400}));
  assert.ok(result.reply instanceof Error);
  assert.equal((await store.jobs('s', 'c')).find(job => job.message.id === 'later')?.status, 'pending');
});

test('stop_cancels_steered_messages_and_release_keeps_them_cancelled', async t => {
  const store = new SQLiteStore(); t.after(() => store.close());
  await store.enqueueJob(request); await store.claimJob('s');
  await store.enqueueJob(queued({}));
  assert.equal((await store.steerJobs('s', 'c', 'alice', 'request')).length, 1);
  const steered = (await store.jobs('s', 'c')).find(job => job.message.id === 'later')!;
  assert.equal(await store.cancelJob(steered.id), true);
  await store.unsteerJobs('s', ['later']);
  assert.equal((await store.jobs('s', 'c')).find(job => job.message.id === 'later')?.status, 'cancelled');
});
