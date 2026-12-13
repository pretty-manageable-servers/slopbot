import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SQLiteStore } from '../src/adapters/sqlite.js';
import type { Message } from '../src/domain.js';
import { ToolError } from '../src/errors.js';
import { UserFileStorage } from '../src/object-storage.js';
import { filesCopyInHook, loadStoredFile } from '../src/sandbox-files.js';
import { FILES_RECORD, type FilesDeps, type FilesManifest } from '../src/sandbox-workspace.js';
import { FakeSandbox, fakeProvider, MemoryObjects, sha256, text } from './sandbox-workspace-fakes.js';

const HOME = '/home/user';
const MiB = 1024 * 1024;
const message: Message = { id: 'm1', server: 's', channel: 'c1', author: 'u1', text: 'hi', surface: 'web' };

interface Stub { scope: 'user' | 'server'; path: string; size: number; updatedAt: number; body: string }

/** Storage that reports the sizes given (the cap reads them) and returns each body as bytes. */
function storageWith(files: Stub[]): UserFileStorage {
  const stub = {
    async list(_server: string, _requester: string, _view: string, _prefix: string, _owner: unknown, scope: 'user' | 'server') {
      return files.filter(file => file.scope === scope).map(file => ({ owner: 'u1', path: file.path, key: file.path, size: file.size, contentType: 'text/plain', public: scope === 'server', updatedAt: file.updatedAt }));
    },
    async read(_server: string, _requester: string, _owner: string, path: string, scope: 'user' | 'server') {
      const file = files.find(item => item.scope === scope && item.path === path);
      if (!file) throw new ToolError('Stored file not found or not shared with you.');
      return { bytes: new TextEncoder().encode(file.body) };
    },
  };
  return stub as unknown as UserFileStorage;
}

function depsWith(store: SQLiteStore, storage: UserFileStorage): FilesDeps {
  return { store, provider: fakeProvider(new FakeSandbox()), storage, isAdmin: async () => false };
}

test('copies the newest files under the cap and lists the rest in MISSING.txt', async () => {
  const store = new SQLiteStore(), sandbox = new FakeSandbox();
  const storage = storageWith([
    { scope: 'user', path: 'old.txt', size: 1, updatedAt: 1, body: 'old' },
    { scope: 'user', path: 'mid.bin', size: 60 * MiB, updatedAt: 2, body: 'mid' },
    { scope: 'user', path: 'new.bin', size: 60 * MiB, updatedAt: 3, body: 'new' },
  ]);
  await filesCopyInHook(depsWith(store, storage))(message, sandbox, HOME);
  assert.equal(text(sandbox.files.get(`${HOME}/files/me/new.bin`)), 'new');
  assert.equal(sandbox.files.has(`${HOME}/files/me/mid.bin`), false);
  assert.equal(sandbox.files.has(`${HOME}/files/me/old.txt`), false);
  const missing = text(sandbox.files.get(`${HOME}/files/MISSING.txt`)) ?? '';
  assert.match(missing, /~\/files\/me\/mid\.bin \(62914560 bytes\)/);
  assert.match(missing, /~\/files\/me\/old\.txt \(1 bytes\)/);
  store.close();
});

test('copies the saved files of the mounts each surface gets; incognito copies nothing', async () => {
  const store = new SQLiteStore(), objects = new MemoryObjects(), files = new UserFileStorage(store, objects);
  await files.saveFile({ server: 's', requester: 'u1', isAdmin: false, scope: 'user', path: 'notes.md', bytes: new TextEncoder().encode('mine'), contentType: 'text/markdown' });
  await files.saveFile({ server: 's', requester: 'u1', isAdmin: false, scope: 'server', path: 'shared.txt', bytes: new TextEncoder().encode('shared'), contentType: 'text/plain' });
  const hook = filesCopyInHook(depsWith(store, files));

  const discord = new FakeSandbox('sandbox-discord');
  await hook({ ...message, surface: 'discord' }, discord, HOME);
  assert.equal(text(discord.files.get(`${HOME}/files/server/shared.txt`)), 'shared');
  assert.equal(discord.files.has(`${HOME}/files/me/notes.md`), false);

  const web = new FakeSandbox('sandbox-web');
  await hook(message, web, HOME);
  assert.equal(text(web.files.get(`${HOME}/files/me/notes.md`)), 'mine');
  assert.equal(web.files.has(`${HOME}/files/server/shared.txt`), false);

  const incognito = new FakeSandbox('sandbox-incognito');
  await hook({ ...message, surface: 'web-incognito' }, incognito, HOME);
  assert.equal(incognito.files.size, 0);
  assert.equal(incognito.commands.length, 0);
  store.close();
});

test('a second open of the same sandbox copies nothing; a new sandbox copies again', async () => {
  const store = new SQLiteStore(), sandbox = new FakeSandbox('sandbox-1');
  const hook = filesCopyInHook(depsWith(store, storageWith([{ scope: 'user', path: 'notes.md', size: 5, updatedAt: 1, body: 'hello' }])));
  await hook(message, sandbox, HOME);
  const commands = sandbox.commands.length, written = sandbox.files.size;
  await hook(message, sandbox, HOME);
  assert.equal(sandbox.commands.length, commands);
  assert.equal(sandbox.files.size, written);

  const next = new FakeSandbox('sandbox-2');
  await hook(message, next, HOME);
  assert.equal(text(next.files.get(`${HOME}/files/me/notes.md`)), 'hello');
  store.close();
});

test('loadStoredFile copies a skipped file in, records its hash and clears it from skipped', async () => {
  const store = new SQLiteStore(), sandbox = new FakeSandbox();
  const deps = depsWith(store, storageWith([
    { scope: 'user', path: 'mid.bin', size: 60 * MiB, updatedAt: 2, body: 'mid' },
    { scope: 'user', path: 'new.bin', size: 60 * MiB, updatedAt: 3, body: 'new' },
  ]));
  await filesCopyInHook(deps)(message, sandbox, HOME);

  const path = await loadStoredFile(deps, message, sandbox, HOME, 'me', 'mid.bin');
  assert.equal(path, `${HOME}/files/me/mid.bin`);
  assert.equal(text(sandbox.files.get(path)), 'mid');
  const manifest = (await store.record('s', FILES_RECORD, 'c1'))?.value as unknown as FilesManifest;
  assert.deepEqual(manifest.skipped, []);
  assert.deepEqual(manifest.entries['me/mid.bin'], { sha256: sha256('mid'), size: 3 });

  await assert.rejects(loadStoredFile(deps, message, sandbox, HOME, 'me', 'absent.txt'), ToolError);
  store.close();
});
