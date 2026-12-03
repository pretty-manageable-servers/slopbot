import { ByteTokenCounter, type TokenCounter } from "../context.js";
import type { Json, Message, ModelToolCall, Prompt, PromptItem } from "../domain.js";
import { errorSummary } from "../errors.js";
import { HELPER_BRIEF_MAX_CHARS, HELPER_RESULT_MAX_CHARS, HELPER_TOOL, PRO_TIME_LIMIT_MS } from "../generation-policy.js";
import type { LLM } from "../ports.js";
import { stableJson } from "../prompt-cache.js";
import type { ToolActivity } from "../tool-activity.js";
import { ToolError, displayToolResult, parseToolCalls, stableOperationId, toolResult, type ToolArgs, type ToolDefinition, type ToolRegistry, type ToolResult } from "../tools.js";
import { instructionsBlock } from "../user-instructions.js";
import { attribution, streamMetered, type UsageMeter } from "../usage-meter.js";

export interface HelperDeps {
  llm: LLM;
  usage?: UsageMeter | undefined;
  /** Input budget of one helper model call, in the units of the counter. */
  inputLimit: number;
  counter?: TokenCounter;
  maxOutputTokens?: number;
  /** The requester's saved instructions, or undefined. A failed load runs without them. */
  instructions?(message: Message): Promise<string | undefined>;
  now?(): number;
}

const SYSTEM = "You are a helper for a lead agent. Do the job in the brief with read-only tools, then answer with your findings and sources. You cannot change anything.";

/** Cuts text to max characters; the marker counts. */
function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const marker = (removed: number) => `\n[cut: ${removed} chars]`;
  const keep = Math.max(0, max - marker(text.length).length);
  return text.slice(0, keep) + marker(text.length - keep);
}

/** helper_run: hands a read-only sub-job to a helper subagent and returns its findings. Every call has its own state, so calls may run at once. */
export function helperTool(registry: ToolRegistry, deps: HelperDeps): ToolDefinition {
  const counter = deps.counter ?? new ByteTokenCounter(), now = deps.now ?? Date.now;
  return {
    name: HELPER_TOOL, surface: "top", access: "member", effect: "read", retrySafe: true,
    description: "Hand a self-contained sub-job to a read-only helper subagent and get its findings back. The helper sees only your brief, not the chat, so put everything it needs in the brief. It can read and search but cannot change anything. Several helper_run calls in one batch run at the same time.",
    fields: {
      title: { type: "string", required: true, max: 80, description: "Short title of the job, at most 80 characters" },
      brief: { type: "string", required: true, max: HELPER_BRIEF_MAX_CHARS, description: "What to find out, with all context the helper needs and the answer format you want" },
    },
    offered: message => message.pro === true,
    async execute(context, args) {
      const message = context.message;
      if (message.pro !== true) throw new ToolError("helper_run is only available in Pro mode.");
      const started = now(), deadline = started + PRO_TIME_LIMIT_MS;
      const parentSignal = context.invocation?.signal;
      const timeout = AbortSignal.timeout(PRO_TIME_LIMIT_MS);
      const signal = parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout;
      const who = attribution(message);
      const tools = registry.readOnly().schemas(message);
      let prefix: PromptItem[] = [{ role: "system", content: SYSTEM }];
      try {
        const saved = await deps.instructions?.(message);
        if (saved?.trim()) prefix = [...prefix, { role: "system", content: instructionsBlock(saved) }];
      } catch { /* runs without them */ }
      const brief: PromptItem = { role: "user", content: String(args.brief) };
      const trace: PromptItem[] = [];
      const sources = new Map<string, NonNullable<ToolResult["sources"]>[number]>();
      let partial = "";
      const finish = (text: string, unfinished?: string): ToolResult => {
        const body = unfinished ? `[unfinished: ${unfinished}]\n${text || lastFindings(trace) || "No findings yet."}` : text;
        return { text: cutText(body, HELPER_RESULT_MAX_CHARS), sources: [...sources.values()] };
      };
      const stopReason = async (): Promise<string | undefined> => {
        if (signal.aborted) return parentSignal?.aborted ? "stopped" : "time limit reached";
        if (now() >= deadline) return "time limit reached";
        if ((await deps.usage?.overLimitAfterAutoReset(who))?.over) return "usage limit reached";
        return undefined;
      };
      const report = async (activity: ToolActivity) => { try { await context.invocation?.onActivity?.({ ...activity, parentId: activity.parentId ?? context.operationId }); } catch { /* display only */ } };

      for (let round = 0; ; round++) {
        const stop = await stopReason();
        if (stop) return finish(partial, stop);
        if (!fit(trace, prefix, brief, tools, counter, deps.inputLimit)) return finish(partial, "context full");
        const prompt: Prompt = { prefixVersion: "helper-1", prefix, history: trace, inputs: [brief], purpose: "helper", tools, ...(message.effort ? { effort: message.effort } : {}), ...(deps.maxOutputTokens ? { maxOutputTokens: deps.maxOutputTokens } : {}) };
        const chunks: string[] = [];
        let native: Json | undefined;
        try {
          for await (const event of streamMetered(deps.llm, prompt, { usage: deps.usage, who, signal })) {
            if (signal.aborted) break;
            if (event.kind === "text") chunks.push(event.payload.text);
            if (event.kind === "tool_call") native = event.payload;
          }
        } catch (error) {
          if (!signal.aborted) throw error;
        }
        const text = chunks.join("");
        if (signal.aborted) return finish(text || partial, parentSignal?.aborted ? "stopped" : "time limit reached");
        const calls = native === undefined ? undefined : parseToolCalls(JSON.stringify({ tool_calls: native }));
        if (!calls) return finish(text.trim() || "The helper returned no findings.");
        partial = text || partial;
        const modelCalls: ModelToolCall[] = calls.map((call, index) => ({ id: call.id ?? `call-${round}-${index}`, name: call.name, arguments: call.arguments }));
        trace.push({ role: "assistant", content: text, toolCalls: modelCalls });
        const results = await Promise.all(modelCalls.map(async (call, index) => {
          const operationId = stableOperationId(context.operationId, "helper", String(round), String(index), call.name, stableJson(call.arguments));
          const startedAt = Date.now();
          await report({ id: operationId, name: call.name, arguments: call.arguments as ToolArgs, status: "running", startedAt, callId: call.id });
          try {
            const result = toolResult(await registry.invokeResult(message, call.name, call.arguments, operationId, "agent", context.invocation?.expectedVersion, {
              signal, readOnly: true, ...(context.invocation?.onActivity ? { onActivity: report } : {}),
            }));
            for (const source of result.sources ?? []) sources.set(stableJson(source), source);
            const failed = result.status === "rejected" || result.status === "failed";
            await report({ id: operationId, name: call.name, arguments: call.arguments as ToolArgs, status: failed ? (result.status as "rejected" | "failed") : "completed", startedAt, durationMs: Date.now() - startedAt, callId: call.id });
            return displayToolResult(result);
          } catch (error) {
            if (signal.aborted) return "Interrupted.";
            await report({ id: operationId, name: call.name, arguments: call.arguments as ToolArgs, status: error instanceof ToolError && error.status === "rejected" ? "rejected" : "failed", startedAt, durationMs: Date.now() - startedAt, reason: errorSummary(error), callId: call.id });
            return `Error: ${error instanceof ToolError ? error.message : errorSummary(error)}`;
          }
        }));
        modelCalls.forEach((call, index) => trace.push({ role: "tool", toolCallId: call.id, content: results[index]! }));
      }
    },
  };
}

/** Cuts the oldest tool results until the call fits the input limit. Returns false when it cannot fit. */
function fit(trace: PromptItem[], prefix: readonly PromptItem[], brief: PromptItem, tools: readonly unknown[], counter: TokenCounter, limit: number): boolean {
  const schema = counter.count([{ role: "system", content: JSON.stringify(tools) }]);
  const size = () => schema + counter.count([...prefix, brief, ...trace]);
  for (let index = 0; size() > limit && index < trace.length; index++) {
    const item = trace[index]!;
    if (item.role !== "tool" || item.content.startsWith("[cut: ")) continue;
    trace[index] = { ...item, content: `[cut: ${item.content.length} chars]` };
  }
  return size() <= limit;
}

/** The newest tool results, as a fallback answer for a helper that was stopped before it wrote one. */
function lastFindings(trace: readonly PromptItem[]): string {
  return trace.filter(item => item.role === "tool" && !item.content.startsWith("[cut: ")).slice(-3).map(item => cutText(item.content, 2000)).join("\n---\n");
}
