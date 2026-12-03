import { z } from "zod";

export const Conversation = z.object({ server: z.string().min(1), channel: z.string().min(1) });

/** The provider tool call ID, or call_<stableOperationId(turn.id, index)> (src/agent-runner.ts:335). */
export const CallId = z.string().min(1).max(256);

export const ToolStatus = z.enum(["running", "completed", "rejected", "failed", "delegated"]);

export const ChatMessage = z.object({            // the same fields as TranscriptMessage, src/run-events.ts:71
  id: z.string(), channel: z.string(), author: z.string(), authorName: z.string(),
  username: z.string().nullable(), avatarUrl: z.string().nullable(), text: z.string(),
  timestamp: z.number().nullable(), editedAt: z.number().nullable(), slopbot: z.boolean(),
  runIds: z.array(z.string()), used: z.boolean(),
  turn: z.string().optional(),                   // the turn of a saved reply; set on a page load, not on a live upsert
  images: z.array(z.object({ imageId: z.string(), name: z.string(), contentType: z.string(), size: z.number() })).optional(),
  remoteImages: z.array(z.object({ src: z.string(), name: z.string(), size: z.number() })).optional(),
  files: z.array(z.unknown()).optional(),        // ChatFileView, src/web-chat-files.ts:19
  ui: z.object({ id: z.string(), revision: z.number().int(), document: z.unknown() }).optional(),
});

const turn = z.string().min(1);                  // the request message ID
const run = z.string().min(1);                   // one model round

export const EngineEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("turn.start"), turn }),
  // purpose: set for the runs of a Pro turn that are not an ordinary reply round.
  z.object({ type: z.literal("round.start"), turn, run, purpose: z.enum(["draft", "judge", "helper", "wrap_up"]).optional() }),
  z.object({ type: z.literal("text.delta"), turn, run, text: z.string() }),
  z.object({ type: z.literal("thinking.delta"), turn, run, text: z.string() }),
  z.object({ type: z.literal("tool.input"), turn, run, call: CallId, name: z.string(), text: z.string() }),
  z.object({ type: z.literal("tool.status"), turn, call: CallId, name: z.string(), status: ToolStatus,
    input: z.unknown().optional(),                // full arguments, never cut to 300 characters
    result: z.string().max(500).optional(),       // MAX_RESULT_CHARS, src/web-transcripts.ts
    // Result links of a completed call (web_search hits), for the web view. src/tool-activity.ts resultLinks.
    results: z.array(z.object({ title: z.string().max(200), url: z.string().max(2000) })).max(10).optional(),
    reason: z.string().max(2000).optional(), code: z.string().optional(),
    parent: CallId.optional(), durationMs: z.number().int().nonnegative().optional() }),
  z.object({ type: z.literal("pro.status"), turn, run, phase: z.enum(["working", "drafting", "judging", "wrapping_up"]),
    helpersRunning: z.number().int().nonnegative(), drafts: z.number().int().nonnegative(),
    // Live-only extras, all optional so older senders stay valid.
    draftsDone: z.number().int().nonnegative().optional(), startedAt: z.number().optional(), round: z.number().int().nonnegative().optional(), summary: z.string().max(500).optional(),
    now: z.string().max(300).optional(), recent: z.array(z.string().max(200)).max(10).optional() }),
  z.object({ type: z.literal("turn.end"), turn, status: z.enum(["done", "failed", "interrupted"]) }),
  z.object({ type: z.literal("message.upsert"), message: ChatMessage }),
  z.object({ type: z.literal("message.delete"), id: z.string() }),
]);
export type EngineEvent = z.infer<typeof EngineEvent>;

/** `seq` is the saved row's sequence number. It is absent for an event that was not saved (a switched-off channel). */
export const EngineEnvelope = z.object({
  seq: z.number().int().positive().optional(), at: z.number().int(), conversation: Conversation, event: EngineEvent,
});
export type EngineEnvelope = z.infer<typeof EngineEnvelope>;

/** A saved event of one turn with its time (the envelope's `at`). Turns made from old saved runs have no times. */
export interface TimedEngineEvent { readonly event: EngineEvent; readonly at?: number }
