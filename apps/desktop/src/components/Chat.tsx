import { PullRequestRow } from "./CloudPullRequest";
import { CAN_WRITE, MESSAGE_WAITS } from "../lib/cloudPublish";
import { newPublish, usePublishStore, waitsFor } from "../lib/publishStore";
import { MessageQueue, nowOffered, SendWays, sendNow } from "./MessageQueue";
import { canStop, refusesMore } from "../lib/web/queueActions";
import { isStopping } from "../lib/web/messageQueue";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import clsx from "clsx";
import { ArrowDown, ArrowUp, Brain, Check, ChevronDown, ChevronRight, ChevronUp, ChevronsRight, Circle, CircleCheck, CircleDot, Clock, Copy, CornerDownLeft, History, Image as ImageIcon, ListChecks, Loader2, Paperclip, Play, RotateCw, Search, Pencil, ShieldQuestion, Square, TriangleAlert, X, Zap } from "lucide-react";
import { actions, formatCost, formatTokens, isCloudSession, isLive, shownOutgoing, totals, readOnlyReason, rootNeedsModel, cloudModel, heldInComposer, taskStarted, useStore, type PendingQuestion, type Permission, type Queued, type SlashCommand, toast } from "../lib/store";
import { ImageThumb } from "./ImageThumb";
import { useShallow } from "zustand/react/shallow";
import { QuestionCard } from "./QuestionCard";
import { type Asked, type Item, neverStarted } from "../lib/transcript";
import type { ConfigOption, RootModels, SelectOption } from "../lib/api";
import { Markdown } from "./Markdown";
import { ToolCallCard } from "./ToolCallCard";
import { ChromeBar, ChromeButton } from "./ChromeUse";
import { ModelPicker, cycleEffort, toggleFast } from "./ModelPicker";
import { CloudModelNotice } from "./CloudModel";
import { alsoIn, isReady } from "../lib/taskRepositories";
import { AddTaskRepository, TaskRepositoryList } from "./TaskRepositories";
import { CloudMachineNotice, CloudMachinePicker } from "./CloudMachine";
import { modelGoneText } from "../lib/cloudModel";
import { effortOption, fastOption, modelOption } from "../lib/models";
import { canPlan, cloudMode } from "../lib/web/agentMode";
import { mentionAt, rankFiles, workspaceFiles } from "../lib/mentions";
import { DelegationPanel } from "./DelegationPanel";
import { isCloudWorkspace, CLOUD_IMAGE_REASON, TASKS_CLOSED } from "../lib/cloud";
import { imagesOver } from "../lib/cloudImages";
import { CloudRecoveryNotice } from "./CloudRecoveryNotice";
import { recoveryBlocksSend } from "../lib/cloudRecovery";
import { AgentError } from "./AgentError";
import { HistoryNotice, ReadOnlyNotice, SentDraftNote } from "./CloudChatNotices";
import { CloudStatus, SendProblem } from "./CloudStatus";
import { AnswerTime } from "./AnswerTime";
import { NotifyOffer } from "./NotifyOffer";
import { offerNotifications } from "../lib/web/notifications";
import { CommandPermission } from "./CommandPermission";
import { EditPermission } from "./EditPermission";
import { editPermission } from "../lib/editPermission";
import { commandPermission } from "../lib/permission";
import { changesMissing, CONTINUE_FAILED, LOST_WHILE, type Pause, PAUSE, pauseText, TASK_ENDED } from "../lib/taskFailure";
import { CloudTaskFailure } from "./CloudTaskFailure";
import { CloudAccessPendingNotice, PlanLimitNotice, PlanRequiredNotice } from "./Paywall";
import { FirstTaskNotice, PlanGate } from "./WebBilling";
import { customerText, isInviteRequired, isPlanLimitReached, isPlanRequired, planLimitReason, usePlanStore } from "../lib/plans";
import { IS_WEB, platform } from "../lib/platform";
import { AccountSwitch, ChatAccount } from "./ChatAccount";
import { REMOVED, REMOVED_STEP, ROOT_ID, chatNotes, fromRoot, isAutomatic, noteWords, rootStep, sameWakeText } from "../lib/root";
import { FromRootMessage, FromScheduleMessage, NoteCards, NoteRow, RootEmpty, RootRequestCard, RootStepRow, SchedulePausedRow, schedulePausedText } from "./RootChat";
import { scheduledPrompt } from "../lib/schedule";
import { ROOT_SUMMARY, RootMemoryRow, rootMemoryText } from "./RootMemory";
import { alwaysAllowText, RootFailure, RootLine, RootModelGone, RootModelLine, RootModelPicker, rootModelText } from "./RootModel";

export function Chat({ sessionId, workspaceId }: { sessionId: string; workspaceId: string }) {
  const items = useStore((s) => s.views[sessionId]?.transcript.items) ?? EMPTY;
  const state = useStore((s) => s.views[sessionId]?.state ?? "disconnected");
  const loaded = useStore((s) => s.views[sessionId]?.loaded ?? false);
  const permissions = useStore((s) => s.views[sessionId]?.permissions) ?? EMPTY_PERMS;
  const questions = useStore((s) => s.views[sessionId]?.questions) ?? EMPTY_QUESTIONS;
  const readOnly = useStore((s) => readOnlyReason(s, workspaceId));
  const outgoing = useStore((s) => (s.views[sessionId] ? shownOutgoing(s.views[sessionId]) : null));
  const draft = useStore((s) => s.views[sessionId]?.draft?.text.trim() || null);
  const live = useStore(() => isLive(sessionId));
  const cloud = useStore(() => isCloudSession(sessionId));
  // Older histories may mix standalone updates with wake messages. Match by source, not a global flag.
  const noted = useMemo(() => {
    const byItem = new Map<string, NonNullable<ReturnType<typeof chatNotes>>>();
    if (sessionId !== ROOT_ID) return byItem;
    // A matching standalone update consumes one copy in the corresponding wake.
    const pending: { chatId: string; kind: string; text: string }[] = [];
    for (const item of items) {
      if (item.kind === "rootNote") pending.push(item.note);
      if (item.kind !== "user") continue;
      const updates = chatNotes(item.text);
      // A human turn may run before the service wakes Root for these notes.
      if (!updates) continue;
      byItem.set(item.key, updates.filter((n) => {
        const at = pending.findIndex((row) => row.chatId === n.chatId && row.kind === n.kind &&
          sameWakeText(row.text, n.text));
        if (at < 0) return true;
        pending.splice(at, 1);
        return false;
      }));
      pending.length = 0;
    }
    return byItem;
  }, [items, sessionId]);
  const asks = permissions.map((p) => <PermissionPrompt key={p.requestId} sessionId={sessionId} permission={p} />);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [atBottom, setAtBottom] = useState(true);

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 60,
    overscan: 10,
    getItemKey: (i) => items[i].key,
  });

  // A message the user sends is always shown.
  const sending = outgoing?.state === "sending" ? outgoing : null;
  useLayoutEffect(() => {
    if (!sending) return;
    stick.current = true;
    setAtBottom(true);
  }, [sending]);
  // Keep pinned to the bottom while streaming unless the user scrolled up.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [items, virtualizer.getTotalSize(), permissions.length, questions.length, outgoing, draft, state]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    if (stick.current !== atBottom) setAtBottom(stick.current);
  };
  // What is below the chat grows and shrinks, like the plan notice: the end stays in view, or there is a way to it.
  const resized = useRef(onScroll);
  resized.current = () => {
    const el = scrollRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
    else onScroll();
  };
  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => resized.current());
    observer.observe(scrollRef.current!);
    return () => observer.disconnect();
  }, []);
  // ⌘F: find in this chat.
  const [search, setSearch] = useState<string | null>(null);
  const [matchIndex, setMatchIndex] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey && !e.shiftKey && e.key === "f") {
        e.preventDefault();
        setSearch((q) => q ?? "");
        requestAnimationFrame(() => searchRef.current?.select());
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // Only while Root's chat is searched: its lines about a model go by the list.
  const rootModels = useStore((s) => (search !== null && sessionId === ROOT_ID ? s.rootModels : null));
  const matches = useMemo(() => {
    const q = search?.trim().toLowerCase();
    if (!q) return [];
    return items.flatMap((it, i) => ((noted.get(it.key)?.map((n) => [n.title,n.project,n.text].join(" ")).join(" ") ?? itemText(it, rootModels)).toLowerCase().includes(q) ? [i] : []));
  }, [items, search, noted, rootModels]);
  const current = matches.length ? matches[Math.min(matchIndex, matches.length - 1)] : null;
  useEffect(() => setMatchIndex(Math.max(0, matches.length - 1)), [search]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (current === null) return;
    virtualizer.scrollToIndex(current, { align: "center" });
  }, [current, virtualizer]);
  const highlight = useCallback(() => highlightMatches(scrollRef.current, search?.trim() ?? ""), [search]);
  useEffect(() => {
    const raf = requestAnimationFrame(highlight);
    return () => cancelAnimationFrame(raf);
  });
  useEffect(() => () => highlightMatches(null, ""), []);
  const step = (dir: number) => matches.length && setMatchIndex((i) => (Math.min(i, matches.length - 1) + dir + matches.length) % matches.length);

  const jumpToLatest = () => {
    const el = scrollRef.current;
    if (!el) return;
    stick.current = true;
    setAtBottom(true);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {search !== null && (
        <div className="absolute top-2 right-4 z-30 flex items-center gap-1 rounded-lg border border-border bg-elevated px-2 py-1 shadow-md">
          <Search size={12} className="text-muted" />
          <input
            ref={searchRef}
            autoFocus
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") step(e.shiftKey ? -1 : 1);
              else if (e.key === "Escape") setSearch(null);
              else return;
              e.preventDefault();
            }}
            placeholder="Find in chat"
            className="selectable w-44 bg-transparent py-0.5 text-xs outline-none placeholder:text-faint"
          />
          <span className="w-12 text-right text-[11px] text-muted tabular-nums">
            {search.trim() ? `${matches.length ? Math.min(matchIndex, matches.length - 1) + 1 : 0}/${matches.length}` : ""}
          </span>
          <button onClick={() => step(-1)} title="Previous (⇧↩)" className="rounded p-0.5 text-muted hover:bg-hover hover:text-fg">
            <ChevronUp size={13} />
          </button>
          <button onClick={() => step(1)} title="Next (↩)" className="rounded p-0.5 text-muted hover:bg-hover hover:text-fg">
            <ChevronDown size={13} />
          </button>
          <button onClick={() => setSearch(null)} title="Close (Esc)" className="rounded p-0.5 text-muted hover:bg-hover hover:text-fg">
            <X size={12} />
          </button>
        </div>
      )}
      <div
        ref={scrollRef}
        onScroll={() => {
          onScroll();
          if (search) requestAnimationFrame(highlight);
        }}
        className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto">
        {loaded && items.every((it) => BESIDE.includes(it.kind)) && !outgoing && !draft && (sessionId === ROOT_ID ? <RootEmpty /> : <EmptyChat state={state} cloud={cloud} />)}
        {IS_WEB && !loaded && items.length === 0 && <HistoryNotice sessionId={sessionId} />}
        <div className="relative mx-auto w-full max-w-3xl" style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map((row) => (
            <div
              key={row.key}
              data-index={row.index}
              ref={virtualizer.measureElement}
              className={clsx("absolute top-0 left-0 w-full px-5", row.index === current && "search-current")}
              style={{ transform: `translateY(${row.start}px)` }}
            >
              <Row item={items[row.index]} sessionId={sessionId} noted={noted.get(items[row.index].key)} />
            </div>
          ))}
        </div>
        {outgoing && (
          <div className="mx-auto w-full max-w-3xl px-5">
            <div data-outgoing={outgoing.state === "accepted" ? undefined : ""} className="flex flex-col items-end pt-5 pb-1">
              <UserMessage text={outgoing.text} images={outgoing.images} />
              {(outgoing.state === "sending" || outgoing.state === "checking") && <span className="sr-only">This message is being sent.</span>}
              <SendProblem sessionId={sessionId} message={outgoing} readOnly={!!readOnly} />
            </div>
          </div>
        )}
        {/* Where the answer will be, and like it (`Row`): the stored one takes its place. */}
        {draft && (
          <div className="mx-auto w-full max-w-3xl px-5">
            <div data-root-draft className="py-2">
              <Markdown text={draft} />
            </div>
          </div>
        )}
        {live && <CloudStatus sessionId={sessionId} />}
        <CloudConnectionNotice sessionId={sessionId} />
        <CloudRecoveryNotice sessionId={sessionId} workspaceId={workspaceId} />
        {state === "error" && <RetryBar sessionId={sessionId} items={items} />}
        {!live && state === "running" && permissions.length === 0 && questions.length === 0 && (
          <div className="mx-auto flex w-full max-w-3xl items-center gap-2 px-5 pb-4 text-xs text-muted">
            <span className="pulse h-1.5 w-1.5 rounded-full bg-accent" /> Working…
          </div>
        )}
      </div>
      {/* Above whatever is below the chat, however tall. It would cover a part of the question. */}
      {!atBottom && items.length > 0 && !(cloud && permissions.length > 0) && (
        <div className="relative z-20">
          <button
            onClick={jumpToLatest}
            className="absolute bottom-4 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full border border-border bg-elevated px-3 py-1 text-xs whitespace-nowrap text-muted shadow-md hover:text-fg"
          >
            <ArrowDown size={12} /> Jump to latest
          </button>
        </div>
      )}
      {readOnly ? <div className="mx-auto w-full max-w-3xl px-5 pb-4"><ReadOnlyNotice sessionId={sessionId} workspaceId={workspaceId} reason={readOnly} /></div> : <div className="mx-auto w-full max-w-3xl px-5 pb-4 max-md:flex max-md:min-h-0 max-md:flex-col">
        {/* On a phone a question gets the room that the text box and Stop leave. Alone, it scrolls inside, above its answers. */}
        <div className={clsx("max-md:min-h-0 max-md:overflow-y-auto", questions.length + permissions.length === 1 && "max-md:flex max-md:flex-col")}>
          {questions[0] &&
            (questions[0].schema?.["x-suneiro-root"] ? (
              <RootRequestCard key={questions[0].requestId} question={questions[0]} request={questions[0].schema["x-suneiro-root"]} />
            ) : (
              <QuestionCard key={questions[0].requestId} sessionId={sessionId} question={questions[0]} />
            ))}
          {cloud ? (
            // Several at once must not push the text box off a small screen.
            <div className={permissions.length > 1 ? "max-h-[60dvh] overflow-y-auto" : "max-md:flex max-md:min-h-0 max-md:flex-col"}>{asks}</div>
          ) : (
            asks
          )}
        </div>
        {questions.length === 0 && permissions.length === 0 && <DelegationPanel key={sessionId} sessionId={sessionId} />}
        {IS_WEB && <NotifyOffer />}
        <Composer sessionId={sessionId} workspaceId={workspaceId} />
      </div>}
    </div>
  );
}

const EMPTY: Item[] = [];
/** Rows in Root's chat that nobody said: with only these it has no conversation yet. */
const BESIDE: Item["kind"][] = ["rootModel", "rootAlwaysAllow", "rootMemory", "rootSummary"];

/** Searchable text of a transcript item. */
function itemText(it: Item, rootModels: RootModels | null): string {
  switch (it.kind) {
    case "user":
    case "assistant":
    case "thought":
      return it.text;
    case "error":
      return it.command ? LOST_WHILE.join(it.command) : it.text;
    case "tool":
      return it.call.title ?? "";
    case "plan":
      return it.entries.map((e) => e.content).join("\n");
    case "pullRequest":
      return `Pull request #${it.number} opened`;
    case "rootModel":
      return rootModelText(it, rootModels);
    case "rootAlwaysAllow":
      return alwaysAllowText(it);
    case "rootMemory":
      return rootMemoryText(it);
    case "rootSummary":
      return ROOT_SUMMARY[it.change];
    case "rootCard":
      return it.text;
    case "rootNote":
      return Object.values(noteWords(it.note)).join(" ");
    case "rootSchedulePaused":
      return schedulePausedText(it.schedule);
    default:
      return "";
  }
}

/** Mark every occurrence of `query` in the rendered rows (CSS Custom Highlight API). */
function highlightMatches(root: HTMLElement | null, query: string) {
  const registry = (CSS as any).highlights as Map<string, unknown> | undefined;
  const Highlight = (window as any).Highlight;
  if (!registry || !Highlight) return;
  if (!root || !query) return void registry.delete("chat-search");
  const q = query.toLowerCase();
  const ranges: Range[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent?.toLowerCase() ?? "";
    for (let i = text.indexOf(q); i >= 0; i = text.indexOf(q, i + q.length)) {
      const r = new Range();
      r.setStart(node, i);
      r.setEnd(node, i + q.length);
      ranges.push(r);
    }
  }
  registry.set("chat-search", new Highlight(...ranges));
}
const EMPTY_PERMS: Permission[] = [];
const EMPTY_QUESTIONS: PendingQuestion[] = [];

function EmptyChat({ state, cloud }: { state: string; cloud: boolean }) {
  return (
    <div className={clsx("mx-auto mt-24 max-w-md text-center text-muted", IS_WEB && "max-md:px-5")}>
      {state === "connecting" ? "Starting agent…" : cloud ? "Describe a task. The agent works in its own copy of the repository." : "Describe a task. The agent works in this workspace's checkout."}
    </div>
  );
}

function UserMessage({ text, images }: { text: string; images?: string[] }) {
  return (
    <div className="flex max-w-[85%] flex-col items-end gap-1.5">
      {!!images?.length && (
        <div className="flex flex-wrap justify-end gap-1.5">
          {images.map((p) => (
            <ImageThumb key={p} path={p} size={96} />
          ))}
        </div>
      )}
      {text && <div className="selectable rounded-xl bg-hover px-3.5 py-2 text-[13.5px] leading-relaxed whitespace-pre-wrap">{text}</div>}
    </div>
  );
}

const UNANSWERED: Record<Asked, string> = {
  command: "The agent asked to run a command and got no answer.",
  file: "The agent asked to change a file and got no answer.",
  permission: "The agent asked for permission and got no answer.",
  question: "The agent asked a question and got no answer.",
};

const Row = memo(function Row({ item: told, sessionId, noted }: { item: Item; sessionId: string; noted?: NonNullable<ReturnType<typeof chatNotes>> }) {
  // Lost changes are read anew: their time gets a date once it isn't from today.
  const item = told.kind === "error" && told.unsaved ? { ...told, text: changesMissing(told.unsaved) } : told;
  switch (item.kind) {
    case "user": {
      if (noted) return noted.length ? <NoteCards notes={noted} /> : null;
      const root = sessionId === ROOT_ID ? null : fromRoot(item.text);
      if (root !== null) return <FromRootMessage text={root} />;
      const scheduled = sessionId === ROOT_ID ? null : scheduledPrompt(item.text);
      if (scheduled !== null) return <FromScheduleMessage sessionId={sessionId} text={scheduled} />;
      return (
        <div data-human-message className="group flex items-start justify-end gap-1.5 pt-5 pb-1">
          {item.checkpoint && <RestoreButton sessionId={sessionId} commit={item.checkpoint} />}
          <UserMessage text={item.text} images={item.images} />
        </div>
      );
    }
    case "account":
      return <AccountSwitch item={item} />;
    case "restored":
      return (
        <div className="flex items-center gap-2 py-2 text-[11px] text-faint">
          <span className="h-px flex-1 bg-border" />
          <History size={11} /> Files restored to before this message
          {item.undo && (
            <button onClick={() => actions.restoreCheckpoint(sessionId, item.undo!)} className="rounded px-1 text-muted underline-offset-2 hover:text-fg hover:underline">
              Undo
            </button>
          )}
          <span className="h-px flex-1 bg-border" />
        </div>
      );
    case "assistant":
      if (sessionId === ROOT_ID && item.text === REMOVED) return <div className="py-1"><RootStepRow step={REMOVED_STEP} running={false} /></div>;
      return (
        <div className="group relative py-2">
          <Markdown text={item.text} />
          <CopyButton text={item.text} />
        </div>
      );
    case "thought":
      return <Thought text={item.text} />;
    case "tool": {
      const step = sessionId === ROOT_ID ? rootStep(item.call) : null;
      // The row of the entry says it, and also when it is gone again.
      if (step?.tool === "remember" && step.tone === "done") return null;
      return (
        <div className="py-1">
          {step ? <RootStepRow step={step} running={item.call.status === "in_progress" || item.call.status === "pending"} /> : <ToolCallCard call={item.call} />}
        </div>
      );
    }
    case "plan":
      return (
        <div className="my-2 rounded-md border border-border px-3 py-2">
          {item.entries.map((e, i) => (
            <div key={i} className={clsx("flex items-start gap-2 py-0.5", e.status === "completed" && "text-muted line-through")}>
              {e.status === "completed" ? (
                <CircleCheck size={13} className="mt-0.5 shrink-0 text-add-fg" />
              ) : e.status === "in_progress" ? (
                <CircleDot size={13} className="mt-0.5 shrink-0 text-accent" />
              ) : (
                <Circle size={13} className="mt-0.5 shrink-0 text-faint" />
              )}
              <span>{e.content}</span>
            </div>
          ))}
        </div>
      );
    case "turnEnd": {
      const { ts, startedAt, waited = 0 } = item;
      const took = startedAt ? duration(ts - startedAt) : null;
      return (
        <div className="flex items-center gap-2 py-2 text-[11px] text-faint">
          <span className="h-px flex-1 bg-border" />
          {item.stopReason === "end_turn"
            ? startedAt && `Worked for ${duration(ts - startedAt - waited)}`
            : `Stopped (${item.stopReason.replace(/_/g, " ")})${took ? ` after ${took}` : ""}`}
          <span className="h-px flex-1 bg-border" />
        </div>
      );
    }
    case "filesAfterPause":
      return (
        <div role="note" data-files-after-pause className="my-2 flex items-start gap-2 rounded-md border border-border bg-elevated px-3 py-2.5 text-[13px] leading-relaxed">
          <TriangleAlert size={14} className="mt-1 shrink-0 text-warn" />
          <p className="selectable min-w-0 wrap-anywhere">{item.text}</p>
        </div>
      );
    case "unanswered":
      return <p className="py-2 text-xs text-muted">{UNANSWERED[item.asked]}</p>;
    case "pullRequest":
      return <PullRequestRow number={item.number} url={item.url} />;
    case "rootModel":
      return <RootModelLine item={item} />;
    case "rootAlwaysAllow":
      return <RootLine>{alwaysAllowText(item)}</RootLine>;
    case "rootMemory":
      return <RootMemoryRow item={item} />;
    case "rootSummary":
      return <RootLine>{ROOT_SUMMARY[item.change]}</RootLine>;
    case "rootCard":
      return <PastRootCard id={item.requestId} text={item.text} />;
    case "rootNote":
      return <NoteRow note={item.note} />;
    case "rootSchedulePaused":
      return <SchedulePausedRow schedule={item.schedule} />;
    case "error":
      if (sessionId === ROOT_ID && item.failure) return <RootFailure text={item.text} />;
      return item.failure ? (
        <CloudTaskFailure sessionId={sessionId} failure={{ ...item.failure, message: item.text }} command={item.command} />
      ) : (
        <SessionError sessionId={sessionId} text={item.text} />
      );
  }
});

/** After an agent error: send the last message again. */
function RetryBar({ sessionId, items }: { sessionId: string; items: Item[] }) {
  const cloud = useStore((s) => { const session = Object.values(s.sessions).flat().find((x) => x.id === sessionId); return isCloudWorkspace(s.workspaces.find((w) => w.id === session?.workspaceId)); });
  const [reconnecting, setReconnecting] = useState(false);
  // A failure that names its cause carries its own next step; reconnecting would not help it.
  const latest = [...items].reverse().find((it) => it.kind === "error" || it.kind === "user");
  if (latest?.kind === "error" && latest.failure) return null;
  if (cloud) return <div className="mx-auto flex w-full max-w-3xl items-center gap-2 px-5 pb-4 text-xs text-muted"><button disabled={reconnecting} onClick={async () => { setReconnecting(true); try { await actions.reconnectCloud(sessionId); } finally { setReconnecting(false); } }} className="flex items-center gap-1 rounded-md border border-border px-2 py-1 hover:bg-hover hover:text-fg disabled:opacity-50"><RotateCw size={11} />Reconnect cloud task</button><span>Check status without resending your message.</span></div>;
  const last = [...items].reverse().find((it): it is Extract<Item, { kind: "user" }> => it.kind === "user" && !isAutomatic(it.text));
  if (!last) return null;
  return (
    <div className="mx-auto flex w-full max-w-3xl items-center gap-2 px-5 pb-4 text-xs text-muted">
      <button
        onClick={() => void actions.send(sessionId, last.text, last.images ?? [])}
        className="flex items-center gap-1 rounded-md border border-border px-2 py-1 hover:bg-hover hover:text-fg"
      >
        <RotateCw size={11} /> Retry last message
      </button>
    </div>
  );
}

/** Put the files back to how they were before a message. Asks for a second
 * click, since changes made after it (including commits) are discarded. */
function RestoreButton({ sessionId, commit }: { sessionId: string; commit: string }) {
  const cloud = useStore((s) => { const session = Object.values(s.sessions).flat().find((x) => x.id === sessionId); return isCloudWorkspace(s.workspaces.find((w) => w.id === session?.workspaceId)); });
  const running = useStore((s) => s.views[sessionId]?.state === "running");
  const [arming, setArming] = useState(false);
  useEffect(() => {
    if (!arming) return;
    const t = setTimeout(() => setArming(false), 3000);
    return () => clearTimeout(t);
  }, [arming]);
  if (running || cloud) return null;
  return (
    <button
      onClick={() => {
        if (!arming) return setArming(true);
        setArming(false);
        void actions.restoreCheckpoint(sessionId, commit);
      }}
      title="Restore the workspace's files to how they were before this message. Later changes and commits are discarded (you can undo)."
      className={clsx(
        "mt-1.5 flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] transition-opacity",
        arming ? "bg-del-bg text-del-fg opacity-100" : "text-faint opacity-0 group-hover:opacity-100 hover:bg-hover hover:text-fg",
      )}
    >
      <History size={11} /> {arming ? "Click to restore" : "Restore"}
    </button>
  );
}

/** A follow-up that waits for Root: dismiss it, or edit it (which holds the queue until saved). Every other chat has `MessageQueue`. */
function RootQueued({ sessionId, index, item }: { sessionId: string; index: number; item: Queued }) {
  const { text, images } = item;
  const running = useStore((s) => s.views[sessionId]?.state === "running");
  const canSteer = useStore((s) => s.views[sessionId]?.capabilities?.steering);
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(text);
  const ref = useRef<HTMLTextAreaElement>(null);
  const editingRef = useRef(false);
  editingRef.current = editing;
  // Leaving the chat mid-edit must not leave the queue paused forever.
  useEffect(() => () => void (editingRef.current && actions.holdQueue(sessionId, false)), [sessionId]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [value, editing]);

  const start = () => {
    setValue(text);
    setEditing(true);
    actions.holdQueue(sessionId, true);
    requestAnimationFrame(() => {
      ref.current?.focus();
      ref.current?.setSelectionRange(text.length, text.length);
    });
  };
  const finish = (save: boolean) => {
    if (save) actions.editQueued(sessionId, index, value);
    setEditing(false);
    actions.holdQueue(sessionId, false);
  };

  if (editing) {
    return (
      <div className="rounded-lg border border-accent/50 bg-bg p-1.5">
        <textarea
          ref={ref}
          value={value}
          rows={1}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              finish(true);
            } else if (e.key === "Escape") {
              e.preventDefault();
              finish(false);
            }
          }}
          className="selectable block w-full resize-none bg-transparent px-1 text-xs leading-relaxed outline-none"
        />
        <div className="mt-1 flex items-center gap-2 px-1 text-[11px] text-faint">
          <span>Queue paused while editing</span>
          <span className="flex-1" />
          <button onClick={() => finish(false)} className="rounded px-1.5 py-0.5 hover:bg-hover hover:text-fg">
            Cancel
          </button>
          <button onClick={() => finish(true)} className="rounded bg-accent px-2 py-0.5 font-medium text-accent-fg">
            Save
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="flex items-start gap-2 text-xs text-muted">
      <Clock size={11} className="mt-0.5 shrink-0" />
      <span className="line-clamp-2 min-w-0 flex-1 cursor-text whitespace-pre-wrap" onClick={start} title="Click to edit">
        {images.length > 0 && (
          <span className="mr-1.5 inline-flex items-center gap-0.5 text-faint">
            <ImageIcon size={11} className="inline" /> {images.length}
          </span>
        )}
        {text}
      </span>
      {(running || item.returned) && (
        <button
          onClick={() => void (item.returned && !running ? actions.sendCloudQueued(sessionId, index) : actions.steerQueued(sessionId, index))}
          className="flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-[11px] text-faint hover:bg-hover hover:text-fg"
          title={
            item.returned && !running
              ? "Suneiro Cloud didn't confirm this message. Sending it again is safe: it is never sent twice."
              : canSteer === true
              ? "Send now: the agent picks it up immediately, without stopping"
              : canSteer === false
                ? "Send now: stops the agent's current turn and sends this"
                : "Send now: may stop the current turn if live steering is unavailable"
          }
        >
          <CornerDownLeft size={11} /> {item.returned && !running ? "Send again" : "Send now"}
        </button>
      )}
      <button onClick={start} className="shrink-0 rounded p-0.5 text-faint hover:bg-hover hover:text-fg" title="Edit">
        <Pencil size={11} />
      </button>
      <button onClick={() => actions.unqueue(sessionId, index)} className="shrink-0 rounded p-0.5 text-faint hover:bg-hover hover:text-fg" title="Remove from queue">
        <X size={11} />
      </button>
    </div>
  );
}

function duration(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1200);
        });
      }}
      title="Copy"
      className="absolute -right-5 top-2 rounded p-1 text-faint opacity-0 transition-opacity group-hover:opacity-100 hover:bg-hover hover:text-fg"
    >
      {done ? <Check size={12} /> : <Copy size={12} />}
    </button>
  );
}

function Thought({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="py-1 text-muted">
      <button onClick={() => setOpen((o) => !o)} className="flex items-center gap-1.5 text-xs">
        <Brain size={12} /> Thinking
        <ChevronRight size={12} className={clsx("transition-transform", open && "rotate-90")} />
      </button>
      {open && <div className="selectable mt-1 border-l-2 border-border pl-3 text-xs whitespace-pre-wrap">{text}</div>}
    </div>
  );
}

/** Plan text of a plan-approval request (Claude's ExitPlanMode and similar). */
function planText(toolCall: any): string | null {
  if (typeof toolCall?.rawInput?.plan === "string") return toolCall.rawInput.plan;
  const texts = (toolCall?.content ?? [])
    .filter((c: any) => c?.type === "content" && c.content?.type === "text")
    .map((c: any) => c.content.text);
  return texts.length ? texts.join("\n\n") : null;
}

function PermissionPrompt({ sessionId, permission }: { sessionId: string; permission: Permission }) {
  const cloud = useStore(() => isCloudSession(sessionId));
  const { toolCall, answer, problem } = permission;
  // The agent's words: a question can come without choices, or with ones that can't be sent back.
  const options = Array.isArray(permission.options) ? permission.options.filter((o) => typeof o?.optionId === "string") : [];
  const edit = useMemo(() => editPermission(toolCall), [toolCall]);
  const command = useMemo(() => (cloud && !edit ? commandPermission(toolCall) : null), [cloud, edit, toolCall]);
  const chosen = answer && options.find((o) => o.optionId === answer.optionId);
  const answers = (
    <>
      {IS_WEB && !answer && <AnswerTime expiresAt={permission.expiresAt} className={edit || command ? "mt-3 -mb-1.5" : "mb-2"} />}
      {!options.length && <p className={clsx("text-xs", (edit || command) && "mt-3")}>This question came without choices, so it can't be answered here.</p>}
      <div className={clsx("flex flex-wrap gap-1.5", (edit || command) && "mt-3")}>
        {options.map((o) => (
          <button
            key={o.optionId}
            type="button"
            disabled={!!answer}
            aria-pressed={o === chosen}
            onClick={() => actions.respondPermission(sessionId, permission.requestId, o.optionId)}
            className={clsx(
              "flex items-center gap-1 rounded-md px-2.5 py-1 text-left text-xs font-medium",
              String(o.kind).startsWith("allow") ? "bg-accent text-accent-fg" : "border border-border enabled:hover:bg-hover",
              answer && o !== chosen && "opacity-40",
            )}
          >
            {o === chosen && <Check size={12} aria-hidden className="shrink-0" />}
            {String(o.name ?? o.optionId)}
          </button>
        ))}
      </div>
      {/* One element that stays, so a screen reader says it once. */}
      <p role="status" className={clsx("flex items-center gap-2 text-xs text-muted", answer && "mt-2")}>
        {answer && (
          <>
            <span className="pulse h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
            <span className="min-w-0 wrap-anywhere">{chosen ? `You answered: ${chosen.name}. Working…` : "Working…"}</span>
          </>
        )}
      </p>
      {problem && <p role="alert" data-answer-problem className="mt-2 text-xs wrap-anywhere text-del-fg">{problem}</p>}
    </>
  );
  if (edit) return <EditPermission request={edit}>{answers}</EditPermission>;
  if (command) return <CommandPermission request={command}>{answers}</CommandPermission>;
  const title = toolCall?.title ?? "The agent wants to run a tool";
  const plan = planText(toolCall);
  return (
    <div className="mb-2 rounded-lg border border-warn/50 bg-elevated p-3 shadow-sm">
      <div className="mb-2 flex items-center gap-2 text-[13px]">
        <ShieldQuestion size={14} className="shrink-0 text-warn" />
        <span className={clsx(plan ? "font-medium" : "font-mono text-[12px]")}>{title}</span>
      </div>
      {plan && (
        <div className="mb-3 max-h-80 overflow-y-auto rounded-md border border-border bg-bg px-3 py-2">
          <Markdown text={plan} />
        </div>
      )}
      {answers}
    </div>
  );
}

function Composer({ sessionId, workspaceId }: { sessionId: string; workspaceId: string }) {
  const cloud = useStore((s) => isCloudWorkspace(s.workspaces.find((w) => w.id === workspaceId)));
  const root = sessionId === ROOT_ID;
  const agentId = useStore((s) => (s.sessions[workspaceId] ?? []).find((x) => x.id === sessionId)?.agentId ?? "claude");
  const draft = useStore((s) => s.drafts[sessionId] ?? "");
  const state = useStore((s) => s.views[sessionId]?.state ?? "disconnected");
  const config = useStore((s) => s.views[sessionId]?.config) ?? EMPTY_CONFIG;
  const usage = useStore((s) => s.views[sessionId]?.transcript.usage);
  const plan = useStore((s) => s.views[sessionId]?.plan ?? false);
  // Permission modes are replaced by Suneiro's plan / auto-accept toggle.
  // Model, effort and fast live in the model picker.
  const picked = new Set([modelOption(config), effortOption(config), fastOption(config)].filter(Boolean));
  const visibleConfig = config.filter(
    (c) => c.category !== "mode" && c.id !== "mode" && c.id !== "collaboration_mode" && !picked.has(c),
  );
  const ref = useRef<HTMLTextAreaElement>(null);
  const running = state === "running";

  useEffect(() => {
    if (document.activeElement?.closest('[data-chat-navigation]')) return;
    ref.current?.focus();
  }, [sessionId]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 280)}px`;
  }, [draft]);

  const queued = useStore((s) => s.views[sessionId]?.queued) ?? EMPTY_QUEUE;
  const images = useStore((s) => s.attachments[sessionId]) ?? EMPTY_IMAGES;
  // The chat is at work: a turn runs, or a message goes next. Both can be stopped.
  const busy = useStore((s) => (root ? running : canStop(s.views[sessionId])));
  // Where a message can go out in place of the running turn, or into it. Everywhere else it waits.
  const ways = useStore((s) => nowOffered(s, sessionId, images.length > 0));
  const stopping = useStore((s) => !!s.views[sessionId]?.cloudQueue && isStopping(s.views[sessionId].cloudQueue!));
  const steers = useStore((s) => s.views[sessionId]?.capabilities?.steering === true) && !(cloud && images.length);
  const commands = useStore((s) => s.views[sessionId]?.commands) ?? EMPTY_COMMANDS;
  // @file mentions anywhere, /commands at the start of the message.
  const [suggest, setSuggest] = useState<{ start: number; kind: "file" | "command"; items: Suggestion[] } | null>(null);
  const [suggestIndex, setSuggestIndex] = useState(0);

  const imageInput = useStore((s) => s.views[sessionId]?.capabilities?.images);
  const recoveryBlocked = useStore((state) => recoveryBlocksSend(state.views[sessionId] ?? {}));
  // Web: without a plan neither a task starts nor a message goes to one that ran. It stays here instead of being sent and refused.
  const started = useStore((s) => taskStarted(s.views[sessionId]));
  const planNeeded = usePlanStore((s) => IS_WEB && s.required) && cloud;
  const mode = IS_WEB && cloud ? cloudMode(agentId, plan, config) : null;
  const planOffered = !cloud || canPlan(agentId);
  const closed = useStore((s) => IS_WEB && s.cloudTasksClosed) && cloud;
  // The task says so before any message is refused; the text stays, and "Start a new task" takes it along.
  const ended = useStore((s) => s.views[sessionId]?.ended ?? false) && cloud;
  // Then the cloud's own text says when a new task makes sense, and nothing here says "now".
  const hintsNew = useStore((s) => { const v = s.views[sessionId]; return !(v?.ended && neverStarted(v.transcript.items)); }) && !planNeeded;
  // A message that was put back can have more images than fit: they stay, and it goes out once enough are removed.
  const { over, reason: noRoom } = useMemo(() => (IS_WEB && cloud ? imagesOver(images) : imagesOver([])), [images, cloud]);
  // Web: the model of Suneiro Cloud's Root is gone. Only the user picks another one, and only they send what they wrote.
  const modelGone = useStore((s) => root && rootNeedsModel(s));
  const cloudGone = useStore((s) => { const { gone, name } = cloudModel(s, workspaceId, sessionId); return cloud && gone ? modelGoneText(name, taskStarted(s.views[sessionId])) : null; });
  // The user sent while a choice of the model was being stored (`held`): once it is ("stored"), the message goes out.
  const waiting = useStore((s) => heldInComposer(s, sessionId));
  /** Cloud: a pull request is being made ("create") or updated. Until that has ended, what is written stays here. */
  const publishes = usePublishStore((s) => { const run = waitsFor(s.chats[sessionId] ?? newPublish); return run ? (run.update ? "update" : "create") : null; });
  const unfinished = usePublishStore((s) => !!s.chats[sessionId]?.run?.unfinished);
  // Paused: only the person's own message goes on, also an empty one, and one at a time.
  const pause = useStore((s) => s.views[sessionId]?.pause || null);
  const onItsWay = useStore((s) => ["sending", "checking", "accepted"].includes(s.views[sessionId]?.outgoing?.state ?? ""));
  /** Every repository that was chosen has its start commit: a task is never started with only some of them. */
  const allAdded = useStore((s) => started || alsoIn(s.views[sessionId]).every(isReady));
  const canSend = !publishes && allAdded && !modelGone && !cloudGone && !ended && !planNeeded && !(closed && !started) && !recoveryBlocked && (!cloud || imageInput === true || images.length === 0) && !over.length && (pause ? pause === "paused" && !onItsWay && !images.length : !!draft.trim() || images.length > 0);
  /** `soon`: now, where that is offered, and otherwise after this turn like any other. */
  const send = (soon = false) => {
    const text = draft.trim();
    if (pause) {
      if (!canSend) return;
      if (IS_WEB) offerNotifications();
      void actions.continueTask(sessionId);
      ref.current?.focus();
      return;
    }
    // Sent already: a second click can come before the empty text box is drawn.
    const now = useStore.getState();
    if (!canSend || !(now.drafts[sessionId]?.trim() || now.attachments[sessionId]?.length)) return;
    if (actions.holdForModel(sessionId)) return;
    const right = soon && ways;
    // Another message is stopping the turn: until that is answered, this one stays here.
    if (right && isStoppingNow(sessionId)) return;
    if (!(right && steers) && refusesMore(sessionId)) return;
    if (IS_WEB) offerNotifications();
    actions.takeDraft(sessionId);
    actions.setAttachments(sessionId, []);
    // While the agent works, follow-ups wait and go out when the turn ends.
    if (right) sendNow(sessionId, text, images);
    else if (running) actions.queue(sessionId, text, images);
    else void actions.send(sessionId, text, images);
    ref.current?.focus();
  };
  useEffect(() => {
    if (waiting !== "stored") return;
    if (!pause) send();
    // It couldn't go out, for a reason that the composer shows, such as an image that the new agent can't read.
    actions.dropHeld(sessionId);
  }, [waiting]); // eslint-disable-line react-hooks/exhaustive-deps
  // A text box that is gone, as in an archived chat, doesn't send once it is back.
  useEffect(() => () => actions.dropHeld(sessionId), [sessionId]);

  const onPaste = (e: React.ClipboardEvent) => {
    const files = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
    if (!files.length) return;
    e.preventDefault();
    if (cloud && imageInput !== true) { toast(CLOUD_IMAGE_REASON, "info"); return; }
    for (const f of files) void actions.attachBlob(sessionId, f);
  };

  const pickImages = async () => {
    if (cloud && imageInput !== true) { toast(CLOUD_IMAGE_REASON, "info"); return; }
    if (platform.kind === "web") {
      for (const f of await platform.pickBlobs("image/png,image/jpeg,image/gif,image/webp")) await actions.attachBlob(sessionId, f);
      ref.current?.focus();
      return;
    }
    const paths = await platform.pickFiles({ title: "Attach images", filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp"] }] });
    if (paths.length) await actions.attachFiles(sessionId, paths);
    ref.current?.focus();
  };

  // Files dropped on the window go to the open chat (Tauri delivers paths).
  const [dropping, setDropping] = useState(false);
  useEffect(() => {
    return platform.onFileDrop((e) => {
      if (cloud && imageInput !== true) { if (e.type === "drop") toast(CLOUD_IMAGE_REASON, "info"); return; }
      if (e.type === "over" || e.type === "enter") setDropping(true);
      else setDropping(false);
      if (e.type === "drop") {
        const paths = e.paths.filter((p) => /\.(png|jpe?g|gif|webp)$/i.test(p));
        if (paths.length) void actions.attachFiles(sessionId, paths);
        else if (e.paths.length) toast("Only images (PNG, JPEG, GIF, WebP) can be attached", "info");
      }
    });
  }, [sessionId, cloud, imageInput]);

  // Web: files dropped on the text box are never left to the browser, which would open a picture in place of the app and
  // lose what is attached; they get the same check and sentences as paste and the file button. A link or text let go in
  // the text stays the browser's (`guardDrops` stops it elsewhere). The Mac app gets file drops from Tauri (`onFileDrop`
  // above), not here.
  const dropsHere = IS_WEB || (cloud && imageInput !== true);
  const onDrop = (e: React.DragEvent) => {
    const files = [...e.dataTransfer.files];
    if (!dropsHere || !files.length) return;
    e.preventDefault();
    if (cloud && imageInput !== true) { toast(CLOUD_IMAGE_REASON, "info"); return; }
    for (const f of files) void actions.attachBlob(sessionId, f);
  };

  const updateSuggestions = (text: string, caret: number) => {
    const cmd = /^\/(\S*)$/.exec(text.slice(0, caret));
    if (cmd && commands.length) {
      const q = cmd[1].toLowerCase();
      const items = commands
        .filter((c) => c.name.toLowerCase().includes(q))
        .sort((a, b) => Number(!a.name.toLowerCase().startsWith(q)) - Number(!b.name.toLowerCase().startsWith(q)))
        .slice(0, 100)
        .map((c) => ({ value: c.name, label: `/${c.name}`, detail: c.description ?? c.input?.hint ?? "" }));
      setSuggest(items.length ? { start: 0, kind: "command", items } : null);
      setSuggestIndex(0);
      return;
    }
    const m = root ? null : mentionAt(text, caret);
    if (!m) return setSuggest(null);
    void workspaceFiles(workspaceId).then((files) => {
      const items = rankFiles(files, m.query).map((f) => {
        const slash = f.lastIndexOf("/");
        return { value: f, label: f.slice(slash + 1), detail: slash > 0 ? f.slice(0, slash) : "" };
      });
      setSuggest(items.length ? { start: m.start, kind: "file", items } : null);
      setSuggestIndex(0);
    });
  };

  const accept = (item: Suggestion) => {
    const el = ref.current;
    if (!el || !suggest) return;
    const caret = el.selectionStart;
    const token = suggest.kind === "command" ? `/${item.value} ` : `@${item.value} `;
    const next = `${draft.slice(0, suggest.start)}${token}${draft.slice(caret)}`;
    actions.setDraft(sessionId, next);
    setSuggest(null);
    const pos = suggest.start + token.length;
    requestAnimationFrame(() => el.setSelectionRange(pos, pos));
  };
  const suggestOpen = !!suggest && suggest.items.length > 0;
  const suggestRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    suggestRef.current?.querySelector(`[data-index="${suggestIndex}"]`)?.scrollIntoView({ block: "nearest" });
  }, [suggestIndex]);

  // ↑/↓ in an empty (or recalled) composer walks through earlier prompts.
  const history = useRef<{ index: number; text: string } | null>(null);
  const recall = (dir: -1 | 1) => {
    const sent = (useStore.getState().views[sessionId]?.transcript.items ?? []).flatMap((it) => (it.kind === "user" && !isAutomatic(it.text) ? [it] : []));
    const cur = history.current;
    if (cur && cur.text !== draft) history.current = null;
    if (!history.current && (draft || dir === 1)) return false;
    const index = (history.current?.index ?? sent.length) + dir;
    if (index < 0 || !sent.length) return true;
    if (index >= sent.length) {
      history.current = null;
      actions.setDraft(sessionId, "");
      return true;
    }
    history.current = { index, text: sent[index].text };
    actions.recallSent(sessionId, sent[index]);
    return true;
  };

  return (
    <>
    {IS_WEB && <SentDraftNote sessionId={sessionId} />}
    {IS_WEB && root && <RootModelGone />}
    {cloud && !ended && <CloudModelNotice sessionId={sessionId} workspaceId={workspaceId} />}
    {cloud && !root && <TaskRepositoryList sessionId={sessionId} workspaceId={workspaceId} />}
    {cloud && !root && <CloudMachineNotice sessionId={sessionId} />}
    {IS_WEB && cloud && <PlanGate where={ended ? "ended" : started ? "task" : "draft"} className="mb-2" />}
    {cloud && !started && !ended && <FirstTaskNotice />}
    {pause && <PauseNote sessionId={sessionId} pause={pause} disabled={!canSend} busy={onItsWay} onContinue={() => send()} />}
    <div
      onDragOver={(e) => { if (dropsHere && e.dataTransfer.types.includes("Files")) e.preventDefault(); }}
      onDrop={onDrop}
      className={clsx(
        "relative rounded-xl border bg-elevated shadow-sm focus-within:border-accent/60",
        dropping ? "border-accent border-dashed" : "border-border",
      )}
    >
      {suggestOpen && (
        <div
          ref={suggestRef}
          className="absolute bottom-full left-2 z-30 mb-1 max-h-72 w-[min(560px,90%)] overflow-y-auto rounded-lg border border-border bg-elevated p-1 shadow-xl"
        >
          {suggest.items.map((it, i) => (
            <button
              key={it.value}
              data-index={i}
              onMouseDown={(e) => {
                e.preventDefault();
                accept(it);
              }}
              onMouseEnter={() => setSuggestIndex(i)}
              className={clsx("flex w-full items-baseline gap-2 rounded px-2 py-1 text-left text-xs", i === suggestIndex && "bg-hover")}
            >
              <span className={clsx("shrink-0 font-medium", suggest.kind === "command" && "font-mono")}>{it.label}</span>
              <span className="truncate text-muted">{it.detail}</span>
            </button>
          ))}
        </div>
      )}
      {!root && !cloud && <ChromeBar sessionId={sessionId} />}
      {root && queued.length > 0 && (
        <div className="space-y-1 border-b border-border px-3 pt-2 pb-2">
          {queued.map((q, i) => (
            <RootQueued key={`${i}:${q.text}`} sessionId={sessionId} index={i} item={q} />
          ))}
        </div>
      )}
      {!root && <MessageQueue sessionId={sessionId} cloud={cloud} planNeeded={planNeeded} />}
      {cloud && imageInput !== true && images.length > 0 && <p className="px-3 pt-2 text-xs text-warn">{CLOUD_IMAGE_REASON} Remove attached images to send.</p>}
      {pause && images.length > 0 && <p role="status" data-pause-images className="px-3 pt-2 text-xs text-warn">{PAUSE.images}</p>}
      {noRoom && <p role="alert" data-image-problem className="px-3 pt-2 text-xs text-warn">{noRoom}</p>}
      {images.length > 0 && (
        <div className="flex flex-wrap gap-2 px-3 pt-3">
          {images.map((p) => (
            <ImageThumb key={p} path={p} size={56} over={over.includes(p)} onRemove={() => actions.setAttachments(sessionId, images.filter((x) => x !== p))} />
          ))}
        </div>
      )}
      <textarea
        ref={ref}
        data-composer
        value={draft}
        onPaste={onPaste}
        onChange={(e) => {
          actions.setDraft(sessionId, e.target.value, /^history/.test((e.nativeEvent as InputEvent).inputType ?? ""));
          updateSuggestions(e.target.value, e.target.selectionStart);
        }}
        onBlur={() => setSuggest(null)}
        onKeyDown={(e) => {
          if (suggestOpen && ["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(e.key)) {
            e.preventDefault();
            if (e.key === "ArrowDown") setSuggestIndex((i) => Math.min(suggest.items.length - 1, i + 1));
            else if (e.key === "ArrowUp") setSuggestIndex((i) => Math.max(0, i - 1));
            else if (e.key === "Escape") setSuggest(null);
            else accept(suggest.items[suggestIndex]);
            return;
          }
          if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !e.metaKey && !e.altKey) {
            const el = e.currentTarget;
            const edge = e.key === "ArrowUp" ? !el.value.slice(0, el.selectionStart).includes("\n") : !el.value.slice(el.selectionEnd).includes("\n");
            if (edge && recall(e.key === "ArrowUp" ? -1 : 1)) {
              e.preventDefault();
              return;
            }
          }
          if (e.metaKey && e.shiftKey && (e.key === "/" || e.key === "?")) {
            e.preventDefault();
            cycleEffort(sessionId, config);
          } else if (e.metaKey && e.shiftKey && e.key.toLowerCase() === "e") {
            e.preventDefault();
            toggleFast(sessionId, config);
          } else if (e.key === "Tab" && e.shiftKey && (root || planOffered)) {
            e.preventDefault();
            if (!root) void actions.togglePlan(sessionId);
          } else if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            send(!root && (e.metaKey || e.ctrlKey));
          } else if (e.key === "Escape" && busy) {
            void actions.cancel(sessionId);
          }
        }}
        rows={1}
        placeholder={ended ? `This task has ended.${hintsNew ? " Start a new task to go on." : ""}` : running ? (root ? "Queue a follow-up… (Esc to stop)" : "Add a message for after this turn…") : root ? `Ask about your ${IS_WEB ? "tasks" : "chats"}, or say what to start` : `Ask the agent to do something · @ to mention a file${commands.length ? " · / for commands" : ""}`}
        className="selectable block max-h-72 w-full resize-none bg-transparent px-3.5 pt-3 pb-1 text-[13.5px] leading-relaxed outline-none placeholder:text-faint"
      />
      {(publishes || unfinished) && <p role="status" className="px-3.5 pb-1 text-xs text-muted">{publishes ? MESSAGE_WAITS[publishes] : CAN_WRITE}</p>}
      <div className="flex flex-wrap items-center gap-1 px-2 pb-2 whitespace-nowrap">
        {!root && !planOffered && mode && <span title={mode.title} className="flex shrink-0 items-center gap-1 px-1.5 py-1 text-xs font-medium text-muted"><ChevronsRight size={12} />{mode.label}</span>}
        {!root && planOffered && <button
          onClick={() => actions.togglePlan(sessionId)}
          title={
            mode
              ? mode.title
              : plan
              ? "Plan: the agent plans first and asks before making changes. Shift+Tab to switch."
              : "Auto: the agent edits files and runs commands without asking. Shift+Tab to switch."
          }
          className={clsx(
            "flex shrink-0 items-center gap-1 rounded px-1.5 py-1 text-xs font-medium",
            plan ? "bg-accent/15 text-accent" : "text-muted hover:bg-hover hover:text-fg",
          )}
        >
          {plan ? <ListChecks size={12} /> : <ChevronsRight size={12} />}
          {mode ? mode.label : plan ? "Plan" : "Auto"}
          <kbd className="ml-0.5 font-sans font-normal text-faint">⇧⇥</kbd>
        </button>}
        {!root && (planOffered || mode) && <span className="mx-0.5 h-3.5 w-px bg-border" />}
        {/* Suneiro Cloud has its own models for Root, and it reads no images. */}
        {root && IS_WEB ? <RootModelPicker /> : <ModelPicker sessionId={sessionId} workspaceId={workspaceId} agentId={agentId} config={config} />}
        {cloud && !root && <AddTaskRepository sessionId={sessionId} workspaceId={workspaceId} />}
        {cloud && !root && <CloudMachinePicker sessionId={sessionId} />}
        {!root && visibleConfig.map((c) => (
          <ConfigControl key={c.id} sessionId={sessionId} option={c} />
        ))}
        {!root && !cloud && <ChromeButton sessionId={sessionId} />}
        <div className="flex-1" />
        {!(root && IS_WEB) && <button disabled={cloud && imageInput !== true} onClick={() => void pickImages()} title={cloud && imageInput !== true ? CLOUD_IMAGE_REASON : imageInput === false ? "Attach image files (sent as file links; this agent does not advertise image input)" : "Attach images (paste or drop; image understanding depends on the selected model)"} className="shrink-0 rounded p-1 text-faint hover:bg-hover hover:text-fg disabled:opacity-40">
          <Paperclip size={13} />
        </button>}
        {!cloud && <ChatAccount sessionId={sessionId} agentId={agentId} />}
        <SessionCost sessionId={sessionId} />
        {usage && usage.size > 0 && <ContextUsage used={usage.used} size={usage.size} />}
        {busy && !root && (!!draft.trim() || images.length > 0) && (
          <SendWays disabled={!canSend || !!waiting} waiting={!!waiting} now={ways ? (stopping ? "stopping" : steers ? "steer" : "stop") : null} onSend={send} />
        )}
        {busy ? (
          <button onClick={() => actions.cancel(sessionId)} aria-label="Stop" title="Stop (Esc)" className="flex items-center justify-center rounded-md bg-fg p-1.5 text-bg max-md:size-10">
            <Square size={12} fill="currentColor" />
          </button>
        ) : (
          <button
            onClick={() => send()}
            disabled={!canSend || !!waiting}
            aria-busy={!!waiting}
            title={publishes ? MESSAGE_WAITS[publishes] : modelGone ? "Choose another model to go on" : cloudGone && !ended ? cloudGone : ended ? `This task has ended${hintsNew ? ". Start a new task to go on" : ""}` : planNeeded ? (started ? "New messages need an active Cloud plan" : "Starting a Cloud task needs an active plan") : closed && !started ? TASKS_CLOSED : pause === "pausing" ? "This task is still stopping" : pause ? "Continue (Enter)" : "Send (Enter)"}
            className="flex items-center justify-center rounded-md bg-accent p-1.5 text-accent-fg disabled:opacity-40 max-md:size-10"
          >
            {waiting ? <Loader2 size={14} className="animate-spin" /> : <ArrowUp size={14} />}
          </button>
        )}
      </div>
    </div>
    </>
  );
}

/** A paused task, above its text box: nothing went wrong. `busy`: the person has gone on, and the cloud hasn't answered yet. */
function PauseNote({ sessionId, pause, disabled, busy, onContinue }: { sessionId: string; pause: Pause; disabled: boolean; busy: boolean; onContinue: () => void }) {
  const problem = useStore((s) => s.views[sessionId]?.pauseProblem);
  // After a Continue that didn't start, the machine can run up to its full time.
  const reason = useStore((s) => (pause === "pausing" && s.views[sessionId]?.pauseReason === TASK_ENDED && s.views[sessionId].transcript.items.some((it, i, all) => it.kind === "error" && it.failure?.code === CONTINUE_FAILED && !all.slice(i).some((x) => x.kind === "user")) ? null : s.views[sessionId]?.pauseReason));
  const keptUntil = useStore((s) => s.views[sessionId]?.keptUntil);
  return (
    <div role="note" data-pause={pause} className="mb-2 rounded-lg border border-border bg-elevated px-3 py-2.5 text-xs">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1 basis-56 leading-relaxed">
          <p>{pauseText(pause, reason, keptUntil)}</p>
          {pause === "paused" && <p className="text-[11px] text-muted">{PAUSE.costs}</p>}
        </div>
        {pause === "paused" && (
          <button type="button" disabled={disabled} aria-busy={busy} onClick={onContinue} className="flex shrink-0 items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 font-medium text-accent-fg disabled:opacity-40 max-md:min-h-10">
            {busy ? <Loader2 size={12} className="animate-spin" /> : <Play size={12} />} Continue
          </button>
        )}
      </div>
      {/* One element that stays, so a screen reader says it once. */}
      <p role="status" data-pause-problem className={clsx("leading-relaxed text-warn", problem && "mt-2")}>{problem}</p>
    </div>
  );
}

/** As of this moment: a second key press can come before the first one is drawn. */
const isStoppingNow = (sessionId: string) => {
  const queue = useStore.getState().views[sessionId]?.cloudQueue;
  return !!queue && isStopping(queue);
};

const EMPTY_CONFIG: ConfigOption[] = [];
const EMPTY_QUEUE: Queued[] = [];
const EMPTY_IMAGES: string[] = [];
const EMPTY_COMMANDS: SlashCommand[] = [];
type Suggestion = { value: string; label: string; detail: string };

/**
 * This chat's cost so far (reported by the agent, or estimated from tokens). Web: beside an amount of a task whose model
 * the plan includes it says that this is no extra charge; on a narrow screen the two have a line of their own, and on a
 * wide one the text wraps where it stands before it pushes Send out of the row.
 */
function SessionCost({ sessionId }: { sessionId: string }) {
  const t = useStore(useShallow((s) => totals(s.usage.filter((u) => u.sessionId === sessionId))));
  const planPays = useStore((s) => IS_WEB && s.views[sessionId]?.cloudConnection?.planPays === true);
  if (!t.tokens) return null;
  const known = t.cost > 0 || !t.unpriced;
  // A sum of turns can miss a round cent by a hair: 0.001 + 0.009 is 0.00999….
  const cost = IS_WEB ? Number(t.cost.toFixed(12)) : t.cost;
  const amount = IS_WEB && cost > 0 && cost < 0.01 ? "under $0.01" : formatCost(cost, t.estimated);
  const words = known && planPays;
  return (
    <span
      className={clsx("mr-1", words ? "order-last basis-full px-1.5 leading-tight whitespace-normal md:order-none md:max-w-max md:grow-999 md:basis-28 md:px-0 md:text-right" : "shrink-0", "text-[11px] text-muted")}
      title={[
        `This chat: ${formatTokens(t.tokens)} tokens`,
        known ? `${amount}${t.estimated ? " (partly estimated from tokens)" : " as reported by the agent"}` : "",
        t.unpriced ? `${t.unpriced} turn(s) on models without a catalog price` : "",
        "At API prices; subscription plans aren't billed per token.",
      ]
        .filter(Boolean)
        .join("\n")}
    >
      {words ? `${amount} at API prices, no extra charge` : known ? amount : `${formatTokens(t.tokens)} tok`}
    </span>
  );
}

function compact(n: number) {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M`;
  if (n >= 1000) return `${+(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return String(n);
}

/** "28.5k / 1M" with a fill ring; turns amber/red as the window fills up. */
function ContextUsage({ used, size }: { used: number; size: number }) {
  const ratio = Math.min(1, used / size);
  const r = 5.5;
  const c = 2 * Math.PI * r;
  const tone = ratio > 0.9 ? "text-del-fg" : ratio > 0.7 ? "text-warn" : "text-muted";
  return (
    <span
      className={clsx("mr-1 flex shrink-0 items-center gap-1.5 text-[11px]", tone)}
      title={`Context window: ${used.toLocaleString()} of ${size.toLocaleString()} tokens used (${Math.round(ratio * 100)}%)`}
    >
      <svg width="14" height="14" viewBox="0 0 14 14" className="-rotate-90">
        <circle cx="7" cy="7" r={r} fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2" />
        <circle cx="7" cy="7" r={r} fill="none" stroke="currentColor" strokeWidth="2" strokeDasharray={`${ratio * c} ${c}`} strokeLinecap="round" />
      </svg>
      {compact(used)} / {compact(size)}
    </span>
  );
}

const isOnOff = (values: string[]) => values.length === 2 && values.includes("on") && values.includes("off");

/** Labels that make sense on their own: "Opus 5.5", "High effort", "⚡ Fast". */
function ConfigControl({ sessionId, option }: { sessionId: string; option: ConfigOption }) {
  const flat: SelectOption[] = (option.options ?? []).flatMap((o: any) => ("options" in o ? o.options : [o]));
  const tooltip = [option.name, option.description].filter(Boolean).join(" — ");

  // On/off switches render as a toggle chip labelled with the option's name.
  if (option.type === "boolean" || isOnOff(flat.map((o) => o.value))) {
    const on = option.type === "boolean" ? !!option.currentValue : option.currentValue === "on";
    const next = option.type === "boolean" ? !on : on ? "off" : "on";
    const isFast = /fast/i.test(option.id + option.name);
    return (
      <button
        onClick={() => actions.setConfig(sessionId, option.id, next)}
        title={`${tooltip} (${on ? "on" : "off"})`}
        className={clsx(
          "flex shrink-0 items-center gap-1 rounded px-1.5 py-1 text-xs",
          on ? "bg-warn/15 font-medium text-warn" : "text-faint hover:bg-hover hover:text-fg",
        )}
      >
        {isFast && <Zap size={11} fill={on ? "currentColor" : "none"} />}
        {isFast ? "Fast" : option.name}
      </button>
    );
  }

  const current = flat.find((o) => o.value === option.currentValue);
  const currentName = current?.name ?? String(option.currentValue);
  const label =
    option.category === "model"
      ? currentName
      : option.category === "thought_level"
        ? `${currentName} effort`
        : `${option.name}: ${currentName}`;
  return (
    <label className="relative shrink-0 rounded px-1.5 py-1 text-xs text-muted hover:bg-hover hover:text-fg" title={tooltip}>
      {option.category === "thought_level" && <Brain size={11} className="mr-1 inline -translate-y-px" />}
      {label}
      <select
        value={String(option.currentValue)}
        onChange={(e) => actions.setConfig(sessionId, option.id, e.target.value)}
        className="absolute inset-0 opacity-0"
      >
        {flat.map((o) => (
          <option key={o.value} value={o.value}>
            {o.name}
          </option>
        ))}
      </select>
    </label>
  );
}

function CloudConnectionNotice({ sessionId }: { sessionId: string }) {
  const connection = useStore((s) => s.views[sessionId]?.cloudConnection);
  const working = useStore((s) => ["running", "connecting"].includes(s.views[sessionId]?.state ?? ""));
  const [busy, setBusy] = useState(false);
  if (!connection || connection.connected) return null;
  return <div role="status" className="mx-auto flex w-full max-w-3xl flex-wrap items-center gap-2 px-5 pb-3 text-xs text-warn"><span title={connection.error ? customerText(connection.error) : undefined}>{IS_WEB ? `The connection to Suneiro Cloud is lost.${working ? " Your task goes on in the cloud." : ""} Reconnecting…` : "Cloud connection interrupted; task may still be running."}</span><button disabled={busy} onClick={async () => { setBusy(true); try { await actions.reconnectCloud(sessionId); } finally { setBusy(false); } }} className="flex items-center gap-1 rounded border border-border px-2 py-1 text-muted hover:bg-hover hover:text-fg disabled:opacity-50"><RotateCw size={11} />Reconnect cloud task</button></div>;
}
function SessionError({ sessionId, text }: { sessionId: string; text: string }) {
  const agentId = useStore((s) => Object.values(s.sessions).flat().find((session) => session.id === sessionId)?.agentId);
  const cloud = useStore((s) => {
    const session = Object.values(s.sessions).flat().find((entry) => entry.id === sessionId);
    return isCloudWorkspace(s.workspaces.find((workspace) => workspace.id === session?.workspaceId));
  });
  // The web explains a missing plan above the composer (PlanGate).
  if (cloud && isPlanRequired(text)) return IS_WEB ? null : <PlanRequiredNotice />;
  if (cloud && isPlanLimitReached(text)) return IS_WEB ? <AgentError text={planLimitReason(text)} agentId={agentId} cloud onOpenSettings={() => {}} /> : <PlanLimitNotice text={text} />;
  if (cloud && isInviteRequired(text)) return <CloudAccessPendingNotice />;
  return <AgentError text={cloud ? customerText(text) : text} agentId={agentId} cloud={cloud} onOpenSettings={() => actions.openSettings(true)} />;
}

function PastRootCard({ id, text }: { id: string; text: string }) {
  const pending = useStore((s) => s.views[ROOT_ID]?.questions.some((q) => q.requestId === id));
  if (pending) return null;
  return <div data-root-history-card className="my-2 rounded-lg border border-border px-3 py-2 text-xs text-muted">
    <div className="mb-1 font-medium">Past request</div>
    <div className="selectable whitespace-pre-wrap wrap-anywhere">{text}</div>
  </div>;
}
