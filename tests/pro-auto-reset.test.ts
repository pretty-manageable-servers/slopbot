import test from "node:test";
import assert from "node:assert/strict";
import { SQLiteStore } from "../src/adapters/sqlite.js";
import { Application } from "../src/application.js";
import type { Policy } from "../src/agent-runner.js";
import type { Message, ModelEvent, Prompt } from "../src/domain.js";
import type { LLM } from "../src/ports.js";
import { DEFAULT_FALLBACK_PRICE } from "../src/usage-cost.js";
import { attribution, UsageMeter } from "../src/usage-meter.js";
import { UserLimiter } from "../src/user-limiter.js";

const base: Policy = { allowedChannels: [{ server: "s", channel: "c" }] };
const LIMIT = 1_000_000_000;
const message = (pro: boolean): Message => ({ server: "s", channel: "c", author: "a", id: "m", text: "do the work", addressed: true, ...(pro ? { pro: true } : {}) });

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
const toolCall: ModelEvent = { kind: "tool_call", payload: [{ id: "p0", name: "read", arguments: {} }] };

function world(t: { after(fn: () => void): void }, limits: { fiveHour: number; week: number }) {
  const store = new SQLiteStore(); t.after(() => store.close());
  const limiter = new UserLimiter(store, { fiveHourCostMicros: limits.fiveHour, weekCostMicros: limits.week, gracePercent: 10 });
  const usage = new UsageMeter(limiter, () => ({}), DEFAULT_FALLBACK_PRICE, store);
  return { store, limiter, usage };
}
const banked = async (limiter: UserLimiter, kind: string) => (await limiter.usage("a")).find(window => window.kind === kind)!.banked;

/** A run whose one tool call spends the whole limit, so the next round starts over the limit. */
async function run(t: { after(fn: () => void): void }, limits: { fiveHour: number; week: number }, grants: Record<string, number>, pro: boolean) {
  const { store, limiter, usage } = world(t, limits);
  for (const [kind, count] of Object.entries(grants)) await store.grantResets("global", "a", kind, count);
  const llm = new ScriptLLM((prompt, call) => prompt.purpose === "wrap_up" ? text("wrapped") : call === 0 ? [toolCall] : text("done"));
  const app = new Application(store, llm, base, undefined, {
    usage,
    tools: { schemas: () => [], catalog: () => "", execute: async () => { await limiter.record("a", LIMIT, Date.now()); return "ok"; } },
  } as never);
  const reply = await app.handle(message(pro));
  return { reply, llm, limiter };
}
const wrapped = (llm: ScriptLLM) => llm.prompts.some(prompt => prompt.purpose === "wrap_up");

test("a Pro run over the 5h limit spends a banked 5h reset, keeps going and says so", async t => {
  const { reply, llm, limiter } = await run(t, { fiveHour: LIMIT, week: 0 }, { "5h": 1 }, true);
  assert.equal(wrapped(llm), false);
  assert.match(reply?.text ?? "", /^done\n\n_Used 1 banked 5h reset to keep Pro working\._$/);
  assert.equal(await banked(limiter, "5h"), 0);
});

test("a Pro run over the limit with no banked reset wraps up as before", async t => {
  const { reply, llm } = await run(t, { fiveHour: LIMIT, week: 0 }, {}, true);
  assert.equal(wrapped(llm), true);
  assert.equal(reply?.text, "wrapped");
});

test("a Pro run over the week limit with only a 5h reset banked spends nothing and wraps up", async t => {
  const { reply, llm, limiter } = await run(t, { fiveHour: 0, week: LIMIT }, { "5h": 1 }, true);
  assert.equal(wrapped(llm), true);
  assert.equal(reply?.text, "wrapped");
  assert.equal(await banked(limiter, "5h"), 1);
});

test("a normal run spends no banked reset", async t => {
  const { reply, limiter } = await run(t, { fiveHour: LIMIT, week: 0 }, { "5h": 1 }, false);
  assert.equal(reply?.text, "done");
  assert.equal(await banked(limiter, "5h"), 1);
});

test("parallel Pro checks over the limit spend one reset between them", async t => {
  const { store, limiter, usage } = world(t, { fiveHour: LIMIT, week: 0 });
  await store.grantResets("global", "a", "5h", 2);
  await limiter.record("a", LIMIT, Date.now());
  const who = attribution(message(true));
  const results = await Promise.all([usage.overLimitAfterAutoReset(who), usage.overLimitAfterAutoReset(who), usage.overLimitAfterAutoReset(who)]);
  assert.deepEqual(results.map(result => result.over), [false, false, false]);
  assert.deepEqual(results.flatMap(result => result.used), ["5h"]);
  assert.equal(await banked(limiter, "5h"), 1);
});

test("a window that is not over spends nothing, and a week reset covers the 5h window too", async t => {
  const { store, limiter, usage } = world(t, { fiveHour: LIMIT, week: LIMIT });
  await store.grantResets("global", "a", "5h", 1);
  await store.grantResets("global", "a", "week", 1);
  const who = attribution(message(true));
  assert.deepEqual(await usage.overLimitAfterAutoReset(who), { over: false, used: [] });
  await limiter.record("a", LIMIT, Date.now());
  assert.deepEqual(await usage.overLimitAfterAutoReset(who), { over: false, used: ["week"] });
  assert.equal(await banked(limiter, "5h"), 1);
});

test("a Pro run that fails after an auto-reset leaves no tally behind", async t => {
  const { store, limiter, usage } = world(t, { fiveHour: LIMIT, week: 0 });
  await store.grantResets("global", "a", "5h", 1);
  const llm = new ScriptLLM((_prompt, call) => { if (call === 0) return [toolCall]; throw new Error("model down"); });
  const app = new Application(store, llm, base, undefined, {
    usage,
    tools: { schemas: () => [], catalog: () => "", execute: async () => { await limiter.record("a", LIMIT, Date.now()); return "ok"; } },
  } as never);
  await assert.rejects(app.handle(message(true)));
  assert.equal(await banked(limiter, "5h"), 0);
  assert.deepEqual(usage.takeAutoResets(attribution(message(true))), []);
});

test("a run upgraded by pro_enable that fails after an auto-reset leaves no tally behind", async t => {
  const { store, limiter, usage } = world(t, { fiveHour: LIMIT, week: 0 });
  await store.grantResets("global", "a", "5h", 1);
  const llm = new ScriptLLM((_prompt, call) => { if (call === 0) return [toolCall]; throw new Error("model down"); });
  const app = new Application(store, llm, base, undefined, {
    usage,
    tools: { schemas: () => [], catalog: () => "", execute: async () => { await limiter.record("a", LIMIT, Date.now()); return { text: "Pro mode is on.", proUpgrade: true }; } },
  } as never);
  await assert.rejects(app.handle(message(false)));
  assert.equal(await banked(limiter, "5h"), 0);
  assert.deepEqual(usage.takeAutoResets(attribution(message(true))), []);
});
