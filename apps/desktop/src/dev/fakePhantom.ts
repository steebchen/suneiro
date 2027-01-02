/**
 * Deterministic in-memory Phantom for web-transport tests: the subset of the
 * HTTP API the web app uses, as a `fetch` function. Requests are recorded.
 *
 * Chats behave as in steebchen/phantom#38 (1d0195f, docs/API.md and docs/CHAT-STORAGE.md there):
 * server titles and order, rename, the saved diff, reading without the repository. `legacy` is the
 * build before it (100ba1e), which has none of that.
 *
 * `features: { messageQueue: true }` turns on the message queue: `whenBusy` on a message, the routes under
 * `/v1/tasks/{id}/queue`, `task.queue` and the event `queue_changed`, as in steebchen/phantom#131 (ce6e46a: docs/API.md, "Messages
 * while a turn runs", and `queue-service.ts`). Left out: the tries of its passes, the account's storage, and who may send at the end of a turn.
 *
 * `publish: true` is a cloud that offers pull requests: `task.publish`, `uncommitted` in the review, and a code for each cause
 * (`publishing`). Without it the cloud pushes to the branch name it had before. Every workspace command leaves its two events
 * and the request as the cloud accepted it (`service.ts`, `packages/runtime/src/publish.ts`), with a GitHub of its own.
 */
import { createHash } from "node:crypto";

type Event = { schemaVersion: 1; id: string; taskId: string; seq: number; turnId: string | null; ts: string; type: string; payload: Record<string, unknown> };
type Task = Record<string, any> & { id: string; events: Event[] };
export type Recorded = { method: string; path: string; headers: Record<string, string>; body: any };

/** Phantom's limits for images (packages/protocol/src/index.ts, service.ts): bytes in one message, images in one message and in one task. */
const IMAGE_BYTES = 1_048_576;
const IMAGE_BASE64 = 1_398_104;
const MESSAGE_IMAGES = 8;
const TASK_IMAGES = 32;
/** The longest request bodies. */
const CREATE_BODY = 2_030_872;
const MESSAGE_BODY = 604_096;
const ATTACHMENT_BODY = 1_402_200;
const SIGNATURES: Record<string, (raw: string) => boolean> = {
  "image/png": (raw) => raw.startsWith("\x89PNG\r\n\x1a\n"),
  "image/jpeg": (raw) => raw.startsWith("\xff\xd8\xff"),
  "image/gif": (raw) => /^GIF8[79]a/.test(raw),
  "image/webp": (raw) => raw.startsWith("RIFF") && raw.slice(8, 12) === "WEBP",
};
/** An image as Phantom's `attachmentSchema` and `validateAttachment` take it: its size, or the refusal. */
function checkedImage(image: any): { size: number } | { status: number; code: string } {
  const { name, mimeType, data } = image ?? {};
  if (typeof name !== "string" || !name || name.length > 200 || !Object.hasOwn(SIGNATURES, mimeType) || typeof data !== "string" || data.length < 4 || data.length > IMAGE_BASE64) return { status: 400, code: "validation_error" };
  const raw = Buffer.from(data, "base64").toString("latin1");
  if (Buffer.from(raw, "latin1").toString("base64") !== data) return { status: 400, code: "validation_error" };
  if (!raw.length || raw.length > IMAGE_BYTES) return { status: 413, code: "attachment_too_large" };
  return SIGNATURES[mimeType](raw) ? { size: raw.length } : { status: 400, code: "invalid_image" };
}

export const FAKE_KEY = "phantom-test-key";
export const FAKE_REPO = { id: "github_42", url: "https://github.com/octo/hello.git", label: "octo/hello", visibility: "public" };
/**
 * What Phantom writes when a machine doesn't start (start.ts `endStart`, reconcile.ts `notContinued`; steebchen/phantom#173 and #175), word for
 * word. All of a kind have the same code and no other field. `limited`: the provider has no start left for this hour or day.
 */
const FREE = "Nothing was done and nothing was charged.", COUNTS = "Nothing was done, but the turn still counts.";
const START_ENDS = {
  failed: `The machine for this task did not become ready, so the task never started. ${FREE} Your message is still here: start a new task with it.`,
  limited: `No new machine can be started at the moment, so the task never started. ${FREE} Your message is still here: try again later with a new task.`,
  counts: `No new machine can be started at the moment, so the task never started. ${COUNTS} Your message is still here: try again later with a new task.`,
};
const CONTINUE_ENDS = {
  failed: `This task could not be continued, and nothing was started. ${FREE} Send the message again once the task is paused again. If that fails too, its saved changes can still be downloaded.`,
  limited: `No machine can be started at the moment, so this task was not continued. ${FREE} Its files stay: send the message again later.`,
};
export const ENDS = { start: START_ENDS, continue: CONTINUE_ENDS };
export const REVISION = "b".repeat(40);

export const BROKER_ORIGIN = "https://broker.test";
/** The payment provider's hosted pages. */
export const BILLING_ORIGIN = "https://billing.test";
export const plan = (status: "active" | "trialing" | "past_due" | "canceled" | "none", more: Record<string, unknown> = {}) => ({
  planId: status === "none" ? null : "cloud-pro",
  status,
  currentPeriodEnd: status === "none" ? null : status === "canceled" || status === "past_due" ? "2026-12-20T12:00:00.000Z" : "2027-01-20T12:00:00.000Z",
  maxConcurrentTasks: null,
  entitled: status === "active" || status === "trialing",
  plansUrl: "https://suneiro.com/pricing",
  cancelAtPeriodEnd: null,
  ...more,
});
export const PRIVATE_REPO = { id: "github_77", url: "https://github.com/octo/secret", label: "octo/secret", visibility: "private", permissions: ["read", "publish"] };
export const CONTENT_HASH = "c".repeat(64);
/** The fake runner's working tree: one edited file and one new file. */
export const FAKE_DIFF = [
  "diff --git a/src/hello.ts b/src/hello.ts",
  "index 1111111..2222222 100644",
  "--- a/src/hello.ts",
  "+++ b/src/hello.ts",
  "@@ -1,3 +1,4 @@",
  " export function hello(name: string) {",
  '-  return "Hello " + name;',
  "+  // Greets by name, trimmed.",
  "+  return `Hello ${name.trim()}!`;",
  " }",
  "diff --git a/src/hello.test.ts b/src/hello.test.ts",
  "new file mode 100644",
  "index 0000000..3333333",
  "--- /dev/null",
  "+++ b/src/hello.test.ts",
  "@@ -0,0 +1,3 @@",
  '+import { hello } from "./hello";',
  "+",
  '+test("greets", () => expect(hello(" Ada ")).toBe("Hello Ada!"));',
  "",
].join("\n");
/** What the agent changed in an added repository. */
export const ADDED_DIFF = ["diff --git a/lib/greeting.ts b/lib/greeting.ts", "--- a/lib/greeting.ts", "+++ b/lib/greeting.ts", "@@ -1 +1 @@", '-export const greeting = "Hi";', '+export const greeting = "Hello";', ""].join("\n");
const TREE: Record<string, { name: string; type: "file" | "directory" }[]> = {
  "": [{ name: "README.md", type: "file" }, { name: "package.json", type: "file" }, { name: "src", type: "directory" }, { name: "node_modules", type: "directory" }],
  src: [{ name: "hello.ts", type: "file" }, { name: "hello.test.ts", type: "file" }, { name: "index.ts", type: "file" }],
};

/** The connected private repository's branches (one with a long tail, for paging) and open pull requests. */
export const FAKE_BRANCHES = [
  { name: "main", sha: "1".repeat(40) },
  { name: "develop", sha: "2".repeat(40) },
  { name: "feature/login-redesign", sha: "3".repeat(40) },
  { name: "fix/flaky-checkout-test", sha: "4".repeat(40) },
  // A long tail: more than the picker's first three pages (300), so the list is cut short.
  ...Array.from({ length: 320 }, (_, i) => ({ name: `release/1.${i}`, sha: (i % 10).toString().repeat(40) })),
];
export const FAKE_PULLS = [
  { number: 12, title: "Redesign the login screen", headRef: "feature/login-redesign", headSha: "3".repeat(40), baseRef: "main", draft: false, crossRepository: false },
  { number: 15, title: "Fix the flaky checkout test", headRef: "fix/flaky-checkout-test", headSha: "4".repeat(40), baseRef: "develop", draft: true, crossRepository: false },
  // A fork's pull request, with a title that uses a right-to-left override to look like another.
  { number: 21, title: "Bump deps \u202Edetaerc yb\u202C", headRef: "patch-1", headSha: "5".repeat(40), baseRef: "main", draft: false, crossRepository: true },
];

/** A message that waits in the cloud. `edit`: somebody edits it, until then. */
export type FakeQueued = { id: string; text: string; attachments?: { id: string }[]; createdAt: string; version: number; state: "waiting" | "held"; code?: string; limit?: string; now?: boolean; edit?: { id: string; until: number } };
const QUEUED_BYTES = 200_000;
const UUID = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** What an agent could report with everything in it that must not be shown (the key is made up). */
export const LEAKY_ERROR = "Internal error: can't read /home/agent/.config/claude/settings.json, connect ECONNREFUSED 127.0.0.1:8790 (http://localhost:8790/v1/messages), key sk-ant-api03-FAKEfake0123456789abcdef";

const ENDED: Record<string, string> = {
  execution_allocation_expired: "Execution allocation expired",
  runner_lease_expired: "Runner lease expired",
  runner_stopped: "Runner stopped or launch could not be established; no prompt replay",
};
const LIMIT = "execution_allocation_expired";
/** How long a task can run. */
export const TASK_MS = 150 * 60_000;
const TERMINAL = ["completed", "failed", "cancelled", "interrupted"];
const oneLine = (text: string) => text.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
/** chat-list.ts `chatTitle`. */
export function chatTitle(prompt: string, attachments: { name: string }[] = []): string {
  const line = prompt.split(/[\r\n]+/).map(oneLine).find(Boolean) ?? oneLine(attachments[0]?.name ?? "");
  if (!line) return "New chat";
  const chars = Array.from(line);
  if (chars.length <= 80) return line;
  const cut = chars.slice(0, 79).join("");
  const word = cut.lastIndexOf(" ");
  return `${(word > 40 ? cut.slice(0, word) : cut).trimEnd()}…`;
}

/** What the next command of a kind does. `fails`: with an error, before or after it did its work; `code` names the cause, `cleanup` is a finished one whose clean-up isn't confirmed. */
export type FakeStep = { fails?: "before" | "after"; code?: string; message?: string; cleanup?: boolean; /** never says that it finished, until `finishStep` */ silent?: boolean; /** lost with its runner: no result, and no event */ interrupted?: boolean; /** comes back in place of its result */ result?: unknown };
export type FakePull = { repo: string; head: string; base: string; title: string; body: string; number: number; url: string };

export function fakePhantom(options: { timeZone?: string; /** Archived chats are deleted this many days after they were archived; null: the server knows about it, but it is off. Left out: a server from before that. */ archiveDays?: number | null; /** Offers pull requests (A1, A4 to A6 of the task that added them). */ publish?: boolean; legacy?: boolean; /** Reads without the repository, but doesn't delete without it: a build between `legacy` and the fixed steebchen/phantom#38. */ deleteNeedsRepository?: boolean; /** Keeps the task ids of several clouds in one test file apart. */ ids?: number; /** Events per page. */ eventPage?: number; /** The server's clock; a counter by default. */ clock?: () => number; endpoint?: string; agents?: any[]; features?: Record<string, boolean>; nativeOwner?: boolean; scopes?: string[]; plan?: Record<string, unknown>; listFiles?: string[]; launch?: (body: any) => "bad-commit" | "revision-missing" | "uncertain-then-runs" | "runs-then-stops" | "allocation-expired" | "turn-fails" | "turn-fails-silently" | "turn-leaks" | "connection-revoked" | "unnamed" | "keeps-running" | "machine-lost" | "waits" | undefined; /** A reply is accepted and queued, and nothing else happens by itself (`emit`). */ repliesWait?: boolean; /** A reply runs until the test ends its turn (`finish`). */ repliesRun?: boolean; /** What the cloud fills in as the payer of a task's model when the app sends none; `undefined` leaves it out. */ credentialSource?: unknown; refs?: boolean; privateAvailable?: boolean; retentionDays?: number | null; /** More of capabilities `limits`. */ limits?: Record<string, unknown>; /** The machines for tasks, as capabilities have them; left out: a cloud from before that, which refuses `machineSize`. */ machineSizes?: unknown; billing?: boolean; /** What the one branch of a task that may be pushed starts with: `phantom` as on Phantom's `main`, `suneiro` as from steebchen/phantom#138; `suneiro` with `publish`. */ publishes?: "phantom" | "suneiro"; deleteChat?: { status: number; code: string }; session?: { subject: string; email?: string } } = {}) {
  /** What the accounts service answers; change it as a payment, a webhook or an outage would. `refuse` answers the next billing calls. */
  const accounts: { plan?: Record<string, unknown>; billing: boolean; refuse?: { status: number; code: string; details?: Record<string, unknown> } } = { plan: options.plan, billing: options.billing === true };
  /** `refuse` answers the next deletions with an error; `drop` deletes, but the answer is lost. */
  const deletion: { refuse?: { status: number; code: string }; drop?: boolean; hold?: Promise<void> } = { refuse: options.deleteChat };
  /** `full`: every sandbox of the deployment is taken (or its requests for the day are), so nobody gets a new task. `why`: the `details` that Phantom will send with it. `refuse`: one of this account's limits. */
  const capacity: { full: boolean; why?: Record<string, unknown>; refuse?: { status: number; code: string; message: string; details?: Record<string, unknown> } } = { full: false };
  /** `refuse`: too many repositories added or connections changed. `full`: no more public repositories, in the cloud's words. */
  const changes: { refuse?: { retryAfterSeconds?: unknown }; full?: string } = {};
  /** What the cloud says about its machines, `refuse`: those it doesn't give right now, though they are listed. `given`: what a new task gets, whatever was asked for; null: no word about it. */
  /** The user's time zone, which only a service with schedules keeps. */
  const zone: { set?: string } = { set: options.timeZone };
  const machines: { sizes?: any; refuse: string[]; given?: string | null } = { sizes: options.machineSizes, refuse: [] };
  const machineRefusal = (id: unknown) => {
    if (machines.sizes === undefined) return error(400, "validation_error", "Unrecognized key: machineSize");
    return machines.refuse.includes(String(id)) || !machines.sizes?.options?.some?.((o: any) => o?.id === id) ? error(409, "machine_size_unavailable", "internal machine detail") : null;
  };
  /** The commands that end in a pull request, and what GitHub has of them. */
  const publishing: {
    offered: boolean; available: boolean; reason?: string; branch: (taskId: string) => string; /** `uncommitted` in the review */ uncommitted: boolean; /** names the cause of a failed command */ codes: boolean;
    next: Partial<Record<string, FakeStep>>; /** False: after a pause nobody knows whether every file came back (`files_not_compared`), until the task was continued once more. */ compared: boolean; pushed: Map<string, string>; bases: Set<string>; pulls: FakePull[];
  } = { offered: options.publish === true, available: true, branch: (id) => `${options.publishes ?? (options.publish ? "suneiro" : "phantom")}/task-${id}`, uncommitted: options.publish === true, codes: options.publish === true, next: {}, compared: true, pushed: new Map(), bases: new Set(["main", "develop", "release"]), pulls: [] };
  /** `refuse` answers the next requests to connect a repository. */
  /** `answer`: the cloud takes its time with the address. */
  const connecting: { refuse?: { status: number; code: string }; answer?: Promise<unknown> } = {};
  /** What GitHub says about every repository, publicly and to the cloud's own lookup. `down`: the repositories it answers an error for. */
  const github: { defaultBranch: string; down: string[]; asked: string[] } = { defaultBranch: "main", down: [], asked: [] };
  /** A change of the agent's controls is refused at once, or accepted and then rejected by the agent. */
  const controls = { refuse: false, reject: false };
  /** The next answers to a question: `hold` lets them wait on the way, `refuse` refuses one, `lose` accepts one and loses the reply. `runner: false`: the runner doesn't take them yet. */
  const answers: { hold?: Promise<void>; refuse?: { status: number; code: string }; lose?: boolean; runner: boolean } = { runner: true };
  /** `gone`: the saved diffs are listed, but not stored any more. `late`: what is saved after a turn's end comes only with `saveChanges`. */
  const saved = { gone: false, late: false };
  /** The installed codex-acp has no `collaboration_mode`: a Codex task with Plan doesn't start, and a later switch is rejected. */
  const planned = (agent: { family?: string }, change: { plan?: boolean }) => agent?.family === "codex" && change?.plan === true;
  const DAY = 86_400_000;
  const refLookups = new Map<number, number>();
  // Per instance, so a test can move a branch head between the list and the start.
  const branches = FAKE_BRANCHES.map((b) => ({ ...b }));
  const pulls = FAKE_PULLS.map((p) => ({ ...p }));
  const endpoint = options.endpoint ?? "https://phantom.test";
  const requests: Recorded[] = [];
  const tasks = new Map<string, Task>();
  const commands = new Map<string, Record<string, any>>();
  const consents = new Map<string, { status: "pending" | "active" | "revoked"; permissions: string[]; reason?: string; repository?: Record<string, unknown>; repositories?: Record<string, unknown>[] }>();
  const repositories: Record<string, unknown>[] = [FAKE_REPO];
  const scopes = options.scopes ?? ["tasks:read", "tasks:create", "tasks:write", "repositories:write", "artifacts:read", "workspace:write", "git:publish", "tasks:delete"];
  let ids = 0;
  let ticks = 0;
  const legacy = options.legacy === true;
  /**
   * `unavailable`: stored histories can't be read right now (503 chat_archive_unavailable). `days`: the option `archiveDays`. The deletion
   * begins `lateMs` after the date, and takes a chat out of the list; `erased`: the task itself is gone then, too (404).
   */
  const archive: { unavailable: boolean; days: number | null | undefined; lateMs: number; erased: boolean } = { unavailable: false, days: options.archiveDays, lateMs: 3 * 3_600_000, erased: false };
  const artifacts = new Map<string, string>();
  const uuid = () => `${String(options.ids ?? 0).padStart(8, "0")}-0000-4000-8000-${String(++ids).padStart(12, "0")}`;
  const now = () => new Date(options.clock?.() ?? Date.UTC(2026, 11, 1, 10, 0, ++ticks)).toISOString();
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const error = (status: number, code: string, message: string, details?: Record<string, unknown>) => json({ error: { code, message, ...(details ? { details } : {}) } }, status);
  /** As Phantom's plan admission: a new task or message needs an entitled plan, when plans are enforced at all. */
  const planRefusal = () => (accounts.plan && accounts.plan.entitled !== true ? error(402, "plan_required", "Suneiro Cloud needs an active plan", { plansUrl: "https://suneiro.com/pricing", planId: accounts.plan.planId ?? null, status: accounts.plan.status }) : null);
  const agents = options.agents ?? [
    { family: "claude", available: true, models: ["claude-cheap"], images: true },
    { family: "codex", available: true, models: ["gpt-cheap"], images: false },
  ];
  /** A model that no available agent of this family offers gets no task and no message. */
  const modelRefusal = (agent?: { family?: string; model?: string }) => {
    const models = agents.find((a) => a.family === agent?.family && a.available === true)?.models ?? [];
    return agent?.model && !models.includes(agent.model) ? error(400, "unsupported_model", "internal model detail", { models }) : null;
  };
  /** Who pays for a task's model: `ploy_ai` is the included one, `api_key` the user's own key. In every answer about the task. */
  const credentialSource = "credentialSource" in options ? options.credentialSource : "ploy_ai";
  /** protocol `lastActivityAt`: the end of the last turn, or the last event while one runs. */
  const lastActivityAt = (task: Task): string => {
    const last = task.turns.at(-1);
    return !last ? task.createdAt : TERMINAL.includes(last.outcome) ? (last.completedAt ?? last.createdAt) : task.updatedAt;
  };
  const deleteAt = (task: Task) => (task.status === "archived" && typeof archive.days === "number" ? task.archivedAt + archive.days * DAY : null);
  /** The server's own deletion of archived chats. Never before the date, and never one that isn't archived now. */
  const sweep = () => {
    for (const [id, task] of tasks) {
      const at = deleteAt(task);
      if (at === null || Date.parse(now()) < at + archive.lateMs) continue;
      Object.assign(task, { status: "expired", retentionUntil: Date.parse(now()), events: [], purgedAt: now() });
      if (archive.erased) tasks.delete(id);
    }
  };
  // A turn never carries its prompt, and nothing says that the sandbox is gone.
  /** As tests/several-repositories.test.ts there says: exactly these three, and nothing about access. */
  const sourcesOf = (task: Task) => (task.additionalSources ?? []).map(({ repositoryId, revision }: any, i: number) => ({ repositoryId, revision, path: `/workspace/repos/${i + 2}` }));
  /** What one repository of a task has: the task itself for the first one. */
  const checkoutOf = (task: Task, repositoryId?: string): Task => {
    const source = task.additionalSources?.find((s: any) => s.repositoryId === repositoryId);
    return source ? ((task.checkouts ??= {})[source.repositoryId] ??= { id: task.id, source, events: [], tree: { contentHash: CONTENT_HASH, uncommitted: true, commits: 0, diff: ADDED_DIFF, files: [{ path: "lib/greeting.ts", status: "M", additions: 1, deletions: 1 }] } }) : task;
  };
  const publicTask = (task: Task) => {
    const { events: _events, sandboxDeleted: _gone, tree: _tree, checkouts: _checkouts, oldMachine: _old, title, queue: _queue, archivedAt: _archived, ...rest } = task;
    const kept = archive.days !== undefined && task.status === "archived" ? { archive: { archivedAt: new Date(task.archivedAt).toISOString(), deleteAt: archive.days === null ? null : new Date(deleteAt(task)!).toISOString() } } : {};
    const { offered, available, reason } = publishing;
    return { ...rest, ...(task.additionalSources ? { additionalSources: sourcesOf(task) } : {}), ...kept, ...(offered && !task.additionalSources ? { publish: { branch: publishing.branch(task.id), available, ...(reason ? { reason } : {}) } } : {}), turns: task.turns.map(({ prompt: _prompt, stopId: _stop, ...turn }: any) => turn), ...(legacy ? {} : { ...(title ? { title } : {}), lastActivityAt: lastActivityAt(task) }) };
  };
  /** Only the look at one chat and the answers of the queue show what waits, and only when something does. */
  const withQueue = (task: Task) => ({ ...publicTask(task), ...(task.queue?.length ? { queue: task.queue.map(({ edit, ...item }: FakeQueued) => ({ ...item, ...(edit && edit.until > Date.now() ? { editingUntil: edit.until } : {}) })) } : {}) });
  const listed = (id: string) => repositories.some((r) => r.id === id);
  /** service.ts `mayRead`: the signed-in owner keeps reading a chat after its repository was removed. */
  const mayRead = (task: Task) => listed(task.source.repositoryId) || (!legacy && options.nativeOwner !== false);
  const compare = (a: { at: string; id: string }, b: { at: string; id: string }) => (a.at === b.at ? (a.id < b.id ? 1 : a.id > b.id ? -1 : 0) : a.at < b.at ? 1 : -1);
  const startTurn = (task: Task, prompt: string) => {
    const commandId = uuid();
    const at = now();
    task.turns.push({ id: task.turns.length ? `t${task.turns.length + 1}` : "t", commandId, outcome: "running", createdAt: at, prompt });
    return commandId;
  };
  const endTurn = (task: Task, outcome: string) => {
    const turn = task.turns.at(-1);
    if (!turn || TERMINAL.includes(turn.outcome)) return;
    turn.outcome = outcome;
    turn.completedAt = now();
  };
  /**
   * service.ts `saveChanges`: the whole task's diff, stored while the sandbox runs: during a turn, and when it ends. A turn has at most
   * one: a newer one replaces it under a new id. The same changes again only move its time, and none at all take it away; no event says so.
   */
  const saveChanges = (task: Task, diff = FAKE_DIFF, repositoryId?: string) => {
    if (legacy || features().savedChanges !== true || task.sandboxDeleted) return;
    const commandId = task.turns.at(-1).commandId;
    const name = `${commandId}.changes${repositoryId ? `.${repositoryId}` : ""}.diff`;
    const before = task.artifacts.find((a: any) => a.name === name);
    if (before && artifacts.get(before.id) === diff) return void (before.createdAt = now());
    task.artifacts = task.artifacts.filter((a: any) => a !== before);
    if (!diff) return;
    const artifact = { id: uuid(), name, ...(repositoryId ? { repositoryId } : {}), kind: "diff", contentType: "text/x-diff", size: Buffer.byteLength(diff), sha256: createHash("sha256").update(diff).digest("hex"), createdAt: now() };
    artifacts.set(artifact.id, diff);
    task.artifacts.push(artifact);
    push(task, "artifact", { artifact });
  };
  const features = (): Record<string, boolean> => ({ events: true, sse: true, questions: true, permissions: true, steering: true, imageUploads: true, recovery: true, relatedTasks: true, sourceSnapshots: true, publicRepositories: true, privateRepositories: true, repositoryConnections: true, workspaceCommands: true, workspaceReview: true, checkpoints: true, checkpointRestore: true, files: true, gitPublish: true, billing: accounts.billing && options.nativeOwner !== false, ...(legacy ? {} : { rename: true, savedChanges: true }), ...options.features, ...(options.features?.messageQueue ? { messageQueue: queueOn() } : {}) });
  const push = (task: Task, type: string, payload: Record<string, unknown>, turnId: string | null = null) => {
    const seq = task.lastSeq + 1;
    task.events.push({ schemaVersion: 1, id: `${task.id}-e${seq}`, taskId: task.id, seq, turnId, ts: now(), type, payload });
    task.lastSeq = seq;
    task.updatedAt = task.events.at(-1)!.ts;
    if (["turn_completed", "turn_failed", "cancelled", "interrupted"].includes(type) && turnId) endTurn(task, type.replace("turn_", ""));
  };
  /** Simulates the runner finishing a turn. */
  const respond = (task: Task, text: string) => {
    const { id } = task.turns.at(-1);
    push(task, "status", { status: "running" }, id);
    push(task, "acp", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } }, id);
    push(task, "turn_completed", { stopReason: "end_turn" }, id);
    push(task, "status", { status: "idle" });
    task.status = "idle";
    if (!saved.late) saveChanges(task);
    advance(task);
  };

  // ---- The message queue ----
  /** For signed-in accounts only. Set to false later, it is switched off: what waits is held, still shown, and can only be deleted. */
  const queueOn = () => options.features?.messageQueue === true && options.nativeOwner !== false;
  /** `slow`: a stop takes until `stopped`. */
  const stops = { slow: false };
  /** Why the cloud's own try to start a waiting message is refused: a limit that frees with a place, or `dailyTurns`. */
  const places: { refuse?: { code: string; limit?: string } } = {};
  /** How long an editor that says nothing holds its message. */
  const editors = { ms: 120_000 };
  const gone = new Map<string, "sent" | "deleted">();
  const turnRuns = (task: Task) => !!task.turns.length && !TERMINAL.includes(task.turns.at(-1).outcome);
  const editing = (item: FakeQueued) => !!item.edit && item.edit.until > Date.now();
  const queueOf = (task: Task): FakeQueued[] => (task.queue ??= []);
  const queueChanged = (task: Task) => {
    const waiting = queueOf(task).filter((i) => i.state === "waiting").length;
    push(task, "queue_changed", { waiting, held: queueOf(task).length - waiting });
  };
  /** message-queue.ts `holdQueue`: every waiting message is held, also the one that was to go next, and one that is open in an editor. */
  const holdAll = (task: Task, code: string, limit?: string) => {
    const waiting = queueOf(task).filter((i) => i.state === "waiting");
    for (const item of waiting) Object.assign(item, { state: "held", code, limit, now: undefined, edit: undefined });
    if (waiting.length) queueChanged(task);
  };
  /** Starts a turn that runs until `finish`, or answers at once. */
  const begin = (task: Task, text: string, attachments: { id: string }[], queuedId?: string) => {
    if (task.pauseState) {
      for (const field of ["pauseState", "pauseReason", "keptUntil", "availabilityReason"]) delete task[field];
      task.executionExpiresAt = Date.now() + TASK_MS;
    }
    const commandId = startTurn(task, text);
    const turn = task.turns.at(-1).id;
    push(task, "user_message", { text, attachments, ...(queuedId ? { queuedId } : {}) }, turn);
    if (options.repliesWait || options.repliesRun) {
      task.status = options.repliesWait ? "queued" : "running";
      push(task, "status", { status: task.status }, turn);
    }
    if (queuedId) queueChanged(task);
    if (!options.repliesWait && !options.repliesRun) respond(task, `Reply: ${text}`);
    return commandId;
  };
  /** The cloud's own try: the first waiting message becomes a turn, if none runs and nobody edits it. */
  const advance = (task: Task) => {
    if (!queueOn()) return holdAll(task, "queue_unavailable");
    // Only the person goes on.
    if (task.pauseState) return holdAll(task, "task_ended");
    const next = queueOf(task).find((i) => i.state === "waiting");
    if (!next || turnRuns(task) || editing(next)) return;
    if (closed(task)) return holdAll(task, "task_ended");
    if (places.refuse) {
      const { code, limit } = places.refuse;
      if (limit === "dailyTurns") return holdAll(task, code, limit);
      if (next.code === code && next.limit === limit) return;
      Object.assign(next, { code, limit });
      return queueChanged(task);
    }
    task.queue = queueOf(task).filter((i) => i !== next);
    gone.set(next.id, "sent");
    begin(task, next.text, next.attachments ?? [], next.id);
  };
  /** service.ts `stopTurn`: a turn is stopped once, and every stop of it has the `commandId` of the first. */
  const stopTurn = (task: Task): string => {
    const turn = task.turns.at(-1);
    if (turn.stopId) return turn.stopId;
    turn.stopId = uuid();
    if (turnRuns(task)) {
      task.status = "cancelling";
      push(task, "status", { status: "cancelling" }, turn.id);
    }
    return turn.stopId;
  };
  /** The turn that is being stopped has ended. */
  const stopped = (taskId: string) => {
    const task = tasks.get(taskId)!;
    push(task, "cancelled", { stopReason: "cancelled" }, task.turns.at(-1).id);
    task.status = "cancelled";
    advance(task);
  };
  const stopsNow = (task: Task) => void (task.status === "cancelling" && !stops.slow && stopped(task.id));
  /** The running turn ends: well, or not (then what waits is held). */
  const finish = (taskId: string, text = "Done", outcome: "completed" | "failed" = "completed") => {
    const task = tasks.get(taskId)!;
    if (outcome === "completed") return respond(task, text);
    push(task, "turn_failed", { message: "internal" }, task.turns.at(-1).id);
    task.status = "failed";
    holdAll(task, "task_ended");
  };
  /** The cloud's regular pass over a task. */
  const pass = (taskId: string) => advance(tasks.get(taskId)!);
  /** A place is free again. */
  const placeFree = (taskId: string) => {
    places.refuse = undefined;
    advance(tasks.get(taskId)!);
  };
  /** An editor said nothing for two minutes. No event says so: the next one comes when the message goes out. */
  const holdRanOut = (taskId: string) => {
    const task = tasks.get(taskId)!;
    for (const item of queueOf(task)) item.edit = undefined;
    advance(task);
  };
  /** service.ts `followupAvailable`: why the task takes no message, whichever. */
  const closed = (task: Task): Response | null => {
    if (task.pauseState === "pausing") return error(409, "pause_pending", "internal pause detail");
    if (task.pauseState === "files_gone") return error(410, "files_gone", "internal pause detail");
    // A message goes on with its files.
    if (task.pauseState === "paused" && task.status !== "archived") return null;
    if (task.availabilityReason === "execution_allocation_expired") return error(410, task.availabilityReason, "internal allocation detail");
    if (task.sandboxDeleted || task.status === "archived") return error(409, "task_unavailable", "Task unavailable");
    if (task.availabilityReason || ["interrupted", "failed"].includes(task.status)) return error(409, "resume_unavailable", "internal lease detail");
    return null;
  };
  /** message-queue.ts `toFront`: behind the waiting ones that go now already, before all others. */
  const toFront = (task: Task, item: FakeQueued) => {
    const rest = queueOf(task).filter((i) => i !== item);
    const at = rest.map((i) => i.state === "waiting" && !!i.now).lastIndexOf(true) + 1;
    task.queue = [...rest.slice(0, at), item, ...rest.slice(at)];
  };
  /** Only of the number the answer says how many: without it, the texts are too long together. */
  const noRoom = (queue: FakeQueued[]) => {
    const max = Number(options.limits?.maxQueuedMessages ?? 5);
    if (queue.length > max) return error(409, "queue_full", "internal queue detail", { allowed: max });
    return queue.reduce((sum, i) => sum + Buffer.byteLength(i.text), 0) > QUEUED_BYTES ? error(409, "queue_full", "internal queue detail") : null;
  };
  /** A turn that no runner has taken yet can't be stopped. */
  const cantStop = (task: Task) => (turnRuns(task) && ["queued", "provisioning"].includes(task.status) ? error(409, "turn_not_running", "internal queue detail") : null);
  const written = new Map<string, { task: Task; request: string; status: number; said: Record<string, unknown> }>();
  /** Every answer of the queue has the task as it is after the write and what that sent. The same key again is the same write. */
  const queueAnswer = (task: Task, key: string, request: string, said: { queuedId: string; commandId?: string; sent?: true }, status = 200) => {
    advance(task);
    written.set(key, { task, request, status, said });
    operations.set(key, { task, ...said });
    return json({ task: withQueue(task), ...said }, status);
  };
  const queueRepeated = (key: string, request: string) => {
    const first = written.get(key);
    if (!first) return null;
    return first.request === request ? json({ task: withQueue(first.task), ...first.said }, first.status) : error(409, "idempotency_conflict", "Idempotency-Key was used for another request");
  };
  const queueMessage = (task: Task, key: string, request: string, whenBusy: "queue" | "stop", text: string, attached: { id: string }[]) => {
    const item: FakeQueued = { id: uuid(), text, ...(attached.length ? { attachments: attached } : {}), createdAt: now(), version: 1, state: "waiting", ...(whenBusy === "stop" ? { now: true } : {}) };
    const refused = noRoom([...queueOf(task), item]) ?? (whenBusy === "stop" ? cantStop(task) : null);
    if (refused) return refused;
    const commandId = whenBusy === "stop" && turnRuns(task) ? stopTurn(task) : undefined;
    if (whenBusy === "stop") toFront(task, item);
    else queueOf(task).push(item);
    queueChanged(task);
    if (commandId) stopsNow(task);
    return queueAnswer(task, key, request, { queuedId: item.id, ...(commandId ? { commandId } : {}) }, 202);
  };
  const queueRoute = (task: Task, method: string, itemId: string, sub: string | undefined, body: any, key: string, request: string): Response => {
    const item = queueOf(task).find((i) => i.id === itemId);
    if (!UUID.test(itemId)) return error(400, "validation_error", "Invalid request");
    if (method === "DELETE" && !sub) {
      if (!item) return queueAnswer(task, key, request, { queuedId: itemId, ...(gone.get(itemId) === "sent" ? { sent: true as const } : {}) });
      task.queue = queueOf(task).filter((i) => i !== item);
      gone.set(item.id, "deleted");
      queueChanged(task);
      return queueAnswer(task, key, request, { queuedId: itemId });
    }
    const editingRoute = method === "POST" && sub === "editing";
    if ((editingRoute || body?.editId !== undefined) && !UUID.test(body?.editId)) return error(400, "validation_error", "Invalid request");
    if (!item) return gone.get(itemId) === "sent" ? error(409, "queue_item_sent", "internal queue detail") : error(404, "queue_item_not_found", "internal queue detail");
    const busy = editing(item) && item.edit!.id !== body?.editId ? error(409, "queue_item_editing", "internal queue detail") : null;
    const fixed = item.now ? error(409, "queue_item_sending", "internal queue detail") : busy;
    if (editingRoute) {
      if (fixed) return fixed;
      const before = editing(item) ? item.edit!.id : undefined;
      if (body.done === true) item.edit = undefined;
      else if (body.expectedVersion !== item.version) return error(409, "stale_queue_item", "internal queue detail");
      else item.edit = { id: body.editId, until: Date.now() + editors.ms };
      // One that is only extended says nothing.
      if (item.edit?.id !== before) queueChanged(task);
      const until = item.edit?.until;
      advance(task);
      return json({ task: withQueue(task), queuedId: itemId, ...(until ? { editingUntil: until } : {}) });
    }
    if (method === "PATCH" && !sub) {
      if (fixed) return fixed;
      if (body.expectedVersion !== item.version) return error(409, "stale_queue_item", "internal queue detail");
      if (!body.prompt.trim() && !item.attachments?.length) return error(400, "validation_error", "Prompt required");
      const full = noRoom(queueOf(task).map((i) => (i === item ? { ...item, text: body.prompt } : i)));
      if (full) return full;
      Object.assign(item, { text: body.prompt, version: item.version + 1, edit: undefined });
      queueChanged(task);
      return queueAnswer(task, key, request, { queuedId: itemId });
    }
    if (method === "POST" && sub === "send") {
      const stop = body?.whenBusy === "stop";
      const refused = (editing(item) ? error(409, "queue_item_editing", "internal queue detail") : null) ?? closed(task) ?? (stop ? cantStop(task) : null);
      if (refused) return refused;
      const commandId = stop && turnRuns(task) ? stopTurn(task) : undefined;
      Object.assign(item, { state: "waiting", code: undefined, limit: undefined, edit: undefined });
      if (!item.now) {
        if (stop) item.now = true;
        toFront(task, item);
      }
      queueChanged(task);
      if (commandId) stopsNow(task);
      return queueAnswer(task, key, request, { queuedId: itemId, ...(commandId ? { commandId } : {}) }, 202);
    }
    return error(404, "not_found", "Route not found");
  };

  /**
   * The next prompt gets no answer: `answer` is lost after Phantom accepted it, `request` before it arrives (`arrive`
   * lets it through later). `noLookup`: `GET /v1/operations/{key}` is out of order.
   */
  const network: { lose?: "answer" | "request"; arrive?: () => Promise<Response>; noLookup?: boolean; /** which writes `lose`, `hold` and `refuse` are about, as "METHOD /path"; without it a prompt */ on?: RegExp; /** the next one waits on its way */ hold?: Promise<unknown>; /** the next one is refused */ refuse?: { status: number; code: string; details?: Record<string, unknown> }; /** of those only the ones with such a body */ only?: (body: any) => boolean; /** reads that fail: with this status, or without an answer */ reads?: { on: RegExp; status?: number } } = {};
  /** http.ts `/v1/operations/{key}`: the task and command an Idempotency-Key was accepted for. */
  const operations = new Map<string, { task: Task; commandId?: string; queuedId?: string; sent?: true }>();
  /** The first answer per key. A repeated request gets it again, whatever plan and limits say by then; another one under the same key is refused. */
  const answered = new Map<string, { request: string; answer: string }>();
  const repeated = (key: string, request: string) => {
    const first = answered.get(key);
    if (!first) return null;
    return first.request === request ? json(JSON.parse(first.answer), 202) : error(409, "idempotency_conflict", "Idempotency-Key was used for another request");
  };
  const accepted = (key: string, request: string, task: Task, commandId: string) => {
    const answer = { task: publicTask(task), commandId };
    answered.set(key, { request, answer: JSON.stringify(answer) });
    return json(answer, 202);
  };
  const fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    if ((init.method ?? "GET") === "GET" && network.reads?.on.test(String(input))) {
      if (network.reads.status) return error(network.reads.status, "internal", "internal read detail");
      throw new TypeError("Failed to fetch");
    }
    if (network.only && !(typeof init.body === "string" && network.only(JSON.parse(init.body)))) return answer(input, init);
    if (!["POST", "PATCH", "DELETE"].includes(init.method ?? "GET") || !(network.on ?? /^POST .*\/v1\/tasks(\/[^/]+\/messages)?$/).test(`${init.method} ${input}`)) return answer(input, init);
    const { lose, hold, refuse } = network;
    Object.assign(network, { lose: undefined, hold: undefined, refuse: undefined });
    if (hold) await Promise.race([hold, new Promise((_, stop) => init.signal?.addEventListener("abort", () => stop(init.signal!.reason)))]);
    if (refuse) {
      requests.push({ method: init.method!, path: new URL(String(input)).pathname, headers: Object.fromEntries(Object.entries(init.headers as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])), body: typeof init.body === "string" ? JSON.parse(init.body) : undefined });
      return error(refuse.status, refuse.code, "internal refusal detail", refuse.details);
    }
    if (!lose) return answer(input, init);
    if (lose === "answer") await answer(input, init);
    else network.arrive = () => answer(input, init);
    throw new TypeError("Failed to fetch");
  };

  const answer = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init.method ?? "GET").toUpperCase();
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    const path = url.pathname + url.search;
    const asked = `${path} ${String(init.body)}`;
    if (url.origin === "https://api.github.com") {
      github.asked.push(url.pathname);
      return github.down.some((name) => url.pathname === `/repos/${name}`) ? json({ message: "Server Error" }, 500) : /^\/repos\/[^/]+\/[^/]+$/.test(url.pathname) ? json({ private: false, default_branch: github.defaultBranch }) : json({ message: "Not Found" }, 404);
    }
    requests.push({ method, path, headers, body });
    sweep();
    if (!url.href.startsWith(endpoint)) return error(404, "not_found", "unknown host");
    if (url.pathname === "/.well-known/phantom")
      return json({ schemaVersion: 1, authentication: { mode: "bearer", ployAuth: { path: "/_ploy/auth", signup: true }, web: { clientId: "suneiro-web", authorizePath: "/v1/web-auth/authorize", tokenPath: "/v1/web-auth/token", refreshPath: "/v1/web-auth/refresh", signOutPath: "/v1/web-auth/signout" } } });
    if (url.pathname === "/v1/web-auth/refresh") return options.session ? json({ accessToken: FAKE_KEY, expiresAt: Date.now() + 3_600_000, ...options.session }) : error(401, "unauthorized", "No web session");
    if (url.pathname === "/v1/web-auth/signout") return json({});
    if (headers.authorization !== `Bearer ${FAKE_KEY}`) return error(401, "unauthorized", "Unauthorized");
    if (method === "POST" && ["/v1/billing/checkout", "/v1/billing/portal"].includes(url.pathname)) {
      // steebchen/phantom#35: strict bodies, the caller's own sign-in, only a hosted URL back.
      const checkout = url.pathname.endsWith("checkout");
      if (options.nativeOwner === false) return error(403, "native_sign_in_required", "Billing requires a signed-in Suneiro account");
      if (Object.keys(body ?? {}).some((key) => !checkout || key !== "planId")) return error(400, "validation_error", "Invalid request");
      if (accounts.refuse) return error(accounts.refuse.status, accounts.refuse.code, "internal billing detail", accounts.refuse.details);
      if (!accounts.billing) return error(503, "billing_unavailable", "Billing is not available right now");
      const status = accounts.plan?.status ?? "none";
      if (!checkout) return status === "none" ? error(404, "no_billing_account", "This account has no billing record yet") : json({ url: `${BILLING_ORIGIN}/portal` });
      if (!["cloud-starter", "cloud-pro", "cloud-team"].includes(body?.planId)) return error(400, "unknown_plan", "This plan does not exist");
      if (["active", "trialing", "past_due"].includes(String(status))) return error(409, "already_subscribed", "This account already has a subscription");
      return json({ url: `${BILLING_ORIGIN}/checkout?plan=${body.planId}` });
    }
    // Extending and ending an editing is the only write without a key.
    const editingRoute = !legacy && /\/queue\/[^/]+\/editing$/.test(url.pathname);
    if (editingRoute && headers["idempotency-key"]) return error(400, "validation_error", "No Idempotency-Key here");
    if (method !== "GET" && !editingRoute && !headers["idempotency-key"]) return error(400, "idempotency_key_required", "Valid Idempotency-Key required");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (parts[0] !== "v1") return error(404, "not_found", "Not found");
    const [, resource, id, action, sub, subAction] = parts;
    if (resource === "capabilities")
      return json({
        schemaVersion: 1,
        agents,
        repositories,
        repositoryAccess: { publicRegistration: true, privateRepositories: true, connect: options.privateAvailable === false ? { available: false } : { available: true, origin: BROKER_ORIGIN }, refs: options.refs !== false && (options.nativeOwner ?? true) },
        features: features(),
        limits: { maxWorkspaceResultBytes: 1_000_000, ...options.limits, ...("retentionDays" in options ? { retentionDays: options.retentionDays } : {}), ...(archive.days === undefined ? {} : { archiveDeleteAfterDays: archive.days }) },
        auth: { mode: "bearer", tenantId: "tenant-1", keyId: "key-1", capabilities: scopes, nativeOwner: options.nativeOwner ?? true },
        ...(accounts.plan ? { plan: accounts.plan } : {}),
        ...(machines.sizes === undefined ? {} : { machineSizes: machines.sizes }),
        ...(zone.set ? { settings: { timeZone: zone.set } } : {}),
      });
    if (resource === "settings" && !id && method === "PATCH" && options.features?.schedules === true && Object.keys(body ?? {}).join() === "timeZone") {
      zone.set = body.timeZone;
      return json({ settings: { timeZone: zone.set } });
    }
    if (resource === "settings" && !id && method === "PATCH" && machines.sizes !== undefined) {
      if (Object.keys(body ?? {}).join() !== "machineSize") return error(400, "validation_error", "Invalid request");
      const refused = machineRefusal(body.machineSize);
      if (refused) return refused;
      machines.sizes = { ...machines.sizes, selected: body.machineSize };
      return json({ machineSizes: machines.sizes });
    }
    if (resource === "repositories" && id && action === "refs" && method === "GET") {
      // As Phantom does: owner-only, connected private repositories only (else 404), 10 pages, per-account rate limit.
      if (options.nativeOwner === false || options.refs === false) return error(403, "repository_identity_required", "Verified native repository identity required");
      const repo = repositories.find((r) => r.id === id && r.visibility === "private");
      if (!repo) return error(404, "not_found", "Repository not found");
      const minute = Math.floor(Date.now() / 60000);
      const used = (refLookups.get(minute) ?? 0) + 1;
      refLookups.set(minute, used);
      if (used > 30) return error(429, "repository_refs_rate_limited", "Too many repository ref lookups; try again in a minute");
      const kind = url.searchParams.get("kind") ?? "branches";
      const page = Number(url.searchParams.get("page") ?? 1);
      if (!["branches", "pulls"].includes(kind) || !Number.isInteger(page) || page < 1 || page > 10) return error(400, "invalid_request", "kind and page 1..10 required");
      const list = kind === "branches" ? branches : pulls;
      const per = kind === "branches" ? 100 : 50;
      const slice = list.slice((page - 1) * per, page * per);
      const more = page * per < list.length && page < 10;
      return json({ repositoryId: id, kind, page, nextPage: more ? page + 1 : null, defaultBranch: github.defaultBranch, ...(kind === "branches" ? { refs: slice } : { pulls: slice }) });
    }
    if (resource === "repositories" && ["connect", "public"].includes(id) && method === "POST" && changes.refuse)
      return error(429, "account_changes_rate_limited", "Too many account changes; internal detail", changes.refuse);
    if (resource === "repositories" && id === "connect") {
      if (method === "POST" && connecting.answer) await connecting.answer;
      if (method === "POST" && connecting.refuse) return error(connecting.refuse.status, connecting.refuse.code, "internal connection detail");
      if (method === "POST") {
        const consentId = uuid();
        consents.set(consentId, { status: "pending", permissions: body.permissions });
        return json({ consentId, consentUrl: `${BROKER_ORIGIN}/repository-broker/consent/${consentId}?ticket=${"A".repeat(43)}`, expiresAt: Date.now() + 300_000 }, 201);
      }
      const consent = consents.get(action);
      if (!consent) return error(404, "not_found", "Consent not found");
      return json({ status: consent.status, ...(consent.reason ? { reason: consent.reason } : {}), ...(consent.status === "active" ? { selection: { repository: { ...(consent.repository ?? PRIVATE_REPO), permissions: consent.permissions }, ...(consent.repositories ? { repositories: consent.repositories.map((r) => ({ ...r, permissions: consent.permissions })) } : {}) } } : {}) });
    }
    if (resource === "repositories" && id === "public" && method === "POST") {
      if (changes.full) return error(429, "public_repository_limit", changes.full);
      const name = String(body?.url ?? "").replace("https://github.com/", "");
      const repo = { id: `github_${100 + repositories.length}`, url: `https://github.com/${name}`, label: name, visibility: "public" };
      repositories.push(repo);
      return json({ repository: repo }, 201);
    }
    if (resource === "operations" && id && method === "GET") {
      if (network.noLookup) return error(503, "storage_pressure", "Try again");
      const found = operations.get(id);
      return found && mayRead(found.task) ? json({ result: found.queuedId ? { ...found, task: withQueue(found.task) } : { task: publicTask(found.task), commandId: found.commandId } }) : error(404, "not_found", "Operation not found");
    }
    if (resource !== "tasks") return error(404, "not_found", "Not found");
    if (!id) {
      if (method === "GET") {
        const cursor = url.searchParams.get("cursor") ?? "";
        const all = [...tasks.values()].filter((t) => mayRead(t));
        if (legacy) {
          // 100ba1e http.ts: by id, whatever `limit` says, deleted and expired tasks included.
          const rest = all.filter((t) => t.id > cursor).sort((a, b) => a.id.localeCompare(b.id));
          return json({ tasks: rest.slice(0, 100).map(publicTask), ...(rest.length > 100 ? { nextCursor: rest[99].id } : {}) });
        }
        const limit = Number(url.searchParams.get("limit") ?? 100);
        if (!Number.isSafeInteger(limit) || limit < 1) return error(400, "invalid_limit", "limit must be 1 to 100");
        let after: { at: string; id: string } | undefined;
        if (cursor && !/^[0-9a-f-]{36}$/.test(cursor))
          try {
            const [at, id] = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
            after = { at, id };
          } catch {
            return error(400, "invalid_cursor", "Unknown task list cursor");
          }
        const sorted = all
          .filter((t) => !t.purgedAt && t.status !== "expired")
          .map((task) => ({ task, at: lastActivityAt(task), id: task.id }))
          .filter((e) => !after || compare(after, e) < 0)
          .sort(compare);
        const page = sorted.slice(0, Math.min(limit, 100));
        return json({ tasks: page.map((e) => publicTask(e.task)), ...(sorted.length > page.length ? { nextCursor: Buffer.from(JSON.stringify([page.at(-1)!.at, page.at(-1)!.id])).toString("base64url") } : {}) });
      }
      if (method === "POST") {
        if (Buffer.byteLength(String(init.body)) > CREATE_BODY) return error(413, "body_too_large", "Request exceeds byte limit");
        const again = repeated(headers["idempotency-key"], asked);
        if (again) return again;
        const images = (body.attachments ?? []).map(checkedImage);
        const unfit = images.length > MESSAGE_IMAGES ? { status: 400, code: "validation_error" } : images.find((i: any) => i.code);
        if (unfit) return error(unfit.status, unfit.code, "internal");
        if (images.reduce((sum: number, i: any) => sum + i.size, 0) > IMAGE_BYTES) return error(413, "attachment_too_large", "internal");
        const refused = planRefusal();
        if (refused) return refused;
        if (!repositories.some((r) => r.id === body?.source?.repositoryId)) return error(403, "repository_forbidden", "Repository not authorized");
        if (body.additionalSources) {
          if (features().multiRepositoryTasks !== true) return error(409, "multi_repository_unavailable", "internal repository detail");
          const ids = [body.source.repositoryId, ...body.additionalSources.map((s: any) => s.repositoryId)];
          if (!body.additionalSources.length || ids.length > 4 || new Set(ids).size !== ids.length || body.additionalSources.some((s: any) => Object.keys(s).sort().join() !== "repositoryId,revision")) return error(400, "validation_error", "Invalid repositories");
          if (body.parentTaskId || body.sourceSnapshotId) return error(409, "multi_repository_unsupported", "internal repository detail");
          const denied = ids.find((id) => !repositories.some((r) => r.id === id));
          if (denied) return error(403, "repository_forbidden", "internal repository detail", { repositoryId: denied });
        }
        const unknown = modelRefusal(body.agent) ?? ("machineSize" in body ? machineRefusal(body.machineSize) : null);
        if (unknown) return unknown;
        const machineSize = machines.given === undefined ? (body.machineSize ?? machines.sizes?.selected) : machines.given;
        if (capacity.refuse) return json({ error: capacity.refuse }, capacity.refuse.status);
        if (capacity.full) return error(429, "project_budget_exhausted", "Project-wide beta capacity or request budget exhausted", capacity.why);
        const task: Task = { id: uuid(), ...(body.parentTaskId ? { parentTaskId: body.parentTaskId } : {}), source: body.source, ...(body.additionalSources ? { additionalSources: body.additionalSources } : {}), ...(machineSize ? { machineSize } : {}), agent: { ...(credentialSource === undefined ? {} : { credentialSource }), ...body.agent }, status: "queued", lastSeq: 0, createdAt: now(), updatedAt: now(), retentionUntil: 0, title: chatTitle(body.prompt, body.attachments), artifacts: [], turns: [], pendingRequests: [], configOptions: [], runtimeCapabilities: { images: true, steering: false }, events: [] };
        task.retentionUntil = options.retentionDays === null ? Date.UTC(9999, 11, 31) : Date.parse(task.createdAt) + (options.retentionDays ?? 7) * DAY;
        tasks.set(task.id, task);
        if (images.length) task.attachments = images.map(({ size }: any, i: number) => ({ id: `0b6e4a52-3f7c-4f0e-9a52-${String(i).padStart(12, "0")}`, name: body.attachments[i].name, mimeType: body.attachments[i].mimeType, size }));
        const commandId = startTurn(task, body.prompt);
        operations.set(headers["idempotency-key"], { task, commandId });
        push(task, "user_message", { text: body.prompt, attachments: task.attachments ?? [] }, "t");
        // Launch paths of Phantom's reconciler, with the events it actually sends:
        // `interrupt()` while the first turn is open is an `interrupted` event on that turn
        // (no status event); once no turn is open it is `error` `resume_unavailable`.
        // - bad-commit: the runner never came up and no cause is named (Phantom before #16)
        // - revision-missing: the launch names the cause, `source_revision_unavailable`
        // - uncertain-then-runs: `launch_uncertain`, then the task runs
        // - runs-then-stops: the task ran a turn, then its runner stopped
        // - allocation-expired: the execution allocation ended before the agent ran
        // - turn-fails: the agent's turn failed with the message it reported
        // - turn-fails-silently: the agent's turn failed and nothing says why
        // - turn-leaks: the same as turn-fails, and the message names a path, a local address and a key
        // - connection-revoked: the task's provider connection was removed (a `status` with a reason)
        // - unnamed: the task is interrupted and nothing says why
        // - keeps-running: the first turn doesn't end
        // - machine-lost: the connection to its machine is lost while a command runs, before anything was saved
        // - waits: accepted and queued; what happens next comes from the test (`emit`)
        const launch = options.launch?.(body) ?? (planned(body.agent, body.agent) ? "bad-commit" : undefined);
        if (launch === "waits") {
          push(task, "status", { status: "queued" }, "t");
          return accepted(headers["idempotency-key"], asked, task, commandId);
        }
        const interruptTurn = (message: string) => {
          push(task, "interrupted", { message }, "t");
          task.status = "interrupted";
        };
        if (launch) {
          push(task, "status", { status: "provisioning" });
          task.status = "provisioning";
        }
        if (launch === "bad-commit" || launch === "uncertain-then-runs")
          push(task, "error", { code: "launch_uncertain", message: "Launch acknowledgement uncertain; reconciliation will inspect, never blindly resend a prompt" });
        if (launch === "bad-commit") interruptTurn("Runner stopped or launch could not be established; no prompt replay");
        else if (launch === "revision-missing") {
          push(task, "error", { code: "source_revision_unavailable", message: "The task's start commit is not in the repository; nothing was started" });
          interruptTurn("The task's start commit is not in the repository; nothing was started");
        } else if (launch === "allocation-expired") {
          (task as any).availabilityReason = "execution_allocation_expired";
          interruptTurn("Execution allocation expired");
        } else if (launch === "turn-fails") {
          push(task, "status", { status: "running" }, "t");
          push(task, "turn_failed", { message: "Internal error: model gpt-cheap is overloaded, try again later" }, "t");
          task.status = "failed";
        } else if (launch === "turn-fails-silently") {
          push(task, "status", { status: "running" }, "t");
          push(task, "turn_failed", {}, "t");
          task.status = "failed";
        } else if (launch === "turn-leaks") {
          push(task, "status", { status: "running" }, "t");
          push(task, "turn_failed", { message: LEAKY_ERROR }, "t");
          task.status = "failed";
        } else if (launch === "connection-revoked") {
          push(task, "status", { status: "interrupted", reason: "connection_revoked" });
          task.status = "interrupted";
        } else if (launch === "keeps-running") {
          push(task, "status", { status: "running" }, "t");
          task.status = "running";
        } else if (launch === "machine-lost") {
          push(task, "status", { status: "running" }, "t");
          task.status = "running";
          push(task, "acp", { update: { sessionUpdate: "tool_call", toolCallId: "build", title: "pnpm build", kind: "execute", status: "in_progress", rawInput: { command: ["/bin/bash", "-lc", "pnpm build"] } } }, "t");
          missSave(task.id);
          endSandbox(task.id, { reason: "runner_lease_expired" });
        } else if (launch === "unnamed") interruptTurn("internal detail that must not be shown");
        else respond(task, `Done: ${body.prompt}`);
        if (launch === "runs-then-stops") {
          push(task, "error", { code: "resume_unavailable", message: "Runner lease expired" });
          task.status = "interrupted";
        }
        return accepted(headers["idempotency-key"], asked, task, commandId);
      }
    }
    const task = tasks.get(id);
    if (!task || !mayRead(task)) return error(404, "not_found", "Task not found");
    // Writes, and everything that reads the live workspace, still need the repository. Only deleting doesn't: the chat is the owner's.
    const deleting = method === "DELETE" && !action && !legacy && options.deleteNeedsRepository !== true;
    if (((method !== "GET" && !deleting) || ["changes", "files", "file"].includes(action)) && !listed(task.source.repositoryId)) return error(404, "not_found", "Task not found");
    const gone = task.additionalSources?.find((s: any) => !listed(s.repositoryId));
    if (gone && ((method !== "GET" && ["messages", "steer", "questions", "permissions", "config", "attachments", "workspace", "queue"].includes(action)) || ["changes", "files", "file"].includes(action))) return error(403, "task_repository_unavailable", "internal repository detail", { repositoryId: gone.repositoryId });
    if (action === "workspace" && method === "POST" && task.additionalSources) {
      if (!body.repositoryId) return error(400, "repository_required", "internal repository detail");
      if (![task.source, ...task.additionalSources].some((s: any) => s.repositoryId === body.repositoryId)) return error(400, "repository_not_in_task", "internal repository detail");
      if (["source_snapshot", "push", "pr"].includes(body.operation)) return error(409, "multi_repository_unsupported", "internal repository detail");
      if (task.oldMachine && body.repositoryId !== task.source.repositoryId) return error(409, "workspace_repository_unsupported", "internal repository detail");
    }
    const snapshot = () => json({ task: withQueue(task), lastSeq: task.lastSeq, pendingRequests: task.pendingRequests });
    if (!action && method === "GET") return snapshot();
    if (!action && method === "PATCH" && !legacy) {
      if (Object.keys(body ?? {}).some((k) => k !== "title") || typeof body?.title !== "string" || body.title.length > 200 || !oneLine(body.title)) return error(400, "validation_error", "Title required");
      if (task.purgedAt || task.status === "expired") return error(409, "task_unavailable", "Task unavailable");
      task.title = oneLine(body.title);
      return snapshot();
    }
    if (action === "artifacts" && method === "GET") {
      if (!sub) return json({ artifacts: task.artifacts });
      if (!task.artifacts.some((a: any) => a.id === sub)) return error(404, "not_found", "Artifact not found");
      if (saved.gone || task.purgedAt || task.status === "expired") return error(410, "artifact_expired", "Artifact content is no longer available");
      return new Response(artifacts.get(sub), { headers: { "Content-Type": "application/octet-stream" } });
    }
    if (!action && method === "DELETE") {
      // http.ts and service.ts `lifecycle`: an exact confirmation, never during a turn. The task is listed until `erase`.
      await deletion.hold;
      if (deletion.refuse) return error(deletion.refuse.status, deletion.refuse.code, "internal deletion detail");
      if (!scopes.includes("tasks:delete")) return error(403, "forbidden", "Missing capability tasks:delete");
      if (body?.confirm !== id) return error(400, "confirmation_required", "confirm must equal task ID");
      if (["queued", "provisioning", "running", "cancelling", "waiting_for_input"].includes(task.status)) return error(409, "turn_active", "Cancel and acknowledge the active turn first");
      task.status = "expired";
      task.retentionUntil = Date.now();
      push(task, "status", { status: "expired" });
      if (deletion.drop) throw new TypeError("Failed to fetch");
      return snapshot();
    }
    if (action === "events") {
      const after = Number(url.searchParams.get("after") ?? 0);
      if ((task.events[0]?.seq ?? task.lastSeq + 1) > after + 1) return error(409, "resync_required", "Event history expired; fetch current snapshot");
      if (archive.unavailable && !legacy) return error(503, "chat_archive_unavailable", "Stored chat history is temporarily unavailable");
      const page = task.events.filter((e) => e.seq > after).slice(0, options.eventPage ?? 1000);
      if (headers.accept?.includes("text/event-stream")) {
        const text = page.map((e) => `id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("") + ": keepalive\n\n";
        return new Response(new Blob([text]).stream(), { headers: { "Content-Type": "text/event-stream" } });
      }
      const lastSeq = page.at(-1)?.seq ?? after;
      return json({ events: page, lastSeq, hasMore: task.lastSeq > lastSeq });
    }
    if (action === "messages" && method === "POST") {
      if (Buffer.byteLength(String(init.body)) > MESSAGE_BODY) return error(413, "body_too_large", "Request exceeds byte limit");
      const again = repeated(headers["idempotency-key"], asked) ?? queueRepeated(headers["idempotency-key"], asked);
      if (again) return again;
      const images = (body.attachmentIds ?? []).map((id: string) => task.attachments?.find((a: any) => a.id === id));
      if (images.length > MESSAGE_IMAGES || new Set(images).size !== images.length) return error(400, "invalid_attachments", "At most eight unique images are supported");
      if (images.includes(undefined)) return error(403, "attachment_forbidden", "Attachment does not belong to task");
      if (images.reduce((sum: number, a: any) => sum + a.size, 0) > IMAGE_BYTES) return error(413, "attachment_too_large", "Combined prompt images exceed limit");
      const refused = planRefusal();
      if (refused) return refused;
      const unknown = modelRefusal(task.agent);
      if (unknown) return unknown;
      if (capacity.refuse) return json({ error: capacity.refuse }, capacity.refuse.status);
      const { whenBusy } = body;
      if (whenBusy !== undefined && (legacy || !["queue", "stop"].includes(whenBusy))) return error(400, "validation_error", "Unknown field whenBusy");
      if (whenBusy && !queueOn()) return error(409, "queue_unavailable", "Messages wait for a turn only for a signed-in account");
      const over = closed(task);
      if (over) return over;
      const attached = (body.attachmentIds ?? []).map((a: string) => ({ id: a }));
      const key = headers["idempotency-key"];
      if (whenBusy && (turnRuns(task) || queueOf(task).some((i) => i.state === "waiting"))) return queueMessage(task, key, asked, whenBusy, body.prompt, attached);
      if (turnRuns(task)) return error(409, "turn_active", "Task already has an active turn");
      // `pendingControl`: for as long as the command hasn't ended, however long that is.
      if ([...commands.values()].some((c) => c.taskId === task.id && c.status === "dispatched")) return error(409, "workspace_busy", "Await pending workspace/config command");
      const commandId = begin(task, body.prompt, attached);
      operations.set(key, { task, commandId });
      return accepted(key, asked, task, commandId);
    }
    if (action === "attachments" && method === "POST") {
      if (Buffer.byteLength(String(init.body)) > ATTACHMENT_BODY) return error(413, "body_too_large", "Request exceeds byte limit");
      if ((task.attachments?.length ?? 0) >= TASK_IMAGES) return error(429, "attachment_limit", "Task attachment limit reached");
      if (task.pauseState) return error(410, LIMIT, "internal allocation detail");
      const image = checkedImage(body);
      if ("code" in image) return error(image.status, image.code, "internal");
      const attachment = { id: `0b6e4a52-3f7c-4f0e-9a51-${String(++ids).padStart(12, "0")}`, name: body.name, mimeType: body.mimeType, size: image.size };
      task.attachments = [...(task.attachments ?? []), attachment];
      return json({ attachment }, 201);
    }
    if (action === "queue" && sub && !legacy) {
      if (!queueOn() && (method !== "DELETE" || options.nativeOwner === false)) return error(409, "queue_unavailable", "Messages wait for a turn only for a signed-in account");
      const key = headers["idempotency-key"];
      const request = `${method} ${asked}`;
      return (key ? queueRepeated(key, request) : null) ?? queueRoute(task, method, sub, subAction, body, key, request);
    }
    if (action === "cancel" && method === "POST" && (queueOn() || task.queue?.length)) {
      const key = headers["idempotency-key"];
      const again = repeated(key, asked);
      if (again) return again;
      holdAll(task, "task_stopped");
      const commandId = stopTurn(task);
      stopsNow(task);
      operations.set(key, { task, commandId });
      return accepted(key, asked, task, commandId);
    }
    if (action === "cancel" && method === "POST") {
      push(task, "cancelled", { stopReason: "cancelled" }, task.turns.at(-1).id);
      task.status = "cancelled";
      return json({ task: publicTask(task), commandId: uuid() });
    }
    if ((action === "questions" || action === "permissions") && subAction === "answer" && method === "POST") {
      await answers.hold;
      const { refuse, lose } = answers;
      Object.assign(answers, { refuse: undefined, lose: undefined });
      if (refuse) return error(refuse.status, refuse.code, "internal answer detail");
      const pending = task.pendingRequests.find((r: any) => r.id === sub);
      if (!pending) return error(404, "not_found", "Request not pending");
      if (pending.version !== body.expectedVersion) return error(409, "version_conflict", "Request changed");
      task.pendingRequests = task.pendingRequests.filter((r: any) => r.id !== sub);
      // service.ts `answer` says that it is answered; the runner says that it took the answer, about a second later.
      const kind = action === "questions" ? "question" : "permission";
      push(task, "request_answered", { requestId: sub, kind }, task.turns.at(-1).id);
      if (answers.runner) push(task, "resolved", { requestId: sub, kind }, task.turns.at(-1).id);
      if (lose) throw new TypeError("Failed to fetch");
      return json({ task: publicTask(task), commandId: uuid() });
    }
    if ((action === "archive" || action === "restore") && method === "POST") {
      // service.ts `lifecycle`: neither during a turn; before `archiveDays` no restore once the sandbox was given back.
      if (["queued", "provisioning", "running", "cancelling", "waiting_for_input"].includes(task.status)) return error(409, "turn_active", "Cancel and acknowledge the active turn first");
      if (action === "restore" && task.sandboxDeleted && archive.days === undefined) return error(409, "resume_unavailable", "Retained conversation unavailable");
      if (action === "archive" && task.status !== "archived") {
        holdAll(task, "task_ended");
        task.archivedStatus = task.status;
        task.archivedAt = Date.parse(now());
        task.status = "archived";
      } else if (action === "restore" && task.status === "archived") task.status = task.archivedStatus ?? "idle";
      push(task, "status", { status: task.status });
      return json({ task: publicTask(task), commandId: uuid() });
    }
    if (action === "config" && method === "PATCH" && "model" in body) return error(409, "immutable_gateway_model", "A task keeps its model");
    if (action === "config" && method === "PATCH" && controls.refuse) return error(409, "turn_active", "Configure only at safe idle boundary");
    if (action === "config" && method === "PATCH" && (controls.reject || planned(task.agent, body))) {
      push(task, "error", { code: "config_rejected", message: "Unsupported control" });
      push(task, "config", { rejected: true, message: "Unsupported control", configOptions: task.configOptions });
    } else if (action === "config" && method === "PATCH") {
      task.agent = { ...task.agent, ...body };
      push(task, "config", { ...body, configOptions: task.configOptions });
    }
    if (action === "config" && method === "PATCH") return json({ task: publicTask(task), commandId: uuid() });
    if (action === "workspace" && method === "POST") {
      if (task.sandboxDeleted) return error(410, "workspace_unavailable", "Workspace filesystem is no longer available");
      if (task.availabilityReason === "execution_allocation_expired") return error(410, task.availabilityReason, "internal allocation detail");
      if (task.availabilityReason || ["interrupted", "failed"].includes(task.status)) return error(409, "resume_unavailable", "internal lease detail");
      const key = headers["idempotency-key"];
      const again = repeated(key, asked);
      if (again) return again;
      if (task.executionExpiresAt && task.executionExpiresAt - Date.now() < 15_000) return error(409, "execution_allocation_ending", "internal allocation detail");
      const running = [...commands.values()].some((c) => c.taskId === task.id && c.status === "dispatched");
      if (task.status !== "idle" || running) return error(409, "workspace_busy", "Workspace operation requires an idle task with no pending controls");
      // returned-files.ts `assertFilesCompared`
      if (!publishing.compared && ["commit", "push", "pr", "source_snapshot"].includes(body.operation)) return error(409, "files_not_compared", "Suneiro Cloud could not check raw server words");
      const payload = { ...body };
      if (["push", "pr"].includes(body.operation)) {
        const permissions = repositories.find((r) => r.id === task.source.repositoryId)?.permissions as string[] | undefined;
        if (!permissions?.includes("publish")) return error(403, "repository_publish_forbidden", "internal publish detail");
        // normalizePublishPayload: without a branch it is the task's own, and no other one is taken.
        payload.branch ??= publishing.branch(task.id);
        if (payload.branch !== publishing.branch(task.id)) return error(403, "branch_scope_mismatch", "internal publish detail");
        if (body.operation === "pr" && !(body.title?.trim() && body.title.length <= 256 && body.base && body.base !== payload.branch && (body.body ?? "").length <= 65_536 && !(body.body ?? "").includes("\0"))) return error(400, "invalid_publish", "internal publish detail");
      }
      const command: Record<string, any> = { id: uuid(), taskId: task.id, kind: "workspace", status: "dispatched", payload, createdAt: new Date(Date.now()).toISOString() };
      commands.set(command.id, command);
      operations.set(key, { task, commandId: command.id });
      push(task, "workspace_queued", { commandId: command.id, operation: body.operation, ...(task.additionalSources ? { repositoryId: body.repositoryId } : {}) });
      const step = publishing.next[body.operation] ?? {};
      delete publishing.next[body.operation];
      if (step.interrupted) {
        if (step.fails === "after") perform(task, payload);
        command.status = "interrupted";
      } else if (step.silent) command.step = step;
      else finishStep(command.id, step);
      return accepted(key, asked, task, command.id);
    }
    if (action === "commands" && sub && method === "GET") {
      const command = commands.get(sub);
      if (!command || command.taskId !== task.id) return error(404, "not_found", "Command not found");
      const { step: _step, ...shown } = command;
      return json({ command: shown });
    }
    if (action === "files" && method === "GET") {
      const dir = url.searchParams.get("path") ?? "";
      return json({ files: (TREE[dir] ?? []).map((f) => ({ ...f, path: dir ? `${dir}/${f.name}` : f.name })) });
    }
    if (action === "checkpoints" && method === "GET") return json({ checkpoints: task.checkpoints ?? [] });
    return error(404, "not_found", "Route not found");
  };

  /** The task's files: what it is based on, what they are now, and what a commit doesn't have yet. */
  const treeOf = (task: Task) => (task.tree ??= { contentHash: CONTENT_HASH, uncommitted: true, commits: 0, diff: FAKE_DIFF, files: [{ path: "src/hello.ts", status: "M", additions: 2, deletions: 1 }, { path: "src/hello.test.ts", status: "?", additions: 3, deletions: 0 }] });
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  /** The agent, or another device, changes the files. */
  const change = (taskId: string, more: { diff?: string; files?: Record<string, unknown>[]; uncommitted?: boolean } = {}) => {
    const task = tasks.get(taskId)!;
    const tree = treeOf(task);
    Object.assign(tree, { uncommitted: true, diff: `${tree.diff}+another line\n`, ...more });
    tree.contentHash = sha(`${tree.contentHash} ${tree.diff}`);
  };
  /** The command ends as its step says. */
  const finishStep = (commandId: string, step: FakeStep = commands.get(commandId)!.step ?? {}) => {
    const command = commands.get(commandId)!;
    const task = tasks.get(command.taskId)!;
    const operation = command.payload.operation;
    const named = (code: string, more = {}) => ({ error: { code: publishing.codes ? code : "workspace_failed", message: step.message ?? "Workspace operation failed; internal detail", ...(publishing.codes ? more : {}) } });
    const failure = step.result !== undefined ? { result: step.result } : step.fails && named(step.code ?? "workspace_failed");
    const done = step.fails === "before" || step.result !== undefined ? failure! : perform(task, command.payload, named);
    const result: Record<string, any> = "error" in done ? done : (failure ?? { ...done, ...(step.cleanup ? { error: { code: "publish_revocation_pending", message: "internal clean-up detail" } } : {}) });
    Object.assign(command, { status: "completed", result });
    delete command.step;
    push(task, "workspace_result", { commandId, operation, ...(task.additionalSources ? { repositoryId: command.payload.repositoryId } : {}), ...result });
    if (!step.cleanup) return;
    task.status = "interrupted";
    push(task, "status", { status: "interrupted" });
  };
  /** What the runner does and returns for a workspace command. A cause is named only by a cloud that has the codes. */
  const perform = (whole: Task, input: Record<string, any>, named: (code: string, more?: object) => { error: Record<string, unknown> } = () => ({ error: {} })): { result: Record<string, unknown> } | { error: Record<string, unknown> } => {
    const task = checkoutOf(whole, input.repositoryId);
    const tree = treeOf(task);
    if (input.expectedRevision && (input.expectedRevision !== (task.head ?? task.source.revision ?? REVISION) || input.expectedContentHash !== tree.contentHash)) return named("workspace_changed");
    const result = workspace(task, input);
    if (input.operation === "push") publishing.pushed.set(input.branch, String(result.revision));
    if (input.operation !== "pr") return { result };
    const repo = String(repositories.find((r) => r.id === task.source.repositoryId)?.url ?? FAKE_REPO.url).replace(/\.git$/, "");
    if (publishing.pushed.get(input.branch) !== result.revision) return named("workspace_failed");
    if (!publishing.bases.has(input.base)) return named("base_not_found");
    // GitHub refuses a second open pull request for the same branch and target, and takes one for another target.
    const open = publishing.pulls.find((p) => p.repo === repo && p.head === input.branch && p.base === input.base);
    if (open) return named("pull_request_exists", { url: open.url, number: open.number });
    const number = 7 + publishing.pulls.length;
    const pull = { repo, head: input.branch, base: input.base, title: input.title, body: input.body ?? "", number, url: `${repo}/pull/${number}` };
    publishing.pulls.push(pull);
    return { result: { ...result, url: pull.url, number } };
  };
  const workspace = (task: Task, input: Record<string, any>): Record<string, unknown> => {
    const tree = treeOf(task);
    const bound = { operation: input.operation, revision: task.head ?? task.source.revision ?? REVISION, contentHash: tree.contentHash };
    switch (input.operation) {
      case "review":
        return { ...bound, files: tree.files, diff: tree.diff, ...(publishing.uncommitted ? { uncommitted: tree.uncommitted } : {}) };
      case "list":
        return { ...bound, files: options.listFiles ?? ["README.md", "package.json", "src/hello.test.ts", "src/hello.ts", "src/index.ts"] };
      case "commit":
        task.head = tree.commits++ ? sha(`${task.head} ${tree.commits}`).slice(0, 40) : "d".repeat(40);
        Object.assign(tree, { uncommitted: false, contentHash: sha(`${tree.contentHash} ${task.head}`) });
        return { ...bound, revision: task.head, contentHash: tree.contentHash, commit: task.head };
      case "checkpoint":
        (task.checkpoints ??= []).push({ version: 1, sha: "e".repeat(40) });
        return { ...bound, checkpoint: { version: 1, sha: "e".repeat(40) } };
      case "push":
      case "pr":
        return { ...bound, branch: input.branch };
      case "source_snapshot":
        return { ...bound, sourceSnapshot: { version: 1, id: uuid(), tenantId: "tenant-1", repositoryId: task.source.repositoryId, parentTaskId: task.id, revision: bound.revision, sha256: "f".repeat(64), size: 2048, expiresAt: Date.now() + 3_600_000 } };
      default:
        return bound;
    }
  };

  /** The user approves a browser consent on the broker: the private repository becomes authorized. */
  const approve = (consentId: string, repository: Record<string, unknown> = PRIVATE_REPO, connectedUntil?: number) => {
    const consent = consents.get(consentId)!;
    Object.assign(consent, { status: "active", repository });
    const connected = { ...repository, permissions: consent.permissions, ...(connectedUntil ? { connectedUntil } : {}) };
    const at = repositories.findIndex((r) => r.id === repository.id);
    if (at < 0) repositories.push(connected);
    else repositories[at] = connected;
  };
  /** Several at once, as a cloud that can do it says it: all of them, and the first by name in the old place. */
  const approveAll = (consentId: string, chosen: Record<string, unknown>[]) => {
    for (const repository of chosen) approve(consentId, repository);
    Object.assign(consents.get(consentId)!, { repository: chosen[0], ...(chosen.length > 1 ? { repositories: chosen } : {}) });
  };
  /** The link ran out, or the connection was ended. */
  const revoke = (consentId: string, reason?: string) => void Object.assign(consents.get(consentId)!, { status: "revoked", reason });

  /** Retention, as Phantom's retention.ts: the task expires, then (`purge`) its events are deleted. */
  const expire = (taskId: string, purge = true) => {
    const task = tasks.get(taskId)! as Task & { purgedAt?: string };
    if (task.status !== "expired") push(task, "status", { status: "expired", ...(options.retentionDays === null ? {} : { reason: "Retention cleanup pending" }) });
    task.status = "expired";
    if (!purge) return;
    task.events = [];
    delete (task as any).title;
    task.artifacts = [];
    task.purgedAt = now();
    push(task, "status", { status: "expired", purged: true });
  };

  /**
   * sandbox-release.ts: the task's execution time is over, or its runner is gone (`reason`). Its chat and what was
   * saved stay, and an archived one stays archived. `keeps`: a finished task keeps its status and names the reason,
   * where it otherwise becomes `interrupted`; one that had failed or was stopped, or is archived, then says once that
   * its time is over. `last`: a turn that still ran completes just before, and only the task
   * says that it is over. `released: false`: the sandbox isn't deleted yet.
   */
  const endSandbox = (taskId: string, { reason = "execution_allocation_expired", keeps = false, last = false, released = true }: { reason?: string; keeps?: boolean; last?: boolean; released?: boolean } = {}) => {
    const task = tasks.get(taskId)!;
    const turn = task.turns.at(-1);
    const message = ENDED[reason];
    const told = task.availabilityReason === reason;
    holdAll(task, "task_ended");
    if (last) push(task, "turn_completed", { stopReason: "end_turn" }, turn.id);
    if (reason === "execution_allocation_expired" || keeps) task.availabilityReason = reason;
    if (!TERMINAL.includes(turn.outcome)) {
      task.status = "interrupted";
      push(task, "interrupted", { code: reason, message }, turn.id);
    } else if (last) task.status = keeps ? "idle" : "interrupted";
    else if (!["archived", "failed", "cancelled"].includes(task.status)) {
      task.status = keeps ? "idle" : "interrupted";
      if (keeps) push(task, "status", { status: task.status, reason });
      else push(task, "error", { code: "resume_unavailable", message });
    } else if (keeps && !told && reason === "execution_allocation_expired") push(task, "status", { status: task.status, reason });
    if (!released) return;
    task.sandboxDeleted = true;
    push(task, "status", { status: task.status, reason: "sandbox_released" });
  };

  /**
   * The task is at its time limit (docs/API.md "Paused tasks and Continue"): the events are those of `endSandbox`, and its machine is stopping
   * until `pauseDone`. `status`: which one it has beside that. `silent`: nothing says it but the task.
   * `lost`: not the limit, but its machine stopped answering. `why`: the task's `pauseReason`.
   */
  const reachLimit = (taskId: string, { status, silent = false, lost = false, why = lost ? "paused_machine_lost" : "paused_at_limit" }: { status?: "idle" | "cancelled" | "interrupted"; silent?: boolean; lost?: boolean; why?: string } = {}) => {
    const code = lost ? "runner_lease_expired" : LIMIT;
    const task = tasks.get(taskId)!;
    const turn = task.turns.at(-1);
    const runs = turnRuns(task);
    holdAll(task, "task_ended");
    Object.assign(task, { status: status ?? (runs ? "interrupted" : task.status), availabilityReason: code, pauseState: "pausing", pauseReason: why, pendingRequests: [] });
    if (runs) push(task, "interrupted", { code, message: ENDED[code] }, turn.id);
    else if (!silent) push(task, "status", { status: task.status, reason: code });
  };
  /**
   * The task ends before its limit, and its files are kept: its machine is stopping until `pauseDone`. `failed`: its turn did, with the
   * agent's own `message`. `exited`: the agent's program ended, in its turn or after it. `stopped`: the cloud's next look after the person's
   * Stop, of which no event tells.
   */
  const endsEarly = (taskId: string, how: "failed" | "exited" | "stopped", { message = "The model is overloaded" }: { message?: string } = {}) => {
    const task = tasks.get(taskId)!;
    const turn = task.turns.at(-1);
    const runs = turnRuns(task);
    holdAll(task, "task_ended");
    Object.assign(task, { pauseState: "pausing", pauseReason: "task_ended", pendingRequests: [] });
    if (how === "failed") {
      task.status = "failed";
      push(task, "turn_failed", { message }, turn.id);
    } else if (how === "exited" && runs) {
      task.status = "interrupted";
      push(task, "interrupted", { code: "runner_stopped", message: "Runner stopped or launch could not be established; no prompt replay" }, turn.id);
    } else if (how === "exited") {
      task.availabilityReason = "runner_stopped";
      push(task, "status", { status: task.status, reason: "runner_stopped" });
    }
  };
  /** The task has made all its model requests (steebchen/phantom, "Paused tasks"): its turn fails for it, or had ended well before. Its machine is stopping until `pauseDone`. */
  const requestsUsedUp = (taskId: string, total = 100) => {
    const task = tasks.get(taskId)!;
    const reason = "task_requests_used_up";
    if (turnRuns(task)) {
      task.status = "failed";
      push(task, "turn_failed", { code: reason, message: `This task has used its ${total} model requests. Continue gives it ${total} more.` }, task.turns.at(-1).id);
    }
    holdAll(task, "task_ended");
    Object.assign(task, { pauseState: "pausing", pauseReason: reason, pendingRequests: [] });
    push(task, "status", { status: task.status, reason });
  };
  /** Its machine has stopped, and its files are kept, or not (`gone`). */
  const pauseDone = (taskId: string, { gone = false, silent = false }: { gone?: boolean; silent?: boolean } = {}) => {
    const task = tasks.get(taskId)!;
    Object.assign(task, { pauseState: gone ? "files_gone" : "paused", ...(gone ? { sandboxDeleted: true } : { keptUntil: Date.now() + 7 * DAY }) });
    if (silent) return;
    push(task, "status", { status: task.status, reason: gone ? "files_gone" : task.pauseReason, ...(gone ? {} : { keptUntil: task.keptUntil }) });
    // Only files that are deleted end the sandbox.
    if (gone) push(task, "status", { status: task.status, reason: "sandbox_released" });
  };
  /** The cloud took the message, and then the machine didn't start: the task stops again. */
  const continueFails = (taskId: string, why: keyof typeof CONTINUE_ENDS = "failed") => {
    const task = tasks.get(taskId)!;
    Object.assign(task, { status: "interrupted", availabilityReason: LIMIT, pauseState: "pausing", pauseReason: "paused_at_limit" });
    push(task, "interrupted", { code: "continue_failed", message: CONTINUE_ENDS[why] }, task.turns.at(-1).id);
  };

  /** The changes of the running turn could not be saved. `saved`: whether any of this task are, from before; an older cloud doesn't say it. */
  const missSave = (taskId: string, { since = now(), reason }: { since?: string; reason?: string } = {}) => {
    const task = tasks.get(taskId)!;
    push(task, "error", { code: "diff_unavailable", message: "internal save detail", since, ...(reason ? { reason } : {}), ...(legacy ? {} : { saved: task.artifacts.length > 0 }) }, task.turns.at(-1).id);
  };

  /** returned-files.ts: the task was continued, and not every file came back as it was. Its turn goes on. An older cloud says nothing. */
  const filesAfterPause = (taskId: string, payload: Record<string, unknown> = {}) => {
    const task = tasks.get(taskId)!;
    push(task, "error", { code: "files_after_pause", message: "These files are missing after the pause and could not be brought back: src/lost.ts.", compared: true, ...payload }, task.turns.at(-1).id);
  };
  /** start.ts `endStart`: the machine of a new task never became ready. It is deleted, and the task takes nothing more. `payload`: other than Phantom writes it. */
  const startFails = (taskId: string, why: keyof typeof START_ENDS = "failed", payload: Record<string, unknown> = {}) => {
    const task = tasks.get(taskId)!;
    task.status = "interrupted";
    task.turns.at(-1).outcome = "interrupted";
    push(task, "interrupted", { code: "start_failed", message: START_ENDS[why], ...payload }, task.turns.at(-1).id);
    task.sandboxDeleted = true;
    push(task, "status", { status: "interrupted", reason: "sandbox_released" });
  };

  /** What the agent itself writes in an open task. */
  const say = (taskId: string, text: string) => push(tasks.get(taskId)!, "acp", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } }, "t");

  /** One event of the task's last turn, as Phantom writes it: a status and a turn's end are the task's status, too. Only `ready` isn't: until a message runs, the task keeps the status it had. */
  const emit = (taskId: string, type: string, payload: Record<string, any> = {}) => {
    const task = tasks.get(taskId)!;
    push(task, type, payload, task.turns.at(-1).id);
    if (type === "status" && payload.status !== "ready") Object.assign(task, { status: payload.status, step: payload.step });
    else if (type === "interrupted") task.status = "interrupted";
    else if (type === "turn_failed") task.status = "failed";
    if (type === "interrupted" || type === "turn_failed") holdAll(task, "task_ended");
  };

  /** The agent's own controls, as the runner reports them. */
  const configure = (taskId: string, configOptions: Record<string, unknown>[]) => {
    const task = tasks.get(taskId)!;
    task.configOptions = configOptions;
    push(task, "config", { configOptions });
  };

  /** Puts a question (or permission) in front of the user, as the runner would: in the running turn, or in a new one. */
  const ask = (taskId: string, kind: "question" | "permission", requestId: string) => {
    const task = tasks.get(taskId)!;
    const request =
      kind === "question"
        ? { id: requestId, kind, version: 3, message: "Pick one", schema: { type: "object", properties: { choice: { type: "string" } } }, acpRequest: { toolCallId: "tc" } }
        : { id: requestId, kind, version: 2, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }], acpRequest: { toolCall: { toolCallId: "tc", title: "Run tests" } } };
    if (TERMINAL.includes(task.turns.at(-1).outcome)) startTurn(task, "");
    task.pendingRequests.push(request);
    task.status = "waiting_for_input";
    push(task, kind, { request }, task.turns.at(-1).id);
  };

  return { endpoint, machines, publishing, connecting, change, finishStep, commands, approveAll, revoke, changes, controls, answers, github, saved, say, emit, configure, network, capacity, archive, endSandbox, reachLimit, requestsUsedUp, endsEarly, pauseDone, continueFails, saveChanges, missSave, filesAfterPause, startFails, deletion, stops, places, editors, stopped, finish, pass, placeFree, holdRanOut, fetch: fetch as typeof globalThis.fetch, accounts, requests, tasks, ask, expire, repositories, approve, consents, branches, pulls };
}

/** GitHub stand-in: every ref resolves to `REVISION`. */
export const fakeResolver = async (_repo: unknown, branch: string | null, pr: number | null) => ({ revision: REVISION, branch: pr ? `pr-${pr}` : (branch ?? "main"), baseBranch: "main" });
