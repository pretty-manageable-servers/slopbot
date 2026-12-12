import { z } from "zod";

/** Where a turn came from. A Discord DM is "discord-dm", not "web". A private chat is "web-incognito". */
export const Surface = z.enum(["discord", "discord-dm", "web", "web-incognito"]);
export type Surface = z.infer<typeof Surface>;

/** What a surface can show or do. A tool lists the capabilities it needs. keeps_data: the tool keeps data after the chat or sends it to the team; private (incognito) chats lack it. */
export const Capability = z.enum(["discord_actions", "web_visuals", "live_tool_input", "channel_history", "memory", "files", "keeps_data"]);
export type Capability = z.infer<typeof Capability>;

export const SURFACE_CAPABILITIES: Readonly<Record<Surface, readonly Capability[]>> = {
  discord: ["discord_actions", "channel_history", "memory", "files", "keeps_data"],
  "discord-dm": ["channel_history", "memory", "files", "keeps_data"],
  web: ["web_visuals", "live_tool_input", "memory", "files", "keeps_data"],
  "web-incognito": ["web_visuals", "live_tool_input"],
};
