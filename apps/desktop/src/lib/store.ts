import { create } from "zustand";
import { api, type RootModels, type ChangedFile, type AgentDef, type AgentStatus, type Catalog, type LoadoutEntry, type PrStatus, type Settings, type Usage, type UpdateStatus, type ConfigOption, type CoreEvent, type PermissionOption, type Repo, type Session, type Workspace, type SessionCapabilities, type ConductorScan } from "./api";
import { applyEvents, emptyTranscript, type Transcript } from "./transcript";
import { handleAccountEvents, loadAccounts } from "./accounts";
import { handleChromeEvents, loadChrome } from "./chrome";
import { handleSupervisionEvents, loadInbox } from "./supervision";
import { notifyOnce } from "./notifications";
import type { CloudAccount, TaskLocation } from "./api";
import { isCloudWorkspace, cloudCatalogs, mergeCloudHistory, cloudFeatures, CLOUD_IMAGE_REASON, cloudScopes, tasksClosed, byActivity, NO_REPOSITORY, ARCHIVED_NOTE, type ReadOnly } from "./cloud";
import { noRepositoryPolicy, repositoryPolicy, RepositoryPolicy } from "./repositoryConsent";
import { type CloudRepository, cloudRepositories, type CloudTask, MESSAGE_WAITS } from "./cloudPublish";
import { forgetFileActions } from "./fileActions";
import { forgetPublish, publishChat, publishing, waitsFor } from "./publishStore";
import { leaveConnection } from "./repositoryConnect";
import { acknowledgeRecoverySend, foldRecoveryMetadata, parseRecoveryMetadata, parseRecoveryPreview, recoveryBlocksSend, recoveryIdentityMatches, recoveryPausesQueue, recoveryResourcesMatch, RecoveryConfirmation, RecoveryIdentity, RecoveryMetadata } from "./cloudRecovery";
import { IS_WEB, platform } from "./platform";
import { cloudFullText, customerText, isAccountLimit, isCloudFull, isPlanLimitReached, isPlanRequired, planKnown, planLimitReason, usePlanStore } from "./plans";
import { type ArchiveDays, archiveDays, type ArchivedHere } from "./archive";
import { type Retention, chatRetention } from "./retention";
import { useRepoAccess } from "./taskLocation";
import { ROOT_ID, type RootDraft } from "./root";
import { errorText, isAnswerUnconfirmed, isUnanswered, startProblem } from "./web/errorText";
import { memoryProblem } from "./web/rootMemory";
import { forgetCaches, onMoved, onSent } from "./forgetChat";
import { cloudPause } from "./cloudPause";
import { isModelRefusal, learnNames, modelGoneText, nameKey } from "./cloudModel";
import { isMachineRefusal, MACHINE_REFUSED } from "./cloudMachine";
import { alsoIn, maxRepositories, MISMATCH, RELATED_UNSUPPORTED, type TaskRepository } from "./taskRepositories";
import { fromSchedule, type ScheduleLimits } from "./schedule";
import { dropGoneMachine, forgetMachines, handleMachineEvents, machinesAsOf, machineStored, takeMachines, useMachines } from "./machineStore";
import { modelOption } from "./models";
import { afterEdit, inComposer, NEW_TASK, withoutSent, type Outgoing, type SentDraft, type SentRef, type StoredMessage, type StoredSentDraft } from "./sentDraft";
import { chatStatus, lastTurn, type Phase, shortStatus } from "./cloudStatus";
import { attachable } from "./cloudImages";
import { CANT_SAY, IMAGE_LOST, isUnexplained, NO_CONNECTION, NOT_THERE, NOT_THERE_YET, pauseProblem, sendProblem } from "./web/sendProblem";
import { CONTINUE_FAILED, fromPause, NEVER_STARTED, type Pause } from "./taskFailure";
import type { MessageQueue } from "./web/messageQueue";
import * as cloudQueue from "./web/queueActions";

let cloudCatalogGeneration = 0;
/** Failed catalog reads in a row, and the automatic read waiting for its pause to end. */
let cloudFailures = 0;
let cloudRetry: ReturnType<typeof setTimeout> | undefined;

export function isCloudSession(sessionId: string) {
  const s = useStore.getState();
  return isCloudWorkspace(s.workspaces.find((w) => s.sessions[w.id]?.some((session) => session.id === sessionId)));
}

/** The chats that say between Send and the answer what is happening: those of the cloud, and on the web Root's, too. */
export const isLive = (sessionId: string) => isCloudSession(sessionId) || (IS_WEB && sessionId === ROOT_ID);

/** Web: whose unsent text Root's composer can have. */
let rootOwner: string | null = null;

/** Web: how often the user signed out. A send that began before must put nothing back. */
let erased = 0;

const cloudConnections = new Map<string, Promise<void>>();

const cloudHighwater = new Map<string, number>();

const startupEvents: CoreEvent[] = [];
const historyLive = new Map<string, CoreEvent[]>();
const historyLoads = new Map<string, Promise<void>>();
/** Web: the next try for a chat whose history the cloud couldn't read. `tries`: automatic ones since the user asked. `errors`: those in a row after a server error. */
const historyRetries = new Map<string, { tries: number; errors: number; timer?: ReturnType<typeof setTimeout> }>();
/** Pauses between those tries; the last one repeats. */
export const historyRetryMs = [2_000, 5_000, 10_000, 30_000];
/** A chat that always gets a server error is not asked for without an end. */
const HISTORY_ERROR_TRIES = 4;

/** Web: Suneiro Cloud's order. Elsewhere the list stays as it is. */
const inOrder = (workspaces: Workspace[]) => (IS_WEB ? [...workspaces].sort(byActivity) : workspaces);

/** Web: the account no longer has this repository, so its chats can only be read. */
export const repositoryLost = (s: Pick<State, "repos">, repoId: string | undefined) => IS_WEB && s.repos.some((r) => r.id === repoId && r.unavailable === true);
const chatRepositoryLost = (s: Pick<State, "repos" | "workspaces">, workspaceId: string) => repositoryLost(s, s.workspaces.find((w) => w.id === workspaceId)?.repoId);

/** Web: how a reload knows this chat, or its workspace (`id`). A task started in this tab has its cloud ID then. */
export const idAfterReload = (s: Pick<State, "views">, sessionId: string, id = sessionId) => (sessionId === ROOT_ID ? id : (s.views[sessionId]?.cloudConnection?.taskId ?? id));

/** A chat of the list. An archived one the user opened to read (`openArchived`) is only in the store. */
export const inList = (workspace: Workspace) => workspace.status !== "archived";
/** Web: a task that a schedule made stands apart (`ScheduledTasks`), until it asks something or the user does something with it. */
export const isScheduled = (s: Pick<State, "sessions" | "views" | "workspaces">, workspace: Workspace) =>
  !!workspace.schedule && inList(workspace) && fromSchedule(workspace.schedule, workspaceActivity(s, workspace.id) === "needs-input");
/** What stands in the sidebar and under Tasks, with its numbers and keys. */
export const inMainList = (s: Pick<State, "sessions" | "views" | "workspaces">, workspace: Workspace) => inList(workspace) && !isScheduled(s, workspace);
/** The IDs of the tasks that stand apart, as one string: a new one only when they change. */
export const scheduledIds = (s: Pick<State, "sessions" | "views" | "workspaces">) => s.workspaces.filter((w) => isScheduled(s, w)).map((w) => w.id).join(" ");
const firstListed = (workspaces: Workspace[]) => workspaces.find((w) => inMainList({ ...get(), workspaces }, w))?.id ?? null;

/** Why this Cloud chat can only be read, or null. */
export function readOnlyReason(s: Pick<State, "repos" | "workspaces">, workspaceId: string): ReadOnly | null {
  const workspace = s.workspaces.find((w) => w.id === workspaceId);
  return !workspace || !(IS_WEB || isCloudWorkspace(workspace)) ? null : !workspace.mismatch && repositoryLost(s, workspace.repoId) ? "repository" : !inList(workspace) ? "archived" : workspace.mismatch ? "mismatch" : null;
}

/** Cloud titles are the cloud's: without its rename there is nothing to change (web). */
export const canRename = (s: Pick<State, "cloudFeatures">, workspace: Workspace) => !IS_WEB || !isCloudWorkspace(workspace) || s.cloudFeatures.rename === true;


export type HomeFilter = "active" | "archived" | "all";
/** `dates`: when each of them will be deleted, null where Suneiro Cloud names no date. `selected`: the one that was open. */
export type ArchiveNotice = { kind: "archived"; ids: string[]; dates: (number | null)[]; /** those of this Mac; `dates` are the Cloud chats */ here: ArchivedHere[]; restorable: boolean; failed: number; selected: string | null } | { kind: "gone" };

export type Permission = {
  requestId: string;
  toolCall: any;
  options: PermissionOption[] | null;
  /** Chosen in this window and on its way; it is over when the core says that the question is resolved. Never stored. */
  answer?: { optionId: string | null };
  /** Why the last answer didn't go out. */
  problem?: string;
} & AskedAt;
/** Web: when the task was asked this, and until when it waits for the answer. */
type AskedAt = { askedAt?: number; expiresAt?: number };
const askedAt = (e: AskedAt, known: AskedAt | undefined): AskedAt => ({ askedAt: e.askedAt ?? known?.askedAt ?? Date.now(), expiresAt: e.expiresAt ?? known?.expiresAt });
export type PendingQuestion = {
  requestId: string;
  message: string;
  schema: any;
  toolCallId: string | null;
  autoResolveMs: number | null;
  receivedAt: number;
} & AskedAt;

/** A follow-up waiting for the current turn to end. */
export type Queued = { /** Its row stays the same one, whatever happens above it. */ id?: string; text: string; images: string[]; /** Sent under this key without a clear answer, so the cloud may have it. */ operation?: string; /** Until when its request was open. */ at?: number; /** Web: such a send came back: it goes out again only when the user sends it. */ returned?: boolean; /** Web: the message already sent that it came from, perhaps edited: never stored in the browser. */ sent?: SentDraft; /** The turn it waited for was stopped, or failed: it goes out only when the user sends it. */ held?: "stopped" | "failed" };

export type DiffStats = { files: number; add: number; del: number };

export type SlashCommand = { name: string; description?: string | null; input?: { hint?: string | null } | null };

export type SessionView = {
  transcript: Transcript;
  state: "disconnected" | "connecting" | "idle" | "running" | "error";
  error: string | null;
  /** web: what the cloud last said about the task (lib/cloudStatus.ts) */
  phase: Phase | null;
  /** web: the cloud task takes no more messages; the way on is a new task */
  ended: boolean;
  /** the task is paused, and goes on only with the person's own message (`continueTask`) */
  pause?: Pause | null;
  /** ... for this reason, as the cloud says it */
  pauseReason?: string;
  /** ... with its files until then (ms) */
  keptUntil?: number;
  /** ... and why their last one was not taken */
  pauseProblem?: string | null;
  /** turns that ended while the app was looking */
  turnEnds: number;
  /** Cloud: saves of its changes that were told while the app was looking */
  changesStored: number;
  config: ConfigOption[];
  capabilities: SessionCapabilities | null;
  cloudConnection: { connected: boolean; error: string | null; taskId?: string; /** web: the task runs on the model the plan includes, so what it costs is no extra charge */ planPays?: boolean } | null;
  /** Cloud: what the task says of its pull request, and when its machine ends. */
  cloudTask: CloudTask | null;
  /** web: the repositories that the task gets after the first one, before it starts */
  draftRepositories?: TaskRepository[];
  /** web: the added repositories that the cloud refused something for, because the account lost them */
  lostRepositories?: TaskRepository[];
  cloudRecovery: RecoveryMetadata | null;
  cloudRecoveryHold: boolean;
  cloudRecoveryPending: "requesting" | "unconfirmed" | null;
  cloudRecoveryAcknowledgedOperation: string | null;
  permissions: Permission[];
  questions: PendingQuestion[];
  /** history loaded from disk (or session created in this run) */
  loaded: boolean;
  /** web: why the history isn't there: the cloud can't read it right now (tried again by itself), or reading it failed */
  historyError: "unavailable" | "failed" | null;
  /** web, Root's chat: what it is writing right now. Only here, and gone with a reload. */
  draft: RootDraft | null;
  /** Cloud: the message that was just sent, shown until its event is here. On the web it stays when it wasn't sent. */
  outgoing: Outgoing | null;
  /** finished a turn while not being looked at */
  unread: boolean;
  /** plan mode (agent asks before acting); otherwise everything is auto-accepted */
  plan: boolean;
  /** follow-ups typed while the agent was working, sent when the turn ends */
  queued: Queued[];
  /** Root: a queued message is being edited. Elsewhere: one was refused, and the user has to look at it first. */
  queueHeld: boolean;
  /** a queued message is being edited: nothing goes out until that is over (not Root) */
  queueEditing: boolean;
  /** Web: the messages that wait in Suneiro Cloud (lib/web/queueActions.ts); null where it keeps none itself, and `queued` has them. */
  cloudQueue: MessageQueue | null;
  /** ... and what is still in that list while the cloud's queue is switched off: it can only be read and deleted. The page keeps new messages itself then. */
  cloudHeld: MessageQueue | null;
  /** slash commands the agent advertises (ACP available_commands_update) */
  commands: SlashCommand[];
};

/** Web: Root's model is no longer offered, and it takes no message until the user chose another one. With none to choose from, the cloud's refusal says why: the account may not run anything at all. */
export const rootNeedsModel = (s: Pick<State, "rootModels">) => !!s.rootModels?.models.length && !s.rootModels.offered;

/** Cloud: the task exists, so its agent and its model stay as they are. */
export const taskStarted = (view: SessionView | undefined) => !!view?.cloudConnection?.taskId || (view?.transcript.items.length ?? 0) > 0;

/** The message that waits for a choice of the model: what was in the composer, or (`operation`) the refused one in the chat. */
type HeldMessage = { text?: string; images?: string[]; operation?: string };
/**
 * Cloud: the user's choice of a task's model on its way. `held`: the message to go out with it. Once stored, the composer sends its own one
 * ("stored"); if storing fails, nothing is sent and the chat says so ("failed").
 */
export type ModelChoice = { id: number; family: string; model: string | null; state: "saving" | "stored" | "failed"; held?: HeldMessage };

/** The composer's message waits for the model ("saving"), or goes out now ("stored"). */
export const heldInComposer = (s: Pick<State, "modelChoices">, sessionId: string) => {
  const { held, state } = s.modelChoices[sessionId] ?? {};
  return held && !held.operation ? state : undefined;
};

/** Cloud: what the task starts with can't be chosen any more. Neither while the chat is read nor while its first message is on its way does anyone know that it hasn't started. */
export const startFixed = (view: SessionView | undefined) => taskStarted(view) || !view?.loaded || (!!view.outgoing && view.outgoing.state !== "refused");

/** Cloud: the model of a chat as the app shows it, and what the user can do about it. `gone`: the cloud's agents don't offer it any more. */
export function cloudModel(s: Pick<State, "sessions" | "views" | "cloudCatalogs" | "cloudModelNames" | "modelChoices">, workspaceId: string, sessionId: string) {
  const session = s.sessions[workspaceId]?.find((x) => x.id === sessionId);
  const view = s.views[sessionId];
  const choice = s.modelChoices[sessionId];
  const saving = choice?.state === "saving";
  const family = saving ? choice.family : (session?.agentId ?? "");
  const models = s.cloudCatalogs[family]?.models;
  const live = String(modelOption(view?.config ?? [])?.currentValue ?? "");
  const model = saving ? choice.model : (session?.model ?? (models?.some((m) => m.value === live) ? live : null));
  const offered = models?.find((m) => m.value === model);
  return {
    family,
    model,
    name: model && (offered?.name ?? s.cloudModelNames[nameKey(family, model)] ?? model),
    started: taskStarted(view),
    fixed: startFixed(view),
    saving,
    // Without any agent nobody can say, and the cloud's refusal has the reason.
    gone: !!model && !offered && Object.keys(s.cloudCatalogs).length > 0,
  };
}

const newView = (loaded: boolean): SessionView => ({
  transcript: emptyTranscript(),
  state: "disconnected",
  error: null,
  phase: null,
  ended: false,
  turnEnds: 0,
  changesStored: 0,
  config: [],
  capabilities: null,
  cloudConnection: null,
  cloudTask: null,
  cloudRecovery: null,
  cloudRecoveryHold: false,
  cloudRecoveryPending: null,
  cloudRecoveryAcknowledgedOperation: null,
  permissions: [],
  questions: [],
  loaded,
  historyError: null,
  draft: null,
  outgoing: null,
  unread: false,
  plan: false,
  queued: [],
  queueHeld: false,
  queueEditing: false,
  cloudQueue: null,
  cloudHeld: null,
  commands: [],
});

type State = {
  ready: boolean;
  /** Web: why nothing could be read at the start; the page says it instead of the app. */
  startProblem: string | null;
  /** Web: Suneiro Cloud runs no tasks right now. */
  cloudTasksClosed: boolean;
  cloudAccount: CloudAccount | null;
  cloudCatalogs: Record<string, Catalog>;
  /** what Suneiro Cloud called its models, also those it no longer offers (`nameKey`) */
  cloudModelNames: Record<string, string>;
  /** choices of a cloud task's model on their way, per session */
  modelChoices: Record<string, ModelChoice>;
  cloudFeatures: Record<string, boolean>;
  /** how long Suneiro Cloud keeps chats, as it last said */
  cloudRetention: Retention;
  /** After how many days Suneiro Cloud deletes an archived chat, as it says itself (lib/archive.ts). */
  archiveDays: ArchiveDays;
  /** Web: what the cloud says about schedules; null without them. */
  scheduleLimits: ScheduleLimits | null;
  /** Web: Root's last answer ended with a question to the user. */
  rootAsks: boolean;
  /** The question before the very first archiving; `answer` goes on, or not. */
  archiveAsk: { cloud: number; days: number; here: number; answer: (go: boolean) => void } | null;
  /** A repository about to be removed, with the folders of its archived workspaces, which stay. */
  removeAsk: { name: string; folders: string[]; answer: (go: boolean) => void } | null;
  /** What came of the last archiving, or that the open chat was deleted from the archive. */
  archiveNotice: ArchiveNotice | null;
  /** Goes up when something came into the archive, out of it or was deleted. */
  archiveChanged: number;
  /** Which workspaces Home lists. */
  homeFilter: HomeFilter;
  cloudScopes: string[];
  cloudRepositoryPolicy: RepositoryPolicy;
  /** Cloud: the account's repositories, with what may be done there. */
  cloudRepositories: CloudRepository[];
  /** Cloud: how many repositories one new task can have. */
  cloudMaxRepositories: number;
  /** Web: the repositories that the next task gets after its first one, as the task it follows had them. */
  newTaskAlso: string[];
  newTaskRepo: string | null;
  /** Web: a failed task's message, put into the composer of the next task the user starts (never sent). */
  newTaskDraft: string | null;
  /** Web: the chat whose message, which was not sent, that is. It leaves the chat once the new task exists. */
  newTaskFrom: string | null;
  /** The chat whose waiting messages those are. The page has them only once, so they leave that chat as soon as the new task exists. */
  newTaskQueued: { sessionId: string; items: Queued[] } | null;
  delegationRevision: Record<string, number>;
  agents: AgentDef[];
  repos: Repo[];
  workspaces: Workspace[];
  sessions: Record<string, Session[]>;
  views: Record<string, SessionView>;
  selectedWorkspace: string | null;
  selectedSession: Record<string, string>;
  scriptLog: Record<string, string>;
  /** bumped whenever a workspace's files may have changed */
  changesTick: Record<string, number>;
  /** lines added/removed on each workspace's branch (incl. uncommitted) */
  diffStats: Record<string, DiffStats>;
  toast: { text: string; kind: "error" | "info" } | null;
  /** repo whose "New workspace from branch or PR" dialog is open */
  newFromRepo: string | null;
  /** unsent composer text per session */
  drafts: Record<string, string>;
  /** Web: which of them came from a message already sent (lib/sentDraft.ts), also `newTaskDraft` */
  sentDrafts: Record<string, SentDraft>;
  /** images attached in the composer (stored attachment paths) per session */
  attachments: Record<string, string[]>;
  settings: Settings | null;
  agentStatus: AgentStatus[] | null;
  /** "rootMemory", "account", "billing" and "task" exist on the web only. */
  page: "workspace" | "settings" | "home" | "insights" | "root" | "rootMemory" | "account" | "billing" | "schedules" | "task";
  /** Web: which one the page of schedules shows; null: the list. */
  openSchedule: string | null;
  /** Web, page "task": the task of the address, which isn't open (lib/web/address.ts). `taskId` null: not an ID. */
  wantedTask: { taskId: string | null; state: "looking" | "missing" | "unanswered" } | null;
  /** notes to Root waiting until the user writes to it */
  rootHeld: number;
  /** Web: the settings open at the user's AI plans. */
  toAiPlans: boolean;
  /** Web: the models of Suneiro Cloud's Root; null where there is nothing to choose. `choosing`: the user's choice, until the cloud has it. */
  rootModels: (RootModels & { choosing?: string }) | null;
  /** Web, for the page of what Root remembers: `revision` goes up when it may have changed, `deletions` when a chat was deleted, whose entries go with it. */
  rootMemory: { revision: number; deletions: number };
  /** latest PR per workspace; missing = not fetched yet, null = no PR */
  prs: Record<string, PrStatus | null>;
  /** models/efforts per agent, discovered from the agents themselves */
  catalogs: Record<string, Catalog>;
  /** every recorded turn's tokens and cost, oldest first */
  usage: Usage[];
  /** repos recently used with coding agents, for "Add repository" */
  recents: { path: string; name: string; lastUsed: number }[];
  /** newer app version and how far installing it got */
  update: UpdateStatus | null;
  /** version whose update toast the user dismissed (until the next launch) */
  updateDismissed: string | null;
  /** Conductor worktrees on this machine (null until scanned) */
  conductor: ConductorScan | null;
  /** "Import from Conductor" dialog is open */
  conductorImport: boolean;
};

export const useStore = create<State>(() => ({
  ready: false,
  startProblem: null,
  cloudTasksClosed: false,
  cloudAccount: null,
  cloudCatalogs: {},
  cloudModelNames: {},
  modelChoices: {},
  cloudFeatures: {},
  cloudRetention: undefined,
  archiveDays: undefined,
  scheduleLimits: null,
  rootAsks: false,
  openSchedule: null,
  archiveAsk: null,
  removeAsk: null,
  archiveNotice: null,
  archiveChanged: 0,
  homeFilter: "active",
  cloudScopes: [],
  cloudRepositoryPolicy: { ...noRepositoryPolicy },
  cloudRepositories: [],
  cloudMaxRepositories: 1,
  newTaskAlso: [],
  newTaskRepo: null,
  newTaskDraft: null,
  newTaskFrom: null,
  newTaskQueued: null,
  delegationRevision: {},
  agents: [],
  repos: [],
  workspaces: [],
  sessions: {},
  views: {},
  selectedWorkspace: null,
  selectedSession: {},
  scriptLog: {},
  changesTick: {},
  diffStats: {},
  toast: null,
  newFromRepo: null,
  drafts: {},
  sentDrafts: {},
  attachments: {},
  settings: null,
  agentStatus: null,
  page: "workspace",
  wantedTask: null,
  rootHeld: 0,
  toAiPlans: false,
  rootModels: null,
  rootMemory: { revision: 0, deletions: 0 },
  prs: {},
  catalogs: {},
  recents: [],
  usage: [],
  update: null,
  updateDismissed: null,
  conductor: null,
  conductorImport: false,
}));

const set = useStore.setState;
const get = useStore.getState;

const agentOf = (sessions: Record<string, Session[]>, id: string) => Object.values(sessions).flat().find((x) => x.id === id)?.agentId;

export function toast(text: string, kind: "error" | "info" = "error") {
  const shown = { text, kind };
  set({ toast: shown });
  // Only this one: the same words again are another message, with a time of their own.
  setTimeout(() => {
    if (get().toast === shown) set({ toast: null });
  }, 5000);
}

/** An error for the user. */
export const problemText = (e: unknown) => (IS_WEB ? errorText(e) : customerText(String(e)));

async function guard<T>(p: Promise<T>): Promise<T | undefined> {
  // The account the call was made for: a refusal that arrives after sign-out or an
  // account switch belongs to the previous account and must not block this one.
  const epoch = usePlanStore.getState().epoch;
  try {
    return await p;
  } catch (e) {
    // A Cloud refusal (no plan, not invited) also steers where the next task defaults to.
    usePlanStore.getState().noteError(e, epoch);
    toast(problemText(e));
    return undefined;
  }
}

/**
 * A message that was not accepted. On the web a missing plan is explained above the composer
 * (`PlanGate`), where the message now is again, instead of with the server's text.
 */
function reportUnsent(e: unknown, sessionId: string) {
  // Said at the text box.
  if (e === null) return;
  // Desktop: the cloud refused the model and still lists it, so the text box doesn't say it.
  if (!IS_WEB && isCloudSession(sessionId) && isModelRefusal(e)) {
    const { name, started } = modelOf(sessionId);
    return toast(modelGoneText(name, started));
  }
  if (!IS_WEB && isMachineRefusal(e)) return toast(MACHINE_REFUSED);
  if (isCloudFull(e)) return toast(cloudFullText());
  if (isAccountLimit(e)) return toast(planLimitReason(e));
  if (IS_WEB) {
    const text = e instanceof Error ? e.message : String(e);
    usePlanStore.getState().noteError(text);
    if (isPlanRequired(text)) return void actions.explainPlanRefusal();
    if (isPlanLimitReached(text)) return toast(planLimitReason(text));
  }
  toast(problemText(e));
}

/** Web: what waits in a chat and never went out. A message that may have arrived isn't part of it. */
export const unsentText = (s: Pick<State, "views" | "drafts" | "sentDrafts">, sessionId: string): string =>
  [s.views[sessionId]?.outgoing?.state === "refused" ? s.views[sessionId].outgoing!.text : "", ...(s.views[sessionId]?.queued ?? []).filter((q) => !q.returned && !q.sent && !q.operation).map((q) => q.text), ...cloudQueue.unsentTexts(cloudQueue.listOf(s.views[sessionId])), s.sentDrafts[sessionId] ? "" : (s.drafts[sessionId] ?? "")].filter((text) => text.trim()).join("\n\n");

/** Web: the app has nothing to show, of no account. What was sent to a hosted page and back stays for the next try. */
async function startFailed(e: unknown) {
  const [account, settings] = await Promise.all([api.cloudAccount(), api.getSettings()]);
  applyTheme(settings.theme);
  startupEvents.length = 0;
  // Without a session it is the sign-in page, but no answer about the session is not that.
  set({ ready: true, startProblem: account.connected || isUnanswered(e) ? startProblem(e) : null, cloudAccount: account, settings, agents: [], repos: [], workspaces: [], sessions: {}, views: {}, selectedSession: {}, selectedWorkspace: null });
}

const workspaceOf = (sessionId: string) => Object.keys(get().sessions).find((id) => get().sessions[id].some((x) => x.id === sessionId));
function setAsks(workspaceId: string | undefined, asks: string | null) {
  if (get().workspaces.some((w) => w.id === workspaceId && (w.asks ?? null) !== asks)) set({ workspaces: get().workspaces.map((w) => (w.id === workspaceId ? { ...w, asks } : w)) });
}

function handleEvents(events: CoreEvent[]) {
  if (!get().ready) { startupEvents.push(...events); return; }
  events = events.map((e) => (e.type === "cloudEvent" ? { ...e.event, cloudSeq: e.seq } : e.type === "cloudPause" ? fromPause(e) : e)).filter((e) => {
    if (!("sessionId" in e) || e.cloudSeq === undefined) return true;
    if (e.cloudSeq <= (cloudHighwater.get(e.sessionId) ?? -1)) return false;
    cloudHighwater.set(e.sessionId, e.cloudSeq);
    return true;
  });
  for (const e of events) {
    if (e.type !== "cloudRecoveryState" && e.type !== "rootDraft" && e.type !== "cloudMachine" && "sessionId" in e && !get().views[e.sessionId]?.loaded) {
      const pending = historyLive.get(e.sessionId) ?? [];
      pending.push(e); historyLive.set(e.sessionId, pending);
    }
  }
  handleAccountEvents(events);
  handleChromeEvents(events);
  handleMachineEvents(events);
  handleSupervisionEvents(events);
  const s = get();
  const attention: Attention[] = [];
  const views = { ...s.views };
  let viewsChanged = false;
  let scriptLog = s.scriptLog;
  let changesTick = s.changesTick;
  let sessions = s.sessions;
  let selectedSession = s.selectedSession;
  const bySession = new Map<string, CoreEvent[]>();
  const deleted = events.some((e) => e.type === "workspaceDeleted" || e.type === "rootRemoved");
  if (deleted || events.some((e) => e.type === "rootMemory" || e.type === "rootReplaced")) memoryChanged(deleted);
  /** Web: this account's Root, all of it. */
  const dropRoot = () => {
    set({ rootModels: null, rootAsks: false, usage: get().usage.filter((u) => u.sessionId !== ROOT_ID) });
    if (!sessions[ROOT_ID]) return;
    forgetRoot();
    bySession.delete(ROOT_ID);
    sessions = without(sessions, [ROOT_ID]);
    delete views[ROOT_ID];
    viewsChanged = true;
    forgetCaches({ workspaceId: ROOT_ID, sessionIds: [], images: [] });
    if (["root", "rootMemory"].includes(get().page)) set({ page: "home" });
  };

  for (const e of events) {
    if (e.type === "cloudAccount") {
      const before = get().cloudAccount;
      set({ cloudAccount: e.account, ...(!e.account.connected ? { startProblem: null, cloudTasksClosed: false, cloudCatalogs: {}, cloudFeatures: {}, cloudRetention: undefined, archiveDays: undefined, scheduleLimits: null, archiveNotice: null, cloudScopes: [], cloudRepositoryPolicy: { ...noRepositoryPolicy }, cloudRepositories: [] } : {}) });
      // Plan, invite and repository answers belong to one account: forget them on sign-out or an account switch.
      if (!e.account.connected || before?.subject !== e.account.subject || before?.endpoint !== e.account.endpoint) {
        set({ modelChoices: {}, cloudModelNames: {} });
        usePlanStore.getState().reset();
        forgetMachines();
        useRepoAccess.getState().reset();
        forgetPublish();
        forgetFileActions();
        leaveConnection();
        if (IS_WEB) {
          // Root belongs to the account too. What the user wrote there and didn't send went with the sign-out (`eraseUnsent`), if there was one.
          const subject = e.account.connected ? e.account.subject : null;
          if (subject && rootOwner && rootOwner !== subject) set({ drafts: without(get().drafts, [ROOT_ID]), sentDrafts: without(get().sentDrafts, [ROOT_ID]), attachments: without(get().attachments, [ROOT_ID]) });
          rootOwner = subject ?? rootOwner;
          dropRoot();
        }
      }
      // The core also reports the unchanged account after every failed read, and the web app after every new token. Reading again then would never end.
      if (before?.connected !== e.account.connected || before?.endpoint !== e.account.endpoint || before?.subject !== e.account.subject) {
        cloudFailures = 0;
        void actions.loadCloudCatalogs();
      }
      continue;
    }
    if (e.type === "cloudRecoveryState") {
      const recoverySession = Object.values(sessions).flat().find((session) => session.id === e.sessionId);
      if (!isCloudWorkspace(get().workspaces.find((workspace) => workspace.id === recoverySession?.workspaceId))) continue;
      const view = views[e.sessionId];
      if (!view) continue;
      try { views[e.sessionId] = { ...view, ...foldRecoveryMetadata(view, parseRecoveryMetadata(e.state)) }; }
      catch { views[e.sessionId] = { ...view, cloudRecoveryHold: true, cloudRecoveryPending: "unconfirmed" }; }
      viewsChanged = true;
      continue;
    }
    if (e.type === "messageLookup") {
      const back = e.state === "missing" && e.final && get().sentDrafts[e.sessionId];
      if (back && back.state !== "reading" && back.pending?.operation === e.operation) markSent(e.sessionId, { ...back, pending: { ...back.pending, missing: true } });
      const view = views[e.sessionId];
      // It is one of those that wait, and its row says so.
      if (view?.cloudQueue?.adding.some((a) => a.operation === e.operation)) {
        if (e.state === "found") setTimeout(() => cloudQueue.found(e.sessionId, e.operation), 0);
        continue;
      }
      const outgoing = view && afterLookup(e, view);
      if (!view || outgoing === view.outgoing) continue;
      views[e.sessionId] = { ...view, outgoing: outgoing ?? null };
      viewsChanged = true;
      // Known only after its turn had ended: what waited behind it goes on.
      if (!outgoing && lastTurn(view.transcript).since === null) setTimeout(() => actions.flushQueue(e.sessionId), 0);
      continue;
    }
    if (e.type === "sessionChanged") {
      sessions = upsertSession(sessions, e.session);
      continue;
    }
    if (e.type === "sessionAdded") {
      sessions = upsertSession(sessions, e.session);
      if (!views[e.session.id]) {
        views[e.session.id] = newView(!isCloudWorkspace(get().workspaces.find((w) => w.id === e.session.workspaceId)));
        viewsChanged = true;
      }
      if (!selectedSession[e.session.workspaceId]) selectedSession = { ...selectedSession, [e.session.workspaceId]: e.session.id };
      continue;
    }
    if (e.type === "sessionHierarchyChanged") {
      for (const [ws, list] of Object.entries(sessions)) {
        if (!list.some((x) => x.id === e.sessionId && x.parentSessionId !== e.parentSessionId)) continue;
        sessions = { ...sessions, [ws]: list.map((x) => x.id === e.sessionId ? { ...x, parentSessionId: e.parentSessionId } : x) };
      }
      continue;
    }
    if (e.type === "sessionRemoved") {
      const list = (sessions[e.workspaceId] ?? []).filter((x) => x.id !== e.sessionId);
      sessions = { ...sessions, [e.workspaceId]: list };
      if (selectedSession[e.workspaceId] === e.sessionId) {
        selectedSession = { ...selectedSession };
        if (list.length) selectedSession[e.workspaceId] = list[list.length - 1].id;
        else delete selectedSession[e.workspaceId];
      }
      delete views[e.sessionId];
      viewsChanged = true;
      historyLive.delete(e.sessionId);
      cloudHighwater.delete(e.sessionId);
      continue;
    }

    if (e.type === "inboxUpdated") {
      if (!isVisible(e.item.sessionId)) void notifyOnce(e.item.id, "Suneiro — " + e.item.kind, e.item.message);
      continue;
    }
    if (e.type === "inboxResolved" || e.type === "repoControlsChanged") continue;
    if (e.type === "rootStatus") {
      set({ rootHeld: e.held });
      continue;
    }

    if (e.type === "rootModels") {
      const { choosing } = get().rootModels ?? {};
      set({ rootModels: e.state && { ...e.state, ...(choosing ? { choosing } : {}) } });
      continue;
    }
    if (e.type === "rootDraft") {
      // With the rows of the same batch, whose view this is, in one update.
      const view = views[e.sessionId];
      if (!view) continue;
      views[e.sessionId] = { ...view, draft: e.draft };
      viewsChanged = true;
      continue;
    }
    if (e.type === "rootReplaced") {
      const old = views[ROOT_ID];
      if (!old || !sessions[ROOT_ID]) continue;
      forgetRoot();
      bySession.delete(ROOT_ID);
      sessions = { ...sessions, [ROOT_ID]: [e.session] };
      // A message on its way belongs to the user, not to the chat. What waited behind the old chat's answers goes out only if they send it.
      const out = old.outgoing;
      views[ROOT_ID] = { ...newView(true), outgoing: out && !out.seq ? { ...out, seen: 0 } : null };
      viewsChanged = true;
      const { drafts, sentDrafts } = get();
      const sent = sentDrafts[ROOT_ID];
      set({
        usage: get().usage.filter((u) => u.sessionId !== ROOT_ID),
        drafts: { ...drafts, [ROOT_ID]: joined(...old.queued.map((q) => q.text), drafts[ROOT_ID]) },
        // The message that it came from is deleted, so the text is the user's own now.
        sentDrafts: sent && !sent.pending ? without(sentDrafts, [ROOT_ID]) : sentDrafts,
      });
      if (e.elsewhere) {
        // An open question whether to delete it was about the old one.
        forgetCaches({ workspaceId: ROOT_ID, sessionIds: [], images: [] });
        toast("This Root chat was deleted.", "info");
      }
      continue;
    }
    if (e.type === "rootGone") {
      dropRoot();
      continue;
    }

    if (e.type === "workspaceAdded") {
      set({ workspaces: inOrder([e.workspace, ...get().workspaces.filter((w) => w.id !== e.workspace.id)]) });
      continue;
    }
    if (e.type === "workspaceActivity") {
      set({ workspaces: inOrder(get().workspaces.map((w) => (w.id === e.workspaceId ? { ...w, lastActivityAt: e.at } : w))) });
      continue;
    }
    if (e.type === "workspaceAsks") {
      if (e.workspaceId === ROOT_ID) set({ rootAsks: e.asks !== null });
      else setAsks(e.workspaceId, e.asks);
      continue;
    }
    // The Mac's core says it with every read of the task; the next message ends it before that.
    if (e.type === "cloudTask") setAsks(workspaceOf(e.sessionId), e.asks ?? null);
    else if (!IS_WEB && e.type === "userMessage" && e.cloudSeq !== undefined) setAsks(workspaceOf(e.sessionId), null);
    if (e.type === "workspaceRepository") {
      const { workspaceId, repoId, branch, baseBranch } = e;
      set({ workspaces: get().workspaces.map((w) => (w.id === workspaceId ? { ...w, repoId, branch, baseBranch } : w)) });
      continue;
    }
    if (e.type === "workspaceMismatch") {
      set({ workspaces: get().workspaces.map((w) => (w.id === e.workspaceId ? { ...w, mismatch: e.mismatch } : w)) });
      continue;
    }
    if (e.type === "workspaceSchedule") {
      set({ workspaces: get().workspaces.map((w) => (w.id === e.workspaceId ? { ...w, schedule: e.schedule } : w)) });
      continue;
    }
    if (e.type === "cloudRepositories") {
      set({ repos: keepOrder(get().repos, e.repos) });
      continue;
    }
    if (e.type === "cloudTasks") {
      const catalogs = cloudCatalogs({ agents: e.agents });
      // A new object for the same models would make the app check its repositories again, which reads this again.
      const listed = (all: Record<string, Catalog>) => JSON.stringify(Object.entries(all).map(([family, { models }]) => [family, models]));
      takeMachines(e, machinesAsOf());
      set({ cloudTasksClosed: e.closed, ...(e.archiveDays === undefined ? {} : { archiveDays: e.archiveDays }), ...(e.schedules === undefined ? {} : { scheduleLimits: e.schedules }), ...(listed(catalogs) === listed(get().cloudCatalogs) ? {} : offering(catalogs)) });
      continue;
    }
    if (e.type === "delegationChanged") {
      set({ delegationRevision: { ...get().delegationRevision, [e.sessionId]: (get().delegationRevision[e.sessionId] ?? 0) + 1 } });
      continue;
    }
    if (e.type === "verificationChanged") {
      continue;
    }
    if (e.type === "scriptOutput") {
      if (scriptLog === s.scriptLog) scriptLog = { ...scriptLog };
      scriptLog[e.workspaceId] = (scriptLog[e.workspaceId] ?? "") + e.data;
      continue;
    }
    if (e.type === "usage") {
      set({ usage: [...get().usage, e.usage] });
      continue;
    }
    if (e.type === "workspacePr") {
      set({ prs: e.refused ? without(get().prs, [e.workspaceId]) : { ...get().prs, [e.workspaceId]: e.pr } });
      continue;
    }
    if (e.type === "workspaceTitle") {
      set({ workspaces: get().workspaces.map((w) => (w.id === e.workspaceId ? { ...w, title: e.title } : w)) });
      continue;
    }
    if (e.type === "workspaceBranch") {
      set({ workspaces: get().workspaces.map((w) => (w.id === e.workspaceId ? { ...w, branch: e.branch, ...(e.baseBranch === undefined ? {} : { baseBranch: e.baseBranch }) } : w)) });
      continue;
    }
    if (e.type === "workspaceArchive" || e.type === "workspaceDeleted" || (e.type === "workspaceStatus" && ["archived", "ready"].includes(e.status))) set({ archiveChanged: get().archiveChanged + 1 });
    if (e.type === "workspaceStatus") {
      if (changesTick === s.changesTick) changesTick = { ...changesTick };
      changesTick[e.workspaceId] = (changesTick[e.workspaceId] ?? 0) + 1;
      if (e.status === "archived") {
        // Cleared by Root or on another device. A Cloud chat that is open stays open, to be read: another one in its place would take what the user is typing.
        const { workspaces, selectedWorkspace } = get();
        const open = selectedWorkspace === e.workspaceId;
        const left = workspaces.filter((w) => w.id !== e.workspaceId);
        if (open && isCloudWorkspace(workspaces.find((w) => w.id === e.workspaceId))) set({ workspaces: workspaces.map((w) => (w.id === e.workspaceId ? { ...w, status: e.status } : w)) });
        else set({ workspaces: left, selectedWorkspace: open ? firstListed(left) : selectedWorkspace });
      } else if (e.status !== "dirty") {
        set({ workspaces: get().workspaces.map((w) => (w.id === e.workspaceId ? { ...w, status: e.status } : w)) });
      }
      continue;
    }
    if (e.type === "workspaceArchive") {
      const { archivedAt, deleteAt, restorable } = e;
      if (get().workspaces.some((w) => w.id === e.workspaceId && (w.restorable !== restorable || w.archivedAt !== archivedAt || w.deleteAt !== deleteAt)))
        set({ workspaces: get().workspaces.map((w) => (w.id === e.workspaceId ? { ...w, archivedAt, deleteAt, restorable } : w)) });
      continue;
    }
    if (e.type === "workspaceDeleted") {
      const id = e.workspaceId;
      const chats = new Set([...e.sessionIds, ...(sessions[id] ?? []).map((x) => x.id)]);
      const cur = get();
      const images = [...chats].flatMap((c) => [...(cur.attachments[c] ?? []), ...[...(views[c]?.queued ?? []), ...(views[c]?.cloudQueue?.adding ?? [])].flatMap((q) => q.images), ...(views[c]?.outgoing?.images ?? [])]);
      // Chats started from it stay, now without a parent.
      sessions = Object.fromEntries(
        Object.entries(sessions).flatMap(([ws, l]) => (ws === id ? [] : [[ws, l.some((x) => chats.has(x.parentSessionId ?? "")) ? l.map((x) => (chats.has(x.parentSessionId ?? "") ? { ...x, parentSessionId: null } : x)) : l]])),
      );
      selectedSession = without(selectedSession, [id]);
      scriptLog = without(scriptLog, [id]);
      changesTick = without(changesTick, [id]);
      for (const c of chats) {
        delete views[c];
        historyLive.delete(c);
        cloudHighwater.delete(c);
        cloudConnections.delete(c);
        clearTimeout(historyRetries.get(c)?.timer);
        historyRetries.delete(c);
      }
      viewsChanged = true;
      clearTimeout(statsTimers.get(id));
      statsTimers.delete(id);
      const left = cur.workspaces.filter((w) => w.id !== id);
      const open = cur.selectedWorkspace === id;
      set({
        workspaces: left,
        ...(open ? { selectedWorkspace: firstListed(left), ...(cur.page === "workspace" ? { page: "home" as const, homeFilter: e.fromArchive ? ("archived" as const) : ("active" as const) } : {}) } : {}),
        // Its day has come: only whoever had it open wonders where it is, and that stays until they have read it.
        ...(e.fromArchive && open ? { archiveNotice: { kind: "gone" as const } } : forgetNotice(cur.archiveNotice, id)),
        drafts: without(cur.drafts, chats),
        modelChoices: without(cur.modelChoices, chats),
        sentDrafts: without(cur.sentDrafts, chats),
        attachments: without(cur.attachments, chats),
        delegationRevision: without(cur.delegationRevision, chats),
        diffStats: without(cur.diffStats, [id]),
        prs: without(cur.prs, [id]),
      });
      forgetPublish(chats);
      forgetCaches({ workspaceId: id, sessionIds: [...chats], images });
      if (images.length) void api.discardAttachments(images).catch(() => {});
      if (e.elsewhere && !e.fromArchive) toast("This task was deleted from Suneiro Cloud.", "info");
      continue;
    }
    if (e.type === "accounts" || e.type === "sessionAccount" || e.type === "chrome" || e.type === "cloudMachine") continue; // handled above
    let list = bySession.get(e.sessionId);
    if (!list) bySession.set(e.sessionId, (list = []));
    list.push(e);
  }

  const queues: string[] = [];
  for (const [sessionId, list] of bySession) {
    let v = { ...(views[sessionId] ?? newView(true)) };
    const before = views[sessionId];
    for (const e of list) {
      switch (e.type) {
        case "cloudConnection":
          // A chat never becomes another task's, whether or not the event names it. Who pays stays, too, until the task says otherwise.
          v.cloudConnection = { ...v.cloudConnection, connected: e.connected, error: e.error, ...(e.taskId ? { taskId: e.taskId } : {}), ...(e.planPays === undefined ? {} : { planPays: e.planPays }) };
          break;
        case "cloudDraftRepositories":
          v.draftRepositories = e.repositories;
          break;
        case "cloudRepositoryAccess":
          v.lostRepositories = e.lost;
          break;
        case "cloudTask": {
          const { taskId, repositoryId, additional, publish, executionExpiresAt, ended, machineSize } = e;
          const cloudTask = { taskId, repositoryId, ...(additional ? { additional } : {}), publish, executionExpiresAt, ended, ...(machineSize ? { machineSize } : {}) };
          // It comes with every read of the task: the same one renders nothing again.
          if (JSON.stringify(v.cloudTask) !== JSON.stringify(cloudTask)) v.cloudTask = cloudTask;
          break;
        }
        case "sessionState":
          v.state = e.state as SessionView["state"];
          v.error = e.error;
          v.phase = e.phase ?? null;
          if (e.ended !== undefined) v.ended = e.ended;
          // Only the task's own copy tells of a pause, and every one says whether the task has ended.
          if (e.ended !== undefined) {
            if ((v.pause ?? null) !== (e.pause ?? null)) Object.assign(v, { pause: e.pause ?? null, pauseProblem: null });
            if (v.pauseReason !== e.pauseReason) v.pauseReason = e.pauseReason;
            if (v.keptUntil !== e.keptUntil) v.keptUntil = e.keptUntil;
          }
          if (e.error) usePlanStore.getState().noteError(e.error);
          break;
        case "turnEnd":
          // The core says it of this end only: the task never started, and takes no message.
          if (!IS_WEB && neverStarted(e)) v.ended = true;
          break;
        case "cloudQueue":
          v = cloudQueue.took(v, sessionId, e);
          queues.push(sessionId);
          break;
        case "userMessage":
          // The one that waited is in the chat now, in the same update.
          if (e.queuedId && v.cloudQueue) {
            v.cloudQueue = cloudQueue.leaves(v.cloudQueue, e.queuedId);
            queues.push(sessionId);
          } else if (e.queuedId && v.cloudHeld) v.cloudHeld = cloudQueue.leaves(v.cloudHeld, e.queuedId);
          // One sent now is there.
          settled(sessionId, (m) => m.text === e.text);
          break;
        case "sessionCapabilities":
          v.capabilities = e.capabilities;
          break;
        case "sessionConfig":
          v.config = e.configOptions;
          break;
        case "sessionMode":
          v.plan = e.plan;
          break;
        case "sessionTitle":
          sessions = Object.fromEntries(
            Object.entries(sessions).map(([ws, l]) => [ws, l.map((x) => (x.id === sessionId ? { ...x, title: e.title } : x))]),
          );
          break;
        case "permissionRequest":
          // Every read of a Cloud task names its open questions again, also one whose answer is on its way.
          v.permissions = [...v.permissions.filter((p) => p.requestId !== e.requestId), { ...v.permissions.find((p) => p.requestId === e.requestId), requestId: e.requestId, toolCall: e.toolCall, options: e.options, ...(IS_WEB ? askedAt(e, v.permissions.find((p) => p.requestId === e.requestId)) : {}) }];
          break;
        case "permissionResolved":
          v.permissions = v.permissions.filter((p) => p.requestId !== e.requestId);
          break;
        case "question":
          v.questions = [
            ...v.questions.filter((q) => q.requestId !== e.requestId),
            { requestId: e.requestId, message: e.message, schema: e.schema, toolCallId: e.toolCallId, autoResolveMs: e.autoResolveMs, receivedAt: Date.now(), ...(IS_WEB ? askedAt(e, v.questions.find((q) => q.requestId === e.requestId)) : {}) },
          ];
          break;
        case "questionResolved":
          v.questions = v.questions.filter((q) => q.requestId !== e.requestId);
          break;
        case "sessionUpdate":
          if (e.update.sessionUpdate === "available_commands_update") {
            v.commands = e.update.availableCommands ?? [];
          } else if (e.update.sessionUpdate === "current_mode_update") {
            v.config = v.config.map((c) => (c.id === "mode" || c.category === "mode" ? { ...c, currentValue: e.update.currentModeId } : c));
          }
          break;
      }
    }
    // Transcript events, including the ones handled above that also render.
    v.transcript = applyEvents(v.transcript, list, agentOf(sessions, sessionId));
    const finished = list.find((e) => e.type === "turnEnd");
    if (finished) v.turnEnds++;
    if (list.some((e) => e.type === "changesStored")) v.changesStored++;
    // What waited for a turn that was stopped, or that failed, isn't sent by itself any more. A message sent now without live steering
    // ends the turn, too, but that is no Stop.
    const bad = list.find((e) => (e.type === "turnEnd" && e.stopReason !== "end_turn" && !e.forMessage) || (e.type === "sessionState" && e.state === "error"));
    if (bad && sessionId !== ROOT_ID) v.queued = allHeld(v.queued, bad.type === "turnEnd" && bad.stopReason === "cancelled" ? "stopped" : "failed");
    if (v.pause) v.queued = allHeld(v.queued, "stopped");
    // The last end counts, and not if a message sent now is on its way or in the chat already: the others wait for its turn.
    const local = !isLive(sessionId);
    const end = local ? list.filter((e) => e.type === "turnEnd").pop() : finished;
    const taken = local && (replacing.has(sessionId) || !!end?.forMessage || list.slice(list.indexOf(end!) + 1).some((e) => e.type === "userMessage"));
    if (v.cloudQueue && v.cloudConnection?.connected && before?.cloudConnection?.connected === false) setTimeout(() => cloudQueue.reconnected(sessionId), 0);
    if (arrived(v)) v.outgoing = null;
    // Whatever its event looked like: an answer or an end means that it was there.
    if (!IS_WEB && v.outgoing?.state === "accepted" && list.some((e) => e.type === "sessionUpdate" || e.type === "turnEnd" || (e.type === "sessionState" && e.state === "error"))) v.outgoing = null;
    // The plan can end with the turn, or be why the task did.
    if (IS_WEB && v.loaded && (finished || (v.ended && !views[sessionId]?.ended)) && isCloudSession(sessionId)) planReadSoon();
    const asks = list.find((e) => e.type === "question" || e.type === "permissionRequest");
    // Web: a history that is being read is no news, for example after a reload in the background.
    if ((finished || asks) && !isVisible(sessionId) && !(IS_WEB && !v.loaded && historyLoads.has(sessionId))) {
      if (finished) v.unread = true;
      attention.push({ sessionId, kind: finished && neverStarted(finished) ? "unstarted" : finished?.type === "turnEnd" && finished.unanswered?.length ? "unanswered" : asks ? "input" : "done", notificationId: finished?.type === "turnEnd" ? `turn:${sessionId}:${finished.ts}` : "" });
    }
    // Send the next queued follow-up once a turn ends normally.
    if (end && end.type === "turnEnd" && end.stopReason === "end_turn" && !taken && v.queued.some((q) => !q.held) && !v.queueHeld && !v.queueEditing && !v.cloudQueue && !publishing(sessionId) && !unsettled(v) && v.cloudConnection?.connected !== false && !recoveryPausesQueue(v)) {
      if (isLive(sessionId)) {
        setTimeout(() => void actions.sendCloudQueued(sessionId), 0);
      } else {
        const next = v.queued.find((q) => !q.held)!;
        v.queued = v.queued.filter((q) => q !== next);
        setTimeout(() => void actions.send(sessionId, next.text, next.images), 0);
      }
    }
    views[sessionId] = v;
    viewsChanged = true;
  }
  // Verification-only batches must not invalidate chat/transcript subscriptions.
  if (viewsChanged || bySession.size || scriptLog !== s.scriptLog || changesTick !== s.changesTick || sessions !== s.sessions || selectedSession !== s.selectedSession) {
    set({ ...(viewsChanged ? { views } : {}), scriptLog, changesTick, sessions, selectedSession });
  }
  for (const [id, list] of bySession) for (const e of list) if (e.type === "turnEnd" && continuing.has(id)) takeBack(id, e);
  for (const id of new Set(queues)) cloudQueue.changed(id);
  if (changesTick !== s.changesTick) {
    for (const id of Object.keys(changesTick)) if (changesTick[id] !== s.changesTick[id]) scheduleDiffStats(id);
  }
  for (const a of attention) notifyAttention(a);
  // The task was read after its turn: now it is known whether that ended with a question.
  for (const [id, list] of bySession) if (ending.has(id) && list.some((e) => e.type === "cloudTask")) ending.get(id)!();
}

/** What the cloud offers, with the names of its models. */
/** The repositories that the next task gets besides this first one. */
const alsoFor = (repoId: string) => get().newTaskAlso.filter((id) => id !== repoId);
const offering = (catalogs: Record<string, Catalog>) => ({ cloudCatalogs: catalogs, cloudModelNames: learnNames(get().cloudModelNames, catalogs) });

/** Cloud: a pull request is being made, and its steps are about the files as they are. The chat sends nothing until that has ended. */
function staysHere(sessionId: string): boolean {
  const run = waitsFor(publishChat(sessionId));
  if (run) toast(MESSAGE_WAITS[run.update ? "update" : "create"], "info");
  return !!run;
}

/** Texts one under the other, without the empty ones. */
export const joined = (...texts: (string | undefined)[]) => texts.filter((t) => t?.trim()).join("\n\n");

/** Web: Root was switched off, as this call found out. Its entry is gone, and there is nothing to say. */
const unlessRootGone = <T,>(sessionId: string, call: Promise<T>) =>
  call.catch((e): undefined => {
    if (!IS_WEB || sessionId !== ROOT_ID || get().sessions[ROOT_ID]) throw e;
  });

/** Web: what the page shows of Root's memory may be out of date. */
function memoryChanged(deleted = false) {
  const { revision, deletions } = get().rootMemory;
  set({ rootMemory: { revision: revision + 1, deletions: deletions + (deleted ? 1 : 0) } });
}

/** Web: what is kept outside the store for the Root chat that was there. */
function forgetRoot() {
  historyLive.delete(ROOT_ID);
  cloudHighwater.delete(ROOT_ID);
  cloudConnections.delete(ROOT_ID);
  clearTimeout(historyRetries.get(ROOT_ID)?.timer);
  historyRetries.delete(ROOT_ID);
}

/** Web: Root's model is gone. The message that was refused for it, and what waits behind, go back to the text box; nothing goes out by itself after the choice. */
function rootToComposer() {
  const view = get().views[ROOT_ID];
  if (!view) return;
  // One that the cloud may have keeps its key, and its place.
  const back = view.queued.filter((q) => !q.operation);
  if (back.length) {
    set({ views: { ...get().views, [ROOT_ID]: { ...view, queued: view.queued.filter((q) => q.operation) } }, drafts: { ...get().drafts, [ROOT_ID]: joined(...back.map((q) => q.text), get().drafts[ROOT_ID]) } });
    const sent = back.find((q) => q.sent)?.sent;
    if (sent && !get().sentDrafts[ROOT_ID]) markSent(ROOT_ID, { ...sent, state: "draft" });
  }
  if (view.outgoing?.state === "refused") actions.editFailed(ROOT_ID);
}

/** Web: a read that nobody asked for. */
const readPlanAgain = () => void (planKnown(usePlanStore.getState()) && actions.readPlan());
let planReading: ReturnType<typeof setTimeout> | undefined;
/** Web: one read for all that ends at the same time. */
function planReadSoon() {
  planReading ??= setTimeout(() => {
    planReading = undefined;
    if (get().cloudAccount?.connected) readPlanAgain();
  }, 0);
}

/** `record` without `keys`. */
function without<T>(record: Record<string, T>, keys: Iterable<string>): Record<string, T> {
  const next = { ...record };
  for (const key of keys) delete next[key];
  return next;
}

const statsTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** Refresh a workspace's diff stats soon (coalescing bursts of changes). */
function scheduleDiffStats(workspaceId: string, delay = 1500) {
  clearTimeout(statsTimers.get(workspaceId));
  statsTimers.set(
    workspaceId,
    setTimeout(() => {
      statsTimers.delete(workspaceId);
      void actions.refreshDiffStats(workspaceId);
    }, delay),
  );
}

type Attention = { sessionId: string; kind: "done" | "input" | "unanswered" | "unstarted"; notificationId: string };
/** The turn ended because its task never started. */
const neverStarted = (e: CoreEvent) => e.type === "turnEnd" && e.failure?.code === NEVER_STARTED;

/** Cloud turns that ended just now: their notice waits for the task's own word, or for a few seconds. */
const ending = new Map<string, () => void>();
export const endingMs = { most: 5_000 };
function whenRead(sessionId: string, tell: () => void) {
  ending.get(sessionId)?.();
  const once = () => {
    clearTimeout(timer);
    ending.delete(sessionId);
    tell();
  };
  const timer = setTimeout(once, endingMs.most);
  ending.set(sessionId, once);
}

/** Bold the workspace in the sidebar and post a macOS notification. */
function notifyAttention(a: Attention) {
  const s = get();
  if (a.sessionId === ROOT_ID) {
    if (a.kind === "done") void notifyOnce(a.notificationId, "Root", "Has an update for you");
    return;
  }
  const ws = s.workspaces.find((w) => (s.sessions[w.id] ?? []).some((x) => x.id === a.sessionId));
  if (!ws) return;
  if (a.kind === "done" && isCloudWorkspace(ws)) whenRead(a.sessionId, () => tellEnd(a, ws.id));
  else tellEnd(a, ws.id);
}

function tellEnd(a: Attention, workspaceId: string) {
  const s = get();
  const ws = s.workspaces.find((w) => w.id === workspaceId);
  if (!ws) return;
  // Nobody waits for a run: it says something only in Root's chat.
  if (a.kind !== "input" && isScheduled(s, ws)) return;
  if (!ws.unread) void actions.markUnread(ws.id, true);
  if (document.hasFocus() && s.selectedWorkspace === ws.id) return;
  const title = ws.title || (s.sessions[ws.id] ?? []).find((x) => x.title)?.title || ws.name;
  // The same words as for a question in the middle of a turn, once per turn.
  if (a.kind === "done" && ws.asks) void notifyOnce(`asks:${ws.asks}`, "The agent needs your answer", title);
  else if (a.kind !== "input") void notifyOnce(a.notificationId, title, { done: "Finished", unanswered: "A question got no answer", unstarted: "The task did not start" }[a.kind]);
}

function isVisible(sessionId: string) {
  const s = get();
  if (sessionId === ROOT_ID || s.page === "root") return sessionId === ROOT_ID && s.page === "root" && document.hasFocus();
  const ws = s.selectedWorkspace;
  return !!ws && s.selectedSession[ws] === sessionId && document.hasFocus();
}

/** Web: how many chats the user asked for that had to be looked up first. */
let asks = 0;
/** Whether the user still waits for the chat asked for now: they opened nothing else, and asked for no other one. */
function asksFor() {
  const mine = ++asks;
  const { page, selectedWorkspace, wantedTask } = get();
  return () => mine === asks && page === get().page && selectedWorkspace === get().selectedWorkspace && wantedTask === get().wantedTask;
}

export const actions = {
  setDraft(sessionId: string, text: string, undo = false) {
    set({ drafts: { ...get().drafts, [sessionId]: text } });
    markSent(sessionId, afterEdit(get().sentDrafts[sessionId], text, undo));
  },

  /** A message of this chat, already sent, back in the composer. */
  recallSent(sessionId: string, message: { text: string; seq?: number }) {
    set({ drafts: { ...get().drafts, [sessionId]: message.text } });
    markSent(sessionId, IS_WEB && message.text.trim() ? { ...sentRef(sessionId, message.seq), text: message.text, state: "draft" } : undefined);
  },

  /** The composer's text goes out. `send` puts it back if it is refused. */
  takeDraft(sessionId: string) {
    const sent = get().sentDrafts[sessionId];
    set({ drafts: { ...get().drafts, [sessionId]: "" } });
    setChoice(sessionId, undefined);
    if (sent?.state !== "reading") markSent(sessionId, sent?.state === "draft" || sent?.state === "unconfirmed" ? { ...sent, state: "sending" } : undefined);
  },

  /**
   * Web, back from GitHub or a hosted page: reads the sent message that was in a composer again, for which only its place was kept.
   * One whose send had no clear answer (`held`: the composer's text) comes back only if the cloud isn't known to have it.
   */
  async bringBackSent(key: string, { taskId, seq, edited, pending, message }: StoredSentDraft, held = "") {
    if (message) void bringBackMessage(key, message);
    if ((message && !seq && !pending) || get().sentDrafts[key]) return;
    const reading: SentDraft = { taskId, seq, text: null, state: "reading", editsLost: edited, ...(pending ? { pending: { ...pending }, held } : {}) };
    markSent(key, reading);
    const own = inComposer(reading) === "unconfirmed";
    const text = own ? held : await api.cloudSentMessage(taskId, seq).catch(() => undefined);
    if (pending) {
      // With its text, so that the same message goes out under the same key.
      if (pending.unchanged && text) reading.pending!.text = text.trim();
      const sent = await api.cloudMessageSent(key, pending.operation, reading.pending!.text, pending.at).catch(() => null);
      // `onSent` below took it out.
      if (sent === true) return;
      reading.pending!.missing = sent === false;
    }
    // The new task may have got its chat meanwhile. Gone with a deleted chat or the account.
    const now = Object.keys(get().sentDrafts).find((k) => get().sentDrafts[k] === reading);
    if (!now) return;
    const composer = [text ?? "", own ? "" : held, get().drafts[now] ?? ""].filter((t) => t.trim()).join("\n\n");
    if (now === NEW_TASK) set({ newTaskDraft: text || null });
    else if (composer) set({ drafts: { ...get().drafts, [now]: composer } });
    if (!text?.trim()) return markSent(now, { ...reading, held: undefined, state: text === undefined ? "unavailable" : "gone" });
    markSent(now, { ...reading, held: undefined, text: own ? (pending!.text ?? text) : text, state: inComposer(reading) });
  },

  /** Web, signing out: nothing the user wrote and didn't send stays, and a send that fails after this puts nothing back. */
  eraseUnsent() {
    erased++;
    cloudQueue.forgetAll();
    continuing.clear();
    const views = Object.fromEntries(Object.entries(get().views).map(([id, v]) => [id, v.queued.length || v.outgoing || v.cloudQueue || v.cloudHeld ? { ...v, queued: [], outgoing: null, cloudQueue: null, cloudHeld: null } : v]));
    set({ views, modelChoices: {}, drafts: {}, sentDrafts: {}, attachments: {}, newTaskDraft: null, newTaskFrom: null, newTaskQueued: null, newTaskRepo: null, newTaskAlso: [] });
  },

  /** The start of a new task was left without one. */
  closeNewTask() {
    set({ newTaskRepo: null, newTaskDraft: null, newTaskFrom: null, newTaskQueued: null, newTaskAlso: [] });
    markSent(NEW_TASK, undefined);
  },

  appendDraft(sessionId: string, text: string) {
    const cur = get().drafts[sessionId]?.trimEnd();
    actions.setDraft(sessionId, cur ? `${cur}\n\n${text}` : text);
  },

  async previewCloudRecovery(sessionId: string) {
    try {
      const state = get();
      if (!state.cloudFeatures.recovery || !state.cloudScopes.includes("tasks:read")) throw new Error("Resource recovery is not advertised.");
      const identity = cloudRecoveryIdentity(sessionId);
      const snapshot = parseRecoveryPreview(await api.cloudRecoveryPreview(identity.workspaceId), identity);
      if (!recoveryIdentityMatches(identity, cloudRecoveryIdentity(sessionId))) throw new Error("Cloud identity changed.");
      return snapshot;
    } catch { toast("Resource recovery preview is unavailable. No recovery was requested."); return undefined; }
  },

  async requestCloudRecovery(sessionId: string, confirmation: RecoveryConfirmation) {
    let requested = false;
    try {
      const state = get();
      if (!state.cloudFeatures.recovery || !state.cloudScopes.includes("tasks:write")) throw new Error("Resource recovery is not authorized.");
      if (state.views[sessionId] && recoveryBlocksSend(state.views[sessionId])) throw new Error("An existing recovery is pending or uncertain; check status only.");
      if (!recoveryIdentityMatches(confirmation.identity, cloudRecoveryIdentity(sessionId))) throw new Error("Cloud identity changed; preview again.");
      const previous = state.views[sessionId]?.cloudRecovery;
      if (previous && !recoveryResourcesMatch(previous, confirmation.resources)) throw new Error("Task identity changed; preview again.");
      holdCloudRecovery(sessionId, "requesting");
      requested = true;
      const response = parseRecoveryMetadata(await api.cloudRequestRecovery(confirmation.identity.workspaceId, confirmation.nativeRequest));
      if (!recoveryIdentityMatches(confirmation.identity, cloudRecoveryIdentity(sessionId)) || !recoveryResourcesMatch(response, confirmation.resources)) throw new Error("Recovery identity changed.");
      return installCloudRecovery(sessionId, response, true);
    } catch {
      if (requested) holdCloudRecovery(sessionId, "unconfirmed");
      toast(requested ? "Resource recovery was not confirmed. Check recovery status; no request was replayed." : "Resource recovery was not requested. Refresh the preview and confirm again.");
      return undefined;
    }
  },

  async checkCloudRecovery(sessionId: string) {
    try {
      const identity = cloudRecoveryIdentity(sessionId);
      const response = await api.cloudRecoveryStatus(identity.workspaceId);
      if (!recoveryIdentityMatches(identity, cloudRecoveryIdentity(sessionId))) throw new Error("Cloud identity changed.");
      return installCloudRecovery(sessionId, response, true);
    } catch { holdCloudRecovery(sessionId, "unconfirmed"); toast("Resource recovery status could not be confirmed. No recovery or message was replayed."); return undefined; }
  },

  async configureCloudSession(sessionId: string, agentId: string, model: string | null, effort: string | null = null) {
    // One at a time: of two on their way nobody could say which one counts.
    if (get().modelChoices[sessionId]?.state === "saving") return undefined;
    const choice: ModelChoice = { id: ++choices, family: agentId, model, state: "saving" };
    setChoice(sessionId, choice);
    // Not after a sign-out, or in a chat that was deleted.
    const counts = () => get().modelChoices[sessionId]?.id === choice.id;
    const session = await guard(
      api.configureCloudSession(sessionId, agentId, model, effort).catch((e) => {
        if (!counts()) return undefined;
        if (isModelRefusal(e)) void actions.loadCloudCatalogs();
        throw e;
      }),
    );
    if (!counts()) return undefined;
    if (session) handleEvents([{ type: "sessionChanged", session }]);
    const { held } = get().modelChoices[sessionId];
    setChoice(sessionId, held && !(session && held.operation) ? { ...choice, state: session ? "stored" : "failed", held: session && held } : undefined);
    if (session && held?.operation && !get().views[sessionId]?.pause) void actions.sendAgain(sessionId);
    return session;
  },

  /**
   * The user sends while a choice of the model is being stored: true, and the message stays where it is until the model is stored. It then
   * goes out once, unless the user changed it, left the chat or signed out. `operation`: a refused message in the chat.
   */
  holdForModel(sessionId: string, operation?: string): boolean {
    const { modelChoices, drafts, attachments } = get();
    const choice = modelChoices[sessionId];
    if (choice?.state !== "saving") return false;
    if (!choice.held) setChoice(sessionId, { ...choice, held: operation ? { operation } : { text: drafts[sessionId], images: attachments[sessionId] } });
    return true;
  },

  /** The composer's message no longer waits; the choice itself goes on. */
  dropHeld(sessionId: string) {
    const choice = get().modelChoices[sessionId];
    if (heldInComposer(get(), sessionId)) setChoice(sessionId, choice.state === "saving" ? { ...choice, held: undefined } : undefined);
  },

  async reconnectCloud(sessionId: string) {
    const existing = cloudConnections.get(sessionId);
    if (existing) return existing;
    const connection = guard(api.connectSession(sessionId).catch((e) => {
      // The chat says so itself and tries again; it reconnects once its history is there.
      if (IS_WEB && isTemporary(e) && get().views[sessionId]?.loaded === false) return void historyFailed(sessionId, e);
      throw e;
    })).then(() => {});
    cloudConnections.set(sessionId, connection);
    try { await connection; } finally { cloudConnections.delete(sessionId); }
  },

  /** Reads at once, in place of a waiting automatic read. After a failure it reads again by itself, with a growing pause. */
  async loadCloudCatalogs(fresh = false) {
    const generation = ++cloudCatalogGeneration;
    clearTimeout(cloudRetry);
    const account = get().cloudAccount;
    if (!account?.connected) return;
    const epoch = usePlanStore.getState().epoch;
    const asOf = machinesAsOf();
    let error: unknown;
    const capabilities = await guard(api.cloudCapabilities(fresh).catch((e) => { error = e; throw e; }));
    const current = get().cloudAccount;
    if (generation !== cloudCatalogGeneration || !current?.connected || current.endpoint !== account.endpoint || current.subject !== account.subject) return;
    if (capabilities) {
      cloudFailures = 0;
      takeMachines(capabilities, asOf);
      set({ cloudTasksClosed: IS_WEB && tasksClosed(capabilities), ...offering(cloudCatalogs(capabilities)), cloudFeatures: cloudFeatures(capabilities), cloudRetention: chatRetention(capabilities), archiveDays: archiveDays(capabilities), cloudScopes: cloudScopes(capabilities), cloudRepositoryPolicy: repositoryPolicy(capabilities), cloudRepositories: cloudRepositories(capabilities), cloudMaxRepositories: maxRepositories(cloudFeatures(capabilities), (capabilities as { limits?: { maxTaskRepositories?: unknown } }).limits) });
      // The plan is shown in the sidebar and picks the default task location, so read it with the rest.
      usePlanStore.getState().setFromCapabilities(capabilities, epoch);
      // On the web the repository list is the cloud's: newly connected private repositories appear here.
      if (IS_WEB) {
        const repos = await api.listRepos().catch(() => null);
        if (repos && generation === cloudCatalogGeneration) set({ repos: keepOrder(get().repos, repos) });
        void actions.loadCloudRoot();
      }
    } else if (error && !String(error).includes("HTTP 401)")) {
      // A refused session (401) is read again only when the user acts or signs in.
      cloudRetry = setTimeout(() => void actions.loadCloudCatalogs(), cloudPause(cloudFailures++));
    }
  },

  /** Web: asks Suneiro Cloud again for the plan and whether billing is available; false when it could not answer. */
  async readPlan(): Promise<boolean> {
    const epoch = usePlanStore.getState().startLoading();
    const asOf = machinesAsOf();
    try {
      const capabilities = await api.cloudCapabilities(true);
      if (epoch !== usePlanStore.getState().epoch) return false;
      usePlanStore.getState().setFromCapabilities(capabilities, epoch);
      takeMachines(capabilities, asOf);
      set({ cloudFeatures: cloudFeatures(capabilities), cloudRetention: chatRetention(capabilities), archiveDays: archiveDays(capabilities) });
      // It may have come with a plan that was just bought.
      void actions.loadCloudRoot();
      return true;
    } catch (e) {
      usePlanStore.getState().loadFailed(e, epoch);
      return false;
    }
  },

  /** Web: Suneiro Cloud refused a message for want of a plan; read which state the plan is in now. */
  async explainPlanRefusal() {
    await actions.readPlan();
    const { current, required } = usePlanStore.getState();
    if (current && current.status !== "unknown" && current.entitled) toast("Your plan is active now. Send your message again.", "info");
    // The refusal stands when the plan is not reported or can't be checked.
    else if (!required) usePlanStore.setState({ required: true });
  },

  /** Web: "Always allow" for Root's messages to tasks, on or off. The switch shows what the cloud answered, never a guess. */
  async setRootAlwaysAllow(on: boolean) {
    const { epoch } = usePlanStore.getState();
    try {
      await api.setRootAlwaysAllow(on);
    } catch (e) {
      if (usePlanStore.getState().epoch !== epoch) return;
      usePlanStore.getState().noteError(e, epoch);
      if ((e as { code?: unknown })?.code === "root_setting_unconfirmed") {
        toast("Suneiro Cloud didn’t confirm the change. Refresh the page to check Always allow before sending another message.");
      } else toast(`The setting wasn't changed. ${errorText(e)}`);
    }
  },

  /** Web: the user's choice of Root's model. If the cloud doesn't take it, the old one is back, with the reason. */
  async chooseRootModel(id: string) {
    const known = get().rootModels;
    if (!known || known.choosing || (id === known.model.id && known.offered)) return;
    const { epoch } = usePlanStore.getState();
    set({ rootModels: { ...known, choosing: id } });
    const error = await api.setRootModel(id).then(() => null, (e: unknown) => e ?? new Error());
    // Another account's by now, or none.
    if (usePlanStore.getState().epoch !== epoch || !get().rootModels) return;
    const { choosing: _, ...now } = get().rootModels!;
    set({ rootModels: now });
    if (error) {
      usePlanStore.getState().noteError(error, epoch);
      const why = errorText(error);
      // Without any answer nobody knows, and the reason says so.
      toast((error as { code?: unknown }).code === "root_model_unconfirmed" ? why : `The model wasn't changed. ${why}`);
    }
  },

  /** Web: Root lives in Suneiro Cloud and exists only where the deployment has it. */
  async loadCloudRoot() {
    if (get().sessions[ROOT_ID]) return;
    const subject = get().cloudAccount?.subject;
    const root = await api.rootChat().catch(() => null);
    if (!root || get().sessions[ROOT_ID] || get().cloudAccount?.subject !== subject) return;
    set({ sessions: { ...get().sessions, [ROOT_ID]: [root.session] }, views: { ...get().views, [ROOT_ID]: newView(false) } });
    await actions.reconnectCloud(ROOT_ID);
  },

  async refreshCloudAccount() {
    const account = await guard(api.cloudAccount());
    const generation = cloudCatalogGeneration;
    if (account) handleEvents([{ type: "cloudAccount", account }]);
    if (generation === cloudCatalogGeneration) void actions.loadCloudCatalogs();
    return account;
  },

  /**
   * Web: false when nothing could be read (`startProblem` says why), or the user signed out meanwhile.
   * `opening`: what is open first, instead of the first workspace (web, the address).
   */
  async init(opening?: (lists: Pick<State, "workspaces" | "sessions" | "views">) => Partial<State> | undefined): Promise<boolean> {
    const then = erased;
    await api.subscribe(handleEvents);
    const started = await Promise.all([
      api.listAgents(),
      api.listRepos(),
      api.listWorkspaces(),
      api.getSettings(),
      api.cachedPrs().catch(() => ({})),
      api.modelCatalogs().catch(() => ({})),
      // On the web Root comes with the cloud account (loadCloudRoot).
      IS_WEB ? null : api.rootChat().catch(() => null),
    ]).catch(async (e): Promise<null> => {
      if (!IS_WEB) throw e;
      if (erased === then) await startFailed(e);
      return null;
    });
    if (!started || erased !== then) return false;
    const [agents, repos, workspaces, settings, prs, catalogs, root] = started;
    applyTheme(settings.theme);
    if (!IS_WEB) {
      // The model list is read with the first signed-in account.
      void loadChrome().catch(() => {});
      void Promise.all([actions.detectAgents(), loadAccounts().catch(() => {})]).then(() => actions.ensureCatalogs());
      void actions.loadRecents();
      void actions.loadConductor();
      void actions.loadUsage();
    }
    void loadInbox().catch((e) => toast(String(e)));
    void api.updateStatus().then((update) => set({ update })).catch(() => {});
    const lists = await Promise.all(workspaces.map((w) => api.listSessions(w.id)));
    const sessions: Record<string, Session[]> = {};
    const selectedSession: Record<string, string> = {};
    workspaces.forEach((w, i) => {
      sessions[w.id] = lists[i];
      if (lists[i].length) selectedSession[w.id] = lists[i][lists[i].length - 1].id;
    });
    const views: Record<string, SessionView> = {};
    for (const l of lists) for (const x of l) views[x.id] = newView(false);
    // Cloud chats have none, and on the web there is nothing else.
    if (!IS_WEB) workspaces.forEach((w, i) => scheduleDiffStats(w.id, 500 + i * 150));
    if (root) {
      sessions[ROOT_ID] = [root.session];
      views[ROOT_ID] = newView(false);
    }
    set({ ready: true, startProblem: null, rootHeld: root?.held ?? 0, prs: prs ?? {}, catalogs: catalogs ?? {}, settings, agents, repos, workspaces, sessions, selectedSession, views, selectedWorkspace: workspaces[0]?.id ?? null, ...opening?.({ workspaces, sessions, views }) });
    handleEvents(startupEvents.splice(0));
    void actions.refreshCloudAccount().then((account) => { if (account?.connected) void guard(api.cloudRefresh()); });
    return true;
  },

  openRoot() {
    if (!get().sessions[ROOT_ID]) { toast("Root could not be opened. Restart Suneiro and try again."); return; }
    set({ page: "root" });
    actions.selectSession(ROOT_ID, ROOT_ID);
  },

  /** Web: the page of what Root remembers. */
  openRootMemory() {
    if (get().sessions[ROOT_ID]) set({ page: "rootMemory" });
  },

  /** Web: the page reads it again if it is open. Nobody asked for it. */
  readRootMemoryAgain() {
    if (get().page === "rootMemory") memoryChanged();
  },

  /** Web: Undo in the chat. Its row says when the entry is gone; true then. */
  async undoRootMemory(id: string): Promise<boolean> {
    const { epoch } = usePlanStore.getState();
    try {
      await unlessRootGone(ROOT_ID, api.removeRootMemory(id));
      return true;
    } catch (e) {
      // Not to the next account.
      if (usePlanStore.getState().epoch === epoch) toast(memoryProblem(e));
      return false;
    }
  },

  /** Open one chat of a workspace (from Root's links). */
  async openChat(workspaceId: string, sessionId: string) {
    if (IS_WEB) {
      const wanted = asksFor();
      const found = await guard(api.findTask(workspaceId));
      if (found === undefined || !wanted()) return;
      if (found) ({ workspaceId, sessionId } = found);
    }
    const known = get().workspaces.some((w) => w.id === workspaceId);
    if (!known && !(await actions.openArchived(workspaceId))) {
      toast(IS_WEB ? "This task was deleted." : "This task is archived. Restore it from Archive to open it.", "info");
      return;
    }
    actions.selectWorkspace(workspaceId);
    if (get().sessions[workspaceId]?.some((x) => x.id === sessionId)) actions.selectSession(workspaceId, sessionId);
  },

  async refreshDiffStats(workspaceId: string) {
    const ws = get().workspaces.find((w) => w.id === workspaceId);
    if (!ws || isCloudWorkspace(ws) || ws.status === "creating" || ws.status === "failed") return;
    const files = await api.changedFiles(workspaceId).catch(() => null);
    if (files) actions.setDiffStats(workspaceId, files);
  },

  setDiffStats(workspaceId: string, files: ChangedFile[]) {
    const next = files.reduce((t, f) => ({ files: t.files + 1, add: t.add + (f.additions ?? 0), del: t.del + (f.deletions ?? 0) }), { files: 0, add: 0, del: 0 });
    const cur = get().diffStats[workspaceId];
    if (cur && cur.files === next.files && cur.add === next.add && cur.del === next.del) return;
    set({ diffStats: { ...get().diffStats, [workspaceId]: next } });
  },

  async loadUsage() {
    const usage = await api.usage(0).catch(() => null);
    if (usage) set({ usage });
  },

  openNewFrom(repoId: string | null) {
    set({ newFromRepo: repoId });
    // Closed without a new task: the message stays where it was.
    if (!repoId && (get().newTaskDraft !== null || get().newTaskAlso.length)) actions.closeNewTask();
  },

  openInsights() {
    set({ page: "insights" });
  },

  /** GitHub refuses to tell about this workspace's pull request: it goes, with its buttons, without waiting for the next poll. */
  forgetPr(workspaceId: string) {
    set({ prs: without(get().prs, [workspaceId]) });
  },

  async loadRecents() {
    const recents = await api.recentProjects().catch(() => null);
    if (recents) set({ recents });
  },

  /** Look for Conductor worktrees (read-only; quiet when there are none). */
  async loadConductor() {
    const conductor = await api.conductorScan().catch(() => null);
    if (conductor) set({ conductor });
    return conductor;
  },

  openConductorImport(open = true) {
    set({ conductorImport: open });
    if (open) void actions.loadConductor();
  },

  /** Import Conductor worktrees as workspaces, then load them with their chats. */
  async importConductor(keys: string[], history: boolean) {
    const report = await guard(api.conductorImport(keys, history));
    if (!report) return null;
    const [repos, workspaces] = await Promise.all([api.listRepos(), api.listWorkspaces()]);
    const ids = report.imported.map((w) => w.id);
    const lists = await Promise.all(ids.map((id) => api.listSessions(id).catch(() => [] as Session[])));
    const s = get();
    const sessions = { ...s.sessions };
    const selectedSession = { ...s.selectedSession };
    const views = { ...s.views };
    ids.forEach((id, i) => {
      sessions[id] = lists[i];
      if (lists[i].length) selectedSession[id] = lists[i][lists[i].length - 1].id;
      // History is on disk: load it when the chat is opened.
      for (const x of lists[i]) views[x.id] = newView(false);
    });
    set({ repos, workspaces, sessions, selectedSession, views });
    ids.forEach((id, i) => scheduleDiffStats(id, 300 + i * 150));
    void actions.loadConductor();
    const n = report.imported.length;
    if (n) toast(`Imported ${n} workspace${n === 1 ? "" : "s"} from Conductor`, "info");
    return report;
  },

  async cloneRepo(spec: string) {
    const repo = await guard(api.cloneRepo(spec));
    if (repo) await actions.repoAdded(repo);
    return !!repo;
  },

  async addRepo(path: string) {
    const repo = await guard(api.addRepo(path));
    if (repo) await actions.repoAdded(repo);
  },

  async repoAdded(repo: Repo) {
    set({ recents: get().recents.filter((r) => r.path !== repo.path) });
    if (!get().repos.some((r) => r.id === repo.id)) set({ repos: [...get().repos, repo] });
    await actions.createWorkspace(repo.id);
  },

  async removeRepo(repoId: string) {
    if (get().workspaces.some((w) => w.repoId === repoId)) {
      toast("Archive this repository's tasks first");
      return;
    }
    if (!IS_WEB) {
      if (get().removeAsk) return;
      // Its archived workspaces go out of the list, but their folders don't go by themselves.
      const folders = await guard(api.archivedFolders(repoId));
      if (!folders) return;
      if (folders.length) {
        const go = await new Promise<boolean>((answer) => set({ removeAsk: { name: get().repos.find((r) => r.id === repoId)?.name ?? "this repository", folders, answer } }));
        set({ removeAsk: null });
        if (!go) return;
      }
    }
    if ((await guard(api.removeRepo(repoId).then(() => true))) === undefined) return;
    set({ repos: get().repos.filter((r) => r.id !== repoId) });
  },

  /** Move a repo in the sidebar so it sits at `index` of the current list. */
  async reorderRepo(repoId: string, index: number) {
    const repos = get().repos;
    const from = repos.findIndex((r) => r.id === repoId);
    if (from < 0) return;
    const next = repos.filter((r) => r.id !== repoId);
    next.splice(index > from ? index - 1 : index, 0, repos[from]);
    if (next.every((r, i) => r === repos[i])) return;
    set({ repos: next });
    await guard(api.reorderRepos(next.map((r) => r.id)));
  },

  async createWorkspace(repoId: string, location?: TaskLocation) {
    if (repositoryLost(get(), repoId)) { toast(NO_REPOSITORY_START, "info"); return; }
    // The web app only runs cloud tasks, so there is no location to choose. A private
    // repository asks for its start commit (the browser cannot read private branches).
    if (IS_WEB && get().repos.find((r) => r.id === repoId)?.visibility === "private") { set({ newTaskRepo: repoId }); readPlanAgain(); return; }
    if (!location && IS_WEB) location = "cloud";
    if (!location) { set({ newTaskRepo: repoId }); return; }
    const ws = await guard(location === "cloud" ? api.createCloudWorkspace(repoId, null, null, null, null, alsoFor(repoId)) : api.createWorkspace(repoId));
    if (ws) await actions.workspaceCreated(ws);
  },

  /** Workspace on an existing branch or a PR's branch. */
  async createWorkspaceFrom(repoId: string, branch: string | null, pr: number | null, location: TaskLocation = "local") {
    const ws = await guard(location === "cloud" ? api.createCloudWorkspace(repoId, branch, pr, null, null, alsoFor(repoId)) : api.createWorkspaceFrom(repoId, branch, pr));
    if (ws) await actions.workspaceCreated(ws);
    return !!ws;
  },

  /** Web, private repository: a cloud task from a picked branch or PR, at exactly the head the picker showed. */
  async createCloudTaskFrom(repoId: string, branch: string | null, pr: number | null, expectedRevision: string) {
    const ws = await guard(api.createCloudWorkspace(repoId, branch, pr, null, expectedRevision, alsoFor(repoId)));
    if (ws) await actions.workspaceCreated(ws);
    return !!ws;
  },

  /** Web, private repository: a cloud task from an explicit commit (the cloud verifies it). */
  async createCloudTaskAt(repoId: string, revision: string, baseBranch: string | null) {
    const ws = await guard(api.createCloudWorkspace(repoId, baseBranch, null, revision, null, alsoFor(repoId)));
    if (ws) await actions.workspaceCreated(ws);
    return !!ws;
  },

  /**
   * Web, a cloud task that can't continue: a new task on the same repository with the last
   * message in its composer, or (`withMessage` false: that one was answered) what wasn't sent yet.
   * Nothing is sent until the user sends it. `choose`: from another branch or pull request, because this start can't be used.
   */
  async startOver(sessionId: string, withMessage = true, choose = false) {
    const s = get();
    const ws = s.workspaces.find((w) => s.sessions[w.id]?.some((x) => x.id === sessionId));
    if (!ws) return;
    const out = s.views[sessionId]?.outgoing;
    const failed = out && (out.state === "refused" || out.state === "unsure") ? out : null;
    const last = withMessage && !failed ? [...(s.views[sessionId]?.transcript.items ?? [])].reverse().find((it) => it.kind === "user") : undefined;
    const text = last?.kind === "user" ? last.text : withMessage ? (failed?.text ?? "") : unsentText(s, sessionId);
    set({ newTaskDraft: text || null, newTaskFrom: failed && sessionId, newTaskQueued: null, newTaskAlso: IS_WEB ? alsoIn(s.views[sessionId]).map((r) => r.repositoryId) : [] });
    markSent(NEW_TASK, last?.kind === "user" && text.trim() ? { ...sentRef(sessionId, last.seq), text, state: "draft" } : failed?.sent && { ...failed.sent, state: "draft", pending: undefined });
    if (choose && !repositoryLost(s, ws.repoId) && s.repos.find((r) => r.id === ws.repoId)?.visibility !== "private") return actions.openNewFrom(ws.repoId);
    await actions.createWorkspace(ws.repoId);
    // A private repository asks for its start point first and keeps the draft until then.
    if (!get().newTaskRepo) actions.closeNewTask();
  },

  /** A new task on the same repository, with messages that wait in this chat in its text box. Nothing is sent. `items`: those that only the page has. */
  async startWith(sessionId: string, texts: string[], items: Queued[] = []) {
    const s = get();
    const ws = s.workspaces.find((w) => s.sessions[w.id]?.some((x) => x.id === sessionId));
    if (!ws) return;
    set({ newTaskDraft: joined(...texts) || null, newTaskFrom: null, newTaskQueued: items.length ? { sessionId, items } : null, newTaskAlso: IS_WEB ? alsoIn(s.views[sessionId]).map((r) => r.repositoryId) : [] });
    markSent(NEW_TASK, undefined);
    if (!isCloudWorkspace(ws)) return actions.openNewFrom(ws.repoId);
    await actions.createWorkspace(ws.repoId);
    if (!get().newTaskRepo) actions.closeNewTask();
  },

  /** Web: one more repository for a task that hasn't started. Without a branch, pull request or commit it starts from the default branch. */
  async addTaskRepository(sessionId: string, repoId: string, ...from: [branch?: string | null, pr?: number | null, revision?: string | null, expectedRevision?: string | null]) {
    try {
      await api.addTaskRepository(sessionId, repoId, ...from);
      return true;
    } catch (e) {
      const name = get().repos.find((r) => r.id === repoId)?.name ?? "A repository";
      // The chat says it too, but the dialog that asked for the start point is above that.
      if (from.length) toast(`${name} wasn't added. ${problemText(e)}`);
      return false;
    }
  },

  /** Show a new workspace and open its first chat. */
  async workspaceCreated(ws: Workspace) {
    set({ workspaces: inOrder([ws, ...get().workspaces.filter((w) => w.id !== ws.id)]), sessions: { ...get().sessions, [ws.id]: get().sessions[ws.id] ?? [] }, selectedWorkspace: ws.id, page: "workspace", newTaskRepo: null });
    if (isCloudWorkspace(ws)) {
      const list = await guard(api.listSessions(ws.id));
      if (!list) return;
      const s = get();
      const views = { ...s.views };
      // They are being looked up since the chat was made: the composer waits from its first moment on.
      const also = alsoFor(ws.repoId);
      for (const session of list) views[session.id] ??= { ...newView(false), ...(also.length ? { draftRepositories: also.map((repositoryId) => ({ repositoryId, adding: true as const })) } : {}) };
      set({ sessions: { ...s.sessions, [ws.id]: list }, views, newTaskAlso: [] });
      const draft = get().newTaskDraft;
      const sent = get().sentDrafts[NEW_TASK];
      const from = get().newTaskFrom;
      const failed = from ? get().views[from]?.outgoing : null;
      const moved = get().newTaskQueued;
      if (draft !== null) set({ newTaskDraft: null, newTaskFrom: null, newTaskQueued: null });
      if (list[0] && draft !== null && moved) {
        const old = get().views[moved.sessionId];
        if (old) set({ views: { ...get().views, [moved.sessionId]: { ...old, queued: old.queued.filter((q) => !moved.items.includes(q)) } } });
        actions.setAttachments(list[0].id, moved.items.flatMap((q) => q.images));
      }
      if (list[0] && draft !== null && failed && (failed.state === "refused" || failed.state === "unsure")) {
        showOutgoing(from!, null);
        actions.setAttachments(list[0].id, failed.images);
      }
      markSent(NEW_TASK, undefined);
      if (list[0]) markSent(list[0].id, sent);
      if (list[0] && draft) actions.setDraft(list[0].id, draft);
      if (list[0]) { actions.selectSession(ws.id, list[0].id); void actions.reconnectCloud(list[0].id); }
      if (IS_WEB) readPlanAgain();
      return;
    }
    await actions.newChat(ws.id);
    // The message of another task, which waited for this one, whichever place was chosen.
    const { newTaskDraft: draft, selectedSession } = get();
    if (draft === null) return;
    actions.closeNewTask();
    if (selectedSession[ws.id]) actions.setDraft(selectedSession[ws.id], draft);
  },

  /** Open a chat with the default model (first loadout entry); the composer's picker changes it later. */
  async newChat(workspaceId: string) {
    const s = get();
    if (isCloudWorkspace(s.workspaces.find((w) => w.id === workspaceId))) {
      if (s.sessions[workspaceId]?.length) {
        if (s.cloudFeatures.relatedTasks) { await actions.newRelatedChat(s.sessions[workspaceId][0].id, "sibling"); return; }
        toast("Cloud tasks have one primary chat. Isolated related tasks are not advertised by this service.", "info"); return;
      }
      const workspace = s.workspaces.find((w) => w.id === workspaceId);
      if (workspace) await actions.workspaceCreated(workspace);
      return;
    }
    const first = get().settings?.loadout[0];
    if (first) await actions.createSession(workspaceId, first.agent, first.model, first.effort);
    else await actions.createSession(workspaceId, get().settings?.defaultAgent ?? "claude");
  },

  /** False when it isn't archived: it failed, or the user thought better of it. */
  archiveWorkspace: async (workspaceId: string) => (await actions.archiveWorkspaces([workspaceId])) === 1,

  /** Every way to archive goes through here, so that the same is said each time. Returns how many were archived. */
  async archiveWorkspaces(ids: string[]) {
    const cloud = ids.filter((id) => isCloudWorkspace(get().workspaces.find((w) => w.id === id)) && !neverSent(get(), id));
    const here = ids.filter((id) => ((w) => w && !isCloudWorkspace(w))(get().workspaces.find((w) => w.id === id)));
    const days = get().archiveDays;
    const askCloud = cloud.length > 0 && typeof days === "number" && !toldOnce(ARCHIVE_TOLD);
    const askHere = here.length > 0 && !toldOnce(ARCHIVE_TOLD_HERE);
    if (askCloud || askHere) {
      if (get().archiveAsk) return 0;
      const go = await new Promise<boolean>((answer) => set({ archiveAsk: { cloud: askCloud ? cloud.length : 0, days: days ?? 0, here: askHere ? here.length : 0, answer } }));
      set({ archiveAsk: null });
      if (!go) return 0;
      if (askCloud) told(ARCHIVE_TOLD);
      if (askHere) told(ARCHIVE_TOLD_HERE);
    }
    const { selectedWorkspace: selected } = get();
    const shown: { id: string; deleteAt: number | null; restorable: boolean }[] = [];
    const shownHere: (ArchivedHere & { id: string })[] = [];
    let archived = 0;
    for (const id of ids) {
      const done = await archiveOne(id);
      if (!done) continue;
      archived++;
      if (cloud.includes(id)) shown.push({ id, deleteAt: get().archiveDays === null ? null : (done.deleteAt ?? null), restorable: done.restorable !== false });
      if (here.includes(id)) shownHere.push({ id, deleteAt: done.deleteAt ?? null, kept: done.kept ?? null });
    }
    const all = [...shown, ...shownHere].map((x) => x.id);
    if (all.length)
      set({ archiveNotice: { kind: "archived", ids: all, dates: shown.map((x) => x.deleteAt), here: shownHere, restorable: shown.every((x) => x.restorable), failed: ids.length > 1 ? ids.length - archived : 0, selected: all.some((id) => id === selected) && get().page === "workspace" ? selected : null } });
    return archived;
  },

  async saveSettings(patch: Partial<Settings>) {
    const cur = get().settings;
    if (!cur) return;
    const settings = { ...cur, ...patch };
    set({ settings });
    applyTheme(settings.theme);
    await guard(api.saveSettings(settings));
  },



  /** Discover models for installed agents we have no catalog for yet. */
  async ensureCatalogs(force = false) {
    const s = get();
    const installed = (s.agentStatus ?? []).filter((a) => a.installed && s.settings?.enabledAgents.includes(a.id));
    for (const a of installed) {
      if (!force && get().catalogs[a.id]) continue;
      const c = await api.refreshCatalog(a.id).catch(() => null);
      if (c) set({ catalogs: { ...get().catalogs, [a.id]: c } });
    }
    actions.seedLoadout();
  },

  /** First run: feature each agent's current flagship at high effort. */
  seedLoadout() {
    const { settings, catalogs } = get();
    if (!settings || settings.loadout?.length) return;
    const loadout: LoadoutEntry[] = [];
    for (const agent of ["claude", "codex"]) {
      const c = catalogs[agent];
      if (!c?.models.length) continue;
      const effort = c.efforts.find((e) => e.value === "high")?.value ?? null;
      loadout.push({ agent, model: c.models[0].value, effort });
    }
    if (loadout.length) void actions.saveSettings({ loadout });
  },

  async detectAgents() {
    const agentStatus = await guard(api.detectAgents());
    if (agentStatus) set({ agentStatus });
  },

  openSettings(open = true) {
    set({ page: open ? "settings" : "workspace", toAiPlans: false });
  },

  /** Web: where the user connects their own Claude for Root. */
  openAiPlans() {
    set({ page: "settings", toAiPlans: true });
  },

  /** Web: the page of schedules, or one of them. */
  openSchedules(id: string | null = null) {
    set({ page: "schedules", openSchedule: id });
  },

  /** Web only, like `openAccount`. */
  openBilling() {
    set({ page: "billing" });
  },

  openAccount() {
    set({ page: "account" });
  },

  openHome(homeFilter: HomeFilter = "active") {
    set({ page: "home", homeFilter });
  },

  async restoreWorkspace(workspaceId: string) {
    const ws = await guard(api.restoreWorkspace(workspaceId).catch((e) => {
      // Suneiro Cloud no longer restores it, or the repository is gone: the chat stays readable.
      if (!IS_WEB || !["resume_unavailable", "repository_unavailable"].includes(e?.code)) throw e;
      toast(e.message, "info");
      return undefined;
    }));
    if (ws) {
      set(forgetNotice(get().archiveNotice, workspaceId));
      await showWorkspace(ws);
    }
    return ws;
  },

  /** "Undo" after archiving: all of them are back, and the one that was open is open again. */
  async undoArchive() {
    const notice = get().archiveNotice;
    if (notice?.kind !== "archived") return;
    set({ archiveNotice: null });
    const wanted = asksFor();
    for (const id of notice.ids) {
      const ws = await actions.restoreWorkspace(id);
      if (ws && id === notice.selected && wanted()) actions.selectWorkspace(id);
    }
  },

  /** Opens an archived chat to read it. False when there is no such chat (any more). */
  async openArchived(workspaceId: string) {
    const wanted = asksFor();
    if (!(await guard(actions.showArchived(workspaceId)))) return false;
    if (wanted()) actions.selectWorkspace(workspaceId);
    return true;
  },

  /** Puts a chat that isn't in the list into the store, without opening it. False when there is none. */
  async showArchived(workspaceId: string) {
    // An archived workspace of this Mac is restored first: chats, terminals and scripts belong to one in the list.
    const ws = (await api.listAllWorkspaces()).find((w) => w.id === workspaceId && isCloudWorkspace(w));
    if (ws) await showWorkspace(ws);
    return !!ws;
  },

  async markUnread(workspaceId: string, unread = true) {
    set({ workspaces: get().workspaces.map((w) => (w.id === workspaceId ? { ...w, unread } : w)) });
    await guard(api.setWorkspaceUnread(workspaceId, unread));
  },

  async renameWorkspace(workspaceId: string, title: string) {
    if (chatRepositoryLost(get(), workspaceId)) { toast(NO_REPOSITORY, "info"); return; }
    const before = get().workspaces.find((w) => w.id === workspaceId)?.title;
    const show = (to: string) => set({ workspaces: get().workspaces.map((w) => (w.id === workspaceId ? { ...w, title: to } : w)) });
    show(title.trim());
    const done = await guard(api.renameWorkspace(workspaceId, title).then(() => true));
    // The title is the cloud's; one it didn't take must not stay here.
    if (IS_WEB && !done && before !== undefined && get().workspaces.find((w) => w.id === workspaceId)?.title === title.trim()) show(before);
  },

  selectWorkspace(workspaceId: string) {
    // A chat that is archived.
    if (IS_WEB && !get().workspaces.some((w) => w.id === workspaceId)) return void actions.openArchived(workspaceId);
    set({ selectedWorkspace: workspaceId, page: "workspace" });
    if (get().workspaces.find((w) => w.id === workspaceId)?.unread) void actions.markUnread(workspaceId, false);
    const sid = get().selectedSession[workspaceId];
    if (sid) actions.selectSession(workspaceId, sid);
  },



  async createSession(workspaceId: string, agentId: string, model?: string | null, effort?: string | null, parentSessionId?: string | null) {
    if (isCloudWorkspace(get().workspaces.find((w) => w.id === workspaceId)) && get().sessions[workspaceId]?.length) { toast("Start a new cloud task for another agent or chat.", "info"); return; }
    const session = await guard(parentSessionId
      ? api.createChildSession(parentSessionId, workspaceId, agentId, model, effort)
      : api.createSession(workspaceId, agentId, model, effort));
    if (!session) return;
    const s = get();
    set({
      sessions: upsertSession(s.sessions, session),
      views: { ...s.views, [session.id]: { ...newView(true), ...s.views[session.id], state: "connecting" } },
      selectedSession: { ...s.selectedSession, [workspaceId]: session.id },
    });
    return session;
  },


  async closeSession(workspaceId: string, sessionId: string) {
    // A workspace always keeps at least one chat, so the view never goes blank.
    if ((get().sessions[workspaceId] ?? []).length <= 1) return;
    const ok = await guard(api.deleteSession(sessionId).then(() => true));
    if (!ok) return;
    const detached: CoreEvent[] = Object.values(get().sessions).flat().filter((x) => x.parentSessionId === sessionId).map((x) => ({ type: "sessionHierarchyChanged", sessionId: x.id, parentSessionId: null }));
    handleEvents([...detached, { type: "sessionRemoved", sessionId, workspaceId }]);
  },

  async newRelatedChat(sessionId: string, kind: "child" | "sibling", workspaceId?: string) {
    const s = get();
    const relative = Object.values(s.sessions).flat().find((x) => x.id === sessionId);
    if (!relative) return;
    const target = workspaceId ?? relative.workspaceId;
    if (isCloudWorkspace(s.workspaces.find((w) => w.id === target))) {
      const readOnly = readOnlyReason(s, target);
      if (readOnly) { toast(readOnly === "repository" ? NO_REPOSITORY : readOnly === "mismatch" ? MISMATCH : ARCHIVED_NOTE, "info"); return; }
      if (!s.cloudFeatures.relatedTasks) { toast("Isolated related cloud tasks are not advertised by this service.", "info"); return; }
      if (alsoIn(s.views[sessionId]).length) { toast(RELATED_UNSUPPORTED, "info"); return; }
      const workspace = await guard(api.createRelatedCloudWorkspace(sessionId, kind));
      if (workspace) await actions.workspaceCreated(workspace);
      return;
    }
    const first = s.settings?.loadout[0];
    const create = kind === "child" ? api.createChildSession : api.createSiblingSession;
    const session = await guard(create(sessionId, target, first?.agent ?? s.settings?.defaultAgent ?? "claude", first?.model, first?.effort));
    if (!session) return;
    handleEvents([{ type: "sessionAdded", session }]);
    actions.selectWorkspace(target);
    actions.selectSession(target, session.id);
    return session;
  },

  async detachSession(sessionId: string) {
    const session = await guard(api.detachSession(sessionId));
    if (session) handleEvents([{ type: "sessionHierarchyChanged", sessionId, parentSessionId: session.parentSessionId }]);
  },

  selectSession(workspaceId: string, sessionId: string) {
    const s = get();
    const v = s.views[sessionId];
    set({
      selectedSession: { ...s.selectedSession, [workspaceId]: sessionId },
      views: v?.unread ? { ...s.views, [sessionId]: { ...v, unread: false } } : s.views,
    });
    if (v && !v.loaded) void actions.loadHistory(sessionId);
  },

  /** `automatic`: a try of `historyFailed`. Asked for by the user, a new row of them starts. */
  async loadHistory(sessionId: string, automatic = false) {
    const retry = historyRetries.get(sessionId);
    if (retry && !automatic) retry.tries = retry.errors = 0;
    const existing = historyLoads.get(sessionId);
    if (existing) return existing;
    if (get().views[sessionId]?.loaded) return;
    const load = (async () => {
      clearTimeout(historyRetries.get(sessionId)?.timer);
      const events = await (IS_WEB ? api.sessionEvents(sessionId).catch((e) => void historyFailed(sessionId, e)) : guard(api.sessionEvents(sessionId)));
      if (!events) return;
      const retried = historyRetries.delete(sessionId);
      const v = get().views[sessionId];
      // Loaded meanwhile: Root's new chat, whose events came by themselves.
      if (!v || v.loaded) return;
      const pending = historyLive.get(sessionId) ?? [];
      const merged = mergeCloudHistory(events, pending);
      // Why the task ended, or that it is only paused, can be known only from the task itself, whose answer may have come first.
      const ended = pending.filter((e) => e.type === "sessionState" && e.cloudSeq === undefined && (!!e.failure || !!e.pause)).slice(-1);
      const transcript = applyEvents(emptyTranscript(), [...merged, ...ended], agentOf(get().sessions, sessionId));
      const highwater = merged.reduce((max, event) => Math.max(max, event.cloudSeq ?? -1), cloudHighwater.get(sessionId) ?? -1);
      if (highwater >= 0) cloudHighwater.set(sessionId, highwater);
      historyLive.delete(sessionId);
      const here = arrived({ ...v, transcript });
      // Web: a history can be read without being announced. It has every turn, also those counted before, so its rows take their place.
      const spent = merged.flatMap((e) => (e.type === "usage" ? [e.usage] : []));
      set({ ...(IS_WEB ? { usage: [...get().usage.filter((u) => u.sessionId !== sessionId), ...spent] } : {}), views: { ...get().views, [sessionId]: { ...v, transcript, loaded: true, historyError: null, ...(!IS_WEB && merged.some(neverStarted) ? { ended: true } : {}), ...(here ? { outgoing: null } : {}) } } });
      if (retried) void actions.reconnectCloud(sessionId);
    })();
    historyLoads.set(sessionId, load);
    try { await load; } finally { historyLoads.delete(sessionId); }
  },

  /** Put the workspace's files back to a checkpoint (or undo a restore). */
  async restoreCheckpoint(sessionId: string, commit: string) {
    const s = get();
    const session = Object.values(s.sessions).flat().find((x) => x.id === sessionId);
    if (isCloudWorkspace(s.workspaces.find((w) => w.id === session?.workspaceId))) { toast("Checkpoint restore is only available for local tasks.", "info"); return; }
    await guard(api.restoreCheckpoint(sessionId, commit));
  },

  /** Queue a follow-up while the agent works; it's sent when the turn ends. */
  queue(sessionId: string, text: string, images: string[] = []) {
    const v = get().views[sessionId];
    if (v?.cloudQueue) return cloudQueue.add(sessionId, text, images, "queue");
    const out = get().sentDrafts[sessionId]?.state === "sending" ? get().sentDrafts[sessionId] : undefined;
    const operation = out?.pending?.text === text ? out.pending.operation : undefined;
    const sent = out && inComposer(out) === "draft" ? out : undefined;
    if (v) set({ views: { ...get().views, [sessionId]: { ...v, queued: [...v.queued, { id: crypto.randomUUID(), text, images, ...(operation ? { operation, at: out!.pending!.at } : {}), ...(sent ? { sent } : {}) }] } } });
    // It stays in the queue until it is sent, never again in the composer.
    if (out) markSent(sessionId, undefined);
  },

  unqueue(sessionId: string, index: number) {
    const v = get().views[sessionId];
    if (v) set({ views: { ...get().views, [sessionId]: { ...v, queued: v.queued.filter((_, i) => i !== index) } } });
  },

  /** Send a queued message now: injected into the running turn (or, for agents
   * without steering, the turn is stopped first). Put back on failure. */
  async steerQueued(sessionId: string, index: number) {
    const v = get().views[sessionId];
    const item = v?.queued[index];
    if (!v || item === undefined || staysHere(sessionId)) return;
    if (recoveryBlocksSend(v)) { toast("Resource recovery is still pending or uncertain. Check status before sending.", "info"); return; }
    if (v.cloudConnection?.connected === false) { toast("Reconnect the cloud task before sending follow-ups.", "info"); return; }
    if (isCloudSession(sessionId) && v.capabilities?.steering !== true) { toast("Live steering is unavailable. This follow-up will wait for the current turn to finish.", "info"); return; }
    if (behindFailed(v)) return;
    const recoveryHeld = v.cloudRecoveryHold === true;
    const before = erased;
    const seen = cloudHighwater.get(sessionId) ?? 0;
    if (recoveryHeld) set({ views: { ...get().views, [sessionId]: { ...v, ...acknowledgeRecoverySend(v) } } });
    actions.unqueue(sessionId, index);
    const ends = v.turnEnds;
    // Where it belongs, should it come back. Others sent now can be above it, too.
    const ahead = replacing.get(sessionId) ?? [];
    const mine: Replacing = { id: item.id, text: item.text, above: new Set([...v.queued.slice(0, index), ...ahead.filter((m) => !m.above.has(item.id))].map((q) => q.id)) };
    const replaces = !isLive(sessionId) && v.capabilities?.steering !== true;
    if (replaces) replacing.set(sessionId, [...ahead, mine]);
    try {
      await api.steer(sessionId, item.text, item.images);
    } catch (e) {
      settled(sessionId, (m) => m === mine);
      if (erased !== before) return;
      const cur = get().views[sessionId];
      const operation = unanswered(e);
      // Desktop: the turn had ended, so it went out as a message of its own, without a clear answer.
      if (cur && operation && !IS_WEB) {
        const outgoing: Outgoing = { text: item.text, images: item.images, operation, seen, state: "unsure", reason: unclearReason(e) };
        return set({ views: { ...get().views, [sessionId]: { ...cur, outgoing, ...(recoveryHeld ? { cloudRecoveryHold: true } : {}) } } });
      }
      if (cur) {
        const queued = cur.queued.slice();
        const at = replaces ? queued.reduce((after, q, i) => (mine.above.has(q.id) ? i + 1 : after), 0) : Math.min(index, queued.length);
        queued.splice(at, 0, putBack(item, e));
        set({ views: { ...get().views, [sessionId]: { ...cur, queued, ...(recoveryHeld ? { cloudRecoveryHold: true } : {}), ...(isCloudSession(sessionId) ? { queueHeld: true } : {}) } } });
      }
      // The user's Stop came before the agent had it. It is meant for all of them, whatever the turn's end was for.
      if ((e as { stopped?: boolean } | null)?.stopped) return holdWaiting(sessionId, "stopped");
      reportUnsent(e, sessionId);
      // Another message sent now still goes out: the others wait for its turn.
      if (!cur || isLive(sessionId) || replacing.has(sessionId)) return;
      const idle = cur.state === "idle";
      // The turn that the others waited for ended meanwhile, or was stopped for this message, which this page may not know yet.
      if (replaces || (idle && cur.turnEnds !== ends)) idle && turnEndedWell(cur) ? actions.flushQueue(sessionId) : holdWaiting(sessionId, "failed");
    }
  },

  /** The composer's message goes out now, instead of after this turn: into the running turn, or, without live steering, in its place (chats on this Mac). */
  async sendNow(sessionId: string, text: string, images: string[] = []) {
    if (publishing(sessionId)) return void actions.send(sessionId, text, images);
    actions.queue(sessionId, text, images);
    await actions.steerQueued(sessionId, (get().views[sessionId]?.queued.length ?? 0) - 1);
  },

  /** The user sends a waiting message that wasn't sent: at once, or, if the agent works again, after this turn. */
  async sendQueued(sessionId: string, index: number) {
    const v = get().views[sessionId];
    const item = v?.queued[index];
    if (!v || !item || staysHere(sessionId)) return;
    if (v.state === "running" || v.state === "connecting") return set({ views: { ...get().views, [sessionId]: { ...v, queued: v.queued.map((q) => (q === item ? { ...q, held: undefined } : q)) } } });
    if (isLive(sessionId)) return actions.sendCloudQueued(sessionId, index);
    actions.unqueue(sessionId, index);
    await actions.send(sessionId, item.text, item.images);
  },

  /** Pause/resume the queue while a queued message is edited. Only what waits for a turn goes out after that, never what was held. */
  holdQueue(sessionId: string, held: boolean) {
    const v = get().views[sessionId];
    if (!v) return;
    set({ views: { ...get().views, [sessionId]: { ...v, ...(sessionId === ROOT_ID ? { queueHeld: held } : { queueEditing: held }) } } });
    if (!held) actions.flushQueue(sessionId);
  },

  editQueued(sessionId: string, index: number, text: string) {
    const v = get().views[sessionId];
    if (!v) return;
    const keep = (q: Queued) => q.text || q.images.length;
    const queued = v.queued.map((q, i) => (i === index && q.text !== text.trim() ? { id: q.id, text: text.trim(), images: q.images, ...(q.sent ? { sent: q.sent } : {}), ...(q.held ? { held: q.held } : {}) } : q)).filter(keep);
    set({ views: { ...get().views, [sessionId]: { ...v, queued } } });
  },

  async sendHeldCloudQueued(sessionId: string, index: number) {
    if (!isCloudSession(sessionId)) return;
    const view = get().views[sessionId];
    const item = view?.queued[index];
    if (!view || !item || staysHere(sessionId)) return;
    if (recoveryBlocksSend(view) || view.state === "running" || view.state === "connecting" || view.cloudConnection?.connected === false) { toast("Wait for confirmed resource recovery and existing server work before explicitly sending this follow-up.", "info"); return; }
    if (behindFailed(view)) return;
    actions.unqueue(sessionId, index);
    await postOrReturn(sessionId, item, requeue(sessionId, item, index));
  },

  /** The next queued message, or the one the user sends (`index`). One without a clear answer goes out again only that way. */
  async sendCloudQueued(sessionId: string, index?: number) {
    const v = get().views[sessionId];
    const at = index ?? v?.queued.findIndex((q) => !q.held) ?? -1;
    const next = v?.queued[at];
    if (!v || !next || v.pause || recoveryPausesQueue(v) || v.cloudConnection?.connected === false || (index === undefined && (unsettled(v) || v.queueHeld || v.queueEditing || v.ended || next.returned))) return;
    if (behindFailed(v) || publishing(sessionId)) return;
    if (sessionId === ROOT_ID && rootNeedsModel(get()) && !next.operation) return rootToComposer();
    set({ views: { ...get().views, [sessionId]: { ...v, queued: v.queued.filter((q) => q !== next), queueHeld: false } } });
    // Another device's turn was first: it waits on in its place, for the end of that one, which may have come already.
    const busy = () => {
      const now = get().views[sessionId];
      if (!now) return;
      set({ views: { ...get().views, [sessionId]: { ...now, queued: [...now.queued.slice(0, at), { ...next, held: undefined }, ...now.queued.slice(at)] } } });
      if (now.turnEnds !== v.turnEnds) actions.flushQueue(sessionId);
    };
    if (IS_WEB) return void (await post(sessionId, next, sessionId === ROOT_ID ? {} : { busy }));
    await postOrReturn(sessionId, next, requeue(sessionId, next, at, { queueHeld: true }), { busy });
  },

  /** Send the next queued message if the agent is idle (e.g. it finished while the queue was held). */
  flushQueue(sessionId: string) {
    const v = get().views[sessionId];
    if (!v || v.pause || publishing(sessionId) || unsettled(v) || recoveryPausesQueue(v) || v.cloudConnection?.connected === false || v.queueHeld || v.queueEditing || v.cloudQueue || !v.queued.some((q) => !q.held) || v.state === "running" || v.state === "connecting") return;
    if (isLive(sessionId)) { void actions.sendCloudQueued(sessionId); return; }
    const next = v.queued.find((q) => !q.held)!;
    set({ views: { ...get().views, [sessionId]: { ...v, queued: v.queued.filter((q) => q !== next) } } });
    void actions.send(sessionId, next.text, next.images);
  },

  /** The person goes on with a paused task, with what is in the text box. It is a message like any other. */
  async continueTask(sessionId: string) {
    const view = get().views[sessionId];
    // One wish, one message: a second click can come before the first is drawn.
    if (view?.pause !== "paused" || ["sending", "checking", "accepted"].includes(view.outgoing?.state ?? "") || behindFailed(view) || staysHere(sessionId) || get().attachments[sessionId]?.length) return;
    const text = (get().drafts[sessionId] ?? "").trim();
    actions.takeDraft(sessionId);
    set({ views: { ...get().views, [sessionId]: { ...view, pauseProblem: null } } });
    await actions.send(sessionId, text || "Continue", [], !text);
  },

  /** `blank`: the person wrote nothing, so nothing goes back to the text box. */
  async send(sessionId: string, text: string, images: string[] = [], blank = false) {
    const then = erased;
    const before = get().views[sessionId];
    // The composer doesn't send meanwhile. What comes around it goes into the composer.
    if (staysHere(sessionId)) {
      actions.setDraft(sessionId, joined(get().drafts[sessionId], text));
      if (images.length) actions.setAttachments(sessionId, [...(get().attachments[sessionId] ?? []), ...images]);
      return;
    }
    if (IS_WEB && before && isLive(sessionId)) {
      if (sessionId === ROOT_ID && rootNeedsModel(get())) return actions.setDraft(sessionId, joined(text, get().drafts[sessionId]));
      // One at a time, and none past a message that failed. In a paused task none waits, either: it would be sent by itself.
      if (before.pause && (before.pause !== "paused" || before.outgoing || images.length)) {
        actions.setDraft(sessionId, joined(text, get().drafts[sessionId]));
        return actions.setAttachments(sessionId, [...new Set([...images, ...(get().attachments[sessionId] ?? [])])]);
      }
      if (!before.pause && (before.outgoing || before.state === "running" || before.state === "connecting" || cloudQueue.waits(before.cloudQueue))) return actions.queue(sessionId, text, images);
      const from = get().sentDrafts[sessionId]?.state === "sending" ? get().sentDrafts[sessionId] : undefined;
      if (from) markSent(sessionId, undefined);
      const same = from?.pending?.text === text && String(from.pending.images ?? []) === String(images);
      return void (await post(sessionId, { text, images, operation: same ? from!.pending!.operation : undefined, sent: from && inComposer(from) === "draft" ? from : undefined, edits: same ? undefined : from?.pending }, { blank }));
    }
    if (before && isCloudSession(sessionId)) {
      if (before.pause) {
        const back = () => {
          actions.setDraft(sessionId, joined(text, get().drafts[sessionId]));
          actions.setAttachments(sessionId, [...new Set([...images, ...(get().attachments[sessionId] ?? [])])]);
        };
        // As on the web: only text goes on with it, one message at a time.
        if (before.pause !== "paused" || before.outgoing || images.length) return back();
        return postOrReturn(sessionId, { text, images }, back, { blank });
      }
      // The one above comes first.
      if (before.outgoing) return actions.queue(sessionId, text, images);
      return postOrReturn(sessionId, { text, images }, backToComposer(sessionId, { text, images }));
    }
    try {
      if (!sessionImagesAllowed(sessionId) && images.length) throw new Error(CLOUD_IMAGE_REASON);
      await api.sendPrompt(sessionId, text, images);
    } catch (e) {
      if (erased === then) backToComposer(sessionId, { text, images })(e);
    }
  },

  /** A message that wasn't sent, or isn't confirmed, goes out once more, under its own key: the cloud takes it only once. */
  async sendAgain(sessionId: string) {
    const out = get().views[sessionId]?.outgoing;
    if ((out?.state !== "refused" && out?.state !== "unsure") || out.lost || staysHere(sessionId)) return;
    if (sessionId === ROOT_ID && out.state === "refused" && rootNeedsModel(get())) return rootToComposer();
    if (out.state === "refused" && actions.holdForModel(sessionId, out.operation)) return;
    if (out.state === "refused" && (modelGone(sessionId) || (get().views[sessionId]?.pause && out.images.length))) return actions.editFailed(sessionId);
    setChoice(sessionId, undefined);
    const again = out.state === "unsure" ? { seen: out.seen, doubt: true, at: out.at } : {};
    if (IS_WEB) await post(sessionId, out, again);
    else await postOrReturn(sessionId, out, backToComposer(sessionId, out), again);
  },

  /** Desktop: a message that can't be sent again goes back to the text box, once the cloud was asked and doesn't have it. */
  async giveUp(sessionId: string) {
    const then = erased;
    const out = get().views[sessionId]?.outgoing;
    if (out?.state !== "unsure" || out.action !== "edit") return;
    showOutgoing(sessionId, { ...out, state: "checking" });
    const [images, problem] = await api.cloudGiveUp(sessionId, out.operation).then((left) => [left, null] as const, (e) => [null, problemText(e)] as const);
    const now = erased === then ? get().views[sessionId]?.outgoing : undefined;
    // Its event was faster.
    if (now?.operation !== out.operation || now.state !== "checking") return;
    if (problem !== null) return showOutgoing(sessionId, { ...now, state: "unsure", reason: problem });
    if (images === null) return showOutgoing(sessionId, { ...now, state: "accepted", action: undefined });
    // The cloud doesn't have it: from here on it is like a refused one.
    showOutgoing(sessionId, { ...now, state: "refused", images });
    actions.editFailed(sessionId);
  },

  /** Such a message goes back to the text box, and what waits behind it stays until the user sends it. */
  editFailed(sessionId: string) {
    const view = get().views[sessionId];
    const out = view?.outgoing;
    if (out?.state !== "refused" && out?.state !== "unsure") return;
    set({ views: { ...get().views, [sessionId]: { ...view, outgoing: null, ...(view.queued.length ? { queueHeld: true } : {}) } } });
    const draft = get().drafts[sessionId] ?? "";
    set({ drafts: { ...get().drafts, [sessionId]: draft.trim() ? `${out.text}\n\n${draft}` : out.text } });
    // Refused, it is an ordinary draft. Without a clear answer the cloud may have it.
    const pending = out.state === "unsure" ? { operation: out.operation, at: out.at, text: out.text, images: out.images } : out.edits;
    if (out.sent) markSent(sessionId, { ...out.sent, pending, state: "draft" });
    else if (pending) markSent(sessionId, { taskId: "", seq: 0, text: pending.text ?? "", state: "unconfirmed", pending });
    if (out.images.length) actions.setAttachments(sessionId, [...new Set([...out.images, ...(get().attachments[sessionId] ?? [])])]);
  },

  /** Attach image files (copied into the app's data folder). */
  async attachFiles(sessionId: string, paths: string[]) {
    if (!sessionImagesAllowed(sessionId)) { toast(CLOUD_IMAGE_REASON, "info"); return; }
    for (const p of paths) {
      const stored = await guard(api.importAttachment(p));
      if (stored) actions.setAttachments(sessionId, [...(get().attachments[sessionId] ?? []), stored]);
    }
  },

  /** Attach pasted image data. */
  async attachBlob(sessionId: string, blob: Blob) {
    if (!sessionImagesAllowed(sessionId)) { toast(CLOUD_IMAGE_REASON, "info"); return; }
    if (!IS_WEB) return readBlob(sessionId, blob);
    // One after the other: images pasted at once are counted together.
    const attached = attaching.then(async () => {
      const checked = await attachable(blob, get().attachments[sessionId] ?? []);
      return "problem" in checked ? toast(checked.problem) : readBlob(sessionId, checked.image);
    });
    attaching = attached.catch(() => {});
    return attached;
  },

  setAttachments(sessionId: string, images: string[]) {
    set({ attachments: { ...get().attachments, [sessionId]: images } });
  },

  async cancel(sessionId: string) {
    await guard(unlessRootGone(sessionId, get().views[sessionId]?.cloudQueue ? cloudQueue.stop(sessionId) : api.cancelPrompt(sessionId)));
  },

  /**
   * `null` when the answer was accepted, else the reason in the app's own words. `quiet`: no toast,
   * because the caller shows the reason itself (Root's card).
   */
  async answerQuestion(sessionId: string, requestId: string, response: Parameters<typeof api.answerQuestion>[2], quiet = false): Promise<string | null> {
    // Keep the question recoverable when the server rejects or cannot confirm the answer.
    const call = unlessRootGone(sessionId, api.answerQuestion(sessionId, requestId, response).then(() => true));
    let accepted: boolean | undefined;
    let problem: string | null = null;
    if (quiet) {
      const epoch = usePlanStore.getState().epoch;
      try {
        accepted = await call;
      } catch (e) {
        usePlanStore.getState().noteError(e, epoch);
        problem = problemText(e);
      }
    } else accepted = await guard(call);
    const v = get().views[sessionId];
    if (accepted && v) set({ views: { ...get().views, [sessionId]: { ...v, questions: v.questions.filter((q) => q.requestId !== requestId) } } });
    return accepted ? null : problem;
  },

  async respondPermission(sessionId: string, requestId: string, optionId: string | null) {
    const asked = () => get().views[sessionId]?.permissions.find((p) => p.requestId === requestId);
    const note = (change: Pick<Permission, "answer" | "problem">) => {
      const v = get().views[sessionId];
      if (v) set({ views: { ...get().views, [sessionId]: { ...v, permissions: v.permissions.map((p) => (p.requestId === requestId ? { ...p, answer: undefined, problem: undefined, ...change } : p)) } } });
    };
    // One answer per question: a second click finds the first.
    if (!asked() || asked()!.answer) return;
    note({ answer: { optionId } });
    const { epoch } = usePlanStore.getState();
    try {
      await api.respondPermission(sessionId, requestId, optionId);
    } catch (e) {
      usePlanStore.getState().noteError(e, epoch);
      const reason = problemText(e);
      const unconfirmed = isAnswerUnconfirmed(e);
      if (asked()) note({ problem: unconfirmed ? reason : `Sending your answer failed. ${reason}` });
      // Gone meanwhile: without a clear reply it is this answer that the cloud has.
      else if (!unconfirmed) toast(reason);
    }
  },

  async togglePlan(sessionId: string) {
    const s = get();
    const v = s.views[sessionId];
    if (!v) return;
    const plan = !v.plan;
    set({ views: { ...s.views, [sessionId]: { ...v, plan } } });
    await guard(
      api.setPlanMode(sessionId, plan).catch((e) => {
        // Web: the agent goes on as before, and the button must not say otherwise.
        const current = get().views[sessionId];
        if (IS_WEB && current?.plan === plan) set({ views: { ...get().views, [sessionId]: { ...current, plan: !plan } } });
        throw e;
      }),
    );
  },

  async setConfig(sessionId: string, configId: string, value: string | boolean) {
    const s = get();
    const v = s.views[sessionId];
    if (v) {
      const config = v.config.map((c) => (c.id === configId ? { ...c, currentValue: value } : c));
      set({ views: { ...s.views, [sessionId]: { ...v, config } } });
    }
    await guard(api.setConfig(sessionId, configId, value));
  },
};

/** Aggregate status for sidebar dots. */
export function workspaceActivity(s: Pick<State, "sessions" | "views" | "workspaces">, workspaceId: string): "needs-input" | "running" | "error" | "unread" | "idle" {
  const list = s.sessions[workspaceId] ?? [];
  // Its last turn ended with a question. It counts until the next message, which can be on its way already.
  const asks = !!s.workspaces.find((w) => w.id === workspaceId)?.asks;
  let result: ReturnType<typeof workspaceActivity> = "idle";
  for (const x of list) {
    const v = s.views[x.id];
    if (!v) continue;
    if (v.permissions.some((p) => !p.answer) || v.questions.length) return "needs-input";
    if (asks && v.state !== "running" && (!v.outgoing || v.outgoing.state === "refused") && !workspaceStatus(s, workspaceId)?.busy) return "needs-input";
    if (v.state === "running" || workspaceStatus(s, workspaceId)?.busy) result = "running";
    else if (v.outgoing?.state === "refused" || v.outgoing?.state === "unsure" || (!v.pause && cloudQueue.needsUser(v.cloudQueue))) result = "error";
    else if (v.state === "error" && result === "idle") result = "error";
    else if (v.unread && result === "idle") result = "unread";
  }
  return result;
}

/** What a Cloud task is doing between Send and the answer, for the list. */
export function workspaceStatus(s: Pick<State, "sessions" | "views" | "workspaces">, workspaceId: string): { text: string; busy: boolean } | null {
  if (!isCloudWorkspace(s.workspaces.find((w) => w.id === workspaceId))) return null;
  const view = s.views[s.sessions[workspaceId]?.[0]?.id];
  const out = view && shownOutgoing(view);
  if (!view) return null;
  if (out?.state === "refused" || out?.state === "unsure") return { text: out.state === "refused" ? "Not sent" : "Not confirmed", busy: false };
  const status = chatStatus(view, out);
  return status ? { text: shortStatus(status), busy: true } : null;
}

export function applyTheme(theme: Settings["theme"]) {
  if (theme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  window.dispatchEvent(new Event("suneiro-theme"));
}

/** Agents shown in "new chat" menus. */
export function enabledAgents(s: State) {
  const enabled = s.settings?.enabledAgents;
  return enabled ? s.agents.filter((a) => enabled.includes(a.id)) : s.agents;
}

/** Dock badge: how many workspaces want attention (waiting for input or unread). */
export function startBadgeSync() {
  if (!platform.hasBadge()) return;
  let last = -1;
  const update = async () => {
    const s = get();
    const count = s.workspaces.filter((w) => inMainList(s, w) && (w.unread || workspaceActivity(s, w.id) === "needs-input")).length;
    if (count === last) return;
    last = count;
    await platform.setBadgeCount(count);
  };
  useStore.subscribe(() => void update());
  void update();
}

export type Totals = { cost: number; tokens: number; estimated: boolean; unpriced: number };

/** Sum usage rows: cost (reported + estimated), tokens, and how many turns have no price. */
export function totals(rows: Usage[]): Totals {
  const t: Totals = { cost: 0, tokens: 0, estimated: false, unpriced: 0 };
  for (const u of rows) {
    t.tokens += u.inputTokens + u.cachedTokens + u.outputTokens;
    if (u.cost === null) t.unpriced++;
    else {
      t.cost += u.cost;
      if (u.estimated) t.estimated = true;
    }
  }
  return t;
}

export function formatCost(cost: number, estimated = false) {
  const s = cost >= 100 ? cost.toFixed(0) : cost >= 1 ? cost.toFixed(2) : cost > 0 ? cost.toFixed(cost < 0.01 ? 3 : 2) : "0.00";
  return `${estimated ? "≈ " : ""}$${s}`;
}

export function formatTokens(n: number) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e5 ? 0 : 1)}k`;
  return String(n);
}
const NO_REPOSITORY_START = "Your account no longer has access to this repository. Connect it again to start tasks on it.";

/** The new list in the order the user knows; new ones at the end. */
function keepOrder(known: Repo[], repos: Repo[]): Repo[] {
  const at = (r: Repo) => { const i = known.findIndex((k) => k.id === r.id); return i < 0 ? known.length : i; };
  return [...repos].sort((a, b) => at(a) - at(b));
}

/** Where a message of this chat is stored. Without its event it can't be read again, and is still not the browser's to keep. */
export const sentRef = (sessionId: string, seq = 0): SentRef => {
  const taskId = get().views[sessionId]?.cloudConnection?.taskId;
  // Root's chat can be deleted, and then the same number is another message's.
  return { taskId: sessionId === ROOT_ID ? (taskId ? `${ROOT_ID}/${taskId}` : ROOT_ID) : (taskId ?? ""), seq };
};

export function markSent(key: string, sent: SentDraft | undefined) {
  const { sentDrafts } = get();
  if (sentDrafts[key] !== sent) set({ sentDrafts: sent ? { ...sentDrafts, [key]: sent } : without(sentDrafts, [key]) });
}

/** Cloud chats: the key of a send that ended without a clear answer (phantomTransport.ts, or `cloud/send.rs` in the desktop core), or undefined when nothing was accepted. */
export const unanswered = (e: unknown) => (e as { operation?: string } | null)?.operation;
/** What can be said of it. */
export const unclearReason = (e: unknown) => (isImageLost(e) ? IMAGE_LOST : (e as { missing?: boolean } | null)?.missing ? NOT_THERE_YET : CANT_SAY);
/** Desktop: it can't be sent again as it was. */
const isImageLost = (e: unknown) => (e as { imageLost?: boolean } | null)?.imageLost === true;

// ---- Cloud chats: a message from Send until its event is in the chat ----

/** The last event of a cloud chat that this page has. */
export const lastSeen = (sessionId: string) => cloudHighwater.get(sessionId) ?? 0;
/** The first message after it: this one, unless the cloud says otherwise. */
const later = ({ transcript }: Pick<SessionView, "transcript">, seen: number) => transcript.items.some((it) => it.kind === "user" && (it.seq ?? 0) > seen);
/** Its event is in the chat, which takes its place. */
export function arrived(view: Pick<SessionView, "transcript" | "outgoing">) {
  const out = view.outgoing;
  if (out?.seq) return view.transcript.items.some((it) => it.kind === "user" && it.seq === out.seq);
  return out?.state === "accepted" && later(view, out.seen);
}
/** The message on its way, as long as the chat has no event that can be it: it is never shown twice. */
export function shownOutgoing(view: Pick<SessionView, "transcript" | "outgoing">): Outgoing | null {
  const out = view.outgoing;
  return !out || arrived(view) || (!out.seq && out.state !== "refused" && later(view, out.seen)) ? null : out;
}
/** Nothing else goes out by itself before the cloud has this one. */
const unsettled = (view: SessionView) => !!view.outgoing && view.outgoing.state !== "accepted";
function behindFailed(view: SessionView) {
  if (unsettled(view)) toast(view.outgoing!.state === "refused" || view.outgoing!.state === "unsure" ? (IS_WEB || view.outgoing!.action === "edit" ? "First send the message above that was not sent, or edit it." : "First try the message above again.") : "Your last message is still being sent.", "info");
  return unsettled(view);
}
export function showOutgoing(sessionId: string, outgoing: Outgoing | null) {
  const view = get().views[sessionId];
  if (view && view.outgoing !== outgoing) set({ views: { ...get().views, [sessionId]: { ...view, outgoing } } });
}

/** What the person went on with, until that turn has ended: if it never started, their text is theirs again. */
const continuing = new Map<string, string>();
function takeBack(sessionId: string, end: Extract<CoreEvent, { type: "turnEnd" }>) {
  const text = continuing.get(sessionId);
  continuing.delete(sessionId);
  if (!text || end.failure?.code !== CONTINUE_FAILED) return;
  const seq = get().views[sessionId]?.transcript.items.flatMap((it) => (it.kind === "user" && it.text === text ? [it.seq] : [])).pop();
  const draft = get().drafts[sessionId]?.trim();
  if (draft) actions.setDraft(sessionId, joined(text, draft));
  else actions.recallSent(sessionId, { text, seq });
}

/** The Mac's core sends its events in batches, one every 16 ms. */
const EVENTS_MS = 50;
type Again = { /** Nothing goes back to the text box. */ blank?: boolean; /** A turn of another device runs: nothing is wrong with the message. */ busy?: () => void; seen?: number; /** an earlier try, open until `at`, may have reached the cloud */ doubt?: boolean; at?: number };

/** The message on its way after what the cloud, or the core for it, says about its key; null once its event is in the chat. */
function afterLookup(e: Extract<CoreEvent, { type: "messageLookup" }>, view: SessionView): Outgoing | null {
  const out = view.outgoing;
  if (e.state === "unsure") {
    if (out || !isCloudSession(e.sessionId)) return out;
    return { text: e.text, images: e.images, operation: e.operation, seen: e.seen, state: "unsure", reason: CANT_SAY };
  }
  if (out?.operation !== e.operation || e.state === "deleted" || (e.state === "found" && e.queued)) return out?.operation === e.operation ? null : out;
  // The desktop's events come a moment after its answers: what came of the message is known by then.
  if (e.state === "checking") return out.state === "sending" ? { ...out, state: e.state } : out;
  // The cloud doesn't have it: what arrived since is another message.
  const seen = e.seen ?? Math.max(out.seen, cloudHighwater.get(e.sessionId) ?? 0);
  if (e.state === "missing") {
    if (e.final && out.state === "unsure") return { ...out, seen, state: "refused", reason: NOT_THERE, action: undefined };
    // One that can only be edited says so until the user does.
    const reason = e.seen !== undefined && out.state === "unsure" && out.action !== "edit" ? NOT_THERE_YET : out.reason;
    return seen === out.seen && reason === out.reason ? out : { ...out, seen, reason };
  }
  const next: Outgoing = { ...out, state: "accepted", seen };
  return arrived({ ...view, outgoing: next }) ? null : next;
}

/** Shows the message at once, sends it, and says at the message what came of it. `refused`: takes one that was refused instead. */
async function post(sessionId: string, { text, images, sent, edits, lost, operation = crypto.randomUUID() }: Queued & Partial<Outgoing>, { seen = cloudHighwater.get(sessionId) ?? 0, doubt = false, at, refused, busy, blank = false }: Again & { refused?: (e: unknown) => void } = {}): Promise<Outgoing["state"] | undefined> {
  const then = erased;
  const view = get().views[sessionId];
  if (!view) return;
  const mine: Outgoing = { text, images, operation, sent, edits, lost, seen, state: "sending" };
  showOutgoing(sessionId, mine);
  if (view.pause) continuing.set(sessionId, blank ? "" : text);
  // The user may have left the chat, signed out or gone on, and the message can have moved to the task's own chat.
  const now = () => (erased === then ? get().views[chatNow(sessionId)]?.outgoing : undefined);
  try {
    if (images.length && !sessionImagesAllowed(sessionId)) throw new Error(CLOUD_IMAGE_REASON);
    if (view.cloudConnection?.connected === false) throw new Error("The connection to Suneiro Cloud is lost. Try again once it is back.");
    const picked = machineStored(sessionId);
    if (picked) await picked;
    const answer = await api.sendPrompt(sessionId, text, images, operation, !IS_WEB && !!view.pause);
    const out = now();
    if (out?.operation !== operation) return;
    const chat = chatNow(sessionId);
    // Another device was first with a turn: it waits in the cloud's list.
    if (answer && answer.queued) {
      showOutgoing(chat, null);
      return "accepted";
    }
    const next = { ...get().views[chat], outgoing: { ...out, state: "accepted" as const } };
    showOutgoing(chat, arrived(next) ? null : next.outgoing);
    return "accepted";
  } catch (e) {
    const out = now();
    if (out?.operation !== operation) return;
    const asked = unanswered(e) === operation;
    // Only the cloud can say that it doesn't have a message it may have got before.
    const unsure = asked || (doubt && (e as { definite?: boolean } | null)?.definite !== true);
    if (!unsure && busy && (await turnRuns(sessionId, e))) {
      if (now()?.operation !== operation) return;
      showOutgoing(chatNow(sessionId), null);
      busy();
      return "refused";
    }
    if (!unsure && (e as { code?: string } | null)?.code === "queue_full") {
      const chat = chatNow(sessionId);
      showOutgoing(chat, { ...out, state: "refused" });
      actions.editFailed(chat);
      cloudQueue.noteFull(chat, e);
      return "refused";
    }
    // A paused task, or one that wasn't there any more when it was asked: the text goes back to its box, and why is said beside it.
    if (!unsure && (view.pause || get().views[chatNow(sessionId)]?.pause)) {
      const chat = chatNow(sessionId);
      // The core has read the task again, and its events come a moment after its answer.
      if (!IS_WEB) await new Promise((done) => setTimeout(done, EVENTS_MS));
      if (now()?.operation !== operation) return;
      continuing.delete(sessionId);
      usePlanStore.getState().noteError(e);
      if (isPlanRequired(e)) void actions.explainPlanRefusal();
      if (isModelRefusal(e)) void actions.loadCloudCatalogs(IS_WEB);
      showOutgoing(chat, blank ? null : { ...out, state: "refused" });
      if (!blank) actions.editFailed(chat);
      const after = get().views[chat];
      if (after.pause) set({ views: { ...get().views, [chat]: { ...after, pauseProblem: pauseProblem(e, after.pause, after.pauseReason) } } });
      else if (!after.ended) toast("This task already went on. Your message was not sent.", "info");
      return "refused";
    }
    if (!unsure && isCloudSession(sessionId) && isModelRefusal(e)) {
      await actions.loadCloudCatalogs(IS_WEB);
      if (now()?.operation !== operation) return;
      const chat = chatNow(sessionId);
      // The notice at the text box says why, and the message is there again.
      if (modelGone(chat)) {
        if (refused) {
          showOutgoing(chat, null);
          refused(null);
        } else {
          showOutgoing(chat, { ...out, state: "refused" });
          actions.editFailed(chat);
        }
        return "refused";
      }
      if (IS_WEB && taskStarted(get().views[chat])) {
        showOutgoing(chat, { ...out, state: "refused", reason: modelGoneText(modelOf(chat).name, true), action: "new-task" });
        return "refused";
      }
    }
    // Why the cloud refused can also be news to this app: then the list says whether it was the machine.
    if (!unsure && (isMachineRefusal(e) || (useMachines.getState().picks[sessionId] && !taskStarted(view) && isUnexplained(e)))) {
      await actions.loadCloudCatalogs(IS_WEB);
      const gone = now()?.operation === operation && (await dropGoneMachine(chatNow(sessionId)).catch(() => false));
      if (now()?.operation !== operation) return;
      // As for a model: the notice at the text box says it, and the message is there again.
      if (gone) {
        const chat = chatNow(sessionId);
        showOutgoing(chat, refused ? null : { ...out, state: "refused" });
        refused ? refused(null) : actions.editFailed(chat);
        return "refused";
      }
    }
    if (!unsure && refused) {
      showOutgoing(chatNow(sessionId), null);
      refused(e);
      return "refused";
    }
    usePlanStore.getState().noteError(e);
    if (isPlanRequired(e)) void actions.explainPlanRefusal();
    const state = unsure ? "unsure" : "refused";
    if (!unsure && sessionId === ROOT_ID && (e as { code?: string } | null)?.code === "root_model_not_offered" && rootNeedsModel(get())) {
      // The notice at the text box says why, and has the other models.
      showOutgoing(sessionId, { ...out, state: "refused" });
      rootToComposer();
      return "refused";
    }
    showOutgoing(chatNow(sessionId), { ...out, state, at: asked ? Date.now() : unsure ? at : undefined, ...(unsure ? { reason: asked ? unclearReason(e) : !IS_WEB && view.cloudConnection?.connected === false ? NO_CONNECTION : CANT_SAY, action: isImageLost(e) ? "edit" : undefined } : { action: undefined, ...sendProblem(e) }) });
    return state;
  }
}

/**
 * Whether the message was refused because a turn runs that this app hasn't heard of. The desktop core names only some of the cloud's codes, so
 * there the task is read again; if nothing runs, it was refused for another reason.
 */
async function turnRuns(sessionId: string, e: unknown): Promise<boolean> {
  if (IS_WEB) return (e as { code?: string } | null)?.code === "turn_active";
  const text = String(e);
  if (/\bturn_active\b/.test(text)) return true;
  // Either way that the core has said it (`refused_with` in cloud/http.rs).
  if (!/Phantom http_error \(HTTP 409\)|Suneiro Cloud refused this \(http_error, HTTP 409\)/.test(text)) return false;
  await api.connectSession(sessionId).catch(() => {});
  // Its events come on their own way.
  await new Promise((done) => setTimeout(done, 0));
  return get().views[sessionId]?.state === "running";
}

/** Chats on this Mac without live steering: messages sent now that aren't in the chat yet. The core stops the turn for them. `above`: what was before it. */
type Replacing = { id?: string; text: string; above: Set<string | undefined> };
const replacing = new Map<string, Replacing[]>();
function settled(sessionId: string, which: (m: Replacing) => boolean) {
  const all = replacing.get(sessionId);
  const at = all?.findIndex(which) ?? -1;
  if (at < 0) return;
  const rest = all!.filter((_, i) => i !== at);
  rest.length ? replacing.set(sessionId, rest) : replacing.delete(sessionId);
}
const allHeld = (queued: Queued[], held: Queued["held"]) => (queued.some((q) => !q.held) ? queued.map((q) => (q.held ? q : { ...q, held })) : queued);
const turnEndedWell = ({ transcript }: SessionView) => transcript.items.flatMap((it) => (it.kind === "turnEnd" ? [it.stopReason] : [])).pop() === "end_turn";
/** The turn they waited for was stopped, by the user or for a message that then didn't go out: only the user sends them now. Root's list has no such state. */
function holdWaiting(sessionId: string, held: Queued["held"]) {
  const view = get().views[sessionId];
  if (view && sessionId !== ROOT_ID) set({ views: { ...get().views, [sessionId]: { ...view, queued: allHeld(view.queued, held) } } });
}

/** Desktop: one that was refused goes back to where it came from. One without a clear answer stays in the chat, for "Try again". */
async function postOrReturn(sessionId: string, item: Queued | Outgoing, back: (e: unknown) => void, again: Again = {}) {
  const view = get().views[sessionId];
  if (!view) return;
  if (recoveryBlocksSend(view)) {
    const problem = new Error("Resource recovery is not confirmed ready. Check recovery status before sending.");
    return again.doubt ? toast(problem.message) : back(problem);
  }
  const held = view.cloudRecoveryHold === true;
  if (held) set({ views: { ...get().views, [sessionId]: { ...view, ...acknowledgeRecoverySend(view) } } });
  const state = await post(sessionId, item, { ...again, refused: back });
  const now = get().views[sessionId];
  if (held && now && state && state !== "accepted") set({ views: { ...get().views, [sessionId]: { ...now, cloudRecoveryHold: true } } });
}
const backToComposer = (sessionId: string, { text, images }: Queued) => (e: unknown) => {
  const draft = get().drafts[sessionId] ?? "";
  actions.setDraft(sessionId, draft ? `${text}\n\n${draft}` : text);
  actions.setAttachments(sessionId, [...new Set([...images, ...(get().attachments[sessionId] ?? [])])]);
  reportUnsent(e, sessionId);
};
const requeue = (sessionId: string, item: Queued, at: number, more: Partial<SessionView> = {}) => (e: unknown) => {
  const view = get().views[sessionId];
  if (view) set({ views: { ...get().views, [sessionId]: { ...view, queued: [...view.queued.slice(0, at), putBack(item, e), ...view.queued.slice(at)], ...more } } });
  reportUnsent(e, sessionId);
};

/** After a reload: the message is in the chat again. Unless it was refused, the cloud is asked whether it has it. */
async function bringBackMessage(sessionId: string, { refused, images, ...message }: StoredMessage) {
  if (!get().views[sessionId] && sessionId === ROOT_ID) await actions.loadCloudRoot();
  const view = get().views[sessionId];
  if (!view || view.outgoing) return;
  const { operation } = message;
  showOutgoing(sessionId, { ...message, images: [], lost: images || undefined, state: refused ? "refused" : "checking" });
  if (refused) {
    // Before the edited message can go out, the cloud must be known not to have the first one.
    if (message.edits) void api.cloudMessageSent(sessionId, message.edits.operation, message.edits.text, message.edits.at).catch(() => {});
    return;
  }
  const found = await api.cloudMessageSent(sessionId, operation, message.text, message.at).catch(() => null);
  const chat = chatNow(sessionId);
  const out = get().views[chat]?.outgoing;
  // `onSent` below took it out, or the user is sending it again.
  if (out?.operation !== operation || out.state !== "checking") return;
  if (found === true) return showOutgoing(chat, { ...out, state: "accepted" });
  showOutgoing(chat, { ...out, action: undefined, ...(found === false ? { state: "refused", reason: NOT_THERE } : { state: "unsure", reason: found ? NOT_THERE_YET : CANT_SAY }) });
}
const putBack = (item: Queued, e: unknown): Queued => {
  const operation = unanswered(e) ?? item.operation;
  return operation ? { ...item, operation, at: unanswered(e) ? Date.now() : item.at, returned: true } : item;
};

// Web: the cloud has a message whose send had no clear answer. It leaves the queue and the composer, except for what the user changed.
onSent((sessionId, confirmed) => {
  if (!confirmed) return;
  const { operation, taskId, seq } = confirmed;
  const out = get().views[sessionId]?.outgoing;
  // The message that this one is an edited version of: from now on it is stored like that.
  if (out?.edits?.operation === operation) showOutgoing(sessionId, { ...out, edits: undefined, sent: { taskId, seq, text: out.edits.text ?? "", state: "draft" } });
  if (out?.operation === operation && confirmed.queued) showOutgoing(sessionId, null);
  else if (out?.operation === operation) {
    const next: Outgoing = { ...out, state: "accepted", ...(seq ? { seq } : {}) };
    showOutgoing(sessionId, arrived({ ...get().views[sessionId], outgoing: next }) ? null : next);
    // Known only after its turn had ended: what waited behind it goes on.
    if (lastTurn(get().views[sessionId].transcript).since === null) setTimeout(() => actions.flushQueue(sessionId), 0);
  }
  const view = get().views[sessionId];
  if (view?.queued.some((q) => q.operation === operation)) set({ views: { ...get().views, [sessionId]: { ...view, queued: view.queued.filter((q) => q.operation !== operation) } } });
  const sent = get().sentDrafts[sessionId];
  if (sent?.pending?.operation !== operation) return;
  const { text = "", images = [] } = sent.pending;
  // Not in the composer right now, but undo or a refusal can bring it back.
  if (sent.state === "cleared" || sent.state === "sending") return markSent(sessionId, { taskId, seq, text, state: sent.state });
  const composer = get().drafts[sessionId] ?? "";
  const [message, typed] = sent.state === "reading" ? [sent.held ?? "", composer] : [composer, ""];
  // After a reload a message that was sent before is not in `held`, only what the user wrote besides it.
  const rest = sent.state === "reading" && inComposer(sent) === "draft" ? message : withoutSent(message, text);
  set({ drafts: { ...get().drafts, [sessionId]: [rest ?? message, typed].filter((t) => t.trim()).join("\n\n") } });
  if (images.length) actions.setAttachments(sessionId, (get().attachments[sessionId] ?? []).filter((path) => !images.includes(path)));
  markSent(sessionId, rest === null ? { taskId, seq, text, state: "draft" } : undefined);
});

// ---- Cloud: the choice of a task's model ----

let choices = 0;
function setChoice(sessionId: string, choice: ModelChoice | undefined) {
  if (choice) set({ modelChoices: { ...get().modelChoices, [sessionId]: choice } });
  else if (get().modelChoices[sessionId]) set({ modelChoices: without(get().modelChoices, [sessionId]) });
}
const modelOf = (sessionId: string) => cloudModel(get(), get().workspaces.find((w) => get().sessions[w.id]?.some((x) => x.id === sessionId))?.id ?? "", sessionId);
const modelGone = (sessionId: string) => isCloudSession(sessionId) && modelOf(sessionId).gone;

// The message that waits is exactly what the user sent, in the chat they are looking at. Anything else gives it up, at the moment it changes.
useStore.subscribe((s) => {
  for (const [id, choice] of Object.entries(s.modelChoices)) {
    const refused = s.views[id]?.outgoing?.state === "refused" ? s.views[id].outgoing!.operation : undefined;
    const open = s.page === "workspace" && s.selectedSession[s.selectedWorkspace ?? ""] === id;
    const { held } = choice;
    if (held && !(open && (held.operation ? held.operation === refused : held.text === s.drafts[id] && held.images === s.attachments[id]))) return setChoice(id, choice.state === "saving" ? { ...choice, held: undefined } : undefined);
    if (choice.state === "failed" && !(s.drafts[id]?.trim() || s.attachments[id]?.length || refused)) return setChoice(id, undefined);
  }
});

/** Web: drafts (chats and their workspaces) whose task turned out to have its chat in the list already, and that chat. */
const movedTo = new Map<string, string>();
export const chatNow = (sessionId: string) => movedTo.get(sessionId) ?? sessionId;

// Web: the draft's message had started a task that is in the list already. Its composer goes there, and `onSent` above takes the message out.
onMoved(({ workspaceId, sessionId }, taskId) => {
  movedTo.set(sessionId, taskId).set(workspaceId, taskId);
  const { views, drafts, sentDrafts, attachments, selectedWorkspace, page, workspaces } = get();
  const sent = sentDrafts[sessionId];
  const { outgoing = null, queued = [] } = views[sessionId] ?? {};
  if (outgoing || queued.length) {
    const chat = views[taskId] ?? newView(false);
    set({ views: { ...views, ...(views[sessionId] ? { [sessionId]: { ...views[sessionId], outgoing: null, queued: [] } } : {}), [taskId]: { ...chat, outgoing: chat.outgoing ?? outgoing, queued: [...queued, ...chat.queued] } } });
  }
  if (!sentDrafts[taskId])
    set({
      drafts: { ...without(drafts, [sessionId]), [taskId]: [drafts[sessionId], drafts[taskId]].filter((t) => t?.trim()).join("\n\n") },
      sentDrafts: { ...without(sentDrafts, [sessionId]), ...(sent ? { [taskId]: sent } : {}) },
      attachments: { ...without(attachments, [sessionId]), [taskId]: [...(attachments[sessionId] ?? []), ...(attachments[taskId] ?? [])] },
    });
  // The user goes on in that chat, instead of losing the open one.
  if (selectedWorkspace !== workspaceId) return;
  if (page === "workspace") actions.selectWorkspace(taskId);
  else if (workspaces.some((w) => w.id === taskId)) set({ selectedWorkspace: taskId });
});

/** Optimistic: it disappears right away, and comes back if archiving fails. */
async function archiveOne(workspaceId: string): Promise<{ deleteAt?: number | null; kept?: string | null; restorable?: boolean } | null> {
  const before = get();
  if (chatRepositoryLost(before, workspaceId)) {
    toast(NO_REPOSITORY, "info");
    return null;
  }
  const ws = before.workspaces.find((w) => w.id === workspaceId);
  const workspaces = before.workspaces.filter((w) => w.id !== workspaceId);
  set({
    workspaces,
    selectedWorkspace: before.selectedWorkspace === workspaceId ? firstListed(workspaces) : before.selectedWorkspace,
  });
  const done = await guard(api.archiveWorkspace(workspaceId).then((answer) => answer ?? {}));
  if (done?.scriptFailed) {
    const name = ws?.title || before.sessions[workspaceId]?.find((x) => x.title)?.title || ws?.name;
    const text = `“${name}” is archived, but its archive script failed: ${done.scriptFailed}`;
    const shown = get().toast?.text;
    // Of several archived at once, every one is named. It stays until it is clicked: what the script should have stopped may still be running.
    set({ toast: { kind: "error", text: shown?.includes("its archive script failed") ? `${shown}\n${text}` : text } });
  }
  if (done || !ws) return done ?? null;
  const back = [ws, ...get().workspaces.filter((w) => w.id !== ws.id)];
  set({ workspaces: IS_WEB ? inOrder(back) : back.sort((a, b) => b.createdAt - a.createdAt) });
  return null;
}

/** Whether the first archiving was explained on this device: of a Cloud chat, and of a workspace of this Mac. */
const ARCHIVE_TOLD = "suneiro.archiveTold";
const ARCHIVE_TOLD_HERE = "suneiro.archiveToldHere";
const toldOnce = (what: string) => {
  try {
    return localStorage.getItem(what) !== null;
  } catch {
    return archiveTold.has(what);
  }
};
const archiveTold = new Set<string>();
const told = (what: string) => {
  archiveTold.add(what);
  try {
    localStorage.setItem(what, "1");
  } catch {
    /* Said again the next time the app starts. */
  }
};

/** What was said about a chat that isn't archived any more goes away, "Undo" with it. */
const forgetNotice = (notice: ArchiveNotice | null, id: string) => (notice?.kind === "archived" && notice.ids.includes(id) ? { archiveNotice: null } : {});

/** A Cloud chat that only this tab has: Suneiro Cloud knows nothing of it. */
export const neverSent = (s: Pick<State, "sessions" | "views">, workspaceId: string) =>
  (s.sessions[workspaceId] ?? []).some(({ id }) => s.views[id]?.cloudConnection?.connected === true && !s.views[id].cloudConnection?.taskId && !s.views[id].transcript.items.length);

/** Puts a workspace that was not in the list, and its chats, into the store. */
async function showWorkspace(ws: Workspace) {
  const sessions = (await guard(api.listSessions(ws.id))) ?? [];
  const s = get();
  const views = { ...s.views };
  for (const x of sessions) views[x.id] ??= newView(false);
  set({
    workspaces: inOrder([ws, ...s.workspaces.filter((w) => w.id !== ws.id)]),
    sessions: { ...s.sessions, [ws.id]: sessions },
    views,
    selectedSession: sessions.length ? { ...s.selectedSession, [ws.id]: sessions[sessions.length - 1].id } : s.selectedSession,
  });
}

/** Phantom couldn't read a stored chat just now (503): nothing is lost, and asking again helps. */
const isArchiveUnavailable = (e: unknown) => (e as { code?: unknown } | null)?.code === "chat_archive_unavailable";
/** The cloud had a fault of its own (5xx), which can be over with the next read. */
const isTemporary = (e: unknown) => isArchiveUnavailable(e) || Number((e as { status?: unknown } | null)?.status) >= 500;

/**
 * Web: the chat's history could not be read. The chat says so, and after a temporary error it is asked for again while it is open: for an
 * unavailable archive without an end, after any other server error `HISTORY_ERROR_TRIES` times in a row. The history and the connection
 * share one read, so its failure can come twice; a try counts when it starts, never when one fails.
 */
function historyFailed(sessionId: string, e: unknown) {
  const view = get().views[sessionId];
  if (!view || view.loaded) return;
  const retry = historyRetries.get(sessionId) ?? { tries: 0, errors: 0 };
  clearTimeout(retry.timer);
  historyRetries.set(sessionId, retry);
  const archive = isArchiveUnavailable(e);
  if (archive) retry.errors = 0;
  const again = isTemporary(e) && retry.errors < HISTORY_ERROR_TRIES;
  if (!archive) usePlanStore.getState().noteError(e, usePlanStore.getState().epoch);
  set({ views: { ...get().views, [sessionId]: { ...view, historyError: again ? "unavailable" : "failed" } } });
  if (!again) return;
  retry.timer = setTimeout(() => {
    const s = get();
    const open = Object.values(s.selectedSession).includes(sessionId) && (sessionId === ROOT_ID ? s.page === "root" : s.sessions[s.selectedWorkspace ?? ""]?.some((x) => x.id === sessionId));
    // A read that is under way says itself how it ends.
    if (!open || historyLoads.has(sessionId)) return;
    retry.tries++;
    if (!archive) retry.errors++;
    void actions.loadHistory(sessionId, true);
  }, historyRetryMs[Math.min(retry.tries, historyRetryMs.length - 1)]);
}

function upsertSession(sessions: Record<string, Session[]>, session: Session): Record<string, Session[]> {
  const list = sessions[session.workspaceId] ?? [];
  const previous = list.find((entry) => entry.id === session.id);
  if (previous) {
    if ((Object.keys(session) as (keyof Session)[]).every((key) => previous[key] === session[key])) return sessions;
    return { ...sessions, [session.workspaceId]: list.map((entry) => entry.id === session.id ? session : entry) };
  }
  return { ...sessions, [session.workspaceId]: [...list, session] };
}

/** Web: the images on their way into a composer. */
let attaching: Promise<unknown> = Promise.resolve();

async function readBlob(sessionId: string, blob: Blob) {
  const data = await new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",", 2)[1] ?? "");
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
  const stored = await guard(IS_WEB ? api.saveCloudImage(sessionId, get().attachments[sessionId]?.length ?? 0, blob.type, data) : api.saveAttachment(blob.type, data));
  if (stored) actions.setAttachments(sessionId, [...(get().attachments[sessionId] ?? []), stored]);
}

export function sessionImagesAllowed(sessionId: string) {
  return !isCloudSession(sessionId) || get().views[sessionId]?.capabilities?.images === true;
}
function cloudRecoveryIdentity(sessionId: string): RecoveryIdentity {
  const state = get();
  const session = Object.values(state.sessions).flat().find((entry) => entry.id === sessionId);
  const workspace = state.workspaces.find((entry) => entry.id === session?.workspaceId);
  if (!session || !workspace || !isCloudWorkspace(workspace) || !state.cloudAccount?.connected) throw new Error("Connect this cloud conversation before resource recovery.");
  return Object.freeze({ workspaceId: workspace.id, sessionId, endpoint: state.cloudAccount.endpoint, subject: state.cloudAccount.subject });
}
function holdCloudRecovery(sessionId: string, pending: "requesting" | "unconfirmed") {
  if (!isCloudSession(sessionId)) return;
  const view = get().views[sessionId];
  if (view) set({ views: { ...get().views, [sessionId]: { ...view, cloudRecoveryHold: true, cloudRecoveryPending: pending } } });
}
function installCloudRecovery(sessionId: string, value: unknown, clearPending = false): RecoveryMetadata {
  const metadata = parseRecoveryMetadata(value);
  const view = get().views[sessionId];
  if (!view) throw new Error("Recovery conversation is no longer open.");
  const folded = foldRecoveryMetadata(view, metadata);
  set({ views: { ...get().views, [sessionId]: { ...view, ...folded, ...(clearPending ? { cloudRecoveryPending: null } : {}) } } });
  return metadata;
}
