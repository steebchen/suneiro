import { useEffect, useState } from "react";
import { BookOpen, Loader2, RotateCw } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { NO_REPOSITORY } from "../lib/cloud";
import { actions, useStore } from "../lib/store";

const button = "flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-xs text-fg hover:bg-hover disabled:opacity-50";

/** Web: a chat whose history isn't here yet, so that it never looks like an empty one. */
export function HistoryNotice({ sessionId }: { sessionId: string }) {
  const error = useStore((s) => s.views[sessionId]?.historyError ?? null);
  const [busy, setBusy] = useState(false);
  if (!error)
    return (
      <div role="status" className="mx-auto mt-24 flex max-w-md items-center justify-center gap-2 px-5 text-muted">
        <Loader2 size={13} className="animate-spin" /> Loading chat…
      </div>
    );
  return (
    <div role="alert" className="mx-auto mt-24 flex max-w-md flex-col items-center gap-3 px-5 text-center text-muted">
      <p className="text-fg">{error === "unavailable" ? "Suneiro Cloud can't read this chat's history right now." : "This chat couldn't be loaded."}</p>
      <p className="text-xs">{error === "unavailable" ? "Nothing is lost. Suneiro keeps trying while the chat is open." : "Check your connection, then try again."}</p>
      <button
        type="button"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            await actions.loadHistory(sessionId);
          } finally {
            setBusy(false);
          }
        }}
        className={button}
      >
        {busy ? <Loader2 size={12} className="animate-spin" /> : <RotateCw size={12} />} Try again
      </button>
    </div>
  );
}

/** Web: instead of the composer, in a chat whose repository the account lost. Text that was not sent stays readable. */
export function ReadOnlyNotice({ sessionId }: { sessionId: string }) {
  const unsent = useStore(useShallow((s) => [...(s.views[sessionId]?.queued ?? []).map((q) => q.text), s.drafts[sessionId] ?? ""].filter((t) => t.trim())));
  // The model picker of the composer connects a chat otherwise.
  useEffect(() => void actions.reconnectCloud(sessionId), [sessionId]);
  return (
    <div role="note" className="space-y-2 rounded-xl border border-border bg-elevated px-3.5 py-3 text-xs">
      <p className="flex items-start gap-2 text-[13px]">
        <BookOpen size={14} className="mt-0.5 shrink-0 text-muted" /> {NO_REPOSITORY}
      </p>
      {unsent.length > 0 && (
        <div>
          <p className="text-muted">Not sent:</p>
          <p className="selectable mt-1 max-h-40 overflow-y-auto rounded-md bg-hover px-2.5 py-1.5 whitespace-pre-wrap wrap-anywhere">{unsent.join("\n\n")}</p>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 text-muted">
        <button type="button" onClick={() => actions.openSettings(true)} className={button}>
          Connect the repository
        </button>
        <span>Once it is connected again, you can go on here.</span>
      </div>
    </div>
  );
}
