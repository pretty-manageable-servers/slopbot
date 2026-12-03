import test from "node:test";
import assert from "node:assert/strict";
import { SQLiteStore } from "../src/adapters/sqlite.js";
import { Application } from "../src/application.js";
import type { Policy } from "../src/agent-runner.js";
import { RequestError } from "../src/errors.js";
import type { Message, ModelEvent, Prompt } from "../src/domain.js";
import type { LLM } from "../src/ports.js";
import type { ToolCall } from "../src/tools.js";
import type { UsageMeter } from "../src/usage-meter.js";
import { engineEvents } from "../src/engine/event-log.js";
import { PRO_MAX_PARALLEL_HELPERS, PRO_TIME_LIMIT_MS } from "../src/generation-policy.js";

const base: Policy = { allowedChannels: [{ server: "s", channel: "c" }] };
const message = (pro: boolean, id = "m"): Message => ({ server: "s", channel: "c", author: "a", id, text: "do the work", addressed: true, ...(pro ? { pro: true } : {}) });
const toolCalls = (names: string[], round: number): ModelEvent => ({ kind: "tool_call", payload: names.map((name, index) => ({ id: `p${round}_${index}`, name, arguments: { n: index } })) });

/** Replies from a function of the prompt and the call number. Every prompt is kept. */
class ScriptLLM implements LLM {
  readonly prompts: Prompt[] = [];
  constructor(private readonly reply: (prompt: Prompt, call: number) => ModelEvent[]) {}
  async *stream(prompt: Prompt): AsyncIterable<ModelEvent> {
    const events = this.reply(prompt, this.prompts.length);
    this.prompts.push(prompt);
    yield* events;
  }
}
const text = (value: string): ModelEvent[] => [{ kind: "text", payload: { text: value } }];
const wrapUpPrompts = (llm: ScriptLLM) => llm.prompts.filter(prompt => prompt.purpose === "wrap_up");

function setup(t: { after(fn: () => void): void }, llm: LLM, options: { policy?: Partial<Policy>; execute?: (call: ToolCall) => Promise<string>; usage?: UsageMeter; pro?: { finish(): Promise<string> } } = {}) {
  const store = new SQLiteStore(); t.after(() => store.close());
  const executed: string[] = [];
  const app = new Application(store, llm, { ...base, ...options.policy }, undefined, {
    ...(options.usage ? { usage: options.usage } : {}),
    ...(options.pro ? { pro: options.pro } : {}),
    tools: { schemas: () => [], catalog: () => "", execute: async (_m: Message, call: ToolCall) => { executed.push(call.name); return (options.execute ?? (async () => "ok"))(call); } },
  } as never);
  return { store, app, executed };
}
/** The usage meter at two levels: `limit` is 100% of the limit, `pastGrace` is limit plus grace. */
const levels = (limit: () => boolean, pastGrace: () => boolean = () => false): UsageMeter => ({ overLimit: async () => limit() || pastGrace(), overLimitAfterAutoReset: async () => ({ over: limit() || pastGrace(), used: [] }), takeAutoResets: () => [], overGrace: async () => pastGrace(), record: async () => undefined }) as unknown as UsageMeter;
const grace = (flag: () => boolean): UsageMeter => levels(flag, flag);

test("pro run passes 64 rounds", async t => {
  const llm = new ScriptLLM((_p, call) => call < 70 ? [toolCalls(["read"], call)] : text("done"));
  const { app, executed } = setup(t, llm, { policy: { maxInputChars: 1_000_000 } });
  const reply = await app.handle(message(true));
  assert.equal(reply?.text, "done");
  assert.equal(executed.length, 70);
});

test("normal run still stops at maxToolRounds", async t => {
  const llm = new ScriptLLM((_p, call) => [toolCalls(["read"], call)]);
  const { app } = setup(t, llm, { policy: { maxToolRounds: 3 } });
  await assert.rejects(app.handle(message(false)), (error: unknown) => (error as RequestError).code === "TOOL_ROUND_LIMIT");
});

test("pro deadline wraps up with no tools", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const llm = new ScriptLLM((prompt, call) => prompt.purpose === "wrap_up" ? text("wrapped answer") : [toolCalls(["read"], call)]);
  const { app, executed } = setup(t, llm, { execute: async () => { now += PRO_TIME_LIMIT_MS + 1; return "ok"; } });
  const reply = await app.handle(message(true));
  assert.equal(reply?.text, "wrapped answer");
  assert.equal(executed.length, 1);
  const [wrap] = wrapUpPrompts(llm);
  assert.equal(wrap!.tools, undefined);
  assert.match(JSON.stringify(wrap!.inputs), /time or usage limit for this Pro run is reached/);
});

test("wrap-up skips pro finish", async t => {
  let finished = 0;
  const pro = { finish: async () => { finished++; return "judged"; } };
  const llm = new ScriptLLM((prompt, call) => prompt.purpose === "wrap_up" ? text("wrapped answer") : call === 0 ? [toolCalls(["read"], call)] : text("lead answer"));
  let over = false;
  const { app } = setup(t, llm, { usage: levels(() => over), pro, execute: async () => { over = true; return "ok"; } });
  assert.equal((await app.handle(message(true)))?.text, "wrapped answer");
  assert.equal(finished, 0);
  // A Pro run that ends by itself still goes through finish.
  over = false;
  const normal = setup(t, new ScriptLLM(() => text("lead answer")), { pro });
  assert.equal((await normal.app.handle(message(true)))?.text, "judged");
  assert.equal(finished, 1);
});

test("pro wraps up at the limit, not at grace", async t => {
  let over = false;
  const llm = new ScriptLLM((prompt, call) => prompt.purpose === "wrap_up" ? text("wrapped answer") : [toolCalls(["read"], call)]);
  const { app, executed } = setup(t, llm, { usage: levels(() => over), execute: async () => { over = true; return "ok"; } });
  assert.equal((await app.handle(message(true)))?.text, "wrapped answer");
  assert.equal(executed.length, 1);
  assert.equal(wrapUpPrompts(llm).length, 1);
});

test("pro wrap-up has no output token cap", async t => {
  let over = false;
  const llm = new ScriptLLM((prompt, call) => prompt.purpose === "wrap_up" ? text("wrapped answer") : [toolCalls(["read"], call)]);
  const { app } = setup(t, llm, { usage: levels(() => over), execute: async () => { over = true; return "ok"; } });
  await app.handle(message(true));
  const [wrap] = wrapUpPrompts(llm);
  assert.equal(wrap!.maxOutputTokens, undefined);
  assert.equal(wrap!.tools, undefined);
  // The ordinary calls keep their cap.
  assert.ok(llm.prompts.find(prompt => prompt.purpose === "reply")!.maxOutputTokens! > 0);
});

test("pro over grace ends with fixed text and no model call", async t => {
  let over = false;
  const llm = new ScriptLLM((_p, call) => [toolCalls(["read"], call)]);
  const { app, executed } = setup(t, llm, { usage: levels(() => over, () => over), execute: async () => { over = true; return "ok"; } });
  assert.equal((await app.handle(message(true)))?.text, "Usage limit reached during this request. No further tool calls were run.");
  assert.equal(executed.length, 1);
  assert.equal(wrapUpPrompts(llm).length, 0);
  assert.equal(llm.prompts.length, 1);
});

test("non-pro keeps fixed text at grace", async t => {
  let over = false;
  const llm = new ScriptLLM((_p, call) => [toolCalls(["read"], call)]);
  const { app } = setup(t, llm, { usage: grace(() => over), execute: async () => { over = true; return "ok"; } });
  assert.equal((await app.handle(message(false)))?.text, "Usage limit reached during this request. No further tool calls were run.");
  assert.equal(wrapUpPrompts(llm).length, 0);
});

// A small context so that a few tool results fill it. Each result is a few hundred characters.
const small: Partial<Policy> = { maxContextTokens: 9000, maxOutputTokens: 500 };
const checkpoint = JSON.stringify({ goal: "g", constraints: [], decisions: [], disagreements: [], progress: ["p"], artifacts: [], pending_actions: [] });

test("pro run compacts many times and continues", async t => {
  const llm = new ScriptLLM((prompt, call) => prompt.purpose === "checkpoint" ? text(checkpoint) : call < 60 ? [toolCalls(["read"], call)] : text("done"));
  const { app } = setup(t, llm, { policy: small, execute: async () => "x".repeat(1500) });
  const reply = await app.handle(message(true));
  assert.equal(reply?.text, "done");
  assert.ok(llm.prompts.filter(prompt => prompt.purpose === "checkpoint").length >= 3);
  assert.equal(wrapUpPrompts(llm).length, 0);
});

test("pro invalid checkpoint retries then wraps up", async t => {
  const llm = new ScriptLLM((prompt, call) => prompt.purpose === "checkpoint" ? text("not json") : prompt.purpose === "wrap_up" ? text("wrapped answer") : call < 60 ? [toolCalls(["read"], call)] : text("done"));
  const { app } = setup(t, llm, { policy: small, execute: async () => "x".repeat(1500) });
  assert.equal((await app.handle(message(true)))?.text, "wrapped answer");
  assert.equal(llm.prompts.filter(prompt => prompt.purpose === "checkpoint").length, 2);
});

test("pro huge batch is cut and continues", async t => {
  const llm = new ScriptLLM((prompt, call) => prompt.purpose === "checkpoint" ? text(checkpoint) : call === 0 ? [toolCalls(["read", "read", "read"], call)] : text("done"));
  const { app } = setup(t, llm, { policy: { ...small, maxContextTokens: 7000 }, execute: async () => "y".repeat(6000) });
  assert.equal((await app.handle(message(true)))?.text, "done");
  assert.match(JSON.stringify(llm.prompts.at(-1)!.inputs), /\[cut: \d+ chars\]/);
});

test("non-pro context budget still throws", async t => {
  const llm = new ScriptLLM((prompt, call) => prompt.purpose === "checkpoint" ? text("not json") : call < 60 ? [toolCalls(["read"], call)] : text("done"));
  const { app } = setup(t, llm, { policy: small, execute: async () => "x".repeat(1500) });
  await assert.rejects(app.handle(message(false)), (error: unknown) => error instanceof RequestError && ["CHECKPOINT_INVALID", "CONTEXT_BUDGET", "CHECKPOINT_TOO_LARGE"].includes(error.code));
});

/** A helper_run tool that waits until the test lets it finish. */
function gates() {
  const open = new Map<string, () => void>();
  let running = 0, peak = 0;
  const execute = async (call: ToolCall) => {
    const key = String((call.arguments as { n: number }).n);
    running++; peak = Math.max(peak, running);
    await new Promise<void>(resolve => open.set(key, resolve));
    running--;
    return `result-${key}`;
  };
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  return { open, execute, peak: () => peak, settle };
}

test("four helpers run at once and the fifth waits", async t => {
  const gate = gates();
  const llm = new ScriptLLM((_p, call) => call === 0 ? [toolCalls(Array(5).fill("helper_run"), 0)] : text("done"));
  const { app } = setup(t, llm, { execute: gate.execute });
  const pending = app.handle(message(true));
  await gate.settle();
  assert.equal(gate.open.size, PRO_MAX_PARALLEL_HELPERS);
  gate.open.get("0")!(); gate.open.delete("0");
  await gate.settle();
  assert.equal(gate.open.has("4"), true);
  for (const resolve of gate.open.values()) resolve();
  await gate.settle();
  for (const resolve of gate.open.values()) resolve();
  assert.equal((await pending)?.text, "done");
  assert.equal(gate.peak(), PRO_MAX_PARALLEL_HELPERS);
});

test("helper results keep batch order", async t => {
  const gate = gates();
  const llm = new ScriptLLM((_p, call) => call === 0 ? [toolCalls(["helper_run", "read", "helper_run"], 0)] : text("done"));
  const { app, executed } = setup(t, llm, { execute: call => call.name === "read" ? Promise.resolve("read-result") : gate.execute(call) });
  const pending = app.handle(message(true));
  await gate.settle();
  // The later helper finishes first.
  gate.open.get("2")!();
  await gate.settle();
  gate.open.get("0")!();
  const reply = await pending;
  assert.deepEqual(reply?.toolActivity?.map(item => item.name), ["helper_run", "read", "helper_run"]);
  assert.deepEqual(reply?.toolActivity?.map(item => item.status), ["completed", "completed", "completed"]);
  const seen = JSON.stringify(llm.prompts[1]!.inputs);
  assert.ok(seen.indexOf("result-0") < seen.indexOf("read-result") && seen.indexOf("read-result") < seen.indexOf("result-2"));
  assert.equal(executed.length, 3);
});

test("stop signal ends a pro run", async t => {
  let started!: () => void;
  const toolStarted = new Promise<void>(resolve => { started = resolve; });
  const llm = new ScriptLLM((_p, call) => [toolCalls(["read"], call)]);
  const { app } = setup(t, llm, { execute: async () => { started(); return "ok"; } });
  const pending = app.handle(message(true)).then(() => "finished", () => "stopped");
  await toolStarted;
  assert.equal(await app.interrupt("s", "m"), true);
  assert.equal(await pending, "stopped");
  assert.equal(wrapUpPrompts(llm).length, 0);
});

test("pro status events carry the round and the step labels", async t => {
  const statuses: Array<{ round?: number | undefined; now?: string | undefined; recent?: string[] | undefined; startedAt?: number | undefined }> = [];
  const stop = engineEvents.listen(envelope => { if (envelope.event.type === "pro.status") statuses.push(envelope.event); });
  t.after(stop);
  const llm = new ScriptLLM((_p, call) => call < 2 ? [toolCalls(["read"], call)] : text("done"));
  const { app, store } = setup(t, llm);
  engineEvents.attach(store);
  t.after(() => engineEvents.attach(undefined as never));
  await app.handle(message(true));
  await engineEvents.idle();
  assert.deepEqual([...new Set(statuses.map(item => item.round))], [1, 2, 3]);
  assert.ok(statuses.every(item => typeof item.startedAt === "number"));
  assert.ok(statuses.some(item => item.now === "read"));
  assert.deepEqual(statuses.at(-1)?.recent, ["read 2 files"]);
});
