import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ChannelType, type Client, type Interaction } from 'discord.js';
import { DiscordServer } from '../src/clients/discord/discord.js';
import { SQLiteStore } from '../src/adapters/sqlite.js';
import { loadConfig } from '../src/config.js';
import { engineEvents } from '../src/engine/event-log.js';
import type { Incoming } from '../src/bot.js';

const guild = '1528063444874432734', channel = '1528064977913647236', other = '1528064977913647777', bot = '1514413259522838528', user = '1528063444874432999';

function fixture() {
  const sent: { content: string }[] = [], edits: string[] = [];
  const target = { type: ChannelType.GuildText, guildId: guild, isThread: () => false, isTextBased: () => true, isSendable: () => true,
    send: async (payload: { content: string }) => { sent.push(payload); return { async edit(content: string) { edits.push(content); }, async delete() {} }; } };
  const client = Object.assign(new EventEmitter(), { user: { id: bot }, channels: { fetch: async () => target }, guilds: { fetch: async () => ({}) } });
  const config = loadConfig({ DISCORD_BOT_TOKEN: 'test-only', DISCORD_GUILD_ID: guild, DISCORD_CHANNEL_IDS: channel, LLM_MODE: 'mock' });
  const store = new SQLiteStore();
  engineEvents.attach(store);
  const adapter = new DiscordServer(config, store, { async *stream() { /* none */ } }, client as unknown as Client, guild, undefined);
  const received: Incoming[] = [];
  adapter['bot'].receive = async message => { received.push(message); };
  return { adapter, store, sent, edits, received };
}

function pro(f: ReturnType<typeof fixture>, where = channel) {
  const replies: { content: string; flags?: unknown }[] = [];
  const interaction = {
    guildId: guild, channelId: where, id: '1528063444874439999', commandName: 'pro', createdTimestamp: 1,
    user: { id: user, username: 'ada', globalName: null },
    isButton: () => false, isStringSelectMenu: () => false, isChatInputCommand: () => true, isMessageContextMenuCommand: () => false,
    options: { getString: () => 'Plan the migration' },
    async reply(value: { content: string; flags?: unknown }) { replies.push(value); return { id: '1528063444874430001' }; },
    async followUp() { /* none */ },
  };
  f.adapter.interaction(interaction as unknown as Interaction);
  return replies;
}

const settle = async () => { await engineEvents.idle(); for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
const status = (phase: 'working' | 'drafting' | 'judging' | 'wrapping_up', round?: number) => ({ type: 'pro.status' as const, turn: 'app:t1', run: 'r1', phase, helpersRunning: 0, drafts: 3, ...(round ? { round } : {}) });

test('pro command runs a pro message', async t => {
  const f = fixture();
  t.after(() => { f.adapter['unlistenTools'](); f.store.close(); });
  const replies = pro(f); await settle();
  assert.equal(replies[0]!.content, '**Pro:** Plan the migration');
  assert.equal(f.received.length, 1);
  assert.equal(f.received[0]!.pro, true);
  assert.equal(f.received[0]!.author, user);
  assert.equal(f.received[0]!.text, 'Plan the migration');
  assert.equal(f.received[0]!.replyTo, '1528063444874430001');
  assert.equal(f.received[0]!.mentionsBot, true);
});

test('pro command checks usage limit', async t => {
  const f = fixture();
  t.after(() => { f.adapter['unlistenTools'](); f.store.close(); });
  Object.defineProperty(f.adapter, 'limiter', { value: { check: async () => ({ allowed: false, resetAt: Date.now() + 60_000 }) } });
  const replies = pro(f); await settle();
  assert.equal(replies.length, 1);
  assert.equal(replies[0]!.flags, 64);
  assert.equal(f.received.length, 0);
});

test('pro command respects channel access', async t => {
  const f = fixture();
  t.after(() => { f.adapter['unlistenTools'](); f.store.close(); });
  const replies = pro(f, other); await settle();
  assert.equal(replies[0]!.flags, 64);
  assert.equal(f.received.length, 0);
});

test('progress message posted on first pro status', async t => {
  const f = fixture();
  t.after(() => { f.adapter['unlistenTools'](); f.store.close(); });
  engineEvents.publish({ server: guild, channel }, status('working', 2));
  await settle();
  assert.deepEqual(f.sent.map(item => item.content), ['**Pro thinking** · round 2']);
});

test('progress edits are throttled to 3 seconds and keep the latest', async t => {
  const f = fixture();
  t.after(() => { f.adapter['unlistenTools'](); f.store.close(); });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  engineEvents.publish({ server: guild, channel }, status('working'));
  await settle();
  engineEvents.publish({ server: guild, channel }, status('drafting'));
  engineEvents.publish({ server: guild, channel }, status('judging'));
  await settle();
  assert.deepEqual(f.edits, []);
  t.mock.timers.tick(3000);
  await settle();
  assert.deepEqual(f.edits, ['**Pro thinking** · Judging']);
});

test('progress message ends as done', async t => {
  const f = fixture();
  t.after(() => { f.adapter['unlistenTools'](); f.store.close(); });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  engineEvents.publish({ server: guild, channel }, status('working'));
  engineEvents.publish({ server: guild, channel }, status('judging'));
  await settle();
  await f.adapter['proProgress'].finish(JSON.stringify([guild, channel, 'app:t1']));
  t.mock.timers.tick(5000);
  await settle();
  assert.deepEqual(f.edits, ['Pro · done']);
});
