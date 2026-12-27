import type { SentDraft } from "../sentDraft";
import { sendProblem } from "./sendProblem";

/**
 * Web: the messages that wait in Suneiro Cloud (`features.messageQueue`). The cloud's list is the only one: it sends them, also with the
 * page closed. The app shows it, and beside it only what it has sent and has no answer for yet (`adding`).
 */
export type QueueItem = {
  id: string;
  text: string;
  /** how many pictures it has */
  images: number;
  version: number;
  state: "waiting" | "held";
  /** Why it is held, or why a waiting one couldn't go out yet. */
  code?: string;
  limit?: string;
  /** The user stopped the turn for it: it goes before the ordinary ones. */
  now?: boolean;
  /** Somebody edits it, until then. */
  editingUntil?: number;
};

/** A message that waits in the cloud (`/v1/tasks/{id}/queue/{itemId}`): send it, now or after the turn, save its new text, or delete it. */
export type QueueChange = { kind: "send"; now: boolean } | { kind: "save"; prompt: string; expectedVersion: number; editId: string } | { kind: "delete" };

/** A new message on its way to the list. `accepted`: the cloud has it, and the list with it comes in a moment. */
export type Adding = {
  operation: string;
  text: string;
  images: string[];
  whenBusy: "queue" | "stop";
  state: "new" | "sending" | "accepted" | "unsure" | "refused";
  reason?: string;
  /** Without a clear answer: until when its request was open. */
  at?: number;
  /** An earlier try may have reached the cloud. */
  doubt?: boolean;
  /** The user pressed Stop while it was on its way. */
  stopped?: boolean;
  /** The list and the chat's last event when it was sent: what looks like it and is newer is this message. */
  known: string[];
  seen: number;
  /** Images that a reload lost. */
  lost?: number;
  /** The message already sent that it came from. */
  sent?: SentDraft;
};

/** The open editor of a waiting message. There is one per chat, and it outlives the chat's page: a changed text is never dropped. */
export type QueueEditor = {
  itemId: string;
  editId: string;
  version: number;
  /** The text when it was opened, or when it was last changed in another window. */
  before: string;
  value: string;
  images: number;
  /**
   * `opening`: the cloud was asked to hold the message. `unsure`: nobody can say whether the change was saved. `elsewhere`: another window
   * edits the message. `away`: the user is in another chat.
   */
  state: "opening" | "open" | "saving" | "unsure" | "elsewhere" | "away";
  /** Another window saved meanwhile. */
  changed?: boolean;
  /** Why the last Save was refused. */
  problem?: string;
  /** The last Save: its key and its text. The same text goes out under the same key. */
  save?: { operation: string; text: string; /** nobody knows yet what came of it */ unclear?: boolean };
};

export type RowAction = { kind: "send" | "now" | "delete"; operation: string; state: "sending" | "unsure"; /** The user pressed Stop meanwhile. */ stopped?: boolean };

export type MessageQueue = {
  items: QueueItem[];
  /** How many the cloud takes. */
  limit: number | null;
  adding: Adding[];
  editor: QueueEditor | null;
  /** What the user does with a message of the list, until the cloud has answered. */
  actions: Record<string, RowAction>;
  /** Why the last step with a message didn't work. */
  problems: Record<string, string>;
  /** One sentence at the text box. */
  note: string | null;
  /** Messages of the list that are in the chat now: an older answer must not bring them back. */
  sent: string[];
};

export const emptyQueue = (): MessageQueue => ({ items: [], limit: null, adding: [], editor: null, actions: {}, problems: {}, note: null, sent: [] });

const time = (value: unknown) => (typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN);

/** The task's `queue`. An entry that the app can't show is left out. */
export function readQueue(value: unknown): QueueItem[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): QueueItem[] => {
    if (typeof item?.id !== "string" || typeof item.text !== "string" || !Number.isSafeInteger(item.version)) return [];
    const until = time(item.editingUntil);
    return [
      {
        id: item.id,
        text: item.text,
        images: Array.isArray(item.attachments) ? item.attachments.length : 0,
        version: item.version,
        state: item.state === "held" ? "held" : "waiting",
        ...(typeof item.code === "string" ? { code: item.code } : {}),
        ...(typeof item.limit === "string" ? { limit: item.limit } : {}),
        ...(item.now === true && item.state !== "held" ? { now: true } : {}),
        ...(Number.isFinite(until) ? { editingUntil: until } : {}),
      },
    ];
  });
}

export const TEXTS = {
  stopped: "Not sent: the task was stopped.",
  ended: "Not sent: the task has ended.",
  paused: "Not sent: the task is paused.",
  place: "Goes out when a place is free.",
  already: "This message was already sent.",
  lateSent: "This message was already sent with its old text. Your new text is in the text box.",
  lateDeleted: "This message was deleted. Your text is in the text box.",
  changed: "This message was changed in another window. Save again to use your text.",
  elsewhere: "Being edited in another window.",
  elsewhereOpen: "Being edited in another window. Your text is kept here.",
  cantEdit: "This message can't be edited right now. Try again.",
  editing: "This message and those below wait while you edit.",
  off: "Not sent. Messages can't wait in Suneiro Cloud right now. To send it, copy it into the text box.",
  wasOff: "Not sent. Messages couldn't wait in Suneiro Cloud for a while. Send it again.",
  keepOpen: "Keep this page open, or these won't be sent.",
  tooLong: "The waiting messages are too long together. Send or delete one first, or shorten this one.",
  full: (n: number) => `${n} ${n === 1 ? "message is" : "messages are"} waiting already. Send or delete one first.`,
};

/** The queue was switched off while the message was in it. Switched on again, it still waits for the user. */
export const SWITCHED_OFF = "queue_unavailable";
/** A place for the task isn't free. The cloud tries again by itself. */
const NO_PLACE = new Set(["plan_limit_reached", "concurrency_limit", "project_budget_exhausted"]);

/** What the row of a message in the cloud's list says. `at` and `of` count the waiting ones. */
export function itemState(item: QueueItem, { at, of, next, ended, paused, off }: { at: number; of: number; /** it is the first of those that go now */ next: boolean; ended: boolean; /** at its time limit: the cloud holds them, and only the person sends them after it */ paused?: boolean; /** the queue is switched off */ off?: boolean }): string {
  if (ended) return TEXTS.ended;
  if (paused) return TEXTS.paused;
  const { code, limit } = item;
  // The cloud sends none now, also not one that it still calls waiting.
  if (off) return code === "task_stopped" ? TEXTS.stopped : TEXTS.off;
  if (item.state === "held") {
    // The user, or another of their windows, stopped the task.
    if (code === "task_stopped") return TEXTS.stopped;
    // Also after the chat was archived; restored, it takes messages again.
    if (!code || code === "task_ended") return "Not sent.";
    if (code === SWITCHED_OFF) return TEXTS.wasOff;
    if (code === "native_sign_in_required") return "Not sent. It waited too long. Send it again.";
    return `Not sent. ${sendProblem({ name: "PhantomError", code, details: limit ? { limit } : {} }).reason}`;
  }
  if (code && NO_PLACE.has(code)) return TEXTS.place;
  if (item.now) return next ? "Goes next" : "Goes out after that";
  return `Waiting · ${at} of ${of}`;
}

/** ... and that of a new one, which only this page has. */
export function addingState({ state, reason, stopped }: Adding, ended: boolean, paused = false): string {
  if (state === "unsure") return `Not confirmed. ${reason ?? ""}`.trim();
  if (state !== "refused") return "Sending…";
  return ended ? TEXTS.ended : paused ? TEXTS.paused : stopped ? TEXTS.stopped : `Not sent. ${reason ?? ""}`.trim();
}

export const inFlight = (a: Adding) => a.state === "new" || a.state === "sending" || a.state === "accepted";
/** The new messages that the list and the chat don't show yet. The cloud's answer can come after the message itself. */
export const shownAdding = ({ adding, items }: MessageQueue, chat: { text: string; seq?: number }[]) =>
  adding.filter((a) => !inFlight(a) || !(items.some((i) => i.text === a.text && !a.known.includes(i.id)) || chat.some((m) => m.text === a.text && (m.seq ?? 0) > a.seen)));

/** A stop for a message has no answer yet: another one would be a guess. */
export const isStopping = (queue: MessageQueue) => queue.adding.some((a) => a.whenBusy === "stop" && (a.state === "new" || a.state === "sending")) || Object.values(queue.actions).some((a) => a.kind === "now" && a.state === "sending");
/** A message goes next, or was sent to. */
export const goesNext = (queue: MessageQueue) => queue.items.some((i) => i.now && i.state === "waiting") || queue.adding.some((a) => a.whenBusy === "stop" && inFlight(a));

/** After a reload: a new message that the cloud isn't known to have. */
export type StoredAdding = Pick<Adding, "operation" | "text" | "whenBusy" | "reason" | "at" | "doubt"> & { refused: boolean; /** how many: they were only in the page */ images: number };
export const storedAdding = (queue: MessageQueue | null | undefined): StoredAdding[] =>
  (queue?.adding ?? [])
    // One that came from a sent message is stored as a queued one is: only its place.
    .filter((a) => a.state !== "accepted" && !a.sent)
    .map(({ operation, text, whenBusy, reason, at, doubt, state, images, lost = 0 }) => ({ operation, text, whenBusy, reason, doubt, refused: state === "refused" || (state === "new" && !doubt), at: state === "sending" ? Date.now() : at, images: images.length || lost }));
/** The changed text of an open editor: the cloud has only the old one. */
export const unsavedEdit = (queue: MessageQueue | null | undefined) => {
  const editor = queue?.editor;
  return editor && editor.value.trim() !== editor.before.trim() ? editor.value : "";
};
