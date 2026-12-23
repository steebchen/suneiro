import { create } from "zustand";
import { api, type ChromeInfo, type CoreEvent } from "./api";

type ChromeState = ChromeInfo & {
  /** chat whose consent question is open */
  asking: string | null;
};

export const useChrome = create<ChromeState>(() => ({ available: false, extensionUrl: null, status: null, asking: null }));

export function handleChromeEvents(events: CoreEvent[]) {
  for (const e of events) if (e.type === "chrome") useChrome.setState({ status: e.status });
}

export async function loadChrome() {
  useChrome.setState(await api.chromeInfo());
}

export async function setChrome(sessionId: string, on: boolean) {
  await api.setChrome(sessionId, on);
  useChrome.setState((s) => ({ asking: s.asking === sessionId ? null : s.asking }));
}
