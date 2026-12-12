// Calls to the bot's console API. Writes need the session's CSRF token, which /api/session gives.

import type { EngineEvent, MemoryList } from "@slopbot/contracts";
import type {
  ActivityItem, ApprovalRequest, AssistantConnector, AssistantSettings, AssistantState, AssistantTask, ChatFile, ChatImage, ChatShare, ChatSummary,
  Project, ProjectDetail, ProjectFile, ProjectInstructionsResult, ProjectList, ProjectMemoryView, Session, Usage,
} from "./api-types";
export type { ChatSummary, Session } from "./api-types";

/** A failed call: the bot's error text, the status and the whole error body (for fields such as resetAt). */
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly data: Record<string, unknown> = {}) { super(message); }
}

let csrf = "";

/** One JSON call. Writes get the CSRF token. A failed call throws ApiError with the bot's error text. */
export async function call<T>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<T> {
  const write = method !== "GET";
  const response = await fetch(path, {
    method,
    headers: { ...(body !== undefined && { "Content-Type": "application/json" }), ...(write && { "X-CSRF-Token": csrf }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(typeof data.error === "string" ? data.error : `Request failed (${response.status}).`, response.status, data);
  return data as T;
}

export const get = <T>(path: string) => call<T>("GET", path);
export const post = <T>(path: string, body: unknown = {}) => call<T>("POST", path, body);
/** A query string from the set values, e.g. qs({ server, q }) is "?server=1&q=x". */
export const qs = (params: Record<string, string | number | boolean | undefined | null>) => {
  const out = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null && value !== "") out.set(key, String(value));
  const text = out.toString();
  return text ? `?${text}` : "";
};

/** Raw bytes (an image or a file) to an upload route. */
export async function upload<T>(path: string, file: File): Promise<T> {
  const response = await fetch(`${path}${qs({ name: file.name })}`, {
    method: "POST",
    headers: { "Content-Type": file.type || "application/octet-stream", "X-CSRF-Token": csrf },
    body: file,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(typeof data.error === "string" ? data.error : `Upload failed (${response.status}).`, response.status, data);
  return data as T;
}

/** Raw WAV to the speech-to-text route. Resolves to the words heard. */
async function transcribe(audio: Blob, signal: AbortSignal): Promise<string> {
  const response = await fetch("/api/transcribe", { method: "POST", headers: { "Content-Type": "audio/wav", "X-CSRF-Token": csrf }, body: audio, signal });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(typeof data.error === "string" ? data.error : `Dictation failed (${response.status}).`, response.status, data);
  return typeof data.text === "string" ? data.text : "";
}

export async function loadSession(): Promise<Session> {
  const session = await call<Session>("GET", "/api/session");
  csrf = session.csrf;
  return session;
}

const chat = (id: string) => `/api/chats/${encodeURIComponent(id)}`;

const projectPath = (id: string) => `/api/projects/${encodeURIComponent(id)}`;
const projectFilePath = (id: string, fileId: string) => `${projectPath(id)}/files/${encodeURIComponent(fileId)}`;
const memoryPath = (id: string, memoryId: string) => `${projectPath(id)}/memories/${encodeURIComponent(memoryId)}`;

/** Projects: a name, instructions, files, a shared memory and chats. The limits come with the list. */
const projectCalls = {
  projects: () => get<ProjectList>("/api/projects"),
  createProject: (body: { name: string; description?: string }) => call<Project>("POST", "/api/projects", body),
  project: (id: string) => get<ProjectDetail>(projectPath(id)),
  updateProject: (id: string, change: { name?: string; description?: string }) => call<Project>("PATCH", projectPath(id), change),
  /** A rejected text (422) comes back as the result, with its reason, not as an error. */
  saveInstructions: (id: string, text: string) => call<ProjectInstructionsResult>("POST", `${projectPath(id)}/instructions`, { text })
    .catch((error: unknown) => {
      if (error instanceof ApiError && error.status === 422) return error.data as ProjectInstructionsResult;
      throw error;
    }),
  deleteProject: (id: string) => call<unknown>("DELETE", projectPath(id)),
  /** The file as its raw bytes, as a chat file is sent. Resolves to the saved file. */
  uploadProjectFile: (id: string, file: File) => upload<ProjectFile>(`${projectPath(id)}/files`, file),
  /** The download route answers 302 to the file. Used as a link's href. */
  projectFileUrl: (id: string, fileId: string) => projectFilePath(id, fileId),
  removeProjectFile: (id: string, fileId: string) => call<unknown>("DELETE", projectFilePath(id, fileId)),
  memories: (id: string) => get<{ memories: ProjectMemoryView[] }>(`${projectPath(id)}/memories`),
  updateMemory: (id: string, memoryId: string, content: string) => call<ProjectMemoryView>("PATCH", memoryPath(id, memoryId), { content }),
  removeMemory: (id: string, memoryId: string) => call<unknown>("DELETE", memoryPath(id, memoryId)),
};
/** Bud, the assistant: its settings, activity, sprouts (tasks), approvals and connectors. A sprout's id is its task id. */
const assistantCalls = {
  assistant: () => get<AssistantState>("/api/assistant"),
  /** A partial change. The bot answers with the whole settings. */
  updateAssistantSettings: (change: Partial<Omit<AssistantSettings, "user" | "updated">>) => call<{ settings: AssistantSettings }>("PUT", "/api/assistant/settings", change),
  /** The activity feed, newest first. `before` is the creation time of the oldest item shown so far. */
  assistantActivity: (before: number | null, limit: number) => get<{ items: ActivityItem[] }>(`/api/assistant/activity${qs({ before, limit })}`),
  markAssistantActivityRead: (ids: string[]) => post<unknown>("/api/assistant/activity/read", { ids }),
  /** A sprout's lifecycle step: approve or decline a proposal, pause, resume or cancel it. */
  sproutAction: (id: string, action: "approve" | "decline" | "pause" | "resume" | "cancel") => post<{ task: AssistantTask }>(`/api/assistant/tasks/${encodeURIComponent(id)}`, { action }),
  /** Edits a sprout. `revision` is the revision the edit was made on; the bot answers 409 when it has changed since. */
  updateSprout: (id: string, change: Partial<Pick<AssistantTask, "wake" | "rules" | "effort">> & { revision: number }) => call<{ task: AssistantTask }>("PATCH", `/api/assistant/tasks/${encodeURIComponent(id)}`, change),
  decideApproval: (id: string, decision: "approve" | "deny", always?: boolean) => post<{ approval: ApprovalRequest }>(`/api/assistant/approvals/${encodeURIComponent(id)}`, { decision, ...(always && { always }) }),
  connectors: () => get<{ connectors: AssistantConnector[] }>("/api/assistant/connectors"),
  saveConnector: (connector: { name: string; url: string; token?: string }) => call<{ connectors: AssistantConnector[] }>("PUT", "/api/assistant/connectors", connector),
  removeConnector: (name: string) => call<{ connectors: AssistantConnector[] }>("DELETE", `/api/assistant/connectors${qs({ name })}`),
};
export const api = {
  session: loadSession,
  transcribe,
  chats: () => call<ChatSummary[]>("GET", "/api/chats"),
  createChat: (server: string, project?: string) => call<{ id: string }>("POST", "/api/chats", { server, project }),
  /** Moves a chat into a project, or out of its project with null. */
  moveChat: (id: string, project: string | null) => call<ChatSummary>("PATCH", `${chat(id)}/project`, { project }),
  messages: (id: string, limit = 50) => call<{ messages: unknown[]; hasMore: boolean; streamId: number }>("GET", `${chat(id)}/messages?limit=${limit}`),
  send: (id: string, text: string, images: string[] = [], files: string[] = []) => call<{ id: string }>("POST", `${chat(id)}/messages`, { text, images, files }),
  update: (id: string, change: { title?: string; effort?: string; pro?: boolean }) => call<unknown>("PATCH", chat(id), change),
  remove: (id: string) => call<unknown>("DELETE", chat(id)),
  uploadImage: (id: string, file: File) => upload<ChatImage>(`${chat(id)}/images`, file),
  uploadFile: (id: string, file: File) => upload<ChatFile>(`${chat(id)}/files`, file),
  removeImage: (id: string, imageId: string) => call<unknown>("DELETE", `${chat(id)}/images/${encodeURIComponent(imageId)}`),
  removeFile: (id: string, fileId: string) => call<unknown>("DELETE", `${chat(id)}/files/${encodeURIComponent(fileId)}`),
  shares: (id: string) => call<{ shares: ChatShare[] }>("GET", `${chat(id)}/shares`),
  createShare: (id: string) => call<{ id: string }>("POST", `${chat(id)}/shares`, {}),
  revokeShare: (id: string, shareId: string) => call<unknown>("POST", `${chat(id)}/shares/${encodeURIComponent(shareId)}/revoke`, {}),
  refreshShare: (id: string, shareId: string) => call<{ id: string; frozen_at: number }>("POST", `${chat(id)}/shares/${encodeURIComponent(shareId)}/refresh`, {}),
  continueShare: (shareId: string) => call<{ id: string; title: string }>("POST", `/api/shares/${encodeURIComponent(shareId)}/continue`, {}),
  usage: (server: string) => get<Usage>(`/api/usage${qs({ server })}`),
  useReset: (server: string, kind: string) => post<Usage>("/api/usage/reset", { server, kind }),
  logout: () => call<unknown>("POST", "/api/logout", {}),
  stop: (id: string) => call<{ stopped: number }>("POST", `${chat(id)}/stop`, {}),
  /** The request (turn) of a run. A saved reply names its runs, not its turn. */
  turnEvents: (id: string, turn: string) => call<{ events: EngineEvent[]; at?: (number | null)[] }>("GET", `${chat(id)}/turns/${encodeURIComponent(turn)}/events`),
  /** The live engine events of a chat. No position: the stream starts at the newest event. */
  eventsUrl: (id: string) => `${chat(id)}/events`,
  ...projectCalls,
  ...assistantCalls,
  /** The signed-in user's memories for the Memory page. The filters are a search text, a scope ("personal" or "project:<id>") and the offset of the page. */
  memoryList: (filter: { query?: string; scope?: string; offset?: number }) => get<MemoryList>(`/api/memories${qs(filter)}`),
  deleteMemory: (id: string) => call<unknown>("DELETE", `/api/memories/${encodeURIComponent(id)}`),
};

const incognitoPath = (id: string) => `/api/incognito/${encodeURIComponent(id)}`;
/** An incognito chat: not saved, nobody else sees it, and it ends when the tab closes. Its history is the event stream's replay. */
export const incognito = {
  create: () => post<{ id: string }>("/api/incognito"),
  send: (id: string, change: { text: string; effort?: string; pro?: boolean }) => post<unknown>(`${incognitoPath(id)}/messages`, change),
  stop: (id: string) => post<unknown>(`${incognitoPath(id)}/stop`),
  eventsUrl: (id: string) => `${incognitoPath(id)}/events`,
  /** Ends the chat when the page goes away. keepalive lets the request leave while the page unloads. */
  end: (id: string) => {
    void fetch(incognitoPath(id), { method: "DELETE", headers: { "X-CSRF-Token": csrf }, keepalive: true }).catch(() => {});
  },
};
