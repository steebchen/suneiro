import type { RemoteEvent } from "../phantomEvents";
import { FROM_CHATS, REMOVED } from "../root";

/**
 * What a deleted chat takes out of Root's rows. The rule is the server's (steebchen/phantom, `apps/api/src/root/forget.ts`; its copy for
 * the tests is dev/rootForget.ts) and needs nothing but the rows: each one with text of a chat names that chat. The server applies it once
 * the chat is erased, seconds or minutes after the deletion, and no event says so. The app applies it as soon as it knows of the deletion.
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

/** The cards and turns that are about these chats. */
export function scopeOf(chats: ReadonlySet<string>, rows: readonly RemoteEvent[]): Scope {
  const scope: Scope = { chats, cards: new Set(), turns: new Set() };
  if (!chats.size) return scope;
  const cards = rows.flatMap((row) => {
    const id = row.type === "question" ? row.payload.request?.id : row.payload.update?.toolCallId;
    return isUuid(id) && names(scope, row) ? [id] : [];
  });
  for (const id of cards) scope.cards.add(id);
  for (const row of rows) {
    // A list names nearly every chat: only the list itself goes. An answer from memory (`chats`) goes alone, too.
    if (!row.turnId || row.payload.update?.title === "mcp__suneiro-root__list_chats") continue;
    const { chats: _, ...payload } = row.payload;
    if (names(scope, { ...row, payload })) scope.turns.add(row.turnId);
  }
  return scope;
}

export const isAbout = (scope: Scope, row: RemoteEvent) => (!!row.turnId && scope.turns.has(row.turnId)) || names(scope, row);

/** Whether the row loses its text. A card for another chat that still waits (`isOpen`) keeps it: the user must see all of what they allow. */
export const losesText = (scope: Scope, row: RemoteEvent, isOpen: (card: string) => boolean) =>
  isAbout(scope, row) && !(row.type === "question" && !scope.cards.has(row.payload.request?.id) && isOpen(row.payload.request?.id));

/** The row as the server leaves it: its place, its IDs, and what the user typed. */
export function withoutText(row: RemoteEvent): RemoteEvent {
  const { payload } = row;
  const { update } = payload;
  if (row.type === "user_message") return String(payload.text ?? "").startsWith(FROM_CHATS) ? { ...row, payload: { text: `${FROM_CHATS}\n[]` } } : row;
  if (row.type === "note") return { ...row, payload: { ...payload, title: REMOVED, text: REMOVED } };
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

/** The chats whose text these rows still have. Not from a failed call, where the ID can be the model's invention, and not from inside a chat's own words, where the quotes are escaped. */
export function chatsIn(rows: readonly RemoteEvent[]): Set<string> {
  const ids = new Set<string>();
  for (const { type, payload } of rows) {
    const { update } = payload;
    const call = update?.sessionUpdate === "tool_call";
    const text = type === "note" ? payload.title : type === "user_message" ? payload.text : call ? list(update.content).map((c: any) => c?.content?.text ?? "").join("") : update?.content?.text;
    if (typeof text !== "string" || text === REMOVED || (call ? update.status !== "completed" : type === "user_message" && !text.startsWith(FROM_CHATS))) continue;
    const written = call || type === "user_message" ? [...text.matchAll(/(?<!\\)"chatId":"([^"\\]+)"/g)].map((m) => m[1]) : [];
    for (const id of [payload.chatId, ...list(payload.chats), ...(call ? [update.rawInput?.chatId, ...list(update.rawInput?.chatIds)] : []), ...written]) if (isUuid(id)) ids.add(id);
  }
  return ids;
}
