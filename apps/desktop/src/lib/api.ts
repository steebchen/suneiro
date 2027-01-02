import type { RecoveryMetadata, RecoveryPreview, RecoveryNativeConfirmation } from "./cloudRecovery";
import { transport } from "./transport";
import type { Pause, TaskFailure, Unsaved } from "./taskFailure";
import type { Phase } from "./cloudStatus";
import type { Asked } from "./transcript";
import type { RemoteEvent } from "./phantomEvents";
import type { RootDraft, RootNoteRow, RootSchedulePaused } from "./root";
import type { ScheduleLimits, TaskSchedule } from "./schedule";
import type { QueueChange, QueueItem } from "./web/messageQueue";

/** Every command goes through the current transport (Tauri on desktop, Phantom on web). */
const invoke = <T,>(command: string, args?: Record<string, unknown>) => transport().invoke<T>(command, args);


/** `visibility` is set by the web app for cloud repositories (private ones need an explicit start commit there). */
export type Repo = { id: string; name: string; path: string; defaultBranch: string; visibility?: "public" | "private"; /** Web: the account no longer has it; its Cloud chats can only be read. */ unavailable?: boolean };

export type Workspace = {
  id: string;
  repoId: string;
  name: string;
  branch: string;
  baseBranch: string;
  path: string;
  /** "creating" | "setting_up" | "ready" | "setup_failed" | "failed" */
  status: string;
  createdAt: number;
  title: string;
  archivedAt: number | null;
  unread: boolean;
  /** Web: when the Cloud chat last did something, as Suneiro Cloud says; its list is sorted by it. */
  lastActivityAt?: number;
  /** Cloud: its last turn, by its ID, ended with a question to the user (`asksOf`). */
  asks?: string | null;
  /** Web: a schedule made this task. */
  schedule?: TaskSchedule;
  /** Archived: when it will be deleted for good. A Cloud chat by Suneiro Cloud, as it says itself; a workspace of this Mac by Suneiro. Null: there is no date. */
  deleteAt?: number | null;
  /** Web, archived chats: false when a Suneiro Cloud that says nothing about its archive won't restore it any more. It can only be read. */
  restorable?: boolean;
};

export type KeptInArchive = { workspaceId: string; kept: string | null; bytes: number | null };

/** A Conductor worktree that can be imported (see core `conductor.rs`). */
export type ConductorWorkspace = {
  /** Stable import key: the worktree's canonical path. */
  key: string;
  repoName: string;
  repoPath: string;
  path: string;
  name: string;
  branch: string;
  baseBranch: string | null;
  title: string;
  lastActivity: number | null;
  archivedInConductor: boolean;
  chats: number;
  /** Suneiro workspace it already exists as. */
  imported: string | null;
};

export type ConductorScan = {
  detected: boolean;
  root: string;
  dbError: string | null;
  workspaces: ConductorWorkspace[];
  unavailable: { path: string; reason: string }[];
};

export type ConductorImportReport = {
  imported: Workspace[];
  skipped: { key: string; reason: string }[];
  scriptsFor: string[];
};

export type Session = {
  id: string;
  workspaceId: string;
  agentId: string;
  acpSessionId: string | null;
  title: string;
  createdAt: number;
  model: string | null;
  effort: string | null;
  parentSessionId: string | null;
};

export type AgentDef = { id: string; name: string; command: string; args: string[] };
export type VerificationRevision = { head: string; fingerprint: string };
export type CheckRun = {
  id: string; workspaceId: string; presetId: string; command: string; cwd: string;
  revision: VerificationRevision;
  status: "running" | "passed" | "failed" | "cancelled";
  log: string; exitCode: number | null; stale: boolean;
};
export type RepoConfig = { scripts: { setup?: string | null; run?: string | null; archive?: string | null }; copy: string[] };

export type Choice = { value: string; name: string; description?: string | null };
/** The model included in Suneiro Cloud, or the user's own key. */
export type Payer = "ploy_ai" | "api_key";
/** What changes with the next turn: `from` is the agent that runs until then, `payer` the other one if it changes, `images`: earlier ones don't go along. */
export type Switching = { from: string; planOff: boolean; payer: Payer | null; images: boolean };
/** `payers`: cloud only, who can pay for this agent's models, the usual one first. */
export type Catalog = { payers?: Payer[]; models: Choice[]; efforts: Choice[]; hasFast: boolean; updatedAt: number };
export type LoadoutEntry = { agent: string; model: string; effort?: string | null };

export type Usage = {
  sessionId: string;
  workspaceId: string;
  repoId: string;
  agent: string;
  model: string;
  ts: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  costUsd: number | null;
  /** reported or estimated; null when unknown (no price set) */
  cost: number | null;
  estimated: boolean;
};

export type Settings = {
  loadout: LoadoutEntry[];
  opencodeModels: string[];
  planByDefault: boolean;
  enabledAgents: string[];
  defaultAgent: string;
  branchPrefix: string;
  workspacesRoot: string;
  editor: string;
  theme: "system" | "light" | "dark";
  renameBranches: boolean;
  /** Send panics and uncaught UI errors (no prompts, chats or files) to the developers. */
  errorReports: boolean;
  maxTabDepth: number;
  chatTabLayout: "horizontal" | "tree";
};

/** An MCP server that Suneiro keeps (docs/MCP.md). Its address and values are never sent back. */
export type McpServer = { id: string; name: string; kind: "http" | "command"; /** the URL's host, or the program */ target: string; /** names of the headers or variables */ values: string[]; enabled: boolean };
/** Null keeps what is saved. */
export type McpServerInput = { id: string | null; name: string; kind: McpServer["kind"]; address: string | null; values: Record<string, string | null> };
/** What an agent has in its own files; `repo` is null for every task. */
export type AgentMcpServers = { agent: string; servers: { name: string; kind: McpServer["kind"]; target: string; repo: string | null; enabled: boolean }[]; unreadable: string[] };

/** One plan limit as the provider reports it; `used` is null when it reports none. */
export type Limit = { key: string; label: string; used: number | null; resetsAt: number | null; out: boolean };
export type Limits = {
  windows: Limit[];
  checkedAt: number | null;
  /** this login has no plan limits, e.g. an API key */
  unavailable: boolean;
  /** past the plan limit and using credits the user pays extra for */
  paid: boolean;
};

/** One login of a subscription provider. Labels only, never a token. */
export type Account = {
  id: string;
  email: string | null;
  organization: string | null;
  plan: string | null;
  /** null until the CLI has been asked once */
  signedIn: boolean | null;
  /** false when the login is billed per use (an API key) */
  subscription: boolean;
  limits: Limits;
};

export type AgentStatus = {
  id: string;
  name: string;
  installed: boolean;
  version: string | null;
  loggedIn: boolean;
  account: string | null;
  installCommand: string;
  loginCommand: string;
  logoutCommand: string;
};

/**
 * Cloud: the whole task's diff that Suneiro Cloud saved during or after a turn, against `base`, the task's start commit (null if that is no
 * full hash). `savedAt`: when the files were read. `afterLastTurn`: it is the last turn's, so no later turn is missing from it.
 * `duringTurn`: its turn was not over yet.
 */
export type SavedChanges = { diff: string; savedAt: number; afterLastTurn: boolean; duringTurn: boolean; base: string | null };

export type ChangedFile = { path: string; status: string; additions: number | null; deletions: number | null };

export type SelectOption = { value: string; name: string; description?: string | null };
export type ConfigOption = {
  id: string;
  name: string;
  description?: string | null;
  category?: string | null;
  type: "select" | "boolean";
  currentValue: string | boolean;
  options?: SelectOption[] | { group: string; name: string; options: SelectOption[] }[];
};

/** Update state from the Tauri layer ("update" event). */
export type UpdateStatus = {
  version: string | null;
  phase: "none" | "available" | "downloading" | "waiting" | "installing";
  /** what "restart when idle" is waiting for */
  activity: { agents: number; workspaces: number };
  /** installing on its own right after launch, without being asked */
  automatic: boolean;
};

/** On github.com, as the GitHub CLI's login on this Mac sees it. `name` is `owner/name`. */
export type GithubRepository = { name: string; private: boolean; canPush: boolean; archived: boolean; description: string | null };
export type Branch = { name: string; remote: boolean; updatedAt: number; subject: string };
export type OpenPr = {
  number: number;
  title: string;
  headRefName: string;
  baseRefName: string;
  author: { login: string } | null;
  isCrossRepository: boolean;
  isDraft: boolean;
  updatedAt: string;
};

/** Web: one private repository's branches or open pull requests from the cloud's ref lookup. */
export type PrivateRefs = {
  defaultBranch: string | null;
  branches: { name: string; sha: string }[];
  pulls: { number: number; title: string; headRef: string; headSha: string; baseRef: string; draft: boolean; crossRepository: boolean }[];
  /** Pages read (100 branches or 50 pull requests each). */
  pages: number;
  /** The repository has more than was read. */
  more: boolean;
};

export type SyncStatus = { ahead: number; behind: number; merging: boolean; conflicts: string[] };

export type PermissionOption = { optionId: string; name: string; kind: string };

/** `name`: how the cloud calls it; null until it said so. */
export type RootModel = { id: string; name: string | null };
/** Web: one thing Root remembers. `source`: the user's own words, or what they allowed on a card; null when the cloud says something else. */
export type RootMemory = { id: string; text: string; kind: "preference" | "project"; projectId: string | null; source: "user" | "task" | null; /** as text */ updatedAt: string };
/** Web: what changes in an entry; `projectId` null is every project. */
export type RootMemoryChange = Partial<Pick<RootMemory, "text" | "kind" | "projectId">>;
/** Web: one of Root's models. `payer`: who pays for it if it isn't included; "other" is one this app doesn't know. `connect`: it answers once the user has connected Claude. */
export type RootModelChoice = { id: string; name: string; payer?: "claude_plan" | "anthropic_key" | "other"; connect?: true };
/** Web: the user's own Claude for Root, as the cloud tells it: never the token or key itself. */
export type RootClaude = { kind: "api_key" | "plan_token"; /** as text */ addedAt: string; state: "connected" | "not_accepted" | "ended"; /** False: only stored. Root isn't there for it, so it can be removed and nothing else. */ inUse?: false };
export type RootModels = { models: RootModelChoice[]; model: RootModel; /** Root can answer with `model`; without that it takes no message. False with `model` in the list: somebody else would pay for it than when it was chosen. */ offered: boolean; /** "Always allow" for Root's messages to the user's tasks (steebchen/phantom, `task.alwaysAllow`). Missing: a cloud from before it, so no switch and no third button. */ alwaysAllow?: RootAlwaysAllow };
/** Mac: Root in Suneiro Cloud, as the core reads it (cloud/root.rs). `alwaysAllow` null: the cloud didn't say. */
export type CloudRootStatus = {
  chatId: string;
  running: boolean;
  models: { models: RootModelChoice[]; selected: string; offered: boolean } | null;
  alwaysAllow: boolean | null;
  pendingRequests: Record<string, any>[];
  /** What a message goes out under; null while a part of it is unknown. It goes back with the message. */
  consent: CloudRootConsent | null;
  modelUnclear: boolean;
};
export type CloudRootConsent = { model: string; /** null: included in Suneiro Cloud */ payer: string | null; alwaysAllow: boolean };
export type CloudRootPage = { kind: "events"; events: RemoteEvent[]; more: boolean; status: CloudRootStatus } | { kind: "ended" };
export type RootAlwaysAllow = { messages: boolean; since?: string };

// Raw ACP session/update payload; the transcript reducer interprets it.
/** A model as a chat names it, with its agent. */
export type ModelRef = { agent: string; model: string; name: string };

export type AcpUpdate = { sessionUpdate: string; [key: string]: any };

export type CoreEvent = (| { type: "cloudRecoveryState"; sessionId: string; state: RecoveryMetadata }
  /** `taskId`: the started cloud task behind this chat (web only, for support details). `planPays`: web, whether the task says that it runs on the model the plan includes; left out when this event doesn't come from the task. */
  | { type: "cloudConnection"; sessionId: string; connected: boolean; error: string | null; taskId?: string; planPays?: boolean }
  | { type: "cloudEvent"; sessionId: string; seq: number; event: CoreEvent }
  | { type: "cloudAccount"; account: CloudAccount }
  | { type: "accounts"; provider: string; accounts: Account[] }
  | { type: "sessionAccount"; sessionId: string; accountId: string }
  | { type: "accountSwitched"; sessionId: string; from: string | null; to: string; limit: string | null; resetsAt: number | null; modelFrom: string | null; modelTo: string | null; ts: number }
  | { type: "modelSwitched"; sessionId: string; from: ModelRef; to: ModelRef; /** Plan was on, and the other agent has none. */ planOff?: true; ts: number }
  /** What the user answered to the agent. Only for an agent that takes over the chat (`handoff.rs`). */
  | { type: "answered"; sessionId: string; about: string; answer: string }
  | { type: "workspaceAdded"; workspace: Workspace }
  | { type: "delegationChanged"; sessionId: string; task: DelegatedTask }
  | { type: "sessionUpdate"; sessionId: string; update: AcpUpdate }
  /** `queuedId`: the entry of the cloud's list (`cloudQueue`) that became this message. */
  | { type: "userMessage"; sessionId: string; text: string; ts: number; images?: string[]; queuedId?: string; /** local chats: it went into the running turn */ steered?: true }
  /** The messages that wait in Suneiro Cloud, and how many it takes; `items` null where it keeps none itself. */
  | { type: "cloudQueue"; sessionId: string; items: QueueItem[] | null; /** The cloud's queue is switched off: what is still in it (`items` is null then). */ held?: QueueItem[]; limit: number | null }
  /** Desktop: the cloud task is paused, or its files are gone (`cloud/pause.rs`); null: it goes on. The store reads it as the web's `sessionState` (`fromPause`). `cause`: the event of its last turn's failure. */
  | { type: "cloudPause"; sessionId: string; taskId: string; pause: Pause | "files_gone" | null; reason: string | null; keptUntil: number | null; cause: { type: string; ts: string; payload: Record<string, unknown> } | null }
  /** Cloud: one of the commands that end in a pull request was taken, or has finished. A result can come with an error: then its work is done and only something after it failed. */
  | { type: "workspaceCommand"; sessionId: string; commandId: string; operation: "commit" | "push" | "pr"; phase: "queued" | "done"; result?: { revision?: string; contentHash?: string; branch?: string; url?: string; number?: number }; error?: { code: string; url?: string; number?: number } }
  /** Cloud: what the task says of its pull request, and until when its machine is there at the latest (ms). */
  | { type: "cloudTask"; sessionId: string; taskId: string; /** the last turn, if it ended with a question */ asks?: string; repositoryId: string; publish: { branch: string; available: boolean; reason?: string } | null; executionExpiresAt: number | null; /** Nothing runs in it any more. */ ended: boolean; /** The machine it runs on, by the ID in the capabilities. Not there: the cloud doesn't say. */ machineSize?: string; /** Who pays for its model. */ payer?: Payer; /** The user's choice of another model waits for the next turn. */ switching?: Switching }
  /** Cloud, a chat that hasn't started: the machine picked for its task; null: the account's default. */
  | { type: "cloudMachine"; sessionId: string; size: string | null }
  | { type: "checkpoint"; sessionId: string; commit: string }
  | { type: "checkpointRestored"; sessionId: string; commit: string; undo: string | null; ts: number }
  /** `failure`: why a cloud task stopped (web only; the desktop core sends plain text). `unanswered`: web, what the agent had asked and got no answer to. `waiting`: web, the steps that waited for a permission. */
  | { type: "turnEnd"; sessionId: string; stopReason: string; ts: number; failure?: TaskFailure; unanswered?: Asked[]; waiting?: string[]; /** Chats on this Mac: the core stopped the turn for a message that goes out in its place, and the user pressed no Stop. */ forMessage?: boolean; /** Web: how long the turn waited for the user, in milliseconds. */ waited?: number }
  /** `ended`: web, whether the cloud task takes no more messages; left out when this event doesn't say. */
  /** `phase`: cloud chats, what the cloud says about the task, for the line below the last message (lib/cloudStatus.ts). */
  | { type: "sessionState"; sessionId: string; state: string; error: string | null; failure?: TaskFailure; ended?: boolean; /** Web, only from the task itself: it is paused, and can go on or may. */ pause?: Pause | null; /** ... and why, as the cloud says it (`pauseText`); with `task_ended` also from the event that tells of it. */ pauseReason?: string; /** ... and until when its files are there (ms). */ keptUntil?: number; phase?: Phase; unanswered?: Asked[]; waiting?: string[] }
  /**
   * Cloud chats: a message without a clear answer. `checking`: the cloud is asked for it by its key. `missing`: the cloud doesn't have it (yet).
   * From the desktop core also `found`: the cloud has it, and `unsure`: nobody can say, with the message itself for a chat that doesn't show it
   * any more (after a restart). `seen`: desktop, the last event that can't be this message.
   */
  | { type: "messageLookup"; sessionId: string; operation: string; state: "checking" | "missing" | "found" | /** Web: the cloud had it, in a Root chat that was deleted since */ "deleted"; seen?: number; /** Web: it can't arrive any more. */ final?: true; /** Desktop, found: it waits in the cloud's list, so the chat doesn't have it yet. */ queued?: true }
  | { type: "messageLookup"; sessionId: string; operation: string; state: "unsure"; seen: number; text: string; images: string[] }
  /** Web, Root's chat: its model is another one now, or can't answer any more. */
  /** Web, Root: "Always allow" for messages to tasks was switched on or off; `by: "root"` only ever off, when the user told Root to stop. */
  | { type: "rootAlwaysAllow"; sessionId: string; on: boolean; by: "user" | "root" }
  | { type: "rootModel"; sessionId: string; change: "changed" | "gone"; model: RootModel; /** With "gone", whether it was the user's Claude connection that was missing. Not there: the cloud didn't say. */ needsClaude?: boolean }
  /** Web, Root's chat: what a task told Root. */
  | { type: "rootNote"; sessionId: string; note: RootNoteRow }
  | { type: "rootSchedulePaused"; sessionId: string; schedule: RootSchedulePaused }
  /** Web, Root's chat: Root remembers this from now on, or no longer. `text` null: it went with a chat that was deleted. */
  | { type: "rootMemory"; sessionId: string; id: string; change: "saved"; text: string | null }
  | { type: "rootMemory"; sessionId: string; id: string; change: "removed" }
  /** Web, Root's chat: from here on Root works from a summary of the rows above (`compacted`), or without them (`reset`). */
  | { type: "rootSummary"; sessionId: string; change: "compacted" | "reset" }
  /** Web: an inert record of a request; never place it in the pending queue. */
  | { type: "rootCard"; sessionId: string; requestId: string; schema: unknown }
  | { type: "rootRemoved"; sessionId: string; rows: CoreEvent[] }
  /** Web, Root's chat: what it is writing, the whole text so far; null when that is over. Never stored: only the rows of the turn count. */
  | { type: "rootDraft"; sessionId: string; draft: RootDraft | null }
  /** Web: the models Root can use and the one it has; null where the cloud offers no choice. */
  | { type: "rootModels"; state: RootModels | null }
  /** Web: Root's chat was deleted, and this is the new, empty one. `elsewhere`: this tab didn't ask for it. */
  | { type: "rootReplaced"; session: Session; elsewhere: boolean }
  /** Web: Suneiro Cloud has no Root for this account any more. */
  | { type: "rootGone" }
  | { type: "sessionConfig"; sessionId: string; configOptions: ConfigOption[] }
  | { type: "sessionCapabilities"; sessionId: string; capabilities: SessionCapabilities }
  | { type: "sessionTitle"; sessionId: string; title: string }
  | { type: "sessionAdded"; session: Session }
  | { type: "sessionChanged"; session: Session }
  | { type: "sessionHierarchyChanged"; sessionId: string; parentSessionId: string | null }
  | { type: "sessionRemoved"; sessionId: string; workspaceId: string }
  | { type: "sessionMode"; sessionId: string; plan: boolean }
  | { type: "usage"; sessionId: string; usage: Usage }
  /** `askedAt`, `expiresAt`: web, when the task was asked this and how long it waits for the answer. */
  | { type: "permissionRequest"; sessionId: string; requestId: string; toolCall: any; options: PermissionOption[] | null; askedAt?: number; expiresAt?: number }
  | { type: "permissionResolved"; sessionId: string; requestId: string }
  | {
      type: "question";
      sessionId: string;
      requestId: string;
      message: string;
      schema: any;
      toolCallId: string | null;
      autoResolveMs: number | null;
      askedAt?: number;
      expiresAt?: number;
    }
  | { type: "questionResolved"; sessionId: string; requestId: string }
  /** Cloud chats: the changes made after `since` could not be saved (null: the cloud names no time), and why; a later save worked, so none are missing. `failure`: web, with the task ID for support. */
  | ({ type: "changesMissing"; sessionId: string; failure?: TaskFailure } & Unsaved)
  | { type: "changesSaved"; sessionId: string }
  /** Cloud: a pause cost files, and the turn goes on. `message`: the cloud's own words, never shown but through `filesAfterPause`. */
  | { type: "filesAfterPause"; sessionId: string; message: string | null; compared: boolean | null }
  /** Cloud: a new diff of the whole task is stored (`api.cloudSavedChanges`). One with the same changes as before comes without this. */
  | { type: "changesStored"; sessionId: string }
  | { type: "verificationChanged"; workspaceId: string; run: CheckRun }
  | { type: "workspaceStatus"; workspaceId: string; status: string }
  /** The chat no longer exists in Suneiro Cloud. `elsewhere`: this tab didn't ask for it. */
  | { type: "workspaceDeleted"; workspaceId: string; sessionIds: string[]; elsewhere: boolean; /** it was archived, and its deletion date has passed */ fromArchive?: boolean }
  | { type: "workspaceTitle"; workspaceId: string; title: string }
  /** Web: the Cloud chat's new place in the list. */
  | { type: "workspaceActivity"; workspaceId: string; at: number }
  /** Web: for a task whose chat isn't open, too, and for Root's own chat. */
  | { type: "workspaceAsks"; workspaceId: string; asks: string | null }
  | { type: "workspaceSchedule"; workspaceId: string; schedule: TaskSchedule | undefined }
  /** What Suneiro Cloud says about an archived chat. `restorable`: web. */
  | { type: "workspaceArchive"; workspaceId: string; archivedAt: number | null; deleteAt: number | null; restorable?: boolean }
  /** Web: the account's repositories changed, or which of them it can still use. */
  | { type: "cloudRepositories"; repos: Repo[] }
  /** Web: whether Suneiro Cloud runs tasks at all right now, each time it says what it offers. */
  | { type: "cloudTasks"; closed: boolean; /** null: a cloud without schedules */ schedules?: ScheduleLimits | null; /** what capabilities say about the agents and their models */ agents?: unknown; /** and about the deletion of archived chats */ archiveDays?: number | null; /** and about the machines */ machineSizes?: unknown }
  /** `baseBranch`: web, once the repository's default branch is known. */
  | { type: "workspaceBranch"; workspaceId: string; branch: string; baseBranch?: string }
  /** `refused`: GitHub no longer tells, so what was known before is gone. */
  | { type: "workspacePr"; workspaceId: string; pr: PrStatus | null; refused?: boolean }
  | { type: "scriptOutput"; workspaceId: string; data: string }
  | { type: "chrome"; status: ChromeStatus | null }
  | { type: "rootStatus"; held: number }
  | { type: "inboxUpdated"; item: InboxItem }
  | { type: "inboxResolved"; id: string }
  | { type: "repoControlsChanged"; repoId: string; controls: RepoControls }) & { cloudSeq?: number };

/** The one chat that may use Chrome right now. */
export type ChromeStatus = {
  sessionId: string;
  phase: "waiting" | "shared" | "approval";
  /** site of the shared tab */
  origin: string | null;
  /** why the last share ended */
  notice: string | null;
  /** false until the agent has started with its Chrome tools, with the user's next message */
  ready: boolean;
};
export type ChromeInfo = { available: boolean; extensionUrl: string | null; status: ChromeStatus | null };

export type PrStatus = {
  number: number;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  title: string;
  isDraft: boolean;
  mergeable: string;
  mergeStateStatus: string;
  headRefName?: string;
  statusCheckRollup: { name?: string; context?: string; status?: string; conclusion?: string; state?: string }[];
};
export type InboxItem = { id: string; sessionId: string; workspaceId: string; repoId: string; kind: string; message: string; createdAt: number; resolved: boolean };
export type RepoControls = { maxConcurrent: number; paused: boolean; warningUsd: number | null; stopUsd: number | null; spendSince: number };
export type ResourceUsage = { sessions: number; running: number; turns: number; inputTokens: number; cachedTokens: number; outputTokens: number; reportedUsd: number; estimatedUsd: number; unknownTurns: number };

type Unsent = { outcome: "refused" | "unclear" | "stopped"; message: string; operation?: string; missing?: boolean; /** an image of it was changed or deleted, so it can't be sent again */ imageLost?: boolean; /** refused: about the messages that wait in the cloud, or why a paused task doesn't go on */ code?: string; details?: Record<string, unknown> };
/**
 * Desktop: a cloud message that the core couldn't send (`cloud/send.rs`). Without an `operation` it was refused, otherwise only the cloud can say, asked by that key.
 * Or, in a chat on this Mac, one sent now that the user's Stop took back (`TakenBack` in `agent.rs`).
 */
class UnsentError extends Error {
  readonly definite: boolean;
  readonly operation?: string;
  readonly missing?: boolean;
  readonly imageLost?: boolean;
  readonly stopped: boolean;
  readonly code?: string;
  readonly details?: Record<string, unknown>;
  constructor({ outcome, message, operation, missing, imageLost, code, details }: Unsent) {
    super(message);
    this.definite = outcome === "refused";
    this.stopped = outcome === "stopped";
    Object.assign(this, outcome === "unclear" ? { operation, missing, imageLost } : { code, details, ...(code ? { name: "PhantomError" } : {}) });
  }
  /** Toasts show the core's sentence. */
  toString() {
    return this.message;
  }
}
const unsent = (e: unknown): never => {
  throw typeof (e as Unsent | null)?.outcome === "string" ? new UnsentError(e as Unsent) : e;
};

/** Desktop: why something with a waiting message didn't work (`QueueProblem` in `cloud/queue.rs`), as the web's error with the same fields. */
const queueProblem = (e: unknown): never => {
  const { message, ...said } = (e ?? {}) as { message?: unknown };
  throw e instanceof Error || typeof message !== "string" ? e : Object.assign(new Error(message), said);
};

export const api = {
  mcpServers: () => invoke<McpServer[]>("mcp_servers"),
  saveMcpServer: (server: McpServerInput) => invoke<McpServer[]>("save_mcp_server", { server }),
  enableMcpServer: (id: string, enabled: boolean) => invoke<McpServer[]>("enable_mcp_server", { id, enabled }),
  removeMcpServer: (id: string) => invoke<McpServer[]>("remove_mcp_server", { id }),
  /** Desktop only. */
  agentMcpServers: () => invoke<AgentMcpServers[]>("agent_mcp_servers"),
  cloudRecoveryPreview: (workspaceId: string) => invoke<RecoveryPreview>("cloud_recovery_preview", { workspaceId }),
  cloudRequestRecovery: (workspaceId: string, request: RecoveryNativeConfirmation) => invoke<RecoveryMetadata>("cloud_request_recovery", { workspaceId, request }),
  cloudRecoveryStatus: (workspaceId: string) => invoke<RecoveryMetadata>("cloud_recovery_status", { workspaceId }),
  /**
   * Desktop: gives up a message without a clear answer that can't be sent again, after asking the cloud for it. Returns its images that are
   * still as they were, or null when the cloud has the message. Throws the reason, for the user, when it can't be given up.
   */
  cloudGiveUp: (sessionId: string, operation: string) => invoke<string[] | null>("cloud_give_up", { sessionId, operation }),
  cloudCommand: (workspaceId: string, commandId: string) => invoke<unknown>("cloud_command", { workspaceId, commandId }),
  cloudWorkspaceState: (workspaceId: string) => invoke<unknown>("cloud_workspace_state", { workspaceId }),
  /** Web: null when Suneiro Cloud has none (or doesn't save any). */
  cloudSavedChanges: (workspaceId: string) => invoke<SavedChanges | null>("cloud_saved_changes", { workspaceId }),
  cloudWorkspaceOperation: (workspaceId: string, request: CloudWorkspaceRequest) => invoke<unknown>("cloud_workspace_operation", { workspaceId, request }),
  /** One step of a pull request, sent once under the app's own key (`operation`) and then watched until it ends. Only an answer that nobody can use throws. */
  cloudPublishStep: (workspaceId: string, request: CloudWorkspaceRequest, operation: string) => invoke<PublishOutcome>("cloud_publish_step", { workspaceId, request, operation }),
  /** Reads the task's events to their end. Throws when Suneiro Cloud can't say. */
  cloudPublishCheck: (workspaceId: string) => invoke<PublishCheck>("cloud_publish_check", { workspaceId }),
  /** What the cloud was asked with one command, and what became of it. `wait`: once it has ended. */
  cloudPublishCommand: (workspaceId: string, commandId: string, wait = false) => invoke<PublishCommand>("cloud_publish_command", { workspaceId, commandId, wait }),
  cloudCheckpoints: (workspaceId: string) => invoke<unknown>("cloud_checkpoints", { workspaceId }),
  configureCloudSession: (sessionId: string, agentId: string, model: string | null = null, effort: string | null = null) => invoke<Session>("configure_cloud_session", { sessionId, agentId, model, effort }),
  /** The machine new cloud tasks get; the answer has `machineSizes` as the capabilities do. */
  cloudSetMachineSize: (size: string) => invoke<unknown>("cloud_set_machine_size", { size }),
  /** The machine for this chat's task only, before it starts; null: the default. The cloud isn't asked. */
  cloudPickMachine: (sessionId: string, size: string | null) => invoke<void>("cloud_pick_machine", { sessionId, size }),
  cloudBootstrap: () => invoke<CloudConfig>("cloud_bootstrap"),
  cloudBeginRepositoryConnection: (permissions: CloudRepositoryPermission[], ttlSeconds: number | null = null) => invoke<unknown>("cloud_begin_repository_connection", { permissions, ttlSeconds }),
  cloudRepositoryConnection: (consentId: string) => invoke<unknown>("cloud_repository_connection", { consentId }),
  cloudRegisterPublicRepository: (url: string) => invoke<unknown>("cloud_register_public_repository", { url }),
  cloudRepositoryAccess: (repoId: string) => invoke<unknown>("cloud_repository_access", { repoId }),
  cloudConnectRepository: (repoId: string) => invoke<string>("cloud_connect_repository", { repoId }),
  createRelatedCloudWorkspace: (parentSessionId: string, relation: "child" | "sibling", agentId: string | null = null, model: string | null = null, effort: string | null = null) => invoke<Workspace>("create_related_cloud_workspace", { parentSessionId, relation, agentId, model, effort }),
  /** `recent` (web): only the chats with the latest activity. `unfollowed`: and only if one runs whose events this tab doesn't read. */
  cloudRefresh: (recent?: boolean, unfollowed?: boolean) => invoke<void>("cloud_refresh", recent ? { recent, ...(unfollowed ? { unfollowed } : {}) } : undefined),
  cloudConnections: () => invoke<CloudConnections>("cloud_connections"),
  cloudConnectProvider: (family: CloudFamily, provider: "anthropic" | "openai", apiKey: string) => invoke<{ connection: CloudProviderConnection }>("cloud_connect_provider", { family, provider, apiKey }),
  cloudDisconnectProvider: (family: CloudFamily) => invoke<void>("cloud_disconnect_provider", { family }),
  cloudConfig: () => invoke<CloudConfig>("cloud_config"),
  saveCloudConfig: (config: CloudConfig) => invoke<void>("save_cloud_config", { config }),
  cloudAccount: () => invoke<CloudAccount>("cloud_account"),
  /** Web: asks for the session again if Suneiro Cloud couldn't say at the start whether there is one. */
  cloudResume: () => invoke<void>("cloud_resume"),
  cloudConnectKey: (apiKey: string) => invoke<CloudAccount>("cloud_connect_key", { apiKey }),
  /** Mac: the page to open in the browser; `cloudFinishSignIn` waits for its answer. */
  cloudBeginSignIn: (create: boolean) => invoke<{ id: string; url: string }>("cloud_begin_sign_in", { create }),
  cloudFinishSignIn: (id: string) => invoke<CloudAccount>("cloud_finish_sign_in", { id }),
  cloudCancelSignIn: (id: string) => invoke<void>("cloud_cancel_sign_in", { id }),
  /** Web: these leave for the deployment's hosted pages. */
  cloudSignIn: () => invoke<CloudAccount>("cloud_sign_in"),
  cloudSignUp: () => invoke<void>("cloud_sign_up"),
  cloudForgotPasswordUrl: () => invoke<string>("cloud_forgot_password_url"),
  cloudSignOut: () => invoke<void>("cloud_sign_out"),
  /** `fresh` (web): ask Suneiro Cloud again instead of answering from what this tab already read. */
  cloudCapabilities: (fresh = false) => invoke<unknown>("cloud_capabilities", fresh ? { fresh } : undefined),
  /** Web: the hosted checkout for a plan, and the hosted page to manage an existing subscription. */
  cloudBillingCheckout: (planId: string) => invoke<string>("cloud_billing_checkout", { planId }),
  cloudBillingPortal: () => invoke<string>("cloud_billing_portal"),
  /** Web: the text of a message already sent, or null when it can't be read any more. */
  cloudSentMessage: (taskId: string, seq: number) => invoke<string | null>("cloud_sent_message", { taskId, seq }),
  /**
   * Web, after a reload: whether the cloud has the message that was sent under this key without a clear answer, its request open until `at`.
   * `not-yet`: it can still arrive, and `messageLookup` says when it can't any more. Throws when the cloud can't say.
   */
  cloudMessageSent: (sessionId: string, operation: string, text?: string, at?: number) => invoke<boolean | "not-yet">("cloud_message_sent", { sessionId, operation, text, at }),
  /** Web: keep (or stop keeping) this tab's unsent drafts while the user is on a hosted page. */
  cloudKeepDrafts: (keep: boolean) => invoke<void>("cloud_keep_drafts", { keep }),
  /** Web: connecting a repository is over, or is being begun anew. `release`: what was kept for the way back isn't needed any more. */
  cloudEndConnection: (release: boolean) => invoke<void>("cloud_end_connection", { release }),
  /**
   * Web, private repositories only: `revision` is an explicit commit to start from;
   * `expectedRevision` is the head the picker showed for `branch`/`pr` (refused if it moved).
   */
  createCloudWorkspace: (repoId: string, branch: string | null = null, pr: number | null = null, revision: string | null = null, expectedRevision: string | null = null) =>
    invoke<Workspace>("create_cloud_workspace", { repoId, branch, pr, ...(revision ? { revision } : {}), ...(expectedRevision ? { expectedRevision } : {}) }),
  /** Web: a connected private repository's branches or open pull requests (names and SHAs only). */
  privateRepositoryRefs: (repoId: string, kind: "branches" | "pulls", pages?: number) => invoke<PrivateRefs>("private_repository_refs", { repoId, kind, ...(pages ? { pages } : {}) }),
  inbox: () => invoke<InboxItem[]>("supervision_inbox"),
  dismissInbox: (id: string) => invoke<void>("dismiss_inbox", { id }),
  claimNotification: (id: string) => invoke<boolean>("claim_notification", { id }),
  repoControls: (repoId: string) => invoke<RepoControls>("repo_controls", { repoId }),
  saveRepoControls: (repoId: string, controls: RepoControls) => invoke<void>("save_repo_controls", { repoId, controls }),
  repoResources: (repoId: string) => invoke<ResourceUsage>("repo_resources", { repoId }),
  subtreeResources: (sessionId: string) => invoke<ResourceUsage>("subtree_resources", { sessionId }),
  subscribe: (onEvents: (events: CoreEvent[]) => void) => transport().subscribe(onEvents),
  delegateTask: (sessionId: string, request: DelegationRequest) => invoke<DelegatedTask>("delegate_task", { sessionId, request }),
  delegationTasks: (sessionId: string) => invoke<DelegatedTask[]>("delegation_tasks", { sessionId }),
  delegationMessages: (sessionId: string) => invoke<DelegationMessage[]>("delegation_messages", { sessionId }),
  delegationSend: (sessionId: string, taskId: string, message: string) => invoke<void>("delegation_send", { sessionId, taskId, message }),
  delegationCancel: (sessionId: string, taskId: string) => invoke<DelegatedTask>("delegation_cancel", { sessionId, taskId }),
  delegationFinish: (sessionId: string, taskId: string, report: string) => invoke<DelegatedTask>("delegation_finish", { sessionId, taskId, report }),
  listAgents: () => invoke<AgentDef[]>("list_agents"),
  /** The user's one Root chat (created on first call) and how many notes wait for the user to write to it. */
  rootChat: () => invoke<{ session: Session; held: number } | null>("root_chat"),
  /** Mac: Root in Suneiro Cloud, never the one of `rootChat`. null: this account has none. `unclear`: a message without a clear answer; `settled`: how the last one ended that has one. */
  cloudRootOpen: () => invoke<{ id: string; status: CloudRootStatus; unclear: { operation: string; text: string } | null; settled: { operation: string; /** null: the cloud has it */ refused: string | null } | null } | null>("cloud_root_open"),
  cloudRootRead: (view: string) => invoke<CloudRootPage>("cloud_root_read", { view }),
  /** `operation`: the message's key. `again`: it has no clear answer yet. */
  cloudRootSend: (view: string, text: string, seen: CloudRootConsent, operation: string, again: boolean) => invoke<void>("cloud_root_send", { view, text, seen, operation, again }),
  cloudRootLookup: (view: string, operation: string) => invoke<{ state: "sent" | "missing" | "lost" } | { state: "refused"; message: string }>("cloud_root_lookup", { view, operation }),
  cloudRootModel: (view: string, model: string, payer: string | null) => invoke<void>("cloud_root_model", { view, model, payer }),
  /** Web: the model Root answers with from the next message on. */
  setRootModel: (model: string) => invoke<void>("set_root_model", { model }),
  setRootAlwaysAllow: (on: boolean) => invoke<void>("set_root_always_allow", { on }),
  /** Web: deletes Root's chat for good; resolves once it is gone and the new one is there (`rootReplaced`). */
  deleteRootChat: () => invoke<void>("delete_root_chat"),
  /** Web: what Root remembers, the newest first. */
  rootMemories: () => invoke<RootMemory[]>("root_memories"),
  /** Web: `/v1/schedules` and what is below it. Every change has a key; the same key again changes nothing more. */
  schedules: <T>(method: string, path: string, body?: unknown, key?: string) => invoke<T>("cloud_schedules", { method, path, body, key }),
  addRootMemory: (text: string, projectId: string | null) => invoke<RootMemory>("add_root_memory", { text, projectId }),
  changeRootMemory: (id: string, change: RootMemoryChange) => invoke<RootMemory>("change_root_memory", { id, change }),
  /** Resolves once the entry is gone, also if it was before. */
  removeRootMemory: (id: string) => invoke<void>("remove_root_memory", { id }),
  /** All of them. Chats stay. */
  clearRootMemory: () => invoke<void>("clear_root_memory"),
  /** Web: the user's own Claude for Root, null without one; `allowed` false: this account can't connect one, so nothing says that it could. */
  rootClaude: () => invoke<{ allowed: boolean; claude: RootClaude | null }>("root_claude"),
  /** Web: takes the place of the one before. Nobody keeps `secret` after this call. */
  connectRootClaude: (kind: RootClaude["kind"], secret: string) => invoke<RootClaude>("connect_root_claude", { kind, secret }),
  /** Web: resolves once there is none, also if there was none before. */
  disconnectRootClaude: () => invoke<void>("disconnect_root_claude"),
  /** Web: the workspace and chat that show a cloud task, or null when it is gone. The chat may be archived. */
  findTask: (taskId: string) => invoke<{ workspaceId: string; sessionId: string } | null>("find_task", { taskId }),
  listRepos: () => invoke<Repo[]>("list_repos"),
  addRepo: (path: string) => invoke<Repo>("add_repo", { path }),
  recentProjects: () => invoke<{ path: string; name: string; lastUsed: number }[]>("recent_projects"),
  conductorScan: () => invoke<ConductorScan>("conductor_scan"),
  conductorImport: (keys: string[], history: boolean) => invoke<ConductorImportReport>("conductor_import", { keys, history }),
  /** Desktop: what the GitHub CLI's login can open: own, shared and organizations' repositories, private ones too. */
  githubRepositories: () => invoke<GithubRepository[]>("github_repositories"),
  /** Desktop: why pull requests can't be read (gh missing, signed out or refused); null when that isn't it. */
  githubProblem: (workspaceId: string) => invoke<string | null>("github_problem", { workspaceId }),
  cloneRepo: (spec: string) => invoke<Repo>("clone_repo", { spec }),
  /** Mac: why archived workspaces of this Mac stay, and how many bytes their folders take. */
  keptInArchive: () => invoke<KeptInArchive[]>("kept_in_archive"),
  /** Mac: the folders of a repository's archived workspaces, which stay when it is removed. */
  archivedFolders: (repoId: string) => invoke<string[]>("archived_folders", { repoId }),
  removeRepo: (repoId: string) => invoke<void>("remove_repo", { repoId }),
  reorderRepos: (repoIds: string[]) => invoke<void>("reorder_repos", { repoIds }),
  listWorkspaces: () => invoke<Workspace[]>("list_workspaces"),
  createWorkspace: (repoId: string) => invoke<Workspace>("create_workspace", { repoId }),
  createWorkspaceFrom: (repoId: string, branch: string | null, pr: number | null) =>
    invoke<Workspace>("create_workspace_from", { repoId, branch, pr }),
  /** Desktop: `fetch` asks origin first; without it the list is as of the last fetch. */
  listBranches: (repoId: string, fetch?: boolean) => invoke<Branch[]>("list_branches", fetch ? { repoId, fetch } : { repoId }),
  openPrs: (repoId: string) => invoke<OpenPr[]>("open_prs", { repoId }),
  listAllWorkspaces: () => invoke<Workspace[]>("list_all_workspaces"),
  restoreWorkspace: (workspaceId: string) => invoke<Workspace>("restore_workspace", { workspaceId }),
  /**
   * `scriptFailed`: the project's archive script failed, with the last thing it said. The workspace is archived anyway.
   * `deleteAt`: as in `Workspace`. `kept`: why a workspace of this Mac isn't deleted (lib/archive.ts). `restorable`: web, as in `Workspace`.
   */
  archiveWorkspace: (workspaceId: string) => invoke<{ scriptFailed?: string | null; deleteAt?: number | null; kept?: string | null; restorable?: boolean } | null>("archive_workspace", { workspaceId }),
  /** Web: deletes the Cloud chat for good; resolves only once it is gone. */
  deleteCloudChat: (workspaceId: string) => invoke<void>("delete_cloud_chat", { workspaceId }),
  /** Web: drops attached images that will not be sent. */
  discardAttachments: (paths: string[]) => invoke<void>("discard_attachments", { paths }),
  repoConfig: (workspaceId: string) => invoke<RepoConfig>("repo_config", { workspaceId }),
  repoSettings: (repoId: string) =>
    invoke<{ config: RepoConfig; file: { name: string; config: RepoConfig } | null }>("repo_settings", { repoId }),
  saveRepoSettings: (repoId: string, config: RepoConfig) => invoke<void>("save_repo_settings", { repoId, config }),
  listSessions: (workspaceId: string) => invoke<Session[]>("list_sessions", { workspaceId }),
  createSession: (workspaceId: string, agentId: string, model?: string | null, effort?: string | null) =>
    invoke<Session>("create_session", { workspaceId, agentId, model: model ?? null, effort: effort ?? null }),
  usage: (since = 0) => invoke<Usage[]>("usage", { since }),
  modelCatalogs: () => invoke<Record<string, Catalog>>("model_catalogs"),
  refreshCatalog: (agentId: string) => invoke<Catalog>("refresh_catalog", { agentId }),
  connectSession: (sessionId: string) => invoke<void>("connect_session", { sessionId }),
  createChildSession: (parentSessionId: string, workspaceId: string, agentId: string, model?: string | null, effort?: string | null) =>
    invoke<Session>("create_child_session", { parentSessionId, workspaceId, agentId, model: model ?? null, effort: effort ?? null }),
  createSiblingSession: (siblingSessionId: string, workspaceId: string, agentId: string, model?: string | null, effort?: string | null) =>
    invoke<Session>("create_sibling_session", { siblingSessionId, workspaceId, agentId, model: model ?? null, effort: effort ?? null }),
  detachSession: (sessionId: string) => invoke<Session>("detach_session", { sessionId }),
  deleteSession: (sessionId: string) => invoke<void>("delete_session", { sessionId }),
  sessionEvents: (sessionId: string) => invoke<CoreEvent[]>("session_events", { sessionId }),
  /** `operation`: cloud chats, the message's Idempotency-Key, the same each time it is sent. `goesOn`: the chat says that the task is paused. The core sends it only if it still is; the web's transport knows by itself. */
  sendPrompt: (sessionId: string, text: string, images: string[] = [], operation?: string, goesOn = false) => invoke<{ queued: boolean } | undefined | void>("send_prompt", { sessionId, text, images, ...(operation ? { operation } : {}), ...(goesOn ? { goesOn } : {}) }).catch(unsent),
  steer: (sessionId: string, text: string, images: string[] = []) =>
    invoke<"injected" | "interrupted" | "sent">("steer", { sessionId, text, images }).catch(unsent),
  /** A cloud with `features.messageQueue` (lib/web/queueActions.ts). `again`: it was sent before, without a clear answer. */
  queueMessage: (sessionId: string, text: string, images: string[], whenBusy: "queue" | "stop", operation: string, again: boolean) => invoke<{ queued: boolean }>("queue_message", { sessionId, text, images, whenBusy, operation, again }).catch(queueProblem),
  queueChange: (sessionId: string, itemId: string, change: QueueChange, operation: string, again: boolean) => invoke<{ sent: boolean }>("queue_change", { sessionId, itemId, change, operation, again }).catch(queueProblem),
  queueEditing: (sessionId: string, itemId: string, editId: string, hold: { expectedVersion: number } | { done: true }) => invoke<void>("queue_editing", { sessionId, itemId, editId, ...hold }).catch(queueProblem),
  queueLookup: (sessionId: string, operation: string) => invoke<boolean>("queue_lookup", { sessionId, operation }),
  queueRefresh: (sessionId: string) => invoke<void>("queue_refresh", { sessionId }),
  /** Desktop: the core keeps a message without a clear answer until the cloud has it. The user took this one out of the chat. */
  queueForget: (sessionId: string, operation: string) => invoke<void>("queue_forget", { sessionId, operation }),
  saveAttachment: (mimeType: string, data: string) => invoke<string>("save_attachment", { mimeType, data }),
  importAttachment: (path: string) => invoke<string>("import_attachment", { path }),
  attachmentDataUrl: (path: string) => invoke<string>("attachment_data_url", { path }),
  /** Web: an image for a message of this chat that has `beside` images already. */
  saveCloudImage: (sessionId: string, beside: number, mimeType: string, data: string) => invoke<string>("save_attachment", { mimeType, data, sessionId, beside }),
  cancelPrompt: (sessionId: string) => invoke<void>("cancel_prompt", { sessionId }),
  respondPermission: (sessionId: string, requestId: string, optionId: string | null) =>
    invoke<void>("respond_permission", { sessionId, requestId, optionId }),
  switchModel: (sessionId: string, agentId: string, model: string, effort: string | null) => invoke<void>("switch_model", { sessionId, agentId, model, effort }),
  setConfig: (sessionId: string, configId: string, value: string | boolean) =>
    invoke<void>("set_config", { sessionId, configId, value }),
  answerQuestion: (sessionId: string, requestId: string, response: { action: "accept"; content: Record<string, unknown> } | { action: "decline" | "cancel" }) =>
    invoke<void>("answer_question", { sessionId, requestId, response }),
  syncStatus: (workspaceId: string) => invoke<SyncStatus>("sync_status", { workspaceId }),
  mergeBaseBranch: (workspaceId: string) => invoke<string[]>("merge_base_branch", { workspaceId }),
  abortMerge: (workspaceId: string) => invoke<void>("abort_merge", { workspaceId }),
  restoreCheckpoint: (sessionId: string, commit: string) => invoke<string>("restore_checkpoint", { sessionId, commit }),
  setPlanMode: (sessionId: string, plan: boolean) => invoke<void>("set_plan_mode", { sessionId, plan }),
  changedFiles: (workspaceId: string) => invoke<ChangedFile[]>("changed_files", { workspaceId }),
  listFiles: (workspaceId: string) => invoke<string[]>("list_files", { workspaceId }),
  fileDiff: (workspaceId: string, path: string) => invoke<string>("file_diff", { workspaceId, path }),
  revertFile: (workspaceId: string, path: string) => invoke<void>("revert_file", { workspaceId, path }),
  commitAll: (workspaceId: string, message: string) => invoke<void>("commit_all", { workspaceId, message }),
  push: (workspaceId: string) => invoke<void>("push", { workspaceId }),
  commitAndPush: (workspaceId: string) => invoke<void>("commit_and_push", { workspaceId }),
  draftPr: (workspaceId: string) => invoke<[string, string]>("draft_pr", { workspaceId }),
  prStatus: (workspaceId: string) => invoke<PrStatus | null>("pr_status", { workspaceId }),
  createPr: (workspaceId: string, title: string, body: string) => invoke<string>("create_pr", { workspaceId, title, body }),
  cachedPrs: () => invoke<Record<string, PrStatus | null>>("cached_prs"),
  refreshPrs: () => invoke<void>("refresh_prs"),
  renameWorkspace: (workspaceId: string, title: string) => invoke<void>("rename_workspace", { workspaceId, title }),
  setWorkspaceUnread: (workspaceId: string, unread: boolean) => invoke<void>("set_workspace_unread", { workspaceId, unread }),
  /** `{ refused }`, with the reason, when GitHub doesn't let this account see it any more; an error is anything else. */
  prDetails: (workspaceId: string) => invoke<any>("pr_details", { workspaceId }),
  fetchImage: (url: string) => invoke<string>("fetch_image", { url }),
  mergePr: (workspaceId: string) => invoke<void>("merge_pr", { workspaceId }),
  terminalOpen: (
    workspaceId: string,
    terminalId: string,
    cols: number,
    rows: number,
    command: string | null,
    onData: (data: Uint8Array) => void,
    onExit: () => void,
  ) => transport().stream("terminal_open", { workspaceId, terminalId, cols, rows, command }, onData, onExit),
  terminalWrite: (terminalId: string, data: string) => invoke<void>("terminal_write", { terminalId, data }),
  terminalResize: (terminalId: string, cols: number, rows: number) => invoke<void>("terminal_resize", { terminalId, cols, rows }),
  terminalKill: (terminalId: string) => invoke<void>("terminal_kill", { terminalId }),
  getSettings: () => invoke<Settings>("get_settings"),
  saveSettings: (settings: Settings) => invoke<void>("save_settings", { settings }),
  /** Look for a newer version; nothing is installed until `installUpdate`. */
  checkForUpdates: () => invoke<UpdateStatus>("check_for_updates"),
  updateStatus: () => invoke<UpdateStatus>("update_status"),
  /** Download, install and restart: now, or once no agent or workspace is busy. */
  installUpdate: (whenIdle: boolean) => invoke<void>("install_update", { whenIdle }),
  /** Stop waiting for work to finish before updating. */
  cancelUpdate: () => invoke<void>("cancel_update"),
  detectAgents: () => invoke<AgentStatus[]>("detect_agents"),
  accounts: (provider: string) => invoke<Account[]>("accounts", { provider }),
  /** Account each started chat uses, by session id. */
  chromeInfo: () => invoke<ChromeInfo>("chrome_info"),
  setChrome: (sessionId: string, on: boolean) => invoke<void>("set_chrome", { sessionId, on }),
  sessionAccounts: () => invoke<Record<string, string>>("session_accounts"),
  refreshAccounts: (provider: string) => invoke<Account[]>("refresh_accounts", { provider }),
  /** Command for the sign-in terminal; without `accountId` it adds an account. */
  beginSignIn: (provider: string, accountId: string | null) => invoke<{ id: string; command: string }>("begin_sign_in", { provider, accountId }),
  finishSignIn: (provider: string, accountId: string) => invoke<Account[]>("finish_sign_in", { provider, accountId }),
  orderAccounts: (provider: string, accountIds: string[]) => invoke<Account[]>("order_accounts", { provider, accountIds }),
  signOutAccount: (provider: string, accountId: string) => invoke<Account[]>("sign_out_account", { provider, accountId }),
  setupTerminalOpen: (terminalId: string, cols: number, rows: number, command: string, onData: (d: Uint8Array) => void, onExit: () => void) =>
    transport().stream("setup_terminal_open", { terminalId, cols, rows, command }, onData, onExit),
  openPath: (path: string, appName?: string) => invoke<void>("open_path", { path, appName: appName ?? null }),
};
export type SessionCapabilities = { steering: boolean; images: boolean; resume: boolean; load: boolean };
export type DelegationRequest = { requestKey: string; base: "caller_head" | "repo_default"; relation: "child" | "sibling"; isolation: "isolated" | "same_workspace"; agentId: string; model: string | null; effort: string | null; brief: string; acceptanceCriteria: string; selectedContext: string };
export type DelegatedTask = { id: string; callerSessionId: string; sessionId: string | null; workspaceId: string | null; state: string; request: DelegationRequest; report: string | null };
export type CloudConfig = { endpoint: string };
/** `email`: only when the sign-in answer carries it (web). */
export type CloudAccount = { configured: boolean; connected: boolean; endpoint: string; subject: string | null; error: string | null; email?: string; notice?: string | null };
export type TaskLocation = "local" | "cloud";
export type CloudFamily = "claude" | "codex" | "opencode";
export type CloudProviderConnection = { id: string; family: CloudFamily; provider: "anthropic" | "openai"; version: number; status: "active" | "revoking"; createdAt: number };
export type CloudConnections = { connections: CloudProviderConnection[]; agents: unknown[] };
export type CloudWorkspaceOperation = "checkpoint" | "restore_checkpoint" | "revert_file" | "commit" | "push" | "pr";
export type CloudWorkspaceRequest = { operation: CloudWorkspaceOperation; expectedRevision: string; expectedContentHash: string; confirm: true; path?: string; message?: string; checkpoint?: string; base?: string; title?: string; body?: string };
/**
 * What became of a step. `refused`: the cloud didn't take it. `failed`: it ran, and ended with this. `missing`: it never arrived, and can't any
 * more. `interrupted`: its runner is gone, so nobody knows what it did. `lost`: the task is over, or can't be read any more.
 */
export type PublishOutcome =
  | { outcome: "done"; result: { revision: string; contentHash?: string; url?: string; number?: number } }
  | { outcome: "refused" | "failed" | "missing" | "interrupted" | "lost"; code?: string };
/** `events`: the task's `workspaceCommand` and `turnEnd` events. `waiting`: a request for a pull request can still arrive, into this branch. `step`: the last one this device asked for, if nothing came after it. */
export type PublishCheck = { events: CoreEvent[]; waiting?: { base: string }; step?: "commit" | "push" };
/** `createdAt`: when the cloud took it. `expected…`: the files it was sent for. */
export type PublishCommand = { status: "running" | "completed" | "interrupted" | "lost"; createdAt?: string; base?: string; title?: string; body?: string; expectedRevision?: string; expectedContentHash?: string; code?: string };
export type CloudRepositoryPermission = "read" | "publish";




export type DelegationMessage = { id: number; taskId: string; senderSessionId: string; text: string };
