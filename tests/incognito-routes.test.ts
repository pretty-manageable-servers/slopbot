import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { once } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQLiteStore } from "../src/adapters/sqlite.js";
import { createConsole } from "../src/clients/web/web-console.js";
import { incognitoRoutes } from "../src/clients/web/routes/incognito.js";
import { IncognitoError, INCOGNITO_ENDED, type IncognitoChatService, type IncognitoSendBody } from "../src/clients/web/incognito-types.js";

const ALICE = "1514413259522838529", ORIGIN = "http://localhost:3000";
const NEXT_DIR = mkdtempSync(join(tmpdir(), "slopbot-incognito-routes-"));
writeFileSync(join(NEXT_DIR, "share.html"), "<!doctype html><html><body></body></html>");

async function setup(t: TestContext, overrides: Partial<IncognitoChatService> = {}) {
  const store = new SQLiteStore();
  t.after(() => store.close());
  const calls: { sent: IncognitoSendBody[]; after: number[]; ended: string[]; stopped: string[] } = { sent: [], after: [], ended: [], stopped: [] };
  const service: IncognitoChatService = {
    async create() { return { id: "a".repeat(32) }; },
    async send(_user, _id, body) { calls.sent.push(body); },
    async events(_user, _id, after) {
      calls.after.push(after);
      return new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("id: 7\nevent: engine\ndata: {}\n\n")); } });
    },
    async stop(_user, id) { calls.stopped.push(id); },
    async end(_user, id) { calls.ended.push(id); },
    async close() { /* none */ },
    ...overrides,
  };
  const id = randomBytes(32).toString("hex"), csrf = "csrf-token";
  await store.saveSession({ id_hash: createHash("sha256").update(id).digest("hex"), user_id: ALICE, csrf, expires: Date.now() + 86_400_000, created: Date.now() });
  const web = createConsole({ origin: ORIGIN, host: "127.0.0.1", port: 3000, clientId: "id", clientSecret: "secret", nextDir: NEXT_DIR }, {
    sessions: store, async canSignIn() { return true; }, async snapshot() { return {}; }, async invoke() { return {}; }, incognito: incognitoRoutes(service),
  });
  web.listen(0, "127.0.0.1");
  await once(web, "listening");
  t.after(() => new Promise<void>(resolve => { web.closeAllConnections(); web.close(() => resolve()); }));
  const address = web.address();
  if (!address || typeof address === "string") throw new Error("no address");
  const base = `http://127.0.0.1:${address.port}`;
  const call = async (method: string, path: string, body?: unknown, signedIn = true) => {
    const headers: Record<string, string> = {};
    if (signedIn) headers.Cookie = `slopbot_session=${id}`;
    if (method !== "GET") { headers.Origin = ORIGIN; if (signedIn) headers["X-CSRF-Token"] = csrf; }
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(base + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    return { status: response.status, json: text ? JSON.parse(text) : undefined };
  };
  return { call, calls, base, cookie: `slopbot_session=${id}` };
}

test("create, send, stop and delete answer 201, 202, 204 and 204", async t => {
  const f = await setup(t);
  const created = await f.call("POST", "/api/incognito");
  assert.equal(created.status, 201);
  const id = created.json.id as string;
  assert.equal((await f.call("POST", `/api/incognito/${id}/messages`, { text: "hi", effort: "xhigh", pro: true })).status, 202);
  assert.deepEqual(f.calls.sent, [{ text: "hi", effort: "xhigh", pro: true }]);
  assert.equal((await f.call("POST", `/api/incognito/${id}/stop`)).status, 204);
  assert.equal((await f.call("DELETE", `/api/incognito/${id}`)).status, 204);
  assert.deepEqual([f.calls.stopped, f.calls.ended], [[id], [id]]);
});

test("a bad body is 400 and a signed-out call is 401", async t => {
  const f = await setup(t);
  assert.equal((await f.call("POST", "/api/incognito/abc/messages", { text: "   " })).status, 400);
  assert.equal((await f.call("POST", "/api/incognito", undefined, false)).status, 401);
  assert.equal(f.calls.sent.length, 0);
});

test("service errors keep their status and unknown errors are a generic 502", async t => {
  const f = await setup(t, {
    async send(_user, id) {
      if (id === "gone") throw new IncognitoError(404, INCOGNITO_ENDED);
      if (id === "limit") throw new IncognitoError(429, "Usage limit reached.", 123);
      throw new Error("secret marker text");
    },
  });
  const gone = await f.call("POST", "/api/incognito/gone/messages", { text: "hi" });
  assert.deepEqual([gone.status, gone.json.error], [404, INCOGNITO_ENDED]);
  const limit = await f.call("POST", "/api/incognito/limit/messages", { text: "hi" });
  assert.deepEqual([limit.status, limit.json.resetAt], [429, 123]);
  const broken = await f.call("POST", "/api/incognito/other/messages", { text: "hi" });
  assert.equal(broken.status, 502);
  assert.ok(!JSON.stringify(broken.json).includes("secret"));
});

test("events streams SSE and replays after Last-Event-ID or ?after", async t => {
  const f = await setup(t);
  const open = async (path: string, headers: Record<string, string> = {}) => {
    const controller = new AbortController();
    t.after(() => controller.abort());
    const response = await fetch(f.base + path, { headers: { Cookie: f.cookie, ...headers }, signal: controller.signal });
    const reader = response.body!.getReader();
    const chunk = new TextDecoder().decode((await reader.read()).value);
    controller.abort();
    return { response, chunk };
  };
  const first = await open("/api/incognito/abc/events");
  assert.equal(first.response.status, 200);
  assert.match(first.response.headers.get("content-type") ?? "", /text\/event-stream/);
  assert.match(first.chunk, /id: 7\nevent: engine/);
  await open("/api/incognito/abc/events?after=5");
  await open("/api/incognito/abc/events", { "Last-Event-ID": "9" });
  assert.deepEqual(f.calls.after, [0, 5, 9]);
});
