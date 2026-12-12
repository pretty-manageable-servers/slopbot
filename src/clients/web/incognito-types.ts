// Contracts of private (incognito) web chats. They live in memory only; see wiki plan slopbot-incognito-chats.
import { z } from "zod";
import { EFFORTS } from "../../domain.js";

export const IncognitoSendBody = z.object({ text: z.string().trim().min(1), effort: z.enum(EFFORTS).optional(), pro: z.boolean().optional() });
export type IncognitoSendBody = z.infer<typeof IncognitoSendBody>;

export const INCOGNITO_ENDED = "This private chat has ended.";

export class IncognitoError extends Error {
  constructor(readonly status: 404 | 429, message: string, readonly resetAt?: number) { super(message); this.name = "IncognitoError"; }
}

export interface IncognitoChatService {
  create(user: string): Promise<{ id: string }>;
  /** 404 IncognitoError for an unknown, ended or other user's chat; 429 at the usage limit. The run starts in the background. */
  send(user: string, id: string, body: IncognitoSendBody): Promise<void>;
  /** The SSE body: the same EngineEnvelope stream as web chats, replayed after `after`. */
  events(user: string, id: string, after: number, signal: AbortSignal): Promise<ReadableStream<Uint8Array>>;
  stop(user: string, id: string): Promise<void>;
  /** Stops the run and deletes every row of the chat from the memory store. */
  end(user: string, id: string): Promise<void>;
  /** Ends all chats (shutdown). */
  close(): Promise<void>;
}
