import { api } from "../api";
import { useStore } from "../store";

/**
 * Web: the chat list is the cloud's, and other browsers and devices change it too. This tab reads
 * it again when the user comes back to it, and the most recent part every minute while it is visible.
 * An open chat follows its own event stream.
 */
export const chatSync = { everyMs: 60_000, atMostEveryMs: 5_000 };

export function startChatSync(): () => void {
  let last = Date.now();
  const read = (recent: boolean) => {
    if (document.hidden || !useStore.getState().cloudAccount?.connected || useStore.getState().startProblem !== null || Date.now() - last < chatSync.atMostEveryMs) return;
    last = Date.now();
    // Out of reach for now: the list stays as it was, and the next look asks again.
    api.cloudRefresh(recent).catch(() => {});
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
