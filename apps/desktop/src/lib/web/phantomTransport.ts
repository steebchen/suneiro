import type { AgentDef, PublishCheck, PublishCommand, PublishOutcome, CloudAccount, CoreEvent, Repo, RootClaude, RootMemory, RootMemoryChange, RootModelChoice, RootModels, SavedChanges, Session, Settings, Workspace, Branch, OpenPr, PrivateRefs } from "../api";
import { asksOf, checkEnvelope, cloudState, cloudTask, EventLog, eventTime, isAsk, isClosed, modelName, normalizeEvent, savedDiffOf, snapshotEvents, type RemoteEvent, type TaskSnapshot } from "../phantomEvents";
import { fromRoot, ROOT_ID, type RootDraft } from "../root";
import { readSchedule, readScheduleLimits, scheduledPrompt } from "../schedule";
import { UnsupportedCommand, type Transport } from "../transport";
import { type Archived, archiveDays, NOT_IN_ARCHIVE, readArchive } from "../archive";
import { byActivity, isSafeCloudBrowserUrl, NO_REPOSITORY, NOT_RESTORABLE, TASKS_CLOSED, tasksClosed, withRealBranch } from "../cloud";
import { KEEPS_MODEL, MODEL_NOT_OFFERED, modelGoneText } from "../cloudModel";
import { additionalSources, type ChosenSource, isReady, isSource, maxRepositories, MISMATCH, NOT_ALL_ADDED, RELATED_UNSUPPORTED, repositoryRefusal, sameSources, type TaskSource } from "../taskRepositories";
import { MACHINE_REFUSED, MACHINE_UNAVAILABLE, machineById, machineSizes } from "../cloudMachine";
import { cloudPause } from "../cloudPause";
import { forgetSent, moveUnsent } from "../forgetChat";
import { arrivesFor } from "../sentDraft";
import { checkWorkspaceRequest, filePatch, FORK_PR_REFUSED, reviewFiles, safeRelativePath, stripInvisible, taskPublishBranches, validBranch, validContentHash, validPrUrl, validSha, validUuid, checkConsentUrl, consentPermissions, trustedBrokerOrigin } from "./cloudOps";
import { canPlan } from "./agentMode";
import { taskBranch as publishBranch } from "../cloudPublish";
import { PublishMemory } from "./publishMemory";
import { connectRefusal } from "../repositoryConsent";
import { base64Bytes, imagesOver, isImage, MAX_TASK_IMAGES, NO_IMAGE, NO_ROOM, TASK_FULL, webImagePath } from "../cloudImages";
import { canonicalUrl, githubDefaultBranch, githubResolver, parseGitHubRepo, type RevisionResolver } from "./github";
import { accountLimitText, type OwnPlace, taskTime } from "../plans";
import { DRAFTS_KEY, LEAVE_KEY } from "./keys";
import { type Retention, chatRetention, isDeletedTask } from "../retention";
import { phaseOf } from "../cloudStatus";
import { CONNECTION_LOST, hasEnded, PAUSE_NEWS, pauseOf } from "../taskFailure";
import { forgetPlace } from "./address";
import { type QueueChange, readQueue, SWITCHED_OFF } from "./messageQueue";
import { readDraft, RootDrafts } from "./rootDrafts";
import { payerOf, readClaude } from "./rootClaude";
import { checkText, readMemory } from "./rootMemory";
import { chatsIn, isAbout, losesText, type Scope, scopeOf } from "./rootForget";
import { forgetUnsent } from "./consentReturn";
import { CLOUD_NOT_OPEN, errorText } from "./errorText";
import { noteCloudError } from "./support";
import { cloudUnreachable, startLimit, type WebAuth } from "./webAuth";
import { boardKey, movePlanLinks } from "./taskBoard";

/**
 * The web app's backend: the cloud subset of the desktop commands, served
 * straight from Phantom over HTTPS (bearer tokens from `WebAuth`).
 *
 * Mirrors the Rust core (`cloud.rs`): a cloud workspace is one Phantom task
 * with one primary chat; a draft becomes a task on its first prompt; events
 * replay from sequence 0 and continue over SSE; answers carry the pending
 * request's `expectedVersion`; every write has an Idempotency-Key and is never
 * resent by itself after an uncertain acknowledgement; a message the user sends
 * again unchanged goes out under its first key. Everything is kept in memory:
 * reloading the page rebuilds it from Phantom.
 */
export type PhantomWebOptions = {
  endpoint: string;
  auth: WebAuth;
  fetch?: typeof fetch;
  resolveRevision?: RevisionResolver;
  /** Delay before reopening a closed event stream. */
  reconnectMs?: number;
  /** Per-device conveniences (theme); defaults to none. */
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  /** Per-tab storage that keeps unsent drafts across a reload while GitHub access is being granted. */
  draftStorage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  uuid?: () => string;
};

type Link = {
  workspace: Workspace;
  session: Session;
  taskId: string | null;
  repositoryId: string;
  revision: string;
  /** The task's other repositories, in the order they were chosen in. */
  additional: ChosenSource[];
  /** The list's answer about them couldn't be read: the first one that can is the task's. */
  unread?: boolean;
  /** Those that the cloud refused something for, because the account lost them. Until it takes something again. */
  lost?: Set<string>;
  plan: boolean;
  log: EventLog | null;
  history: CoreEvent[];
  snapshot: TaskSnapshot | null;
  stream: AbortController | null;
  /** The `stream` that waits before it asks again. */
  waiting?: AbortController | null;
  /** How often in a row the stream was refused even with a new token; a stream that delivers resets it. */
  refusals?: number;
  sync: Promise<void> | null;
  /** A prompt whose acknowledgement was lost: never resent by itself. `settle` asks the cloud for it; sent again by the user, it keeps its key. */
  uncertain: Unanswered | null;
  /** Asks for it again once it can't arrive any more. */
  again?: ReturnType<typeof setTimeout>;
  /** The cloud has that prompt, and its text is being taken out of the app. */
  confirming?: { asked: Unanswered; done: Promise<void> };
  /** Last result of each read-only workspace operation (review, list), for passive reads. */
  results: Map<string, any>;
  /** A workspace command is being submitted (one control request at a time). */
  control: boolean;
  /** Related task: the source task and its frozen committed snapshot, sent when the task is created. */
  parentTaskId: string | null;
  sourceSnapshotId: string | null;
  /** The machine picked for this task before it starts, or none. What goes out with the first message stays here for the same message again. */
  machineSize?: string | null;
  /** The account's Root chat (`/v1/root`): a task without a source, docs/ROOT-CLOUD.md. Deleting it gives another task ID, and another link (`follow`). */
  root?: boolean;
  /** Root's model, as the app was last told; what the cloud calls its models; and a change on its way: why it failed, or null. */
  models?: RootModels | null;
  modelNames?: Map<string, string>;
  changing?: Promise<unknown>;
  /** Only a Root read started after this clock tick can resolve a lost permission change. */
  permissionUnknownSince?: number;
  /** What Root is writing. A task has none. */
  drafts?: RootDrafts;
  /** Which of Root's cards and turns are about deleted chats. */
  forgotten?: Scope;
  /** Replaying stored history: recorded, not announced. */
  quiet?: boolean;
  /** The cloud deleted this expired task's events: there is nothing left to stream. */
  purged?: boolean;
  /** What the cloud's lists and snapshots say counts only if they were asked for after this (`clock`): a write here is newer than an answer on its way. */
  asOf?: number;
  /** When this browser learned of the task (`clock`): a list read before that can't have it. */
  since?: number;
  /** The app has it in its list. */
  listed?: boolean;
  /** What the app was last told about it as an archived chat. */
  told?: string;
  /** Archived: until when a Phantom without `archive` restores it, in milliseconds; 0 when it doesn't any more. */
  restorableUntil?: number;
  /** Archived: since when, and when it will be deleted, as Phantom last said. A Phantom that says this restores every archived chat. */
  archive?: Archived;
  /** When the task was created, when its time is up and why it can't go on, as the cloud last said. */
  times?: { createdAt?: unknown; executionExpiresAt?: unknown; availabilityReason?: unknown; pause?: ReturnType<typeof pauseOf> };
  /** The next look at a task that is stopping. */
  pausing?: ReturnType<typeof setTimeout>;
  /** How often a stopped task was looked at. */
  looks?: number;
  /** The task's status, as the list last said. An open stream knows better. */
  status?: unknown;
  /** A prompt is on its way to the cloud, or the chat's deletion is: the other one waits. */
  sending?: boolean;
  /** That prompt's Idempotency-Key. */
  posting?: string;
  /** Prompts the cloud took whose event isn't in the chat yet: Idempotency-Key -> turn. */
  awaited?: Map<string, string>;
  deleting?: boolean;
  /** The cloud keeps the messages that wait (`features.messageQueue`), as it last said. */
  queue?: boolean;
  /** Images already uploaded for a message of the queue, by its key: the same request goes out again. */
  uploads?: Map<string, string[]>;
};

/**
 * A prompt sent without a clear answer, by its Idempotency-Key. `at`: until when its request was open. `reloaded`: by the page before this
 * one; `missing`: the cloud then didn't have it, and it can't arrive any more.
 */
type Unanswered = { operation: string; at?: number; text?: string; images?: string[]; reloaded?: boolean; missing?: boolean; /** Images of the message the user sends now, perhaps the same one, edited: they stay in this tab. */ resent?: string[] };
/** Whether an item of the list `before` is not in `now` any more. */
const missingFrom = (before: unknown, now: unknown) => {
  const left = new Set(readQueue(now).map((i) => i.id));
  return readQueue(before).some((i) => !left.has(i.id));
};
/** The messages that the cloud held because its queue was switched off. */
const heldBySwitch = (task: TaskSnapshot["task"]) => readQueue(task?.queue).filter((i) => i.code === SWITCHED_OFF).map((i) => i.id);
/** Until this is settled, the chat takes nothing new. */
const unsure = (link: Link) => !!link.uncertain && !link.uncertain.missing;
/** What a task starts with can be chosen until its first message is on its way. */
function notStarted(link: Link) {
  if (link.taskId || link.sending || unsure(link)) throw new Error("Task creation is pending or the cloud task already started");
}

type Attachment = { mimeType: string; data: string };
/** The images the task has, as far as this page knows, and these: the cloud takes no more. Without a status, because the app says it: it is no answer about an earlier try (`definite`). */
function checkTaskImages(link: Link, more: number) {
  if ((link.snapshot?.task?.attachments?.length ?? 0) + more > MAX_TASK_IMAGES) throw new PhantomError(0, "images_task_full", TASK_FULL);
}
/** A private repository's branches or open pull requests from the cloud's ref lookup (names and SHAs only). */
type RefLookup = {
  at: number;
  defaultBranch: string | null;
  branches: { name: string; sha: string }[];
  pulls: { number: number; title: string; headRef: string; headSha: string; baseRef: string; draft: boolean; crossRepository: boolean }[];
  /** Pages read. */
  pages: number;
  /** The repository has more than was read. */
  more: boolean;
};
/** Pages read per lookup (100 branches or 50 pull requests each); the cloud rate-limits per account. */
const MAX_REF_PAGES = 3;
/** "Load more" reads up to the cloud's own bound. */
const MAX_REF_PAGES_LIMIT = 10;
const REF_CACHE_MS = 60_000;
type CloudRepo = Repo & { url: string; permissions: string[] };
/** The whole diff Phantom saved during or after a turn (`<commandId>.changes.diff`). */
const NO_REPOSITORY_NAME = "Repository not connected";
const MAX_TITLE = 200;
const oneLine = (text: string) => text.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
/** The task's title, or null: before Phantom had titles, and for a chat Root started (its first line is Root's marker, not the request). */
const serverTitle = (task: any): string | null => {
  const title = typeof task?.title === "string" ? oneLine(task.title) : "";
  return title && !title.startsWith("[From Root]") ? title : null;
};

/**
 * Until when an older Phantom, which says nothing about its archive, restores an archived task (its service.ts `lifecycle`). It refuses once the task's
 * sandbox was given back (sandbox-release.ts): after a turn that ended the task, and when its time is up.
 * It doesn't publish that decision, so `restore_workspace` takes a refusal for an answer too.
 */
function restorableUntil(task: any): number {
  // It goes on with its files, however it ended.
  if (pauseOf(task) === "paused") return typeof task.retentionUntil === "number" ? task.retentionUntil : Infinity;
  if (typeof task?.availabilityReason === "string" || ["failed", "cancelled", "interrupted", "expired"].includes(task?.archivedStatus)) return 0;
  return Math.min(...[task?.executionExpiresAt, task?.retentionUntil].filter((at) => typeof at === "number"), Infinity);
}

/**
 * How much later than its limit a task may end, counted from its creation: Phantom adds 120 seconds for the start of a task
 * above 600 seconds (its `sandboxLifetimeSeconds`), and reads the clock for the end a moment after the one for the creation.
 */
const STARTS_WITHIN_S = 121;
/** How long a task could run, only if the limit the cloud reports now is the one this task got. */
function timeLimit(times: Link["times"], seconds: number | undefined): string | undefined {
  const ran = typeof times?.executionExpiresAt === "number" ? (times.executionExpiresAt - Date.parse(String(times.createdAt))) / 1000 : NaN;
  return seconds !== undefined && ran >= seconds - 1 && ran <= seconds + STARTS_WITHIN_S ? taskTime(seconds) : undefined;
}

/** How long the refusal of a new task waits for the user's own places. */
const PLACES_WITHIN_MS = 5_000;
/** The places in Suneiro Cloud that these tasks hold: a finished one keeps its place until its end, archived or not. */
function heldPlaces(tasks: unknown, now = Date.now()): OwnPlace[] {
  if (!Array.isArray(tasks)) return [];
  return tasks.flatMap((task) => {
    const until = task?.executionExpiresAt;
    const status = task?.status === ARCHIVED ? (task.archivedStatus ?? "idle") : task?.status;
    if (typeof until !== "number" || !(until > now) || typeof status !== "string" || typeof task.availabilityReason === "string") return [];
    return ["cancelled", "failed", "interrupted", "expired"].includes(status) ? [] : [{ until, running: status !== "idle" }];
  });
}

/** Whether the task is gone for good: the user deleted it, or it was archived and its date has passed. */
const isGone = (task: any, link?: Link) => isDeletedTask(task) || (task?.status === "expired" && isDue(link));
/** Whether the chat is archived and its deletion may have begun. */
const isDue = (link: Link | undefined) => link?.workspace.status === ARCHIVED && typeof link.archive?.deleteAt === "number" && link.archive.deleteAt <= Date.now() + CLOCKS_MS;
/** This clock and Phantom's may differ. */
const CLOCKS_MS = 300_000;

const AGENT_NAMES: Record<string, string> = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode" };
const MODEL_UNAVAILABLE = "This model isn't available in Suneiro Cloud right now. Choose another one.";
/** The model isn't offered (any more). `code` lets the app say it at the text box. A task that started keeps its model, so nobody can choose another one there. */
const modelNotOffered = ({ taskId, session }: Link) =>
  Object.assign(new Error(taskId ? modelGoneText(session.model, true) : MODEL_UNAVAILABLE), { code: MODEL_NOT_OFFERED });
/** Why no task runs with this agent, for the user. */
const agentUnavailable = (caps: any, family: string) => new Error(tasksClosed(caps) ? TASKS_CLOSED : `${AGENT_NAMES[family] ?? "This agent"} isn't available in Suneiro Cloud right now. Choose another model.`);
/** Desktop features with no web implementation yet; hidden by reporting them unsupported. */
const WEB_DISABLED_FEATURES = ["recovery"];
/** Bounds for the @-mention file index built from live, non-waking directory reads. */
const MAX_INDEX_DIRECTORIES = 60;
const MAX_INDEX_FILES = 5000;
const SKIPPED_DIRECTORIES = new Set([".git", "node_modules", ".next", "dist", "build", "target", "vendor", ".venv", "__pycache__"]);
const ARCHIVED = "archived";
/** A task that can ask something. */
const WORKING = new Set(["queued", "provisioning", "ready", "running", "waiting_for_input"]);
/** Phantom's refusals of a message to a task that can't go on. */
const TASK_OVER = new Set(["pause_pending", "files_gone", "execution_allocation_ending", "execution_allocation_expired", "resume_unavailable", "task_unavailable"]);
/** What the events say of a workspace that is gone. Whether the task is over with it, or paused, only the task itself says. */
const MAY_GO_ON = new Set(["execution_allocation_expired", "resume_unavailable", "sandbox_released", "runner_stopped", CONNECTION_LOST]);
/** Such an event without its cause, which comes with the task's own copy a moment later: a paused task never looks failed until then. */
function withoutEnd(event: CoreEvent): CoreEvent {
  if ((event.type !== "turnEnd" && event.type !== "sessionState") || !MAY_GO_ON.has(event.failure?.code ?? "")) return event;
  const { failure: _failure, ...rest } = event;
  if (rest.type !== "sessionState") return rest;
  const { ended: _ended, ...state } = rest;
  return { ...state, state: "idle", error: null };
}
/** How often a task that is stopping is looked at, for as long as it takes. One that the person stopped begins with it about a minute later, and no event says so: `looks` for that. */
export const pauseTiming = { everyMs: 30_000, looks: 10 };
/** Answers with a 503 that come before anything is kept: the repository couldn't be checked. */
const REFUSED_BEFORE = new Set(["source_verification_rate_limited", "source_verification_unavailable", "root_unavailable", "root_history_full"]);
/** Whether this is a clear no. Root refuses for want of room before it keeps anything, too. */
const isRefusal = (link: Link, e: unknown): e is PhantomError => e instanceof PhantomError && (e.definite || (!!link.root && e.status === 507 && e.code === "storage_pressure"));
/** The longest message to Root (its docs/ROOT-CLOUD.md). */
const MAX_ROOT_PROMPT_BYTES = 32_768;
/** Where a message to Root is: also its chat's ID, because after a deletion the same number is another message's. */
const rootPlace = (taskId: string | null) => `${ROOT_ID}/${taskId}`;
/** Root is off for this account. A card that is gone has a code of its own. */
const isRootOff = (e: unknown) => e instanceof PhantomError && e.status === 404 && e.code === "not_found";
/** Longer than a GitHub consent takes (its ticket lasts 30 minutes); older drafts are dropped. */
const DRAFTS_TTL_MS = 3_600_000;
type SavedDraft = Pick<Link, "workspace" | "session" | "repositoryId" | "revision" | "plan" | "parentTaskId" | "sourceSnapshotId" | "machineSize"> & { additional?: ChosenSource[]; /** Its first prompt was sent under this key, without a clear answer. */ operation?: string; /** Until when that request was open. */ sentAt?: number };

export class PhantomError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = "PhantomError";
  }
  /** The server definitely refused (nothing was accepted), as opposed to an unknown outcome. */
  get definite() {
    return (this.status >= 400 && this.status < 500 && this.status !== 408 && this.code !== "operation_uncertain") || REFUSED_BEFORE.has(this.code);
  }
}

const answerUnconfirmed = () => new PhantomError(0, "answer_unconfirmed", "Suneiro Cloud didn't confirm the answer");

export const WEB_SETTINGS: Settings = {
  loadout: [],
  opencodeModels: [],
  planByDefault: false,
  enabledAgents: ["claude", "codex", "opencode"],
  defaultAgent: "claude",
  branchPrefix: "",
  workspacesRoot: "",
  editor: "",
  theme: "system",
  renameBranches: false,
  errorReports: false,
  maxTabDepth: 4,
  chatTabLayout: "horizontal",
};

const streamFailed = (status: number) => new PhantomError(status, "http_error", `Event stream failed (HTTP ${status})`);
const isRefused = (e: unknown) => e instanceof PhantomError && e.status === 401;

const matches = async (bytes: Uint8Array<ArrayBuffer>, sha256: unknown) =>
  !crypto.subtle || [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("") === sha256;

/** Commands that are local-only by nature; the web answers with an empty value so shared UI code stays quiet. */
const EMPTY: Record<string, () => unknown> = {
  cached_prs: () => ({}),
  model_catalogs: () => ({}),
  usage: () => [],
  detect_agents: () => [],
  recent_projects: () => [],
  conductor_scan: () => null,
  supervision_inbox: () => [],
  dismiss_inbox: () => undefined,
  delegation_tasks: () => [],
  delegation_messages: () => [],
  refresh_prs: () => undefined,
  update_status: () => ({ version: null, phase: "none", activity: { agents: 0, workspaces: 0 }, automatic: false }),
  repo_controls: () => ({ maxConcurrent: 0, paused: false, warningUsd: null, stopUsd: null, spendSince: 0 }),
};

/** The entry in the answer to a write. Without it nobody knows what the cloud has. */
function savedMemory(answer: any): RootMemory {
  const entry = readMemory(answer?.memory);
  if (!entry) throw cloudUnreachable();
  return entry;
}

const CLAUDE_PATH = "/v1/root/claude";
const linkPath = (link: Link) => (link.root ? "/v1/root" : `/v1/tasks/${encodeURIComponent(link.taskId!)}`);
/** Root did something to the task list: show it without a reload. */
const changesTasks = (event: CoreEvent) => event.type === "sessionUpdate" && event.update?.sessionUpdate === "tool_call" && /__(start_chat|clear_chats)$/.test(event.update.title ?? "") && /"executed":\s*(true|"partial"|"unknown")/.test(event.update.content?.[0]?.content?.text ?? "");

export class PhantomWebTransport implements Transport {
  readonly kind = "web" as const;
  private listeners = new Set<(events: CoreEvent[]) => void>();
  private links = new Map<string, Link>();
  private root: Link | null = null;
  /** Entries for Root's memory that were sent without a clear answer, by what was sent -> Idempotency-Key: the same once more is the same entry. */
  private memoryKeys = new Map<string, string>();
  private repos = new Map<string, CloudRepo>();
  private attachments = new Map<string, Attachment>();
  /** Task and chat ids of deleted chats: an answer still in flight must not bring one back. */
  private removed = new Set<string>();
  /** The account's repositories, as the cloud last listed them; null until it did. A chat of any other one can only be read. */
  private authorized: Set<string> | null = null;
  private announcedRepos = "";
  /** Repositories whose default branch was asked for. */
  private branchLookups = new Set<string>();
  /** Orders what was asked and what was written. */
  private clock = 0;
  /** First prompts on their way: a list that has the new task would show it a second time. */
  private creating = 0;
  /** Goes up when an account leaves: a list that was asked for before is not the next one's. */
  private accounts = 0;
  /** For which of them the time zone was looked at. */
  private zoneTold = -1;
  private syncing: Promise<void> = Promise.resolve();
  private caps: Promise<any> | null = null;
  /** The last good answer, and whose it is. */
  private known: { subject: string | null | undefined; caps: any } | null = null;
  /** The machines as the cloud's answer to a new default had them, which is newer than capabilities asked for before it. */
  private machines: { sizes: unknown } | null = null;
  /** From the last capabilities read: how long chats are kept, and whether private repositories can be connected. */
  private retention: Retention;
  /** ... and how long a task may run. */
  private maxSeconds: number | undefined;
  private privateAvailable = false;
  /** What this browser asked for of a task's pull request. */
  private readonly published: PublishMemory;
  /** The browser repository consent in progress (metadata only; the one-time ticket URL is never kept). */
  private consent: Record<string, unknown> | null = null;
  private loaded: Promise<void> | null = null;
  /** The account's lists were read once. Until then each read has a limit (`startLimit`), because the app waits for it. */
  private started = false;
  private closed = false;
  private settings: Settings;
  private readonly endpoint: string;
  private readonly fetch: typeof fetch;
  private readonly resolveRevision: RevisionResolver;
  private readonly uuid: () => string;

  constructor(private options: PhantomWebOptions) {
    this.endpoint = options.endpoint.replace(/\/+$/, "");
    this.fetch = options.fetch ?? ((...args) => globalThis.fetch(...args));
    this.published = new PublishMemory(options.storage, () => options.auth.account().subject ?? null);
    this.resolveRevision = options.resolveRevision ?? githubResolver(this.fetch, () => this.privateAvailable);
    this.uuid = options.uuid ?? (() => crypto.randomUUID());
    const theme = options.storage?.getItem("suneiro.web.theme");
    this.settings = { ...WEB_SETTINGS, theme: theme === "light" || theme === "dark" ? theme : "system" };
    options.auth.onChange(() => {
      this.caps = null;
      this.loaded = null;
      if (!options.auth.account().connected) this.reset();
      this.emit({ type: "cloudAccount", account: options.auth.account() });
    });
  }

  // ---- Transport ----

  async subscribe(onEvents: (events: CoreEvent[]) => void) {
    this.listeners.add(onEvents);
  }

  async stream(command: string): Promise<void> {
    throw new UnsupportedCommand(command, "(terminals) is not available in the web app; use the desktop app");
  }

  async invoke<T>(command: string, args: Record<string, any> = {}): Promise<T> {
    const handler = (this.handlers as unknown as Record<string, (a: Record<string, any>) => unknown>)[command];
    if (handler) return (await handler(args)) as T;
    if (command in EMPTY) return EMPTY[command]() as T;
    throw new UnsupportedCommand(command);
  }

  /** Commands the web app implements against Phantom (the "cloud subset"). */
  readonly handlers = {
    get_settings: () => ({ ...this.settings }),
    save_settings: ({ settings }: { settings: Settings }) => {
      this.settings = { ...WEB_SETTINGS, theme: settings.theme };
      this.options.storage?.setItem("suneiro.web.theme", settings.theme);
    },
    list_agents: async (): Promise<AgentDef[]> => (await this.connectedCaps())?.agents?.filter((a: any) => a.available === true).map((a: any) => ({ id: a.family, name: AGENT_NAMES[a.family] ?? a.family, command: "", args: [] })) ?? [],
    list_repos: async () => {
      await this.load();
      return this.repoList();
    },
    list_workspaces: async () => {
      const list = (await this.workspaces()).filter((w) => w.status !== ARCHIVED);
      for (const w of list) this.links.get(w.id)!.listed = true;
      return list;
    },
    list_all_workspaces: () => this.workspaces(),
    list_sessions: ({ workspaceId }: { workspaceId: string }) => {
      const link = this.links.get(workspaceId);
      return link ? [{ ...link.session }] : [];
    },
    root_chat: () => this.rootChat(),
    set_root_model: ({ model }: { model: string }) => this.setRootModel(model),
    set_root_always_allow: ({ on }: { on: boolean }) => this.setRootAlwaysAllow(on),
    delete_root_chat: () => this.deleteRoot(),
    root_memories: async (): Promise<RootMemory[]> => {
      const entries = (await this.memory("GET"))?.memories;
      if (!Array.isArray(entries)) throw cloudUnreachable();
      return entries.flatMap((entry: unknown) => readMemory(entry) ?? []);
    },
    cloud_schedules: ({ method, path, body, key }: { method: string; path: string; body?: unknown; key?: string }) => (method === "GET" ? this.read(`/v1/schedules${path}`) : this.write(method, `/v1/schedules${path}`, body, key)),
    add_root_memory: ({ text, projectId }: { text: string; projectId: string | null }) => this.addMemory(text, projectId),
    change_root_memory: async ({ id, change }: { id: string; change: RootMemoryChange }) => savedMemory(await this.memory("PATCH", id, { ...change, ...(change.text === undefined ? {} : { text: checkText(change.text) }) })),
    remove_root_memory: ({ id }: { id: string }) => this.removeMemory(id),
    // Never with a key from before: the cloud would only repeat that answer, and entries saved since would stay.
    clear_root_memory: async () => void (await this.memory("DELETE", "", { confirm: "all" })),
    root_claude: () => this.readClaude(),
    connect_root_claude: ({ kind, secret }: { kind: RootClaude["kind"]; secret: string }) => this.connectClaude(kind, secret),
    disconnect_root_claude: () => this.disconnectClaude(),
    find_task: ({ taskId }: { taskId: string }) => this.findTask(taskId),
    claim_notification: () => true,
    set_workspace_unread: ({ workspaceId, unread }: { workspaceId: string; unread: boolean }) => {
      const link = this.links.get(workspaceId);
      if (link) link.workspace.unread = unread;
    },
    rename_workspace: ({ workspaceId, title }: { workspaceId: string; title: string }) => this.rename(this.need(workspaceId), title),

    // Account
    cloud_config: () => ({ endpoint: this.endpoint }),
    save_cloud_config: () => {
      throw new Error("The web app always uses this deployment's Suneiro Cloud.");
    },
    cloud_bootstrap: async () => {
      await this.options.auth.discover();
      return { endpoint: this.endpoint };
    },
    cloud_account: (): CloudAccount => this.options.auth.account(),
    // Before the next try to start: asks for the session again, if the cloud hasn't said yet whether there is one.
    cloud_resume: async () => {
      if (!this.options.auth.account().connected) await this.options.auth.resume(startLimit()).catch(() => {});
    },
    cloud_sign_in: () => this.options.auth.begin(),
      // Accounts live on the deployment's hosted pages: the password never enters this app.
      cloud_sign_up: () => this.options.auth.begin("signUp"),
      cloud_forgot_password_url: () => this.options.auth.pageUrl("resetPassword"),
    cloud_sign_out: () => {
        this.options.draftStorage?.removeItem(DRAFTS_KEY);
        this.options.draftStorage?.removeItem(LEAVE_KEY);
        this.published.clear();
        forgetUnsent();
        forgetPlace();
        return this.options.auth.signOut();
      },
    cloud_connect_key: async ({ apiKey }: { apiKey: string }) => {
      const response = await this.fetch(`${this.endpoint}/v1/capabilities`, { headers: { Authorization: `Bearer ${apiKey.trim()}` }, credentials: "omit" });
      if (!response.ok) throw Object.assign(new Error(`Suneiro Cloud rejected this key (HTTP ${response.status})`), { code: response.status >= 500 ? "cloud_unavailable" : "key_rejected" });
      const caps = await response.json();
      const tenant = caps?.auth?.tenantId;
      const key = caps?.auth?.keyId;
      if (typeof tenant !== "string" || typeof key !== "string") throw new Error("Capabilities omitted tenant identity");
      this.options.auth.connectKey(apiKey, `key:${tenant}:${key}`);
      return this.options.auth.account();
    },
    cloud_capabilities: ({ fresh }: { fresh?: boolean }) => {
      if (fresh) this.caps = null;
      return this.capabilities(true);
    },
    // The browser sends its own sign-in and a plan ID, nothing else; the cloud answers with a hosted page.
    cloud_billing_checkout: ({ planId }: { planId: string }) => this.hostedPage("checkout", { planId }),
    cloud_set_machine_size: async ({ size }: { size: string }) => {
      const { subject } = this.options.auth.account();
      const answer = await this.write("PATCH", "/v1/settings", { machineSize: size }, undefined, startLimit());
      if (answer?.machineSizes && this.options.auth.account().subject === subject) {
        this.machines = { sizes: answer.machineSizes };
        this.caps = null;
        if (this.known) this.known = { ...this.known, caps: { ...this.known.caps, machineSizes: answer.machineSizes } };
      }
      return answer;
    },
    cloud_pick_machine: ({ sessionId, size }: { sessionId: string; size: string | null }) => {
      const link = this.bySession(sessionId);
      notStarted(link);
      this.setMachine(link, size);
    },
    cloud_billing_portal: () => this.hostedPage("portal", {}),
    cloud_sent_message: ({ taskId, seq }: { taskId: string; seq: number }) => this.sentMessage(taskId, seq),
    cloud_message_sent: ({ sessionId, operation, text, at }: { sessionId: string; operation: string; text?: string; at?: number }) => this.messageSent(sessionId, operation, text, at),
    cloud_keep_drafts: ({ keep }: { keep: boolean }) => (keep ? this.saveDrafts(true) : this.options.draftStorage?.removeItem(DRAFTS_KEY)),
    // An answer that is still on its way finds its attempt gone, and keeps nothing. A reload or a hosted page needs the drafts, too.
    cloud_end_connection: ({ release }: { release: boolean }) => {
      this.consent = null;
      const storage = this.options.draftStorage;
      if (release && !storage?.getItem(LEAVE_KEY)) storage?.removeItem(DRAFTS_KEY);
    },
    // `recent`: only the first page, where whatever changed is on top.
    cloud_refresh: async ({ recent, unfollowed }: { recent?: boolean; unfollowed?: boolean } = {}) => {
      if (!unfollowed || [...this.links.values()].some((link) => !link.stream && WORKING.has(String(link.status)))) await this.refresh(recent === true);
    },
    cloud_repository_access: async ({ repoId }: { repoId: string }) => {
      // Authorization is whatever the cloud lists for this account right now.
      this.caps = null;
        await this.capabilities(true);
        const repo = this.repos.get(repoId);
        const pendingConnection = this.consent ? { ...this.consent } : null;
      return repo && this.reachable(repo.id)
        ? { provider: "github", available: true, status: "authorized", reason: null, connectUrl: null, repositoryId: repo.id, permissions: repo.permissions, pendingConnection }
        : { provider: "github", available: false, status: "unavailable", reason: "Connect this repository in Settings → Cloud, or add it as a public GitHub repository.", connectUrl: null, pendingConnection };
    },
    cloud_begin_repository_connection: ({ permissions, ttlSeconds }: { permissions: string[]; ttlSeconds: number | null }) => this.beginRepositoryConnection(permissions, ttlSeconds ?? null),
    cloud_repository_connection: ({ consentId }: { consentId: string }) => this.repositoryConnection(consentId),
    cloud_register_public_repository: ({ url }: { url: string }) => this.registerPublic(url),
    clone_repo: async ({ spec }: { spec: string }) => this.toRepo(await this.addPublic(spec)),
    add_repo: async ({ path }: { path: string }) => this.toRepo(await this.addPublic(path)),

    // Tasks
    create_related_cloud_workspace: (args: { parentSessionId: string; relation: "child" | "sibling"; agentId?: string | null; model?: string | null; effort?: string | null }) =>
      this.createRelated(args.parentSessionId, args.relation, args.agentId ?? null, args.model ?? null, args.effort ?? null),
    create_cloud_workspace: (args: { repoId: string; branch: string | null; pr: number | null; revision?: string | null; expectedRevision?: string | null; also?: string[] }) =>
      this.createDraft(args.repoId, args.branch ?? null, args.pr ?? null, args.revision ?? null, args.expectedRevision ?? null, args.also),
    configure_cloud_session: (args: { sessionId: string; agentId: string; model: string | null; effort: string | null }) => this.configureDraft(args),
    connect_session: ({ sessionId }: { sessionId: string }) => this.connect(sessionId),
    session_events: async ({ sessionId }: { sessionId: string }) => {
      const link = this.bySession(sessionId);
      if (!link.taskId) return [];
      await this.syncOnce(link);
      if (!this.isOld(link)) return [...link.history];
      if (this.root) await this.syncOnce(this.root);
      return [...(this.root?.history ?? [])];
    },
    send_prompt: ({ sessionId, text, images, operation }: { sessionId: string; text: string; images?: string[]; operation?: string }) => this.prompt(sessionId, text, images ?? [], operation),
    steer: ({ sessionId, text, images }: { sessionId: string; text: string; images?: string[] }) => this.steer(sessionId, text, images ?? []),
    cancel_prompt: async ({ sessionId }: { sessionId: string }) => {
      const link = this.bySession(sessionId);
      if (!link.taskId) throw new Error("The cloud task has not started yet.");
      await this.mutate(link, "POST", "cancel", {}).catch((e) => {
        // The turn was over already, and nothing waits any more.
        if (!link.queue || (e as PhantomError)?.code !== "turn_not_running") throw e;
      });
      // It also held what waits.
      if (link.queue) await this.syncAgain(link);
    },
    queue_message: (args: { sessionId: string; text: string; images?: string[]; whenBusy: "queue" | "stop"; operation: string; again?: boolean }) => this.queueMessage(args),
    queue_change: (args: { sessionId: string; itemId: string; change: QueueChange; operation: string; again?: boolean }) => this.queueChange(args),
    queue_editing: (args: { sessionId: string; itemId: string; editId: string; expectedVersion?: number; done?: boolean }) => this.queueEditing(args),
    /** Whether the cloud has the message with this key. It can't say: this throws. */
    queue_lookup: async ({ sessionId, operation }: { sessionId: string; operation: string }): Promise<boolean> => {
      const link = this.bySession(sessionId);
      const found = !!(await this.operation(operation));
      if (found) await this.syncAgain(link);
      return found;
    },
    queue_refresh: ({ sessionId }: { sessionId: string }) => this.syncAgain(this.bySession(sessionId)),
    answer_question: ({ sessionId, requestId, response }: { sessionId: string; requestId: string; response: Record<string, unknown> }) => this.answer(sessionId, requestId, "question", response),
    respond_permission: ({ sessionId, requestId, optionId }: { sessionId: string; requestId: string; optionId: string | null }) =>
      this.answer(sessionId, requestId, "permission", { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } }),
    set_plan_mode: async ({ sessionId, plan }: { sessionId: string; plan: boolean }) => {
      const link = this.bySession(sessionId);
      if (link.taskId) await this.mutate(link, "PATCH", "config", { plan });
      link.plan = plan;
      this.emit({ type: "sessionMode", sessionId, plan });
    },
    set_config: async ({ sessionId, configId, value }: { sessionId: string; configId: string; value: unknown }) => {
      const link = this.bySession(sessionId);
      const field = configId === "model" ? "model" : configId === "effort" || configId === "reasoning_effort" ? "effort" : null;
      if (!field) throw new Error("Cloud config option is not supported by this protocol");
      if (typeof value !== "string" || !value) throw new Error("Cloud config option requires a string value");
      if (field === "model") {
        if (link.taskId) throw new Error(KEEPS_MODEL);
        return void (await this.configureDraft({ sessionId, agentId: link.session.agentId, model: value, effort: null }));
      }
      if (link.taskId) await this.mutate(link, "PATCH", "config", { [field]: value });
    },
    archive_workspace: async ({ workspaceId }: { workspaceId: string }) => {
      const link = this.need(workspaceId);
      if (unsure(link)) throw new Error("Cloud prompt acknowledgement is uncertain; reload to reconcile before archiving.");
      const task = link.taskId ? await this.holding(link, () => this.lifecycle(link, "archive")) : null;
      link.stream?.abort();
      link.archive = readArchive(task);
      link.workspace = { ...link.workspace, status: ARCHIVED, archivedAt: link.archive?.archivedAt ?? Date.now(), deleteAt: link.archive?.deleteAt ?? null };
      if (task) link.restorableUntil = restorableUntil(task);
      this.saveDrafts(false);
      this.emit({ type: "workspaceStatus", workspaceId, status: ARCHIVED });
      this.announceArchive(link);
      return { deleteAt: link.workspace.deleteAt, restorable: this.restorable(link) };
    },
    restore_workspace: async ({ workspaceId }: { workspaceId: string }) => {
      const link = this.need(workspaceId);
      if (link.taskId)
        await this.holding(link, () => this.lifecycle(link, "restore")).catch(async (e) => {
          if (!(e instanceof PhantomError)) throw e;
          // It may have been deleted since the list was read.
          if ([404, 410].includes(e.status) || e.code === "task_unavailable") {
            await this.checkMissing(link).catch(() => {});
            if (!this.links.has(workspaceId)) throw new PhantomError(410, "chat_deleted", NOT_IN_ARCHIVE);
          }
          if (e.code !== "resume_unavailable" || link.archive) throw e;
          link.restorableUntil = 0;
          this.announceArchive(link);
          throw new PhantomError(e.status, e.code, NOT_RESTORABLE);
        });
      link.archive = undefined;
      link.workspace = { ...link.workspace, status: "ready", archivedAt: null, deleteAt: null };
      this.emit({ type: "workspaceStatus", workspaceId, status: "ready" });
      return this.shown(link);
    },
    delete_cloud_chat: ({ workspaceId }: { workspaceId: string }) => this.deleteChat(workspaceId),

    // Images
    discard_attachments: ({ paths }: { paths: string[] }) => {
      for (const path of paths) this.attachments.delete(path);
    },
    save_attachment: ({ mimeType, data, sessionId, beside = 0 }: { mimeType: string; data: string; sessionId?: string; /** how many the message has already */ beside?: number }) => {
      if (!isImage(mimeType, Uint8Array.from(atob(data.slice(0, 16)), (c) => c.charCodeAt(0)))) throw new Error(NO_IMAGE);
      if (sessionId) checkTaskImages(this.bySession(sessionId), beside + 1);
      const path = webImagePath(this.uuid(), base64Bytes(data));
      this.attachments.set(path, { mimeType, data });
      return path;
    },
    attachment_data_url: ({ path }: { path: string }) => this.attachmentDataUrl(path),

    // Review, diffs, file mentions and revision-bound workspace commands (commit, checkpoints, push, PR)
    add_task_repository: (args: { sessionId: string; repoId: string; branch: string | null; pr: number | null; revision: string | null; expectedRevision: string | null }) => this.addTaskRepository(args),
    remove_task_repository: ({ sessionId, repoId }: { sessionId: string; repoId: string }) => {
      const link = this.draftFor(sessionId);
      this.setAdditional(link, link.additional.filter((s) => s.repositoryId !== repoId));
    },
    cloud_command: ({ workspaceId, commandId }: { workspaceId: string; commandId: string }) => this.command(this.need(workspaceId), commandId),
    cloud_workspace_operation: ({ workspaceId, request }: { workspaceId: string; request: unknown }) => this.workspaceOperation(workspaceId, request),
    cloud_workspace_state: async ({ workspaceId, repositoryId }: { workspaceId: string; repositoryId?: string }) => {
      const result = await this.workspaceOperation(workspaceId, { operation: "review", ...(repositoryId ? { repositoryId } : {}) });
      if (!validSha(result.revision) || !validContentHash(result.contentHash) || typeof result.diff !== "string" || !Array.isArray(result.files)) throw new Error("Cloud task review omitted bound content or tokens");
      return result;
    },
    cloud_publish_step: ({ workspaceId, request, operation }: { workspaceId: string; request: unknown; operation: string }) => this.publishStep(workspaceId, request, operation),
    cloud_publish_check: ({ workspaceId }: { workspaceId: string }) => this.publishCheck(workspaceId),
    cloud_publish_command: ({ workspaceId, commandId, wait }: { workspaceId: string; commandId: string; wait?: boolean }) => this.publishCommand(workspaceId, commandId, wait === true),
    cloud_saved_changes: ({ workspaceId, repositoryId }: { workspaceId: string; repositoryId?: string }) => this.savedChanges(this.need(workspaceId), repositoryId),
    cloud_checkpoints: async ({ workspaceId }: { workspaceId: string }) => {
      const link = this.need(workspaceId);
      await this.requireFeature("checkpoints");
      if (!link.taskId) throw new Error("Cloud task has not started");
      return this.read(`/v1/tasks/${encodeURIComponent(link.taskId)}/checkpoints`);
    },
    changed_files: ({ workspaceId }: { workspaceId: string }) => {
      const review = this.need(workspaceId).results.get("review");
      return review ? reviewFiles(review) : [];
    },
    file_diff: ({ workspaceId, path }: { workspaceId: string; path: string }) => {
      const review = this.need(workspaceId).results.get("review");
      if (!review) throw new Error("Open the cloud review first; passive reads never wake a task.");
      const file = Array.isArray(review.files) ? review.files.find((f: any) => f?.path === path) : null;
      return typeof file?.diff === "string" ? file.diff : filePatch(String(review.diff ?? ""), path);
    },
    list_files: ({ workspaceId }: { workspaceId: string }) => this.listFiles(workspaceId),

    // Branches and open pull requests of a connected private repository (names and SHAs only)
    list_branches: async ({ repoId }: { repoId: string }): Promise<Branch[]> => {
      const repo = this.privateRepo(repoId);
      if (!repo) return [];
      const lookup = await this.repositoryRefs(repo, "branches");
      const first = (b: { name: string }) => (b.name === lookup.defaultBranch ? 0 : 1);
      return [...lookup.branches].sort((a, b) => first(a) - first(b) || a.name.localeCompare(b.name)).map((b) => ({ name: b.name, remote: true, updatedAt: 0, subject: b.name === lookup.defaultBranch ? `default · ${b.sha.slice(0, 12)}` : b.sha.slice(0, 12) }));
    },
    open_prs: async ({ repoId }: { repoId: string }): Promise<OpenPr[]> => {
      const repo = this.privateRepo(repoId);
      if (!repo) return [];
      return (await this.repositoryRefs(repo, "pulls")).pulls.map((p) => ({ number: p.number, title: p.title, headRefName: p.headRef, baseRefName: p.baseRef, author: null, isCrossRepository: p.crossRepository, isDraft: p.draft, updatedAt: "" }));
    },
    // The private task picker: heads with full SHAs, and whether the list was cut short.
    private_repository_refs: async ({ repoId, kind, pages }: { repoId: string; kind: "branches" | "pulls"; pages?: number }): Promise<PrivateRefs> => {
      const repo = this.privateRepo(repoId);
      if (!repo) throw new Error("Only connected private repositories are listed here");
      if (kind !== "branches" && kind !== "pulls") throw new Error("Unknown ref kind");
      const lookup = await this.repositoryRefs(repo, kind, false, pages ?? MAX_REF_PAGES);
      return { defaultBranch: lookup.defaultBranch, branches: lookup.branches.map((b) => ({ ...b })), pulls: lookup.pulls.map((p) => ({ ...p })), pages: lookup.pages, more: lookup.more };
    },
  };

  // ---- Events ----

  private emit(...all: CoreEvent[]) {
    const events = this.removed.size ? all.filter((e) => !("sessionId" in e && this.removed.has(e.sessionId))) : all;
    if (events.length) for (const listener of this.listeners) listener(events);
  }

  private reset() {
    this.accounts++;
    this.known = null;
    for (const link of [...this.links.values(), this.root]) {
      link?.stream?.abort();
      clearTimeout(link?.again);
      clearTimeout(link?.pausing);
    }
    this.root = null;
    this.memoryKeys.clear();
    this.retention = undefined;
    this.maxSeconds = undefined;
    this.privateAvailable = false;
    this.links.clear();
    this.removed.clear();
    this.repos.clear();
    this.attachments.clear();
    this.consent = null;
    this.authorized = null;
    this.announcedRepos = "";
    this.refLookups.clear();
    this.branchLookups.clear();
  }

  // ---- HTTP ----

  private async request(method: string, path: string, body?: unknown, idempotencyKey?: string, limit?: AbortSignal): Promise<Response> {
    let token = "";
    // After the start a session refresh is never cut off: without its reply the session can be lost.
    const authLimit = this.started ? undefined : limit;
    const send = async () => {
      token = await this.options.auth.token(authLimit);
      return this.fetch(`${this.endpoint}${path}`, {
        method,
        credentials: "omit",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        ...(limit ? { signal: limit } : {}),
      });
    };
    let response = await send();
    // A 401 means the token was rejected before any work: one refresh, same idempotency key.
    if (response.status === 401 && (await this.options.auth.unauthorized(authLimit, token))) response = await send();
    if (!response.ok) {
      let code = "http_error";
      let details: Record<string, unknown> = {};
      let message = `Suneiro Cloud request failed (HTTP ${response.status})`;
      try {
        const value = await response.json();
        code = value?.error?.code ?? code;
        if (value?.error?.details && typeof value.error.details === "object") details = value.error.details;
        // Same shape as the core's errors, so shared UI (e.g. the plan_required paywall) recognizes them.
        const said = code === "cloud_invite_required" ? CLOUD_NOT_OPEN.slice(0, -1) : (accountLimitText(code, details) ?? value?.error?.message);
        if (typeof said === "string") message = `${said} (Suneiro Cloud ${code}, HTTP ${response.status})`;
      } catch {}
      noteCloudError(code);
      throw new PhantomError(response.status, code, message, details);
    }
    return response;
  }

  private async json(method: string, path: string, body?: unknown, idempotencyKey?: string, limit?: AbortSignal): Promise<any> {
    const response = await this.request(method, path, body, idempotencyKey, limit);
    return response.status === 204 ? null : response.json();
  }

  private read = async (path: string) => {
    if (this.started) return this.json("GET", path);
    const limit = startLimit();
    return this.json("GET", path, undefined, undefined, limit).catch((e) => {
      throw limit.aborted ? cloudUnreachable() : e;
    });
  };

  /** A write with a fresh Idempotency-Key, or the caller's. */
  private write = (method: string, path: string, body: unknown, key = this.uuid(), limit?: AbortSignal) => this.json(method, path, body, key, limit);

  private async hostedPage(page: "checkout" | "portal", body: Record<string, string>): Promise<string> {
    const url = (await this.json("POST", `/v1/billing/${page}`, body))?.url;
    if (typeof url !== "string" || !isSafeCloudBrowserUrl(url)) throw new Error("Suneiro Cloud answered without a billing page");
    return url;
  }

  private async mutate(link: Link, method: string, suffix: string, body: unknown, key?: string, limit?: AbortSignal) {
    if (!link.taskId) throw new Error("The cloud task has not started yet.");
    // What needs every repository of the task. Stop, archive and the title don't.
    const work = /^(messages|steer|workspace|config|attachments|questions|permissions)\b/.test(suffix);
    if (work) this.assertMatches(link);
    const answer = await this.write(method, `${linkPath(link)}${suffix && `/${suffix}`}`, body, key, limit).catch((e) => this.explainRefusal(link, e));
    if (work && link.lost?.size) this.setLost(link, []);
    return answer;
  }

  /** Phantom answers 404 to every write in a chat whose repository the account no longer has. */
  private async explainRefusal(link: Link, error: unknown): Promise<never> {
    if (link.root && isRootOff(error)) this.rootOff(link);
    const named = this.namedRefusal(link, error);
    if (named !== error) {
      this.caps = null;
      throw named;
    }
    if (error instanceof PhantomError && error.status === 404 && !link.root) {
      this.caps = null;
      await this.connectedCaps().catch(() => {});
      if (!this.reachable(link.repositoryId)) throw new PhantomError(404, "repository_unavailable", NO_REPOSITORY);
    }
    throw error;
  }

  /** In a task with several repositories: the refusal with the name of the one it is about. */
  private namedRefusal(link: Link, error: unknown): unknown {
    if (!(error instanceof PhantomError) || link.root || !link.additional.length) return error;
    const id = [link.repositoryId, ...link.additional.map((s) => s.repositoryId)].find((known) => known === error.details?.repositoryId);
    if (id && link.taskId && error.code === "task_repository_unavailable") this.setLost(link, [...(link.lost ?? []), id]);
    const message = repositoryRefusal(error.code, (id && this.repos.get(id)?.name) || null, id === link.repositoryId);
    return message === null ? error : new PhantomError(error.status, error.code, message, { ...error.details, taskRepository: true });
  }

  private setLost(link: Link, lost: string[]) {
    link.lost = new Set(lost);
    this.emit({ type: "cloudRepositoryAccess", sessionId: link.session.id, lost: [...link.lost].map((id) => this.named(id)) });
  }

  private named(repositoryId: string) {
    const name = this.repos.get(repositoryId)?.name;
    return { repositoryId, ...(name ? { name } : {}) };
  }

  private assertMatches(link: Link) {
    if (link.workspace.mismatch) throw new PhantomError(0, "task_repositories_mismatch", MISMATCH, { taskRepository: true });
  }

  /**
   * Whether an answer about the task has exactly the repositories and start commits it was started with, in that order. If not, the chat can
   * only be read: nothing is asked of the task, and above all it isn't started again. The next answer that has them ends that.
   */
  private checkSources(link: Link, task: any) {
    if (link.root || !task) return;
    let sources: TaskSource[] | null = null;
    try {
      sources = additionalSources(task);
    } catch {}
    const first = task.source;
    // Nobody knows yet what an unread one should have: the first whole answer says it.
    const same = !!sources && isSource(first) && (link.unread || (first.repositoryId === link.repositoryId && first.revision === link.revision && sameSources(sources, link.additional)));
    if (same) {
      const { defaultBranch } = this.knownRepo(first.repositoryId);
      const moved = link.workspace.repoId !== first.repositoryId;
      // What is known of its branches stays, unless it is of another repository.
      const { branch, baseBranch } = moved ? { branch: validBranch(first.branch) ? first.branch : defaultBranch, baseBranch: defaultBranch } : link.workspace;
      this.setSources(link, { repositoryId: first.repositoryId, revision: first.revision, additional: sources!, branch, baseBranch });
    }
    if (!!link.workspace.mismatch === !same) return;
    link.workspace = { ...link.workspace, mismatch: !same };
    this.emit({ type: "workspaceMismatch", workspaceId: link.workspace.id, mismatch: !same });
  }

  /** What a task has, in every place at once: what its commands are about, where its chat is listed, and what the chat and its changes show. */
  private setSources(link: Link, { repositoryId, revision, additional, branch, baseBranch }: Pick<Link, "repositoryId" | "revision" | "additional"> & Pick<Workspace, "branch" | "baseBranch">) {
    const { workspace } = link;
    const relisted = workspace.repoId !== repositoryId || workspace.branch !== branch || workspace.baseBranch !== baseBranch;
    const changed = workspace.repoId !== repositoryId || link.repositoryId !== repositoryId || link.revision !== revision || !sameSources(additional, link.additional);
    Object.assign(link, { repositoryId, revision, additional, unread: false });
    // They were read as another repository's.
    if (changed) link.results.clear();
    if (relisted) {
      link.workspace = { ...workspace, repoId: repositoryId, branch, baseBranch };
      this.announceRepos();
      this.emit({ type: "workspaceRepository", workspaceId: link.workspace.id, repoId: repositoryId, branch, baseBranch });
    }
    if (changed && link.snapshot?.task) this.emit(this.taskEvent(link, link.snapshot.task));
  }

  /** Its repositories are those that were checked, never what an answer says that doesn't match. */
  private taskEvent(link: Link, task: Record<string, any>): CoreEvent {
    const { additional: _, ...event } = cloudTask(link.session.id, task, hasEnded(task, link.log?.failure ?? null)) as Extract<CoreEvent, { type: "cloudTask" }>;
    return { ...event, repositoryId: link.repositoryId, ...(link.additional.length ? { additional: link.additional.map(({ repositoryId, path }) => ({ repositoryId, ...(path ? { path } : {}) })) } : {}) };
  }

  /** The account may have lost it: the chat is still the user's, and its name is not known any more. */
  private knownRepo(id: string): CloudRepo {
    const repo = this.repos.get(id) ?? { id, name: NO_REPOSITORY_NAME, path: "", defaultBranch: "", url: "", permissions: [] };
    this.repos.set(id, repo);
    return repo;
  }

  /** A write to what the lists say about a chat: no answer asked for before it is done counts. */
  private async holding<T>(link: Link, write: () => Promise<T>): Promise<T> {
    link.asOf = Infinity;
    try {
      return await write();
    } finally {
      link.asOf = ++this.clock;
    }
  }

  /** Archives or restores, and returns the task as the cloud then has it. Without an answer the task is read again: whether it happened, and the date, is only the cloud's to say. */
  private async lifecycle(link: Link, action: "archive" | "restore"): Promise<any> {
    let lost: unknown;
    const task = await this.mutate(link, "POST", action, {}).then(
      (answer) => answer?.task,
      (e) => {
        if (e instanceof PhantomError && e.definite) throw e;
        lost = e;
      },
    );
    const done = (t: any) => t?.id === link.taskId && (t.status === ARCHIVED) === (action === "archive") && t.status !== "expired";
    if (done(task)) return task;
    const now = await this.read(linkPath(link)).then((snapshot) => snapshot?.task, () => null);
    if (done(now)) return now;
    if (action === "restore" && now?.status === "expired") throw new PhantomError(410, "task_unavailable", "The task was deleted");
    throw lost ?? new Error(`Suneiro Cloud did not confirm that the task was ${action}d`);
  }

  private async rename(link: Link, name: string) {
    const title = oneLine(name);
    if (!title) throw new Error("Enter a title");
    if (title.length > MAX_TITLE) throw new Error(`A title can have at most ${MAX_TITLE} characters`);
    await this.requireFeature("rename");
    // Before its first message the chat exists only here; `submit` sends the title along then.
    const answer = link.taskId ? await this.holding(link, () => this.mutate(link, "PATCH", "", { title })) : null;
    this.setTitle(link, serverTitle(answer?.task) ?? title);
  }

  private setTitle(link: Link, title: string) {
    if (link.workspace.title === title) return;
    link.workspace = { ...link.workspace, title };
    this.emit({ type: "workspaceTitle", workspaceId: link.workspace.id, title });
  }

  private async connectedCaps() {
    this.options.auth.assertAnswered();
    if (!this.options.auth.account().connected) return null;
    const { subject } = this.options.auth.account();
    const { machines } = this;
    this.caps ??= this.read("/v1/capabilities").then(
      (caps) => {
        // Meanwhile the user chose another default, and the cloud has it.
        if (this.machines !== machines) caps = { ...caps, machineSizes: this.machines!.sizes };
        // Signed out meanwhile: nothing of the last account comes back.
        if (this.options.auth.account().subject !== subject) return caps;
        this.known = { subject, caps };
        this.retention = chatRetention(caps);
        const seconds = caps?.limits?.maxExecutionSeconds;
        this.maxSeconds = Number.isInteger(seconds) && seconds > 0 ? seconds : undefined;
        this.privateAvailable = caps?.repositoryAccess?.connect?.available === true && caps?.features?.privateRepositories === true;
        this.authorized = Array.isArray(caps?.repositories) ? new Set(caps.repositories.map((r: any) => r?.id)) : null;
        for (const repository of caps?.repositories ?? []) this.addRepository(repository);
        this.announceRepos();
        this.emit({ type: "cloudTasks", closed: tasksClosed(caps), agents: caps?.agents, archiveDays: archiveDays(caps), machineSizes: caps?.machineSizes, schedules: readScheduleLimits(caps) });
        this.tellZone(caps);
        // The queue was switched on or off: every chat that is open has another list now.
        const on = caps?.features?.messageQueue === true;
        for (const link of this.links.values()) if (link.queue !== undefined && link.queue !== on) void this.syncAgain(link);
        return caps;
      },
      (e) => {
        this.caps = null;
        throw e;
      },
    );
    return this.caps;
  }

  /** The user's time zone, for schedules: said once per start and account if the cloud has another one. It works without it, so a refusal shows nothing. */
  private tellZone(caps: any) {
    if (caps?.features?.schedules !== true || this.zoneTold === this.accounts) return;
    this.zoneTold = this.accounts;
    const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
    if (timeZone && caps.settings?.timeZone !== timeZone) void this.write("PATCH", "/v1/settings", { timeZone }).catch(() => {});
  }

  /** What the cloud last said. While it is asked again, or can't answer, everything goes on with that: the cloud decides about each request anyway. */
  private async knownCaps() {
    this.options.auth.assertAnswered();
    const { connected, subject } = this.options.auth.account();
    return connected && this.known?.subject === subject ? this.known!.caps : this.connectedCaps();
  }

  /** Capabilities with the features the web cannot offer turned off. `fresh`: not the last known ones while they are being read. */
  private async capabilities(fresh = false) {
    const caps = await (fresh ? this.connectedCaps() : this.knownCaps());
    if (!caps) throw new Error("Sign in to Suneiro Cloud first");
    const features = { ...(caps.features ?? {}) };
    for (const name of WEB_DISABLED_FEATURES) if (name in features) features[name] = false;
    return { ...caps, features };
  }

  private async agent(family: string) {
    return (await this.knownCaps())?.agents?.find((a: any) => a.family === family) ?? null;
  }

  // ---- Repositories and task list ----

  private toRepo({ url: _url, permissions: _permissions, ...repo }: CloudRepo): Repo {
    return this.reachable(repo.id) ? repo : { ...repo, unavailable: true };
  }

  private reachable(repositoryId: string) {
    return this.authorized?.has(repositoryId) ?? true;
  }

  /** The account's repositories, and those it lost while chats of them remain. */
  private repoList(): Repo[] {
    const used = new Set([...this.links.values()].map((l) => l.repositoryId));
    const offered = (r: CloudRepo) => this.reachable(r.id) && (r.visibility !== "private" || this.privateAvailable);
    return [...this.repos.values()].filter((r) => offered(r) || used.has(r.id)).map((r) => this.toRepo(r));
  }

  private announceRepos() {
    const repos = this.repoList();
    const now = JSON.stringify(repos);
    if (now === this.announcedRepos) return;
    this.announcedRepos = now;
    this.emit({ type: "cloudRepositories", repos });
  }

  private addRepository(value: any): CloudRepo | null {
    const parsed = typeof value?.url === "string" ? parseGitHubRepo(value.url) : null;
    if (!parsed || typeof value.id !== "string") return null;
    const permissions = Array.isArray(value.permissions) ? value.permissions.filter((p: unknown): p is string => p === "read" || p === "publish") : [];
    const visibility = value.visibility === "private" ? "private" : value.visibility === "public" ? "public" : undefined;
    const known = this.repos.get(value.id);
    const repo: CloudRepo = { id: value.id, name: value.label ?? `${parsed.owner}/${parsed.name}`, path: canonicalUrl(parsed), defaultBranch: known?.defaultBranch ?? "", url: canonicalUrl(parsed), permissions, ...(visibility ? { visibility } : {}) };
    this.repos.set(repo.id, repo);
    return repo;
  }

  /** Now it is known, also for the chats that are open already. */
  private setDefaultBranch(repo: CloudRepo, branch: string) {
    if (repo.defaultBranch !== branch) {
      repo.defaultBranch = branch;
      // Capabilities read meanwhile put a copy in its place.
      const listed = this.repos.get(repo.id);
      if (listed) listed.defaultBranch = branch;
      this.announceRepos();
    }
    for (const link of this.links.values()) {
      if (link.repositoryId !== repo.id || link.workspace.baseBranch) continue;
      link.workspace = { ...link.workspace, branch: link.workspace.branch || branch, baseBranch: branch };
      this.emit({ type: "workspaceBranch", workspaceId: link.workspace.id, branch: link.workspace.branch, baseBranch: branch });
    }
  }

  /**
   * The cloud doesn't say which branch is a repository's default. Asked once per repository and page, when a chat of
   * it is opened; until then, and when nobody answers, the chat names none.
   */
  private learnDefaultBranch(link: Link) {
    const repo = this.repos.get(link.repositoryId);
    if (link.root || link.workspace.baseBranch || !repo || !this.reachable(repo.id)) return;
    if (repo.defaultBranch) return this.setDefaultBranch(repo, repo.defaultBranch);
    if (this.branchLookups.has(repo.id)) return;
    this.branchLookups.add(repo.id);
    const { accounts } = this;
    void this.defaultBranch(repo)
      .then((branch) => {
        if (branch && accounts === this.accounts) this.setDefaultBranch(repo, branch);
      })
      .catch(() => {});
  }

  private async defaultBranch(repo: CloudRepo): Promise<string | null> {
    if (repo.visibility !== "private") return githubDefaultBranch(parseGitHubRepo(repo.url)!, this.fetch).then((branch) => (branch && validBranch(branch) ? branch : null));
    if ((await this.capabilities()).repositoryAccess?.refs !== true) return null;
    // Its own read: a lookup of one page must not stand in for the lists that a new task is started from.
    const result = await this.read(`/v1/repositories/${encodeURIComponent(repo.id)}/refs?kind=branches&page=1`);
    return result?.repositoryId === repo.id && validBranch(result.defaultBranch) ? result.defaultBranch : null;
  }

  private async registerPublic(url: string) {
    const parsed = parseGitHubRepo(url);
    if (!parsed) throw new Error("Enter a public GitHub repository as owner/repo or https://github.com/owner/repo");
    const response = await this.write("POST", "/v1/repositories/public", { url: canonicalUrl(parsed) });
    const repository = response?.repository;
    if (repository?.visibility !== "public" || !this.addRepository(repository)) throw new Error("Server did not confirm a public GitHub repository");
    this.authorized?.add(repository.id);
    this.caps = null;
    return response;
  }

  private async addPublic(spec: string): Promise<CloudRepo> {
    const parsed = parseGitHubRepo(spec);
    if (!parsed) throw new Error("Enter a public GitHub repository as owner/repo or https://github.com/owner/repo");
    await this.load();
    const url = canonicalUrl(parsed).toLowerCase();
    const known = [...this.repos.values()].find((r) => this.reachable(r.id) && r.url.toLowerCase() === url);
    if (known) return known;
    const response = await this.registerPublic(spec);
    return this.repos.get(response.repository.id)!;
  }

  private async load(): Promise<void> {
    this.options.auth.assertAnswered();
    if (!this.options.auth.account().connected) return;
    this.loaded ??= (async () => {
      await this.connectedCaps();
      await this.readTasks(false);
      await this.restoreDrafts();
      this.linkRelatedTasks();
      this.started = true;
    })().catch((e) => {
      this.loaded = null;
      throw e;
    });
    return this.loaded;
  }

  /** Reads the list again, one reader at a time, and tells the app what changed. */
  private refresh(recent: boolean): Promise<void> {
    const run = async () => {
      if (!this.options.auth.account().connected) return;
      if (!recent) this.caps = null;
      if (this.loaded) {
        await this.loaded;
        await (recent ? this.knownCaps() : this.connectedCaps());
        // Before the list, which would show a task whose start had no clear answer a second time.
        for (const link of [...this.links.values(), this.root]) if (link?.uncertain) await this.settle(link).catch(() => {});
        await this.readTasks(recent);
        this.linkRelatedTasks();
      } else await this.load();
      this.announceRepos();
      for (const link of this.links.values()) this.announce(link);
      for (const link of this.links.values()) this.followQuestion(link);
    };
    this.syncing = this.syncing.catch(() => {}).then(run);
    return this.syncing;
  }

  /** An agent waits in a chat that isn't open here: its question, and whatever ends it, comes from the task's own events. */
  private followQuestion(link: Link) {
    // The list can know of an end that the chat's stream didn't bring.
    if (link.status !== "waiting_for_input" && !link.sync && link.log?.open().length) return void this.syncOnce(link).catch(() => {});
    if (link.status !== "waiting_for_input" || !link.taskId || link.sync || link.stream || link.workspace.status === ARCHIVED) return;
    // What was said before is read with the chat, once it is opened.
    link.quiet = !link.log;
    void this.syncOnce(link)
      .then(() => {
        link.quiet = false;
        if (!link.purged) this.startStream(link);
      })
      // The next list tries again.
      .catch(() => {})
      .finally(() => (link.quiet = false));
  }

  private announce(link: Link) {
    if (link.listed || link.workspace.status === ARCHIVED) return;
    link.listed = true;
    this.emit({ type: "workspaceAdded", workspace: { ...link.workspace } }, { type: "sessionAdded", session: { ...link.session } });
  }

  /** The account's chats: every page, merged by id. */
  private async readTasks(recent: boolean) {
    const askedAt = ++this.clock;
    const { accounts } = this;
    const seen = new Set<string>();
    let sorted = false;
    const read = async (cursor?: string): Promise<string | undefined> => {
      const at = ++this.clock;
      const page = await this.read(`/v1/tasks?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      if (accounts !== this.accounts) return undefined;
      if (!Array.isArray(page?.tasks)) throw new Error("Cloud task list omitted tasks");
      for (const task of page.tasks) {
        if (typeof task?.id !== "string") continue;
        seen.add(task.id);
        sorted ||= typeof task.lastActivityAt === "string";
        this.importTask(task, at);
      }
      return typeof page.nextCursor === "string" ? page.nextCursor : undefined;
    };
    let cursor = await read();
    // All of them are on the first page, or Root tells of one that isn't: then a missing one was perhaps deleted, and its text must not stay.
    // And none is due to be deleted, which only its absence from every page shows.
    if (recent && sorted && cursor && [...this.namedByRoot()].every((id) => seen.has(id)) && ![...this.links.values()].some(isDue)) return;
    const cursors = new Set<string>();
    while (cursor) {
      if (cursors.has(cursor)) throw new Error("Cloud task pagination made no progress");
      cursors.add(cursor);
      cursor = await read(cursor);
    }
    // A chat that became active meanwhile moved to the top, past the pages already read.
    if (cursors.size) await read();
    for (const link of [...this.links.values()]) if (link.taskId && !link.deleting && (link.since ?? 0) < askedAt && !seen.has(link.taskId)) await this.checkMissing(link);
    await this.checkNamed();
  }

  // Historical references do not themselves authorize navigation.
  canOpenTask = (id: string) => !this.closed && !this.removed.has(id) && !!this.byTask(id);

  private namedByRoot = () => chatsIn(this.root?.log?.rows() ?? []);

  /** Root's rows can tell of a chat that this tab never had in its list, because it was deleted before: until the chat is erased, the cloud still sends its text. */
  private async checkNamed() {
    const { root } = this;
    let found = false;
    for (const id of this.namedByRoot()) {
      if (this.removed.has(id) || this.byTask(id)) continue;
      const gone = await this.read(`/v1/tasks/${encodeURIComponent(id)}`).then(
        (snapshot) => snapshot?.task?.status === "expired",
        // Not 404: a deleted task is still known there, so that ID was never a task.
        (e) => e instanceof PhantomError && e.status === 410,
      );
      if (this.root !== root) return;
      if (gone) this.removed.add(id);
      found ||= gone;
    }
    if (found) this.forgetChats(root!);
  }

  /** The list leaves out deleted and expired chats. Only the task itself says which it was; anything else keeps the chat. */
  private async checkMissing(link: Link) {
    const gone = await this.read(linkPath(link)).then(
      (snapshot) => snapshot?.task?.status === "expired",
      async (e) => {
        if (!(e instanceof PhantomError) || ![404, 410].includes(e.status)) return false;
        if (e.status === 410) return true;
        // Also the answer for a repository that the account just lost.
        this.caps = null;
        return await this.connectedCaps().then((caps) => !!caps && this.reachable(link.repositoryId), () => false);
      },
    );
    if (gone && this.links.get(link.workspace.id) === link) this.drop(link, true);
  }

  /** Title and time of the last activity are the cloud's; every answer about the task brings them. */
  private adopt(link: Link, task: any, askedAt: number): boolean {
    if (askedAt <= (link.asOf ?? 0)) return false;
    link.asOf = askedAt;
    link.archive = readArchive(task);
    link.restorableUntil = restorableUntil(task);
    link.times = { createdAt: task?.createdAt, executionExpiresAt: task?.executionExpiresAt, availabilityReason: task?.availabilityReason, pause: pauseOf(task) };
    const title = serverTitle(task);
    if (title) this.setTitle(link, title);
    if (Array.isArray(task?.turns)) this.setAsks(link, asksOf(task));
    const schedule = readSchedule(task);
    if (JSON.stringify(schedule) !== JSON.stringify(link.workspace.schedule)) {
      link.workspace = { ...link.workspace, schedule };
      this.emit({ type: "workspaceSchedule", workspaceId: link.workspace.id, schedule });
    }
    const at = Date.parse(task?.lastActivityAt);
    if (at && at !== link.workspace.lastActivityAt) {
      link.workspace = { ...link.workspace, lastActivityAt: at };
      this.emit({ type: "workspaceActivity", workspaceId: link.workspace.id, at });
    }
    return true;
  }

  private setAsks(link: Link, asks: string | null) {
    if ((link.workspace.asks ?? null) === asks) return;
    link.workspace = { ...link.workspace, asks };
    this.emit({ type: "workspaceAsks", workspaceId: link.root ? ROOT_ID : link.workspace.id, asks });
  }

  private importTask(task: any, askedAt = ++this.clock) {
    if (typeof task?.id !== "string" || this.removed.has(task.id)) return;
    const known = this.byTask(task.id);
    if (isGone(task, known)) {
      if (known) this.drop(known, true);
      return;
    }
    if (known) {
      if (!this.adopt(known, task, askedAt)) return;
      this.checkSources(known, task);
      known.status = task.status;
      // Cleared elsewhere, for example by Root.
      if (task.status === ARCHIVED && known.workspace.status !== ARCHIVED) {
        known.stream?.abort();
        known.listed = false;
        known.workspace = { ...known.workspace, status: ARCHIVED, archivedAt: Date.parse(task.updatedAt) || Date.now() };
        this.emit({ type: "workspaceStatus", workspaceId: known.workspace.id, status: ARCHIVED });
      } else if (task.status !== ARCHIVED && known.workspace.status === ARCHIVED) {
        known.workspace = { ...known.workspace, status: "ready", archivedAt: null, deleteAt: null };
        known.listed = false;
      }
      this.announceArchive(known);
      return;
    }
    if (this.creating) return;
    const repositoryId = task.source?.repositoryId;
    if (typeof repositoryId !== "string") return;
    let additional: TaskSource[] = [];
    let unread = false;
    try {
      additional = additionalSources(task);
    } catch {
      // It stays in the list, and can be read.
      unread = true;
    }
    if (!isSource(task.source)) unread = true;
    const repo = this.knownRepo(repositoryId);
    const archived = task.status === ARCHIVED;
    const archive = readArchive(task);
    const created = Date.parse(task.createdAt) || Date.now();
    const active = Date.parse(task.lastActivityAt);
    const schedule = readSchedule(task);
    const workspace: Workspace = {
      id: task.id,
      repoId: repo.id,
      name: `Cloud · ${task.id.slice(0, 8)}`,
      // The cloud names no branch yet; the task's own one exists only once it is pushed.
      branch: validBranch(task.source.branch) ? task.source.branch : repo.defaultBranch,
      baseBranch: repo.defaultBranch,
      path: `phantom://${task.id}`,
      status: archived ? ARCHIVED : "ready",
      createdAt: created,
      title: serverTitle(task) ?? "",
      archivedAt: archived ? (archive?.archivedAt ?? (Date.parse(task.updatedAt) || created)) : null,
      deleteAt: archive?.deleteAt ?? null,
      unread: false,
      ...(active ? { lastActivityAt: active } : {}),
      ...(schedule ? { schedule } : {}),
      ...(asksOf(task) ? { asks: asksOf(task) } : {}),
      ...(unread ? { mismatch: true } : {}),
    };
    const session: Session = { id: task.id, workspaceId: task.id, agentId: task.agent?.family ?? "claude", acpSessionId: null, title: "", createdAt: created, model: task.agent?.model ?? null, effort: task.agent?.effort ?? null, parentSessionId: null };
    const parentTaskId = typeof task.parentTaskId === "string" ? task.parentTaskId : null;
    const link = this.newLink(workspace, session, task.id, repositoryId, task.source.revision, task.agent?.plan === true, { parentTaskId, additional });
    link.unread = unread;
    link.asOf = askedAt;
    link.status = task.status;
    link.since = ++this.clock;
    link.archive = archive;
    link.restorableUntil = restorableUntil(task);
    link.times = { createdAt: task?.createdAt, executionExpiresAt: task?.executionExpiresAt, availabilityReason: task?.availabilityReason, pause: pauseOf(task) };
    this.links.set(task.id, link);
  }

  private newLink(workspace: Workspace, session: Session, taskId: string | null, repositoryId: string, revision: string, plan: boolean, related: { parentTaskId?: string | null; sourceSnapshotId?: string | null; additional?: ChosenSource[] } = {}): Link {
    return { workspace, session, taskId, repositoryId, revision, additional: related.additional ?? [], plan, log: null, history: [], snapshot: null, stream: null, sync: null, uncertain: null, results: new Map(), control: false, parentTaskId: related.parentTaskId ?? null, sourceSnapshotId: related.sourceSnapshotId ?? null };
  }

  private async workspaces() {
    await this.load();
    return [...this.links.values()].map((l) => this.shown(l)).sort(byActivity);
  }

  private shown = (link: Link): Workspace => ({ ...link.workspace, ...(link.workspace.status === ARCHIVED ? { restorable: this.restorable(link) } : {}) });

  /** A chat that was never sent is only this tab's. */
  private restorable = (link: Link) => !link.taskId || !!link.archive || (link.restorableUntil ?? 0) > Date.now();

  /** What the cloud says about an archived chat, for the app, once and each time it changed. */
  private announceArchive(link: Link) {
    if (link.workspace.status !== ARCHIVED) return void (link.told = undefined);
    const archivedAt = link.archive?.archivedAt ?? link.workspace.archivedAt;
    const deleteAt = link.archive?.deleteAt ?? null;
    link.workspace = { ...link.workspace, archivedAt, deleteAt };
    const event: CoreEvent = { type: "workspaceArchive", workspaceId: link.workspace.id, archivedAt, deleteAt, restorable: this.restorable(link) };
    const told = JSON.stringify(event);
    if (told === link.told) return;
    link.told = told;
    this.emit(event);
  }

  private need(workspaceId: string) {
    const link = this.links.get(workspaceId);
    if (!link) throw new Error("This task was not found");
    return link;
  }

  private byTask(taskId: string) {
    return [...this.links.values()].find((l) => l.taskId === taskId);
  }

  // ---- Root ----

  /** The account's Root chat, or null where this deployment has none. Its history is read quietly; `connect_session` announces what follows. */
  private async rootChat() {
    if ((await this.knownCaps())?.features?.root !== true) return null;
    if (!this.root) {
      const { accounts } = this;
      const link = this.rootLink((await this.read("/v1/root"))?.task);
      // Signed out meanwhile.
      if (accounts !== this.accounts) return null;
      this.root ??= { ...link, quiet: true };
    }
    const link = this.root;
    await this.syncOnce(link);
    // Before anything is shown. Without an answer the next read of the list asks again.
    await this.checkNamed().catch(() => {});
    link.quiet = false;
    return this.root ? { session: { ...this.root.session }, held: 0 } : null;
  }

  private rootLink(task: any): Link {
    if (!validUuid(task?.id) || task.kind !== "root") throw new Error("Invalid Root chat");
    const created = Date.parse(task.createdAt) || 0;
    const workspace: Workspace = { id: ROOT_ID, repoId: ROOT_ID, name: "Root", branch: "", baseBranch: "", path: "", status: "ready", createdAt: created, title: "Root", archivedAt: null, unread: false };
    const session: Session = { id: ROOT_ID, workspaceId: ROOT_ID, agentId: task.agent?.family ?? "codex", acpSessionId: null, title: "Root", createdAt: created, model: task.agent?.model ?? null, effort: null, parentSessionId: null };
    return { ...this.newLink(workspace, session, task.id, ROOT_ID, "", false), root: true, drafts: new RootDrafts() };
  }

  /** Root's chat was deleted, here or elsewhere, and `/v1/root` is another one: nothing of the old one stays, and what still arrives for it is dropped (`isOld`). */
  private async follow(old: Link, task: any) {
    if (this.isOld(old)) return;
    const link = this.rootLink(task);
    old.stream?.abort();
    clearTimeout(old.again);
    // A message without a clear answer keeps its key, whichever chat it reached.
    Object.assign(link, { uncertain: old.uncertain, awaited: old.awaited, modelNames: old.modelNames });
    this.root = link;
    const awaited = [...(link.awaited?.keys() ?? [])];
    this.emit({ type: "rootReplaced", session: { ...link.session }, elsewhere: !old.deleting });
    try {
      await this.syncOnce(link);
      // Accepted by the old chat, and deleted with it.
      for (const operation of awaited) if (link.awaited?.delete(operation) && !this.isOld(link)) this.deletedWith(operation, old.taskId);
      if (link.uncertain) await this.settle(link).catch(() => {});
    } catch (e) {
      if (!this.isOld(link)) this.emit({ type: "cloudConnection", sessionId: ROOT_ID, connected: false, error: String(e) });
    }
    this.startStream(link);
  }

  /** The link a chat has now: Root's is another one once its chat was deleted. */
  private now = (link: Link) => (link.root && this.root) || link;

  /** Another model, or this one is gone: the list is only in Root's snapshot, and one on its way may be from before. */
  private async checkModels(link: Link, event: Extract<CoreEvent, { type: "rootModel" }>) {
    for (let i = 0; i < 2; i++) {
      await this.syncOnce(link);
      if (!link.models || (event.change === "gone" ? !link.models.offered : link.models.offered && link.models.model.id === event.model.id)) return;
    }
  }

  /** A link of Root's chat that is no longer the account's: deleted, off or signed out. */
  private isOld = (link: Link) => !!link.root && this.root !== link;

  /** Root was there and is off now. */
  private rootOff(link: Link) {
    if (this.isOld(link)) return;
    link.stream?.abort();
    clearTimeout(link.again);
    this.root = null;
    this.caps = null;
    this.emit({ type: "rootGone" });
  }

  /** What an answer about Root says of its models. `asked`: when it was asked for; one from before a change here says nothing. */
  private learnModels(link: Link, answer: any, features: Record<string, unknown>, asked = Infinity) {
    if (this.isOld(link) || asked < (link.asOf ?? 0)) return;
    const names = (link.modelNames ??= new Map());
    let state: RootModels | null = null;
    if (features.rootModels === true && Array.isArray(answer?.models)) {
      const models = answer.models.flatMap((m: any) => (typeof m?.id === "string" && m.id ? [{ id: m.id as string, name: modelName(m) ?? m.id, ...payerOf(m) }] : []));
      for (const m of models) names.set(m.id, m.name);
      const id = String(answer.task?.agent?.model ?? link.session.model ?? "");
      const always = answer?.task?.alwaysAllow;
      state = { models, model: { id, name: names.get(id) ?? null }, offered: answer.modelOffered !== false && models.some((m: RootModelChoice) => m.id === id && !m.connect), ...(always && typeof always.messages === "boolean" ? { alwaysAllow: { messages: always.messages, ...(always.messages && typeof always.since === "string" ? { since: always.since } : {}) } } : {}) };
    }
    if (link.permissionUnknownSince !== undefined) {
      if (state?.alwaysAllow && Number.isFinite(asked) && asked > link.permissionUnknownSince && answer.task.id === link.taskId) {
        link.permissionUnknownSince = undefined;
      } else if (state) {
        state.alwaysAllow = undefined;
      }
    }
    if (JSON.stringify(state) === JSON.stringify(link.models ?? null)) return;
    link.models = state;
    this.emit({ type: "rootModels", state });
  }

  /** Root answers with this model from the next message on. Fails with the reason when the cloud doesn't have the change. */
  private async setRootModel(model: string) {
    const link = this.root;
    if (!link?.models || typeof model !== "string") throw new Error("Root's model can't be chosen in Suneiro Cloud");
    if (link.changing || link.deleting) throw new Error("Root's chat is being changed already. Try again in a moment.");
    const change = this.changeModel(link, model);
    // A message sent meanwhile waits for it (`promptRoot`).
    link.changing = change.then(() => null, (e: unknown) => e ?? new Error());
    try {
      await change;
    } catch (e) {
      // What was read meanwhile didn't count.
      void this.syncOnce(link).catch(() => {});
      throw e;
    } finally {
      link.changing = undefined;
    }
  }

  /** "Always allow" for Root's messages to tasks, on or off. Its new state comes from the cloud's answer, never assumed. */
  private async setRootAlwaysAllow(on: boolean) {
    const link = this.root;
    if (!link?.models?.alwaysAllow || typeof on !== "boolean") throw new Error("This setting isn't available in Suneiro Cloud yet");
    if (link.changing || link.deleting) throw new Error("Root's chat is being changed already. Try again in a moment.");
    const change = this.changeAlwaysAllow(link, on);
    // As with model changes, a prompt sent meanwhile depends on this choice.
    link.changing = change.then(() => null, () => new PhantomError(0, "root_setting_unconfirmed", "Check Always allow before sending"));
    try {
      await change;
    } finally {
      link.changing = undefined;
    }
  }

  private async changeAlwaysAllow(link: Link, on: boolean) {
    const { features } = await this.capabilities();
    if (this.isOld(link)) throw new Error("Root’s chat changed. Open it again.");
    let answer: any;
    try {
      answer = await this.holding(link, () => this.mutate(link, "PATCH", "", { alwaysAllowMessages: on }));
    } catch (e) {
      if (isRefusal(link, e)) throw e;
      // No clear answer: what the cloud has now says it.
      if (this.isOld(link)) throw e;
      answer = await this.read("/v1/root").catch(() => null);
    }
    if (answer?.task?.id !== link.taskId || typeof answer?.task?.alwaysAllow?.messages !== "boolean") {
      if (!this.isOld(link)) {
        link.permissionUnknownSince = ++this.clock;
          // Don't show the old switch as fact while the cloud can't confirm its state.
        if (link.models) {
          link.models = { ...link.models, alwaysAllow: undefined };
          this.emit({ type: "rootModels", state: link.models });
        }
        void this.syncAgain(link);
      }
      throw new PhantomError(0, "root_setting_unconfirmed", "Suneiro Cloud didn't confirm the change");
    }
    this.learnModels(link, answer, features);
    if (answer.task.alwaysAllow.messages !== on) throw new Error("Setting not applied");
  }

  private async changeModel(link: Link, model: string) {
    const known = link.models!;
    const { features } = await this.capabilities();
    let answer: any;
    try {
      answer = await this.holding(link, () => this.mutate(link, "PATCH", "", { model }));
    } catch (e) {
      if (e instanceof PhantomError && e.code === "unsupported_model" && Array.isArray(e.details.models)) this.learnModels(link, { models: e.details.models, task: { agent: { model: known.model.id } } }, features);
      if (isRefusal(link, e)) throw e;
      // No clear answer: which model it has now says it.
      answer = await this.read("/v1/root").catch(() => {
        throw new PhantomError(0, "root_model_unconfirmed", "Suneiro Cloud didn't confirm the model");
      });
      // The same model with another payer has the same id: until the change is there, it isn't offered.
      if (answer?.task?.agent?.model !== model || answer.modelOffered === false) throw e;
    }
    if (answer?.task?.id === link.taskId) this.learnModels(link, answer, features);
  }

  /** Deletes Root's chat; returns once the new one is there. */
  private async deleteRoot() {
    const link = this.root;
    if (!link) return;
    if (link.sending || link.changing) throw new PhantomError(409, "message_sending", "A message is still being sent");
    link.deleting = true;
    try {
      const answer = await this.mutate(link, "DELETE", "", { confirm: link.taskId }).catch(async (e) => {
        // Refused, except that the chat the user confirmed may be gone already.
        if (isRefusal(link, e) && e.code !== "confirmation_required") throw e;
        return this.read("/v1/root").catch(() => {
          throw e;
        });
      });
      if (this.isOld(link)) return;
      if (!validUuid(answer?.task?.id) || answer.task.id === link.taskId) throw new Error("Suneiro Cloud did not confirm the deletion");
      await this.follow(link, answer.task);
    } finally {
      link.deleting = false;
    }
  }

  /** What Root remembers belongs to the account, not to the chat: it stays when that is deleted. A write has a fresh key unless `key` says otherwise. */
  private async memory(method: "GET" | "POST" | "PATCH" | "DELETE", id = "", body?: unknown, key?: string): Promise<any> {
    const { accounts, root } = this;
    const path = `/v1/root/memories${id && `/${encodeURIComponent(id)}`}`;
    try {
      if (!root) throw new PhantomError(404, "not_found", "Root is off");
      const answer = await (method === "GET" ? this.read(path) : this.write(method, path, body, key));
      // Signed out meanwhile: it is another account's.
      if (accounts !== this.accounts) throw new PhantomError(0, "root_memory_unavailable", "Signed out");
      return answer;
    } catch (e) {
      if (accounts !== this.accounts || !this.root || !isRootOff(e)) throw e;
      // Root is off, or this is a cloud from before these routes.
      const off = await this.read("/v1/root").then(() => false, isRootOff);
      if (accounts !== this.accounts) throw e;
      if (!off) throw new PhantomError(404, "root_memory_unavailable", "This cloud has no memory routes");
      this.rootOff(this.root);
      throw e;
    }
  }

  private async addMemory(words: string, projectId: string | null) {
    const body = { text: checkText(words), kind: projectId ? "project" : "preference", ...(projectId ? { projectId } : {}) };
    const sent = JSON.stringify(body);
    const before = this.memoryKeys.get(sent);
    const { accounts } = this;
    const add = async (key: string) => {
      this.memoryKeys.set(sent, key);
      try {
        const entry = savedMemory(await this.memory("POST", "", body, key));
        this.memoryKeys.delete(sent);
        return entry;
      } catch (e) {
        if (accounts !== this.accounts || (e instanceof PhantomError && e.definite)) this.memoryKeys.delete(sent);
        throw e;
      }
    };
    return add(before ?? this.uuid()).catch((e) => {
      // The first try had arrived, and its entry was removed since.
      if (before && accounts === this.accounts && e instanceof PhantomError && e.code === "memory_not_found") return add(this.uuid());
      throw e;
    });
  }

  private async removeMemory(id: string) {
    const { accounts } = this;
    await this.memory("DELETE", id).catch((e) => {
      if (!(e instanceof PhantomError && e.code === "memory_not_found")) throw e;
    });
    // Its event comes, too, but perhaps not now, and not in a chat that is newer than the entry.
    if (accounts === this.accounts && this.root && !this.root.quiet) this.emit({ type: "rootMemory", sessionId: ROOT_ID, id, change: "removed" });
  }

  /** `/v1/root/claude`, for this account only, and also without Root: what is stored can always be removed. A write also changes Root's list of models. */
  private async claude(method: "GET" | "PUT" | "DELETE", body?: unknown): Promise<any> {
    const { accounts, root } = this;
    const write = () => this.write(method, CLAUDE_PATH, body);
    try {
      return await (method === "GET" ? this.read(CLAUDE_PATH) : root ? this.holding(root, write) : write());
    } finally {
      // Also when nobody knows whether it arrived. A read on its way can be from before.
      if (root && method !== "GET" && accounts === this.accounts) void this.syncAgain(root);
      // Signed out meanwhile: it is another account's.
      if (accounts !== this.accounts) throw new PhantomError(0, "signed_out", "Signed out");
    }
  }

  /** What the cloud has now, and not what a read from before says. If that fails, the next read says it. */
  private async syncAgain(link: Link) {
    await link.sync?.catch(() => {});
    if (!this.isOld(link)) await this.syncOnce(link).catch(() => {});
  }

  private async readClaude(): Promise<{ allowed: boolean; claude: RootClaude | null }> {
    let answer: any;
    try {
      answer = await this.claude("GET");
    } catch (e) {
      if (!(e instanceof PhantomError) || e.status !== 404) throw e;
      // Any other code: not for this account, or a cloud without this route.
      return { allowed: e.code === "claude_not_connected", claude: null };
    }
    const claude = readClaude(answer);
    if (!claude) throw cloudUnreachable();
    return { allowed: true, claude };
  }

  /** Nothing here keeps `secret`: a try without an answer is not made again, and what the cloud has then says how it went. */
  private async connectClaude(kind: RootClaude["kind"], secret: string): Promise<RootClaude> {
    const answer = await this.claude("PUT", { kind, secret }).catch((e) => {
      if (e instanceof PhantomError && (e.definite || e.code === "signed_out")) throw e;
      return this.readClaude().then(
        ({ claude }) => {
          if (claude?.state !== "connected") throw e;
          return claude;
        },
        () => {
          throw e;
        },
      );
    });
    return readClaude(answer) ?? (await this.readClaude()).claude ?? Promise.reject(cloudUnreachable());
  }

  private async disconnectClaude() {
    await this.claude("DELETE").catch(async (e) => {
      if (e instanceof PhantomError && (e.definite || e.code === "signed_out")) throw e;
      const now = await this.readClaude().catch(() => null);
      if (!now || now.claude) throw e;
    });
  }

  /** Where this app shows a task: Root's links carry task ids, and a task started here has other ones. */
  private async findTask(taskId: string) {
    if (!this.byTask(taskId)) await this.handlers.cloud_refresh();
    const link = this.byTask(taskId);
    // Such a list leaves out what it doesn't know (`importTask`), so it doesn't say that there is no such task.
    if (!link && this.creating) throw cloudUnreachable();
    return link ? { workspaceId: link.workspace.id, sessionId: link.session.id } : null;
  }

  private bySession(sessionId: string) {
    if (sessionId === ROOT_ID && this.root) return this.root;
    for (const link of this.links.values()) if (link.session.id === sessionId) return link;
    throw new Error("This task was not found");
  }

  // ---- Drafts ----

  /**
   * Unsent drafts exist only in this tab. While the user is on GitHub granting access, the
   * browser may discard the tab, and a billing page replaces it, so they are kept in sessionStorage (no message text, no
   * credential) and come back after the reload. `start` false only updates what was kept.
   */
  private saveDrafts(start: boolean) {
    const storage = this.options.draftStorage;
    if (!storage || (!start && !storage.getItem(DRAFTS_KEY))) return;
    const drafts: SavedDraft[] = [...this.links.values()]
      .filter((l) => !l.taskId && l.workspace.status !== ARCHIVED)
      .map(({ workspace, session, repositoryId, revision, additional, plan, parentTaskId, sourceSnapshotId, machineSize, uncertain, posting }) => ({ workspace, session, repositoryId, revision, ...(additional.length ? { additional } : {}), plan, parentTaskId, sourceSnapshotId, machineSize, operation: posting ?? uncertain?.operation, sentAt: posting ? Date.now() : uncertain?.at }));
    storage.setItem(DRAFTS_KEY, JSON.stringify({ subject: this.options.auth.account().subject, at: Date.now(), drafts }));
  }

  private async restoreDrafts() {
    const storage = this.options.draftStorage;
    let saved: { subject?: unknown; at?: unknown; drafts?: SavedDraft[] } | null = null;
    try {
      saved = JSON.parse(storage?.getItem(DRAFTS_KEY) ?? "null");
    } catch {}
    if (!saved) return;
    const current = saved.subject === this.options.auth.account().subject && typeof saved.at === "number" && Date.now() - saved.at < DRAFTS_TTL_MS;
    if (!current || !Array.isArray(saved.drafts)) return storage!.removeItem(DRAFTS_KEY);
    for (const draft of saved.drafts) {
      if (!draft?.workspace?.id || this.links.has(draft.workspace.id) || !this.repos.has(draft.repositoryId) || !validSha(draft.revision) || (draft.additional && !(Array.isArray(draft.additional) && draft.additional.every((s) => typeof s?.repositoryId === "string" && (validSha(s.revision) || !isReady(s)))))) continue;
      const link = this.newLink(withRealBranch(draft.workspace), draft.session, null, draft.repositoryId, draft.revision, draft.plan === true, draft);
      // The page that looked it up is gone.
      link.additional = link.additional.map((s) => (s.adding ? { repositoryId: s.repositoryId, revision: "", problem: "Adding it wasn't finished." } : s));
      if (typeof draft.machineSize === "string") link.machineSize = draft.machineSize;
      this.links.set(draft.workspace.id, link);
      if (!draft.operation) continue;
      // It may have become a task, which is in the list then.
      link.uncertain = { operation: draft.operation, at: draft.sentAt, reloaded: true };
      await this.settle(link, true).catch(() => {});
    }
  }

  private async createDraft(repoId: string, branch: string | null, pr: number | null, revision: string | null = null, expectedRevision: string | null = null, also: string[] = []) {
    if (expectedRevision !== null && (!validSha(expectedRevision) || revision !== null)) throw new Error("The picked head must be a full commit SHA, without a pasted commit");
    await this.load();
    let caps = await this.capabilities();
    // It may run tasks again since it was last asked.
    if (tasksClosed(caps)) {
      this.caps = null;
      caps = await this.capabilities(true);
    }
    const repo = this.repos.get(repoId);
    if (!repo) throw new Error("Add the GitHub repository first.");
    const agent = caps.agents?.find((a: any) => a.available === true);
    if (!agent) throw new Error(TASKS_CLOSED);
    const source = await this.startPoint(repo, caps, branch, pr, revision, expectedRevision);
    const id = this.uuid();
    const workspace: Workspace = { id, repoId, name: `Cloud · ${id.slice(0, 8)}`, branch: source.branch, baseBranch: source.baseBranch, path: `phantom://${id}`, status: "ready", createdAt: Date.now(), title: "", archivedAt: null, unread: false };
    const session: Session = { id: this.uuid(), workspaceId: id, agentId: agent.family, acpSessionId: null, title: "", createdAt: Date.now(), model: agent.models?.[0] ?? null, effort: null, parentSessionId: null };
    const link: Link = { ...this.newLink(workspace, session, null, repo.id, source.revision, false), listed: true };
    // All of them are there from the start, so nothing can be sent without one that is still looked up.
    link.additional = [...new Set(also)].filter((other) => other !== repoId).map((repositoryId) => ({ repositoryId, revision: "", adding: true }));
    this.links.set(id, link);
    for (const entry of link.additional) void this.resolveAdded(link, entry, null, null, null, null).catch(() => {});
    return { ...workspace };
  }

  /** What a repository starts from: the head of a branch or a pull request, or a commit. */
  private async startPoint(repo: CloudRepo, caps: any, branch: string | null, pr: number | null, revision: string | null, expectedRevision: string | null) {
    let source: { revision: string; branch: string; baseBranch: string };
    if (repo.visibility === "private") {
      // The browser holds no GitHub credential. It starts from a branch or pull request the
      // cloud's ref lookup reported (names and SHAs only), or from a commit the user pasted;
      // either way the cloud checks the commit with its own scoped grant when the task launches.
      if (caps.features?.privateRepositories !== true) throw new Error("Private repositories can't be used in Suneiro Cloud right now.");
      if (revision !== null) {
        if (pr !== null) throw new Error("Choose a pull request or a commit, not both");
        if (!validSha(revision)) throw new Error("Start a private repository task from a full 40-character commit SHA");
        if (branch !== null && !validBranch(branch)) throw new Error("Invalid base branch name");
        source = { revision, branch: `${revision.slice(0, 12)}`, baseBranch: branch ?? repo.defaultBranch };
      } else if (pr !== null) {
        const found = (await this.repositoryRefs(repo, "pulls", true, this.refLookups.get(`${repo.id}:pulls`)?.pages)).pulls.find((p) => p.number === pr);
        if (!found) throw new Error(`Pull request #${pr} is not open in ${repo.name}`);
        // A fork's code would run in this sandbox with read access to the private
        // repository, and its branch name would come into the repository on publish.
        if (found.crossRepository) throw new Error(FORK_PR_REFUSED);
        if (expectedRevision !== null && found.headSha !== expectedRevision)
          throw new Error(`Pull request #${pr} has new commits since the list was loaded (now ${found.headSha.slice(0, 12)}). Pick it again.`);
        source = { revision: found.headSha, branch: found.headRef, baseBranch: found.baseRef };
      } else {
        const refs = await this.repositoryRefs(repo, "branches", true, this.refLookups.get(`${repo.id}:branches`)?.pages);
        const name = branch ?? refs.defaultBranch;
        const found = refs.branches.find((b) => b.name === name);
        if (!name || !found) throw new Error(branch ? `Branch ${branch} was not found in ${repo.name}` : `Choose a branch of ${repo.name}`);
        if (expectedRevision !== null && found.sha !== expectedRevision)
          throw new Error(`Branch ${found.name} moved since the list was loaded (now ${found.sha.slice(0, 12)}). Pick it again.`);
        source = { revision: found.sha, branch: found.name, baseBranch: refs.defaultBranch ?? found.name };
      }
    } else {
      if (revision !== null || expectedRevision !== null) throw new Error("Public repository tasks start from the branch head GitHub reports");
      source = await this.resolveRevision(parseGitHubRepo(repo.url)!, branch, pr);
      // A branch task's base is the repository's default branch; a PR's base is not.
      if (pr === null) this.setDefaultBranch(repo, source.baseBranch);
    }
    return source;
  }

  /** The chat of a task that hasn't started and can still get another repository. */
  private draftFor(sessionId: string) {
    const link = this.bySession(sessionId);
    notStarted(link);
    if (link.parentTaskId || link.sourceSnapshotId) throw new Error(RELATED_UNSUPPORTED);
    return link;
  }

  private setAdditional(link: Link, additional: ChosenSource[]) {
    link.additional = additional;
    this.saveDrafts(false);
    this.emit(this.draftRepositories(link));
  }

  private draftRepositories(link: Link): CoreEvent {
    return { type: "cloudDraftRepositories", sessionId: link.session.id, repositories: link.additional.map(({ repositoryId, branch, adding, problem }) => ({ ...this.named(repositoryId), ...(branch ? { branch } : {}), ...(adding ? { adding } : {}), ...(problem === undefined ? {} : { problem }) })) };
  }

  private async addTaskRepository({ sessionId, repoId, branch, pr, revision, expectedRevision }: { sessionId: string; repoId: string; branch: string | null; pr: number | null; revision: string | null; expectedRevision: string | null }) {
    const link = this.draftFor(sessionId);
    const before = link.additional.find((s) => s.repositoryId === repoId);
    if (repoId === link.repositoryId || (before && before.problem === undefined)) throw new Error("This repository is in the task already.");
    const max = maxRepositories(this.known?.caps?.features, this.known?.caps?.limits);
    if (!before && link.additional.length + 1 >= max) throw new Error(max < 2 ? "Tasks with several repositories aren't available right now." : `A task can have at most ${max} repositories.`);
    // Its place is the order of choice, whichever lookup ends first. One that failed keeps its place.
    const entry: ChosenSource = { repositoryId: repoId, revision: "", adding: true };
    this.setAdditional(link, before ? link.additional.map((s) => (s === before ? entry : s)) : [...link.additional, entry]);
    await this.resolveAdded(link, entry, branch, pr, revision, expectedRevision);
  }

  /** Looks up where a chosen repository starts. Until that is known, and when it fails, the task can't start. */
  private async resolveAdded(link: Link, entry: ChosenSource, branch: string | null, pr: number | null, revision: string | null, expectedRevision: string | null) {
    // Removed, signed out or deleted meanwhile: then it is nobody's any more.
    const put = (next: ChosenSource) => {
      if (this.links.get(link.workspace.id) === link && !link.taskId && link.additional.includes(entry)) this.setAdditional(link, link.additional.map((s) => (s === entry ? next : s)));
    };
    try {
      const caps = await this.capabilities();
      const max = maxRepositories(caps.features, caps.limits);
      if (max < 2) throw new Error("Tasks with several repositories aren't available right now.");
      if (link.additional.indexOf(entry) + 1 >= max) throw new Error(`A task can have at most ${max} repositories.`);
      const repo = this.repos.get(entry.repositoryId);
      if (!repo || !this.reachable(repo.id)) throw new Error("Connect it on GitHub first.");
      const source = await this.startPoint(repo, caps, branch, pr, revision, expectedRevision);
      put({ repositoryId: repo.id, revision: source.revision, branch: source.branch });
    } catch (e) {
      put({ repositoryId: entry.repositoryId, revision: "", problem: errorText(e) });
      throw e;
    }
  }

  private async configureDraft({ sessionId, agentId, model, effort }: { sessionId: string; agentId: string; model: string | null; effort: string | null }) {
    const link = this.bySession(sessionId);
    notStarted(link);
    const caps = await this.capabilities();
    // Meanwhile the user may have sent the message, deleted the chat or signed out. From here on nothing waits: it is stored, or it has failed.
    if (this.bySession(sessionId) !== link) throw new Error("This task was not found");
    notStarted(link);
    const agent = caps.agents?.find((a: any) => a.family === agentId);
    if (agent?.available !== true) throw agentUnavailable(caps, agentId);
    if (model && !agent.models?.includes(model)) throw modelNotOffered(link);
    link.session = { ...link.session, agentId, model, effort };
    this.saveDrafts(false);
    this.emit({ type: "sessionChanged", session: { ...link.session } });
    this.draftState(link, caps);
    return { ...link.session };
  }

  private setMachine(link: Link, size: string | null) {
    link.machineSize = size;
    this.saveDrafts(false);
    this.emit({ type: "cloudMachine", sessionId: link.session.id, size });
  }

  /** Before a task is created: a machine that is gone starts nothing, also when the whole choice is. The app takes the pick back and says so. */
  private async checkMachine(link: Link) {
    if (!link.machineSize) return;
    if (!machineById(machineSizes(await this.knownCaps()), link.machineSize)) throw Object.assign(new Error(MACHINE_REFUSED), { code: MACHINE_UNAVAILABLE });
  }

  private async emitDraftState(link: Link) {
    this.draftState(link, await this.capabilities());
  }

  private draftState(link: Link, caps: any) {
    const agent = caps.agents?.find((a: any) => a.family === link.session.agentId);
    this.emit(
      { type: "sessionState", sessionId: link.session.id, state: "idle", error: null },
      { type: "sessionCapabilities", sessionId: link.session.id, capabilities: { steering: false, images: caps.features?.imageUploads === true && agent?.images === true, resume: false, load: false } },
      { type: "sessionMode", sessionId: link.session.id, plan: link.plan },
      ...(link.additional.length ? [this.draftRepositories(link)] : []),
      ...(link.machineSize ? [{ type: "cloudMachine", sessionId: link.session.id, size: link.machineSize } as const] : []),
      { type: "cloudConnection", sessionId: link.session.id, connected: true, error: null },
    );
  }

  // ---- Deleting a chat ----

  /** Returns once the cloud confirmed that the chat is gone (or already was); throws otherwise, and the chat stays. */
  private async deleteChat(workspaceId: string) {
    const link = this.links.get(workspaceId);
    if (!link) return;
    if (link.sending) throw new PhantomError(409, "message_sending", "A message is still being sent");
    // The first prompt's acknowledgement was lost: there may be a task whose id is unknown.
    if (!link.taskId && unsure(link)) throw new PhantomError(409, "start_unconfirmed", "The task's start is unconfirmed");
    if (link.taskId) {
      link.deleting = true;
      try {
        await this.deleteTask(link, link.taskId);
      } catch (error) {
        // The answer was lost, but the chat's stream said meanwhile that it is gone.
        if (this.links.get(workspaceId) === link) throw error;
      } finally {
        link.deleting = false;
      }
    }
    if (this.links.get(workspaceId) === link) this.drop(link, false);
  }

  private async deleteTask(link: Link, taskId: string) {
    try {
      const answer = await this.write("DELETE", linkPath(link), { confirm: taskId });
      if (answer?.task?.id !== taskId || answer.task.status !== "expired") throw new Error("Suneiro Cloud did not confirm the deletion");
    } catch (error) {
      if (!(error instanceof PhantomError)) throw error;
      if (error.status === 410) return;
      // The turn can't be stopped either then.
      if (error.code === "turn_active" && !this.reachable(link.repositoryId)) throw new PhantomError(error.status, error.code, error.message, { repositoryLost: true });
      if (error.status !== 404) throw error;
      // Deleted elsewhere, or only out of reach: a Phantom that doesn't delete without the repository answers 404 for a chat that still exists.
      this.caps = null;
      const reachable = (await this.connectedCaps())?.repositories?.some((r: any) => r?.id === link.repositoryId) === true;
      const gone = await this.read(linkPath(link)).then(
        (snapshot) => isDeletedTask(snapshot?.task) || (reachable && !snapshot?.task),
        (e) => {
          // Without the repository a second 404 proves nothing.
          if (e instanceof PhantomError && (e.status === 404 || e.status === 410)) return reachable || e.status === 410;
          throw e;
        },
      );
      if (!gone) throw reachable ? error : new PhantomError(404, "repository_unavailable", "The task's repository is not available to this account");
    }
  }

  /** The chat no longer exists in the cloud: nothing of it stays in this tab. */
  private drop(link: Link, elsewhere: boolean) {
    link.stream?.abort();
    clearTimeout(link.pausing);
    this.links.delete(link.workspace.id);
    this.removed.add(link.session.id);
    if (link.taskId) this.removed.add(link.taskId);
    // Chats started from it are tasks of their own and stay.
    for (const other of this.links.values()) if (other.session.parentSessionId === link.session.id) other.session = { ...other.session, parentSessionId: null };
    this.saveDrafts(false);
    this.emit({ type: "workspaceDeleted", workspaceId: link.workspace.id, sessionIds: [...new Set([link.session.id, link.taskId ?? link.session.id])], elsewhere: elsewhere && !link.deleting, ...(elsewhere && isDue(link) ? { fromArchive: true } : {}) });
    if (link.taskId && this.root?.log) this.forgetChats(this.root);
  }

  /**
   * Keep the visible transcript, not the underlying tool payloads or pending actions.
   * Apply the same projection to cached and incoming events before publishing them.
   */
  private forgetChats(root: Link, fresh: CoreEvent[] = []): CoreEvent[] {
    const log = this.ensureLog(root);
    const rows = log.rows();
    const scope = (root.forgotten = scopeOf(this.removed, rows, root.forgotten));
    const bare = new Map(log.forget(rows.filter((row) => losesText(scope, row, log.isOpen))).map((e) => [e.cloudSeq, e]));
    const without = (e: CoreEvent) => bare.get(e.cloudSeq) ?? e;
    root.history = root.history.map(without);
    if (root.snapshot) root.snapshot = log.settle(root.snapshot);
    const drafting = root.drafts?.now;
    const ended = [...scope.turns].filter((turn) => root.drafts?.end(turn)).length > 0;
    const news = new Set(fresh.map((e) => e.cloudSeq));
    const old = [...bare.values()].filter((e) => !news.has(e.cloudSeq));
    if (!root.quiet) this.emit(...(old.length ? [{ type: "rootRemoved", sessionId: ROOT_ID, rows: old } as const] : []), ...log.closings(), ...(ended ? [{ type: "rootDraft", sessionId: ROOT_ID, draft: null } as const] : []));
    // It can be from Root's memory of the chat, which no row says yet. The cloud has ended such a turn with the deletion.
    if (drafting && !ended) void this.syncOnce(root).catch(() => {});
    return fresh.map(without);
  }

  // ---- Event replay and live stream ----

  private async connect(sessionId: string) {
    const link = this.bySession(sessionId);
    if (link.uncertain) await this.settle(link).catch(() => {});
    if (!link.taskId) return this.emitDraftState(link);
    this.learnDefaultBranch(link);
    await this.syncOnce(link);
    if (!link.purged && !this.isOld(link)) this.startStream(link);
  }

  private ensureLog(link: Link) {
    link.log ??= new EventLog(link.taskId!, link.session.id, () => ({ root: link.root, agent: link.session.agentId, model: link.session.model, workspaceId: link.workspace.id, repoId: link.repositoryId, retention: this.retention, timeLimit: timeLimit(link.times, this.maxSeconds), maxDiffBytes: this.known?.caps?.limits?.maxArtifactBytes, availabilityReason: link.times?.availabilityReason, executionExpiresAt: link.times?.executionExpiresAt }));
    return link.log;
  }

  /** `replay`: read page by page. Which questions are open is known after the last one, and from the task itself (`syncOnce`). */
  private publish(link: Link, raw: RemoteEvent[], replay = false): CoreEvent[] {
    const log = this.ensureLog(link);
    const { cursor } = log;
    let fresh = log.append(raw);
    if (this.isOld(link)) return fresh;
    if (link.root && this.removed.size) {
      const scope = (link.forgotten ??= scopeOf(this.removed, []));
      if (raw.some((row) => isAbout(scope, row))) fresh = this.forgetChats(link, fresh);
    }
    this.show(link, fresh, replay, link.drafts?.rows(raw.filter((e) => e.seq > cursor)) ? null : undefined);
    // A chat that isn't in the list is new, or was deleted while this tab was away (`show` has asked already if Root started it).
    if (link.root && !link.quiet && !fresh.some(changesTasks) && [...chatsIn(raw)].some((id) => !this.removed.has(id) && !this.byTask(id) && this.namedByRoot().has(id))) void this.refresh(false).catch(() => {});
    return fresh;
  }

  /** What Root is writing: no event, so neither the log nor the cursor hears of it. */
  private showDraft(link: Link, data: unknown) {
    const draft = readDraft(data);
    if (draft && !this.isOld(link) && link.drafts?.take(draft)) this.show(link, [], false, draft);
  }

  /** `draft`: what Root is writing from now on, in the same update. Left out, nothing changes there. */
  private show(link: Link, events: CoreEvent[], replay: boolean, draft?: RootDraft | null) {
    if (!events.length && draft === undefined) return;
    for (const e of events) if (e.type === "rootModel" && e.model.name) (link.modelNames ??= new Map()).set(e.model.id, e.model.name);
    // A change of "Always allow" (a click, the menu, or Root switching it off when asked) shows in the switch at once.
    const always = link.root && !replay ? events.slice().reverse().find((e) => e.type === "rootAlwaysAllow") : undefined;
    if (always?.type === "rootAlwaysAllow" && link.models?.alwaysAllow && link.models.alwaysAllow.messages !== always.on && !this.isOld(link)) {
      link.models = { ...link.models, alwaysAllow: { messages: always.on } };
      this.emit({ type: "rootModels", state: link.models });
    }
    link.history.push(...events);
    // Phantom before titles, and chats Root started: the first message names the chat.
    if (!link.root && !link.workspace.title) {
      const first = link.history.find((e) => e.type === "userMessage");
      const text = first?.type === "userMessage" ? (fromRoot(first.text) ?? scheduledPrompt(first.text) ?? first.text) : "";
      if (text.trim()) this.setTitle(link, oneLine(text.trim().split("\n")[0]).slice(0, 80));
    }
    if (link.uncertain && events.some((e) => e.type === "userMessage" || e.type === "turnEnd")) void this.settle(link).catch(() => {});
    if (link.quiet) return;
    if (link.root && events.some(changesTasks)) void this.handlers.cloud_refresh().catch(() => {});
    const sessionId = link.session.id;
    // The next message ends it, before the task says so.
    if (!replay && events.some((e) => e.type === "userMessage")) this.setAsks(link, null);
    // The task's own copy comes right after, also of a history that is read. Root is never paused.
    const shown = (link.root ? events : events.map(withoutEnd)).map((e): CoreEvent => {
      if (!isAsk(e) || (!replay && link.log!.isOpen(e.requestId))) return e;
      if (link.root && e.type === "question") return { type: "rootCard", sessionId, cloudSeq: e.cloudSeq, requestId: e.requestId, schema: e.schema };
      return { type: "cloudIgnored", sessionId, cloudSeq: e.cloudSeq } as unknown as CoreEvent;
    });
    this.emit(...shown.map((event) => ({ type: "cloudEvent", sessionId, seq: event.cloudSeq!, event }) as CoreEvent), ...link.log!.closings(), ...(draft === undefined ? [] : [{ type: "rootDraft", sessionId, draft } as const]));
    this.arrived(link);
  }

  /** The app shows a message it sent until its event is here, which is known by the turn and never by the text. */
  private arrived(link: Link) {
    for (const [operation, turn] of link.awaited ?? []) {
      const seq = link.log?.prompts.get(turn);
      if (seq === undefined) continue;
      link.awaited!.delete(operation);
      forgetSent(link.session.id, { operation, taskId: link.root ? rootPlace(link.taskId) : link.taskId!, seq });
    }
  }

  /** Pages every event after the cursor, then reconciles the task snapshot. */
  private syncOnce(link: Link): Promise<void> {
    link.sync ??= (async () => {
      const gone = await this.readEvents(link);
      await this.reconcile(link).catch((e) => {
        // Without the task's own word the events count.
        if (!link.quiet && !this.isOld(link)) this.emit(...this.ensureLog(link).open());
        throw e;
      });
      // Its new chat has events of its own.
      if (this.isOld(link)) return;
      // Without its events only the snapshot can tell what happened, and an expired task's does.
      if (gone && link.snapshot?.task?.status !== "expired") throw gone;
      link.purged = !!gone;
    })()
      .catch((e) => {
        if (!link.root || !isRootOff(e)) throw e;
        this.rootOff(link);
      })
      .finally(() => {
        link.sync = null;
      });
    return link.sync;
  }

  /** Every event after the cursor. Returns the refusal when the cloud doesn't have them any more. */
  private async readEvents(link: Link): Promise<PhantomError | null> {
    const log = this.ensureLog(link);
    for (;;) {
      let page: any;
      try {
        page = await this.read(`${linkPath(link)}/events?after=${log.cursor}`);
      } catch (e) {
        if (e instanceof PhantomError && e.code === "resync_required") return e;
        throw e;
      }
      if (!Array.isArray(page?.events) || typeof page.hasMore !== "boolean" || typeof page.lastSeq !== "number") throw new Error("Invalid cloud event page");
      // Root's new chat, already longer than the deleted one was: `reconcile` says so.
      if (link.root && page.events.some((e: any) => validUuid(e?.taskId) && e.taskId !== link.taskId)) return null;
      const before = log.cursor;
      this.publish(link, page.events as RemoteEvent[], true);
      if (page.lastSeq < log.cursor) throw new Error("Cloud server returned an invalid highwater cursor");
      if (!page.hasMore) return null;
      if (log.cursor <= before) throw new Error("Cloud replay made no progress");
    }
  }

  private async reconcile(link: Link): Promise<void> {
    const askedAt = ++this.clock;
    let snapshot: TaskSnapshot = await this.read(linkPath(link)).catch(async (e) => {
      if (isDue(link) && e instanceof PhantomError && [404, 410].includes(e.status)) await this.checkMissing(link);
      throw e;
    });
    if (this.isOld(link)) return;
    if (link.root && validUuid(snapshot?.task?.id) && snapshot.task!.id !== link.taskId) {
      // Not awaited: this read is the old chat's, and a new one must not wait in it.
      void this.follow(link, snapshot.task);
      return;
    }
    if (snapshot?.task?.id !== link.taskId) throw new Error("Cloud snapshot task mismatch");
    if (this.removed.has(link.session.id)) return;
    // From before the message that the cloud has taken since: the task isn't paused any more.
    if (pauseOf(snapshot.task) && !link.times?.pause && askedAt <= (link.asOf ?? 0)) return this.reconcile(link);
    if (!link.root && isGone(snapshot.task, link)) {
      link.snapshot = snapshot;
      return this.drop(link, true);
    }
    this.checkSources(link, snapshot.task);
    if (!link.root && (snapshot.task?.source?.repositoryId !== link.repositoryId || snapshot.task?.source?.revision !== link.revision)) throw new Error("Cloud snapshot source does not match pinned repository/revision");
    let caps = await this.capabilities();
    // It was switched off since they were read.
    if (!link.root && caps.features.messageQueue === true && heldBySwitch(snapshot.task).some((id) => !heldBySwitch(link.snapshot?.task).includes(id))) {
      this.caps = null;
      await this.connectedCaps().catch(() => {});
      caps = await this.capabilities();
    }
    // The task ended after its events were read: its last words come before the note that it is finished. Without an answer the note comes first, and moves (transcript.ts).
    if (snapshot.task!.status !== "expired" && hasEnded(snapshot.task!, link.log?.failure ?? null) && snapshot.lastSeq !== link.log?.cursor) await this.readEvents(link).catch(() => {});
    // A message left the list: its event is in the chat before that, so it is never in neither, nor taken for deleted.
    else if (snapshot.lastSeq !== link.log?.cursor && missingFrom(link.snapshot?.task?.queue, snapshot.task?.queue)) await this.readEvents(link).catch(() => {});
    if (this.removed.has(link.session.id) || this.isOld(link)) return;
    if (link.root) this.learnModels(link, snapshot, caps.features ?? {}, askedAt);
    // Nothing is written any more, and every row is here, also when the turn's end didn't name the turn.
    if (link.drafts?.now && cloudState(snapshot.task!.status) === "idle" && snapshot.lastSeq === link.log?.cursor) {
      link.drafts.now = null;
      this.show(link, [], false, null);
    }
    snapshot = this.ensureLog(link).settle(snapshot);
    const previous = link.snapshot;
    link.snapshot = snapshot;
    const status = snapshot.task?.status === ARCHIVED ? ARCHIVED : "ready";
    const events = snapshotEvents(link.session.id, snapshot, previous, caps.features ?? {}, link.log?.failure ?? null, this.retention, timeLimit(snapshot.task, this.maxSeconds), link.log?.start(snapshot.lastSeq ?? 0));
    if (!link.root && this.adopt(link, snapshot.task, askedAt) && link.workspace.status !== status) {
      link.workspace = { ...link.workspace, status, archivedAt: status === ARCHIVED ? Date.now() : null, deleteAt: null };
      events.unshift({ type: "workspaceStatus", workspaceId: link.workspace.id, status });
    }
    // Root's chat has no turns there: it says it itself.
    if (link.root) this.setAsks(link, (snapshot.task as { asks?: unknown } | undefined)?.asks === true ? "root" : null);
    if (!link.root) {
      events.push(this.taskEvent(link, snapshot.task!));
      link.queue = caps.features?.messageQueue === true;
      const { maxQueuedMessages } = caps.limits ?? {};
      const items = readQueue(snapshot.task?.queue);
      events.push({ type: "cloudQueue", sessionId: link.session.id, ...(link.queue ? { items } : { items: null, held: items }), limit: Number.isSafeInteger(maxQueuedMessages) ? maxQueuedMessages : null });
    }
    // Read after this copy of the task, and withheld until now.
    events.push(...link.log!.open().filter((e) => !snapshot.pendingRequests?.some((r) => r.id === e.requestId)));
    for (const e of events) if (e.type === "question" || e.type === "permissionRequest") e.askedAt = link.log?.asked.get(e.requestId)?.at;
    if (typeof snapshot.task?.agent?.model === "string") link.session = { ...link.session, model: snapshot.task.agent.model, effort: snapshot.task.agent.effort ?? null };
    // Only the task says who pays for its model; any other word than this one, also none, is not the plan.
    const planPays = snapshot.task?.agent?.credentialSource === "ploy_ai";
    this.emit(...events, ...link.log!.closings(), { type: "cloudConnection", sessionId: link.session.id, connected: true, error: null, taskId: link.taskId!, planPays });
    if (!link.root) this.announceArchive(link);
    this.watchPause(link);
  }

  /** While the task is stopping it is read every 30 seconds, also after a read that failed. Nothing is sent. */
  private watchPause(link: Link) {
    clearTimeout(link.pausing);
    const task = link.snapshot?.task;
    const stopped = task?.status === "cancelled" && !task.availabilityReason && !pauseOf(task);
    if (!stopped) link.looks = 0;
    if (this.closed || this.links.get(link.workspace.id) !== link) return;
    if (pauseOf(task) !== "pausing" && !(stopped && (link.looks ??= 0) < pauseTiming.looks)) return;
    if (stopped) link.looks!++;
    link.pausing = setTimeout(() => void this.syncOnce(link).catch(() => this.watchPause(link)), pauseTiming.everyMs);
  }

  /**
   * Live events over SSE (`Accept: text/event-stream`), reopened from the cursor until aborted.
   * Refused (401), it asks once more at once with a new token, then after a growing pause.
   * Called while it waits, it asks at once, and so it does when the browser is back online, unless it was refused.
   */
  private startStream(link: Link) {
    if (this.closed || this.isOld(link) || (link.stream && link.waiting !== link.stream) || link.workspace.status === ARCHIVED || this.removed.has(link.session.id)) return;
    link.stream?.abort();
    const controller = new AbortController();
    link.stream = controller;
    void (async () => {
      let failures = 0;
      let renewed = false;
      let paused = false;
      while (!controller.signal.aborted) {
        let token = "";
        try {
          if (paused) {
            paused = false;
            const error = await this.syncOnce(link).then(() => null, (e) => e);
            if (link.purged) controller.abort();
            if (controller.signal.aborted) break;
            // The read has just tried a new token.
            if (isRefused(error)) throw streamFailed(401);
          }
          token = await this.options.auth.token();
          const { cursor } = this.ensureLog(link);
          // Root's last event once more: after a deletion the new chat can have just as many, and only the event says whose it is.
          const response = await this.fetch(`${this.endpoint}${linkPath(link)}/events?after=${link.root ? `${Math.max(0, cursor - 1)}&drafts=1` : cursor}`, {
            headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
            credentials: "omit",
            signal: controller.signal,
          });
          if (response.status === 401 && !renewed && (await this.options.auth.unauthorized(undefined, token))) {
            renewed = true;
            continue;
          }
          if (link.root && (response.status === 409 || response.status === 404)) await this.elsewhere(link, controller.signal, response.status);
          if (!response.ok || !response.body) throw streamFailed(response.status);
          failures = 0;
          renewed = false;
          let changed = false;
          for await (const event of readSse(response.body, link.root ? (draft) => controller.signal.aborted || this.showDraft(link, draft) : undefined)) {
            if (link.root && validUuid(event.taskId) && event.taskId !== link.taskId) await this.elsewhere(link, controller.signal, 409);
            if (link.root && event.seq === cursor) continue;
            const fresh = this.publish(link, [event]);
            if (!fresh.length) continue;
            changed = true;
            link.refusals = 0;
            // The time can be up with the turn, and then only the task says so. Of its end the event may only say that the workspace is gone.
            // And whether it is paused then, stopping, or goes on: from another window, too.
            if (link.times?.pause || (event.type === "status" && PAUSE_NEWS.has(event.payload.reason)) || fresh.some((e) => e.type === "turnEnd" || (e.type === "sessionState" && e.ended))) await this.syncOnce(link);
            if (event.type === "queue_changed") void this.syncAgain(link);
            const model = fresh.find((e) => e.type === "rootModel");
            if (model) void this.checkModels(link, model).catch(() => {});
            // Only the task says how long a question waits.
            if (fresh.some((e) => e.type === "question" || e.type === "permissionRequest")) void this.syncOnce(link).catch(() => {});
            // The agent refused a change of its controls: the task says what still holds, for example whether it plans.
            if (fresh.length && event.type === "config" && event.payload.rejected === true) {
              await this.syncOnce(link);
              link.plan = link.snapshot?.task?.agent?.plan === true;
              this.emit({ type: "sessionMode", sessionId: link.session.id, plan: link.plan });
            }
          }
          // The server closes streams after ~25s; reconcile pending requests and status, then reopen.
          if (changed && !controller.signal.aborted) await this.syncOnce(link);
        } catch (error) {
          if (controller.signal.aborted) break;
          renewed = false;
          paused = true;
          // Not an interruption: a new token ended the running stream of the old one. It goes on at once.
          if (token && !isRefused(error) && (await this.options.auth.replaced(token))) continue;
          this.emit({ type: "cloudConnection", sessionId: link.session.id, connected: false, error: String(error instanceof Error ? error.message : error), taskId: link.taskId! });
          let pause: number;
          if (isRefused(error)) {
            pause = cloudPause(link.refusals ?? 0);
            link.refusals = (link.refusals ?? 0) + 1;
          } else pause = Math.min(30_000, (this.options.reconnectMs ?? 1000) * 2 ** Math.min(++failures, 5));
          link.waiting = controller;
          if (isRefused(error)) await sleep(pause, controller.signal).catch(() => {});
          else if (await onlineWithin(pause, controller.signal)) failures = 0;
          if (link.waiting === controller) link.waiting = null;
          continue;
        }
        await sleep(this.options.reconnectMs ?? 250, controller.signal).catch(() => {});
      }
      if (link.stream === controller) link.stream = null;
    })();
  }

  /** Root's chat was deleted or switched off, as its stream says: the next one has a stream of its own, and this one ends. */
  private async elsewhere(link: Link, signal: AbortSignal, status: number) {
    await this.syncOnce(link);
    throw signal.aborted ? signal.reason : streamFailed(status);
  }

  /** One message the user sent, from the task's stored events; null when it is not there any more. */
  private async sentMessage(taskId: string, seq: number): Promise<string | null> {
    const [first, chat] = taskId.split("/");
    const root = first === ROOT_ID;
    if (!(root || validUuid(taskId)) || !Number.isSafeInteger(seq) || seq < 1 || this.removed.has(taskId)) return null;
    let page: any;
    try {
      page = await this.read(`${root ? "/v1/root" : `/v1/tasks/${encodeURIComponent(taskId)}`}/events?after=${seq - 1}`);
    } catch (e) {
      if (e instanceof PhantomError && ([404, 410].includes(e.status) || e.code === "resync_required")) return null;
      throw e;
    }
    const event = (Array.isArray(page?.events) ? page.events : []).find((e: any) => e?.seq === seq);
    // Root's chat was deleted since: this is a message of the new one.
    if (!event || (root && chat && event.taskId !== chat)) return null;
    checkEnvelope(event, root ? event.taskId : taskId);
    const message = normalizeEvent(taskId, event, eventTime(event.ts));
    return message.type === "userMessage" ? message.text : null;
  }

  // ---- Prompts and answers ----

  private async prepareImages(link: Link, images: string[]) {
    if (!images.length) return [];
    const caps = await this.capabilities();
    const agent = await this.agent(link.session.agentId);
    if (caps.features?.imageUploads !== true || agent?.images !== true) throw new Error("Images are not supported by this cloud task.");
    if (link.snapshot && link.snapshot.task?.runtimeCapabilities?.images !== true) throw new Error("Images are not supported by this cloud task.");
    // Before the first upload: nothing goes up for a message that the cloud will refuse.
    const { reason } = imagesOver(images);
    if (reason) throw new PhantomError(0, reason === NO_ROOM ? "images_too_large" : "images_too_many", reason);
    checkTaskImages(link, images.length);
    return images.map((path, i) => {
      const image = this.attachments.get(path);
      if (!image) throw new Error("Attach the image again; it is no longer in this tab");
      return { name: `image-${i + 1}.${image.mimeType.split("/")[1]}`, mimeType: image.mimeType, data: image.data };
    });
  }

  /** `operation`: the Idempotency-Key the app chose for this message, the same one each time it sends it again. */
  private async prompt(sessionId: string, text: string, images: string[], operation?: string) {
    const link = this.bySession(sessionId);
    if (link.deleting) throw new Error(`This ${link.root ? "chat" : "task"} is being deleted. Your message was not sent.`);
    const { pause } = link.times ?? {};
    link.sending = true;
    try {
      return await this.submit(sessionId, text, images, operation);
    } catch (e) {
      // An image larger than the cloud reads gets one of these. It isn't the text, which was measured before (`submit`).
      if (images.length && e instanceof PhantomError && ["validation_error", "body_too_large"].includes(e.code)) throw new PhantomError(e.status, "attachment_too_large", e.message);
      if (!(link.taskId && !link.root && e instanceof PhantomError && (TASK_OVER.has(e.code) || (pause && e.code === "turn_active")))) throw e;
      // The task ended before this page heard of it: now the chat says so, too. Or it is paused, or goes on already.
      await this.syncOnce(link).catch(() => {});
      if (pause || link.times?.pause || e.code === "pause_pending" || e.code === "files_gone") throw e;
      throw new PhantomError(e.status, e.code, "This task has ended, so your message was not sent. Start a new task to go on.", e.details);
    } finally {
      link.sending = false;
    }
  }

  private async submit(sessionId: string, text: string, images: string[], operation?: string) {
    const link = this.bySession(sessionId);
    const bytes = new TextEncoder().encode(text).length;
    if (link.root && bytes > MAX_ROOT_PROMPT_BYTES) throw new PhantomError(0, "body_too_large", "Too long for Root");
    if ((!text.trim() && !images.length) || bytes > 100_000) throw new Error("Cloud prompt requires text or explicit images and at most 100000 text bytes");
    if (link.workspace.status === ARCHIVED) throw new Error("Restore this task before replying");
    this.assertMatches(link);
    // Before anything is asked: a task with only some of them is not the one that was wanted.
    if (!link.taskId && !link.additional.every(isReady)) throw new PhantomError(0, "repositories_not_added", NOT_ALL_ADDED, { taskRepository: true });
    const earlier = link.uncertain ?? link.confirming?.asked;
    let again = operation;
    let same = false;
    if (earlier) {
      const unchanged = operation ? earlier.operation === operation : earlier.text === text && String(earlier.images ?? []) === String(images);
      if (unchanged) this.emit({ type: "messageLookup", sessionId, operation: earlier.operation, state: "checking" });
      earlier.resent = images;
      const asked = await this.settle(link).then(() => true, () => false);
      await link.confirming?.done.catch(() => {});
      if (!link.uncertain) {
        if (unchanged) return void images.forEach((path) => this.attachments.delete(path));
        throw new Error("Your earlier message had reached Suneiro Cloud, so this one was not sent. Send it if you still need it.");
      }
      if (!asked && unchanged) throw Object.assign(new Error("Suneiro Cloud can't say right now whether it has this message, so it was not sent again. Try again in a moment. Your text is kept."), { operation: earlier.operation });
      if (!asked || (!unchanged && unsure(link))) throw new Error(`Suneiro Cloud hasn't confirmed your earlier message, so this one was not sent. ${earlier.reloaded ? "Try again in a minute." : "Reload the page, then send it."} Your text is kept.`);
      // The first request can still arrive: under the same key the cloud takes only one of them.
      if (unchanged) again = earlier.operation;
      same = unchanged && unsure(link);
    }
    if (link.root) return this.promptRoot(link, text, images, again);
    await this.checkAgent(link);
    // The same message again says exactly what it said before: the cloud takes one key for one request only.
    if (!link.taskId && !same) await this.checkMachine(link);
    const paused = !!link.times?.pause;
    if (paused) {
      await this.stillPaused(link);
      // Only text goes to a paused task: it has no machine that could take an image.
      if (images.length) throw new PhantomError(0, "images_paused", "Images can't be sent while the task is paused");
    }
    const prepared = await this.prepareImages(link, images);
    let chat = link;
    let queued = false;
    try {
      if (link.taskId && paused) {
        // Never `whenBusy`: of two windows' messages the second would wait, and be a second paid turn.
        await this.deliver(link, text, images, again, async (key) => {
          const accepted = await this.mutate(link, "POST", "messages", { prompt: text }, key);
          this.goesOn(link, accepted.task);
          return accepted;
        }).catch((e) => this.notContinued(link, e));
      } else if (link.taskId) {
        const body: Record<string, unknown> = { prompt: text };
        if (prepared.length) body.attachmentIds = await this.upload(link, prepared);
        // Another device can be first with a turn: then it waits, instead of being refused.
        if (link.queue) body.whenBusy = "queue";
        queued = await this.deliver(link, text, images, again, (key) => this.mutate(link, "POST", "messages", body, key).catch((e) => this.noQueue(link, e)));
      } else {
        const agentConfig: Record<string, unknown> = { family: link.session.agentId, plan: link.plan && canPlan(link.session.agentId) };
        if (link.session.model) agentConfig.model = link.session.model;
        if (link.session.effort) agentConfig.effort = link.session.effort;
        const body: Record<string, unknown> = { source: { repositoryId: link.repositoryId, revision: link.revision }, ...(link.additional.length ? { additionalSources: link.additional.map(({ repositoryId, revision }) => ({ repositoryId, revision })) } : {}), agent: agentConfig, prompt: text };
        if (link.parentTaskId) body.parentTaskId = link.parentTaskId;
        if (link.sourceSnapshotId) body.sourceSnapshotId = link.sourceSnapshotId;
        if (link.machineSize) body.machineSize = link.machineSize;
        if (prepared.length) body.attachments = prepared;
        this.creating++;
        const { accounts } = this;
        await this.deliver(link, text, images, again, async (key) => {
          const accepted = await this.write("POST", "/v1/tasks", body, key).catch((e) => Promise.reject(this.namedRefusal(link, e)));
          if (typeof accepted?.task?.id !== "string") throw new Error("Cloud acceptance omitted task ID; reload to reconcile");
          chat = await this.begin(link, accepted.task);
          return accepted;
        })
          .finally(() => this.creating--)
          .catch(async (e) => {
            // The day's limit has nothing to do with places.
            if (!(e instanceof PhantomError && e.code === "project_budget_exhausted" && e.details.limit !== "dailyTurns")) throw e;
            throw Object.assign(e, { places: await this.ownPlaces(accounts) });
          });
      }
    } finally {
      this.saveDrafts(false);
    }
    for (const id of new Set([sessionId, chat.taskId ?? sessionId])) forgetSent(id);
    for (const path of images) this.attachments.delete(path);
    // Acceptance is final even if the reader fails; reporting an error here would invite a duplicate send.
    await this.connect(chat.session.id).catch((e) => this.emit({ type: "cloudConnection", sessionId: chat.session.id, connected: false, error: String(e), ...(chat.taskId ? { taskId: chat.taskId } : {}) }));
    return { queued };
  }

  /** A message to a paused task is a paid turn: it goes out only if the task still is, as the cloud says right before. Status 0: the app's own no. */
  private async stillPaused(link: Link) {
    // One that began before the click can be old.
    await link.sync?.catch(() => {});
    await this.syncOnce(link);
    // Deleted or archived meanwhile, which counts more than that its files are kept.
    if (this.removed.has(link.session.id)) throw new PhantomError(0, "chat_deleted", "This task was deleted, so nothing was sent");
    if (link.workspace.status === ARCHIVED) throw new PhantomError(0, "task_unavailable", "This task is archived, so nothing was sent");
    const pause = link.times?.pause;
    if (pause !== "paused") throw new PhantomError(0, pause === "pausing" ? "pause_pending" : (pause ?? "turn_active"), "The task isn't paused any more, so nothing was sent");
  }

  /** The cloud took the message, and the task isn't paused any more. */
  private goesOn(link: Link, task: any) {
    if (task?.id !== link.taskId || !this.adopt(link, task, ++this.clock)) return;
    this.emit({ type: "sessionState", sessionId: link.session.id, state: cloudState(task.status), error: null, ended: false, phase: phaseOf(task) });
  }

  /** The cloud itself doesn't know what became of the message. It doesn't have it, and the task is still paused: then it was refused, and the next one has a key of its own. */
  private async notContinued(link: Link, e: unknown): Promise<void> {
    if (!(e instanceof PhantomError && e.code === "operation_uncertain")) throw e;
    await this.syncOnce(link).catch(() => {});
    const asked = await this.settle(link).then(() => true, () => false);
    if (!link.uncertain) return;
    if (!asked || link.times?.pause !== "paused") throw e;
    link.uncertain = null;
    throw new PhantomError(409, "continue_unconfirmed", "Suneiro Cloud doesn't have this message");
  }

  private async checkAgent(link: Link) {
    const agent = await this.agent(link.session.agentId);
    if (agent?.available !== true) {
      const caps = await this.knownCaps();
      throw link.taskId && !tasksClosed(caps) ? modelNotOffered(link) : agentUnavailable(caps, link.session.agentId);
    }
    if (link.session.model && !agent.models?.includes(link.session.model)) throw modelNotOffered(link);
  }

  private async upload(link: Link, images: { name: string; mimeType: string; data: string }[]): Promise<string[]> {
    const ids: string[] = [];
    for (const image of images) {
      const response = await this.mutate(link, "POST", "attachments", image);
      if (typeof response?.attachment?.id !== "string") throw new Error("Cloud image acknowledgement omitted attachment ID");
      ids.push(response.attachment.id);
      // It counts in the task, whatever becomes of the message.
      const task = link.snapshot?.task;
      if (task) task.attachments = [...(task.attachments ?? []), response.attachment];
    }
    return ids;
  }

  // ---- Messages that wait in the cloud (`features.messageQueue`) ----

  /**
   * A write under the app's own key. Without a clear answer the cloud is asked for it by that key; `again`: it was sent before, so the cloud
   * is asked first. `prepare`: what comes before it, and fails without a question. An error with `operation` says that nobody knows whether
   * the cloud has it.
   */
  private async keyed(link: Link, operation: string, again: boolean | undefined, send: () => Promise<any>, prepare?: () => Promise<void>): Promise<any> {
    const unclear = (e: unknown, missing: boolean) => Object.assign(e instanceof Error ? e : new Error(String(e)), { operation, missing });
    if (again) {
      const found = await this.operation(operation).catch((e) => {
        throw unclear(e, false);
      });
      if (found) return found;
    }
    await prepare?.();
    // Signed out meanwhile: it must not go out as the next account.
    if (this.links.get(link.workspace.id) !== link) throw new Error("You signed out. Nothing was sent.");
    try {
      return await send();
    } catch (e) {
      if (e instanceof PhantomError && e.definite && e.code !== "idempotency_conflict") throw e;
      const found = await this.operation(operation).catch(() => undefined);
      if (found) return found;
      throw unclear(e, found === null);
    }
  }

  /** A write to the queue ends after `startLimit`: the list shows that it is on its way, and a stop can't be pressed twice meanwhile. */
  private async queueWrite(link: Link, method: string, path: string, body: unknown, key?: string) {
    if (method !== "DELETE") this.assertMatches(link);
    return this.json(method, `${linkPath(link)}/${path}`, body, key, startLimit()).catch((e) => (String((e as PhantomError)?.code).startsWith("queue_") ? this.noQueue(link, e) : this.explainRefusal(link, e)));
  }

  /** `queue_unavailable`: perhaps the cloud keeps no messages any more, which only its capabilities say. Nothing is sent again. */
  private noQueue(link: Link, e: unknown): never {
    if ((e as PhantomError)?.code === "queue_unavailable") {
      this.caps = null;
      void this.connectedCaps().then(() => this.syncAgain(link), () => {});
    }
    throw e;
  }

  /** A message for after this turn, or (`stop`) instead of it. `queued`: it is in the cloud's list; otherwise it is a turn. */
  private async queueMessage({ sessionId, text, images = [], whenBusy, operation, again }: { sessionId: string; text: string; images?: string[]; whenBusy: "queue" | "stop"; operation: string; again?: boolean }): Promise<{ queued: boolean }> {
    const link = this.bySession(sessionId);
    if (link.deleting) throw new Error("This task is being deleted. Your message was not sent.");
    // It would be a turn: only the person's own Continue starts one.
    if (link.times?.pause) throw new PhantomError(0, "task_paused", "The task is paused");
    if ((!text.trim() && !images.length) || new TextEncoder().encode(text).length > 100_000) throw new PhantomError(0, "body_too_large", "Too long");
    link.sending = true;
    let answer: any;
    let ids = link.uploads?.get(operation);
    try {
      answer = await this.keyed(
        link,
        operation,
        again,
        () => this.queueWrite(link, "POST", "messages", { prompt: text, ...(ids?.length ? { attachmentIds: ids } : {}), whenBusy }, operation),
        async () => {
          await this.checkAgent(link);
          if (ids || !images.length) return;
          ids = await this.upload(link, await this.prepareImages(link, images));
          (link.uploads ??= new Map()).set(operation, ids);
        },
      );
    } catch (e) {
      if (images.length && e instanceof PhantomError && ["validation_error", "body_too_large"].includes(e.code)) throw new PhantomError(e.status, "attachment_too_large", e.message);
      if (e instanceof PhantomError && TASK_OVER.has(e.code)) await this.syncOnce(link).catch(() => {});
      throw e;
    } finally {
      link.sending = false;
    }
    link.uploads?.delete(operation);
    for (const path of images) this.attachments.delete(path);
    const queued = typeof answer?.queuedId === "string";
    if (!queued) this.await(link, operation, answer);
    await this.syncAgain(link);
    return { queued };
  }

  /** `sent`: too late, the message went out before. */
  private async queueChange({ sessionId, itemId, change, operation, again }: { sessionId: string; itemId: string; change: QueueChange; operation: string; again?: boolean }): Promise<{ sent: boolean }> {
    const link = this.bySession(sessionId);
    const path = `queue/${encodeURIComponent(itemId)}`;
    const send = () => {
      if (change.kind === "delete") return this.queueWrite(link, "DELETE", path, undefined, operation);
      if (change.kind === "send") return this.queueWrite(link, "POST", `${path}/send`, change.now ? { whenBusy: "stop" } : {}, operation);
      const { prompt, expectedVersion, editId } = change;
      return this.queueWrite(link, "PATCH", path, { prompt, expectedVersion, editId }, operation);
    };
    try {
      const answer = await this.keyed(link, operation, again, send);
      return { sent: answer?.sent === true };
    } finally {
      // Whatever came of it: the list is the cloud's.
      await this.syncAgain(link);
    }
  }

  /** While somebody edits a message, it and those behind it are not sent. The only write without a key: the same `editId` counts once. */
  private async queueEditing({ sessionId, itemId, editId, expectedVersion, done }: { sessionId: string; itemId: string; editId: string; expectedVersion?: number; done?: boolean }): Promise<void> {
    const link = this.bySession(sessionId);
    try {
      await this.queueWrite(link, "POST", `queue/${encodeURIComponent(itemId)}/editing`, done ? { editId, done: true } : { editId, expectedVersion });
    } catch (e) {
      if (String((e as PhantomError)?.code).match(/queue_item/)) await this.syncAgain(link);
      throw e;
    }
  }

  /** The places the user's tasks hold, asked once; none when the cloud doesn't say in time, or when the account is another one by now. */
  private async ownPlaces(accounts: number): Promise<OwnPlace[]> {
    if (accounts !== this.accounts) return [];
    const limit = AbortSignal.timeout(PLACES_WITHIN_MS);
    // A session refresh on the way is never cut off (`request`), so its wait ends here.
    const late = new Promise<null>((done) => limit.addEventListener("abort", () => done(null), { once: true }));
    const page = await Promise.race([this.json("GET", "/v1/tasks?limit=100", undefined, undefined, limit).catch(() => null), late]);
    return accounts === this.accounts ? heldPlaces(page?.tasks) : [];
  }

  /** The draft is this task now. If the list was first and the task has its chat already, the draft goes into that one. Returns the task's chat. */
  private async begin(link: Link, task: any): Promise<Link> {
    const key = boardKey(this.options.auth.account());
    if (key && this.options.storage && this.links.get(link.workspace.id) === link && !this.closed) {
      movePlanLinks(this.options.storage, key, link.workspace, task.id);
    }
    const listed = this.byTask(task.id);
    if (listed) {
      // What was asked for counts, not what the list said of it.
      const { repositoryId, revision, additional, workspace } = link;
      this.setSources(listed, { repositoryId, revision, additional, branch: workspace.branch, baseBranch: workspace.baseBranch });
      this.checkSources(listed, task);
      moveUnsent({ workspaceId: link.workspace.id, sessionId: link.session.id }, task.id);
      this.drop(link, false);
      return listed;
    }
    const named = link.workspace.title;
    link.taskId = task.id;
    link.since = ++this.clock;
    this.checkSources(link, task);
    this.adopt(link, task, ++this.clock);
    // Renamed before its first message.
    if (named) await this.rename(link, named).catch(() => {});
    return link;
  }

  /** Sends a prompt under its own key, or `again` under its first one. The error of a send that may have been accepted carries the key (`operation`); any other one was refused. */
  private async deliver(link: Link, text: string, images: string[], again: string | undefined, send: (key: string) => Promise<any>): Promise<boolean> {
    const operation = again ?? this.uuid();
    link.posting = operation;
    try {
      const accepted = await send(operation);
      link.uncertain = null;
      if (typeof accepted?.queuedId === "string") return true;
      this.await(link, operation, accepted);
      return false;
    } catch (error) {
      // Only a definite refusal is an answer; anything else may have been accepted. A conflict says that the cloud has a message under
      // this key already: the first request, whose images had other IDs.
      if (isRefusal(link, error) && error.code !== "idempotency_conflict") throw error;
      const chat = this.now(link);
      chat.uncertain = { operation, at: Date.now(), text, images };
      this.emit({ type: "messageLookup", sessionId: link.session.id, operation, state: "checking" });
      const asked = await this.settle(chat).then(() => true, () => false);
      // `missing`: the cloud was asked and doesn't have it. The request can still be on its way.
      if (chat.uncertain) throw Object.assign(error as Error, { operation, missing: asked });
      return false;
    } finally {
      link.posting = undefined;
    }
  }

  /** The cloud took a prompt: which turn it is. Root's turns are named after their command. */
  private await(link: Link, operation: string, { task, commandId }: any) {
    const turn = task?.turns?.find((t: any) => t?.commandId === commandId)?.id ?? (link.root ? commandId : undefined);
    if (typeof turn !== "string") return;
    const chat = link.root ? this.now(link) : (this.byTask(task.id) ?? link);
    (chat.awaited ??= new Map()).set(operation, turn);
    this.arrived(chat);
  }

  /** Root's chat was read after it took this message, and doesn't have it: the one that took it was deleted. */
  private lost(operation: string, taskId: unknown) {
    if (!this.root || !validUuid(taskId) || taskId === this.root.taskId || !this.root.awaited?.delete(operation)) return;
    this.deletedWith(operation, taskId);
  }

  /** A message to Root that the cloud took went with its chat. */
  private deletedWith(operation: string, taskId: string | null) {
    forgetSent(ROOT_ID, { operation, taskId: rootPlace(taskId), seq: 0 });
    this.emit({ type: "messageLookup", sessionId: ROOT_ID, operation, state: "deleted" });
  }

  /** What the cloud did with a write, by its Idempotency-Key; null when it doesn't have it (yet). */
  private async operation(key: string): Promise<any> {
    const answer = await this.read(`/v1/operations/${encodeURIComponent(key)}`).catch((e) => {
      if (e instanceof PhantomError && e.status === 404) return null;
      throw e;
    });
    if (answer && typeof (answer.result?.commandId ?? answer.result?.queuedId) !== "string") throw new Error("Cloud operation reconciliation omitted result");
    return answer?.result ?? null;
  }

  /** Asks whether the cloud has the prompt that got no clear answer. If so, no copy of its text stays in the browser. Throws when it can't say. */
  private async settle(link: Link, loading = false) {
    const asked = link.uncertain;
    const live = () => !this.closed && (link.root ? link === this.root : this.links.get(link.workspace.id) === link);
    if (!asked || !live()) return;
    const found = await this.operation(asked.operation);
    // Settled, deleted or signed out meanwhile.
    if (link.uncertain !== asked || !live()) return;
    if (!found) {
      // The request of a page that is gone hardly arrives any more after a while; one of this page still can.
      const wait = arrivesFor(asked.at);
      const final = asked.reloaded && !wait;
      // The event that came meanwhile was another one's.
      this.emit({ type: "messageLookup", sessionId: link.session.id, operation: asked.operation, state: "missing", ...(final ? { final } : {}) });
      // Without the repository a 404 says nothing.
      if (final && (link.root || this.reachable(link.repositoryId))) asked.missing = true;
      clearTimeout(link.again);
      if (asked.reloaded && wait) link.again = setTimeout(() => void this.settle(link).catch(() => {}), wait);
      return;
    }
    const id = link.root ? link.taskId : found.task?.id;
    if (!validUuid(id) || (link.taskId && link.taskId !== id)) throw new Error("Cloud operation task mismatch");
    link.uncertain = null;
    const done = this.confirm(link, asked, found, id, loading).finally(() => (link.confirming = undefined));
    link.confirming = { asked, done };
    await done;
  }

  /** The cloud has this prompt (`found`, in the task `id`). */
  private async confirm(link: Link, asked: Unanswered, found: any, id: string, loading: boolean) {
    const chat = link.taskId ? link : await this.begin(link, found.task);
    // While the page loads, what was unsent is still in the browser's storage: `messageSent` asks again with it.
    if (loading && chat !== link) return;
    this.saveDrafts(false);
    for (const path of asked.images ?? []) if (!asked.resent?.includes(path)) this.attachments.delete(path);
    const sessionId = chat.session.id;
    await this.connect(sessionId).catch((e) => this.emit({ type: "cloudConnection", sessionId, connected: false, error: String(e), ...(chat.taskId && !chat.root ? { taskId: chat.taskId } : {}) }));
    const turn = found.task?.turns?.find((t: any) => t?.commandId === found.commandId)?.id ?? found.commandId;
    const place = link.root && this.root && validUuid(found.task?.id) && found.task.id !== this.root.taskId ? found.task.id : null;
    if (place) return this.deletedWith(asked.operation, place);
    forgetSent(sessionId, { operation: asked.operation, taskId: link.root ? rootPlace(id) : id, seq: chat.log?.prompts.get(turn) ?? 0, ...(typeof found.queuedId === "string" ? { queued: true } : {}) });
  }

  /** After a reload: whether the cloud has the message the page before sent without a clear answer. */
  private async messageSent(sessionId: string, operation: string, text?: string, at?: number): Promise<boolean | "not-yet"> {
    if (sessionId === ROOT_ID) await this.rootChat();
    const link = this.bySession(sessionId);
    if (link.uncertain?.operation === operation) Object.assign(link.uncertain, { text, at });
    else link.uncertain = { operation, at, text, reloaded: true };
    await this.settle(link);
    return !link.uncertain || (arrivesFor(at) > 0 && "not-yet");
  }

  /** The user's words to Root. Sent once, like any prompt. */
  private async promptRoot(link: Link, text: string, images: string[], again?: string) {
    if (images.length) throw new Error("Root can't read images yet");
    // The user has just chosen another model: without it the message is not what they meant to send.
    const { accounts } = this;
    const failed = link.changing && (await link.changing);
    if (link.permissionUnknownSince !== undefined) {
      // Even if this refresh succeeds, let the user see the setting before sending.
      if (!failed) await this.syncAgain(link);
      throw new PhantomError(0, link.permissionUnknownSince === undefined ? "root_setting_refreshed" : "root_setting_unconfirmed", "Check Always allow before sending");
    }
    if (failed) throw failed instanceof PhantomError && (failed.code === "root_model_unconfirmed" || failed.code === "root_setting_unconfirmed") ? failed : new PhantomError(0, "root_model_unchanged", "The model wasn't changed");
    // Signed out while it waited: it must not reach the next account's Root.
    if (accounts !== this.accounts) throw new Error("You signed out. Your message was not sent.");
    let accepted: any;
    const send = async (key: string) => (accepted = { key, answer: await this.mutate(link, "POST", "messages", { prompt: text }, key) }).answer;
    await this.deliver(link, text, images, again, send).catch(async (e) => {
      if (!(e instanceof PhantomError) || e.code !== "root_model_not_offered") throw e;
      const { model, models } = e.details as { model?: any; models?: unknown };
      if (typeof model?.id === "string" && modelName(model)) (link.modelNames ??= new Map()).set(model.id, modelName(model)!);
      const { features } = await this.capabilities().catch(() => ({ features: undefined }));
      // An answer asked for before this refusal may still say that the model is there.
      link.asOf = ++this.clock;
      if (Array.isArray(models)) this.learnModels(link, { models, modelOffered: false, task: { agent: { model: model?.id } } }, features ?? {});
      // The chat has a line about it.
      void this.syncOnce(link).catch(() => {});
      throw e;
    });
    forgetSent(ROOT_ID);
    if (!this.root) return;
    await this.connect(ROOT_ID).then(
      () => accepted && this.lost(accepted.key, accepted.answer?.task?.id),
      (e) => this.emit({ type: "cloudConnection", sessionId: ROOT_ID, connected: false, error: String(e) }),
    );
  }

  private async steer(sessionId: string, text: string, images: string[]): Promise<"injected" | "sent"> {
    const link = this.bySession(sessionId);
    // A message without a clear answer may be the turn that is running: `prompt` asks the cloud first.
    if (!link.taskId || link.root || unsure(link) || link.confirming || link.uncertain?.text === text) {
      await this.prompt(sessionId, text, images);
      return "sent";
    }
    const snapshot = await this.read(`/v1/tasks/${encodeURIComponent(link.taskId)}`);
    if (snapshot?.task?.status === "idle") {
      await this.prompt(sessionId, text, images);
      return "sent";
    }
    if (images.length) throw new Error("Live cloud steering is text-only; send images as an explicit follow-up after the turn");
    const caps = await this.capabilities();
    const runtime = snapshot?.task?.runtimeCapabilities;
    if (caps.features?.steering !== true || snapshot?.task?.status !== "running" || runtime?.steering !== true || runtime?.steeringMode !== "session_steering")
      throw new Error("This cloud session did not advertise safe live steering");
    const accepted = await this.mutate(link, "POST", "steer", { prompt: text });
    const command = accepted?.commandId;
    if (typeof command !== "string") throw new Error("Cloud steering acknowledgement omitted command ID; reload, do not replay");
    for (;;) {
      const state = (await this.read(`/v1/tasks/${encodeURIComponent(link.taskId)}/commands/${encodeURIComponent(command)}`))?.command;
      if (state?.kind !== "steer") throw new Error("Cloud steering command kind mismatch");
      if (state.status === "completed") {
        if (state.result?.outcome === "injected") {
          for (const id of new Set([sessionId, link.taskId])) forgetSent(id);
          return "injected";
        }
        if (state.result?.outcome === "promptRequired") throw new Error("The cloud turn finished before injection; send an explicit follow-up. Nothing was replayed.");
        throw new Error("Cloud steering was rejected; no follow-up was submitted");
      }
      if (state.status === "interrupted") throw new Error("Cloud steering command was interrupted; it was not replayed");
      if (state.status !== "accepted" && state.status !== "dispatched") throw new Error("Invalid cloud steering command state");
      await sleep(250);
    }
  }

  /** Ends after `startLimit`, because the question is locked meanwhile. Nothing is sent after that, and what was sent counts once. */
  private answer(...asked: [sessionId: string, requestId: string, kind: "question" | "permission", response: Record<string, unknown>]) {
    // Root and the task can show the same question. One answer wins while the server checks its version.
    const key = JSON.stringify([this.accounts, asked[0], asked[1], asked[2]]);
    const active = this.answering.get(key);
    const response = JSON.stringify(asked[3]);
    if (active) {
      if (active.response === response) return active.result;
      return Promise.reject(new PhantomError(409, "answer_conflict", "This question was already answered."));
    }
    const limit = startLimit();
    const late = new Promise<never>((_, reject) => limit.addEventListener("abort", () => reject(answerUnconfirmed())));
    const result = Promise.race([late, this.sendAnswer(limit, ...asked)]).finally(() => this.answering.delete(key));
    this.answering.set(key, { response, result });
    return result;
  }

  private async sendAnswer(limit: AbortSignal, sessionId: string, requestId: string, kind: "question" | "permission", response: Record<string, unknown>) {
    const { accounts } = this;
    const link = this.bySession(sessionId);
    if (!link.taskId) throw new Error("Cloud task not started");
    const snapshot = await this.json("GET", linkPath(link), undefined, undefined, limit).catch((e) => (link.root ? this.explainRefusal(link, e) : Promise.reject(e)));
    if (accounts !== this.accounts || this.bySession(sessionId) !== link || snapshot?.task?.id !== link.taskId) throw new Error("This question is no longer available.");
    const pending = (snapshot?.pendingRequests ?? []).find((r: any) => r.id === requestId && r.kind === kind && !isClosed(r));
    if (!pending) {
      this.emit({ type: kind === "permission" ? "permissionResolved" : "questionResolved", sessionId: link.session.id, requestId });
      throw new PhantomError(409, "request_resolved", "This question is no longer pending");
    }
    if (!Number.isInteger(pending.version) || pending.version <= 0) throw new Error("Invalid cloud pending-request version");
    const optionId = (response.outcome as { optionId?: string } | undefined)?.optionId;
    if (kind === "permission" && optionId && !pending.options?.some((o: any) => o.optionId === optionId)) throw new Error("Permission option is not offered by the pending cloud request");
    await this.mutate(link, "POST", `${kind === "question" ? "questions" : "permissions"}/${encodeURIComponent(requestId)}/answer`, { expectedVersion: pending.version, response }, undefined, limit).catch((e) => {
      throw isRefusal(link, e) ? e : answerUnconfirmed();
    });
  }

  private async attachmentDataUrl(path: string) {
    const local = this.attachments.get(path);
    if (local) return `data:${local.mimeType};base64,${local.data}`;
    const match = /^phantom-attachment:\/\/([^/]+)\/([0-9a-f-]{36})$/i.exec(path);
    if (!match) throw new Error("Invalid cloud attachment reference");
    const link = this.bySession(match[1]);
    if (!link.taskId) throw new Error("Cloud task has not started");
    const response = await this.request("GET", `/v1/tasks/${encodeURIComponent(link.taskId)}/attachments/${match[2]}`);
    const mime = response.headers.get("content-type") ?? "";
    if (!/^image\/(png|jpeg|webp|gif)$/.test(mime)) throw new Error("Cloud image response metadata mismatch");
    const bytes = new Uint8Array(await response.arrayBuffer());
    const expected = response.headers.get("x-attachment-sha256");
    if (expected && !(await matches(bytes, expected))) throw new Error("Cloud image content failed manifest verification");
    let binary = "";
    for (const b of bytes) binary += String.fromCharCode(b);
    return `data:${mime};base64,${btoa(binary)}`;
  }

  /** The newest diff of the whole task that Phantom saved, or null. It needs no machine: `saved_changes` in `cloud/saved.rs`. */
  private async savedChanges(link: Link, repositoryId?: string, again = true): Promise<SavedChanges | null> {
    if (!link.taskId || (await this.capabilities()).features.savedChanges !== true) return null;
    const task = (await this.read(linkPath(link)))?.task;
    const added = repositoryId === link.repositoryId ? undefined : repositoryId;
    const source = added === undefined ? task?.source : additionalSources(task).find((s) => s.repositoryId === added);
    if (!source) throw new Error("This repository is not in the task");
    let newest: { artifact: any; savedAt: number } | null = null;
    for (const artifact of Array.isArray(task?.artifacts) ? task.artifacts : []) {
      if (!savedDiffOf(artifact, added) || !validUuid(artifact.id)) continue;
      const savedAt = Date.parse(artifact.createdAt);
      if (Number.isNaN(savedAt)) throw new Error("The saved changes have no time");
      if (!newest || savedAt >= newest.savedAt) newest = { artifact, savedAt };
    }
    if (!newest) return null;
    const { artifact, savedAt } = newest;
    let response: Response;
    try {
      response = await this.request("GET", `${linkPath(link)}/artifacts/${artifact.id}`);
    } catch (e) {
      // A newer save has replaced it since the task was read.
      if (again && e instanceof PhantomError && e.status === 404) return this.savedChanges(link, repositoryId, false);
      throw e;
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!(await matches(bytes, artifact.sha256))) throw new Error("The saved diff failed verification");
    const commandId = savedDiffOf(artifact, added);
    const turn = task.turns?.find((t: any) => t.commandId === commandId);
    // A turn that still runs has no `completedAt`.
    const duringTurn = !!turn && !(savedAt >= Date.parse(turn.completedAt));
    const base = source.revision;
    // To the byte, also a mark at its start.
    const diff = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
    return { diff, savedAt, afterLastTurn: task.turns?.at(-1)?.commandId === commandId, duringTurn, base: validSha(base) ? base : null };
  }

      /** Stops every live event stream (page unload, tests). */
      close() {
        this.closed = true;
        for (const link of [...this.links.values(), this.root]) {
          link?.stream?.abort();
          clearTimeout(link?.again);
          clearTimeout(link?.pausing);
        }
      }

      // ---- Workspace commands (review, diffs, file index, commit, checkpoints, push, PR) ----

      /** Capabilities that must advertise `feature` (and grant `scope`); never a local fallback. */
      private async requireFeature(feature: string, scope?: string) {
        const caps = await this.capabilities();
        if (caps.features?.[feature] !== true) throw new Error(`Cloud feature ${feature} is not advertised; no local fallback was used`);
        if (scope && !caps.auth?.capabilities?.includes(scope)) throw new Error(`Cloud account lacks ${scope} permission`);
        return caps;
      }

      private async command(link: Link, commandId: string) {
        if (!validUuid(commandId)) throw new Error("Invalid cloud command ID");
        if (!link.taskId) throw new Error("Cloud task has not started");
        const value = await this.read(`/v1/tasks/${encodeURIComponent(link.taskId)}/commands/${encodeURIComponent(commandId)}`);
        if (value?.command?.id !== commandId) throw new Error("Cloud command response identity mismatch");
        if (value.command.taskId !== undefined && value.command.taskId !== link.taskId) throw new Error("Cloud command task mismatch");
        return value.command;
      }

  /** Checks a workspace command against what the cloud allows, before anything is sent. */
  private async prepared(workspaceId: string, input: unknown) {
    const link = this.need(workspaceId);
    if (!link.taskId) throw new Error("Cloud task has not started; nothing to review yet");
    const { request, mutation, publish } = checkWorkspaceRequest(input, link.taskId);
    const operation = request.operation;
    // The cloud takes no command for a task with several repositories that doesn't say which one.
    const repositoryId = typeof request.repositoryId === "string" ? request.repositoryId : link.repositoryId;
    const several = link.additional.length > 0;
    if (![link.repositoryId, ...link.additional.map((s) => s.repositoryId)].includes(repositoryId)) throw new Error("This repository is not in the task");
    if (several) request.repositoryId = repositoryId;
    else delete request.repositoryId;
    this.assertMatches(link);
    if (several && publish) throw new Error("Pull requests can't be made from here for a task with several repositories");
    if (several && operation === "source_snapshot") throw new Error(RELATED_UNSUPPORTED);
    const caps = await this.requireFeature("workspaceCommands", publish ? "git:publish" : mutation ? "workspace:write" : undefined);
    const limit = caps.limits?.maxWorkspaceResultBytes;
    if (limit !== undefined && !(Number.isSafeInteger(limit) && limit > 0)) throw new Error("Cloud task result budget is invalid");
    const budget = Math.min(limit ?? 1_000_000, 1_000_000);
    const need = (feature: string, message: string) => {
      if (caps.features?.[feature] !== true) throw new Error(message);
    };
    if (operation === "source_snapshot") need("sourceSnapshots", "Cloud source snapshots are not advertised");
    if (operation === "review") need("workspaceReview", "Atomic cloud review is not advertised");
    if (operation === "checkpoint") need("checkpoints", "Cloud checkpoints are not advertised");
    if (operation === "restore_checkpoint") need("checkpointRestore", "Cloud checkpoint restore is not advertised");
    if (publish) {
      const repository = (caps.repositories ?? []).find((r: any) => r?.id === link.repositoryId);
      if (!repository) throw new Error("Repository is not authorized for publishing");
      const permissions: unknown[] = Array.isArray(repository.permissions) ? repository.permissions : [];
      if (!permissions.includes("read") || !permissions.includes("publish")) throw new Error("This repository has no explicit publish permission; read access does not authorize publishing");
      need("gitPublish", "Cloud publishing is not advertised");
    }
    return { link, request, operation, publish, budget, repositoryId };
  }

  /** Sends a workspace command, once. */
  private async submitWorkspace(link: Link, request: unknown, key?: string, limit?: AbortSignal): Promise<string> {
    if (link.control) throw new Error("Cloud session has a control request in progress");
    // Its machine is gone, and nothing asks for one.
    if (link.times?.pause) throw new PhantomError(0, "workspace_unavailable", "This task is paused. Continue it first.");
    link.control = true;
    try {
      const accepted = await this.mutate(link, "POST", "workspace", request, key, limit);
      if (!validUuid(accepted?.commandId)) throw new Error("Cloud task acknowledgement omitted command ID; reconnect to reconcile, do not replay");
      if (accepted.task?.id !== link.taskId) throw new Error("Cloud task acknowledgement task mismatch");
      return accepted.commandId;
    } finally {
      link.control = false;
    }
  }

  /** The result of a command that has ended, or its error with the cloud's `code`. */
  private workspaceResult(command: any, { link, operation, publish, budget, repositoryId }: { link: Link; operation: string; publish: boolean; budget: number; repositoryId: string }) {
    const { id } = command;
    if (link.additional.length && command.payload?.repositoryId !== repositoryId) throw new Error("Cloud task result is about another repository");
    const error = command.result?.error;
    const result = command.result?.result;
    const repo = this.repos.get(link.workspace.repoId);
    const opened = operation === "pr" && !!repo && validPrUrl(result?.url, repo.url, result?.number);
    // Its work is done, and only the clean-up after it isn't confirmed.
    const done = opened || (operation === "push" && error?.code === "publish_revocation_pending" && !!result);
    if (error?.code === "workspace_result_too_large") throw Object.assign(new Error(`Cloud task command ${id} exceeded the inline result budget; no content was truncated and nothing was replayed`), { code: error.code });
    if (error && typeof error === "object" && !done) throw Object.assign(new Error(`Cloud task command ${id} failed: ${String(error.message ?? error.code ?? "unknown error")}`), { code: error.code });
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("Cloud task result is unavailable");
    if (new TextEncoder().encode(JSON.stringify(result)).length > budget) throw Object.assign(new Error(`Cloud task command ${id} exceeded the result budget; nothing was truncated or replayed`), { code: "workspace_result_too_large" });
    if (result.operation !== operation) throw new Error("Cloud task result operation mismatch");
    if (publish) {
      if (!taskPublishBranches(link.taskId!).includes(result.branch) || !validSha(result.revision)) throw new Error("Cloud publish result is not bound to the requested branch/revision");
      if (operation === "pr" && !opened) throw new Error("Cloud PR result URL is not bound to this repository");
    }
    if (repositoryId === link.repositoryId && (operation === "review" || operation === "list")) link.results.set(operation, result);
    return result;
  }

  /**
   * One revision-bound workspace command, as the core runs it: validated, submitted once
   * with its own Idempotency-Key, then observed until it completes. Observation failures
   * never resubmit; push/PR only ever target the task's own generated branch.
   */
  private async workspaceOperation(workspaceId: string, input: unknown): Promise<any> {
    const prepared = await this.prepared(workspaceId, input);
    const { link, request } = prepared;
    const commandId = await this.submitWorkspace(link, request);
    for (;;) {
      let command: any;
      try {
        command = await this.command(link, commandId);
      } catch (e) {
        throw new Error(`Cloud task command ${commandId} is durably accepted; observation failed, no mutation was replayed (${e instanceof Error ? e.message : e})`);
      }
      if (command.kind !== "workspace") throw new Error("Cloud command is not a workspace operation");
      if (command.status === "completed") return this.workspaceResult(command, prepared);
      if (command.status === "interrupted") throw new Error(`Cloud task command ${commandId} was interrupted; it was not replayed`);
      if (command.status !== "accepted" && command.status !== "dispatched") throw new Error(`Cloud task command ${commandId} returned invalid status`);
      await sleep(this.pause(0));
    }
  }

  // ---- Pull requests (lib/publishRun.ts) ----

  /** Between two looks at the same thing. */
  private pause = (tried: number) => Math.min(250 * 1.5 ** Math.min(tried, 8), 5_000, this.options.reconnectMs ?? Infinity);
  /** Signed out, or the chat was deleted: nothing of it goes on as another account. */
  private stillHere(link: Link) {
    if (this.closed || this.links.get(link.workspace.id) !== link) throw new Error("You signed out, or this task is gone.");
  }

  /** A command until it has ended, however often a look at it fails. Null when the task is over or the cloud doesn't have it any more. */
  private async watched(link: Link, commandId: string): Promise<any> {
    for (let tried = 0; ; tried++) {
      const over = !!link.times?.pause || hasEnded(link.snapshot?.task ?? {}, link.log?.failure ?? null);
      try {
        const command = await this.command(link, commandId);
        if (command.kind !== "workspace") return null;
        if (command.status === "completed" || command.status === "interrupted") return command;
      } catch (e) {
        if (e instanceof PhantomError && (e.status === 404 || e.status === 410)) return null;
      }
      this.stillHere(link);
      // Looked at once more since: a machine that is gone finishes nothing.
      if (over) return null;
      await sleep(this.pause(tried));
      this.stillHere(link);
    }
  }

  /** Every event until now, not those of a read that had begun before. */
  private async readToEnd(link: Link) {
    await link.sync?.catch(() => {});
    await this.syncOnce(link);
    if (link.purged) throw new Error("Suneiro Cloud doesn't have this task's events any more");
  }

  /** One step of a pull request. It is sent once: without a clear answer the cloud is asked for it by its key, until it has it or it can't arrive any more. */
  private async publishStep(workspaceId: string, input: unknown, operation: string): Promise<PublishOutcome> {
    if (!validUuid(operation)) throw new Error("Invalid operation key");
    const prepared = await this.prepared(workspaceId, input);
    const { link, request } = prepared;
    const step = prepared.operation;
    if (step !== "commit" && step !== "push" && step !== "pr") throw new Error("Not a step of a pull request");
    const taskId = link.taskId!;
    const own = publishBranch(taskId);
    if (step !== "commit") {
      if (!link.snapshot) await this.syncOnce(link);
      const offered = link.snapshot?.task?.publish;
      // The cloud fills in the branch. One that would take another name than this never gets a request.
      if (offered?.available !== true || offered.branch !== own) throw new Error("Suneiro Cloud doesn't offer a pull request for this task");
      delete request.branch;
    }
    const earlier = this.published.get(taskId);
    const note = () => this.published.set(taskId, { step, operation, at: Date.now(), ...(step === "pr" ? { base: String(request.base) } : {}) });
    note();
    let commandId: string | null = null;
    try {
      commandId = await this.submitWorkspace(link, request, operation, startLimit());
    } catch (e) {
      if (e instanceof PhantomError && e.definite && e.code !== "idempotency_conflict") {
        this.published.set(taskId, earlier);
        return { outcome: "refused", code: e.code };
      }
      this.stillHere(link);
      note();
      const { at } = this.published.get(taskId) ?? { at: Date.now() };
      for (let tried = 0; !commandId; tried++) {
        const late = !arrivesFor(at);
        const found = await this.operation(operation).catch(() => undefined);
        this.stillHere(link);
        if (typeof found?.commandId === "string") commandId = found.commandId;
        else if (found === null && late) {
          this.published.set(taskId, earlier);
          return { outcome: "missing" };
        } else await sleep(this.pause(tried));
        this.stillHere(link);
      }
    }
    // From here on its events and the command itself say it, on every device.
    if (step === "pr") this.published.set(taskId, null);
    const command = await this.watched(link, commandId!);
    await this.readToEnd(link).catch(() => {});
    if (!command) return { outcome: "lost" };
    if (command.status === "interrupted") return { outcome: "interrupted" };
    try {
      const { revision, contentHash, url, number, branch } = this.workspaceResult(command, prepared);
      if (step !== "commit" && branch !== own) return { outcome: "failed" };
      return { outcome: "done", result: { revision, ...(contentHash ? { contentHash } : {}), ...(url ? { url, number } : {}) } };
    } catch (e) {
      const { code } = e as { code?: unknown };
      return { outcome: "failed", ...(typeof code === "string" ? { code } : {}) };
    }
  }

  private async publishCheck(workspaceId: string): Promise<PublishCheck> {
    const link = this.need(workspaceId);
    if (!link.taskId) return { events: [] };
    let asked = this.published.get(link.taskId);
    let waiting: PublishCheck["waiting"];
    if (asked?.step === "pr") {
      const found = await this.operation(asked.operation);
      if (!found && arrivesFor(asked.at)) waiting = { base: asked.base ?? "" };
      else {
        // The cloud has it, or never gets it: the branch had been sent before.
        asked = found ? null : { step: "push", operation: asked.operation, at: asked.at };
        this.published.set(link.taskId, asked);
      }
    }
    await this.readToEnd(link);
    this.stillHere(link);
    return { events: link.history.filter((e) => e.type === "workspaceCommand" || e.type === "turnEnd"), ...(waiting ? { waiting } : {}), ...(asked && asked.step !== "pr" ? { step: asked.step } : {}) };
  }

  private async publishCommand(workspaceId: string, commandId: string, wait: boolean): Promise<PublishCommand> {
    const link = this.need(workspaceId);
    const command = wait ? await this.watched(link, commandId) : await this.command(link, commandId);
    if (wait) await this.readToEnd(link).catch(() => {});
    if (!command) return { status: "lost" };
    const { base, title, body, expectedRevision, expectedContentHash } = command.payload ?? {};
    const { createdAt } = command;
    const { code } = command.result?.error ?? {};
    return {
      status: command.status === "completed" || command.status === "interrupted" ? command.status : "running",
      ...Object.fromEntries(Object.entries({ createdAt, base, title, body, expectedRevision, expectedContentHash, code }).filter(([, value]) => typeof value === "string")),
    };
  }

      /**
       * Files for @-mentions: the reviewed files, a recorded `list` result, and live directory
       * listings only where the cloud advertises them (`features.files`; whether such a read
       * touches a sandbox is the cloud's decision, not the browser's). Never more than
       * MAX_INDEX_FILES paths, however large a single listing is.
       */
      private async listFiles(workspaceId: string): Promise<string[]> {
        const link = this.need(workspaceId);
        if (!link.taskId) return [];
        // Reviewed files always come first; the rest fill what they leave.
    const capped = (reviewed: string[], others: unknown[]) => {
          const unique = new Set<string>();
          for (const path of [...reviewed, ...others]) {
            if (unique.size >= MAX_INDEX_FILES) break;
            if (safeRelativePath(path)) unique.add(path);
          }
          return [...unique].sort();
        };
        const reviewed = reviewFiles(link.results.get("review") ?? {}).map((f) => f.path);
        const listed = link.results.get("list");
        if (Array.isArray(listed?.files)) return capped(reviewed, listed.files);
        const caps = await this.capabilities();
        if (caps.features?.files !== true || link.times?.pause) return capped(reviewed, []);
        const files: string[] = [];
        const queue = [""];
        let directories = 0;
        try {
          while (queue.length && directories < MAX_INDEX_DIRECTORIES && reviewed.length + files.length < MAX_INDEX_FILES) {
            const dir = queue.shift()!;
            directories++;
            const page = await this.read(`/v1/tasks/${encodeURIComponent(link.taskId)}/files?path=${encodeURIComponent(dir)}`);
            if (!Array.isArray(page?.files)) break;
            for (const entry of page.files) {
              if (reviewed.length + files.length >= MAX_INDEX_FILES) break;
              const path = entry?.path;
              if (!safeRelativePath(path) || path !== (dir ? `${dir}/${entry.name}` : entry.name)) continue;
              if (entry.type === "directory") {
                if (!SKIPPED_DIRECTORIES.has(entry.name) && queue.length < MAX_INDEX_DIRECTORIES) queue.push(path);
              } else if (entry.type === "file") files.push(path);
            }
          }
        } catch {
          // Live listing refused (not advertised for this task, 409) or unreachable: keep what was read.
        }
        return capped(reviewed, files);
      }

      // ---- Private repositories (browser consent through the cloud's repository broker) ----

      /**
       * Starts a repository consent: the cloud returns a one-time broker URL, the user picks
       * repositories on GitHub there, and the cloud keeps the credential. Nothing secret is
       * stored in this tab; the ticket URL is returned once and not kept.
       */
      private async beginRepositoryConnection(permissions: string[], ttlSeconds: number | null) {
        const selected = consentPermissions(permissions);
        if (ttlSeconds !== null && !(Number.isSafeInteger(ttlSeconds) && ttlSeconds >= 60 && ttlSeconds <= 2_592_000))
          throw new Error("Repository grant lifetime must be 60 seconds through 30 days; browser ticket lifetime is separate");
        const subject = this.options.auth.account().subject;
        // What the cloud last said: the person waits for the address, and the cloud decides about the request anyway.
        const caps = await this.knownCaps();
        const scopes: unknown[] = caps?.auth?.capabilities ?? [];
        if (caps?.auth?.nativeOwner !== true) throw new Error("Private repository consent requires signing in as the account owner; tenant keys cannot expand repository access");
        if (caps.features?.repositoryConnections !== true || caps.repositoryAccess?.connect?.available !== true || !scopes.includes("repositories:write"))
          throw new Error("Approved private-repository connection is not available from this service");
        if (selected.length === 2 && !(caps.features?.gitPublish === true && scopes.includes("git:publish")))
          throw new Error("Publishing consent is unavailable; read-only connection does not authorize publishing");
        const origin = trustedBrokerOrigin(caps.repositoryAccess.connect.origin);
        const earlier = this.consent;
        const mine = (this.consent = { status: "unconfirmed", permissions: selected, requestedGrantTtlSeconds: ttlSeconds, createdAt: Date.now() });
        const response = await this.write("POST", "/v1/repositories/connect", { permissions: selected, ...(ttlSeconds !== null ? { ttlSeconds } : {}) }).catch((e) => {
          // Refused before anything began, so an earlier consent is still the one to check.
          if (connectRefusal(e)) {
            if (this.consent === mine) this.consent = earlier;
            throw e;
          }
          throw new Error(`Repository consent acknowledgement is unconfirmed. No consent request was replayed; refresh status or explicitly start a new browser consent. (${e instanceof Error ? e.message : e})`);
        });
        const consentId = response?.consentId;
        if (!validUuid(consentId)) throw new Error("Invalid repository consent ID");
        checkConsentUrl(response.consentUrl, consentId, origin, response.expiresAt, Date.now());
        if (this.options.auth.account().subject !== subject) throw new Error("Cloud account changed while creating repository consent");
        const expires = response.expiresAt as number;
        // Another one was begun since, or the account was left and came back: this one is nobody's.
        if (this.consent === mine) {
          this.saveDrafts(true);
          this.consent = { consentId, status: "pending", permissions: selected, ticketExpiresAt: expires, requestedGrantTtlSeconds: ttlSeconds };
        }
        return { consentId, consentUrl: response.consentUrl, expiresAt: expires, ticketExpiresAt: expires, permissions: selected, requestedGrantTtlSeconds: ttlSeconds };
      }

      private async repositoryConnection(consentId: string) {
        if (!validUuid(consentId)) throw new Error("Invalid repository consent ID");
        const caps = await this.connectedCaps();
        if (caps?.auth?.nativeOwner !== true || caps.features?.repositoryConnections !== true || !caps.auth?.capabilities?.includes("repositories:write"))
          throw new Error("Repository consent status requires the signed-in account owner and an operational broker");
        const response = await this.read(`/v1/repositories/connect/${encodeURIComponent(consentId)}`);
        const status = response?.status;
        if (status !== "pending" && status !== "active" && status !== "revoked") throw new Error("Invalid repository consent status");
    const output: Record<string, unknown> = { status, ...(typeof response.reason === "string" ? { reason: response.reason } : {}) };
        const selected = (repository: any) => {
          if (typeof repository?.id !== "string" || !repository.id || repository.id.length > 100 || /[\u0000-\u001f]/.test(repository.id) || !parseGitHubRepo(String(repository.url ?? "")))
            throw new Error("Repository selection omitted its verified identity");
          if (repository.visibility != null && repository.visibility !== "public" && repository.visibility !== "private") throw new Error("Repository selection returned invalid visibility");
          const permissions = Array.isArray(repository.permissions) && repository.permissions.length ? consentPermissions(repository.permissions) : [];
          return { id: repository.id, url: repository.url, label: typeof repository.label === "string" && repository.label.length <= 300 ? repository.label : repository.id, visibility: repository.visibility ?? null, permissions };
        };
        const { repository, repositories } = response.selection ?? {};
        if (repository || repositories?.length) {
          if (status !== "active") throw new Error("Inactive repository consent cannot return an active selection");
          output.selection = { ...(repository ? { repository: selected(repository) } : {}), ...(Array.isArray(repositories) ? { repositories: repositories.map(selected) } : {}) };
        }
        if (this.consent?.consentId === consentId) this.consent = { ...this.consent, status };
        // A newly approved repository shows up in the account's capabilities.
        if (status === "active") {
          this.caps = null;
          await this.capabilities(true);
        }
        return output;
      }

      // ---- Related tasks (more chats per task) ----

      /** Imported related tasks hang under the chat of their source task. */
      private linkRelatedTasks() {
        for (const link of this.links.values()) {
          if (!link.parentTaskId || link.session.parentSessionId) continue;
          const parent = [...this.links.values()].find((l) => l.taskId === link.parentTaskId);
          if (parent && parent !== link) link.session = { ...link.session, parentSessionId: parent.session.id };
        }
      }

      /**
       * Another chat for a cloud task, as the core does it (`cloud/related.rs`): a task owns one
       * conversation, so a related chat is a new task on its own checkout, started from a frozen
       * snapshot of the source task's committed HEAD (never a stale origin SHA).
       */
      private async createRelated(parentSessionId: string, relation: string, agentId: string | null, model: string | null, effort: string | null) {
        if (relation !== "child" && relation !== "sibling") throw new Error("Related cloud relation must be child or sibling");
        const source = this.bySession(parentSessionId);
        if (source.workspace.status === ARCHIVED) throw new Error("Restore this task before creating a related task");
        if (source.additional.length) throw new Error(RELATED_UNSUPPORTED);
        if (unsure(source)) throw new Error("Cloud prompt acknowledgement is uncertain; reload to reconcile before adding a related chat");
        const caps = await this.requireFeature("relatedTasks", "tasks:create");
        const parent = relation === "child" ? source.session.id : source.session.parentSessionId;
        const sessions = new Map([...this.links.values()].map((l) => [l.session.id, l.session]));
        let depth = 0;
        for (let id = parent, seen = new Set<string>(); id && !seen.has(id); id = sessions.get(id)?.parentSessionId ?? null) {
          seen.add(id);
          depth++;
        }
        if (depth > this.settings.maxTabDepth) throw new Error(`Related chats go at most ${this.settings.maxTabDepth} levels deep`);
        const family = agentId ?? source.session.agentId;
        const agent = caps.agents?.find((a: any) => a.family === family && a.available === true);
        if (!agent) throw agentUnavailable(caps, family);
        const same = family === source.session.agentId;
        const selectedModel = model ?? (same ? source.session.model : null) ?? agent.models?.[0] ?? null;
        if (!selectedModel || !agent.models?.includes(selectedModel)) throw new Error(MODEL_UNAVAILABLE);
        const selectedEffort = effort ?? (same ? source.session.effort : null);
        if (selectedEffort !== null && (!selectedEffort || selectedEffort.length > 80)) throw new Error("Invalid cloud reasoning effort");
        let revision = source.revision;
        let parentTaskId = source.parentTaskId;
        let sourceSnapshotId = source.sourceSnapshotId;
        if (source.taskId) {
          if (caps.features?.sourceSnapshots !== true) throw new Error("Committed parent HEAD transfer is not available; a stale origin SHA was not substituted");
          const baseline = await this.workspaceOperation(source.workspace.id, { operation: "list" });
          const frozen = await this.workspaceOperation(source.workspace.id, { operation: "source_snapshot", expectedRevision: baseline.revision, expectedContentHash: baseline.contentHash, confirm: true });
          const snapshot = frozen.sourceSnapshot;
          if (snapshot?.version !== 1 || snapshot.parentTaskId !== source.taskId || snapshot.repositoryId !== source.repositoryId || snapshot.tenantId !== caps.auth?.tenantId)
            throw new Error("Cloud source snapshot is not bound to the authorized parent and repository");
          if (!validSha(snapshot.revision)) throw new Error("Cloud source snapshot omitted committed HEAD");
          if (snapshot.revision !== baseline.revision || snapshot.revision !== frozen.revision) throw new Error("Cloud parent HEAD changed while freezing related source");
          if (!validContentHash(snapshot.sha256) || !(Number.isSafeInteger(snapshot.size) && snapshot.size > 0 && snapshot.size <= 8 * 1024 * 1024) || !(Number.isSafeInteger(snapshot.expiresAt) && snapshot.expiresAt > Date.now()))
            throw new Error("Cloud source snapshot is expired, oversized or unverified");
          if (!validUuid(snapshot.id)) throw new Error("Cloud source snapshot omitted ID");
          revision = snapshot.revision;
          parentTaskId = source.taskId;
          sourceSnapshotId = snapshot.id;
        }
        const id = this.uuid();
        const now = Date.now();
        const workspace: Workspace = { id, repoId: source.workspace.repoId, name: `Cloud · Related ${id.slice(0, 8)}`, branch: source.workspace.branch, baseBranch: source.workspace.baseBranch, path: `phantom://${id}`, status: "ready", createdAt: now, title: "", archivedAt: null, unread: false };
        const session: Session = { id: this.uuid(), workspaceId: id, agentId: family, acpSessionId: null, title: "", createdAt: now, model: selectedModel, effort: selectedEffort, parentSessionId: parent };
        this.links.set(id, { ...this.newLink(workspace, session, null, source.repositoryId, revision, source.plan, { parentTaskId, sourceSnapshotId }), listed: true });
        this.emit({ type: "workspaceAdded", workspace: { ...workspace } }, { type: "sessionAdded", session: { ...session } });
        return { ...workspace };
      }

      // ---- Branches and pull requests of private repositories (the cloud's ref lookup) ----

        /**
       * Branch heads or open pull requests of a connected private repository, from Phantom's
       * owner-only ref lookup: names and commit SHAs only, never a token. `pages` pages are
       * read (MAX_REF_PAGES by default, up to MAX_REF_PAGES_LIMIT for "load more"); `more`
       * says the repository has more than that. A lookup younger than REF_CACHE_MS that read
       * enough pages is reused, so the dialog and the task it starts agree on the heads and
       * don't spend the per-account rate limit twice.
       */
      private async repositoryRefs(repo: CloudRepo, kind: "branches" | "pulls", reuse = false, pages = MAX_REF_PAGES): Promise<RefLookup> {
        pages = Math.min(MAX_REF_PAGES_LIMIT, Math.max(1, Math.floor(pages)));
        const cached = this.refLookups.get(`${repo.id}:${kind}`);
        if (reuse && cached && Date.now() - cached.at < REF_CACHE_MS && (cached.pages >= pages || !cached.more)) return cached;
        const caps = await this.capabilities();
        if (caps.repositoryAccess?.refs !== true) throw new Error("This cloud service can't list branches of private repositories yet; start from a commit SHA");
        const lookup: RefLookup = { at: Date.now(), defaultBranch: null, branches: [], pulls: [], pages: 0, more: false };
        for (let page = 1; page <= pages; page++) {
          const result = await this.read(`/v1/repositories/${encodeURIComponent(repo.id)}/refs?kind=${kind}&page=${page}`);
          if (result?.repositoryId !== repo.id || result.kind !== kind || result.page !== page) throw new Error("Cloud ref lookup returned another repository or page");
          lookup.pages = page;
          if (page === 1 && validBranch(result.defaultBranch)) lookup.defaultBranch = result.defaultBranch;
          for (const ref of kind === "branches" && Array.isArray(result.refs) ? result.refs.slice(0, 100) : [])
            if (validBranch(ref?.name) && validSha(ref?.sha)) lookup.branches.push({ name: ref.name, sha: ref.sha });
          for (const pull of kind === "pulls" && Array.isArray(result.pulls) ? result.pulls.slice(0, 50) : [])
            if (Number.isSafeInteger(pull?.number) && pull.number > 0 && validBranch(pull.headRef) && validBranch(pull.baseRef) && validSha(pull.headSha))
              lookup.pulls.push({ number: pull.number, title: typeof pull.title === "string" ? stripInvisible(pull.title).slice(0, 200) : "", headRef: pull.headRef, headSha: pull.headSha, baseRef: pull.baseRef, draft: pull.draft === true, crossRepository: pull.crossRepository !== false });
          lookup.more = result.nextPage === page + 1;
          if (!lookup.more) break;
        }
        if (lookup.defaultBranch) this.setDefaultBranch(repo, lookup.defaultBranch);
        this.refLookups.set(`${repo.id}:${kind}`, lookup);
        return lookup;
      }

    private refLookups = new Map<string, RefLookup>();

      /** A connected private repository, or null for a public one (whose refs GitHub serves openly). */
      private privateRepo(repoId: string): CloudRepo | null {
        const repo = this.repos.get(repoId);
        if (!repo) throw new Error("Add the GitHub repository first.");
        return repo.visibility === "private" ? repo : null;
      }

  private readonly answering = new Map<string, { response: string; result: Promise<void> }>();
}

function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    }, { once: true });
  });
}

/** Waits, but only until the browser is back online: true then. */
async function onlineWithin(ms: number, signal: AbortSignal) {
  const wake = new AbortController();
  const stop = () => wake.abort();
  signal.addEventListener("abort", stop, { once: true });
  globalThis.window?.addEventListener("online", stop, { once: true });
  try {
    return await sleep(ms, wake.signal).then(() => false, () => !signal.aborted);
  } finally {
    signal.removeEventListener("abort", stop);
    globalThis.window?.removeEventListener("online", stop);
  }
}

/**
 * Parses `text/event-stream` frames into Phantom events (`data:` JSON per frame), whatever name a frame has. Only a `draft` is no
 * event: it goes to `onDraft`, and nowhere without it.
 */
export async function* readSse(body: ReadableStream<Uint8Array>, onDraft?: (data: unknown) => void): AsyncGenerator<RemoteEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  /** The last piece ended between "\r" and "\n": together they are one line's end, not an empty line, which would part a frame from its name. */
  let cut = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const piece = decoder.decode(value, { stream: true });
      buffer += (cut ? piece.replace(/^\n/, "") : piece).replace(/\r\n?/g, "\n");
      if (piece) cut = piece.endsWith("\r");
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const lines = frame.split("\n");
        const data = lines
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /, ""))
          .join("\n");
        if (lines.some((line) => /^event: ?draft$/.test(line))) {
          // Nothing depends on it, so a broken one is no reason to end the stream.
          let draft: unknown;
          try {
            draft = JSON.parse(data);
          } catch {
            continue;
          }
          onDraft?.(draft);
          continue;
        }
        if (data) yield JSON.parse(data) as RemoteEvent;
      }
    }
  } finally {
    reader.releaseLock();
  }
}
