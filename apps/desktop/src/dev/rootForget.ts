import { displayPayload } from "../lib/web/rootDisplay";

/**
 * The server's copy of what a deleted chat takes out of Root's rows (steebchen/phantom, apps/api/src/root/forget.ts), without
 * its files. It must stay as it is there: the app's own rule (lib/web/rootForget.ts) is checked against it.
 */


type Event = { seq: number; type: string; turnId: string | null; payload: Record<string, any> };
type RowScope = { chats: Record<string, number>; cards: Record<string, number>; turns: Record<string, number>; keep: string[] };
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);

/** `purgeChat`: keep Root's history, not private tool results. `cards`: those that acted on it; `keep`: those that still wait. */
export function purgeRows<E extends Event>(rows: E[], taskId: string, cards: string[], keep: string[]): E[] {
  const last = rows.at(-1)?.seq ?? 0;
  const scope: RowScope = { chats: { [taskId]: last }, cards: Object.fromEntries(cards.map((id) => [id, last])), turns: {}, keep };
  for (const row of rows) findCard(scope, row);
  for (const row of rows) findTurn(scope, row);
  return rows.map((row) => (covers(scope, row) ? redactRootEvent(row) : row));
}

const reaches = (bounds: Record<string, number>, id: string, seq: number) => Object.hasOwn(bounds, id) && seq <= bounds[id];
const extend = (bounds: Record<string, number>, id: string, seq: number) => {
  bounds[id] = Math.max(Object.hasOwn(bounds, id) ? bounds[id] : 0, seq);
};
function named(bounds: Record<string, number>, row: Event): number {
  const ids = Object.keys(bounds).filter((id) => reaches(bounds, id, row.seq));
  if (!ids.length) return 0;
  const text = JSON.stringify(row);
  return Math.max(0, ...ids.filter((id) => text.includes(id)).map((id) => bounds[id]));
}
const about = ({ chats, cards }: RowScope, row: Event) => Math.max(named(chats, row), named(cards, row));
function findCard(scope: RowScope, row: Event): boolean {
  const through = named(scope.chats, row);
  const card = through ? cardOf(row) : undefined;
  if (!card || reaches(scope.cards, card, through)) return false;
  extend(scope.cards, card, through);
  return true;
}
function findTurn(scope: RowScope, row: Event): boolean {
  const through = about(scope, row);
  // A list names nearly every chat; it alone does not make a turn about this one. Nor does an answer from memory (`chats`), which goes alone.
  // In the row of a memory tool they are those of the entry it shows, so its turn goes: the answer repeats it.
  if (through && row.turnId && !isList(row)) {
    const { chats, ...payload } = row.payload;
    const itself = chats && isAnswer(row) ? about(scope, { ...row, payload }) : through;
    if (itself) extend(scope.turns, row.turnId, itself);
  }
  return through > 0;
}
function covers(scope: RowScope, row: Event): boolean {
  if (!(row.turnId && reaches(scope.turns, row.turnId, row.seq)) && !about(scope, row)) return false;
  // A card for another chat still waits for the user, who must see all of it.
  return !(row.type === "question" && scope.keep.includes(row.payload.request?.id ?? ""));
}
const updateOf = (row: Event) => row.payload.update as Record<string, any> | undefined;
const isAnswer = (row: Event) => updateOf(row)?.sessionUpdate === "agent_message_chunk";
const isList = (row: Event) => updateOf(row)?.title === "mcp__suneiro-root__list_chats";
function cardOf(row: Event): string | undefined {
  const id = row.type === "question" ? row.payload.request?.id : updateOf(row)?.toolCallId;
  return isUuid(id) ? id : undefined;
}

function redactRootEvent<E extends Event>(event: E): E {
    return { ...event, payload: displayPayload(event.type, event.payload) };
}
