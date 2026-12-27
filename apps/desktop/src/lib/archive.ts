/**
 * The archive of Suneiro Cloud. An archived chat is hidden and can be restored; where the service says so, it is
 * deleted for good some days later (`limits.archiveDeleteAfterDays`, and `archive.deleteAt` of the chat). Both are
 * the service's: nothing here works a date out, and without one no sentence says anything about a deletion.
 * Every sentence about it is in this file, so that all places say the same.
 */

/** `undefined`: the service wasn't asked yet. `null`: it deletes no archived chat, or is too old to know about it. */
export type ArchiveDays = number | null | undefined;

export function archiveDays(capabilities: unknown): number | null {
  const days = (capabilities as { limits?: { archiveDeleteAfterDays?: unknown } } | null | undefined)?.limits?.archiveDeleteAfterDays;
  return typeof days === "number" && Number.isInteger(days) && days > 0 ? days : null;
}

/** When the chat was archived and when it will be deleted, in milliseconds. */
export type Archived = { archivedAt: number | null; deleteAt: number | null };

/** What the service says about an archived task, or `undefined` from one that is too old to say it. */
export function readArchive(task: unknown): Archived | undefined {
  const { status, archive } = (task ?? {}) as { status?: unknown; archive?: { archivedAt?: unknown; deleteAt?: unknown } | null };
  if (status !== "archived" || !archive || typeof archive !== "object") return undefined;
  const at = (value: unknown) => (typeof value === "string" && !Number.isNaN(Date.parse(value)) ? Date.parse(value) : null);
  return { archivedAt: at(archive.archivedAt), deleteAt: at(archive.deleteAt) };
}

/** The date to show, or null for no word about a deletion. */
export const shownDeletion = (workspace: { status: string; deleteAt?: number | null } | undefined, days: ArchiveDays): number | null =>
  workspace?.status === "archived" && days !== null ? (workspace.deleteAt ?? null) : null;

const MINUTE = 60_000;
const DAY = 86_400_000;
export const SOON_DAYS = 7;

/** The next full minute, so that no date or time is ever before the real one. */
const upTo = (at: number) => Math.ceil(at / MINUTE) * MINUTE;
/** In the user's own time zone. The year only when it is another one. */
export function deletionDay(at: number, now = Date.now()): string {
  const date = new Date(upTo(at));
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "long", ...(date.getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" }) });
}
const clockTime = (at: number) => new Date(upTo(at)).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
/** How many midnights are between the two, in the user's own time zone: a day with 23 or 25 hours counts as one. */
function midnights(from: number, to: number) {
  const day = (at: number) => ((d) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()))(new Date(at));
  return (day(to) - day(from)) / DAY;
}

/** Whether it goes within the next days. One whose date has passed goes first. */
export const goesSoon = (at: number, now = Date.now()) => at <= now + SOON_DAYS * DAY;

/** "on 26 January", and near the end "in 3 days, on 26 January". */
function when(at: number, now: number): string {
  if (!goesSoon(at, now)) return `on ${deletionDay(at, now)}`;
  const days = midnights(now, upTo(at));
  return days < 1 ? `today after ${clockTime(at)}` : days === 1 ? `tomorrow, ${deletionDay(at, now)}` : `in ${days} days, on ${deletionDay(at, now)}`;
}

/** For a chat in the archive's list. The deletion begins some time after the date; until the service says that it happened, the chat is there. */
export const deletionLabel = (at: number, now = Date.now()) => (upTo(at) <= now ? "Deleted any time now" : `Deleted ${when(at, now)}`);

/** For an archived chat that is open. `restore`: whether the user can restore it here. */
export function deletionNotice(at: number, now = Date.now(), restore = true): string {
  if (upTo(at) <= now) return `Its deletion date was ${deletionDay(at, now)}, so it can be deleted for good any time now.${restore ? " You can still restore it." : ""}`;
  return `It will be deleted for good ${when(at, now)}${restore ? ", unless you restore it" : ""}.`;
}

const chats = (count: number) => (count === 1 ? "chat" : `${count} chats`);

/** Before the very first time only: the whole rule. */
export function firstArchive(count: number, days: number): { title: string; text: string[] } {
  const one = count === 1;
  return {
    title: one ? "Archive this chat?" : `Archive ${chats(count)}?`,
    text: [
      `${one ? "It is" : "They are"} hidden from your chats and ${one ? "moves" : "move"} to the archive. There you can still read ${one ? "it" : "them"}, and restore ${one ? "it as a normal chat" : "them as normal chats"}.`,
      `${days} ${days === 1 ? "day" : "days"} after archiving, ${one ? "it is" : "they are"} deleted for good, with all messages, images and results. Work that wasn't pushed is lost then. If you restore ${one ? "it" : "one"} before that, ${one ? "it" : "that one"} stays.`,
      "Suneiro shows this only once. From now on a short message names the date each time.",
    ],
  };
}

/** On Root's card that clears Cloud chats, which archives them. */
export const clearedInCloud = (days: number) => `Cleared chats go to the archive. You can restore them there until Suneiro Cloud deletes them for good after ${days} ${days === 1 ? "day" : "days"}.`;

/** After every archiving: `dates` of the chats, null where the service names none. `restorable`: whether all of them can be restored. */
export function archivedMessage(dates: (number | null)[], restorable = true, now = Date.now()): string {
  const one = dates.length === 1;
  const it = one ? "it" : "them";
  const known = dates.filter((at): at is number => at !== null).sort((a, b) => a - b);
  const first = `${one ? "Chat" : chats(dates.length)} archived and hidden. You can ${restorable ? "restore" : "still read"} ${it} in the archive.`;
  if (!known.length) return first;
  const [from, to] = [deletionDay(known[0], now), deletionDay(known.at(-1)!, now)];
  if (one) return `${first} It will be deleted for good on ${from}.`;
  if (known.length < dates.length) return `${first} ${known.length} of them will be deleted for good, the first on ${from}.`;
  return `${first} They will be deleted for good ${from === to ? `on ${from}` : `from ${from} on`}.`;
}

/** The deletion took place while the chat was open here. */
export const DELETED_FROM_ARCHIVE = "The archived chat you had open reached its deletion date. Suneiro Cloud has deleted it for good.";
/** Somebody asked for a chat that the service has deleted by then. */
export const NOT_IN_ARCHIVE = "This chat reached its deletion date and was deleted for good, so it can't be restored.";

/** Above the archive's list, where the service deletes from it. */
export const ARCHIVE_RULE = "Archived Cloud chats are hidden everywhere else. Suneiro Cloud deletes each one for good on its date. Restore a chat to keep it.";

/** Next to what is said about how long chats are kept (retention.ts). */
export const archivedKept = (days: ArchiveDays) => (typeof days === "number" ? `Archived chats are deleted ${days} ${days === 1 ? "day" : "days"} after you archive them.` : "");

/** Active ones never come here. The ones that go first are first, those without a date last, the latest archived first. */
export const byDeletion = (a: { id: string; deleteAt?: number | null; archivedAt: number | null }, b: { id: string; deleteAt?: number | null; archivedAt: number | null }) =>
  (a.deleteAt ?? Infinity) - (b.deleteAt ?? Infinity) || (b.archivedAt ?? 0) - (a.archivedAt ?? 0) || (a.id < b.id ? -1 : 1);
