import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SQLiteStore } from '../src/adapters/sqlite.js';
import type { Message } from '../src/domain.js';
import { UserFileStorage } from '../src/object-storage.js';
import { sandboxSession } from '../src/sandbox-session.js';
import { saveSandboxFiles, saveSandboxPath } from '../src/sandbox-files-save.js';
import { FILES_RECORD, type FilesDeps } from '../src/sandbox-workspace.js';
import { ToolError } from '../src/tools.js';
import { FakeSandbox, fakeProvider, MemoryObjects, text } from './sandbox-workspace-fakes.js';

const home = '/home/user';
const message: Message = { id: 'm1', server: 's', channel: 'c1', author: 'u1', text: 'hi', surface: 'discord' };
const bytes = (value: string) => new TextEncoder().encode(value);

/** A store with a live sandbox for the channel, the sandbox files set and a manifest that lists both mounts. */
async function setup(files: Record<string, string>, entries: Record<string, { sha256: string; size: number }> = {}) {
  const store = new SQLiteStore(), objects = new MemoryObjects(), storage = new UserFileStorage(store, objects);
  const sandbox = new FakeSandbox(), provider = fakeProvider(sandbox);
  for (const [path, body] of Object.entries(files)) sandbox.files.set(path, bytes(body));
  await sandboxSession(store, provider, message, 'op');
  sandbox.onRun = command => command.includes('sha256sum') ? { stdout: sandbox.sha256Listing(`${home}/files`) } : {};
  await store.putRecord('s', FILES_RECORD, 'c1', { sandboxId: sandbox.id, home, mounts: ['me', 'server'], entries, skipped: [] }, 0);
  const deps: FilesDeps = { store, provider, storage, isAdmin: async () => false };
  return { store, objects, storage, sandbox, provider, deps };
}

test('saveSandboxFiles saves new and changed files, and skips unchanged ones', async () => {
  const { store, objects, storage, sandbox, deps } = await setup({ [`${home}/files/me/notes.md`]: 'first', [`${home}/files/server/shared.txt`]: 'team' });
  await saveSandboxFiles(deps, message);
  assert.equal(text((await storage.read('s', 'u1', 'u1', 'notes.md', 'user')).bytes), 'first');
  assert.equal(text((await storage.read('s', 'u1', 's', 'shared.txt', 'server')).bytes), 'team');

  objects.objects.clear();
  await saveSandboxFiles(deps, message);
  assert.equal(objects.objects.size, 0, 'an unchanged file is not saved again');

  sandbox.files.set(`${home}/files/me/notes.md`, bytes('second'));
  await saveSandboxFiles(deps, message);
  assert.equal(text((await storage.read('s', 'u1', 'u1', 'notes.md', 'user')).bytes), 'second');
  const manifest = (await store.record('s', FILES_RECORD, 'c1'))?.value as { entries: Record<string, unknown> };
  assert.ok(manifest.entries['me/notes.md'] && manifest.entries['server/shared.txt']);
  store.close();
});

test('a file removed from the sandbox stays in storage', async () => {
  const { storage, sandbox, deps, store } = await setup({ [`${home}/files/me/notes.md`]: 'keep me' });
  await saveSandboxFiles(deps, message);
  sandbox.files.delete(`${home}/files/me/notes.md`);
  await saveSandboxFiles(deps, message);
  assert.equal(text((await storage.read('s', 'u1', 'u1', 'notes.md', 'user')).bytes), 'keep me');
  store.close();
});

test('a server file owned by another creator is listed in NOT_SAVED.txt and the others are still saved', async () => {
  const { storage, sandbox, deps, store } = await setup({
    [`${home}/files/me/notes.md`]: 'mine',
    [`${home}/files/server/shared.txt`]: 'changed by u1',
  });
  await storage.saveFile({ server: 's', requester: 'u2', isAdmin: true, scope: 'server', path: 'shared.txt', bytes: bytes('from u2'), contentType: 'text/plain' });
  await saveSandboxFiles(deps, message);
  assert.equal(text((await storage.read('s', 'u1', 'u1', 'notes.md', 'user')).bytes), 'mine');
  assert.equal(text((await storage.read('s', 'u2', 's', 'shared.txt', 'server')).bytes), 'from u2');
  const notSaved = text(sandbox.files.get(`${home}/files/NOT_SAVED.txt`));
  assert.ok(notSaved?.includes('~/files/server/shared.txt'), notSaved);
  store.close();
});

test('without a live sandbox nothing is saved and no sandbox is created', async () => {
  const { store, objects, sandbox, provider, deps } = await setup({ [`${home}/files/me/notes.md`]: 'x' });
  const created = provider.created;
  await store.putRecord('s', 'sandbox', 'c1', { id: sandbox.id, expiresAt: 1, home }, (await store.record('s', 'sandbox', 'c1'))?.revision ?? 0);
  await saveSandboxFiles(deps, message);
  assert.equal(provider.created, created);
  assert.equal(objects.objects.size, 0);

  const bare = new SQLiteStore();
  const noRecord = { ...deps, store: bare };
  await saveSandboxFiles(noRecord, message);
  assert.equal(provider.created, created);
  bare.close();
  store.close();
});

test('saveSandboxPath saves one file of a mount and refuses a path outside ~/files', async () => {
  const { store, storage, sandbox, deps } = await setup({ [`${home}/files/me/report.csv`]: 'a,b' });
  assert.deepEqual(await saveSandboxPath(deps, message, '~/files/me/report.csv'), { mount: 'me', path: 'report.csv' });
  assert.equal(text((await storage.read('s', 'u1', 'u1', 'report.csv', 'user')).bytes), 'a,b');
  sandbox.files.set(`${home}/project/readme.md`, bytes('not mine'));
  await assert.rejects(saveSandboxPath(deps, message, '~/project/readme.md'), ToolError);
  store.close();
});
