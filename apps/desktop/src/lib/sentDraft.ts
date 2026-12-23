/**
 * Web: composer text that came from a message already sent ("Start a new task with this message", or ↑
 * in the composer). The cloud API stores that message, so the browser must not: while the user is on
 * GitHub or a hosted page only its place is kept (`storable`), and the text is read again afterwards.
 */
export type SentRef = {
  /** `ROOT_ID` for Root's chat. */
  taskId: string;
  /** The message's event in the task. */
  seq: number;
};
export type SentDraft = SentRef & {
  /** The message as it was sent; null until it was read again. */
  text: string | null;
  /**
   * `draft`: it is in the composer, perhaps edited. `cleared`: the user emptied the composer, and what
   * they write now is their own. `sending`: on its way, and back in the composer if it is refused.
   * `reading`: read again after coming back; it ends as `draft`, `gone` or `unavailable`.
   */
  state: "draft" | "cleared" | "sending" | "reading" | "gone" | "unavailable";
  /** The user had changed it before leaving. */
  editsLost?: boolean;
};
/** All that sessionStorage gets of it. */
export type StoredSentDraft = SentRef & { edited: boolean };

/** Its place while the next task's start point is being chosen (`newTaskDraft`). */
export const NEW_TASK = "new-task";

/** What a change of the composer makes of it. `undo`: the browser's undo or redo, which can bring the message back. */
export function afterEdit(sent: SentDraft | undefined, text: string, undo: boolean): SentDraft | undefined {
  const empty = !text.trim();
  switch (sent?.state) {
    case "draft":
      return empty ? { ...sent, state: "cleared", editsLost: false } : sent;
    case "cleared":
      return !empty && (undo || text.includes(sent.text!.trim())) ? { ...sent, state: "draft" } : sent;
    case "gone":
    case "unavailable":
      return empty ? sent : undefined;
    default:
      return sent;
  }
}

/** What the browser may store of these drafts: the user's own words, and of a sent message only where it is. */
export function storable(drafts: Record<string, string>, sent: Record<string, SentDraft>): { drafts: Record<string, string>; sent: Record<string, StoredSentDraft> } {
  const kept: Record<string, StoredSentDraft> = {};
  for (const [key, { taskId, seq, state, text, editsLost }] of Object.entries(sent)) {
    if (state === "reading") kept[key] = { taskId, seq, edited: editsLost === true };
    else if (state === "draft" && drafts[key]?.trim()) kept[key] = { taskId, seq, edited: drafts[key].trim() !== text!.trim() };
  }
  return { drafts: Object.fromEntries(Object.entries(drafts).filter(([key, text]) => text.trim() && sent[key]?.state !== "draft")), sent: kept };
}
