export interface ToolActivity {
  readonly id: string;
  readonly name: string;
  readonly arguments?: import('./tools.js').ToolArgs;
  readonly status: 'running' | 'completed' | 'rejected' | 'failed' | 'delegated';
  readonly reused?: boolean;
  readonly durationMs?: number;
  readonly startedAt?: number;
  readonly reason?: string;
  /** The program code. Set only for run_tools_code. */
  readonly code?: string;
  /** The run_tools_code operation that made this call. */
  readonly parentId?: string;
  /** The provider tool call ID. Live events key a call by it. */
  readonly callId?: string;
  /** Result links for the web view (web_search hits). Set only on a completed call. */
  readonly results?: readonly ResultLink[];
}
export interface ResultLink { readonly title: string; readonly url: string }
const MAX_RESULT_LINKS = 10;
/** The title and URL of each hit in a tool result's data.results, for the web view. Other results give none. */
export function resultLinks(output: import('./tools.js').ToolOutput): { results?: ResultLink[] } {
  if (typeof output === 'string') return {};
  const data = output.data;
  const items = data && typeof data === 'object' && !Array.isArray(data) ? data.results : undefined;
  if (!Array.isArray(items)) return {};
  const results = items.flatMap(item => item && typeof item === 'object' && !Array.isArray(item) && typeof item.url === 'string'
    ? [{ title: typeof item.title === 'string' ? item.title.slice(0, 200) : '', url: item.url.slice(0, 2000) }] : []).slice(0, MAX_RESULT_LINKS);
  return results.length ? { results } : {};
}
export type ToolActivityObserver = (message: import('./domain.js').Message, activity: ToolActivity) => Promise<void>;
