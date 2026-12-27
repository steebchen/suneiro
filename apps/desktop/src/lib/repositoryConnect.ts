/**
 * Connecting a repository on GitHub, on the web and the Mac: the browser opens the cloud's own page, and this one looks by itself
 * until it is done. Nobody has to come back in time: the link lives 5 minutes, the page it opened another 30.
 */
import { create } from "zustand";
import { api } from "./api";
import { openCloudBrowser } from "./cloudBrowser";
import { type ConsentState, createRepositoryConsent, noRepositoryPolicy, parseConsentStatus } from "./repositoryConsent";
import { IS_WEB } from "./platform";
import { actions, useStore } from "./store";

const POLL_MS = 5_000;
/** How long after the link's end the person can still be done. */
export const AFTER_LINK_MS = 31 * 60_000;

const policy = { ...noRepositoryPolicy };
type Answer = ReturnType<typeof parseConsentStatus>;
let last: Answer | null = null;
const newController = () =>
  createRepositoryConsent(
    policy,
    {
      begin: api.cloudBeginRepositoryConnection,
      status: async (id) => {
        const answer = await api.cloudRepositoryConnection(id);
        last = parseConsentStatus(answer);
        return answer;
      },
      open: openCloudBrowser,
    },
    (state) => useConnection.setState({ state }),
  );
let controller = newController();

/** Where connecting is. It never has the address that was opened. */
export const useConnection = create<{ state: ConsentState }>(() => ({ state: controller.getState() }));

/** Web: brings the person back to what they were writing (`web/consentReturn.ts`). */
const hears = new Set<(answer: Answer | null) => void>();
export const onConnectionEnd = (hear: (answer: Answer | null) => void) => void hears.add(hear);

/** Not waited for any more, though the core still has them. */
const stopped = new Set<string>();
let timer: ReturnType<typeof setInterval> | null = null;
let checking: Promise<void> | null = null;
let subject: string | null | undefined;
const look = () => void checkConnection();

function watch() {
  unwatch();
  subject = useStore.getState().cloudAccount?.subject;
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

/** Opens the browser. Again while it waits: another link, and the one before is forgotten. */
export async function connectRepository() {
  Object.assign(policy, useStore.getState().cloudRepositoryPolicy);
  if (!policy.connections) return;
  await controller.begin(policy.publish ? ["read", "publish"] : ["read"], null);
  if (controller.getState().status === "pending") watch();
}

/** Web, after a reload: the wait goes on. */
export function resumeConnection(consentId: string, ticketExpiresAt: number) {
  Object.assign(policy, useStore.getState().cloudRepositoryPolicy);
  const state = controller.getState();
  if (state.status === "pending" && state.consentId === consentId) return;
  controller.stop();
  controller = newController();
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
  for (const hear of hears) hear(null);
}

/** The screen was closed: how it ended isn't said again next time. A wait goes on. */
export function closeConnection() {
  const { status, busy } = controller.getState();
  if (!busy && status !== "pending") reset();
}

/** One look, which changes nothing in the cloud. */
export function checkConnection(): Promise<void> {
  checking ??= check().finally(() => {
    checking = null;
  });
  return checking;
}

async function check() {
  if (!timer || document.hidden) return;
  if (useStore.getState().cloudAccount?.subject !== subject) return leaveConnection();
  const mine = controller;
  const { ticketExpiresAt } = mine.getState();
  if (Date.now() > (ticketExpiresAt ?? 0) + AFTER_LINK_MS) {
    unwatch();
    mine.expire();
    for (const hear of hears) hear(null);
    return;
  }
  last = null;
  await mine.refresh();
  // Unreachable, or not done yet: it looks again later.
  if (mine !== controller || !last || mine.getState().status === "pending") return;
  const answer: Answer = last;
  unwatch();
  if (answer.status === "active") await actions.loadCloudCatalogs(!IS_WEB);
  if (mine !== controller) return;
  for (const hear of hears) hear(answer);
}

/** The cloud's own page, where repositories are seen and disconnected. */
export const manageRepositories = () => {
  const origin = useStore.getState().cloudRepositoryPolicy.brokerOrigin;
  if (origin) void openCloudBrowser(`${origin}/github/repositories`);
};
