import assert from "node:assert/strict";
import { test } from "node:test";
import { SQLiteStore } from "../src/adapters/sqlite.js";
import type { Message, ModelEvent, Prompt } from "../src/domain.js";
import { PRO_DRAFTS } from "../src/generation-policy.js";
import type { LLM } from "../src/ports.js";
import { engineEvents } from "../src/engine/event-log.js";
import { webTranscriptKey } from "../src/server-tools.js";
import { createProServices } from "../src/pro/synthesis.js";
import type { UsageMeter } from "../src/usage-meter.js";

const message: Message = { id: "m1", server: "s1", channel: "c1", author: "alice", authorName: "Alice", isBot: false, text: "question", timestamp: 1, addressed: true, pro: true };
const tool = { name: "search", description: "search", parameters: { type: "object", properties: {} } } as never;
const prompt: Prompt = { prefixVersion: "v1", prefix: [{ role: "system", content: "sys" }], history: [], inputs: [{ role: "user", content: "question" }], effort: "xhigh", purpose: "reply", tools: [tool] };

/** Answers by purpose. A draft fails when its text is an Error. */
class ScriptLlm implements LLM {
  readonly model = "m";
  readonly prompts: Prompt[] = [];
  drafts: (string | Error)[] = ["draft two", "draft three"];
  judge: string | Error = "final answer";
  async *stream(p: Prompt): AsyncIterable<ModelEvent> {
    this.prompts.push(p);
    const next = p.purpose === "judge" ? this.judge : this.drafts.shift()!;
    if (next instanceof Error) throw next;
    yield { kind: "text", payload: { text: next } };
    yield { kind: "usage", payload: { prompt_tokens: 10, completion_tokens: 5 } };
  }
}

async function run(llm: ScriptLlm, leadText = "draft one", over = false) {
  const store = new SQLiteStore();
  const rates: (number | undefined)[] = [];
  const usage = { overLimit: async () => over, overLimitAfterAutoReset: async () => ({ over, used: [] }), record: async (who: { rate?: number } | undefined) => { rates.push(who?.rate); } } as unknown as UsageMeter;
  await store.startRun("lead", message, prompt);
  const text = await createProServices({ llm, usage, store }).finish({ message, prompt, leadText, runId: "lead", signal: new AbortController().signal });
  store.close();
  return { text, rates };
}

test("three drafts then judge", async () => {
  const llm = new ScriptLlm();
  const { text } = await run(llm);
  assert.equal(text, "final answer");
  assert.deepEqual(llm.prompts.map(p => p.purpose), ["draft", "draft", "judge"]);
  assert.equal(llm.prompts.length, PRO_DRAFTS);
});

test("drafts skipped over the limit", async () => {
  const llm = new ScriptLlm();
  const { text } = await run(llm, "draft one", true);
  assert.equal(text, "draft one");
  assert.equal(llm.prompts.length, 0);
});

test("lead text is draft 1", async () => {
  const llm = new ScriptLlm();
  await run(llm, "the lead answer");
  const judge = JSON.stringify(llm.prompts.at(-1)!.inputs);
  assert.match(judge, /the lead answer/);
  assert.match(judge, /draft two/);
  assert.match(judge, /Here are 3 drafts/);
  assert.equal(llm.prompts.filter(p => p.purpose === "draft").length, 2);
});

test("failed draft is skipped", async () => {
  const llm = new ScriptLlm();
  llm.drafts = [new Error("down"), "draft three"];
  const { text } = await run(llm);
  assert.equal(text, "final answer");
  assert.match(JSON.stringify(llm.prompts.at(-1)!.inputs), /Here are 2 drafts/);
});

test("both drafts failing returns the lead text without a judge", async () => {
  const llm = new ScriptLlm();
  llm.drafts = [new Error("a"), new Error("b")];
  const { text } = await run(llm);
  assert.equal(text, "draft one");
  assert.ok(!llm.prompts.some(p => p.purpose === "judge"));
});

test("failed judge returns lead text", async () => {
  const llm = new ScriptLlm();
  llm.judge = new Error("down");
  assert.equal((await run(llm)).text, "draft one");
  llm.drafts = ["x", "y"]; llm.judge = "  ";
  assert.equal((await run(llm)).text, "draft one");
});

test("drafts and judge use no tools", async () => {
  const llm = new ScriptLlm();
  await run(llm);
  assert.ok(llm.prompts.every(p => p.tools === undefined));
});

test("drafts use chat effort", async () => {
  const llm = new ScriptLlm();
  await run(llm);
  assert.ok(llm.prompts.every(p => p.effort === "xhigh"));
});

test("drafts charged at pro rate", async () => {
  const { rates } = await run(new ScriptLlm());
  assert.equal(rates.length, 3);
  assert.ok(rates.every(rate => rate === 2));
});

test("drafts and judge are in the saved engine log with their purpose, and nothing is added to the lead run's journal", async t => {
  const store = new SQLiteStore();
  engineEvents.attach(store);
  t.after(() => { engineEvents.attach(undefined as never); store.close(); });
  store.setSetting("s1", webTranscriptKey("c1"), true);
  await store.startRun("lead", message, prompt);
  await createProServices({ llm: new ScriptLlm(), store }).finish({ message, prompt, leadText: "draft one", runId: "lead", signal: new AbortController().signal });
  await engineEvents.idle();
  const events = (await store.engineEventsAfter("s1", "c1", 0, 1000)).map(item => item.event);
  assert.deepEqual(events.flatMap(event => event.type === "round.start" ? [event.purpose] : []), ["draft", "draft", "judge"]);
  assert.equal(events.filter(event => event.type === "text.delta").length, 3);
  assert.equal((await store.events("lead")).length, 0);
});

test("drafting status counts each finished draft, the lead's first", async t => {
  const seen: unknown[] = [];
  const stop = engineEvents.listen(envelope => { if (envelope.event.type === "pro.status" && envelope.event.phase === "drafting") seen.push(envelope.event.draftsDone); });
  t.after(stop);
  const store = new SQLiteStore();
  engineEvents.attach(store);
  t.after(() => { engineEvents.attach(undefined as never); store.close(); });
  await store.startRun("lead", message, prompt);
  await createProServices({ llm: new ScriptLlm(), store }).finish({ message, prompt, leadText: "draft one", runId: "lead", signal: new AbortController().signal });
  await engineEvents.idle();
  assert.deepEqual(seen, [1, 2, 3]);
});
