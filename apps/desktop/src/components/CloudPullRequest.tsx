import { memo, useEffect, useMemo, useRef, useState } from "react";
import { ExternalLink, GitPullRequest, Loader2 } from "lucide-react";
import clsx from "clsx";
import { useShallow } from "zustand/react/shallow";
import {
  changesWorkflows, cleanBody, cleanTitle, compareUrl, CONNECT_WHY, isCommitted, isOver, isOverSent, isTarget, lockedText, lookUrl, minutes, minutesLeft,
  noteText, OFF, type Offer, publishOffer, type PublishState, STILL_WAITING, stepText, timeText, titleInput, UNFINISHED,
} from "../lib/cloudPublish";
import type { CloudReview } from "../lib/cloudReview";
import { IS_WEB, platform } from "../lib/platform";
import { chatTitle, closeForm, openForm, publish, resume } from "../lib/publishRun";
import { newPublish, type Run, setPublish, usePublishStore } from "../lib/publishStore";
import { actions, toast, useStore } from "../lib/store";
import { ConnectionProgress } from "./ConnectRepository";
import { PatchButtons } from "./PatchButtons";
import { connectRepository, useConnection } from "../lib/repositoryConnect";

const NOTHING: PublishState = {};
const BUTTON = "rounded-md border border-border px-2.5 py-1 hover:bg-hover disabled:opacity-50 max-md:min-h-10";
const PRIMARY = "rounded-md bg-accent px-2.5 py-1 font-medium text-accent-fg disabled:opacity-40 max-md:min-h-10";
const FIELD = "selectable mt-1 w-full rounded-md border border-border bg-bg px-2 py-1.5 text-fg max-md:min-h-10 max-md:text-base read-only:bg-hover read-only:text-muted";
/** A step without an answer for so long is worth a word. */
const SLOW_MS = 10_000;

/** What the cloud offers for this chat's pull request; null: nothing of it is shown. */
export function usePublishOffer(sessionId: string | undefined): Offer {
  const s = useStore(
    useShallow((s) => ({
      features: s.cloudFeatures,
      scopes: s.cloudScopes,
      repositories: s.cloudRepositories,
      canConnect: s.cloudRepositoryPolicy.publish,
      task: sessionId ? s.views[sessionId]?.cloudTask : null,
      ended: sessionId ? (s.views[sessionId]?.ended ?? false) : false,
      paused: sessionId ? !!s.views[sessionId]?.pause : false,
    })),
  );
  // Without a machine there is nothing to send. Once the task goes on, it is offered again.
  return useMemo(() => (s.paused ? null : publishOffer(s, s.task, s.ended)), [s]);
}

/** The time that is left, which moves on by itself. */
function useMinutes(until: number | null) {
  const [, tick] = useState(0);
  const left = until === null ? null : minutesLeft(until);
  useEffect(() => {
    if (until === null) return;
    const now = () => tick((n) => n + 1);
    const wait = until - Date.now();
    const timer = wait > 0 ? setTimeout(now, (wait % 60_000) + 50) : undefined;
    window.addEventListener("focus", now);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", now);
    };
  });
  return left;
}

const open = (url: string) => void platform.openUrl(url);

/**
 * The one way from a cloud task's changes to a pull request, above the changes in the panel. `review`: the files as they are shown.
 * `offer`: only where there is one is anything asked for. `large`: they are too many to show. `hidden`: they can't be shown for any other
 * reason, and there may be saved changes in their place. What runs is in `publishRun.ts`, and goes on without this.
 */
export function CloudPullRequest({ sessionId, offer, review, large, hidden }: { sessionId: string; offer: NonNullable<Offer>; review: CloudReview | null; large: boolean; hidden: boolean }) {
  const chat = usePublishStore((s) => s.chats[sessionId]) ?? newPublish;
  const state = useStore((s) => s.views[sessionId]?.transcript.publish) ?? NOTHING;
  const loaded = useStore((s) => s.views[sessionId]?.loaded ?? false);
  const working = useStore((s) => ["running", "connecting"].includes(s.views[sessionId]?.state ?? ""));
  const asks = useStore((s) => !!(s.views[sessionId]?.questions.length || s.views[sessionId]?.permissions.length));
  const until = useStore((s) => s.views[sessionId]?.cloudTask?.executionExpiresAt ?? null);
  const baseBranch = useStore((s) => s.workspaces.find((w) => s.sessions[w.id]?.some((x) => x.id === sessionId))?.baseBranch ?? "");
  const section = useRef<HTMLElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const message = useRef<HTMLDivElement>(null);
  const opened = state.opened ?? chat.opened;
  // A later turn that changed nothing leaves nothing to send.
  const update = !!opened && !!state.update && !(review && state.pushed === review.revision && isCommitted(state, review));
  const turnEnds = useStore((s) => s.views[sessionId]?.turnEnds ?? 0);
  const taskId = useStore((s) => s.views[sessionId]?.cloudTask?.taskId ?? "");
  const { run } = chat;
  // Commit is off only as long as no other message went to the task: it can have continued it, and then the files were looked at again.
  const noCommit = chat.note?.kind === "files" && !working && (chat.note.turnEnds ?? turnEnds) === turnEnds;
  const note = chat.note?.kind === "files" && !noCommit ? null : chat.note;
  const button = offer.kind === "button";
  const left = useMinutes(button && !opened ? until : null);
  useEffect(() => {
    if (loaded && offer.kind !== "connect") void resume(sessionId);
  }, [loaded, offer.kind, sessionId]);
  // Its texts stay, and it comes back with the files.
  const formShown = button && chat.open && !hidden && (!opened || update || !!run?.update);

  // Back to the button when the form closes, to the message when a run ended with one, and never out of the text box of the chat.
  const wasOpen = useRef(formShown);
  useEffect(() => {
    const mine = () => !document.activeElement || document.activeElement === document.body || section.current?.contains(document.activeElement);
    if (wasOpen.current && !formShown && mine()) opener.current?.focus();
    wasOpen.current = formShown;
  }, [formShown]);
  const ran = useRef(!!run);
  useEffect(() => {
    const free = !document.activeElement || document.activeElement === document.body || section.current?.contains(document.activeElement);
    if (ran.current && !run && note && free) message.current?.focus();
    ran.current = !!run;
  }, [run, note]);

  // With its buttons: on a phone all of it is below the edge of the form.
  const outcome = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (note && !run) outcome.current?.scrollIntoView?.({ block: "nearest" });
  }, [run, note]);

  const link = opened && (
    <button onClick={() => open(opened.url)} className={clsx(BUTTON, "flex items-center gap-1.5")}>
      <GitPullRequest size={12} />
      Open pull request #{opened.number}
      <ExternalLink size={11} className="text-faint" />
    </button>
  );
  const frame = (children: React.ReactNode) => (
    <section ref={section} data-pr aria-label="Pull request" className="max-h-[70%] shrink-0 space-y-2 overflow-y-auto border-b border-border px-3 py-2 text-xs">
      {children}
    </section>
  );
  if (offer.kind === "connect") return frame(opened ? link : <ConnectRow why={offer.why} />);
  if (offer.kind === "over") {
    if (opened) return frame(link);
    return frame(
      state.pushed ? (
        <>
          <p>{isOverSent}</p>
          <button onClick={() => open(compareUrl(offer.repository, isTarget(chat.base) ? chat.base : baseBranch, offer.branch))} className={PRIMARY}>Open it on GitHub</button>
        </>
      ) : (
        <>
          <p>{isOver}</p>
          <button onClick={() => startNew(sessionId)} className={BUTTON}>Start a new task</button>
        </>
      ),
    );
  }

  const reason = asks ? OFF.question : working ? OFF.working : left !== null && left < 2 ? OFF.time : large ? OFF.large : hidden ? OFF.hidden : !review ? null : !review.files.length ? OFF.none : changesWorkflows(review) ? OFF.workflows : null;
  const off = !!reason || noCommit || !review || !!run || (!opened && chat.target === "unreadable");
  const name = opened ? "Update pull request" : "Create pull request";
  const ready = !off && !!cleanTitle(chat.title ?? "") && (!!opened || ((chat.target === "free" || chat.target === "locked") && isTarget(chat.base)));
  const send = () => void (ready && publish(sessionId, review!));
  return frame(
    <>
      {left !== null && until !== null && (
        <>
          <p data-pr-time data-soon={left <= 10 ? "" : undefined} className={left <= 10 ? "font-medium text-warn" : "text-muted"}>{timeText(until, left)}</p>
          <TimeSaid left={left} />
        </>
      )}
      <div className={clsx("flex flex-wrap items-center gap-2", !link && formShown && "hidden")}>
        {link}
        {(!opened || update) && !formShown && (
          <button ref={opener} disabled={off} aria-describedby={reason ? "pr-reason" : undefined} onClick={() => void openForm(sessionId)} className={PRIMARY}>{name}</button>
        )}
      </div>
      {reason && (!opened || update) && <p id="pr-reason" data-pr-reason className="text-muted">{reason}</p>}
      {formShown && review && (
        <PullRequestForm sessionId={sessionId} review={review} chat={chat} update={!!opened} name={name} ready={ready} isPublic={offer.repository.visibility !== "private"} onSend={send} />
      )}
      <div role="status">{run && <Progress {...run} />}</div>
      {note && !run && (
        <div ref={outcome} className="space-y-2">
          <div ref={message} data-pr-note role={note.kind === "target" ? "status" : "alert"} tabIndex={-1} className="rounded-md bg-hover px-2 py-1.5 outline-none focus-visible:ring-1 focus-visible:ring-accent">
            {noteText(note)}
          </div>
          <div className="flex flex-wrap gap-2">
            {noCommit && review && <PatchButtons taskId={taskId} diff={review.diff} />}
            {note.kind === "pr" && <button onClick={() => open(lookUrl(offer.repository, offer.branch))} className={BUTTON}>Look on GitHub</button>}
            {["commit", "push", "pr", "base"].includes(note.kind) && (
              // What was written is still here: it goes on. After a reload the form comes first, and only its button sends.
              <button disabled={!!reason} onClick={() => (chat.open && ready ? send() : void openForm(sessionId))} className={BUTTON}>Try again</button>
            )}
            {note.kind === "pr" && <button onClick={() => open(compareUrl(offer.repository, isTarget(chat.base) ? chat.base : baseBranch, offer.branch))} className={BUTTON}>Open it on GitHub yourself</button>}
            {note.kind === "unread" && <button onClick={() => void openForm(sessionId)} className={BUTTON}>Check again</button>}
            {note.kind === "access" && <ConnectButton />}
            {note.code && <button onClick={() => void copyDetails(sessionId, note)} className="rounded-md px-2 py-1 text-muted hover:bg-hover hover:text-fg max-md:min-h-10">Copy support details</button>}
          </div>
        </div>
      )}
    </>,
  );
}

const startNew = (sessionId: string) => {
  const s = useStore.getState();
  const repo = s.workspaces.find((w) => s.sessions[w.id]?.some((x) => x.id === sessionId))?.repoId;
  if (IS_WEB) void actions.startOver(sessionId, false);
  else if (repo) actions.openNewFrom(repo);
};

async function copyDetails(sessionId: string, { kind, code, at }: { kind: string; code?: string; at: number }) {
  const task = useStore.getState().views[sessionId]?.cloudTask?.taskId;
  try {
    await navigator.clipboard.writeText([`Step: ${kind}`, `Code: ${code}`, `Time: ${new Date(at).toISOString()}`, ...(task ? [`Task: ${task}`] : [])].join("\n"));
    toast("Copied", "info");
  } catch {
    toast("The details couldn't be copied.");
  }
}

/** Read out at 10 and at 2 minutes, and not each minute. */
function TimeSaid({ left }: { left: number }) {
  const part = left <= 2 ? 2 : left <= 10 ? 10 : null;
  const [said, setSaid] = useState("");
  // Its words are those of the moment it is said.
  useEffect(() => setSaid(part === null ? "" : minutes(left)), [part]); // eslint-disable-line react-hooks/exhaustive-deps
  return <span data-pr-time-said role="status" className="sr-only">{said}</span>;
}

function Progress({ step, update, since, unfinished }: Run) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const look = () => setSlow(Date.now() - since > SLOW_MS);
    look();
    const timer = setInterval(look, 1_000);
    window.addEventListener("focus", look);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", look);
    };
  }, [since]);
  const line = useRef<HTMLDivElement>(null);
  // On a phone it is below the edge of the form.
  useEffect(() => void line.current?.scrollIntoView?.({ block: "nearest" }), [step, slow, unfinished]);
  return (
    <div ref={line} className="flex items-start gap-2">
      <Loader2 size={12} className="mt-0.5 shrink-0 animate-spin text-muted" />
      <div>
        <span data-pr-step>{stepText(step, update)}</span>
        {unfinished ? <p>{UNFINISHED}</p> : slow && <p className="text-muted">{STILL_WAITING}</p>}
      </div>
    </div>
  );
}

const PullRequestForm = memo(function PullRequestForm({ sessionId, review, chat, update, name, ready, isPublic, onSend }: {
  sessionId: string;
  review: CloudReview;
  chat: typeof newPublish;
  update: boolean;
  name: string;
  ready: boolean;
  isPublic: boolean;
  onSend: () => void;
}) {
  const title = useRef<HTMLInputElement>(null);
  useEffect(() => void title.current?.focus(), []);
  const busy = !!chat.run;
  const set = (change: Partial<typeof newPublish>) => setPublish(sessionId, change);
  const answer = () => {
    const last = [...(useStore.getState().views[sessionId]?.transcript.items ?? [])].reverse().find((it) => it.kind === "assistant");
    if (last?.kind === "assistant") set({ body: cleanBody(chat.body.trim() ? `${chat.body.trimEnd()}\n\n${last.text}` : last.text) });
  };
  const answered = useStore((s) => s.views[sessionId]?.transcript.items.some((it) => it.kind === "assistant") ?? false);
  const sum = (of: "additions" | "deletions") => review.files.reduce((n, f) => n + (f[of] ?? 0), 0);
  const locked = chat.target === "locked";
  return (
    <form
      data-pr-form
      aria-label={name}
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        onSend();
      }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          closeForm(sessionId);
        } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          onSend();
          // Alone, Enter would send from a line of text.
        } else if (e.key === "Enter" && e.target instanceof HTMLInputElement) e.preventDefault();
      }}
    >
      <label className="block text-muted">
        Title
        <input ref={title} value={chat.title ?? ""} readOnly={busy} placeholder={chatTitle(sessionId)} onChange={(e) => set({ title: titleInput(e.target.value) })} autoComplete="off" className={FIELD} />
      </label>
      {!update && (
        <>
          <div>
            <label className="block text-muted">
              Description (optional)
              <textarea value={chat.body} readOnly={busy} rows={3} onChange={(e) => set({ body: cleanBody(e.target.value) })} className={clsx(FIELD, "block resize-y")} />
            </label>
            {answered && <button type="button" disabled={busy} onClick={answer} className="mt-1 rounded px-1 text-muted underline-offset-2 hover:text-fg hover:underline disabled:opacity-50 max-md:min-h-10">Use the agent's last answer</button>}
          </div>
          <label className="block text-muted">
            Into branch
            <input value={chat.base ?? ""} readOnly={busy || chat.target !== "free"} aria-describedby={locked ? "pr-locked" : undefined} onChange={(e) => set({ base: e.target.value })} maxLength={250} autoComplete="off" autoCapitalize="off" spellCheck={false} className={FIELD} />
          </label>
          {locked && chat.note?.kind !== "target" && <p id="pr-locked" className="text-muted">{lockedText(chat.base ?? "")}</p>}
        </>
      )}
      <div className="rounded-md border border-border px-2 py-1.5">
        <p>
          {review.files.length} {review.files.length === 1 ? "file" : "files"} <span className="text-add-fg">+{sum("additions")}</span> <span className="text-del-fg">−{sum("deletions")}</span>
        </p>
        <ul tabIndex={0} aria-label="Changed files" className="selectable mt-1 max-h-20 overflow-y-auto font-mono text-[11px] text-muted">
          {review.files.map((f) => <li key={f.path} className="break-all">{f.path}</li>)}
        </ul>
      </div>
      <p className="text-muted">Look at the changes below first. Once they are on GitHub, this repository's own checks may run this code with the repository's secrets, even before anybody merges it.</p>
      {isPublic && <p className="text-muted">This repository is public. Everybody can see the title, the description and the changes.</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" onClick={() => closeForm(sessionId)} className={BUTTON}>Cancel</button>
        <button type="submit" disabled={!ready} title={`${name} (⌘Enter / Ctrl+Enter)`} className={PRIMARY}>{name}</button>
      </div>
    </form>
  );
});

function ConnectButton() {
  const possible = useStore((s) => s.cloudRepositoryPolicy.publish);
  const status = useConnection((s) => s.state.status);
  if (!possible && status !== "pending") return null;
  return (
    <div className="space-y-2">
      {status !== "pending" && <button onClick={() => void connectRepository()} className={BUTTON}>Connect on GitHub</button>}
      <ConnectionProgress />
    </div>
  );
}

/** In place of the button, for a repository that it can't be used with. */
function ConnectRow({ why }: { why: keyof typeof CONNECT_WHY }) {
  const status = useConnection((s) => s.state.status);
  return (
    <>
      <p>{CONNECT_WHY[why]}</p>
      {status !== "pending" && <button onClick={() => void connectRepository()} className={PRIMARY}>Connect on GitHub</button>}
      <ConnectionProgress />
    </>
  );
}

/** A pull request, where it was opened. */
export function PullRequestRow({ number, url }: { number: number; url: string }) {
  return (
    <div className="flex items-center gap-2 py-2 text-xs text-muted">
      <GitPullRequest size={13} className="shrink-0 text-add-fg" />
      <p data-pr-row>
        Pull request #{number} opened{" · "}
        <button onClick={() => open(url)} className="text-fg underline underline-offset-2 max-md:min-h-10">Open on GitHub</button>
      </p>
    </div>
  );
}
