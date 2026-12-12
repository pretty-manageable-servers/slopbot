import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Chat } from "./chat";
import { IncognitoPage, endWhenLeft } from "./incognito-page";

// The server render has no browser: the phone query and the server pick read the window, so they are fixed here.
vi.mock("slop-ui-components", async (importOriginal) => ({ ...(await importOriginal<typeof import("slop-ui-components")>()), useMediaQuery: () => false }));
vi.mock("./data", async (importOriginal) => ({ ...(await importOriginal<typeof import("./data")>()), useServer: () => ({ id: "s1", name: "Home", icon: null, admin: false }) }));

const client = () => new QueryClient();

describe("incognito page", () => {
  it("banner shows", () => {
    const html = renderToString(<QueryClientProvider client={client()}><IncognitoPage /></QueryClientProvider>);
    expect(html).toContain("Incognito chat. Not saved, and nobody else can see it. It ends when you close this tab.");
  });

  it("ended chat shows the end notice", () => {
    const c = client();
    c.setQueryData(["incognito-ended", "chat-1"], true);
    const html = renderToString(<QueryClientProvider client={c}><IncognitoPage id="chat-1" /></QueryClientProvider>);
    expect(html).toContain("This incognito chat has ended.");
    expect(html).toContain("New incognito chat");
  });

  it("no attach button", () => {
    const chat = (hideAttach: boolean) => renderToString(
      <QueryClientProvider client={client()}>
        <Chat id={undefined} hideAttach={hideAttach} title="" effort="medium" onEffort={() => {}} pro={false} onPro={() => {}}
          onCreate={() => Promise.resolve("chat-1")} onSent={() => {}} project={null} projects={[]} onMove={() => {}} />
      </QueryClientProvider>,
    );
    // The same chat without hideAttach shows the attach button, so the check below is not empty.
    expect(chat(false)).toContain("Attach");
    expect(chat(true)).not.toContain("Attach");
  });
});

describe("endWhenLeft", () => {
  const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    fetchMock.mockClear();
  });

  it("ends the chat when its page leaves", () => {
    endWhenLeft("chat-1")();
    vi.runAllTimers();
    expect(fetchMock).toHaveBeenCalledWith("/api/incognito/chat-1", expect.objectContaining({ method: "DELETE", keepalive: true }));
  });

  it("a remount of the same chat, as StrictMode does, cancels the end", () => {
    endWhenLeft("chat-1")();
    endWhenLeft("chat-1");
    vi.runAllTimers();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
