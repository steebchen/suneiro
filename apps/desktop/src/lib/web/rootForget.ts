import type { RemoteEvent } from "../phantomEvents";
import { FROM_CHATS, REMOVED } from "../root";
import { displayPayload } from "./rootDisplay";

/**
 * Identify rows that may hold private tool results, including delayed and multi-source turns.
 * Their presentation survives. The older removal form is only for replay compatibility.
 */
export type Scope = { chats: ReadonlySet<string>; cards: Set<string>; turns: Set<string> };

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);
const PROJECT = /^[\w.:-]{1,128}$/;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function names({ chats, cards }: Scope, row: unknown): boolean {
  const text = JSON.stringify(row);
  return [...chats, ...cards].some((id) => text.includes(id));
}

const isAnswer = (row: RemoteEvent) => row.payload.update?.sessionUpdate === "agent_message_chunk";
const written = (update: any): string => list(update?.content).map((c: any) => c?.content?.text ?? "").join("");

/** The cards and turns that are about these chats. `before`: those already found; their rows don't say so any more. */
export function scopeOf(chats: ReadonlySet<string>, rows: readonly RemoteEvent[], before?: Scope): Scope {
  const scope: Scope = { chats, cards: new Set(before?.cards), turns: new Set(before?.turns) };
  if (!chats.size) return scope;
  const cards = rows.flatMap((row) => {
    const id = row.type === "question" ? row.payload.request?.id : row.payload.update?.toolCallId;
    return isUuid(id) && names(scope, row) ? [id] : [];
  });
  for (const id of cards) scope.cards.add(id);
  for (const row of rows) {
    // A list names nearly every chat: only the list itself goes. So does an answer from memory (`chats`), but not the row of a memory tool: the answer repeats what that shows.
    if (!row.turnId || row.payload.update?.title === "mcp__suneiro-root__list_chats") continue;
    const { chats: _, ...payload } = row.payload;
    if (names(scope, isAnswer(row) ? { ...row, payload } : row)) scope.turns.add(row.turnId);
  }
  return scope;
}

export const isAbout = (scope: Scope, row: RemoteEvent) => (!!row.turnId && scope.turns.has(row.turnId)) || names(scope, row);

/** Whether the row loses its text. A card for another chat that still waits (`isOpen`) keeps it: the user must see all of what they allow. */
export const losesText = (scope: Scope, row: RemoteEvent, isOpen: (card: string) => boolean) =>
  isAbout(scope, row) && !(row.type === "question" && !scope.cards.has(row.payload.request?.id) && isOpen(row.payload.request?.id));

/** The row as the server leaves it: its place, its IDs, and what the user typed. */
export function legacyWithoutText(row: RemoteEvent): RemoteEvent {
  const { payload } = row;
  const { update } = payload;
  if (row.type === "user_message") return String(payload.text ?? "").startsWith(FROM_CHATS) ? { ...row, payload: { text: `${FROM_CHATS}\n[]` } } : row;
  if (row.type === "note") return { ...row, payload: { ...payload, title: REMOVED, text: REMOVED } };
  if (row.type === "memory_saved") return { ...row, payload: { id: payload.id, text: REMOVED } };
  if (row.type === "question") {
    const { id, kind, version, deadline } = payload.request ?? {};
    return { ...row, payload: { request: { id, kind, version, message: REMOVED, schema: {}, acpRequest: null, deadline } } };
  }
  if (row.type !== "acp" || !update) return row;
  const text = { type: "text", text: REMOVED };
  if (update.sessionUpdate !== "tool_call") return { ...row, payload: { update: { ...update, content: text } } };
  const { projectId, chatId, chatIds } = update.rawInput ?? {};
  const rawInput = { ...(PROJECT.test(projectId ?? "") ? { projectId } : {}), ...(isUuid(chatId) ? { chatId } : {}), ...(Array.isArray(chatIds) ? { chatIds: chatIds.filter(isUuid) } : {}) };
  return { ...row, payload: { update: { ...update, rawInput, content: [{ type: "content", content: text }] } } };
}

/**
 * The chats whose text these rows still have. `chats` is the server's own word, and can have a card that has started nothing yet. What else
 * names one doesn't count in a failed call, where the ID can be the model's invention, nor inside a chat's own words, where the quotes are escaped.
 */
export function chatsIn(rows: readonly RemoteEvent[]): Set<string> {
  const ids = new Set<unknown>();
  for (const { type, payload } of rows) {
    const { update } = payload;
    const call = update?.sessionUpdate === "tool_call";
    const text = type === "note" ? payload.title : type === "user_message" || type === "memory_saved" ? payload.text : call ? written(update) : update?.content?.text;
    if (typeof text !== "string" || text === REMOVED || (type === "user_message" && !text.startsWith(FROM_CHATS))) continue;
    for (const id of list(payload.chats)) ids.add(id);
    if (call && update.status !== "completed") continue;
    if (call || type === "user_message") for (const [, id] of text.matchAll(/(?<!\\)"chatId":"([^"\\]+)"/g)) ids.add(id);
    for (const id of [payload.chatId, ...(call ? [update.rawInput?.chatId, ...list(update.rawInput?.chatIds)] : [])]) ids.add(id);
  }
  for (const { type, payload } of rows) if (type === "question") ids.delete(payload.request?.id);
  return new Set([...ids].filter(isUuid));
}

/** Keep what Root showed, never the source task's hidden tool data. */
export function displayEvent(row: RemoteEvent, paired?: number[]): RemoteEvent {
  const payload = displayPayload(row.type, row.payload, paired);
  return payload === row.payload ? row : { ...row, payload };
}
