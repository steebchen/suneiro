import type { CoreEvent, ModelRef } from "./api";
import { foldPublish, openedBy, type PublishState } from "./cloudPublish";
import { type CommandResult, recordedStep } from "./commandResult";
import { stepCommand } from "./permission";
import type { RootNoteRow, RootSchedulePaused } from "./root";
import { changesMissing, CONNECTION_LOST, filesAfterPause, isCoreEnd, NEVER_STARTED, notStarted, saysMore, shortCommand, TASK_ENDED, type TaskFailure, type Unsaved } from "./taskFailure";

export type ToolContent =
  | { type: "content"; content: { type: string; text?: string } }
  | { type: "diff"; path: string; oldText?: string | null; newText: string }
  | { type: "terminal"; terminalId: string };

export type ToolCall = {
  toolCallId: string;
  title: string;
  kind?: string;
  status?: "pending" | "in_progress" | "completed" | "failed";
  content?: ToolContent[];
  locations?: { path: string; line?: number | null }[];
  rawInput?: any;
  /** Cloud chats only: what the cloud recorded of its result. */
  recorded?: CommandResult;
};

export type PlanEntry = { content: string; priority: string; status: "pending" | "in_progress" | "completed" };

/** What the agent had asked. */
export type Asked = "command" | "file" | "permission" | "question";

export type Item =
  | { kind: "user"; key: string; text: string; ts: number; images?: string[]; checkpoint?: string; /** its event in the cloud task */ seq?: number }
  | { kind: "restored"; key: string; commit: string; undo: string | null; ts: number }
  | { kind: "account"; key: string; from: string | null; to: string; limit: string | null; resetsAt: number | null; modelFrom: string | null; modelTo: string | null; ts: number }
  /** The chat has another model. `later`: a turn still runs with the one before. Until it has ended the line stays the last one, so it stands where the other model begins. */
  | { kind: "model"; key: string; from: ModelRef; to: ModelRef; later?: true; planOff?: true }
  | { kind: "assistant"; key: string; messageId?: string; text: string }
  | { kind: "thought"; key: string; messageId?: string; text: string; /** It came after the message it stands above (`applyEvents`). */ late?: true }
  | { kind: "tool"; key: string; call: ToolCall; /** It still ran when its turn ended. */ cut?: boolean }
  | { kind: "plan"; key: string; entries: PlanEntry[] }
  | { kind: "turnEnd"; key: string; stopReason: string; ts: number; startedAt: number | null; /** how much of it the turn waited for the user */ waited?: number }
  /** Web, Root's chat: its model is another one now (`later`: only from the next message on, because an answer was running), or can't answer any more. */
  | { kind: "rootModel"; key: string; change: "changed" | "gone"; id: string; name: string | null; later?: true; /** as in the event */ needsClaude?: boolean }
  /** Web, Root's chat: "Always allow" for messages to tasks was switched on or off. */
  | { kind: "rootAlwaysAllow"; key: string; on: boolean; by: "user" | "root" }
  /** Web, Root's chat: what a task told Root, also when Root didn't answer. */
  | { kind: "rootCard"; key: string; requestId: string; text: string }
  | { kind: "rootNote"; key: string; note: RootNoteRow }
  /** Web, Root's chat: the service paused a schedule. */
  | { kind: "rootSchedulePaused"; key: string; schedule: RootSchedulePaused }
  /** Web, Root's chat: an entry of its memory, at the place where it was saved first. `text` null: it went with a deleted chat; `removed`: the entry is gone. `seq`: the event that the text is from. */
  | { kind: "rootMemory"; key: string; id: string; text: string | null; removed?: true; seq?: number }
  /** Web, Root's chat: Root works from a summary of what is above, or without it. */
  | { kind: "rootSummary"; key: string; change: "compacted" | "reset" }
  /** Cloud: a pull request with the task's changes, where it was opened. One per address. */
  | { kind: "pullRequest"; key: string; number: number; url: string }
  /** Cloud: files that a pause cost, where the message is that continued the task. */
  | { kind: "filesAfterPause"; key: string; text: string }
  /** Web: a question that ended without an answer. */
  | { kind: "unanswered"; key: string; asked: Asked }
  | { kind: "error"; key: string; text: string; failure?: TaskFailure; /** Only about changes that were not saved: a later save takes it back. */ unsaved?: Unsaved; /** What ran when the connection to the task's machine was lost, ready to be shown. Not in `text`, by which the same failure is found again. */ command?: string; /** Web: why a task ended whose files are kept. That it goes on doesn't change it. */ stays?: true };

export type Transcript = {
  items: Item[];
  /** toolCallId -> index in items */
  toolIndex: Record<string, number>;
  /** index of the plan item in the current turn, if any */
  planIndex: number | null;
  usage: { used: number; size: number } | null;
  seq: number;
  /** Cloud: how far the task's changes are on their way to GitHub; missing before the first such command. */
  publish?: PublishState;
  /** Codex: something came since the last text that ends a model reply, also what has no item of its own. */
  replyOver?: true;
  /** Once the chat has changed its model: whose output comes now, and from the next message on. */
  agents?: { now: string; next: string };
};

export const emptyTranscript = (): Transcript => ({ items: [], toolIndex: {}, planIndex: null, usage: null, seq: 0 });

/** What can come in the middle of a turn and is no part of it: Root's model can change then, a task can tell Root something, and so on. */
const isAside = (item: Item | undefined) => isUnsaved(item) || (!!item && ["model", "rootModel", "rootAlwaysAllow", "rootCard", "rootNote", "rootSchedulePaused", "rootMemory", "rootSummary"].includes(item.kind));
const isUnsaved = (item: Item | undefined) => item?.kind === "error" && !!item.unsaved;

/** The last turn never ran, and the task has ended with it. */
export function neverStarted(items: Item[]): boolean {
  for (let i = items.length - 1; i >= 0 && items[i].kind !== "user"; i--) {
    const it = items[i];
    if (it.kind === "error" && it.failure?.code === NEVER_STARTED) return true;
  }
  return false;
}

/** After this the model's next output is another reply. */
const endsReply = (e: CoreEvent) =>
  ["userMessage", "turnEnd", "question", "permissionRequest"].includes(e.type) || (e.type === "sessionUpdate" && ["tool_call", "plan"].includes(e.update.sessionUpdate));

/**
 * Fold a batch of events into a transcript. Copies the items array once per
 * batch and replaces only the items that changed, so memoized rows for
 * untouched items don't re-render.
 *
 * `agent`: the chat's agent. Codex can send what the model thought only after the text of the same reply. Such a thought goes above that text.
 */
export function applyEvents(t: Transcript, events: CoreEvent[], agent?: string): Transcript {
  const items = t.items.slice();
  let toolIndex = t.toolIndex;
  let { planIndex, usage, seq, publish, replyOver, agents } = t;
  const switched = agents ? undefined : events.find((e) => e.type === "modelSwitched");
  let codex = (agents?.now ?? switched?.from.agent ?? agent) === "codex";
  const key = () => `i${++seq}`;
  /** The newest command that ran when the turn ended, whose end is the last item if `ends`. An end without a reason can come before the one that has it; a turn that failed by itself ran nothing any more. */
  const cutCommand = (ends: boolean) => {
    let asked = false;
    for (let i = items.length - (ends ? 2 : 1); i >= 0; i--) {
      const it = items[i];
      if (it.kind === "turnEnd" && (asked || it.stopReason !== "interrupted")) return null;
      if (it.kind === "user") asked = true;
      if (it.kind === "tool" && it.cut && it.call.kind === "execute" && !it.call.status && it.call.recorded?.exitCode === undefined) return shortCommand(stepCommand(it.call));
    }
    return null;
  };
  // The same cause arrives with the turn's end and with every later status check: show it once. `ends`: this is the turn's end.
  const fail = (failure: TaskFailure, ends = false) => {
    const lost = failure.code === CONNECTION_LOST && !failure.finished;
    for (let i = items.length - 1; i >= 0 && items[i].kind !== "user"; i--) {
      const it = items[i];
      if (it.kind !== "error" || !it.failure) continue;
      // A status check can come before the last events of the turn: only its end knows what still ran.
      if (lost && (it.text === failure.message ? ends : it.failure.code === "interrupted")) {
        remove(i);
        break;
      }
      if (it.text === failure.message || (it.failure.code === CONNECTION_LOST && failure.code === "interrupted")) return;
      // First expired, then its history was deleted: only the latter is still true.
      if ((it.failure.code === "expired" && failure.code === "expired") || saysMore(it.failure, failure)) {
        items[i] = { ...it, text: failure.message, failure };
        return;
      }
    }
    const command = lost ? cutCommand(ends) : null;
    items.push({ kind: "error", key: key(), text: failure.message, failure, ...(command ? { command } : {}) });
  };

  // A step of a turn that has ended doesn't run any more, and nobody knows how it went: like one that names no status. In local chats the agent says it.
  const unfinished = (call: ToolCall) => call.status === "in_progress" || call.status === "pending";
  // `waiting`: those that waited for a permission had not begun.
  const stop = (waiting: string[] = []) => {
    for (let i = items.length - 1; i >= 0 && items[i].kind !== "turnEnd"; i--) {
      const it = items[i];
      if (it.kind !== "tool") continue;
      const cut = !waiting.includes(it.call.toolCallId);
      if (unfinished(it.call)) items[i] = { ...it, call: { ...it.call, status: undefined }, cut };
      else if (it.cut && !cut) items[i] = { ...it, cut };
    }
  };
  /** News of a step after its turn ended: only its result counts. */
  const late = (at: number, call: ToolCall, { cloudSeq }: CoreEvent) => (cloudSeq !== undefined && unfinished(call) && items.slice(at).some((it) => it.kind === "turnEnd") ? { ...call, status: undefined } : call);
  const unanswered = (asked: Asked[] = []) => items.push(...asked.map((a) => ({ kind: "unanswered" as const, key: key(), asked: a })));

  const remove = (i: number) => {
    items.splice(i, 1);
    toolIndex = Object.fromEntries(Object.entries(toolIndex).map(([id, at]) => [id, at > i ? at - 1 : at]));
    if (planIndex !== null && planIndex > i) planIndex--;
  };

  /** The task goes on after its time limit, or can: what the chat said of its end isn't true any more. That an attempt to go on failed stays, and so does (`failed`) what went wrong before the limit. */
  const forgetEnds = (failed = false) => {
    for (let i = items.length - 1; i >= 0 && items[i].kind !== "user"; i--) {
      const it = items[i];
      if (it.kind === "error" && !it.failure && isCoreEnd(it.text)) {
        remove(i);
        continue;
      }
      if (it.kind !== "error" || it.stays || it.failure?.next !== "new-task" || ["turn_failed", "files_gone"].includes(it.failure.code)) continue;
      if (failed && !it.failure.finished) items[i] = { ...it, stays: true };
      else remove(i);
    }
  };

  for (const e of events) {
    // The note that the task is finished stays the last thing, also when the last events come after it. Taken out first, it doesn't split a text.
    const end = items[items.length - 1];
    const note = end?.kind === "error" && end.failure?.finished && e.cloudSeq !== undefined && e.type !== "sessionState" ? end : null;
    if (note) items.pop();
    let waits = end?.kind === "model" && end.later && e.type !== "modelSwitched" ? end : null;
    if (waits) items.pop();
    const begins = () => {
      if (!waits) return;
      const { later: _, ...line } = waits;
      items.push(line);
      waits = null;
    };
    if (e.type === "userMessage" && e.cloudSeq !== undefined) forgetEnds();
    publish = foldPublish(publish, e);
    if (codex && endsReply(e)) replyOver = true;
    switch (e.type) {
      case "userMessage":
        // One that was sent into the running turn is still for the model before.
        if (!e.steered) {
          begins();
          if (agents && agents.now !== agents.next) {
            agents = { ...agents, now: agents.next };
            codex = agents.now === "codex";
            replyOver = undefined;
            usage = null;
          }
        }
        items.push({ kind: "user", key: key(), text: e.text, ts: e.ts, images: e.images?.length ? e.images : undefined, ...(e.cloudSeq === undefined ? {} : { seq: e.cloudSeq }) });
        planIndex = null;
        break;
      case "checkpoint":
        // Taken as the turn starts: belongs to the latest prompt.
        for (let i = items.length - 1; i >= 0; i--) {
          const it = items[i];
          if (it.kind === "user") {
            items[i] = { ...it, checkpoint: e.commit };
            break;
          }
        }
        break;
      case "checkpointRestored":
        items.push({ kind: "restored", key: key(), commit: e.commit, undo: e.undo, ts: e.ts });
        break;
      case "accountSwitched":
        items.push({ kind: "account", key: key(), from: e.from, to: e.to, limit: e.limit, resetsAt: e.resetsAt, modelFrom: e.modelFrom, modelTo: e.modelTo, ts: e.ts });
        break;
      case "modelSwitched": {
        let at = items.length - 1;
        while (at >= 0 && !["user", "turnEnd", "error"].includes(items[at].kind)) at--;
        // In the cloud it stands where the other model begins, and not where it was chosen.
        const running = e.cloudSeq === undefined && items[at]?.kind === "user";
        // Of several choices in a row only the last one counts, and one that was taken back is none.
        const before = end?.kind === "model" ? end : null;
        if (before) items.pop();
        const from = before?.from ?? e.from;
        if (from.agent !== e.to.agent || from.model !== e.to.model) items.push({ kind: "model", key: before?.key ?? key(), from, to: e.to, ...(running ? { later: true as const } : {}), ...(e.planOff ? { planOff: true as const } : {}) });
        agents = { now: running ? (agents?.now ?? e.from.agent) : e.to.agent, next: e.to.agent };
        if (!running) codex = agents.now === "codex";
        // How full the other agent's context is, only it can say.
        if (e.from.agent !== e.to.agent && !running) usage = null;
        break;
      }
      case "turnEnd":
        {
          // Pair with the prompt that started this turn, for "Worked for …".
          let startedAt: number | null = null;
          // Old cloud chats have two ends for one stop: without a message in between it is the same turn, and its first end has the time.
          let again = false;
          for (let i = items.length - 1; i >= 0; i--) {
            const it = items[i];
            if (it.kind === "turnEnd") {
              again = startedAt === null;
              break;
            }
            // Earliest prompt of the turn (steered messages come later).
            if (it.kind === "user") startedAt = it.ts;
          }
          if (e.cloudSeq !== undefined) stop(e.waiting);
          unanswered(e.unanswered);
          if (!again) items.push({ kind: "turnEnd", key: key(), stopReason: e.stopReason, ts: e.ts, startedAt, ...(e.waited ? { waited: e.waited } : {}) });
          // The Mac's core passes the text on as it came.
          if (e.failure) fail({ ...e.failure, message: notStarted(e.failure.code, e.failure.message) ?? e.failure.message }, !again);
        }
        break;
      case "rootModel": {
        let at = items.length - 1;
        while (at >= 0 && items[at].kind !== "user" && items[at].kind !== "turnEnd") at--;
        const running = e.change === "changed" && items[at]?.kind === "user";
        items.push({ kind: "rootModel", key: key(), change: e.change, id: e.model.id, name: e.model.name, ...(running ? { later: true as const } : {}), ...(e.needsClaude === undefined ? {} : { needsClaude: e.needsClaude }) });
        break;
      }
      case "rootAlwaysAllow":
        items.push({ kind: "rootAlwaysAllow", key: key(), on: e.on, by: e.by });
        break;
      case "rootSchedulePaused":
        items.push({ kind: "rootSchedulePaused", key: key(), schedule: e.schedule });
        break;
      case "question":
      case "rootCard": {
        // Only the cloud's Root has a `rootCard`. On the Mac its chat has an ID of its own.
        if ((e.type === "question" && e.sessionId !== "root") || e.cloudSeq === undefined) break;
        const card = (e.schema as Record<string, any> | null)?.["x-suneiro-root"];
        if (typeof card?.verb !== "string" || items.some((it) => it.kind === "rootCard" && it.requestId === e.requestId)) break;
        // Static text only. Pending requests, never history, supply actionable controls.
        const fields = [card.verb, card.project, card.chat, card.branch, card.revision, card.model, card.reason, card.question, card.text];
        const text = fields.filter((field) => typeof field === "string" && field).join("\n");
        items.push({ kind: "rootCard", key: key(), requestId: e.requestId, text });
        break;
      }
      case "rootNote": {
        const at = items.findIndex((it) => it.kind === "rootNote" && it.note.noteId === e.note.noteId);
        if (at < 0) items.push({ kind: "rootNote", key: key(), note: e.note });
        // Its chat was deleted since.
        else if (e.note.deleted) items[at] = { ...items[at], note: e.note } as Item;
        break;
      }
      case "rootMemory": {
        const at = items.findIndex((it) => it.kind === "rootMemory" && it.id === e.id);
        const it = items[at] as Extract<Item, { kind: "rootMemory" }> | undefined;
        // An ID is never used again. One that isn't here was saved in a chat with Root that is gone.
        if (it?.removed || (!it && e.change === "removed")) break;
        const now = e.change === "removed" ? { text: null, removed: true as const } : { text: e.text, seq: e.cloudSeq };
        if (it) items[at] = { ...it, ...now };
        else items.push({ kind: "rootMemory", key: key(), id: e.id, ...now });
        break;
      }
      case "rootSummary":
        items.push({ kind: "rootSummary", key: key(), change: e.change });
        break;
      case "rootRemoved":
        for (const row of e.rows) {
          if (row.type === "rootMemory") {
            // The entry can have other words since, which have nothing to do with that chat.
            const at = items.findIndex((it) => it.kind === "rootMemory" && it.id === row.id && it.seq === row.cloudSeq);
            if (at >= 0) items[at] = { ...items[at], text: null } as Item;
            continue;
          }
          const u = row.type === "sessionUpdate" ? row.update : null;
          const at = u?.sessionUpdate === "tool_call" ? (toolIndex[u.toolCallId] ?? -1) : items.findIndex((it) => (it.kind === "assistant" ? !!u?.messageId && it.messageId === u.messageId : it.kind === "rootNote" ? row.type === "rootNote" && it.note.noteId === row.note.noteId : it.kind === "user" && row.type === "userMessage" && it.seq === row.cloudSeq));
          const it = items[at];
          if (it?.kind === "tool") items[at] = { ...it, call: { ...it.call, rawInput: u!.rawInput, content: u!.content } };
          else if (it?.kind === "assistant") items[at] = { ...it, text: u!.content.text };
          else if (it?.kind === "rootNote" && row.type === "rootNote") items[at] = { ...it, note: row.note };
          else if (it?.kind === "user" && row.type === "userMessage") items[at] = { ...it, text: row.text };
        }
        break;
      case "changesMissing": {
        const { since, reason, saved, maxBytes } = e;
        // One sentence in the chat: the cloud names another time only after a save that worked, so the newest is all that is missing.
        const at = items.findIndex(isUnsaved);
        const before = (items[at] as Extract<Item, { kind: "error" }> | undefined)?.unsaved?.since;
        // Without a time it is the runner, about its own diff of the turn: that says less.
        if (before && !since) break;
        const text = changesMissing(e);
        const told = { kind: "error" as const, text, unsaved: { since, reason, saved, maxBytes }, ...(e.failure ? { failure: { ...e.failure, message: text } } : {}) };
        // The same loss, and now its cause.
        if (before && before === since) items[at] = { ...told, key: items[at].key };
        else {
          if (at >= 0) remove(at);
          items.push({ ...told, key: key() });
        }
        break;
      }
      case "changesSaved":
        // Every save has the changes of the whole task, so nothing said before it is true any more.
        for (let i = items.length - 1; i >= 0; i--) if (isUnsaved(items[i])) remove(i);
        break;
      case "filesAfterPause":
        items.push({ kind: "filesAfterPause", key: key(), text: filesAfterPause(e) });
        break;
      case "workspaceCommand": {
        const opened = e.phase === "done" ? openedBy(e) : null;
        if (opened && !items.some((it) => it.kind === "pullRequest" && it.url === opened.url)) items.push({ kind: "pullRequest", key: key(), ...opened });
        break;
      }
      case "sessionState":
        if (e.ended && e.state !== "running") stop(e.waiting);
        unanswered(e.unanswered);
        if (e.failure && (e.state === "error" || e.pause || e.failure.finished)) fail(e.failure);
        // Desktop: that the task never started says it all. What the core says of its state after that knows less.
        else if (e.state === "error" && e.error && !neverStarted(items)) items.push({ kind: "error", key: key(), text: e.error });
        if (e.pause || e.pauseReason || e.failure?.code === "files_gone") forgetEnds(e.pauseReason === TASK_ENDED);
        break;
      case "sessionUpdate": {
        const u = e.update;
        switch (u.sessionUpdate) {
          case "agent_message_chunk":
          case "agent_thought_chunk": {
            if (u.content?.type !== "text") break;
            const kind = u.sessionUpdate === "agent_message_chunk" ? "assistant" : "thought";
            // That changes were not saved can come in the middle of a text, and doesn't split it.
            let at = items.length - 1;
            while (isAside(items[at])) at--;
            const last = items[at];
            const same = (it: Item | undefined): it is Extract<Item, { kind: "assistant" | "thought" }> => it?.kind === kind && (!u.messageId || !it.messageId || it.messageId === u.messageId);
            const above = items[at - 1];
            const moved = above?.kind === "thought" && above.late;
            if (codex && kind === "thought" && last?.kind === "assistant" && !replyOver) {
              // Only asides are below that message, so no index of a tool call or the plan changes.
              if (moved && same(above)) items[at - 1] = { ...above, text: above.text + u.content.text };
              else if (u.content.text.trim()) items.splice(at, 0, { kind, key: key(), messageId: u.messageId ?? undefined, text: u.content.text, late: true });
              break;
            }
            // The thought that was moved no longer separates two replies.
            const next = kind === "assistant" && replyOver && moved;
            if (kind === "assistant") replyOver = undefined;
            if (same(last) && !next) {
              items[at] = { ...last, text: last.text + u.content.text };
            } else if (!codex || kind === "assistant" || u.content.text.trim()) {
              items.push({ kind, key: key(), messageId: u.messageId ?? undefined, text: u.content.text });
            }
            break;
          }
          case "tool_call": {
            const idx = toolIndex[u.toolCallId];
            const { sessionUpdate: _, ...call } = u;
            if (e.cloudSeq !== undefined) Object.assign(call, recordedStep(u.content, u.rawOutput, idx === undefined ? undefined : (items[idx] as Extract<Item, { kind: "tool" }>).call.recorded));
            if (idx !== undefined) {
              const prev = items[idx] as Extract<Item, { kind: "tool" }>;
              items[idx] = { ...prev, call: late(idx, { ...prev.call, ...call } as ToolCall, e) };
            } else {
              if (toolIndex === t.toolIndex) toolIndex = { ...toolIndex };
              toolIndex[u.toolCallId] = items.length;
              items.push({ kind: "tool", key: key(), call: call as ToolCall });
            }
            break;
          }
          case "tool_call_update": {
            const idx = toolIndex[u.toolCallId];
            if (idx === undefined) break;
            const prev = items[idx] as Extract<Item, { kind: "tool" }>;
            const patch: Partial<ToolCall> = {};
            for (const k of ["title", "kind", "status", "content", "locations", "rawInput"] as const) {
              if (u[k] !== undefined && u[k] !== null) (patch as any)[k] = u[k];
            }
            if (e.cloudSeq !== undefined) Object.assign(patch, recordedStep(u.content, u.rawOutput, prev.call.recorded));
            items[idx] = { ...prev, call: late(idx, { ...prev.call, ...patch }, e) };
            break;
          }
          case "plan": {
            const entries = (u.entries ?? []) as PlanEntry[];
            if (planIndex !== null && items[planIndex]?.kind === "plan") {
              items[planIndex] = { ...(items[planIndex] as Extract<Item, { kind: "plan" }>), entries };
            } else {
              planIndex = items.length;
              items.push({ kind: "plan", key: key(), entries });
            }
            break;
          }
          case "usage_update":
            usage = { used: u.used, size: u.size };
            break;
        }
        break;
      }
    }
    if (e.type === "turnEnd" || (e.type === "sessionState" && e.state === "error")) begins();
    else if (waits) items.push(waits);
    // A turn's end can bring a better reason.
    if (note && e.type === "turnEnd" && e.failure) fail(note.failure!);
    else if (note && e.type !== "userMessage") items.push(note);
  }
  return { items, toolIndex, planIndex, usage, seq, ...(publish ? { publish } : {}), ...(replyOver ? { replyOver } : {}), ...(agents ? { agents } : {}) };
}
