import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachmentBytes } from '../src/attachment-bytes.js';
import type { Attachment, Message } from '../src/domain.js';
import { chatImageKey } from '../src/web-chat-images.js';
import { MemoryObjects } from './sandbox-workspace-fakes.js';

const id = `${'a'.repeat(32)}.png`;

test('web chat images come from storage, Discord images get a fresh link, other files use the fetcher', async () => {
  const objects = new MemoryObjects(), fetched: string[] = [];
  await objects.put(chatImageKey('s', 'chat1', id), new Uint8Array([1, 2]));
  const bytes = attachmentBytes({
    storage: objects,
    images: { link: async () => 'https://cdn.test/fresh.png' },
    files: { fetch: async (attachment: Attachment) => { fetched.push(attachment.url); return new Uint8Array([9]); } },
  });
  const web: Message = { id: 'm1', server: 's', channel: 'web:chat1', author: 'u', text: '' };
  assert.deepEqual([...await bytes(web, { name: 'a.png', url: `web-image:${id}` })], [1, 2]);
  const discord: Message = { id: 'm2', server: 's', channel: 'c1', author: 'u', text: '' };
  await bytes(discord, { name: 'b.png', url: 'https://cdn.test/old.png', contentType: 'image/png' });
  await bytes(discord, { name: 'c.pdf', url: 'https://cdn.test/c.pdf', contentType: 'application/pdf' });
  assert.deepEqual(fetched, ['https://cdn.test/fresh.png', 'https://cdn.test/c.pdf']);
  await assert.rejects(bytes(discord, { name: 'a.png', url: `web-image:${id}` }), /not found/);
});
