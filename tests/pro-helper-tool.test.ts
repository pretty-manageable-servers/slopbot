import assert from "node:assert/strict";
import { test } from "node:test";
import { SQLiteStore } from "../src/adapters/sqlite.js";
import { parseMessage, type Json, type ModelEvent, type Prompt } from "../src/domain.js";
import { HELPER_RESULT_MAX_CHARS, HELPER_TOOL } from "../src/generation-policy.js";
import type { LLM } from "../src/ports.js";
import { helperTool } from "../src/pro/helper-tool.js";
import { privateChannel } from "../src/private-chat.js";
import { runToolsCodeTool } from "../src/run-tools-code.js";
import { ToolRegistry, type ToolDefinition } from "../src/tools.js";
import { DEFAULT_FALLBACK_PRICE } from "../src/usage-cost.js";
import { UsageMeter } from "../src/usage-meter.js";
import { UserLimiter } from "../src/user-limiter.js";

const channel = privateChannel("0123456789abcdef0123456789abcdef");
const message = (extra: Record<string, unknown> = {}) => parseMessage({ id: "m1", server: "s", channel, author: "alice", authorName: "Alice", text: "plan", timestamp: 1, pro: true, ...extra });
const call = (name: string, args: Record<string, Json>, id = "c1"): ModelEvent => ({ kind: "tool_call", payload: [{ id, name, arguments: args }] });
const text = (value: string): ModelEvent => ({ kind: "text", payload: { text: value } });
const usage: ModelEvent = { kind: "usage", payload: { prompt_tokens: 1000, completion_tokens: 100 } };

/** An LLM that plays one script per call. A script may be a function of the prompt. */
function scripted(...steps: (ModelEvent[] | ((prompt: Prompt) => ModelEvent[]))[]): LLM & { prompts: Prompt[] } {
  const prompts: Prompt[] = [];
  return { model: "nimbus", prompts, async *stream(prompt) { prompts.push(prompt); const step = steps[prompts.length - 1]!; yield* typeof step === "function" ? step(prompt) : step; } };
}
const read = (name: string, execute: ToolDefinition["execute"], extra: Partial<ToolDefinition> = {}): ToolDefinition =>
  ({ name, description: "Reads.", fields: {}, access: "member", effect: "read", retrySafe: true, execute, ...extra });

function setup(t: { after(fn: () => void): void }, llm: LLM, tools: ToolDefinition[] = [], fiveHourCostMicros = 0) {
  const store = new SQLiteStore(); t.after(() => store.close());
  const registry = new ToolRegistry(store, async () => true);
  for (const tool of tools) registry.register(tool);
  registry.register(runToolsCodeTool(registry));
  const usage = new UsageMeter(new UserLimiter(store, { fiveHourCostMicros, weekCostMicros: 0, gracePercent: 10 }), () => ({ nimbus: { input: 2000000, cached_input: 500000, output: 4000000 } }), DEFAULT_FALLBACK_PRICE, store);
  registry.register(helperTool(registry, { llm, usage, inputLimit: 100_000 }));
  return { store, registry };
}
const run = (registry: ToolRegistry, args: Record<string, Json> = { title: "t", brief: "find it" }, id = "op", invocation: Parameters<ToolRegistry["invokeResult"]>[6] = {}, msg = message()) =>
  registry.invokeResult(msg, HELPER_TOOL, args, id, "agent", undefined, invocation);

test("helper loops until answer", async t => {
  const llm = scripted([call("peek", { q: "a" }), usage], [call("peek", { q: "b" }, "c2"), usage], [text("found it"), usage]);
  const { registry } = setup(t, llm, [read("peek", async (_c, args) => ({ text: `saw ${args.q}`, sources: [{ kind: "web", url: `https://x/${args.q}`, title: "x" }] }), { surface: "top", fields: { q: { type: "string", description: "q" } } })]);
  const result = await run(registry);
  assert.equal(result.text, "found it");
  assert.equal(llm.prompts.length, 3);
  assert.equal(result.sources?.length, 2);
  assert.ok(llm.prompts.every(prompt => prompt.purpose === "helper"));
  // The helper sees the brief and the read tools, no lead tools.
  const names = llm.prompts[0]!.tools!.map(tool => tool.function.name);
  assert.deepEqual(names.sort(), ["peek", "run_tools_code"]);
  assert.equal(llm.prompts[0]!.inputs[0]!.content, "find it");
});

test("helper cannot call write tools", async t => {
  let wrote = false;
  const llm = scripted([call("poke", {}), usage], [text("done"), usage]);
  const { registry } = setup(t, llm, [read("poke", async () => { wrote = true; return "x"; }, { surface: "top", effect: "write" })]);
  await run(registry);
  assert.equal(wrote, false);
  assert.ok(!llm.prompts[0]!.tools!.some(tool => tool.function.name === "poke"));
  assert.match(llm.prompts[1]!.history.find(item => item.role === "tool")!.content, /not available to a helper|Unknown/);
  await assert.rejects(registry.invokeResult(message(), "poke", {}, "direct", "agent", undefined, { readOnly: true }), /not available to a helper/);
});

test("run_tools_code in helper refuses write tools", async t => {
  let wrote = false;
  const llm = scripted([call("run_tools_code", { code: "return await tools.poke({});" }), usage], [text("done"), usage]);
  const { registry } = setup(t, llm, [read("poke", async () => { wrote = true; return "x"; }, { effect: "write" })]);
  await run(registry);
  assert.equal(wrote, false);
  assert.match(llm.prompts[1]!.history.find(item => item.role === "tool")!.content, /not available to a helper/);
});

test("helper result is cut", async t => {
  const llm = scripted([text("y".repeat(HELPER_RESULT_MAX_CHARS + 500)), usage]);
  const { registry } = setup(t, llm);
  const result = await run(registry);
  assert.ok(result.text.length <= HELPER_RESULT_MAX_CHARS && result.text.length > HELPER_RESULT_MAX_CHARS - 20);
  assert.match(result.text, /\[cut: \d+ chars\]$/);
});

test("helper not offered without pro", async t => {
  const { registry } = setup(t, scripted());
  assert.ok(registry.schemas(message()).some(tool => tool.function.name === HELPER_TOOL));
  assert.ok(!registry.schemas(message({ pro: undefined })).some(tool => tool.function.name === HELPER_TOOL));
  await assert.rejects(run(registry, undefined, "op", {}, message({ pro: undefined })), /Pro mode/);
});

test("helper charged at pro rate", async t => {
  const { store, registry } = setup(t, scripted([text("ok"), usage]));
  await run(registry);
  // 1000 * 2 + 100 * 4 = 2400 micros, doubled by the Pro rate.
  const [row] = await store.userTokenTotals("s", "alice");
  assert.equal(row?.costMicros, 4800);
});

test("helper stops at the limit", async t => {
  // One model call costs more than 1 micro-dollar, so the limit is reached after round one, well inside the grace.
  const llm = scripted([call("peek", {}), usage], [text("never"), usage]);
  const { registry } = setup(t, llm, [read("peek", async () => "partial data", { surface: "top" })], 1);
  const result = await run(registry);
  assert.equal(llm.prompts.length, 1);
  assert.match(result.text, /^\[unfinished: usage limit reached\]/);
});

test("helper stops on abort", async t => {
  const controller = new AbortController();
  const llm = scripted([call("peek", {}), usage], [text("never"), usage]);
  const { registry } = setup(t, llm, [read("peek", async () => { controller.abort(); return "partial data"; }, { surface: "top" })]);
  const result = await run(registry, undefined, "op", { signal: controller.signal });
  assert.equal(llm.prompts.length, 1);
  assert.match(result.text, /^\[unfinished: stopped\]/);
  assert.match(result.text, /partial data/);
});

test("two helpers run concurrently without shared state", async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let waiting = 0;
  const answer = (prompt: Prompt) => [text(`answer for ${prompt.inputs[0]!.content}`), usage];
  const llm: LLM = { model: "nimbus", async *stream(prompt) {
    if (prompt.history.length === 0) { waiting++; if (waiting === 2) release(); await gate; yield call("peek", { q: prompt.inputs[0]!.content }); yield usage; }
    else yield* answer(prompt);
  } };
  const { registry } = setup(t, llm, [read("peek", async (_c, args) => ({ text: `saw ${args.q}`, sources: [{ kind: "web", url: `https://x/${args.q}`, title: "x" }] }), { surface: "top", fields: { q: { type: "string", description: "q" } } })]);
  const [a, b] = await Promise.all([run(registry, { title: "a", brief: "A" }, "op-a"), run(registry, { title: "b", brief: "B" }, "op-b")]);
  assert.equal(a.text, "answer for A");
  assert.equal(b.text, "answer for B");
  assert.deepEqual(a.sources, [{ kind: "web", url: "https://x/A", title: "x" }]);
  assert.deepEqual(b.sources, [{ kind: "web", url: "https://x/B", title: "x" }]);
});

test("helper tool calls report activity under the helper_run operation", async t => {
  const llm = scripted([call("peek", {}), usage], [text("done"), usage]);
  const { registry } = setup(t, llm, [read("peek", async () => "data", { surface: "top" })]);
  const rows: { name: string; status: string; parentId?: string }[] = [];
  await run(registry, undefined, "op-parent", { onActivity: async activity => { rows.push(activity); } });
  const peeks = rows.filter(row => row.name === "peek");
  assert.deepEqual(peeks.map(row => row.status), ["running", "completed"]);
  assert.ok(peeks.every(row => row.parentId === "op-parent"));
});

test("run_tools_code in a helper lists only read tools", async t => {
  const llm = scripted([text("ok"), usage]);
  const { registry } = setup(t, llm, [read("peek_doc", async () => "x"), read("poke_doc", async () => "x", { effect: "write" })]);
  await run(registry);
  const description = llm.prompts[0]!.tools!.find(tool => tool.function.name === "run_tools_code")!.function.description;
  assert.match(description, /peek_doc/);
  assert.doesNotMatch(description, /poke_doc|Writes are allowed/);
  assert.match(registry.schemas(message()).find(tool => tool.function.name === "run_tools_code")!.function.description, /poke_doc/);
});
