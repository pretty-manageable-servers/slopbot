import { logError } from "../../errors.js";

interface StatusMessage { edit(content: string): Promise<unknown>; }
export interface ProStatus {
  phase: "working" | "drafting" | "judging" | "wrapping_up"; helpersRunning: number; drafts: number; draftsDone?: number | undefined;
  startedAt?: number | undefined; round?: number | undefined; summary?: string | undefined; now?: string | undefined; recent?: readonly string[] | undefined;
}
/** One status message edit at most this often. */
export const PRO_EDIT_INTERVAL_MS = 3000;
/** Discord's message limit. */
const DISCORD_LIMIT = 2000;
const PHASES = { working: "Working", drafting: "Drafting", judging: "Judging", wrapping_up: "Wrapping up" } as const;
const LIVE_FIELDS = ["startedAt", "round", "summary"] as const;

/** "6m 12s", "1h 03m", "45s". */
export function elapsedText(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600), minutes = Math.floor(total % 3600 / 60), seconds = total % 60;
  if (hours) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  return minutes ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

/** One line of model or tool text, with Discord markdown escaped and cut to `max` characters. */
const plain = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  const cut = flat.length <= max ? flat : flat.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
  return cut.replace(/[\\`*_~<>|\[\]@#]/g, "\\$&");
};

/**
 * The status message of one Pro run:
 *   **Pro thinking** · 6m 12s · round 14
 *   > the summary of the lead's reasoning
 *   Now: the current step
 *   Recent: read 3 files · searched the web
 * While drafting or judging the first line shows the phase. A status without the live fields shows the older short line.
 */
export function proStatusLine(status: ProStatus, now = Date.now()): string {
  const elapsed = status.startedAt === undefined ? undefined : elapsedText(now - status.startedAt);
  const helpers = status.helpersRunning > 0 ? `${status.helpersRunning} helper${status.helpersRunning === 1 ? "" : "s"}` : undefined;
  let head: string[];
  if (status.phase === "drafting") head = ["Drafting", status.draftsDone === undefined ? `${status.drafts} drafts` : `${status.draftsDone} of ${status.drafts} drafts`];
  else if (status.phase === "working" && status.startedAt !== undefined) head = status.round ? [`round ${status.round}`] : [];
  else if (status.phase === "working") head = [`${status.drafts} drafts`, PHASES.working, ...helpers ? [helpers] : []];
  else head = [PHASES[status.phase]];
  const lines = [["**Pro thinking**", ...elapsed ? [elapsed] : [], ...head].join(" · ")];
  if (status.phase === "working" || status.phase === "wrapping_up") {
    if (status.summary) lines.push(`> ${plain(status.summary, 200)}`);
    if (status.now) lines.push(`Now: ${plain(status.now, 120)}`);
    const recent = (status.recent ?? []).map(item => plain(item, 60)).filter(Boolean);
    if (recent.length) lines.push(`Recent: ${recent.join(" · ")}`);
  }
  const text = lines.join("\n");
  return text.length <= DISCORD_LIMIT ? text : text.slice(0, DISCORD_LIMIT - 1) + "…";
}

interface Run { message?: StatusMessage; latest: ProStatus; lastEdit: number; timer?: ReturnType<typeof setTimeout> | undefined; chain: Promise<void>; ended: boolean }

/** One Discord status message per Pro run: posted on the first status, edited at most every 3 seconds with the latest one, and ended with a final line. */
export class DiscordProProgress {
  private readonly runs = new Map<string, Run>();
  constructor(private readonly now: () => number = Date.now) {}
  update(key: string, status: ProStatus, send: (content: string) => Promise<StatusMessage>): Promise<void> {
    let run = this.runs.get(key);
    if (run?.ended) return Promise.resolve();
    // Drafting and judging events do not repeat the start, round and summary of the run.
    const merged: ProStatus = { ...Object.fromEntries(LIVE_FIELDS.filter(field => run?.latest[field] !== undefined).map(field => [field, run!.latest[field]])), ...Object.fromEntries(Object.entries(status).filter(([, value]) => value !== undefined)) as ProStatus };
    if (!run) {
      run = { latest: merged, lastEdit: this.now(), chain: Promise.resolve(), ended: false };
      this.runs.set(key, run);
      if (this.runs.size > 1000) this.runs.delete(this.runs.keys().next().value!);
      const first = run;
      return this.enqueue(first, async () => { first.message = await send(proStatusLine(first.latest, this.now())); first.lastEdit = this.now(); });
    }
    run.latest = merged;
    if (!run.timer) {
      const target = run;
      target.timer = setTimeout(() => { target.timer = undefined; void this.enqueue(target, () => this.flush(target)); }, Math.max(0, run.lastEdit + PRO_EDIT_INTERVAL_MS - this.now()));
    }
    return Promise.resolve();
  }
  /** Ends the status message with a final line. Does nothing for a run that never posted one. */
  async finish(key: string, line = "Pro · done"): Promise<void> {
    const run = this.runs.get(key);
    if (!run || run.ended) return;
    run.ended = true;
    clearTimeout(run.timer);
    run.timer = undefined;
    this.runs.delete(key);
    await this.enqueue(run, async () => { await run.message?.edit(line); });
  }
  private async flush(run: Run): Promise<void> {
    if (run.ended || !run.message) return;
    run.lastEdit = this.now();
    await run.message.edit(proStatusLine(run.latest, this.now()));
  }
  private enqueue(run: Run, action: () => Promise<void>): Promise<void> {
    const next = run.chain.then(action).catch(error => logError("pro_progress_failed", error, { stage: "Discord Pro status" }, true));
    run.chain = next;
    return next;
  }
}
