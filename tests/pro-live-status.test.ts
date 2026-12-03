import test from "node:test";
import assert from "node:assert/strict";
import type { Message, ModelEvent, ProStatusPayload, Prompt } from "../src/domain.js";
import type { LLM } from "../src/ports.js";
import { ProLiveStatus, SUMMARY_MAX_CHARS } from "../src/pro/live-status.js";
import { elapsedText, proStatusLine, type ProStatus } from "../src/clients/discord/discord-pro-progress.js";
import type { Attribution, UsageMeter } from "../src/usage-meter.js";

const user: Message = { server: "s", channel: "c", author: "a", id: "m", text: "go", addressed: true, pro: true };
const reasoning = (text: string): ModelEvent => ({ kind: "reasoning", payload: { reasoning_content: text } });

function setup(reply: () => Promise<ModelEvent[]> | ModelEvent[], message: Message = user) {
  const prompts: Prompt[] = [];
  const recorded: Array<Attribution | undefined> = [];
  const published: ProStatusPayload[] = [];
  const llm: LLM = { async *stream(prompt) { prompts.push(prompt); yield* await reply(); } };
  const usage = { record: async (who: Attribution | undefined) => { recorded.push(who); } } as unknown as UsageMeter;
  const live = new ProLiveStatus({ llm, usage, message: () => message, publish: status => published.push(status), active: () => true, intervalMs: 45_000 });
  live.start();
  return { live, prompts, recorded, published };
}
const line = (text: string): ModelEvent[] => [{ kind: "text", payload: { text } }, { kind: "usage", payload: { prompt_tokens: 10, completion_tokens: 5 } }];

test("no summary call without new thinking, and none for the same thinking twice", async () => {
  const { live, prompts } = setup(() => line("Comparing two designs"));
  await live.summarize();
  assert.equal(prompts.length, 0);
  live.observe(reasoning("thinking about caches"));
  await live.summarize();
  await live.summarize();
  assert.equal(prompts.length, 1);
});

test("the summary shows in the status, cut to one short line", async () => {
  const { live, published } = setup(() => line(`"${"Weighing the write-through cache against restarts. ".repeat(10)}"\nmore`));
  live.observe(reasoning("x"));
  await live.summarize();
  const summary = published.at(-1)?.summary ?? "";
  assert.ok(summary.length > 0 && summary.length <= SUMMARY_MAX_CHARS);
  assert.ok(!summary.includes("\n"));
});

test("one summary call at a time", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { live, prompts } = setup(async () => { await gate; return line("ok"); });
  live.observe(reasoning("a"));
  const first = live.summarize();
  live.observe(reasoning("b"));
  await live.summarize();
  assert.equal(prompts.length, 1);
  release();
  await first;
  await live.summarize();
  assert.equal(prompts.length, 2);
});

test("the summary is charged to the user at rate 1, not the Pro rate", async () => {
  const { live, recorded } = setup(() => line("ok"));
  live.observe(reasoning("a"));
  await live.summarize();
  assert.deepEqual(recorded, [{ server: "s", user: "a", rate: 1, run: "m" }]);
});

test("a bot message is not charged", async () => {
  const { live, recorded } = setup(() => line("ok"), { ...user, isBot: true });
  live.observe(reasoning("a"));
  await live.summarize();
  assert.deepEqual(recorded, [undefined]);
});

test("a failed summary call is swallowed and the next one can run", async t => {
  t.mock.method(console, "warn", () => undefined);
  let fail = true;
  const { live, published } = setup(() => { if (fail) throw new Error("model down"); return line("back"); });
  live.observe(reasoning("a"));
  await assert.doesNotReject(live.summarize());
  assert.equal(published.at(-1)?.summary, undefined);
  fail = false;
  live.observe(reasoning("b"));
  await live.summarize();
  assert.equal(published.at(-1)?.summary, "back");
});

test("the timer asks for a summary every 45 seconds", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { live, prompts } = setup(() => line("ok"));
  live.observe(reasoning("a"));
  t.mock.timers.tick(45_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(prompts.length, 1);
  live.stop();
});

test("steps: the running step and the last finished ones", () => {
  const { live, published } = setup(() => line("ok"));
  live.startRound(14);
  for (const [id, name] of [["1", "read"], ["2", "read"], ["3", "web_search"], ["4", "helper_run"], ["5", "helper_run"]] as const) {
    live.tool({ id, name, status: "running" });
    live.tool({ id, name, status: "completed" });
  }
  live.tool({ id: "6", name: "shell", status: "running", arguments: { query: "pnpm test" } });
  const last = published.at(-1)!;
  assert.equal(last.round, 14);
  assert.equal(last.now, 'shell: "pnpm test"');
  assert.deepEqual(last.recent, ["read 2 files", "searched the web", "2 helpers done"]);
});

test("proStatusLine renders every field", () => {
  const status: ProStatus = { phase: "working", helpersRunning: 0, drafts: 0, startedAt: 1_000, round: 14, summary: "Comparing the *two* cache designs", now: "shell", recent: ["read 3 files", "searched the web"] };
  assert.equal(proStatusLine(status, 1_000 + 372_000),
    "**Pro thinking** · 6m 12s · round 14\n> Comparing the \\*two\\* cache designs\nNow: shell\nRecent: read 3 files · searched the web");
});

test("proStatusLine shows the phase while drafting and judging", () => {
  assert.equal(proStatusLine({ phase: "drafting", helpersRunning: 0, drafts: 3, draftsDone: 2, startedAt: 0 }, 5_000), "**Pro thinking** · 5s · Drafting · 2 of 3 drafts");
  assert.equal(proStatusLine({ phase: "judging", helpersRunning: 0, drafts: 3, startedAt: 0, summary: "old" }, 65_000), "**Pro thinking** · 1m 5s · Judging");
});

test("proStatusLine keeps the old shape working and stays under the Discord limit", () => {
  assert.equal(proStatusLine({ phase: "working", helpersRunning: 1, drafts: 0 }), "**Pro thinking** · 0 drafts · Working · 1 helper");
  const long = proStatusLine({ phase: "working", helpersRunning: 0, drafts: 0, startedAt: 0, summary: "s".repeat(5000), now: "n".repeat(5000), recent: Array(50).fill("r".repeat(500)) }, 0);
  assert.ok(long.length <= 2000);
  assert.equal(elapsedText(3_780_000), "1h 03m");
});
