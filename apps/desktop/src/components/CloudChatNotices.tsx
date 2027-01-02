import { listOf, unsentTexts } from "../lib/web/queueActions";
import { MISMATCH } from "../lib/taskRepositories";
import { useEffect, useState } from "react";
import { ArchiveRestore, BookOpen, Loader2, RotateCw } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { deletionNotice, shownDeletion } from "../lib/archive";
import { ARCHIVED_NOTE, NO_REPOSITORY, NOT_RESTORABLE, type ReadOnly } from "../lib/cloud";
import type { SentDraft } from "../lib/sentDraft";
import { actions, useStore } from "../lib/store";
import { useNow } from "../lib/useNow";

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

/** Instead of the composer, in a chat that can only be read: it is archived, or the account lost its repository. Text that was not sent stays readable. */
export function ReadOnlyNotice({ sessionId, workspaceId, reason }: { sessionId: string; workspaceId: string; reason: ReadOnly }) {
  const unsent = useStore(useShallow((s) => [...(s.views[sessionId]?.queued ?? []).map((q) => q.text), ...unsentTexts(listOf(s.views[sessionId])), s.drafts[sessionId] ?? ""].filter((t) => t.trim())));
  const unsure = useStore((s) => (s.views[sessionId]?.queued ?? []).some((q) => q.operation) || !!s.views[sessionId]?.cloudQueue?.adding.some((a) => a.state === "unsure") || mayBeSent(s.sentDrafts[sessionId]));
  const archived = useStore((s) => s.workspaces.find((w) => w.id === workspaceId)?.status === "archived");
  const restorable = useStore((s) => s.workspaces.find((w) => w.id === workspaceId)?.restorable !== false);
  const deleteAt = useStore((s) => shownDeletion(s.workspaces.find((w) => w.id === workspaceId), s.archiveDays));
  const now = useNow(60_000);
  const [busy, setBusy] = useState(false);
  // The model picker of the composer connects a chat otherwise.
  useEffect(() => void actions.reconnectCloud(sessionId), [sessionId]);
  return (
    <div role="note" className="space-y-2 rounded-xl border border-border bg-elevated px-3.5 py-3 text-xs">
      <p className="flex items-start gap-2 text-[13px]">
        <BookOpen size={14} className="mt-0.5 shrink-0 text-muted" /> {reason === "repository" ? NO_REPOSITORY : reason === "mismatch" ? MISMATCH : restorable ? ARCHIVED_NOTE : NOT_RESTORABLE}
      </p>
      {deleteAt !== null && <p className="text-[13px]">{deletionNotice(deleteAt, now, restorable && reason !== "repository")}</p>}
      {unsent.length > 0 && (
        <div>
          <p className="text-muted">{unsure ? "Not confirmed, it may have been sent:" : "Not sent:"}</p>
          <p className="selectable mt-1 max-h-40 overflow-y-auto rounded-md bg-hover px-2.5 py-1.5 whitespace-pre-wrap wrap-anywhere">{unsent.join("\n\n")}</p>
        </div>
      )}
      {reason === "repository" ? (
        <div className="flex flex-wrap items-center gap-2 text-muted">
          <button type="button" onClick={() => actions.openSettings(true)} className={button}>
            Connect the repository
          </button>
          <span>{!archived ? "Once it is connected again, you can go on here. You can still delete the task." : restorable ? "This task is archived. Once the repository is connected again, you can restore it. You can still delete it." : "This task is archived. You can still delete it."}</span>
        </div>
      ) : reason === "mismatch" ? null : (
        restorable && (
          <div className="flex flex-wrap items-center gap-2 text-muted">
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await actions.restoreWorkspace(workspaceId);
                } finally {
                  setBusy(false);
                }
              }}
              className={button}
            >
              {busy ? <Loader2 size={12} className="animate-spin" /> : <ArchiveRestore size={12} />} Restore
            </button>
            <span>Once it is restored, you can go on here.</span>
          </div>
        )
      )}
    </div>
  );
}

const mayBeSent = (sent: SentDraft | undefined) => !!sent?.pending && sent.pending.missing !== true && sent.state !== "cleared";

/** Web: the text in the composer was sent before, or may have been. After GitHub or a hosted page only its place was kept. */
export function SentDraftNote({ sessionId }: { sessionId: string }) {
  const state = useStore((s) => s.sentDrafts[sessionId]?.state);
  const editsLost = useStore((s) => s.sentDrafts[sessionId]?.editsLost === true);
  const unsure = useStore((s) => mayBeSent(s.sentDrafts[sessionId]));
  const missing = useStore((s) => s.sentDrafts[sessionId]?.pending?.missing === true);
  const text =
    unsure && (state === "unconfirmed" || state === "draft")
      ? "Suneiro Cloud didn't confirm this message, so it may have been sent. It leaves the composer once the cloud shows it. Sending it again unchanged is safe: it is never sent twice."
    : missing && state === "unconfirmed"
      ? "Suneiro Cloud doesn't have this message. It was not sent."
    : state === "reading"
      ? "Getting your message back…"
      : state === "gone"
        ? "The message that was here can't be read from Suneiro Cloud any more."
        : state === "unavailable"
          ? "The message that was here can't be read from Suneiro Cloud right now. You still find it in the task it came from."
          : state === "draft" && editsLost
            ? "This is the message as you first sent it. Your changes to it were lost when you left this page."
            : null;
  return text && <p role="status" className="mb-2 rounded-lg border border-border bg-elevated px-3 py-2 text-xs text-muted">{text}</p>;
}
