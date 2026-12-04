import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SQLiteStore } from '../src/adapters/sqlite.js';
import type { Message } from '../src/domain.js';
import { UserFileStorage, type StoredFile } from '../src/object-storage.js';
import { mountScope, parseMountPath, type FilesMount } from '../src/sandbox-workspace.js';
import { shareFileTool, type ShareFileDeps } from '../src/share-file.js';
import { ToolError, discordOnlyMessage, type ToolArgs, type ToolContext, type ToolResult } from '../src/tools.js';
import { FakeSandbox, fakeProvider, MemoryObjects, text } from './sandbox-workspace-fakes.js';

const HOME = '/home/user';
const web: Message = { id: 'm1', server: 's', channel: 'c1', author: 'u1', text: 'hi', surface: 'web' };
const dm: Message = { ...web, surface: 'discord-dm' };
const discord: Message = { ...web, surface: 'discord' };

function contextFor(message: Message, args: ToolArgs): ToolContext {
  return { message, operationId: 'op', isAdmin: false, source: 'agent', toolName: 'share_file', arguments: args, resource: null, assertActive: async () => {} };
}

function setup() {
  const store = new SQLiteStore(), objects = new MemoryObjects(), storage = new UserFileStorage(store, objects);
  const sandbox = new FakeSandbox(), provider = fakeProvider(sandbox);
  const sent: { file: StoredFile; bytes: Uint8Array }[] = [], loads: { mount: FilesMount; path: string }[] = [];
  const deps: ShareFileDeps = {
    store, provider, storage, isAdmin: async () => false,
    async save(_deps, message, absolute) {
      const parsed = parseMountPath(HOME, absolute);
      assert.ok(parsed);
      const bytes = await sandbox.readBytes(absolute);
      await storage.saveFile({ server: message.server, requester: message.author, isAdmin: false, scope: mountScope(parsed.mount), path: parsed.path, bytes, contentType: 'text/plain', overwrite: true });
      return parsed;
    },
    async load(_deps, _message, _session, home, mount, path) { loads.push({ mount, path }); return `${home}/files/${mount}/${path}`; },
    async send(_context, file, bytes) { sent.push({ file, bytes }); },
  };
  const tool = shareFileTool(deps);
  const run = (message: Message, args: ToolArgs) => tool.execute(contextFor(message, args), args);
  return { store, storage, sandbox, sent, loads, run };
}

test('publish stores the file, returns a link, and others can read it until unpublish', async () => {
  const { storage, sandbox, run } = setup();
  await sandbox.write(`${HOME}/files/me/report.txt`, 'hello');
  const result = await run(web, { action: 'publish', path: '~/files/me/report.txt', seconds: 60 }) as ToolResult;
  assert.deepEqual(result.artifacts?.map(artifact => artifact.label), ['report.txt']);
  assert.match(result.artifacts![0]!.url, /^https:\/\/storage\.test\//);
  assert.equal((await storage.read('s', 'u2', 'u1', 'report.txt', 'user')).file.public, true);
  await run(web, { action: 'unpublish', path: '~/files/me/report.txt' });
  await assert.rejects(storage.read('s', 'u2', 'u1', 'report.txt', 'user'), ToolError);
});

test('send is refused outside Discord before saving, and DMs the file on discord-dm', async () => {
  const { storage, sandbox, sent, run } = setup();
  await sandbox.write(`${HOME}/files/me/report.txt`, 'hello');
  await assert.rejects(run(web, { action: 'send', path: '~/files/me/report.txt' }), error => error instanceof ToolError && error.message === discordOnlyMessage);
  await assert.rejects(storage.read('s', 'u1', 'u1', 'report.txt', 'user'), ToolError);
  await run(dm, { action: 'send', path: '~/files/me/report.txt' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.file.path, 'report.txt');
  assert.equal(text(sent[0]!.bytes), 'hello');
});

test('delete removes the stored file and runs rm -f on the sandbox path', async () => {
  const { storage, sandbox, run } = setup();
  await storage.saveFile({ server: 's', requester: 'u1', isAdmin: false, scope: 'user', path: 'report.txt', bytes: new TextEncoder().encode('hello'), contentType: 'text/plain' });
  await sandbox.write(`${HOME}/files/me/report.txt`, 'hello');
  assert.equal(await run(web, { action: 'delete', path: '~/files/me/report.txt' }), 'Deleted ~/files/me/report.txt.');
  await assert.rejects(storage.read('s', 'u1', 'u1', 'report.txt', 'user'), ToolError);
  assert.ok(sandbox.commands.includes(`rm -f '${HOME}/files/me/report.txt'`));
});

test('delete cleans a sandbox copy whose stored file is already gone, and refuses a file that exists nowhere', async () => {
  const { sandbox, run } = setup();
  await sandbox.write(`${HOME}/files/me/old.txt`, 'old');
  await run(web, { action: 'delete', path: '~/files/me/old.txt' });
  assert.ok(sandbox.commands.some(command => command.startsWith('rm -f')));
  sandbox.onRun = command => command.startsWith('test -e') ? { exitCode: 1 } : {};
  await assert.rejects(run(web, { action: 'delete', path: '~/files/me/old.txt' }), ToolError);
});

test('delete of a public server file made by another user is refused and leaves the sandbox copy', async () => {
  const { storage, sandbox, run } = setup();
  await storage.saveFile({ server: 's', requester: 'u2', isAdmin: false, scope: 'server', path: 'shared.txt', bytes: new TextEncoder().encode('hello'), contentType: 'text/plain' });
  await storage.share('s', 'u2', 'shared.txt', true, 'server', false);
  await sandbox.write(`${HOME}/files/server/shared.txt`, 'hello');
  await assert.rejects(run(discord, { action: 'delete', path: '~/files/server/shared.txt' }), error => error instanceof ToolError && /creator or a server admin/.test(error.message));
  assert.equal(sandbox.commands.some(command => command.startsWith('rm -f')), false);
});

test('load copies a stored file in through deps.load with its mount and path', async () => {
  const { loads, run } = setup();
  assert.equal(await run(discord, { action: 'load', path: '~/files/server/shared/a.txt' }), `Copied to ${HOME}/files/server/shared/a.txt.`);
  assert.deepEqual(loads, [{ mount: 'server', path: 'shared/a.txt' }]);
});

test('paths outside ~/files, MISSING.txt, and server files in a web chat are refused', async () => {
  const { run } = setup();
  for (const [message, path] of [[web, '~/notes.txt'], [web, '~/files/MISSING.txt'], [web, '~/files/server/a.txt']] as const) {
    await assert.rejects(run(message, { action: 'publish', path }), ToolError);
  }
});
