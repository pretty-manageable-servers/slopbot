import { logError } from './errors.js';
import type { Attachment, Message } from './domain.js';
import type { RecordStore } from './records.js';
import { requestTimings } from './request-timing.js';
import type { SandboxProfile } from './sandbox-profile.js';
import type { SandboxOpenHook } from './sandbox-session.js';
import { uniqueNames, uploadName } from './sandbox-uploads.js';
import type { SandboxSession } from './sandbox.js';
import { ATTACHMENTS_DIR, ATTACHMENTS_LIMIT, ATTACHMENTS_RECORD, type AttachmentBytes, type AttachmentsManifest } from './sandbox-workspace.js';

export interface AttachmentDeps {
  store: RecordStore;
  /** The probed profile. Its home wins over the home of the sandbox. */
  profile?: SandboxProfile;
  messages: { recentChannelMessages?(server: string, channel: string, limit: number): Promise<readonly Message[]> };
  /** Downloads the bytes of one attachment of a message. Images too. */
  bytes: AttachmentBytes;
}

/** Recent messages read to find the newest attachments of the channel. */
const RECENT_MESSAGES = 500;
const MKDIR_SECONDS = 30;
/** The hook forgets its done keys when there are more than this many. */
const DONE_LIMIT = 1000;

/** One attachment of the window: where it comes from and where it goes in the sandbox. */
interface Item { source: Message; attachment: Attachment; name: string; dir: string; key: string; path: string }

function reason(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/\s+/g, ' ').slice(0, 200);
}

/** The newest ATTACHMENTS_LIMIT non-preview attachments of the channel, newest message first. */
async function attachmentWindow(deps: AttachmentDeps, message: Message, home: string): Promise<Item[]> {
  const recent = await deps.messages.recentChannelMessages?.(message.server, message.channel, RECENT_MESSAGES) ?? [];
  const messages = recent.some(item => item.id === message.id) ? recent : [...recent, message];
  const items: Item[] = [];
  for (const source of [...messages].reverse()) {
    const attachments = (source.attachments ?? []).filter(item => !item.preview);
    const dir = uploadName(source.id);
    const names = uniqueNames(attachments.map(item => uploadName(item.name)));
    for (let index = 0; index < attachments.length && items.length < ATTACHMENTS_LIMIT; index++) {
      const name = names[index]!;
      items.push({ source, attachment: attachments[index]!, name, dir, key: `${dir}/${name}`, path: `${home}/${ATTACHMENTS_DIR}/${dir}/${name}` });
    }
  }
  return items;
}

/**
 * Copies the newest attachments of the channel to <home>/attachments/<message-id>/<name>. The current message is reported in files and failed.
 * The manifest of the channel lists the copies of the sandbox, so a second call writes only the new ones. A new sandbox gets all of them.
 * A failure is logged and reported as a failed name; it never throws.
 */
export async function syncAttachments(deps: AttachmentDeps, message: Message, session: SandboxSession, home: string): Promise<{ files: string[]; failed: string[] }> {
  const files: string[] = [], failed: string[] = [];
  const context = { stage: 'sandbox attachments sync', server: message.server, channel: message.channel, messageId: message.id };
  try {
    const sandboxHome = deps.profile?.home ?? home;
    const window = await attachmentWindow(deps, message, sandboxHome);
    const record = await deps.store.record(message.server, ATTACHMENTS_RECORD, message.channel);
    const manifest = record?.value as AttachmentsManifest | undefined;
    const before = new Set(manifest?.sandboxId === session.id ? manifest.written : []);
    // The keys of the window that are in the sandbox now, written before or written now.
    const present = new Set<string>(), pending: Item[] = [];
    for (const item of window) {
      if (before.has(item.key)) present.add(item.key);
      else pending.push(item);
    }
    if (pending.length) {
      const dirs = [...new Set(pending.map(item => `'${sandboxHome}/${ATTACHMENTS_DIR}/${item.dir}'`))];
      const failure = await requestTimings.wait('sandbox attachments directory', () => session.run(`mkdir -p ${dirs.join(' ')}`, MKDIR_SECONDS * 1000))
        .then(made => made.exitCode === 0 ? undefined : { error: new Error(`mkdir failed: ${made.stderr.trim() || made.exitCode}`) }, error => ({ error }));
      for (const item of pending) {
        try {
          if (failure) throw failure.error;
          const bytes = await requestTimings.wait('attachment download', () => deps.bytes(item.source, item.attachment));
          await requestTimings.wait('sandbox attachment write', () => session.write(item.path, bytes));
          present.add(item.key);
        } catch (error) {
          logError('sandbox_attachments_failed', error, { ...context, messageId: item.source.id }, true);
          if (item.source.id === message.id) failed.push(`${item.name}: ${reason(error)}`);
        }
      }
    }
    for (const item of window) if (item.source.id === message.id && present.has(item.key)) files.push(item.path);
    await deps.store.putRecord(message.server, ATTACHMENTS_RECORD, message.channel, { sandboxId: session.id, written: [...present] }, record?.revision ?? 0);
  } catch (error) {
    logError('sandbox_attachments_failed', error, context, true);
  }
  return { files, failed };
}

/**
 * The hook that onSandboxOpen runs for a store that has attachments. Runs syncAttachments once for each session and message,
 * and one at a time for each session, like projectSandboxOpenHook.
 */
export function attachmentsHook(deps: AttachmentDeps): SandboxOpenHook {
  const queue = new Map<string, Promise<void>>();
  const done = new Set<string>();
  return async (message, session, home) => {
    const key = `${session.id}:${message.id}`;
    const run = (queue.get(session.id) ?? Promise.resolve()).then(async () => {
      if (done.has(key)) return;
      await syncAttachments(deps, message, session, home);
      if (done.size > DONE_LIMIT) done.clear();
      done.add(key);
    });
    queue.set(session.id, run);
    await run;
    if (queue.get(session.id) === run) queue.delete(session.id);
  };
}
