import { posix } from 'node:path';
import type { Attachment, Message } from './domain.js';
import { surfaceOf } from './engine/api.js';
import { storagePath, type UserFileStorage } from './object-storage.js';
import type { RecordStore } from './records.js';
import type { SandboxProfile } from './sandbox-profile.js';
import type { SandboxProvider } from './sandbox.js';

/**
 * The sandbox is the single file workspace of the model. Saved files, attachments and the project are plain paths:
 * ~/files/me, ~/files/server, ~/attachments/<message-id>/<name> and ~/project (read-only).
 * Plan: agent-wiki wiki/plans/slopbot-sandbox-workspace.md.
 */
export const FILES_DIR = 'files';
export const ATTACHMENTS_DIR = 'attachments';
/** ~/files/MISSING.txt: stored files that the copy-in cap skipped. */
export const MISSING_NAME = 'MISSING.txt';
/** ~/files/NOT_SAVED.txt: files that the run-end save could not store. */
export const NOT_SAVED_NAME = 'NOT_SAVED.txt';
/** Stored files are copied in, newest first, until this total. */
export const FILES_COPY_IN_BYTES = 100 * 1024 * 1024;
/** The newest attachments of the chat or channel that are copied in. */
export const ATTACHMENTS_LIMIT = 50;
/** Record kind; id = channel; value FilesManifest. */
export const FILES_RECORD = 'sandbox_files';
/** Record kind; id = channel; value AttachmentsManifest. */
export const ATTACHMENTS_RECORD = 'sandbox_attachments';

export type FilesMount = 'me' | 'server';
export const FILES_MOUNTS: readonly FilesMount[] = ['me', 'server'];

/** Private chats (personal web chats, Discord DMs) mount me. Shared Discord channels mount server. Incognito mounts nothing. */
export function filesMounts(message: Pick<Message, 'channel' | 'surface'>): FilesMount[] {
  const surface = surfaceOf(message);
  if (surface === 'web' || surface === 'discord-dm') return ['me'];
  if (surface === 'discord') return ['server'];
  return [];
}

export function mountScope(mount: FilesMount): 'user' | 'server' { return mount === 'me' ? 'user' : 'server'; }

/** <home>/files/<mount>/<path>. path is a storage path (see storagePath). */
export function mountPath(home: string, mount: FilesMount, path: string): string {
  return `${home}/${FILES_DIR}/${mount}/${path}`;
}

/** The mount and storage path of an absolute sandbox path, or undefined outside ~/files/me or ~/files/server or for a bad storage path. */
export function parseMountPath(home: string, absolute: string): { mount: FilesMount; path: string } | undefined {
  const normal = posix.normalize(absolute);
  for (const mount of FILES_MOUNTS) {
    const prefix = `${home}/${FILES_DIR}/${mount}/`;
    if (!normal.startsWith(prefix)) continue;
    const path = normal.slice(prefix.length);
    try { return { mount, path: storagePath(path) }; } catch { return undefined; }
  }
  return undefined;
}

/** The manifest key of a stored file: `${mount}/${path}`. */
export function manifestKey(mount: FilesMount, path: string): string { return `${mount}/${path}`; }

const TYPES: Record<string, string> = {
  txt: 'text/plain; charset=utf-8', md: 'text/markdown; charset=utf-8', csv: 'text/csv; charset=utf-8', tsv: 'text/tab-separated-values; charset=utf-8',
  json: 'application/json', html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8', ts: 'text/plain; charset=utf-8', py: 'text/x-python; charset=utf-8', xml: 'application/xml', yaml: 'application/yaml', yml: 'application/yaml',
  pdf: 'application/pdf', zip: 'application/zip', gz: 'application/gzip', tar: 'application/x-tar',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  mp3: 'audio/mpeg', wav: 'audio/wav', mp4: 'video/mp4', webm: 'video/webm',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
/** A MIME type by file extension. Default application/octet-stream. */
export function contentTypeFor(name: string): string {
  const dot = name.lastIndexOf('.');
  return (dot > 0 && TYPES[name.slice(dot + 1).toLowerCase()]) || 'application/octet-stream';
}

export interface FilesManifest {
  sandboxId: string;
  home: string;
  mounts: FilesMount[];
  /** key: manifestKey(mount, path). sha256 hex of the bytes the sandbox had after the copy-in or the last save. */
  entries: Record<string, { sha256: string; size: number }>;
  /** manifestKey values that the cap skipped. share_file load copies one in. */
  skipped: string[];
}

export interface AttachmentsManifest {
  sandboxId: string;
  /** `${messageId}/${name}` of each file written to ~/attachments. */
  written: string[];
}

/** The bytes of one attachment of a stored message. Images too. */
export type AttachmentBytes = (message: Message, attachment: Attachment) => Promise<Uint8Array>;

export interface FilesDeps {
  store: RecordStore;
  provider: SandboxProvider;
  storage: UserFileStorage;
  /** The probed profile. Its home wins over the home of the sandbox. */
  profile?: SandboxProfile;
  /** Whether the requester manages the server. Server files ask for it. */
  isAdmin(message: Message): Promise<boolean>;
}
