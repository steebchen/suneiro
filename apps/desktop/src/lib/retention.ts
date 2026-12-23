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

/** What happens to chats, or nothing at all when the service doesn't say. */
export function chatsKept(retention: Retention): string {
  if (retention === undefined) return "";
  return retention === null ? "Chats are kept until you delete them." : `Chats are deleted ${retention} ${retention === 1 ? "day" : "days"} after their task was created.`;
}

/** `text`, followed by what happens to chats if that is known. */
export const withChatsKept = (text: string, retention: Retention) => [text, chatsKept(retention)].filter(Boolean).join(" ");

export const STORAGE_ENDED = "This task reached the end of its storage period. Its chat history was deleted.";

/** For a task the cloud reports as expired. `deleted`: it also said that the history is gone. */
export function expiredMessage(retention: Retention, deleted: boolean): string {
  if (typeof retention === "number") return STORAGE_ENDED;
  if (deleted) return "This task expired. Its chat history was deleted.";
  return retention === null ? "This task expired. Its chat is kept until you delete it." : "This task expired.";
}
