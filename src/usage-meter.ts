import type { Config } from "./config.js";
import { ByteTokenCounter, DEFAULT_OUTPUT_TOKENS } from "./context.js";
import { promptItems, type Json, type Message, type ModelEvent, type Prompt } from "./domain.js";
import { embeddingPriceModel } from "./adapters/embeddings.js";
import { logError } from "./errors.js";
import { PRO_USAGE_MULTIPLIER } from "./generation-policy.js";
import type { LLM, Store } from "./ports.js";
import { UserLimiter, type UserLimitStore } from "./user-limiter.js";
import { activePrices, GLOBAL_SETTINGS_SCOPE, usageCostMicros, usageTokens, type ModelPrice, type PriceTable } from "./usage-cost.js";

/** The user who pays for a model call: the author of the message that caused it. `rate` multiplies the cost; default 1. */
export interface Attribution { server: string; user: string; rate?: number; /** Set on Pro runs only: the message id. Only Pro runs may auto-use banked resets. */ run?: string }

// Used when an LLM does not name its model. Such calls get the fallback price.
export const UNKNOWN_MODEL = "unknown-model";
// The decision endpoint returns probabilities, not text. Its answer size is estimated at this many tokens.
export const DECISION_OUTPUT_TOKENS = 256;

const counter = new ByteTokenCounter();

/** Bot messages have no payer. Returns undefined for them, so their model calls are not charged. */
export function attribution(message: Message): Attribution | undefined {
  if (message.isBot) return undefined;
  return message.pro === true ? { server: message.server, user: message.author, rate: PRO_USAGE_MULTIPLIER, run: message.id } : { server: message.server, user: message.author };
}

const autoKey = (who: Attribution): string => JSON.stringify([who.server, who.user, who.run]);

/** The line added to a Pro reply that auto-used banked resets, e.g. "_Used 1 banked 5h reset to keep Pro working._" */
export function autoResetNote(kinds: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const kind of kinds) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  const parts = [...counts].map(([kind, count]) => `${count} banked ${kind} reset${count === 1 ? "" : "s"}`);
  return parts.length ? `_Used ${parts.join(" and ")} to keep Pro working._` : "";
}

/** Estimated usage for a call whose provider sent none: the input estimate plus the full output budget. */
export function promptEstimate(prompt: Prompt, outputTokens: number): Json {
  const tools = prompt.tools?.length ? counter.count([{ role: "system", content: JSON.stringify(prompt.tools) }]) : 0;
  return { prompt_tokens: counter.count(promptItems(prompt)) + tools, completion_tokens: prompt.maxOutputTokens ?? outputTokens };
}

export type UsageStore = UserLimitStore & Pick<Store, "addTokenTotals">;

/** Charges model calls to users. Prices come from the saved settings over the configured table. */
export class UsageMeter {
  private readonly spending = new Map<string, Promise<void>>();
  private readonly autoUsed = new Map<string, string[]>();

  constructor(readonly limiter: UserLimiter, private readonly prices: () => PriceTable, private readonly fallback: ModelPrice, private readonly totals?: Pick<Store, "addTokenTotals">) {}

  /** Adds one model call's cost, priced with the given model id, and counts its tokens in the lifetime totals. Nothing is charged without a payer. */
  async record(who: Attribution | undefined, model: string, usage: Json): Promise<void> {
    if (!who) return;
    const costMicros = Math.ceil(usageCostMicros(usage, model, this.prices(), this.fallback) * (who.rate ?? 1));
    await this.limiter.record(who.user, costMicros);
    // Totals are for stats only. A failed write is logged and never fails the user's request.
    try {
      await this.totals?.addTokenTotals(who.server, who.user, model, { ...usageTokens(usage), costMicros }, Date.now());
    } catch (error) {
      logError("token_totals_record_failed", error, { stage: "token totals", server: who.server });
    }
  }

  /** True when the payer has reached the limit (before grace). Bot work has no payer. */
  async overLimit(who: Attribution | undefined): Promise<boolean> {
    return who ? this.limiter.overLimit(who.user) : false;
  }

  /**
   * The Pro limit check. When a window is over its limit and a reset of the same kind is banked, spends it so the run keeps going.
   * `used` lists the kinds this call spent. Checks that race for one user share one spend: only the first reports it.
   * Without a Pro attribution (no `run`) this is the plain overLimit.
   */
  async overLimitAfterAutoReset(who: Attribution | undefined): Promise<{ over: boolean; used: string[] }> {
    if (!who || !(await this.limiter.overLimit(who.user))) return { over: false, used: [] };
    if (who.run === undefined) return { over: true, used: [] };
    const pending = this.spending.get(who.user);
    let used: string[] = [];
    if (pending) await pending;
    else {
      const spend = this.spendResets(who.user);
      this.spending.set(who.user, spend.then(() => undefined, () => undefined));
      try { used = await spend; } finally { this.spending.delete(who.user); }
    }
    if (used.length) {
      this.autoUsed.set(autoKey(who), [...this.autoUsed.get(autoKey(who)) ?? [], ...used]);
      for (const kind of used) console.info(JSON.stringify({ type: "auto_reset_used", server: who.server, user: who.user, kind }));
    }
    return { over: await this.limiter.overLimit(who.user), used };
  }

  /** The reset kinds auto-used during a Pro run, once. Empty after that. */
  takeAutoResets(who: Attribution | undefined): string[] {
    if (!who) return [];
    const used = this.autoUsed.get(autoKey(who)) ?? [];
    this.autoUsed.delete(autoKey(who));
    return used;
  }

  /** Spends one reset for each window that is over its limit and has one banked. The week reset clears both windows, so it goes first and the state is read again before each spend. */
  private async spendResets(user: string): Promise<string[]> {
    const used: string[] = [];
    for (const kind of ["week", "5h"]) {
      const window = (await this.limiter.usage(user)).find(item => item.kind === kind);
      if (window && window.limit > 0 && window.spent >= window.limit && window.banked > 0 && await this.limiter.useReset(user, kind)) used.push(kind);
    }
    return used;
  }

  /** True when the payer is past the grace limit. Bot work has no payer, so it is never stopped here. */
  async overGrace(who: Attribution | undefined): Promise<boolean> {
    return who ? this.limiter.overGrace(who.user) : false;
  }
}

/**
 * Runs one model stream and charges it. Each usage event is charged as it arrives.
 * A provider that sends no usage is charged the estimate. A stream that fails or is abandoned is not charged.
 */
export async function* streamMetered(llm: LLM, prompt: Prompt, options: { usage?: UsageMeter | undefined; who?: Attribution | undefined; signal?: AbortSignal | undefined; estimate?: Json | undefined } = {}): AsyncIterable<ModelEvent> {
  const model = llm.model ?? UNKNOWN_MODEL;
  const estimate = options.estimate ?? promptEstimate(prompt, llm.outputTokenLimit ?? DEFAULT_OUTPUT_TOKENS);
  let reported = false;
  for await (const event of llm.stream(prompt, options.signal)) {
    if (event.kind === "usage") { reported = true; await options.usage?.record(options.who, model, event.payload); }
    yield event;
  }
  if (!reported) await options.usage?.record(options.who, model, estimate);
}

/** Every model id Slopbot can call. Admins set prices for these ids. The fallback model comes from the saved degraded-mode settings. */
export function modelsInUse(config: Pick<Config, "model" | "jevModel" | "embeddingModel" | "baseUrl">, fallbackModel?: string): string[] {
  return [...new Set([config.model, config.jevModel, embeddingPriceModel(config.baseUrl, config.embeddingModel), ...(fallbackModel ? [fallbackModel] : [])])];
}

/** Builds the one meter for the process. Limits and prices come from the config and the saved settings. */
export function createUsageMeter(config: Config, store: UsageStore): UsageMeter {
  const limiter = new UserLimiter(store, { fiveHourCostMicros: config.userLimit5hCostMicros, weekCostMicros: config.userLimitWeekCostMicros, gracePercent: config.userLimitGracePercent });
  return new UsageMeter(limiter, () => activePrices(store.setting(GLOBAL_SETTINGS_SCOPE, "model_prices"), config.modelPrices), config.fallbackPrice, store);
}
