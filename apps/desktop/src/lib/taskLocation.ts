import type { TaskLocation } from "./api";

/**
 * Where a task runs, in the words every Suneiro client uses (desktop, web, iOS):
 * "Cloud" runs in Suneiro Cloud, "This Mac" runs on your Mac.
 */
export const LOCATION_LABEL: Record<TaskLocation, string> = { cloud: "Cloud", local: "This Mac" };
export const LOCATION_HINT: Record<TaskLocation, string> = { cloud: "Runs in Suneiro Cloud", local: "Runs on your Mac" };
export const LOCATION_DETAIL: Record<TaskLocation, string> = {
  cloud: "A separate checkout in a Suneiro Cloud sandbox. Keeps running when your Mac sleeps.",
  local: "A separate git worktree on your Mac, with the agent logins you already have.",
};

const KEY = "suneiro.taskLocation";

/** The last place a task was started from this device (a per-device convenience). */
export function rememberedLocation(): TaskLocation | null {
  try {
    const value = localStorage.getItem(KEY);
    return value === "cloud" || value === "local" ? value : null;
  } catch {
    return null;
  }
}

export function rememberLocation(location: TaskLocation) {
  try {
    localStorage.setItem(KEY, location);
  } catch {
    /* Per-device convenience. */
  }
}

/**
 * The location a new task starts with: the last choice on this device, otherwise Cloud
 * for a signed-in account whose plan allows cloud work, otherwise this Mac. A remembered
 * Cloud choice falls back to this Mac while signed out, so local work is never blocked.
 */
export function defaultLocation({ connected, planRequired }: { connected: boolean; planRequired: boolean }): TaskLocation {
  const remembered = rememberedLocation();
  if (remembered === "local") return "local";
  if (remembered === "cloud") return connected ? "cloud" : "local";
  return connected && !planRequired ? "cloud" : "local";
}
