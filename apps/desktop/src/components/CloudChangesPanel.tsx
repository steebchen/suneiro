import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Loader2, MessageSquarePlus, RefreshCw } from "lucide-react";
import clsx from "clsx";
import { api, type CloudWorkspaceOperation, type SavedChanges } from "../lib/api";
import { isDamaged, type Moment, SAVED, savedText, savedWhen, type Shown } from "../lib/savedChanges";
import {
  parseCloudCheckpoints,
  parseCloudReview,
  reviewedCloudRequest,
  type CloudCheckpoint,
  type CloudReview,
} from "../lib/cloudReview";
import { ARCHIVED_HINT, NO_REPOSITORY_HINT, type ReadOnly } from "../lib/cloud";
import { filesInDiff } from "../lib/cloudReview";
import { errorCode } from "../lib/cloudError";
import { FILES_NOT_COMPARED } from "../lib/cloudPublish";
import { customerText } from "../lib/plans";
import { actsIn, beginFileAction, clearFileAction, fileActionKey, useFileActions } from "../lib/fileActions";
import { MISMATCH_HINT } from "../lib/taskRepositories";
import { publishChat, setPublish, usePublishStore } from "../lib/publishStore";
import { CloudPullRequest, usePublishOffer } from "./CloudPullRequest";
import { PatchButtons } from "./PatchButtons";
import { actions, taskStarted, toast, useStore } from "../lib/store";
import { changesMissing, NOTHING_SAVED } from "../lib/taskFailure";
import type { Item } from "../lib/transcript";

/** A turn's end is told before everything of it is done; then the changes are read again a little later. */
const isBusy = (e: unknown) => errorCode(e) === "workspace_busy";
/** The files are more than the cloud sends, or than this app takes. */
const isTooLarge = (e: unknown) => errorCode(e) === "workspace_result_too_large" || /exceeded the (?:inline )?result budget/.test(String(e));
const BUSY_RETRIES = 5;
export const timing = {
  busyMs: 2_000,
  /** So long the machine has for its answer, until what the cloud saved is shown meanwhile. */
  liveMs: 20_000,
  /** Saves that come together are one read. */
  savesMs: 100,
  /** The save after a turn has come by then, also one that no event told of. */
  lookMs: 45_000,
};
/** Suneiro Cloud gives out the changes it saved. Reading them needs no machine. */
const readsSaved = () => useStore.getState().cloudFeatures.savedChanges === true;
const viewOf = (sessionId: string | undefined) => (sessionId ? useStore.getState().views[sessionId] : undefined);
const momentOf = (sessionId: string | undefined): Moment => {
  const view = viewOf(sessionId);
  return { running: view?.state === "running", turnEnds: view?.turnEnds ?? 0 };
};

/** The one sentence of the chat about changes that could not be saved. */
function unsavedIn(items: Item[]) {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === "error" && item.unsaved) return item.unsaved;
  }
}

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
  repository,
}: {
  workspaceId: string;
  sessionId?: string;
  /** Web: why the workspace can't be read; what the cloud saved of its changes still can. */
  readOnly?: ReadOnly | null;
  /** One of several repositories of the task; without an ID, its first one. */
  repository?: { id?: string; name: string };
}) {
  const repositoryId = repository?.id;
  /** Pull requests and the task's numbers in the lists are about its first repository. */
  const prChat = repositoryId ? undefined : sessionId;
  const canWrite = useStore((s) => s.cloudScopes.includes("workspace:write"));
  const checkpoints = useStore((s) => s.cloudFeatures.checkpoints === true) && !repository;
  const restore = useStore((s) => s.cloudFeatures.checkpointRestore === true);
  const canPush = useStore((s) => s.cloudFeatures.gitPublish === true);
  const [review, setReview] = useState<CloudReview | null>(null);
  /** In place of the files as they are now: what the cloud saved last of the changes, or null when it saved nothing. */
  const [saved, setSaved] = useState<Shown | null | undefined>();
  /** They were saved, but the cloud doesn't have them any more. */
  const [expired, setExpired] = useState(false);
  /** The files as they are now were asked for and can't be shown. */
  const [failed, setFailed] = useState(false);
  /** Neither could be read, or an action on the files wasn't confirmed. */
  const [unread, setError] = useState<"unread" | null>(null);
  const [reading, setBusy] = useState(false);
  const [unreadable, setBlocked] = useState(false);
  /** What became of the last action on these files, also if it ended while something else was shown. */
  const actionKey = fileActionKey(workspaceId, repositoryId);
  const problem = useFileActions((s) => s.actions[actionKey]?.problem);
  const acting = useFileActions((s) => actsIn(s.actions, workspaceId));
  /** It ended without a clear answer: that stays on screen until the user refreshes. */
  const unclear = problem === "unconfirmed";
  const error = problem ?? unread;
  const busy = reading || acting;
  const blocked = unreadable || unclear;
  const [large, setLarge] = useState(false);
  const offer = usePublishOffer(prChat);
  /** A pull request is being made, bound to the files as they are: nothing else touches them meanwhile. */
  const publishes = usePublishStore((s) => !!(prChat && s.chats[prChat]?.run));
  /** The files as its steps read or left them. */
  const reviewed = usePublishStore((s) => (prChat ? (s.chats[prChat]?.review ?? null) : null));
  const [operation, setOperation] = useState<Operation | null>(
    null,
  );
  const [commentLine, setCommentLine] = useState<number | null>(null);
  const [comment, setComment] = useState("");
  const scroll = useRef<HTMLDivElement>(null);
  const epoch = useRef(0);
  // Web: over as soon as the cloud says so, before its files are gone.
  const paused = useStore((s) => !!sessionId && !!s.views[sessionId]?.pause);
  const ended = useStore((s) => (sessionId ? (s.views[sessionId]?.ended ?? false) : false)) || paused;
  const working = useStore((s) => !!sessionId && ["running", "connecting"].includes(s.views[sessionId]?.state ?? ""));
  /** What the shown changes could miss: turns that ended, and the task's end. */
  const progress = useStore((s) => (sessionId ? `${s.views[sessionId]?.turnEnds ?? 0}${s.views[sessionId]?.ended || s.views[sessionId]?.pause ? " ended" : ""}` : ""));
  const progressNow = useRef(progress);
  progressNow.current = progress;
  const [read, setRead] = useState(progress);
  const [retries, setRetries] = useState(0);
  const hash = useRef<string | null>(null);
  const running = useStore((s) => !!sessionId && s.views[sessionId]?.state === "running");
  const turnEnds = useStore((s) => (sessionId ? (s.views[sessionId]?.turnEnds ?? 0) : 0));
  /** A draft has no files yet. */
  const started = useStore((s) => !sessionId || !s.views[sessionId]?.loaded || taskStarted(s.views[sessionId]));
  const startedNow = useRef(started);
  startedNow.current = started;
  /** Saves that were told of, and looks for one that wasn't: each new number is a reason to read the saved changes again. */
  const stored = useStore((s) => (sessionId ? (s.views[sessionId]?.changesStored ?? 0) : 0));
  const [looks, setLooks] = useState(0);
  const saves = stored + looks;
  const savesNow = useRef(saves);
  savesNow.current = saves;
  const [savesRead, setSavesRead] = useState(saves);
  const [storing, setStoring] = useState(false);
  /** The saved diff that is on the screen: the same one stays where it was scrolled to. */
  const savedDiff = useRef<string | null>(null);
  /** Counts up when the files as they are now are put on the screen: a read of the saved changes from before must not replace them. */
  const filesShown = useRef(0);
  const patience = useRef<ReturnType<typeof setTimeout>>(undefined);
  /** An open action or comment is about what is shown. */
  const inUse = (!ended && !!operation) || commentLine !== null;
  const inUseNow = useRef(inUse);
  inUseNow.current = inUse;
  const shown = useRef(review);
  shown.current = review;
  /** The files that were shown last, also if saved changes took their place since. */
  const lookedAt = useRef<string | null>(null);
  if (review) lookedAt.current = review.diff;
  /** In place of the files. `asked`: the chat when the cloud was asked. */
  const putSaved = useCallback(
    (changes: SavedChanges | null, asked: Moment, gone = false) => {
      setSaved(changes && { ...changes, asked });
      setExpired(gone);
      setReview(null);
      setError(null);
      setBlocked(false);
      setOperation(null);
      setCommentLine(null);
      hash.current = null;
      if (scroll.current && savedDiff.current !== (changes?.diff ?? null)) scroll.current.scrollTop = 0;
      savedDiff.current = changes?.diff ?? null;
      // The files of a pull request's last step are no longer what is shown.
      if (prChat && !publishChat(prChat).run && publishChat(prChat).review) setPublish(prChat, { review: null });
      // That nothing is saved says nothing about the files of a task that goes on.
      if (!repositoryId && (changes || readOnly || viewOf(sessionId)?.ended || viewOf(sessionId)?.pause)) actions.setDiffStats(workspaceId, changes ? filesInDiff(changes.diff) : []);
    },
    [workspaceId, sessionId, prChat, repositoryId, readOnly],
  );
  /**
   * Shows the files as they are now, or what the cloud saved last: at once while the agent works, when the machine refuses or fails for
   * whatever reason, and when it hasn't answered for a while (then its answer still counts). `byItself`: nobody asked for it.
   */
  const refresh = useCallback(
    async (reconnect = false, byItself = false, tried = 0) => {
      const current = ++epoch.current;
      const isCurrent = () => current === epoch.current;
      // Opened since: this is read again afterwards.
      const mayShow = () => isCurrent() && !(byItself && inUseNow.current);
      const upTo = progressNow.current;
      clearTimeout(patience.current);
      setError(null);
      setLarge(false);
      clearFileAction(actionKey);
      if (!startedNow.current) {
        setBusy(false);
        return;
      }
      setBusy(true);
      let live = false;
      const showLive = (snapshot: CloudReview) => {
        live = true;
        filesShown.current++;
        setSaved(undefined);
        savedDiff.current = null;
        setFailed(false);
        setError(null);
        if (prChat) {
          const { open, run } = publishChat(prChat);
          // Somebody writes about what is shown, and that is something else now.
          if (open && !run && lookedAt.current !== null && lookedAt.current !== snapshot.diff) setPublish(prChat, { note: { kind: "changed", at: Date.now() } });
          setPublish(prChat, { review: null });
        }
        setReview(snapshot);
        setBlocked(false);
        setCommentLine(null);
        setComment("");
        setRead(upTo);
        setRetries(0);
        if (!repositoryId) actions.setDiffStats(workspaceId, snapshot.files);
        // Nobody asked for this read: the same changes stay where they are.
        if (scroll.current && !(byItself && hash.current === snapshot.contentHash)) scroll.current.scrollTop = 0;
        hash.current = snapshot.contentHash;
      };
      const showSaved = async (liveFailed: boolean) => {
        const asked = momentOf(sessionId);
        const upToSave = savesNow.current;
        let changes: SavedChanges | null = null;
        let gone = false;
        try {
          if (!readOnly && !readsSaved()) throw new Error("This cloud saves no changes");
          changes = await api.cloudSavedChanges(workspaceId, repositoryId);
        } catch (e) {
          gone = errorCode(e) === "artifact_expired";
          if (!gone) {
            if (!isCurrent() || live) return;
            // What is shown stays, with its time.
            setRead(upTo);
            setRetries(0);
            setError("unread");
            setBlocked(true);
            return;
          }
        }
        if (live || !mayShow()) return;
        // A pull request is being made from the files on the screen: they stay. After a reload there are none.
        if (shown.current && prChat && publishChat(prChat).run) return;
        setFailed(liveFailed);
        setRead(upTo);
        setRetries(0);
        setSavesRead(upToSave);
        putSaved(changes, asked, gone);
      };
      const ask = async () => {
        if (sessionId && (reconnect || (!readOnly && viewOf(sessionId)?.state === "disconnected"))) await actions.reconnectCloud(sessionId);
        // While the agent works, the cloud refuses to look at its files. A paused task has no machine to ask.
        if (readOnly || viewOf(sessionId)?.pause || (readsSaved() && momentOf(sessionId).running)) return null;
        return parseCloudReview(await api.cloudWorkspaceState(workspaceId, repositoryId));
      };
      const answer = ask();
      const first = await new Promise<{ review: CloudReview | null } | { error: unknown } | "late">((done) => {
        answer.then((review) => done({ review }), (error) => done({ error }));
        patience.current = setTimeout(() => done("late"), timing.liveMs);
      });
      if (!isCurrent()) return;
      clearTimeout(patience.current);
      if (first === "late") {
        // Its answer still counts, unless a turn has begun since: then it is older than what is shown.
        answer.then((review) => { if (review && mayShow() && !momentOf(sessionId).running) showLive(review); }, () => {});
        await showSaved(true);
      } else if ("error" in first) {
        if (byItself && isBusy(first.error) && tried < BUSY_RETRIES) setRetries((n) => n + 1);
        else {
          setLarge(isTooLarge(first.error));
          await showSaved(true);
        }
      } else if (!first.review) await showSaved(false);
      else if (mayShow()) showLive(first.review);
      if (isCurrent()) setBusy(false);
    },
    [workspaceId, sessionId, prChat, repositoryId, actionKey, readOnly, putSaved],
  );
  useEffect(() => {
    // A step is under way: its files come from there, or are read when it has ended.
    // So does an action of this task, and after one that wasn't confirmed only the user looks again.
    const { actions: all } = useFileActions.getState();
    if (!(prChat && publishChat(prChat).run) && !actsIn(all, workspaceId) && all[actionKey]?.problem !== "unconfirmed") void refresh();
    return () => {
      epoch.current++;
      clearTimeout(patience.current);
    };
  }, [refresh, sessionId, started]);
  useEffect(() => {
    if (!reviewed) return;
    epoch.current++;
    setBusy(false);
    setSaved(undefined);
    savedDiff.current = null;
    setFailed(false);
    setError(null);
    setBlocked(false);
    setReview(reviewed);
    setRead(progressNow.current);
    hash.current = reviewed.contentHash;
    actions.setDiffStats(workspaceId, reviewed.files);
  }, [reviewed, workspaceId]);
  const acted = useRef(acting);
  useEffect(() => {
    const ended = acted.current && !acting;
    acted.current = acting;
    if (ended && !useFileActions.getState().actions[actionKey]?.problem) void refresh();
  }, [acting, actionKey, refresh]);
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

  /** The files as they are now aren't shown, and not only not yet. */
  const noFiles = !review && (saved !== undefined || error !== null);
  // A new save, while no files are shown: only what the cloud saved is read again, one read at a time. If that fails, what is shown stays.
  useEffect(() => {
    if (savesRead === saves || storing || busy || !noFiles || !readsSaved()) return;
    const timer = setTimeout(() => {
      const current = epoch.current;
      const files = filesShown.current;
      const asked = momentOf(sessionId);
      setStoring(true);
      void api
        .cloudSavedChanges(workspaceId, repositoryId)
        .then((changes) => { if (current === epoch.current && files === filesShown.current) putSaved(changes, asked); }, () => {})
        .then(() => {
          setSavesRead(saves);
          setStoring(false);
        });
    }, timing.savesMs);
    return () => clearTimeout(timer);
  }, [savesRead, saves, storing, busy, noFiles, workspaceId, sessionId, repositoryId, putSaved]);
  // The save after a turn comes up to 40 seconds later, and without an event if only its time is new: one more look finds it.
  const endSeen = useRef(0);
  useEffect(() => {
    endSeen.current = Date.now();
  }, [turnEnds]);
  const looked = useRef<number | null>(null);
  const isCut = !!saved && savedWhen(saved, { running, turnEnds }) === "cut";
  useEffect(() => {
    if (!isCut || ended || readOnly || looked.current === turnEnds) return;
    const timer = setTimeout(() => {
      looked.current = turnEnds;
      setLooks((n) => n + 1);
    }, Math.max(0, timing.lookMs - (Date.now() - endSeen.current)));
    return () => clearTimeout(timer);
  }, [isCut, ended, readOnly, turnEnds]);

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
  /** Why nothing can be done here any more; null while the task lives, as far as this app knows. */
  const over = readOnly === "repository" ? NO_REPOSITORY_HINT : readOnly === "mismatch" ? MISMATCH_HINT : readOnly ? ARCHIVED_HINT : paused ? "The task is paused" : ended ? "The task's sandbox has ended" : null;
  const taskId = useStore((s) => (sessionId ? (s.views[sessionId]?.cloudTask?.taskId ?? s.views[sessionId]?.cloudConnection?.taskId) : undefined)) || workspaceId;
  /** What the chat says of changes that could not be saved: then later ones really are missing. */
  const unsaved = useStore((s) => (sessionId && s.views[sessionId] ? unsavedIn(s.views[sessionId].transcript.items) : undefined));
  const missing = unsaved && changesMissing(unsaved);
  /** Until the files as they are now were asked for in vain, it is the agent's work that they wait for. */
  const waits = working || !failed;
  const savedAt = saved ? savedText(saved, { running, turnEnds }) : null;
  const notNow = (!ended || paused) && readOnly !== "archived" ? SAVED.notNow : null;
  const noActions = over ? `${over}, so its files can't be changed here.` : waits ? SAVED.agentWorks : SAVED.noLiveView;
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
    setError(null);
    setOperation(null);
    // From here on nothing belongs to this panel: another repository or task can be shown when it ends.
    const end = beginFileAction(actionKey);
    const where = repository ? ` in ${repository.name}` : "";
    try {
      await api.cloudWorkspaceOperation(workspaceId, repositoryId ? { ...request, repositoryId } : request);
      if (end(null)) toast(`Cloud action completed${where}`, "info");
    } catch (e) {
      // Whatever it was: the server's words are for nobody, and only the files say what came of it.
      const ended = end(errorCode(e) === FILES_NOT_COMPARED ? "notCompared" : "unconfirmed");
      if (ended && repository) toast(`The action${where} wasn't confirmed. Look at its changes there.`);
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
          onClick={() => void refresh(blocked || (failed && !ended))}
          className="rounded p-1 text-muted hover:bg-hover disabled:opacity-50"
        >
          {busy ? (
            <Loader2 size={12} className="animate-spin" />
          ) : (
            <RefreshCw size={12} />
          )}
        </button>
      </div>
      {sessionId && offer && !readOnly && <CloudPullRequest sessionId={sessionId} offer={offer} review={review} large={large} hidden={noFiles && !publishes} />}
      {operations.length > 0 && (
        <div className="flex flex-wrap gap-1 border-b border-border px-2 py-1">
          {operations.map((item) => (
            <button
              key={item}
              disabled={!review || busy || blocked || publishes || (item === "commit" && error === "notCompared")}
              onClick={() => setOperation(item)}
              className="rounded px-2 py-1 text-xs text-muted hover:bg-hover hover:text-fg disabled:opacity-40"
            >
              {labels[item]}
            </button>
          ))}
        </div>
      )}
      {error && !(error === "unread" && large && offer?.kind === "button") && (
        <div role="alert" className="selectable border-b border-border px-3 py-2 text-xs text-danger">
          {SAVED[error]}
          {error === "notCompared" && review && <PatchButtons taskId={taskId} diff={review.diff} />}
        </div>
      )}
      {saved && (
        <div role="note" className="max-h-[60%] shrink-0 space-y-1 overflow-y-auto border-b border-border bg-hover/50 px-3 py-2 text-xs">
          <p>{savedAt}</p>
          {notNow && <p className="text-muted">{notNow}</p>}
          {missing && <p>{missing}</p>}
          <p className="text-muted">{noActions}</p>
          <TakeAlong saved={saved} taskId={taskId} />
        </div>
      )}
      <FirstSaid text={saved ? [savedAt, notNow, missing, noActions].filter(Boolean).join(" ") : null} />
      {saved === null && !error && (
        <div className="space-y-2 p-4 text-xs text-muted">
          <p>
            {expired
              ? "The changes of this task are no longer stored."
              : over
                ? `${over}. ${unsaved?.saved === false ? missing : `${NOTHING_SAVED}.`}${canPush ? " Pushed branches are on GitHub." : ""}`
                : waits
                  ? SAVED.nothingYet
                  : SAVED.nothing}
          </p>
          {!expired && !over && missing && missing !== `${NOTHING_SAVED}.` && <p>{missing}</p>}
        </div>
      )}
      {!review && saved === undefined && !error && (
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
              "Please address this review comment" + (repository ? " in " + repository.name : "") + " on snapshot " +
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

/** Read out once, when it appears, and not at every save. */
function FirstSaid({ text }: { text: string | null }) {
  const [said, setSaid] = useState("");
  const before = useRef(false);
  useEffect(() => {
    // Its words are those of the moment it appeared: once they aren't true any more, they are gone.
    setSaid(text && !before.current ? text : "");
    before.current = !!text;
  }, [text]);
  return <span data-saved-said role="status" className="sr-only">{said}</span>;
}

/** The saved diff as a patch, exactly as it is stored. */
function TakeAlong({ saved, taskId }: { saved: SavedChanges; taskId: string }) {
  const damaged = useMemo(() => isDamaged(saved.diff), [saved.diff]);
  return (
    <>
      <PatchButtons taskId={taskId} diff={saved.diff} />
      {saved.base && (
        <p className="text-muted">
          {SAVED.apply(saved.base.slice(0, 12)).split("`").map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part))}
        </p>
      )}
      {damaged && <p className="text-warn">{SAVED.damaged}</p>}
    </>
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
    void api.cloudCheckpoints(workspaceId).then(parseCloudCheckpoints).then(
      (value) => {
        if (live) setManifests(value);
      },
      () => {
        if (live) setError(SAVED.noCheckpoints);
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
