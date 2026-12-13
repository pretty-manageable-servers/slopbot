import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SQLiteStore } from '../src/adapters/sqlite.js';
import type { Message } from '../src/domain.js';
import { UserFileStorage } from '../src/object-storage.js';
import { existingSandboxSession, onSandboxOpen, sandboxSession } from '../src/sandbox-session.js';
import { contentTypeFor, filesMounts, mountPath, parseMountPath } from '../src/sandbox-workspace.js';
import { FakeSandbox, fakeProvider, MemoryObjects } from './sandbox-workspace-fakes.js';

const message: Message = { id: 'm1', server: 's', channel: 'c1', author: 'u1', text: 'hi', surface: 'discord' };

test('filesMounts: private chats get me, shared channels get server, incognito nothing', () => {
  assert.deepEqual(filesMounts({ channel: 'c1', surface: 'discord' }), ['server']);
  assert.deepEqual(filesMounts({ channel: 'c1', surface: 'discord-dm' }), ['me']);
  assert.deepEqual(filesMounts({ channel: 'c1', surface: 'web' }), ['me']);
  assert.deepEqual(filesMounts({ channel: 'c1', surface: 'web-incognito' }), []);
});

test('mountPath and parseMountPath are inverse; other paths are refused', () => {
  const home = '/home/user';
  assert.equal(mountPath(home, 'me', 'a/b.txt'), '/home/user/files/me/a/b.txt');
  assert.deepEqual(parseMountPath(home, '/home/user/files/server/x/../y.csv'), { mount: 'server', path: 'y.csv' });
  assert.equal(parseMountPath(home, '/home/user/files/MISSING.txt'), undefined);
  assert.equal(parseMountPath(home, '/home/user/files/me/../../etc'), undefined);
  assert.equal(parseMountPath(home, '/tmp/files/me/a'), undefined);
  assert.equal(contentTypeFor('Report.PDF'), 'application/pdf');
  assert.equal(contentTypeFor('blob'), 'application/octet-stream');
});

test('open hooks run in order on each open; existingSandboxSession never creates', async () => {
  const store = new SQLiteStore(), sandbox = new FakeSandbox(), provider = fakeProvider(sandbox), calls: string[] = [];
  assert.equal(await existingSandboxSession(store, provider, message), undefined);
  assert.equal(provider.created, 0);
  onSandboxOpen(store, async () => { calls.push('a'); });
  onSandboxOpen(store, async () => { calls.push('b'); });
  await sandboxSession(store, provider, message, 'op');
  assert.deepEqual(calls, ['a', 'b']);
  const found = await existingSandboxSession(store, provider, message);
  assert.equal(found?.session.id, sandbox.id);
  assert.equal(provider.created, 1);
  assert.deepEqual(calls, ['a', 'b']);
  store.close();
});

test('saveFile stores without a ToolContext and keeps the server permission rules', async () => {
  const store = new SQLiteStore(), objects = new MemoryObjects(), storage = new UserFileStorage(store, objects);
  const saved = await storage.saveFile({ server: 's', requester: 'u1', isAdmin: false, scope: 'user', path: 'notes.md', bytes: new TextEncoder().encode('hi'), contentType: 'text/markdown' });
  assert.equal(saved.owner, 'u1');
  assert.equal((await storage.read('s', 'u1', 'u1', 'notes.md', 'user')).bytes.length, 2);
  await storage.saveFile({ server: 's', requester: 'u1', isAdmin: false, scope: 'server', path: 'shared.txt', bytes: new Uint8Array([1]), contentType: 'text/plain' });
  await assert.rejects(storage.saveFile({ server: 's', requester: 'u2', isAdmin: false, scope: 'server', path: 'shared.txt', bytes: new Uint8Array([2]), contentType: 'text/plain', overwrite: true }), /creator or a server admin/);
  await storage.saveFile({ server: 's', requester: 'u2', isAdmin: true, scope: 'server', path: 'shared.txt', bytes: new Uint8Array([2]), contentType: 'text/plain', overwrite: true });
  store.close();
});

