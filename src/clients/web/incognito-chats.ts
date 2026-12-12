import { randomBytes } from "node:crypto";
import type { Message } from "../../domain.js";
import { engineEvents } from "../../engine/event-log.js";
import type { ChannelAccess } from "../../channel-access.js";
import type { Config } from "../../config.js";
import type { Directory, Workspace } from "../../engine/api.js";
import type { DegradedRouting } from "../../engine/ports.js";
import { logError } from "../../errors.js";
import { INCOGNITO_IDLE_MS, INCOGNITO_SERVER, PERSONAL_SERVER, incognitoChannel } from "../../personal.js";
import { PersonalServer } from "../../personal-server.js";
import { SQLiteStore } from "../../adapters/sqlite.js";
import { runPrivate } from "../../private-logs.js";
import type { ObjectStorageProvider } from "../../object-storage.js";
import type { LLM } from "../../ports.js";
import type { TeamAdmins } from "../../team-admins.js";
import type { UsageMeter } from "../../usage-meter.js";
import { IncognitoError, INCOGNITO_ENDED, type IncognitoChatService, type IncognitoSendBody } from "./incognito-types.js";
import { openEngineStream } from "./web-transcripts.js";

const SWEEP_MS = 60_000;

/** Storage that refuses every write, so a private chat can never reach disk or object storage. */
const noStorage: ObjectStorageProvider = {
  async put() { throw new Error("Private chats keep no files."); },
  async get() { throw new Error("Private chats keep no files."); },
  async delete() { /* nothing is ever stored */ },
  async link() { throw new Error("Private chats keep no files."); },
};

export interface IncognitoDeps {
  config: Config;
  llm: LLM;
  usage: UsageMeter;
  access: ChannelAccess;
  team: Pick<TeamAdmins, "canEdit">;
  directory: Directory;
  degraded?: DegradedRouting;
  /** engine.add: registers the private workspace while it opens. */
  engine: { add(server: string, opening: Promise<Workspace>): void };
  /** The bot's user ID, as for the other workspaces. */
  botUser: string | Promise<string>;
  now?: () => number;
}

interface Chat { owner: string; lastActive: number; streams: Set<() => void> }

/**
 * Private (incognito) chats. A second PersonalServer on an in-memory store holds them; nothing is written to the main store,
 * to disk or to object storage. A chat ends on end(), after INCOGNITO_IDLE_MS without use, or when the process stops.
 */
export class IncognitoChats implements IncognitoChatService {
  private readonly chats = new Map<string, Chat>();
  private readonly store = new SQLiteStore();
  private readonly personal: PersonalServer;
  private readonly sweeper: ReturnType<typeof setInterval>;
  private readonly now: () => number;
  private closed = false;

  constructor(private readonly deps: IncognitoDeps) {
    this.now = deps.now ?? Date.now;
    // Usage counts under the personal server, so admin views do not show that private mode exists. The limit is the main one.
    const { usage } = deps;
    const metered = Object.assign(Object.create(usage), {
      record: (who: Parameters<UsageMeter["record"]>[0], model: string, tokens: Parameters<UsageMeter["record"]>[2]) => usage.record(who && { ...who, server: PERSONAL_SERVER }, model, tokens),
    }) as UsageMeter;
    this.personal = new PersonalServer({
      config: deps.config, store: this.store, llm: deps.llm, usage: metered, access: deps.access, team: deps.team, directory: deps.directory,
      server: INCOGNITO_SERVER, images: noStorage as never, ...(deps.degraded ? { degraded: deps.degraded } : {}),
    });
    // needs WP1
    engineEvents.attachServer(INCOGNITO_SERVER, this.store);
    const opening = Promise.resolve(deps.botUser).then(async bot => { await this.personal.ready(bot); return this.personal.workspace; });
    deps.engine.add(INCOGNITO_SERVER, opening);
    this.sweeper = setInterval(() => void this.sweep().catch(error => logError("incognito_sweep_failed", error, { server: INCOGNITO_SERVER })), SWEEP_MS);
    this.sweeper.unref();
  }

  async create(user: string): Promise<{ id: string }> {
    const id = randomBytes(16).toString("hex");
    this.chats.set(id, { owner: user, lastActive: this.now(), streams: new Set() });
    this.personal.workspace.openChat(incognitoChannel(id));
    return { id };
  }

  async send(user: string, id: string, body: IncognitoSendBody): Promise<void> {
    const chat = this.owned(user, id);
    const limit = await this.deps.usage.limiter.check(user);
    if (!limit.allowed) throw new IncognitoError(429, "Usage limit reached.", limit.resetAt);
    chat.lastActive = this.now();
    const channel = incognitoChannel(id);
    const message: Message = {
      id: `incognito-${randomBytes(8).toString("hex")}`, server: INCOGNITO_SERVER, channel, author: user, authorName: user, text: body.text,
      timestamp: this.now(), addressed: true, source: "web", surface: "web-incognito", effort: body.effort ?? "medium", ...(body.pro ? { pro: true } : {}),
    };
    // Errors are logged without text (WP3); the scope marks the whole run as private.
    runPrivate(() => { void this.personal.workspace.submit(message).catch(error => logError("incognito_receive_failed", error, { server: INCOGNITO_SERVER })); });
  }

  async events(user: string, id: string, after: number, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    const chat = this.owned(user, id);
    chat.lastActive = this.now();
    const encoder = new TextEncoder();
    let stop: (() => void) | undefined;
    return new ReadableStream<Uint8Array>({
      start: controller => {
        let closed = false;
        const close = () => { if (closed) return; closed = true; chat.streams.delete(close); signal.removeEventListener("abort", close); stop?.(); try { controller.close(); } catch { /* already closed */ } };
        chat.streams.add(close);
        signal.addEventListener("abort", close);
        controller.enqueue(encoder.encode("retry: 3000\n\n"));
        stop = openEngineStream({
          server: INCOGNITO_SERVER, channel: incognitoChannel(id), user, cursor: after, events: engineEvents, access: this.deps.access,
          allowed: async () => this.chats.get(id)?.owner === user,
          write: text => { if (!closed) controller.enqueue(encoder.encode(text)); },
          end: close,
        });
        if (signal.aborted) close();
      },
      cancel: () => stop?.(),
    });
  }

  async stop(user: string, id: string): Promise<void> {
    const chat = this.owned(user, id);
    chat.lastActive = this.now();
    await this.personal.workspace.stop(incognitoChannel(id), user, false);
  }

  async end(user: string, id: string): Promise<void> {
    this.owned(user, id);
    await this.drop(id, false);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.sweeper);
    for (const id of [...this.chats.keys()]) await this.drop(id, true);
    await this.personal.stop();
    await this.store.close();
  }

  /** Ends the chats that have been idle for INCOGNITO_IDLE_MS. */
  async sweep(): Promise<void> {
    const cutoff = this.now() - INCOGNITO_IDLE_MS;
    for (const [id, chat] of [...this.chats]) if (chat.lastActive < cutoff) await this.drop(id, false);
  }

  private owned(user: string, id: string): Chat {
    const chat = this.chats.get(id);
    if (!chat || chat.owner !== user) throw new IncognitoError(404, INCOGNITO_ENDED);
    return chat;
  }

  /** Forgets the chat first, so every later call is a 404, then stops its run and deletes its rows. */
  private async drop(id: string, settle: boolean): Promise<void> {
    const chat = this.chats.get(id);
    if (!chat) return;
    this.chats.delete(id);
    for (const close of [...chat.streams]) close();
    const channel = incognitoChannel(id), workspace = this.personal.workspace;
    await workspace.stop(channel, chat.owner, false).catch(() => []);
    workspace.closeChat(channel);
    const wipe = () => this.store.deleteWebChat(id, INCOGNITO_SERVER, channel, this.now());
    await wipe();
    // A stopped run can still save its last rows. Once the workers are idle, delete again. Shutdown waits for it; a request does not.
    const again = workspace.worker.idle().then(wipe).catch(error => logError("incognito_wipe_failed", error, { server: INCOGNITO_SERVER }));
    if (settle) await again;
  }
}
