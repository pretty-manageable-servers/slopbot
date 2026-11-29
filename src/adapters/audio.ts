import { providerError } from '../errors.js';
import { speechText } from '../speech-text.js';

/** Discord receive audio is signed 16-bit PCM, 48 kHz stereo. */
export function pcmWav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF'); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(2, 22);
  header.writeUInt32LE(48000, 24); header.writeUInt32LE(192000, 28);
  header.writeUInt16LE(4, 32); header.writeUInt16LE(16, 34); header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Thunder returns mono 16-bit PCM WAV at the model's rate. Convert to Discord's raw playback format without ffmpeg. */
export function speechPcm(wav: Buffer, lowpassHz?: number): Buffer {
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Speech response is not WAV');
  let valid = false, rate = 0, data: Buffer | undefined;
  for (let offset = 12; offset + 8 <= wav.length;) {
    const size = wav.readUInt32LE(offset + 4), start = offset + 8;
    if (start + size > wav.length) throw new Error('Truncated speech WAV');
    const type = wav.toString('ascii', offset, offset + 4);
    if (type === 'fmt ') {
      rate = size >= 16 ? wav.readUInt32LE(start + 4) : 0;
      valid = size >= 16 && wav.readUInt16LE(start) === 1 && wav.readUInt16LE(start + 2) === 1 && rate >= 8000 && rate <= 192000 && wav.readUInt16LE(start + 14) === 16;
    }
    if (type === 'data') data = wav.subarray(start, start + size);
    offset = start + size + (size % 2);
  }
  if (!valid || !data || data.length % 2) throw new Error('Expected mono 16-bit PCM speech');
  return (resampler => Buffer.concat([resampler.push(data), resampler.flush()]))(new SpeechResampler(rate, lowpassHz));
}

const ZERO_CROSSINGS = 32, PHASES = 256, KAISER_BETA = 8.6;

function besselI0(x: number): number {
  let sum = 1, term = 1;
  for (let k = 1; k < 60; k++) { term *= (x / (2 * k)) ** 2; sum += term; }
  return sum;
}

/**
 * Mono s16le at `rate` to Discord's 48 kHz stereo s16le with one band-limited windowed-sinc (Kaiser) interpolator, so the
 * low-pass and the anti-alias are the same kernel. The cutoff is the lowest of `lowpassHz` and 0.45 of both rates; the kernel spans
 * 32 zero crossings per side. Output sample k sits at input position k * rate / 48000 (exact integer arithmetic), and the
 * input history carries across `push` calls, so chunked output equals one-shot output. 24 kHz without a low-pass is an exact 4x copy.
 * `flush` emits the tail that waits for future input; call it once at the end.
 */
export class SpeechResampler {
  private readonly exact: boolean;
  private readonly half: number = 0; // input samples on each side of the interpolation point
  private readonly table: Float64Array = new Float64Array(0); // PHASES + 1 rows of 2 * half taps
  private buf: number[] = []; // input samples from absolute index `start`
  private start = 0;
  private consumed = 0;
  private produced = 0;

  constructor(private readonly rate: number, lowpassHz?: number) {
    this.exact = rate === 24000 && !lowpassHz;
    if (this.exact) return;
    const cutoff = Math.min(lowpassHz ?? Infinity, 0.45 * rate, 0.45 * 48000) / rate;
    const radius = ZERO_CROSSINGS / (2 * cutoff), half = Math.ceil(radius), width = 2 * half;
    const table = new Float64Array((PHASES + 1) * width), norm = besselI0(KAISER_BETA);
    for (let phase = 0; phase <= PHASES; phase++) {
      let sum = 0;
      for (let tap = 0; tap < width; tap++) {
        const d = tap - (half - 1) - phase / PHASES, ratio = d / radius;
        const value = Math.abs(ratio) >= 1 ? 0 : (d === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * d) / (Math.PI * d)) * besselI0(KAISER_BETA * Math.sqrt(1 - ratio * ratio)) / norm;
        table[phase * width + tap] = value; sum += value;
      }
      for (let tap = 0; tap < width; tap++) table[phase * width + tap]! /= sum;
    }
    this.half = half; this.table = table;
    this.start = -half; this.buf = Array(half).fill(0);
  }

  /** `data` is s16le with an even length. */
  push(data: Buffer): Buffer {
    if (this.exact) return speechSamples(data);
    const count = data.length / 2, half = this.half, width = 2 * half;
    for (let i = 0; i < count; i++) this.buf.push(data.readInt16LE(i * 2));
    this.consumed += count;
    const out: number[] = [];
    for (;; this.produced++) {
      const scaled = this.produced * this.rate, index = Math.floor(scaled / 48000);
      if (index + half >= this.consumed) break;
      const position = (scaled % 48000) / 48000 * PHASES, phase = Math.floor(position), mix = position - phase;
      const row = phase * width, next = row + width, first = index - (half - 1) - this.start;
      let sum = 0;
      for (let tap = 0; tap < width; tap++) {
        const a = this.table[row + tap]!;
        sum += this.buf[first + tap]! * (a + (this.table[next + tap]! - a) * mix);
      }
      const sample = Math.max(-32768, Math.min(32767, Math.round(sum)));
      out.push(sample, sample);
    }
    const keep = Math.floor(this.produced * this.rate / 48000) - (half - 1);
    if (keep > this.start) { this.buf.splice(0, keep - this.start); this.start = keep; }
    const pcm = Buffer.alloc(out.length * 2);
    out.forEach((sample, i) => pcm.writeInt16LE(sample, i * 2));
    return pcm;
  }

  flush(): Buffer {
    return this.exact ? Buffer.alloc(0) : this.push(Buffer.alloc(this.half * 2));
  }
}

/** 24 kHz mono s16le samples to Discord's 48 kHz stereo s16le. Each sample is copied 4 times. `data` has an even length. */
function speechSamples(data: Buffer): Buffer {
  const pcm = Buffer.alloc(data.length * 4);
  for (let index = 0; index < data.length / 2; index++) {
    const sample = data.readInt16LE(index * 2);
    for (let copy = 0; copy < 4; copy++) pcm.writeInt16LE(sample, index * 8 + copy * 2);
  }
  return pcm;
}

/** One SSE line. `audio` is a delta's base64 PCM. `done` ends the stream. */
type SseEvent = { done: true } | { audio: Buffer } | undefined;

function sseEvent(line: string): SseEvent {
  if (!line.startsWith('data:')) return undefined;
  const payload = line.slice(5).trim();
  if (payload === '[DONE]') return { done: true };
  let event: { type?: unknown; audio?: unknown; error?: { message?: unknown } };
  try { event = JSON.parse(payload) as typeof event; } catch { throw new Error('Speech stream sent invalid JSON'); }
  if (event.type === 'error') throw new Error(typeof event.error?.message === 'string' ? event.error.message : 'Speech stream failed');
  if (event.type !== 'speech.audio.delta' || typeof event.audio !== 'string') return undefined;
  return { audio: Buffer.from(event.audio, 'base64') };
}

export class PmAudio {
  constructor(private readonly baseUrl: string, private readonly apiKey: string, private readonly voice: string, private readonly fetcher: typeof fetch = fetch, private readonly sttModel = 'squall', private readonly streamRate = 24000, private readonly lowpassHz?: number) {}

  private async request(path: string, body: BodyInit, json: boolean, signal: AbortSignal): Promise<Response> {
    const response = await this.fetcher(`${this.baseUrl.replace(/\/$/, '')}/audio/${path}`, {
      method: 'POST', headers: { Authorization: `Bearer ${this.apiKey}`, ...(json ? { 'Content-Type': 'application/json' } : {}) },
      body, signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
    });
    if (!response.ok) throw await providerError(response);
    return response;
  }

  async transcribe(pcm: Buffer, signal: AbortSignal): Promise<string> {
    return this.transcribeWav(pcmWav(pcm), signal);
  }

  /** Transcribes a WAV file as is. */
  async transcribeWav(wav: Uint8Array, signal: AbortSignal): Promise<string> {
    const form = new FormData();
    form.set('model', this.sttModel); form.set('response_format', 'json');
    form.set('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'voice.wav');
    const result = await (await this.request('transcriptions', form, false, signal)).json() as { text?: unknown };
    if (typeof result.text !== 'string') throw new Error('Transcription response has no text');
    return result.text.trim();
  }

  /** Thunder speech as the API's own WAV bytes (mono, at the model's rate). `instructions` describes the voice; without it the model picks a random speaker. */
  async speakWav(text: string, signal: AbortSignal, instructions?: string): Promise<Buffer> {
    const input = speechText(text);
    if (!input.length || input.length > 4096) throw new Error('Speech requires 1 to 4096 characters');
    const body = { model: 'thunder', input, voice: this.voice, response_format: 'wav', ...(instructions ? { instructions } : {}) };
    const response = await this.request('speech', JSON.stringify(body), true, signal);
    return Buffer.from(await response.arrayBuffer());
  }

  /** Thunder speech converted to Discord's playback format. */
  async speak(text: string, signal: AbortSignal, instructions?: string): Promise<Buffer> {
    return speechPcm(await this.speakWav(text, signal, instructions), this.lowpassHz);
  }

  /**
   * Thunder speech as Discord PCM, yielded as the gateway streams it (SSE). A reply that is not an event stream
   * is read as one WAV and yielded once. A sample split across two deltas waits for its second byte.
   */
  async *speakStream(text: string, signal: AbortSignal, instructions?: string): AsyncGenerator<Buffer> {
    const input = speechText(text);
    if (!input.length || input.length > 4096) throw new Error('Speech requires 1 to 4096 characters');
    const body = { model: 'thunder', input, voice: this.voice, stream: true, stream_format: 'sse', ...(instructions ? { instructions } : {}) };
    const response = await this.request('speech', JSON.stringify(body), true, signal);
    if (!(response.headers.get('content-type') ?? '').startsWith('text/event-stream')) {
      yield speechPcm(Buffer.from(await response.arrayBuffer()), this.lowpassHz);
      return;
    }
    if (!response.body) throw new Error('Speech stream has no body');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const resampler = new SpeechResampler(this.streamRate, this.lowpassHz);
    let streamText = '', odd = Buffer.alloc(0), finished = false;
    try {
      while (!finished) {
        const { done, value } = await reader.read();
        streamText += done ? decoder.decode() : decoder.decode(value, { stream: true });
        const lines = streamText.split('\n');
        streamText = lines.pop() ?? '';
        if (done) { lines.push(streamText); streamText = ''; }
        for (const line of lines) {
          const event = sseEvent(line.replace(/\r$/, ''));
          if (event && 'done' in event) { finished = true; break; }
          if (!event) continue;
          const bytes = Buffer.concat([odd, event.audio]);
          const usable = bytes.length - (bytes.length % 2);
          odd = Buffer.from(bytes.subarray(usable));
          if (usable > 0) { const pcm = resampler.push(bytes.subarray(0, usable)); if (pcm.length) yield pcm; }
        }
        if (done) break;
      }
      const tail = resampler.flush();
      if (tail.length) yield tail;
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }
}
