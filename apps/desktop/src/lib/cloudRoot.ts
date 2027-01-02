import { create } from "zustand";
import { api, type CloudRootConsent, type CloudRootStatus, type CoreEvent, type RootModelChoice, type RootModels } from "./api";
import { EventLog } from "./phantomEvents";
import { IS_WEB } from "./platform";
import { customerText } from "./plans";
import { useStore } from "./store";
import { applyEvents, emptyTranscript, type Transcript } from "./transcript";

/**
 * Mac: Root in Suneiro Cloud, in a store of its own. Nothing of it is in the app's store, where the Root of this Mac is a session with the id
 * `root`, and nothing is kept on the disk. The core holds the chat's place and the key of a message (cloud/root_view.rs); every call names
 * the view it gave, and what comes back for an earlier one is dropped here (`epoch`). Leaving the page drops the transcript: opening reads it
 * again from its first event, without what was deleted since. Only reading happens by itself, and only while the page is open.
 */
export const CLOUD_ROOT_ID = "cloud-root";
const MAX_BYTES = 32_768;
const POLL = { running: 2_000, idle: 15_000 };

/** `operation`: its key. An answer counts only for the message that has it. `lost`: the core can't ask for it any more, and only the user can look. */
export type CloudRootOutgoing = { operation: string; text: string; state: "sending" | "unclear" | "checking" | "lost"; note?: string };
type State = {
  /** Whose it is. What belongs to another account is never shown (`useCloudRoot`). */
  account: string | null;
  phase: "closed" | "opening" | "ready" | "missing" | "ended" | "failed";
  view: string | null;
  /** Root's model can be read and chosen (`features.rootModels`), as the app last read it. */
  choice: boolean;
  status: CloudRootStatus | null;
  transcript: Transcript;
  /** Every event was read, and the state after them. */
  complete: boolean;
  /** The last read failed: what is shown may be old, so nothing is sent. */
  stale: boolean;
  text: string;
  outgoing: CloudRootOutgoing | null;
  choosing: string | null;
  /** Who answers, who pays or Always allow changed without a click here: the user looks first. */
  review: boolean;
  problem: string | null;
};
const closed = (): Omit<State, "account" | "text" | "choice"> => ({ phase: "closed", view: null, status: null, transcript: emptyTranscript(), complete: false, stale: false, outgoing: null, choosing: null, review: false, problem: null });
export const useCloudRoot = create<State>(() => ({ account: null, text: "", choice: false, ...closed() }));
const get = useCloudRoot.getState;
const set = useCloudRoot.setState;

type App = ReturnType<typeof useStore.getState>;
export const cloudRootAccount = ({ cloudAccount: a }: Pick<App, "cloudAccount">): string | null => (!IS_WEB && a?.connected && a.subject ? JSON.stringify([a.endpoint, a.subject]) : null);
/** The account has Root in the cloud, by what the app has read of it anyway. */
export const hasCloudRoot = (s: Pick<App, "cloudAccount" | "cloudFeatures">) => cloudRootAccount(s) !== null && s.cloudFeatures.root === true;

let epoch = 0;
let log: EventLog | null = null;
let tail: Promise<void> = Promise.resolve();
let timer: ReturnType<typeof setTimeout> | undefined;
/** Opened again by itself once; the next time the user does it. */
let reopened = false;
/** What the user has seen a message go out under. */
let seen: string | null = null;
/** This account's chat was first read while its model wasn't shown: the user says OK once it is, however often the chat was opened since. */
let unseen = false;
/** A model that the user chose and the cloud took, until the chat says it. Only in the view it was chosen in. */
let chosen: { model: string; payer?: string } | null = null;

/** What is under way belongs to the view before. Nothing of the next one waits for it. */
function nextEpoch() {
  clearTimeout(timer);
  log = null;
  tail = Promise.resolve();
  chosen = null;
  return ++epoch;
}

const joined = (first: string, then: string) => (then ? `${first}\n\n${then}` : first);
const keyOf = ({ model, payer, alwaysAllow }: CloudRootConsent) => JSON.stringify([model, payer ?? null, alwaysAllow]);
/** Without the cloud's code and status; its own words are never in an error of the core. */
const readable = (error: unknown) =>
  customerText(String((error as { message?: unknown } | null)?.message ?? error))
    .replace(/ \((?:Suneiro Cloud )?[a-z0-9_]+, HTTP \d{3}\)/g, "")
    .replace(/; the command was not accepted\.?$/, ".");

/** Another account, or none: nothing of the one before stays, also not what was typed. */
const follow = (s: App, before?: App) => {
  if (before && s.cloudAccount === before.cloudAccount && s.cloudFeatures === before.cloudFeatures) return;
  const account = cloudRootAccount(s);
  const choice = s.cloudFeatures.rootModels === true;
  if (get().choice !== choice) set({ choice });
  if (get().account === account) {
    // Root is gone for this account: so is the open chat. What the user wrote stays.
    if (!hasCloudRoot(s) && !["closed", "missing"].includes(get().phase)) {
      nextEpoch();
      set({ ...closed(), phase: "missing", outgoing: get().outgoing });
    }
    return;
  }
  nextEpoch();
  seen = null;
  unseen = false;
  reopened = false;
  set({ account, text: "", ...closed() });
  if (!account && s.page === "cloudRoot") useStore.setState({ page: "home" });
};
useStore.subscribe(follow);
follow(useStore.getState());

/** What the cloud says now. A change that wasn't made here is the user's to look at before anything goes out. */
function learn(status: CloudRootStatus) {
  if (!seen && !(get().choice && status.models)) unseen = true;
  const key = status.consent && keyOf(status.consent);
  if (key) {
    const { model, payer, alwaysAllow } = status.consent!;
    const before = seen ? (JSON.parse(seen) as unknown[]) : null;
    // Nothing counts as seen while the model and who pays aren't shown.
    const first = !before && !unseen;
    if (get().choice && (first || (before && chosen && model === chosen.model && (payer ?? undefined) === chosen.payer && before[2] === alwaysAllow))) seen = key;
  }
  set({ status, review: key ? key !== seen : get().review });
}

/** The message with this key, if it is still the one on the screen: another one is none of an old answer's business. */
function settle(operation: string, now: CloudRootOutgoing | null, more: Partial<State> = {}) {
  if (get().outgoing?.operation === operation) set({ outgoing: now, ...more });
}
/** It was not sent: the text is the user's again, before what they have typed since. */
function giveBack({ operation, text }: CloudRootOutgoing, why: string) {
  settle(operation, null, { text: joined(text, get().text), problem: why });
}

export async function openCloudRoot() {
  const account = cloudRootAccount(useStore.getState());
  if (!account || get().account !== account) return;
  if (!hasCloudRoot(useStore.getState())) return set({ ...closed(), phase: "missing", outgoing: get().outgoing });
  const mine = nextEpoch();
  set({ ...closed(), outgoing: get().outgoing, phase: "opening" });
  let opened: Awaited<ReturnType<typeof api.cloudRootOpen>>;
  try {
    opened = await api.cloudRootOpen();
  } catch (e) {
    if (mine === epoch) set({ phase: "failed", problem: readable(e) });
    return;
  }
  if (mine !== epoch) return;
  if (!opened) return set({ ...closed(), phase: "missing", outgoing: get().outgoing });
  log = new EventLog(opened.status.chatId, CLOUD_ROOT_ID, () => ({ root: true, agent: "codex" }));
  set({ phase: "ready", view: opened.id });
  reconcile(opened.unclear, opened.settled);
  learn(opened.status);
  await readCloudRoot();
}

/** What the core knows of the message on the screen. Only its own word ends one: a key that it doesn't have says nothing. */
function reconcile(unclear: { operation: string; text: string } | null, settled: { operation: string; refused: string | null } | null) {
  const { outgoing } = get();
  if (unclear) {
    // Also after a reload of the window, which knows nothing of it.
    if (outgoing?.operation !== unclear.operation) set({ outgoing: { ...unclear, state: "unclear" } });
    else if (outgoing.state !== "unclear") set({ outgoing: { ...outgoing, state: "unclear" } });
    return;
  }
  if (!outgoing) return;
  if (settled?.operation === outgoing.operation) return settled.refused === null ? settle(outgoing.operation, null) : giveBack(outgoing, readable(settled.refused));
  // One that is being sent gets its answer yet. The key of any other went with the sign-in it was sent in.
  if (outgoing.state !== "sending") set({ outgoing: { ...outgoing, state: "lost", note: undefined } });
}

/** The page is closed. What the user typed stays, and a message under way goes on. */
export function closeCloudRoot() {
  nextEpoch();
  set({ ...closed(), outgoing: get().outgoing });
}

/** Everything new, one read at a time. */
export function readCloudRoot(): Promise<void> {
  const mine = epoch;
  clearTimeout(timer);
  return (tail = tail.then(() => readAll(mine)).catch(() => {}));
}
async function readAll(mine: number) {
  const { view } = get();
  if (mine !== epoch || !view || !log) return;
  try {
    for (let more = true; more; ) {
      const page = await api.cloudRootRead(view);
      if (mine !== epoch) return;
      if (page.kind === "ended") return void (await ended());
      more = page.more;
      const events = log.append(page.events);
      // Its cards are only shown: a question would be one to answer here.
      const shown = events.map((e): CoreEvent => (e.type === "question" ? { type: "rootCard", sessionId: e.sessionId, cloudSeq: e.cloudSeq, requestId: e.requestId, schema: e.schema } : e));
      if (shown.length) set({ transcript: applyEvents(get().transcript, shown, "codex") });
      // The state is as new as the last page.
      if (!more) {
        learn(page.status);
        set({ complete: true, ...(get().stale ? { stale: false, problem: null } : {}) });
      }
    }
    reopened = false;
  } catch (e) {
    if (mine === epoch) set({ stale: true, problem: readable(e) });
    return;
  }
  if (mine !== epoch) return;
  const wait = (ms: number) => {
    timer = setTimeout(() => (document.visibilityState === "hidden" ? wait(POLL.idle) : void readCloudRoot()), ms);
  };
  wait(get().status?.running ? POLL.running : POLL.idle);
}
/** The chat was replaced, Root is off or the sign-in is another one. Nothing of it stays on the screen. */
async function ended() {
  nextEpoch();
  const { outgoing } = get();
  set({ ...closed(), phase: "ended", outgoing });
  if (reopened) return;
  reopened = true;
  await openCloudRoot();
}

/** Why no message goes out now, or null. What the cloud doesn't say is never taken for a yes. */
export function cloudRootBlocked(s: State): string | null {
  if (s.phase !== "ready" || !s.complete || !s.status) return "Reading the chat…";
  const { status } = s;
  if (s.stale) return "Suneiro can't tell what this chat would answer with right now. Read it again before you send.";
  if (s.choosing) return "Changing the model…";
  if (status.modelUnclear) return "Suneiro Cloud didn't confirm Root's model. Read the chat again before you send.";
  if (!s.choice || !status.models) return "Suneiro Cloud doesn't say which model Root has, or who pays for it. Nothing can be sent from here.";
  if (!status.models.offered) return "Root can't answer with this model. Choose another one.";
  if (status.alwaysAllow === null) return "Suneiro Cloud doesn't say whether Always allow is on. Nothing can be sent from here.";
  if (!status.consent) return "Suneiro doesn't know who pays for this model. Choose another one.";
  if (s.review) return "This changed since you last looked. Check it before you send.";
  return null;
}
export const cloudRootTooLong = (text: string) => new TextEncoder().encode(text).length > MAX_BYTES;
export const cloudRootCanSend = (s: State) => cloudRootBlocked(s) === null && !s.outgoing && !!s.text.trim() && !cloudRootTooLong(s.text);

/** A change that the user can look at: all of it is known, is as new as the last read, and stands on the screen. */
export const cloudRootCanReview = (s: State) => s.review && s.phase === "ready" && s.complete && !s.stale && !s.choosing && s.choice && !!s.status?.models?.offered && !s.status.modelUnclear && !!s.status.consent;

/** The user has looked at what changed. `shown`: what stood there. */
export function seenCloudRoot(shown: CloudRootConsent) {
  const s = get();
  if (!cloudRootCanReview(s) || keyOf(shown) !== keyOf(s.status!.consent!)) return;
  seen = keyOf(shown);
  unseen = false;
  set({ review: false });
}

/** One click, one request. `again`: the message without a clear answer, which has its first key. */
export async function sendCloudRoot(again = false) {
  const s = get();
  if (cloudRootBlocked(s) || (again ? s.outgoing?.state !== "unclear" : !cloudRootCanSend(s))) return;
  const message: CloudRootOutgoing = { operation: again ? s.outgoing!.operation : crypto.randomUUID(), text: again ? s.outgoing!.text : s.text, state: "sending" };
  const { operation, text } = message;
  const mine = epoch;
  set({ outgoing: message, problem: null, ...(again ? {} : { text: "" }) });
  try {
    await api.cloudRootSend(s.view!, text, s.status!.consent!, operation, again);
    // It stands there until the chat has it.
    if (mine === epoch) await readCloudRoot();
    settle(operation, null);
  } catch (e) {
    if ((e as { outcome?: unknown } | null)?.outcome === "refused") giveBack(message, readable(e));
    // Anything else may have arrived. The core keeps its key for this sign-in.
    else settle(operation, { ...message, state: "unclear", note: readable(e) });
    if (mine === epoch) await readCloudRoot();
  }
}

/** Asks for the message without a clear answer. Sends nothing. */
export async function checkCloudRoot() {
  const { outgoing, view } = get();
  if (outgoing?.state !== "unclear" || !view) return;
  const { operation } = outgoing;
  const mine = epoch;
  set({ outgoing: { ...outgoing, state: "checking" } });
  let note: string;
  try {
    const found = await api.cloudRootLookup(view, operation);
    // These are true whatever was opened meanwhile.
    if (found.state === "sent") {
      if (mine === epoch) await readCloudRoot();
      return settle(operation, null);
    }
    if (found.state === "refused") return giveBack(outgoing, readable(found));
    if (found.state === "lost") return settle(operation, { ...outgoing, state: "lost", note: undefined });
    note = "Suneiro Cloud doesn't have this message yet. It can still arrive.";
  } catch (e) {
    note = readable(e);
  }
  // A view that was opened meanwhile has said more.
  if (get().outgoing?.state === "checking") settle(operation, { ...outgoing, note });
}

/** The user has looked for a message that nobody can ask for any more. */
export function dismissCloudRoot() {
  if (get().outgoing?.state === "lost") set({ outgoing: null });
}

export async function chooseCloudRootModel({ id, payer, connect }: RootModelChoice) {
  const s = get();
  if (s.phase !== "ready" || !s.choice || s.choosing || s.outgoing || connect || !s.view) return;
  const mine = epoch;
  set({ choosing: id, problem: null });
  let problem: string | null = null;
  try {
    await api.cloudRootModel(s.view, id, payer ?? null);
    // Only now, and only here: a change that failed, or that this view never heard of, is for the user to look at.
    if (mine === epoch) chosen = { model: id, payer };
  } catch (e) {
    problem = readable(e);
  }
  if (mine !== epoch) return;
  await readCloudRoot();
  if (mine !== epoch) return;
  chosen = null;
  set({ choosing: null, ...(problem ? { problem } : {}) });
}

/** As the picker of the web's Root has it. A model that needs a connection is set up on the web. */
export function cloudRootModels(s: Pick<State, "status" | "choosing" | "choice">): (RootModels & { choosing: string | null }) | null {
  const models = s.choice ? s.status?.models : null;
  if (!models) return null;
  return { models: models.models.filter((m) => !m.connect), model: { id: models.selected, name: models.models.find((m) => m.id === models.selected)?.name ?? null }, offered: models.offered, choosing: s.choosing };
}
