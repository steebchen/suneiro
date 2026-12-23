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

/** What a call of Suneiro's Chrome tools does, in words; null for every other tool. Agents name them differently. */
export function chromeCallLabel(title: string | undefined, rawInput: any): string | null {
  const tool = /suneiro_computer_(observe|act|stop|permissions)$/.exec(title ?? "")?.[1];
  if (!tool) return null;
  if (tool === "observe") return "Read the shared tab";
  if (tool === "stop") return "Stop sharing the tab";
  if (tool === "permissions") return "Check what it may do in Chrome";
  // Codex wraps the arguments.
  const input = rawInput?.arguments ?? rawInput ?? {};
  const act: Record<string, string> = {
    click: "Click in the shared tab",
    fill: `Enter “${input.text}” in the shared tab`,
    select: `Choose “${input.option}” in the shared tab`,
    press: `Press ${input.key} in the shared tab`,
    scroll: `Scroll ${input.direction} in the shared tab`,
  };
  return act[input.action] ?? "Act in the shared tab";
}

export async function loadChrome() {
  useChrome.setState(await api.chromeInfo());
}

export async function setChrome(sessionId: string, on: boolean) {
  await api.setChrome(sessionId, on);
  useChrome.setState((s) => ({ asking: s.asking === sessionId ? null : s.asking }));
}
