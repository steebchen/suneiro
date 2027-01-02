/**
 * Phantom task events -> Suneiro core events. A TypeScript port of the Rust
 * core's `cloud/cache.rs` (`normalize`, `project`, `state`) and the snapshot
 * part of `cloud.rs` (`emit_snapshot`), so the web app renders cloud tasks with
 * the same transcript reducer as the desktop. Keep both in sync, except for why a
 * task stopped: the web attaches a `TaskFailure` (taskFailure.ts) with the cause,
 * the task ID and the next step, where the desktop shows its generic messages (a task that ran out of
 * time says so, with the limit if the cloud reports it). Two more differences: a workspace that ends after a finished turn leaves the chat idle, not in an
 * error, and Codex's notice about missing model metadata is left out. A workspace that starts without a prompt, for example
 * for the Changes panel, starts nothing in the chat, and a turn says how long it waited for the user (`waited`). The web also says when a
 * task takes no more messages (`ended`), and a question is over once the cloud has its answer (`request_answered`),
 * where the desktop waits until the runner took it (`resolved`). It also says how long a question waits and which
 * ones ended without an answer. Which questions are open is `EventLog`'s to say (`isOpen`). A turn's end closes
 * them on both (`end_requests` in `cloud/cache.rs`); what the task's own copy still lists after that, only the desktop shows.
 * Root's chat (`root` in the context) exists only here: a failed answer says the cloud's own sentence and ends nothing, and
 * its model can change, and it has a row for every note of a task, for what Root remembers, and for each summary of the chat.
 */
import type { CoreEvent, Usage } from "./api";
import { switchingOf, taskPayer } from "./cloudModel";
import { canPlan } from "./web/agentMode";
import { phaseOf, type Phase } from "./cloudStatus";
import { editPermission } from "./editPermission";
import { commandPermission } from "./permission";
import type { Retention } from "./retention";
import { noteRow, REMOVED, FROM_CHATS } from "./root";
import type { Asked } from "./transcript";
import { displayEvent, legacyWithoutText } from "./web/rootForget";
import { afterFinish, allocationMessage, endedWell, endedByTimeLimit, eventCause, hasEnded, hasExpired, PAUSE_NEWS, pauseOf, settledStatus, snapshotFailure, TASK_ENDED, type TaskFailure, withTimeLimit } from "./taskFailure";
import { pairedWaiting } from "./web/rootDisplay";

export { allocationMessage, SOURCE_REVISION_UNAVAILABLE } from "./taskFailure";

/** Envelope of `GET /v1/tasks/{id}/events` (schema version 1). */
export type RemoteEvent = {
  schemaVersion: number;
  id: string;
  taskId: string;
  seq: number;
  turnId?: string | null;
  ts: string;
  type: string;
  payload: Record<string, any>;
};

export type TaskSnapshot = { task?: Record<string, any>; lastSeq?: number; pendingRequests?: Record<string, any>[] };

const SHA = /^[0-9a-f]{40}$/;
export const validSha = (value: unknown): value is string => typeof value === "string" && SHA.test(value);

/** Phantom task status -> chat state. */
export function cloudState(status: unknown): "connecting" | "running" | "error" | "idle" {
  switch (status) {
    case "queued":
    case "provisioning":
    case "ready":
      return "connecting";
    case "running":
    case "cancelling":
    case "waiting_for_input":
      return "running";
    case "failed":
    case "interrupted":
    case "expired":
      return "error";
    default:
      return "idle";
  }
}

/** Its workspace is on the way, before the agent works. */
const isStart = (status: unknown) => cloudState(status) === "connecting";

const str = (value: unknown): string | null => (typeof value === "string" ? value : null);
const nonNegative = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0);
/** An amount of US dollars, or null. */
const dollars = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What the cloud calls one of Root's models, in one line. */
export const modelName = (model: any): string | null => (str(model?.name) ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim().slice(0, 80) || null;

/** Milliseconds of an event's RFC 3339 timestamp; throws on an invalid one (like the core). */
export function eventTime(ts: string): number {
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) throw new Error("Invalid cloud event timestamp");
  return ms;
}

/** Validates the envelope against the task it was read from. */
export function checkEnvelope(event: RemoteEvent, taskId: string) {
  if (
    event?.schemaVersion !== 1 ||
    event.taskId !== taskId ||
    !Number.isSafeInteger(event.seq) ||
    event.seq <= 0 ||
    typeof event.id !== "string" ||
    !event.id ||
    typeof event.type !== "string" ||
    !event.payload ||
    typeof event.payload !== "object"
  )
    throw new Error("Invalid Suneiro Cloud event envelope");
}

/**
 * Codex's technical notice that it knows no metadata for the model, which it sends as text of its answer, in a piece of
 * its own. Only a piece that is exactly this sentence matches; with anything before or after it, all of it stays.
 */
const MODEL_METADATA_NOTICE = /^Model metadata for `[^`\n]{1,200}` not found\. Defaulting to fallback metadata; this can degrade performance and cause issues\.$/;
const isModelNotice = (agent: string | undefined, update: any) =>
  agent === "codex" && update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && typeof update.content.text === "string" && MODEL_METADATA_NOTICE.test(update.content.text);

/** Reason of a `status` event that only takes back `diff_unavailable`: a later save of the changes worked. Its status is the one the task has anyway. */
const CHANGES_SAVED = "changes_saved";

/**
 * The turn's command in the name of a whole task's diff (`<commandId>.changes.diff`), or null: the runner's own `<commandId>.diff`
 * has no new files and isn't one. `saved_diff_of` in `cloud/saved.rs`.
 */
export function savedDiffOf(artifact: any): string | null {
  const command = artifact?.kind === "diff" && typeof artifact.name === "string" ? /^(.{36})\.changes\.diff$/.exec(artifact.name)?.[1] : undefined;
  return command && UUID.test(command) ? command : null;
}

/** One Phantom event as the core event the transcript reducer understands. */
export function normalizeEvent(session: string, event: RemoteEvent, ts: number, context: { root?: boolean; agent?: string; model?: string | null; workspaceId?: string; repoId?: string; retention?: Retention; timeLimit?: string; /** the largest diff the cloud saves */ maxDiffBytes?: number; availabilityReason?: unknown; executionExpiresAt?: unknown } = {}): CoreEvent {
  const p = event.payload ?? {};
  const allocation = allocationMessage(str(p.availabilityReason) ?? str(p.reason));
  const failure = eventCause(event, undefined, context.retention, context.root)?.failure;
  const failed = failure ? { failure } : {};
  const request = p.request ?? p;
  const id = str(request.id) ?? str(request.requestId) ?? "";
  let value: any;
  switch (event.type) {
    case "acp": {
      const update = p.update ?? p;
      value = isModelNotice(context.agent, update) ? { type: "cloudIgnored", sessionId: session } : { type: "sessionUpdate", sessionId: session, update };
      break;
    }
    case "user_message":
    case "message":
    case "prompt":
      value = {
        type: "userMessage",
        sessionId: session,
        // The wake is an internal copy. The task rows themselves have already arrived.
        text: context.root && p.origin === "task_notes" ? FROM_CHATS + "\n[]" : str(p.prompt) ?? str(p.text) ?? "",
        ts,
        // It waited in the cloud's list until now (web only: the desktop core has no part in that).
        ...(str(p.queuedId) ? { queuedId: str(p.queuedId) } : {}),
        images: (Array.isArray(p.attachments) ? p.attachments : [])
          .map((a: any) => str(a?.id))
          .filter((a: string | null): a is string => !!a && UUID.test(a))
          .map((a: string) => `phantom-attachment://${session}/${a}`),
      };
      break;
    case "status": {
      if (p.reason === CHANGES_SAVED) {
        value = { type: "changesSaved", sessionId: session };
        break;
      }
      const status = str(p.status) ?? "interrupted";
      value = {
        type: "sessionState",
        sessionId: session,
        // At a pause nothing failed. The task itself says what becomes of it.
        state: PAUSE_NEWS.has(p.reason) ? "idle" : cloudState(status),
        error: failure?.message ?? null,
        ...failed,
        ...(p.reason === TASK_ENDED ? { pauseReason: TASK_ENDED } : {}),
        phase: PAUSE_NEWS.has(p.reason) ? null : phaseOf(p),
      };
      break;
    }
    case "config":
      value = { type: "sessionConfig", sessionId: session, configOptions: p.configOptions ?? null };
      break;
    case "question":
      value = { type: "question", sessionId: session, requestId: id, message: str(request.message) ?? "", schema: request.schema ?? null, toolCallId: request.acpRequest?.toolCallId ?? null, autoResolveMs: null };
      break;
    case "permission":
      value = { type: "permissionRequest", sessionId: session, requestId: id, toolCall: request.acpRequest?.toolCall ?? null, options: request.options ?? null };
      break;
    case "request_answered":
    case "resolved":
      value = { type: p.kind === "permission" ? "permissionResolved" : "questionResolved", sessionId: session, requestId: id };
      break;
    case "interrupted":
      if (event.turnId == null && allocation) {
        value = { type: "sessionState", sessionId: session, state: "error", error: failure?.message ?? allocation, ...failed };
        break;
      }
      value = { type: "turnEnd", sessionId: session, stopReason: str(p.stopReason) ?? event.type, ts, ...failed };
      break;
    case "turn_completed":
    case "turn_failed":
    case "cancelled":
      value = { type: "turnEnd", sessionId: session, stopReason: str(p.stopReason) ?? event.type, ts, ...failed };
      break;
    case "checkpoint":
      value = validSha(p.checkpoint?.sha) ? { type: "checkpoint", sessionId: session, commit: p.checkpoint.sha } : { type: "cloudIgnored", sessionId: session };
      break;
    case "checkpoint_restored":
      value =
        validSha(p.checkpoint) && validSha(p.undoCheckpoint?.sha)
          ? { type: "checkpointRestored", sessionId: session, commit: p.checkpoint, undo: p.undoCheckpoint.sha, ts }
          : { type: "cloudIgnored", sessionId: session };
      break;
    case "error":
      if (p.code === "launch_uncertain") {
        // Not a failure: the task may be starting, and the cloud looks again by itself.
        value = { type: "sessionState", sessionId: session, state: "connecting", error: null, phase: { status: "provisioning", late: true } };
        break;
      }
      if (p.code === "diff_unavailable") {
        // Only about the changes: the turn goes on, or had ended before.
        value = { type: "changesMissing", sessionId: session, since: str(p.since), reason: str(p.reason), saved: typeof p.saved === "boolean" ? p.saved : null, maxBytes: context.maxDiffBytes, failure };
        break;
      }
      if (p.code === "files_after_pause") {
        // News about files, and no failure: the turn goes on.
        value = { type: "filesAfterPause", sessionId: session, message: str(p.message), compared: typeof p.compared === "boolean" ? p.compared : null };
        break;
      }
      // EventLog refines this with the projected task and the cause named earlier.
      value = { type: "sessionState", sessionId: session, state: "error", error: failure!.message, failure };
      break;
    case "usage": {
      // As the core counts a local agent's turn (agent.rs). `costUsd` and `cachedTokens` are older names.
      const cost = str(p.cost?.currency)?.toUpperCase() === "USD" ? dollars(p.cost.amount) : dollars(p.costUsd);
      const cached = p.cachedReadTokens ?? p.cachedWriteTokens;
      const usage: Usage = {
        sessionId: session,
        workspaceId: context.workspaceId ?? "",
        repoId: context.repoId ?? "",
        agent: context.agent ?? "",
        model: str(p.model) ?? context.model ?? "",
        ts,
        // Without the cached ones already.
        inputTokens: nonNegative(p.inputTokens),
        cachedTokens: cached == null ? nonNegative(p.cachedTokens) : nonNegative(p.cachedReadTokens) + nonNegative(p.cachedWriteTokens),
        outputTokens: nonNegative(p.outputTokens) + nonNegative(p.thoughtTokens),
        costUsd: cost,
        // The web app has no price catalog: only agent-reported cost is shown.
        cost,
        estimated: false,
      };
      value = { type: "usage", sessionId: session, usage };
      break;
    }
    case "model_changed": {
      // A task's own names the agent, too. Root has only one.
      if (str(p.from?.family) && str(p.to?.family)) {
        const named = ({ family, model }: any) => ({ agent: family, model: str(model) ?? "", name: str(model) ?? "" });
        value = { type: "modelSwitched", sessionId: session, from: named(p.from), to: named(p.to), ts, ...(p.from.plan === true && p.to.plan === false ? { planOff: true } : {}) };
        break;
      }
      value = str(p.to?.id) ? { type: "rootModel", sessionId: session, change: "changed", model: { id: p.to.id, name: modelName(p.to) } } : { type: "cloudIgnored", sessionId: session };
      break;
    }
    case "always_allow_changed": {
      value = context.root && typeof p.messages === "boolean" ? { type: "rootAlwaysAllow", sessionId: session, on: p.messages, by: p.by === "root" ? "root" : "user" } : { type: "cloudIgnored", sessionId: session };
      break;
    }
    case "model_unavailable": {
      const { model } = p;
      // The user's own Claude also has a payer when the model isn't offered any more: only the reason says that it was the connection.
      const own = model?.payer === "claude_plan" || model?.payer === "anthropic_key";
      value = str(model?.id) ? { type: "rootModel", sessionId: session, change: "gone", model: { id: model.id, name: modelName(model) }, ...(own ? { needsClaude: !!str(p.reason) } : {}) } : { type: "cloudIgnored", sessionId: session };
      break;
    }
    case "note": {
      const note = context.root ? noteRow(p) : null;
      value = note ? { type: "rootNote", sessionId: session, note } : { type: "cloudIgnored", sessionId: session };
      break;
    }
    case "schedule_paused": {
      const id = context.root ? str(p.scheduleId) : null;
      const name = str(p.name);
      value = id && name ? { type: "rootSchedulePaused", sessionId: session, schedule: { id, name, code: str(p.code) ?? "", chatId: str(p.chatId) } } : { type: "cloudIgnored", sessionId: session };
      break;
    }
    case "memory_saved":
    case "memory_removed": {
      const entry = context.root ? str(p.id) : null;
      const saved = event.type === "memory_saved";
      value =
        !entry || (saved && !str(p.text)?.trim())
          ? { type: "cloudIgnored", sessionId: session }
          : { type: "rootMemory", sessionId: session, id: entry, ...(saved ? { change: "saved", text: p.text === REMOVED ? null : p.text } : { change: "removed" }) };
      break;
    }
    // Never with a text of the summary, whatever else is in the row.
    case "compacted":
    case "memory_reset":
      value = context.root ? { type: "rootSummary", sessionId: session, change: event.type === "compacted" ? "compacted" : "reset" } : { type: "cloudIgnored", sessionId: session };
      break;
    case "workspace_queued":
    case "workspace_result":
      value = workspaceCommand(session, event) ?? { type: "cloudIgnored", sessionId: session };
      break;
    // Only that there is a new one: the Changes panel reads it.
    case "artifact":
      value = { type: savedDiffOf(p.artifact) ? "changesStored" : "cloudIgnored", sessionId: session };
      break;
    // Phantom adds types; one this app doesn't know only counts.
    default:
      value = { type: "cloudIgnored", sessionId: session };
  }
  value.cloudSeq = event.seq;
  return value as CoreEvent;
}

const PUBLISH_STEPS = ["commit", "push", "pr"];
const PR_NUMBER = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** A command that ends in a pull request, without the cloud's own words; null for any other one. `workspace_command` in `cloud/cache.rs`. */
function workspaceCommand(sessionId: string, { type, payload: p }: RemoteEvent) {
  const commandId = str(p.commandId);
  if (!commandId || !PUBLISH_STEPS.includes(p.operation)) return null;
  const base = { type: "workspaceCommand", sessionId, commandId, operation: p.operation };
  if (type === "workspace_queued") return { ...base, phase: "queued" };
  const known = (from: any, texts: string[]) => {
    if (!from || typeof from !== "object" || Array.isArray(from)) return null;
    const out: Record<string, unknown> = {};
    for (const name of texts) if (typeof from[name] === "string") out[name] = from[name];
    if (PR_NUMBER(from.number)) out.number = from.number;
    return out;
  };
  const result = known(p.result, ["revision", "contentHash", "branch", "url"]);
  const error = known(p.error, ["code", "url"]);
  return { ...base, phase: "done", ...(result ? { result } : {}), ...(error ? { error: { ...error, code: str(error.code) ?? "workspace_failed" } } : {}) };
}

/** What the task says of its pull request; the app checks it (`publishOffer`). `cloud_task` in `cloud.rs`. */
export function cloudTask(sessionId: string, task: Record<string, any>, ended: boolean): CoreEvent {
  const { publish, executionExpiresAt: end } = task;
  const switching = switchingOf(task, canPlan);
  return {
    type: "cloudTask",
    sessionId,
    taskId: str(task.id) ?? "",
    repositoryId: str(task.source?.repositoryId) ?? "",
    publish: str(publish?.branch) !== null && typeof publish.available === "boolean" ? { branch: publish.branch, available: publish.available, ...(str(publish.reason) ? { reason: publish.reason } : {}) } : null,
    executionExpiresAt: Number.isSafeInteger(end) && end > 0 ? end : null,
    ended,
    ...(str(task.machineSize) ? { machineSize: task.machineSize } : {}),
    ...(asksOf(task) ? { asks: asksOf(task)! } : {}),
    ...(taskPayer(task.agent) ? { payer: taskPayer(task.agent) } : {}),
    ...(switching ? { switching } : {}),
  };
}

/** The task's last turn, by its ID, if the cloud says that it ended with a question to the user (`turn.asks`). The next message ends it. As in `task_event` in `cloud/publish.rs`. */
export function asksOf(task: any): string | null {
  const last = Array.isArray(task?.turns) ? task.turns.at(-1) : null;
  return last?.asks === true ? str(last.id) : null;
}

/** The cloud closed this request itself, whether somebody answered or not. */
export const isClosed = (request: Record<string, any>) => request.resolvedAt != null || request.response != null;
/** A request's end, for the app. */
const resolved = (sessionId: string, kind: unknown, requestId: string): CoreEvent => ({ type: kind === "permission" ? "permissionResolved" : "questionResolved", sessionId, requestId });

const askedFor = (toolCall: any): Asked => (editPermission(toolCall) ? "file" : toolCall?.kind === "execute" || commandPermission(toolCall) ? "command" : "permission");

/**
 * Until when an open request waits: its own deadline, or the end of the task's time if that is earlier. Only the task's
 * own copy has the deadline that counts; the one in the request's event is the runner's, a day.
 */
function expiry(request: Record<string, any>, task: Record<string, any>): { expiresAt?: number } {
  const ends = [request.deadline, task.executionExpiresAt].filter((at) => Number.isSafeInteger(at) && at > 0);
  return ends.length ? { expiresAt: Math.min(...ends) } : {};
}

/** What the task's next turn runs on: the user's choice while it waits, else what it has. */
export const chosenAgent = (task: Record<string, any> | undefined): Record<string, any> | undefined => task?.nextAgent ?? task?.agent;

/** Whether the next message can have images. An agent that has not started for this task yet counts as the cloud's list says. */
export function takesImages(task: Record<string, any> | undefined, caps: any): boolean {
  const family = chosenAgent(task)?.family;
  if (family === task?.agent?.family) return task?.runtimeCapabilities?.images === true;
  return caps?.agents?.find((a: any) => a.family === family)?.images === true;
}

/** Folds an event into the task snapshot (status, config, pending questions, checkpoints). */
export function projectEvent(snapshot: TaskSnapshot, event: RemoteEvent): TaskSnapshot {
  const next: TaskSnapshot = { ...snapshot, task: { ...(snapshot.task ?? {}) } };
  const task = next.task!;
  const p = event.payload ?? {};
  const allocation = () => {
    const reason = str(p.availabilityReason) ?? str(p.reason);
    if (reason && allocationMessage(reason)) task.availabilityReason = reason;
    if (typeof p.executionExpiresAt === "number") task.executionExpiresAt = p.executionExpiresAt;
  };
  switch (event.type) {
    case "user_message":
      // The task goes on: that its time was up is no reason for anything that follows.
      if (p.steering === true) break;
      delete task.availabilityReason;
      delete task.executionExpiresAt;
      break;
    case "status":
      if (p.reason === CHANGES_SAVED) break;
      task.status = p.status;
      task.step = p.step;
      allocation();
      break;
    case "interrupted":
      if (event.turnId == null && allocationMessage(str(p.availabilityReason) ?? str(p.reason))) {
        task.status = "interrupted";
        allocation();
      }
      break;
    case "error":
      if (p.code === "resume_unavailable") {
        task.status = "interrupted";
        allocation();
      }
      break;
    case "model_selected":
      if (p.pending === true && p.agent) task.nextAgent = { ...p.agent };
      else delete task.nextAgent;
      break;
    case "model_changed":
      if (!str(p.to?.family)) break;
      // Those of the agent before.
      if (task.agent?.family !== p.to.family) {
        task.configOptions = [];
        delete task.runtimeCapabilities;
      }
      task.agent = { ...p.to };
      delete task.nextAgent;
      break;
    case "config":
      task.configOptions = p.configOptions;
      break;
    case "session":
      task.acpSessionId = p.sessionId;
      if (p.runtimeCapabilities && typeof p.runtimeCapabilities === "object") task.runtimeCapabilities = p.runtimeCapabilities;
      break;
    case "checkpoint":
    case "checkpoint_restored": {
      const manifest = event.type === "checkpoint" ? p.checkpoint : p.undoCheckpoint;
      if (manifest?.version === 1 && validSha(manifest.sha)) {
        const list = Array.isArray(task.checkpoints) ? [...task.checkpoints] : [];
        if (!list.some((m: any) => m.sha === manifest.sha)) list.push(manifest);
        task.checkpoints = list;
      }
      break;
    }
    case "question":
    case "permission": {
      const request = { ...(p.request ?? p) };
      if (request.id == null) request.id = request.requestId;
      request.kind = event.type;
      next.pendingRequests = [...(next.pendingRequests ?? []).filter((r) => r.id !== request.id), request];
      break;
    }
    case "request_answered":
    case "resolved": {
      const id = str(p.id) ?? str(p.requestId) ?? "";
      if (next.pendingRequests) next.pendingRequests = next.pendingRequests.filter((r) => r.id !== id);
      break;
    }
  }
  return next;
}

/**
 * Events derived from a task snapshot (state, capabilities, config, mode and
 * open questions), as the core emits after every sync. `previous` resolves
 * questions that are no longer pending; `known` is the cause the task's events named and
 * `retention` how long the cloud keeps chats; `timeLimit` how long the task could run, if the cloud says so; `start`: what its
 * events say of its start (`EventLog.start`).
 */
export function snapshotEvents(session: string, snapshot: TaskSnapshot, previous: TaskSnapshot | null, features: Record<string, unknown>, known: TaskFailure | null = null, retention?: Retention, timeLimit?: string, start: Phase | null = null): CoreEvent[] {
  const task = snapshot.task ?? {};
  const status = str(task.status) ?? "interrupted";
  const cause = snapshotFailure({ ...task, status }, known, retention);
  const failure = cause && withTimeLimit(cause, timeLimit);
  const finished = failure?.finished === true;
  // The task knows less of a start than its events.
  const pause = pauseOf(task);
  const phase = start && isStart(status) && (start.status === "idle" || status === "provisioning") ? start : phaseOf(task);
  const out: CoreEvent[] = [
    {
      type: "sessionState",
      sessionId: session,
      state: cloudState(phase === start ? start.status : settledStatus(task, known)),
      error: finished || pause ? null : (failure?.message ?? null),
      ended: hasEnded(task, known),
      ...(pause === "pausing" || pause === "paused" ? { pause } : {}),
      ...(pause && typeof task.pauseReason === "string" ? { pauseReason: task.pauseReason } : {}),
      ...(pause === "paused" && typeof task.keptUntil === "number" ? { keptUntil: task.keptUntil } : {}),
      phase: pause ? undefined : phase,
      ...(failure ? { failure } : {}),
    },
    {
      type: "sessionCapabilities",
      sessionId: session,
      capabilities: {
        images: features.imageUploads === true && task.runtimeCapabilities?.images === true,
        steering: features.steering === true && task.runtimeCapabilities?.steering === true && task.runtimeCapabilities?.steeringMode === "session_steering",
        resume: false,
        load: false,
      },
    },
  ];
  if (Array.isArray(task.configOptions)) out.push({ type: "sessionConfig", sessionId: session, configOptions: task.configOptions });
  const plan = chosenAgent(task)?.plan;
  if (typeof plan === "boolean") out.push({ type: "sessionMode", sessionId: session, plan });
  const pending = snapshot.pendingRequests ?? [];
  for (const request of previous?.pendingRequests ?? []) {
    if (!pending.some((r) => r.id === request.id && !isClosed(r))) out.push(resolved(session, request.kind, str(request.id) ?? ""));
  }
  for (const request of pending.filter((r) => !isClosed(r))) {
    const requestId = str(request.id);
    if (!requestId) throw new Error("Cloud pending request omitted ID");
    if (request.kind === "permission")
      out.push({ type: "permissionRequest", sessionId: session, requestId, toolCall: request.acpRequest?.toolCall ?? null, options: request.options ?? null, ...expiry(request, task) });
    else if (request.kind === "question")
      out.push({ type: "question", sessionId: session, requestId, message: str(request.message) ?? "", schema: request.schema ?? null, toolCallId: str(request.acpRequest?.toolCallId), autoResolveMs: null, ...expiry(request, task) });
  }
  return out;
}

type Asks = Extract<CoreEvent, { type: "question" | "permissionRequest" }>;
export const isAsk = (event: CoreEvent): event is Asks => event.type === "question" || event.type === "permissionRequest";

/**
 * Ordered, gap-free replay of one task's events (the core's `cloud_cache_page`
 * without SQLite): replays must not change an event, and the cursor only moves
 * one sequence number at a time.
 */
export class EventLog {
  cursor = 0;
  snapshot: TaskSnapshot = {};
  /** Why the latest turn ended the task: a cause the cloud named wins over a later plain "interrupted". */
  failure: TaskFailure | null = null;
  private causeNamed = false;
  /** The cloud couldn't confirm the start yet (`launch_uncertain`), and has said nothing newer. */
  late = false;
  /** The last turn ended well, and no other began. */
  private finished = false;
  /** The person stopped the turn that runs: however it ends then, nothing failed. */
  private stopping = false;
  /** The last turn is over, however it ended, and no other began. */
  private turnOver = false;
  /** How long the turn has waited for the user, and since when it does now. */
  private waited = 0;
  private waitsSince: number | null = null;
  private raw = new Map<number, string>();
  // Old writers keep target IDs but discard display fields. Keep only the IDs for
  // exact replay comparison, never a second copy of the input or tool result.
  private readonly pendingWaiting: string[] = [];
  private readonly waitingCopies = new Map<number, number[]>();
  private readonly legacyTargets = new Map<number, Record<string, unknown>>();
  /** The event of each turn's prompt. */
  readonly prompts = new Map<string, number>();
  /**
   * What the agent asked and nobody answered, as far as the events say. Every answer is an event (`request_answered`); a
   * turn that ends without one says nothing about its questions.
   */
  readonly asked = new Map<string, { at: number; seq: number; turn: string | null; about: Asked; event: Asks }>();
  /** Requests that are over, for good: an ID is never used again. The task can say so before its events do. */
  private readonly closed = new Set<string>();
  /** Those the app may still show. */
  private readonly news: CoreEvent[] = [];
  /** Turns that have ended, and whether the task has. */
  private readonly ended = new Set<string>();
  private over = false;
  /** What runs, once the task has changed its model. */
  private ran: any;

  constructor(readonly taskId: string, readonly session: string, private context: () => Parameters<typeof normalizeEvent>[3] = () => ({})) {}

  /** Adds events in order; returns the normalized new ones. Throws on gaps or changed replays. */
  append(events: RemoteEvent[]): CoreEvent[] {
    const out: CoreEvent[] = [];
    const switched = (event: RemoteEvent) => event.type === "model_changed" && !!str(event.payload.to?.family);
    this.ran ??= events.find(switched)?.payload.from;
    for (const event of events) {
      checkEnvelope(event, this.taskId);
      const raw = JSON.stringify(event);
      if (event.seq <= this.cursor) {
        if (this.raw.get(event.seq) !== raw && !this.lostText(event)) throw new Error("Cloud event replay changed an immutable event");
        continue;
      }
      if (event.seq !== this.cursor + 1) throw new Error(`Cloud event gap: expected ${this.cursor + 1}, received ${event.seq}`);
      if (this.context()?.root && (event.type === "note" || event.type === "user_message")) {
        const indices = pairedWaiting([event], this.pendingWaiting).get(event.seq);
        if (indices) this.waitingCopies.set(event.seq, indices);
      }
      if (switched(event)) this.ran = event.payload.to;
      const normalized = normalizeEvent(this.session, event, eventTime(event.ts), { ...this.context(), ...(this.ran ? { agent: this.ran.family, model: this.ran.model } : {}) });
      this.snapshot = projectEvent(this.snapshot, event);
      this.explain(event, normalized);
      this.raw.set(event.seq, raw);
      if (event.type === "user_message" && event.turnId && event.payload.steering !== true) this.prompts.set(event.turnId, event.seq);
      this.follow(event, normalized);
      this.cursor = event.seq;
      this.wait(normalized, eventTime(event.ts));
      if (normalized.type === "turnEnd") this.turnOver = true;
      else if (normalized.type === "userMessage") this.turnOver = false;
      // A start without a prompt is the workspace's, not the chat's.
      const starts = this.turnOver && normalized.type === "sessionState" && event.type === "status" && isStart(event.payload.status);
      out.push(starts ? ({ type: "cloudIgnored", sessionId: this.session, cloudSeq: event.seq } as unknown as CoreEvent) : normalized);
    }
    return out;
  }

  /** Accept only an exact deletion projection (including older permanent redactions). */
  private lostText(event: RemoteEvent) {
    if (!this.context()?.root) return false;
    const was = this.raw.get(event.seq)!;
    const before: RemoteEvent = JSON.parse(was);
    const now = JSON.stringify(event);
    const targets = this.legacyTargets.get(event.seq);
    if (targets) {
      // Only a byte-identical display row can omit the original IDs (handled by append).
      // Both the old tombstone and a replay of the original must name the same targets.
      const legacy = legacyWithoutText(before);
      legacy.payload.update.rawInput = targets;
      if (JSON.stringify(legacy) === now) return true;
      return JSON.stringify(legacyWithoutText(event).payload.update?.rawInput) === JSON.stringify(targets)
        && JSON.stringify(displayEvent(event)) === was;
    }
    const projectWake = (row: RemoteEvent) => displayEvent(row, this.waitingCopies.get(row.seq));
    return [projectWake, legacyWithoutText].some((project) =>
      JSON.stringify(project(before)) === now || JSON.stringify(project(event)) === was,
    );
  }
  /** Every event so far, as the cloud sent it. */
  rows = () => [...this.raw.values()].map((raw) => JSON.parse(raw) as RemoteEvent);
  /** Drop hidden tool data and return only changed rows, normalized. */
  forget(events: RemoteEvent[]): CoreEvent[] {
    const out = events.map((row) => displayEvent(row, this.waitingCopies.get(row.seq))).filter((event) => this.raw.get(event.seq) !== JSON.stringify(event));
    for (const event of out) {
      if (event.type === "acp" && event.payload.update?.sessionUpdate === "tool_call" && !this.legacyTargets.has(event.seq)) {
        const original = JSON.parse(this.raw.get(event.seq)!);
        this.legacyTargets.set(event.seq, legacyWithoutText(original).payload.update.rawInput);
      }
      this.raw.set(event.seq, JSON.stringify(event));
    }
    // Closing a card is independent of whether its display text changed.
    for (const event of events) {
      if (event.type !== "question") continue;
      this.close(event.payload.request.id);
      this.asked.delete(event.payload.request.id);
    }
    if (this.snapshot.pendingRequests) this.snapshot = { ...this.snapshot, pendingRequests: this.snapshot.pendingRequests.filter((r) => !this.closed.has(r.id)) };
    return out.map((event) => normalizeEvent(this.session, event, eventTime(event.ts), this.context()));
  }

  /** The one rule for the stream, a replay, the task's own copy and the list: a request is open while its turn runs and nothing has closed it. */
  isOpen = (requestId: string) => this.asked.has(requestId) && !this.closed.has(requestId);
  /** The open ones, as they were asked. */
  open = () => [...this.asked].flatMap(([id, a]) => (this.isOpen(id) ? [{ ...a.event, askedAt: a.at, cloudSeq: undefined }] : []));
  private close(requestId: string) {
    const known = this.asked.get(requestId);
    if (known && !this.closed.has(requestId)) this.news.push(resolved(this.session, known.event.type === "question" ? "question" : "permission", requestId));
    this.closed.add(requestId);
  }
  /** The ends since the last call, for the app. */
  closings = () => this.news.splice(0);

  /**
   * The same rule with the task's own copy, which can know better: what it calls closed, or doesn't list although it is
   * newer than the question, is over. Returns it with its open requests only.
   */
  settle(snapshot: TaskSnapshot): TaskSnapshot {
    if (!snapshot.pendingRequests) return snapshot;
    // No turn runs in a task that is idle or has ended. A card of Root's can stay open after its turn.
    const runs = this.context()?.root || ["running", "connecting"].includes(cloudState(snapshot.task?.status));
    const pendingRequests = runs ? snapshot.pendingRequests.filter((r) => !isClosed(r) && !this.closed.has(r.id)) : [];
    for (const [id, { seq }] of this.asked) if (seq <= (snapshot.lastSeq ?? 0) && !pendingRequests.some((r) => r.id === id)) this.close(id);
    return { ...snapshot, pendingRequests };
  }

  private follow({ type, seq, turnId, ts, payload }: RemoteEvent, event: CoreEvent) {
    const root = this.context()?.root;
    const turn = turnId ?? null;
    if (type === "user_message" && payload.steering !== true) this.over = false;
    if (isAsk(event)) {
      const { requestId } = event;
      // It came after the end: nobody can answer any more.
      if (!root && (this.over || (turn && this.ended.has(turn)))) this.closed.add(requestId);
      if (!this.closed.has(requestId) && !this.asked.has(requestId)) this.asked.set(requestId, { at: eventTime(ts), seq, turn, about: event.type === "question" ? "question" : askedFor(event.toolCall), event });
    } else if (event.type === "questionResolved" || event.type === "permissionResolved") {
      this.closed.add(event.requestId);
      this.asked.delete(event.requestId);
    } else if (!root && (event.type === "turnEnd" || (event.type === "sessionState" && event.ended))) {
      // The end of the task is that of every turn. The end of a turn says nothing about the questions of the next one.
      if (turn) this.ended.add(turn);
      else if (event.type === "sessionState") this.over = true;
      const left = [...this.asked].filter(([, a]) => this.over || !turn || !a.turn || a.turn === turn);
      if (left.length) event.unanswered = left.map(([, a]) => a.about);
      const waiting = left.flatMap(([, { event: ask }]) => (ask.type === "permissionRequest" ? (str(ask.toolCall?.toolCallId) ?? []) : []));
      if (waiting.length) event.waiting = waiting;
      for (const [id] of left) {
        this.close(id);
        this.asked.delete(id);
      }
    }
  }

  private explain(event: RemoteEvent, normalized: CoreEvent) {
    // A new prompt starts over; steering joins the running turn.
    if (event.type === "user_message" && event.payload?.steering !== true) {
      this.failure = null;
      this.causeNamed = false;
      this.finished = this.stopping = false;
    } else if (event.type === "status" && event.payload?.status === "cancelling") this.stopping = true;
    else if (event.turnId && ["turn_completed", "turn_failed", "cancelled", "interrupted"].includes(event.type)) this.finished = endedWell(event.type.replace("turn_", "")) || (this.stopping && event.type === "interrupted");
    if (event.type === "error" && event.payload?.code === "launch_uncertain") {
      this.late = true;
      return;
    }
    if (event.type !== "error") this.late = false;
    // The task's own reason, read apart from its events, is only about its end.
    const task = { executionExpiresAt: this.context()?.executionExpiresAt ?? this.snapshot.task?.executionExpiresAt, status: this.snapshot.task?.status };
    const released = event.payload?.reason === "sandbox_released" && endedByTimeLimit({ code: "sandbox_released", at: eventTime(event.ts) }, task);
    const reason = this.snapshot.task?.availabilityReason ?? (released ? this.context()?.availabilityReason : undefined);
    const cause = eventCause(event, reason, this.context()?.retention, this.context()?.root);
    if (!cause || (normalized.type !== "sessionState" && normalized.type !== "turnEnd")) return;
    const expired = hasExpired(cause.failure);
    const better = !!this.failure && cause.failure.code === "execution_allocation_expired" && endedByTimeLimit(this.failure, task);
    if (cause.ends && (!this.failure || (cause.named && !this.causeNamed) || better || (expired && this.failure.code !== "retention_expired"))) {
      this.failure = this.finished ? afterFinish(cause.failure) : cause.failure;
      this.causeNamed = cause.named || expired;
    }
    normalized.failure = withTimeLimit(cause.ends ? this.failure! : cause.failure, this.context()?.timeLimit);
    if (normalized.type !== "sessionState") return;
    const calm = normalized.failure.finished === true;
    normalized.error = calm ? null : normalized.failure.message;
    if (calm) normalized.state = "idle";
    if (cause.ends) normalized.ended = true;
  }

  /**
   * What the events say of the task's start and the task itself doesn't: it stays `provisioning` while the cloud checks the start, and from
   * `ready` until its first message runs; and it can start without a prompt, which is none of the chat's (`idle`), unless there are
   * newer events (`lastSeq`): a prompt can be among them.
   */
  start(lastSeq: number): Phase | null {
    if (this.turnOver) return lastSeq <= this.cursor ? { status: "idle" } : null;
    if (this.late) return { status: "provisioning", late: true };
    return this.snapshot.task?.status === "ready" ? { status: "ready" } : null;
  }

  /** Several open questions wait together. A card of Root's keeps nobody from working. */
  private wait(event: CoreEvent, at: number) {
    if (this.context()?.root) return;
    if (this.asked.size) this.waitsSince ??= at;
    else if (this.waitsSince !== null) {
      this.waited += Math.max(0, at - this.waitsSince);
      this.waitsSince = null;
    }
    if (event.type !== "turnEnd") return;
    if (this.waited) event.waited = this.waited;
    this.waited = 0;
  }
}
