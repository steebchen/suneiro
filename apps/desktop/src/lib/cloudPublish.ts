/**
 * Cloud: a task's pull request, without any state of its own. What is done comes only from the task's events, so it is the same after a
 * reload, on another device and when the machine is gone; whether it is offered comes only from what Suneiro Cloud says.
 * The run is `publishRun.ts`, the screen `components/CloudPullRequest.tsx`.
 */
import type { CoreEvent } from "./api";
import { type CloudReview, cloudBranch } from "./cloudReview";

/** What a pull request takes, in this order. An update of its branch has only the first two. */
export type Step = "commit" | "push" | "pr";
export type Opened = { number: number; url: string };
export type PublishState = {
  /** The last commit that worked: what the files are bound to since. */
  commit?: { id: string; revision: string; contentHash: string };
  /** The revision that is on GitHub. */
  pushed?: string;
  /** The newest of these commands. A turn has ended since: `stale`. */
  last?: { id: string; step: Step; state: "running" | "done" | "failed"; code?: string; stale?: true };
  /** The newest command that opens a pull request, whatever became of it: its target is the only one from then on. */
  pr?: string;
  opened?: Opened;
  /** A turn has ended since the branch was sent. */
  update?: true;
  /** In a task with several repositories every command says which one it is about, and each has its own state. */
  repositories?: Record<string, PublishState>;
};

type Command = Extract<CoreEvent, { type: "workspaceCommand" }>;

/** Exactly the address of a pull request on GitHub, and of the one that was named. */
export function pullRequest(url: unknown, number: unknown): Opened | null {
  const match = typeof url === "string" ? /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pull\/([1-9]\d{0,9})$/.exec(url) : null;
  if (!match || Number(match[3]) !== number || /^\.{1,2}$/.test(match[2])) return null;
  return { number: Number(match[3]), url: url as string };
}

/** The pull request a command says is open. That its clean-up failed, or that GitHub had it already, changes nothing about that. */
export const openedBy = ({ operation, result, error }: Pick<Command, "operation" | "result" | "error">): Opened | null =>
  operation !== "pr" ? null : (pullRequest(result?.url, result?.number) ?? (error?.code === "pull_request_exists" ? pullRequest(error.url, error.number) : null));

const SHA = /^[0-9a-f]{40}$/;
const HASH = /^[0-9a-f]{64}$/;

/** One more event. Returns the same object when it says nothing about this. */
export function foldPublish(state: PublishState | undefined, e: CoreEvent): PublishState | undefined {
  if (e.type === "turnEnd") {
    if (!state) return state;
    const { repositories } = state;
    return {
      ...state,
      ...(state.last ? { last: { ...state.last, stale: true } } : {}),
      ...(state.pushed ? { update: true } : {}),
      ...(repositories ? { repositories: Object.fromEntries(Object.entries(repositories).map(([id, own]) => [id, foldPublish(own, e)!])) } : {}),
    };
  }
  if (e.type !== "workspaceCommand") return state;
  if (e.repositoryId) {
    const { repositoryId, ...command } = e;
    return { ...state, repositories: { ...state?.repositories, [repositoryId]: foldPublish(state?.repositories?.[repositoryId], command)! } };
  }
  const step = e.operation;
  if (e.phase === "queued") return { ...state, last: { id: e.commandId, step, state: "running" }, ...(step === "pr" ? { pr: e.commandId } : {}) };
  const { revision, contentHash } = e.result ?? {};
  const opened = openedBy(e);
  const known = !!revision && SHA.test(revision);
  const done = step === "pr" ? !!opened : step === "push" ? known : known && !!contentHash && HASH.test(contentHash);
  const next: PublishState = { ...state };
  if (done && step === "commit") next.commit = { id: e.commandId, revision: revision!, contentHash: contentHash! };
  if (done && step === "push") {
    next.pushed = revision!;
    delete next.update;
  }
  if (opened) next.opened = opened;
  if (!state?.last || state.last.id === e.commandId) next.last = { ...(state?.last?.stale ? { stale: true } : {}), id: e.commandId, step, state: done ? "done" : "failed", ...(!done && e.error?.code ? { code: e.error.code } : {}) };
  return next;
}

export const publishState = (events: CoreEvent[]): PublishState => events.reduce<PublishState | undefined>(foldPublish, undefined) ?? {};

/** What is left to do for what was just read of the files. */
export const isCommitted = (state: PublishState, review: Pick<CloudReview, "revision" | "contentHash" | "uncommitted">) =>
  review.uncommitted === false || (state.commit?.revision === review.revision && state.commit.contentHash === review.contentHash);

// ---- Whether it is offered ----

/** A repository of the account, as Suneiro Cloud lists it. */
export type CloudRepository = { id: string; url: string; label: string; visibility: "public" | "private" | null; permissions: string[]; connectedUntil: number | null };
/** What the cloud says of the task itself, beside its state. */
export type CloudTask = Omit<Extract<CoreEvent, { type: "cloudTask" }>, "type" | "sessionId" | "cloudSeq">;

export function cloudRepositories(capabilities: unknown): CloudRepository[] {
  const list = (capabilities as { repositories?: unknown } | null | undefined)?.repositories;
  return (Array.isArray(list) ? list : []).flatMap((r: any): CloudRepository[] =>
    typeof r?.id !== "string" || !r.id || typeof r.url !== "string"
      ? []
      : [{
          id: r.id,
          url: r.url,
          label: typeof r.label === "string" && r.label ? r.label : typeof r.name === "string" && r.name ? r.name : r.id,
          visibility: r.visibility === "private" || r.visibility === "public" ? r.visibility : null,
          permissions: Array.isArray(r.permissions) ? r.permissions.filter((p: unknown) => typeof p === "string") : [],
          connectedUntil: Number.isSafeInteger(r.connectedUntil) && r.connectedUntil > 0 ? r.connectedUntil : null,
        }],
  );
}

export const canPublishTo = (repository: CloudRepository | undefined, now = Date.now()) =>
  !!repository && repository.permissions.includes("read") && repository.permissions.includes("publish") && !(repository.connectedUntil && repository.connectedUntil <= now);

/** The only branch of a task that is ever sent to GitHub. A cloud that names another one doesn't offer this. */
export const taskBranch = (taskId: string) => `suneiro/task-${taskId}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type Offer = { kind: "button" | "over"; branch: string; repository: CloudRepository } | { kind: "connect"; why: "none" | "later" | "gone" } | null;

/** `ended`: the chat knows that the task takes nothing any more. Null: nothing of it is on the screen. */
export function publishOffer(
  s: { features: Record<string, boolean>; scopes: string[]; repositories: CloudRepository[]; canConnect: boolean },
  task: CloudTask | null | undefined,
  ended: boolean,
  now = Date.now(),
): Offer {
  const { branch, available, reason } = task?.publish ?? {};
  if (s.features.gitPublish !== true || !s.scopes.includes("git:publish")) return null;
  // The cloud takes neither push nor pull request for such a task: its agent makes them, in each repository.
  if (task?.additional?.length) return null;
  if (!task || !UUID.test(task.taskId) || branch !== taskBranch(task.taskId)) return null;
  const repository = s.repositories.find((r) => r.id === task.repositoryId);
  const connect = (why: "none" | "later" | "gone"): Offer => (s.canConnect ? { kind: "connect", why } : null);
  if (available !== true && reason === "connected_later") return connect("later");
  if (available !== true && reason === "access_ended") return connect("gone");
  if (!canPublishTo(repository, now)) return connect("none");
  if (ended || task.ended) return { kind: "over", branch, repository: repository! };
  return available === true ? { kind: "button", branch, repository: repository! } : null;
}

/** Suneiro may not send changes to a repository's own workflows. */
export const changesWorkflows = (review: Pick<CloudReview, "files">) => review.files.some((f) => f.path.startsWith(".github/workflows/"));

// ---- What the person writes ----

export const MAX_TITLE = 200;
export const MAX_BODY = 65_536;
const HIDDEN = /[\p{Cf}\u180E]/gu;
/** Never half of a character that takes two. */
const cut = (text: string, max: number) => {
  const short = text.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(short) ? short.slice(0, -1) : short;
};
/** While it is written: one line, without what nobody can see. */
export const titleInput = (text: string) => cut(text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").replace(HIDDEN, ""), MAX_TITLE);
export const cleanTitle = (text: string) => cut(titleInput(text).replace(/\s+/g, " ").trim(), MAX_TITLE).trim();
export const cleanBody = (text: string) => cut(text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, ""), MAX_BODY);

// ---- GitHub's own pages ----

const pathOf = (branch: string) => branch.split("/").map(encodeURIComponent).join("/");
export const lookUrl = (repository: Pick<CloudRepository, "url">, branch: string) => `${site(repository)}/pulls?${new URLSearchParams({ q: `is:pr head:${branch}` })}`;
export const compareUrl = (repository: Pick<CloudRepository, "url">, base: string, branch: string) => `${site(repository)}/compare/${pathOf(base)}...${pathOf(branch)}?expand=1`;
/** The repository's page, only on GitHub. */
function site({ url }: Pick<CloudRepository, "url">) {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(url);
  if (!match) throw new Error("Not a repository on GitHub");
  return `https://github.com/${match[1]}/${match[2]}`;
}

/** What a target may be called. */
export const isTarget = (base: unknown): base is string => typeof base === "string" && cloudBranch(base);

// ---- Words ----

/** Off, because. */
export const OFF = {
  working: "The agent is still working.",
  question: "Answer the agent's question first.",
  time: "Less than 2 minutes are left. That is too short to open a pull request.",
  none: "There are no changes yet.",
  /** Only saved changes are shown, or none: they have nothing that a commit could be bound to. */
  hidden: "The current files can't be shown right now.",
  large: "The changes are too large to show here. Ask the agent to remove files that don't belong in them.",
  workflows: "Suneiro can't send changes to .github/workflows. Ask the agent to undo them.",
};
export const CONNECT_WHY = {
  none: "To open a pull request, connect this repository on GitHub. Then start a new task.",
  later: "This task started before the repository was connected. Start a new task to open a pull request.",
  gone: "Suneiro Cloud can't write to this repository any more. Connect it again, then try again or start a new task.",
};
export const stepText = (step: Step, update: boolean) =>
  ({ commit: `Saving the changes (1 of ${update ? 2 : 3})…`, push: `Sending the branch to GitHub (2 of ${update ? 2 : 3})…`, pr: "Opening the pull request (3 of 3)…" })[step];
export const STILL_WAITING = "Still waiting for an answer. Nothing is sent twice.";
/** So long the chat waits for a step. The cloud sets no end to a command, and the text box is not to be closed until the task's. */
export const UNFINISHED_MS = 5 * 60_000;
export const UNFINISHED = `Suneiro Cloud hasn't finished this step after ${UNFINISHED_MS / 60_000} minutes. It may still do so, so nothing is sent a second time. You can write in the chat again.`;
export const isOver = "This task has ended, so it can't open a pull request any more.";
export const isOverSent = "This task has ended. Its branch is on GitHub, so you can open the pull request there.";
export const lockedText = (base: string) => `The target can't be changed any more, because a pull request into ${base} may already be open.`;
export const MESSAGE_WAITS = { create: "The pull request is being created. Your message stays here until then.", update: "The pull request is being updated. Your message stays here until then." };
/** The cloud takes no message while a command is pending. */
export const CAN_WRITE = `The pull request isn't finished after ${UNFINISHED_MS / 60_000} minutes. You can write again, but Suneiro Cloud may not take a message before this step has ended.`;

/** `files_not_compared`: the cloud looks at the files again only when the task has paused and a message continues it, so trying again is no way on. */
export const FILES_NOT_COMPARED = "files_not_compared";
export const COMMIT_OFF = "Commit and push are off: after the pause it isn't certain that every file came back. Download the changes, or let the task pause and send a message.";

/** Why a run stopped. `code` is for support, never for the sentence. */
export type NoteKind = Step | "changed" | "busy" | "access" | "base" | "unread" | "target" | "over" | "files";
export type Note = { kind: NoteKind; code?: string; at: number; /** the branch that GitHub doesn't have, or the target another device had chosen */ base?: string; update?: boolean; /** `files`: the turns that had ended by then. After a later one it isn't known any more. */ turnEnds?: number };

export function noteText({ kind, base, update }: Note): string {
  switch (kind) {
    case "commit":
      return "The changes could not be saved. Nothing was sent to GitHub.";
    case "push":
      return `The changes are saved in the task, but GitHub didn't confirm the branch.${update ? "" : " There is no pull request yet."}`;
    case "pr":
      return "The branch is on GitHub, but the pull request was not confirmed. Look on GitHub first. If it isn't there, try again.";
    case "changed":
      return "The files have changed since you looked. Nothing was sent. Look at them again.";
    case "busy":
      return "The agent is working again. You can go on when it has finished.";
    case "access":
      return CONNECT_WHY.gone;
    case "base":
      return `GitHub has no branch ${base}.`;
    case "target":
      return lockedText(base ?? "");
    case "unread":
      return "Suneiro couldn't check whether a pull request was already sent. Nothing was sent now.";
    case "over":
      return isOver;
    case "files":
      return COMMIT_OFF;
  }
}

/** The cloud's answers when a task has nothing to work in any more. */
export const WORKSPACE_GONE = new Set(["workspace_unavailable", "resume_unavailable", "execution_allocation_expired", "execution_allocation_ending", "repository_unavailable"]);
const NO_ACCESS = new Set(["repository_publish_forbidden", "access_ended", "repository_broker_unavailable"]);

/** Which words a step's failure has. Only codes count: the cloud's text says the same for every cause. */
export function noteKind(step: Step, code: string | undefined): NoteKind {
  if (!code) return step;
  if (NO_ACCESS.has(code)) return "access";
  if (code === "workspace_busy") return "busy";
  if (code === FILES_NOT_COMPARED) return "files";
  if (WORKSPACE_GONE.has(code)) return "over";
  if (step === "pr" && code === "base_not_found") return "base";
  if (step !== "pr" && code === "workspace_changed") return "changed";
  return step;
}

/** What the events alone say after a reload. What was sent before a later turn is only about files that are old by now, but a pull request may still be open. */
export function noteFromEvents({ last, opened }: PublishState, at = Date.now()): Note | null {
  if (last?.state !== "failed" || (last.stale && last.step !== "pr") || (opened && last.step === "pr")) return null;
  const kind = noteKind(last.step, last.code);
  return { kind: kind === "busy" || kind === "changed" || kind === "over" || kind === "base" ? last.step : kind, code: last.code, at, update: !!opened };
}

/** Whole minutes until then. */
export const minutesLeft = (until: number, now = Date.now()) => Math.max(0, Math.floor((until - now) / 60_000));
export const minutes = (n: number) => `${n} ${n === 1 ? "minute" : "minutes"} left`;
export const timeText = (until: number, left: number) => `This task runs until ${new Date(until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} (${minutes(left)}). Create the pull request before then.`;
