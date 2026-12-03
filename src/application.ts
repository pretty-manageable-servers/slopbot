import type { ToolActivityObserver } from './tool-activity.js';
import { requestTimings } from "./request-timing.js";
import type { PresentationPolicy } from './presentation/policy.js';
import { HarnessInterrupted, type HarnessJournal } from "./harness-state.js";
import { engineEvents } from "./engine/event-log.js";
import { hasMessageContent, parseMessage, type Message, type Reply } from "./domain.js";
import type { LLM, Store } from "./ports.js";
import type { Recall } from "./memory.js";
import type { ProfileStore } from "./profiles.js";
import type { ToolExecutor } from "./tools.js";
import type { TokenCounter } from "./context.js";
import { AgentRunner } from "./agent-runner.js";
import type { UsageMeter } from "./usage-meter.js";
import type { ImageSource } from "./model-images.js";
export type { Policy } from "./agent-runner.js";
import type { Policy } from "./agent-runner.js";

export class Application {
  private readonly taskTails = new Map<string, Promise<void>>();
  private readonly runner: AgentRunner;
  constructor(private readonly store: Store, llm: LLM, policy: Policy, recall?: Recall,
    services: { pro?: import('./pro/types.js').ProServices; profiles?: ProfileStore; tools?: ToolExecutor; counter?: TokenCounter; harness?: HarnessJournal; presentation?: PresentationPolicy; sandboxPrompt?: string; onToolActivity?: ToolActivityObserver; steering?: import('./agent-runner.js').Steering; usage?: UsageMeter; images?: ImageSource; instructions?: import('./user-instructions.js').UserInstructionsStore; projects?: Pick<import('./projects.js').ProjectStore, 'project' | 'projectFiles'> } = {}) {
    this.runner = new AgentRunner(store, llm, policy, recall, services);
  }
  interrupt(server: string, messageId: string): Promise<boolean> { return this.runner.interrupt(server, messageId); }
  setRecentMessages(count: number): void { this.runner.setRecentMessages(count); }
  allowChannel(server: string, channel: string): void { this.runner.allowChannel(server, channel); }
  disallowChannel(server: string, channel: string): void { this.runner.disallowChannel(server, channel); }
  async handle(input: unknown, alreadyIngested = false): Promise<Reply | undefined> {
    const message = parseMessage(input);
    return requestTimings.withScope(message, () => this.handleScoped(message, alreadyIngested));
  }
  private async handleScoped(message: import('./domain.js').Message, alreadyIngested: boolean): Promise<Reply | undefined> {
    if (!this.runner.accepts(message)) return undefined;
    if (!hasMessageContent(message)) return undefined;
    if (alreadyIngested) {
      const lookup = (this.store as { canonicalMessage?(server: string, id: string): Message | undefined | Promise<Message | undefined> }).canonicalMessage;
      const current = await lookup?.call(this.store, message.server, message.id);
      if (current && !hasMessageContent(current)) return undefined;
    }
    if (message.taskId && message.addressed !== false) {
      const key = JSON.stringify([message.server, message.channel, message.taskId]);
      const previous = this.taskTails.get(key) ?? Promise.resolve();
      let release!: () => void;
      const tail = new Promise<void>(resolve => { release = resolve; });
      this.taskTails.set(key, tail);
      const accepted = (alreadyIngested ? Promise.resolve(true) : this.store.ingest(message)).then(value => ({ value }), error => ({ error }));
      await requestTimings.wait("task input queue", () => previous);
      try {
        const result = await accepted;
        if ("error" in result) throw result.error;
        if (!result.value) return undefined;
        return await this.runTurn(message, key);
      } finally { release(); if (this.taskTails.get(key) === tail) this.taskTails.delete(key); }
    }
    if ((!alreadyIngested && !await this.store.ingest(message)) || message.addressed === false) return undefined;
    return this.runTurn(message);
  }

  /** Runs one turn between its turn.start and turn.end events in the engine log. */
  private async runTurn(message: Message, taskKey?: string): Promise<Reply | undefined> {
    const conversation = { server: message.server, channel: message.channel };
    engineEvents.publish(conversation, { type: "turn.start", turn: message.id });
    try {
      const reply = await this.runner.run(message, taskKey);
      engineEvents.publish(conversation, { type: "turn.end", turn: message.id, status: "done" });
      return reply;
    } catch (error) {
      engineEvents.publish(conversation, { type: "turn.end", turn: message.id, status: error instanceof HarnessInterrupted ? "interrupted" : "failed" });
      throw error;
    }
  }

}
