import { COMMIT_OFF } from "../cloudPublish";
import { cloudFullText, planLimitReason, taskTime } from "../plans";

export const CLOUD_NOT_OPEN = "Suneiro Cloud isn't open for your account yet.";
export const CLOUD_UNREACHABLE = "Suneiro Cloud can't be reached right now.";
const NOT_ANSWERING = `${CLOUD_UNREACHABLE} Try again in a moment.`;
const OFFLINE = `${CLOUD_UNREACHABLE} Check your connection and try again.`;
const GITHUB_FAILED = "GitHub can't be reached right now. Try again in a few minutes.";
const GITHUB_LIMITED = "GitHub is limiting requests right now. Try again in a few minutes.";
const UNKNOWN = "Something went wrong. Try again.";

/** Phantom's codes, and those this app gives its own errors (webAuth.ts, github.ts, phantomTransport.ts). */
const NOT_PENDING = "This question is no longer pending: it was answered already, or its time is over.";
const SENTENCES: Record<string, string> = {
  request_expired: NOT_PENDING,
  request_not_found: NOT_PENDING,
  request_resolved: NOT_PENDING,
  stale_request: NOT_PENDING,
  answer_conflict: NOT_PENDING,
  answer_unconfirmed: "Suneiro Cloud didn't confirm your answer. If the question stays here, answer it again: only one answer counts.",
  cloud_invite_required: CLOUD_NOT_OPEN,
  execution_not_enabled: CLOUD_NOT_OPEN,
  plan_required: "Suneiro Cloud needs an active plan.",
  files_not_compared: COMMIT_OFF,
  // A change of a task's model. As in `admission_message` of crates/core/src/cloud/http.rs.
  model_switch_unavailable: "This task can't change its model. Start a new task to use another one.",
  connection_required: "This model runs on your own API key, and none is connected for it. Connect one, or choose another model.",
  task_unavailable: "This task is archived or deleted. Restore it first, if it is in the archive.",
  files_gone: "The files of this task are gone, so it can't go on. Start a new task.",
  provider_unavailable: "This agent isn't available in Suneiro Cloud right now. Choose another model.",
  payer_change_unconfirmed: "Another payer would pay for this model, so nothing was changed. Choose it again to see who.",
  plan_unavailable: "This agent has no Plan in Suneiro Cloud.",
  forbidden: "Your sign-in isn't allowed to do that.",
  root_busy: "Root is still working on something. Try again in a moment.",
  root_history_full: "Root's chat is full. Delete it to start a new one.",
  root_model_not_offered: "Root's model is no longer offered in Suneiro Cloud. Choose another one.",
  admission_paused: "Suneiro Cloud isn't taking new work right now. Try again later.",
  root_unavailable: "Root isn't available right now. Try again later.",
  unsupported_model: "This model is no longer offered in Suneiro Cloud.",
  // The user's own Claude for Root, in the service's fixed sentences.
  invalid_claude_connection: "This is not a whole Anthropic API key or a whole token of claude setup-token. Copy it again.",
  root_claude_unavailable: "Claude connections are not available right now. Try again later.",
  claude_reconnect: "Your Claude connection has ended. Connect it again.",
  claude_refused: "Claude didn't accept this connection. Connect it again, or choose another model for Root.",
  claude_limit_reached: "Your Claude usage limit is reached. Wait until it resets, or choose another model.",
  claude_unreachable: "Claude can't be reached right now. Ask again in a moment.",
  claude_unreadable: "Root's answer could not be read. Ask again.",
  claude_request_refused: "Claude can't answer this request. Ask for less at once, or choose another model for Root.",
  claude_thinking_unsupported: "Root can't use its tools with this Claude model yet. Choose another model for Root.",
  root_model_unconfirmed: "Suneiro Cloud didn't confirm the change. Check which model Root has, then try again.",
  unauthorized: "Your sign-in has expired. Sign in again.",
  native_sign_in_required: "Sign in with your Suneiro account to do this.",
  source_verification_rate_limited: GITHUB_LIMITED,
  source_verification_unavailable: GITHUB_FAILED,
  github_rate_limited: GITHUB_LIMITED,
  github_failed: GITHUB_FAILED,
  cloud_unreachable: OFFLINE,
  cloud_unavailable: NOT_ANSWERING,
  key_rejected: "This API key wasn't accepted.",
  sign_in_again: "Sign in once more to continue in this browser.",
  sign_in_cancelled: "Sign-in was cancelled or refused.",
  sign_in_failed: "Sign-in didn't finish. Try again.",
  sign_in_unavailable: "Signing in isn't available right now. Try again later.",
  accounts_unavailable: "This page isn't available right now. Try again later.",
  sign_up_unavailable: "Creating an account isn't available right now. Try again later.",
};

/** Root's use counts per UTC day, for the account and for all of Suneiro Cloud. */
export function rootLimitText(error: unknown): string {
  const scope = (error as { details?: { scope?: unknown } | null } | null | undefined)?.details?.scope;
  const which = scope === "account" ? "You've reached today's limit for Root." : scope === "deployment" ? "Root has reached today's limit for all of Suneiro Cloud." : "Today's limit for Root is reached.";
  return `${which} It starts again at midnight UTC.`;
}

const codeOf = (error: unknown) => (error as { code?: unknown } | null | undefined)?.code;

/** Web: an error as a sentence for the user, without codes, statuses and class names. */
export function errorText(error: unknown): string {
  const code = codeOf(error);
  const status = (error as { status?: unknown } | null | undefined)?.status;
  if (code === "source_verification_rate_limited") {
    const seconds = (error as { details?: { retryAfterSeconds?: unknown } }).details?.retryAfterSeconds;
    if (Number.isSafeInteger(seconds) && (seconds as number) > 0 && (seconds as number) <= 86_400) return `GitHub is limiting requests right now. Try again in ${taskTime(Math.ceil((seconds as number) / 60) * 60)}.`;
  }
  if (code === "project_budget_exhausted") return cloudFullText();
  if (code === "root_limit_reached") return rootLimitText(error);
  // As 503 it only says that the cloud can't answer.
  if (code === "storage_pressure" && status === 507) return "Suneiro Cloud can't store anything new right now. Try again later.";
  if (typeof code === "string" && Object.hasOwn(SENTENCES, code)) return SENTENCES[code];
  if (typeof status === "number" && status >= 500) return NOT_ANSWERING;
  if (code === "http_error") return "Suneiro Cloud couldn't do that. Try again.";
  // Browsers report a server they can't reach only in one of these ways.
  if (error instanceof TypeError) return /fetch|load failed|networkerror/i.test(error.message) ? OFFLINE : UNKNOWN;
  if (!(error instanceof Error) || !error.message) return UNKNOWN;
  if (error.name === "UnsupportedCommand") return "This isn't available on the web. Use the desktop app.";
  return planLimitReason(error.message);
}

/** Why the app can't start for this account. */
export const startProblem = (error: unknown) => (codeOf(error) === "cloud_invite_required" ? CLOUD_NOT_OPEN : CLOUD_UNREACHABLE);

/** Suneiro Cloud didn't answer, or only that it can't right now. */
export const isUnanswered = (error: unknown) => ["cloud_unreachable", "cloud_unavailable"].includes(codeOf(error) as string);

/** An answer to a question went out, and whether it arrived isn't known. */
export const isAnswerUnconfirmed = (error: unknown) => codeOf(error) === "answer_unconfirmed";

/** The sign-in began in another browser or its link was used already: nothing is wrong. */
export const isSignInAgain = (error: unknown) => codeOf(error) === "sign_in_again";

export const isGithubLimited = (error: unknown) => errorText(error).startsWith("GitHub is limiting requests");
