import type { Message } from './domain.js';
import { surfaceOf } from './engine/api.js';
import type { StoredFile } from './object-storage.js';
import { requestTimings } from './request-timing.js';
import type { SandboxSession } from './sandbox.js';
import { resolveSandboxPath, sandboxSession } from './sandbox-session.js';
import { shellQuote } from './sandbox-tools.js';
import { filesMounts, mountScope, parseMountPath, type FilesDeps, type FilesMount } from './sandbox-workspace.js';
import { discordOnlyMessage, ToolError, type ToolContext, type ToolDefinition } from './tools.js';

export interface ShareFileDeps extends FilesDeps {
  /** Saves one sandbox file now; returns its mount and storage path. Throws ToolError. */
  save(deps: FilesDeps, message: Message, absolute: string): Promise<{ mount: FilesMount; path: string }>;
  /** Copies one stored file into the sandbox; returns the sandbox path. Throws ToolError. */
  load(deps: FilesDeps, message: Message, session: SandboxSession, home: string, mount: FilesMount, path: string): Promise<string>;
  send(context: ToolContext, file: StoredFile, bytes: Uint8Array): Promise<void>;
}

const actions = ['publish', 'unpublish', 'send', 'delete', 'load'];
const commandSeconds = 10;
const defaultLinkSeconds = 3600;
/** Surfaces where a DM to the requester can be sent. */
const discordSurfaces = ['discord', 'discord-dm'];

/** share_file: publishes, unpublishes, DMs, deletes or loads one saved file in ~/files/me or ~/files/server. */
export function shareFileTool(deps: ShareFileDeps): ToolDefinition {
  return {
    name: 'share_file', surface: 'top', needs: ['files'], access: 'member', effect: 'write', retrySafe: false, execution: 'inline',
    description: 'Share or remove a saved file in ~/files/me or ~/files/server. publish: make it public and get a download link. unpublish: make it private. send: DM it to the requester (Discord only). delete: delete the saved file and its sandbox copy. load: copy in a saved file that ~/files/MISSING.txt lists. Files you write under ~/files are saved when the run ends; you do not need this tool to save.',
    fields: {
      action: { type: 'string', required: true, choices: actions, description: 'publish, unpublish, send, delete or load' },
      path: { type: 'string', required: true, max: 1024, description: 'Sandbox path such as ~/files/me/report.pdf' },
      seconds: { type: 'integer', min: 60, max: 604800, description: 'publish: link lifetime in seconds. Default 3600.' },
    },
    resource: message => `file-store:${message.server}:${message.author}`,
    execute: async (context, args) => {
      const { message } = context;
      const action = String(args.action), path = String(args.path);
      const opened = await sandboxSession(deps.store, deps.provider, message, context.operationId);
      const home = deps.profile?.home ?? opened.home;
      const absolute = resolveSandboxPath(path, home);
      const parsed = parseMountPath(home, absolute);
      if (!parsed) throw new ToolError('Use a path under ~/files/me or ~/files/server.');
      if (!filesMounts(message).includes(parsed.mount)) throw new ToolError('That folder is not available in this chat.');
      const { server, author } = message;
      const { isAdmin } = context;
      if (action === 'load') return `Copied to ${await deps.load(deps, message, opened.session, home, parsed.mount, parsed.path)}.`;
      if (action === 'send' && !discordSurfaces.includes(surfaceOf(message))) throw new ToolError(discordOnlyMessage);
      if (action === 'delete') {
        try {
          await deps.storage.remove(server, author, parsed.path, mountScope(parsed.mount), isAdmin);
        } catch (error) {
          // Stored file already gone: the sandbox copy is still cleaned up. Any other failure (no permission, provider error) is the caller's.
          const notFound = error instanceof ToolError && /not found/.test(error.message);
          if (!notFound || !await sandboxHas(opened.session, absolute)) throw error;
        }
        await requestTimings.wait('sandbox rm', () => opened.session.run(`rm -f ${shellQuote(absolute)}`, commandSeconds * 1000));
        return `Deleted ${path}.`;
      }
      const stored = await deps.save(deps, message, absolute);
      const scope = mountScope(stored.mount), owner = scope === 'server' ? server : author;
      if (action === 'publish') {
        const seconds = Number(args.seconds ?? defaultLinkSeconds);
        const file = await deps.storage.share(server, author, stored.path, true, scope, isAdmin);
        const url = await deps.storage.link(server, author, owner, stored.path, seconds, scope, isAdmin);
        return { text: `${path} is public. Anyone with this link can download it until it expires in ${seconds} seconds.`, artifacts: [{ url, label: file.path.split('/').at(-1)! }] };
      }
      if (action === 'unpublish') {
        await deps.storage.share(server, author, stored.path, false, scope, isAdmin);
        return `${path} is private again.`;
      }
      const { file, bytes } = await deps.storage.read(server, author, owner, stored.path, scope, isAdmin);
      await deps.send(context, file, bytes);
      return `Sent ${path} to you by Discord DM.`;
    },
  };
}

/** Whether the sandbox has a file at the path. */
async function sandboxHas(session: SandboxSession, absolute: string): Promise<boolean> {
  const output = await requestTimings.wait('sandbox test', () => session.run(`test -e ${shellQuote(absolute)}`, commandSeconds * 1000));
  return output.exitCode === 0;
}
