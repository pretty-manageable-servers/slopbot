import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { SQLiteStore } from "../src/adapters/sqlite.js";
import { ChannelAccess } from "../src/channel-access.js";
import { IncognitoChats } from "../src/clients/web/incognito-chats.js";
import { IncognitoError, INCOGNITO_ENDED } from "../src/clients/web/incognito-types.js";
import { loadConfig } from "../src/config.js";
import type { Directory } from "../src/engine/api.js";
import type { LLM } from "../src/ports.js";
import { INCOGNITO_IDLE_MS, INCOGNITO_SERVER, PERSONAL_SERVER, incognitoChannel } from "../src/personal.js";
import { createUsageMeter } from "../src/usage-meter.js";

const ALICE = "1514413259522838529", BOB = "1514413259522838530";

const llm: LLM = { async *stream() {
  yield { kind: "text" as const, payload: { text: "Private reply." } };
  yield { kind: "usage" as const, payload: { prompt_tokens: 100, completion_tokens: 20 } };
} };

function fixture(t: TestContext, env: Record<string, string> = {}) {
  const config = loadConfig({ DISCORD_BOT_TOKEN: "test-only", LLM_MODE: "mock", ...env });
  const main = new SQLiteStore();
  const usage = createUsageMeter(config, main);
  let clock = 1_000_000;
  const make = () => new IncognitoChats({
    config, llm, usage, access: new ChannelAccess({ facts: async () => undefined }), team: { canEdit: async () => false } as never,
    directory: { isMember: async () => false, canManage: async () => false } as unknown as Directory,
    engine: { add() { /* not needed */ } }, botUser: "bot", now: () => clock,
  });
  const chats = make();
  t.after(async () => { await chats.close(); main.close(); });
  const memory = (c: IncognitoChats) => (c as unknown as { store: SQLiteStore }).store;
  // Waits until the reply is saved: the run starts in the background, so idle() alone can return before it begins.
  const settle = async (c: IncognitoChats, id: string) => {
    for (let i = 0; i < 2000 && !(await memory(c).recentChannelMessages(INCOGNITO_SERVER, incognitoChannel(id), 10)).some(m => m.isBot); i++) await new Promise(resolve => setImmediate(resolve));
    await (c as unknown as { personal: { workspace: { worker: { idle(): Promise<void> } } } }).personal.workspace.worker.idle();
  };
  return { chats, main, usage, make, memory, settle, advance: (ms: number) => { clock += ms; } };
}

const gone = (error: unknown) => error instanceof IncognitoError && error.status === 404 && error.message === INCOGNITO_ENDED;

test("idle chat ends", async t => {
  const f = fixture(t);
  const { id } = await f.chats.create(ALICE);
  f.advance(INCOGNITO_IDLE_MS - 1000);
  await f.chats.sweep();
  await f.chats.stop(ALICE, id);   // still alive, and the stop counts as use
  f.advance(INCOGNITO_IDLE_MS - 1000);
  await f.chats.sweep();
  await f.chats.stop(ALICE, id);
  f.advance(INCOGNITO_IDLE_MS + 1);
  await f.chats.sweep();
  await assert.rejects(f.chats.stop(ALICE, id), gone);
});

test("another user gets 404", async t => {
  const f = fixture(t);
  const { id } = await f.chats.create(ALICE);
  await assert.rejects(f.chats.send(BOB, id, { text: "hi" }), gone);
  await assert.rejects(f.chats.end(BOB, id), gone);
  await assert.rejects(f.chats.events(BOB, id, 0, new AbortController().signal), gone);
  await assert.rejects(f.chats.stop(ALICE, "0".repeat(32)), gone);
  await f.chats.stop(ALICE, id);
});

test("restart ends the chat", async t => {
  const f = fixture(t);
  const { id } = await f.chats.create(ALICE);
  await f.chats.close();
  const next = f.make();
  t.after(() => next.close());
  await assert.rejects(next.send(ALICE, id, { text: "hi" }), gone);
});

test("usage is counted under the personal server", async t => {
  const f = fixture(t);
  const { id } = await f.chats.create(ALICE);
  await f.chats.send(ALICE, id, { text: "hello" });
  await f.settle(f.chats, id);
  const personal = await f.main.userTokenTotals(PERSONAL_SERVER, ALICE);
  assert.ok(personal.reduce((sum, row) => sum + row.input, 0) >= 100, "tokens counted");
  assert.deepEqual(await f.main.userTokenTotals(INCOGNITO_SERVER, ALICE), []);
});

test("limit gives 429", async t => {
  const f = fixture(t, { USER_LIMIT_5H_COST_MICROS: "1000" });
  const { id } = await f.chats.create(ALICE);
  await f.usage.limiter.record(ALICE, 5000);
  await assert.rejects(f.chats.send(ALICE, id, { text: "hello" }), (error: unknown) => error instanceof IncognitoError && error.status === 429 && typeof error.resetAt === "number");
});

test("end deletes the memory rows", async t => {
  const f = fixture(t);
  const { id } = await f.chats.create(ALICE);
  await f.chats.send(ALICE, id, { text: "remember this marker" });
  await f.settle(f.chats, id);
  const store = f.memory(f.chats), channel = incognitoChannel(id);
  assert.ok((await store.recentChannelMessages(INCOGNITO_SERVER, channel, 10)).length >= 2, "message and reply are in memory");
  await f.chats.end(ALICE, id);
  assert.deepEqual(await store.recentChannelMessages(INCOGNITO_SERVER, channel, 10), []);
  assert.equal(await store.latestEngineSeq(INCOGNITO_SERVER, channel), 0);
  await assert.rejects(f.chats.send(ALICE, id, { text: "again" }), gone);
});
