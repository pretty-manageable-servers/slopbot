import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SQLiteStore } from '../src/adapters/sqlite.js';
import type { Attachment, Message } from '../src/domain.js';
import { attachmentsHook, syncAttachments, type AttachmentDeps } from '../src/sandbox-attachments.js';
import { FakeSandbox, text } from './sandbox-workspace-fakes.js';

const home = '/home/user';
const message = (id: string, attachments: Attachment[] = []): Message => ({ id, server: 's', channel: 'c1', author: 'u1', text: 'hi', surface: 'discord', attachments });
/** The bytes of an attachment are its name, so a test can tell which file was written. */
const bytes = async (_message: Message, attachment: Attachment) => new TextEncoder().encode(attachment.name);
const written = (sandbox: FakeSandbox) => [...sandbox.files.keys()].filter(path => path.startsWith(`${home}/attachments/`)).sort();

function setup(recent: Message[] = [], overrides: Partial<AttachmentDeps> = {}) {
  const store = new SQLiteStore();
  const deps: AttachmentDeps = { store, messages: { recentChannelMessages: async () => recent }, bytes, ...overrides };
  return { store, deps };
}

test('images and files are written under attachments/<message-id>/<name>; previews are skipped', async () => {
  const { store, deps } = setup();
  const sandbox = new FakeSandbox();
  const current = message('m1', [
    { name: 'photo.png', url: 'https://cdn.test/1', contentType: 'image/png' },
    { name: 'notes.txt', url: 'https://cdn.test/2', contentType: 'text/plain' },
    { name: 'page.html', url: 'https://cdn.test/3', preview: true },
  ]);
  const result = await syncAttachments(deps, current, sandbox, home);
  assert.deepEqual(result, { files: [`${home}/attachments/m1/photo.png`, `${home}/attachments/m1/notes.txt`], failed: [] });
  assert.deepEqual(written(sandbox), [`${home}/attachments/m1/notes.txt`, `${home}/attachments/m1/photo.png`]);
  assert.equal(text(sandbox.files.get(`${home}/attachments/m1/notes.txt`)), 'notes.txt');
  store.close();
});

test('only the newest 50 attachments of the channel are written', async () => {
  const recent = Array.from({ length: 55 }, (_, index) => message(`m${index}`, [{ name: `f${index}.txt`, url: `https://cdn.test/${index}` }]));
  const { store, deps } = setup(recent);
  const sandbox = new FakeSandbox();
  await syncAttachments(deps, recent[54]!, sandbox, home);
  const files = written(sandbox);
  assert.equal(files.length, 50);
  assert.ok(!files.includes(`${home}/attachments/m4/f4.txt`));
  assert.ok(files.includes(`${home}/attachments/m5/f5.txt`));
  assert.ok(files.includes(`${home}/attachments/m54/f54.txt`));
  store.close();
});

test('a second call writes nothing new; a new sandbox session writes all of them again', async () => {
  const recent = [message('m1', [{ name: 'a.txt', url: 'https://cdn.test/a' }]), message('m2', [{ name: 'b.txt', url: 'https://cdn.test/b' }])];
  const { store, deps } = setup(recent);
  const first = new FakeSandbox('sandbox-1');
  await syncAttachments(deps, recent[1]!, first, home);
  assert.equal(written(first).length, 2);

  const again = new FakeSandbox('sandbox-1');
  const second = await syncAttachments(deps, recent[1]!, again, home);
  assert.deepEqual(written(again), []);
  assert.deepEqual(second.files, [`${home}/attachments/m2/b.txt`]);

  const fresh = new FakeSandbox('sandbox-2');
  await syncAttachments(deps, recent[1]!, fresh, home);
  assert.deepEqual(written(fresh), [`${home}/attachments/m1/a.txt`, `${home}/attachments/m2/b.txt`]);
  store.close();
});

test('a failing download of the current message is reported; the other files are still written', async () => {
  const current = message('m1', [{ name: 'bad.txt', url: 'https://cdn.test/bad' }, { name: 'good.txt', url: 'https://cdn.test/good' }]);
  const { store, deps } = setup([], {
    bytes: async (_message, attachment) => {
      if (attachment.name === 'bad.txt') throw new Error('download   refused');
      return bytes(_message, attachment);
    },
  });
  const sandbox = new FakeSandbox();
  const result = await syncAttachments(deps, current, sandbox, home);
  assert.deepEqual(result.failed, ['bad.txt: download refused']);
  assert.deepEqual(result.files, [`${home}/attachments/m1/good.txt`]);
  assert.deepEqual(written(sandbox), [`${home}/attachments/m1/good.txt`]);
  store.close();
});

test('duplicate names in one message get a -1 suffix', async () => {
  const { store, deps } = setup();
  const sandbox = new FakeSandbox();
  const current = message('m1', [{ name: 'a.txt', url: 'https://cdn.test/1' }, { name: 'a.txt', url: 'https://cdn.test/2' }]);
  const result = await syncAttachments(deps, current, sandbox, home);
  assert.deepEqual(result.files, [`${home}/attachments/m1/a.txt`, `${home}/attachments/m1/a-1.txt`]);
  store.close();
});

test('the hook syncs once for each session and message', async () => {
  const recent: Message[] = [message('m1', [{ name: 'a.txt', url: 'https://cdn.test/a' }])];
  const { store, deps } = setup(recent);
  const sandbox = new FakeSandbox();
  const hook = attachmentsHook(deps);
  await hook(recent[0]!, sandbox, home);
  assert.deepEqual(written(sandbox), [`${home}/attachments/m1/a.txt`]);

  // A new attachment is only copied when a sync runs. The same message does not run a sync again.
  recent.push(message('m0', [{ name: 'early.txt', url: 'https://cdn.test/e' }]));
  await hook(recent[0]!, sandbox, home);
  assert.ok(!written(sandbox).includes(`${home}/attachments/m0/early.txt`));

  await hook(message('m2', [{ name: 'b.txt', url: 'https://cdn.test/b' }]), sandbox, home);
  assert.ok(written(sandbox).includes(`${home}/attachments/m0/early.txt`));
  store.close();
});
