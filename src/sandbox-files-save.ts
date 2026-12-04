import { createHash } from 'node:crypto';
import type { Message } from './domain.js';
import { logError } from './errors.js';
import { MAX_STORED_FILE_BYTES } from './object-storage.js';
import type { RecordStore } from './records.js';
import { existingSandboxSession, resolveSandboxPath } from './sandbox-session.js';
import { shellQuote } from './sandbox-tools.js';
import type { SandboxSession } from './sandbox.js';
import { ToolError } from './tools.js';
import { FILES_DIR, FILES_RECORD, NOT_SAVED_NAME, contentTypeFor, manifestKey, mountScope, parseMountPath, type FilesDeps, type FilesManifest, type FilesMount } from './sandbox-workspace.js';

/** Run-end save of ~/files/me and ~/files/server: new or changed files go back to object storage. Deletes never propagate. */
const LIST_TIMEOUT_MS = 60 * 1000;
const hashLine = /^([0-9a-f]{64}) {2}(.+)$/;

type Entries = FilesManifest['entries'];

const sha256Hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
/** The path the model sees for an absolute sandbox path under home. */
const displayPath = (home: string, absolute: string) => `~/${absolute.slice(home.length + 1)}`;

/**
 * Saves the new or changed files of the mounts of this channel to object storage, then records their hashes in the manifest.
 * Files that could not be saved are listed in ~/files/NOT_SAVED.txt. Never throws: errors are logged.
 */
export async function saveSandboxFiles(deps: FilesDeps, message: Message): Promise<void> {
  try {
    const record = await deps.store.record(message.server, FILES_RECORD, message.channel);
    const manifest = record?.value as FilesManifest | undefined;
    if (!manifest?.mounts.length) return;
    const live = await existingSandboxSession(deps.store, deps.provider, message);
    if (!live || live.session.id !== manifest.sandboxId) return;
    const { session } = live, home = manifest.home;
    const dirs = manifest.mounts.map(mount => shellQuote(`${home}/${FILES_DIR}/${mount}`)).join(' ');
    const listed = await session.run(`find ${dirs} -type f -size -${MAX_STORED_FILE_BYTES + 1}c -print0 2>/dev/null | xargs -0 -r sha256sum`, LIST_TIMEOUT_MS);
    const large = await session.run(`find ${dirs} -type f -size +${MAX_STORED_FILE_BYTES}c -print 2>/dev/null`, LIST_TIMEOUT_MS);
    const problems = large.stdout.split('\n').filter(Boolean).map(absolute => `${displayPath(home, absolute)}: larger than 10 MiB`);
    const candidates: { absolute: string; mount: FilesMount; path: string; key: string; sha256: string }[] = [];
    for (const line of listed.stdout.split('\n')) {
      if (!hashLine.test(line)) continue;
      const sha256 = line.slice(0, 64), absolute = line.slice(66);
      const parsed = parseMountPath(home, absolute);
      if (!parsed) { problems.push(`${displayPath(home, absolute)}: this name cannot be saved`); continue; }
      const key = manifestKey(parsed.mount, parsed.path);
      if (manifest.entries[key]?.sha256 === sha256) continue;
      candidates.push({ absolute, mount: parsed.mount, path: parsed.path, key, sha256 });
    }
    const changed: Entries = {};
    if (candidates.length) {
      const isAdmin = await deps.isAdmin(message);
      for (const file of candidates) {
        try {
          const bytes = await session.readBytes(file.absolute, MAX_STORED_FILE_BYTES);
          await deps.storage.saveFile({ server: message.server, requester: message.author, isAdmin, scope: mountScope(file.mount), path: file.path, bytes, contentType: contentTypeFor(file.path), overwrite: true });
          changed[file.key] = { sha256: sha256Hex(bytes), size: bytes.length };
        } catch (error) {
          problems.push(`${displayPath(home, file.absolute)}: ${reason(error)}`);
        }
      }
    }
    await writeNotSaved(session, home, problems);
    if (Object.keys(changed).length) await recordEntries(deps.store, message, manifest.sandboxId, changed);
  } catch (error) {
    logError('sandbox_files_save_failed', error, { server: message.server, channel: message.channel, messageId: message.id }, true);
  }
}

/** Saves one file the model asked to share from the sandbox. Returns its mount and storage path. Throws ToolError. */
export async function saveSandboxPath(deps: FilesDeps, message: Message, path: string): Promise<{ mount: FilesMount; path: string }> {
  const live = await existingSandboxSession(deps.store, deps.provider, message);
  if (!live) throw new ToolError('No sandbox is open. Write the file first.');
  const absolute = resolveSandboxPath(path, live.home);
  const parsed = parseMountPath(live.home, absolute);
  if (!parsed) throw new ToolError('Use a path under ~/files/me or ~/files/server.');
  const manifest = (await deps.store.record(message.server, FILES_RECORD, message.channel))?.value as FilesManifest | undefined;
  if (!manifest || manifest.sandboxId !== live.session.id || !manifest.mounts.includes(parsed.mount)) throw new ToolError('That folder is not available in this chat.');
  let bytes: Uint8Array;
  try { bytes = await live.session.readBytes(absolute, MAX_STORED_FILE_BYTES); }
  catch { throw new ToolError(`Could not read ${path}. Check that it exists and is at most 10 MiB.`); }
  const isAdmin = await deps.isAdmin(message);
  try {
    await deps.storage.saveFile({ server: message.server, requester: message.author, isAdmin, scope: mountScope(parsed.mount), path: parsed.path, bytes, contentType: contentTypeFor(parsed.path), overwrite: true });
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError(`Could not save ${path}. Try again.`, 'failed');
  }
  await recordEntries(deps.store, message, live.session.id, { [manifestKey(parsed.mount, parsed.path)]: { sha256: sha256Hex(bytes), size: bytes.length } });
  return parsed;
}

/** Writes ~/files/NOT_SAVED.txt for the problems, or removes an old one when there are none. */
async function writeNotSaved(session: SandboxSession, home: string, problems: string[]): Promise<void> {
  const notSaved = `${home}/${FILES_DIR}/${NOT_SAVED_NAME}`;
  if (problems.length) await session.write(notSaved, ['These files were not saved:', ...problems].join('\n') + '\n');
  else await session.run(`rm -f ${shellQuote(notSaved)}`, LIST_TIMEOUT_MS);
}

/** Merges the hashes of saved files into the manifest. A revision conflict reads the record again and merges once more. Skips a manifest of another sandbox. */
async function recordEntries(store: RecordStore, message: Message, sandboxId: string, entries: Entries): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const record = await store.record(message.server, FILES_RECORD, message.channel);
    const manifest = record?.value as FilesManifest | undefined;
    if (!record || !manifest || manifest.sandboxId !== sandboxId) return;
    const value = { ...manifest, entries: { ...manifest.entries, ...entries } };
    if (await store.putRecord(message.server, FILES_RECORD, message.channel, value, record.revision)) return;
  }
  throw new Error('Sandbox files manifest kept changing.');
}
