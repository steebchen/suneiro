import { create } from "zustand";
import { api } from "../api";
import { onAdded, onForgetChat, onMoved, onSent } from "../forgetChat";
import { type CurrentPlan, isOnSale, type PlanId, planKnown, usePlanStore } from "../plans";
import type { ArchiveDays } from "../archive";
import { type Retention, withChatsKept } from "../retention";
import { ROOT_ID } from "../root";
import { afterConfirmed, NEW_TASK, openUntil, storable, type StoredSentDraft, withQueued } from "../sentDraft";
import { actions, idAfterReload, type SessionView, useStore, joined } from "../store";
import { type StoredAdding, unsavedEdit } from "./messageQueue";
import { addingToStore, bringBack } from "./queueActions";
import { goBackTo } from "./address";
import { consentPending } from "./consentReturn";
import { LEAVE_KEY, PLAN_KEY, RESULT_KEY } from "./keys";

/**
 * Web: billing and password pages are hosted elsewhere and open in this same tab. Before
 * leaving, the unsent drafts and the place are kept in sessionStorage; on the way back they
 * return, and the plan is read again until the payment provider's confirmation has reached
 * Suneiro Cloud (a bounded wait). Nothing here states an amount, and a return URL never
 * counts as a payment: only the plan Suneiro Cloud reports does.
 *
 * An ordinary reload keeps unsent text the same way (`pagehide`), without a hosted page to come back from.
 */
export type HostedPage = "checkout" | "portal" | "account";
/** `success`: checkout says it finished. `maybe`: back from checkout without a word. */
type Wait = "success" | "maybe" | "portal";
type Leave = {
  subject: string | null;
  at: number;
  /** The hosted page the user went to; null once they are back, and for an ordinary reload. */
  page: HostedPage | null;
  /** The plan before leaving, to notice a change. */
  before: string;
  workspaceId: string | null;
  /** The user's own words only. Of a message sent before, `sent` has the place it is read from again (also `NEW_TASK`), and of one sent without a clear answer its key. */
  drafts: Record<string, string>;
  sent?: Record<string, StoredSentDraft>;
  /** New messages for the cloud's list that it isn't known to have, with their keys. */
  queue?: Record<string, StoredAdding[]>;
  newTaskRepo: string | null;
};

/** As long as the transport keeps the drafts themselves. */
const LEAVE_TTL_MS = 3_600_000;
export const timing = { pollMs: 3_000, successMs: 60_000, settleMs: 15_000, /** between two reads because the user came back */ focusMs: 10_000 };
/** Replaced in tests. */
export const browser = { assign: (url: string) => location.assign(url) };

export type BillingProblem = { code: string; message: string };
type BillingState = {
  /** A hosted page is being opened. */
  leaving: HostedPage | null;
  problem: BillingProblem | null;
  wait: Wait | null;
  outcome: "active" | "late" | "canceled" | null;
  /** Picked on the website: marked among the plans, nothing more. */
  picked: PlanId | null;
};
export const useBilling = create<BillingState>(() => ({ leaving: null, problem: null, wait: null, outcome: null, picked: null }));

// ---- Words ----

export type PlanWords = {
  title: string;
  detail: string | null;
  /** The billing step that fits: null when Suneiro Cloud reports no plan at all. */
  next: "subscribe" | "manage" | null;
  warn: boolean;
};

export const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });

/** The plan's state in plain words, from what Suneiro Cloud reports and nothing else; `retention` and `archive` are how long it keeps chats. */
export function planWords(plan: CurrentPlan | null, required: boolean, retention: Retention, archive?: ArchiveDays): PlanWords {
  const kept = (text: string) => withChatsKept(text, retention, archive);
  if (!plan)
    return required
      ? { title: "You don't have an active Cloud plan.", detail: kept("Starting a Cloud task needs one."), next: "subscribe", warn: true }
      : { title: "Suneiro Cloud doesn't report a plan for this account.", detail: null, next: null, warn: false };
  if (plan.status === "unknown") return { title: "Suneiro Cloud can't check your plan right now.", detail: "Try again in a moment.", next: "manage", warn: false };
  const end = plan.currentPeriodEnd ? day(plan.currentPeriodEnd) : null;
  switch (plan.status) {
    case "none":
      return { title: "You don't have a Cloud plan.", detail: kept("Starting a Cloud task needs one."), next: "subscribe", warn: true };
    case "canceled":
      return { title: "Your plan has ended.", detail: kept("Starting a Cloud task needs an active plan."), next: "subscribe", warn: true };
    case "past_due":
      return {
        title: "Your last payment failed.",
        detail: plan.entitled ? "You can still start tasks for now. Update your payment method to keep your plan." : kept("You can't start Cloud tasks until it is paid."),
        next: "manage",
        warn: true,
      };
    default:
      if (!plan.entitled || required)
        return { title: "Your plan doesn't allow new Cloud tasks right now.", detail: kept("Its paid time may have run out without a new payment."), next: "manage", warn: true };
      if (plan.cancelAtPeriodEnd)
        return { title: "Your plan is cancelled.", detail: end ? `You can use it until ${end}. It won't renew.` : "You can use it until the paid time runs out. It won't renew.", next: "manage", warn: false };
      if (plan.status === "trialing") return { title: "You are on a trial.", detail: end ? `It runs until ${end}.` : null, next: "manage", warn: false };
      return { title: "Your plan is active.", detail: plan.cancelAtPeriodEnd === false && end ? `It renews on ${end}.` : null, next: "manage", warn: false };
  }
}

const PROBLEMS: Record<string, string> = {
  already_subscribed: "This account already has a subscription. Open Manage billing to change it.",
  payment_open: "An earlier checkout is still open. This does not confirm payment. To avoid paying twice, wait until it closes before subscribing again. Use Check again to see if your plan is active. If this continues, contact support@suneiro.com.",
  no_billing_account: "There is no billing record for this account yet, so there is nothing to manage.",
  unknown_plan: "This plan can't be subscribed to right now.",
  native_sign_in_required: "Billing belongs to a Suneiro account. You are signed in with an API key.",
  billing_unavailable: "Billing isn't available right now. Try again later.",
  unauthorized: "Your sign-in has expired. Sign in again, then retry.",
  draft_not_kept: "This browser can't keep your unsent draft while you are away. Copy it somewhere and clear it, then try again.",
};

/** One sentence per refusal; the server's own text is never shown. */
export function billingProblem(error: unknown): BillingProblem {
  const { code, details } = (error ?? {}) as { code?: unknown; details?: { retryAfterSeconds?: unknown } };
  if (code === "billing_rate_limited") {
    const seconds = details?.retryAfterSeconds;
    const minutes = typeof seconds === "number" && seconds > 0 ? Math.ceil(seconds / 60) : null;
    return { code, message: `Too many billing requests. Try again ${minutes ? `in ${minutes} minute${minutes === 1 ? "" : "s"}` : "in a few minutes"}.` };
  }
  const known = typeof code === "string" && Object.hasOwn(PROBLEMS, code) ? code : null;
  return { code: known ?? "failed", message: known ? PROBLEMS[known] : "The page couldn't be opened. Check your connection and try again." };
}

// ---- Leaving ----

const planKey = () => JSON.stringify(usePlanStore.getState().current);

function read(): Leave | null {
  try {
    const saved: Leave | null = JSON.parse(sessionStorage.getItem(LEAVE_KEY) ?? "null");
    return saved && typeof saved.at === "number" && Date.now() - saved.at < LEAVE_TTL_MS && saved.drafts && typeof saved.drafts === "object" ? saved : null;
  } catch {
    return null;
  }
}

function snapshot(page: HostedPage | null, before: string): Leave {
  const s = useStore.getState();
  const each = <T,>(of: (view: SessionView) => T) => Object.fromEntries(Object.entries(s.views).map(([id, view]) => [id, of(view)]));
  // One that came from a sent message is stored as a queued one is: only the place of what it came from.
  const queued = each(({ queued, outgoing, cloudQueue }) => (outgoing?.sent && outgoing.state !== "accepted" ? [{ ...outgoing, at: openUntil(outgoing) }] : [...queued, ...(cloudQueue?.adding.filter((a) => a.sent && a.state !== "accepted") ?? [])]));
  const unsent = withQueued({ ...s.drafts, ...(s.newTaskDraft ? { [NEW_TASK]: s.newTaskDraft } : {}) }, s.sentDrafts, queued);
  const kept = storable(unsent.drafts, unsent.sent, each((view) => view.outgoing));
  // The cloud has only the old text of a message that is being edited.
  for (const [id, view] of Object.entries(s.views)) {
    const edited = unsavedEdit(view.cloudQueue);
    if (edited) kept.drafts[id] = joined(edited, kept.drafts[id]);
  }
  const reloaded = <T>(all: Record<string, T>) => Object.fromEntries(Object.entries(all).map(([id, value]) => [idAfterReload(s, id), value]));
  const workspace = s.selectedWorkspace;
  return {
    subject: s.cloudAccount?.subject ?? null,
    at: Date.now(),
    page,
    before,
    workspaceId: workspace && idAfterReload(s, s.selectedSession[workspace], workspace),
    drafts: reloaded(kept.drafts),
    sent: reloaded(kept.sent),
    queue: reloaded(addingToStore(s.views)),
    newTaskRepo: s.newTaskRepo,
  };
}

onForgetChat(({ workspaceId, sessionIds }) => {
  const saved = read();
  if (!saved) return;
  sessionStorage.setItem(LEAVE_KEY, JSON.stringify({ ...without(saved, sessionIds), queue: Object.fromEntries(Object.entries(saved.queue ?? {}).filter(([id]) => !sessionIds.includes(id))), workspaceId: [workspaceId, ...sessionIds].includes(saved.workspaceId ?? "") ? null : saved.workspaceId }));
});

// A draft kept until the plan is there was sent before that.
onSent((sessionId, confirmed) => {
  const saved = read();
  if (!saved) return;
  // A chat started in this tab is stored under its task's ID.
  const ids = [sessionId, confirmed?.taskId ?? sessionId];
  const next = without(saved, ids);
  const key = confirmed && ids.find((id) => [saved.sent?.[id]?.pending, saved.sent?.[id]?.message, saved.sent?.[id]?.message?.edits].map((one) => one?.operation).includes(confirmed.operation));
  if (key) {
    const { text, sent } = afterConfirmed(saved.drafts[key], saved.sent![key], confirmed);
    const id = idAfterReload(useStore.getState(), sessionId);
    if (text) next.drafts[id] = text;
    if (sent) next.sent![id] = sent;
  }
  sessionStorage.setItem(LEAVE_KEY, JSON.stringify(next));
});

onAdded((operation) => {
  const saved = read();
  if (!saved?.queue) return;
  const queue = Object.fromEntries(Object.entries(saved.queue).map(([id, all]) => [id, all.filter((a) => a.operation !== operation)]));
  sessionStorage.setItem(LEAVE_KEY, JSON.stringify({ ...saved, queue }));
});

onMoved(({ workspaceId, sessionId }, taskId) => {
  const saved = read();
  if (!saved) return;
  const move = <T,>(kept: Record<string, T> = {}) => Object.fromEntries(Object.entries(kept).map(([id, value]) => [id === sessionId ? taskId : id, value]));
  sessionStorage.setItem(LEAVE_KEY, JSON.stringify({ ...saved, workspaceId: saved.workspaceId === workspaceId ? taskId : saved.workspaceId, drafts: move(saved.drafts), sent: move(saved.sent), queue: move(saved.queue) }));
});

function without(saved: Leave, sessionIds: string[]): Leave {
  const rest = <T,>(kept: Record<string, T>) => Object.fromEntries(Object.entries(kept).filter(([id]) => !sessionIds.includes(id)));
  return { ...saved, drafts: rest(saved.drafts), sent: rest(saved.sent ?? {}) };
}

const keepsText = ({ drafts, sent, queue }: Leave) => Object.keys({ ...drafts, ...sent, ...queue }).length > 0;

async function keep(next: Leave) {
  await api.cloudKeepDrafts(true);
  sessionStorage.setItem(LEAVE_KEY, JSON.stringify(next));
}

/** The drafts are safe in the page again: nothing stays in sessionStorage. */
async function forget() {
  sessionStorage.removeItem(LEAVE_KEY);
  if (!consentPending()) await api.cloudKeepDrafts(false);
}

let leaves = 0;
async function leave(page: HostedPage, target: () => Promise<string>) {
  if (useBilling.getState().leaving) return;
  waits++;
  const id = ++leaves;
  useBilling.setState({ leaving: page, problem: null, wait: null, outcome: null });
  try {
    const url = await target();
    const next = snapshot(page, planKey());
    await keep(next).catch(() => {
      if (keepsText(next)) throw { code: "draft_not_kept" };
    });
    browser.assign(url);
    // Normally this page is gone by then.
    setTimeout(() => id === leaves && useBilling.setState({ leaving: null }), 10_000);
  } catch (e) {
    useBilling.setState({ leaving: null, problem: billingProblem(e) });
  }
}

export const openCheckout = (planId: PlanId) => leave("checkout", () => api.cloudBillingCheckout(planId));
export const openPortal = () => leave("portal", () => api.cloudBillingPortal());
/** The hosted reset page: it emails a link, and the user signs in again with the new password. */
export const openPasswordPage = () => leave("account", () => api.cloudForgotPasswordUrl());

// ---- Coming back ----

/**
 * Takes the billing result out of the app's address (`?checkout=success|canceled`,
 * `?billing=return`), and the plan picked on the website (`?plan=<id>`; an unknown one is ignored).
 * Kept until the user is signed in; true when there was one of them.
 */
export function noteReturn(url: URL): boolean {
  const plan = url.searchParams.get("plan");
  if (isOnSale(plan))
    try {
      sessionStorage.setItem(PLAN_KEY, plan);
    } catch {}
  const checkout = url.searchParams.get("checkout");
  const result = checkout === "success" || checkout === "canceled" ? checkout : url.searchParams.get("billing") === "return" ? "portal" : null;
  if (!result) return plan !== null;
  try {
    sessionStorage.setItem(RESULT_KEY, result);
  } catch {}
  return true;
}

/** `archived`: chats that are not in the store until they are opened. */
function restore(saved: Leave, archived: Set<string>) {
  const s = useStore.getState();
  // Root's chat comes with the account, a moment later.
  const open = (sessionId: string) => (!!s.views[sessionId] || sessionId === ROOT_ID || archived.has(sessionId)) && !s.drafts[sessionId];
  const { drafts, sent = {} } = saved;
  // One that may have been sent is not an unsent draft until the cloud was asked.
  for (const [sessionId, text] of Object.entries(drafts)) if (open(sessionId) && !sent[sessionId]?.pending) actions.setDraft(sessionId, text);
  for (const [sessionId, one] of Object.entries(sent)) if (open(sessionId)) void actions.bringBackSent(sessionId, one, drafts[sessionId]);
  for (const [sessionId, all] of Object.entries(saved.queue ?? {})) if (all.length && (s.views[sessionId] || archived.has(sessionId))) bringBack(sessionId, all);
  if (saved.workspaceId && s.workspaces.some((w) => w.id === saved.workspaceId)) goBackTo(() => actions.selectWorkspace(saved.workspaceId!));
  if (saved.newTaskRepo && s.repos.some((r) => r.id === saved.newTaskRepo)) {
    useStore.setState({ newTaskRepo: saved.newTaskRepo });
    if (saved.sent?.[NEW_TASK]) void actions.bringBackSent(NEW_TASK, saved.sent[NEW_TASK]);
  }
}

/** On start: continues after a hosted page or a reload. */
export async function resumeBilling() {
  watch();
  const result = sessionStorage.getItem(RESULT_KEY);
  const plan = sessionStorage.getItem(PLAN_KEY);
  if (!read() && !result && !plan) return;
  const account = await api.cloudAccount();
  // Signed out meanwhile: the sign-in reloads this tab, and this continues then.
  if (!account.connected) return;
  const archived = await api.listAllWorkspaces().catch(() => []);
  sessionStorage.removeItem(RESULT_KEY);
  sessionStorage.removeItem(PLAN_KEY);
  // Read only now: a message may have been confirmed meanwhile.
  const saved = read();
  const mine = saved?.subject === account.subject ? saved : null;
  if (mine) {
    restore(mine, new Set(archived.filter((w) => w.status === "archived").map((w) => w.id)));
    sessionStorage.setItem(LEAVE_KEY, JSON.stringify({ ...mine, page: null }));
  } else await forget();
  const picked = isOnSale(plan) ? plan : null;
  const back = !!result || mine?.page === "checkout" || mine?.page === "portal";
  const page = back || picked ? "billing" : mine?.page === "account" ? "account" : null;
  if (!page) return;
  useBilling.setState({ picked });
  // The browser's Back button from the hosted page leads to a task's address again: that stays open, and the plan is read all the same.
  goBackTo(() => useStore.setState({ page }));
  // The website's link only opens the page, which reads the plan itself. It never starts a checkout.
  if (!back) return;
  if (result === "canceled") {
    useBilling.setState({ outcome: "canceled" });
    await actions.readPlan();
  } else await waitForPlan(result === "success" ? "success" : result === "portal" || mine?.page === "portal" ? "portal" : "maybe", mine?.before);
}

let waits = 0;
/** Reads the plan until it is what the user came back for, for a limited time. */
export async function waitForPlan(wait: Wait, before?: string) {
  const id = ++waits;
  useBilling.setState({ leaving: null, problem: null, wait, outcome: null });
  const saved = read();
  if (saved?.page) sessionStorage.setItem(LEAVE_KEY, JSON.stringify({ ...saved, page: null }));
  const until = Date.now() + (wait === "success" ? timing.successMs : timing.settleMs);
  for (;;) {
    await actions.readPlan();
    if (id !== waits) return;
    const { current } = usePlanStore.getState();
    const active = !!current && current.status !== "unknown" && current.entitled;
    const settled = wait === "portal" ? planKey() !== before : active;
    if (settled || Date.now() >= until || !useStore.getState().cloudAccount?.connected) {
      useBilling.setState({ wait: null, outcome: wait === "portal" ? null : active ? "active" : wait === "success" ? "late" : null });
      if (active) await forget();
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, timing.pollMs));
    if (id !== waits) return;
  }
}

let watching = false;
let lastRead = 0;
function watch() {
  if (watching) return;
  watching = true;
  // Reloading must not lose what was not sent, nor the way back while the plan is still missing.
  window.addEventListener("pagehide", () => {
    const s = useStore.getState();
    // Signed out, there is nothing to keep; and what was kept before the sign-in expired belongs to an account this page no longer knows.
    if (!s.cloudAccount?.connected) return;
    const saved = read();
    const next = snapshot(saved?.page ?? null, saved?.before ?? planKey());
    if (!saved && !keepsText(next)) return;
    // The next page opens a chat only for a user who was in one, or on the way back to it.
    const inChat = s.page === "workspace" || (!!saved && (s.page === "billing" || s.page === "account"));
    void keep(inChat ? next : { ...next, workspaceId: null }).catch(() => {});
  });
  // The browser's Back button can bring this very page back from the hosted one.
  window.addEventListener("pageshow", (e) => {
    const { leaving } = useBilling.getState();
    if (!e.persisted || !leaving) return;
    if (leaving === "account") useBilling.setState({ leaving: null });
    else void waitForPlan(leaving === "portal" ? "portal" : "maybe", read()?.before);
  });
  // A plan bought or ended in another tab, on another device or with its last paid day.
  const back = () => {
    if (document.hidden || !useStore.getState().cloudAccount?.connected || useBilling.getState().wait || Date.now() - lastRead < timing.focusMs) return;
    if (useStore.getState().page !== "billing" && !planKnown(usePlanStore.getState())) return;
    lastRead = Date.now();
    void actions.readPlan();
  };
  window.addEventListener("focus", back);
  document.addEventListener("visibilitychange", back);
}
