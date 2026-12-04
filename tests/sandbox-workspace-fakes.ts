// Shared fakes for the sandbox workspace tests (plan: wiki/plans/slopbot-sandbox-workspace.md).
import { createHash } from 'node:crypto';
import type { ObjectStorageProvider } from '../src/object-storage.js';
import type { SandboxProvider, SandboxSession } from '../src/sandbox.js';

export const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(typeof bytes === 'string' ? Buffer.from(bytes) : bytes).digest('hex');
export const text = (bytes: Uint8Array | undefined) => bytes && new TextDecoder().decode(bytes);

/** Object storage in memory. */
export class MemoryObjects implements ObjectStorageProvider {
  readonly objects = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) { this.objects.set(key, bytes); }
  async get(key: string) { const bytes = this.objects.get(key); if (!bytes) throw new Error(`missing ${key}`); return bytes; }
  async delete(key: string) { this.objects.delete(key); }
  async link(key: string) { return `https://storage.test/${key}`; }
}

/**
 * A sandbox with an in-memory file system. run() records each command and answers with `onRun` (default: exit 0, no output).
 * The fake does not run shell commands: a test that needs output from find, sha256sum or similar sets onRun.
 */
export class FakeSandbox implements SandboxSession {
  readonly files = new Map<string, Uint8Array>();
  readonly commands: string[] = [];
  onRun: (command: string) => { stdout?: string; stderr?: string; exitCode?: number } = () => ({});
  constructor(readonly id = 'sandbox-1') {}
  async run(command: string) {
    this.commands.push(command);
    const out = this.onRun(command);
    return { stdout: out.stdout ?? '', stderr: out.stderr ?? '', exitCode: out.exitCode ?? 0 };
  }
  async write(path: string, data: string | Uint8Array) { this.files.set(path, typeof data === 'string' ? new TextEncoder().encode(data) : data); }
  async read(path: string) { const bytes = this.files.get(path); if (!bytes) throw new Error(`missing ${path}`); return new TextDecoder().decode(bytes); }
  async readBytes(path: string, maxBytes?: number) {
    const bytes = this.files.get(path);
    if (!bytes) throw new Error(`missing ${path}`);
    if (maxBytes !== undefined && bytes.length > maxBytes) throw new Error('too large');
    return bytes;
  }
  async renew() {}
  async close() {}
  /** `sha256  path` lines for the files under a directory, like `sha256sum` prints them. */
  sha256Listing(dir: string): string {
    return [...this.files].filter(([path]) => path.startsWith(`${dir}/`)).map(([path, bytes]) => `${sha256(bytes)}  ${path}`).join('\n');
  }
}

/** A provider that hands out one sandbox. created counts create() calls. */
export function fakeProvider(sandbox: FakeSandbox): SandboxProvider & { created: number } {
  const provider = { defaultTemplate: 'base', created: 0,
    async create() { provider.created++; return sandbox; },
    async connect(id: string) { if (id !== sandbox.id) throw new Error('gone'); return sandbox; } };
  return provider;
}
