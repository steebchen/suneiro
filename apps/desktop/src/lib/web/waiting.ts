import { create } from "zustand";
import { ROOT_ID } from "../root";
import { actions, readOnlyReason, useStore } from "../store";
import { closeAll, tellOf } from "./notifications";
import { useSignOut } from "./signOut";

/**
 * Web: the questions of all agents that wait for the user, the oldest first. The tab's title and icon, the line on every
 * page (`WaitingLine`) and the notifications come from here, so an answer, the task's end or a sign-out ends them all.
 */
export type Waiting = { requestId: string; sessionId: string; workspaceId: string; /** the task's */ title: string; askedAt: number };
type State = ReturnType<typeof useStore.getState>;

export const useWaiting = create<{
  questions: Waiting[];
  /** The Changes panel is open; on a phone it covers the chat. */
  panel: boolean;
  /** How often a question was opened from elsewhere. */
  opened: number;
}>(() => ({ questions: [], panel: false, opened: 0 }));

function waitingQuestions(s: State): Waiting[] {
  if (!s.ready || s.startProblem !== null || !s.cloudAccount?.connected || useSignOut.getState().state) return [];
  const chats = [
    ...s.workspaces.filter((w) => !readOnlyReason(s, w.id)).flatMap((w) => (s.sessions[w.id] ?? []).map((x) => ({ workspaceId: w.id, sessionId: x.id, title: w.title || x.title || w.name }))),
    ...(s.sessions[ROOT_ID] ?? []).map((x) => ({ workspaceId: ROOT_ID, sessionId: x.id, title: "Root" })),
  ];
  return chats
    .flatMap((chat) => {
      const view = s.views[chat.sessionId];
      if (!view) return [];
      return [...view.permissions.filter((p) => !p.answer), ...view.questions].map(({ requestId, askedAt = 0 }) => ({ requestId, ...chat, askedAt }));
    })
    .sort((a, b) => a.askedAt - b.askedAt);
}

/** The chat on the screen. */
export const chatInView = (s: State) => (s.page === "root" ? ROOT_ID : s.page === "workspace" && s.selectedWorkspace ? (s.selectedSession[s.selectedWorkspace] ?? null) : null);

/** The question is always in view in its chat, above the text box. */
export function openQuestion({ workspaceId }: Pick<Waiting, "workspaceId">) {
  if (workspaceId === ROOT_ID) actions.openRoot();
  else if (useStore.getState().workspaces.some((w) => w.id === workspaceId)) actions.selectWorkspace(workspaceId);
  useWaiting.setState((w) => ({ opened: w.opened + 1 }));
}

const WAITING_TITLE = "Question waiting · Suneiro";
/** No task's title: that would stay in the browser's history. While nothing waits the title is left alone. */
function mark(waits: boolean) {
  if (waits !== (document.title === WAITING_TITLE)) document.title = waits ? WAITING_TITLE : "Suneiro";
  const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  const href = waits ? "/suneiro-mark-waiting.svg" : "/suneiro-mark.svg";
  if (icon && icon.getAttribute("href") !== href) icon.setAttribute("href", href);
}

export function startWaiting(): () => void {
  const now = () => useWaiting.getState().questions;
  const find = (requestId: string) => now().find((q) => q.requestId === requestId);
  const tell = () => void tellOf(now(), (id) => !!find(id), (id) => { const q = find(id); if (q) openQuestion(q); }).catch(() => {});
  const show = (questions: Waiting[]) => {
    if (JSON.stringify(questions) !== JSON.stringify(now())) useWaiting.setState({ questions });
    mark(questions.length > 0);
    tell();
  };
  let seen: unknown[] = [];
  const update = () => {
    const s = useStore.getState();
    const parts = [s.ready, s.startProblem, s.cloudAccount, s.workspaces, s.sessions, s.views, s.repos, useSignOut.getState().state];
    // Most changes of the store are about something else.
    if (parts.every((part, i) => part === seen[i])) return;
    seen = parts;
    show(waitingQuestions(s));
  };
  const stops = [useStore.subscribe(update), useSignOut.subscribe(update)];
  window.addEventListener("focus", tell);
  window.addEventListener("blur", tell);
  document.addEventListener("visibilitychange", tell);
  window.addEventListener("pagehide", closeAll);
  show(waitingQuestions(useStore.getState()));
  return () => {
    for (const stop of stops) stop();
    window.removeEventListener("focus", tell);
    window.removeEventListener("blur", tell);
    document.removeEventListener("visibilitychange", tell);
    window.removeEventListener("pagehide", closeAll);
    show([]);
  };
}
