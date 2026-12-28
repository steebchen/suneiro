import { api, type CoreEvent } from "../api";
import { IS_WEB } from "../platform";
import { CLOUD_IMAGE_REASON } from "../cloud";
import { isModelRefusal } from "../cloudModel";
import { forgetAdded } from "../forgetChat";
import { isPlanRequired, usePlanStore } from "../plans";
import { arrivesFor, inComposer, type Outgoing } from "../sentDraft";
import { actions, arrived, joined, lastSeen, markSent, sessionImagesAllowed, type SessionView, showOutgoing, unanswered, unclearReason, useStore } from "../store";
import { type Adding, emptyQueue, goesNext, inFlight, isStopping, type MessageQueue, type QueueEditor, type QueueItem, type RowAction, shownAdding, type StoredAdding, storedAdding, SWITCHED_OFF, TEXTS, unsavedEdit } from "./messageQueue";
import { CANT_SAY, NOT_THERE, NOT_THERE_YET, sendProblem } from "./sendProblem";

/**
 * What the user does with the messages that wait in Suneiro Cloud. The cloud sends them; nothing here sends one because a turn ended.
 * Every write has its own key, which it keeps until its answer is clear.
 */
export const queueTiming = { /** The cloud holds a message for 120 seconds, counted from the last time it was asked. */ holdEveryMs: 30_000, answerWithinMs: 15_000 };

const viewOf = (sessionId: string): SessionView | undefined => useStore.getState().views[sessionId];
const queueOf = (sessionId: string) => viewOf(sessionId)?.cloudQueue ?? null;
/** The cloud's list, also while its queue is switched off: then only to be read and deleted. */
export const listOf = (view: SessionView | undefined): MessageQueue | null => view?.cloudQueue ?? view?.cloudHeld ?? null;
/** Without its list the chat has nothing to change: signed out, or deleted. */
function change(sessionId: string, next: (queue: MessageQueue) => Partial<MessageQueue>) {
  const { views } = useStore.getState();
  const view = views[sessionId];
  const queue = listOf(view);
  if (queue) useStore.setState({ views: { ...views, [sessionId]: { ...view, [view.cloudQueue ? "cloudQueue" : "cloudHeld"]: { ...queue, ...next(queue) } } } });
}
const without = <T>(record: Record<string, T>, key: string) => Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));
const codeOf = (e: unknown) => (e as { code?: string } | null)?.code;
const definite = (e: unknown) => (e as { definite?: boolean } | null)?.definite === true;
export const setNote = (sessionId: string, note: string | null) => change(sessionId, () => ({ note }));

/** An answer that nobody waits for any longer than this. */
function within<T>(call: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("No answer")), queueTiming.answerWithinMs)));
  return Promise.race([call, late]).finally(() => clearTimeout(timer));
}

// ---- What the chat shows ----

export const messagesOf = (view: SessionView) => view.transcript.items.flatMap((it) => (it.kind === "user" ? [it] : []));
/** Whether a new message goes to the list instead of into the chat. The cloud decides; this is only where it is shown until it has. */
export const waits = (queue: MessageQueue | null | undefined) => !!queue && (queue.items.some((i) => i.state === "waiting") || queue.adding.some(inFlight));
/** Sending instead of waiting: only while a turn runs, or while a message goes next. */
export const canSendNow = (view: SessionView | undefined) => !!view?.cloudQueue && !view.ended && view.state !== "connecting" && view.cloudConnection?.connected !== false && (view.state === "running" || goesNext(view.cloudQueue));
/** The user can still stop a message that goes next, also when no turn runs. */
export const canStop = (view: SessionView | undefined) => !!view && (view.state === "running" || (!!view.cloudQueue && !view.ended && goesNext(view.cloudQueue)));
export const needsUser = (queue: MessageQueue | null | undefined) => !!queue?.adding.some((a) => a.state === "refused" || a.state === "unsure");
/** What waits and the user could want in a new task. */
export const unsentTexts = (queue: MessageQueue | null | undefined): string[] => [...(queue?.items.map((i) => i.text) ?? []), ...(queue?.adding.filter((a) => (a.state === "refused" || a.state === "unsure") && !a.sent).map((a) => a.text) ?? []), unsavedEdit(queue)].filter((t) => t.trim());

const isFull = ({ items, adding, limit }: MessageQueue) => limit !== null && items.length + adding.filter(inFlight).length >= limit;
/** The list takes no more: the text stays where it is, and the app says so. */
export function refusesMore(sessionId: string): boolean {
  const view = viewOf(sessionId);
  const queue = view?.cloudQueue;
  if (!queue || !(view.state === "running" || view.state === "connecting" || waits(queue)) || !isFull(queue)) return false;
  noteFull(sessionId);
  return true;
}
/** `e`: the cloud's refusal. It says how many it takes only if that is the reason; otherwise their text is too long together. */
export function noteFull(sessionId: string, e?: unknown) {
  const allowed = e ? (e as { details?: { allowed?: unknown } }).details?.allowed : queueOf(sessionId)?.limit;
  setNote(sessionId, typeof allowed === "number" ? TEXTS.full(allowed) : TEXTS.tooLong);
}

// ---- The cloud's list ----

/** New messages of the page before this one, until their chat has its list. */
const reloaded = new Map<string, StoredAdding[]>();
export const bringBack = (sessionId: string, stored: StoredAdding[]) => void (reloaded.set(sessionId, stored), queueOf(sessionId) && changed(sessionId));
/** What another reload has to bring back, by chat. */
export function addingToStore(views: Record<string, SessionView>): Record<string, StoredAdding[]> {
  const all = [...new Set([...reloaded.keys(), ...Object.keys(views)])].map((id): [string, StoredAdding[]] => [id, [...(reloaded.get(id) ?? []), ...storedAdding(views[id]?.cloudQueue)]]);
  return Object.fromEntries(all.filter(([, list]) => list.length));
}

/** Signing out: nothing of it stays, and what is still on its way puts nothing back. */
export function forgetAll() {
  reloaded.clear();
  for (const id of [...timers.keys()]) rest(id);
}

const textSize = (items: QueueItem[]) => items.reduce((sum, i) => sum + i.text.length, 0);
/** One of them is in the chat now. */
export const leaves = (queue: MessageQueue, id: string): MessageQueue => ({ ...queue, items: queue.items.filter((i) => i.id !== id), sent: [...queue.sent, id], note: queue.note === TEXTS.tooLong ? null : queue.note });

/** An answer from before its event can still name a message that is in the chat. */
const notSent = (queue: MessageQueue, items: QueueItem[]) => items.filter((i) => !queue.sent.includes(i.id));
const among = (items: QueueItem[]) => <T>(record: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(record).filter(([id]) => items.some((i) => i.id === id)));
/** The list of a queue that is switched off. Of what the user did with its messages only a deletion can still go on. */
function stillThere(view: SessionView, items: QueueItem[]): MessageQueue | null {
  const before = listOf(view);
  if (!items.length && !before?.items.length) return null;
  const queue = before ?? emptyQueue();
  const now = notSent(queue, items);
  const there = among(now);
  const actions = Object.fromEntries(Object.entries(there(queue.actions)).filter(([, a]) => a.kind === "delete"));
  const problems = Object.fromEntries(Object.entries(there(queue.problems)).filter(([id]) => !view.cloudQueue || actions[id]));
  return { ...emptyQueue(), items: now, sent: queue.sent, actions, problems };
}

/** The task was read: its list, in the same update as everything else that the read brought. */
export function took(before: SessionView, sessionId: string, { items, held, limit }: Extract<CoreEvent, { type: "cloudQueue" }>): SessionView {
  const old = before.cloudQueue;
  if (!items) {
    const view = { ...before, cloudHeld: stillThere(before, held ?? []) };
    if (!old && !reloaded.has(sessionId)) return view.cloudHeld || before.cloudHeld ? view : before;
    // The cloud keeps no messages any more. Those it doesn't have are the page's again, and wait for the user.
    const mine = [...(old?.adding.filter((a) => a.state !== "accepted") ?? []), ...(reloaded.get(sessionId) ?? []).map((a) => ({ ...a, images: [] as string[], state: a.refused ? "refused" : "unsure", sent: undefined }))];
    reloaded.delete(sessionId);
    const edited = unsavedEdit(old);
    rest(sessionId);
    if (edited) setTimeout(() => actions.setDraft(sessionId, joined(edited, useStore.getState().drafts[sessionId])), 0);
    return { ...view, cloudQueue: null, queued: [...view.queued, ...mine.map(({ text, images, operation, at, state, sent }) => ({ text, images, held: "failed" as const, ...(state === "refused" ? {} : { operation, at, returned: true }), ...(sent ? { sent } : {}) }))] };
  }
  const queue = listOf(before) ?? emptyQueue();
  const now = notSent(queue, items);
  const there = among(now);
  const full = (queue.limit !== null && queue.note === TEXTS.full(queue.limit) && (limit === null || now.length < limit)) || (queue.note === TEXTS.tooLong && textSize(now) < textSize(queue.items));
  return { ...before, cloudHeld: null, cloudQueue: { ...queue, items: now, limit, adding: queue.adding.filter((a) => a.state !== "accepted"), actions: there(queue.actions), problems: there(queue.problems), note: full ? null : queue.note } };
}

/** After such an update, or after a message of the list came into the chat. */
export function changed(sessionId: string) {
  const view = viewOf(sessionId);
  if (view?.cloudHeld) for (const q of view.queued) if (q.operation && view.cloudHeld.items.some((i) => i.text === q.text)) void lookBack(sessionId, q.operation);
  const queue = view?.cloudQueue;
  if (!queue) return;
  const before = reloaded.get(sessionId);
  if (before) {
    reloaded.delete(sessionId);
    const adding = before.map(({ refused, images, ...a }): Adding => ({ ...a, images: [], lost: images || undefined, state: refused ? "refused" : "unsure", reason: refused ? a.reason : CANT_SAY, known: [], seen: 0 }));
    change(sessionId, (q) => ({ adding: [...adding, ...q.adding] }));
    for (const a of adding) if (a.state === "unsure") void look(sessionId, a.operation);
  }
  // Written before the cloud had the task: from now on they wait there.
  if (view.queued.length) {
    const { views } = useStore.getState();
    const adding = view.queued.map(({ text, images, operation, at, held, returned, sent }): Adding => ({ ...fresh(text, images, "queue"), ...(operation ? { operation, at, doubt: true } : {}), ...(sent ? { sent } : {}), state: returned ? "unsure" : held ? "refused" : "new", ...(returned ? { reason: CANT_SAY } : {}), ...(held === "stopped" ? { stopped: true } : {}) }));
    useStore.setState({ views: { ...views, [sessionId]: { ...views[sessionId], queued: [], queueHeld: false, queueEditing: false } } });
    change(sessionId, (q) => ({ adding: [...q.adding, ...adding] }));
    void pump(sessionId);
  }
  // Nothing goes to a paused task by itself.
  if (view.pause) change(sessionId, (q) => ({ adding: q.adding.map(holdNew) }));
  const { adding, items } = queueOf(sessionId)!;
  for (const a of adding) if (a.state === "unsure" && items.some((i) => i.text === a.text && !a.known.includes(i.id))) void look(sessionId, a.operation);
  checkEditor(sessionId);
}

// ---- A new message ----

const fresh = (text: string, images: string[], whenBusy: Adding["whenBusy"]): Adding => ({ operation: crypto.randomUUID(), text, images, whenBusy, state: "new", known: [], seen: 0 });
const patch = (sessionId: string, operation: string, next: Partial<Adding>) => change(sessionId, ({ adding }) => ({ adding: adding.map((a) => (a.operation === operation ? { ...a, ...next } : a)) }));
const addingOf = (sessionId: string, operation: string) => queueOf(sessionId)?.adding.find((a) => a.operation === operation);
function drop(sessionId: string, operation: string) {
  change(sessionId, ({ adding }) => ({ adding: adding.filter((a) => a.operation !== operation) }));
  forgetAdded(operation);
}

/** What the composer has just given away (`takeDraft`). */
function fromComposer(sessionId: string, text: string, images: string[], whenBusy: Adding["whenBusy"]): Adding {
  const out = useStore.getState().sentDrafts[sessionId];
  const from = out?.state === "sending" ? out : undefined;
  // The same message as one without a clear answer keeps its key.
  const same = from?.pending?.text === text ? from.pending : undefined;
  if (from) markSent(sessionId, undefined);
  return { ...fresh(text, images, whenBusy), ...(same ? { operation: same.operation, at: same.at, doubt: true } : {}), ...(from && inComposer(from) === "draft" ? { sent: from } : {}) };
}

/** The composer's message goes to the cloud's list, or (`stop`) goes next, in place of the running turn. */
export function add(sessionId: string, text: string, images: string[], whenBusy: Adding["whenBusy"]) {
  const mine = fromComposer(sessionId, text, images, whenBusy);
  change(sessionId, ({ adding }) => ({ adding: [...adding, mine], note: null }));
  void pump(sessionId);
}

/** It hasn't gone out, and now waits for the user. */
const holdNew = (a: Adding): Adding => (a.state === "new" ? { ...a, state: a.doubt ? "unsure" : "refused", reason: a.doubt ? CANT_SAY : undefined } : a);

/** One after the other, in the order they were written. */
async function pump(sessionId: string): Promise<void> {
  if (viewOf(sessionId)?.pause) return change(sessionId, (q) => ({ adding: q.adding.map(holdNew) }));
  const queue = queueOf(sessionId);
  const next = queue?.adding.find((a) => a.state === "new");
  if (!queue || !next || queue.adding.some((a) => a.state === "sending")) return;
  const { operation, text, images, whenBusy, doubt } = next;
  // After a try without an answer the list may have it already.
  patch(sessionId, operation, { state: "sending", at: Date.now(), ...(doubt ? {} : { known: queue.items.map((i) => i.id), seen: lastSeen(sessionId) }) });
  try {
    if (images.length && !sessionImagesAllowed(sessionId)) throw new Error(CLOUD_IMAGE_REASON);
    if (viewOf(sessionId)?.cloudConnection?.connected === false) throw new Error("The connection to Suneiro Cloud is lost. Try again once it is back.");
    const { queued } = await api.queueMessage(sessionId, text, images, whenBusy, operation, doubt === true);
    await accepted(sessionId, operation, queued);
  } catch (e) {
    failed(sessionId, operation, e);
  }
  return pump(sessionId);
}

async function accepted(sessionId: string, operation: string, queued: boolean) {
  const mine = addingOf(sessionId, operation);
  if (!mine) return;
  const view = viewOf(sessionId)!;
  // Its place in the list is there, or comes with the next read.
  const comes = queued && shownAdding({ ...view.cloudQueue!, adding: [{ ...mine, state: "accepted" }] }, messagesOf(view)).length > 0;
  if (comes) {
    patch(sessionId, operation, { state: "accepted" });
    forgetAdded(operation);
  } else drop(sessionId, operation);
  // It is a turn: the chat shows it until its event is there.
  if (!queued && !view.outgoing) {
    const { text, images, seen, sent } = mine;
    const outgoing: Outgoing = { text, images, operation, seen, sent, state: "accepted" };
    if (!arrived({ ...view, outgoing })) showOutgoing(sessionId, outgoing);
  }
  if (mine.stopped) await stopAgain(sessionId);
}

function failed(sessionId: string, operation: string, e: unknown) {
  const mine = addingOf(sessionId, operation);
  if (!mine) return;
  usePlanStore.getState().noteError(e);
  if (isPlanRequired(e)) void actions.explainPlanRefusal();
  if (isModelRefusal(e)) void actions.loadCloudCatalogs(true);
  const asked = unanswered(e) === operation;
  const unsure = asked || (mine.doubt === true && !definite(e));
  if (!unsure && codeOf(e) === "queue_full") {
    // This one and those written after it are the user's again.
    const { adding } = queueOf(sessionId)!;
    const back = [mine, ...adding.filter((a) => a.state === "new")];
    for (const a of back) drop(sessionId, a.operation);
    toComposer(sessionId, back);
    return noteFull(sessionId, e);
  }
  const reason = asked ? unclearReason(e) : unsure ? CANT_SAY : sendProblem(e).reason;
  // What was written behind it doesn't go past it by itself.
  change(sessionId, ({ adding }) => ({
    adding: adding.map((a) => (a.operation === operation ? { ...a, state: unsure ? "unsure" : "refused", reason, at: unsure ? (asked ? Date.now() : a.at) : undefined, doubt: unsure } : a.state === "new" ? { ...a, state: a.doubt ? "unsure" : "refused", reason: a.doubt ? CANT_SAY : undefined } : a)),
  }));
}

/** Back in the text box, before what is there already. */
function toComposer(sessionId: string, back: Pick<Adding, "text" | "images" | "sent">[]) {
  const { drafts, sentDrafts, attachments } = useStore.getState();
  useStore.setState({ drafts: { ...drafts, [sessionId]: joined(...back.map((a) => a.text), drafts[sessionId]) } });
  const sent = back.find((a) => a.sent)?.sent;
  if (sent && !sentDrafts[sessionId]) markSent(sessionId, { ...sent, pending: undefined, state: "draft" });
  const images = back.flatMap((a) => a.images);
  if (images.length) actions.setAttachments(sessionId, [...new Set([...images, ...(attachments[sessionId] ?? [])])]);
  focusComposer(sessionId);
}
function focusComposer(sessionId: string) {
  const s = useStore.getState();
  if (s.page === "workspace" && s.selectedSession[s.selectedWorkspace ?? ""] === sessionId) document.querySelector<HTMLElement>("[data-composer]")?.focus();
}

/** "Try again" under a new message. */
export function sendAgain(sessionId: string, operation: string) {
  const mine = addingOf(sessionId, operation);
  if (!mine || (mine.state !== "unsure" && mine.state !== "refused") || viewOf(sessionId)?.pause) return;
  // Without its images it would be another message.
  if (mine.lost) return void look(sessionId, operation);
  patch(sessionId, operation, { state: "new", reason: undefined, stopped: undefined, doubt: mine.state === "unsure" || mine.doubt });
  setNote(sessionId, null);
  void pump(sessionId);
}
/** A refused one goes back to the text box. */
export function editAdding(sessionId: string, operation: string) {
  const mine = addingOf(sessionId, operation);
  if (mine?.state !== "refused") return;
  dropAdding(sessionId, operation);
  toComposer(sessionId, [mine]);
}
export function dropAdding(sessionId: string, operation: string) {
  drop(sessionId, operation);
  forget(sessionId, operation);
}
/** Desktop: the core keeps a message without a clear answer, and lets no other one past it. */
export const forget = (sessionId: string, operation: string) => void (IS_WEB || api.queueForget(sessionId, operation).catch(() => {}));
/** Desktop: the core asks by itself what came of such a message, and the cloud has it. */
export const found = (sessionId: string, operation: string) => void (addingOf(sessionId, operation)?.state === "unsure" && drop(sessionId, operation));

const looking = new Set<string>();
/** After a reload, or when the list has a message like it: whether the cloud has it. Nothing is sent. */
async function look(sessionId: string, operation: string) {
  if (looking.has(operation)) return;
  looking.add(operation);
  const found = await api.queueLookup(sessionId, operation).catch(() => null);
  looking.delete(operation);
  const mine = addingOf(sessionId, operation);
  if (mine?.state !== "unsure") return;
  if (found) return drop(sessionId, operation);
  if (found !== false) return;
  const wait = arrivesFor(mine.at);
  patch(sessionId, operation, wait > 0 ? { reason: NOT_THERE_YET } : { state: "refused", reason: NOT_THERE, doubt: undefined });
  // Its request can still arrive.
  if (wait > 0) setTimeout(() => void look(sessionId, operation), wait);
}

/** The queue was switched off while one was on its way, and now the page has it and the list a message like it: whether it is the same one. */
async function lookBack(sessionId: string, operation: string) {
  if (looking.has(operation)) return;
  looking.add(operation);
  const found = await api.queueLookup(sessionId, operation).catch(() => null);
  looking.delete(operation);
  const { views } = useStore.getState();
  const view = views[sessionId];
  if (found && view) useStore.setState({ views: { ...views, [sessionId]: { ...view, queued: view.queued.filter((q) => q.operation !== operation) } } });
}

/** Into the running turn, on a machine that can take it. */
export async function steer(sessionId: string, text: string) {
  const mine: Adding = { ...fromComposer(sessionId, text, [], "queue"), state: "sending", known: queueOf(sessionId)?.items.map((i) => i.id) ?? [], seen: lastSeen(sessionId) };
  change(sessionId, ({ adding }) => ({ adding: [...adding, mine], note: null }));
  try {
    await api.steer(sessionId, text, []);
    drop(sessionId, mine.operation);
  } catch (e) {
    const operation = unanswered(e);
    if (operation) patch(sessionId, mine.operation, { operation });
    failed(sessionId, operation ?? mine.operation, e);
  }
  void pump(sessionId);
}

// ---- Stop ----

/** The user's Stop: every message is held, also one that is on its way. Each press is a request of its own. */
export function stop(sessionId: string): Promise<void> {
  const mark = <T extends Adding>(a: T): T => (a.state === "new" ? { ...a, ...holdNew(a), stopped: true } : a.state === "sending" ? { ...a, stopped: true } : a);
  change(sessionId, (q) => ({ adding: q.adding.map(mark), actions: Object.fromEntries(Object.entries(q.actions).map(([id, a]) => [id, a.state === "sending" ? { ...a, stopped: true } : a])), note: null }));
  return api.cancelPrompt(sessionId);
}
/** It reached the cloud behind the user's Stop, which has to hold it as well. */
const stopAgain = (sessionId: string) => api.cancelPrompt(sessionId).catch(() => {});

// ---- A message of the list ----

const setAction = (sessionId: string, itemId: string, action: RowAction | null) => change(sessionId, (q) => ({ actions: action ? { ...q.actions, [itemId]: action } : without(q.actions, itemId) }));
const setProblem = (sessionId: string, itemId: string, problem: string | null) => change(sessionId, (q) => ({ problems: problem ? { ...q.problems, [itemId]: problem } : without(q.problems, itemId) }));
const itemOf = (sessionId: string, itemId: string) => listOf(viewOf(sessionId))?.items.find((i) => i.id === itemId);

/** Returns whether the cloud did it. */
async function act(sessionId: string, itemId: string, kind: RowAction["kind"], again?: RowAction): Promise<boolean> {
  const queue = listOf(viewOf(sessionId));
  if (!queue || !itemOf(sessionId, itemId) || queue.actions[itemId]?.state === "sending") return false;
  /** The queue is switched off, or the task is paused: a message can only be deleted, and its row says so. */
  const refused = () => kind !== "delete" && (!queueOf(sessionId) || !!viewOf(sessionId)?.pause);
  if (refused()) return false;
  // One stop at a time: until it is answered nobody knows which turn runs.
  if (kind === "now" && isStopping(queue)) return false;
  const operation = again?.operation ?? crypto.randomUUID();
  setAction(sessionId, itemId, { kind, operation, state: "sending" });
  setProblem(sessionId, itemId, null);
  setNote(sessionId, null);
  const over = () => {
    const stopped = listOf(viewOf(sessionId))?.actions[itemId]?.stopped;
    setAction(sessionId, itemId, null);
    return stopped === true;
  };
  // The list is read before the answer is here, and the message may have left it by then.
  let pressed = false;
  const unsubscribe = useStore.subscribe((s) => void (pressed ||= s.views[sessionId]?.cloudQueue?.actions[itemId]?.stopped === true));
  try {
    const { sent } = await api.queueChange(sessionId, itemId, kind === "delete" ? { kind } : { kind: "send", now: kind === "now" }, operation, !!again);
    if ((over() || pressed) && kind !== "delete") await stopAgain(sessionId);
    if (sent) setNote(sessionId, TEXTS.already);
    else if (kind === "delete") change(sessionId, ({ items }) => ({ items: items.filter((i) => i.id !== itemId) }));
    return !sent;
  } catch (e) {
    const code = codeOf(e);
    if (refused()) return false;
    if (unanswered(e) === operation) {
      setAction(sessionId, itemId, { kind, operation, state: "unsure" });
      setProblem(sessionId, itemId, "Not confirmed. Suneiro Cloud didn't answer. Trying again is safe.");
      return false;
    }
    over();
    if (code === "queue_item_sent") setNote(sessionId, TEXTS.already);
    else if (code === "queue_item_editing") setProblem(sessionId, itemId, itemOf(sessionId, itemId)?.editingUntil ? null : TEXTS.elsewhere);
    else if (code !== "queue_item_not_found") {
      usePlanStore.getState().noteError(e);
      setProblem(sessionId, itemId, kind === "delete" ? "This message can't be deleted right now. Try again." : `Not sent. ${sendProblem(e).reason}`);
    }
    return false;
  } finally {
    unsubscribe();
  }
}

export const sendItem = (sessionId: string, itemId: string) => act(sessionId, itemId, "send");
export async function sendItemNow(sessionId: string, itemId: string) {
  const item = itemOf(sessionId, itemId);
  if (!item) return;
  if (!steers(viewOf(sessionId)) || item.images) return void (await act(sessionId, itemId, "now"));
  // Out of the list first, so that it can't go out twice.
  if (!(await act(sessionId, itemId, "delete"))) return;
  // Without the list nothing would show what becomes of it.
  if (queueOf(sessionId)) await steer(sessionId, item.text);
  else toComposer(sessionId, [{ text: item.text, images: [] }]);
}
export const steers = (view: SessionView | undefined) => view?.capabilities?.steering === true && view.state === "running";
export const deleteItem = (sessionId: string, itemId: string) => act(sessionId, itemId, "delete");
export function tryItemAgain(sessionId: string, itemId: string) {
  const action = listOf(viewOf(sessionId))?.actions[itemId];
  if (action?.state === "unsure") void act(sessionId, itemId, action.kind, action);
}

// ---- Editing ----

const timers = new Map<string, ReturnType<typeof setTimeout>>();
/** The request to hold the message that is on its way: its end must not come before it. */
const holding = new Map<string, Promise<unknown>>();

const editorOf = (sessionId: string) => queueOf(sessionId)?.editor ?? null;
const setEditor = (sessionId: string, editor: QueueEditor | null) => change(sessionId, () => ({ editor }));
/** Only if it is still that one. */
function patchEditor(sessionId: string, editId: string, next: Partial<QueueEditor>) {
  const editor = editorOf(sessionId);
  if (editor?.editId === editId) setEditor(sessionId, { ...editor, ...next });
}
const isChanged = ({ value, before }: QueueEditor) => value.trim() !== before.trim();

function hold(sessionId: string, { itemId, editId, version }: Pick<QueueEditor, "itemId" | "editId" | "version">) {
  const call = within(api.queueEditing(sessionId, itemId, editId, { expectedVersion: version }));
  const mine = call.catch(() => {}).then(() => void (holding.get(sessionId) === mine && holding.delete(sessionId)));
  holding.set(sessionId, mine);
  return call;
}
/** The cloud needn't wait for the end of the two minutes. Without an answer it does. */
async function release(sessionId: string, { itemId, editId }: Pick<QueueEditor, "itemId" | "editId">) {
  await holding.get(sessionId);
  await api.queueEditing(sessionId, itemId, editId, { done: true }).catch(() => {});
  await api.queueRefresh(sessionId).catch(() => {});
}

export async function edit(sessionId: string, itemId: string, second = false): Promise<void> {
  const item = itemOf(sessionId, itemId);
  if (!item || item.now || !queueOf(sessionId) || queueOf(sessionId)?.editor) return;
  const editor: QueueEditor = { itemId, editId: crypto.randomUUID(), version: item.version, before: item.text, value: item.text, images: item.images, state: "opening" };
  if (viewOf(sessionId)?.cloudConnection?.connected === false) return setProblem(sessionId, itemId, TEXTS.cantEdit);
  setProblem(sessionId, itemId, null);
  change(sessionId, () => ({ editor, note: null }));
  try {
    await hold(sessionId, editor);
  } catch (e) {
    if (editorOf(sessionId)?.editId !== editor.editId) return;
    setEditor(sessionId, null);
    const code = codeOf(e);
    // The list is up to date by now.
    if (code === "stale_queue_item" && !second) return edit(sessionId, itemId, true);
    if (code === "queue_item_sent") return setNote(sessionId, TEXTS.already);
    // Its row says that it goes next, or it is gone.
    if (code === "queue_item_sending" || code === "queue_item_not_found") return;
    if (code === "queue_item_editing") return setProblem(sessionId, itemId, itemOf(sessionId, itemId)?.editingUntil ? null : TEXTS.elsewhere);
    setProblem(sessionId, itemId, TEXTS.cantEdit);
    // The cloud may hold it all the same, unless its queue is switched off.
    if (code !== SWITCHED_OFF) return void release(sessionId, editor);
  }
  if (editorOf(sessionId)?.editId !== editor.editId) return;
  patchEditor(sessionId, editor.editId, { state: "open" });
  watch(sessionId);
}

/** While the editor is open: every 30 seconds, and at once when the page is seen again or is back online. */
function watch(sessionId: string) {
  clearTimeout(timers.get(sessionId));
  if (!timers.size) {
    document.addEventListener("visibilitychange", seen);
    window.addEventListener("online", online);
  }
  timers.set(
    sessionId,
    setTimeout(() => void extend(sessionId).finally(() => timers.has(sessionId) && watch(sessionId)), queueTiming.holdEveryMs),
  );
}
function rest(sessionId: string) {
  clearTimeout(timers.get(sessionId));
  if (!timers.delete(sessionId) || timers.size) return;
  document.removeEventListener("visibilitychange", seen);
  window.removeEventListener("online", online);
}
const online = () => [...timers.keys()].forEach(reconnected);
const seen = () => document.visibilityState !== "hidden" && online();
/** The connection to the task is back. */
export function reconnected(sessionId: string) {
  if (!timers.has(sessionId)) return;
  watch(sessionId);
  void extend(sessionId);
}

async function extend(sessionId: string, second = false): Promise<void> {
  const editor = editorOf(sessionId);
  if (!editor || !["open", "elsewhere", "unsure"].includes(editor.state) || holding.has(sessionId)) return;
  try {
    await hold(sessionId, editor);
    if (editorOf(sessionId)?.state === "elsewhere") patchEditor(sessionId, editor.editId, { state: "open" });
  } catch (e) {
    if (editorOf(sessionId)?.editId !== editor.editId || editorOf(sessionId)?.state === "saving") return;
    refusedEdit(sessionId, e);
    // The other window let go of it meanwhile, as the list says by now.
    const item = itemOf(sessionId, editor.itemId);
    if (second || codeOf(e) !== "queue_item_editing" || !item || isEdited(item)) return;
    await holding.get(sessionId);
    return extend(sessionId, true);
  }
}

/** Returns whether the refusal says what became of the message. */
function refusedEdit(sessionId: string, e: unknown): boolean {
  switch (codeOf(e)) {
    case "queue_item_sent":
    case "queue_item_sending":
      late(sessionId, "sent");
      return true;
    case "queue_item_not_found":
      late(sessionId, "deleted");
      return true;
    case "stale_queue_item":
      stale(sessionId);
      return true;
    case "queue_item_editing":
      patchEditor(sessionId, editorOf(sessionId)!.editId, { state: "elsewhere" });
      return true;
  }
  return false;
}

/** Another window saved. The user's text stays, and the next Save is about the new version. */
function stale(sessionId: string) {
  const editor = editorOf(sessionId);
  const item = editor && itemOf(sessionId, editor.itemId);
  if (!editor) return;
  if (!item) return late(sessionId, queueOf(sessionId)!.sent.includes(editor.itemId) ? "sent" : "deleted");
  // It was this window's own Save, whose answer was lost.
  if (editor.save?.unclear && item.text.trim() === editor.save.text) return close(sessionId);
  // The refused answer was faster than the list.
  if (item.version === editor.version) return patchEditor(sessionId, editor.editId, { state: "open" });
  const mine = isChanged(editor);
  setEditor(sessionId, { ...editor, version: item.version, before: item.text, value: mine ? editor.value : item.text, state: "open", save: undefined, problem: undefined, changed: mine });
  void extend(sessionId);
}

/** Too late: a changed text goes into the text box, and nothing is sent. */
function late(sessionId: string, how: "sent" | "deleted") {
  const editor = editorOf(sessionId);
  if (!editor) return;
  rest(sessionId);
  // An answer to Save was lost, and the message went out with the new text.
  const saved = editor.save?.unclear && viewOf(sessionId)?.transcript.items.some((it) => it.kind === "user" && it.text.trim() === editor.save!.text);
  const mine = isChanged(editor) && !(how === "sent" && saved && editor.save!.text === editor.value.trim());
  change(sessionId, () => ({ editor: null, ...(mine ? { note: how === "sent" ? TEXTS.lateSent : TEXTS.lateDeleted } : {}) }));
  if (mine) toComposer(sessionId, [{ text: editor.value.trim(), images: [] }]);
}

/** The list changed, perhaps under the open editor. */
function checkEditor(sessionId: string) {
  const queue = queueOf(sessionId);
  const editor = queue?.editor;
  // While it is being saved, only the answer to that says what happened.
  if (!editor || editor.state === "saving" || editor.state === "opening") return;
  const item = queue!.items.find((i) => i.id === editor.itemId);
  if (!item) return late(sessionId, queue!.sent.includes(editor.itemId) ? "sent" : "deleted");
  if (editor.state === "away") return;
  if (item.version > editor.version) return stale(sessionId);
  if (editor.state === "elsewhere" && !isEdited(item)) void extend(sessionId);
}
export const isEdited = (item: QueueItem) => (item.editingUntil ?? 0) > Date.now();
/** The time of an editor is over, as far as this window knows. No event says so, nor that it was extended: only the list does. */
export const editingOver = (sessionId: string) => void api.queueRefresh(sessionId).catch(() => {});

export const type = (sessionId: string, value: string) => change(sessionId, ({ editor }) => (editor ? { editor: { ...editor, value, problem: undefined } } : {}));

export async function save(sessionId: string) {
  const editor = editorOf(sessionId);
  if (!editor || !["open", "unsure"].includes(editor.state)) return;
  const text = editor.value.trim();
  const again = editor.save?.unclear && editor.save.text === text;
  if (!again && !editor.save?.unclear && !isChanged(editor)) return close(sessionId);
  if (!text && !editor.images) return;
  const operation = again ? editor.save!.operation : crypto.randomUUID();
  const { itemId, editId, version } = editor;
  patchEditor(sessionId, editId, { state: "saving", problem: undefined, changed: false, save: { operation, text } });
  try {
    await holding.get(sessionId);
    await api.queueChange(sessionId, itemId, { kind: "save", prompt: text, expectedVersion: version, editId }, operation, !!again);
    if (editorOf(sessionId)?.editId !== editId) return;
    rest(sessionId);
    setEditor(sessionId, null);
    focusComposer(sessionId);
  } catch (e) {
    if (editorOf(sessionId)?.editId !== editId) return;
    if (unanswered(e) === operation) return patchEditor(sessionId, editId, { state: "unsure", save: { operation, text, unclear: true } });
    patchEditor(sessionId, editId, { state: "open", save: undefined });
    if (!refusedEdit(sessionId, e)) patchEditor(sessionId, editId, { problem: `Not saved. ${codeOf(e) === "queue_full" ? TEXTS.tooLong : sendProblem(e).reason}` });
  } finally {
    // The user has left the chat meanwhile.
    if (!open.has(sessionId)) leave(sessionId);
  }
}

/** Cancel, or nothing to save: the message goes on as it is. */
export function close(sessionId: string) {
  const editor = editorOf(sessionId);
  if (!editor || editor.state === "saving") return;
  rest(sessionId);
  setEditor(sessionId, null);
  void release(sessionId, editor);
}

/** The chats on the screen. */
const open = new Set<string>();
/** The user leaves the chat. A changed text waits for them there, but the message doesn't. */
export function leave(sessionId: string) {
  open.delete(sessionId);
  const editor = editorOf(sessionId);
  if (!editor || editor.state === "saving") return;
  if (editor.state === "opening" || !isChanged(editor)) return close(sessionId);
  rest(sessionId);
  patchEditor(sessionId, editor.editId, { state: "away" });
  void release(sessionId, editor);
}
export function comeBack(sessionId: string) {
  open.add(sessionId);
  const editor = editorOf(sessionId);
  if (editor?.state !== "away") return;
  patchEditor(sessionId, editor.editId, { state: editor.save?.unclear ? "unsure" : "open" });
  watch(sessionId);
  void extend(sessionId);
}
