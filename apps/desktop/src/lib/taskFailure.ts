/**
 * Why a cloud task stopped, for the web app: a fixed Suneiro sentence for every cause
 * Phantom names, the task ID, the error code and what to do next. Phantom's own error
 * text is matched, never shown; only what the agent itself reported for a failed turn
 * is quoted, without paths, addresses and keys, what the cloud says of files that a pause
 * lost (`filesAfterPause`), because their names are the news, of used-up model requests, because only it has their number,
 * and of a machine that did not start (`notStarted`),
 * because its code doesn't say whether to wait. Nothing is guessed: an unnamed cause says so.
 */
import type { CoreEvent } from "./api";
import { visible } from "./permission";
import { redact } from "./redact";
import { expiredMessage, type Retention, STORAGE_ENDED, withChatKept } from "./retention";

export type TaskFailure = {
  taskId: string;
  /** Phantom's error code, reason or task status (support needs it; never a secret). */
  code: string;
  /** When Phantom recorded it (ms), or null when it did not say. */
  at: number | null;
  message: string;
  /** `new-task`: this task can't continue. `check-status`: the cloud is still working it out. */
  next: "new-task" | "check-status" | null;
  /** The last turn had already ended well: the task only can't go on, and nothing failed. */
  finished?: true;
};

/** A failure as read from one event. */
export type Cause = {
  failure: TaskFailure;
  /** The cloud named the cause (as opposed to only "failed" or "interrupted"). */
  named: boolean;
  /** The task is over because of it. */
  ends: boolean;
};

export function allocationMessage(reason: unknown): string | null {
  if (reason === "execution_allocation_ending")
    return "Cloud execution allocation is ending; new work was not accepted. Saved history and recorded artifacts remain available.";
  if (reason === "execution_allocation_expired")
    return "Cloud execution allocation has expired. Saved history and recorded artifacts remain available; no prompt was replayed.";
  return null;
}

/**
 * Phantom's `source_revision_unavailable`: the launch found the task's start commit missing
 * from the repository before anything ran. Same text as `SOURCE_REVISION_UNAVAILABLE` in cloud/cache.rs.
 */
export const SOURCE_REVISION_UNAVAILABLE = "Suneiro Cloud could not start this task: its start commit is not in the repository. Nothing was started; start a new task from a branch or another commit.";

/**
 * Phantom's `start_failed`: the machine of a new task never became ready, so its agent never ran. Only for an event without a text
 * (`notStarted`), so it doesn't say what it cost. Same text as `START_FAILED` in cloud/cache.rs.
 */
export const START_FAILED = "The cloud computer for this task did not start. Your message is still here.";
export const NEVER_STARTED = "start_failed";

const GO_ON = " To go on, start a new task.";
/** The same without the way on, for someone who can't start a task. */
export const withoutWayOn = (message: string) => (message.endsWith(GO_ON) ? message.slice(0, -GO_ON.length) : message);
const TIME_UP = "execution_allocation_expired";
/**
 * Web: a task that ended, at its time limit or before it, and whose files the cloud keeps. `pausing`: its machine is stopping. `paused`: its files are kept, and a message goes on with them.
 * `files_gone`: they are not, and the task is over. Only the task's own `pauseState` says so, never a code, a clock or an event.
 */
export type Pause = "pausing" | "paused";
export function pauseOf(task: Record<string, any> | null | undefined): Pause | "files_gone" | null {
  const state = task?.status === "expired" ? null : task?.pauseState;
  return state === "pausing" || state === "paused" || state === "files_gone" ? state : null;
}
const GONE = `The chat and its saved changes stay.${GO_ON}`;
const KEPT = " Its files are kept.";
const MAY = " If its files can be kept, you can continue here.";
/** Any end before the time limit: a Stop, a failure, or the agent's program ended. What the task said of its end stays true beside the pause. */
export const TASK_ENDED = "task_ended";
/** When a message goes on with a task that ended before its limit: how long the cloud needs to see its machine stopped. Only here; once that is shorter: "in a moment". */
export const GO_ON_IN = "in about 2 minutes";
/** The task has made all the model requests it gets at a time. The code of its turn's failure, and its `pauseReason`. How many they were is only in the cloud's text of the failure. */
export const REQUESTS_USED_UP = "task_requests_used_up";
const USED_UP = "This task has used its model requests";
/** What the chat says by the task's `pauseReason`. */
const PAUSE_TEXTS: Record<string, Record<Pause | "files_gone", string>> = {
  paused_at_limit: {
    pausing: `This task reached its time limit and is stopping.${MAY}`,
    paused: `Paused at the time limit.${KEPT}`,
    files_gone: `This task reached its time limit, and its files are no longer kept. ${GONE}`,
  },
  paused_machine_lost: {
    pausing: `This task is stopping because its cloud computer stopped answering.${MAY}`,
    paused: `Paused because its cloud computer stopped answering.${KEPT}`,
    files_gone: `The cloud computer for this task stopped answering, and its files are no longer kept. ${GONE}`,
  },
  [REQUESTS_USED_UP]: {
    pausing: `${USED_UP} and is stopping.${MAY}`,
    paused: `${USED_UP}. Continue gives it as many again.${KEPT}`,
    files_gone: `${USED_UP}, and its files are no longer kept. ${GONE}`,
  },
  [TASK_ENDED]: {
    pausing: `This task is stopping. You can go on ${GO_ON_IN}.`,
    paused: `This task has ended.${KEPT} Send a message to go on.`,
    files_gone: `This task has ended, and its files are no longer kept. ${GONE}`,
  },
};
/** For a reason this app doesn't know: no cause is made up. */
const PAUSE_PLAIN: Record<Pause | "files_gone", string> = {
  pausing: `This task is stopping.${MAY}`,
  paused: `This task is paused.${KEPT}`,
  files_gone: `The files of this task are no longer kept. ${GONE}`,
};
export const pauseText = (pause: Pause | "files_gone", reason: unknown, keptUntil?: number): string => {
  const said = (typeof reason === "string" && Object.hasOwn(PAUSE_TEXTS, reason) ? PAUSE_TEXTS[reason] : PAUSE_PLAIN)[pause];
  // Only the cloud's own date, with its time: the day alone would promise too much.
  const until = reason === TASK_ENDED && pause === "paused" ? new Date(keptUntil ?? NaN) : null;
  return until && !Number.isNaN(until.getTime()) ? said.replace(KEPT, ` Its files are kept until ${timeOf(until)}.`) : said;
};
/** What else a paused task's text box says. */
export const PAUSE = {
  costs: "Uses time of your plan. Programs that were running have stopped.",
  images: "Images can't be sent while the task is paused. Continue first, then add them.",
};
/** Reasons of a status event that the task has news of its pause. */
export const PAUSE_NEWS = new Set<unknown>(["paused_at_limit", "paused_machine_lost", REQUESTS_USED_UP, TASK_ENDED, "files_gone"]);
export const CONTINUE_FAILED = "continue_failed";
/** The model that was chosen for a task could not be started: as above, and another model can be chosen. */
export const MODEL_SWITCH_FAILED = "model_switch_failed";
/** The agent didn't get the message, and the user can send it again. */
export const notTaken = (code: unknown): code is string => code === CONTINUE_FAILED || code === MODEL_SWITCH_FAILED;
/** Only that the workspace is gone: the task itself can say why. */
const RELEASED = "sandbox_released";
/** The desktop still says `allocationMessage`. `limit` ("30 minutes") only as the cloud reports it. */
const timeUp = (finished: boolean, limit?: string) =>
  `This task reached its time limit${limit ? ` of ${limit}` : ""}${finished ? ` and can't be continued.${GO_ON}` : " before the agent was done, so it was stopped. Your message was not sent again."}`;
const STOPPED = "runner_stopped";
/** The runner ends itself this long before the task's time is up (Phantom's `EXECUTION_RESERVE_MS`). */
const STOPS_BEFORE_MS = 15_000;
/** How far its clock can be ahead: it counts from when it asked how much time is left. */
const AHEAD_MS = 10_000;
/**
 * The workspace of this task was gone because its time was up, which the cloud says itself a little later. One that was
 * gone before has another reason, and so has a task the user stopped: its workspace is taken down for that.
 * Without the task's `executionExpiresAt` only the plain word that the workspace is gone gives way.
 */
export function endedByTimeLimit(failure: Pick<TaskFailure, "code" | "at">, task: { executionExpiresAt?: unknown; status?: unknown }): boolean {
  if (failure.code !== RELEASED && failure.code !== STOPPED) return false;
  if (typeof task.executionExpiresAt !== "number" || failure.at === null) return failure.code === RELEASED;
  return task.status !== "cancelled" && failure.at >= task.executionExpiresAt - STOPS_BEFORE_MS - AHEAD_MS;
}
/** The connection to the task's machine was lost. Why is not known, so no text says it. */
export const CONNECTION_LOST = "runner_lease_expired";
const LOST = "The connection to the cloud computer was lost";
const LOST_END = ", so the task was stopped. Your message was not sent again.";
/** The same with the command that ran, which goes between the two. */
export const LOST_WHILE = [`${LOST} while `, ` was running${LOST_END}`] as const;
const MAX_COMMAND = 80;
/** One word of a shell command, with its quotes, and not an operator or the next flag. */
const WORD = String.raw`(?![&|;<>]|(?:-[A-Za-z]|--[A-Za-z][A-Za-z-]*)(?:\s|$))((?:"(?:\\.|[^"\\])*"?|'[^']*'?|\\.?|[^\s"'\\])+)`;
const START = "(^|[\\s\"'`(])";
const SECRET = String.raw`[\w-]{0,40}(?:token|secret|pass|pwd|key|auth|cred|cookie|signature|header)[\w-]{0,40}`;
/** `--token x`, `--auth=x`, `API_KEY="x y"` */
const AFTER_NAME = new RegExp(`${START}(--?${SECRET}(?:\\s+|=)|${SECRET}=)${WORD}`, "gi");
/** `-p x` and curl's `-H x`, also behind other letters */
const AFTER_LETTER = new RegExp(`${START}(-[A-Za-z]{0,8}[pH]\\s+)${WORD}`, "g");
/** `-px`, but not a flag of several letters that begins so, like `-path` */
const WITH_LETTER = new RegExp(`${START}(-p)(?!(?:[A-Za-z]?|ath|rint0?|rintf|rune|erm|arallel|thread|assin|assout)(?:\\s|$))${WORD}`, "g");
/** `-u name:x`, `-uname:x`. A name alone is no secret. */
const AFTER_USER = new RegExp(`${START}(-[A-Za-z]{0,8}u\\s*|--[\\w-]{0,40}user(?:name)?(?:\\s+|=))${WORD}`, "g");
/** `redact` doesn't know a value by the flag before it. Whether a `-p` stands for a password is not known, so it counts as one. */
const hideFlagValues = (line: string) =>
  line
    .replace(AFTER_NAME, "$1$2…")
    .replace(AFTER_LETTER, "$1$2…")
    .replace(WITH_LETTER, "$1$2…")
    .replace(AFTER_USER, (match, start: string, flag: string, value: string) => (value.includes(":") ? `${start}${flag}…` : match));
/** A command for a sentence: its first line, short, with nothing secret or hidden in it. Null when nothing is left. */
export function shortCommand(command: string): string | null {
  // Hidden before it is cut: half a key isn't recognized any more.
  const line = Array.from(redact(hideFlagValues(visible(command.trim().split(/[\r\n\u2028\u2029]/)[0]))).trim());
  return line.length > MAX_COMMAND ? `${line.slice(0, MAX_COMMAND).join("")}…` : line.join("") || null;
}
/** The same end of a task, now known better: which reason it had, or how long the task could run. Whether the time limit was the reason is decided before (`endedByTimeLimit`). */
export const saysMore = (before: TaskFailure, now: TaskFailure) =>
  now.code === TIME_UP && (before.code === TIME_UP || ((before.code === RELEASED || before.code === STOPPED) && !before.finished === !now.finished));
/** Names the limit, for a task that reached it. */
export const withTimeLimit = (failure: TaskFailure, limit: string | undefined): TaskFailure => (failure.code === TIME_UP ? { ...failure, message: timeUp(failure.finished === true, limit) } : failure);

/** Changes that the cloud could not save. `saved`: whether any changed files of this task are; an older cloud doesn't say. `maxBytes`: the largest diff it saves, if it is known here. */
export type Unsaved = { since: string | null; reason?: string | null; saved?: boolean | null; maxBytes?: number };

/** Without its full stop: a cause can follow. */
export const NOTHING_SAVED = "No changed files were saved in this task";
const IGNORE = "Add uncommitted folders that don't belong in the repository to .gitignore";
const SPLIT = "or split the work into smaller tasks";
/**
 * Why they could not be saved, by the cloud's `reason`, and what helps. The saved diff is the whole task against its start
 * commit: to commit or push doesn't make it smaller, .gitignore says nothing about committed files, and a deleted file
 * of the repository is in it, too.
 */
const UNSAVED: Record<string, (maxBytes?: number) => string> = {
  too_large: (max) =>
    `the changes of this task are ${typeof max === "number" && max > 0 ? `larger than ${(max / 1_000_000).toLocaleString("en-US", { maximumSignificantDigits: 3 })} MB` : "too large"}. ${IGNORE}, remove large new files, ${SPLIT}.`,
  too_many_files: () => `this task changed more than 1,000 files. ${IGNORE}, remove new files that aren't needed, ${SPLIT}.`,
  symbolic_link: () => "one of the new or changed files is a symbolic link. Remove the link, or add it to .gitignore if it isn't committed.",
};

/** A moment in the person's own time, with its date once that isn't today. */
export function timeOf(at: Date, now = Date.now()): string {
  const today = new Date(now);
  const date: Intl.DateTimeFormatOptions =
    at.toDateString() === today.toDateString() ? {} : { month: "short", day: "numeric", ...(at.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }) };
  return at.toLocaleString(undefined, { ...date, hour: "numeric", minute: "2-digit" });
}

/**
 * The cloud could not save the changes (`diff_unavailable`). `since`: the time after which they are missing, shown in the
 * person's own time, with its date once that isn't today. An older cloud, and the runner about its own diff, name none.
 * When nothing of the task is saved, there is no "after": nobody should look for files from before.
 * A later save takes it back (`changes_saved`).
 */
export function changesMissing({ since, reason, saved, maxBytes }: Unsaved, now = Date.now()): string {
  const at = new Date(since ?? NaN);
  const lost = saved === false
    ? NOTHING_SAVED
    : Number.isNaN(at.getTime())
    ? "Suneiro Cloud could not collect the changes of this turn"
    : `Suneiro Cloud could not save the changes made after ${timeOf(at, now)}`;
  return reason && Object.hasOwn(UNSAVED, reason) ? `${lost}: ${UNSAVED[reason](maxBytes)}` : `${lost}.`;
}

/** The cloud's text can name up to five files of each kind, with their paths. */
const MAX_FILES_TEXT = 2_000;
/**
 * After a pause some files of the task are missing or came back older (`files_after_pause`). Its turn goes on, so this is no failure. The
 * one text of the cloud that is shown (see above): without it nobody knows which files. `compared: false`: commit and push are refused
 * (`files_not_compared`), which the cloud's text can say already.
 */
export function filesAfterPause({ message, compared }: { message: unknown; compared: unknown }): string {
  const said = readable(message, MAX_FILES_TEXT, true) || "After the pause some files of this task are missing or older. Check them before you go on.";
  return compared === false && !/commit and push are off/i.test(said) ? `${said} Commit and push are off for now.` : said;
}

/**
 * A new or paused task whose machine did not start: the cloud's own text. The code is the same whether to try again now or later (no
 * machine can be started for an hour or longer), and what it cost isn't in it either, so Phantom's docs/API.md asks for the text. Which
 * case it is, is never read out of the words. Null for every other code, and without a text. Safe to call on its own result.
 */
export const notStarted = (code: unknown, message: unknown): string | null => (code === NEVER_STARTED || notTaken(code) ? readable(message) || null : null);

type Known = { message: string; next: TaskFailure["next"]; ends: boolean };
const over = (message: string): Known => ({ message, next: "new-task", ends: true });
const notice = (message: string): Known => ({ message, next: null, ends: false });

/** Codes and reasons Phantom sends, and the ones derived from its fixed sentences below. */
const CAUSES: Record<string, Known> = {
  source_revision_unavailable: over(SOURCE_REVISION_UNAVAILABLE),
  [NEVER_STARTED]: over(START_FAILED),
  execution_allocation_ending: over(allocationMessage("execution_allocation_ending")!),
  execution_allocation_expired: over(timeUp(false)),
  resume_unavailable: over("This task stopped and can't be continued."),
  connection_revoked: over("The provider connection this task used was removed, so the task was stopped."),
  private_execution_unavailable: over("Suneiro Cloud can't run this task right now. Nothing was sent again."),
  runner_stopped: over("The cloud computer for this task stopped, or never started. Your message was not sent again."),
  execution_ended: over("This task ended before the agent was done. Your message was not sent again."),
  [CONNECTION_LOST]: over(`${LOST}${LOST_END}`),
  [REQUESTS_USED_UP]: over(`${USED_UP}.`),
  turn_log_limit: over("This task stopped because one turn produced more output than Suneiro Cloud can store. Its work up to then may be incomplete. Start a new task, and ask for shorter output or smaller steps."),
  request_deadline_expired: over("A question or permission request in this task was not answered in time, so the task was stopped."),
  // The service says it in its own words, older events with an older one.
  runner_failed: over("The cloud computer had an internal error, so the task was stopped."),
  runner_restarted: over("The cloud computer restarted while it worked on your message. The message was not sent again."),
  retention_expired: over(STORAGE_ENDED),
  // The web chat shows this one as a status (lib/cloudStatus.ts), never as a failure.
  launch_uncertain: notice("Suneiro Cloud could not confirm yet that this task started. It keeps checking and does not send your message twice."),
  [CONTINUE_FAILED]: notice("This task could not be continued, and the agent didn't get your message. If its files can still be kept, you can try again once the task has stopped. That can take up to its full time limit."),
  [MODEL_SWITCH_FAILED]: notice("The chosen model could not be started, and the agent didn't get your message. Send it again in a moment, or choose another model."),
  config_rejected: notice("The agent did not accept this setting. The task keeps the previous one."),
  diff_unavailable: notice(changesMissing({ since: null })),
  container_user_unmapped: notice("A container this task started uses a user ID that Suneiro Cloud doesn't support."),
};

/** Fixed sentences Phantom sends without a code (reconcile.ts, retention.ts, runtime). */
const SENTENCES: Record<string, string> = {
  "The task's start commit is not in the repository; nothing was started": "source_revision_unavailable",
  "Execution allocation expired": "execution_allocation_expired",
  "Runner stopped or launch could not be established; no prompt replay": "runner_stopped",
  "Runner lease expired": CONNECTION_LOST,
  "Pending request deadline expired": "request_deadline_expired",
  "Dispatch outcome uncertain after supervisor restart; never replayed": "runner_restarted",
  "Retention expired; provider stopped and deleted": "retention_expired",
  "Retention cleanup pending": "retention_expired",
  "Private execution bridge is unavailable; generic namespace launch, inspection and deletion are disabled": "private_execution_unavailable",
};

const STATUS: Record<string, string> = {
  failed: "This task failed, and Suneiro Cloud gave no further reason. Your message was not sent again.",
  interrupted: "This task was interrupted, and Suneiro Cloud gave no further reason. Your message was not sent again.",
  expired: expiredMessage(undefined, false),
};
/** The task ended because its storage period did; whatever stopped it before no longer matters. */
export const hasExpired = (failure: TaskFailure) => failure.code === "expired" || failure.code === "retention_expired";

const CODE = /^[a-z][a-z0-9_]{0,63}$/;
/** Control, zero-width and direction-changing characters never reach the chat or a support message. */
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g;
const MAX_AGENT_TEXT = 500;
const text = (value: unknown) => (typeof value === "string" ? value : "");
/** Text that was not written here, safe to show. */
function readable(value: unknown, max = MAX_AGENT_TEXT, files = false): string {
  const said = redact(text(value).replace(HIDDEN, " ").trim(), { files });
  return said.length > max ? `${said.slice(0, max)}…` : said;
}
export const errorCode = (value: unknown): string | null => (typeof value === "string" && CODE.test(value) ? value : null);

/** The named cause among an event's code, reason and message. */
function named(...values: unknown[]): string | null {
  for (const value of values) {
    const known = SENTENCES[text(value)] ?? text(value);
    if (Object.hasOwn(CAUSES, known)) return known;
  }
  return null;
}

/** What a finished task says once its cloud workspace is gone, whichever way it went. */
export const FINISHED = `This task is finished and can't be continued.${GO_ON}`;
/** The user or the account ended the task; the reason is worth reading also after a finished turn. */
const KEEPS_REASON = new Set(["connection_revoked", "private_execution_unavailable"]);
/** `failure` of a task whose last turn had ended before. The end of its storage period is another matter: the chat goes too. */
export const afterFinish = (failure: TaskFailure): TaskFailure =>
  hasExpired(failure) ? failure : { ...failure, message: KEEPS_REASON.has(failure.code) ? failure.message : failure.code === TIME_UP ? timeUp(true) : FINISHED, finished: true };

/** Turn outcomes after which nothing was left to do: it completed, or the user stopped it. */
export const endedWell = (outcome: unknown) => outcome === "completed" || outcome === "cancelled";

/** The status a task keeps after a turn that ended this way. */
const AFTER: Record<string, string> = { completed: "idle", cancelled: "cancelled", failed: "failed" };
/** A task's status by its last turn: one that had ended stays so, also while and after its workspace is taken down. */
export function settledStatus(task: Record<string, any>, known: TaskFailure | null): string {
  const status = text(task.status) || "interrupted";
  // A paused task can have any status, and nothing failed.
  if (status !== "archived" && pauseOf(task)) return "idle";
  if (status !== "interrupted" && status !== "cancelling") return status;
  const turn = Array.isArray(task.turns) ? task.turns.at(-1) : undefined;
  if (turn?.outcome === undefined) return known?.finished ? "idle" : status;
  return Object.hasOwn(AFTER, turn.outcome) ? AFTER[turn.outcome] : status;
}
/** The task takes no more messages. One that is idle or cancelled says so only with its reason, or by the event that its workspace was deleted. */
export function hasEnded(task: Record<string, any>, known: TaskFailure | null): boolean {
  if (task.status === "archived") return false;
  const pause = pauseOf(task);
  if (pause) return pause === "files_gone";
  const status = text(task.status) || "interrupted";
  return Object.hasOwn(STATUS, status) || !!text(task.availabilityReason) || known?.finished === true || settledStatus(task, known) !== status;
}

type FailedEvent = { type: string; taskId: string; ts: string; payload: Record<string, any> };

/** Why this event stopped (or disturbed) the task; null for every other event. */
export function eventCause(event: FailedEvent, availabilityReason?: unknown, retention?: Retention, root = false): Cause | null {
  const p = event.payload ?? {};
  if (root && event.type === "turn_failed") {
    // The cloud's own sentence for the user, and no end of anything: the next message starts a new turn.
    const at = Date.parse(event.ts);
    return { failure: { taskId: event.taskId, code: errorCode(p.code) ?? "turn_failed", at: Number.isFinite(at) ? at : null, message: readable(p.message) || "Root's answer failed. Try again.", next: null }, named: true, ends: false };
  }
  if (event.type === "status" && PAUSE_NEWS.has(p.reason)) return null;
  const status = event.type === "status" ? text(p.status) : "";
  if (status === "idle" || status === "cancelled") {
    // Nothing failed, but the reason says that the task can't go on.
    const reason = named(p.availabilityReason, p.reason) ?? (p.reason === RELEASED ? (named(availabilityReason) === TIME_UP ? TIME_UP : RELEASED) : null);
    if (!reason || CAUSES[reason]?.ends === false) return null;
    const at = Date.parse(event.ts);
    return { failure: afterFinish({ taskId: event.taskId, code: reason, at: Number.isFinite(at) ? at : null, message: CAUSES[reason]?.message ?? FINISHED, next: "new-task" }), named: true, ends: true };
  }
  if (event.type === "status" ? !Object.hasOwn(STATUS, status) : !["error", "interrupted", "turn_failed"].includes(event.type)) return null;
  const at = Date.parse(event.ts);
  const base = { taskId: event.taskId, at: Number.isFinite(at) ? at : null };
  // An ended allocation is the cause behind `resume_unavailable`.
  const ended = event.type !== "error" || p.code === "resume_unavailable" ? named(p.availabilityReason, p.reason, availabilityReason) : null;
  const code = [p.code, p.reason].find(notTaken) ?? (ended && allocationMessage(ended) ? ended : null) ?? named(p.message) ?? named(p.code, p.reason);
  if (code) {
    const known = CAUSES[code];
    return { failure: { ...base, code, message: code === "resume_unavailable" ? withChatKept(known.message, retention) : ((p.code === code && (notStarted(code, p.message) || (code === REQUESTS_USED_UP && readable(p.message)))) || known.message), next: known.next }, named: true, ends: known.ends };
  }
  if (event.type === "turn_failed") {
    const shown = readable(p.message);
    return { failure: { ...base, code: errorCode(p.code) ?? "turn_failed", message: shown ? `The agent stopped with an error: ${shown}` : STATUS.failed, next: "new-task" }, named: !!shown, ends: true };
  }
  if (event.type === "error")
    return { failure: { ...base, code: errorCode(p.code) ?? "error", message: "Suneiro Cloud reported a problem with this task without explaining it. Your message was not sent again.", next: "check-status" }, named: false, ends: false };
  return { failure: { ...base, code: errorCode(p.code) ?? (status || "interrupted"), message: status === "expired" ? expiredMessage(retention, p.purged === true) : STATUS[status || "interrupted"], next: "new-task" }, named: false, ends: true };
}

/** Why a task that is over stopped: the cause its events named, else what the snapshot says. */
export function snapshotFailure(task: Record<string, any>, known: TaskFailure | null, retention?: Retention): TaskFailure | null {
  const pause = task.status === "archived" ? null : pauseOf(task);
  // What failed before the limit is still why the task ended. After a Stop, or an answer, nothing did.
  if (pause && pause !== "files_gone") return task.pauseReason === TASK_ENDED && known && !known.finished ? known : null;
  if (pause) return { taskId: text(task.id), code: pause, at: known?.at ?? null, message: pauseText(pause, task.pauseReason), next: "new-task", finished: true };
  const status = settledStatus(task, known);
  const over = Object.hasOwn(STATUS, status);
  if (!over && !(["idle", "cancelled"].includes(status) && hasEnded(task, known))) return null;
  const at = Date.parse(text(task.updatedAt));
  const base = { taskId: text(task.id) || known?.taskId || "", at: known?.at ?? (Number.isFinite(at) ? at : null), next: "new-task" as const };
  if (task.status === "expired") return known?.code === "retention_expired" ? known : { ...base, code: "expired", message: expiredMessage(retention, !!task.purgedAt) };
  const reason = named(task.availabilityReason);
  const own = known && reason === TIME_UP && endedByTimeLimit(known, { ...task, status }) ? null : known;
  if (!over) return afterFinish(own ?? { ...base, code: reason ?? errorCode(task.availabilityReason) ?? "interrupted", message: reason ? CAUSES[reason].message : FINISHED });
  const allocation = allocationMessage(task.availabilityReason) && CAUSES[task.availabilityReason].message;
  // What failed is the turn, or the workspace was gone for another reason: that the time was up later is not why.
  const before = !!own && !own.finished && !allocationMessage(own.code) && own.code !== "resume_unavailable" && CAUSES[own.code]?.ends === true;
  if (allocation && !before && !(status === "failed" && known)) return { ...base, code: task.availabilityReason, message: allocation };
  return known ?? { ...base, code: status, message: STATUS[status] };
}

/** What the Mac's core said of a task's end before the task told that it is only paused. Nothing of it is true then. */
export const isCoreEnd = (message: string) =>
  message === "Cloud execution stopped; reconnect for server state" || /^Cloud task (?:failed|interrupted|expired); no prompt was replayed$/.test(message) || message === allocationMessage(TIME_UP) || message === allocationMessage("execution_allocation_ending");

/** Desktop: what the core says of a paused task, as the web's own state of it, so that both have the same words. */
export function fromPause({ sessionId, taskId, pause, reason, keptUntil, cause }: Extract<CoreEvent, { type: "cloudPause" }>): CoreEvent {
  const known = cause ? (eventCause({ ...cause, taskId })?.failure ?? null) : null;
  const failure = snapshotFailure({ id: taskId, status: "idle", pauseState: pause, pauseReason: reason }, known);
  return {
    type: "sessionState",
    sessionId,
    state: "idle",
    error: null,
    ended: pause === "files_gone",
    pause: pause === "files_gone" ? null : pause,
    ...(reason ? { pauseReason: reason } : {}),
    ...(keptUntil ? { keptUntil } : {}),
    ...(failure ? { failure } : {}),
  };
}
