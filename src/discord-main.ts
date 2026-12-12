import { closeWeb } from './close-web.js';
import { logError } from "./errors.js";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { loadConfig } from "./config.js";
import { PersonalServer } from "./personal-server.js";
import { PERSONAL_SERVER } from "./personal.js";
import { DiscordAdapter } from "./clients/discord/discord.js";
import { PmAudio } from "./adapters/audio.js";
import { PostgresStore } from "./adapters/postgres.js";
import { SQLiteStore } from "./adapters/sqlite.js";
import { FakeLLM } from "./adapters/fake-llm.js";
import { ChatCompletionsLLM } from "./adapters/chat-completions.js";
import { DynamicLLM, RoutingLLM } from "./adapters/routing-llm.js";
import { BreakerHealth } from "./llm-health.js";
import { loadDegradedSettings, openFallbackKey } from "./llm-settings.js";
import { WebKeySecrets } from "./web-keys.js";
import { discordStartupError } from "./startup-error.js";
import { ProviderEmbeddings } from "./adapters/embeddings.js";
import { consoleOptions, createConsole, type ConsoleAdmin, type ConsoleBackend } from './clients/web/web-console.js';
import { AdminPanel } from './admin-panel.js';
import { discordPresentation } from './presentation/discord.js';
import { createTranscripts } from './clients/web/web-transcripts.js';
import { configuredChannels } from './server-tools.js';
import { startConversationEventRetention } from './run-events.js';
import { createChatRoutes, WebChatService } from './clients/web/web-chats.js';
import { IncognitoChats } from './clients/web/incognito-chats.js';
import { incognitoRoutes } from './clients/web/routes/incognito.js';
import { VaneSafetyClassifier } from './adapters/safety-classifier.js';
import { UserInstructionsService } from './user-instructions-service.js';
import { hasUserInstructions } from './user-instructions.js';
import { LocalDiskStorage } from './web-chat-images.js';
import { ProjectService } from './project-service.js';
import { projectRoutes } from './clients/web/routes/projects.js';
import { memoryRoutes } from './clients/web/routes/memories.js';
import { GLOBAL_SETTINGS_SCOPE } from './usage-cost.js';
import { hasProjectStore, projectLimits, PROJECT_LIMITS_KEY } from './projects.js';
import { ChatTitles } from './chat-titles.js';
import { DiscordAssistantNotifier } from './clients/discord/assistant-notifier.js';
import { MentionTrigger } from './clients/discord/assistant-mentions.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const webOptions = consoleOptions();
  mkdirSync(dirname(config.databasePath), { recursive: true });
  const embeddings = config.embeddingsEnabled && !config.mock
    ? new ProviderEmbeddings(config.baseUrl, config.apiKey, config.embeddingModel) : undefined;
  const store = config.databaseUrl ? await PostgresStore.connect(config.databaseUrl, embeddings, config.databaseSchema) : new SQLiteStore(config.databasePath, embeddings);
  const llm = config.mock ? new FakeLLM() : new ChatCompletionsLLM({
    baseUrl: config.baseUrl, apiKey: config.apiKey, model: config.model,
    outputTokens: config.outputTokens, contextTokens: config.contextTokens,
  });
  // Degraded mode: the breaker and the router. Mock runs keep the single LLM.
  const degraded = config.mock ? undefined : (() => {
    const secrets = new WebKeySecrets();
    const health = new BreakerHealth(() => loadDegradedSettings(store));
    const router = new RoutingLLM(llm, health, () => loadDegradedSettings(store), endpoint => openFallbackKey({ ...loadDegradedSettings(store), fallback: endpoint }, secrets, { baseUrl: config.baseUrl, apiKey: config.apiKey }));
    return { health, router };
  })();
  const retention = startConversationEventRetention(store, { days: config.conversationEventsRetentionDays, maxRows: config.conversationEventsMaxRows });
  const routing = degraded ? { router: degraded.router, health: degraded.health, mode: () => degraded.health.state().mode, statusNoteMinutes: () => loadDegradedSettings(store).statusNoteMinutes } : undefined;
  const serverLlm = routing ? new DynamicLLM(routing.router, llm, routing.health) : llm;
  const discord = new DiscordAdapter(config, store, serverLlm, undefined, routing);
  // Embedding calls are charged through the same meter as model calls.
  embeddings?.attachUsage(discord.usage);
  // Model titles for web chats. The backfill runs in the background and does not hold up the start.
  const titles = new ChatTitles(store, routing ? new DynamicLLM(routing.router, llm, routing.health) : llm, discord.usage);
  discord.webChatReplied = message => titles.replied(message);
  void titles.backfill();
  const panel = new AdminPanel(config, store, discord.usage.limiter, discord.members, discordPresentation);
  if (degraded) panel.setLlmState(() => degraded.health.state());
  const admin: ConsoleAdmin = { role: user => discord.team.role(user), canEdit: user => discord.team.canEdit(user), servers: page => discord.adminServers(page), serverChannels: server => discord.adminServerChannels(server), serverInfo: server => discord.adminServerInfo(server),setTranscript: (server, channel, enabled) => discord.adminSetTranscript(server, channel, enabled), rotateWebhook: (server, channel) => discord.adminRotateWebhook(server, channel), panel };
  // Saved user instructions: the store keeps the table; the vane check fails closed without a key, so saves are refused.
  const classifier = config.baseUrl && config.apiKey && !config.mock ? new VaneSafetyClassifier({ baseUrl: config.baseUrl, apiKey: config.apiKey, model: config.jevModel, usage: discord.usage }) : undefined;
  const instructions = hasUserInstructions(store) ? new UserInstructionsService(store, classifier) : undefined;
  // Projects share the storage the project_files tool reads from (workspace.ts: object storage, else LocalDiskStorage).
  const projectStore = hasProjectStore(store) ? store : undefined;
  // The personal workspace hosts the web chats. It opens once Discord has opened a server, which sets the bot's user ID.
  // Bud's DMs: the notifier's buttons call the gate, which exists only once the personal workspace is built.
  const assistantGate = { execute: (id: string, user: string, always: boolean) => personal.assistant!.gate.execute(id, user, always), deny: (id: string, user: string) => personal.assistant!.gate.deny(id, user) };
  const notifier = new DiscordAssistantNotifier({ store: { settings: user => personal.assistant!.store.settings(user), approval: id => personal.assistant!.store.approval(id) }, send: (user, payload) => discord.sendDm(user, payload), consoleUrl: webOptions ? `${webOptions.origin}/console` : '', gate: assistantGate });
  const personal: PersonalServer = new PersonalServer({ chatReplied: message => titles.replied(message), notifier, config, store, llm: serverLlm, usage: discord.usage, access: discord.access, team: discord.team, directory: discord.directory, ...(discord.images ? { images: discord.images } : {}), ...(routing ? { degraded: routing } : {}) });
  discord.engine.add(PERSONAL_SERVER, discord.botReady.then(async botUser => { await personal.ready(botUser); return personal.workspace; }));
  const incognito = new IncognitoChats({ config, llm: serverLlm, usage: discord.usage, access: discord.access, team: discord.team, directory: discord.directory, ...(routing ? { degraded: routing } : {}), engine: discord.engine, botUser: discord.botReady });
  discord.setAssistantButtons((customId, clicker, reply) => notifier.handleButton(customId, clicker, reply));
  if (personal.assistant) {
    const assistant = personal.assistant;
    const trigger = new MentionTrigger({ store: assistant.store, limits: assistant.limits, serverSetting: async (server, key) => { const value = store.setting(server, key); return value === undefined ? undefined : String(value); }, history: (channel, before, limit) => discord.mentionHistory(channel, before, limit) });
    discord.setMentionHook(m => trigger.onGuildMessage(m));
  }
  const chats = new WebChatService(store, { engine: discord.engine, directory: discord.directory, servers: user => discord.consoleServers(user), limiter: discord.usage.limiter, access: discord.access, ...(discord.images ? { images: discord.images } : {}), ...(projectStore ? { projects: projectStore } : {}) });
  const projects = projectStore ? projectRoutes(new ProjectService(projectStore, chats, discord.images ?? new LocalDiskStorage(), store, classifier, () => projectLimits(store.setting(GLOBAL_SETTINGS_SCOPE, PROJECT_LIMITS_KEY)))) : undefined;
  if (webOptions) discord.webChat = { continueMessage: async (user, server, source) => `${webOptions.origin}/chat/${encodeURIComponent((await chats.continueMessage(user, server, source)).id)}?server=${encodeURIComponent(server)}` };
  const conversations = createTranscripts({ store, access: discord.access, configured: server => configuredChannels(config, store, server), channelName: (server, channel) => discord.channelName(server, channel), shareRule: discord.shareRule, members: discord.members, ownsPrivateChat: (server, channel, user) => chats.owns(user, server, channel) });
  // Mock runs keep the console as before: no mode banner and no non-ZDR switch.
  const consoleOptionsLive = webOptions && { ...webOptions, ...(degraded ? { llmStatus: () => ({ mode: degraded.health.state().mode, canChat: degraded.router.select(undefined) !== undefined }), settings: store } : {}), ...(instructions ? { instructions } : {}) };
  // The Discord-only calls of the console: authority, settings, snapshots, webhooks. Same signatures as the adapter methods.
  const discordConsole: Pick<ConsoleBackend, "canSignIn" | "servers" | "profile" | "snapshot" | "usage" | "useReset" | "invoke" | "mcp" | "transcripts" | "inbox" | "setTranscript"> = { canSignIn: user => discord.canSignIn(user), servers: user => discord.consoleServers(user), profile: (user, server) => discord.consoleProfile(user, server), snapshot: (user, server) => discord.consoleSnapshot(user, server), usage: (user, server) => discord.consoleUsage(user, server), useReset: (user, server, kind) => discord.consoleUseReset(user, server, kind), invoke: (user, server, channel, name, args) => discord.consoleInvoke(user, server, channel, name, args), mcp: (user, server, input) => discord.consoleMcp(user, server, input), transcripts: (user, server) => discord.consoleTranscripts(user, server), inbox: { list: (user, server, includeDone) => discord.consoleInbox(user, server, includeDone), done: (user, server, ids) => discord.consoleInboxDone(user, server, ids) }, setTranscript: (user, server, channel, enabled) => discord.consoleSetTranscript(user, server, channel, enabled) };
  const web = consoleOptionsLive ? createConsole(consoleOptionsLive, { audio: config.apiKey && config.voice ? new PmAudio(config.baseUrl, config.apiKey, config.voice.voice, undefined, config.voice.sttModel, config.voice.sampleRate, config.voice.lowpassHz) : undefined, ...discordConsole, access: discord.access, admin, conversations, chats: createChatRoutes(chats), incognito: incognitoRoutes(incognito), ...(projects ? { projects } : {}), memories: memoryRoutes(store), ...(personal.assistant ? { assistant: personal.assistant.backend } : {}), continueShare: (user, id) => chats.continueShare(user, id, discord.shares), reply: (user, server, channel, text) => discord.consoleReply(user, server, channel, text), shares: discord.shares, sessions: store }) : undefined;
  const shutdown = async () => { retention(); if (web?.listening) await closeWeb(web); if (store instanceof PostgresStore) store.stopIndexing(); await incognito.close(); await personal.stop(); await discord.stop(); await store.finishIndexing(); await store.close(); process.exit(0); };
  process.once("SIGINT", () => { void shutdown().catch(error => { logError("shutdown_failed", error, { stage: "shutdown" }); process.exitCode = 1; }); });
  process.once("SIGTERM", () => { void shutdown().catch(error => { logError("shutdown_failed", error, { stage: "shutdown" }); process.exitCode = 1; }); });
  try { await discord.start(); if (web && webOptions) { await new Promise<void>((resolve, reject) => { web.once('error', reject); web.listen(webOptions.port, webOptions.host, resolve); }); console.log(`Slopbot settings: ${webOptions.origin}`); } }
  catch (error) { retention(); await store.close(); await discord.stop(); throw new Error(discordStartupError(error), { cause: error }); }
}

void main().catch(error => {
  logError("startup_failed", error, { stage: "startup" });
  process.exitCode = 1;
});
