import { create } from "zustand";

/**
 * Suneiro Cloud plans. There is no free plan: Phantom answers new cloud work
 * without an active plan with 402 `plan_required`, which the core reports as
 * "(Suneiro Cloud plan_required, HTTP 402)". An entitled plan that used up one of
 * its limits gets 402 `plan_limit_reached`; the core reports which limit and
 * when it frees, ending in "(Suneiro Cloud plan_limit_reached, HTTP 402)".
 *
 * IDs and names mirror the accounts service catalog (`suneiro-waitlist/src/plans.ts`,
 * served at `GET /v1/plans`). The prices are the owner's of 28 December 2026, in US dollars;
 * show `priceDisplay` verbatim. Each plan includes its price in credits. Nothing counts them yet, so no
 * screen may say how much is used or left.
 *
 * The limits, in `entitlements` and in the words of `features`, mirror what Phantom's
 * production gives every account today (`scripts/provision-production.ts`: 2 tasks at once,
 * 50 turns in 24 hours, 150 minutes and 100 model requests per task), also where the accounts
 * service says more. Change them only together with steebchen/phantom#92 and
 * steebchen/suneiro-waitlist#10. Model requests a day and sandbox minutes a month are the plan's own,
 * as the accounts service has them.
 */
export type PlanId = "cloud-starter" | "cloud-pro" | "cloud-team";
export interface PlanLimits {
  maxConcurrentTasks: number;
  dailyTurns: number;
  dailyModelRequests: number;
  monthlySandboxMinutes: number;
  maxTurnSeconds: number;
  maxModelRequests: number;
}
export interface Plan {
  id: PlanId;
  name: string;
  description: string;
  priceDisplay: string;
  pricePlaceholder: boolean;
  entitlements: PlanLimits;
  limitsPlaceholder: boolean;
  features: string[];
}
/** What a task gets at a time on every plan: one number each, in `entitlements` and in the words. Continue gives both again. */
const TASK = { maxTurnSeconds: 9000, maxModelRequests: 100 };
const perTask = ({ maxTurnSeconds, maxModelRequests }: Pick<PlanLimits, "maxTurnSeconds" | "maxModelRequests">) =>
  `Up to ${taskTime(maxTurnSeconds)} per task at a time, or ${maxModelRequests} model requests if sooner`;
const PER_TASK = perTask(TASK);
/**
 * Model requests a day: the only place in the apps with these numbers. They are those of the accounts service
 * (`dailyModelRequests`), which Phantom enforces from steebchen/phantom#188 on; capabilities don't report them.
 */
const DAILY_MODEL_REQUESTS: Record<PlanId, number> = { "cloud-starter": 1_000, "cloud-pro": 3_000, "cloud-team": 6_500 };
/** The same for sandbox minutes a month (`monthlySandboxMinutes`): the time that turns run in the billing period. */
const MONTHLY_SANDBOX_MINUTES: Record<PlanId, number> = { "cloud-starter": 10_000, "cloud-pro": 40_000, "cloud-team": 80_000 };
const DAILY_TURNS = 50;
const own = (id: PlanId) => ({ dailyTurns: DAILY_TURNS, dailyModelRequests: DAILY_MODEL_REQUESTS[id], monthlySandboxMinutes: MONTHLY_SANDBOX_MINUTES[id] });
const perDay = (id: PlanId) => `Up to ${DAILY_TURNS} turns and ${DAILY_MODEL_REQUESTS[id].toLocaleString("en-US")} model requests a day`;
const perMonth = (id: PlanId) => `Up to ${MONTHLY_SANDBOX_MINUTES[id].toLocaleString("en-US")} sandbox minutes a month`;
const credits = (dollars: number) => `$${dollars} in AI and sandbox credits every month`;
/** Phantom decides which sizes a plan gets (`machine-size.ts`); the larger ones for Cloud Team need steebchen/phantom#187. */
const LARGER_MACHINES = "Small, medium and large cloud computers";
export const PLANS: readonly Plan[] = [
  {
    id: "cloud-starter",
    name: "Cloud Starter",
    description: "For trying agents in the cloud, one task at a time.",
    priceDisplay: "$19 a month",
    pricePlaceholder: false,
    entitlements: { maxConcurrentTasks: 1, ...own("cloud-starter"), ...TASK },
    limitsPlaceholder: true,
    features: [
      credits(19),
      "Small cloud computers",
      "1 cloud task at a time",
      perDay("cloud-starter"),
      perMonth("cloud-starter"),
      PER_TASK,
      "The model gpt-6-luna included",
    ],
  },
  {
    id: "cloud-pro",
    name: "Cloud Pro",
    description: "For individual developers running agents in the cloud.",
    priceDisplay: "$79 a month",
    pricePlaceholder: false,
    entitlements: { maxConcurrentTasks: 2, ...own("cloud-pro"), ...TASK },
    limitsPlaceholder: true,
    features: [
      credits(79),
      LARGER_MACHINES,
      "Up to 2 cloud tasks at once",
      perDay("cloud-pro"),
      perMonth("cloud-pro"),
      PER_TASK,
      "The model gpt-6-luna included",
    ],
  },
  {
    id: "cloud-team",
    name: "Cloud Team",
    description: "For heavier use: more sandbox minutes per month.",
    priceDisplay: "$199 a month",
    pricePlaceholder: false,
    entitlements: { maxConcurrentTasks: 2, ...own("cloud-team"), ...TASK },
    limitsPlaceholder: true,
    features: [
      credits(199),
      LARGER_MACHINES,
      "Up to 2 cloud tasks at once",
      perDay("cloud-team"),
      perMonth("cloud-team"),
      PER_TASK,
      "The model gpt-6-luna included",
    ],
  },
];

/** The plans the apps offer to subscribe to. */
export const PLANS_ON_SALE: readonly PlanId[] = ["cloud-starter", "cloud-pro", "cloud-team"];
export const isOnSale = (id: string | null): id is PlanId => PLANS_ON_SALE.some((plan) => plan === id);

export const PLANS_URL = "https://suneiro.com/pricing";
const ALLOWED_PLANS_ORIGIN = "https://suneiro.com";

export type PlanStatus = "active" | "trialing" | "past_due" | "canceled" | "none";
/** Capabilities `plan.usage`: usage against the plan's limits (null limit = not enforced). */
export interface PlanUsage {
  turnsToday: number;
  sandboxMinutesThisPeriod: number;
  periodEnd: string;
  limits: { dailyTurns: number | null; monthlySandboxMinutes: number | null };
}
/** What Suneiro Cloud enforces for this account's tasks; a number it doesn't report for certain is left out. */
export interface TaskLimits {
  atOnce?: number;
  secondsPerTask?: number;
}
export type CurrentPlan =
  | {
      status: PlanStatus;
      planId: string | null;
      currentPeriodEnd: string | null;
      entitled: boolean;
      plansUrl: string;
      /** Whether the plan ends instead of renewing; left out while the server doesn't say. */
      cancelAtPeriodEnd?: boolean;
      usage?: PlanUsage;
      tasks?: TaskLimits;
    }
  | { status: "unknown"; plansUrl: string };

/**
 * How the core and the web client end a refusal: "(Suneiro Cloud <code>, HTTP <n>)". Until 0.12.1 it
 * said "Phantom" there, and chats keep the errors they got, so both names count (`has_marker` in
 * crates/core/src/cloud/http.rs).
 */
export const cloudMarker = (code: string) => new RegExp(`\\((?:Phantom|Suneiro Cloud) ${code}, HTTP `);
const refusedWith = (error: unknown, code: string) => cloudMarker(code).test(String(error ?? ""));

/**
 * An error of the cloud as the user reads it: in one that was stored until 0.12.1 the name of the service behind Suneiro
 * Cloud is replaced. Only the app's own exact words are, so the same name in anything else stays.
 */
export function customerText(text: string): string {
  return text
    .replace(/^PhantomError: /, "")
    .replace(/ \(Phantom ([a-z0-9_]+), HTTP (\d{3})\)/g, " (Suneiro Cloud $1, HTTP $2)")
    .replace(/\bPhantom ([a-z0-9_]+) \(HTTP (\d{3})\); command was not retried\.?/g, "Suneiro Cloud refused this ($1, HTTP $2); it was not retried.")
    .replace(/\bPhantom ([a-z0-9_]+) \(HTTP (\d{3})\); (.*?) Command was not retried\./gs, "Suneiro Cloud refused this ($1, HTTP $2); $3 It was not retried.")
    .replace(/\bPhantom rejected this tenant key \(HTTP (\d{3})\)/g, "Suneiro Cloud rejected this key (HTTP $1)")
    .replace("A tenant-scoped Phantom key is required", "A tenant-scoped Suneiro Cloud key is required")
    .replace("Invalid Phantom event envelope", "Invalid Suneiro Cloud event envelope")
    .replace("(check your inbox for the Ploy link)", "(check your inbox for the link)")
    // The server's own words.
    .replace("Cloud growth requires a verified Ploy Auth sign-in or a configured operator key", "Sign in with your Suneiro account to do this");
}

/** True when a cloud error says Suneiro Cloud isn't open for this account yet. */
export function isInviteRequired(error: unknown): boolean {
  return refusedWith(error, "cloud_invite_required");
}

/** True when a cloud error is Phantom's paid-plan refusal. */
export function isPlanRequired(error: unknown): boolean {
  return refusedWith(error, "plan_required");
}

/** A place in Suneiro Cloud that a task of the user holds: until when (milliseconds), and whether the task still runs. */
export type OwnPlace = { until: number; running: boolean };

const DAY_MS = 86_400_000;
/** Hour and minute as the browser writes them, rounded up to the minute. */
const timeOfDay = (at: number) => new Date(Math.ceil(at / 60_000) * 60_000).toLocaleString(undefined, { hour: "numeric", minute: "2-digit" });

/**
 * What the user reads when Suneiro Cloud as a whole is full (429 `project_budget_exhausted`). Not a plan limit: no plan
 * helps. Phantom sends the code when all places are taken, when too many turns run at once and when the day's turns of all
 * customers are used up; only `details` tells them apart, and without them no cause is claimed. `places`: those the user's own
 * tasks hold, for a new task only, because a message to an existing task needs no new one. `now` in milliseconds.
 */
export function cloudFullText(details: Record<string, unknown> = {}, places: readonly OwnPlace[] = [], now = Date.now()): string {
  if (details.limit === "dailyTurns") return `Suneiro Cloud has reached its daily limit for all customers. It renews at ${timeOfDay(renewsAt(details.resetsAt, now))}. Try again after that.`;
  const FULL = "Suneiro Cloud is full right now.";
  const LOST = "all work that wasn't pushed is lost.";
  // Deleting a finished task costs less than stopping one that works, so the running ones are only named without a finished one.
  const finished = places.filter((place) => !place.running);
  const named = finished.length ? finished : places;
  const n = named.length;
  const until = timeOfDay(Math.min(...named.map((place) => place.until)));
  if (finished.length)
    return n === 1
      ? `${FULL} Your finished task still holds a place until about ${until}. Wait until then, or delete it to free the place, then try again. Deleting removes the task for good, and ${LOST}`
      : `${FULL} Your ${n} finished tasks still hold places, the first until about ${until}. Wait until then, or delete a task you don't need to free its place, then try again. Deleting removes the task for good, and ${LOST}`;
  if (n)
    return n === 1
      ? `${FULL} Your running task holds a place until about ${until}, even if it finishes sooner. Wait until then, or stop it to free the place, then try again. Stopping ends the task, and ${LOST}`
      : `${FULL} Your ${n} running tasks hold places, the first until about ${until}, even if they finish sooner. Wait until then, or stop one to free its place, then try again. Stopping ends that task, and ${LOST}`;
  if (details.limit === "sandboxes") return "All places in Suneiro Cloud are taken right now. A task holds its place for up to about two and a half hours. Try again in a few minutes.";
  return `${FULL} Try again in a few minutes. If it stays full for several hours, try again after ${timeOfDay(nextMidnight(now))}.`;
}

/** The next midnight UTC, when the turns everybody shares count from zero again. */
const nextMidnight = (now: number) => (Math.floor(now / DAY_MS) + 1) * DAY_MS;

/** The server's time only if it is one in UTC within the next day: just the hour is shown. */
function renewsAt(value: unknown, now: number): number {
  const at = utcTime(value);
  return at !== null && at > now && at <= now + DAY_MS ? at : nextMidnight(now);
}

/** True when a cloud error says that Suneiro Cloud as a whole is full (429), not this account's plan. */
export function isCloudFull(error: unknown): boolean {
  return refusedWith(error, "project_budget_exhausted");
}

/** A time as Phantom writes it, in milliseconds; null for anything else. */
function utcTime(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?Z$/.test(value)) return null;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : at;
}

/** True when a cloud error is Phantom's refusal for a used-up plan limit. */
export function isPlanLimitReached(error: unknown): boolean {
  return refusedWith(error, "plan_limit_reached");
}

/** True for a refusal over what every account gets, whatever its plan (429): turns in 24 hours, or tasks at once. */
export function isAccountLimit(error: unknown): boolean {
  return refusedWith(error, "(?:daily_limit|concurrency_limit)");
}

/** The web app's words for that refusal, the same as the core's (`account_changes_message`): only whole seconds up to a day are used. */
function accountChangesText({ retryAfterSeconds: seconds }: Record<string, unknown>): string {
  const minutes = count(seconds) && seconds <= 86_400 ? Math.max(1, Math.ceil(seconds / 60)) : null;
  return `You've added repositories or changed connections too often. Try again ${minutes === null ? "later" : minutes === 1 ? "in 1 minute" : `in ${minutes} minutes`}`;
}

/**
 * What the user reads when they added repositories or changed connections too often (429
 * `account_changes_rate_limited`); null for every other error. Only the app's own sentence is
 * taken from the error (`account_changes_message` in crates/core/src/cloud/http.rs).
 */
export function accountChangesLimit(error: unknown): string | null {
  const said = /(You've added repositories or changed connections too often\. Try again (?:in \d+ minutes?|later))\.? \((?:Phantom|Suneiro Cloud) account_changes_rate_limited, /.exec(String(error ?? ""));
  return said && `${said[1]}.`;
}

/** The explanation of a limit refusal (which limit, when it frees), without the protocol suffix, as a sentence. */
export function planLimitReason(error: unknown): string {
  const text = String(error ?? "").replace(/ \((?:Phantom|Suneiro Cloud) [a-z_]+, .*$/s, "").replace(/^\w*Error:\s*/, "").trim();
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** The web app's words for a limit of the plan, the same as the core's (`plan_limit_message`). */
function planLimitText({ limit, used, allowed, resetsAt }: Record<string, unknown>): string {
  if (limit === "monthlySandboxMinutes") {
    const of = !count(allowed) ? "" : count(used) ? ` (${used} of ${allowed} minutes)` : ` (${allowed} minutes)`;
    const at = utcTime(resetsAt) !== null ? `; they reset at ${(resetsAt as string).slice(0, 16).replace("T", " ")} UTC` : "";
    return `Sandbox minutes of your plan used up for this billing period${of}${at}`;
  }
  if (limit === "dailyModelRequests") {
    const all = count(allowed) && allowed > 1 ? `all ${allowed}` : "all";
    const at = utcTime(resetsAt) !== null ? `. You can go on from ${(resetsAt as string).slice(0, 16).replace("T", " ")} UTC` : "";
    return `You've used ${all} model requests of your plan for today${at}`;
  }
  if (limit !== "maxConcurrentTasks") return "A limit of your Suneiro Cloud plan is reached";
  if (allowed === 1) return "Your plan runs 1 cloud task at a time; wait for it to finish";
  return count(allowed) && allowed > 0 ? `Your plan runs ${allowed} cloud tasks at a time; wait for one to finish` : "Your plan's concurrent cloud task limit is reached; wait for a task to finish";
}

/**
 * The web app's words for Phantom's account limits, the same as the core's (`turn_limit_message`,
 * `concurrency_message` and `account_changes_message` in crates/core/src/cloud/http.rs). Null for other refusals.
 */
export function accountLimitText(code: string, details: Record<string, unknown>): string | null {
  if (code === "account_changes_rate_limited") return accountChangesText(details);
  const allowed = Number.isSafeInteger(details.allowed) && (details.allowed as number) > 1 ? (details.allowed as number) : null;
  if (code === "daily_limit" || (code === "plan_limit_reached" && details.limit === "dailyTurns"))
    return `You've used all ${allowed ?? "your"} cloud turns of the last 24 hours. Each turn comes back 24 hours after you used it. No plan has more turns`;
  if (code === "plan_limit_reached") return planLimitText(details);
  if (code !== "concurrency_limit") return null;
  if (details.limit !== "sandboxes") return "You already run as many cloud tasks as you can at once. Wait for one to finish, or stop one";
  return `You hold the most cloud tasks you can${allowed ? ` (${allowed})` : ""}, running and finished together. A finished task counts until its time is over, up to about two and a half hours after you created it. Continue in one of them, or try again later`;
}

/** Whether a limit's `reason` is the one for turns, which is the same on every plan. */
export function isTurnLimit(reason: string): boolean {
  return /^You've used all \S+ cloud turns/.test(reason);
}

/** Only suneiro.com pages may be opened from server-provided plan URLs. */
export function safePlansUrl(value: unknown): string {
  if (typeof value !== "string") return PLANS_URL;
  try {
    const url = new URL(value);
    return url.origin === ALLOWED_PLANS_ORIGIN ? url.toString() : PLANS_URL;
  } catch {
    return PLANS_URL;
  }
}

/** Website checkout entry for a plan. The website explains that billing is coming until it is wired. */
export function checkoutUrl(planId: PlanId, plansUrl: string = PLANS_URL, source = "desktop"): string {
  const url = new URL(safePlansUrl(plansUrl));
  url.searchParams.set("plan", planId);
  url.searchParams.set("source", source);
  return url.toString();
}

const STATUSES: readonly PlanStatus[] = ["active", "trialing", "past_due", "canceled", "none"];

/** Reads Phantom's capabilities `plan`; null when the server does not advertise plans. */
export function planFromCapabilities(value: unknown): CurrentPlan | null {
  const plan = value && typeof value === "object" ? (value as { plan?: unknown }).plan : undefined;
  if (!plan || typeof plan !== "object") return null;
  const p = plan as Record<string, unknown>;
  const plansUrl = safePlansUrl(p.plansUrl);
  if (p.status === "unknown") return { status: "unknown", plansUrl };
  if (!STATUSES.includes(p.status as PlanStatus)) return null;
  const usage = usageFrom(p.usage);
  const tasks = taskLimits((value as { limits?: unknown }).limits, p.maxConcurrentTasks);
  return {
    status: p.status as PlanStatus,
    planId: typeof p.planId === "string" ? p.planId : null,
    currentPeriodEnd: typeof p.currentPeriodEnd === "string" ? p.currentPeriodEnd : null,
    entitled: p.entitled === true,
    plansUrl,
    ...(typeof p.cancelAtPeriodEnd === "boolean" ? { cancelAtPeriodEnd: p.cancelAtPeriodEnd } : {}),
    ...(usage ? { usage } : {}),
    ...(tasks ? { tasks } : {}),
  };
}

const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const limit = (value: unknown): number | null => (count(value) ? value : null);

function usageFrom(value: unknown): PlanUsage | undefined {
  if (!value || typeof value !== "object") return undefined;
  const u = value as Record<string, unknown>;
  const limits = (u.limits && typeof u.limits === "object" ? u.limits : {}) as Record<string, unknown>;
  if (!count(u.turnsToday) || !count(u.sandboxMinutesThisPeriod) || typeof u.periodEnd !== "string") return undefined;
  if (Number.isNaN(Date.parse(u.periodEnd))) return undefined;
  return {
    turnsToday: u.turnsToday,
    sandboxMinutesThisPeriod: u.sandboxMinutesThisPeriod,
    periodEnd: u.periodEnd,
    limits: { dailyTurns: limit(limits.dailyTurns), monthlySandboxMinutes: limit(limits.monthlySandboxMinutes) },
  };
}

/**
 * From capabilities `limits`, never from the plan. The time per task is what a new
 * task gets. Tasks at once is the deployment's cap, and the plan can bind before it, so it is certain only while the
 * plan allows as many (or, with null, any number).
 */
function taskLimits(value: unknown, planCap: unknown): TaskLimits | undefined {
  const limits = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const { maxActiveTasks: cap, maxExecutionSeconds: seconds } = limits;
  const tasks: TaskLimits = {
    ...(count(cap) && cap > 0 && (planCap === null || (count(planCap) && planCap >= cap)) ? { atOnce: cap } : {}),
    ...(count(seconds) && seconds > 0 ? { secondsPerTask: seconds } : {}),
  };
  return Object.keys(tasks).length ? tasks : undefined;
}

/** "20 minutes", or seconds when it isn't whole minutes. */
export function taskTime(seconds: number): string {
  const [n, unit] = seconds % 60 ? [seconds, "second"] : [seconds / 60, "minute"];
  return `${n.toLocaleString("en-US")} ${unit}${n === 1 ? "" : "s"}`;
}

/**
 * What the card of `plan` says. Without a plan, the time per task is what the cloud reports for this account, so that the
 * card and the cloud can't disagree; the model requests are left out then, because the cloud doesn't report them. With a
 * plan the cloud's number is the present plan's, not the offered one's.
 */
export function planFeatures(plan: Plan, current: CurrentPlan | null): string[] {
  const seconds = current && current.status !== "unknown" && !current.entitled ? current.tasks?.secondsPerTask : undefined;
  if (seconds === undefined || seconds === plan.entitlements.maxTurnSeconds) return plan.features;
  return plan.features.map((feature) => (feature === PER_TASK ? `Up to ${taskTime(seconds)} per task at a time` : feature));
}

/** "4 tasks at once · 20 minutes per task", as far as it is known. */
export const taskLimitsLabel = ({ atOnce, secondsPerTask }: TaskLimits): string =>
  [atOnce !== undefined && `${atOnce} ${atOnce === 1 ? "task" : "tasks"} at once`, secondsPerTask !== undefined && `${taskTime(secondsPerTask)} per task`].filter(Boolean).join(" · ");

/** "12 / 100 turns today · 340 / 2,400 sandbox min", only for enforced limits. */
export function usageLabel(usage: PlanUsage): string {
  const parts: string[] = [];
  if (usage.limits.dailyTurns !== null)
    parts.push(`${usage.turnsToday.toLocaleString("en-US")} / ${usage.limits.dailyTurns.toLocaleString("en-US")} turns today`);
  if (usage.limits.monthlySandboxMinutes !== null)
    parts.push(
      `${usage.sandboxMinutesThisPeriod.toLocaleString("en-US")} / ${usage.limits.monthlySandboxMinutes.toLocaleString("en-US")} sandbox min`,
    );
  return parts.join(" · ");
}

export function planName(planId: string | null): string {
  return PLANS.find((plan) => plan.id === planId)?.name ?? (planId ? planId : "No plan");
}

export function statusLabel(plan: CurrentPlan): string {
  switch (plan.status) {
    case "active": return "Active";
    case "trialing": return "Trial";
    case "past_due": return "Payment overdue";
    case "canceled": return "Canceled";
    case "none": return "No plan";
    default: return "Unavailable";
  }
}

/** Progress of the Cloud settings capabilities read; "failed" means Phantom could not be asked. */
export type PlanLoad = "idle" | "loading" | "loaded" | "failed";

interface PlanState {
  /** Current plan from capabilities, null until loaded or when not advertised. */
  current: CurrentPlan | null;
  /** Set when Phantom refused work with plan_required; drives the Cloud settings paywall. */
  required: boolean;
  /** Set when Phantom refused work with cloud_invite_required (Cloud isn't open for this account yet). */
  inviteRequired: boolean;
  /** Whether capabilities were read; separates "still loading" from "Phantom advertises no plan". */
  load: PlanLoad;
  /** Reason of the last plan_limit_reached refusal (which limit, when it frees); drives the limit prompt. */
  limitReached: string | null;
  /** Bumped by `startLoading` and `noteError`: a capabilities read only judges refusals noted before it started. */
  seq: number;
  /** `seq` when the current capabilities read started, and when `limitReached` was noted. */
  loadSeq: number;
  limitSeq: number;
  /** Bumped by `reset` (sign-out, another account): a read or refusal from the previous account is dropped. */
  epoch: number;
  /** A capabilities read begins and shows as loading; returns the epoch to pass with its result. */
  startLoading(): number;
  /** `epoch`: the plan store's `epoch` when the read started; a result for an earlier account is ignored. */
  setFromCapabilities(value: unknown, epoch?: number): void;
  /** Capabilities read failed: a plan_required refusal still shows the paywall. */
  loadFailed(error: unknown, epoch?: number): void;
  /**
   * Records a plan_required, plan_limit_reached or cloud_invite_required refusal; false for any
   * other error, or for a refusal to a call started under an earlier `epoch` (another account).
   */
  noteError(error: unknown, epoch?: number): boolean;
  reset(): void;
}

/** Separate from the main store so plan UI stays self-contained. */
export const usePlanStore = create<PlanState>((set, get) => ({
  current: null,
  required: false,
  inviteRequired: false,
  load: "idle",
  limitReached: null,
  seq: 0,
  loadSeq: 0,
  limitSeq: 0,
  epoch: 0,
  startLoading: () => {
    set((s) => ({ load: "loading", seq: s.seq + 1, loadSeq: s.seq + 1 }));
    return get().epoch;
  },
  setFromCapabilities: (value, epoch) => {
    if (epoch !== undefined && epoch !== get().epoch) return;
    const current = planFromCapabilities(value);
    const { limitReached, limitSeq, loadSeq } = get();
    // A refusal noted after this read started may be newer than these capabilities.
    const keep = limitReached !== null && (limitSeq > loadSeq || limitStillReached(limitReached, current));
    set({
      current,
      required: current !== null && current.status !== "unknown" && !current.entitled,
      load: "loaded",
      limitReached: keep ? limitReached : null,
    });
  },
  loadFailed: (error, epoch) => {
    if (epoch !== undefined && epoch !== get().epoch) return;
    set({ load: get().noteError(error) ? "loaded" : "failed" });
  },
  noteError: (error, epoch) => {
    if (epoch !== undefined && epoch !== get().epoch) return false;
    // An invite refusal lasts until sign-out or another account (`reset`): a later successful
    // read can't lift it, since Phantom answers capabilities for accounts it still refuses tasks.
    if (isInviteRequired(error)) {
      set({ inviteRequired: true });
      return true;
    }
    if (isPlanLimitReached(error)) {
      set((s) => ({ limitReached: planLimitReason(error), seq: s.seq + 1, limitSeq: s.seq + 1 }));
      return true;
    }
    if (!isPlanRequired(error)) return false;
    set({ required: true });
    return true;
  },
  reset: () => set((s) => ({ current: null, required: false, inviteRequired: false, load: "idle", limitReached: null, epoch: s.epoch + 1 })),
}));

/** Web: Suneiro Cloud can't say right now whether there is a plan, which is not the same as none. */
export const planUnread = ({ current, load }: Pick<PlanState, "current" | "load">) =>
  current?.status === "unknown" || (load === "failed" && !current?.entitled);

/** There is a plan to read again: a cloud that reports none has none that could end. */
export const planKnown = ({ current, required, load }: Pick<PlanState, "current" | "required" | "load">) => current !== null || required || load === "failed";

/**
 * Whether fresh capabilities still show the limit behind a plan_limit_reached
 * `reason` (the core's text, see `plan_limit_message` in crates/core/src/cloud/http.rs).
 * Daily turns and sandbox minutes are judged from `usage`; without usage they
 * are kept. The concurrency limit frees when a task finishes and is not in
 * usage, so a later capabilities read drops it; Phantom refuses again if it
 * still binds.
 */
export function limitStillReached(reason: string, current: CurrentPlan | null): boolean {
  if (!current || current.status === "unknown" || !current.entitled) return false;
  const usage = current.usage;
  if (isTurnLimit(reason)) {
    if (!usage) return true;
    return usage.limits.dailyTurns !== null && usage.turnsToday >= usage.limits.dailyTurns;
  }
  if (reason.startsWith("Sandbox minutes of your plan")) {
    if (!usage) return true;
    return (
      usage.limits.monthlySandboxMinutes !== null &&
      usage.sandboxMinutesThisPeriod >= usage.limits.monthlySandboxMinutes
    );
  }
  // Not in `usage` either, but the refusal said until when. Without a time the next read drops it.
  const until = /^You've used all .*model requests of your plan .* from (\d{4}-\d\d-\d\d) (\d\d:\d\d) UTC/.exec(reason);
  return !!until && Date.now() < Date.parse(`${until[1]}T${until[2]}Z`);
}
