import { randomBytes } from "node:crypto";
import type { ShareData } from "@slopbot/contracts";
import type { Json, Message } from "./domain.js";
import { webTranscriptsEnabled } from "./server-tools.js";
import { PRIVATE_CHANNEL_PREFIX, isPrivateChannel, privateChannel } from "./private-chat.js";
import { CHAT_IMAGE_ID, CHAT_IMAGE_MAX_BYTES, chatImageContentType, chatImageKey, imageAttachments } from "./web-chat-images.js";
import { fileAttachments } from "./web-chat-files.js";
import { withoutFileLabels } from "./run-events.js";
import type { ObjectStorageProvider } from "./object-storage.js";
import { PERSONAL_SERVER } from "./personal.js";
/** One share link. The body is a frozen snapshot, stored as JSON text. */
export interface ShareRow { id: string; server: string; channel: string; created_by: string; created_at: number; revoked_at: number | null; body: string }
export interface ShareListRow { id: string; channel: string; created_at: number; revoked_at: number | null }
export interface ShareMessageRange { from?: string | undefined; to?: string | undefined; limit: number }
export interface ShareMessageResult { messages: Message[]; more: boolean }

/** Store calls used by shares. SQLite and Postgres implement them in src/share-store.ts. */
export interface ShareStore {
  shareMessages(server: string, channel: string, range: ShareMessageRange): Promise<ShareMessageResult>;
  shareRequestEvents(server: string, requests: readonly string[]): Promise<readonly { request: string; kind: string; payload: Json }[]>;
  insertShare(row: ShareRow): Promise<void>;
  getShare(id: string): Promise<ShareRow | undefined>;
  /** Channel links only. Private chat links are never listed here. */
  listShares(server: string, limit: number): Promise<ShareListRow[]>;
  /** The links of one private chat, for its owner. */
  listChatShares(server: string, channel: string, limit: number): Promise<ShareListRow[]>;
  revokeShare(server: string, id: string, at: number): Promise<boolean>;
  /** Replaces the frozen copy of a link that is not revoked. False when no row changed. */
  updateShareBody(id: string, body: string): Promise<boolean>;
  /** Channel links only. Private chat links are never revoked here. */
  revokeAllShares(server: string, at: number): Promise<number>;
  /** Removes every link of a deleted private chat, with its frozen copies. */
  deleteChatShares(channel: string): Promise<number>;
}

/** A tool step of an answer. Visual tools (show_ui, show_widget) keep their input, so the share page can draw them. */
export interface ShareToolLine { name: string; status: string; input?: Json }
/** The tools whose input is the visual itself. Their input is copied into the share, with text scrubbed. */
const VISUAL_TOOLS: ReadonlySet<string> = new Set(["show_ui", "show_widget"]);
export interface ShareMessage {
  author: string; bot: boolean; at?: number; text: string; attachments: number;
  /** Web chat images in this frozen copy. Only these IDs are served on the share's image route. */
  images?: { imageId: string; name: string }[];
  /** Web chat files in this frozen copy: names and sizes only. Shares never serve file bytes. */
  files?: { name: string; size: number }[];
  tools: ShareToolLine[]; thinking?: string;
}
/** Chat shares do not show thinking or avatars. Owners share the answer text and tool labels. */
const CHAT_SHARE_OPTIONS = { show_avatars: false, show_thinking: false };
export interface ShareSnapshot {
  id: string; created_at: number;
  options: { show_avatars: boolean; show_thinking: boolean };
  messages: ShareMessage[];
}

/** The one rule for who may make, list and revoke share links. Add roles here later. */
export interface ShareRule {
  /** Manage Server in that Discord server. */
  manager(user: string, server: string): Promise<boolean>;
  /** Team admin panel check by Discord user ID. Optional until the team panel exists. */
  teamAdmin?(user: string): Promise<boolean>;
}
export async function canCreateShare(user: string, server: string, rule: ShareRule): Promise<boolean> {
  if (await rule.manager(user, server)) return true;
  return rule.teamAdmin ? await rule.teamAdmin(user) : false;
}

export class ShareError extends Error {
  constructor(readonly status: number, message: string) { super(message); this.name = "ShareError"; }
}

export const MAX_SHARE_MESSAGES = 200;
/** How long a private chat link remembers that its owner is (or is not) in the server. */
export const MEMBER_CACHE_MS = 60_000;
const snowflake = /^\d{17,20}$/;
const shareId = /^[A-Za-z0-9_-]{22}$/;
export const isShareId = (id: string): boolean => shareId.test(id);
// Short labels for known tools. Arguments and results never go in a snapshot.
const toolStatus = new Map<string, string>([
  ["web_search", "Searched the web"], ["read", "Read a file"], ["write", "Wrote a file"], ["edit", "Edited a file"], ["file_store", "Used file storage"], ["share_file", "Shared a file"],
  ["shell", "Ran a command"], ["sandbox_manage", "Managed the sandbox"], ["history_search", "Searched channel history"], ["history_read", "Read channel history"],
  ["memory", "Checked saved memories"], ["memory_remember", "Saved a memory"], ["memory_forget", "Forgot a memory"],
  ["reminder", "Used a reminder"], ["poll_create", "Created a poll"], ["ui_publish", "Published a view"],
  ["task_start", "Started a task"], ["task_status", "Checked task status"], ["task_retry", "Retried a task"], ["task_manage", "Managed a task"],
  ["usage", "Checked usage"], ["timing_inspect", "Checked timings"], ["timing_active", "Checked active timings"],
  ["profile", "Used a profile"], ["status", "Checked status"], ["bot_info", "Checked bot info"],
]);
export function toolLine(name: string, input?: Json): ShareToolLine {
  const short = name.slice(0, 80);
  return { name: short, status: toolStatus.get(name) ?? `Used tool ${short}`, ...(input !== undefined && VISUAL_TOOLS.has(name) ? { input: scrubJson(input) } : {}) };
}

/** scrubText on every string in a JSON value. */
function scrubJson(value: Json): Json {
  if (typeof value === "string") return scrubText(value);
  if (Array.isArray(value)) return value.map(scrubJson);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubJson(item)]));
  return value;
}

/** Removes IDs and emails from text. Mentions become plain labels. */
export function scrubText(text: string): string {
  return text
    .replace(/<@&\d{17,20}>/g, "@role")
    .replace(/<@!?\d{17,20}>/g, "@member")
    .replace(/<#\d{17,20}>/g, "#channel")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
    .replace(/\b\d{17,20}\b/g, "[id]");
}

/** The calls of a tool_call event. Arguments in JSON text are parsed; arguments that do not parse are dropped. */
function toolCalls(payload: Json): { name: string; input?: Json }[] {
  const calls: Json[] = Array.isArray(payload) ? payload : [payload];
  return calls.flatMap(call => {
    if (!call || typeof call !== "object" || Array.isArray(call) || typeof call.name !== "string") return [];
    let input: Json | undefined = call.arguments;
    if (typeof input === "string") { try { input = JSON.parse(input) as Json; } catch { input = undefined; } }
    return [{ name: call.name, ...(input !== undefined ? { input } : {}) }];
  });
}
function reasoningText(payload: Json): string {
  if (typeof payload === "string") return payload;
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    for (const key of ["reasoning_content", "reasoning", "text", "delta"]) {
      const value = payload[key];
      if (typeof value === "string") return value;
    }
  }
  return "";
}

function optionalId(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !snowflake.test(value)) throw new ShareError(400, `Invalid ${name}.`);
  return value;
}
function optionalFlag(value: unknown, name: string): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== "boolean") throw new ShareError(400, `${name} must be true or false.`);
  return value;
}

/**
 * The request message ID of each answer, or undefined. A web chat reply is saved with no replyTo, so its request is
 * the last human message before it.
 */
function requestIds(messages: readonly Message[]): (string | undefined)[] {
  let human: string | undefined;
  return messages.map(message => {
    if (!message.isBot) { human = message.id; return undefined; }
    return message.replyTo ?? (isPrivateChannel(message.channel) ? human : undefined);
  });
}

/** Builds the snapshot from stored messages. Only the message's own answer gets tool lines and thinking. */
export function buildMessages(messages: readonly Message[], events: readonly { request: string; kind: string; payload: Json }[], options: { show_thinking: boolean; show_tools?: boolean }): ShareMessage[] {
  const tools = new Map<string, { name: string; input?: Json }[]>(), thinking = new Map<string, string>();
  for (const event of events) {
    if (event.kind === "tool_call") tools.set(event.request, [...(tools.get(event.request) ?? []), ...toolCalls(event.payload)]);
    else if (event.kind === "reasoning") thinking.set(event.request, (thinking.get(event.request) ?? "") + reasoningText(event.payload));
  }
  const claimed = new Set<string>(), requests = requestIds(messages);
  return messages.map((message, index) => {
    const item: ShareMessage = {
      author: scrubText(message.authorName ?? (message.isBot ? "Slopbot" : "Member")),
      bot: message.isBot === true,
      ...(message.timestamp !== undefined ? { at: message.timestamp } : {}),
      text: scrubText(withoutFileLabels(message).text),
      attachments: message.attachments?.length ?? 0,
      ...(imageAttachments(message.attachments).length ? { images: imageAttachments(message.attachments).map(({ imageId, name }) => ({ imageId, name: scrubText(name) })) } : {}),
      ...(fileAttachments(message.attachments).length ? { files: fileAttachments(message.attachments).map(({ name, size }) => ({ name: scrubText(name), size })) } : {}),
      tools: [],
    };
    const request = requests[index];
    if (request && !claimed.has(request)) {
      claimed.add(request);
      if (options.show_tools ?? options.show_thinking) item.tools = (tools.get(request) ?? []).map(call => toolLine(call.name, call.input));
      if (options.show_thinking && thinking.get(request)) item.thinking = scrubText(thinking.get(request)!);
    }
    return item;
  });
}

/** The stored messages of a range, as snapshot messages. Tool lines and thinking come from the runs of the answers. */
async function snapshotOf(store: Pick<ShareStore, "shareMessages" | "shareRequestEvents">, server: string, channel: string, range: ShareMessageRange, options: { show_thinking: boolean; show_tools?: boolean }): Promise<{ messages: ShareMessage[]; more: boolean }> {
  const found = await store.shareMessages(server, channel, range);
  const requests = [...new Set(requestIds(found.messages).filter((id): id is string => id !== undefined))];
  const events = await store.shareRequestEvents(server, requests);
  return { messages: buildMessages(found.messages, events, options), more: found.more };
}

export interface ShareDeps {
  /** Is this user in the server? Throws when Discord cannot say. Private chat links need it; without it they are not served. */
  member?: (user: string, server: string) => Promise<boolean>;
  /** Can this user sign in (share a server with Slopbot)? Personal chat links need it for the owner; without it they are not served. */
  canSignIn?: (user: string) => Promise<boolean>;
  store: ShareStore & {
    setting(server: string, key: string): unknown;
    taskThreads(server: string): { thread: string; parent: string }[];
  };
  access: { check(server: string, channel: string, user: string): Promise<{ view: boolean }> };
  rule: ShareRule;
  now?: () => number;
  /** Private storage of chat images. Without it, share pages show no images. */
  images?: Pick<ObjectStorageProvider, "get">;
}

/** Operations for the console. Errors carry an HTTP status. */
export class ShareService {
  private readonly now: () => number;
  private readonly memberCache = new Map<string, { member: boolean; at: number }>();
  constructor(private readonly deps: ShareDeps) { this.now = deps.now ?? Date.now; }

  /**
   * Is the chat owner still in the home server (a personal chat: can the owner still sign in)? Cached for MEMBER_CACHE_MS so a busy link does not call Discord each time.
   * A Discord error is not cached and throws 503.
   */
  private async ownerIsMember(owner: string, server: string): Promise<boolean> {
    const inServer = this.deps.member;
    const check = server === PERSONAL_SERVER ? this.deps.canSignIn : inServer && ((user: string) => inServer(user, server));
    if (!check) return false;
    const key = `${server}:${owner}`, now = this.now();
    const hit = this.memberCache.get(key);
    if (hit && now - hit.at < MEMBER_CACHE_MS) return hit.member;
    let member: boolean;
    try {
      member = await check(owner);
    } catch {
      throw new ShareError(503, "Could not check the server right now. Try again.");
    }
    this.memberCache.set(key, { member, at: now });
    return member;
  }

  private async requireManager(user: string, server: string): Promise<void> {
    if (!(await canCreateShare(user, server, this.deps.rule))) throw new ShareError(403, "Only server managers can manage share links.");
  }

  async create(user: string, raw: unknown): Promise<{ id: string }> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ShareError(400, "Invalid share.");
    const input = raw as Record<string, unknown>;
    const server = optionalId(input.server, "server"), channel = optionalId(input.channel, "channel");
    if (!server || !channel) throw new ShareError(400, "Choose a server and a channel.");
    const from = optionalId(input.from, "message"), to = optionalId(input.to, "message");
    const options = { show_avatars: optionalFlag(input.show_avatars, "show_avatars"), show_thinking: optionalFlag(input.show_thinking, "show_thinking") };
    await this.requireManager(user, server);
    if (isPrivateChannel(channel)) throw new ShareError(403, "Private chats cannot be shared.");
    if (!(await this.deps.access.check(server, channel, user)).view) throw new ShareError(403, "You cannot view that channel.");
    const parent = this.deps.store.taskThreads(server).find(task => task.thread === channel)?.parent ?? channel;
    if (!webTranscriptsEnabled(this.deps.store, server, parent)) throw new ShareError(403, "Web transcripts are off for this channel.");
    const found = await snapshotOf(this.deps.store, server, channel, { from, to, limit: MAX_SHARE_MESSAGES }, options);
    if ((from || to) && found.more) throw new ShareError(400, `Choose ${MAX_SHARE_MESSAGES} messages or fewer.`);
    if (!found.messages.length) throw new ShareError(400, "No messages in that range.");
    const created_at = this.now();
    const snapshot = { created_at, options, messages: found.messages };
    const id = randomBytes(16).toString("base64url");
    await this.deps.store.insertShare({ id, server, channel, created_by: user, created_at, revoked_at: null, body: JSON.stringify(snapshot) });
    return { id };
  }

  /** Public. Returns undefined for an unknown or revoked link. */
  async snapshot(id: string): Promise<ShareSnapshot | undefined> {
    if (!isShareId(id)) return undefined;
    const row = await this.deps.store.getShare(id);
    if (!row || row.revoked_at !== null) return undefined;
    // A private chat link works only while its owner is still in the home server. Otherwise it is not found.
    if (isPrivateChannel(row.channel) && !(await this.ownerIsMember(row.created_by, row.server))) return undefined;
    return { id: row.id, ...JSON.parse(row.body) as Omit<ShareSnapshot, "id"> };
  }

  /** Public. One image of a live chat link, only when the frozen copy lists it. Same checks as the page; anything else is undefined. */
  async image(id: string, imageId: string): Promise<{ bytes: Uint8Array; contentType: string } | undefined> {
    const snapshot = await this.snapshot(id);
    if (!snapshot || !this.deps.images || !CHAT_IMAGE_ID.test(imageId)) return undefined;
    if (!snapshot.messages.some(message => message.images?.some(image => image.imageId === imageId))) return undefined;
    const row = await this.deps.store.getShare(id);
    if (!row || !isPrivateChannel(row.channel)) return undefined;
    const bytes = await this.deps.images.get(chatImageKey(row.server, row.channel.slice(PRIVATE_CHANNEL_PREFIX.length), imageId), CHAT_IMAGE_MAX_BYTES).catch(() => undefined);
    return bytes ? { bytes, contentType: chatImageContentType(imageId) } : undefined;
  }

  /** Public HTML page for a live link, or undefined. `template` is the built share page (console/share.html). */
  async page(id: string, template: string): Promise<string | undefined> {
    const snapshot = await this.snapshot(id);
    return snapshot ? renderSharePage(snapshot, template) : undefined;
  }

  async list(user: string, server: string): Promise<{ shares: { id: string; channel: string; created_at: number; revoked: boolean }[] }> {
    if (!snowflake.test(server)) throw new ShareError(400, "Invalid server.");
    await this.requireManager(user, server);
    const rows = await this.deps.store.listShares(server, 200);
    return { shares: rows.map(row => ({ id: row.id, channel: row.channel, created_at: row.created_at, revoked: row.revoked_at !== null })) };
  }

  async revoke(user: string, id: string): Promise<{ id: string; revoked: true }> {
    const row = isShareId(id) ? await this.deps.store.getShare(id) : undefined;
    // A private chat link is managed by its owner only (ChatShareService). Here it is simply not found.
    if (!row || isPrivateChannel(row.channel)) throw new ShareError(404, "Not found.");
    await this.requireManager(user, row.server);
    await this.deps.store.revokeShare(row.server, id, this.now());
    return { id, revoked: true };
  }

  async revokeAll(user: string, server: unknown): Promise<{ revoked: number }> {
    if (typeof server !== "string" || !snowflake.test(server)) throw new ShareError(400, "Invalid server.");
    await this.requireManager(user, server);
    return { revoked: await this.deps.store.revokeAllShares(server, this.now()) };
  }
}

function frozenAt(row: ShareRow | undefined, fallback: number): number {
  try {
    const at = (JSON.parse(row?.body ?? "") as { created_at?: unknown }).created_at;
    return typeof at === "number" && Number.isFinite(at) ? at : fallback;
  } catch { return fallback; }
}

/**
 * Share links of one private chat. The owner check is not here: WebChatService checks the owner and the
 * server membership first, then calls these. A chat link is a frozen copy, like a channel link.
 */
export class ChatShareService {
  private readonly now: () => number;
  constructor(private readonly store: Pick<ShareStore, "shareMessages" | "shareRequestEvents" | "insertShare" | "getShare" | "listChatShares" | "revokeShare" | "updateShareBody" | "deleteChatShares">, now?: () => number) {
    this.now = now ?? Date.now;
  }

  /** The newest messages of the chat, frozen as a share body at `created_at`. */
  private async freeze(chat: { id: string; server: string }, created_at: number): Promise<string> {
    const found = await snapshotOf(this.store, chat.server, privateChannel(chat.id), { limit: MAX_SHARE_MESSAGES }, { ...CHAT_SHARE_OPTIONS, show_tools: true });
    if (!found.messages.length) throw new ShareError(400, "Send a message before you share this chat.");
    return JSON.stringify({ created_at, options: CHAT_SHARE_OPTIONS, messages: found.messages });
  }

  /** Freezes the newest messages of the chat up to now, as a channel share does with no range. Later messages are not added. */
  async create(chat: { id: string; server: string }, user: string): Promise<{ id: string }> {
    const created_at = this.now();
    const body = await this.freeze(chat, created_at);
    const id = randomBytes(16).toString("base64url");
    await this.store.insertShare({ id, server: chat.server, channel: privateChannel(chat.id), created_by: user, created_at, revoked_at: null, body });
    return { id };
  }

  /** Freezes the chat again under the same link. Another chat's link, a revoked link or an unknown ID is 404. */
  async refresh(chat: { id: string; server: string }, id: string): Promise<{ id: string; frozen_at: number }> {
    const row = isShareId(id) ? await this.store.getShare(id) : undefined;
    if (!row || row.server !== chat.server || row.channel !== privateChannel(chat.id) || row.revoked_at !== null) throw new ShareError(404, "Not found.");
    const frozen_at = this.now();
    if (!await this.store.updateShareBody(id, await this.freeze(chat, frozen_at))) throw new ShareError(404, "Not found.");
    return { id, frozen_at };
  }

  /**
   * `frozen_at` is when the copy was taken. `newer` is true when the chat has a message after it. One store call
   * per live link reads only the newest message (limit 1), with no tool events.
   */
  async list(chat: { id: string; server: string }): Promise<{ shares: { id: string; created_at: number; revoked: boolean; frozen_at: number; newer: boolean }[] }> {
    const channel = privateChannel(chat.id);
    const rows = await this.store.listChatShares(chat.server, channel, 200);
    const live = rows.some(row => row.revoked_at === null);
    const newest = live ? (await this.store.shareMessages(chat.server, channel, { limit: 1 })).messages[0]?.timestamp : undefined;
    const shares = await Promise.all(rows.map(async row => {
      const revoked = row.revoked_at !== null;
      if (revoked) return { id: row.id, created_at: row.created_at, revoked, frozen_at: row.created_at, newer: false };
      const frozen_at = frozenAt(await this.store.getShare(row.id), row.created_at);
      return { id: row.id, created_at: row.created_at, revoked, frozen_at, newer: newest !== undefined && newest > frozen_at };
    }));
    return { shares };
  }

  /** Revokes one link of this chat only. Any other link ID is 404. */
  async revoke(chat: { id: string; server: string }, id: string): Promise<{ id: string; revoked: true }> {
    const row = isShareId(id) ? await this.store.getShare(id) : undefined;
    if (!row || row.server !== chat.server || row.channel !== privateChannel(chat.id)) throw new ShareError(404, "Not found.");
    await this.store.revokeShare(chat.server, id, this.now());
    return { id, revoked: true };
  }

  /** Called when the chat is deleted. Its links stop working and their frozen copies are removed. */
  async removeChat(chat: { id: string }): Promise<void> {
    await this.store.deleteChatShares(privateChannel(chat.id));
  }
}

/** Serializes JSON for a script element. "<", ">", "&" and the line separators are escaped, so no text can end the element. */
function jsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Where the share page template (console/share.html, built by Vite) takes its data. */
export const SHARE_DATA_SLOT = "<!--share-data-->";

/** The data of the public share page. The page reads it from #share-data and draws it with the kit. */
export function sharePageData(snapshot: ShareSnapshot): ShareData {
  return {
    id: snapshot.id,
    messages: snapshot.messages.map(message => ({
      author: message.author,
      bot: message.bot,
      at: message.at ?? null,
      text: message.text,
      tools: message.tools.map(tool => ({ name: tool.name, status: tool.status, ...(tool.input !== undefined ? { input: tool.input } : {}) })),
      thinking: message.thinking ?? "",
      images: (message.images ?? []).map(image => ({ src: `/s/${snapshot.id}/images/${image.imageId}`, name: image.name })),
      files: (message.files ?? []).map(file => ({ name: file.name, size: file.size })),
      other: Math.max(0, message.attachments - (message.images?.length ?? 0) - (message.files?.length ?? 0)),
    })),
  };
}

/**
 * The public share page: the template with the frozen copy as JSON in place of SHARE_DATA_SLOT. The text is never
 * put in the HTML itself.
 */
export function renderSharePage(snapshot: ShareSnapshot, template: string): string {
  const data = `<script type="application/json" id="share-data">${jsonForScript(sharePageData(snapshot))}</script>`;
  return template.includes(SHARE_DATA_SLOT) ? template.replace(SHARE_DATA_SLOT, () => data) : template.replace("</body>", () => `${data}</body>`);
}
