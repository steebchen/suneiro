import { useEffect } from "react";
import { Check, Cloud, ExternalLink, Loader2 } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { toast, useStore } from "../lib/store";
import {
  checkoutUrl,
  PLANS,
  type PlanId,
  planName,
  statusLabel,
  usePlanStore,
} from "../lib/plans";
import { platform } from "../lib/platform";

async function openPlan(planId: PlanId, plansUrl?: string) {
  try {
    await platform.openUrl(checkoutUrl(planId, plansUrl));
  } catch {
    toast("Could not open suneiro.com. Visit suneiro.com/pricing in your browser.");
  }
}

/**
 * Plan picker shown when Phantom answers 402 plan_required. There is no free
 * plan; "Choose plan" opens the website checkout (which explains billing is
 * coming until it is wired).
 */
export function Paywall({ plansUrl, compact = false }: { plansUrl?: string; compact?: boolean }) {
  return (
    <div role="region" aria-label="Choose a Suneiro Cloud plan" className="space-y-2 text-xs">
      <div className="flex items-center gap-2 font-medium text-fg">
        <Cloud size={14} />
        Suneiro Cloud needs an active plan
      </div>
      {!compact && (
        <p className="text-muted">
          Cloud tasks run in Suneiro sandboxes and need a paid plan. Local agents stay free and keep using your own logins.
        </p>
      )}
      <div className="grid gap-2 sm:grid-cols-2">
        {PLANS.map((plan) => (
          <div key={plan.id} className="flex flex-col rounded-lg border border-border bg-bg p-3">
            <div className="flex items-baseline justify-between gap-2">
              <span className="font-medium text-fg">{plan.name}</span>
              <span className="text-muted" title={plan.pricePlaceholder ? "Pricing is not final yet" : undefined}>
                {plan.priceDisplay}
              </span>
            </div>
            {!compact && <p className="mt-1 text-muted">{plan.description}</p>}
            <ul className="mt-2 flex-1 space-y-1">
              {plan.features.map((feature) => (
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
              Choose plan <ExternalLink size={11} />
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
      <p className="mt-2 text-xs text-muted">Your message was not sent. Send it again once your plan is active.</p>
    </div>
  );
}

/** Current plan and status for Cloud settings; shows the paywall without an active plan. */
export function CloudPlan() {
  const connected = useStore((s) => s.cloudAccount?.connected ?? false);
  const current = usePlanStore((s) => s.current);
  const required = usePlanStore((s) => s.required);
  useEffect(() => {
    if (!connected) {
      usePlanStore.getState().reset();
      return;
    }
    let live = true;
    void api.cloudCapabilities().then(
      (caps) => live && usePlanStore.getState().setFromCapabilities(caps),
      (e) => live && usePlanStore.getState().noteError(e),
    );
    return () => {
      live = false;
    };
  }, [connected]);
  if (!connected) return null;
  const plansUrl = current?.plansUrl;
  return (
    <div className="space-y-2 border-t border-border pt-3 text-xs">
      <div role="status" aria-label="Cloud plan" className="flex flex-wrap items-center gap-2">
        <span className="text-muted">Plan</span>
        {current === null && !required ? (
          <Loader2 size={12} className="animate-spin text-muted" />
        ) : current === null ? (
          <span>No plan</span>
        ) : current.status === "unknown" ? (
          <span className="text-muted">Plan status unavailable right now</span>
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
                {{ active: "Renews", trialing: "Trial ends", past_due: "Period ended", canceled: "Ends", none: "" }[current.status]}{" "}
                {new Date(current.currentPeriodEnd).toLocaleDateString()}
              </span>
            )}
          </>
        )}
      </div>
      {required && <Paywall plansUrl={plansUrl} />}
    </div>
  );
}
