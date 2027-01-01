import { chatNotes, sameWakeText } from "../root";

// The public Root transcript, not the model's copy of its tool results.
// This projection must be idempotent: a row may cross more than one purge.
type Fields = Record<string, unknown>;
const object = (value: unknown): Fields => value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
const strings = (from: Fields, keys: string[]) => Object.fromEntries(keys.flatMap((key) => typeof from[key] === "string" ? [[key, from[key]]] : []));
const removed = "[Removed: this chat was deleted]";
const notes = "[Notes from chats]";

// Automatic prompts also contain internal action receipts. Only shared notes are shown.
export function noteMessage(text: string, paired: readonly number[] = []): string {
  if (!text.startsWith(notes)) return text;
  let items: unknown;
  try { items = JSON.parse(text.slice(notes.length).trimStart().split("\n")[0]); } catch { items = []; }
  const rows = Array.isArray(items) ? items.map(object).filter((row) => typeof row.chatId === "string" && typeof row.text === "string" && row.from !== "Suneiro").map((row, i) => {
    const visible = strings(row, ["chatId", "workspaceId", "project", "title", "kind", "text"]);
    if (row.kind === "waiting" && paired.includes(i)) visible.text = "";
    return visible;
  }) : [];
  return notes + "\n" + JSON.stringify(rows);
}

/** Compute before scrubbing standalone rows. A real prompt ends each pairing window. */
export function pairedWaiting(rows: readonly { type: string; seq: number; payload: Fields }[]) {
  const pending: { id: string; text: string }[] = [];
  const pairs = new Map<number, number[]>();
  for (const { type, seq, payload } of rows) {
    const { chatId, kind, text } = payload;
    if (type === "note" && kind === "waiting" && typeof chatId === "string" && typeof text === "string" && text) pending.push({id: chatId, text});
    if (type !== "user_message") continue;
    const indices: number[] = [];
    if (pending.length && typeof text === "string" && !payload.origin) chatNotes(text)?.forEach((n, i) => {
      if (n.kind !== "waiting") return;
      const at = pending.findIndex((p) => p.id === n.chatId && sameWakeText(p.text, n.text));
      if (at >= 0) { pending.splice(at, 1); indices.push(i); }
    });
    if (indices.length) pairs.set(seq, indices);
    pending.length = 0;
  }
  return pairs;
}

function toolDisplay(update: Fields): Fields {
  const tool = String(update.title).split("__").at(-1);
  const input = object(update.rawInput);
  const rawInput: Fields = {};
  const first = Array.isArray(update.content) ? object(update.content[0]) : {};
  const raw = object(first.content).text;
  const text = typeof raw === "string" ? raw : "";
  let output: Fields = {};
  if (update.status !== "failed" && text !== removed) {
    try { output = object(JSON.parse(text)); } catch { /* No unstructured result is a task snapshot. */ }
  }
  const visible: Fields = strings(output, ["chatId", "workspaceId", "project", "title", "done", "status", "executed", "why", "problem", "afterwards", "name"]);
  if (output.executed === false) visible.executed = false;
  if (typeof output.total === "number") visible.total = output.total;
  for (const key of ["entries", "projects", "chats"]) {
    const list = output[key];
    const length = Array.isArray(list) ? list.length : object(list).length;
    if (typeof length === "number") visible[key] = { length };
  }
  if ((tool === "search_chats" || tool === "web_search") && typeof input.query === "string") rawInput.query = input.query;
  if (tool === "message_chat" && input.auto === true) rawInput.auto = true;
  if ((output.done || rawInput.auto) && ["message_chat", "start_chat", "answer_question"].includes(tool ?? "")) {
    const sent = input.prompt ?? input.text;
    if (typeof sent === "string") rawInput.text = sent;
  }
  const shown = text === removed || update.status === "failed" ? text : JSON.stringify(visible);
  return { ...strings(update, ["sessionUpdate", "toolCallId", "title", "status", "kind"]), rawInput, content: [{ type: "content", content: { type: "text", text: shown } }] };
}

export function displayPayload(type: string, payload: Fields, paired?: number[]): Fields {
  if (type === "user_message" && typeof payload.text === "string" && payload.text.startsWith(notes)) return payload.origin === "task_notes" ? { text: notes + "\n[]", origin: "task_notes" } : { text: noteMessage(payload.text, paired) };
  if (type === "memory_saved") return { id: payload.id, text: removed };
  if (type === "note" && payload.kind === "waiting" && payload.text !== removed) return {...payload, text: ""};
  if (type !== "acp") return payload;
  const update = object(payload.update);
  if (update.sessionUpdate === "tool_call") return {update: toolDisplay(update)};
  return payload;
}
