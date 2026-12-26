import { api } from "../api";
import { actions, useStore } from "../store";

/**
 * Web: the chat list is the cloud's, and other browsers and devices change it too. This tab reads
 * it again when the user comes back to it, and the most recent part every minute while it is visible.
 * An open chat follows its own event stream. While the tab is hidden the list is read only if a task runs that
 * this tab doesn't follow: its agent may ask something. The page of what Root remembers, while it is open, is read at the same times.
 */
export const chatSync = { everyMs: 60_000, atMostEveryMs: 5_000 };

export function startChatSync(): () => void {
  let last = Date.now();
  const read = (recent: boolean) => {
    if ((document.hidden && !recent) || !useStore.getState().cloudAccount?.connected || useStore.getState().startProblem !== null || Date.now() - last < chatSync.atMostEveryMs) return;
    last = Date.now();
    // Out of reach for now: the list stays as it was, and the next look asks again.
    api.cloudRefresh(recent, document.hidden).catch(() => {});
    actions.readRootMemoryAgain();
  };
  const onLook = () => read(false);
  const timer = setInterval(() => read(true), chatSync.everyMs);
  window.addEventListener("focus", onLook);
  document.addEventListener("visibilitychange", onLook);
  return () => {
    clearInterval(timer);
    window.removeEventListener("focus", onLook);
    document.removeEventListener("visibilitychange", onLook);
  };
}
