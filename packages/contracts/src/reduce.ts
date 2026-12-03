import { z } from "zod";
import { ToolStatus, type EngineEvent } from "./events.js";

type ToolStatusEvent = Extract<EngineEvent, { type: "tool.status" }>;

export interface ToolPart {
  readonly kind: "tool";
  readonly call: string;
  readonly name: string;
  readonly status: z.infer<typeof ToolStatus> | "streaming";
  readonly inputText: string;
  readonly input?: unknown;
  readonly result?: string;
  readonly reason?: string;
  readonly code?: string;
  readonly parent?: string;
}

/** startedAt and durationMs: the time of the first delta, and the time to the next part or the turn end. Only with event times. */
export interface ThinkingPart { readonly kind: "thinking"; readonly text: string; readonly startedAt?: number; readonly durationMs?: number }

/** label and run: set on the text of a Pro draft or judge run ("Draft 2", "Judge"). The run keeps parallel drafts apart. */
export interface TextPart { readonly kind: "text"; readonly text: string; readonly label?: string; readonly run?: string }

export type TurnPart = TextPart | ThinkingPart | ToolPart;

export interface ProStatus {
  readonly phase: "working" | "drafting" | "judging" | "wrapping_up"; readonly helpersRunning: number; readonly drafts: number;
  readonly draftsDone?: number; readonly startedAt?: number; readonly round?: number; readonly summary?: string; readonly now?: string; readonly recent?: readonly string[];
}

export interface TurnView {
  readonly turn: string;
  readonly status: "streaming" | "done" | "failed" | "interrupted";
  readonly parts: readonly TurnPart[];
  /** The latest Pro progress of a streaming turn. Cleared when the turn ends. */
  readonly pro?: ProStatus;
  /** The label of each Pro draft or judge run, by run ID. Drafts count from 2: the lead's own answer is Draft 1. */
  readonly runLabels?: Readonly<Record<string, string>>;
}

/**
 * Pure. Text and thinking deltas of the same kind join the last part, else they start a new part.
 * tool.input and tool.status join the part with the same call. A message.* event is not part of a turn:
 * it returns the view unchanged, and it throws when there is no view yet.
 * at: the event time (the envelope's `at`). With it, a thinking part gets its "Thought for" time when it ends.
 */
export function reduceTurn(view: TurnView | undefined, event: EngineEvent, at?: number): TurnView {
  if (event.type === "message.upsert" || event.type === "message.delete") {
    if (view) return view;
    throw new TypeError(`${event.type} is not part of a turn`);
  }
  const base: TurnView = view ?? { turn: event.turn, status: "streaming", parts: [] };
  switch (event.type) {
    case "turn.start":
      return base;
    case "round.start": {
      if (event.purpose !== "draft" && event.purpose !== "judge") return base;
      const labels = base.runLabels ?? {};
      const drafts = Object.values(labels).filter(label => label !== JUDGE_LABEL).length;
      return { ...base, runLabels: { ...labels, [event.run]: event.purpose === "judge" ? JUDGE_LABEL : `Draft ${drafts + 2}` } };
    }
    case "text.delta": {
      const label = base.runLabels?.[event.run];
      return { ...base, parts: label ? appendLabeled(base.parts, event.run, label, event.text) : appendText(endThinking(base.parts, at), "text", event.text) };
    }
    // The thinking of a draft run is not shown: parallel drafts would mix.
    case "thinking.delta":
      if (base.runLabels?.[event.run] && base.runLabels[event.run] !== JUDGE_LABEL) return base;
      return { ...base, parts: appendThinking(base.parts, event.text, at) };
    case "tool.input":
      return { ...base, parts: editTool(endThinking(base.parts, at), event.call, event.name, part => ({ ...part, inputText: part.inputText + event.text })) };
    case "tool.status":
      return { ...base, parts: editTool(endThinking(base.parts, at), event.call, event.name, part => toolStatusPart(part, event)) };
    case "pro.status": {
      // The drafting and judging events carry no extras, so the start, round and summary of the run stay from the last event that had them.
      const { startedAt, round, summary } = base.pro ?? {};
      const pro: ProStatus = { ...(startedAt !== undefined ? { startedAt } : {}), ...(round !== undefined ? { round } : {}), ...(summary ? { summary } : {}),
        phase: event.phase, helpersRunning: event.helpersRunning, drafts: event.drafts,
        ...(event.draftsDone !== undefined ? { draftsDone: event.draftsDone } : {}), ...(event.startedAt !== undefined ? { startedAt: event.startedAt } : {}), ...(event.round !== undefined ? { round: event.round } : {}), ...(event.summary ? { summary: event.summary } : {}),
        ...(event.now ? { now: event.now } : {}), ...(event.recent ? { recent: event.recent } : {}) };
      // The lead's streamed answer is the first draft, once the drafting phase starts.
      return { ...base, pro, ...(event.phase === "drafting" ? { parts: labelLeadDraft(base.parts) } : {}) };
    }
    case "turn.end": {
      const { pro: _pro, ...rest } = base;
      return { ...rest, status: event.status, parts: endThinking(base.parts, at) };
    }
  }
}

/** The label of the judge run. Its text is the final answer. */
export const JUDGE_LABEL = "Judge";

/** The last text part with no label is the lead's last round: it becomes Draft 1. */
function labelLeadDraft(parts: readonly TurnPart[]): readonly TurnPart[] {
  let index = -1;
  parts.forEach((part, i) => { if (part.kind === "text" && !part.label) index = i; });
  if (index === -1 || parts.some(part => part.kind === "text" && part.label === "Draft 1")) return parts;
  return parts.map((part, i) => (i === index && part.kind === "text" ? { ...part, label: "Draft 1" } : part));
}

/** Text of a labeled run joins that run's part, wherever it is, because drafts stream at the same time. */
function appendLabeled(parts: readonly TurnPart[], run: string, label: string, text: string): TurnPart[] {
  const index = parts.findIndex(part => part.kind === "text" && part.run === run);
  const existing = index === -1 ? undefined : parts[index];
  if (existing?.kind !== "text") return [...parts, { kind: "text", text, label, run }];
  return parts.map((part, i) => (i === index ? { ...existing, text: existing.text + text } : part));
}

function appendText(parts: readonly TurnPart[], kind: "text", text: string): TurnPart[] {
  const last = parts.at(-1);
  if (last?.kind === kind && !last.label) return [...parts.slice(0, -1), { kind, text: last.text + text }];
  return [...parts, { kind, text }];
}

function appendThinking(parts: readonly TurnPart[], text: string, at: number | undefined): TurnPart[] {
  const last = parts.at(-1);
  if (last?.kind === "thinking") return [...parts.slice(0, -1), { ...last, text: last.text + text }];
  return [...parts, { kind: "thinking", text, ...(at !== undefined ? { startedAt: at } : {}) }];
}

/** The last part, when it is thinking that has a start time, ends at this time. */
function endThinking(parts: readonly TurnPart[], at: number | undefined): readonly TurnPart[] {
  const last = parts.at(-1);
  if (at === undefined || last?.kind !== "thinking" || last.startedAt === undefined || last.durationMs !== undefined) return parts;
  return [...parts.slice(0, -1), { ...last, durationMs: Math.max(0, at - last.startedAt) }];
}

function editTool(parts: readonly TurnPart[], call: string, name: string, edit: (part: ToolPart) => ToolPart): TurnPart[] {
  const index = parts.findIndex(part => part.kind === "tool" && part.call === call);
  const existing = index === -1 ? undefined : parts[index];
  const part: ToolPart = existing?.kind === "tool" ? existing : { kind: "tool", call, name, status: "streaming", inputText: "" };
  const next = edit(part);
  return index === -1 ? [...parts, next] : parts.map((item, i) => (i === index ? next : item));
}

/** A status event sets the status and the fields it carries. Fields it leaves out keep their earlier value. */
function toolStatusPart(part: ToolPart, event: ToolStatusEvent): ToolPart {
  return {
    ...part,
    status: event.status,
    ...(event.input !== undefined ? { input: event.input } : {}),
    ...(event.result !== undefined ? { result: event.result } : {}),
    ...(event.reason !== undefined ? { reason: event.reason } : {}),
    ...(event.code !== undefined ? { code: event.code } : {}),
    ...(event.parent !== undefined ? { parent: event.parent } : {}),
  };
}
