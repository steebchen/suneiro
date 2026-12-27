import { useEffect, useState } from "react";
import clsx from "clsx";
import { CreditCard, GitBranch, Pencil, Plus, RotateCw } from "lucide-react";
import { chatStatus, elapsed, lastTurn } from "../lib/cloudStatus";
import { customerText, usePlanStore } from "../lib/plans";
import { IS_WEB } from "../lib/platform";
import type { Outgoing } from "../lib/sentDraft";
import { actions, shownOutgoing, useStore } from "../lib/store";

const button = "flex items-center gap-1.5 rounded-md border border-border bg-elevated px-2.5 py-1.5 text-fg hover:bg-hover disabled:opacity-50";

/** Cloud: what is happening between Send and the answer. One element that stays, so a screen reader says each change once. */
export function CloudStatus({ sessionId }: { sessionId: string }) {
  const status = useStore((s) => {
    const view = s.views[sessionId];
    if (!view) return null;
    const outgoing = shownOutgoing(view);
    // Before the chat is read, nobody knows what the agent is at.
    return view.loaded || view.historyError || outgoing ? chatStatus(view, outgoing) : null;
  });
  const since = useStore((s) => {
    const view = s.views[sessionId];
    return view && !shownOutgoing(view) ? lastTurn(view.transcript).since : null;
  });
  return (
    <div role="status" data-cloud-status className={clsx("mx-auto flex w-full max-w-3xl items-start gap-2 px-5 text-xs text-muted", status && "pt-2 pb-4")}>
      {status && (
        <>
          <span className="pulse mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
          <span className="min-w-0">{status}</span>
          {since !== null && <Elapsed since={since} />}
        </>
      )}
    </div>
  );
}

/** Counted from the message's time in the cloud, so a reload doesn't start it over. */
function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <span aria-hidden="true" data-elapsed className="shrink-0 text-faint tabular-nums">
      {elapsed(since, now)}
    </span>
  );
}

/** Below a message that was not sent (web), or isn't confirmed: why, and what the user can do. */
export function SendProblem({ sessionId, message, readOnly }: { sessionId: string; message: Outgoing; readOnly: boolean }) {
  const billing = useStore((s) => s.cloudFeatures.billing === true);
  const planNeeded = usePlanStore((s) => s.required);
  const waits = useStore((s) => s.modelChoices[sessionId]?.held?.operation === message.operation);
  const { state, reason, action, lost } = message;
  if (state !== "refused" && state !== "unsure") return null;
  const images = lost ? ` Its ${lost === 1 ? "image was" : "images were"} lost with the reload. Choose Edit and attach ${lost === 1 ? "it" : "them"} again.` : "";
  return (
    <div role="alert" data-send-problem className="flex max-w-[85%] flex-col items-end gap-2 pt-1.5 pb-2 text-right text-xs">
      <p className="wrap-anywhere text-muted">
        <span className="font-medium text-del-fg">{state === "refused" ? "Not sent." : "Not confirmed."}</span> {reason && customerText(reason)}
        {images}
      </p>
      {!readOnly && <div className="flex flex-wrap justify-end gap-2">
        {action === "plans" && planNeeded && (
          <button type="button" onClick={() => actions.openBilling()} className={button}>
            <CreditCard size={12} /> {billing ? "See plans" : "Billing"}
          </button>
        )}
        {action === "start" && (
          <button type="button" onClick={() => void actions.startOver(sessionId, true, true)} title="Opens a new task with this message in the text box. Nothing is sent." className={button}>
            <GitBranch size={12} /> Choose another start
          </button>
        )}
        {action === "new-task" && (
          <button type="button" onClick={() => void actions.startOver(sessionId)} title="Opens a new task with this message in the text box. Nothing is sent." className={button}>
            <Plus size={12} /> Start a new task
          </button>
        )}
        {(!action || (!IS_WEB && action === "edit") || (action === "plans" && !planNeeded)) && !lost && (
          <button type="button" onClick={() => void actions.sendAgain(sessionId)} disabled={waits} aria-busy={waits} title="Sends this message. The cloud takes it only once." className={button}>
            <RotateCw size={12} className={clsx(waits && "animate-spin")} /> Try again
          </button>
        )}
        {/* The desktop core takes no other message before the cloud has an answer to this one, or the user gives it up. */}
        {(IS_WEB || action === "edit") && <button type="button" onClick={() => (IS_WEB ? actions.editFailed(sessionId) : void actions.giveUp(sessionId))} title="Moves the message back to the text box" className={button}>
          <Pencil size={12} /> Edit
        </button>}
      </div>}
    </div>
  );
}
