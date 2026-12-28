import { useEffect, useState } from "react";
import { Check, Cloud, ExternalLink, Loader2 } from "lucide-react";
import clsx from "clsx";
import { readCapabilities } from "../lib/machineStore";
import { toast, useStore } from "../lib/store";
import {
  checkoutUrl,
  type CurrentPlan,
  isTurnLimit,
  PLANS,
  PLANS_ON_SALE,
  type PlanLoad,
  type PlanId,
  planFeatures,
  planLimitReason,
  planName,
  safePlansUrl,
  statusLabel,
  usageLabel,
  usePlanStore,
} from "../lib/plans";
import { IS_WEB, platform } from "../lib/platform";
import { MAC_KEEPS_WORKING } from "../lib/taskLocation";

async function openPlan(planId: PlanId, plansUrl?: string) {
  try {
    await platform.openUrl(checkoutUrl(planId, plansUrl, IS_WEB ? "web" : "desktop"));
  } catch {
    toast("Could not open suneiro.com. Visit suneiro.com/pricing in your browser.");
  }
}

const onSale = PLANS.filter((plan) => PLANS_ON_SALE.includes(plan.id));
/** `PLANS` goes from the smallest plan to the largest; an unknown one can still be upgraded. */
const rank = (planId: string | null | undefined) => PLANS.findIndex((plan) => plan.id === planId);
/** The plans on sale that raise the limit named by `reason` for an account on `planId`. Turns are the same on every plan, tasks at once on some. */
const upgrades = (reason: string, planId: string | null | undefined) => {
  if (isTurnLimit(reason)) return [];
  const atOnce = reason.startsWith("Your plan runs ") ? (PLANS[rank(planId)]?.entitlements.maxConcurrentTasks ?? 0) : 0;
  return onSale.filter((plan) => rank(plan.id) > rank(planId) && plan.entitlements.maxConcurrentTasks > atOnce);
};

/**
 * Plan picker shown when Phantom answers 402 plan_required, and the
 * prompt for 402 plan_limit_reached (`limitReason` says which limit and when
 * it frees). It offers only the plans on sale, and for a limit only those that raise it;
 * an account's own plan is named. There is no free plan; "Choose plan" opens the website checkout
 * (which explains billing is coming until it is wired).
 */
export function Paywall({
  plansUrl,
  compact = false,
  limitReason,
  currentPlanId,
}: {
  plansUrl?: string;
  compact?: boolean;
  limitReason?: string;
  currentPlanId?: string | null;
}) {
  const current = usePlanStore((s) => s.current);
  const offered = limitReason ? upgrades(limitReason, currentPlanId) : onSale;
  return (
    <div
      role="region"
      aria-label={!limitReason ? "Choose a Suneiro Cloud plan" : offered.length ? "Upgrade your Suneiro Cloud plan" : "Suneiro Cloud plan limit"}
      className="space-y-2 text-xs"
    >
      <div className="flex items-center gap-2 font-medium text-fg">
        <Cloud size={14} />
        {limitReason ? "Plan limit reached" : "Suneiro Cloud needs an active plan"}
      </div>
      {limitReason ? (
        <p className="text-fg">{limitReason}</p>
      ) : (
        !compact && (
          <p className="text-muted">
            Tasks in Cloud run in Suneiro Cloud sandboxes and need a paid plan. Tasks on this Mac stay free and keep using your own logins.
          </p>
        )
      )}
      {limitReason && currentPlanId && <p className="text-muted">Your plan: {planName(currentPlanId)}</p>}
      <div className={clsx("grid gap-2", offered.length > 1 ? "sm:grid-cols-2 lg:grid-cols-3" : "max-w-sm")}>
        {offered.map((plan) => (
          <div key={plan.id} className="flex flex-col rounded-lg border border-border bg-bg p-3">
            <div className="flex items-baseline justify-between gap-2">
              <span className="font-medium text-fg">{plan.name}</span>
              <span className="text-muted" title={plan.pricePlaceholder ? "Pricing is not final yet" : undefined}>
                {plan.priceDisplay}
              </span>
            </div>
            {!compact && <p className="mt-1 text-muted">{plan.description}</p>}
            <ul className="mt-2 flex-1 space-y-1">
              {planFeatures(plan, current).map((feature) => (
                <li key={feature} className="flex items-start gap-1.5 text-muted">
                  <Check size={12} className="mt-0.5 shrink-0 text-accent" />
                  {feature}
                </li>
              ))}
            </ul>
            <button
              type="button"
              onClick={() => void openPlan(plan.id, plansUrl)}
              className="mt-3 flex items-center justify-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-accent-fg"
            >
              {limitReason ? "Upgrade" : "Choose plan"} <ExternalLink size={11} />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Shown in a cloud chat in place of the raw error when Phantom answers 402 plan_required (new cloud task flow). */
export function PlanRequiredNotice() {
  useEffect(() => {
    usePlanStore.setState({ required: true });
  }, []);
  return (
    <div className="my-2 rounded-md border border-border bg-elevated px-3 py-3">
      <Paywall compact />
      <PlanNextSteps sent={false} />
    </div>
  );
}

/** Re-reads the plan Phantom advertises (after choosing a plan on the website). */
export async function refreshPlan() {
  const epoch = usePlanStore.getState().startLoading();
  try {
    usePlanStore.getState().setFromCapabilities(await readCapabilities(), epoch);
  } catch (e) {
    usePlanStore.getState().loadFailed(e, epoch);
  }
  return !usePlanStore.getState().required;
}

/** What to do when Cloud needs a plan, in plain steps. */
function PlanNextSteps({ sent }: { sent: boolean }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="mt-2 space-y-1.5 text-xs text-muted">
      <ol className="list-decimal space-y-0.5 pl-4">
        <li>Choose a plan on suneiro.com.</li>
        <li>Come back and check your plan.</li>
        <li>{sent ? "Start the task again." : "Send your message again. It was not sent."}</li>
      </ol>
      {!IS_WEB && <p>Tasks on this Mac don't need a plan and keep working.</p>}
      <button
        type="button"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          const ok = await refreshPlan();
          setBusy(false);
          toast(ok ? "Your plan is active. Cloud tasks are ready." : "No active plan yet.", "info");
        }}
        className="flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-fg hover:bg-hover disabled:opacity-50"
      >
        {busy && <Loader2 size={11} className="animate-spin" />}I chose a plan, check again
      </button>
    </div>
  );
}

/** Compact plan-required state for the new-task dialog. */
export function PlanRequiredHint() {
  const current = usePlanStore((s) => s.current);
  return (
    <div role="status" className="space-y-2 rounded-md border border-border bg-bg px-3 py-2 text-xs">
      <div className="font-medium text-fg">Cloud needs an active plan</div>
      <div className="flex flex-wrap gap-2">
        {onSale.map((plan) => (
          <button key={plan.id} type="button" onClick={() => void openPlan(plan.id, current?.plansUrl)} className="flex items-center gap-1 rounded-md bg-accent px-2 py-1 text-accent-fg">
            {plan.name} <ExternalLink size={10} />
          </button>
        ))}
      </div>
      <PlanNextSteps sent />
    </div>
  );
}

/** Shown in a cloud chat in place of the raw error when Phantom answers 402 plan_limit_reached: which limit, when it frees, and the plans that raise it. */
export function PlanLimitNotice({ text }: { text: string }) {
  const reason = planLimitReason(text);
  const current = usePlanStore((s) => s.current);
  useEffect(() => {
    usePlanStore.getState().noteError(text);
  }, [text]);
  return (
    <div className="my-2 rounded-md border border-border bg-elevated px-3 py-3">
      <Paywall
        compact
        limitReason={reason}
        plansUrl={current?.plansUrl}
        currentPlanId={current && current.status !== "unknown" ? current.planId : null}
      />
      <p className="mt-2 text-xs text-muted">Your message was not sent. Send it again later{upgrades(reason, current?.status === "unknown" ? null : current?.planId).length ? ", or once you upgrade" : ""}.</p>
    </div>
  );
}

/**
 * The Cloud settings plan row. Spins only while capabilities are being read;
 * hidden when Phantom advertises no plan (deployments without plans), and says
 * so when the read failed, so it never spins forever.
 */
export function PlanStatus({ current, required, load }: { current: CurrentPlan | null; required: boolean; load: PlanLoad }) {
  if (current === null && !required && load === "loaded") return null;
  return (
    <div role="status" aria-label="Cloud plan" className="flex flex-wrap items-center gap-2">
      <span className="text-muted">Plan</span>
      {current === null && required ? (
        <span>No plan</span>
      ) : current === null && load === "failed" ? (
        <span className="text-muted">Plan info unavailable</span>
      ) : current === null ? (
        <Loader2 size={12} className="animate-spin text-muted" aria-label="Loading plan" />
      ) : current.status === "unknown" ? (
        <span className="text-muted">Plan status unavailable right now</span>
      ) : current.status === "none" ? (
        <span className="rounded bg-del-bg px-1.5 py-0.5 text-del-fg">No plan</span>
      ) : (
        <>
          <span className="font-medium text-fg">{planName(current.planId)}</span>
          <span
            className={clsx(
              "rounded px-1.5 py-0.5",
              current.entitled ? "bg-hover text-fg" : "bg-del-bg text-del-fg",
            )}
          >
            {statusLabel(current)}
          </span>
          {current.currentPeriodEnd && (
            <span className="text-muted">
              {{ active: current.cancelAtPeriodEnd ? "Ends" : "Renews", trialing: "Trial ends", past_due: "Period ended", canceled: "Ends", none: "" }[current.status]}{" "}
              {new Date(current.currentPeriodEnd).toLocaleDateString()}
            </span>
          )}
          {current.usage && usageLabel(current.usage) && (
            <span className="text-muted" title={`Sandbox minutes reset ${new Date(current.usage.periodEnd).toLocaleDateString()}`}>
              {usageLabel(current.usage)}
            </span>
          )}
        </>
      )}
    </div>
  );
}

/** Current plan and status for Cloud settings; shows the paywall without an active plan. */
export function CloudPlan() {
  const connected = useStore((s) => s.cloudAccount?.connected ?? false);
  // The plan belongs to one account: re-read when it changes, and drop a read started for another.
  const account = useStore((s) => (s.cloudAccount?.connected ? `${s.cloudAccount.endpoint ?? ""}\n${s.cloudAccount.subject ?? ""}` : null));
  const current = usePlanStore((s) => s.current);
  const required = usePlanStore((s) => s.required);
  const load = usePlanStore((s) => s.load);
  const limitReached = usePlanStore((s) => s.limitReached);
  useEffect(() => {
    if (account === null) {
      usePlanStore.getState().reset();
      return;
    }
    let live = true;
    const epoch = usePlanStore.getState().startLoading();
    void readCapabilities().then(
      (caps) => live && usePlanStore.getState().setFromCapabilities(caps, epoch),
      (e) => live && usePlanStore.getState().loadFailed(e, epoch),
    );
    return () => {
      live = false;
    };
  }, [account]);
  // Nothing to show when Phantom answered without advertising plans.
  if (!connected || (!required && current === null && load === "loaded")) return null;
  return (
    <div className="space-y-2 border-t border-border pt-3 text-xs">
      <PlanStatus current={current} required={required} load={load} />
      {/* An entitled plan: its features and "Change plan", unless the limit prompt below already offers the plans. */}
      {current && current.status !== "unknown" && !required && !limitReached && (
        <div className="flex flex-wrap items-center gap-2 text-muted">
          <span>{PLANS.find((plan) => plan.id === current.planId)?.features.slice(2, 4).join(" · ")}</span>
          <button type="button" className="underline hover:text-fg" onClick={() => void platform.openUrl(safePlansUrl(current.plansUrl)).catch(() => toast("Could not open suneiro.com. Visit suneiro.com/pricing in your browser."))}>
            Change plan
          </button>
        </div>
      )}
      {required ? (
        <Paywall plansUrl={current?.plansUrl} />
      ) : (
        limitReached && (
          <Paywall
            plansUrl={current?.plansUrl}
            limitReason={limitReached}
            currentPlanId={current && current.status !== "unknown" ? current.planId : null}
          />
        )
      )}
      {required && <PlanNextSteps sent />}
    </div>
  );
}
/** Shown in a cloud chat when the account has no Suneiro Cloud access yet (Phantom `cloud_invite_required`). */
export function CloudAccessPendingNotice() {
  return (
    <div role="status" className="my-2 space-y-1.5 rounded-md border border-border bg-elevated px-3 py-3 text-xs">
      <div className="flex items-center gap-2 font-medium text-fg">
        <Cloud size={14} /> Suneiro Cloud isn't open for this account yet
      </div>
      <p className="text-muted">Your message was not sent.{MAC_KEEPS_WORKING}</p>
      <button type="button" onClick={() => void platform.openUrl("https://suneiro.com").catch(() => {})} className="flex items-center gap-1 text-accent underline">
        suneiro.com <ExternalLink size={10} />
      </button>
    </div>
  );
}
