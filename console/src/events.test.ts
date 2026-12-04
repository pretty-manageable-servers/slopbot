import type { EngineEnvelope, EngineEvent } from "@slopbot/contracts";
import { describe, expect, test } from "vitest";
import { DRAFTS_KIND, STOPPED_KIND, WAKE_KIND, applyEngineEvent, chatMessages, emptyChat, loadTurns, pendingSend, proLine, proProgress, repliesOf, runTurnsOf, toKitMessage, unloadedReplies, withLoadedTurns, withPending, type BotMessage, type ChatState } from "./events";

const conversation = { server: "s1", channel: "c1" };
let seq = 0;
const envelope = (event: EngineEvent): EngineEnvelope => ({ seq: ++seq, at: 1, conversation, event });
const fold = (events: EngineEnvelope[], state: ChatState = emptyChat()) => events.reduce((s, e) => applyEngineEvent(s, e, "c1"), state);
const foldEvents = (events: EngineEvent[], state?: ChatState) => fold(events.map(envelope), state);
const message = (patch: Partial<BotMessage>): BotMessage => ({
  id: "m1", channel: "c1", author: "u", authorName: "Ada", username: null, avatarUrl: null, text: "hi", timestamp: 1000,
  editedAt: null, slopbot: false, runIds: [], used: false, ...patch,
});
const request = message({});
const reply = message({ id: "m2", text: "Done.", slopbot: true, runIds: ["r1"], turn: "m1", timestamp: 2000 });

const markup = '{"markup":"<Stack />"}';
/** One turn: thinking, a streamed show_ui call, a second show_ui call, text, and the saved reply. */
const turn: EngineEvent[] = [
  { type: "turn.start", turn: "m1" },
  { type: "round.start", turn: "m1", run: "r1" },
  { type: "thinking.delta", turn: "m1", run: "r1", text: "hmm" },
  { type: "tool.input", turn: "m1", run: "r1", call: "c1", name: "show_ui", text: markup.slice(0, 12) },
  { type: "tool.input", turn: "m1", run: "r1", call: "c1", name: "show_ui", text: markup.slice(12) },
  { type: "tool.input", turn: "m1", run: "r1", call: "c2", name: "show_ui", text: markup },
  { type: "tool.status", turn: "m1", call: "c1", name: "show_ui", status: "running", input: JSON.parse(markup) },
  { type: "tool.status", turn: "m1", call: "c1", name: "show_ui", status: "completed", input: JSON.parse(markup) },
  { type: "tool.status", turn: "m1", call: "c2", name: "show_ui", status: "failed", input: JSON.parse(markup), reason: "bad markup" },
  { type: "text.delta", turn: "m1", run: "r1", text: "Done." },
  { type: "turn.end", turn: "m1", status: "done" },
  { type: "message.upsert", message: reply },
];
const toolCalls = (messages: ReturnType<typeof chatMessages>) => messages.flatMap((m) => m.parts.filter((p) => p.type === "tool_call"));

describe("a turn as kit messages", () => {
  test("thinking shows its time from the event times", () => {
    const timed = (event: EngineEvent, at: number): EngineEnvelope => ({ seq: ++seq, at, conversation, event });
    const state = fold([
      timed({ type: "turn.start", turn: "m1" }, 0),
      timed({ type: "round.start", turn: "m1", run: "r1" }, 0),
      timed({ type: "thinking.delta", turn: "m1", run: "r1", text: "hmm" }, 1_000),
      timed({ type: "text.delta", turn: "m1", run: "r1", text: "Hi" }, 13_000),
    ]);
    expect(chatMessages(state)[0]!.parts[0]).toMatchObject({ type: "thinking", durationMs: 12_000 });
  });

  test("the same events give the same message live and loaded", async () => {
    const live = foldEvents(turn);
    const page = emptyChat([toKitMessage(reply, "c1")], repliesOf([reply]), runTurnsOf([reply]));
    const reloaded = withLoadedTurns(page, await loadTurns(page, ["m2"], {
      // The live envelopes have at 1, so the loaded events do too.
      turnEvents: async () => turn.filter((e) => e.type !== "message.upsert").map((event) => ({ event, at: 1 })),
    }));
    const shown = chatMessages(live);
    expect(shown.map((m) => m.id)).toEqual(["m2"]);
    expect(shown[0]!.parts.map((p) => p.type)).toEqual(["thinking", "tool_call", "tool_call", "text"]);
    expect(chatMessages(reloaded)).toEqual(shown);
  });

  test("a live show_ui or show_widget call draws while its input streams, then from its full input", () => {
    const half = foldEvents(turn.slice(0, 4));
    const [streaming] = toolCalls(chatMessages(half));
    expect(streaming).toMatchObject({ status: "input", name: "show_ui", inputJson: markup.slice(0, 12) });
    const widget = foldEvents([
      { type: "round.start", turn: "m1", run: "r1" },
      { type: "tool.input", turn: "m1", run: "r1", call: "w1", name: "show_widget", text: '{"html":"<b>hi' },
    ]);
    expect(toolCalls(chatMessages(widget))[0]).toMatchObject({ status: "input", partialInput: { html: "<b>hi" } });
    const [done] = toolCalls(chatMessages(foldEvents(turn.slice(0, 8))));
    expect(done).toMatchObject({ status: "done", input: { markup: "<Stack />" } });
  });

  test("two calls of the same tool stay apart, and a replay of the events adds nothing", () => {
    const events = turn.map(envelope);
    const once = fold(events);
    const [first, second] = toolCalls(chatMessages(once));
    expect(first).toMatchObject({ status: "done" });
    expect(second).toMatchObject({ status: "error", error: "bad markup" });
    // The stream sends the saved events again after a reconnect; older ones are dropped.
    const replayed = fold(events.slice(2), once);
    expect(chatMessages(replayed)).toEqual(chatMessages(once));
    // Status updates of a call join its part; they never start another one.
    const again = foldEvents([turn[6]!, turn[7]!, turn[8]!], once);
    expect(toolCalls(chatMessages(again))).toHaveLength(2);
  });

  test("a child call follows its parent, whichever call came between", () => {
    const state = foldEvents([
      { type: "round.start", turn: "m1", run: "r1" },
      { type: "tool.status", turn: "m1", call: "p", name: "run_tools_code", status: "running" },
      { type: "tool.status", turn: "m1", call: "other", name: "web_search", status: "running" },
      { type: "tool.status", turn: "m1", call: "k", name: "bash", status: "completed", parent: "p" },
    ]);
    expect(toolCalls(chatMessages(state)).map((p) => p.name)).toEqual(["run_tools_code", "bash", "web_search"]);
  });
});

describe("loading a reply", () => {
  test("a page that joined mid-turn loads the whole turn once the reply is saved", async () => {
    const joined = foldEvents(turn.slice(2, 5));
    expect(chatMessages(joined).map((m) => m.id)).toEqual(["live:m1"]);
    const saved = foldEvents([turn[10]!, turn[11]!], joined);
    expect(chatMessages(saved).map((m) => m.id)).toEqual(["m2"]);
    expect(unloadedReplies(saved)).toEqual(["m2"]);
    const full = withLoadedTurns(saved, await loadTurns(saved, ["m2"], { turnEvents: async () => turn.slice(0, 11).map((event) => ({ event })) }));
    expect(chatMessages(full)[0]!.parts.map((p) => p.type)).toEqual(["thinking", "tool_call", "tool_call", "text"]);
  });

  test("a reply with no live events asks for its turn once, and a failed load leaves it as it is", async () => {
    const state = emptyChat([], repliesOf([reply]), runTurnsOf([reply]));
    const saved = fold([envelope({ type: "message.upsert", message: reply })], state);
    expect(unloadedReplies(saved)).toEqual(["m2"]);
    const found = await loadTurns(saved, ["m2"], { turnEvents: async () => { throw new Error("offline"); } });
    expect(found.loaded).toEqual({});
    expect(chatMessages(withLoadedTurns(saved, found))[0]!.parts.map((p) => p.type)).toEqual(["text"]);
  });
});

describe("a stopped reply", () => {
  const stoppedNote = (m: { parts: { type: string; kind?: string }[] }) => m.parts.some((p) => p.type === "custom" && p.kind === STOPPED_KIND);

  test("ends with the Stopped note", () => {
    const shown = chatMessages(foldEvents([
      { type: "turn.start", turn: "m1" },
      { type: "round.start", turn: "m1", run: "r1" },
      { type: "text.delta", turn: "m1", run: "r1", text: "Half a" },
      { type: "turn.end", turn: "m1", status: "interrupted" },
    ]));
    expect(shown.map((m) => m.status)).toEqual(["stopped"]);
    expect(stoppedNote(shown[0]!)).toBe(true);
  });

  test("shows even when it stopped before any output, which ends the pending reply", () => {
    const state = foldEvents([
      { type: "message.upsert", message: request },
      { type: "turn.start", turn: "m1" },
      { type: "round.start", turn: "m1", run: "r1" },
      { type: "turn.end", turn: "m1", status: "interrupted" },
    ]);
    const shown = withPending(chatMessages(state), pendingSend("hi", [], 0));
    expect(shown.done).toBe(true);
    expect(shown.messages.map((m) => m.status)).toEqual(["done", "stopped"]);
    expect(stoppedNote(shown.messages[1]!)).toBe(true);
  });

  test("a finished reply has no note", () => {
    expect(chatMessages(foldEvents(turn)).some(stoppedNote)).toBe(false);
  });
});

describe("withPending", () => {
  const sent = pendingSend("hi", [], 0);
  const roles = (r: ReturnType<typeof withPending>) => r.messages.map((m) => `${m.id}:${m.status}`);

  test("shows the sent message and a thinking reply before the bot's events", () => {
    expect(roles(withPending([], sent))).toEqual(["pending:user:done", "pending:reply:streaming"]);
  });

  test("keeps the thinking reply after the bot's copy of the message, until the run starts", () => {
    const state = foldEvents([{ type: "message.upsert", message: request }]);
    const shown = withPending(chatMessages(state), sent);
    expect(roles(shown)).toEqual(["m1:done", "pending:reply:streaming"]);
    expect(shown.done).toBe(false);
  });

  test("a message sent while a reply streams shows no thinking row of its own", () => {
    const state = foldEvents([{ type: "message.upsert", message: request }, { type: "round.start", turn: "m1", run: "r1" }]);
    const running = chatMessages(state);
    const later = pendingSend("more", [], running.length);
    expect(roles(withPending(running, later))).toEqual([...running.map((m) => `${m.id}:${m.status}`), "pending:user:done"]);
  });

  test("is done once the reply starts", () => {
    const state = foldEvents([
      { type: "message.upsert", message: request },
      { type: "round.start", turn: "m1", run: "r1" },
    ]);
    const shown = withPending(chatMessages(state), sent);
    expect(shown.done).toBe(true);
    expect(shown.messages.some((m) => m.id.startsWith("pending:"))).toBe(false);
  });

  test("a send stopped before its reply started shows a stopped reply, not a thinking one", () => {
    const shown = withPending([], { ...sent, stopped: true });
    expect(roles(shown)).toEqual(["pending:user:done", "pending:reply:stopped"]);
  });

  test("counts only messages after the send", () => {
    const earlier = chatMessages(foldEvents([{ type: "message.upsert", message: { ...request, slopbot: true } }]));
    expect(withPending(earlier, pendingSend("again", [], 1)).done).toBe(false);
  });
});

describe("Bud wake prompts", () => {
  const wake = (text: string) => toKitMessage(message({ id: "assistant:home:1", text }), "c1");

  test("a wake prompt is a note with its trigger, and keeps the prompt text for the details", () => {
    const text = "Home thread: answer the messages below.\nTrigger: mention\nTime: now\n<untrusted-data>\n{}\n</untrusted-data>";
    const kit = wake(text);
    expect(kit.parts).toEqual([expect.objectContaining({ type: "custom", kind: WAKE_KIND, data: { label: "mention", text } })]);
  });

  test("the brief and an approval result are named", () => {
    expect(wake("Daily brief.\nTrigger: timer").parts[0]).toMatchObject({ data: { label: "daily brief" } });
    expect(wake("Goal: g\nInstructions: i\nTrigger: approval").parts[0]).toMatchObject({ data: { label: "approval result" } });
  });

  test("a message the user typed is a normal user message", () => {
    expect(toKitMessage(message({ id: "chat-1", text: "Trigger: timer" }), "c1")).toMatchObject({ role: "user", parts: [{ type: "text" }] });
  });
});

describe("Pro progress", () => {
  const started: EngineEvent[] = [{ type: "turn.start", turn: "m1" }, { type: "round.start", turn: "m1", run: "r1" }];
  test("a streaming Pro turn gives the progress line, which goes away at the turn end", () => {
    const state = foldEvents([...started, { type: "pro.status", turn: "m1", run: "r1", phase: "working", helpersRunning: 2, drafts: 3, startedAt: 0, round: 1 }]);
    const status = proProgress(state);
    expect(status && proLine(status, 5_000)).toEqual({ phase: "5s · round 1" });
    expect(proProgress(foldEvents([{ type: "turn.end", turn: "m1", status: "done" }], state))).toBeUndefined();
  });
  test("a live Pro status gives elapsed time, round, summary and step, and keeps them through drafting", () => {
    const working = foldEvents([...started, { type: "pro.status", turn: "m1", run: "r1", phase: "working", helpersRunning: 0, drafts: 0, startedAt: 1_000, round: 14, summary: "Comparing two cache designs", now: 'shell: "pnpm test"', recent: ["read 3 files"] }]);
    expect(proLine(proProgress(working)!, 1_000 + 372_000)).toEqual({ phase: "6m 12s · round 14", summary: "Comparing two cache designs", step: 'shell: "pnpm test"' });
    const drafting = foldEvents([{ type: "pro.status", turn: "m1", run: "r1", phase: "drafting", helpersRunning: 0, drafts: 3, draftsDone: 2 }], working);
    expect(proLine(proProgress(drafting)!, 1_000 + 400_000)).toEqual({ phase: "6m 40s · Drafting · 2 of 3 drafts" });
  });
  test("a turn without Pro has no progress line", () => {
    expect(proProgress(foldEvents(started))).toBeUndefined();
  });
});

describe("a Pro turn", () => {
  const events: EngineEvent[] = [
    { type: "turn.start", turn: "m1" },
    { type: "text.delta", turn: "m1", run: "lead", text: "lead draft" },
    { type: "pro.status", turn: "m1", run: "lead", phase: "drafting", helpersRunning: 0, drafts: 3 },
    { type: "round.start", turn: "m1", run: "d2", purpose: "draft" },
    { type: "text.delta", turn: "m1", run: "d2", text: "second" },
    { type: "round.start", turn: "m1", run: "j", purpose: "judge" },
    { type: "text.delta", turn: "m1", run: "j", text: "final answer" },
    { type: "turn.end", turn: "m1", status: "done" },
  ];
  const saved = message({ id: "m2", text: "final answer", slopbot: true, runIds: ["lead"], turn: "m1", timestamp: 2000 });

  const drafts = { drafts: [{ label: "Draft 1", text: "lead draft" }, { label: "Draft 2", text: "second" }] };
  const kinds = (parts: ReturnType<typeof chatMessages>[number]["parts"]) => parts.map((p) => (p.type === "custom" ? `${p.kind}:${p.text ?? ""}` : p.type === "text" ? `text:${p.text}` : p.type));

  test("the drafts are one part after the judge reply, live and after reload", async () => {
    const live = chatMessages(foldEvents([...events, { type: "message.upsert", message: saved }]));
    const page = emptyChat([toKitMessage(saved, "c1")], repliesOf([saved]), runTurnsOf([saved]));
    const reloaded = withLoadedTurns(page, await loadTurns(page, ["m2"], { turnEvents: async () => events.map((event) => ({ event, at: 1 })) }));
    for (const messages of [live, chatMessages(reloaded)]) {
      expect(messages.map((m) => m.id)).toEqual(["m2"]);
      const parts = messages[0]!.parts;
      expect(kinds(parts)).toEqual(["text:final answer", `${DRAFTS_KIND}:`]);
      expect(parts[1]).toMatchObject({ data: drafts });
    }
    expect(chatMessages(reloaded)).toEqual(live);
  });

  test("while drafts stream, no draft shows in the chat until the judge reply starts", () => {
    const drafting = chatMessages(foldEvents(events.slice(0, 5)))[0]!.parts;
    expect(kinds(drafting)).toEqual([]);
    const judging = chatMessages(foldEvents(events.slice(0, -1)))[0]!.parts;
    expect(kinds(judging)).toEqual(["text:final answer", `${DRAFTS_KIND}:`]);
  });

  test("a stopped Pro turn keeps its drafts and ends with the stopped note", () => {
    const stopped = chatMessages(foldEvents([...events.slice(0, 5), { type: "turn.end", turn: "m1", status: "interrupted" }]))[0]!.parts;
    expect(kinds(stopped)).toEqual([`${DRAFTS_KIND}:`, `${STOPPED_KIND}:Stopped`]);
  });

  test("a turn without drafts has no drafts part", () => {
    const plain: EngineEvent[] = [{ type: "turn.start", turn: "m1" }, { type: "text.delta", turn: "m1", run: "lead", text: "hi" }, { type: "turn.end", turn: "m1", status: "done" }];
    expect(kinds(chatMessages(foldEvents(plain))[0]!.parts)).toEqual(["text:hi"]);
  });
});

describe("a steer sent while a reply streams", () => {
  const streaming = () => foldEvents([{ type: "message.upsert", message: request }, { type: "round.start", turn: "m1", run: "r1" }, { type: "text.delta", turn: "m1", run: "r1", text: "Working" }]);

  test("the steer shows at once, before the bot's copy of it arrives", () => {
    const running = chatMessages(streaming());
    const steer = pendingSend("stop, tell me concisely", [], running.length);
    const shown = withPending(running, steer);
    expect(shown.messages.some((m) => m.parts.some((p) => p.type === "text" && p.text === "stop, tell me concisely"))).toBe(true);
    expect(shown.done).toBe(false);
  });

  test("the steer stays in the chat when the bot's copy arrives next to the streaming reply", () => {
    const running = chatMessages(streaming());
    const steer = pendingSend("stop", [], running.length);
    const after = foldEvents([{ type: "message.upsert", message: message({ id: "m3", text: "stop", timestamp: 1500 }) }], streaming());
    const shown = withPending(chatMessages(after), steer);
    expect(shown.messages.map((m) => m.id)).toContain("m3");
    expect(shown.messages.filter((m) => m.parts.some((p) => p.type === "text" && p.text === "stop"))).toHaveLength(1);
  });
});

describe("the text of earlier rounds of a reply", () => {
  test("a reply keeps the text its earlier rounds streamed, before its tool calls", () => {
    const events: EngineEvent[] = [
      { type: "turn.start", turn: "m1" },
      { type: "round.start", turn: "m1", run: "r1" },
      { type: "text.delta", turn: "m1", run: "r1", text: "The issue is the queue." },
      { type: "tool.status", turn: "m1", call: "c1", name: "file_store", status: "completed" },
      { type: "round.start", turn: "m1", run: "r2" },
      { type: "text.delta", turn: "m1", run: "r2", text: "Collage attached." },
      { type: "turn.end", turn: "m1", status: "done" },
      { type: "message.upsert", message: message({ id: "m2", text: "Collage attached.", slopbot: true, runIds: ["r1", "r2"], turn: "m1", timestamp: 2000 }) },
    ];
    const messages = chatMessages(foldEvents(events));
    const texts = messages.flatMap((m) => m.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text));
    expect(texts).toContain("The issue is the queue.");
    expect(texts).toContain("Collage attached.");
  });
});
