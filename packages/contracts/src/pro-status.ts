import type { EngineEvent } from "./events.js";

/** The progress of a Pro run. Only the first three fields are always set. */
export interface ProStatus {
  readonly phase: "working" | "drafting" | "judging" | "wrapping_up"; readonly helpersRunning: number; readonly drafts: number;
  /** While drafting: how many of `drafts` are finished. */
  readonly draftsDone?: number;
  /** When the run started, in ms since the epoch. */
  readonly startedAt?: number;
  /** The lead's model round, counted from 1. */
  readonly round?: number;
  /** One line about the lead's reasoning, from a small model call. */
  readonly summary?: string;
  /** The step in progress, such as `shell: "pnpm test"`. */
  readonly now?: string;
  /** The last few finished steps, such as "read 3 files". */
  readonly recent?: readonly string[];
}

/** The status of a Pro run after one more pro.status event. Drafting and judging events carry no start, round or summary, so those stay from the last event that had them. */
export function mergeProStatus(previous: ProStatus | undefined, event: Extract<EngineEvent, { type: "pro.status" }>): ProStatus {
  const startedAt = event.startedAt ?? previous?.startedAt, round = event.round ?? previous?.round, summary = event.summary || previous?.summary;
  return {
    phase: event.phase, helpersRunning: event.helpersRunning, drafts: event.drafts,
    ...(event.draftsDone !== undefined ? { draftsDone: event.draftsDone } : {}), ...(startedAt !== undefined ? { startedAt } : {}), ...(round !== undefined ? { round } : {}), ...(summary ? { summary } : {}),
    ...(event.now ? { now: event.now } : {}), ...(event.recent ? { recent: event.recent } : {}),
  };
}

/** "6m 12s", "1h 03m", "45s". */
export function elapsedText(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600), minutes = Math.floor((total % 3600) / 60), seconds = total % 60;
  if (hours) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  return minutes ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

/** The progress after "Pro thinking": "6m 12s · round 14" while working, else the phase, such as "6m 40s · Drafting · 2 of 3 drafts". */
export function proProgressText({ phase, drafts, draftsDone, startedAt, round }: ProStatus, now: number): string {
  const label = {
    working: round ? `round ${round}` : "",
    drafting: draftsDone === undefined ? `Drafting · ${drafts} drafts` : `Drafting · ${draftsDone} of ${drafts} drafts`,
    judging: "Judging",
    wrapping_up: "Wrapping up",
  }[phase];
  return [startedAt === undefined ? "" : elapsedText(now - startedAt), label].filter(Boolean).join(" · ");
}
