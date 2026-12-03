import { logError } from "../../errors.js";

interface StatusMessage { edit(content: string): Promise<unknown>; }
export interface ProStatus { phase: "working" | "drafting" | "judging" | "wrapping_up"; helpersRunning: number; drafts: number }
/** One status message edit at most this often. */
export const PRO_EDIT_INTERVAL_MS = 3000;
const PHASES = { working: "Working", drafting: "Drafting", judging: "Judging", wrapping_up: "Wrapping up" } as const;

/** The status line of one Pro run. */
export function proStatusLine(status: ProStatus): string {
  const parts = ["Pro thinking", `${status.drafts} drafts`, PHASES[status.phase]];
  if (status.helpersRunning > 0) parts.push(`${status.helpersRunning} helper${status.helpersRunning === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

interface Run { message?: StatusMessage; latest: string; lastEdit: number; timer?: ReturnType<typeof setTimeout> | undefined; chain: Promise<void>; ended: boolean }

/** One Discord status message per Pro run: posted on the first status, edited at most every 3 seconds with the latest one, and ended with a final line. */
export class DiscordProProgress {
  private readonly runs = new Map<string, Run>();
  constructor(private readonly now: () => number = Date.now) {}
  update(key: string, status: ProStatus, send: (content: string) => Promise<StatusMessage>): Promise<void> {
    let run = this.runs.get(key);
    if (run?.ended) return Promise.resolve();
    const content = proStatusLine(status);
    if (!run) {
      run = { latest: content, lastEdit: this.now(), chain: Promise.resolve(), ended: false };
      this.runs.set(key, run);
      if (this.runs.size > 1000) this.runs.delete(this.runs.keys().next().value!);
      const first = run;
      return this.enqueue(first, async () => { first.message = await send(first.latest); first.lastEdit = this.now(); });
    }
    run.latest = content;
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
    await run.message.edit(run.latest);
  }
  private enqueue(run: Run, action: () => Promise<void>): Promise<void> {
    const next = run.chain.then(action).catch(error => logError("pro_progress_failed", error, { stage: "Discord Pro status" }, true));
    run.chain = next;
    return next;
  }
}
