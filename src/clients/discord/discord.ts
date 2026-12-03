import { LocalDiskStorage } from "../../web-chat-images.js";
import { DiscordVoice, voiceTurnSkipped } from './discord-voice.js';
import { containsSkipMarker, splitSpeak, VOICE_INSTRUCTIONS_KEY, VOICE_NAME_DEFAULT, VOICE_SKIP, voiceInstructions } from "../../voice-rules.js";
import { legacyToolProgress, stableAttachmentUrl, toolProgressFooter } from "../../source-context.js";
import { errorReply, logError } from "../../errors.js";
import { probeSandboxProfile, type SandboxProfile } from "../../sandbox-profile.js";
import { sendStoredFile } from './discord-storage.js';
import { S3StorageProvider } from '../../adapters/s3-storage.js';
import { requestTimings, savedTimingFooter } from "../../request-timing.js";
import { saveRequestTiming } from "../../timing-tools.js";
import {handleDiscordUi} from './discord-ui-interactions.js';
import type {UiDocument} from '../../ui/schema.js';
import {discordUi} from './discord-ui.js';
import { DiscordToolProgress } from './discord-tool-progress.js';
import { saveToolTrace } from '../../tool-trace.js';
import { handleToolTrace } from './discord-tool-trace.js';
import { CONFIRM_RECORD, handleConfirm, postConfirmation, showCodeRows, startCodeMaintenance } from '../../adapters/discord-code.js';
import { toolFooter, toolDisplayMode } from '../../presentation/tool-activity.js';
import type { ToolActivity } from '../../tool-activity.js';
import { discordPresentation, suppressLinkPreviews } from '../../presentation/discord.js';
import { fileBatches, runKey, startAttachLinkSweep } from '../../attach-file.js';
import { ReplyRenderer } from "../../reply-renderer.js";
import {
  Client, Events, GatewayIntentBits, Partials, ThreadAutoArchiveDuration, SlashCommandBuilder,
  MessageFlags, PermissionFlagsBits, ChannelType, ActivityType, ActionRowBuilder, ButtonBuilder, ButtonStyle, type ButtonInteraction,
  type ChatInputCommandInteraction, type MessageContextMenuCommandInteraction, type Interaction, type Message as DiscordMessage, type PartialMessage,
} from "discord.js";
import { MUTED_USERS_KEY, mutedUsers } from "../../muted-users.js";
import { GLOBAL_SETTINGS_SCOPE } from "../../usage-cost.js";
import { buildFileReportCommand, buildMessageApps, buildProCommand, buildStopCommand, CONTINUE_IN_WEB, buildToolCommands, buildUsageCommand, MESSAGE_APPS, messageAppText, setGuildCommands, usageReply } from "./discord-commands.js";
import { splitReply, type ChatGateway, type Incoming } from "../../bot.js";
import { PresenceUpdater } from "../../presence.js";
import type { Config } from "../../config.js";
import type { Message } from "../../domain.js";
import type { LLM } from "../../ports.js";
import { WorkspaceEngine } from "../../engine/engine.js";
import { EngineWorkspace, sandboxProviderFor } from "../../engine/workspace.js";
import type { DegradedRouting, WorkspacePorts } from "../../engine/ports.js";

export type { DegradedRouting };
import type { RuntimeStore } from "../../runtime-store.js";
import { serverSettingsSnapshot } from '../../server-settings.js';
import { UserLimitError, limitReply, usageView } from "../../user-limiter.js";
import { createUsageMeter, type UsageMeter } from "../../usage-meter.js";
import { webTranscriptKey, webTranscriptsEnabled } from "../../server-tools.js";
import { INBOX_TTL_MS, type InboxItem } from "../../inbox.js";
import { pageItems, type ServerListRow, type ServerPage } from "../../admin-panel.js";
import { ChannelAccess } from "../../channel-access.js";
import { TeamAdmins } from "../../team-admins.js";
import { discordTeamSource } from "./discord-team-source.js";
import { publishMessage, publishMessageDelete } from "../../run-events.js";
import { DiscordProProgress } from "./discord-pro-progress.js";
import { engineEvents } from "../../engine/event-log.js";
import type { EngineEnvelope } from "@slopbot/contracts";
import { ShareService, type ShareRule } from "../../shares.js";
import { discordChannelAccessSource, wireChannelAccessEvents } from "./discord-channel-access.js";
import { displayToolResult, type ToolArgs, ToolError, UncertainActionError, stableOperationId } from "../../tools.js";
import { WebReplies, asWebUser, webReplyKey } from "../../web-replies.js";
import { MemberDirectory } from "../../member-directory.js";
import { discordMemberSource } from "./discord-member-source.js";
import { discordWebReplies } from "./discord-web-replies.js";
import type { GuildMessageMention, MentionHistoryLine } from "./assistant-mentions.js";
import type { ApprovalButtonReply, DmPayload } from "./assistant-notifier.js";
import { isPrivateChannel, isDirectMessageChannel, directMessageChannel, discordChannelId } from "../../private-chat.js";
import { WebChatGateway } from "../../engine/web-chat-gateway.js";
import type { Directory } from "../../engine/api.js";

/** Slopbot state and services for one Discord server. All servers share one client. */
interface TranscriptChannel { id: string; name: string; enabled: boolean }

/** The top-level /inbox command. Lists the user's inbox items, or marks them done with done. Its own command, because /slopbot is at Discord's 25 subcommand limit. */
export function buildInboxCommand() {
  return new SlashCommandBuilder().setName("inbox").setDescription("See your Slopbot inbox in this server, or mark items done")
    .addStringOption(option => option.setName("done").setDescription("Item IDs to mark done, comma-separated, or all").setRequired(false))
    .addBooleanOption(option => option.setName("all").setDescription("Include items you marked done").setRequired(false));
}
/** The top-level /voice command. /slopbot takes only the first 24 tools, and the voice tool is not among them. It runs the voice tool. */
export function buildVoiceCommand() {
  return new SlashCommandBuilder().setName("voice").setDescription("Make Slopbot join your voice channel, leave it, show status, or set its voice")
    .addStringOption(option => option.setName("action").setDescription("What to do").setRequired(true).addChoices(...["join", "leave", "status", "style", "propose"].map(value => ({ name: value, value }))))
    .addStringOption(option => option.setName("reply").setDescription("For join: voice reads replies aloud (default), text posts them only").setRequired(false).addChoices({ name: "voice", value: "voice" }, { name: "text", value: "text" }))
    .addStringOption(option => option.setName("instructions").setDescription("For style or propose: describe the voice, or default").setRequired(false).setMaxLength(1000));
}
/** Discord allows 2000 characters per message. The inbox reply stays under this limit. */
const INBOX_REPLY_LIMIT = 1900;
const INBOX_LIST_SHOWN = 10;
/** One line per item: short ID, sender, age, summary and jump link. The summaries are cut when the reply is too long. */
function inboxReply(items: InboxItem[], server: string): string {
  if (!items.length) return "Your inbox is empty.";
  const rows = items.map(item => ({
    head: `\`${item.id.slice(0, 8)}\` from <@${item.sender}> · <t:${Math.floor(item.created_at / 1000)}:R> · `,
    summary: item.summary.replace(/\s+/g, " "),
    link: ` · https://discord.com/channels/${server}/${item.channel}/${item.sourceIds[0]}`,
  }));
  const fixed = rows.reduce((total, row) => total + row.head.length + row.link.length + 1, 0);
  const budget = Math.max(0, Math.floor((INBOX_REPLY_LIMIT - fixed) / rows.length));
  return rows.map(row => row.head + clipText(row.summary, budget) + row.link).join("\n");
}
function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  return max > 1 ? `${text.slice(0, max - 1)}…` : "";
}

export class DiscordServer implements ChatGateway {
  private readonly client: Client;
  readonly workspace: EngineWorkspace;
  private readonly renderer: ReplyRenderer;
  private readonly toolProgress = new DiscordToolProgress();
  private readonly proProgress = new DiscordProProgress();
  private readonly unlistenTools: () => void;
  private webReplies!: WebReplies;
  // Replies in private chats. They are saved in the database and never sent to Discord.
  private readonly chatGateway: WebChatGateway;
  private historyTimer: ReturnType<typeof setInterval> | undefined;
  private codeMaintenance: (() => void) | undefined;
  private attachSweep: (() => void) | undefined;
  private readonly objectStorage: S3StorageProvider | undefined;
  private voice: DiscordVoice | undefined;
  private mentionHook: ((message: GuildMessageMention) => Promise<void>) | undefined;
  private get bot() { return this.workspace.bot; }
  private get reminders() { return this.workspace.reminders; }
  private get schedules() { return this.workspace.schedules; }
  private get fixWatches() { return this.workspace.fixWatches; }
  private get uiRuntime() { return this.workspace.uiRuntime; }
  private get tools() { return this.workspace.tools; }
  private get mcp() { return this.workspace.mcp; }
  private get worker() { return this.workspace.worker; }
  private get limiter() { return this.workspace.limiter; }
  private get history() { return this.workspace.history; }
  private get attachQueue() { return this.workspace.attachQueue; }
  private get inbox() { return this.workspace.inbox; }
  private get channels() { return this.workspace.channels; }

  constructor(private readonly config: Config, private readonly store: RuntimeStore, llm: LLM, client: Client, readonly guildId: string, objectStorageProvider: S3StorageProvider | undefined, usage: UsageMeter = createUsageMeter(config, store), private readonly access: ChannelAccess = new ChannelAccess(discordChannelAccessSource(client)), private readonly members?: Pick<MemberDirectory, "profiles">, team?: Pick<TeamAdmins, "canEdit">, sandboxProfile?: SandboxProfile, private readonly degraded?: DegradedRouting) {
    this.client = client;
    this.objectStorage = objectStorageProvider;
    this.renderer = new ReplyRenderer(store, discordPresentation);
    const ports: WorkspacePorts = {
      directory: { canManage: async (user, server) => {
        const guild = await this.client.guilds.fetch(server);
        const member = await guild.members.fetch({ user, force: true });
        return member.permissions.has(PermissionFlagsBits.ManageGuild);
      } },
      gateway: this,
      validateChannel: (message, channel, parentOnly) => this.validateChannel(message, channel, parentOnly),
      reply: async (message, text, id) => { await this.reply(message, text, id); },
      typing: channel => this.typing(channel),
      findChannels: async (message, query) => {
        const guild = await this.client.guilds.fetch(guildId);
        const channels = await guild.channels.fetch();
        const found: string[] = [];
        for (const channel of channels.values()) {
          if (channel?.type !== ChannelType.GuildText || !channel.name.toLowerCase().includes(query.replace(/^#/, "").toLowerCase())) continue;
          try { await this.validateChannel(message, channel.id); found.push(`${channel.name}: <#${channel.id}>`); } catch (error) { if (!(error instanceof ToolError)) throw error; }
          if (found.length === 20) break;
        }
        return found.join("\n") || "No matching channels visible to you and Slopbot.";
      },
      taskThread: async message => {
        const channel = await this.client.channels.fetch(discordChannelId(message.channel));
        if (channel?.type !== ChannelType.GuildText || message.id.startsWith("command:")) return undefined;
        const source = await channel.messages.fetch(message.id);
        if (!source.hasThread) return undefined;
        const thread = (source.thread ?? await channel.threads.fetch(source.id));
        if (!thread || thread.ownerId !== this.client.user?.id) return undefined;
        return thread.id;
      },
      fetchHistory: async (channel, before, limit) => {
        const target = await this.client.channels.fetch(channel);
        if (!target || target.type !== ChannelType.GuildText || target.guildId !== guildId) throw new ToolError("Text channel unavailable");
        const batch = await target.messages.fetch({ limit, ...(before ? { before } : {}) });
        return [...batch.values()].sort((a, b) => a.id === b.id ? 0 : BigInt(a.id) > BigInt(b.id) ? -1 : 1)
          .map(message => this.normalize(message));
      },
      fetchMessage: async (channelId, id) => {
        const channel = await this.client.channels.fetch(discordChannelId(channelId));
        if (!channel || !channel.isTextBased() || !("messages" in channel)) throw new ToolError("Source channel unavailable");
        return this.normalize(await channel.messages.fetch(id));
      },
      imageAttachments: async (channelId, messageId) => {
        const channel = await this.client.channels.fetch(channelId);
        if (!channel || !channel.isTextBased() || !("messages" in channel)) return undefined;
        const message = await channel.messages.fetch(messageId);
        return [...message.attachments.values()].map(item => ({ name: item.name ?? "", url: item.url, ...(item.contentType ? { contentType: item.contentType } : {}) }));
      },
      sendStoredFile: (context, file, bytes) => sendStoredFile(this.client, context, file, bytes),
      reminderChannel: message => message.source === 'voice' ? this.voice?.taskParent(message.channel) : undefined,
      registerTools: tools => {
      this.webReplies = new WebReplies({
        store, discord: discordWebReplies(client), access, limiter: usage.limiter, secret: webReplyKey(),
        enabled: parent => webTranscriptsEnabled(store, guildId, parent),
        accepts: channel => this.bot.accepts(guildId, channel),
      });
      // Voice posts transcripts through webReplies, so it is made after webReplies.
      if (config.voice) {
        this.voice = new DiscordVoice(client, guildId, config, this.webReplies, usage, user => Boolean(mutedUsers(store.setting(guildId, MUTED_USERS_KEY))[user]), () => voiceInstructions(store.setting(guildId, VOICE_INSTRUCTIONS_KEY) as string | undefined, config.voice?.instructions, (config.voice?.voice ?? VOICE_NAME_DEFAULT) !== VOICE_NAME_DEFAULT), value => store.setSetting(guildId, VOICE_INSTRUCTIONS_KEY, value), undefined, undefined, this.degraded?.router);
        this.voice.register(tools);
        this.voice.onSession = (channel, previous) => { if (previous) this.bot.closeVoiceChannel(previous); if (channel) this.bot.openVoiceChannel(guildId, channel); };
      }
      },
    };
    this.workspace = new EngineWorkspace(config, store, llm, guildId, objectStorageProvider, usage, access, team, sandboxProfile, degraded, ports);
    this.unlistenTools = engineEvents.listen(envelope => this.toolStatus(envelope));
    this.chatGateway = new WebChatGateway(store, guildId, { queue: this.workspace.attachQueue, storage: objectStorageProvider ?? new LocalDiskStorage() }, message => this.webChatReplied?.(message));
  }
  /** Reopens a private chat of this server, for a Discord DM routed here. The chat service uses the Workspace. */
  openChat(channel: string): void { this.workspace.openChat(channel); }
  /** Starts work for this server after the client is ready. */
  async ready(botUser: string): Promise<void> {
    await this.store.setSetting(this.guildId, "context_bot_author", botUser);
    if (!this.channels.length) console.warn(`No channels configured for server ${this.guildId}. Use /slopbot channels action:add channel:<channel> to enable replies.`);
    void this.workspace.purgeAndIndex().catch(error => logError("Database startup indexing failed", error, { server: this.guildId }));
    void this.hydrateAuthors().catch(error => logError("Author-name refresh unavailable; names will fill from new messages.", error, { server: this.guildId }));
    // Reopens the private chats of this server, so a restart keeps them answering.
    for (const channel of await this.store.liveWebChatChannels(this.guildId)) this.bot.openPrivateChat(this.guildId, channel);
    this.worker.start();
    this.codeMaintenance = startCodeMaintenance(this.store, this.guildId);
    this.attachSweep = startAttachLinkSweep(this.store, this.objectStorage, this.guildId);
    const sync = () => { for (const channel of this.channels) void this.history.start(channel).catch(error => logError("History import startup failed", error, { server: this.guildId })); };
    this.reminders.start();
    this.schedules.start();
    this.fixWatches?.start();
    sync(); this.historyTimer = setInterval(sync, 60000);
    void this.registerCommands().catch(error => logError("Could not register /slopbot, /usage, /stop, /inbox, /file-report, /voice and message app commands. Check application command permissions.", error, { server: this.guildId }));
  }
  interaction(interaction: Interaction): void {
    const scope = !interaction.guildId && interaction.channelId ? { server: this.guildId, channel: directMessageChannel(interaction.channelId) } : undefined;
    if ((interaction.isButton() || interaction.isStringSelectMenu()) && interaction.customId.startsWith('slopui:')) {
      void handleDiscordUi(interaction,this.uiRuntime,scope).catch(error => logError('UI interaction display failed.', error));
    }
    if (interaction.isChatInputCommand() && (interaction.commandName === "slopbot" || interaction.commandName === "voice")) void this.command(interaction).catch(error => logError("Command failed.", error));
    if (interaction.isChatInputCommand() && interaction.commandName === "file-report") void this.command(interaction).catch(error => logError("Command failed.", error));
    if (interaction.isChatInputCommand() && interaction.commandName === "usage") void this.usageCommand(interaction).catch(error => logError("Command failed.", error));
    if (interaction.isButton() && interaction.customId.startsWith("slopstop:")) void this.continueButton(interaction).catch(error => logError("Continue button failed.", error));
    if (interaction.isButton() && interaction.customId.startsWith("slopvoice:")) void this.voice?.button(interaction).catch(error => logError("Voice button failed.", error));
    if (interaction.isButton() && (interaction.customId.startsWith("sloptrace:") || interaction.customId.startsWith("sloptracepage:"))) void handleToolTrace(interaction, this.store, message => this.validateChannel(message, message.channel), scope).catch(error => logError("Tool trace button failed.", error));
    if (interaction.isButton() && interaction.customId.startsWith("slopconfirm:")) void handleConfirm(interaction, this.store, this.tools, scope, note => this.resumeConfirmed(note)).catch(error => logError("Confirm button failed.", error));
    if (interaction.isChatInputCommand() && interaction.commandName === "pro") void this.proCommand(interaction).catch(error => logError("Command failed.", error));
    if (interaction.isChatInputCommand() && interaction.commandName === "stop") void this.stopCommand(interaction).catch(error => logError("Command failed.", error));
    if (interaction.isChatInputCommand() && interaction.commandName === "inbox") void this.inboxCommand(interaction).catch(error => logError("Command failed.", error));
    if (interaction.isMessageContextMenuCommand() && interaction.commandName === CONTINUE_IN_WEB) void this.continueInWeb(interaction).catch(error => logError("Command failed.", error));
    if (interaction.isMessageContextMenuCommand() && interaction.commandName in MESSAGE_APPS) void this.messageApp(interaction).catch(error => logError("Command failed.", error));
  }
  /** Starts a model turn with the outcome of a confirmed call. The note is saved, then queued on its channel like a request. */
  private async resumeConfirmed(note: Message): Promise<void> {
    await this.store.ingest({ ...note, addressed: false });
    await this.worker.enqueue({ ...note, addressed: true });
  }
  /** Tool progress for a run: voice and Discord status messages, from the tool.status events of this server. Web chats show tool progress in their own stream. */
  private toolStatus(envelope: EngineEnvelope): void {
    const { conversation, event } = envelope;
    if (event.type === "pro.status" || event.type === "turn.end") return this.proStatus(envelope);
    if (event.type !== "tool.status" || conversation.server !== this.guildId) return;
    if (isPrivateChannel(conversation.channel) && !isDirectMessageChannel(conversation.channel)) return;
    if (!this.bot.accepts(conversation.server, conversation.channel)) return;
    if (event.status === "running") this.voice?.toolStarted(conversation.channel, event.name);
    // A run_tools_code program stopped at a call that needs Confirm. Its pending record is already saved.
    if (event.parent && event.status === "rejected" && event.reason?.includes("confirmation_required")) void this.postCodeConfirmation(conversation.channel, event.turn, event.call);
    const activity: ToolActivity = {
      id: event.call, name: event.name, status: event.status,
      ...(event.input && typeof event.input === "object" && !Array.isArray(event.input) ? { arguments: event.input as ToolArgs } : {}),
      ...(event.reason ? { reason: event.reason } : {}),
      ...(event.code !== undefined ? { code: event.code } : {}),
      ...(event.parent !== undefined ? { parentId: event.parent } : {}),
      ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
    };
    // Called before any await, so the status message of a request is updated in event order and cleared after its last update.
    void this.toolProgress.update(JSON.stringify([conversation.server, conversation.channel, event.turn]), activity, async content => {
      const channel = await this.client.channels.fetch(discordChannelId(conversation.channel));
      if (!channel?.isTextBased() || !channel.isSendable()) throw new ToolError("Status channel unavailable");
      return await channel.send({content,embeds:[{footer:{text:toolProgressFooter}}],...(!event.turn.startsWith("task-seed:") && !event.turn.startsWith("command:") ? {reply:{messageReference:event.turn,failIfNotExists:false}} : {}),allowedMentions:{parse:[],repliedUser:false}});
    }).catch(error => logError("tool_status_display_failed", error, { stage: "Discord tool status", server: conversation.server, channel: conversation.channel, messageId: event.turn, tool: event.name }, true));
  }
  /** The Pro status message of a run: posted on its first pro.status, edited later, ended when the answer is posted (reply) or the turn fails. */
  private proStatus({ conversation, event }: EngineEnvelope): void {
    if ((event.type !== "pro.status" && event.type !== "turn.end") || conversation.server !== this.guildId) return;
    if (isPrivateChannel(conversation.channel) && !isDirectMessageChannel(conversation.channel)) return;
    if (!this.bot.accepts(conversation.server, conversation.channel)) return;
    const key = JSON.stringify([conversation.server, conversation.channel, event.turn]);
    if (event.type === "turn.end") {
      if (event.status !== "done") void this.proProgress.finish(key, "Pro · stopped");
      return;
    }
    void this.proProgress.update(key, event, async content => {
      const channel = await this.client.channels.fetch(discordChannelId(conversation.channel));
      if (!channel?.isTextBased() || !channel.isSendable()) throw new ToolError("Status channel unavailable");
      return await channel.send({ content, allowedMentions: { parse: [], repliedUser: false } });
    }).catch(error => logError("pro_status_display_failed", error, { stage: "Discord Pro status", server: conversation.server, channel: conversation.channel, messageId: event.turn }, true));
  }
  /**
   * The /pro command. The bot quotes the prompt in the channel, then Slopbot gets it as a Pro request from the user who ran
   * the command, replying to that quote. The normal channel rules, mutes and usage limit apply.
   */
  private async proCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (interaction.guildId !== this.guildId) return;
    if (!this.bot.accepts(this.guildId, interaction.channelId)) {
      await interaction.reply({ content: "Slopbot does not reply in this channel. An admin can add it with /slopbot channels.", flags: MessageFlags.Ephemeral });
      return;
    }
    const limit = await this.limiter.check(interaction.user.id);
    if (!limit.allowed) {
      await interaction.reply({ content: limitReply(limit.resetAt), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
      return;
    }
    // A muted user gets no answer and no notice, like a muted message. The command looks accepted.
    if (mutedUsers(this.store.setting(this.guildId, MUTED_USERS_KEY))[interaction.user.id]) {
      await interaction.reply({ content: "Slopbot is on it.", flags: MessageFlags.Ephemeral });
      return;
    }
    const prompt = interaction.options.getString("prompt", true);
    try {
      const quote = await interaction.reply({ content: `**Pro:** ${prompt}`.slice(0, 2000), allowedMentions: { parse: [] }, fetchReply: true });
      const member = interaction.member && "displayName" in interaction.member ? interaction.member.displayName : undefined;
      const incoming: Incoming = {
        id: `app:${interaction.id}`, server: this.guildId, channel: interaction.channelId, author: interaction.user.id,
        authorName: member ?? interaction.user.globalName ?? interaction.user.username,
        authorAliases: [interaction.user.username, ...(interaction.user.globalName ? [interaction.user.globalName] : [])],
        text: prompt, replyTo: quote.id, timestamp: interaction.createdTimestamp, pro: true,
        botAuthor: false, mentionsBot: true, repliesToBot: false,
      };
      await this.bot.receive(incoming);
    } catch (error) {
      logError("command_failed", error, { stage: "pro command", server: this.guildId, messageId: interaction.id });
      await interaction.followUp({ content: errorReply(error), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => {});
    }
  }
  /** Posts Confirm and Cancel for a stopped run_tools_code call. Only the pending record of that call is read. */
  private async postCodeConfirmation(channelId: string, turn: string, call: string): Promise<void> {
    try {
      const pending = await this.store.record(this.guildId, CONFIRM_RECORD, call);
      const value = pending?.value as { done?: boolean; name?: unknown; arguments?: unknown; author?: unknown } | undefined;
      if (!value || value.done === true || typeof value.name !== "string" || typeof value.author !== "string") return;
      const channel = await this.client.channels.fetch(discordChannelId(channelId));
      if (!channel?.isTextBased() || !channel.isSendable()) throw new ToolError("Channel cannot receive confirmations");
      await postConfirmation(channel, { name: value.name, arguments: (value.arguments ?? {}) as ToolArgs, operationId: call, parentOperationId: call }, value.author);
    } catch (error) { logError("code_confirmation_post_failed", error, { stage: "confirmation", server: this.guildId, channel: channelId, messageId: turn }, true); }
  }
  messageCreate(message: DiscordMessage): void { void this.receive(message).catch(error => logError("Discord event failed. Check channel permissions.", error)); }
  /** Runs for each guild message that mentions users. The hook is fire-and-forget. */
  setMentionHook(hook: (message: GuildMessageMention) => Promise<void>): void { this.mentionHook = hook; }
  messageUpdate(updated: DiscordMessage | PartialMessage): void {
    void (async () => {
      const channel = updated.guildId ? updated.channelId : directMessageChannel(updated.channelId);
      if (!this.bot.accepts(updated.guildId ?? this.guildId, channel)) return;
      const message = updated.partial ? await updated.fetch() : updated;
      const normalized = this.normalize(message);
      await this.store.revise(normalized);
      if (!normalized.transient) await publishMessage(this.store, normalized, undefined, this.members).catch(error => logError("web_transcript_publish_failed", error, { server: this.guildId }, true));
    })().catch(error => logError("Could not update edited message context.", error));
  }
  messageDelete(message: { guildId: string | null; channelId: string; id: string }): void {
    const server = message.guildId ?? this.guildId, channel = message.guildId ? message.channelId : directMessageChannel(message.channelId);
    if (this.bot.accepts(server, channel)) void this.store.remove(server, channel, message.id).then(() => publishMessageDelete(server, channel, message.id)).catch(error => logError("discord_message_delete_failed", error, { messageId: message.id }));
  }
  private async validateChannel(message: Message, channelId: string, parentOnly = false): Promise<void> {
    // A private chat may use only its own channel. A Discord message may never use a private chat.
    if (isPrivateChannel(channelId) || isPrivateChannel(message.channel)) {
      if (channelId !== message.channel || !isPrivateChannel(channelId)) throw new ToolError("Choose a text channel in this server.");
      return;
    }
    const channel = await this.client.channels.fetch(channelId);
    // A voice channel's own text chat counts while a voice session is live there, for requests made in it.
    const liveVoiceChat = channel?.type === ChannelType.GuildVoice && channelId === message.channel && this.bot.accepts(message.server, channelId);
    if (!channel || !(channel.type === ChannelType.GuildText || liveVoiceChat || (!parentOnly && channel.isThread())) || channel.guildId !== message.server || message.server !== this.guildId) throw new ToolError("Choose a text channel in this server.");
    const guild = await this.client.guilds.fetch(message.server);
    const member = await guild.members.fetch({ user: message.author, force: true });
    const bot = await guild.members.fetchMe();
    const permission = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];
    if (!channel.permissionsFor(member)?.has(permission) || !channel.permissionsFor(bot)?.has(permission)) throw new ToolError("Both you and Slopbot need View Channel and Read Message History permission.");
  }
  private async registerCommands(): Promise<void> {
    const guild = await this.client.guilds.fetch(this.guildId);
    // set() replaces the whole list, so commands from older versions are removed.
    // /usage is a separate command, so /slopbot stays as it is.
    await setGuildCommands(guild, runOnly => [buildToolCommands(this.tools, { runOnly }).toJSON(), buildUsageCommand().toJSON(), buildProCommand().toJSON(), buildStopCommand().toJSON(), buildInboxCommand().toJSON(), ...(this.config.operations ? [buildFileReportCommand().toJSON()] : []), buildVoiceCommand().toJSON(), ...buildMessageApps().map(app => app.toJSON())]);
    // Slopbot registers no global commands. Old global commands stay visible and fail, so remove them.
    const global = await this.client.application?.commands.fetch();
    if (global?.size) await this.client.application!.commands.set([]);
  }
  /**
   * A message command from the Apps menu. Slopbot gets it as a request from the user who clicked,
   * so the normal limits, mutes and channel rules apply. The answer replies to the target message.
   */
  private async messageApp(interaction: MessageContextMenuCommandInteraction): Promise<void> {
    if (interaction.guildId !== this.guildId) return;
    if (!this.bot.accepts(this.guildId, interaction.channelId)) {
      await interaction.reply({ content: "Slopbot does not reply in this channel. An admin can add it with /slopbot channels.", flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.reply({ content: "Slopbot is on it.", flags: MessageFlags.Ephemeral });
    try {
      const target = interaction.targetMessage;
      const source = { ...this.normalize(target), addressed: false };
      await this.store.ingest(source);
      const member = interaction.member && "displayName" in interaction.member ? interaction.member.displayName : undefined;
      const incoming: Incoming = {
        id: `app:${interaction.id}`, server: this.guildId, channel: interaction.channelId, author: interaction.user.id,
        authorName: member ?? interaction.user.globalName ?? interaction.user.username,
        authorAliases: [interaction.user.username, ...(interaction.user.globalName ? [interaction.user.globalName] : [])],
        text: messageAppText(interaction.commandName, source.authorName ?? source.author, source.text),
        replyTo: target.id, timestamp: interaction.createdTimestamp,
        botAuthor: false, mentionsBot: true, repliesToBot: false,
      };
      await this.bot.receive(incoming);
    } catch (error) {
      logError("command_failed", error, { stage: "message app", server: this.guildId, messageId: interaction.id });
      await interaction.editReply({ content: errorReply(error), allowedMentions: { parse: [] } });
    }
  }
  /** The "Continue in Slopbot web" message command. Makes a private web chat with the message and sends a private link to it. */
  private async continueInWeb(interaction: MessageContextMenuCommandInteraction): Promise<void> {
    if (interaction.guildId !== this.guildId) return;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      if (!this.webChat) throw new ToolError("The Slopbot website is not set up for this bot.");
      const url = await this.webChat.continueMessage(interaction.user.id, this.guildId, this.normalize(interaction.targetMessage));
      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setURL(url).setLabel("Open in Slopbot web").setStyle(ButtonStyle.Link));
      await interaction.editReply({ content: "A private chat with this message is ready.", components: [row], allowedMentions: { parse: [] } });
    } catch (error) {
      logError("command_failed", error, { stage: "continue in web", server: this.guildId, messageId: interaction.id });
      await interaction.editReply({ content: errorReply(error), allowedMentions: { parse: [] } });
    }
  }
  /** Set by discord-main when the website runs. Makes a private web chat from a message and gives its link. */
  webChat: { continueMessage(user: string, server: string, source: Message): Promise<string> } | undefined;
  /** Set by the adapter. Called after a private web chat reply is saved (chat titles). */
  webChatReplied: ((message: Message) => Promise<void> | void) | undefined;
  /** Stops responses in a channel. The web console calls it too. Returns the stopped job IDs. */
  async stopResponses(channel: string, user: string, manager: boolean): Promise<string[]> {
    return this.workspace.stop(channel, user, manager);
  }
  /** The /stop command. A public reply; a stop shows a Continue button. */
  private async stopCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (interaction.guildId !== this.guildId) return;
    // Public, so the channel sees that a response was stopped.
    await interaction.deferReply();
    try {
      const manager = interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ?? false;
      const stopped = await this.stopResponses(interaction.channelId, interaction.user.id, manager);
      if (!stopped.length) { await interaction.editReply({ content: "No response to stop. You can stop only the responses that you started.", allowedMentions: { parse: [] } }); return; }
      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(`slopstop:${stopped[0]}`).setLabel("Continue").setStyle(ButtonStyle.Primary));
      await interaction.editReply({ content: "Slopbot's response was interrupted. Continue?", components: [row], allowedMentions: { parse: [] } });
    } catch (error) {
      logError("command_failed", error, { stage: "stop command", server: this.guildId, messageId: interaction.id });
      await interaction.editReply({ content: errorReply(error), allowedMentions: { parse: [] } });
    }
  }
  /** The Continue button of a stop notice. Continues the stopped response from its recorded progress. */
  private async continueButton(interaction: ButtonInteraction): Promise<void> {
    if (interaction.guildId !== this.guildId) return;
    const jobId = interaction.customId.slice("slopstop:".length);
    const manager = interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ?? false;
    const resumed = await this.bot.resume(this.guildId, interaction.channelId, jobId, interaction.user.id, await this.workspace.stopAdmin(interaction.user.id, manager));
    if (!resumed) { await interaction.reply({ content: "This response cannot continue. You can continue only the responses that you started.", flags: MessageFlags.Ephemeral }); return; }
    await interaction.update({ content: "Slopbot's response was interrupted. Continued.", components: [] });
  }
  /** The /inbox command. Ephemeral. Lists the newest 10 items, or marks items done by their 8-character ID prefixes. */
  private async inboxCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (interaction.guildId !== this.guildId) return;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const user = interaction.user.id;
      const done = interaction.options.getString("done");
      let content: string;
      if (done !== null) {
        const tokens = done.split(",").map(part => part.trim()).filter(Boolean);
        // Each prefix maps to the full ID of an open item. Unknown prefixes are ignored.
        const open = await this.inbox.list(this.guildId, user, false);
        const ids: string[] | "all" = tokens.some(token => token.toLowerCase() === "all") ? "all" : [...new Set(open.filter(item => tokens.some(token => item.id.startsWith(token))).map(item => item.id))];
        const count = ids === "all" || ids.length ? await this.inbox.done(this.guildId, user, ids) : 0;
        content = `Marked ${count} ${count === 1 ? "item" : "items"} done.`;
      } else {
        const items = (await this.inbox.list(this.guildId, user, interaction.options.getBoolean("all") === true)).slice(0, INBOX_LIST_SHOWN);
        content = inboxReply(items, this.guildId);
      }
      await interaction.editReply({ content, allowedMentions: { parse: [] } });
    } catch (error) {
      logError("command_failed", error, { stage: "inbox command", server: this.guildId, messageId: interaction.id });
      await interaction.editReply({ content: errorReply(error), allowedMentions: { parse: [] } });
    }
  }
  /**
   * The /usage command. Read-only, so it never checks the UserLimiter gate: a user over the limit
   * still sees their usage and can use a banked reset. Do not add a limiter check here.
   */
  private async usageCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (interaction.guildId !== this.guildId) return;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const reply = await usageReply(this.limiter, interaction.user.id, interaction.options.getString("reset"));
      await interaction.editReply({ ...(reply.content ? { content: reply.content } : {}), embeds: reply.embeds, allowedMentions: { parse: [] } });
    } catch (error) {
      logError("command_failed", error, { stage: "usage command", server: this.guildId, messageId: interaction.id });
      await interaction.editReply({ content: errorReply(error), allowedMentions: { parse: [] } });
    }
  }
  private async command(interaction: ChatInputCommandInteraction): Promise<void> {
    if (interaction.guildId !== this.guildId) return;
    let ephemeral = true;
    try {
      const subcommand = interaction.commandName === "voice" ? "voice" : interaction.commandName === "file-report" ? "file_report" : interaction.options.getSubcommand();
      const name = subcommand === "run" ? interaction.options.getString("tool", true) : subcommand;
      const definition = this.tools.definitions().find(tool => tool.name === name);
      const args = subcommand === "run" ? JSON.parse(interaction.options.getString("arguments") ?? "{}") : { action: interaction.options.getString("action") ?? "get" };
      ephemeral = !definition?.publicResult?.(args);
    } catch { /* Malformed requests receive private errors. */ }
    await interaction.deferReply(ephemeral ? { flags: MessageFlags.Ephemeral } : {});
    try {
      const subcommand = interaction.commandName === "voice" ? "voice" : interaction.commandName === "file-report" ? "file_report" : interaction.options.getSubcommand();
      const name = subcommand === "run" ? interaction.options.getString("tool", true) : subcommand;
      const definition = this.tools.definitions().find(tool => tool.name === name);
      if (!definition) throw new ToolError("Unknown Slopbot tool");
      // The usage tool stays available over the limit, so a user can see their spend and use a reset.
      if (name !== "usage") { const limit = await this.limiter.check(interaction.user.id); if (!limit.allowed) throw new UserLimitError(limit.resetAt); }
      let args: Record<string, unknown> = {};
      if (subcommand === "run") {
        let parsed: unknown;
        try { parsed = JSON.parse(interaction.options.getString("arguments") ?? "{}"); } catch { throw new ToolError("Arguments must be a JSON object"); }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new ToolError("Arguments must be a JSON object");
        args = Object.fromEntries(Object.entries(parsed));
      }
      for (const [key, field] of subcommand === "run" ? [] : Object.entries(definition.fields)) {
        const value = field.type === "boolean" ? interaction.options.getBoolean(key) : field.type === "integer" ? interaction.options.getInteger(key) : field.type === "channel" ? interaction.options.getChannel(key)?.id : interaction.options.getString(key);
        if (value !== undefined && value !== null) {
          if (field.type === "json") { try { args[key] = JSON.parse(String(value)); } catch { throw new ToolError(`Invalid JSON: ${key}`); } }
          else args[key] = value;
        }
      }
      const displayName = interaction.inCachedGuild() ? interaction.member.displayName : interaction.user.globalName ?? interaction.user.username;
      const message: Message = { authorName: displayName, authorAliases: [interaction.user.username, ...(interaction.user.globalName ? [interaction.user.globalName] : [])], authorIdentity: { discord_handle: interaction.user.username, discord_name: interaction.user.globalName ?? interaction.user.username, server_nickname: displayName, server_name: interaction.guild?.name ?? "" }, id: `command:${interaction.id}`, server: interaction.guildId, channel: interaction.channelId, author: interaction.user.id, text: `/slopbot ${name} ${JSON.stringify(args)}`, addressed: false, timestamp: Date.now() };
      if (definition.access === "member" && !this.bot.accepts(message.server, message.channel)) throw new ToolError("Use this tool in a configured channel or task thread.");
      if (this.bot.accepts(message.server, message.channel)) await this.store.ingest(message);
      const output = await this.tools.invokeResult(message, name, args, `command:${interaction.id}`, "command");
      const result = displayToolResult(output);
      const parts = splitReply(result);
      const previewFlags = suppressLinkPreviews(result) ? MessageFlags.SuppressEmbeds : 0;
      await interaction.editReply({ content: parts[0] ?? "Done.", ...(previewFlags ? { flags: MessageFlags.SuppressEmbeds } : {}), allowedMentions: { parse: [] } });
      for (const content of parts.slice(1)) await interaction.followUp({ content, flags: previewFlags | (ephemeral ? MessageFlags.Ephemeral : 0), allowedMentions: { parse: [] } });
      if(output.ui){const state=await this.uiRuntime.prepare(message,output.ui,interaction.id);const payload=discordUi(output.ui,state.id,state.revision);await interaction.followUp({...payload,flags:[...('flags' in payload?payload.flags:[]),...(ephemeral?['Ephemeral' as const]:[])],allowedMentions:{parse:[]}});}
    } catch (error) {
      if (error instanceof UserLimitError) { await interaction.editReply({ content: limitReply(error.resetAt), allowedMentions: { parse: [] } }); return; }
      logError("command_failed", error, { stage: "slash command", server: this.guildId, messageId: interaction.id });
      await interaction.editReply({content: errorReply(error), allowedMentions: {parse: []}});
    }
  }
  private async hydrateAuthors(): Promise<void> {
    const guild = await this.client.guilds.fetch(this.guildId);
    const authors = (await this.store.knownAuthors(this.guildId)).filter(item => /^\d{17,20}$/.test(item.author));
    let refreshed = 0;
    for (let offset = 0; offset < authors.length; offset += 4) {
      const results = await Promise.allSettled(authors.slice(offset, offset + 4).map(async ({ author }) => {
        const member = await guild.members.fetch(author).catch(() => undefined);
        const user = member?.user ?? await this.client.users.fetch(author);
        await this.store.identifyAuthor(this.guildId, author, [member?.displayName ?? user.globalName ?? user.username, user.username, ...(user.globalName ? [user.globalName] : [])], user.bot, { discord_handle: user.username, discord_name: user.globalName ?? user.username, server_nickname: member?.displayName ?? user.username, server_name: guild.name });
      }));
      refreshed += results.filter(result => result.status === "fulfilled").length;
    }
    console.log(`Author names refreshed: ${refreshed}/${authors.length}; unresolved names can be supplied with Discord mentions.`);
  }
  private normalize(message: DiscordMessage): Message {
    const id = this.client.user?.id;
    const text = id ? message.content.replace(new RegExp(`<@!?${id}>`, "g"), "").trim() : message.content;
    const attachments: import("../../domain.js").Attachment[] = [...message.attachments.values()].map(item => ({ name: item.name ?? "file", url: item.url, size: item.size, ...(item.contentType ? { contentType: item.contentType } : {}) }));
    for (const embed of message.embeds) {
      const media = embed.image ?? embed.thumbnail;
      const url = media?.url ?? media?.proxyURL;
      if (url && /\.(gif|png|jpe?g|webp)(?:\?|$)/i.test(url) && !attachments.some(item => item.url === url)) attachments.push({ name: new URL(url).pathname.split('/').pop() ?? 'image.gif', url, size: 0, preview: true });
    }
    const embedText = message.author.bot || message.webhookId
      ? message.embeds.filter(embed => !embed.data?.type || embed.data.type === "rich").map(embed => [embed.title, embed.description, ...embed.fields.map(field => `${field.name}: ${field.value}`)].filter(Boolean).join("\n")).filter(Boolean).join("\n").slice(0, 12000)
      : "";
    const media = attachments.map(item => `[Attachment ${item.name}, type ${'contentType' in item ? item.contentType : 'unknown'}: ${stableAttachmentUrl(item.url)}; content not inspected]`).join("\n");
    const normalized: Message = { attachments, id: message.id, server: message.guildId ?? this.guildId, channel: message.guildId ? message.channelId : directMessageChannel(message.channelId), surface: message.guildId ? "discord" : "discord-dm", author: message.author.id, authorName: message.member?.displayName ?? message.author.globalName ?? message.author.username, authorAliases: [message.author.username, ...(message.author.globalName ? [message.author.globalName] : [])], isBot: message.author.bot || Boolean(message.webhookId), authorIdentity: { discord_handle: message.author.username, discord_name: message.author.globalName ?? message.author.username, server_nickname: message.member?.displayName ?? message.author.username, server_name: message.guild?.name ?? "" }, text: [text, embedText, media].filter(Boolean).join("\n"), timestamp: message.createdTimestamp, revisionTimestamp: message.editedTimestamp ?? message.createdTimestamp,
      ...(message.reference?.messageId ? { replyTo: message.reference.messageId } : {}) };
    const ownProgress = message.author.id === this.client.user?.id && (message.embeds.some(embed => embed.footer?.text === toolProgressFooter) || legacyToolProgress(normalized));
    return ownProgress ? { ...normalized, transient: true } : normalized;
  }
  private async receive(message: DiscordMessage): Promise<void> {
    const channel = message.guildId ? message.channelId : directMessageChannel(message.channelId);
    if (!this.bot.accepts(message.guildId ?? this.guildId, channel)) return;
    if (message.author.id === this.client.user?.id) return this.receiveOwn(message);
    const live = this.normalize(message);
    if (message.guildId && message.mentions.users.size > 0 && this.mentionHook) {
      const mention: GuildMessageMention = { server: live.server, channel: live.channel, messageId: message.id, author: live.author, authorIsBot: message.author.bot || Boolean(message.webhookId), text: live.text, mentionedUserIds: [...message.mentions.users.keys()], isDm: false };
      void this.mentionHook(mention).catch(error => logError("assistant_mention_failed", error, { stage: "assistant mention", server: live.server, channel: live.channel, messageId: message.id }, true));
    }
    // Not awaited: a member lookup must not delay the reply.
    if (!live.transient) void publishMessage(this.store, live, undefined, this.members).catch(error => logError("web_transcript_publish_failed", error, { server: this.guildId }, true));
    const timingScope = { server: live.server, channel: live.channel, id: message.id };
    requestTimings.begin(timingScope); requestTimings.start(timingScope, "references");
    await requestTimings.withScope(timingScope, () => this.receiveScoped(message, timingScope));
  }
  /** Slopbot's own messages are ignored, except a bot web reply whose exact returned ID matched. */
  private async receiveOwn(message: DiscordMessage): Promise<void> {
    const server = message.guildId!, channel = message.channelId;
    const web = await this.webReplies.origin({ server, channel, id: message.id }).catch(error => {
      logError("web_reply_origin_failed", error, { stage: "web reply origin", server, channel, messageId: message.id }, true);
      return undefined;
    });
    if (!web) return;
    const base: Incoming = { ...this.normalize(message), botAuthor: false, mentionsBot: this.client.user ? message.mentions.users.has(this.client.user.id) : false, repliesToBot: false };
    await this.bot.receive(asWebUser(base, web));
  }
  private async receiveScoped(message: DiscordMessage, timingScope: { server: string; channel: string; id: string }): Promise<void> {
    let repliesToBot = false;
    let referenced = message;
    const visited = new Set<string>();
    for (let depth = 0; depth < 4 && referenced.reference?.messageId; depth++) {
      if ((referenced.reference.channelId ?? message.channelId) !== message.channelId || visited.has(referenced.reference.messageId)) break;
      visited.add(referenced.reference.messageId);
      try {
        const reference = await requestTimings.wait("Discord reference fetch", () => referenced.fetchReference());
        if (reference.guildId !== message.guildId || reference.channelId !== message.channelId) break;
        if (depth === 0) repliesToBot = reference.author.id === this.client.user?.id;
        const source = { ...this.normalize(reference), addressed: false };
        await this.store.ingest(source);
        await this.store.revise(source);
        referenced = reference;
      } catch { break; } // Missing references grant no access.
    }
    const base: Incoming = { ...this.normalize(message), botAuthor: message.author.bot || Boolean(message.webhookId), mentionsBot: this.client.user ? message.mentions.users.has(this.client.user.id) : false, repliesToBot, ...(message.channel?.isThread() && message.channel.parentId ? { parentChannel: message.channel.parentId } : {}), ...(!message.guildId ? { addressed: true } : {}) };
    // Only the exact ID that Slopbot's web post returned counts as the user. The event waits up to 10 s for that post.
    const web = message.webhookId && message.guildId ? await requestTimings.wait("web reply origin", () => this.webReplies.origin({ server: message.guildId!, channel: message.channelId, id: message.id, webhookId: message.webhookId! }).catch(error => {
      logError("web_reply_origin_failed", error, { stage: "web reply origin", server: message.guildId!, channel: message.channelId, messageId: message.id }, true);
      return undefined;
    })) : undefined;
    const incoming: Incoming = web ? asWebUser(base, web) : base;
    requestTimings.end(timingScope, "references");
    await this.bot.receive(incoming);
  }
  async react(message: Message, emoji: string): Promise<void> {
    if (isPrivateChannel(message.channel)) return this.chatGateway.react();
    if (!this.bot.accepts(message.server, message.channel)) return;
    const channel = await requestTimings.wait("reaction channel fetch", () => this.client.channels.fetch(discordChannelId(message.channel)));
    if (!channel || !channel.isTextBased() || !("messages" in channel)) return;
    const target = await requestTimings.wait("reaction message fetch", () => channel.messages.fetch(message.id));
    if (target.guildId !== message.server || target.author.id === this.client.user?.id) return;
    await requestTimings.wait("Discord reaction", () => target.react(emoji));
  }
  replySaved(message: Message): void {
    if (isPrivateChannel(message.channel) && !isDirectMessageChannel(message.channel)) this.chatGateway.replySaved(message);
  }
  async reply(message: Message, text: string, deliveryId?: string, activity: readonly ToolActivity[] = [], ui?: UiDocument): Promise<readonly Message[]> {
    if (isPrivateChannel(message.channel) && !isDirectMessageChannel(message.channel)) return this.chatGateway.reply(message, text, deliveryId, activity, ui);
    requestTimings.begin(message, true);
    requestTimings.start(message, "delivery");
    let delivered = false;
    const outputs: Message[] = [];
    try {
    if (!this.bot.accepts(message.server, message.channel)) throw new ToolError("Channel was disabled before sending");
    // A skipped voice turn posts nothing: no send, no delivery record, no ingest. Only the progress status is cleared.
    if (message.source === "voice" && (voiceTurnSkipped(message) || containsSkipMarker(text))) {
      await requestTimings.wait("Discord status cleanup", async () => { await engineEvents.idle(); await this.toolProgress.finish(JSON.stringify([message.server,message.channel,message.id])); });
      delivered = true;
      void this.voice?.speak(message.channel, VOICE_SKIP).catch(error => logError("discord_voice_speak_failed", error, { server: message.server, channel: message.channel }));
      return outputs;
    }
    const channel = await requestTimings.wait("Discord channel fetch", () => this.client.channels.fetch(discordChannelId(message.channel)));
    if (!channel?.isTextBased() || !channel.isSendable()) throw new ToolError("Channel cannot receive replies");
    let part = 0;
    // Freeze the footer in the existing delivery journal so retries keep identical content.
    const timingRecordId = deliveryId ?? `reply:${message.channel}:${message.id}`;
    const footer = await savedTimingFooter(this.store, message, timingRecordId);
    // A voice reply posts only its chat part: <speak> blocks are spoken, not posted. With no chat part, nothing is posted.
    const chat = message.source === "voice" ? splitSpeak(text).chat : text;
    // Files that attach_file queued in this run. Links go into the text; files are attached below.
    const attached = this.attachQueue.take(runKey(message.server, message.id));
    const rendered = [chat ? await this.renderer.render(message.server, chat) : "", ...attached.links.map(link => `[${link.name}](${link.url})${link.description ? ` — ${link.description}` : ""}`)].filter(Boolean).join("\n\n");
    // The footer is added after the split, so it stays on the last page only.
    const tail = toolFooter(activity, toolDisplayMode(this.store.setting(message.server, "tool_display"))) + footer;
    const flags = suppressLinkPreviews(rendered + tail) ? MessageFlags.SuppressEmbeds : undefined;
    const hasBody = Boolean(chat || attached.links.length || attached.files.length);
    const payloads: import('discord.js').MessageCreateOptions[] = hasBody ? splitReply(rendered, 1900, tail, 2000).map(content=>({content,flags})) : [];
    // Up to 10 files per message. The first 10 go on the final text message; the rest follow in messages of their own.
    const files = attached.files.map(file => ({ attachment: Buffer.from(file.bytes), name: file.name }));
    if (files.length && !payloads.length) payloads.push({ content: tail.trim(), flags });
    // Freeze one trace for the whole reply before publishing its entry point.
    const displayMode = toolDisplayMode(this.store.setting(message.server, "tool_display"));
    const traceId = payloads.length && displayMode !== "none" ? await saveToolTrace(this.store, message, activity) : undefined;
    const codeRows = showCodeRows(activity, displayMode, traceId);
    const finalText = payloads.length - 1;
    if (payloads.length && codeRows.length) payloads[finalText] = { ...payloads[finalText]!, components: codeRows };
    fileBatches(files).forEach((batch, index) => {
      if (index === 0) payloads[finalText] = { ...payloads[finalText]!, files: batch };
      else payloads.push({ content: "", files: batch, flags });
    });
    if(ui){const state=await this.uiRuntime.prepare(message,ui,deliveryId??message.id);payloads.push(discordUi(ui,state.id,state.revision));}
    for (const payload of payloads) {
      const content = payload.content ?? JSON.stringify(payload);
      const id = deliveryId ? stableOperationId(deliveryId, String(part++)) : undefined;
      const previous = id ? (await this.store.delivery(id)) : undefined;
      if (previous) {
        if (previous.content !== content || previous.message.channel !== message.channel) throw new UncertainActionError("Delivery ID conflicts with saved content");
        if (previous.result) { outputs.push(previous.result); continue; }
        let before: string | undefined, found: DiscordMessage | undefined;
        for (let page = 0; page < 20; page++) {
          const batch = await requestTimings.wait("Discord delivery reconciliation", () => channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) }));
          found = batch.find(sent => sent.author.id === this.client.user?.id && String(sent.nonce) === id);
          if (found || !batch.size || batch.last()!.createdTimestamp < previous.createdAt - 5000) break;
          before = batch.last()!.id;
        }
        if (!found) throw new UncertainActionError("Reply delivery is uncertain. No duplicate was sent; inspect the task output before retrying.");
        const result = { ...this.normalize(found), addressed: false };
        (await this.store.finishDelivery(id!, result)); outputs.push(result); continue;
      }
      if (id) (await this.store.prepareDelivery(id, message, content));
      const sent = await requestTimings.wait<DiscordMessage>("Discord reply send", async () => channel.send({ ...payload, allowedMentions: { parse: [], repliedUser: false, ...(message.id.startsWith('command:reminder:') || message.id.startsWith('command:schedule:') ? {users:[message.author]} : {}) },
        ...(id ? { nonce: id, enforceNonce: true } : {}),
        ...(message.id.startsWith("app:") && message.replyTo ? { reply: { messageReference: message.replyTo, failIfNotExists: false } }
          : !message.id.startsWith("task-seed:") && !message.id.startsWith("command:") && !message.id.startsWith("app:") ? { reply: { messageReference: message.id, failIfNotExists: false } } : {}) }));
      const result = { ...this.normalize(sent), addressed: false };
      if (id) (await this.store.finishDelivery(id, result));
      outputs.push(result);
    }
    await requestTimings.wait("Discord status cleanup", async () => { await engineEvents.idle(); await this.toolProgress.finish(JSON.stringify([message.server,message.channel,message.id])); await this.proProgress.finish(JSON.stringify([message.server,message.channel,message.id])); });
    // Web transcripts: the reply's runs are already saved, so their IDs are known now.
    const runIds = await this.store.requestRunIds(message.server, message.id);
    for (const output of outputs) await publishMessage(this.store, output, runIds, this.members).catch(error => logError("web_transcript_publish_failed", error, { server: this.guildId }, true));
    delivered = true;
    if (message.source === "voice") void this.voice?.speak(message.channel, text).catch(error => logError("discord_voice_speak_failed", error, { server: message.server, channel: message.channel }));
    return outputs;
    } finally {
    requestTimings.end(message, "delivery");
    const timing = requestTimings.finish(message);
    if (timing) console.log(JSON.stringify({ type: "request_timing", server: message.server, channel: message.channel, messageId: message.id, delivery: delivered ? "sent" : "failed", ...timing }));
    if (timing) {
      try { await saveRequestTiming(this.store, message, timing, delivered ? "sent" : "failed", outputs, activity); }
      catch (error) { logError("request_timing_storage_failed", error, { stage: "timing storage", server: message.server, channel: message.channel, messageId: message.id }, true); }
    }
    }
  }
  async createTaskThread(message: Message, name: string): Promise<string> {
    if (isPrivateChannel(message.channel)) return this.chatGateway.createTaskThread();
    const channel = await this.client.channels.fetch(discordChannelId(message.channel));
    if (channel?.type === ChannelType.GuildVoice) {
      // A voice request opens its task thread in the text channel where the join was asked.
      const parentId = this.voice?.taskParent(message.channel);
      if (!parentId) throw new ToolError("Ask me to join from a text channel to use tasks.");
      const parent = await this.client.channels.fetch(parentId);
      if (parent?.type !== ChannelType.GuildText) throw new ToolError("Task parent must be a text channel");
      const member = await this.client.guilds.fetch(message.server).then(guild => guild.members.fetch(message.author)).catch(() => undefined);
      const from = member?.displayName ?? message.authorName ?? message.author;
      const source = await parent.send({ content: `Voice task from ${from}: ${message.text.slice(0, 1500)}`, allowedMentions: { parse: [] } });
      const thread = await source.startThread({ name, autoArchiveDuration: ThreadAutoArchiveDuration.OneDay });
      await channel.send({ content: `-# Task thread: <#${thread.id}>`, allowedMentions: { parse: [] } });
      return thread.id;
    }
    if (channel?.type !== ChannelType.GuildText) throw new ToolError("Task parent must be a text channel");
    if (message.id.startsWith("command:")) {
      const thread = await channel.threads.create({ name: `${name} ${stableOperationId(message.id).slice(0, 8)}`, autoArchiveDuration: ThreadAutoArchiveDuration.OneDay });
      return thread.id;
    }
    const source = await channel.messages.fetch(message.id);
    if (source.hasThread) {
      const thread = (source.thread ?? await channel.threads.fetch(source.id));
      if (!thread || thread.ownerId !== this.client.user?.id) throw new ToolError("This message already has a thread owned by someone else");
      return thread.id;
    }
    return (await source.startThread({ name, autoArchiveDuration: ThreadAutoArchiveDuration.OneDay })).id;
  }
  typing(channelId: string): () => void {
    if (isPrivateChannel(channelId) && !isDirectMessageChannel(channelId)) return this.chatGateway.typing();
    const pulse = async () => { const channel = await this.client.channels.fetch(discordChannelId(channelId)); if (channel?.isTextBased() && "sendTyping" in channel) await channel.sendTyping(); };
    const send = () => { void pulse().catch(error => logError("discord_typing_failed", error, { channel: channelId }, true)); }; send();
    const timer = setInterval(send, 8000); timer.unref(); return () => clearInterval(timer);
  }
  /** The user's inbox items in this server. Open items unless includeDone. */
  consoleInbox(user: string, includeDone = false): Promise<InboxItem[]> {
    return this.inbox.list(this.guildId, user, includeDone);
  }
  /** Marks the user's inbox items done in this server. Returns the count changed. */
  consoleInboxDone(user: string, ids: string[] | "all"): Promise<number> {
    return this.inbox.done(this.guildId, user, ids);
  }
  async consoleSnapshot(user: string): Promise<unknown> {
    const guild =this.client.guilds.cache.get(this.guildId) ?? await this.client.guilds.fetch(this.guildId);
    // One member fetch and one bot fetch for the whole list. Each channel is then checked from the cache, with no REST call.
    const [member, bot, all] = await Promise.all([guild.members.fetch({ user, force: true }), guild.members.fetchMe(), guild.channels.fetch()]);
    const admin = member.permissions.has(PermissionFlagsBits.ManageGuild);
    const channels = [];
    const permission = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];
    for (const channel of all.values()) {
      if (channel?.type !== ChannelType.GuildText) continue;
      if (!channel.permissionsFor(member)?.has(permission) || !channel.permissionsFor(bot)?.has(permission)) continue;
      channels.push({ id: channel.id, name: channel.name, monitored: this.channels.includes(channel.id), ...(admin ? { history: this.history.state(channel.id) } : {}) });
    }
    // The signed-in user's name and avatar for the account menu. The member directory gives the same avatar the chat shows.
    // The name is the user's own Discord name (global name, then username), never the server nickname.
    const known = (await this.members?.profiles(guild.id, [user]))?.get(user);
    return { server: { id: guild.id, name: guild.name }, user, admin, channels,
      me: { id: user, displayName: member.user.globalName ?? member.user.username, avatarUrl: known?.avatarUrl ?? null },
      profile: await this.store.profile(guild.id, user),
      mcp: admin ? this.mcp.snapshot() : null,
      settings: admin ? serverSettingsSnapshot(this.config, this.store, guild.id) : null };
  }
  async consoleInvoke(user: string, channel: string, name: string, args: import('../../tools.js').ToolArgs): Promise<unknown> {
    if (isPrivateChannel(channel)) throw new ToolError('Choose a text channel in this server.');
    const message: Message = { id: `command:web:${crypto.randomUUID()}`, server: this.guildId, channel, author: user, text: '' };
    await this.validateChannel(message, channel, true);
    if (name === 'profile') args = { ...args, user };
    return this.tools.invokeResult(message, name, args, message.id, 'command');
  }
  async consoleMcp(user: string, input: unknown): Promise<unknown> {
    const guild = await this.client.guilds.fetch(this.guildId);
    const member = await guild.members.fetch({ user, force: true });
    if (!member.permissions.has(PermissionFlagsBits.ManageGuild)) throw new ToolError('Manage Server permission is required.');
    await this.mcp.configure(user, input);
    return { text: 'MCP configuration applied. Available tools update without a restart.', mcp: this.mcp.snapshot() };
  }
  private async assertManager(user: string): Promise<void> {
    const guild = await this.client.guilds.fetch(this.guildId);
    const member = await guild.members.fetch({ user, force: true });
    if (!member.permissions.has(PermissionFlagsBits.ManageGuild)) throw new ToolError('Manage Server permission is required.');
  }
  /** Posts a web reply as the user. Only the user's own permissions and limits apply. */
  async consoleReply(user: string, channel: string, text: string): Promise<unknown> {
    if (isPrivateChannel(channel)) throw new ToolError('Private chats are not posted through Discord.');
    return this.webReplies.reply({ user, server: this.guildId, channel, text });
  }
  async consoleTranscripts(user: string): Promise<unknown> {
    await this.assertManager(user);
    return this.transcripts();
  }
  async consoleSetTranscript(user: string, channel: string, enabled: boolean): Promise<unknown> {
    await this.assertManager(user);
    return this.setTranscript(channel, enabled);
  }
  // Team admins skip the Manage Server check. The console checks their team role before it calls these.
  adminTranscripts(): Promise<{ channels: TranscriptChannel[] }> {
    return this.transcripts();
  }
  /** Channel count and how many channels have web transcripts on. Makes no Discord calls. */
  adminSummary(): { channelCount: number; transcriptsOn: number } {
    return { channelCount: this.channels.length, transcriptsOn: this.channels.filter(id => webTranscriptsEnabled(this.store, this.guildId, id)).length };
  }
  adminSetTranscript(channel: string, enabled: boolean): Promise<unknown> {
    return this.setTranscript(channel, enabled);
  }
  /** Makes a new web webhook for a monitored channel. Old webhook tokens stop working. */
  adminRotateWebhook(channel: string): Promise<{ webhookId: string }> {
    if (!this.channels.includes(channel)) throw new ToolError('Slopbot is not monitoring that channel.');
    return this.webReplies.rotateWebhook(this.guildId, channel);
  }
  private async transcripts(): Promise<{ channels: TranscriptChannel[] }> {
    const names = await (await this.client.guilds.fetch(this.guildId)).channels.fetch();
    return { channels: this.channels.map(id => ({ id, name: names.get(id)?.name ?? id, enabled: webTranscriptsEnabled(this.store, this.guildId, id) })) };
  }
  private async setTranscript(channel: string, enabled: boolean): Promise<unknown> {
    if (!this.channels.includes(channel)) throw new ToolError('Choose a channel that Slopbot serves in this server.');
    await this.store.setSetting(this.guildId, webTranscriptKey(channel), enabled);
    this.access.clearServer(this.guildId);
    return { channel, enabled };
  }
  async start(): Promise<void> { await this.mcp.restore(); }
  async stop(): Promise<void> {
    this.unlistenTools();
    this.voice?.stop();
    if (this.historyTimer) clearInterval(this.historyTimer);
    this.codeMaintenance?.();
    this.attachSweep?.();
    await this.reminders.stop();
    await this.schedules.stop();
    await this.fixWatches?.stop();
    await this.history.stop(); await this.worker.stop(); await this.mcp.close();
  }
}

/** Owns the Discord client and runs one DiscordServer for each server that Slopbot is in. */
/** How long the console remembers which servers a user shares with Slopbot. */
const MEMBER_TTL_MS = 60_000;

export class DiscordAdapter {
  /** The sandbox profile probed at startup. Undefined when no sandbox is set or the probe failed. */
  private sandboxProfile: SandboxProfile | undefined;
  /** Users known to be members of a server, kept for MEMBER_TTL_MS. Only "yes" is kept, so a Discord error or a "no" is always checked again. */
  private readonly signInCache = new Map<string, number>();
  private readonly memberCache = new Map<string, { at: number; servers: { id: string; name: string; icon: string | null; admin: boolean }[] }>();
  private readonly client: Client;
  private readonly servers = new Map<string, Promise<DiscordServer>>();
  private mentionHook: ((message: GuildMessageMention) => Promise<void>) | undefined;
  private assistantButtons: ((customId: string, clicker: string, reply: ApprovalButtonReply) => Promise<boolean>) | undefined;
  /** The Workspace of each server that is open. Same lifetime as servers. */
  readonly engine = new WorkspaceEngine();
  private readonly objectStorageProvider: S3StorageProvider | undefined;
  /** Private storage of chat images, when configured. */
  get images(): S3StorageProvider | undefined { return this.objectStorageProvider; }
  // One meter for the process. Its limiter is shared by every server, and discord-main attaches it to the embeddings.
  readonly usage: UsageMeter;
  private botUser: string | undefined;
  /** The bot's user ID, once the client is ready. */
  private resolveBot!: (id: string) => void;
  readonly botReady = new Promise<string>(resolve => { this.resolveBot = resolve; });
  /** Live per-user view and send checks for the web console. */
  readonly access: ChannelAccess;
  /** Team roles of the Developer Portal team that owns the bot. Used by the console admin panel. */
  readonly team: TeamAdmins;
  /** Who may make, list and revoke share links: Manage Server in the server, or a team editor. */
  readonly shareRule: ShareRule;
  /** Share links for the web console. */
  readonly shares: ShareService;
  /** Discord names and avatars for the console and transcripts. One cache for every server. */
  readonly members: MemberDirectory;
  /** Custom status with today's reply count and the server count. Started when the client is ready. */
  private readonly presence: PresenceUpdater;
  /** Deletes inbox items past INBOX_TTL_MS. Started by start(), cleared by stop(). */
  private inboxTimer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly config: Config, private readonly store: RuntimeStore, private readonly llm: LLM, client?: Client, private readonly degraded?: DegradedRouting) {
    this.usage = createUsageMeter(config, store);
    // Native fetch: e2b loads undici 8, which takes over the global dispatcher and rejects the FormData that @discordjs/rest builds for uploads (#182).
    this.client = client ?? new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessages, GatewayIntentBits.DirectMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildVoiceStates], partials: [Partials.Message, Partials.Channel], rest: { makeRequest: async (url, init) => await fetch(url, init as RequestInit) as unknown as import("discord.js").ResponseLike } });
    this.members = new MemberDirectory(discordMemberSource(this.client));
    this.team = new TeamAdmins(discordTeamSource(this.client));
    this.access = new ChannelAccess(discordChannelAccessSource(this.client));
    wireChannelAccessEvents(this.client, this.access);
    this.presence = new PresenceUpdater({
      setStatus: text => { this.client.user?.setPresence({ activities: [{ type: ActivityType.Custom, name: 'custom', state: text }], status: 'online' }); },
      countReplies: since => this.store.countRepliesSince(since),
      guildCount: () => this.client.guilds.cache.size,
      mode: () => this.degraded?.mode() ?? "normal",
    });
    engineEvents.attach(store);
    this.shareRule = { manager: (user, server) => this.hasManageServer(user, server), teamAdmin: user => this.team.canEdit(user) };
    this.objectStorageProvider = config.objectStorage ? new S3StorageProvider(config.objectStorage) : undefined;
    this.shares = new ShareService({ store, access: this.access, rule: this.shareRule, member: (user, server) => this.isServerMember(user, server), canSignIn: user => this.canSignIn(user), images: this.objectStorageProvider ?? new LocalDiskStorage() });
    this.client.once(Events.ClientReady, async client => {
      this.botUser = client.user.id;
      this.resolveBot(client.user.id);
      this.presence.start();
      console.log(`Slopbot connected as ${client.user.tag}. LLM mode: ${config.mock ? "mock" : "provider"}. Servers: ${client.guilds.cache.size}`);
      for (const guild of client.guilds.cache.values()) void this.open(guild.id).catch(error => logError("server_start_failed", error, { server: guild.id }));
    });
    // A server or member change drops the remembered membership at once.
    const forget = () => { this.memberCache.clear(); this.signInCache.clear(); };
    this.client.on(Events.GuildMemberRemove, forget); this.client.on(Events.GuildMemberUpdate, forget);
    this.client.on(Events.GuildCreate, guild => { forget(); if (this.botUser) void this.open(guild.id).catch(error => logError("server_start_failed", error, { server: guild.id })); });
    this.client.on(Events.GuildDelete, guild => { forget(); void this.close(guild.id).catch(error => logError("server_stop_failed", error, { server: guild.id })); });
    this.client.on(Events.InteractionCreate, interaction => {
      // Bud's approval buttons arrive in DMs. They need no server, so they skip the server routing.
      if (interaction.isButton() && interaction.customId.startsWith('assistant:') && this.assistantButtons) { void this.assistantButton(interaction, this.assistantButtons).catch(error => logError('assistant_button_failed', error, { stage: 'assistant button' })); return; }
      if (interaction.guildId) void this.route(interaction.guildId, server => server.interaction(interaction)); else if (interaction.channelId && (interaction.isButton() || interaction.isStringSelectMenu())) void this.routeDirectMessage(interaction.user.id, interaction.channelId, server => server.interaction(interaction)); });
    this.client.on(Events.Error, error => logError("discord_client_failed", error));
    this.client.on(Events.MessageCreate, message => { if (message.guildId) void this.route(message.guildId, server => server.messageCreate(message)); else if (!message.author.bot) void this.routeDirectMessage(message.author.id, message.channelId, server => server.messageCreate(message)); });
    this.client.on(Events.MessageUpdate, (_old, updated) => { if (updated.guildId) void this.route(updated.guildId, server => server.messageUpdate(updated)); else for (const id of this.servers.keys()) void this.route(id, server => server.messageUpdate(updated)); });
    this.client.on(Events.MessageDelete, message => { if (message.guildId) void this.route(message.guildId, server => server.messageDelete(message)); else for (const id of this.servers.keys()) void this.route(id, server => server.messageDelete(message)); });
    this.client.on(Events.MessageBulkDelete, messages => { for (const message of messages.values()) if (message.guildId) void this.route(message.guildId, server => server.messageDelete(message)); else for (const id of this.servers.keys()) void this.route(id, server => server.messageDelete(message)); });
  }
  /** True when the operator allows Slopbot in this server. An empty list allows all servers. */
  /** Bud: every server (open now or later) reports guild messages that mention users. */
  setMentionHook(hook: (message: GuildMessageMention) => Promise<void>): void {
    this.mentionHook = hook;
    for (const opening of this.servers.values()) void opening.then(server => server.setMentionHook(hook)).catch(() => undefined);
  }
  /** Bud: routes clicks on `assistant:` buttons. Discord's 3 second ack comes first, then the result edits the DM. */
  setAssistantButtons(handle: (customId: string, clicker: string, reply: ApprovalButtonReply) => Promise<boolean>): void { this.assistantButtons = handle; }
  private async assistantButton(interaction: ButtonInteraction, handle: (customId: string, clicker: string, reply: ApprovalButtonReply) => Promise<boolean>): Promise<void> {
    await interaction.deferUpdate();
    await handle(interaction.customId, interaction.user.id, {
      update: async content => { await interaction.editReply({ content, components: [] }); },
      ephemeral: async content => { await interaction.followUp({ content, ephemeral: true }); },
    });
  }
  /** Bud: sends a DM to a user. Throws when the user's DMs are closed. */
  async sendDm(user: string, payload: DmPayload): Promise<void> {
    const target = await this.client.users.fetch(user);
    await target.send({ content: payload.content, allowedMentions: payload.allowedMentions, ...(payload.components ? { components: payload.components as ActionRowBuilder<ButtonBuilder>[] } : {}) });
  }
  /** Bud: the lines before a message, oldest first, for a mention trigger. */
  async mentionHistory(channel: string, before: string, limit: number): Promise<MentionHistoryLine[]> {
    const found = await this.client.channels.fetch(channel);
    if (!found?.isTextBased()) return [];
    const lines = await found.messages.fetch({ before, limit });
    return [...lines.values()].reverse().map(line => ({ author: line.author.id, text: line.content }));
  }
  private allowed(guildId: string): boolean { return !this.config.guildIds.length || this.config.guildIds.includes(guildId); }
  private open(guildId: string): Promise<DiscordServer> {
    const existing = this.servers.get(guildId);
    if (existing) return existing;
    if (!this.allowed(guildId)) return Promise.reject(new ToolError("Slopbot is not enabled for this server."));
    const opening = (async () => {
      const server = new DiscordServer(this.config, this.store, this.llm, this.client, guildId, this.objectStorageProvider, this.usage, this.access, this.members, this.team, this.sandboxProfile, this.degraded);
      server.webChat = this.webChat;
      server.webChatReplied = this.webChatReplied;
      if (this.mentionHook) server.setMentionHook(this.mentionHook);
      await server.start();
      await server.ready(this.botUser!);
      return server;
    })();
    this.servers.set(guildId, opening);
    this.engine.add(guildId, opening.then(server => server.workspace));
    opening.catch(() => { if (this.servers.get(guildId) === opening) this.servers.delete(guildId); });
    return opening;
  }
  private async close(guildId: string): Promise<void> {
    const server = this.servers.get(guildId);
    if (!server) return;
    this.servers.delete(guildId);
    this.engine.remove(guildId);
    await (await server).stop();
  }
  private async route(guildId: string, handle: (server: DiscordServer) => void): Promise<void> {
    const server = this.servers.get(guildId);
    if (!server) return;
    try { handle(await server); } catch (error) { logError("discord_event_failed", error, { server: guildId }); }
  }
  /** Set by discord-main when the website runs. Given to each server for the "Continue in Slopbot web" command. */
  webChat: DiscordServer["webChat"];
  /** Set by discord-main when the website runs. Given to each server, which passes it to its web chat gateway. */
  webChatReplied: DiscordServer["webChatReplied"];
  private async routeDirectMessage(user: string, channel: string, handle: (server: DiscordServer) => void): Promise<void> {
    try {
      const key = `dm_server:${channel}`;
      const saved = this.store.setting(GLOBAL_SETTINGS_SCOPE, key);
      const candidates = [...this.servers.keys()].sort();
      if (typeof saved === "string") candidates.sort((a, b) => Number(b === saved) - Number(a === saved));
      for (const id of candidates) {
        const guild = this.client.guilds.cache.get(id);
        const member = await guild?.members.fetch({ user, force: true }).catch(() => undefined);
        if (!member) continue;
        const server = await this.servers.get(id)!;
        await this.store.setSetting(GLOBAL_SETTINGS_SCOPE, key, id);
        server.openChat(directMessageChannel(channel));
        handle(server);
        return;
      }
    } catch (error) { logError("discord_dm_failed", error, { channel }); }
  }
  /** Discord authority for the web client and the engine: membership, Manage Server, names. */
  readonly directory: Directory = {
    isMember: async (user, server) => this.servers.has(server) && (await this.consoleServers(user)).some(item => item.id === server),
    canManage: async (user, server) => {
      const guild = await this.client.guilds.fetch(server);
      return (await guild.members.fetch({ user, force: true })).permissions.has(PermissionFlagsBits.ManageGuild);
    },
    profiles: (server, users) => this.members.profiles(server, users),
    channelName: (server, channel) => this.channelName(server, channel),
  };
  /**
   * True when Discord says the user is in the server, false when Discord says they are not. Any other error throws,
   * so a caller can answer "try again" instead of "not a member". Slopbot must have the server in its cache.
   */
  async isServerMember(user: string, server: string): Promise<boolean> {
    const guild = this.client.guilds.cache.get(server);
    if (!guild) throw new Error(`Server ${server} is not in the Discord cache.`);
    try {
      await guild.members.fetch({ user, force: true });
      return true;
    } catch (error) {
      // Discord error 10007 is Unknown Member, 10013 is Unknown User. discord.js puts the code on the error.
      const code = (error as { code?: unknown } | undefined)?.code;
      if (code === 10007 || code === 10013) return false;
      throw error;
    }
  }
  /** True when the user is in at least one server with Slopbot. Throws when Discord fails and no server matched. */
  async canSignIn(user: string): Promise<boolean> {
    const now = Date.now();
    const listed = this.memberCache.get(user);
    if (listed && listed.at > now - MEMBER_TTL_MS && listed.servers.length) return true;
    const seen = this.signInCache.get(user);
    if (seen !== undefined && seen > now - MEMBER_TTL_MS) return true;
    let failure: unknown;
    for (const id of this.servers.keys()) {
      try {
        if (await this.isServerMember(user, id)) {
          this.signInCache.set(user, Date.now());
          if (this.signInCache.size > 500) for (const [key, at] of this.signInCache) if (at < Date.now() - MEMBER_TTL_MS) this.signInCache.delete(key);
          return true;
        }
      } catch (error) { failure = error; }
    }
    if (failure) throw failure;
    return false;
  }
  /** Servers that both Slopbot and the user are in. */
  /** The user's name and avatar in one server, for the console's account row. */
  async consoleProfile(user: string, server: string): Promise<{ displayName: string; avatarUrl: string | null } | undefined> {
    return (await this.members?.profiles(server, [user]))?.get(user);
  }
  async consoleServers(user: string): Promise<{ id: string; name: string; icon: string | null; admin: boolean }[]> {
    const cached = this.memberCache.get(user);
    if (cached && cached.at > Date.now() - MEMBER_TTL_MS) return cached.servers;
    const found = (await Promise.all([...this.servers.keys()].map(async id => {
      const guild = this.client.guilds.cache.get(id);
      if (!guild) return undefined;
      const member = await guild.members.fetch({ user, force: true }).catch(() => undefined);
      return member ? { id, name: guild.name, icon: guild.iconURL({ size: 64 }), admin: member.permissions.has(PermissionFlagsBits.ManageGuild) } : undefined;
    }))).filter(item => item !== undefined);
    found.sort((a, b) => a.name.localeCompare(b.name));
    // A member who left is dropped within the TTL. Write checks (assertManager, consoleMcp) still fetch the member fresh.
    this.memberCache.set(user, { at: Date.now(), servers: found });
    if (this.memberCache.size > 500) for (const [key, value] of this.memberCache) if (value.at < Date.now() - MEMBER_TTL_MS) this.memberCache.delete(key);
    return found;
  }
  private async server(user: string, guildId: string | undefined): Promise<DiscordServer> {
    const servers = await this.consoleServers(user);
    const chosen = servers.find(item => item.id === guildId) ?? (guildId ? undefined : servers[0]);
    if (!chosen) throw new ToolError(guildId ? "You and Slopbot are not both in that server." : "You and Slopbot do not share a server yet.", "rejected");
    const opening = this.servers.get(chosen.id);
    if (!opening) throw new ToolError("You and Slopbot are not both in that server.", "rejected");
    return opening;
  }
  /** Inbox items of the signed-in user in one server. Open items unless includeDone. Members only. */
  async consoleInbox(user: string, server: string, includeDone = false): Promise<InboxItem[]> {
    return (await this.server(user, server)).consoleInbox(user, includeDone);
  }
  /** Marks the user's inbox items done in one server. Returns the count changed. Members only. */
  async consoleInboxDone(user: string, server: string, ids: string[] | "all"): Promise<number> {
    return (await this.server(user, server)).consoleInboxDone(user, ids);
  }
  async consoleSnapshot(user: string, guildId?: string): Promise<unknown> {
    const servers = await this.consoleServers(user);
    if (!servers.length) return { user, servers, server: null };
    const snapshot = await (await this.server(user, guildId)).consoleSnapshot(user) as Record<string, unknown>;
    return { ...snapshot, servers };
  }
  async consoleInvoke(user: string, guildId: string | undefined, channel: string, name: string, args: import('../../tools.js').ToolArgs): Promise<unknown> {
    return (await this.server(user, guildId)).consoleInvoke(user, channel, name, args);
  }
  async consoleMcp(user: string, guildId: string | undefined, input: unknown): Promise<unknown> {
    return (await this.server(user, guildId)).consoleMcp(user, input);
  }
  async consoleTranscripts(user: string, guildId: string): Promise<unknown> {
    return (await this.server(user, guildId)).consoleTranscripts(user);
  }
  /** The signed-in user's own meter for one server. Only members of that server can read it. Percents only. */
  async consoleUsage(user: string, guildId: string): Promise<unknown> {
    await this.server(user, guildId);
    return usageView(await this.usage.limiter.usage(user));
  }
  /** Uses one of the user's own banked resets on a window. Members only. The limiter refuses when none is banked. */
  async consoleUseReset(user: string, guildId: string, kind: string): Promise<unknown> {
    await this.server(user, guildId);
    if (!await this.usage.limiter.useReset(user, kind)) throw new ToolError(`You have no banked ${kind === "5h" ? "5-hour" : "weekly"} reset.`);
    return usageView(await this.usage.limiter.usage(user));
  }
  /** The channel's name for the web transcript list. Undefined when the channel is not in the server. */
  async channelName(server: string, channel: string): Promise<string | undefined> {
    if (isPrivateChannel(channel)) return undefined;
    const found = await this.client.channels.fetch(channel).catch(() => undefined);
    if (!found || !("guildId" in found) || found.guildId !== server || !("name" in found) || typeof found.name !== "string") return undefined;
    return found.name;
  }
  async consoleReply(user: string, guildId: string | undefined, channel: string, text: string): Promise<unknown> {
    return (await this.server(user, guildId)).consoleReply(user, channel, text);
  }
  async consoleSetTranscript(user: string, guildId: string, channel: string, enabled: boolean): Promise<unknown> {
    return (await this.server(user, guildId)).consoleSetTranscript(user, channel, enabled);
  }
  /** The display name of a server, or its ID when Discord has not cached the name. */
  adminServerName(guildId: string): string {
    return this.client.guilds.cache.get(guildId)?.name ?? guildId;
  }
  /** The display name and icon of a server, as the Manage servers list shows them. */
  adminServerInfo(guildId: string): { name: string; icon: string | null } {
    const guild = this.client.guilds.cache.get(guildId);
    return { name: guild?.name ?? guildId, icon: guild?.iconURL({ size: 64 }) ?? null };
  }
  /** One page of the servers Slopbot runs in, filtered by name and sorted. Makes no channel calls. The console checks the team role first. */
  async adminServers(page: ServerPage): Promise<unknown> {
    const rows: ServerListRow[] = await Promise.all([...this.servers].map(async ([id, opening]) => ({ id, name: this.adminServerName(id), icon: this.client.guilds.cache.get(id)?.iconURL({ size: 64 }) ?? null, ...(await opening).adminSummary() })));
    return pageItems(rows, page);
  }
  /** One server's channels with their web transcript switches. */
  async adminServerChannels(guildId: string): Promise<unknown> {
    const opening = this.servers.get(guildId);
    if (!opening) throw new ToolError('Slopbot is not running in that server.');
    return { server: guildId, name: this.adminServerName(guildId), ...await (await opening).adminTranscripts() };
  }
  async adminSetTranscript(guildId: string, channel: string, enabled: boolean): Promise<unknown> {
    const opening = this.servers.get(guildId);
    if (!opening) throw new ToolError('Slopbot is not running in that server.');
    return (await opening).adminSetTranscript(channel, enabled);
  }
  async adminRotateWebhook(guildId: string, channel: string): Promise<unknown> {
    const opening = this.servers.get(guildId);
    if (!opening) throw new ToolError('Slopbot is not running in that server.');
    return (await opening).adminRotateWebhook(channel);
  }
  /** Manage Server in one guild. A user who is not a member, or has no permission, gets false. */
  async hasManageServer(user: string, server: string): Promise<boolean> {
    const guild = await this.client.guilds.fetch(server);
    const member = await guild.members.fetch({ user, force: true }).catch(() => undefined);
    return member?.permissions.has(PermissionFlagsBits.ManageGuild) ?? false;
  }
  async start(): Promise<void> {
    // Probed before login, so the first run already has the profile. A failed probe only leaves it out.
    const probe = sandboxProviderFor(this.config);
    if (probe) this.sandboxProfile = await probeSandboxProfile(probe);
    this.startInboxCleanup();
    await this.client.login(this.config.discordToken);
  }
  /** Runs once now and then every hour. The timer is unref'd, so it never keeps the process alive. */
  private startInboxCleanup(): void {
    const sweep = async (): Promise<void> => {
      try { await this.store.deleteExpiredInbox(Date.now() - INBOX_TTL_MS); } catch (error) { logError("inbox_cleanup_failed", error); }
    };
    void sweep();
    this.inboxTimer = setInterval(() => void sweep(), 60 * 60_000);
    this.inboxTimer.unref();
  }
  async stop(): Promise<void> {
    if (this.inboxTimer) clearInterval(this.inboxTimer);
    this.presence.stop();
    await Promise.all([...this.servers.keys()].map(id => this.close(id)));
    await this.client.destroy();
    this.objectStorageProvider?.close();
  }
}
