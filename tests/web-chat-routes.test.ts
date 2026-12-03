import test, { type TestContext } from "node:test";
import { PERSONAL_SERVER } from "../src/personal.js";import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { SQLiteStore } from "../src/adapters/sqlite.js";
import { ChannelAccess } from "../src/channel-access.js";
import { createConsole } from "../src/clients/web/web-console.js";
import { createChatRoutes, WebChatService } from "../src/clients/web/web-chats.js";
import { chatDeps } from "./chat-deps.js";
import { privateChannel } from "../src/private-chat.js";
import { engineEvents } from "../src/engine/event-log.js";
import { createTranscripts } from "../src/clients/web/web-transcripts.js";
import { ShareService } from "../src/shares.js";
import type { UserLimit } from "../src/user-limiter.js";
import type { Message } from "../src/domain.js";
import type { Project } from "../src/projects.js";
import type { ObjectStorageProvider } from "../src/object-storage.js";
import { chatFileKey } from "../src/web-chat-files.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SERVER = "1528063444874432734", OTHER_SERVER = "1528063444874432735";
const SERVERS = [SERVER, OTHER_SERVER, PERSONAL_SERVER];
const ALICE = "1514413259522838529", BOB = "1514413259522838530", CAROL = "1514413259522838531";
const ORIGIN = "http://localhost:3000";
const MISSING = "0".repeat(32);
/** The console build's share page (console/share.html), so the tests do not need console/dist. */
const NEXT_DIR = mkdtempSync(join(tmpdir(), "slopbot-chat-share-"));
writeFileSync(join(NEXT_DIR, "share.html"), "<!doctype html><html><body><div id=\"root\"></div><!--share-data--></body></html>");
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("rest of png")]);

/** Chat storage in memory, so the tests never write to disk. */
class MemoryStorage implements ObjectStorageProvider {
  objects = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) { this.objects.set(key, bytes); }
  async get(key: string) { const found = this.objects.get(key); if (!found) throw Object.assign(new Error("missing"), { code: "ENOENT" }); return found; }
  async delete(key: string) { this.objects.delete(key); }
  async link(key: string, _name: string, seconds: number) { return `https://storage.example/${key}?expires=${seconds}`; }
}

interface Fixture {
  store: SQLiteStore;
  storage: MemoryStorage;
  members: Set<string>;
  limit: { current: UserLimit };
  /** Set to true to make the Discord membership check fail, as a Discord outage would. */
  membership: { fail: boolean };
  /** The clock of the share service. Moving it past 60 seconds expires the membership cache. */
  shareNow: { now: number };
  received: Message[];
  ingested: boolean[];
  stops: { channel: string; user: string; manager: boolean }[];
  base: string;
  /** The projects the chat service can find, by ID. */
  projects: Map<string, Project>;
  service: WebChatService;
  cookie(user: string): string;
  call(user: string | null, method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; json: any }>;
}

/** Real SQLite store, real service and routes behind the console. The Discord side is a fake host. */
async function setup(t: TestContext): Promise<Fixture> {
  const store = new SQLiteStore(":memory:");
  t.after(() => store.close());
  // Live events are saved and sent only once the global bus has a store, as in production.
  engineEvents.attach(store);
  const members = new Set([ALICE, BOB]);
  const membership = { fail: false };
  const shareNow = { now: Date.now() };
  const limit: { current: UserLimit } = { current: { allowed: true } };
  const received: Message[] = [], ingested: boolean[] = [], stops: { channel: string; user: string; manager: boolean }[] = [];
  const storage = new MemoryStorage();
  let clock = 1_000;
  const projects = new Map<string, Project>();
  const host = {
    ...chatDeps({
      member: (user, server) => SERVERS.includes(server) && members.has(user),
      workspace: server => SERVERS.includes(server) ? { async stop(channel, user, manager) { stops.push({ channel, user, manager }); return ["job"]; }, async submit(message, options) { received.push(message); ingested.push(options?.ingested === true); } } : undefined,
      limiter: { async check() { return limit.current; } },
      access: new ChannelAccess({ async facts() { return undefined; } }),
      images: storage,
    }),
    projects: { async project(id: string) { return projects.get(id); } },
  };
  const service = new WebChatService(store, host, () => ++clock);
  const logins: Record<string, { cookie: string; csrf: string }> = {};
  for (const user of [ALICE, BOB, CAROL]) {
    const id = randomBytes(32).toString("hex"), csrf = `csrf-${user}`;
    await store.saveSession({ id_hash: createHash("sha256").update(id).digest("hex"), user_id: user, csrf, expires: Date.now() + 86_400_000, created: Date.now() });
    logins[user] = { cookie: `slopbot_session=${id}`, csrf };
  }
const shareService = new ShareService({
    store, access: host.access, rule: { manager: async () => false }, now: () => shareNow.now,
    async member(user: string, server: string) {
      if (membership.fail) throw new Error("discord is down");
      return server === SERVER && members.has(user);
    },
    async canSignIn(user: string) {
      if (membership.fail) throw new Error("discord is down");
      return members.has(user);
    },
} as never);
  const web = createConsole({ origin: ORIGIN, host: "127.0.0.1", port: 3000, clientId: "id", clientSecret: "secret", nextDir: NEXT_DIR }, {
    sessions: store, async canSignIn() { return true; },
    async snapshot() { return {}; },
    async invoke() { return {}; },
    chats: createChatRoutes(service),
    // The public share pages read the same store. Channel share writes are not used in these tests.
    shares: shareService,
    continueShare: (user, id) => service.continueShare(user, id, shareService),
    conversations: createTranscripts({ store, access: host.access, configured: () => [], channelName: async () => undefined, ownsPrivateChat: (server, channel, user) => service.owns(user, server, channel) }),
  });
  web.listen(0, "127.0.0.1");
  await once(web, "listening");
  t.after(() => new Promise<void>(resolve => { web.closeAllConnections(); web.close(() => resolve()); }));
  const address = web.address();
  if (!address || typeof address === "string") throw new Error("no address");
  const base = `http://127.0.0.1:${address.port}`;

  async function call(user: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const head: Record<string, string> = {};
    if (user) head.Cookie = logins[user]!.cookie;
    if (method !== "GET") { head.Origin = ORIGIN; if (user) head["X-CSRF-Token"] = logins[user]!.csrf; }
    // A Buffer is a raw body, sent as octet-stream unless the headers give another type.
    if (body !== undefined) head["Content-Type"] = Buffer.isBuffer(body) ? "application/octet-stream" : "application/json";
    const payload = body === undefined ? {} : { body: Buffer.isBuffer(body) ? new Uint8Array(body) : typeof body === "string" ? body : JSON.stringify(body) };
    const response = await fetch(base + path, { method, headers: { ...head, ...headers }, ...payload });
    const text = await response.text();
    return { status: response.status, json: text ? JSON.parse(text) : undefined };
  }
  return { store, storage, members, limit, membership, shareNow, received, ingested, stops, base, projects, service, cookie: user => logins[user]!.cookie, call };
}

/** A chat from before the personal workspace: its row names a Discord server. */
async function oldChat(f: Fixture, user = ALICE, server = SERVER): Promise<string> {
  const id = randomBytes(16).toString("hex");
  await f.store.insertWebChat({ id, server, owner: user, title: "old", created: 1, updated: 1, deleted: false, storageServer: null, titleSource: "auto" });
  return id;
}

async function newChat(f: Fixture, user = ALICE, body: object = {}): Promise<string> {
  const created = await f.call(user, "POST", "/api/chats", body);
  assert.equal(created.status, 201);
  return created.json.id as string;
}

/** Uploads one file as raw bytes. The name goes in the query and the type in the Content-Type header. */
const uploadFile = (f: Fixture, user: string, id: string, bytes: Buffer, name = "notes.txt", type = "text/plain") =>
  f.call(user, "POST", `/api/chats/${id}/files?name=${encodeURIComponent(name)}`, bytes, { "Content-Type": type });

/** Uploads one image as raw bytes. */
const uploadImage = (f: Fixture, user: string, id: string) =>
  f.call(user, "POST", `/api/chats/${id}/images?name=shot.png`, PNG, { "Content-Type": "image/png" });

/** A GET with the session cookie, read as bytes, for the file download. */
async function download(f: Fixture, user: string | null, path: string) {
  const response = await fetch(f.base + path, { headers: user ? { Cookie: f.cookie(user) } : {} });
  return { status: response.status, headers: response.headers, bytes: Buffer.from(await response.arrayBuffer()) };
}

test("the list, create, rename and delete routes keep the shapes the UI reads", async t => {
  const f = await setup(t);
  const created = await f.call(ALICE, "POST", "/api/chats", {});
  assert.equal(created.status, 201);
  assert.deepEqual(Object.keys(created.json), ["id"]);
  assert.match(created.json.id, /^[0-9a-f]{32}$/);
  const id = created.json.id as string;

  let list = await f.call(ALICE, "GET", `/api/chats`);
  assert.equal(list.status, 200);
  assert.ok(Array.isArray(list.json), "the list is a bare array");
  assert.equal(list.json.length, 1);
  assert.deepEqual(Object.keys(list.json[0]).sort(), ["effort", "id", "pro", "project", "title", "updated"]);
  assert.equal(list.json[0].id, id);
  assert.equal(list.json[0].project, null);
  assert.equal(list.json[0].title, "");
  assert.equal(typeof list.json[0].updated, "number");

  const sent = await f.call(ALICE, "POST", `/api/chats/${id}/messages`, { text: "  Plan   a trip to Lisbon  " });
  assert.equal(sent.status, 201);
  assert.deepEqual(Object.keys(sent.json), ["id"]);
  list = await f.call(ALICE, "GET", `/api/chats`);
  assert.equal(list.json[0].title, "Plan a trip to Lisbon", "the first message gives the title");

  const renamed = await f.call(ALICE, "PATCH", `/api/chats/${id}`, { title: "Trips" });
  assert.equal(renamed.status, 200);
  list = await f.call(ALICE, "GET", `/api/chats`);
  assert.equal(list.json[0].title, "Trips");

  const removed = await f.call(ALICE, "DELETE", `/api/chats/${id}`);
  assert.equal(removed.status, 200);
  assert.deepEqual((await f.call(ALICE, "GET", `/api/chats`)).json, []);
  const gone = await f.call(ALICE, "GET", `/api/chats/${id}/messages`);
  assert.equal(gone.status, 404);
  assert.deepEqual(Object.keys(gone.json), ["error"]);
});

test("the messages route returns a page with hasMore and streamId, and pages back with before", async t => {
  const f = await setup(t);
  const id = await newChat(f);
  for (const text of ["one", "two", "three"]) assert.equal((await f.call(ALICE, "POST", `/api/chats/${id}/messages`, { text })).status, 201);

  const newest = await f.call(ALICE, "GET", `/api/chats/${id}/messages?limit=2`);
  assert.equal(newest.status, 200);
  assert.deepEqual(Object.keys(newest.json).sort(), ["hasMore", "messages", "streamId"]);
  assert.deepEqual(newest.json.messages.map((item: { text: string }) => item.text), ["two", "three"], "messages are oldest first within the page");
  assert.equal(newest.json.hasMore, true);
  assert.ok(newest.json.streamId > 0, "the newest saved engine seq");

  const older = await f.call(ALICE, "GET", `/api/chats/${id}/messages?limit=2&before=${newest.json.messages[0].id}`);
  assert.deepEqual(older.json.messages.map((item: { text: string }) => item.text), ["one"]);
  assert.equal(older.json.hasMore, false);

  const all = await f.call(ALICE, "GET", `/api/chats/${id}/messages?before=`);
  assert.equal(all.status, 200, "an empty before cursor is no cursor");
  assert.equal(all.json.messages.length, 3);
  assert.equal(all.json.hasMore, false);

  for (const query of ["limit=0", "limit=101", "limit=abc", "before=bad%21cursor", `before=${MISSING}`]) {
    const bad = await f.call(ALICE, "GET", `/api/chats/${id}/messages?${query}`);
    assert.equal(bad.status, 400, query);
    assert.equal(typeof bad.json.error, "string", query);
  }
});

test("the owner reads Bud's home chat and a sprout chat; others get 404", async t => {
  const f = await setup(t);
  for (const id of [`assistant:${ALICE}`, "assistant-task:0b7f5c1e-6a52-4f0a-9d63-2f1d9c3a8e44"]) {
    await f.store.insertWebChat({ id, server: PERSONAL_SERVER, owner: ALICE, title: "Bud", created: 1, updated: 1, deleted: false, storageServer: null, titleSource: "user" });
    const mine = await f.call(ALICE, "GET", `/api/chats/${encodeURIComponent(id)}/messages`);
    assert.equal(mine.status, 200, id);
    assert.equal((await f.call(BOB, "GET", `/api/chats/${encodeURIComponent(id)}/messages`)).status, 404, id);
  }
});

test("only the owner can read, send, rename, delete or stream a chat; others get 404", async t => {
  const f = await setup(t);
  const id = await newChat(f);
  assert.equal((await f.call(ALICE, "POST", `/api/chats/${id}/messages`, { text: "private note" })).status, 201);

  assert.deepEqual((await f.call(BOB, "GET", `/api/chats`)).json, [], "a member does not see another user's chats");
  assert.equal((await f.call(BOB, "GET", `/api/chats/${id}/messages`)).status, 404);
  assert.equal((await f.call(BOB, "POST", `/api/chats/${id}/messages`, { text: "intrude" })).status, 404);
  assert.equal((await f.call(BOB, "PATCH", `/api/chats/${id}`, { title: "Stolen" })).status, 404);
  assert.equal((await f.call(BOB, "DELETE", `/api/chats/${id}`)).status, 404);
  const blocked = await fetch(`${f.base}/api/chats/${id}/events`, { headers: { Cookie: f.cookie(BOB) } });
  assert.equal(blocked.status, 404);
  assert.equal(f.received.length, 1, "only Alice's message reached the bot");

  assert.equal((await f.call(ALICE, "GET", `/api/chats/${MISSING}/messages`)).status, 404, "unknown chat");
  assert.equal((await f.call(ALICE, "GET", "/api/chats/not-a-chat/messages")).status, 404, "malformed chat ID");
  const kept = await f.call(ALICE, "GET", `/api/chats`);
  assert.equal(kept.json[0].title, "private note", "the owner's chat is unchanged");
});

test("a new chat has no server, and keeps working after the user leaves a server", async t => {
  const f = await setup(t);
  const id = await newChat(f, ALICE, { server: OTHER_SERVER });
  assert.equal((await f.store.webChat(id))!.server, PERSONAL_SERVER, "a server in the body is ignored");
  assert.equal((await f.call(CAROL, "GET", `/api/chats/${id}/messages`)).status, 404, "another user gets 404");
  assert.equal((await f.call(CAROL, "POST", `/api/chats/${id}/messages`, { text: "hi" })).status, 404);

  f.members.delete(ALICE);
  assert.equal((await f.call(ALICE, "GET", `/api/chats`)).json.length, 1, "the chat is still listed");
  assert.equal((await f.call(ALICE, "GET", `/api/chats/${id}/messages`)).status, 200);
  assert.equal((await f.call(ALICE, "POST", `/api/chats/${id}/messages`, { text: "still here" })).status, 201);
});

test("an old chat keeps its server rules: it is hidden and refused once the user leaves its server", async t => {
  const f = await setup(t);
  const old = await oldChat(f), fresh = await newChat(f);
  assert.equal((await f.call(ALICE, "GET", `/api/chats`)).json.length, 2, "both are listed");
  f.members.delete(ALICE);
  assert.deepEqual((await f.call(ALICE, "GET", `/api/chats`)).json.map((chat: { id: string }) => chat.id), [fresh], "only the personal chat is listed");
  assert.equal((await f.call(ALICE, "GET", `/api/chats/${old}/messages`)).status, 404);
});

test("a usage limit refuses the message before it is saved, with the reset time", async t => {
  const f = await setup(t);
  const id = await newChat(f);
  f.limit.current = { allowed: false, resetAt: 1_800_000_000_000 };
  const refused = await f.call(ALICE, "POST", `/api/chats/${id}/messages`, { text: "over the limit" });
  assert.equal(refused.status, 429);
  assert.equal(refused.json.resetAt, 1_800_000_000_000);
  assert.equal(typeof refused.json.error, "string");
  assert.equal(f.received.length, 0, "the bot never sees a refused message");
  const page = await f.call(ALICE, "GET", `/api/chats/${id}/messages`);
  assert.deepEqual(page.json.messages, [], "the refused message is not saved");

  f.limit.current = { allowed: true };
  assert.equal((await f.call(ALICE, "POST", `/api/chats/${id}/messages`, { text: "after the reset" })).status, 201);
});

test("the turn of a private chat reply opens for its owner only", async t => {
  const f = await setup(t);
  const id = await newChat(f);
  const sent = await f.call(ALICE, "POST", `/api/chats/${id}/messages`, { text: "what is the plan?" });
  const request = await f.store.canonicalMessage(PERSONAL_SERVER, sent.json.id);
  assert.ok(request);
  await f.store.startRun("run-private-1", request, { prefixVersion: "v1", prefix: [], history: [], inputs: [], purpose: "reply" });
  await f.store.appendEvent("run-private-1", 0, { kind: "text", payload: { text: "The plan is ready." } });
  await f.store.complete("run-private-1", undefined, [], "The plan is ready.");

  const own = await f.call(ALICE, "GET", `/api/chats/${id}/turns/${request.id}/events`);
  assert.equal(own.status, 200);
  assert.ok(own.json.events.some((event: { type: string; text?: string }) => event.type === "text.delta" && event.text === "The plan is ready."));
  assert.equal((await f.call(BOB, "GET", `/api/chats/${id}/turns/${request.id}/events`)).status, 404, "another member cannot read the turn");
  assert.equal((await f.call(CAROL, "GET", `/api/chats/${id}/turns/${request.id}/events`)).status, 404, "a non-member cannot read the turn");
  assert.equal((await f.call(null, "GET", `/api/chats/${id}/turns/${request.id}/events`)).status, 401, "no session");
  assert.equal((await f.call(ALICE, "GET", `/api/conversations/${id}/messages?server=${SERVER}`)).status, 400, "the transcript routes do not serve private chats");
});

test("a sent message is saved as a web message from the user and handed to the bot", async t => {
  const f = await setup(t);
  const id = await newChat(f);
  const sent = await f.call(ALICE, "POST", `/api/chats/${id}/messages`, { text: "hello bot" });
  const saved = await f.store.canonicalMessage(PERSONAL_SERVER, sent.json.id);
  assert.ok(saved, "the message is saved");
  assert.equal(saved.author, ALICE);
  assert.equal(saved.source, "web");
  assert.equal(saved.addressed, true);
  assert.equal(f.received.length, 1);
  assert.equal(f.received[0]!.id, sent.json.id);
  assert.deepEqual(f.ingested, [true], "the engine gets a message that is already saved");
});

test("stop goes to the engine with the chat channel and the owner, never as a manager", async t => {
  const f = await setup(t);
  const id = await newChat(f);
  const stopped = await f.call(ALICE, "POST", `/api/chats/${id}/stop`, {});
  assert.equal(stopped.status, 200);
  assert.deepEqual(stopped.json, { stopped: 1 });
  assert.deepEqual(f.stops, [{ channel: privateChannel(id), user: ALICE, manager: false }]);
  assert.equal((await f.call(BOB, "POST", `/api/chats/${id}/stop`, {})).status, 404);
  assert.equal(f.stops.length, 1);
});

test("the owner shares a chat by a frozen link that needs no sign-in", async t => {
  const f = await setup(t);
  const id = await newChat(f);
  assert.equal((await f.call(ALICE, "POST", `/api/chats/${id}/messages`, { text: "first private line" })).status, 201);
  const created = await f.call(ALICE, "POST", `/api/chats/${id}/shares`, {});
  assert.equal(created.status, 201);
  const shareId = created.json.id as string;
  assert.match(shareId, /^[A-Za-z0-9_-]{22}$/);
  assert.equal((await f.call(ALICE, "POST", `/api/chats/${id}/messages`, { text: "later private line" })).status, 201);

  const snapshot = await f.call(null, "GET", `/api/shares/${shareId}`);
  assert.equal(snapshot.status, 200, "the link needs no sign-in");
  assert.deepEqual(snapshot.json.messages.map((message: { text: string }) => message.text), ["first private line"], "later messages are not in the link");
  const page = await fetch(`${f.base}/s/${shareId}`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("x-robots-tag"), "noindex");
  const html = await page.text();
  assert.match(html, /first private line/);
  assert.doesNotMatch(html, /later private line/);
  assert.deepEqual((await f.call(ALICE, "GET", `/api/chats/${id}/shares`)).json.shares.map((share: { id: string }) => share.id), [shareId]);
});

test("only the owner can create, list or revoke a chat link; others get 404", async t => {
  const f = await setup(t);
  const id = await newChat(f);
  assert.equal((await f.call(ALICE, "POST", `/api/chats/${id}/messages`, { text: "private note" })).status, 201);
  const shareId = (await f.call(ALICE, "POST", `/api/chats/${id}/shares`, {})).json.id as string;
  for (const user of [BOB, CAROL]) {
    assert.equal((await f.call(user, "POST", `/api/chats/${id}/shares`, {})).status, 404, "cannot create");
    assert.equal((await f.call(user, "GET", `/api/chats/${id}/shares`)).status, 404, "cannot list");
    assert.equal((await f.call(user, "POST", `/api/chats/${id}/shares/${shareId}/revoke`, {})).status, 404, "cannot revoke");
  }
  assert.equal((await f.call(null, "GET", `/api/chats/${id}/shares`)).status, 401, "no session");
  assert.equal((await f.call(ALICE, "GET", `/api/chats/${id}/shares`)).json.shares.length, 1, "the owner still sees the link");
  assert.equal((await f.call(null, "GET", `/api/shares/${shareId}`)).status, 200, "the link still works");
});

test("revoking a chat link stops it; a link of another chat is 404; deleting the chat removes its links", async t => {
  const f = await setup(t);
  const one = await newChat(f), two = await newChat(f);
  await f.call(ALICE, "POST", `/api/chats/${one}/messages`, { text: "one" });
  await f.call(ALICE, "POST", `/api/chats/${two}/messages`, { text: "two" });
  const first = (await f.call(ALICE, "POST", `/api/chats/${one}/shares`, {})).json.id as string;
  const second = (await f.call(ALICE, "POST", `/api/chats/${two}/shares`, {})).json.id as string;

  assert.equal((await f.call(ALICE, "POST", `/api/chats/${two}/shares/${first}/revoke`, {})).status, 404, "a link of another chat");
  assert.equal((await f.call(null, "GET", `/api/shares/${first}`)).status, 200);
  assert.deepEqual((await f.call(ALICE, "POST", `/api/chats/${one}/shares/${first}/revoke`, {})).json, { id: first, revoked: true });
  assert.equal((await f.call(null, "GET", `/api/shares/${first}`)).status, 404, "a revoked link is gone");
  assert.equal((await fetch(`${f.base}/s/${first}`)).status, 404);
  assert.equal((await f.call(null, "GET", `/api/shares/${second}`)).status, 200, "the other chat's link is unchanged");

  assert.equal((await f.call(ALICE, "DELETE", `/api/chats/${two}`)).status, 200);
  assert.equal((await f.call(null, "GET", `/api/shares/${second}`)).status, 404, "deleting the chat removes its link");
  assert.equal((await fetch(`${f.base}/s/${second}`)).status, 404);
});

test("a chat link needs at least one message, a JSON body and the CSRF token", async t => {
  const f = await setup(t);
  const id = await newChat(f);
  assert.equal((await f.call(ALICE, "POST", `/api/chats/${id}/shares`, {})).status, 400, "an empty chat has nothing to share");
  await f.call(ALICE, "POST", `/api/chats/${id}/messages`, { text: "hi" });
  assert.equal((await f.call(ALICE, "POST", `/api/chats/${id}/shares`, {}, { "X-CSRF-Token": "wrong" })).status, 403, "wrong CSRF token");
  assert.equal((await f.call(ALICE, "POST", `/api/chats/${id}/shares`)).status, 415, "no JSON body");
  assert.equal((await f.call(ALICE, "POST", `/api/chats/${id}/shares`, {})).status, 201);
});

test("bad input gets a status and an {error} body; writes need the session, CSRF and a JSON body", async t => {
  const f = await setup(t);
  const id = await newChat(f);
  const messages = `/api/chats/${id}/messages`;
  assert.equal((await f.call(ALICE, "POST", messages, { text: "   " })).status, 400);
  assert.equal((await f.call(ALICE, "POST", messages, { text: 8001 })).status, 400);
  assert.equal((await f.call(ALICE, "POST", messages, { text: "x".repeat(100_000) })).status, 201, "a message has no character limit");
  assert.equal(typeof (await f.call(ALICE, "POST", messages, { text: "   " })).json.error, "string");
  assert.equal((await f.call(ALICE, "POST", messages, "{")).status, 400, "invalid JSON");
  assert.equal((await f.call(ALICE, "POST", messages, "{}", { "Content-Type": "text/plain" })).status, 415, "non-JSON body");
  assert.equal((await f.call(ALICE, "PATCH", `/api/chats/${id}`, { title: "   " })).status, 400);
  assert.equal((await f.call(ALICE, "PATCH", `/api/chats/${id}`, { title: "x".repeat(61) })).status, 400);
  assert.equal((await f.call(ALICE, "POST", "/api/chats", {})).status, 201, "a create needs no server");

  assert.equal((await f.call(null, "GET", `/api/chats`)).status, 401, "no session");
  assert.equal((await f.call(ALICE, "POST", messages, { text: "no csrf" }, { "X-CSRF-Token": "wrong" })).status, 403, "wrong CSRF token");
  assert.equal((await f.call(ALICE, "POST", messages, { text: "other origin" }, { Origin: "https://evil.example" })).status, 403, "wrong origin");
  assert.equal((await f.call(ALICE, "DELETE", `/api/chats/${id}`, undefined, { "X-CSRF-Token": "wrong" })).status, 403);
});

test("a chat link works only while its owner is in the server; a Discord error is 503 and not cached", async t => {
  const f = await setup(t);
  const id = await newChat(f);
  await f.call(ALICE, "POST", `/api/chats/${id}/messages`, { text: "shared line" });
  const shareId = (await f.call(ALICE, "POST", `/api/chats/${id}/shares`, {})).json.id as string;
  const later = () => f.shareNow.now += 61_000;
  assert.equal((await f.call(null, "GET", `/api/shares/${shareId}`)).status, 200);

  // Discord is down: the link answers 503, not 404 and not a leak.
  f.membership.fail = true;
  later();
  assert.equal((await f.call(null, "GET", `/api/shares/${shareId}`)).status, 503);
  assert.equal((await fetch(`${f.base}/s/${shareId}`)).status, 503);
  f.membership.fail = false;
  assert.equal((await f.call(null, "GET", `/api/shares/${shareId}`)).status, 200, "a 503 is not cached");

  // The owner leaves the server: the link is not found. The owner's own share routes are 404 too.
  f.members.delete(ALICE);
  later();
  assert.equal((await f.call(null, "GET", `/api/shares/${shareId}`)).status, 404, "owner left");
  assert.equal((await fetch(`${f.base}/s/${shareId}`)).status, 404, "owner left, page");

  // The owner rejoins: the link works again.
  f.members.add(ALICE);
  later();
  const back = await f.call(null, "GET", `/api/shares/${shareId}`);
  assert.equal(back.status, 200, "owner rejoined");
  assert.equal(back.json.messages[0].text, "shared line");
});

test("PATCH effort accepts low, medium, xhigh or null and refuses anything else", async t => {
  const f = await setup(t);
  const id = await newChat(f);
  for (const value of ["low", "medium", "xhigh"]) {
    assert.equal((await f.call(ALICE, "PATCH", `/api/chats/${id}`, { effort: value })).status, 200);
    assert.equal((await f.call(ALICE, "GET", `/api/chats`)).json[0].effort, value);
  }
  for (const bad of ["high", "", 3, true, "LOW"]) assert.equal((await f.call(ALICE, "PATCH", `/api/chats/${id}`, { effort: bad })).status, 400);
  assert.equal((await f.call(ALICE, "GET", `/api/chats`)).json[0].effort, "xhigh", "a refused value changes nothing");
  assert.equal((await f.call(ALICE, "PATCH", `/api/chats/${id}`, { effort: null })).status, 200);
  assert.equal((await f.call(ALICE, "GET", `/api/chats`)).json[0].effort, "medium", "no choice shows medium");
  assert.equal((await f.call(ALICE, "PATCH", `/api/chats/${id}`, { title: "Trips" })).status, 200, "a title change still works");
});

test("only the owner can set the effort of a chat", async t => {
  const f = await setup(t);
  const id = await newChat(f);
  assert.equal((await f.call(BOB, "PATCH", `/api/chats/${id}`, { effort: "low" })).status, 404);
  assert.equal((await f.call(CAROL, "PATCH", `/api/chats/${id}`, { effort: "low" })).status, 404);
  assert.equal((await f.call(null, "PATCH", `/api/chats/${id}`, { effort: "low" })).status, 401);
  assert.equal((await f.call(ALICE, "GET", `/api/chats`)).json[0].effort, "medium");
});

test("a personal chat's effort is the chat choice, else medium; an old chat falls back to its server default", async t => {
  const f = await setup(t);
  const id = await newChat(f);
  await f.call(ALICE, "POST", `/api/chats/${id}/messages`, { text: "one" });
  assert.equal(f.received.at(-1)!.effort, "medium", "no choice");
  f.store.setSetting(SERVER, "default_effort", "low");
  await f.call(ALICE, "POST", `/api/chats/${id}/messages`, { text: "two" });
  assert.equal(f.received.at(-1)!.effort, "medium", "a server default does not reach a personal chat");
  const old = await oldChat(f);
  await f.call(ALICE, "POST", `/api/chats/${old}/messages`, { text: "three" });
  assert.equal(f.received.at(-1)!.effort, "low", "an old chat keeps the server default");
  await f.call(ALICE, "PATCH", `/api/chats/${id}`, { effort: "xhigh" });
  await f.call(ALICE, "POST", `/api/chats/${id}/messages`, { text: "four" });
  assert.equal(f.received.at(-1)!.effort, "xhigh", "the chat choice wins");
});

// Continue a shared chat: POST /api/shares/<id>/continue copies a live share into a new private chat of the viewer.
const SHARE_ID = "AAAAAAAAAAAAAAAAAAAAAA";
async function sharedChat(f: Fixture): Promise<{ shareId: string }> {
  const id = await newChat(f, ALICE);
  assert.equal((await f.call(ALICE, "POST", `/api/chats/${id}/messages`, { text: "first private line" })).status, 201);
  // A saved answer from Slopbot. It has no run here, so only its text is copied.
  f.store.setSetting(PERSONAL_SERVER, "context_bot_author", "bot-1");
  await f.store.ingest({ id: "bot-answer-1", server: PERSONAL_SERVER, channel: `web:${id}`, author: "bot-1", authorName: "Slopbot", isBot: true, text: "**Adapter** is ready.", timestamp: 2_000, addressed: false });
  const shared = await f.call(ALICE, "POST", `/api/chats/${id}/shares`, {});
  assert.equal(shared.status, 201);
  return { shareId: shared.json.id as string };
}

test("a valid share is copied into a new private chat of the viewer, and the model reads the copy", async t => {
  const f = await setup(t);
  const { shareId } = await sharedChat(f);
  const before = (await f.call(BOB, "GET", `/api/chats`)).json.length;
  const made = await f.call(BOB, "POST", `/api/shares/${shareId}/continue`, {});
  assert.equal(made.status, 201);
  assert.match(made.json.id, /^[0-9a-f]{32}$/);
  assert.equal(made.json.title, "first private line");
  assert.equal((await f.call(BOB, "GET", `/api/chats`)).json.length, before + 1, "one new chat for the viewer");

  const copied = await f.call(BOB, "GET", `/api/chats/${made.json.id}/messages`);
  assert.equal(copied.status, 200);
  assert.deepEqual(copied.json.messages.map((m: { text: string }) => m.text), ["first private line", "**Adapter** is ready."]);
  assert.equal(copied.json.messages[0].slopbot, false);
  assert.equal(copied.json.messages[1].slopbot, true, "the answer keeps the Slopbot author");

  // The model input for a new message in the copy includes the copied history.
  const sent = await f.call(BOB, "POST", `/api/chats/${made.json.id}/messages`, { text: "what did it say?" });
  assert.equal(sent.status, 201);
  const sentRow = await f.store.canonicalMessage(PERSONAL_SERVER, sent.json.id);
  assert.ok(sentRow);
  const context = await f.store.context(sentRow, 10);
  assert.deepEqual(context.map(m => m.text), ["first private line", "**Adapter** is ready."]);
});

test("a revoked or unknown share cannot be continued", async t => {
  const f = await setup(t);
  const { shareId } = await sharedChat(f);
  assert.equal((await f.call(BOB, "POST", `/api/shares/${SHARE_ID}/continue`, {})).status, 404, "unknown");
  const chat = (await f.call(ALICE, "GET", `/api/chats`)).json[0].id as string;
  assert.equal((await f.call(ALICE, "POST", `/api/chats/${chat}/shares/${shareId}/revoke`, {})).status, 200);
  const before = (await f.call(BOB, "GET", `/api/chats`)).json.length;
  assert.equal((await f.call(BOB, "POST", `/api/shares/${shareId}/continue`, {})).status, 404, "revoked");
  assert.equal((await f.call(BOB, "GET", `/api/chats`)).json.length, before, "no chat is made");
});

test("a share of a chat whose owner left the server cannot be continued", async t => {
  const f = await setup(t);
  const { shareId } = await sharedChat(f);
  f.members.delete(ALICE);
  f.shareNow.now += 61_000;
  assert.equal((await f.call(BOB, "POST", `/api/shares/${shareId}/continue`, {})).status, 404);
});

test("continuing needs a sign-in, the same origin and the CSRF token", async t => {
  const f = await setup(t);
  const { shareId } = await sharedChat(f);
  assert.equal((await f.call(null, "POST", `/api/shares/${shareId}/continue`, {})).status, 401, "not signed in");
  assert.equal((await f.call(BOB, "POST", `/api/shares/${shareId}/continue`, {}, { "X-CSRF-Token": "wrong" })).status, 403, "wrong CSRF token");
  assert.equal((await f.call(BOB, "POST", `/api/shares/${shareId}/continue`, {}, { Origin: "https://evil.example" })).status, 403, "wrong origin");
  assert.equal((await f.call(BOB, "GET", `/api/chats`)).json.length, 0, "no chat is made by a refused request");
  assert.equal((await fetch(`${f.base}/api/shares/${shareId}/continue`, { method: "POST", headers: { Cookie: f.cookie(BOB), Origin: ORIGIN, "X-CSRF-Token": "csrf-" + BOB } })).status, 201, "the same request with the token works");
});

test("upload file any type", async t => {
  const f = await setup(t);
  const id = await newChat(f);
  const pdf = await uploadFile(f, ALICE, id, Buffer.from("%PDF-1.4 test"), "report.pdf", "application/pdf");
  assert.equal(pdf.status, 201);
  assert.deepEqual(Object.keys(pdf.json).sort(), ["contentType", "fileId", "name", "size"]);
  assert.match(pdf.json.fileId, /^[0-9a-f]{32}\.pdf$/);
  assert.deepEqual({ name: pdf.json.name, contentType: pdf.json.contentType, size: pdf.json.size }, { name: "report.pdf", contentType: "application/pdf", size: 13 });
  // Any binary type is accepted. A Content-Type that is not a plain type is stored as octet-stream.
  const binary = await uploadFile(f, ALICE, id, Buffer.from([0, 1, 2, 255]), "tool.exe", "text/plain; charset=utf-8");
  assert.equal(binary.status, 201);
  assert.equal(binary.json.contentType, "application/octet-stream");
  assert.match(binary.json.fileId, /^[0-9a-f]{32}\.exe$/);
  assert.equal(f.storage.objects.size, 2, "both files are stored");
  assert.ok(f.storage.objects.has(chatFileKey(PERSONAL_SERVER, id, pdf.json.fileId)));
  assert.equal((await uploadFile(f, ALICE, id, Buffer.alloc(0))).status, 400, "an empty file is refused");
  assert.equal((await uploadFile(f, BOB, id, Buffer.from("x"))).status, 404, "another user cannot upload here");
});

test("upload file 413", async t => {
  const f = await setup(t);
  const id = await newChat(f);
  const big = await uploadFile(f, ALICE, id, Buffer.alloc(10 * 1024 * 1024 + 1), "big.bin", "application/octet-stream");
  assert.equal(big.status, 413);
  assert.equal(big.json.error, "Files can be 10 MB or smaller.");
  assert.equal(f.storage.objects.size, 0, "nothing is stored");
  const exact = await uploadFile(f, ALICE, id, Buffer.alloc(10 * 1024 * 1024, 1), "exact.bin", "application/octet-stream");
  assert.equal(exact.status, 201, "10 MB is allowed");
});

test("send with files and images over 10 is 400", async t => {
  const f = await setup(t);
  const id = await newChat(f);
  const images: string[] = [], files: string[] = [];
  for (let i = 0; i < 5; i++) images.push((await uploadImage(f, ALICE, id)).json.imageId as string);
  for (let i = 0; i < 5; i++) files.push((await uploadFile(f, ALICE, id, Buffer.from(`file ${i}`), `f${i}.txt`)).json.fileId as string);
  const messages = `/api/chats/${id}/messages`;
  const over = await f.call(ALICE, "POST", messages, { text: "eleven", images, files: [...files, MISSING + ".txt"] });
  assert.equal(over.status, 400);
  assert.equal(over.json.error, "Attach 10 files or images or fewer.");
  assert.equal((await f.call(ALICE, "GET", messages)).json.messages.length, 0, "nothing is saved");
  const sent = await f.call(ALICE, "POST", messages, { text: "ten", images, files });
  assert.equal(sent.status, 201);
  assert.equal(f.received.at(-1)!.attachments?.length, 10);
});

test("read file sets attachment disposition", async t => {
  const f = await setup(t);
  const id = await newChat(f);
  const name = "my report (final) é.csv";
  const up = await uploadFile(f, ALICE, id, Buffer.from("a,b\n1,2\n"), name, "text/csv");
  assert.equal(up.status, 201);
  const fileId = up.json.fileId as string;
  const path = `/api/chats/${id}/files/${fileId}`;
  const disposition = `attachment; filename*=UTF-8''${encodeURIComponent(name)}`;
  const check = (got: Awaited<ReturnType<typeof download>>) => {
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("content-type"), "application/octet-stream");
    assert.equal(got.headers.get("content-disposition"), disposition);
    assert.equal(got.headers.get("x-content-type-options"), "nosniff");
    assert.equal(got.headers.get("cache-control"), "private, max-age=600");
    assert.deepEqual(got.bytes, Buffer.from("a,b\n1,2\n"));
  };
  // Before the send, the name comes from the pending upload.
  check(await download(f, ALICE, path));
  // After the send, the name comes from the message row.
  assert.equal((await f.call(ALICE, "POST", `/api/chats/${id}/messages`, { text: "look", files: [fileId] })).status, 201);
  check(await download(f, ALICE, path));
  // With no pending entry and no message row, the file ID is the name.
  const orphan = "f".repeat(32) + ".txt";
  f.storage.objects.set(chatFileKey(PERSONAL_SERVER, id, orphan), Buffer.from("orphan"));
  const named = await download(f, ALICE, `/api/chats/${id}/files/${orphan}`);
  assert.equal(named.status, 200);
  assert.equal(named.headers.get("content-disposition"), `attachment; filename*=UTF-8''${orphan}`);
});

test("other user cannot read file", async t => {
  const f = await setup(t);
  const id = await newChat(f), bobChat = await newChat(f, BOB);
  const fileId = (await uploadFile(f, ALICE, id, Buffer.from("secret"), "secret.txt")).json.fileId as string;
  assert.equal((await f.call(ALICE, "POST", `/api/chats/${id}/messages`, { text: "secret", files: [fileId] })).status, 201);
  const path = `/api/chats/${id}/files/${fileId}`;
  assert.equal((await download(f, ALICE, path)).status, 200, "the owner reads it");
  assert.equal((await download(f, BOB, path)).status, 404, "another member cannot read it");
  assert.equal((await download(f, CAROL, path)).status, 404, "a non-member cannot read it");
  assert.equal((await download(f, null, path)).status, 401, "no session");
  assert.equal((await download(f, BOB, `/api/chats/${bobChat}/files/${fileId}`)).status, 404, "another chat cannot reach the file");
  assert.equal((await download(f, ALICE, `/api/chats/${id}/files/${MISSING}.txt`)).status, 404, "unknown file");
  assert.equal((await download(f, ALICE, `/api/chats/${id}/files/..%2Fescape.txt`)).status, 404, "a bad file ID");
  assert.equal((await f.call(BOB, "DELETE", `/api/chats/${id}/files/${fileId}`)).status, 404, "another user cannot delete it");
  assert.equal((await f.call(BOB, "POST", `/api/chats/${bobChat}/messages`, { text: "steal", files: [fileId] })).status, 400, "another user cannot send it");
  assert.equal(f.storage.objects.size, 1, "the file is kept");
});

test("delete chat removes files", async t => {
  const f = await setup(t);
  const id = await newChat(f);
  const pending = await uploadFile(f, ALICE, id, Buffer.from("pending"), "p.txt");
  const sent = await uploadFile(f, ALICE, id, Buffer.from("sent"), "s.txt");
  assert.equal((await f.call(ALICE, "POST", `/api/chats/${id}/messages`, { text: "look", files: [sent.json.fileId] })).status, 201);
  assert.equal((await uploadImage(f, ALICE, id)).status, 201);
  assert.equal(f.storage.objects.size, 3);
  assert.equal((await f.call(ALICE, "DELETE", `/api/chats/${id}/files/${pending.json.fileId}`)).status, 200, "a pending file can be discarded");
  assert.equal(f.storage.objects.size, 2);
  assert.equal((await f.call(ALICE, "DELETE", `/api/chats/${id}`)).status, 200);
  assert.equal(f.storage.objects.size, 0, "the chat's files and images go with it");
});

test("refreshing a chat link keeps its URL, adds newer messages, and only works for its own live link", async t => {
  const f = await setup(t);
  const one = await newChat(f), two = await newChat(f);
  await f.call(ALICE, "POST", `/api/chats/${one}/messages`, { text: "first line" });
  await f.call(ALICE, "POST", `/api/chats/${two}/messages`, { text: "other chat" });
  const shareId = (await f.call(ALICE, "POST", `/api/chats/${one}/shares`, {})).json.id as string;
  const listed = async () => (await f.call(ALICE, "GET", `/api/chats/${one}/shares`)).json.shares[0];
  assert.equal((await listed()).newer, false, "nothing is newer right after the link is made");

  await f.call(ALICE, "POST", `/api/chats/${one}/messages`, { text: "second line" });
  assert.equal((await listed()).newer, true);
  const texts = async () => (await f.call(null, "GET", `/api/shares/${shareId}`)).json.messages.map((message: { text: string }) => message.text);
  assert.deepEqual(await texts(), ["first line"]);

  assert.equal((await f.call(BOB, "POST", `/api/chats/${one}/shares/${shareId}/refresh`, {})).status, 404, "a non-owner cannot refresh");
  assert.equal((await f.call(ALICE, "POST", `/api/chats/${two}/shares/${shareId}/refresh`, {})).status, 404, "another chat's link is not found");
  const refreshed = await f.call(ALICE, "POST", `/api/chats/${one}/shares/${shareId}/refresh`, {});
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.json.id, shareId);
  assert.deepEqual(await texts(), ["first line", "second line"], "the same link now has the newer message");
  const after = await listed();
  assert.equal(after.newer, false);
  assert.equal(after.frozen_at, refreshed.json.frozen_at);

  assert.equal((await f.call(ALICE, "POST", `/api/chats/${one}/shares/${shareId}/revoke`, {})).status, 200);
  assert.equal((await f.call(ALICE, "POST", `/api/chats/${one}/shares/${shareId}/refresh`, {})).status, 404, "a revoked link is not refreshed");
  assert.equal((await listed()).newer, false);
});

const PROJECT_ONE = "1".repeat(32), PROJECT_TWO = "2".repeat(32);
/** A project as the project store returns it. Only the owner and the ID matter to the chat service. */
function project(id: string, owner: string): Project {
  return { id, owner, name: "Trip", description: "", instructions: "", instructionsUpdated: null, created: 1, updated: 1 };
}

test("a chat is created in a project of its owner; another owner's, an unknown or a malformed project is refused", async t => {
  const f = await setup(t);
  f.projects.set(PROJECT_ONE, project(PROJECT_ONE, ALICE));
  f.projects.set(PROJECT_TWO, project(PROJECT_TWO, BOB));

  const created = await f.call(ALICE, "POST", "/api/chats", { project: PROJECT_ONE });
  assert.equal(created.status, 201);
  assert.deepEqual(Object.keys(created.json), ["id"]);
  assert.equal((await f.call(ALICE, "GET", "/api/chats")).json[0].project, PROJECT_ONE);

  assert.equal((await f.call(ALICE, "POST", "/api/chats", { project: PROJECT_TWO })).status, 404);
  assert.equal((await f.call(ALICE, "POST", "/api/chats", { project: MISSING })).status, 404);
  assert.equal((await f.call(ALICE, "POST", "/api/chats", { project: "not-an-id" })).status, 400);
  assert.equal((await f.call(ALICE, "GET", "/api/chats")).json.length, 1, "the refused creates made no chat");
});

test("a chat moves into and out of a project; another owner's project is 404 and a malformed ID is 400", async t => {
  const f = await setup(t);
  f.projects.set(PROJECT_ONE, project(PROJECT_ONE, ALICE));
  f.projects.set(PROJECT_TWO, project(PROJECT_TWO, BOB));
  const id = await newChat(f);

  const moved = await f.call(ALICE, "PATCH", `/api/chats/${id}/project`, { project: PROJECT_ONE });
  assert.equal(moved.status, 200);
  assert.deepEqual(Object.keys(moved.json).sort(), ["effort", "id", "pro", "project", "title", "updated"]);
  assert.equal(moved.json.id, id);
  assert.equal(moved.json.project, PROJECT_ONE);

  const out = await f.call(ALICE, "PATCH", `/api/chats/${id}/project`, { project: null });
  assert.equal(out.status, 200);
  assert.equal(out.json.project, null);
  assert.equal((await f.call(ALICE, "GET", "/api/chats")).json[0].project, null);

  assert.equal((await f.call(ALICE, "PATCH", `/api/chats/${id}/project`, { project: PROJECT_TWO })).status, 404);
  assert.equal((await f.call(BOB, "PATCH", `/api/chats/${id}/project`, { project: null })).status, 404, "another user's chat is 404");
  assert.equal((await f.call(ALICE, "PATCH", `/api/chats/${id}/project`, { project: "nope" })).status, 400);
  assert.equal((await f.call(ALICE, "PATCH", `/api/chats/${id}/project`, {})).status, 400);
});

test("a project lists its chats from every server, newest first, and deleting one chat removes it", async t => {
  const f = await setup(t);
  f.projects.set(PROJECT_ONE, project(PROJECT_ONE, ALICE));
  const here = await f.call(ALICE, "POST", "/api/chats", { project: PROJECT_ONE });
  const there = await f.call(ALICE, "POST", "/api/chats", { project: PROJECT_ONE });
  const loose = await newChat(f);

  const listed = await f.service.chatsInProject(ALICE, PROJECT_ONE);
  assert.deepEqual(listed.map(chat => chat.id), [there.json.id, here.json.id]);
  assert.ok(listed.every(chat => chat.project === PROJECT_ONE));
  assert.ok(!listed.some(chat => chat.id === loose));

  await f.service.deleteChat(ALICE, here.json.id);
  assert.deepEqual((await f.service.chatsInProject(ALICE, PROJECT_ONE)).map(chat => chat.id), [there.json.id]);
  assert.equal((await f.call(ALICE, "GET", `/api/chats/${here.json.id}/messages`)).status, 404);
  await assert.rejects(f.service.deleteChat(BOB, there.json.id), { status: 404 });
});

test("the run message carries the project of the chat, and a chat in no project has no project key", async t => {
  const f = await setup(t);
  f.projects.set(PROJECT_ONE, project(PROJECT_ONE, ALICE));
  const id = await newChat(f);

  assert.equal((await f.call(ALICE, "POST", `/api/chats/${id}/messages`, { text: "Before" })).status, 201);
  assert.equal("project" in f.received[f.received.length - 1]!, false);

  assert.equal((await f.call(ALICE, "PATCH", `/api/chats/${id}/project`, { project: PROJECT_ONE })).status, 200);
  assert.equal((await f.call(ALICE, "POST", `/api/chats/${id}/messages`, { text: "After" })).status, 201);
  assert.equal(f.received[f.received.length - 1]!.project, PROJECT_ONE);
});

test("a project's chats are listed and deleted even after the owner left their servers", async t => {
  const f = await setup(t);
  f.projects.set(PROJECT_ONE, project(PROJECT_ONE, ALICE));
  const here = await f.call(ALICE, "POST", "/api/chats", { project: PROJECT_ONE });
  const there = await f.call(ALICE, "POST", "/api/chats", { project: PROJECT_ONE });
  f.members.delete(ALICE);

  assert.deepEqual((await f.service.chatsInProject(ALICE, PROJECT_ONE)).map(chat => chat.id), [there.json.id, here.json.id]);
  await f.service.deleteChat(ALICE, there.json.id);
  await f.service.deleteChat(ALICE, here.json.id);
  assert.deepEqual(await f.service.chatsInProject(ALICE, PROJECT_ONE), []);
});

test("patch pro true saves", async t => {
  const f = await setup(t);
  const id = await newChat(f);
  assert.equal((await f.call(ALICE, "GET", `/api/chats`)).json[0].pro, false, "chat summary has pro");
  assert.equal((await f.call(ALICE, "PATCH", `/api/chats/${id}`, { pro: true })).status, 200);
  assert.equal((await f.call(ALICE, "GET", `/api/chats`)).json[0].pro, true);
  assert.equal((await f.call(ALICE, "PATCH", `/api/chats/${id}`, { pro: false })).status, 200);
  assert.equal((await f.call(ALICE, "GET", `/api/chats`)).json[0].pro, false);
});

test("patch pro only does not rename", async t => {
  const f = await setup(t);
  const id = await newChat(f);
  await f.call(ALICE, "PATCH", `/api/chats/${id}`, { title: "Trips" });
  assert.equal((await f.call(ALICE, "PATCH", `/api/chats/${id}`, { pro: true })).status, 200);
  assert.equal((await f.call(ALICE, "GET", `/api/chats`)).json[0].title, "Trips");
});

test("patch pro invalid is 400", async t => {
  const f = await setup(t);
  const id = await newChat(f);
  for (const bad of ["true", 1, null]) {
    const r = await f.call(ALICE, "PATCH", `/api/chats/${id}`, { pro: bad });
    assert.equal(r.status, 400);
    assert.match(JSON.stringify(r.json), /Pro must be true or false\./);
  }
});

test("other user cannot set pro", async t => {
  const f = await setup(t);
  const id = await newChat(f);
  assert.equal((await f.call(BOB, "PATCH", `/api/chats/${id}`, { pro: true })).status, 404);
  assert.equal((await f.call(ALICE, "GET", `/api/chats`)).json[0].pro, false);
});

test("pro chat message has pro true, normal chat message has no pro", async t => {
  const f = await setup(t);
  const normal = await newChat(f);
  const pro = await newChat(f);
  await f.call(ALICE, "PATCH", `/api/chats/${pro}`, { pro: true });
  await f.call(ALICE, "POST", `/api/chats/${normal}/messages`, { text: "hi" });
  assert.equal("pro" in f.received.at(-1)!, false);
  await f.call(ALICE, "POST", `/api/chats/${pro}/messages`, { text: "hi" });
  assert.equal(f.received.at(-1)!.pro, true);
});
