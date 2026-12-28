import type { ToolCall } from "./transcript";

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
    return Array.isArray(notes) ? notes.filter((n) => typeof n?.chatId === "string" && typeof n.text === "string") : [];
  } catch {
    return [];
  }
}

/** Web: a note as a row of its own (the cloud's `note` event). `deleted`: its chat is gone, and with it the name and the text. */
export type RootNoteRow = Omit<RootNote, "workspaceId"> & { noteId: string; deleted?: true };

const NOTE_KINDS: readonly unknown[] = ["finished", "failed", "waiting", "question"] satisfies RootNote["kind"][];
const MAX_NOTE_BYTES = 4096;
/** Suneiro Cloud puts this in the place of what a chat said once it is deleted: in notes, Root's answers and its calls. */
export const REMOVED = "[Removed: this chat was deleted]";
/** What an answer or a call says then. Suneiro Cloud takes the text out of the whole turn, so this can't say which chat it was, or that the one of this card is gone. */
export const REMOVED_STEP: RootStep = { tool: "", label: "This part was removed because a chat was deleted.", chat: null, detail: null, tone: "removed" };

/** The payload of a `note` event, or null when it isn't what the contract says. */
export function noteRow(p: Record<string, unknown>): RootNoteRow | null {
  const { noteId, chatId, project, title, kind, text } = p;
  if (typeof noteId !== "string" || !noteId || typeof chatId !== "string" || !chatId || typeof project !== "string" || typeof title !== "string" || typeof text !== "string") return null;
  if (!NOTE_KINDS.includes(kind) || new TextEncoder().encode(text).length > MAX_NOTE_BYTES) return null;
  const row = { noteId, chatId, project, title, kind: kind as RootNote["kind"], text };
  return title === REMOVED && text === REMOVED ? withoutChat(row) : row;
}

/** A note whose chat was deleted: its place stays, what it said goes. */
const withoutChat = (note: RootNoteRow): RootNoteRow => ({ ...note, title: "", text: "", deleted: true });

const SAYS: Record<RootNote["kind"], string> = { finished: "finished", failed: "failed", waiting: "is waiting for you", question: "asks:" };

/** What a note's row says: the chat, what happened there, and the chat's own words. */
export function noteWords({ project, title, kind, text, deleted }: RootNoteRow): { chat: string; says: string; text: string } {
  if (deleted) return { chat: "A chat that was deleted", says: "", text: "" };
  const chat = [project, title].map((s) => s.trim()).filter(Boolean).join(" · ") || "A chat";
  // Empty lines around it would take the place of the first ones that say something.
  return { chat, says: SAYS[kind], text: kind === "waiting" ? "" : text.replace(/^\s*\n/, "").trimEnd() };
}

/** A message nobody typed: never recalled in the composer or offered for retry. */
export const isAutomatic = (text: string) => text.startsWith(FROM_CHATS) || text.startsWith(FROM_ROOT);

/** Web: what Root is writing in this turn, as the whole text so far. `step`: the model answers several times in a turn, and only the newest text counts. */
export type RootDraft = { turnId: string; step: number; text: string };

/** What a confirmation card asks (the question schema's `x-suneiro-root`). */
export type RootRequest = { verb: string; reason: string; project: string; chat: string; /** What the chat asked, for an answer. */ question: string; text: string; chatId: string | null; workspaceId: string | null; /** What a task would start with. */ model?: string; branch?: string; revision?: string };

export type RootStep = {
  tool: string;
  label: string;
  /** Target chat to open. */
  chat: { sessionId: string; workspaceId: string; title: string; project: string } | null;
  /** What Root sent, or why it didn't. */
  detail: string | null;
  tone: "read" | "done" | "ask" | "failed" | "removed";
};

const DONE: Record<string, string> = { started: "Started", "message sent": "Wrote to", stopped: "Stopped", "stop requested": "Asked to stop", answered: "Answered", cleared: "Cleared", following: "Following", "not following": "No longer following", remembered: "Remembered", forgotten: "Removed from memory" };
const FAILED: Record<string, string> = { start_chat: "Didn't start a chat", message_chat: "Didn't send the message", stop_chat: "Didn't stop the chat", clear_chats: "Didn't clear anything", answer_question: "Didn't answer the question", remember: "Didn't save it to memory", forget: "Didn't remove it from memory", recall: "Couldn't look in Root's memory" };

/** One of Root's tool calls in words, or null for any other tool. */
const NOT_SENT = "Not sent: Root was stopped or Always allow was switched off before it went out.";

export function rootStep(call: ToolCall): RootStep | null {
  const tool = /suneiro-root(?:__|[ ./:]+)(\w+)/.exec(call.title ?? "")?.[1];
  if (!tool) return null;
  const raw = call.content?.map((c) => (c.type === "content" ? (c.content.text ?? "") : "")).join("") ?? "";
  let out: any = null;
  try {
    // Some agents wrap tool output in a code fence.
    out = JSON.parse(raw.replace(/^\s*```\w*\n|\n```\s*$/g, ""));
  } catch {}
  const input = call.rawInput ?? {};
  const chat = typeof out?.chatId === "string" && typeof out.workspaceId === "string" ? { sessionId: out.chatId, workspaceId: out.workspaceId, title: String(out.title ?? "chat"), project: String(out.project ?? "") } : null;
  const sent = input.prompt ?? input.text ?? null;
  const step = (label: string, tone: RootStep["tone"], detail: string | null = null): RootStep => ({ tool, label, chat, detail, tone });
  if (raw === REMOVED) return call.status === "failed" ? step(FAILED[tool] ?? "That didn't work", "failed", REMOVED_STEP.label) : { ...REMOVED_STEP, tool };
  // A message "Always allow" would have sent, cut off by Stop or by switching it off: the cloud's own sentence.
  if (call.status === "failed" && input.auto === true && tool === "message_chat") return step(raw || NOT_SENT, "failed", typeof sent === "string" ? sent : null);
  if (call.status === "failed" || (out === null && raw && call.status === "completed")) return step(FAILED[tool] ?? "That didn't work", "failed", raw || null);
  if (out?.status === "waiting_for_user") return step("Held for your OK, not done yet", "ask", out.why ?? null);
  // Half done or unconfirmed: never shown as done, and never as if nothing happened.
  const afterwards = tool === "clear_chats" && typeof out?.afterwards === "string" ? out.afterwards : null;
  if (tool === "clear_chats" && (out?.executed === "partial" || out?.executed === "unknown")) return step("Not everything was cleared", "failed", [out.problem, afterwards].filter(Boolean).join(" ") || null);
  if (tool === "clear_chats" && out?.done && !chat) return step(`Cleared ${out.title}`, "done", afterwards);
  if (out?.executed === "partial") return step("Chat created, but it didn't get its message", "failed", out.problem ?? null);
  if (out?.executed === "unknown") return step("Not confirmed, check the chat", "failed", out.problem ?? null);
  if (tool === "remember" && out?.done && out.executed === false) return step("Already in Root's memory", "read");
  // Sent because "Always allow" is on: no card was shown for it, so the row says so.
  if (out?.done && input.auto === true && tool === "message_chat") return step("Sent without asking (Always allow is on)", "done", typeof sent === "string" ? sent : null);
  if (out?.done) return step(DONE[out.done] ?? out.done, "done", typeof sent === "string" ? sent : afterwards);
  const count = (n: unknown, one: string) => (typeof n === "number" ? ` (${n} ${one}${n === 1 ? "" : "s"})` : "");
  switch (tool) {
    case "list_projects":
      return step(`Looked at your projects${count(out?.projects?.length, "project")}`, "read");
    case "list_chats":
      return step(`Looked across your chats${count(out?.total, "chat")}`, "read");
    case "read_chat":
      return step("Read", "read");
    case "search_chats":
      return step(`Searched chats for “${input.query ?? ""}”${count(out?.chats?.length, "match").replace("matchs", "matches")}`, "read");
    case "recall":
      return step(`Looked in Root's memory${count(out?.entries?.length, "entry").replace("entrys", "entries")}`, "read");
    default:
      return step({ remember: "Saving to memory", forget: "Removing from memory", start_chat: "Starting a chat", message_chat: "Writing to a chat", stop_chat: "Stopping a chat", clear_chats: "Clearing chats", answer_question: "Answering a question" }[tool] ?? tool, "read");
  }
}
