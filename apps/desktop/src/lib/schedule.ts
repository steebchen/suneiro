import { create } from "zustand";

/** Web: the schedule that made this task (`task.schedule`, docs/WEB.md). `kept`: the user has done something with it since. `asks`: the list says that a question of it is open. */
export type TaskSchedule = { id: string; name: string; kept?: true; asks?: true };

/** What the cloud says about it; undefined for every other task, and from a cloud without schedules. */
export function readSchedule(task: any): TaskSchedule | undefined {
  const { id, name, kept } = task?.schedule ?? {};
  if (typeof id !== "string" || !id || typeof name !== "string") return undefined;
  const asks = Array.isArray(task.pendingRequests) && task.pendingRequests.some((r: any) => r && r.resolvedAt == null && r.response == null);
  return { id, name, ...(kept === true ? { kept: true as const } : {}), ...(asks ? { asks: true as const } : {}) };
}

/** Whether the lists leave the task out by default. One that asks something, or that the user did something with, stands there by itself. */
export const fromSchedule = (schedule: TaskSchedule | undefined, asks: boolean) => !!schedule && !schedule.kept && !schedule.asks && !asks;

const LINE = /^\[Scheduled\] [^\n]*(?:\n\n|$)/;
/** The prompt of a message that a schedule sent, without the service's line for the agent; null for any other message. */
export const scheduledPrompt = (text: string): string | null => (LINE.test(text) ? text.replace(LINE, "") : null);

const KEY = "suneiro.web.scheduledTasks";
const stored = () => {
  try {
    return localStorage.getItem(KEY) === "shown";
  } catch {
    return false;
  }
};
/** The tasks of schedules are shown below the lists; the choice stays on this device. */
export const useScheduledShown = create<{ shown: boolean; toggle: () => void }>((set, get) => ({
  shown: stored(),
  toggle: () => {
    const shown = !get().shown;
    set({ shown });
    try {
      localStorage.setItem(KEY, shown ? "shown" : "hidden");
    } catch {}
  },
}));

/** Why the service paused a schedule, after "The schedule X paused"; the codes are the service's. */
const PAUSED: Record<string, string | ((limits: ScheduleLimits | null) => string)> = {
  failing: (limits) => ` after ${limits?.failuresInARow ? `${limits.failuresInARow} ` : ""}failed runs. Look at the last one.`,
  plan_ended: " because your plan ended.",
  repository_unavailable: " because its repository is no longer available.",
  model_unavailable: " because its model is no longer offered.",
  owner_away: (limits) => ` because you haven't opened Suneiro for ${limits?.awayDays ? `${limits.awayDays} days` : "a long time"}.`,
  task_gone: " because its task was archived or deleted, or its files are no longer kept.",
  storage_full: " because your account's storage is full. Delete tasks you no longer need.",
};
export function pausedWhy(code: string, limits: ScheduleLimits | null): string {
  const why = Object.hasOwn(PAUSED, code) ? PAUSED[code] : ".";
  return typeof why === "string" ? why : why(limits);
}

/** Of `limits.schedules`: the numbers that a text here names. They can change any day, so none stands in a text. */
export type ScheduleLimits = Partial<Record<"failuresInARow" | "awayDays" | "runsPerDay" | "minMinutes" | "runMinutes" | "runRequests" | "places" | "waitMinutes", number>>;
const count = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined);
export function readScheduleLimits(capabilities: any): ScheduleLimits | null {
  if (capabilities?.features?.schedules !== true) return null;
  const said = capabilities.limits?.schedules ?? {};
  // `null` is no limit, and nothing is said about it.
  return Object.fromEntries((["failuresInARow", "awayDays", "runsPerDay", "minMinutes", "runMinutes", "runRequests", "places", "waitMinutes"] as const).map((name) => [name, count(said[name])]));
}

/** What a card of Root says about a schedule (`x-suneiro-root.schedule`). */
export type CardSchedule = { id?: string; name: string; words: string; timeZone: string; next: string[]; until?: string; run: { kind: string; taskId?: string; title?: string }; runMinutes: number };

const when = (at: string) => new Date(at).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
/** A date without a time, such as 2027-01-31. */
const day = (date: string) => new Date(`${date.slice(0, 10)}T12:00:00Z`).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/**
 * The card's text in parts: what it allows, a table, and the whole prompt. The service wrote all of it (`cardLines`), so a line that isn't
 * known here stays as it is, and a text in another form is shown whole. Nothing of it may be missing: the user allows exactly this.
 */
export function cardParts(text: string, schedule: CardSchedule): { says: string[]; rows: [string, string][]; prompt: string } | null {
  const at = text.indexOf("\nTask: ");
  const lines = text.slice(0, Math.max(at, 0)).split("\n");
  const first = lines.findIndex((line) => line.startsWith("Name: "));
  const rows = lines.slice(first).map((line) => /^([A-Z][A-Za-z ]*): (.+)$/.exec(line));
  if (at < 0 || first < 0 || rows.some((row) => !row)) return null;
  const { next, until, run, runMinutes } = schedule;
  const known: Record<string, string | undefined> = {
    Next: Array.isArray(next) && next.length && next.every((n) => !Number.isNaN(Date.parse(n))) ? `${next.map(when).join(" · ")} (${zone()})` : undefined,
    Until: until && !Number.isNaN(Date.parse(until)) ? day(until) : undefined,
  };
  return {
    says: lines.slice(0, first),
    rows: rows.map((row) => {
      const [, label, value] = row!;
      return [label, label === "Each run" && run?.kind && runMinutes > 0 ? `${value}, at most ${runMinutes} minutes` : (known[label] ?? value)];
    }),
    prompt: text.slice(at + "\nTask: ".length),
  };
}
