import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Loader2, MessageSquarePlus, RefreshCw } from "lucide-react";
import clsx from "clsx";
import { api, type CloudWorkspaceOperation, type SavedChanges } from "../lib/api";
import {
  parseCloudCheckpoints,
  parseCloudReview,
  reviewedCloudRequest,
  type CloudCheckpoint,
  type CloudReview,
} from "../lib/cloudReview";
import { ARCHIVED_HINT, NO_REPOSITORY_HINT, type ReadOnly } from "../lib/cloud";
import { filesInDiff } from "../lib/cloudReview";
import { WORKSPACE_GONE } from "../lib/cloudPublish";
import { errorCode } from "../lib/cloudError";
import { customerText } from "../lib/plans";
import { publishChat, setPublish, usePublishStore } from "../lib/publishStore";
import { CloudPullRequest, usePublishOffer } from "./CloudPullRequest";
import { IS_WEB } from "../lib/platform";
import { actions, toast, useStore } from "../lib/store";
import { NOTHING_SAVED } from "../lib/taskFailure";

/** A turn's end is told before everything of it is done; then the changes are read again a little later. */
const isBusy = (e: unknown) => errorCode(e) === "workspace_busy";
/** The files are more than the cloud sends, or than this app takes. */
const isTooLarge = (e: unknown) => errorCode(e) === "workspace_result_too_large" || /exceeded the (?:inline )?result budget/.test(String(e));
const BUSY_RETRIES = 5;
export const timing = { busyMs: 2_000 };
const readsSaved = () => IS_WEB && useStore.getState().cloudFeatures.savedChanges === true;

type Operation = Exclude<CloudWorkspaceOperation, "push" | "pr">;
const labels: Record<Operation, string> = {
  checkpoint: "Take checkpoint",
  restore_checkpoint: "Restore checkpoint",
  revert_file: "Discard file changes",
  commit: "Commit changes",
};

export function CloudChangesPanel({
  workspaceId,
  sessionId,
  readOnly = null,
}: {
  workspaceId: string;
  sessionId?: string;
  /** Web: why the workspace can't be read; what the cloud saved of its changes still can. */
  readOnly?: ReadOnly | null;
}) {
  const canWrite = useStore((s) => s.cloudScopes.includes("workspace:write"));
  const checkpoints = useStore((s) => s.cloudFeatures.checkpoints === true);
  const restore = useStore((s) => s.cloudFeatures.checkpointRestore === true);
  const canPush = useStore((s) => s.cloudFeatures.gitPublish === true);
  const [review, setReview] = useState<CloudReview | null>(null);
  /** Web: the task's sandbox is gone. What the cloud saved of its changes, or null when it saved nothing. */
  const [saved, setSaved] = useState<SavedChanges | null | undefined>();
  /** Web: they were saved, but the cloud doesn't have them any more. */
  const [expired, setExpired] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [large, setLarge] = useState(false);
  const offer = usePublishOffer(sessionId);
  /** A pull request is being made, bound to the files as they are: nothing else touches them meanwhile. */
  const publishes = usePublishStore((s) => !!(sessionId && s.chats[sessionId]?.run));
  /** The files as its steps read or left them. */
  const reviewed = usePublishStore((s) => (sessionId ? (s.chats[sessionId]?.review ?? null) : null));
  const [operation, setOperation] = useState<Operation | null>(
    null,
  );
  const [commentLine, setCommentLine] = useState<number | null>(null);
  const [comment, setComment] = useState("");
  const scroll = useRef<HTMLDivElement>(null);
  const epoch = useRef(0);
  // Web: over as soon as the cloud says so, before its files are gone.
  const ended = useStore((s) => (sessionId ? (s.views[sessionId]?.ended ?? false) : false));
  const working = useStore((s) => !!sessionId && ["running", "connecting"].includes(s.views[sessionId]?.state ?? ""));
  /** What the shown changes could miss: turns that ended, and the task's end. */
  const progress = useStore((s) => (sessionId ? `${s.views[sessionId]?.turnEnds ?? 0}${s.views[sessionId]?.ended ? " ended" : ""}` : ""));
  const progressNow = useRef(progress);
  progressNow.current = progress;
  const [read, setRead] = useState(progress);
  const [retries, setRetries] = useState(0);
  /** An action ended without a clear answer: that stays on screen until the user refreshes. */
  const [unclear, setUnclear] = useState(false);
  const hash = useRef<string | null>(null);
  /** An open action or comment is about what is shown. */
  const inUse = (!ended && !!operation) || commentLine !== null;
  const inUseNow = useRef(inUse);
  inUseNow.current = inUse;
  const refresh = useCallback(
    async (reconnect = false, byItself = false, tried = 0) => {
      const current = ++epoch.current;
      const upTo = progressNow.current;
      setBusy(true);
      setError(null);
      setLarge(false);
      setUnclear(false);
      try {
        if (reconnect && sessionId) await actions.reconnectCloud(sessionId);
        const live = readOnly
          ? undefined
          : await api.cloudWorkspaceState(workspaceId).catch((e) => {
              if (!readsSaved() || !WORKSPACE_GONE.has(e?.code)) throw e;
            });
        if (live === undefined) {
          let gone = false;
          const changes = await api.cloudSavedChanges(workspaceId).catch((e) => {
            if (e?.code !== "artifact_expired") throw e;
            gone = true;
            return null;
          });
          // Opened since: this is read again afterwards.
          if (current !== epoch.current || (byItself && inUseNow.current)) return;
          setSaved(changes);
          setExpired(gone);
          setReview(null);
          setOperation(null);
          setCommentLine(null);
          setBlocked(false);
          hash.current = null;
          setRead(upTo);
          actions.setDiffStats(workspaceId, changes ? filesInDiff(changes.diff) : []);
          return;
        }
        const snapshot = parseCloudReview(live);
        if (current !== epoch.current || (byItself && inUseNow.current)) return;
        setSaved(undefined);
        if (sessionId) {
          const { open, run } = publishChat(sessionId);
          // Somebody writes about what is shown, and that is something else now.
          if (open && !run && shown.current && shown.current.diff !== snapshot.diff) setPublish(sessionId, { note: { kind: "changed", at: Date.now() } });
          setPublish(sessionId, { review: null });
        }
        setReview(snapshot);
        setBlocked(false);
        setCommentLine(null);
        setComment("");
        setRead(upTo);
        setRetries(0);
        actions.setDiffStats(workspaceId, snapshot.files);
        // Nobody asked for this read: the same changes stay where they are.
        if (scroll.current && !(byItself && hash.current === snapshot.contentHash)) scroll.current.scrollTop = 0;
        hash.current = snapshot.contentHash;
      } catch (e) {
        if (current === epoch.current) {
          if (byItself && isBusy(e) && tried < BUSY_RETRIES) {
            setRetries((n) => n + 1);
            return;
          }
          setRead(upTo);
          setRetries(0);
          setLarge(isTooLarge(e));
          setError(customerText(String(e)));
          setBlocked(true);
        }
      } finally {
        if (current === epoch.current) setBusy(false);
      }
    },
    [workspaceId, sessionId, readOnly],
  );
  const shown = useRef(review);
  shown.current = review;
  useEffect(() => {
    // A step is under way: its files come from there, or are read when it has ended.
    if (!(sessionId && publishChat(sessionId).run)) void refresh();
    return () => {
      epoch.current++;
    };
  }, [refresh, sessionId]);
  useEffect(() => {
    if (!reviewed) return;
    epoch.current++;
    setBusy(false);
    setSaved(undefined);
    setError(null);
    setBlocked(false);
    setReview(reviewed);
    setRead(progressNow.current);
    hash.current = reviewed.contentHash;
    actions.setDiffStats(workspaceId, reviewed.files);
  }, [reviewed, workspaceId]);
  const published = useRef(publishes);
  useEffect(() => {
    if (published.current && !publishes && !shown.current) void refresh();
    published.current = publishes;
  }, [publishes, refresh]);
  // Read again when a turn or the task ends, but not under the user's hands.
  useEffect(() => {
    if (read === progress || busy || working || inUse || unclear || readOnly || publishes) return;
    // Nothing is left to read there; what is shown stays.
    if (ended && !readsSaved()) return;
    if (!retries) return void refresh(false, true);
    const timer = setTimeout(() => void refresh(false, true, retries), timing.busyMs);
    return () => clearTimeout(timer);
  }, [read, progress, busy, working, inUse, unclear, readOnly, ended, retries, refresh, publishes]);
  useEffect(() => {
    if (ended) setOperation(null);
  }, [ended]);
  const lines = useMemo(
    () => {
      const diff = review?.diff ?? saved?.diff;
      return diff ? diff.split("\n") : [];
    },
    [review, saved],
  );
  const savedFiles = useMemo(
    () => (saved ? filesInDiff(saved.diff).length : 0),
    [saved],
  );
  const why = readOnly === "repository" ? NO_REPOSITORY_HINT : readOnly ? ARCHIVED_HINT : "The task's sandbox has ended";
  // The task can't take a comment on what is only a record.
  const commentable = !!sessionId && !saved && !ended;
  const virtual = useVirtualizer({
    count: lines.length,
    getScrollElement: () => scroll.current,
    estimateSize: () => 20,
    overscan: 20,
  });
  const apply = async (
    input: {
      path?: string;
      message?: string;
      checkpoint?: string;
    },
    confirmed: boolean,
  ) => {
    if (!review || !operation || busy || blocked) return;
    const request = reviewedCloudRequest(review, operation, input, confirmed);
    setBusy(true);
    setError(null);
    setOperation(null);
    try {
      await api.cloudWorkspaceOperation(workspaceId, request);
      toast("Cloud action completed", "info");
      await refresh();
    } catch (e) {
      setError(customerText(String(e)));
      setBlocked(true);
      setUnclear(true);
    } finally {
      setBusy(false);
    }
  };
  const operations: Operation[] = canWrite && saved === undefined && !readOnly && !ended
    ? [
        "commit",
        "revert_file",
        ...(checkpoints ? ["checkpoint" as const] : []),
        ...(checkpoints && restore ? ["restore_checkpoint" as const] : []),
      ]
    : [];
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-xs">
        <span className="text-muted">
          {review
            ? review.files.length +
              (review.files.length === 1 ? " changed file · " : " changed files · ") +
              review.revision.slice(0, 12)
            : saved
              ? savedFiles + (savedFiles === 1 ? " changed file" : " changed files") + " · saved diff"
              : "Cloud changes"}
        </span>
        <span className="flex-1" />
        <button
          aria-label="Refresh cloud review"
          disabled={busy || !!operation || publishes}
          onClick={() => void refresh(blocked)}
          className="rounded p-1 text-muted hover:bg-hover disabled:opacity-50"
        >
          {busy ? (
            <Loader2 size={12} className="animate-spin" />
          ) : (
            <RefreshCw size={12} />
          )}
        </button>
      </div>
      {sessionId && offer && !readOnly && <CloudPullRequest sessionId={sessionId} offer={offer} review={review} large={large} />}
      {operations.length > 0 && (
        <div className="flex flex-wrap gap-1 border-b border-border px-2 py-1">
          {operations.map((item) => (
            <button
              key={item}
              disabled={!review || busy || blocked || publishes}
              onClick={() => setOperation(item)}
              className="rounded px-2 py-1 text-xs text-muted hover:bg-hover hover:text-fg disabled:opacity-40"
            >
              {labels[item]}
            </button>
          ))}
        </div>
      )}
      {error && !(large && offer?.kind === "button") && (
        <div
          role="alert"
          className="selectable border-b border-border px-3 py-2 text-xs text-danger"
        >
          {error}
          <p className="mt-1 text-muted">
            No action was replayed. Reconnect and refresh to inspect the task
            before trying again.
          </p>
        </div>
      )}
      {saved && (
        <div role="note" className="border-b border-border bg-hover/50 px-3 py-2 text-xs">
          <p>
            Saved {saved.duringTurn ? "during" : "after"} {saved.afterLastTurn ? "the last turn" : "an earlier turn"}, {new Date(saved.savedAt).toLocaleString()}.
            {saved.duringTurn ? " Later changes may be missing." : !saved.afterLastTurn && " Later changes are not in it."}
          </p>
          <p className="mt-0.5 text-muted">
            {why}, so its files can't be changed here.
          </p>
        </div>
      )}
      {saved === null && !error && (
        <p className="p-4 text-xs text-muted">
          {expired ? "The changes of this task are no longer stored." : `${why}. ${NOTHING_SAVED}.${canPush ? " Pushed branches are on GitHub." : ""}`}
        </p>
      )}
      {!review && saved === undefined && !(large && offer?.kind === "button") && (
        <p className="p-4 text-xs text-muted">
          {busy
            ? "Loading a revision-bound review…"
            : "Cloud changes appear after the task starts. Reconnect and refresh when ready."}
        </p>
      )}
      {review && !lines.length && (
        <p className="p-4 text-xs text-muted">
          No textual changes in this snapshot.
        </p>
      )}
      <div
        ref={scroll}
        className="selectable min-h-0 flex-1 overflow-auto bg-bg font-mono text-[11.5px]"
      >
        <div
          className="relative min-w-full"
          style={{ height: virtual.getTotalSize() }}
        >
          {virtual.getVirtualItems().map((row) => (
            <button
              key={row.key}
              type="button"
              disabled={!commentable}
              aria-label={"Comment on diff line " + (row.index + 1)}
              onClick={() => {
                setCommentLine(row.index);
                setComment("");
              }}
              className={clsx(
                "group absolute left-0 flex h-5 min-w-full items-center whitespace-pre px-2 text-left",
                lines[row.index].startsWith("+") &&
                  !lines[row.index].startsWith("+++") &&
                  "bg-add-bg text-add-fg",
                lines[row.index].startsWith("-") &&
                  !lines[row.index].startsWith("---") &&
                  "bg-del-bg text-del-fg",
                commentLine === row.index && "ring-1 ring-inset ring-accent",
              )}
              style={{ transform: "translateY(" + row.start + "px)" }}
            >
              <span className="mr-3 w-8 shrink-0 text-right text-faint">
                {row.index + 1}
              </span>
              <span>{lines[row.index] || " "}</span>
              {commentable && (
                <MessageSquarePlus
                  size={11}
                  className="ml-3 shrink-0 opacity-0 group-hover:opacity-100"
                />
              )}
            </button>
          ))}
        </div>
      </div>
      {commentLine !== null && review && sessionId && (
        <form
          className="border-t border-border p-2 text-xs"
          onSubmit={(e) => {
            e.preventDefault();
            if (!comment.trim()) return;
            actions.appendDraft(
              sessionId,
              "Please address this review comment on snapshot " +
                review.revision +
                " (content " +
                review.contentHash +
                "), unified diff line " +
                (commentLine + 1) +
                ":\n" +
                lines[commentLine] +
                "\n\n" +
                comment.trim(),
            );
            setCommentLine(null);
            setComment("");
          }}
        >
          <label className="text-muted">
            Comment on unified diff line {commentLine + 1}
            <textarea
              autoFocus
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              className="selectable mt-1 w-full resize-none rounded border border-border bg-bg p-2 text-fg"
              rows={2}
            />
          </label>
          <div className="mt-1 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setCommentLine(null)}
              className="rounded px-2 py-1 hover:bg-hover"
            >
              Cancel
            </button>
            <button
              disabled={!comment.trim()}
              className="rounded bg-accent px-2 py-1 text-accent-fg disabled:opacity-50"
            >
              Add to chat
            </button>
          </div>
        </form>
      )}
      {operation && review && !ended && (
        <CloudOperationDialog
          operation={operation}
          workspaceId={workspaceId}
          review={review}
          onClose={() => setOperation(null)}
          onApply={apply}
        />
      )}
    </div>
  );
}

function CloudOperationDialog({
  operation,
  workspaceId,
  review,
  onClose,
  onApply,
}: {
  operation: Operation;
  workspaceId: string;
  review: CloudReview;
  onClose: () => void;
  onApply: (
    input: {
        path?: string;
        message?: string;
        checkpoint?: string;
    },
    confirmed: boolean,
  ) => Promise<void>;
  }) {
  const [message, setMessage] = useState("");
  const [path, setPath] = useState("");
  const [checkpoint, setCheckpoint] = useState("");
  const [manifests, setManifests] = useState<CloudCheckpoint[]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (operation !== "restore_checkpoint") return;
    let live = true;
    void api.cloudCheckpoints(workspaceId).then(
      (value) => {
        if (live) setManifests(parseCloudCheckpoints(value));
      },
      (e) => {
        if (live) setError(customerText(String(e)));
      },
    );
    return () => {
      live = false;
    };
  }, [operation, workspaceId]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);
  const valid =
    confirmed &&
    (operation !== "commit" || !!message.trim()) &&
    (operation !== "revert_file" || !!path) &&
    (operation !== "restore_checkpoint" || !!checkpoint);
  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 pt-24"
      onMouseDown={onClose}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-label={labels[operation]}
        className="w-[460px] max-w-[92vw] space-y-3 rounded-xl border border-border bg-elevated p-4 shadow-xl"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          if (!valid) return;
          void onApply({ path, message, checkpoint }, confirmed).catch((e) =>
            setError(customerText(String(e))),
          );
        }}
      >
        <div className="font-medium">{labels[operation]}</div>
        <p className="text-xs text-muted">
          Applies only to reviewed revision{" "}
          <code>{review.revision.slice(0, 12)}</code>. If its contents changed,
          the server must reject this action.
        </p>
        {operation === "commit" && (
          <label className="block text-xs text-muted">
            Commit message
            <input
              autoFocus
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              maxLength={10000}
              className="selectable mt-1 w-full rounded border border-border bg-bg p-2 text-fg"
            />
          </label>
        )}
        {operation === "revert_file" && (
          <label className="block text-xs text-muted">
            File to discard
            <select
              aria-label="Reviewed file to discard"
              value={path}
              onChange={(e) => setPath(e.target.value)}
              className="mt-1 w-full rounded border border-border bg-bg p-2 text-fg"
            >
              <option value="">Choose a reviewed file</option>
              {review.files.map((file) => (
                <option key={file.path} value={file.path}>
                  {file.path}
                </option>
              ))}
            </select>
          </label>
        )}
        {operation === "restore_checkpoint" && (
          <label className="block text-xs text-muted">
            Immutable checkpoint
            <select
              aria-label="Cloud checkpoint"
              value={checkpoint}
              onChange={(e) => setCheckpoint(e.target.value)}
              className="mt-1 w-full rounded border border-border bg-bg p-2 text-fg"
            >
              <option value="">Choose a checkpoint</option>
              {manifests.map((manifest) => (
                <option key={manifest.sha} value={manifest.sha}>
                  {manifest.sha}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="flex items-start gap-2 text-xs">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(e) => setConfirmed(e.target.checked)}
            className="mt-0.5"
          />
          <span>
            I reviewed this snapshot and confirm this action. No automatic
            retry.
          </span>
        </label>
        {error && (
          <p role="alert" className="selectable text-xs text-danger">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2 text-xs">
          <button
            type="button"
            onClick={onClose}
            className="rounded px-3 py-1.5 hover:bg-hover"
          >
            Cancel
          </button>
          <button
            disabled={!valid}
            className="rounded bg-accent px-3 py-1.5 text-accent-fg disabled:opacity-50"
          >
            {labels[operation]}
          </button>
        </div>
      </form>
    </div>
  );
}
