import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { Json, Message } from './domain.js';
import { ToolError, logError } from './errors.js';
import { requestTimings } from './request-timing.js';
import type { SandboxOpenHook } from './sandbox-session.js';
import { shellQuote } from './sandbox-tools.js';
import { FILES_COPY_IN_BYTES, FILES_DIR, FILES_RECORD, MISSING_NAME, type FilesDeps, type FilesManifest, type FilesMount, filesMounts, manifestKey, mountPath, mountScope } from './sandbox-workspace.js';
import type { SandboxSession } from './sandbox.js';

const DIR_SECONDS = 30;
const MISSING_HEADER = 'These saved files were not copied in (100 MB limit). Use share_file action load with the path to copy one in.';

/** A stored file of one mount. size is the size the store reports; it decides the copy-in cap. */
interface Item { mount: FilesMount; path: string; size: number; updatedAt: number }

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** The owner that storage.read expects: the author for ~/files/me, the server for ~/files/server. */
function ownerOf(message: Message, mount: FilesMount): string { return mount === 'me' ? message.author : message.server; }

async function makeDirs(session: SandboxSession, dirs: string[]): Promise<void> {
  const unique = [...new Set(dirs)];
  if (unique.length === 0) return;
  const made = await requestTimings.wait('sandbox files directory', () => session.run(`mkdir -p ${unique.map(shellQuote).join(' ')}`, DIR_SECONDS * 1000));
  if (made.exitCode !== 0) throw new Error(`mkdir failed: ${made.stderr.trim() || made.exitCode}`);
}

/**
 * Copies the stored files of the message's mounts into the sandbox. Newest first, until FILES_COPY_IN_BYTES:
 * once one file does not fit, it and every older file are skipped and listed in MISSING.txt.
 * A file whose read fails is skipped too. Any other failure is logged and leaves no manifest, so the next call copies again. It never throws.
 */
async function copyFilesIn(deps: FilesDeps, message: Message, session: SandboxSession, home: string): Promise<void> {
  const mounts = filesMounts(message);
  if (mounts.length === 0) return;
  const context = { stage: 'sandbox files copy', server: message.server, channel: message.channel, messageId: message.id };
  try {
    const root = deps.profile?.home ?? home;
    const record = await deps.store.record(message.server, FILES_RECORD, message.channel);
    if ((record?.value as FilesManifest | undefined)?.sandboxId === session.id) return;
    const isAdmin = await deps.isAdmin(message);
    const listed: Item[] = [];
    for (const mount of mounts) {
      for (const file of await deps.storage.list(message.server, message.author, 'mine', '', undefined, mountScope(mount), isAdmin)) listed.push({ mount, path: file.path, size: file.size, updatedAt: file.updatedAt });
    }
    listed.sort((a, b) => b.updatedAt - a.updatedAt);
    const copy: Item[] = [], skipped: Item[] = [];
    let total = 0, full = false;
    for (const item of listed) {
      if (!full && total + item.size <= FILES_COPY_IN_BYTES) { total += item.size; copy.push(item); }
      else { full = true; skipped.push(item); }
    }
    await makeDirs(session, [...mounts.map(mount => posix.join(root, FILES_DIR, mount)), ...copy.map(item => posix.dirname(mountPath(root, item.mount, item.path)))]);
    const entries: FilesManifest['entries'] = {};
    for (const item of copy) {
      let bytes: Uint8Array;
      try { bytes = (await deps.storage.read(message.server, message.author, ownerOf(message, item.mount), item.path, mountScope(item.mount), isAdmin)).bytes; }
      catch (error) {
        logError('sandbox_file_copy_failed', error, { ...context, fileId: manifestKey(item.mount, item.path) }, true);
        skipped.push(item);
        continue;
      }
      await requestTimings.wait('sandbox file write', () => session.write(mountPath(root, item.mount, item.path), bytes));
      entries[manifestKey(item.mount, item.path)] = { sha256: sha256(bytes), size: bytes.length };
    }
    if (skipped.length > 0) {
      const lines = skipped.map(item => `~/${FILES_DIR}/${item.mount}/${item.path} (${item.size} bytes)`);
      await requestTimings.wait('sandbox file write', () => session.write(`${root}/${FILES_DIR}/${MISSING_NAME}`, [MISSING_HEADER, ...lines].join('\n') + '\n'));
    }
    const manifest: FilesManifest = { sandboxId: session.id, home: root, mounts, entries, skipped: skipped.map(item => manifestKey(item.mount, item.path)) };
    if (!await deps.store.putRecord(message.server, FILES_RECORD, message.channel, manifest as unknown as Json, record?.revision ?? 0)) throw new Error('Sandbox files record changed.');
  } catch (error) {
    logError('sandbox_files_copy_failed', error, context, true);
  }
}

/**
 * The hook that onSandboxOpen runs for a store that has file storage. Runs for one sandbox at a time, so parallel sandbox calls cannot copy twice.
 * The copy happens once per sandbox: a later call with the same sandbox returns at once.
 */
export function filesCopyInHook(deps: FilesDeps): SandboxOpenHook {
  const queue = new Map<string, Promise<void>>();
  return async (message, session, home) => {
    const run = (queue.get(session.id) ?? Promise.resolve()).then(() => copyFilesIn(deps, message, session, home));
    queue.set(session.id, run);
    await run;
    if (queue.get(session.id) === run) queue.delete(session.id);
  };
}

/**
 * Copies one stored file into ~/files/<mount>/<path> of the sandbox and records it in the manifest of this sandbox:
 * its sha256 becomes the entry, and it leaves skipped. Returns the absolute sandbox path. Throws a ToolError when the file is not there.
 */
export async function loadStoredFile(deps: FilesDeps, message: Message, session: SandboxSession, home: string, mount: FilesMount, path: string): Promise<string> {
  if (!filesMounts(message).includes(mount)) throw new ToolError(`This chat does not mount ~/${FILES_DIR}/${mount}.`);
  const root = deps.profile?.home ?? home;
  const isAdmin = await deps.isAdmin(message);
  const { bytes } = await deps.storage.read(message.server, message.author, ownerOf(message, mount), path, mountScope(mount), isAdmin);
  const target = mountPath(root, mount, path);
  await makeDirs(session, [posix.dirname(target)]);
  await requestTimings.wait('sandbox file write', () => session.write(target, bytes));
  const record = await deps.store.record(message.server, FILES_RECORD, message.channel);
  const manifest = record?.value as FilesManifest | undefined;
  if (manifest?.sandboxId !== session.id) return target;
  const key = manifestKey(mount, path);
  const updated: FilesManifest = { ...manifest, entries: { ...manifest.entries, [key]: { sha256: sha256(bytes), size: bytes.length } }, skipped: manifest.skipped.filter(item => item !== key) };
  if (!await deps.store.putRecord(message.server, FILES_RECORD, message.channel, updated as unknown as Json, record!.revision)) throw new ToolError('Saved files changed while loading. Try again.');
  if (updated.skipped.length === 0) await requestTimings.wait('sandbox file write', () => session.run(`rm -f ${shellQuote(`${root}/${FILES_DIR}/${MISSING_NAME}`)}`, DIR_SECONDS * 1000));
  return target;
}
