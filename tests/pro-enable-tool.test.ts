import test from "node:test";
import assert from "node:assert/strict";
import { SQLiteStore } from "../src/adapters/sqlite.js";
import { Application } from "../src/application.js";
import type { Policy } from "../src/agent-runner.js";
import type { Message, ModelEvent, Prompt } from "../src/domain.js";
import type { LLM } from "../src/ports.js";
import { ToolRegistry, type ToolCall, type ToolDefinition } from "../src/tools.js";
import type { UsageMeter } from "../src/usage-meter.js";
import { registerServerTools } from "../src/server-tools.js";

const base: Policy = { allowedChannels: [{ server: "s", channel: "c" }], maxToolRounds: 3 };
const message = (extra: Partial<Message> = {}): Message => ({ server: "s", channel: "c", author: "a", id: "m", text: "use pro for this", addressed: true, ...extra });
const call = (name: string, round: number): ModelEvent => ({ kind: "tool_call", payload: [{ id: `c${round}`, name, arguments: {} }] });
const text = (value: string): ModelEvent[] => [{ kind: "text", payload: { text: value } }];

class ScriptLLM implements LLM {
  readonly prompts: Prompt[] = [];
  constructor(private readonly reply: (prompt: Prompt, call: number) => ModelEvent[]) {}
  async *stream(prompt: Prompt): AsyncIterable<ModelEvent> { const events = this.reply(prompt, this.prompts.length); this.prompts.push(prompt); yield* events; }
}
const toolNames = (prompt: Prompt) => (prompt.tools ?? []).map(tool => tool.function.name);

/** A runner whose tools are pro_enable (as server-tools defines it) plus a plain "read". Tool calls see the message they ran with. */
function setup(t: { after(fn: () => void): void }, llm: LLM, options: { rates?: (number | undefined)[]; finish?: () => Promise<string> } = {}) {
  const store = new SQLiteStore(); t.after(() => store.close());
  const registry = new ToolRegistry(store, async () => true);
  registerServerTools(registry, { server: "s" } as never);
  const proEnable = registry.definitions().find(tool => tool.name === "pro_enable") as ToolDefinition;
  const seen: boolean[] = [];
  const tools = {
    schemas: (m?: Message) => registry.schemas(m).filter(tool => ["pro_enable"].includes(tool.function.name)).concat(m?.pro ? [{ type: "function", function: { name: "helper_run", description: "h", parameters: { type: "object", properties: {} } } } as never] : []).concat([{ type: "function", function: { name: "read", description: "r", parameters: { type: "object", properties: {} } } } as never]),
    catalog: () => "",
    execute: async (m: Message, c: ToolCall) => { seen.push(m.pro === true); return c.name === "pro_enable" ? proEnable.execute({ message: m } as never, {}) : "ok"; },
  };
  const usage = { overLimit: async () => false, overLimitAfterAutoReset: async () => ({ over: false, used: [] }), takeAutoResets: () => [], overGrace: async (who: { rate?: number } | undefined) => { options.rates?.push(who?.rate); return false; }, record: async (who: { rate?: number } | undefined) => { options.rates?.push(who?.rate); } } as unknown as UsageMeter;
  const app = new Application(store, llm, base, undefined, { tools, usage, ...(options.finish ? { pro: { finish: options.finish } } : {}) } as never);
  return { app, proEnable, seen };
}

test("pro_enable upgrades the run", async t => {
  const llm = new ScriptLLM((_p, n) => n === 0 ? [call("pro_enable", 0)] : text("done"));
  const { app, seen } = setup(t, llm);
  const reply = await app.handle(message());
  assert.equal(reply?.text, "done");
  assert.deepEqual(seen, [false]);
  const result = JSON.stringify(llm.prompts[1]!.inputs);
  assert.match(result, /Pro mode is on for this request/);
});

test("after upgrade no round limit", async t => {
  const llm = new ScriptLLM((_p, n) => n === 0 ? [call("pro_enable", 0)] : n < 10 ? [call("read", n)] : text("done"));
  const { app } = setup(t, llm);
  assert.equal((await app.handle(message()))?.text, "done");
  assert.equal(llm.prompts.length, 11);
});

test("after upgrade calls charged 2x and before 1x", async t => {
  const rates: (number | undefined)[] = [];
  const llm = new ScriptLLM((_p, n) => n === 0 ? [call("pro_enable", 0)] : text("done"));
  const { app } = setup(t, llm, { rates });
  await app.handle(message());
  assert.equal(rates[0], undefined);
  assert.equal(rates.at(-1), 2);
});

test("after upgrade helper_run is offered", async t => {
  const llm = new ScriptLLM((_p, n) => n === 0 ? [call("pro_enable", 0)] : text("done"));
  const { app } = setup(t, llm);
  await app.handle(message());
  assert.ok(!toolNames(llm.prompts[0]!).includes("helper_run"));
  assert.ok(toolNames(llm.prompts[1]!).includes("helper_run"));
});

test("upgraded run ends with drafts and judge", async t => {
  let finished = 0;
  const llm = new ScriptLLM((_p, n) => n === 0 ? [call("pro_enable", 0)] : text("lead"));
  const { app } = setup(t, llm, { finish: async () => { finished++; return "judged"; } });
  assert.equal((await app.handle(message()))?.text, "judged");
  assert.equal(finished, 1);
});

test("pro_enable not offered when already pro", async t => {
  const { proEnable } = setup(t, new ScriptLLM(() => text("x")));
  assert.equal(proEnable.offered!(message({ pro: true })), false);
  assert.equal(proEnable.offered!(message()), true);
});

test("pro_enable not offered to bot messages", async t => {
  const { proEnable } = setup(t, new ScriptLLM(() => text("x")));
  assert.equal(proEnable.offered!(message({ isBot: true })), false);
  assert.equal(proEnable.offered!(message({ assistant: { owner: "a", task: null, trigger: "wake" } as never })), false);
  assert.equal(proEnable.offered!(message({ id: "command:schedule:1:2" })), false);
});

test("pro_enable not in helper view", async t => {
  const store = new SQLiteStore(); t.after(() => store.close());
  const registry = new ToolRegistry(store, async () => true);
  registerServerTools(registry, { server: "s" } as never);
  assert.ok(registry.definitions().some(tool => tool.name === "pro_enable"));
  assert.ok(!registry.readOnly().definitions().some(tool => tool.name === "pro_enable"));
});

test("a retry that replays a saved pro_enable result stays Pro", async t => {
  let down = true;
  const llm = new ScriptLLM((_p, n) => {
    if (n === 0) return [call("pro_enable", 0)];
    if (down) { down = false; throw new Error("provider down"); }
    return text("done");
  });
  const { app } = setup(t, llm);
  await assert.rejects(app.handle(message()), /provider down/);
  assert.equal((await app.handle(message(), true))?.text, "done");
});
