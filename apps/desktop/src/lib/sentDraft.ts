import type { ConfirmedSend } from "./forgetChat";
import type { SendAction } from "./web/sendProblem";

/**
 * Web: composer text that came from a message already sent ("Start a new task with this message", or ↑
 * in the composer). The cloud API stores that message, so the browser must not: over a reload, and
 * while the user is on GitHub or a hosted page, only its place is kept (`storable`), and the text is read again afterwards.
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
  /** Until when its request was open, as far as this browser knows (`arrivesFor`). */
  at?: number;
  /** What was sent. */
  text?: string;
  images?: string[];
  /** Asked after a reload, the cloud doesn't have it, and it can't arrive any more. */
  missing?: boolean;
  /** Stored instead of the text: it was the sent message this came from, not edited. */
  unchanged?: boolean;
};
/** A request that this browser gave up on can still reach the cloud: for this long nobody says that it didn't. */
export const ARRIVES_WITHIN_MS = 60_000;
/** How long the request can still arrive; 0 when it hardly does any more. A changed clock doesn't make it longer. */
export const arrivesFor = (at: number | undefined, now = Date.now()) => (at === undefined || Math.abs(now - at) >= ARRIVES_WITHIN_MS ? 0 : Math.min(ARRIVES_WITHIN_MS, at + ARRIVES_WITHIN_MS - now));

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
/** All that sessionStorage gets of it. `message`: the chat's message that was not sent, or isn't confirmed (the composer's text is another matter). */
export type StoredSentDraft = SentRef & { edited: boolean; pending?: PendingSend; message?: StoredMessage };

/** Cloud chats: a message in the chat from Send until its event is there (`SessionView.outgoing`). */
export type Outgoing = {
  text: string;
  images: string[];
  /** Its Idempotency-Key, the same each time it is sent. */
  operation: string;
  /**
   * `checking`: no clear answer, and the cloud is asked for it. `accepted`: its event is on its way.
   * `unsure`: nobody can say whether the cloud has it. `refused`: the cloud doesn't have it.
   */
  state: "sending" | "checking" | "accepted" | "unsure" | "refused";
  /** The last event before it: a user's message after that can be this one. */
  seen: number;
  /** Without a clear answer: until when its request was open. */
  at?: number;
  /** Its own event, once that is known. */
  seq?: number;
  reason?: string;
  action?: SendAction;
  /** Images that a reload lost. */
  lost?: number;
  /** The message already sent that it came from. */
  sent?: SentDraft;
  /** It is an edited version of this one, of which nobody can say yet whether the cloud has it. */
  edits?: PendingSend;
};
export type StoredMessage = Pick<Outgoing, "text" | "operation" | "seen" | "at" | "reason" | "action" | "edits"> & { refused: boolean; /** how many: they were only in the page */ images: number };

/** A message the cloud doesn't have for certain. One it has taken is the cloud's, and one that came from a sent message is stored like a queued one (`withQueued`). */
export function storedMessage(out: Outgoing | null | undefined): StoredMessage | undefined {
  if (!out || out.state === "accepted" || out.sent) return undefined;
  const { text, operation, seen, reason, action, state, images, lost = 0, edits } = out;
  return { text, operation, seen, at: openUntil(out), reason, action, refused: state === "refused", images: images.length || lost, ...(edits ? { edits: { operation: edits.operation, text: edits.text, at: edits.at } } : {}) };
}
/** Stored while its request is still open: that ends with the page. */
export const openUntil = ({ state, at }: Pick<Outgoing, "state" | "at">) => (state === "sending" ? Date.now() : (at ?? (state === "refused" ? undefined : Date.now())));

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
  // The chat's own message is an edited version of it.
  if (sent?.message?.edits?.operation === operation) {
    const { message: _, ...rest } = sent;
    return { text, sent: rest.seq || rest.pending ? rest : { taskId, seq, edited: true } };
  }
  // Out of the chat's own message the composer has nothing.
  if (sent?.message?.operation === operation) {
    const { message: _, ...rest } = sent;
    return { text, ...(rest.seq || rest.pending ? { sent: rest } : {}) };
  }
  // Stored before the message was sent.
  if (sent?.pending?.operation !== operation) return { text: "" };
  const message = sent.pending.text;
  // It had been sent before, so it is not in `text`: only what the user wrote besides it.
  if (message === undefined) return { text, ...(sent.edited ? { sent: { taskId, seq, edited: true } } : {}) };
  const rest = withoutSent(text, message);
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

/** A queued follow-up. `operation`: sent under this key without a clear answer. `sent`: the message already sent that it came from. */
export type QueuedSend = { text: string; operation?: string; at?: number; sent?: SentDraft };

/**
 * The drafts a reload brings back, with the queued messages that had no clear answer: such a message may be the only copy, so it
 * comes back at the start of its chat's composer. The other queued ones stay in memory only.
 */
export function withQueued(drafts: Record<string, string>, sent: Record<string, SentDraft>, queued: Record<string, QueuedSend[]>) {
  const all = { drafts: { ...drafts }, sent: { ...sent } };
  for (const [key, items] of Object.entries(queued)) {
    const item = items.find((q) => q.operation);
    // A sent message without a known place can't be read again, and is not the browser's to keep.
    if (!item || item.sent?.seq === 0) continue;
    const pending = { operation: item.operation!, text: item.text, at: item.at };
    // There is one place per composer: a sent message in it is in the cloud anyway.
    const own = ["draft", "reading"].includes(sent[key]?.state) ? "" : (drafts[key] ?? "");
    all.drafts[key] = item.sent ? "" : [item.text, own].filter((t) => t.trim()).join("\n\n");
    all.sent[key] = item.sent
      ? { ...item.sent, state: "reading", editsLost: item.text.trim() !== item.sent.text?.trim(), pending, held: own }
      : { taskId: "", seq: 0, text: item.text, state: "unconfirmed", pending };
  }
  return all;
}

/** What the browser may store of these drafts: the user's own words, and of a sent message only where it is. */
export function storable(drafts: Record<string, string>, sent: Record<string, SentDraft>, outgoing: Record<string, Outgoing | null | undefined> = {}): { drafts: Record<string, string>; sent: Record<string, StoredSentDraft> } {
  const kept: Record<string, StoredSentDraft> = {};
  const words = { ...drafts };
  for (const [key, one] of Object.entries(sent)) {
    const { taskId, seq, state, text, editsLost, held } = one;
    const own = inComposer(one) === "unconfirmed";
    const unchanged = one.pending?.unchanged || (text !== null && one.pending?.text?.trim() === text.trim());
    const pending = one.pending && { pending: { operation: one.pending.operation, at: one.pending.at, ...(own ? { text: one.pending.text } : unchanged ? { unchanged } : {}) } };
    if (state === "reading") {
      kept[key] = { taskId, seq, edited: editsLost === true, ...pending };
      if (held) words[key] = [held, drafts[key]].filter((t) => t?.trim()).join("\n\n");
    } else if ((state === "draft" || state === "unconfirmed") && drafts[key]?.trim()) kept[key] = { taskId, seq, edited: !own && drafts[key].trim() !== text!.trim(), ...pending };
  }
  for (const [key, out] of Object.entries(outgoing)) {
    const message = storedMessage(out);
    if (message) kept[key] = { ...(kept[key] ?? { taskId: "", seq: 0, edited: false }), message };
  }
  return { drafts: Object.fromEntries(Object.entries(words).filter(([key, text]) => text.trim() && sent[key]?.state !== "draft")), sent: kept };
}
