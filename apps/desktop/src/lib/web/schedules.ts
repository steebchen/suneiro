import { api } from "../api";
import type { ScheduleLimits } from "../schedule";
import { errorText } from "./errorText";

/** Web: the schedules of Suneiro Cloud (`/v1/schedules`): what the service sends, and its codes in words. It works out every time itself. */
export type When = { kind: "once"; at: string } | { kind: "every"; hours: number; from?: string } | { kind: "daily"; time: string; days?: number[] } | { kind: "cron"; line: string };
export type ScheduleRun = { id: string; plannedAt: string; late?: true; status: "waiting" | "started" | "done" | "failed" | "skipped"; code?: string; taskId?: string; taskGone?: true; startedAt?: string; endedAt?: string; seconds?: number; result?: string; posted?: true };
export type Schedule = {
  id: string; version: number; status: "active" | "paused" | "ended"; code?: string; name: string; repositoryId: string; repository: string; branch: string | null; prompt: string;
  when: When; words: string; timeZone: string; until?: string; run: { kind: "new" | "same"; taskId?: string }; nextAt?: string; lastRun?: ScheduleRun;
};
export type ScheduleInput = { name?: string; repositoryId: string; prompt: string; when: When; timeZone: string; until?: string | null; run: { kind: "new" | "same"; taskId?: string } };
type List = { schedules: Schedule[]; runsToday: number; dayEndsAt: string };
type One = { schedule: Schedule; runs: ScheduleRun[]; nextCursor?: string | null; month?: { runs: number; seconds: number } };
export type Preview = { next: string[]; words: string };

/** A change whose answer was lost keeps its key: the same click again must not make a second schedule or run. */
const keys = new Map<string, string>();
const refused = (error: unknown) => {
  const status = Number((error as { status?: unknown } | null)?.status) || 0;
  return status >= 400 && status < 500 && status !== 408;
};
async function change<T>(method: string, path: string, body: unknown): Promise<T> {
  const what = JSON.stringify([method, path, body]);
  const key = keys.get(what) ?? crypto.randomUUID();
  keys.set(what, key);
  try {
    const answer = await api.schedules<T>(method, path, body, key);
    keys.delete(what);
    return answer;
  } catch (error) {
    if (refused(error)) keys.delete(what);
    throw error;
  }
}
const at = (id: string, more = "") => `/${encodeURIComponent(id)}${more}`;
export const schedules = {
  list: () => api.schedules<List>("GET", ""),
  one: (id: string, cursor?: string) => api.schedules<One>("GET", at(id, cursor ? `?cursor=${encodeURIComponent(cursor)}` : "")),
  preview: (when: When, timeZone: string, until?: string | null) => api.schedules<Preview>("POST", "/preview", { when, timeZone, ...(until ? { until } : {}) }),
  create: (input: ScheduleInput) => change<{ schedule: Schedule }>("POST", "", input).then((a) => a.schedule),
  save: ({ id, version }: Schedule, input: Partial<ScheduleInput> | { paused: boolean }) => change<{ schedule: Schedule }>("PATCH", at(id), { ...input, expectedVersion: version }).then((a) => a.schedule),
  runNow: (id: string) => change<{ run: ScheduleRun }>("POST", at(id, "/run"), {}).then((a) => a.run),
  remove: (id: string) => change<unknown>("DELETE", at(id), {}),
};

// ---- Words ----

export const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
/** A time in the schedule's own zone, which is named where it isn't the browser's. */
export function timeIn(iso: string | undefined, timeZone: string): string {
  if (!iso || Number.isNaN(Date.parse(iso))) return "";
  const text = new Date(iso).toLocaleString(undefined, { timeZone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  return timeZone === browserZone() ? text : `${text} (${timeZone})`;
}
export const minutes = (seconds: number | undefined) => (typeof seconds !== "number" ? "" : seconds < 60 ? "under 1 min" : `${Math.round(seconds / 60)} min`);

const some = (n: number | undefined, words: (n: number) => string, otherwise: string) => (n ? words(n) : otherwise);
const RUN: Record<string, (l: ScheduleLimits) => string> = {
  still_working: () => "Skipped: the run before was still working.",
  no_place: () => "Skipped: no place was free in time.",
  task_busy: () => "Skipped: its task was in use.",
  day_limit: (l) => some(l.runsPerDay, (n) => `Skipped: your ${n} scheduled runs of the day were used.`, "Skipped: your scheduled runs of the day were used."),
  plan_limit: () => "Skipped: the turns, minutes or model requests of your plan were used up.",
  service_day: () => "Skipped: Suneiro Cloud was full for the day.",
  source_unavailable: () => "Skipped: GitHub gave no answer.",
  no_answer: () => "Skipped: Suneiro Cloud couldn't start a task at that time.",
  schedule_off: () => "Skipped: the schedule was paused or deleted before the run started.",
  start_failed: () => "Failed: the cloud computer didn't start.",
  task_failed: (l) => some(l.runRequests, (n) => `Failed: the task stopped with an error, or used its ${n} model requests.`, "Failed: the task stopped with an error."),
  time_limit: (l) => some(l.runMinutes, (n) => `Failed: the task reached its ${n} minutes.`, "Failed: the task reached its time limit."),
  branch_missing: () => "Failed: this branch doesn't exist any more.",
  stopped: () => "Stopped by you.",
};
export function runWords({ status, code, result }: ScheduleRun, limits: ScheduleLimits): string {
  if (status === "waiting") return code === "task_busy" ? "Waiting until its task is free" : "Waiting for a free place";
  if (status === "started") return "Working now";
  if (status === "done") return result?.trim().split("\n")[0] || "Done";
  return code && Object.hasOwn(RUN, code) ? RUN[code](limits) : status === "failed" ? "Failed." : "Skipped.";
}

/** Why it is paused, and whether Resume is the way on. */
const PAUSED: Record<string, (l: ScheduleLimits) => string> = {
  user: () => "Paused by you.",
  failing: (l) => `Paused after ${some(l.failuresInARow, (n) => `${n} `, "")}failed runs. Look at the last one before you resume.`,
  plan_ended: () => "Paused because your plan ended.",
  repository_unavailable: () => "Paused because this repository is no longer available.",
  model_unavailable: () => "Paused because its model is no longer offered.",
  owner_away: (l) => `Paused because you haven't opened Suneiro for ${some(l.awayDays, (n) => `${n} days`, "a long time")}.`,
  task_gone: () => "Paused because its task was archived or deleted, or its files are no longer kept. Edit it to begin a new one.",
  storage_full: () => "Paused because your account's storage is full. Delete tasks you no longer need, then resume.",
};
export const pausedWords = (code: string | undefined, limits: ScheduleLimits) => (code && Object.hasOwn(PAUSED, code) ? PAUSED[code](limits) : "Paused.");

export function scheduleProblem(error: unknown, limits: ScheduleLimits, reading = false): string {
  const { code, details = {} } = (error ?? {}) as { code?: string; details?: Record<string, any> };
  switch (code) {
    case "invalid_schedule":
      return details.field === "when" || details.field === "line" ? "This time isn't valid. A cron line looks like this: 0 9 * * 1-5" : "Something in this form isn't valid. Check it and try again.";
    case "schedule_time_over":
      return "This time is already over. Choose a later one.";
    case "schedule_too_often":
      return some(Number(details.minMinutes ?? limits.minMinutes) || undefined, (n) => `Leave at least ${n === 60 ? "an hour" : `${n} minutes`} between two runs.`, "These runs are too close together.");
    case "schedule_too_many_runs":
      return details.allowed && details.wanted ? `Your schedules may run ${details.allowed} times a day together. This one would make it ${details.wanted}.` : "Your schedules would run too often a day.";
    case "schedule_too_many":
      return details.allowed ? `You have ${details.allowed} schedules, paused and ended ones included. Delete one first.` : "You have too many schedules. Delete one first.";
    case "plan_required":
      return "Schedules need a plan. Choose one under Billing.";
    case "schedule_paused":
      return "This schedule is paused. Resume it first.";
    case "schedule_not_found":
      return "This schedule is no longer there.";
    case "stale_schedule":
      return "This schedule was changed in another window. Here is the newest version.";
    case "repository_forbidden":
      return "Your account can't use this repository. Choose another one.";
    case "schedule_changes_rate_limited":
      return "Too many changes. Wait a minute, then try again.";
  }
  if (reading) return "Your schedules couldn't be loaded.";
  return refused(error) ? errorText(error) : "Suneiro Cloud didn't confirm this. Check your connection and try again.";
}
