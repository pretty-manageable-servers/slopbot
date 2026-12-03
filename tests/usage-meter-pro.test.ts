import assert from "node:assert/strict";
import { test } from "node:test";
import { SQLiteStore } from "../src/adapters/sqlite.js";
import { parseMessage } from "../src/domain.js";
import { UserLimiter } from "../src/user-limiter.js";
import { attribution, UsageMeter } from "../src/usage-meter.js";
import { DEFAULT_FALLBACK_PRICE, type PriceTable } from "../src/usage-cost.js";
import { privateChannel } from "../src/private-chat.js";

const server = "s";
const alice = "alice";
const ownerChat = privateChannel("0123456789abcdef0123456789abcdef");

// Micro-dollars per million tokens: 2 micros per input token, 0.5 per cached token, 4 per output token.
const prices: PriceTable = { nimbus: { input: 2000000, cached_input: 500000, output: 4000000 } };
const usage = (prompt: number, cached: number, completion: number) => ({ prompt_tokens: prompt, completion_tokens: completion, prompt_tokens_details: { cached_tokens: cached } });

function meterFor(store: SQLiteStore): UsageMeter {
  const limiter = new UserLimiter(store, { fiveHourCostMicros: 0, weekCostMicros: 0, gracePercent: 10 });
  return new UsageMeter(limiter, () => prices, DEFAULT_FALLBACK_PRICE, store);
}

function webMessage(extra: Record<string, unknown> = {}) {
  return parseMessage({ id: "m1", server, channel: ownerChat, author: alice, authorName: "Alice", text: "plan", timestamp: 1, ...extra });
}

// 1000 prompt tokens with 400 cached, and 100 completion tokens: 600 * 2 + 400 * 0.5 + 100 * 4 = 1800 micros.
const CALL_COST = 1800;

test("pro message charged 2x", async t => {
  const store = new SQLiteStore(); t.after(() => store.close());
  await meterFor(store).record(attribution(webMessage({ pro: true })), "nimbus", usage(1000, 400, 100));
  const [row] = await store.userTokenTotals(server, alice);
  assert.equal(row?.costMicros, CALL_COST * 2);
});

test("normal message charged 1x", async t => {
  const store = new SQLiteStore(); t.after(() => store.close());
  await meterFor(store).record(attribution(webMessage()), "nimbus", usage(1000, 400, 100));
  const [row] = await store.userTokenTotals(server, alice);
  assert.equal(row?.costMicros, CALL_COST);
});

test("bot message not charged", async t => {
  const store = new SQLiteStore(); t.after(() => store.close());
  await meterFor(store).record(attribution(webMessage({ isBot: true, pro: true })), "nimbus", usage(1000, 400, 100));
  assert.deepEqual(await store.userTokenTotals(server, alice), []);
});

test("web chat pro column saves and reads", async t => {
  const store = new SQLiteStore(); t.after(() => store.close());
  const id = "chat-1";
  await store.insertWebChat({ id, server, owner: alice, title: "Plan", created: 1, updated: 1, deleted: false, storageServer: null, titleSource: "auto", pro: false });
  assert.equal((await store.webChat(id))?.pro, false);
  await store.setWebChatPro(id, true);
  assert.equal((await store.webChat(id))?.pro, true);
  await store.setWebChatPro(id, false);
  assert.equal((await store.webChat(id))?.pro, false);
});
