import { create } from "zustand";

/**
 * Web: the browser's notifications for a question that waits. Its own prompt opens only at a click on *Turn on*
 * (`turnOn`), which is offered once, after the first Send in this browser.
 */
const TOLD_KEY = "suneiro.web.notified";
const OFFER_KEY = "suneiro.web.notifyOffer";
/** Held by a tab as long as the user looks at a question there. */
const LOOKING = "suneiro.web.looking";
const REMEMBERED = 200;
/** The version of this browser that allows notifications but can't show one. */
const BROKEN_KEY = "suneiro.web.cantNotify";

const stored = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const store = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {}
};

/** Chrome on Android has the API, but there a page can't show one itself (it throws). Others that do the same are known after the first one. */
const supported = () => typeof Notification !== "undefined" && !/Android/i.test(navigator.userAgent) && stored(BROKEN_KEY) !== navigator.userAgent;
/** Null where the browser can't. */
export function show(title: string, options: NotificationOptions): Notification | null {
  try {
    return new Notification(title, options);
  } catch {
    store(BROKEN_KEY, navigator.userAgent);
    // Settings may be open.
    useOffer.setState({});
    return null;
  }
}
export const permission = (): NotificationPermission | "unsupported" => (supported() ? Notification.permission : "unsupported");
/** Another tab or another window is in front. */
const away = () => document.hidden || !document.hasFocus();

// ---- The offer ----

/** "open": the user sent something and hasn't chosen yet. "closed": they have. */
type Offer = "open" | "closed" | null;
export const readOffer = (): Offer => {
  const kept = stored(OFFER_KEY);
  return kept === "open" || kept === "closed" ? kept : null;
};
export const useOffer = create<{ offer: Offer }>(() => ({ offer: readOffer() }));
const setOffer = (offer: "open" | "closed") => {
  store(OFFER_KEY, offer);
  useOffer.setState({ offer });
};

/** After a Send. */
export function offerNotifications() {
  if (useOffer.getState().offer === null && readOffer() === null && permission() === "default") setOffer("open");
}
export const declineNotifications = () => setOffer("closed");
/** Only from a click: some browsers ignore it otherwise. */
export async function turnOnNotifications() {
  await Notification.requestPermission().catch(() => {});
  setOffer("closed");
}

// ---- One per question ----

export type Told = { requestId: string; title: string };
/** In this tab, also when the browser keeps nothing. */
const told = new Set<string>();
const open = new Map<string, Notification>();
/** The page goes, for example in a reload. Nothing could close them after that, and a click would lead nowhere. */
export const closeAll = () => open.forEach((notification) => notification.close());

/** Once per question in this browser: over reloads, and whichever tab is first. */
async function claim(requestId: string): Promise<boolean> {
  const once = () => {
    let known: unknown = null;
    try {
      known = JSON.parse(stored(TOLD_KEY) ?? "[]");
    } catch {}
    const list = Array.isArray(known) ? known : [];
    if (list.includes(requestId)) return false;
    store(TOLD_KEY, JSON.stringify([...list, requestId].slice(-REMEMBERED)));
    return true;
  };
  return navigator.locks ? navigator.locks.request(TOLD_KEY, once) : once();
}

let stopLooking: (() => void) | null = null;
/** This tab's own lock is given back: it doesn't count when the user has just left. */
let released: Promise<unknown> = Promise.resolve();
function look(looking: boolean) {
  if (!looking) {
    stopLooking?.();
    stopLooking = null;
  } else if (!stopLooking && navigator.locks) {
    const until = new Promise<void>((done) => (stopLooking = done));
    released = navigator.locks.request(LOOKING, { mode: "shared" }, () => until).catch(() => {});
  }
}
const lookedAtElsewhere = async () => !!(await navigator.locks?.query().catch(() => null))?.held?.some((lock) => lock.name === LOOKING);

/** Closes those whose question is over, and tells of the others if the user is elsewhere. `waits`: whether it still does. */
export async function tellOf(questions: Told[], waits: (requestId: string) => boolean, go: (requestId: string) => void) {
  for (const [requestId, notification] of open) {
    if (questions.some((q) => q.requestId === requestId)) continue;
    notification.close();
    open.delete(requestId);
  }
  look(questions.length > 0 && !away());
  if (permission() !== "granted" || !away()) return;
  await released;
  for (const { requestId, title } of questions) {
    if (told.has(requestId) || !away() || (await lookedAtElsewhere()) || told.has(requestId)) continue;
    told.add(requestId);
    if (!(await claim(requestId)) || !waits(requestId)) continue;
    const notification = show("The agent needs your answer", { body: title, tag: requestId });
    if (!notification) return;
    open.set(requestId, notification);
    notification.onclick = () => {
      window.focus();
      notification.close();
      open.delete(requestId);
      go(requestId);
    };
  }
}
