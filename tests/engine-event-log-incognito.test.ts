import assert from "node:assert/strict";
import { test } from "node:test";
import { SQLiteStore } from "../src/adapters/sqlite.js";
import { EventLog } from "../src/engine/event-log.js";
import { INCOGNITO_SERVER, PERSONAL_SERVER, incognitoChannel } from "../src/personal.js";

const webChat = "web:chat-1", privateChat = incognitoChannel("c1");

function openStore(t: { after(fn: () => void): void }) {
  const store = new SQLiteStore(":memory:");
  t.after(() => store.close());
  return store;
}

test("incognito event goes to the server store", async t => {
  const main = openStore(t), incognito = openStore(t);
  const log = new EventLog();
  log.attach(main);
  log.attachServer(INCOGNITO_SERVER, incognito);
  log.publish({ server: INCOGNITO_SERVER, channel: privateChat }, { type: "turn.start", turn: "m1" });
  await log.idle();
  assert.equal((await incognito.engineEventsAfter(INCOGNITO_SERVER, privateChat, 0, 100)).length, 1);
});

test("incognito event never reaches the main store", async t => {
  const main = openStore(t);
  const log = new EventLog();
  log.attach(main);
  log.publish({ server: PERSONAL_SERVER, channel: privateChat }, { type: "turn.start", turn: "m1" });
  await log.idle();
  assert.deepEqual(await main.engineEventsAfter(PERSONAL_SERVER, privateChat, 0, 100), []);

  log.attachServer(INCOGNITO_SERVER, openStore(t));
  log.publish({ server: INCOGNITO_SERVER, channel: privateChat }, { type: "turn.start", turn: "m2" });
  await log.idle();
  assert.deepEqual(await main.engineEventsAfter(INCOGNITO_SERVER, privateChat, 0, 100), []);
});

test("replay reads the server store", async t => {
  const main = openStore(t), incognito = openStore(t);
  const log = new EventLog();
  log.attach(main);
  log.attachServer(INCOGNITO_SERVER, incognito);
  const conversation = { server: INCOGNITO_SERVER, channel: privateChat };
  log.publish(conversation, { type: "turn.start", turn: "m1" });
  log.publish(conversation, { type: "turn.start", turn: "m2" });
  await log.idle();
  const rows = await log.after(conversation, 0, 100);
  assert.equal(rows.length, 2);
  assert.equal(await log.latest(conversation), rows.at(-1)?.seq);
});

test("a server store works without a main store", async t => {
  const incognito = openStore(t);
  const log = new EventLog();
  log.attachServer(INCOGNITO_SERVER, incognito);
  const conversation = { server: INCOGNITO_SERVER, channel: privateChat };
  log.publish(conversation, { type: "turn.start", turn: "m1" });
  await log.idle();
  assert.equal((await log.after(conversation, 0, 100)).length, 1);
});

test("web chat still saves to the main store", async t => {
  const main = openStore(t);
  const log = new EventLog();
  log.attach(main);
  log.publish({ server: PERSONAL_SERVER, channel: webChat }, { type: "turn.start", turn: "m1" });
  await log.idle();
  assert.equal((await main.engineEventsAfter(PERSONAL_SERVER, webChat, 0, 100)).length, 1);
});
