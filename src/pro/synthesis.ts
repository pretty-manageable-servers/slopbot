import { randomUUID } from "node:crypto";
import { EventJournal } from "../event-journal.js";
import { PRO_DRAFTS } from "../generation-policy.js";
import type { Message, ModelEvent, ProPhase, Prompt } from "../domain.js";
import { HarnessInterrupted } from "../harness-state.js";
import type { LLM, Store } from "../ports.js";
import { publishModelEvent } from "../run-events.js";
import { attribution, streamMetered, type UsageMeter } from "../usage-meter.js";
import type { ProServices } from "./types.js";

/** The lead run's own journal is closed when Pro starts, so its status events go after any model event. */
const STATUS_SEQUENCE_BASE = 1_000_000_000;

const JUDGE_INSTRUCTION = (count: number) => `Here are ${count} drafts of an answer to the user. Check them against each other and against the evidence. Find mistakes. Write one final answer: take the best draft, fix it, and add the good parts of the others. Do not mention the drafts.`;

/** Drafts and judge for a Pro run. Both are metered to the chat owner at the Pro rate. */
export function createProServices(deps: { llm: LLM; usage?: UsageMeter | undefined; store: Store }): ProServices {
  const { llm, usage, store } = deps;

  /** One model call with no tools, recorded as its own run so the run view shows it. Returns its text. */
  async function call(message: Message, prompt: Prompt, signal: AbortSignal): Promise<string> {
    const runId = randomUUID();
    await store.startRun(runId, message, prompt);
    await store.recordSources(runId, message.server, [message.id]);
    const journal = new EventJournal(store, runId, message, prompt.purpose ?? "draft");
    const chunks: string[] = [];
    try {
      for await (const event of streamMetered(llm, prompt, { usage, who: attribution(message), signal })) {
        await journal.append(event);
        if (signal.aborted) throw new HarnessInterrupted("Request interrupted; partial events are retained");
        if (event.kind === "text") chunks.push(event.payload.text);
      }
      await journal.close();
    } catch (error) {
      await journal.close().catch(() => undefined);
      await store.fail(runId, error instanceof Error ? error.message : String(error)).catch(() => undefined);
      throw error;
    }
    const text = chunks.join("");
    await store.complete(runId, undefined, [], text);
    return text;
  }

  async function status(input: { message: Message; runId: string }, phase: ProPhase, index: number): Promise<void> {
    const event: ModelEvent = { kind: "pro_status", payload: { phase, helpersRunning: 0, drafts: PRO_DRAFTS } };
    publishModelEvent(input.message, input.runId, event);
    await store.appendEvent(input.runId, STATUS_SEQUENCE_BASE + index, event);
  }

  return {
    async finish(input) {
      const { message, leadText, signal } = input;
      const { tools: _tools, ...prompt } = input.prompt;
      await status(input, "drafting", 0);
      const draftPrompt: Prompt = { ...prompt, purpose: "draft" };
      const results = await Promise.allSettled(Array.from({ length: PRO_DRAFTS - 1 }, () => call(message, draftPrompt, signal)));
      if (signal.aborted) throw new HarnessInterrupted("Request interrupted during drafts");
      const drafts = [leadText, ...results.flatMap(result => result.status === "fulfilled" && result.value.trim() ? [result.value] : [])];
      if (drafts.length < 2) return leadText;
      await status(input, "judging", 1);
      const judgePrompt: Prompt = {
        ...prompt, purpose: "judge",
        inputs: [...prompt.inputs, { role: "user", content: JSON.stringify({ instruction: JUDGE_INSTRUCTION(drafts.length), drafts: drafts.map((text, index) => ({ draft: index + 1, text })) }) }],
      };
      try {
        const final = await call(message, judgePrompt, signal);
        return final.trim() ? final : leadText;
      } catch (error) {
        if (signal.aborted) throw error;
        return leadText;
      }
    },
  };
}
