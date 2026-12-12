// An incognito chat: not saved, nobody else can see it, and it ends when the tab closes. /private makes one and
// opens /private/$id. The page shows a banner over the chat. A 404 from the bot means the chat has ended.
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Button } from "agentic-ui-kit";
import { useEffect, useMemo, useRef, useState } from "react";
import { ApiError, incognito } from "./api";
import { Chat, type ChatSource } from "./chat";
import { PageLoading, PageNote } from "./ui/page-state";

const BANNER = "Incognito chat. Not saved, and nobody else can see it. It ends when you close this tab.";
const ENDED = "This incognito chat has ended.";

/** The ended flag of a chat, kept in the query cache. The page and the chat's calls both set it. */
const endedKey = (id: string | undefined) => ["incognito-ended", id ?? ""] as const;

/**
 * Marks the chat ended on a 404 and throws the page's own text, not the bot's, so the chat's error toast shows the same
 * copy as the ended notice. Other errors pass on as they are.
 */
const endedOn = (client: QueryClient, chat: string) => (e: unknown): never => {
  if (e instanceof ApiError && e.status === 404) {
    client.setQueryData(endedKey(chat), true);
    throw new Error(ENDED);
  }
  throw e;
};

/** Chats whose page left and wait for their end. A StrictMode remount of the same chat takes its entry back. */
const leaving = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Ends an incognito chat when its page goes: on pagehide (closing the tab) and on unmount (leaving inside the app).
 * Returns the function that runs on unmount.
 */
export function endWhenLeft(id: string): () => void {
  clearTimeout(leaving.get(id));
  leaving.delete(id);
  const end = () => incognito.end(id);
  window.addEventListener("pagehide", end);
  return () => {
    window.removeEventListener("pagehide", end);
    // A tick later, so a StrictMode remount of the same chat (setup, cleanup, setup) cancels it.
    leaving.set(id, setTimeout(() => { leaving.delete(id); end(); }, 0));
  };
}

export function IncognitoPage({ id }: { id?: string }) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const { data: ended = false } = useQuery({ queryKey: endedKey(id), queryFn: () => false, staleTime: Infinity });
  const [failed, setFailed] = useState<string | null>(null);
  const [effort, setEffort] = useState("medium");
  const [pro, setPro] = useState(false);
  const started = useRef(false);

  // The /private route makes the chat once (StrictMode runs effects twice, the ref keeps it to one), then replaces the URL.
  useEffect(() => {
    if (id || started.current) return;
    started.current = true;
    void incognito.create()
      .then(({ id: made }) => navigate({ to: "/private/$id", params: { id: made }, replace: true }))
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 404) client.setQueryData(endedKey(undefined), true);
        else setFailed(e instanceof Error ? e.message : "Could not start an incognito chat.");
      });
  }, [id, client, navigate]);

  useEffect(() => (id ? endWhenLeft(id) : undefined), [id]);

  const source = useMemo<ChatSource>(() => ({
    messages: async () => [],
    send: (chat, text, options) => incognito.send(chat, { text, ...options }).catch(endedOn(client, chat)),
    // The bot answers a stop with 204 and no count, so a stop always reads as stopped.
    stop: (chat) => incognito.stop(chat).then(() => ({ stopped: 1 })).catch(endedOn(client, chat)),
    eventsUrl: incognito.eventsUrl,
    gone: () => client.setQueryData(endedKey(id), true),
  }), [client, id]);

  if (ended) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-chat-fg">{ENDED}</p>
        <Button onPress={() => void navigate({ to: "/private" })}>New incognito chat</Button>
      </div>
    );
  }

  const body = failed ? <PageNote>{failed}</PageNote>
    : !id ? <PageLoading />
    : (
      <Chat
        id={id}
        source={source}
        hideAttach
        title=""
        effort={effort}
        onEffort={setEffort}
        pro={pro}
        onPro={setPro}
        onCreate={() => Promise.resolve(id)}
        onSent={() => {}}
        project={null}
        projects={[]}
        onMove={() => {}}
      />
    );
  return (
    <div className="flex h-full min-h-0 flex-col">
      <p role="note" className="border-b border-border px-4 py-2 text-sm text-muted">{BANNER}</p>
      <div className="min-h-0 flex-1">{body}</div>
    </div>
  );
}
