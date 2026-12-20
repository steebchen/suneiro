import { create } from "zustand";

/**
 * Suneiro Cloud plans. There is no free plan: Phantom answers new cloud work
 * without an active plan with 402 `plan_required`, which the core reports as
 * "(Phantom plan_required, HTTP 402)".
 *
 * Mirror of the accounts service catalog (`suneiro-waitlist/src/plans.ts`,
 * served at `GET /v1/plans`). Prices are placeholders until billing is wired;
 * show `priceDisplay` verbatim.
 */
export type PlanId = "cloud-pro" | "cloud-team";
export interface Plan {
  id: PlanId;
  name: string;
  description: string;
  priceDisplay: string;
  pricePlaceholder: boolean;
  entitlements: { maxConcurrentTasks: number; monthlySandboxMinutes: number };
  features: string[];
}
export const PLANS: readonly Plan[] = [
  {
    id: "cloud-pro",
    name: "Cloud Pro",
    description: "For individual developers running agents in the cloud.",
    priceDisplay: "Price TBA",
    pricePlaceholder: true,
    entitlements: { maxConcurrentTasks: 2, monthlySandboxMinutes: 3000 },
    features: ["2 cloud tasks at once", "3,000 sandbox minutes per month", "Claude Code, Codex and OpenCode", "Desktop, web and mobile apps"],
  },
  {
    id: "cloud-team",
    name: "Cloud Team",
    description: "For heavy users and small teams running many agents.",
    priceDisplay: "Price TBA",
    pricePlaceholder: true,
    entitlements: { maxConcurrentTasks: 5, monthlySandboxMinutes: 10000 },
    features: ["5 cloud tasks at once", "10,000 sandbox minutes per month", "Claude Code, Codex and OpenCode", "Priority support"],
  },
];

export const PLANS_URL = "https://suneiro.com/pricing";
const ALLOWED_PLANS_ORIGIN = "https://suneiro.com";

export type PlanStatus = "active" | "trialing" | "past_due" | "canceled" | "none";
export type CurrentPlan =
  | { status: PlanStatus; planId: string | null; currentPeriodEnd: string | null; entitled: boolean; plansUrl: string }
  | { status: "unknown"; plansUrl: string };

/** True when a cloud error says Suneiro Cloud isn't open for this account yet. */
export function isInviteRequired(error: unknown): boolean {
  return String(error ?? "").includes("(Phantom cloud_invite_required, ");
}

/** True when a cloud error is Phantom's paid-plan refusal. */
export function isPlanRequired(error: unknown): boolean {
  return String(error ?? "").includes("(Phantom plan_required, ");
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
  return {
    status: p.status as PlanStatus,
    planId: typeof p.planId === "string" ? p.planId : null,
    currentPeriodEnd: typeof p.currentPeriodEnd === "string" ? p.currentPeriodEnd : null,
    entitled: p.entitled === true,
    plansUrl,
  };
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
  startLoading(): void;
  setFromCapabilities(value: unknown): void;
  /** Capabilities read failed: a plan_required refusal still shows the paywall. */
  loadFailed(error: unknown): void;
  noteError(error: unknown): boolean;
  reset(): void;
}

/** Separate from the main store so plan UI stays self-contained. */
export const usePlanStore = create<PlanState>((set, get) => ({
  current: null,
  required: false,
  inviteRequired: false,
  load: "idle",
  startLoading: () => set({ load: "loading" }),
  setFromCapabilities: (value) => {
    const current = planFromCapabilities(value);
    set({ current, required: current !== null && current.status !== "unknown" && !current.entitled, load: "loaded" });
  },
  loadFailed: (error) => {
    set({ load: get().noteError(error) ? "loaded" : "failed" });
  },
  noteError: (error) => {
    if (isInviteRequired(error)) {
      set({ inviteRequired: true });
      return true;
    }
    if (!isPlanRequired(error)) return false;
    set({ required: true });
    return true;
  },
  reset: () => set({ current: null, required: false, inviteRequired: false, load: "idle" }),
}));
