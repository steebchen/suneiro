import { create } from "zustand";
import type { TaskLocation } from "./api";
import type { CurrentPlan, PlanLoad } from "./plans";
import { IS_WEB } from "./platform";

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

/** After a refusal of Suneiro Cloud. The web has no tasks on a Mac. */
export const MAC_KEEPS_WORKING = IS_WEB ? "" : " Tasks on this Mac keep working.";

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

/** Whether Suneiro Cloud can reach one repository (`cloud_repository_access`). */
export type RepoAccess = { state: "checking" } | { state: "authorized" } | { state: "denied"; reason: string } | { state: "unknown" };

/** Last known Cloud access per repository, for the signed-in account; cleared on sign-out. */
export const useRepoAccess = create<{ access: Record<string, RepoAccess>; reset(): void }>((set) => ({
  access: {},
  reset: () => set({ access: {} }),
}));

/**
 * Whether this account can start a Cloud task now.
 * - ready: the app knows it can (signed in, an entitled plan, and the repository reachable when one is given).
 * - blocked: the cloud would refuse (signed out, not invited, no plan, repository unreachable); starting in Cloud is disabled.
 * - neither: the app can't tell (plans not advertised, still checking); Cloud can be picked, never by default.
 */
export type CloudReadiness = { ready: boolean; blocked: boolean; checking: boolean; reason: string | null };

export function cloudReadiness(input: {
  connected: boolean;
  plan: CurrentPlan | null;
  planRequired: boolean;
  inviteRequired: boolean;
  planLoad: PlanLoad;
  repo?: RepoAccess;
}): CloudReadiness {
  const blocked = (reason: string): CloudReadiness => ({ ready: false, blocked: true, checking: false, reason });
  if (!input.connected) return blocked("Sign in to Suneiro Cloud to run tasks there.");
  if (input.inviteRequired) return blocked("Suneiro Cloud isn't open for this account yet.");
  if (input.planRequired) return blocked("This account needs a Cloud plan to start tasks there.");
  if (input.repo?.state === "denied") return blocked(input.repo.reason);
  if (input.planLoad === "idle" || input.planLoad === "loading" || input.repo?.state === "checking")
    return { ready: false, blocked: false, checking: true, reason: "Checking Suneiro Cloud…" };
  const entitled = input.plan !== null && input.plan.status !== "unknown" && input.plan.entitled;
  if (!entitled) return { ready: false, blocked: false, checking: false, reason: "Suneiro Cloud hasn't confirmed that this account can start tasks." };
  if (input.repo?.state === "unknown") return { ready: false, blocked: false, checking: false, reason: "Suneiro Cloud couldn't check this repository." };
  return { ready: true, blocked: false, checking: false, reason: null };
}

/**
 * Whether a new-task dialog may start: never in Cloud when the cloud would refuse, and not
 * while the default could still turn into Cloud (one click on This Mac starts right away).
 */
export function canStart(location: TaskLocation, readiness: CloudReadiness, picked: boolean): boolean {
  if (location === "cloud" && readiness.blocked) return false;
  return picked || !readiness.checking;
}

/**
 * The location a new task starts with: Cloud only when the app knows this account can start
 * a Cloud task now and This Mac wasn't the last choice on this device; otherwise This Mac, so
 * nobody lands on a task the cloud refuses and local work never waits for a sign-in.
 */
export function defaultLocation(readiness: CloudReadiness): TaskLocation {
  if (rememberedLocation() === "local") return "local";
  return readiness.ready ? "cloud" : "local";
}
