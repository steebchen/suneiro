import { useState } from "react";
import { ExternalLink, Loader2, Plus, RotateCw } from "lucide-react";
import { actions, repositoryLost, unsentText, useStore } from "../lib/store";
import { usePlanStore } from "../lib/plans";
import { LOST_WHILE, NEVER_STARTED, type TaskFailure, withoutWayOn } from "../lib/taskFailure";
import { IS_WEB } from "../lib/platform";
import { DISCORD_URL } from "../lib/web/support";
import { CopySupportDetails } from "./WebSupport";

const button = "flex items-center gap-1.5 rounded-md border border-border bg-elevated px-2.5 py-1.5 text-fg hover:bg-hover disabled:opacity-50";
const quiet = "flex items-center gap-1 px-1 py-1.5 text-muted underline hover:text-fg disabled:opacity-50";

/** Web, and on the Mac for a task that never started: why a cloud task stopped, which task it was, and the step that fits; only a note when its last turn had finished. `command`: what ran when the connection to its machine was lost. Nothing here resends a message. */
export function CloudTaskFailure({ sessionId, failure, command }: { sessionId: string; failure: TaskFailure; command?: string }) {
  const [busy, setBusy] = useState(false);
  // An expired task's messages may be gone.
  const message = useStore((s) => s.views[sessionId]?.transcript.items.some((it) => it.kind === "user") ?? false);
  const startable = useStore((s) => !repositoryLost(s, s.workspaces.find((w) => s.sessions[w.id]?.some((x) => x.id === sessionId))?.repoId));
  const unsent = useStore((s) => !!unsentText(s, sessionId));
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
    } finally {
      setBusy(false);
    }
  };
  // Without a plan no task starts; the notice above the composer says what is needed.
  const planNeeded = usePlanStore((s) => s.required);
  // A task whose files are kept goes on in this chat.
  const ended = useStore((s) => s.views[sessionId]?.ended ?? false);
  const startNew = failure.next === "new-task" && ended && startable && !planNeeded;
  // Perhaps no machine can be started for a while. Only the text says so, so no button may stand out more than it.
  const look = failure.code === NEVER_STARTED ? quiet : button;
  // Nothing went wrong: the answer is there, and only the next task needs a new one.
  if (failure.finished)
    return (
      <div role="note" className="my-2 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-border bg-elevated px-3 py-2.5 text-xs">
        <p className="selectable min-w-0 flex-1 basis-56 leading-relaxed text-muted">{planNeeded ? withoutWayOn(failure.message) : failure.message}</p>
        {startNew && (
          <button type="button" disabled={busy} onClick={() => void run(() => actions.startOver(sessionId, false))} title={`Opens a new task on the same repository${unsent ? " with your unsent text in the composer" : ""}. Nothing is sent.`} className={button}>
            {busy ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />} Start a new task
          </button>
        )}
      </div>
    );
  return (
    <div role="alert" className="my-2 space-y-2 rounded-md border border-del-fg/30 bg-del-bg px-3 py-2.5 text-xs">
      <p className="selectable text-[13px] leading-relaxed wrap-anywhere text-del-fg">{command ? <>{LOST_WHILE[0]}<code className="font-mono text-xs">{command}</code>{LOST_WHILE[1]}</> : failure.message}</p>
      <p className="selectable text-[11px] wrap-anywhere text-muted">
        Task <span className="font-mono">{failure.taskId}</span> · <span className="font-mono">{failure.code}</span>
        {failure.at !== null && <> · {new Date(failure.at).toLocaleString()}</>}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {startNew && (
          <button type="button" disabled={busy} onClick={() => void run(() => actions.startOver(sessionId, true, failure.code === "source_revision_unavailable"))} title={`Opens a new task on the same repository${message ? " with your message in the composer" : ""}. Nothing is sent.`} className={look}>
            {busy ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />} {message ? "Start a new task with this message" : "Start a new task"}
          </button>
        )}
        {failure.next === "check-status" && (
          <button type="button" disabled={busy} onClick={() => void run(() => actions.reconnectCloud(sessionId))} title="Reads the task's current state. Your message is not sent again." className={look}>
            {busy ? <Loader2 size={12} className="animate-spin" /> : <RotateCw size={12} />} Check status
          </button>
        )}
        {IS_WEB && (
          <>
            <CopySupportDetails details={failure} className={look} />
            <a href={DISCORD_URL} target="_blank" rel="noreferrer" className={quiet}>
              Get help <ExternalLink size={11} />
            </a>
          </>
        )}
      </div>
    </div>
  );
}
