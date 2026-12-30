import { type ReactNode, useEffect, useState } from "react";
import clsx from "clsx";
import { ArrowLeft, Check, CreditCard, Loader2, RotateCw, X } from "lucide-react";
import { TASKS_CLOSED } from "../lib/cloud";
import { isOnSale, planFeatures, planName, PLANS, planUnread, statusLabel, taskLimitsLabel, taskTime, usageLabel, usePlanStore } from "../lib/plans";
import { IS_WEB } from "../lib/platform";
import { chatsKept } from "../lib/retention";
import { actions, useStore } from "../lib/store";
import { day, openCheckout, openPortal, planWords, useBilling, waitForPlan } from "../lib/web/billing";
import { PlanStatus } from "./Paywall";

export const webButton = "flex items-center justify-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-fg hover:bg-hover disabled:opacity-50 max-md:min-h-10";
export const webPrimary = "flex items-center justify-center gap-1.5 rounded-md bg-accent px-3 py-1.5 font-medium text-accent-fg disabled:opacity-50 max-md:min-h-10";

const closePage = () => actions.openSettings(false);

/** A full page beside the sidebar, like Settings. */
export function WebPage({ title, onClose = closePage, children }: { title: string; /** Where it was opened from; must not change between renders. */ onClose?: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !e.defaultPrevented && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-13 shrink-0 items-center border-b border-border px-5 max-md:px-4">
        <h1 className="flex-1 font-medium">{title}</h1>
        <button type="button" onClick={onClose} className="rounded p-1.5 text-muted hover:bg-hover hover:text-fg max-md:p-2.5" title="Close (Esc)" aria-label="Close">
          <X size={14} />
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-2xl space-y-8 px-6 py-8 text-xs max-md:px-4 max-md:py-6">{children}</div>
      </div>
    </div>
  );
}

export function WebRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2.5">
      <dt className="w-28 shrink-0 text-muted">{label}</dt>
      <dd className="flex min-w-0 flex-1 flex-wrap items-center gap-2 max-md:basis-full">{children}</dd>
    </div>
  );
}

/** What just happened, on the way back from a hosted page. */
function ReturnNotice() {
  const wait = useBilling((s) => s.wait);
  const outcome = useBilling((s) => s.outcome);
  const closed = useStore((s) => s.cloudTasksClosed);
  if (wait)
    return (
      <div role="status" className="flex items-start gap-2 rounded-md border border-border bg-elevated px-4 py-3">
        <Loader2 size={13} className="mt-0.5 shrink-0 animate-spin" />
        {wait === "success" ? "Checkout is finished. Waiting for the confirmation to reach Suneiro Cloud; this can take a minute." : wait === "portal" ? "Checking for changes to your plan…" : "Checking your plan…"}
      </div>
    );
  if (outcome === "active")
    return (
      <div role="status" className="rounded-md border border-border bg-add-bg px-4 py-3 text-add-fg">
        Your plan is active. {closed ? TASKS_CLOSED : "You can start Cloud tasks."}
      </div>
    );
  if (outcome === "canceled")
    return (
      <div role="status" className="rounded-md border border-border bg-elevated px-4 py-3">
        You left checkout without subscribing.
      </div>
    );
  if (outcome === "late")
    return (
      <div role="status" className="space-y-2 rounded-md border border-warn/50 bg-elevated px-4 py-3">
        <p>Suneiro Cloud hasn't received the confirmation yet, so your plan isn't active. It can take a few more minutes. You don't need to subscribe again; if it stays like this, use Help and support.</p>
        <button type="button" onClick={() => void waitForPlan("success")} className={webButton}>
          <RotateCw size={12} /> Check again
        </button>
      </div>
    );
  return null;
}

/** Reads the plan when a page that shows it opens. What a hosted page left to say goes with the page. */
function usePlanRead() {
  useEffect(() => {
    if (!useBilling.getState().wait) void actions.readPlan();
    return () => {
      if (!useBilling.getState().wait) useBilling.setState({ problem: null, outcome: null });
    };
  }, []);
}

/** The plan as Suneiro Cloud reports it, on the Billing and the Account page. */
function PlanSummary({ title, children }: { title: string; children?: ReactNode }) {
  const current = usePlanStore((s) => s.current);
  const required = usePlanStore((s) => s.required);
  const load = usePlanStore((s) => s.load);
  const limitReached = usePlanStore((s) => s.limitReached);
  const known = useStore(cloudAnswered);
  const retention = useStore((s) => s.cloudRetention);
  const archive = useStore((s) => s.archiveDays);
  const words = planWords(current, required, retention, archive);
  const plan = current && current.status !== "unknown" ? current : null;
  const usage = plan?.usage ? usageLabel(plan.usage) : "";
  const tasks = plan?.entitled ? plan.tasks : undefined;
  return (
    <section aria-label={title} className="space-y-3">
      <h2 className="text-[15px] font-semibold">{title}</h2>
      {!known && load !== "failed" ? (
        <p role="status" className="flex items-center gap-2 text-muted">
          <Loader2 size={13} className="animate-spin" /> Checking your plan…
        </p>
      ) : !known ? (
        <div role="status" className="flex flex-wrap items-center gap-3 text-muted">
          Your plan couldn't be read. <CheckAgain />
        </div>
      ) : (
        <>
          <div role="status" className="space-y-1">
            <p className={clsx("text-[13px] font-medium", words.warn && "text-warn")}>{words.title}</p>
            {words.detail && <p className="text-muted">{words.detail}</p>}
            {limitReached && !required && <p className="text-warn">{limitReached}</p>}
            {load === "failed" && <p className="text-muted">This is the last known state. It couldn't be refreshed just now.</p>}
          </div>
          {plan && plan.status !== "none" && (
            <dl className="divide-y divide-border rounded-lg border border-border">
              <WebRow label="Plan">
                <span className="font-medium">{planName(plan.planId)}</span>
                <span className={clsx("rounded px-1.5 py-0.5", plan.entitled ? "bg-hover" : "bg-del-bg text-del-fg")}>{plan.status === "canceled" ? "Ended" : plan.cancelAtPeriodEnd ? "Cancelled" : statusLabel(plan)}</span>
              </WebRow>
              {plan.currentPeriodEnd && <WebRow label={plan.status === "trialing" ? "Trial until" : "Paid until"}>{day(plan.currentPeriodEnd)}</WebRow>}
              {usage && <WebRow label="Used">{usage}</WebRow>}
              {tasks?.atOnce !== undefined && <WebRow label="Tasks at once">{tasks.atOnce}</WebRow>}
              {tasks?.secondsPerTask !== undefined && <WebRow label="Time per task">{taskTime(tasks.secondsPerTask)}</WebRow>}
            </dl>
          )}
        </>
      )}
      {children}
    </section>
  );
}

/** Nothing about billing is said before Suneiro Cloud has answered once. */
const cloudAnswered = (s: ReturnType<typeof useStore.getState>) => Object.keys(s.cloudFeatures).length > 0;

function CheckAgain() {
  const load = usePlanStore((s) => s.load);
  return (
    <button type="button" disabled={load === "loading"} onClick={() => void actions.readPlan()} className={webButton}>
      <RotateCw size={12} className={clsx(load === "loading" && "animate-spin")} /> Check again
    </button>
  );
}

/** Account page: the plan, and the way to the page where it is bought or changed. */
export function AccountPlan() {
  usePlanRead();
  const current = usePlanStore((s) => s.current);
  const required = usePlanStore((s) => s.required);
  const offered = useStore((s) => s.cloudFeatures.billing === true);
  const subscribe = offered && planWords(current, required, null).next === "subscribe";
  return (
    <PlanSummary title="Plan">
      <button type="button" onClick={() => actions.openBilling()} className={subscribe ? webPrimary : webButton}>
        <CreditCard size={12} /> {subscribe ? "See plans" : "Billing"}
      </button>
    </PlanSummary>
  );
}

/** Web: the current plan, and subscribing or managing it on the hosted pages. */
export function BillingPage() {
  usePlanRead();
  const current = usePlanStore((s) => s.current);
  const required = usePlanStore((s) => s.required);
  const apiKey = useStore((s) => s.cloudAccount?.subject?.startsWith("key:") ?? false);
  const known = useStore(cloudAnswered);
  const offered = useStore((s) => s.cloudFeatures.billing === true);
  const retention = useStore((s) => s.cloudRetention);
  const archive = useStore((s) => s.archiveDays);
  const words = planWords(current, required, retention, archive);
  const plan = current && current.status !== "unknown" ? current : null;
  const again = <CheckAgain />;
  return (
    <WebPage title="Billing">
      <ReturnNotice />
      <PlanSummary title="Current plan" />
      {known && (offered ? <BillingActions next={words.next} ended={plan?.status === "canceled"} again={again} /> : (
        <section aria-label="Subscription" className="space-y-2 rounded-lg border border-border px-4 py-3">
          <p>{apiKey ? "Billing belongs to a Suneiro account. You are signed in with an API key." : "Billing isn't available right now, so you can't subscribe or change a plan here."}</p>
          {chatsKept(retention, archive) && !words.detail?.includes(chatsKept(retention, archive)) && <p className="text-muted">{chatsKept(retention, archive)}</p>}
          {!apiKey && again}
        </section>
      ))}
    </WebPage>
  );
}

function BillingActions({ next, ended, again }: { next: "subscribe" | "manage" | null; ended: boolean; again: ReactNode }) {
  const { leaving, problem, wait, outcome, picked } = useBilling();
  const current = usePlanStore((s) => s.current);
  // A picture is only in this page's memory; text and place are kept (billing.ts).
  const images = useStore((s) => Object.values(s.attachments).some((list) => list.length > 0));
  // Not while a finished checkout is still being confirmed: nobody should pay twice.
  const confirming = wait === "success" || outcome === "late";
  const existing = problem?.code === "already_subscribed";
  // A plan refresh can confirm a subscription, but cannot tell us when an open payment expires.
  const paymentOpen = problem?.code === "payment_open" && (!current || current.status === "unknown" || next !== "manage");
  const subscribe = next !== "manage" && !existing && !confirming;
  const manage = !paymentOpen && (next !== "subscribe" || ended || existing) && problem?.code !== "no_billing_account" && !confirming;
  if (problem?.code === "billing_unavailable")
    return (
      <section aria-label="Subscription" className="space-y-2 rounded-lg border border-border px-4 py-3">
        <p role="alert">{problem.message}</p>
        <button type="button" onClick={() => useBilling.setState({ problem: null })} className={webButton}>
          <RotateCw size={12} /> Try again
        </button>
      </section>
    );
  return (
    <section aria-label="Subscription" className="space-y-3">
      {paymentOpen && (
        <div className="space-y-2 rounded-md border border-warn/50 px-4 py-3">
          <p role="alert">{problem.message}</p>
          {again}
        </div>
      )}
      {subscribe && (
        <>
          <h2 className="text-[15px] font-semibold">Subscribe</h2>
          <ul className="divide-y divide-border rounded-lg border border-border">
            {PLANS.filter((plan) => isOnSale(plan.id)).map((plan) => (
              <li key={plan.id} aria-current={picked === plan.id || undefined} className={clsx("space-y-3 px-4 py-4 first:rounded-t-lg last:rounded-b-lg", picked === plan.id && "bg-elevated ring-1 ring-accent")}>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
                  <div className="min-w-0 flex-1 basis-40 space-y-0.5">
                    <h3 className="flex flex-wrap items-baseline gap-x-2 text-[13px] font-medium">
                      {plan.name}
                      {picked === plan.id && <span className="text-xs font-normal text-accent">Your choice</span>}
                    </h3>
                    <p className="text-[13px]">{plan.priceDisplay}</p>
                  </div>
                  <button type="button" disabled={paymentOpen || leaving !== null} onClick={() => void openCheckout(plan.id)} aria-label={`Subscribe to ${plan.name}`} className={webPrimary}>
                    Subscribe
                  </button>
                </div>
                <ul className="grid gap-x-4 gap-y-1.5 text-muted sm:grid-cols-2">
                  {planFeatures(plan, current).map((feature) => (
                    <li key={feature} className="flex items-start gap-1.5">
                      <Check size={12} className="mt-0.5 shrink-0 text-accent" /> {feature}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
          <p className="text-muted">When a task has used its minutes or model requests, you can continue it with the same amount again. All of it counts towards your plan.</p>
          <p className="text-muted">Checkout opens in this tab and shows the price before you pay. Your unsent drafts are kept.</p>
          <p className="flex flex-wrap gap-x-4 gap-y-1 text-muted">
            <a className="underline hover:text-fg max-md:py-2.5" href="https://suneiro.com/terms" target="_blank" rel="noreferrer">
              Terms of service
            </a>
            <a className="underline hover:text-fg max-md:py-2.5" href="https://suneiro.com/refunds" target="_blank" rel="noreferrer">
              Refund policy
            </a>
          </p>
        </>
      )}
      {problem && problem.code !== "payment_open" && (
        <p role="alert" className="text-danger">
          {problem.message}
        </p>
      )}
      {images && (subscribe || manage) && <p className="text-muted">Images attached to an unsent draft are not kept. Attach them again when you are back.</p>}
      <div className="flex flex-wrap items-center gap-2">
        {manage && (
          <button type="button" disabled={leaving !== null} onClick={() => void openPortal()} className={next === "manage" || existing ? webPrimary : webButton}>
            <CreditCard size={12} /> Manage billing
          </button>
        )}
        {!confirming && !paymentOpen && again}
        <BackToDraft />
        {leaving && (
          <span role="status" className="flex items-center gap-1.5 text-muted">
            <Loader2 size={12} className="animate-spin" /> Opening…
          </span>
        )}
      </div>
      {next === "manage" && manage && <p className="text-muted">Change or cancel your plan, update your payment method and see invoices. It opens in this tab.</p>}
    </section>
  );
}

function BackToDraft() {
  const workspaceId = useStore((s) => {
    const id = s.selectedWorkspace;
    return id && s.drafts[s.selectedSession[id] ?? ""]?.trim() ? id : null;
  });
  if (!workspaceId) return null;
  return (
    <button type="button" onClick={() => actions.selectWorkspace(workspaceId)} className={webButton}>
      <ArrowLeft size={12} /> Back to your draft
    </button>
  );
}

function StartNotice({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <div role="status" aria-label={label} className={clsx("flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-warn/50 bg-elevated px-3 py-2.5 text-xs", className)}>
      {children}
    </div>
  );
}

/**
 * Web, where a Cloud task would start: what stands in the way, as Suneiro Cloud reports it. The plan
 * can't be read, there is none, or no tasks run at all; nothing otherwise. `where` is a
 * new task's composer, the start-point dialog, or the composer of a task that already ran; one that
 * has `ended` takes no message with a plan either, so there it is about the next task.
 */
export function PlanGate({ where, className }: { where: "draft" | "dialog" | "task" | "ended"; className?: string }) {
  const current = usePlanStore((s) => s.current);
  const required = usePlanStore((s) => s.required);
  const offered = useStore((s) => s.cloudFeatures.billing === true);
  const retention = useStore((s) => s.cloudRetention);
  const archive = useStore((s) => s.archiveDays);
  const unread = usePlanStore(planUnread);
  const closed = useStore((s) => s.cloudTasksClosed);
  const apiKey = useStore((s) => s.cloudAccount?.subject?.startsWith("key:") ?? false);
  const ran = where === "task" || where === "ended";
  if (unread)
    return (
      <StartNotice label="Plan not checked" className={className}>
        <p className="min-w-0 flex-1 basis-56 font-medium">Suneiro Cloud can't check your plan right now.</p>
        <button type="button" onClick={() => void actions.readPlan()} className={webButton}>
          <RotateCw size={12} /> Try again
        </button>
      </StartNotice>
    );
  if (!required) return closed ? <StartNotice label="Cloud tasks closed" className={className}><p className="font-medium">{TASKS_CLOSED}</p></StartNotice> : null;
  // Without billing nobody can get a plan here. A failed payment or an API key is another matter.
  if (!offered && !apiKey && current?.status !== "past_due")
    return (
      <StartNotice label="Plan needed" className={className}>
        <div className="space-y-0.5">
          <p className="font-medium">
            {where === "task" ? "New messages need a Cloud plan." : "Running tasks needs a Cloud plan."} Subscribing isn't available right now.
          </p>
          {ran && chatsKept(retention, archive) && <p className="text-muted">{chatsKept(retention, archive)}</p>}
        </div>
      </StartNotice>
    );
  const { next } = planWords(current, required, retention, archive);
  const failed = current?.status === "past_due";
  const detail = [
    ran ? chatsKept(retention, archive) : where === "dialog" ? "You can still choose where to start and write your message." : "Your draft stays here until you can send it.",
    offered ? "" : failed ? "Billing isn't available right now." : "Subscribing isn't available right now.",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <StartNotice label="Plan needed" className={className}>
      <div className="min-w-0 flex-1 basis-56 space-y-0.5">
        <p className="font-medium">
          {failed ? "Your last payment failed. " : ""}
          {where === "task" ? "New messages need an active Cloud plan." : "Starting a Cloud task needs an active plan."}
        </p>
        {detail && <p className="text-muted">{detail}</p>}
      </div>
      {offered && (
        <button type="button" onClick={() => actions.openBilling()} className={webPrimary}>
          {next === "manage" ? "Manage billing" : "Subscribe"}
        </button>
      )}
    </StartNotice>
  );
}

/** The owner approves this wording. True only while the service lets the agents work without asking (`plan: false`). */
const FIRST_TASK = "The agent works without asking you first. It changes files, runs commands and uses the open internet on its own, in a cloud computer. Text hidden in a repository or on a web page can mislead it, so don't give it repositories or messages with secrets in them.";
const wasRead = (key: string) => {
  try {
    return localStorage.getItem(key) !== null;
  } catch {
    return false;
  }
};

/** Above a new cloud task's text box, until the user has confirmed it once: in this browser, or on this Mac for this account. Web: without a plan `PlanGate` stands there instead. */
export function FirstTaskNotice() {
  const account = useStore((s) => (IS_WEB ? null : `${s.cloudAccount?.endpoint} ${s.cloudAccount?.subject}`));
  const key = account === null ? "suneiro.web.firstTaskRead" : `suneiro.firstCloudTaskRead ${account}`;
  return <Unread key={key} id={key} />;
}
function Unread({ id }: { id: string }) {
  const [read, setRead] = useState(() => wasRead(id));
  const required = usePlanStore((s) => s.required);
  if (read || required) return null;
  return (
    <StartNotice label="Before your first task" className="mb-2">
      <p className="min-w-0 flex-1 basis-56 leading-relaxed">{FIRST_TASK}</p>
      <button
        type="button"
        onClick={() => {
          setRead(true);
          try {
            localStorage.setItem(id, "1");
          } catch {}
        }}
        className={webButton}
      >
        I understand
      </button>
    </StartNotice>
  );
}

/** Settings → Cloud: the plan in one line, with the way to its page. */
export function WebPlanRow() {
  const current = usePlanStore((s) => s.current);
  const required = usePlanStore((s) => s.required);
  const load = usePlanStore((s) => s.load);
  useEffect(() => {
    if (!useBilling.getState().wait) void actions.readPlan();
  }, []);
  const tasks = current && current.status !== "unknown" && current.entitled ? current.tasks : undefined;
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
      <PlanStatus current={current} required={required} load={load} />
      {tasks && <span className="text-muted">{taskLimitsLabel(tasks)}</span>}
      <button type="button" onClick={() => actions.openBilling()} className={clsx(webButton, "ml-auto")}>
        <CreditCard size={12} /> Billing
      </button>
    </div>
  );
}
