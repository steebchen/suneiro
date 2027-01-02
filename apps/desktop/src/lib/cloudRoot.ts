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

export type CloudRootOutgoing = { text: string; state: "sending" | "unclear" | "checking"; note?: string };
type State = {
  /** Whose it is. What belongs to another account is never shown (`useCloudRoot`). */
  account: string | null;
  phase: "closed" | "opening" | "ready" | "missing" | "ended" | "failed";
  view: string | null;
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
const closed = (): Omit<State, "account" | "text"> => ({ phase: "closed", view: null, status: null, transcript: emptyTranscript(), complete: false, stale: false, outgoing: null, choosing: null, review: false, problem: null });
export const useCloudRoot = create<State>(() => ({ account: null, text: "", ...closed() }));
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
/** A model that the user chose, until the chat says it. */
let chosen: { model: string; payer?: string } | null = null;

/** What is under way belongs to the view before. Nothing of the next one waits for it. */
function nextEpoch() {
  clearTimeout(timer);
  log = null;
  tail = Promise.resolve();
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
const follow = (s: App) => {
  const account = cloudRootAccount(s);
  if (get().account === account) return;
  nextEpoch();
  seen = chosen = null;
  reopened = false;
  set({ account, text: "", ...closed() });
  if (!account && s.page === "cloudRoot") useStore.setState({ page: "home" });
};
useStore.subscribe(follow);
follow(useStore.getState());

/** What the cloud says now. A change that wasn't made here is the user's to look at before anything goes out. */
function learn(status: CloudRootStatus) {
  const key = status.consent && keyOf(status.consent);
  if (key) {
    const { model, payer, alwaysAllow } = status.consent!;
    const before = seen ? (JSON.parse(seen) as unknown[]) : null;
    if (!before || (chosen && model === chosen.model && (payer ?? undefined) === chosen.payer && before[2] === alwaysAllow)) seen = key;
  }
  set({ status, review: key ? key !== seen : get().review });
}

export async function openCloudRoot() {
  const account = cloudRootAccount(useStore.getState());
  if (!account || get().account !== account) return;
  const mine = nextEpoch();
  const before = get().outgoing;
  set({ ...closed(), outgoing: before, phase: "opening" });
  let opened: Awaited<ReturnType<typeof api.cloudRootOpen>>;
  try {
    opened = await api.cloudRootOpen();
  } catch (e) {
    if (mine === epoch) set({ phase: "failed", problem: readable(e) });
    return;
  }
  if (mine !== epoch) return;
  if (!opened) return set({ ...closed(), phase: "missing" });
  log = new EventLog(opened.status.chatId, CLOUD_ROOT_ID, () => ({ root: true, agent: "codex" }));
  set({ phase: "ready", view: opened.id, outgoing: opened.unclear === null ? null : { text: opened.unclear, state: "unclear" } });
  // The core lost its key with the sign-in it was sent in. Nobody can ask for it any more.
  if (before && before.state !== "sending" && opened.unclear === null)
    set({ text: joined(before.text, get().text), problem: "Your last message wasn't confirmed, and it can't be checked any more. Look for it in the chat before you send it again." });
  learn(opened.status);
  await readCloudRoot();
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
  if (!status.models) return "Suneiro Cloud doesn't say which model Root has, or who pays for it. Nothing can be sent from here.";
  if (!status.models.offered) return "Root can't answer with this model. Choose another one.";
  if (status.alwaysAllow === null) return "Suneiro Cloud doesn't say whether Always allow is on. Nothing can be sent from here.";
  if (!status.consent) return "Suneiro doesn't know who pays for this model. Choose another one.";
  if (s.review) return "This changed since you last looked. Check it before you send.";
  return null;
}
export const cloudRootTooLong = (text: string) => new TextEncoder().encode(text).length > MAX_BYTES;
export const cloudRootCanSend = (s: State) => cloudRootBlocked(s) === null && !s.outgoing && !!s.text.trim() && !cloudRootTooLong(s.text);

/** The user has looked at what changed. */
export function seenCloudRoot() {
  const { status } = get();
  if (!status?.consent) return;
  seen = keyOf(status.consent);
  set({ review: false });
}

/** One click, one request. `again`: the message without a clear answer, which has its first key. */
export async function sendCloudRoot(again = false) {
  const s = get();
  const text = again ? s.outgoing?.text : s.text;
  if (!text || cloudRootBlocked(s) || (again ? s.outgoing?.state !== "unclear" : !cloudRootCanSend(s))) return;
  const { account, view, status } = s;
  const here = () => get().account === account;
  const mine = epoch;
  set({ outgoing: { text, state: "sending" }, problem: null, ...(again ? {} : { text: "" }) });
  try {
    await api.cloudRootSend(view!, text, status!.consent!, again);
    if (!here()) return;
    await readCloudRoot();
    if (here() && get().outgoing?.state === "sending") set({ outgoing: null });
  } catch (e) {
    if (!here()) return;
    const { outcome } = (e ?? {}) as { outcome?: unknown };
    if (outcome === "refused") set({ outgoing: null, text: joined(text, get().text), problem: readable(e) });
    // Anything else may have arrived. The core keeps its key while this view is open.
    else set({ outgoing: { text, state: "unclear", note: readable(e) } });
    if (mine === epoch) await readCloudRoot();
  }
}

/** Asks for the message without a clear answer. Sends nothing. */
export async function checkCloudRoot() {
  const { outgoing, view } = get();
  if (outgoing?.state !== "unclear" || !view) return;
  const mine = epoch;
  set({ outgoing: { ...outgoing, state: "checking" } });
  const now = await api.cloudRootLookup(view).then(
    (found) => (found ? null : { ...outgoing, note: "Suneiro Cloud doesn't have this message yet. It can still arrive." }),
    (e) => ({ ...outgoing, note: readable(e) }),
  );
  if (mine !== epoch) return;
  set({ outgoing: now });
  await readCloudRoot();
}

export async function chooseCloudRootModel({ id, payer, connect }: RootModelChoice) {
  const s = get();
  if (s.choosing || s.outgoing || connect || !s.view) return;
  const mine = epoch;
  set({ choosing: id, problem: null });
  chosen = { model: id, payer };
  let problem: string | null = null;
  try {
    await api.cloudRootModel(s.view, id, payer ?? null);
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
export function cloudRootModels(s: Pick<State, "status" | "choosing">): (RootModels & { choosing: string | null }) | null {
  const models = s.status?.models;
  if (!models) return null;
  return { models: models.models.filter((m) => !m.connect), model: { id: models.selected, name: models.models.find((m) => m.id === models.selected)?.name ?? null }, offered: models.offered, choosing: s.choosing };
}
