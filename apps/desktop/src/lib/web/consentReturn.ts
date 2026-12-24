import { api } from "../api";
import { onForgetChat, onMoved, onSent } from "../forgetChat";
import { afterConfirmed, storable, type StoredSentDraft } from "../sentDraft";
import { actions, idAfterReload, toast, useStore } from "../store";
import { goBackTo } from "./address";
import { useDeleteChat } from "./deleteChat";
import { LEAVE_KEY } from "./keys";

/**
 * Web: the way back from granting GitHub access. GitHub opens in another tab; this one
 * checks the consent whenever it is looked at (and every few seconds while it is), then
 * refreshes the repository list and reopens the draft the user was writing. The browser
 * may discard this tab meanwhile, so the draft's text and place are kept in
 * sessionStorage until then (the draft itself: `saveDrafts` in phantomTransport.ts).
 */
type Return = {
  /** When this was stored. */
  at?: number;
  subject: string | null;
  consentId: string;
  expiresAt: number;
  /** The unsent draft to go back to, if there is one: the user's own words, or where the sent message it came from is read again. */
  draft: { workspaceId: string; sessionId: string; text: string; sent?: StoredSentDraft } | null;
};

const KEY = "suneiro.web.consentReturn";
const POLL_MS = 5_000;
/** The approval can land a little after the browser ticket ends. */
const GRACE_MS = 60_000;

let current: Return | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let checking: Promise<void> | null = null;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The chat the user was in, if it still has something unsent. */
function unsentDraft(): Return["draft"] {
  const s = useStore.getState();
  const workspaceId = s.selectedWorkspace;
  const sessionId = workspaceId ? s.selectedSession[workspaceId] : undefined;
  if (!workspaceId || !sessionId) return null;
  const text = s.drafts[sessionId] ?? "";
  const started = (s.views[sessionId]?.transcript.items.length ?? 0) > 0;
  const kept = storable({ [sessionId]: text }, s.sentDrafts, { [sessionId]: s.views[sessionId]?.outgoing });
  const sent = kept.sent[sessionId];
  return text.trim() || sent || !started ? { workspaceId, sessionId, text: kept.drafts[sessionId] ?? "", ...(sent ? { sent } : {}) } : null;
}

function stored(): Return | null {
  try {
    return JSON.parse(sessionStorage.getItem(KEY) ?? "null");
  } catch {
    return null;
  }
}

/** The draft as the page before kept it when it went (`pagehide` in billing.ts), if that was later: the user went on writing while GitHub was open. */
function latest(draft: NonNullable<Return["draft"]>, { at = 0, subject }: Return): Pick<NonNullable<Return["draft"]>, "text" | "sent"> {
  try {
    const kept = JSON.parse(sessionStorage.getItem(LEAVE_KEY) ?? "null");
    if (kept?.subject === subject && kept.at >= at) return { text: kept.drafts?.[draft.sessionId] ?? "", sent: kept.sent?.[draft.sessionId] };
  } catch {}
  return draft;
}

/** Written for the page after a reload. */
function save({ draft, ...waiting }: Return) {
  const s = useStore.getState();
  const reloaded = draft && { ...draft, workspaceId: idAfterReload(s, draft.sessionId, draft.workspaceId), sessionId: idAfterReload(s, draft.sessionId) };
  sessionStorage.setItem(KEY, JSON.stringify({ ...waiting, at: Date.now(), draft: reloaded }));
}

onForgetChat(({ workspaceId }) => {
  if (current?.draft?.workspaceId !== workspaceId) return;
  current = { ...current, draft: null };
  save(current);
});

// Sent while GitHub was open: the message is the cloud's now.
onSent((sessionId, confirmed) => {
  if (current?.draft?.sessionId !== sessionId) return;
  const { workspaceId, text, sent } = current.draft;
  current = { ...current, draft: { workspaceId, sessionId, ...(confirmed ? afterConfirmed(text, sent, confirmed) : { text: "" }) } };
  save(current);
});

// After a reload this comes before `resumeConsentReturn`.
onMoved(({ sessionId }, taskId) => {
  const waiting = current ?? stored();
  if (waiting?.draft?.sessionId !== sessionId) return;
  const next = { ...waiting, draft: { ...waiting.draft, workspaceId: taskId, sessionId: taskId } };
  if (current) current = next;
  save(next);
});

const onLook = () => void checkConsentReturn();

function watch(next: Return) {
  stop();
  current = next;
  timer = setInterval(onLook, POLL_MS);
  window.addEventListener("focus", onLook);
  document.addEventListener("visibilitychange", onLook);
}

/** A grant is open on GitHub, so the kept drafts are still needed. */
export const consentPending = () => current !== null;

/** Stops waiting (approved, declined, expired, cancelled or signed out). */
export function stop() {
  current = null;
  try {
    sessionStorage.removeItem(KEY);
  } catch {}
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  window.removeEventListener("focus", onLook);
  document.removeEventListener("visibilitychange", onLook);
}

/** The user signed out: no text they wrote and didn't send stays, in storage or in the page. */
export function forgetUnsent() {
  stop();
  actions.eraseUnsent();
  useDeleteChat.setState({ target: null });
}

/** GitHub is opening for this consent: remember the draft and wait for the approval. */
export function waitForConsent(consentId: string, ticketExpiresAt: number | null) {
  if (current?.consentId === consentId) return;
  const next: Return = {
    subject: useStore.getState().cloudAccount?.subject ?? null,
    consentId,
    expiresAt: ticketExpiresAt ?? Date.now() + 30 * 60_000,
    draft: unsentDraft(),
  };
  watch(next);
  try {
    save(next);
  } catch {}
}

/** After a reload while the consent was open: the draft is back, and the wait goes on. */
export async function resumeConsentReturn() {
  const saved = stored();
  if (!saved || !uuid.test(String(saved.consentId)) || !(saved.expiresAt + GRACE_MS > Date.now())) return stop();
  const account = await api.cloudAccount();
  // Signed out for now: the sign-in reloads this tab, and the wait resumes then.
  if (!account.connected) return;
  if (account.subject !== saved.subject) return stop();
  watch(saved);
  const draft = saved.draft;
  if (draft && useStore.getState().workspaces.some((w) => w.id === draft.workspaceId)) {
    if (!useStore.getState().drafts[draft.sessionId]) {
      const { text, sent } = latest(draft, saved);
      if (text && !sent?.pending) actions.setDraft(draft.sessionId, text);
      if (sent) void actions.bringBackSent(draft.sessionId, sent, text);
    }
    goBackTo(() => actions.selectWorkspace(draft.workspaceId));
  }
  await checkConsentReturn();
}

/** One read-only status check; on approval, refreshes the repositories and reopens the draft. */
export function checkConsentReturn(): Promise<void> {
  checking ??= check().finally(() => {
    checking = null;
  });
  return checking;
}

async function check() {
  const waiting = current;
  if (!waiting || document.hidden) return;
  if (Date.now() > waiting.expiresAt + GRACE_MS) return stop();
  const answer = (await api.cloudRepositoryConnection(waiting.consentId).catch(() => null)) as { status?: string; selection?: { repository?: { label?: string } } } | null;
  // Unreachable or still pending: look again later. A status check never repeats the request.
  if (current !== waiting || !answer || answer.status === "pending") return;
  stop();
  if (answer.status !== "active") return;
  await actions.loadCloudCatalogs();
  const s = useStore.getState();
  const draft = waiting.draft;
  const back = !!draft && s.page === "settings" && s.workspaces.some((w) => w.id === draft.workspaceId);
  if (back) actions.selectWorkspace(draft.workspaceId);
  const label = answer.selection?.repository?.label;
  toast(`GitHub access granted. ${label ? `${label} is` : "The repository is"} now in your repository list.`, "info");
}
