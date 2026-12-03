import type { Message, Prompt } from "../domain.js";

/** What the lead agent hands over when it stops, so the drafts and the judge can run. */
export interface ProFinishInput { message: Message; prompt: Prompt; leadText: string; runId: string; signal: AbortSignal }

export interface ProServices {
  /** Makes the drafts and runs the judge. Returns the final answer text. */
  finish(input: ProFinishInput): Promise<string>;
}
