import { NO_ROOM, OVER_COUNT, TASK_FULL } from "../cloudImages";
import { type Pause, PAUSE, pauseText, TASK_ENDED } from "../taskFailure";
import { CLOUD_NOT_OPEN, errorText, rootLimitText } from "./errorText";
import { isMachineRefusal, MACHINE_REFUSED } from "../cloudMachine";
import { accountLimitText, cloudFullText, type OwnPlace } from "../plans";

/** What helps besides sending the message again. `plans`: the plan page. `start`: another branch or repository. `new-task`: this task takes nothing any more. `edit`: only another message can go out. */
export type SendAction = "plans" | "start" | "new-task" | "edit";
export type SendProblem = { reason: string; action?: SendAction };

const NO_SOURCE: SendProblem = { reason: "Suneiro Cloud can't read this repository. Choose another branch or repository.", action: "start" };
const NO_START: SendProblem = { reason: "Suneiro Cloud can't find this task's start commit in the repository. Choose another branch or repository.", action: "start" };
const BUSY: SendProblem = { reason: "This task is still working on something. Try again in a moment." };
const NOT_NOW: SendProblem = { reason: "Suneiro Cloud isn't taking new messages right now. Try again later." };
const ENDED: SendProblem = { reason: "This task has ended. Start a new task to go on.", action: "new-task" };
const IMAGE_TOO_LARGE: SendProblem = { reason: "An image is too large. Remove it, or attach a smaller one.", action: "edit" };
const OTHER: SendProblem = { reason: "Suneiro Cloud didn't take this message. Try again." };

/** Phantom's codes for a message it refused (docs/API.md and apps/api/src in steebchen/phantom). Its own texts are never shown. */
const REFUSALS: Record<string, SendProblem> = {
  plan_required: { reason: "Suneiro Cloud needs an active plan.", action: "plans" },
  email_verification_required: { reason: "Confirm your email address first, then try again." },
  repository_forbidden: NO_SOURCE,
  repository_scope_mismatch: NO_SOURCE,
  repository_unavailable: { reason: "Your account no longer has access to this repository. Connect it again, then try again." },
  repository_authorization_ended: NO_SOURCE,
  repository_broker_unavailable: NO_SOURCE,
  private_repository_unavailable: NO_SOURCE,
  source_unavailable: NO_SOURCE,
  source_snapshot_unavailable: NO_SOURCE,
  invalid_source: NO_SOURCE,
  revision_unavailable: NO_START,
  source_revision_unavailable: NO_START,
  provider_unavailable: { reason: "This model isn't available in Suneiro Cloud right now. Choose another one." },
  unsupported_model: { reason: "This model isn't available in Suneiro Cloud right now. Choose another one." },
  images_unavailable: { reason: "This model can't read images. Remove them, or choose another model." },
  attachment_too_large: IMAGE_TOO_LARGE,
  // The app's own checks, before anything goes up (`prepareImages` in phantomTransport.ts).
  images_too_large: { reason: NO_ROOM, action: "edit" },
  images_too_many: { reason: OVER_COUNT, action: "edit" },
  images_task_full: { reason: TASK_FULL, action: "new-task" },
  attachment_limit: { reason: "This task can't take more images. Remove them, or start a new task.", action: "new-task" },
  body_too_large: { reason: "This message is too long. Shorten it, then send it." },
  admission_paused: NOT_NOW,
  private_execution_unavailable: NOT_NOW,
  turn_active: BUSY,
  turn_not_running: { reason: "The agent is still starting. Try again in a moment." },
  queue_unavailable: { reason: "Messages can't wait in this task right now. Send it again once the agent is done." },
  workspace_busy: BUSY,
  recovery_busy: BUSY,
  execution_not_enabled: { reason: CLOUD_NOT_OPEN },
  storage_pressure: { reason: "Suneiro Cloud can't store new messages right now. Try again later." },
  // Root's chat only.
  root_busy: { reason: "Root is still working on something. Try again in a moment." },
  root_history_full: { reason: "Root's chat is full. Delete it to start a new one." },
  root_unavailable: { reason: "Root isn't available right now. Try again later." },
  invalid_prompt: { reason: "Root can't take this text. Change it, then send it.", action: "edit" },
  // With another one to choose, the notice at the text box says it instead.
  root_model_not_offered: { reason: "Root's model is no longer offered in Suneiro Cloud. Try again later." },
  // The app's own: the choice of the model that the message waited for has failed, or nobody knows.
  root_setting_unconfirmed: { reason: "Always allow couldn't be confirmed. While it’s unknown, Try again will only refresh the setting." },
  root_setting_refreshed: { reason: "Check Always allow in Root's menu before sending again." },
  root_model_unconfirmed: { reason: "Suneiro Cloud didn't confirm the new model. Check which one Root has, then send it again." },
  root_model_unchanged: { reason: "The model wasn't changed. Check which one Root has, then send it again." },
  execution_allocation_ending: ENDED,
  execution_allocation_expired: ENDED,
  resume_unavailable: ENDED,
  task_unavailable: ENDED,
  // A paused task (`Pause` in taskFailure.ts).
  pause_pending: { reason: "This task is still stopping. You can send your message as soon as it has stopped." },
  files_gone: { reason: pauseText("files_gone", null), action: "new-task" },
  connection_unavailable: { reason: "The API key this task was started with was removed or replaced, so this task can't go on. To go on, start a new task.", action: "new-task" },
  // The app's own: the cloud doesn't have the message, and a message can't wait in a paused task.
  continue_unconfirmed: { reason: "Suneiro Cloud doesn't have this message. Send it again." },
  images_paused: { reason: PAUSE.images },
  task_paused: { reason: "The task was paused." },
  // The desktop core's own: it sends nothing past a message without a clear answer.
  earlier_unconfirmed: { reason: "First try the message above again." },
};
/** Codes for a task that takes nothing, which isn't true of a paused one. */
const NOT_OVER = new Set<unknown>(["execution_allocation_ending", "execution_allocation_expired", "resume_unavailable", "task_unavailable"]);
/** Why a message didn't go to a task that is paused, or stopping for it. Null: its note says all of it. */
export function pauseProblem(error: unknown, pause: Pause, why?: string): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "files_gone") return pauseText(code, why);
  if (pause === "pausing" && why === TASK_ENDED && (code === "pause_pending" || NOT_OVER.has(code))) return null;
  return NOT_OVER.has(code) ? (pause === "pausing" ? REFUSALS.pause_pending : OTHER).reason : sendProblem(error).reason;
}

/** Web: why the cloud refused a message, as one sentence, and the step that helps. */
export function sendProblem(error: unknown): SendProblem {
  const { code, name, details, places } = (error ?? {}) as { code?: unknown; name?: unknown; details?: Record<string, unknown>; places?: OwnPlace[] };
  // The app's own sentence, for a message that never left it.
  if (name !== "PhantomError" || typeof code !== "string") return { reason: errorText(error) };
  // It names the repository (lib/taskRepositories.ts).
  if (details?.taskRepository === true) return { reason: String((error as Error).message), ...(code === "task_repository_unavailable" ? { action: "new-task" as const } : {}) };
  if (code === "project_budget_exhausted") return { reason: cloudFullText(details, places) };
  if (code === "root_limit_reached") return { reason: rootLimitText(error) };
  if (isMachineRefusal(error)) return { reason: MACHINE_REFUSED };
  if (Object.hasOwn(REFUSALS, code)) return REFUSALS[code];
  const limit = accountLimitText(code, details ?? {});
  if (limit) return { reason: `${limit}.` };
  const said = errorText(Object.assign(new Error(), { code, details }));
  return said === errorText(null) ? OTHER : { reason: said };
}

const GENERAL = ["http_error", "validation_error", "invalid_request", "forbidden"];
/** The cloud refused a message for a reason that this app doesn't know: its code is new, or says nothing. Also in the desktop core's words. */
export const isUnexplained = (error: unknown) =>
  sendProblem(error) === OTHER || GENERAL.includes((error as { code?: string } | null)?.code ?? "") || GENERAL.some((code) => String((error as { message?: unknown } | null)?.message ?? error).includes(`(${code}, HTTP 4`));

/** After asking the cloud for the message by its key. */
export const NOT_THERE = "Suneiro Cloud doesn't have this message.";
export const NOT_THERE_YET = "Suneiro Cloud didn't confirm this message and doesn't have it yet. Trying again is safe: it is never sent twice.";
/** Desktop: the core can send a message again only with the images it had. */
export const IMAGE_LOST = "Suneiro Cloud doesn't have this message, and it can't be sent again: an image in it was changed or deleted. Choose Edit to get the text back, then attach the image again.";
/** Desktop, in the core's words (`give_up` in `cloud/send.rs`). */
export const NO_CONNECTION = "Suneiro Cloud can't be reached, so nobody can say whether it has this message. Check your internet connection, then try again.";
export const CANT_SAY = "Suneiro Cloud can't say right now whether it has this message. Trying again is safe: it is never sent twice.";
