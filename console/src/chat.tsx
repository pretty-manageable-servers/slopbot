// One private chat on screen: the saved messages, then the bot's live stream folded into kit messages.
import { AttachButton, AttachmentRow, Button, ChatHeader, ChatView, DictationButton, EmptyState, ModelPicker, SidebarToggle, useAttachments } from "agentic-ui-kit";
import { Badge, Button as LibraryButton, Menu, MenuItem, MenuList, MenuSeparator, MenuTrigger, PHONE_QUERY, Switch, Tooltip, useMediaQuery } from "slop-ui-components";
import { ChevronsUpDown, Folder, Info, Paperclip, Share, Sprout, Square } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import type { ProjectSummary } from "./api-types";
import { useServer } from "./data";
import { attachmentIds, attachmentKind, attachmentProblem } from "./chat/attachments";
import { DraftsFold } from "./chat/drafts-fold";
import { ImageViewer, imageClicked, type ViewedImage } from "./chat/image-viewer";
import { ShareDialog } from "./chat/share-dialog";
import { UsageMeter } from "./chat/usage-meter";
import { DRAFTS_KIND, STOPPED_KIND, WAKE_KIND, applyEngineEvent, chatMessages, emptyChat, pendingSend, proLine, proProgress, repliesOf, runTurnsOf, timedEvents, toKitMessage, withPending, type Draft, type PendingSend, type BotMessage, type ChatState, type TurnSource } from "./events";
import { useTurns } from "./use-turns";
import { Logo } from "./logo";
import { useConsoleDictation } from "./ui/dictation";
import { usePausedComposer } from "./llm-status";
import { notify, notifyError } from "./ui/feedback";
import { openEngineStream } from "./ui/live";
import { PageLoading, PageNote } from "./ui/page-state";
import { ChatVisuals } from "./ui-components";

const ASK_WARNING = "Only send what you wrote yourself. A prompt from someone else can make Slopbot use tools or read data you did not mean to share.";

/** The question of a link, waiting in its chat's composer until it is sent or cleared. Kept for the page's life. */
export const linkedAsks = new Map<string, string>();
/** The send that is not on the page yet, by chat. A new chat's page reads it when it opens. */
const pendingSends = new Map<string, PendingSend>();

/** A new chat has no turns to load. */
const NO_TURNS: TurnSource = { turnEvents: async () => [] };

/** The one model for now. Its effort levels are the bot's (EFFORTS in src/domain.ts). */
const MODELS = [{
  id: "pangaea",
  label: "Pangaea",
  description: "For your everyday tasks",
  efforts: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium", recommended: true }, { id: "xhigh", label: "Extra" }],
  defaultEffort: "medium",
}];

/** Uploads one file to the route of its kind. Resolves to the id the message sends. */
const uploadAttachment = (chat: string, file: File) => (attachmentKind(file.type) === "image"
  ? api.uploadImage(chat, file).then((image) => image.imageId)
  : api.uploadFile(chat, file).then((saved) => saved.fileId));
/** Deletes an uploaded attachment on the server. Used when it is removed before the send. */
const deleteAttachment = (chat: string, mime: string, id: string) => (attachmentKind(mime) === "image"
  ? api.removeImage(chat, id)
  : api.removeFile(chat, id));

/**
 * Where a chat's history, sends and stop go. Without one, the saved chat API is used. An incognito chat
 * (incognito-page.tsx) gives its own: no title, Share or project, and no attachments.
 */
export interface ChatSource {
  /** The history to start from. An incognito chat has none: its stream replays what it has. */
  messages: (id: string) => Promise<unknown[]>;
  send: (id: string, text: string, options: { effort: string; pro: boolean }) => Promise<unknown>;
  stop: (id: string) => Promise<{ stopped: number }>;
  eventsUrl: (id: string) => string;
  /** The stream answered 404: the chat has ended. */
  gone?: () => void;
}

interface ChatProps {
  id: string | undefined;
  /** Where the chat's data comes from. Omitted for a saved chat. */
  source?: ChatSource;
  /** No attach button and no file drop: the chat takes no files. */
  hideAttach?: boolean;
  title: string;
  effort: string;
  onEffort: (effort: string) => void;
  /** Pro mode of the chat: lead agent with helpers, then 3 drafts and a judge. */
  pro: boolean;
  onPro: (pro: boolean) => void;
  /** Makes the chat for a new composer. It is called once, on the first attachment or the first send. */
  onCreate: () => Promise<string>;
  /** After a message is sent. A new chat's page opens on `chatId` then. */
  onSent: (chatId: string) => void;
  /** The project the chat is in, and the projects it can move to. */
  project: ProjectSummary | null;
  projects: ProjectSummary[];
  /** Moves the chat to a project, or out of its project with null. */
  onMove: (project: string | null) => void;
  /** A Bud chat (its home chat or a sprout's chat): the header shows Bud and this label, with no project chip. */
  bud?: string | undefined;
}

/** One private chat: the saved messages and the live stream, with the composer. A chat without an `id` is new. */
export function Chat({ id, source, hideAttach, title, effort, onEffort, pro, onPro, onCreate, onSent, project, projects, onMove, bud }: ChatProps) {
  const phone = useMediaQuery(PHONE_QUERY);
  const server = useServer();
  const [pending, setPending] = useState(() => (id ? pendingSends.get(id) : undefined));
  // A new chat's first send shows at once, not after a loader.
  const [state, setState] = useState<ChatState | null>(id && !pending ? null : emptyChat());
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [viewing, setViewing] = useState<ViewedImage | null>(null);
  const [sharing, setSharing] = useState<string | null>(null);
  // The Share popover opens under the header's Share button, also from the title menu.
  const shareButton = useRef<HTMLSpanElement>(null);
  const [sending, setSending] = useState(false);
  const [ask, setAsk] = useState(() => (id ? linkedAsks.get(id) : undefined));
  const [draft, setDraft] = useState(ask ?? "");
  const dictation = useConsoleDictation();
  const paused = usePausedComposer();
  const fileInput = useRef<HTMLInputElement>(null);
  const made = useRef<Promise<string> | null>(null);

  useEffect(() => {
    if (!id) return;
    let close: (() => void) | undefined, closed = false;
    const open = async () => {
      const messages = (source ? await source.messages(id) : (await api.messages(id)).messages) as BotMessage[];
      if (closed) return;
      setState(emptyChat(messages.map((m) => toKitMessage(m, id)), repliesOf(messages), runTurnsOf(messages)));
      // Live engine events from the newest on. The steps of earlier replies are loaded by useTurns.
      close = openEngineStream(source ? source.eventsUrl(id) : api.eventsUrl(id), {
        onEvent: (envelope) => setState((s) => (s ? applyEngineEvent(s, envelope, id) : s)),
        onClosed: () => setStatus("Access ended. Reload to check again."),
        onStatus: setStatus,
        ...(source?.gone && { onGone: source.gone }),
      });
    };
    open().catch((e: Error) => setError(e.message));
    return () => { closed = true; close?.(); };
  }, [id]);

  // An incognito chat has no saved turns to load: its steps come from the stream.
  const turnSource = useMemo<TurnSource | undefined>(() => (source ? undefined : id ? {
    turnEvents: (turn) => api.turnEvents(id, turn).then(timedEvents),
  } : undefined), [id, source]);
  useTurns(state, setState, turnSource ?? NO_TURNS);

  const saved = useMemo(() => (state ? chatMessages(state) : []), [state]);
  const shown = useMemo(() => withPending(saved, pending), [saved, pending]);
  const messages = shown.messages;
  const busy = messages.some((m) => m.status === "streaming");
  const proStatus = state ? proProgress(state) : undefined;
  const progress = proStatus ? proLine(proStatus) : undefined;
  // Stop was pressed and the reply has not ended yet. The reply shows "Stopped" when it ends.
  const [stopping, setStopping] = useState(false);
  useEffect(() => { if (!busy) setStopping(false); }, [busy]);
  useEffect(() => {
    if (!shown.done) return;
    if (id) pendingSends.delete(id);
    setPending(undefined);
  }, [shown.done, id]);

  // A new composer makes its chat once, when the first file uploads or the first message sends.
  const ensureChat = (): Promise<string> => {
    if (id) return Promise.resolve(id);
    if (!made.current) made.current = onCreate().catch((e: unknown) => { made.current = null; throw e; });
    return made.current;
  };

  const attachments = useAttachments({
    upload: async (file, signal) => {
      const chat = await ensureChat();
      const fileId = await uploadAttachment(chat, file);
      // The draft was removed while it uploaded: the file is not wanted.
      if (signal.aborted) void deleteAttachment(chat, file.type, fileId).catch(() => {});
      return { fileId };
    },
  });

  const addFiles = (files: File[]) => {
    const accepted: File[] = [];
    for (const file of files) {
      const problem = attachmentProblem(file, attachments.attachments.length + accepted.length);
      if (problem) notify(problem, "error");
      else accepted.push(file);
    }
    attachments.addFiles(accepted);
  };

  const removeAttachment = (draftId: string) => {
    const draft = attachments.attachments.find((a) => a.id === draftId);
    attachments.remove(draftId);
    if (draft?.fileId) void ensureChat().then((chat) => deleteAttachment(chat, draft.mime, draft.fileId!)).catch(() => {});
  };

  const clearAsk = () => {
    if (id) linkedAsks.delete(id);
    setAsk(undefined);
  };

  const send = (text: string) => {
    const { images, files } = attachmentIds(attachments.attachments);
    clearAsk();
    setSending(true);
    const sent = pendingSend(text, attachments.attachments, saved.length);
    setPending(sent);
    let chat: string | undefined;
    void (async () => {
      chat = await ensureChat();
      pendingSends.set(chat, sent);
      if (source) await source.send(chat, text, { effort, pro });
      else await api.send(chat, text, images, files);
      attachments.clear();
      onSent(chat);
    })().catch((e: Error) => {
      // The text comes back when the field is still empty. The attachments stay for a retry.
      setDraft((current) => current || text);
      if (chat) pendingSends.delete(chat);
      setPending(undefined);
      notifyError(e);
    }).finally(() => setSending(false));
  };

  const stop = () => {
    if (!id || stopping) return;
    setStopping(true);
    (source ? source.stop(id) : api.stop(id)).then(({ stopped }) => {
      // A reply still waiting to start sends no events, so its thinking row turns into "Stopped" here.
      setPending((current) => {
        if (!current || !stopped) return current;
        const next = { ...current, stopped: true };
        pendingSends.set(id, next);
        return next;
      });
      if (!stopped) {
        setStopping(false);
        notify("Nothing to stop. The reply already ended.");
      }
    }).catch((e: unknown) => {
      setStopping(false);
      notifyError(e);
    });
  };

  // The Pro switch and model picker sit in the composer's toolbar; on a phone there is no room, so they go in a row under it.
  const modelControls = (
    <>
      <Tooltip content="Pro thinks longer, uses helpers and checks 3 drafts. It uses 2x usage.">
        <span className="inline-flex"><Switch aria-label="Pro" isSelected={pro} onChange={onPro}>Pro</Switch></span>
      </Tooltip>
      <ModelPicker models={MODELS} model="pangaea" onModelChange={() => {}} effort={effort} onEffortChange={onEffort} effortNote="More effort thinks longer and uses more of your limit." />
    </>
  );

  if (error) return <PageNote>{error}</PageNote>;
  if (!state) return <PageLoading />;
  return (
    <ChatVisuals>
    <div className="contents [&_ul>li_img]:cursor-zoom-in" onClick={(event) => {
      const image = imageClicked(event);
      if (image) setViewing(image);
    }}>
    <ChatView
      messages={messages}
      busy={busy}
      onSend={send}
      onStop={id ? stop : undefined}
      renderPart={(part) => {
        if (part.type !== "custom") return undefined;
        if (part.kind === STOPPED_KIND) return <StoppedNote />;
        if (part.kind === DRAFTS_KIND) return <DraftsFold drafts={(part.data as { drafts: Draft[] }).drafts} />;
        if (part.kind === WAKE_KIND) return <WakeNote {...(part.data as { label: string; text: string })} />;
        return undefined;
      }}
      header={
        <ChatHeader
          leading={<><SidebarToggle drawerOnly />{bud !== undefined ? <BudChip label={bud} /> : !source && <ProjectChip project={project} projects={projects} onMove={onMove} />}</>}
          title={!source && messages.length ? title || "New chat" : ""}
          menu={id && messages.length && !source ? <MenuList aria-label="Chat actions" className="min-w-56"><MenuItem icon={<Share />} onAction={() => setSharing(id)}>Share</MenuItem></MenuList> : undefined}
          actions={(status || (id && messages.length)) ? (
            <>
              {status && <span role="status">{status}</span>}
              {id && messages.length > 0 && !source && <span ref={shareButton} className="inline-flex"><Button variant="ghost" size="sm" onPress={() => setSharing(id)}>Share</Button></span>}
            </>
          ) : undefined}
        />
      }
      composer={{
        sendWhileBusy: true,
        isDisabled: paused.isDisabled,
        placeholder: messages.length ? "Reply to Slopbot…" : "How can I help you today?",
        value: draft,
        onChange: (text) => {
          setDraft(text);
          if (ask !== undefined && !text.trim()) clearAsk();
        },
        allowEmpty: attachments.attachments.length > 0,
        submitDisabled: attachments.uploading || sending,
        onFiles: hideAttach ? undefined : addFiles,
        leading: (
          <>
            {!hideAttach && (
            <AttachButton label="Attach">
              <MenuList aria-label="Add to this message" className="min-w-56"><MenuItem icon={<Paperclip />} onAction={() => fileInput.current?.click()}>Add images or files</MenuItem></MenuList>
            </AttachButton>
            )}
            <UsageMeter server={server.id} busy={busy} />
          </>
        ),
        above: (
          <>
            {stopping && <p role="status" className="mb-2 px-1 text-sm text-muted">Stopping…</p>}
            {progress && <p role="status" className="mb-2 px-1 text-sm text-muted"><span className="font-medium text-chat-fg">Pro thinking</span> · {progress.phase}{progress.summary && <span className="block truncate">{progress.summary}</span>}{progress.step && <span className="block truncate text-xs">Now: {progress.step}</span>}</p>}
            {paused.above}
            {ask !== undefined && (
              <div role="alert" className="mb-2 rounded-chat-sm bg-chat-warning-bg px-3 py-2 text-sm text-chat-fg">
                <strong className="font-medium">This question came from a link. Read it before you send it.</strong> {ASK_WARNING}
              </div>
            )}
            <AttachmentRow attachments={attachments.attachments} onRemove={removeAttachment} />
          </>
        ),
        dictation: dictation.state,
        trailing: (
          <>
            {dictation.supported && <DictationButton onPress={dictation.start} />}
            {!phone && modelControls}
          </>
        ),
      }}
      emptyState={(composer) => <EmptyState icon={<Logo size={40} />} greeting="What can Slopbot do for you?">{composer}{phone && <div className="mt-2 flex items-center justify-center gap-3">{modelControls}</div>}<Disclaimer /></EmptyState>}
      disclaimer={<>{phone && <div className="mb-1 flex items-center justify-center gap-3">{modelControls}</div>}<Disclaimer /></>}
    />
    {!hideAttach && (
    <input
      ref={fileInput}
      type="file"
      multiple
      hidden
      onChange={(event) => {
        addFiles(Array.from(event.currentTarget.files ?? []));
        event.currentTarget.value = "";
      }}
    />
    )}
    </div>
    <ImageViewer image={viewing} onClose={() => setViewing(null)} />
    <ShareDialog chatId={sharing} triggerRef={shareButton} onClose={() => setSharing(null)} />
    </ChatVisuals>
  );
}

const NO_PROJECT = "none";

/** Marks a Bud chat in the header, in place of the project chip. */
function BudChip({ label }: { label: string }) {
  return (
    <Badge tone="accent" icon={<Sprout aria-hidden className="size-3.5" />} className="max-w-56 truncate" data-testid="bud-chip">
      {label ? `Bud · ${label}` : "Bud"}
    </Badge>
  );
}

/** The chat's project as a chip. Its menu moves the chat to another project, or out of its project. */
function ProjectChip({ project, projects, onMove }: Pick<ChatProps, "project" | "projects" | "onMove">) {
  return (
    <MenuTrigger>
      <LibraryButton variant="ghost" size="sm" aria-label={project ? `Project: ${project.name}` : "Add to a project"}>
        <Folder aria-hidden className="size-3.5 shrink-0" />
        <span className="max-w-40 truncate">{project ? project.name : "Add to project"}</span>
        <ChevronsUpDown aria-hidden className="size-3.5 shrink-0" />
      </LibraryButton>
      <Menu aria-label="Move to project" selectionMode="single" selectedKeys={[project?.id ?? NO_PROJECT]} disallowEmptySelection
        onAction={(key) => onMove(key === NO_PROJECT ? null : String(key))}>
        <MenuItem key={NO_PROJECT} id={NO_PROJECT}>No project</MenuItem>
        <MenuSeparator />
        {projects.map((p) => <MenuItem key={p.id} id={p.id}>{p.name}</MenuItem>)}
      </Menu>
    </MenuTrigger>
  );
}

/** The end of a reply the user stopped. */
/** Under the composer and on the first screen. Darker than the kit's small print, with an icon, so users see it. */
function Disclaimer() {
  return (
    <span className="mt-2 inline-flex items-center justify-center gap-1.5 text-sm font-medium text-muted">
      <Info aria-hidden className="size-3.5 shrink-0" />
      AI can be wrong. Check facts that matter.
    </span>
  );
}

/** A Bud wake prompt, as a small centered note. The prompt text is behind "Show details". */
export function WakeNote({ label, text }: { label: string; text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col items-center gap-1 text-xs text-muted">
      <p className="m-0">Bud woke up · {label}</p>
      <button type="button" className="cursor-pointer border-0 bg-transparent p-0 text-xs text-muted underline" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Hide details" : "Show details"}</button>
      {open && <pre className="m-0 max-h-64 w-full overflow-auto whitespace-pre-wrap break-words rounded-chat-sm p-2 text-left font-mono text-xs">{text}</pre>}
    </div>
  );
}

function StoppedNote() {
  return (
    <p className="mt-1 flex items-center gap-1.5 text-sm text-muted">
      <Square aria-hidden className="size-3 fill-current" />
      You stopped this reply.
    </p>
  );
}
