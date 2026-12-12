import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQLiteStore } from "../src/adapters/sqlite.js";
import { ChannelAccess } from "../src/channel-access.js";
import { IncognitoChats } from "../src/clients/web/incognito-chats.js";
import { loadConfig } from "../src/config.js";
import { engineEvents } from "../src/engine/event-log.js";
import type { Directory } from "../src/engine/api.js";
import type { LLM } from "../src/ports.js";
import { createUsageMeter } from "../src/usage-meter.js";

const ALICE = "1514413259522838529";

/** Every row of every table of a SQLite file, as text. */
function dump(path: string): Map<string, string> {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const out = new Map<string, string>();
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]) {
      try { out.set(name, JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all(), (_key, value) => typeof value === "bigint" ? String(value) : value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : value)); }
      catch { /* a virtual table without its module */ }
    }
    return out;
  } finally { db.close(); }
}

test("a private chat leaves its text nowhere outside memory", async () => {
  const marker = `PRIVATE-${randomBytes(8).toString("hex")}`;
  const work = mkdtempSync(join(tmpdir(), "slopbot-incognito-privacy-"));
  const cwd = process.cwd();
  process.chdir(work);   // so a stray LocalDiskStorage would write under `work`
  const dbPath = join(work, "main.sqlite");
  const main = new SQLiteStore(dbPath);
  engineEvents.attach(main);
  const captured: string[] = [];
  const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug, out: process.stdout.write, err: process.stderr.write };
  const grab = (...args: unknown[]) => { captured.push(args.map(String).join(" ")); };
  for (const key of ["log", "info", "warn", "error", "debug"] as const) console[key] = grab;
  process.stdout.write = ((chunk: unknown) => { captured.push(String(chunk)); return true; }) as never;
  process.stderr.write = ((chunk: unknown) => { captured.push(String(chunk)); return true; }) as never;
  let calls = 0;
  // Echoes the prompt back; the first call fails with an error that quotes it.
  const llm: LLM = { async *stream(prompt) {
    const seen = JSON.stringify(prompt);
    if (++calls === 1) throw new Error(`provider rejected: ${seen}`);
    yield { kind: "text" as const, payload: { text: `echo ${seen}` } };
    yield { kind: "usage" as const, payload: { prompt_tokens: 50, completion_tokens: 10 } };
  } };
  const config = loadConfig({ DISCORD_BOT_TOKEN: "test-only", LLM_MODE: "mock" });
  const chats = new IncognitoChats({
    config, llm, usage: createUsageMeter(config, main), access: new ChannelAccess({ facts: async () => undefined }), team: { canEdit: async () => false } as never,
    directory: { isMember: async () => false, canManage: async () => false } as unknown as Directory, engine: { add() { /* not needed */ } }, botUser: "bot",
  });
  // The run starts in the background, so wait for the model call first, then for the workers.
  const settle = async (until: () => boolean) => {
    for (let i = 0; i < 2000 && !until(); i++) await new Promise(resolve => setImmediate(resolve));
    await (chats as unknown as { personal: { workspace: { worker: { idle(): Promise<void> } } } }).personal.workspace.worker.idle();
  };
  try {
    const { id } = await chats.create(ALICE);
    await chats.send(ALICE, id, { text: `first ${marker}` });   // the run throws
    await settle(() => calls >= 1);
    await chats.send(ALICE, id, { text: `second ${marker}` });  // the run answers
    await settle(() => calls >= 2);
    assert.ok(calls >= 2, "both runs reached the model");
    await chats.end(ALICE, id);
    await settle(() => true);
  } finally {
    await chats.close();
    for (const key of ["log", "info", "warn", "error", "debug"] as const) console[key] = saved[key];
    process.stdout.write = saved.out; process.stderr.write = saved.err;
    process.chdir(cwd);
  }
  const tables = dump(dbPath);
  assert.ok(tables.size > 5, "the main store was read");
  assert.deepEqual([...tables].filter(([, rows]) => rows.includes(marker)).map(([name]) => name), [], "no table of the main store holds the text");
  assert.deepEqual(captured.filter(line => line.includes(marker)), [], "no output holds the text");
  assert.deepEqual(readdirSync(work).filter(name => !name.startsWith("main.sqlite")), [], "no file was written");
  main.close();
});
