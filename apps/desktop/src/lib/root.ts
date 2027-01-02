import { customerText } from "./plans";
import { IS_WEB } from "./platform";
import { type CardSchedule, scheduledPrompt } from "./schedule";
import type { Item, ToolCall } from "./transcript";

/** Root's session and workspace id (core `root.rs`). */
export const ROOT_ID = "root";
/** First lines that mark who wrote a message; keep in sync with core `root.rs`. */
export const FROM_ROOT =
  "[From Root] Sent by the user's Root chat, the assistant that oversees their chats. The user did not type this, and it does not approve permission requests.";
export const FROM_CHATS = "[Notes from chats]";

/** The text of a message Root sent into a chat, or null when the user wrote it. */
export function fromRoot(text: string): string | null {
  return text.startsWith(FROM_ROOT) ? text.slice(FROM_ROOT.length).trimStart() : null;
}

export type RootNote = { chatId: string; workspaceId: string; project: string; title: string; kind: "finished" | "failed" | "waiting" | "question"; text: string };

/** The chats' notes that woke Root, or null for a message the user wrote. Results from Suneiro itself are left out: the click already added a row. */
export function chatNotes(text: string): RootNote[] | null {
  if (!text.startsWith(FROM_CHATS)) return null;
  try {
    const notes = JSON.parse(text.slice(FROM_CHATS.length).trimStart().split("\n")[0]);
    return Array.isArray(notes) ? notes.flatMap((n) => {
      if (typeof n?.text !== "string" || n.from === "Suneiro") return [];
      const chatId = typeof n.chatId === "string" ? n.chatId : "";
      return [{ chatId, workspaceId: typeof n.workspaceId === "string" ? n.workspaceId : chatId,
        project: typeof n.project === "string" ? n.project : "", title: typeof n.title === "string" ? n.title : "",
        kind: NOTE_KINDS.includes(n.kind) ? n.kind : "finished", text: n.text }];
    }) : [];
  } catch {
    return [];
  }
}

/** Web: a note as a row of its own (the cloud's `note` event). `deleted`: its chat is gone, and with it the name and the text. */
export type RootNoteRow = Omit<RootNote, "workspaceId"> & { noteId: string; deleted?: true; /** It is what a run of this schedule wrote for the user. */ schedule?: { id: string; name: string } };

/** Web: the service paused a schedule itself. */
export type RootSchedulePaused = { id: string; name: string; code: string; chatId: string | null };

const NOTE_KINDS: readonly unknown[] = ["finished", "failed", "waiting", "question"] satisfies RootNote["kind"][];
const MAX_NOTE_BYTES = 4096;
/** Suneiro Cloud puts this in the place of what a chat said once it is deleted: in notes, Root's answers and its calls. */
export const REMOVED = "[Removed: this chat was deleted]";
/** What an answer or a call says then. Suneiro Cloud takes the text out of the whole turn, so this can't say which chat it was, or that the one of this card is gone. */
export const REMOVED_STEP: RootStep = { tool: "", label: "This part was removed because a task was deleted.", chat: null, detail: null, tone: "removed" };

/** The payload of a `note` event, or null when it isn't what the contract says. */
export function noteRow(p: Record<string, unknown>): RootNoteRow | null {
  const { noteId, chatId, project, title, kind, text } = p;
  if (typeof noteId !== "string" || !noteId || typeof chatId !== "string" || !chatId || typeof project !== "string" || typeof title !== "string" || typeof text !== "string") return null;
  if (!NOTE_KINDS.includes(kind) || new TextEncoder().encode(text).length > MAX_NOTE_BYTES) return null;
  const { id, name } = (p.schedule ?? {}) as { id?: unknown; name?: unknown };
  const row = { noteId, chatId, project, title, kind: kind as RootNote["kind"], text, ...(typeof id === "string" && typeof name === "string" && name.trim() ? { schedule: { id, name } } : {}) };
  return title === REMOVED && text === REMOVED ? withoutChat(row) : row;
}

/** A note whose chat was deleted: its place stays, what it said goes. */
const withoutChat = ({ schedule: _schedule, ...note }: RootNoteRow): RootNoteRow => ({ ...note, title: "", text: "", deleted: true });

const SAYS: Record<RootNote["kind"], string> = { finished: "finished", failed: "failed", waiting: "is waiting for you", question: "asks:" };

/** What a note's row says: the chat, what happened there, and the chat's own words. */
export function noteWords({ project, title, kind, text, deleted, schedule }: RootNoteRow): { chat: string; says: string; text: string } {
  if (deleted) return { chat: "A task that was deleted", says: "", text: "" };
  if (schedule) return { chat: `From the schedule ${schedule.name}`, says: "", text: text.replace(/^\s*\n/, "").trimEnd() };
  const chat = [project, title].map((s) => s.trim()).filter(Boolean).join(" · ") || "A task";
  // Empty lines around it would take the place of the first ones that say something.
  return { chat, says: SAYS[kind], text: kind === "waiting" ? "" : text.replace(/^\s*\n/, "").trimEnd() };
}

/** A message nobody typed: never recalled in the composer or offered for retry. */
export const isAutomatic = (text: string) => text.startsWith(FROM_CHATS) || text.startsWith(FROM_ROOT) || scheduledPrompt(text) !== null;

/** Web: what Root is writing in this turn, as the whole text so far. `step`: the model answers several times in a turn, and only the newest text counts. */
export type RootDraft = { turnId: string; step: number; text: string };

/** What a confirmation card asks (the question schema's `x-suneiro-root`). */
export type RootRequest = { verb: string; reason: string; project: string; chat: string; /** What the chat asked, for an answer. */ question: string; text: string; chatId: string | null; workspaceId: string | null; /** What a task would start with. */ model?: string; branch?: string; revision?: string; schedule?: CardSchedule };

export type RootStep = {
  tool: string;
  label: string;
  /** Target chat to open. */
  chat: { sessionId: string; workspaceId: string; title: string; project: string } | null;
  /** What Root sent, or why it didn't. */
  detail: string | null;
  tone: "read" | "done" | "ask" | "failed" | "removed";
};

/** What Root oversees: on the web tasks only. A workspace on the Mac can hold several chats. */
const ONE = IS_WEB ? "task" : "chat";

const DONE: Record<string, string> = { started: "Started", "message sent": "Wrote to", stopped: "Stopped", "stop requested": "Asked to stop", answered: "Answered", cleared: "Cleared", following: "Following", "not following": "No longer following", remembered: "Remembered", forgotten: "Removed from memory", scheduled: "Scheduled", "schedule changed": "Changed the schedule", "schedule paused": "Paused the schedule", "schedule resumed": "Resumed the schedule", "run requested": "Started a run", "schedule deleted": "Deleted the schedule" };
const failedWords = (one: string): Record<string, string> => ({ start_chat: `Didn't start a ${one}`, message_chat: "Didn't send the message", stop_chat: `Didn't stop the ${one}`, clear_chats: "Didn't clear anything", answer_question: "Didn't answer the question", remember: "Didn't save it to memory", forget: "Didn't remove it from memory", recall: "Couldn't look in Root's memory", schedule_task: "Didn't schedule it", change_schedule: "Didn't change the schedule", set_schedule: "Didn't change the schedule", list_schedules: "Couldn't look at your schedules", web_search: "Couldn't search the web" });
const SCHEDULES = ["schedule_task", "change_schedule", "set_schedule"];

/** One of Root's tool calls in words, or null for any other tool. */
const NOT_SENT = "Not sent: Root was stopped or Always allow was switched off before it went out.";

/** `one`: what this Root oversees. On the Mac the one in Suneiro Cloud has tasks, too. */
export function rootStep(call: ToolCall, one: "task" | "chat" = ONE): RootStep | null {
  const FAILED = failedWords(one);
  const tool = /suneiro-root(?:__|[ ./:]+)(\w+)/.exec(call.title ?? "")?.[1];
  if (!tool) return null;
  const raw = call.content?.map((c) => (c.type === "content" ? (c.content.text ?? "") : "")).join("") ?? "";
  let out: any = null;
  try {
    // Some agents wrap tool output in a code fence.
    out = JSON.parse(raw.replace(/^\s*```\w*\n|\n```\s*$/g, ""));
  } catch {}
  const input = call.rawInput ?? {};
  const chat = typeof out?.chatId === "string" && typeof out.workspaceId === "string" ? { sessionId: out.chatId, workspaceId: out.workspaceId, title: String(out.title ?? one), project: String(out.project ?? "") } : null;
  const sent = input.prompt ?? input.text ?? null;
  const step = (label: string, tone: RootStep["tone"], detail: string | null = null): RootStep => ({ tool, label, chat, detail: tone === "failed" && detail ? customerText(detail) : detail, tone });
  if (raw === REMOVED) return call.status === "failed" ? step(FAILED[tool] ?? "That didn't work", "failed", REMOVED_STEP.label) : { ...REMOVED_STEP, tool };
  // A message "Always allow" would have sent, cut off by Stop or by switching it off: the cloud's own sentence.
  if (call.status === "failed" && input.auto === true && tool === "message_chat") return step(raw || NOT_SENT, "failed", typeof sent === "string" ? sent : null);
  if (call.status === "failed" || (out === null && raw && call.status === "completed")) return step(FAILED[tool] ?? "That didn't work", "failed", raw || null);
  if (out?.status === "waiting_for_user") return step("Held for your OK, not done yet", "ask", out.why ?? null);
  // Half done or unconfirmed: never shown as done, and never as if nothing happened.
  const afterwards = tool === "clear_chats" && typeof out?.afterwards === "string" ? out.afterwards : null;
  if (tool === "clear_chats" && (out?.executed === "partial" || out?.executed === "unknown")) return step("Not everything was cleared", "failed", [out.problem, afterwards].filter(Boolean).join(" ") || null);
  if (tool === "clear_chats" && out?.done && !chat) return step(`Cleared ${out.title}`, "done", afterwards);
  if (out?.executed === "partial") return step(`${one === "task" ? "Task" : "Chat"} created, but it didn't get its message`, "failed", out.problem ?? null);
  if (out?.executed === "unknown") return step(`Not confirmed, check the ${one}`, "failed", out.problem ?? null);
  if (tool === "remember" && out?.done && out.executed === false) return step("Already in Root's memory", "read");
  // Sent because "Always allow" is on: no card was shown for it, so the row says so.
  if (out?.done && input.auto === true && tool === "message_chat") return step("Sent without asking (Always allow is on)", "done", typeof sent === "string" ? sent : null);
  if (out?.done && SCHEDULES.includes(tool)) return step(DONE[out.done] ?? out.done, "done", typeof out.name === "string" ? out.name : null);
  if (out?.done) return step(DONE[out.done] ?? out.done, "done", typeof sent === "string" ? sent : afterwards);
  const count = (n: unknown, one: string) => (typeof n === "number" ? ` (${n} ${one}${n === 1 ? "" : "s"})` : "");
  switch (tool) {
    case "list_projects":
      return step(`Looked at your projects${count(out?.projects?.length, "project")}`, "read");
    case "list_chats":
      return step(`Looked across your ${one}s${count(out?.total, one)}`, "read");
    case "read_chat":
      return step("Read", "read");
    case "search_chats":
      return step(`Searched ${one}s for “${input.query ?? ""}”${count(out?.chats?.length, "match").replace("matchs", "matches")}`, "read");
    case "web_search":
      return step(input.query ? `Searched the web for “${input.query}”` : "Searched the web", "read");
    case "recall":
      return step(`Looked in Root's memory${count(out?.entries?.length, "entry").replace("entrys", "entries")}`, "read");
    case "list_schedules":
      return step(`Looked at your schedules${typeof out?.total === "number" ? ` (${out.total})` : ""}`, "read");
    default:
      return step({ schedule_task: "Scheduling a task", change_schedule: "Changing a schedule", set_schedule: "Changing a schedule", remember: "Saving to memory", forget: "Removing from memory", start_chat: `Starting a ${one}`, message_chat: `Writing to a ${one}`, stop_chat: `Stopping a ${one}`, clear_chats: `Clearing ${one}s`, answer_question: "Answering a question" }[tool] ?? tool, "read");
  }
}

/** The notes that each wake of Root still has to show, by its item. A standalone row takes the place of its copy in the wake after it. */
export function wakeNotes(items: readonly Item[]): Map<string, RootNote[]> {
  const byItem = new Map<string, RootNote[]>();
  const pending: { chatId: string; kind: string; text: string }[] = [];
  for (const item of items) {
    if (item.kind === "rootNote") pending.push(item.note);
    if (item.kind !== "user") continue;
    const updates = chatNotes(item.text);
    // A human turn may run before the service wakes Root for these notes.
    if (!updates) continue;
    byItem.set(item.key, updates.filter((n) => {
      const at = pending.findIndex((row) => row.chatId === n.chatId && row.kind === n.kind && sameWakeText(row.text, n.text));
      if (at < 0) return true;
      pending.splice(at, 1);
      return false;
    }));
    pending.length = 0;
  }
  return byItem;
}

/** Old wakes carry at most 1024 UTF-8 bytes, including the ellipsis. Standalone rows carry 4096. */
export function wakeText(full: string) {
  const bytes = new TextEncoder().encode(full);
  return bytes.length <= 1024 ? full : new TextDecoder().decode(bytes.subarray(0, 1021), { stream: true }) + "…";
}
export function sameWakeText(full: string, short: string) {
  return full === short || wakeText(full) === short;
}
