// Maps the bot's engine events (/api/chats/:id/events) to kit messages. Every turn is one TurnView, built by the
// shared reduceTurn from the live events or from the saved ones (/turns/:turn/events). The kit message is made from
// that view in one place (turnParts), so a reply looks the same live and loaded. A saved reply (message.upsert)
// replaces its turn's live message and keeps the turn's thinking and tool parts before its text.
import { JUDGE_LABEL, reduceTurn, type EngineEnvelope, type EngineEvent, type ProStatus, type TimedEngineEvent, type TurnView } from "@slopbot/contracts";
import { parsePartialJson, type Message, type Part, type ToolCallPart } from "agentic-ui-kit/core";

/** One saved message as the bot sends it (the message of a message.upsert event). */
export type BotMessage = Extract<EngineEvent, { type: "message.upsert" }>["message"];

export interface ChatState {
  /** Saved messages, oldest first. */
  saved: Message[];
  /** The model runs of each saved reply, by message id. */
  replies: Record<string, string[]>;
  /** The turns whose events arrived live, by turn (the request message id). */
  live: Record<string, TurnView>;
  /** The live turns whose first event (turn.start) arrived. A turn the page joined later is incomplete and is loaded. */
  begun: Record<string, true>;
  /** The turns of earlier replies, loaded from their saved events. */
  loaded: Record<string, TurnView>;
  /** The turn of each model run. */
  runs: Record<string, string>;
  /** The newest event seq applied. Older ones are replays and are dropped. */
  seen: number;
}

export const emptyChat = (saved: Message[] = [], replies: Record<string, string[]> = {}, runs: Record<string, string> = {}): ChatState => ({ saved, replies, live: {}, begun: {}, loaded: {}, runs, seen: 0 });

/** The runs of each Slopbot reply in a page of messages. */
export const repliesOf = (messages: readonly Pick<BotMessage, "id" | "slopbot" | "runIds">[]): Record<string, string[]> =>
  Object.fromEntries(messages.filter((m) => m.slopbot && m.runIds.length).map((m) => [m.id, m.runIds]));

/** The turn of each run of the saved replies in a page of messages, when the server named it. */
export const runTurnsOf = (messages: readonly Pick<BotMessage, "slopbot" | "runIds" | "turn">[]): Record<string, string> =>
  Object.fromEntries(messages.flatMap((m) => (m.slopbot && m.turn ? m.runIds.map((run) => [run, m.turn!] as const) : [])));

const createdAt = (timestamp: number | null) => new Date(timestamp ?? Date.now()).toISOString();

/** The custom part kind of a Bud wake prompt, which the chat draws as a small note. */
export const WAKE_KIND = "wake";
/** The custom part kind of the Pro drafts of a turn, after the final reply. data: { drafts: { label, text }[] }. */
export const DRAFTS_KIND = "drafts";
export interface Draft { label: string; text: string }
const WAKE_TRIGGER: Record<string, string> = { timer: "timer", mention: "mention", approval: "approval result", user: "your message" };

/** The note's label: "daily brief" for the brief, else the trigger kinds on the prompt's "Trigger:" line. */
export function wakeLabel(text: string): string {
  if (text.startsWith("Daily brief.")) return "daily brief";
  const kinds = /^Trigger: (.+)$/m.exec(text)?.[1]?.split(", ").map((kind) => WAKE_TRIGGER[kind] ?? kind);
  return kinds?.join(", ") ?? "timer";
}

/** Bud's wake prompts are saved as the owner's messages with an id that starts with "assistant:". */
const isWake = (message: Pick<BotMessage, "id" | "slopbot">) => !message.slopbot && message.id.startsWith("assistant:");

/** A saved bot message as a kit message. Slopbot's messages are the assistant's; all others are the user's. */
export function toKitMessage(message: BotMessage, chatId: string): Message {
  if (isWake(message)) {
    // The kit has no system role. An assistant message with one custom part is drawn as a note by the chat's renderPart.
    const part: Part = { type: "custom", id: `${message.id}:wake`, status: "done", kind: WAKE_KIND, data: { label: wakeLabel(message.text ?? ""), text: message.text ?? "" }, text: "" };
    return { id: message.id, parentId: null, role: "assistant", status: "done", parts: [part], createdAt: createdAt(message.timestamp) };
  }
  const parts: Part[] = [];
  for (const image of message.images ?? []) {
    parts.push({ type: "attachment", id: `image:${image.imageId}`, status: "done", fileId: image.imageId, name: image.name, mime: image.contentType, size: image.size, url: `/api/chats/${encodeURIComponent(chatId)}/images/${encodeURIComponent(image.imageId)}` });
  }
  for (const file of (message.files ?? []) as { fileId: string; name: string; contentType: string; size: number }[]) {
    parts.push({ type: "attachment", id: `file:${file.fileId}`, status: "done", fileId: file.fileId, name: file.name, mime: file.contentType, size: file.size, url: `/api/chats/${encodeURIComponent(chatId)}/files/${encodeURIComponent(file.fileId)}` });
  }
  if (message.text) parts.push({ type: "text", id: `${message.id}:text`, text: message.text, status: "done" });
  return { id: message.id, parentId: null, role: message.slopbot ? "assistant" : "user", status: "done", parts, createdAt: createdAt(message.timestamp) };
}

const TOOL_PART_STATUS = { running: "running", completed: "done", delegated: "done", rejected: "error", failed: "error" } as const;

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

/**
 * The kit parts of a turn: its thinking, tool calls and text, in order. A tool whose input still streams is an
 * "input" part with the text so far, so show_ui and show_widget draw while the model writes them. A child tool call
 * (run_tools_code) follows its parent. This is the one place a TurnView becomes kit parts.
 */
export function turnParts(view: TurnView): Part[] {
  const open = view.status === "streaming";
  const tools = view.parts.filter((p) => p.kind === "tool");
  const children = (call: string) => tools.filter((p) => p.parent === call);
  const known = new Set(tools.map((p) => p.call));
  const out: Part[] = [];
  const drafts: Draft[] = [];
  const addTool = (part: (typeof tools)[number]) => {
    const id = `${view.turn}:tool:${part.call}`;
    const streaming = part.status === "streaming";
    const input = part.input ?? (streaming ? undefined : parseJson(part.inputText));
    const tool: ToolCallPart = streaming
      ? { type: "tool_call", id, name: part.name, status: open ? "input" : "error", inputJson: part.inputText, ...(open ? { partialInput: parsePartialJson(part.inputText) } : {}) }
      : { type: "tool_call", id, name: part.name, status: TOOL_PART_STATUS[part.status], inputJson: JSON.stringify(input ?? {}), input: input ?? {} };
    if (part.status === "failed" || part.status === "rejected") tool.error = part.reason ?? part.result ?? "";
    else if (part.result !== undefined) tool.result = part.result;
    out.push(tool);
    for (const child of children(part.call)) addTool(child);
  };
  view.parts.forEach((part, index) => {
    if (part.kind === "tool") {
      if (!part.parent || !known.has(part.parent)) addTool(part);
      return;
    }
    const last = index === view.parts.length - 1;
    const status = open && last ? "streaming" : "done";
    // A Pro draft is not a reply. The judge's text is the final answer, so it stays a text part.
    if (part.kind === "text" && part.label && part.label !== JUDGE_LABEL) {
      drafts.push({ label: part.label, text: part.text });
      return;
    }
    const durationMs = part.kind === "thinking" ? part.durationMs : undefined;
    out.push({ type: part.kind, id: `${view.turn}:${index}`, text: part.text, status, ...(durationMs !== undefined ? { durationMs } : {}) });
  });
  // The drafts show as one fold after the final reply. While they stream, the Pro progress line carries the status.
  const judged = view.parts.some((part) => part.kind === "text" && part.label === JUDGE_LABEL);
  if (drafts.length && (judged || !open)) out.push(draftsPart(view.turn, drafts));
  return out;
}

const draftsPart = (turn: string, drafts: Draft[]): Part => ({ type: "custom", id: `${turn}:drafts`, status: "done", kind: DRAFTS_KIND, data: { drafts } });

const VIEW_STATUS = { streaming: "streaming", done: "done", failed: "error", interrupted: "stopped" } as const;

/** The live reply of a turn: every part of the view. */
export function liveMessage(view: TurnView): Message {
  const parts = turnParts(view);
  if (view.status === "interrupted") parts.push(stoppedPart(view.turn));
  return { id: `live:${view.turn}`, parentId: view.turn, role: "assistant", status: VIEW_STATUS[view.status], parts, createdAt: new Date().toISOString() };
}

/** The custom part kind of the "Stopped" note at the end of a reply the user stopped. */
export const STOPPED_KIND = "stopped";
const stoppedPart = (id: string): Part => ({ type: "custom", id: `${id}:stopped`, status: "done", kind: STOPPED_KIND, data: null, text: "Stopped" });

/** A saved reply with the thinking and tool parts of its turn before its own parts. Its text is the reply, so the view's text is not added. */
export function withSteps(message: Message, view: TurnView | undefined): Message {
  const isDrafts = (part: Part) => part.type === "custom" && part.kind === DRAFTS_KIND;
  const steps = view ? turnParts(view).filter((part) => part.type !== "text") : [];
  const drafts = steps.filter(isDrafts);
  const before = steps.filter((part) => !isDrafts(part));
  const stopped = view?.status === "interrupted" ? [stoppedPart(message.id)] : [];
  return steps.length || stopped.length ? { ...message, parts: [...before, ...message.parts, ...drafts, ...stopped] } : message;
}

/** The view of the turn a saved reply came from, when its events are known. */
function viewOfReply(state: ChatState, id: string): TurnView | undefined {
  for (const run of state.replies[id] ?? []) {
    const turn = state.runs[run];
    const view = turn === undefined ? undefined : completeView(state, turn);
    if (view) return view;
  }
  return undefined;
}

/** The live view of a turn when the page saw it from its start, else the loaded one. */
const completeView = (state: ChatState, turn: string): TurnView | undefined => (state.begun[turn] ? state.live[turn] : undefined) ?? state.loaded[turn];

/** All messages to show: the saved ones with their steps, then the live replies whose reply is not saved yet. */
export function chatMessages(state: ChatState): Message[] {
  // A turn with a saved reply shows as that reply, even before its events are loaded. A turn stopped or failed
  // before any output still shows, so the user sees that it ended.
  const claimed = new Set(state.saved.flatMap((message) => (state.replies[message.id] ?? []).flatMap((run) => state.runs[run] ?? [])));
  const saved = state.saved.map((message) => withSteps(message, viewOfReply(state, message.id)));
  const started = new Set(Object.values(state.runs));
  const live = Object.values(state.live).filter((view) => started.has(view.turn) && !claimed.has(view.turn) && (view.status !== "done" || view.parts.length > 0));
  return [...saved, ...live.map(liveMessage)];
}

/** The Pro progress of the live turn that is still working, if any. */
export const proProgress = (state: ChatState): ProStatus | undefined =>
  Object.values(state.live).find((view) => view.status === "streaming" && view.pro)?.pro;

/** "6m 12s", "1h 03m", "45s". */
export function elapsedText(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600), minutes = Math.floor((total % 3600) / 60), seconds = total % 60;
  if (hours) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  return minutes ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

/**
 * The progress line of a Pro run. `title` and `phase` make the first line: "Pro thinking" and "6m 12s · round 14", or the phase
 * while drafting and judging. `summary` is the lead's reasoning in one line and `step` the current step. A status without
 * the live fields gives the older "Pro thinking · 3 drafts" line.
 */
export function proLine({ phase, helpersRunning, drafts, draftsDone, startedAt, round, summary, now }: ProStatus, at = Date.now()): { title: string; phase: string; summary?: string; step?: string } {
  const live = startedAt !== undefined;
  const elapsed = live ? elapsedText(at - startedAt) : undefined;
  const working = live ? [elapsed, round ? `round ${round}` : undefined].filter(Boolean).join(" · ") : `Working · ${helpersRunning} ${helpersRunning === 1 ? "helper" : "helpers"}`;
  const label = { working, drafting: draftsDone === undefined ? `Drafting · ${drafts} drafts` : `Drafting · ${draftsDone} of ${drafts} drafts`, judging: "Judging", wrapping_up: "Wrapping up" }[phase];
  const phaseText = live && phase !== "working" ? `${elapsed} · ${label}` : label;
  const showing = phase === "working" || phase === "wrapping_up";
  return { title: live ? "Pro thinking" : `Pro thinking · ${drafts} ${drafts === 1 ? "draft" : "drafts"}`, phase: phaseText,
    ...(showing && summary ? { summary } : {}), ...(showing && now ? { step: now } : {}) };
}

/** Applies one engine event. Returns the same state when the event changes nothing. */
export function applyEngineEvent(state: ChatState, envelope: EngineEnvelope, chatId: string): ChatState {
  // The rows of one run of deltas share a seq, so only an older seq is a replay.
  if (envelope.seq !== undefined && envelope.seq < state.seen) return state;
  const seen = Math.max(state.seen, envelope.seq ?? 0);
  const event = envelope.event;
  if (event.type === "message.delete") return { ...state, seen, saved: state.saved.filter((message) => message.id !== event.id) };
  if (event.type === "message.upsert") {
    const kit = toKitMessage(event.message, chatId);
    const index = state.saved.findIndex((item) => item.id === kit.id);
    const saved = index < 0 ? [...state.saved, kit] : state.saved.with(index, kit);
    const replies = event.message.slopbot && event.message.runIds.length ? { ...state.replies, [kit.id]: event.message.runIds } : state.replies;
    // A turn the page joined mid-way was loaded part way, so the finished reply loads it again.
    const stale = event.message.runIds.map((run) => state.runs[run]).filter((turn) => turn !== undefined && !state.begun[turn] && state.loaded[turn]);
    const loaded = stale.length ? Object.fromEntries(Object.entries(state.loaded).filter(([turn]) => !stale.includes(turn))) : state.loaded;
    return { ...state, seen, saved, replies, loaded };
  }
  // Any event of a round names its run, so a page that joined mid-turn still knows the turn.
  const runs = "run" in event && state.runs[event.run] !== event.turn ? { ...state.runs, [event.run]: event.turn } : state.runs;
  const begun = event.type === "turn.start" ? { ...state.begun, [event.turn]: true as const } : state.begun;
  return { ...state, seen, runs, begun, live: { ...state.live, [event.turn]: reduceTurn(state.live[event.turn], event, envelope.at) } };
}

/** Where a loaded page gets the events of a reply: the turn's saved events. The turn is on the saved reply (state.runs). */
export interface TurnSource {
  turnEvents(turn: string): Promise<TimedEngineEvent[]>;
}

/** The events of a turn's events route, each with its time when the route gives one. */
export const timedEvents = ({ events, at }: { events: EngineEvent[]; at?: (number | null)[] }): TimedEngineEvent[] =>
  events.map((event, index) => {
    const time = at?.[index];
    return time == null ? { event } : { event, at: time };
  });

/** The saved replies that have no turn view yet, by message id. */
export const unloadedReplies = (state: ChatState): string[] =>
  state.saved.filter((message) => state.replies[message.id] && !viewOfReply(state, message.id)).map((message) => message.id);

/** Loads the turns of these replies. A turn that fails to load is left out, so the reply shows without steps. */
export async function loadTurns(state: ChatState, ids: readonly string[], source: TurnSource): Promise<Pick<ChatState, "runs" | "loaded">> {
  const runs: Record<string, string> = {}, loaded: Record<string, TurnView> = {};
  await Promise.all(ids.map(async (id) => {
    for (const run of state.replies[id] ?? []) {
      try {
        const turn = state.runs[run];
        if (turn === undefined) continue;
        runs[run] = turn;
        if (!completeView(state, turn) && !loaded[turn]) {
          const view = (await source.turnEvents(turn)).reduce<TurnView | undefined>((v, item) => reduceTurn(v, item.event, item.at), undefined);
          if (view) loaded[turn] = view;
        }
        return;
      } catch { /* try the next run */ }
    }
  }));
  return { runs, loaded };
}

/** Adds loaded turns to the state. What the live events already built is kept. */
export const withLoadedTurns = (state: ChatState, found: Pick<ChatState, "runs" | "loaded">): ChatState =>
  ({ ...state, runs: { ...found.runs, ...state.runs }, loaded: { ...found.loaded, ...state.loaded } });

/** A sent message before the bot's events show it. `from` is the message count when it was sent. */
export interface PendingSend { user: Message; from: number; stopped?: boolean }

/** A sent message as a pending user message. Image drafts show their local preview. */
export function pendingSend(text: string, drafts: { id: string; name: string; mime: string; size: number; fileId?: string; previewUrl?: string }[], from: number): PendingSend {
  const parts: Part[] = drafts.map((draft) => ({ type: "attachment", id: `pending:${draft.id}`, status: "done", fileId: draft.fileId ?? draft.id, name: draft.name, mime: draft.mime, size: draft.size, ...(draft.previewUrl && { url: draft.previewUrl }) }));
  if (text) parts.push({ type: "text", id: "pending:text", text, status: "done" });
  return { from, user: { id: "pending:user", parentId: null, role: "user", status: "done", parts, createdAt: new Date().toISOString() } };
}

/**
 * The messages with a pending send at the end: its user message until the bot's copy shows,
 * and an empty streaming reply (the thinking row) until the bot's reply starts, or a "Stopped" reply when the user
 * stopped it before then. done: the reply started.
 */
export function withPending(messages: Message[], pending: PendingSend | undefined): { messages: Message[]; done: boolean } {
  if (!pending) return { messages, done: false };
  const after = messages.slice(pending.from);
  if (after.some((m) => m.role === "assistant")) return { messages, done: true };
  const shown = [...messages];
  if (!after.some((m) => m.role === "user")) shown.push(pending.user);
  // Sent while a reply streams: the running reply may take this message as steering, so it gets no thinking row of its own.
  if (messages.slice(0, pending.from).some((m) => m.role === "assistant" && m.status === "streaming")) return { messages: shown, done: false };
  shown.push(pending.stopped
    ? { id: "pending:reply", parentId: pending.user.id, role: "assistant", status: "stopped", parts: [stoppedPart("pending")], createdAt: pending.user.createdAt }
    : { id: "pending:reply", parentId: pending.user.id, role: "assistant", status: "streaming", parts: [], createdAt: pending.user.createdAt });
  return { messages: shown, done: false };
}
