/**
 * Connecting a repository on GitHub, on the web and the Mac: the browser opens the cloud's own page, and this one looks by itself
 * until it is done. Nobody has to come back in time: the link lives 5 minutes, the page it opened another 30.
 */
import { create } from "zustand";
import { api } from "./api";
import { isSafeCloudBrowserUrl } from "./cloud";
import { openCloudBrowser } from "./cloudBrowser";
import { ConnectionChanged, type ConsentState, createRepositoryConsent, noRepositoryPolicy, parseConsentStatus } from "./repositoryConsent";
import { IS_WEB, type PendingTab, platform } from "./platform";
import { actions, toast, useStore } from "./store";

const POLL_MS = 5_000;
/**
 * How long after the link's end the cloud can still say how it ended: 30 minutes in the browser that opened it at the last moment, and
 * 3 to find out about an approval whose own answer was lost. The rest is for clocks. It only waits: no link or right lives longer.
 */
export const AFTER_LINK_MS = 35 * 60_000;

/** Web: how long the cloud has for the address. The Mac's core has its own limit. */
const BEGIN_MS = 45_000;
export const SLOW_MS = 8_000;
/** Web: how long one look may take. The next one asks again. */
const LOOK_MS = 35_000;
const OPENING = "Opening GitHub…";
const CHOOSE = "There you choose what to connect. Your task stays open in the other tab.";
const within = <T>(ms: number, answer: Promise<T>): Promise<T> => {
  if (!IS_WEB) return answer;
  let late: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, fail) => (late = setTimeout(() => fail(new Error("No answer")), ms)));
  return Promise.race([answer, limit]).finally(() => clearTimeout(late));
};

const policy = { ...noRepositoryPolicy };
type Answer = ReturnType<typeof parseConsentStatus>;
/** The tab of the click, until it is on its way (web). */
let tab: PendingTab | null = null;
/** The one-time address that no tab has, until the person opens it. Nowhere but here. */
let address: string | null = null;
const closeTab = () => {
  tab?.close();
  tab = null;
  address = null;
};

/** Whose connection it is. */
const account = () => {
  const { connected, endpoint, subject } = useStore.getState().cloudAccount ?? {};
  return connected ? `${endpoint}\n${subject}` : null;
};
let owner: string | null = null;
/** Right before the address is used: it is still this account's, and the cloud as last read still connects there with what was asked for. */
function stillTrusted(url: string) {
  const now = useStore.getState().cloudRepositoryPolicy;
  const { permissions } = controller.getState();
  if (!isSafeCloudBrowserUrl(url)) return false;
  return owner !== null && account() === owner && now.connections && new URL(url).origin === now.brokerOrigin && (now.publish || !permissions.includes("publish"));
}
/** Web: no answer of the attempt so far counts any more. `release`: nor is anything kept for the way back to it. */
const invalidate = (release: boolean) => void (IS_WEB && api.cloudEndConnection(release).catch(() => {}));
/** Connected, and only the list is still read. A reload meanwhile may look again, so what is kept for the way back stays that long. */
let unsettled = false;
/** The person went on before the list was there: nothing leads back to this one any more. */
const settle = () => void (unsettled && end(null));
/** How the connection that was waited for ended; null: without an answer. */
function end(answer: Answer | null) {
  unsettled = false;
  invalidate(true);
  for (const hear of hears) hear(answer);
}
/** The link was asked for with something that no longer holds. */
function drop() {
  const { consentId } = controller.getState();
  if (consentId) stopped.add(consentId);
  // Where connecting isn't offered any more, no screen is left to say it.
  if (!useStore.getState().cloudRepositoryPolicy.connections) toast("Connecting repositories isn't available right now, so GitHub was not opened.");
  unwatch();
  end(null);
}

async function open(url: string) {
  if (!stillTrusted(url)) {
    drop();
    throw new ConnectionChanged();
  }
  if (platform.kind !== "web") return openCloudBrowser(url);
  const gone = tab?.go(url) ?? false;
  if (gone) tab = null;
  else address = url;
  return gone;
}

const newController = () => {
  const mine = createRepositoryConsent(
    policy,
    {
      begin: async (permissions, ttlSeconds) => {
        const answer = api.cloudBeginRepositoryConnection(permissions, ttlSeconds);
        // Cancelled before it was there: the core may still remember it.
        void answer.then((a) => mine !== controller && stopped.add(String((a as { consentId?: unknown } | null)?.consentId)), () => {});
        return within(BEGIN_MS, answer);
      },
      status: (id) => within(LOOK_MS, api.cloudRepositoryConnection(id)),
      open,
    },
    (state) => useConnection.setState({ state }),
  );
  return mine;
};
/** Not waited for any more, though the core still has them. */
const stopped = new Set<string>();
let controller = newController();

/** Where connecting is. It never has the address that was opened. */
export const useConnection = create<{ state: ConsentState }>(() => ({ state: controller.getState() }));

/** Web: brings the person back to what they were writing (`web/consentReturn.ts`). */
const hears = new Set<(answer: Answer | null) => void>();
export const onConnectionEnd = (hear: (answer: Answer | null) => void) => void hears.add(hear);

let timer: ReturnType<typeof setInterval> | null = null;
/** The look that is on its way, and for which connection: one that hangs never holds up another's. */
let checking: { id: string | null; done: Promise<void> } | null = null;
const look = () => void checkConnection();

function watch() {
  unwatch();
  timer = setInterval(look, POLL_MS);
  window.addEventListener("focus", look);
  document.addEventListener("visibilitychange", look);
}
function unwatch() {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  window.removeEventListener("focus", look);
  document.removeEventListener("visibilitychange", look);
}

/**
 * Opens the browser. Again while it waits: another link, and the one before is forgotten. Call it in the click itself: on the web the
 * tab opens at once with a page of ours, and goes to GitHub when the cloud has given the address. It never stays there without one.
 */
export async function connectRepository() {
  Object.assign(policy, useStore.getState().cloudRepositoryPolicy);
  const { status, consentId } = controller.getState();
  if (!policy.connections || (status === "pending" && !consentId)) return;
  const mine = controller;
  settle();
  closeTab();
  owner = account();
  checking = null;
  const opened = platform.kind === "web" ? platform.openTab!(OPENING, CHOOSE) : null;
  tab = opened;
  const slow = setTimeout(() => opened?.say("This is taking longer than usual. You can keep waiting, or cancel in the Suneiro tab."), SLOW_MS);
  const leave = () => opened?.close();
  window.addEventListener("pagehide", leave);
  try {
    await mine.begin(policy.publish ? ["read", "publish"] : ["read"], null);
  } finally {
    clearTimeout(slow);
    window.removeEventListener("pagehide", leave);
    opened?.close();
    if (tab === opened) tab = null;
  }
  if (mine !== controller) return;
  const { status: now } = mine.getState();
  if (now === "pending") watch();
  // No clear answer, and the one before is forgotten, too: a late one keeps nothing.
  else if (now === "unconfirmed") end(null);
}

/**
 * The tab was blocked or closed: this click opens the address that was kept, or asks for another when that has run out. Until a tab
 * has it, it stays for the next click.
 */
export async function openConnection() {
  if (!address || Date.now() >= (controller.getState().ticketExpiresAt ?? 0)) return connectRepository();
  if (!stillTrusted(address)) {
    closeTab();
    drop();
    return controller.changedMeanwhile();
  }
  const opened = platform.openTab!(OPENING, CHOOSE);
  const gone = opened?.go(address) ?? false;
  if (gone) address = null;
  else opened?.close();
  controller.opened(gone);
}

/** Web, after a reload: the wait goes on. */
export function resumeConnection(consentId: string, ticketExpiresAt: number) {
  Object.assign(policy, useStore.getState().cloudRepositoryPolicy);
  const state = controller.getState();
  if (state.status === "pending" && state.consentId === consentId) return;
  controller.stop();
  controller = newController();
  owner = account();
  checking = null;
  controller.restore({ status: "pending", consentId, ticketExpiresAt, permissions: ["read"] });
  watch();
}

/** Mac, after a restart: what the core still knows of the wait, unless something else happened here since. */
export function resumeStored(value: unknown) {
  const kept = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const { status, consentId, ticketExpiresAt } = kept;
  if (status !== "pending" || typeof consentId !== "string" || typeof ticketExpiresAt !== "number") return;
  if (controller.getState().status !== "idle" || stopped.has(consentId) || Date.now() > ticketExpiresAt + AFTER_LINK_MS) return;
  resumeConnection(consentId, ticketExpiresAt);
  look();
}

function reset() {
  unwatch();
  closeTab();
  checking = null;
  unsettled = false;
  invalidate(false);
  controller.stop();
  controller = newController();
  useConnection.setState({ state: controller.getState() });
}

/** Signed out, or another account: nothing is looked at. After a sign-in that only had run out, the page goes on where it was (`resumeConsentReturn`). */
export const leaveConnection = reset;

/** The person stopped waiting. What they did on GitHub stays as it is. */
export function stopConnecting() {
  const { consentId } = controller.getState();
  if (consentId) stopped.add(consentId);
  reset();
  end(null);
}

/** The screen was closed: how it ended isn't said again next time. A wait goes on. */
export function closeConnection() {
  const { status, busy } = controller.getState();
  if (busy || status === "pending") return;
  settle();
  reset();
}

/** One look, which changes nothing in the cloud. */
export function checkConnection(): Promise<void> {
  const { consentId: id } = controller.getState();
  if (checking?.id === id) return checking.done;
  const look = { id, done: check().finally(() => checking === look && (checking = null)) };
  checking = look;
  return look.done;
}

async function check() {
  if (!timer || document.hidden) return;
  if (account() !== owner) return leaveConnection();
  const mine = controller;
  const { consentId, ticketExpiresAt } = mine.getState();
  // Another link is on its way.
  if (!consentId) return;
  const over = Date.now() > (ticketExpiresAt ?? 0) + AFTER_LINK_MS;
  const answer = await mine.refresh();
  if (mine !== controller || mine.getState().consentId !== consentId) return;
  if (!answer || answer.status === "pending") {
    // Unreachable, or not done yet: it looks again later. This was the last look, which a page that slept needs, too.
    if (!over) return;
    unwatch();
    mine.expire(!answer);
    return end(null);
  }
  unwatch();
  address = null;
  if (answer.status !== "active") {
    end(answer);
    // Ended again before this page looked: the list may have lost some.
    if (answer.reason === "disconnected") await actions.loadCloudCatalogs(true);
    return;
  }
  unsettled = true;
  await actions.loadCloudCatalogs(!IS_WEB);
  // Meanwhile the person may have left, or begun the next one.
  if (mine !== controller || mine.getState().consentId !== consentId) return;
  end(answer);
}

/** The cloud's own page, where repositories are seen and disconnected. */
export const manageRepositories = () => {
  const origin = useStore.getState().cloudRepositoryPolicy.brokerOrigin;
  if (origin) void openCloudBrowser(`${origin}/github/repositories`);
};
