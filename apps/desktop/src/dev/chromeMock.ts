import type { ChromeStatus, CoreEvent } from "../lib/api";

/** Chrome use for the browser preview: a tab is shared after a moment, then an action waits. */
export function mockChrome(emit: (...events: CoreEvent[]) => unknown) {
  let status: ChromeStatus | null = null;
  let timers: ReturnType<typeof setTimeout>[] = [];
  const change = (next: ChromeStatus | null) => {
    status = next;
    emit({ type: "chrome", status });
  };
  return {
    chrome_info: () => ({ available: true, extensionUrl: null, status }),
    set_chrome: (a: { sessionId: string; on: boolean }) => {
      if (!a.on && status?.sessionId !== a.sessionId) return;
      timers.forEach(clearTimeout);
      timers = [];
      if (!a.on) return void change(null);
      const base: ChromeStatus = { sessionId: a.sessionId, phase: "waiting", origin: null, notice: null, ready: false };
      change(base);
      const shared: ChromeStatus = { ...base, phase: "shared", origin: "http://localhost:3000", ready: true };
      timers = [setTimeout(() => change(shared), 2500), setTimeout(() => change({ ...shared, phase: "approval" }), 5000)];
    },
  };
}
