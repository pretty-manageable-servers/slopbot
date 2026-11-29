import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { EventEmitter } from 'node:events';
import { ChannelType, Collection, type Client } from 'discord.js';
import { VoiceConnectionStatus, type joinVoiceChannel } from '@discordjs/voice';
import OpusScript from 'opusscript';
import { PmAudio, pcmWav, speechPcm } from '../src/adapters/audio.js';
import { DiscordVoice, type VoicePoster } from '../src/clients/discord/discord-voice.js';
import { UsageMeter } from '../src/usage-meter.js';
import { UserLimiter } from '../src/user-limiter.js';
import type { ToolDefinition, ToolRegistry, ToolContext } from '../src/tools.js';
import { loadConfig } from '../src/config.js';
import { DEFAULT_VOICE_INSTRUCTIONS, VOICE_TURN_TIMEOUT_MS, spokenText } from '../src/voice-rules.js';

function thunderWav(): Buffer {
  const wav = pcmWav(Buffer.from([1, 0, 254, 255]));
  wav.writeUInt16LE(1, 22); wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28); wav.writeUInt16LE(2, 32);
  return wav;
}

test('Discord PCM produces valid WAV and Thunder WAV converts into 48 kHz stereo', () => {
  const wav = pcmWav(Buffer.alloc(192000));
  assert.equal(wav.readUInt32LE(40), 192000);
  assert.equal(wav.readUInt32LE(24), 48000);
  assert.equal(wav.readUInt16LE(22), 2);
  const pcm = speechPcm(thunderWav());
  assert.deepEqual([...new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2)], [1, 1, 1, 1, -2, -2, -2, -2]);
  assert.throws(() => speechPcm(wav), /Expected mono 16-bit PCM/);
  assert.throws(() => speechPcm(thunderWav().subarray(0, 45)), /Truncated/);
  assert.throws(() => speechPcm(Buffer.from('not audio')), /not WAV/);
});

test('Opus codec decodes real encoded voice frames without a native addon', () => {
  const codec = new OpusScript(48000, 2, OpusScript.Application.VOIP);
  try { assert.equal(codec.decode(codec.encode(Buffer.alloc(3840), 960)).length, 3840); }
  finally { codec.delete(); }
});

test('audio propagates provider errors and invalid transcription responses', async () => {
  const signal = new AbortController().signal;
  const audio = new PmAudio('https://example.com', 'test', 'alloy', async () => Response.json({ error: { message: 'Model access denied' } }, { status: 403 }));
  await assert.rejects(audio.transcribe(Buffer.alloc(3840), signal), (error: Error) => {
    assert.equal(error.message, 'AI provider returned HTTP 403');
    assert.equal((error.cause as Error).message, 'Model access denied'); return true;
  });
  const invalid = new PmAudio('https://example.com', 'test', 'alloy', async () => Response.json({ text: 1 }));
  await assert.rejects(invalid.transcribe(Buffer.alloc(3840), signal), /no text/);
});

type PostInput = Parameters<VoicePoster['reply']>[0];

/** Waits for a condition by yielding to the event loop. It uses no timers, so mock timers can run. */
async function until(condition: () => boolean): Promise<void> {
  for (let index = 0; index < 1000; index++) {
    if (condition()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail('condition was not reached');
}

/** Lets pending async work finish, for checks that something did NOT happen. */
async function settle(): Promise<void> {
  for (let index = 0; index < 50; index++) await new Promise(resolve => setImmediate(resolve));
}

function meter(limit = 1_000_000) {
  let spent = 0;
  const limiter = { check: async () => spent < limit ? { allowed: true as const } : { allowed: false as const, resetAt: 1 }, record: async (_user: string, cost: number) => { spent += cost; }, overGrace: async () => spent >= limit } as unknown as UserLimiter;
  return { usage: new UsageMeter(limiter, () => ({}), { input: 0, output: 0, cached_input: 0 }), spent: () => spent };
}

/** Replaces the AI provider. Transcripts return `transcript`; speech returns a short WAV. */
function stubProvider(t: TestContext, transcript: string) {
  const calls = { transcriptions: 0, speeches: [] as string[] };
  const previous = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith('transcriptions')) { calls.transcriptions++; return Response.json({ text: transcript }); }
    calls.speeches.push((JSON.parse(String(init?.body)) as { input: string }).input);
    return new Response(new Uint8Array(thunderWav()));
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = previous; });
  return calls;
}

/** A joined voice session with fake Discord objects. One speaker, `user`, is in the channel. */
async function rig(t: TestContext, transcript = 'Hello') {
  const provider = stubProvider(t, transcript);
  const { usage, spent } = meter();
  const posts: PostInput[] = [];
  const poster: VoicePoster = { reply: async input => { posts.push(input); return { id: `web-${posts.length}`, messageId: `message-${posts.length}`, status: 'posted', via: 'bot' }; } };
  const notices: string[] = [];
  const channel = { id: 'channel', type: ChannelType.GuildVoice, members: new Collection([['user', { user: { bot: false } }]]), permissionsFor: () => ({ has: () => true }), isSendable: () => true, send: async (notice: { content: string }) => { notices.push(notice.content); } };
  const member = { user: { bot: false }, displayName: 'Human', voice: { channelId: channel.id, channel } };
  const guild = { id: 'guild', members: { fetch: async () => member, fetchMe: async () => ({}), cache: new Map([['user', member]]) }, channels: { cache: new Map([[channel.id, channel]]) } };
  const client = Object.assign(new EventEmitter(), { user: { id: 'bot' }, guilds: { fetch: async () => guild } }) as unknown as Client;
  // Eight 20 ms frames are 160 ms of speech, which passes the 100 ms minimum.
  const codec = new OpusScript(48000, 2, OpusScript.Application.VOIP);
  const packet = codec.encode(Buffer.alloc(3840), 960);
  codec.delete();
  const receiver = Object.assign(new EventEmitter(), { speaking: new EventEmitter(), subscribe: () => {
    const stream = Object.assign(new EventEmitter(), { destroy: () => {} });
    queueMicrotask(() => { for (let index = 0; index < 8; index++) stream.emit('data', packet); stream.emit('end'); });
    return stream;
  } });
  const connection = Object.assign(new EventEmitter(), { state: { status: VoiceConnectionStatus.Ready }, receiver, subscribe: () => {}, destroy: () => {} });
  const connect = (() => connection) as unknown as typeof joinVoiceChannel;
  const config = loadConfig({ DISCORD_BOT_TOKEN: 'test', LLM_API_KEY: 'test' });
  const voice = new DiscordVoice(client, 'guild', config, poster, usage, () => false, () => DEFAULT_VOICE_INSTRUCTIONS, async () => {}, connect);
  t.after(() => voice.stop());
  let tool!: ToolDefinition;
  voice.register({ register: (definition: ToolDefinition) => { tool = definition; } } as unknown as ToolRegistry);
  await tool.execute({ message: { author: 'user' }, isAdmin: false } as ToolContext, { action: 'join' });
  // The speaker starts talking. The real speaking event passes the user ID.
  const talk = () => connection.receiver.speaking.emit('start', 'user');
  return { voice, provider, posts, notices, spent, talk };
}

test('transcript is posted with kind voice', async t => {
  const r = await rig(t, 'Hello there');
  r.talk();
  await until(() => r.posts.length === 1);
  assert.deepEqual(r.posts[0], { user: 'user', server: 'guild', channel: 'channel', text: 'Hello there', kind: 'voice' });
});

test('speech ignored while turn is busy', async t => {
  const r = await rig(t);
  r.talk();
  await until(() => r.posts.length === 1);
  r.talk();
  await settle();
  assert.equal(r.posts.length, 1);
  assert.equal(r.provider.transcriptions, 1);
});

test('speak plays spokenText and ends the turn', async t => {
  const r = await rig(t);
  r.talk();
  await until(() => r.posts.length === 1);
  const reply = '  Hello back.  ';
  await r.voice.speak('channel', reply);
  assert.deepEqual(r.provider.speeches, [spokenText(reply)]);
  assert.equal(r.notices.some(notice => notice.includes('failed')), false);
  // The turn is over, so the next speech is accepted.
  r.talk();
  await until(() => r.posts.length === 2);
});

test('speak in other channel is ignored', async t => {
  const r = await rig(t);
  r.talk();
  await until(() => r.posts.length === 1);
  await r.voice.speak('elsewhere', 'Hi');
  assert.deepEqual(r.provider.speeches, []);
  // The turn is still pending, so new speech stays ignored.
  r.talk();
  await settle();
  assert.equal(r.provider.transcriptions, 1);
});

test('turn ends after timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const r = await rig(t);
  r.talk();
  await until(() => r.posts.length === 1);
  r.talk();
  await settle();
  assert.equal(r.provider.transcriptions, 1);
  t.mock.timers.tick(VOICE_TURN_TIMEOUT_MS);
  r.talk();
  await until(() => r.posts.length === 2);
});

test('empty transcript posts nothing', async t => {
  const r = await rig(t, '');
  r.talk();
  await until(() => r.provider.transcriptions === 1);
  await settle();
  assert.equal(r.posts.length, 0);
  // The empty turn ended, so the next speech is accepted.
  r.talk();
  await until(() => r.provider.transcriptions === 2);
});

test('voice join requires the requester to be in a voice channel; stop removes its listener', async () => {
  const client = Object.assign(new EventEmitter(), { guilds: { fetch: async () => ({ members: { fetch: async () => ({ voice: {} }) } }) } }) as unknown as Client;
  const config = loadConfig({ DISCORD_BOT_TOKEN: 'test', LLM_API_KEY: 'test' });
  const poster: VoicePoster = { reply: async () => { throw new Error('No post expected'); } };
  const voice = new DiscordVoice(client, 'guild', config, poster, meter().usage, () => false, () => DEFAULT_VOICE_INSTRUCTIONS, async () => {});
  let tool!: ToolDefinition;
  voice.register({ register: (definition: ToolDefinition) => { tool = definition; } } as unknown as ToolRegistry);
  const context = { message: { author: 'user' }, isAdmin: false } as ToolContext;
  await assert.rejects(tool.execute(context, { action: 'join' }), /Join a server voice channel first/);
  assert.equal(await tool.execute(context, { action: 'status' }), `No active voice session.\nVoice style: ${DEFAULT_VOICE_INSTRUCTIONS}`);
  voice.stop(); assert.equal(client.listenerCount('voiceStateUpdate'), 0);
});

function monoWav(rate: number, samples: number[]): Buffer {
  const wav = pcmWav(Buffer.from(new Int16Array(samples).buffer));
  wav.writeUInt16LE(1, 22); wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32);
  return wav;
}
const int16s = (pcm: Buffer) => [...new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.length))];

function sseResponse(chunks: Buffer[]): Response {
  const body = chunks.map(chunk => `data: ${JSON.stringify({ type: 'speech.audio.delta', audio: chunk.toString('base64') })}\n\n`).join('') + 'data: {"type":"speech.audio.done"}\n\ndata: [DONE]\n\n';
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

test('speechPcm resamples 44.1 kHz mono to 48 kHz stereo and keeps 24 kHz a bit-identical 4x copy', () => {
  const samples = Array.from({ length: 4410 }, (_, index) => Math.round(Math.sin(index / 20) * 20000));
  const out = int16s(speechPcm(monoWav(44100, samples)));
  assert.ok(Math.abs(out.length - 4410 * 48000 / 44100 * 2) <= 4);
  for (let index = 0; index < out.length; index += 2) assert.equal(out[index], out[index + 1]);
  assert.ok(Math.abs(out[0]!) < 400);
  assert.ok(Math.abs(out[2000]! - samples[Math.floor(1000 * 44100 / 48000)]!) < 800);
  assert.deepEqual(int16s(speechPcm(monoWav(24000, [5, -7]))), [5, 5, 5, 5, -7, -7, -7, -7]);
  assert.throws(() => speechPcm(monoWav(7999, [1, 2])), /Expected mono 16-bit PCM/);
});

test('speakStream resamples across odd chunk boundaries exactly like one-shot resampling', async () => {
  const samples = Array.from({ length: 3000 }, (_, index) => Math.round(Math.sin(index / 13) * 15000));
  const pcm = Buffer.from(new Int16Array(samples).buffer);
  const cuts = [0, 1, 7, 1001, 1002, 3333, pcm.length];
  const chunks = cuts.slice(1).map((end, index) => pcm.subarray(cuts[index], end));
  const audio = new PmAudio('https://example.com', 'test', 'alloy', async () => sseResponse(chunks), 'squall', 44100);
  const got: Buffer[] = [];
  for await (const part of audio.speakStream('hello', new AbortController().signal)) got.push(part);
  assert.deepEqual(int16s(Buffer.concat(got)), int16s(speechPcm(monoWav(44100, samples))));
  const slow = new PmAudio('https://example.com', 'test', 'alloy', async () => sseResponse([pcm.subarray(0, 6)]));
  const quad: Buffer[] = [];
  for await (const part of slow.speakStream('hello', new AbortController().signal)) quad.push(part);
  assert.deepEqual(int16s(Buffer.concat(quad)), samples.slice(0, 3).flatMap(s => Array(4).fill(s)));
});

test('VOICE_SAMPLE_RATE defaults to 24000 and rejects out-of-range values', () => {
  const env = { DISCORD_BOT_TOKEN: 'test', LLM_API_KEY: 'test' };
  assert.equal(loadConfig(env).voice?.sampleRate, 24000);
  assert.equal(loadConfig({ ...env, VOICE_SAMPLE_RATE: '44100' }).voice?.sampleRate, 44100);
  assert.throws(() => loadConfig({ ...env, VOICE_SAMPLE_RATE: '100' }), /VOICE_SAMPLE_RATE/);
});

test('lowpassHz attenuates 15 kHz by 60 dB, passes 1 kHz, and chunked output equals one-shot', async () => {
  const sine = (hz: number) => Array.from({ length: 4410 }, (_, index) => Math.round(Math.sin(2 * Math.PI * hz * index / 44100) * 10000));
  const peak = (pcm: Buffer) => Math.max(...int16s(pcm).slice(400, -400).map(Math.abs));
  assert.ok(20 * Math.log10(peak(speechPcm(monoWav(44100, sine(15000)), 12000)) / 10000) < -60);
  assert.ok(Math.abs(20 * Math.log10(peak(speechPcm(monoWav(44100, sine(1000)), 12000)) / 10000)) < 0.5);
  // Unfiltered 44.1 -> 48 kHz: the 1 kHz tone's aliases above 3 kHz stay 60 dB down (Hann-windowed DFT).
  const clean = int16s(speechPcm(monoWav(44100, sine(1000)))).filter((_, index) => index % 2 === 0).slice(500, 4000);
  const energy = (hz: number) => { let re = 0, im = 0; clean.forEach((v, n) => { const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * n / clean.length); re += w * v * Math.cos(2 * Math.PI * hz * n / 48000); im += w * v * Math.sin(2 * Math.PI * hz * n / 48000); }); return Math.hypot(re, im); };
  for (let hz = 3000; hz <= 23000; hz += 1000) assert.ok(20 * Math.log10(energy(hz) / energy(1000)) < -60, `${hz} Hz`);
  const samples = sine(5000).map((value, index) => value + (index % 7) * 300);
  const pcm = Buffer.from(new Int16Array(samples).buffer);
  const cuts = [0, 1, 7, 1001, 1002, 3333, pcm.length];
  const chunks = cuts.slice(1).map((end, index) => pcm.subarray(cuts[index], end));
  const audio = new PmAudio('https://example.com', 'test', 'alloy', async () => sseResponse(chunks), 'squall', 44100, 12000);
  const got: Buffer[] = [];
  for await (const part of audio.speakStream('hello', new AbortController().signal)) got.push(part);
  assert.deepEqual(int16s(Buffer.concat(got)), int16s(speechPcm(monoWav(44100, samples), 12000)));
  assert.equal(loadConfig({ DISCORD_BOT_TOKEN: 'test', LLM_API_KEY: 'test', VOICE_LOWPASS_HZ: '12000' }).voice?.lowpassHz, 12000);
  assert.throws(() => loadConfig({ DISCORD_BOT_TOKEN: 'test', LLM_API_KEY: 'test', VOICE_LOWPASS_HZ: '50' }), /VOICE_LOWPASS_HZ/);
});
