import type { ConfirmedSend } from "./forgetChat";

/**
 * Web: composer text that came from a message already sent ("Start a new task with this message", or ↑
 * in the composer). The cloud API stores that message, so the browser must not: while the user is on
 * GitHub or a hosted page only its place is kept (`storable`), and the text is read again afterwards.
 *
 * A send that ended without a clear answer (`pending`) is in between: the cloud may have the message, or
 * the browser holds the only copy. Its text is kept, but only until the cloud is known to have it.
 */
export type SentRef = {
  /** `ROOT_ID` for Root's chat. */
  taskId: string;
  /** The message's event in the task. */
  seq: number;
};
/** A send without a clear answer, known to the cloud by its Idempotency-Key. */
export type PendingSend = {
  operation: string;
  /** What was sent. */
  text?: string;
  images?: string[];
  /** Asked after a reload, the cloud doesn't have it. */
  missing?: boolean;
};
export type SentDraft = SentRef & {
  /** The message as it was sent; null until it was read again. */
  text: string | null;
  /**
   * `draft`: it is in the composer, perhaps edited. `cleared`: the user emptied the composer, and what
   * they write now is their own. `sending`: on its way, and back in the composer if it is refused.
   * `reading`: read again after coming back; it ends as `draft`, `gone` or `unavailable`.
   * `unconfirmed`: the user's own words, back after a send without a clear answer (`pending`).
   */
  state: "unconfirmed" | "draft" | "cleared" | "sending" | "reading" | "gone" | "unavailable";
  /** The user had changed it before leaving. */
  editsLost?: boolean;
  pending?: PendingSend;
  /** The composer's text while the cloud is asked for `pending` after coming back. */
  held?: string;
};
/** All that sessionStorage gets of it. */
export type StoredSentDraft = SentRef & { edited: boolean; pending?: PendingSend };

/** Its place while the next task's start point is being chosen (`newTaskDraft`). */
export const NEW_TASK = "new-task";

/** What it is while it is in the composer: only a message that was never known to be sent has no place. */
export const inComposer = (sent: SentDraft) => (sent.pending && !sent.seq ? "unconfirmed" : "draft");

/** What the user wrote besides the message; null when they changed the message itself. */
export function withoutSent(composer: string, message: string): string | null {
  if (!composer.trim() || composer.trim() === message.trim()) return "";
  return composer.startsWith(`${message}\n\n`) ? composer.slice(message.length + 2) : null;
}

/** What stays stored of a composer once the cloud has its message: only what the user added, or that they had changed it. */
export function afterConfirmed(text = "", sent: StoredSentDraft | undefined, { operation, taskId, seq }: ConfirmedSend): { text: string; sent?: StoredSentDraft } {
  // Stored before the message was sent.
  if (sent?.pending?.operation !== operation) return { text: "" };
  const message = sent.pending.text;
  const rest = message === undefined ? (sent.edited ? null : "") : withoutSent(text, message);
  return rest === null ? { text: "", sent: { taskId, seq, edited: true } } : { text: rest };
}

/** What a change of the composer makes of it. `undo`: the browser's undo or redo, which can bring the message back. */
export function afterEdit(sent: SentDraft | undefined, text: string, undo: boolean): SentDraft | undefined {
  const empty = !text.trim();
  switch (sent?.state) {
    case "unconfirmed":
    case "draft":
      return empty ? { ...sent, state: "cleared", editsLost: false } : sent;
    case "cleared":
      return !empty && (undo || text.includes(sent.text!.trim())) ? { ...sent, state: inComposer(sent) } : sent;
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
  const words = { ...drafts };
  for (const [key, one] of Object.entries(sent)) {
    const { taskId, seq, state, text, editsLost, held } = one;
    const own = inComposer(one) === "unconfirmed";
    const pending = one.pending && { pending: { operation: one.pending.operation, ...(own ? { text: one.pending.text } : {}) } };
    if (state === "reading") {
      kept[key] = { taskId, seq, edited: editsLost === true, ...pending };
      if (held) words[key] = [held, drafts[key]].filter((t) => t?.trim()).join("\n\n");
    } else if ((state === "draft" || state === "unconfirmed") && drafts[key]?.trim()) kept[key] = { taskId, seq, edited: !own && drafts[key].trim() !== text!.trim(), ...pending };
  }
  return { drafts: Object.fromEntries(Object.entries(words).filter(([key, text]) => text.trim() && sent[key]?.state !== "draft")), sent: kept };
}
