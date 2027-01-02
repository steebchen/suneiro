import { api } from "../api";
import { IS_WEB } from "../platform";
import { onForgetChat, onMoved, onSent } from "../forgetChat";
import { afterConfirmed, storable, type StoredSentDraft } from "../sentDraft";
import { actions, idAfterReload, toast, useStore } from "../store";
import { AFTER_LINK_MS, checkConnection, onConnectionEnd, resumeConnection, stopConnecting, useConnection } from "../repositoryConnect";
import { goBackTo } from "./address";
import { useDeleteChat } from "./deleteChat";
import { LEAVE_KEY } from "./keys";

/**
 * Web: the way back from connecting a repository. GitHub opens in another tab, and
 * `repositoryConnect.ts` looks whether it is done; then this reopens the draft the user was writing. The browser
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

let current: Return | null = null;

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

/** A repository is being connected on GitHub, so the kept drafts are still needed. */
export const consentPending = () => current !== null;

function forget() {
  current = null;
  try {
    sessionStorage.removeItem(KEY);
  } catch {}
}

/** Stops waiting (cancelled or signed out). */
export const stop = () => (forget(), stopConnecting());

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
  current = next;
  try {
    save(next);
  } catch {}
}

/** After a reload while the consent was open: the draft is back, and the wait goes on. */
export async function resumeConsentReturn() {
  const saved = stored();
  if (!saved || !uuid.test(String(saved.consentId)) || !(saved.expiresAt + AFTER_LINK_MS > Date.now())) return stop();
  const account = await api.cloudAccount();
  // Signed out for now: the sign-in reloads this tab, and the wait resumes then.
  if (!account.connected) return;
  if (account.subject !== saved.subject) return stop();
  current = saved;
  resumeConnection(saved.consentId, saved.expiresAt);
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

/** One look, which changes nothing in the cloud. */
export const checkConsentReturn = () => checkConnection();

// The browser is open, on whichever screen that was asked for.
useConnection.subscribe(({ state }) => {
  if (IS_WEB && state.status === "pending" && state.consentId) waitForConsent(state.consentId, state.ticketExpiresAt);
});

onConnectionEnd((answer) => {
  const waiting = current;
  forget();
  // Only the end of the one that is waited for: a late answer about an earlier one must not take the drafts of this one.
  if (answer) void api.cloudKeepDrafts(false).catch(() => {});
  if (!waiting || answer?.status !== "active") return;
  const s = useStore.getState();
  const draft = waiting.draft;
  const back = !!draft && s.page === "settings" && s.workspaces.some((w) => w.id === draft.workspaceId);
  if (back) actions.selectWorkspace(draft.workspaceId);
  const usable = answer.repositories.filter((r) => r.visibility !== "private" || s.cloudRepositoryPolicy.privateAvailable);
  if (answer.repositories.length && !usable.length) return;
  toast(`Connected. ${usable.length > 1 ? `${usable.length} repositories are` : usable.length ? `${usable[0].label} is` : "The repository is"} now in your repository list.`, "info");
});
