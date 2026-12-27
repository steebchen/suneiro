import { type ArchiveDays, archivedKept } from "./archive";

/**
 * How long Suneiro Cloud keeps chats, as the service itself says (`limits.retentionDays`
 * of `GET /v1/capabilities`): a number of days counted from the task's creation, `null`
 * when chats stay until the user deletes them, `undefined` when it doesn't say. Every
 * sentence about kept or deleted chats comes from here, so none promises more than that.
 */
export type Retention = number | null | undefined;

export function chatRetention(capabilities: unknown): Retention {
  const days = (capabilities as { limits?: { retentionDays?: unknown } } | null | undefined)?.limits?.retentionDays;
  return days === null || (typeof days === "number" && Number.isInteger(days) && days > 0) ? days : undefined;
}

const DAY_MS = 86_400_000;
/** The two clocks may differ. */
const CLOCK_MS = 300_000;

/**
 * Whether the owner deleted this task, here or on another device. Phantom ends the storage period
 * of a deleted task on the spot and may go on listing it until its data is erased. A period that
 * ran out by itself is a whole number of days instead; that task stays and says what happened.
 */
export function isDeletedTask(task: { status?: unknown; retentionUntil?: unknown; createdAt?: unknown } | null | undefined, now = Date.now()): boolean {
  const until = task?.retentionUntil;
  if (task?.status !== "expired" || typeof until !== "number" || until > now + CLOCK_MS) return false;
  const kept = until - Date.parse(String(task.createdAt));
  return !(kept >= DAY_MS - 2_000 && Math.abs(kept - Math.round(kept / DAY_MS) * DAY_MS) < 2_000);
}

/** What happens to chats, or nothing at all when the service doesn't say. */
export const chatsKept = (retention: Retention, archive?: ArchiveDays): string => [kept(retention), archivedKept(archive)].filter(Boolean).join(" ");

function kept(retention: Retention): string {
  if (retention === undefined) return "";
  return retention === null ? "Chats are kept until you delete them." : `Chats are deleted ${retention} ${retention === 1 ? "day" : "days"} after their task was created.`;
}

/** `text`, followed by what happens to chats if that is known. */
export const withChatsKept = (text: string, retention: Retention, archive?: ArchiveDays) => [text, chatsKept(retention, archive)].filter(Boolean).join(" ");

/** The same for one chat whose task has ended. "Until you delete it" would be too much: an archived one may be deleted later. */
export const withChatKept = (text: string, retention: Retention) => (retention === null ? `${text} This chat is kept.` : withChatsKept(text, retention));

export const STORAGE_ENDED = "This task reached the end of its storage period. Its chat history was deleted.";

/** For a task the cloud reports as expired. `deleted`: it also said that the history is gone. */
export function expiredMessage(retention: Retention, deleted: boolean): string {
  if (typeof retention === "number") return STORAGE_ENDED;
  if (deleted) return "This task expired. Its chat history was deleted.";
  return retention === null ? "This task expired. Its chat is kept." : "This task expired.";
}
