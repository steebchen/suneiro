import { createContext, useContext, useLayoutEffect, useRef, useState } from "react";
import clsx from "clsx";
import { ArrowRight, Check, CircleAlert, CircleCheck, Clock, Eraser, Loader2, MessageCircleQuestion, Network, Search, ShieldQuestion, X } from "lucide-react";
import { useNarrow } from "../lib/narrow";
import { clearedInCloud } from "../lib/archive";
import { IS_WEB } from "../lib/platform";
import { actions, inList, rootNeedsModel, useStore, workspaceActivity, type PendingQuestion } from "../lib/store";
import { ROOT_ID, noteWords, type RootNote, type RootNoteRow, type RootRequest, type RootSchedulePaused, type RootStep } from "../lib/root";
import { type CardSchedule, cardParts, pausedWhy } from "../lib/schedule";
import { Chat } from "./Chat";
import { ChatMenu } from "./DeleteChat";
import { RootInbox } from "./RootInbox";
import { transport } from "../lib/transport";

export const ROOT_TAGLINE = "One chat above all your projects.";

/** Root's mark: always the same filled tile, so it never looks like a workspace. */
export function RootMark({ size = 20 }: { size?: number }) {
  return (
    <span className="inline-flex shrink-0 items-center justify-center rounded-md bg-accent text-accent-fg" style={{ width: size, height: size }}>
      <Network size={Math.round(size * 0.6)} />
    </span>
  );
}

/** Pinned above the projects. */
export function RootButton() {
  const active = useStore((s) => s.page === "root" || s.page === "rootMemory");
  const view = useStore((s) => s.views[ROOT_ID]);
  const waiting = useStore((s) => s.workspaces.filter((w) => inList(w) && workspaceActivity(s, w.id) === "needs-input").length);
  const asks = view?.questions.length ?? 0;
  const question = useStore((s) => s.rootAsks) && view?.state !== "running" && !view?.outgoing;
  const narrow = useNarrow();
  // Only where the cloud deployment has a Root.
  if (IS_WEB && !view) return null;
  const status = asks
    ? "Needs your OK"
    : view?.state === "running"
      ? "Working…"
      : question
        ? "Needs your answer"
      : waiting
        ? `${waiting} ${IS_WEB ? "task" : "chat"}${waiting === 1 ? " needs" : "s need"} you`
        : `Oversees all your ${IS_WEB ? "tasks" : "chats"}`;
  return (
    <button
      data-navigates
      onClick={() => actions.openRoot()}
      title={IS_WEB ? "Root" : "Root (⌘0)"}
      className={clsx(
        narrow ? "mb-1.5 flex min-h-11 w-full items-center gap-2 rounded-lg border px-2 text-left" : "mb-1.5 flex w-full items-center gap-2.5 rounded-lg border px-2 py-2 text-left",
        active ? "border-accent/50 bg-accent/15" : "border-accent/25 bg-accent/5 hover:bg-accent/10",
      )}
    >
      <RootMark size={narrow ? 24 : 26} />
      {narrow ? (
        <>
          <span className="shrink-0 text-sm font-medium text-fg">Root</span>
          <span className={clsx("min-w-0 flex-1 truncate text-xs", asks || question || waiting ? "text-warn" : "text-muted")}>{status}</span>
        </>
      ) : (
        <span className="min-w-0 flex-1">
          <span className="block font-medium text-fg">Root</span>
          <span className={clsx("block truncate text-[11px]", asks || question || waiting ? "text-warn" : "text-muted")}>{status}</span>
        </span>
      )}
      {view?.state === "running" ? (
        <span className="pulse size-2 shrink-0 rounded-full bg-accent" />
      ) : view?.unread ? (
        <span className="size-2 shrink-0 rounded-full bg-add-fg" aria-label="Unread" />
      ) : null}
    </button>
  );
}

/** Why Root can't work yet, with where to fix it. */
function useBlocked(): { text: string; action: string; run: () => void } | null {
  const claude = useStore((s) => s.agentStatus?.find((a) => a.id === "claude"));
  if (!claude || (claude.installed && claude.loggedIn)) return null;
  return {
    text: `Root runs on Claude Code with your own login. ${claude.installed ? "Sign in to Claude Code" : "Install Claude Code"} to use it; your other agents keep working as before.`,
    action: "Open Settings",
    run: () => actions.openSettings(true),
  };
}

export function RootView() {
  const session = useStore((s) => s.sessions[ROOT_ID]?.[0]);
  const held = useStore((s) => s.rootHeld);
  const alwaysAllow = useStore((s) => s.rootModels?.alwaysAllow);
  const blocked = useBlocked();
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-13 shrink-0 items-center gap-2.5 border-b border-border px-3" data-tauri-drag-region>
        <RootMark />
        <span className="font-medium" data-tauri-drag-region>Root</span>
        <span className="truncate text-xs text-muted" data-tauri-drag-region>
          {IS_WEB ? "Sees all your Cloud tasks." : "Sees all your chats, on this Mac and in Suneiro Cloud."}
        </span>
        {IS_WEB && session && <div className="ml-auto"><ChatMenu workspaceId={ROOT_ID} title="Root" onMemory={actions.openRootMemory} alwaysAllow={alwaysAllow ? { on: alwaysAllow.messages, toggle: () => void actions.setRootAlwaysAllow(!alwaysAllow.messages) } : undefined} /></div>}
      </header>
      {blocked && (
        <div className="flex flex-wrap items-center gap-3 border-b border-border bg-warn/10 px-4 py-2.5 text-xs">
          <span className="min-w-0 flex-1">{blocked.text}</span>
          <button onClick={blocked.run} className="rounded-md bg-accent px-2.5 py-1 font-medium text-accent-fg">{blocked.action}</button>
        </div>
      )}
      {IS_WEB && session && <RootInbox />}
      {held > 0 && (
        <div className="border-b border-border bg-panel px-4 py-2 text-xs text-muted">
          {held} note{held === 1 ? "" : "s"} from {IS_WEB ? "tasks" : "chats"} {held === 1 ? "is" : "are"} waiting. Root pauses after a few notes without you; write to it to continue.
        </div>
      )}
      {session ? <Chat key={session.id} sessionId={session.id} workspaceId={ROOT_ID} /> : <div className="flex flex-1 items-center justify-center text-muted"><Loader2 size={14} className="animate-spin" /></div>}
    </div>
  );
}

/** What Root is for, with prompts that work right away. */
export function RootEmpty() {
  const project = useStore((s) => s.repos.find((r) => !r.unavailable)?.name);
  // Without a model an idea waits in the text box, like anything else the user writes.
  const ask = (text: string) => (rootNeedsModel(useStore.getState()) ? fill(text) : void actions.send(ROOT_ID, text));
  const fill = (text: string) => {
    actions.setDraft(ROOT_ID, text);
    document.querySelector<HTMLTextAreaElement>("textarea[data-composer]")?.focus();
  };
  const ideas: [string, () => void][] = [
    ["What needs me?", () => ask("What needs me?")],
    ["Summarise today", () => ask("Summarise today")],
    [`Start a task in ${project ?? "a project"}…`, () => fill(`Start a task in ${project ?? ""} to `)],
    IS_WEB ? ["Which task changed…", () => fill("Which task changed ")] : ["Which chat changed…", () => fill("Which chat changed ")],
  ];
  return (
    <div className="mx-auto mt-20 flex max-w-lg flex-col items-center px-6 text-center">
      <RootMark size={44} />
      <h2 className="mt-4 text-[17px] font-medium">{ROOT_TAGLINE}</h2>
      <p className="mt-1.5 leading-relaxed text-muted">
        {IS_WEB
          ? "Ask what is going on, or say what to start or clear. A plain command like “Stop the billing task” runs right away, one per message. Everything else waits for your OK."
          : "Ask what is going on, or say what to start or clear. A plain command like “Stop the billing chat” runs right away, one per message. Everything else, and all Suneiro Cloud work, waits for your OK."}
      </p>
      <p className="mt-2 text-xs leading-relaxed text-muted">
        {IS_WEB
          ? "This chat is stored in Suneiro Cloud, like your tasks, and keeps going when you close the page."
          : "Root runs on your Claude account, so the chats it reads go to Anthropic, also those from Codex, OpenCode and Suneiro Cloud."}
      </p>
      <div className="mt-5 flex flex-wrap justify-center gap-2">
        {ideas.map(([label, run]) => (
          <button key={label} onClick={run} className="rounded-full border border-border bg-elevated px-3 py-1.5 text-xs hover:border-accent/50 hover:bg-hover">
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}

function OpenChat({ workspaceId, sessionId, title, project }: { workspaceId: string; sessionId: string; title: string; project: string }) {
  if (!useTaskLink(sessionId)) return <span className="flex min-w-0 gap-1 px-1 font-medium text-muted"><span className="truncate">{title}</span><span>{project}</span></span>;
  return (
    <button
      onClick={() => actions.openChat(workspaceId, sessionId)}
      title={`Open this ${IS_WEB ? "task" : "chat"} in ${project}`}
      className="flex min-w-0 items-center gap-1 rounded px-1 font-medium text-accent underline-offset-2 hover:underline"
    >
      <span className="truncate">{title}</span>
      <span className="shrink-0 font-normal text-muted">{project}</span>
    </button>
  );
}

const KIND: Record<RootNote["kind"], { label: string; icon: typeof Check; tone: string }> = {
  finished: { label: "finished", icon: CircleCheck, tone: "text-add-fg" },
  failed: { label: "failed", icon: CircleAlert, tone: "text-del-fg" },
  waiting: { label: "is waiting for you", icon: ShieldQuestion, tone: "text-warn" },
  question: { label: "has a question", icon: MessageCircleQuestion, tone: "text-warn" },
};

/** Notes that woke Root, each linked to its chat. */
export function NoteCards({ notes }: { notes: RootNote[] }) {
    return <>{notes.map((n, i) => <NoteRow key={i} note={{ ...n, noteId: String(i) }} legacy />)}</>;
}

/** Web: what one task told Root. All of it comes from the task, so it is shown as text and never formatted. */
export function NoteRow({ note, legacy = false }: { note: RootNoteRow & { workspaceId?: string }; legacy?: boolean }) {
  const { says, text: visible } = noteWords(note);
  // Before standalone notes, waiting text was part of the visible wake card.
  const text = legacy ? note.text : visible;
  const available = useTaskLink(note.chatId);
  const unlinked = useContext(NoTaskLinks);
  const kind = KIND[note.kind] ?? KIND.question;
  if (note.deleted) return <div data-root-note={note.kind} className="py-2 text-xs text-muted">A task that was deleted</div>;
  const title = note.title?.trim() || "Untitled task";
  const caption = <><span className="font-medium text-fg">From task · <bdi>{title}</bdi></span>{note.project && <span> · <bdi>{note.project}</bdi></span>}{note.chatId && <span className="ml-1 font-mono text-[10px]">#{note.chatId.slice(-8)}</span>}</>;
  return (
    <div data-task-update data-root-note={legacy ? undefined : note.kind} className="my-2 rounded-lg border border-border border-l-2 border-l-accent/70 bg-panel px-3 py-2.5">
      <div className="flex items-start gap-2 text-xs leading-5 text-muted">
        <kind.icon size={14} aria-hidden className={clsx("mt-0.5 shrink-0", kind.tone)} />
        <div className="min-w-0 flex-1 wrap-anywhere">
          {available && note.chatId ? (
            <button onClick={() => actions.openChat(note.workspaceId || note.chatId, note.chatId)} title={`Open this task in ${note.project}`} className="text-left underline-offset-2 hover:underline">{caption}</button>
          ) : <>{caption}{!unlinked && <span> · Task unavailable</span>}</>}
          <p>{note.schedule ? `From the schedule ${note.schedule.name}` : says || kind.label}</p>
        </div>
      </div>
      {text && <NoteText text={text} />}
    </div>
  );
}

export const schedulePausedText = ({ name, code }: RootSchedulePaused) => `The schedule ${name} paused${pausedWhy(code, useStore.getState().scheduleLimits)}`;

/** Web: the service paused a schedule. The task is the one it was about, if there is one. */
export function SchedulePausedRow({ schedule: { name, code, chatId } }: { schedule: RootSchedulePaused }) {
  const available = useTaskLink(chatId);
  const why = useStore((s) => pausedWhy(code, s.scheduleLimits));
  return (
    <div data-schedule-paused={code} className="my-1.5 flex items-start gap-1.5 rounded-lg border border-border bg-panel px-3 py-2 text-xs leading-5">
      <CircleAlert size={13} aria-hidden className="mt-[3.5px] shrink-0 text-warn" />
      <p className="min-w-0 wrap-anywhere text-muted">
        The schedule <b className="font-semibold text-fg">{name}</b> paused{why}
        {chatId && available && (
          <>
            {" "}
            <button onClick={() => actions.openChat(chatId, chatId)} className="font-medium text-accent underline-offset-2 hover:underline">
              Open the task
            </button>
          </>
        )}
      </p>
    </div>
  );
}

/** The first three lines, as they are drawn, until the user asks for the rest. */
function NoteText({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const [cut, setCut] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = body.current!;
    if (open) return;
    const measure = () => setCut(el.scrollHeight > el.clientHeight + 1);
    measure();
    const sizes = new ResizeObserver(measure);
    sizes.observe(el);
    return () => sizes.disconnect();
  }, [open, text]);
  return (
    <>
      <div ref={body} data-note-text className={clsx("selectable mt-1 pl-5 text-[12.5px] leading-relaxed whitespace-pre-wrap wrap-anywhere text-fg/85", !open && "line-clamp-3")}>{text}</div>
      {(cut || open) && (
        <button aria-expanded={open} onClick={() => setOpen(!open)} className="mt-0.5 ml-5 py-1 text-xs text-muted hover:text-fg hover:underline">
          {open ? "Show less" : "Show more"}
        </button>
      )}
    </>
  );
}

/** A message in an ordinary chat that Root sent, not the user. */
export function FromRootMessage({ text }: { text: string }) {
  return (
    <div className="flex justify-end pt-5 pb-1">
      <div className="max-w-[85%] rounded-xl border border-accent/30 bg-accent/5 px-3.5 py-2">
        <button onClick={() => actions.openRoot()} title="Open Root" className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-accent hover:underline">
          <RootMark size={14} /> From Root
        </button>
        <div className="selectable text-[13.5px] leading-relaxed whitespace-pre-wrap">{text}</div>
      </div>
    </div>
  );
}

/** The prompt that a schedule sent. The service's line for the agent isn't shown. */
export function FromScheduleMessage({ sessionId, text }: { sessionId: string; text: string }) {
  const schedule = useStore((s) => s.workspaces.find((w) => s.sessions[w.id]?.some((x) => x.id === sessionId))?.schedule);
  return (
    <div className="flex justify-end pt-5 pb-1">
      <div className="max-w-[85%] rounded-xl border border-border bg-panel px-3.5 py-2">
        <p className="mb-1 flex items-center gap-1.5 text-[11px] text-muted">
          <Clock size={12} aria-hidden className="shrink-0" />
          <span className="min-w-0 wrap-anywhere">Started by {schedule ? <>the schedule <button onClick={() => actions.openSchedules(schedule.id)} className="font-semibold text-accent underline-offset-2 hover:underline">{schedule.name}</button></> : "a schedule"}</span>
        </p>
        <div className="selectable text-[13.5px] leading-relaxed whitespace-pre-wrap wrap-anywhere">{text}</div>
      </div>
    </div>
  );
}

/** What a card about a schedule allows, line by line, and then the whole prompt. */
function ScheduleCardText({ parts }: { parts: NonNullable<ReturnType<typeof cardParts>> }) {
  return (
    <>
      {parts.says.map((line) => (
        <p key={line} className="mt-1 text-xs">{line}</p>
      ))}
      <dl aria-label="Schedule" className="selectable mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
        {parts.rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted">{label}</dt>
            <dd className="wrap-anywhere">{value}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}
const cardText = (text: string, schedule: CardSchedule | undefined) => (schedule ? cardParts(text, schedule) : null);

/** One thing Root looked at or did. */
export function RootStepRow({ step, running }: { step: RootStep; running: boolean }) {
  const Icon = running ? Loader2 : step.tone === "read" ? Search : step.tone === "ask" ? ShieldQuestion : step.tone === "failed" ? X : step.tone === "removed" ? Eraser : Check;
  return (
    <div className={clsx("rounded-md px-2.5 py-1.5 text-[12.5px]", step.tone === "read" || step.tone === "removed" ? "text-muted" : "border border-border bg-elevated/60")}>
      <div className="flex min-w-0 items-center gap-2">
        <Icon size={13} className={clsx("shrink-0", running && "animate-spin", step.tone === "done" && "text-add-fg", step.tone === "failed" && "text-del-fg", step.tone === "ask" && "text-warn")} />
        <span className={step.tone === "removed" ? "min-w-0" : "shrink-0"}>{step.label}</span>
        {step.chat && <OpenChat {...step.chat} />}
      </div>
      {step.detail && <div className="selectable mt-1 line-clamp-6 pl-5 whitespace-pre-wrap text-muted">{step.detail}</div>}
    </div>
  );
}

/** Root asks before doing something the user didn't clearly ask for. */
const MAYBE_NOT_RESTORABLE = "A Suneiro Cloud task may not be restorable once it is cleared.";

export function RootRequestCard({ question, request }: { question: PendingQuestion; request: RootRequest }) {
  // On the Mac the core's reason says it.
  const days = useStore((s) => s.archiveDays) ?? 0;
  const archives = IS_WEB && days > 0 && /^clear /.test(request.verb);
  // By the name that the picker has for it.
  const model = useStore((s) => s.rootModels?.models.find((m) => m.id === request.model)?.name) ?? request.model;
  const about = ([["Model", model], ["Branch", request.branch], ["Commit", request.revision?.slice(0, 7)]] as const).filter(([, value]) => !!value);
  // The click shows at once: the buttons lock, the card says what is happening, and a send that fails says so on the card with a retry (Luca, 28 Dec).
  const [sending, setSending] = useState<RootDecision | null>(null);
  const [failed, setFailed] = useState<RootCardFailure | null>(null);
  // The cloud offers "Always allow" itself, only on a card that sends a message to a task.
  const choices = question.schema?.properties?.decision?.oneOf;
  const always = IS_WEB && (request.verb === "send a message" || request.verb === "continue a paused task with a message") &&
    Array.isArray(choices) && choices.some((o) => o?.const === "allow_always");
  const decide = async (decision: RootDecision) => {
    if (sending) return;
    setSending(decision);
    setFailed(null);
    // Quiet: the reason stands on the card, not in a toast too.
    const problem = await actions.answerQuestion(ROOT_ID, question.requestId, { action: "accept", content: { decision } }, true);
    setSending(null);
    if (problem) setFailed({ decision, problem });
  };
  const parts = cardText(request.text, request.schedule);
  const words = parts ? parts.prompt : request.text;
  return (
    <div role="group" aria-label="Root needs your OK" className="mb-2 rounded-xl border border-warn/50 bg-elevated p-3.5 shadow-sm">
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[13.5px] font-medium">
        <ShieldQuestion size={15} className="shrink-0 text-warn" />
        <span>Root wants to {request.verb} in {request.project}</span>
        {request.chatId && request.workspaceId && <OpenChat workspaceId={request.workspaceId} sessionId={request.chatId} title={request.chat || (IS_WEB ? "task" : "chat")} project="" />}
      </div>
      {/* The cloud's older reason knows nothing of its archive, and would contradict it. */}
      {!(archives && request.reason === MAYBE_NOT_RESTORABLE) && <p className="mt-1 text-xs text-muted">{request.reason}</p>}
      {archives && !request.reason.includes(`${days} day`) && <p className="mt-1 text-xs">{clearedInCloud(days)}</p>}
      {about.length > 0 && (
        <dl className="selectable mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs">
          {about.map(([label, value]) => (
            <div key={label} className="flex min-w-0 gap-1.5">
              <dt className="shrink-0 text-muted">{label}</dt>
              <dd className={clsx("min-w-0 break-all", label !== "Model" && "font-mono")}>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {request.question && (
        <div className="selectable mt-2 max-h-40 overflow-y-auto text-[12.5px] whitespace-pre-wrap">
          <span className="text-muted">The {IS_WEB ? "task" : "chat"} asks: </span>{request.question}
        </div>
      )}
      {parts && <ScheduleCardText parts={parts} />}
      {words && (
        // Plain text on purpose: formatting could hide part of what will be sent.
        <div aria-label={request.question ? "Answer" : parts ? "Task" : "Text"} className="selectable mt-2 max-h-56 overflow-y-auto rounded-md border border-border bg-bg px-3 py-2 text-[12.5px] whitespace-pre-wrap">{words}</div>
      )}
      <RootCardButtons sending={sending} failed={failed} always={always} onDecide={(decision) => void decide(decision)} />
    </div>
  );
}

/** Why the last click on a card did not go through, in the words the cloud's answer has (never a guess). */
export type RootDecision = "allow" | "allow_always" | "deny";
export type RootCardFailure = { decision: RootDecision; problem: string };

/**
 * The card's buttons. A click shows at once: both lock, the pressed one says what is happening, and a
 * send that did not go through shows its real reason with a retry (Luca, 28 Dec). The cloud runs the
 * same decision only once, so trying again is safe.
 */
export function RootCardButtons({ sending, failed, always = false, onDecide }: { sending: RootDecision | null; failed: RootCardFailure | null; /** The cloud offers "Always allow" on this card. */ always?: boolean; onDecide: (decision: RootDecision) => void }) {
  const locked = sending !== null;
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <button
        onClick={() => onDecide("allow")}
        disabled={locked}
        aria-busy={sending === "allow"}
        className={clsx("flex items-center gap-1 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg", locked && "cursor-default opacity-60")}
      >
        {sending === "allow" && <Loader2 size={12} className="animate-spin" />}
        {sending === "allow" ? "Allowed, sending…" : failed?.decision === "allow" ? "Try again" : "Allow"}
        {sending !== "allow" && <ArrowRight size={12} />}
      </button>
      <button
        onClick={() => onDecide("deny")}
        disabled={locked}
        aria-busy={sending === "deny"}
        className={clsx("flex items-center gap-1 rounded-md border border-border px-3 py-1.5 text-xs font-medium hover:bg-hover", locked && "cursor-default opacity-60")}
      >
        {sending === "deny" && <Loader2 size={12} className="animate-spin" />}
        {sending === "deny" ? "Declining…" : failed?.decision === "deny" ? "Try again: don't allow" : "Don't allow"}
      </button>
      {always && (
        <button
          onClick={() => onDecide("allow_always")}
          disabled={locked}
          aria-busy={sending === "allow_always"}
          aria-describedby="root-always-allow-note"
          className={clsx("flex items-center gap-1 rounded-md border border-accent/60 px-3 py-1.5 text-xs font-medium text-accent hover:bg-hover", locked && "cursor-default opacity-60")}
        >
          {sending === "allow_always" && <Loader2 size={12} className="animate-spin" />}
          {sending === "allow_always" ? "Saving and sending…" : failed?.decision === "allow_always" ? "Try again: always allow" : "Always allow"}
        </button>
      )}
      {always && (
        <p id="root-always-allow-note" className="w-full text-[11px] text-muted">
          Always allow: from now on Root sends messages to your tasks, and continues paused ones for them, without asking. It still asks before starting, stopping or deleting a task. Messages prompted by notes or after a restart still need approval. Text from one task can influence what Root sends to another. Uses your plan. Switch off in Root's menu.
        </p>
      )}
      {failed && !locked && (
        <span role="alert" className="selectable flex items-center gap-1 text-xs text-danger">
          <CircleAlert size={12} className="shrink-0" /> {failed.problem}
        </span>
      )}
    </div>
  );
}

/** Root of Suneiro Cloud on the Mac: its IDs are the cloud's. Here they would be looked for among this Mac's chats, so they are no links. */
export const NoTaskLinks = createContext(false);

// Subscribe to account/list updates. Resolve durable IDs from the current transport only.
function useTaskLink(id: string | null) {
  const unlinked = useContext(NoTaskLinks);
  return useStore(() => !unlinked && ( !IS_WEB || (!!id && transport().canOpenTask?.(id) === true)));
}

