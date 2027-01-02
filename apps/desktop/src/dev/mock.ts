
import { mockAccounts } from "./accountsMock";
import { mockChrome } from "./chromeMock";
import { mockMcp } from "./mcpMock";
import { mockSupervision } from "./supervision";
import type { CloudConfig, CloudAccount, CloudProviderConnection, SavedChanges } from "../lib/api";
import { isCloudWorkspace } from "../lib/cloud";
import { createPublishMock } from "./publishMock";
import { createQueueMock } from "./queueMock";
import { NEVER_STARTED } from "../lib/taskFailure";
import { createRepositoryConsentMock } from "./repositoryConsentMock";
import { createRecoveryMock } from "./recoveryMock";
import { rootMock } from "./rootMock";
import { cloudRootMock } from "./cloudRootMock";
const recoveryFixture = createRecoveryMock({ enabled: new URLSearchParams(location.search).has("cloud-recovery"), uncertain: new URLSearchParams(location.search).get("cloud-recovery-outcome") === "uncertain", loseAcknowledgement: new URLSearchParams(location.search).get("cloud-recovery-ack") === "lost", unavailable: new URLSearchParams(location.search).get("cloud-recovery-available") === "false", stalePreview: new URLSearchParams(location.search).has("cloud-recovery-stale") }, (workspaceId) => sessions[workspaceId]?.[0]?.id ?? null, (event) => emit(event));


const previewCloudDrafts = new Set<string>();
let lostOffline = false;
const previewCloudModels: Record<string, string[]> = { claude: ["claude-sonnet-4-6", "claude-opus-4-6"], codex: ["gpt-5-codex"], opencode: ["anthropic/claude-sonnet-4-6", "openai/gpt-5-codex"] };

const repositoryPreview = createRepositoryConsentMock({ enabled: new URLSearchParams(location.search).has("cloud-repositories"), publish: new URLSearchParams(location.search).has("cloud-repository-publish"), status: new URLSearchParams(location.search).get("cloud-consent") === "active" ? "active" : new URLSearchParams(location.search).get("cloud-consent") === "revoked" ? "revoked" : "pending", loseAcknowledgement: new URLSearchParams(location.search).get("cloud-consent") === "lost" });


const previewReviews = new Map<string, { revision: string; contentHash: string; files: { path: string; status: string; additions: number; deletions: number }[]; diff: string; uncommitted?: boolean; checkpoints: { version: number; sha: string }[] }>();

let providerConnections: CloudProviderConnection[] = [];

/** `?cloud-queue`: a cloud chat whose messages wait in Suneiro Cloud (`=off`, `=paused`). */
const queuePreview = createQueueMock({ mode: new URLSearchParams(location.search).get("cloud-queue"), paused: new URLSearchParams(location.search).get("cloud-paused"), pause: new URLSearchParams(location.search).get("pause"), emit: (...all) => emit(...all) });
const cloudHistory = new Map<string, any[]>(
  ["wc1", "wc2", "wc3"].map((id) => [
    `s-${id}`,
    [
      { type: "userMessage", sessionId: `s-${id}`, text: "Look into this and tell me what you would change.", images: [] },
      { type: "sessionUpdate", sessionId: `s-${id}`, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I read the code and made the change on the task's branch. All tests pass." } } },
      { type: "turnEnd", sessionId: `s-${id}`, stopReason: "end_turn", error: null },
    ].map((event, i) => ({ ...event, cloudSeq: i + 1 })),
  ]),
);
if (queuePreview.history.length) cloudHistory.set("s-wq", queuePreview.history);


let cloudConfig: CloudConfig = { endpoint: "https://cloud.preview.invalid" };
let browserSignIn: string | null = null;
let cloudAccount: CloudAccount = { configured: true, connected: false, endpoint: cloudConfig.endpoint, subject: null, error: null,
  // `?cloud-moved` previews the note after the move from the staging deployment.
  notice: new URLSearchParams(location.search).has("cloud-moved") ? "Suneiro Cloud has moved, and accounts from the earlier version don't work here. Sign in with your app.suneiro.com account, or create one. Earlier Cloud chats are no longer listed; agents and chats on your Mac are unchanged." : null };
/** Phantom capabilities `plan`: `?cloud-plan=none` previews the paywall, default is an active Cloud Pro plan. */
function mockCloudPlan() {
  const status = new URLSearchParams(location.search).get("cloud-plan") ?? "active";
  return status === "none"
    ? { planId: null, status: "none", currentPeriodEnd: null, maxConcurrentTasks: null, entitled: false, plansUrl: "https://suneiro.com/pricing" }
    : {
        planId: "cloud-pro",
        status,
        currentPeriodEnd: "2027-02-01T00:00:00.000Z",
        maxConcurrentTasks: 2,
        entitled: status === "active" || status === "trialing",
        plansUrl: "https://suneiro.com/pricing",
        usage: {
          turnsToday: 12,
          sandboxMinutesThisPeriod: 340,
          periodStart: "2027-01-01T00:00:00.000Z",
          periodEnd: "2027-02-01T00:00:00.000Z",
          // Production's limits today, as in `lib/plans.ts`; the minutes are only an example of a server's number.
          limits: { maxConcurrentTasks: 2, monthlySandboxMinutes: 3000, dailyTurns: 50, maxTurnSeconds: 9000 },
        },
      };
}


// Dev-only fake backend so the UI can run in a plain browser (`pnpm dev`,
// then open http://localhost:1420). Never bundled into the Tauri build.
/* eslint-disable @typescript-eslint/no-explicit-any */
type Channel = { id: number };
const callbacks = new Map<number, (data: any) => void>();
const channelIndex = new Map<number, number>();
let nextCb = 1;

function send(ch: Channel, message: any) {
  const index = channelIndex.get(ch.id) ?? 0;
  channelIndex.set(ch.id, index + 1);
  callbacks.get(ch.id)?.({ index, message: structuredClone(message) });
}

let events: Channel | null = null;
const emit = (...batch: any[]) => {
  const normalized = batch.map((event) => {
    if (!event.sessionId || event.type === "cloudConnection" || event.type === "cloudTask" || event.type === "cloudMachine" || event.type === "cloudQueue" || event.type === "cloudPause" || event.type === "cloudRecoveryState") return event;
    const session = Object.values(sessions).flat().find((x) => x.id === event.sessionId);
    if (!isCloudWorkspace(workspaces.find((w) => w.id === session?.workspaceId))) return event;
    const history = cloudHistory.get(event.sessionId) ?? [];
    if (session) publishPreview.observe(session.workspaceId, event);
    const seq = history.length + 1;
    const inner = { ...event, cloudSeq: seq };
    history.push(inner); cloudHistory.set(event.sessionId, history);
    return { type: "cloudEvent", sessionId: event.sessionId, seq, event: inner };
  });
  if (events) send(events, [...normalized, ...supervision.observe(batch)]);
};
// `?update` in the URL pretends a new version is available; `?update=launch`
// that it's installing on its own at launch.
const updateParam = new URLSearchParams(location.search).get("update");
let updateStatus: any = updateParam !== null
  ? { version: "0.2.0", phase: updateParam === "launch" ? "downloading" : "available", activity: { agents: 0, workspaces: 0 }, automatic: updateParam === "launch" }
  : { version: null, phase: "none", activity: { agents: 0, workspaces: 0 }, automatic: false };
let updateListener = 0;
const mockUpdateEvent = () => callbacks.get(updateListener)?.({ event: "update", id: 0, payload: updateStatus });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// `?fresh` starts like a first launch: no repositories, workspaces or chats.
const fresh = new URLSearchParams(location.search).has("fresh");
const repos = fresh ? [] : [
  { id: "r1", name: "acme-web", path: "/Users/dev/acme-web", defaultBranch: "main" },
  { id: "r2", name: "acme-api", path: "/Users/dev/acme-api", defaultBranch: "main" },
  { id: "r3", name: "docs", path: "/Users/dev/docs", defaultBranch: "main" },
];
const workspaces: any[] = fresh ? [] : [
  ...queuePreview.workspaces,
  { id: "w1", repoId: "r1", name: "tokyo", branch: "suneiro/tokyo", baseBranch: "main", path: "/Users/dev/suneiro/workspaces/acme-web/tokyo", status: "ready", createdAt: Date.now() - 3 * 3600e3, title: "Add API rate limiting", archivedAt: null, unread: false },
  { id: "w2", repoId: "r1", name: "lisbon", branch: "suneiro/lisbon", baseBranch: "main", path: "/Users/dev/suneiro/workspaces/acme-web/lisbon", status: "ready", createdAt: Date.now() - 26 * 3600e3, title: "", archivedAt: null, unread: false },
];
const archiveDays = new URLSearchParams(location.search).get("archive-days") === "off" ? null : 30;
function deletedAfter(archivedAt: number) {
  return archiveDays === null ? null : archivedAt + archiveDays * 86400e3;
}
/** What the core knows about archived workspaces of this Mac. */
const archiveHere: Record<string, { kept: string | null; bytes: number | null }> = { w9: { kept: null, bytes: 1.24e9 }, w8: { kept: "commits", bytes: 386e6 } };
const archived: any[] = fresh ? [] : [
  { id: "w9", repoId: "r1", name: "oslo", branch: "suneiro/oslo", baseBranch: "main", path: "/tmp/oslo", status: "archived", createdAt: Date.now() - 9 * 86400e3, title: "Migrate to Postgres 17", archivedAt: Date.now() - 2 * 86400e3, deleteAt: Date.now() + 28 * 86400e3 },
  { id: "w8", repoId: "r1", name: "porto", branch: "suneiro/porto", baseBranch: "main", path: "/Users/dev/suneiro/workspaces/acme-web/porto", status: "archived", createdAt: Date.now() - 40 * 86400e3, title: "Try a new date picker", archivedAt: Date.now() - 33 * 86400e3 },
  // Archived Cloud chats with the dates the service gives them; `?archive-days=off`: it deletes none.
  ...([["wc1", "r1", "Try the new checkout copy", 27], ["wc2", "r2", "Investigate slow invoice export", 12], ["wc3", "r1", "Remove the old feature flags", 4]] as const).map(([id, repoId, title, days]) => ({
    id, repoId, name: "Cloud", branch: "", baseBranch: "main", path: `phantom://preview/${id}`, status: "archived", createdAt: Date.now() - (days + 2) * 86400e3, title, archivedAt: Date.now() - days * 86400e3, deleteAt: deletedAfter(Date.now() - days * 86400e3), unread: false,
  })),
];
const conductorWorkspaces: { key: string; repoName: string; repoPath: string; path: string; name: string; branch: string; baseBranch: string | null; title: string; lastActivity: number | null; archivedInConductor: boolean; chats: number; imported: string | null }[] = [
  ["acme-web", "santiago", "fix-checkout-totals", "Fix rounding in checkout totals", 2, 2, false],
  ["acme-web", "kyiv", "kyiv", "kyiv", 0, 30, false],
  ["acme-api", "bern-v1", "webhooks-retry", "Retry failed webhooks with backoff", 1, 5, false],
  ["billing", "nassau", "seat-based-pro-plan", "feat(billing): seat-based Pro plan", 3, 1, false],
  ["billing", "riga-v3", "refund-labels", "fix: label plan refunds", 1, 60, true],
].map(([repo, name, branch, title, chats, days, archived]) => ({
  key: `/Users/dev/conductor/workspaces/${repo}/${name}`,
  repoName: repo as string,
  repoPath: repo === "billing" ? "/Users/dev/projects/billing" : `/Users/dev/${repo}`,
  path: `/Users/dev/conductor/workspaces/${repo}/${name}`,
  name: name as string,
  branch: branch as string,
  baseBranch: "main",
  title: title as string,
  lastActivity: Date.now() - (days as number) * 86400e3,
  archivedInConductor: archived as boolean,
  chats: chats as number,
  imported: null,
}));
const sessions: Record<string, any[]> = fresh ? {} : {
  ...queuePreview.sessions,
  ...Object.fromEntries(["wc1", "wc2", "wc3"].map((id) => [id, [{ id: `s-${id}`, workspaceId: id, agentId: "claude", acpSessionId: null, parentSessionId: null, title: "", createdAt: 1, model: "claude-sonnet-4-6", effort: null }]])),
  w1: [
    { id: "s1", workspaceId: "w1", agentId: "claude", acpSessionId: "a1", parentSessionId: null, title: "Add rate limiting to the API", createdAt: 1 },
    ...(new URLSearchParams(location.search).has("hierarchy") ? [
      { id: "s3", workspaceId: "w1", agentId: "codex", acpSessionId: null, parentSessionId: "s1", title: "Review limiter edge cases", createdAt: 2 },
      { id: "s4", workspaceId: "w1", agentId: "claude", acpSessionId: null, parentSessionId: "s3", title: "Verify burst recovery", createdAt: 3 },
    ] : []),
  ],
  w2: [
    { id: "s2", workspaceId: "w2", agentId: "codex", acpSessionId: "a2", parentSessionId: null, title: "Fix flaky checkout test", createdAt: 1 },
    ...(new URLSearchParams(location.search).has("hierarchy") ? [
      { id: "s5", workspaceId: "w2", agentId: "codex", acpSessionId: null, parentSessionId: "s1", title: "Isolated integration tests", createdAt: 4 },
    ] : []),
  ],
};
const efforts = ["low", "medium", "high", "xhigh", "max"].map((v) => ({ value: v, name: v === "xhigh" ? "Extra high" : v[0].toUpperCase() + v.slice(1) }));
const catalogs: Record<string, any> = {
  claude: { models: [{ value: "opus", name: "Opus 5.5" }, { value: "claude-fable-5-1", name: "Fable 5.1" }, { value: "sonnet", name: "Sonnet 5" }, { value: "haiku", name: "Haiku 4.5" }], efforts, hasFast: true, updatedAt: 0 },
  codex: { models: [{ value: "gpt-6-astra", name: "6 Astra" }, { value: "gpt-6-sol", name: "6 Sol" }, { value: "gpt-6-luna", name: "6 Luna" }], efforts, hasFast: true, updatedAt: 0 },
  opencode: { models: [{ value: "zai/glm-5.3", name: "Z.ai/GLM-5.3" }, { value: "deepseek/deepseek-v4", name: "DeepSeek/DeepSeek V4" }, { value: "openrouter/aion-3.5", name: "OpenRouter/Aion 3.5" }], efforts: [], hasFast: false, updatedAt: 0 },
};
let settings = {
  loadout: [
    { agent: "claude", model: "opus", effort: "high" },
    { agent: "claude", model: "claude-fable-5-1", effort: "high" },
    { agent: "codex", model: "gpt-6-astra", effort: "high" },
    { agent: "codex", model: "gpt-6-sol", effort: "xhigh" },
    { agent: "opencode", model: "zai/glm-5.3", effort: null },
  ],
  opencodeModels: ["zai/glm-5.3", "deepseek/deepseek-v4"],
  planByDefault: false,
  enabledAgents: ["claude", "codex", "opencode"],
  defaultAgent: "claude",
  branchPrefix: "suneiro/",
  workspacesRoot: "/Users/dev/suneiro/workspaces",
  editor: "Visual Studio Code",
  theme: "system",
  renameBranches: true,
  errorReports: true,
  maxTabDepth: 4,
  chatTabLayout: new URLSearchParams(location.search).get("tabs") === "tree" ? "tree" : "horizontal",
};
const config = [
  { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "bypassPermissions", options: [{ value: "default", name: "Manual" }, { value: "plan", name: "Plan" }, { value: "bypassPermissions", name: "Bypass permissions" }] },
  { id: "model", name: "Model", description: "AI model to use", category: "model", type: "select", currentValue: "opus", options: [{ value: "opus", name: "Opus 5.5" }, { value: "sonnet", name: "Sonnet 5" }] },
  { id: "effort", name: "Effort", description: "Available effort levels for this model", category: "thought_level", type: "select", currentValue: "high", options: efforts },
  { id: "fast", name: "Fast mode", description: "Faster responses on supported models", category: "model_config", type: "select", currentValue: "off", options: [{ value: "on", name: "On" }, { value: "off", name: "Off" }] },
];

const commands = {
  sessionUpdate: "available_commands_update",
  availableCommands: [
    { name: "review", description: "Review the current changes", input: null },
    { name: "compact", description: "Summarize the conversation to free up context", input: { hint: "focus" } },
    { name: "init", description: "Create an AGENTS.md for this repository", input: null },
    { name: "pr-comments", description: "Address the pull request's review comments", input: null },
  ],
};

const sessionHistory = (sid: string) => [
  { type: "userMessage", sessionId: sid, text: "Add rate limiting to the public API endpoints", ts: Date.now() - 134_000 },
  { type: "checkpoint", sessionId: sid, commit: "c0ffee1" },
  { type: "sessionUpdate", sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "I'll look at how the API routes are set up first." } } },
  { type: "sessionUpdate", sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read src/server/routes.ts", kind: "read", status: "completed" } },
  { type: "sessionUpdate", sessionId: sid, update: { sessionUpdate: "plan", entries: [{ content: "Add a token bucket limiter", priority: "high", status: "completed" }, { content: "Wire it into public routes", priority: "high", status: "completed" }, { content: "Add tests", priority: "medium", status: "in_progress" }] } },
  { type: "sessionUpdate", sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "t2", title: "Edit src/server/limiter.ts", kind: "edit", status: "completed", content: [{ type: "diff", path: "src/server/limiter.ts", oldText: "export const limits = {};\n", newText: "export const limits = {\n  public: { rate: 60, burst: 20 },\n};\n" }] } },
  { type: "sessionUpdate", sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "Done. Public routes now go through a **token bucket** limiter:\n\n- `60` requests/minute with a burst of `20`\n- returns `429` with a `Retry-After` header\n\n```ts\napp.use('/api/public', rateLimit(limits.public));\n```" } } },
  { type: "sessionUpdate", sessionId: sid, update: { sessionUpdate: "usage_update", used: 184_300, size: 1_000_000 } },
  { type: "turnEnd", sessionId: sid, stopReason: "end_turn", ts: Date.now() },
];

const patch = `diff --git a/src/server/limiter.ts b/src/server/limiter.ts
--- a/src/server/limiter.ts
+++ b/src/server/limiter.ts
@@ -1,3 +1,14 @@
 import type { Request } from "express";
-export const limits = {};
+export const limits = {
+  public: { rate: 60, burst: 20 },
+};
+
+export function rateLimit(opts: { rate: number; burst: number }) {
+  const buckets = new Map<string, number>();
+  return (req: Request, res: any, next: () => void) => {
+    const key = req.ip ?? "anon";
+    buckets.set(key, (buckets.get(key) ?? opts.burst) - 1);
+    next();
+  };
+}
 export default limits;`;

async function streamReply(sessionId: string, text: string, images?: string[]) {
  emit({ type: "userMessage", sessionId, text, ts: Date.now(), images }, { type: "sessionState", sessionId, state: "running", error: null }, { type: "checkpoint", sessionId, commit: `c${Date.now()}` });
  await sleep(300);
  emit({ type: "sessionUpdate", sessionId, update: { sessionUpdate: "tool_call", toolCallId: `x${Date.now()}`, title: "Run pnpm test", kind: "execute", status: "in_progress" } });
  const words = "Sure — I'll handle that. First I'll check the existing tests, then make the change and run the suite again to confirm everything passes.".split(" ");
  for (const w of words) {
    await sleep(40);
    emit({ type: "sessionUpdate", sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "live", content: { type: "text", text: w + " " } } });
  }
  emit({ type: "permissionRequest", sessionId, requestId: "p1", toolCall: { title: "Write src/server/limiter.test.ts" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "always", name: "Always allow", kind: "allow_always" }, { optionId: "reject", name: "Reject", kind: "reject_once" }] });
}

const catalogPrices: Record<string, { input: number; cachedInput: number; output: number }> = { "gpt-6-astra": { input: 10, cachedInput: 1, output: 50 } };
const attachments = new Map<string, string>();
const mergeState: Record<string, any> = {};
const supervision = mockSupervision(sessions, workspaces, usageRows, emit);
const rootPreview = rootMock(emit);
/** `?cloud-root`: signed in, with Root in Suneiro Cloud beside the Mac's own. `=ask`: whether Always allow is on isn't known. */
const cloudRootParam = new URLSearchParams(location.search).get("cloud-root");
const cloudRootPreview = cloudRootMock();
if (cloudRootParam !== null) {
  cloudAccount = { ...cloudAccount, connected: true, subject: "ada@example.com" };
  Object.defineProperty(cloudRootPreview.world, "subject", { get: () => cloudAccount.subject });
  if (cloudRootParam === "ask") cloudRootPreview.world.of(cloudAccount.subject!).alwaysAllow = null;
}

let repoSettings: any = { scripts: { run: "pnpm dev --port $SUNEIRO_PORT" }, copy: [".env"] };
function usageRows() {
  const rows: any[] = [];
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const now = Date.now();
  for (let d = 29; d >= 0; d--) {
    const turns = Math.floor(rand() * 9);
    for (let t = 0; t < turns; t++) {
      const pick = rand();
      const [agent, model, session, ws] = pick < 0.6 ? ["claude", "opus", "s1", "w1"] : pick < 0.9 ? ["codex", "gpt-6-astra", "s2", "w2"] : ["opencode", "zai/glm-5.3", "s1", "w1"];
      const input = Math.floor(rand() * 4000);
      const cached = Math.floor(20000 + rand() * 180000);
      const output = Math.floor(200 + rand() * 6000);
      const p = catalogPrices[model];
      const reported = agent === "codex" ? null : agent === "opencode" ? 0.01 * rand() : (input * 5 + cached * 0.5 + output * 25) / 1e6;
      const cost = reported ?? (p ? (input * p.input + cached * p.cachedInput + output * p.output) / 1e6 : null);
      rows.push({ sessionId: session, workspaceId: ws, repoId: "r1", agent, model, ts: now - d * 86400e3 - t * 600e3, inputTokens: input, cachedTokens: cached, outputTokens: output, costUsd: reported, cost, estimated: reported === null && cost !== null });
    }
  }
  return rows.sort((a, b) => a.ts - b.ts);
}

function mockSessionConfig(sessionId: string) {
  const session = Object.values(sessions).flat().find((x) => x.id === sessionId);
  if (!session || !isCloudWorkspace(workspaces.find((w) => w.id === session.workspaceId))) return config;
  return [{ id: "model", name: "Model", category: "model", type: "select", currentValue: session.model, options: (previewCloudModels[session.agentId] ?? []).map((value) => ({ value, name: value })) }];
}

function previewReview(workspaceId: string) {
  let review = previewReviews.get(workspaceId);
  if (!review) {
    review = { revision: "a".repeat(40), contentHash: "b".repeat(64), files: [{ path: "src/server/limiter.ts", status: "M", additions: 12, deletions: 1 }], diff: patch, checkpoints: [] };
    previewReviews.set(workspaceId, review);
  }
  return review;
}



/** `?cloud-machines`: a cloud with more than one machine to choose from. */
const previewMachines = new URLSearchParams(location.search).has("cloud-machines")
  ? { selected: "small", options: [{ id: "small", cpus: 2, memoryGb: 4, goodFor: "Small changes, docs and light scripts" }, { id: "medium", cpus: 4, memoryGb: 8, goodFor: "Most projects: installs, tests and normal builds" }, { id: "large", cpus: 8, memoryGb: 16, goodFor: "Big builds, large monorepos and several services at once" }] }
  : null;

const publishPreview = createPublishMock({ on: new URLSearchParams(location.search).has("cloud-review"), fails: new URLSearchParams(location.search).get("cloud-pr-fails"), emit: (event) => emit(event), review: previewReview, chatOf: (workspaceId) => sessions[workspaceId][0].id });

const handlers: Record<string, (a: any) => any> = {
  ...supervision.handlers,
  ...recoveryFixture.handlers,
  ...repositoryPreview.handlers,
  ...publishPreview.handlers,
  // Repositories are reachable from the preview cloud, unless `?cloud-repositories` previews the
  // consent flow or `?cloud-repo=unreachable` previews a repository the cloud can't reach.
  cloud_repository_access: (a) =>
    new URLSearchParams(location.search).has("cloud-repositories") || new URLSearchParams(location.search).get("cloud-repo") === "unreachable"
      ? repositoryPreview.handlers.cloud_repository_access(a)
      : { provider: "github", available: true, status: "authorized", reason: null, connectUrl: null, pendingConnection: repositoryPreview.pending() },
  configure_cloud_session: (a) => {
    const session = Object.values(sessions).flat().find((entry) => entry.id === a.sessionId);
    if (!session || !isCloudWorkspace(workspaces.find((workspace) => workspace.id === session.workspaceId)) || !previewCloudDrafts.has(session.id)) throw new Error("Only an unused cloud draft can change agent. Start an explicit isolated related task instead.");
    const agent = handlers.cloud_capabilities({}).agents.find((entry: any) => entry.family === a.agentId && entry.available === true);
    if (!agent || typeof a.model !== "string" || !agent.models.includes(a.model)) throw new Error("The selected cloud agent/model is not advertised.");
    session.agentId = a.agentId; session.model = a.model; session.effort = a.effort ?? null;
    emit({ type: "sessionChanged", session: { ...session } });
    return { ...session };
  },
  cloud_set_machine_size: (a) => {
    if (!previewMachines?.options.some((o) => o.id === a.size)) throw new Error("Suneiro Cloud refused this (machine_size_unavailable, HTTP 409); it was not retried.");
    previewMachines.selected = a.size;
    return { machineSizes: structuredClone(previewMachines) };
  },
  cloud_pick_machine: (a) => emit({ type: "cloudMachine", sessionId: a.sessionId, size: a.size }),
  cloud_bootstrap: () => ({ ...cloudConfig }),
  "plugin:opener|open_url": () => {},
  // `?cloud-review=saved`: the live view fails, so Changes shows what was saved last.
  cloud_workspace_state: (a) => {
    if (new URLSearchParams(location.search).get("cloud-review") === "saved") throw new Error("Suneiro Cloud's workspace command failed.");
    return { operation: "review", ...structuredClone(previewReview(a.workspaceId)) };
  },
  cloud_saved_changes: (a): SavedChanges => {
    const { diff, revision } = previewReview(a.workspaceId);
    return { diff, savedAt: Date.now() - 4 * 60_000, afterLastTurn: true, duringTurn: false, base: revision };
  },
  cloud_checkpoints: (a) => ({ checkpoints: structuredClone(previewReview(a.workspaceId).checkpoints) }),
  cloud_workspace_operation: (a) => {
    const state = previewReview(a.workspaceId);
    const request = a.request;
    if (request.confirm !== true || request.expectedRevision !== state.revision || request.expectedContentHash !== state.contentHash) throw new Error("The reviewed cloud snapshot changed. Refresh and review before trying again.");
    if (request.operation === "push" || request.operation === "pr") throw new Error("A pull request goes through cloud_publish_step.");
    if (request.operation === "checkpoint") { const checkpoint = { version: 1, sha: crypto.randomUUID().replaceAll("-", "") + "a".repeat(8) }; state.checkpoints.push(checkpoint); return { operation: request.operation, checkpoint }; }
    state.contentHash = crypto.randomUUID().replaceAll("-", "").repeat(2);
    if (request.operation === "commit") { state.revision = crypto.randomUUID().replaceAll("-", "") + "a".repeat(8); state.files = []; state.diff = ""; }
    if (request.operation === "revert_file") { state.files = state.files.filter((file) => file.path !== request.path); state.diff = ""; }
    return { operation: request.operation, revision: state.revision, contentHash: state.contentHash };
  },
  cloud_refresh: () => {},
  cloud_connections: () => ({ connections: structuredClone(providerConnections), agents: [] }),
  cloud_connect_provider: (a) => { if (!cloudAccount.connected || !a.apiKey?.trim()) throw new Error("Connect your cloud account and supply a provider API key."); const connection = { id: crypto.randomUUID(), family: a.family, provider: a.provider, version: 1, status: "active" as const, createdAt: Date.now() }; providerConnections = [...providerConnections.filter((c) => c.family !== a.family), connection]; return { connection }; },
  cloud_disconnect_provider: (a) => { providerConnections = providerConnections.filter((c) => c.family !== a.family); },
  cloud_config: () => ({ ...cloudConfig }),
  save_cloud_config: (a) => { cloudConfig = { ...a.config }; cloudAccount = { ...cloudAccount, configured: !!cloudConfig.endpoint, endpoint: cloudConfig.endpoint, connected: false, subject: null }; emit({ type: "cloudAccount", account: cloudAccount }); },
  cloud_account: () => ({ ...cloudAccount }),
  // Signs in by itself after a moment, as if the person had finished in the browser.
  cloud_begin_sign_in: () => { if (!cloudConfig.endpoint) throw new Error("Configure the cloud endpoint."); return { id: (browserSignIn = crypto.randomUUID()), url: cloudConfig.endpoint + "/v1/desktop-auth/authorize" }; },
  cloud_finish_sign_in: async (a) => { await new Promise((done) => setTimeout(done, 3000)); if (browserSignIn !== a.id) throw new Error("Sign-in was cancelled."); repositoryPreview.setNativeOwner(true); cloudAccount = { ...cloudAccount, connected: true, subject: "ada@example.com", notice: null }; emit({ type: "cloudAccount", account: cloudAccount }); return cloudAccount; },
  cloud_cancel_sign_in: () => { browserSignIn = null; },
  cloud_sign_out: () => { repositoryPreview.setNativeOwner(false); cloudAccount = { ...cloudAccount, connected: false, subject: null }; emit({ type: "cloudAccount", account: cloudAccount }); },
  cloud_capabilities: () => { if (!cloudAccount.connected) throw new Error("Connect to Suneiro Cloud first."); return { schemaVersion: 1, agents: [{ family: "claude", available: true, models: previewCloudModels.claude, credentialMode: "preview" }, { family: "codex", available: providerConnections.some((c) => c.family === "codex"), models: previewCloudModels.codex }, { family: "opencode", available: providerConnections.some((c) => c.family === "opencode"), models: previewCloudModels.opencode }], features: { providerConnections: true, subscriptionConnections: false, workspaceCommands: new URLSearchParams(location.search).has("cloud-review"), workspaceReview: new URLSearchParams(location.search).has("cloud-review"), savedChanges: new URLSearchParams(location.search).has("cloud-review"), checkpoints: new URLSearchParams(location.search).has("cloud-review"), checkpointRestore: new URLSearchParams(location.search).has("cloud-review"), relatedTasks: false, root: cloudRootParam !== null, rootModels: cloudRootParam !== null, ...repositoryPreview.capabilities().features, ...publishPreview.features, recovery: new URLSearchParams(location.search).has("cloud-recovery") }, repositories: publishPreview.repositories, repositoryAccess: repositoryPreview.capabilities().repositoryAccess, plan: mockCloudPlan(), ...(previewMachines ? { machineSizes: structuredClone(previewMachines) } : {}), limits: { archiveDeleteAfterDays: archiveDays }, auth: { ...repositoryPreview.capabilities().auth, capabilities: [...repositoryPreview.capabilities().auth.capabilities, ...publishPreview.scopes, ...(new URLSearchParams(location.search).has("cloud-recovery") ? ["tasks:read", "tasks:write"] : [])] } }; },
  create_cloud_workspace: (a) => { if (!cloudAccount.connected) throw new Error("Connect to Suneiro Cloud first."); const ws = handlers.create_workspace(a); const target = workspaces.find((w) => w.id === ws.id)!; target.path = ws.path = "phantom://preview/" + ws.id; target.branch = ws.branch = a.branch ?? (a.pr ? "pr-" + a.pr : ws.branch); mockCreateSession({ workspaceId: ws.id, agentId: "claude", model: "claude-sonnet-4-6", effort: null }); return ws; },
  delegation_tasks: () => [],
  // Web-only (the private task picker reads the cloud's ref lookup); the desktop lists refs with git.
  find_task: () => { throw new Error("find_task is only available in the web app"); },
  private_repository_refs: () => { throw new Error("private_repository_refs is only available in the web app"); },
  delegation_messages: () => [],
  delegate_task: () => { throw new Error("Task launch requires the desktop backend; browser preview cannot run agents."); },
  delegation_send: () => { throw new Error("Task messaging requires the desktop backend."); },
  delegation_cancel: () => { throw new Error("Task cancellation requires the desktop backend."); },
  delegation_finish: () => { throw new Error("Task reports require the desktop backend."); },
  subscribe: (a) => {
    events = a.channel;
    setTimeout(() => emit({ type: "sessionCapabilities", sessionId: "s1", capabilities: { steering: true, images: true, resume: true, load: false } }, { type: "sessionConfig", sessionId: "s1", configOptions: config }, { type: "sessionUpdate", sessionId: "s1", update: commands }, { type: "sessionState", sessionId: "s1", state: "idle", error: null }), 50);
  },
  list_agents: () => [
    { id: "claude", name: "Claude Code", command: "", args: [] },
    { id: "codex", name: "Codex", command: "", args: [] },
    { id: "opencode", name: "OpenCode", command: "", args: [] },
  ],
  ...cloudRootPreview.handlers,
  root_chat: () => ({ session: { ...rootPreview.session }, held: 0 }),
  list_repos: () => repos.map((r) => ({ ...r })),
  remove_repo: (a) => {
    repos.splice(repos.findIndex((r) => r.id === a.repoId), 1);
    for (let i = archived.length; i--; ) if (archived[i].repoId === a.repoId) archived.splice(i, 1);
  },
  reorder_repos: (a) => void repos.sort((x, y) => a.repoIds.indexOf(x.id) - a.repoIds.indexOf(y.id)),
  list_workspaces: () => workspaces.map((w) => ({ ...w })),
  list_all_workspaces: () => [...workspaces, ...archived].map((w) => ({ ...w })),
  archive_workspace: async (a) => {
    await sleep(500);
    const i = workspaces.findIndex((w) => w.id === a.workspaceId);
    if (i < 0) return {};
    // The second one has work that isn't in the main branch.
    const kept = workspaces[i].id === "w2" ? "commits" : null;
    const deleteAt = isCloudWorkspace(workspaces[i]) ? deletedAfter(Date.now()) : kept ? null : Date.now() + 30 * 86400e3;
    archived.unshift({ ...workspaces.splice(i, 1)[0], status: "archived", archivedAt: Date.now(), deleteAt });
    archiveHere[a.workspaceId] = { kept, bytes: 412e6 };
    return { deleteAt, kept };
  },
  kept_in_archive: () => archived.flatMap((w) => (archiveHere[w.id] ? [{ workspaceId: w.id, ...archiveHere[w.id] }] : [])),
  archived_folders: (a) => archived.filter((w) => w.repoId === a.repoId && !isCloudWorkspace(w)).map((w) => w.path),
  restore_workspace: (a) => {
    const i = archived.findIndex((w) => w.id === a.workspaceId);
    // Its folder is still there, so nothing is checked out.
    const ws = { ...archived.splice(i, 1)[0], status: "ready", archivedAt: null, deleteAt: null };
    workspaces.unshift(ws);
    sessions[ws.id] ??= [];
    return { ...ws };
  },
  list_sessions: (a) => structuredClone(sessions[a.workspaceId] ?? []),
  session_events: (a) => { if (a.sessionId === "root") return []; const session = Object.values(sessions).flat().find((x) => x.id === a.sessionId); return structuredClone(isCloudWorkspace([...workspaces, ...archived].find((w) => w.id === session?.workspaceId)) ? cloudHistory.get(a.sessionId) ?? [] : sessionHistory(a.sessionId)); },
  get_settings: () => settings,
  save_settings: (a) => void (settings = a.settings),
  report_error: () => undefined,
  ...mockAccounts(emit),
  ...mockChrome(emit),
  ...mockMcp(),
  detect_agents: async () => {
    await sleep(400);
    return [
      { id: "claude", name: "Claude Code", installed: true, version: "2.1.284", loggedIn: true, account: "dev@example.com · max", installCommand: "curl -fsSL https://claude.ai/install.sh | bash", loginCommand: "claude auth login", logoutCommand: "claude auth logout" },
      { id: "codex", name: "Codex", installed: true, version: "0.140.0", loggedIn: false, account: null, installCommand: "npm install -g @openai/codex", loginCommand: "codex login", logoutCommand: "codex logout" },
      { id: "opencode", name: "OpenCode", installed: false, version: null, loggedIn: false, account: null, installCommand: "curl -fsSL https://opencode.ai/install | bash", loginCommand: "opencode auth login", logoutCommand: "opencode auth logout" },
    ];
  },
  cloud_give_up: () => {
    if (lostOffline) return Promise.reject("Suneiro Cloud can't be reached, so nobody can say whether it has this message. Check your internet connection, then try again.");
    return [];
  },
  answer_question: (a) => {
    if (a.sessionId === "root") return rootPreview.decide(a.requestId, a.response);
    emit(
      { type: "questionResolved", sessionId: a.sessionId, requestId: a.requestId },
      { type: "sessionUpdate", sessionId: a.sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: `ans${Date.now()}`, content: { type: "text", text: "Thanks. I'll use your answers to continue." } } },
      { type: "turnEnd", sessionId: a.sessionId, stopReason: "end_turn", ts: 0 },
      { type: "sessionState", sessionId: a.sessionId, state: "idle", error: null },
    );
  },
  send_prompt: (a) => {
    if (a.sessionId === "root") return rootPreview.send(a.text);
    const recoveryWorkspace = workspaces.find((workspace) => sessions[workspace.id]?.some((session) => session.id === a.sessionId));
    // A Cloud message that got lost, and whose image was changed since ("lost image offline": nobody can ask the cloud).
    if (a.text.startsWith("lost image") && recoveryWorkspace && isCloudWorkspace(recoveryWorkspace)) {
      lostOffline = a.text.includes("offline");
      return Promise.reject({ outcome: "unclear", message: "Preview", operation: a.operation, missing: true, imageLost: true });
    }
    supervision.admit(a.sessionId);
    if (a.goesOn) queuePreview.goesOn(a.sessionId);
    if (recoveryWorkspace && isCloudWorkspace(recoveryWorkspace)) recoveryFixture.acknowledgeSend(recoveryWorkspace.id);
    previewCloudDrafts.delete(a.sessionId);
    // As the core passes on a Cloud task that lost its machine while a command ran, before anything was saved ("lost machine saved": something was).
    if (a.text.startsWith("lost machine") && recoveryWorkspace && isCloudWorkspace(recoveryWorkspace)) {
      const { sessionId } = a;
      emit(
        { type: "userMessage", sessionId, text: a.text, ts: Date.now() },
        { type: "sessionUpdate", sessionId, update: { sessionUpdate: "tool_call", toolCallId: `x${Date.now()}`, title: "pnpm build", kind: "execute", status: "in_progress", rawInput: { command: "pnpm build" } } },
        { type: "changesMissing", sessionId, since: new Date().toISOString(), reason: null, saved: a.text.includes("saved") },
        { type: "turnEnd", sessionId, stopReason: "interrupted", ts: Date.now() },
      );
      return;
    }
    // What a pause did to the files of a Cloud task: news in a turn that goes on ("files gone off": commit and push are off for now).
    if (a.text.startsWith("files gone") && recoveryWorkspace && isCloudWorkspace(recoveryWorkspace)) {
      const { sessionId } = a;
      const off = a.text.includes("off");
      emit(
        { type: "userMessage", sessionId, text: a.text, ts: Date.now() },
        { type: "filesAfterPause", sessionId, compared: !off, message: "These files were missing after the pause and came back as they were saved at 2026-12-28 10:20 UTC, so later changes to them, if there were any, are missing: src/lib/greeting.ts, app/[id]/page.tsx and 3 more. These files are missing after the pause and could not be brought back: .env.production.local." },
        { type: "sessionUpdate", sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: `files${Date.now()}`, content: { type: "text", text: "I looked at the files again and go on with the greeting." } } },
        { type: "turnEnd", sessionId, stopReason: "end_turn", ts: Date.now() },
        { type: "sessionState", sessionId, state: "idle", error: null },
      );
      return;
    }
    // A Cloud task whose machine never became ready ("no start"), or could not be started for a while ("no start limit"), as the core passes it on.
    if (a.text.startsWith("no start") && recoveryWorkspace && isCloudWorkspace(recoveryWorkspace)) {
      const { sessionId } = a;
      const said = a.text.includes("limit")
        ? "No new machine can be started at the moment, so the task never started. Nothing was done and nothing was charged. Your message is still here: try again later with a new task."
        : "The machine for this task did not become ready, so the task never started. Nothing was done and nothing was charged. Your message is still here: start a new task with it.";
      emit(
        { type: "userMessage", sessionId, text: a.text, ts: Date.now() },
        { type: "turnEnd", sessionId, stopReason: "interrupted", ts: Date.now(), failure: { taskId: "3f0f4b0a-1111-4222-8333-444455556666", code: NEVER_STARTED, at: Date.now(), message: said, next: "new-task" } },
        { type: "sessionState", sessionId, state: "error", error: said },
      );
      return;
    }
    if (a.text.startsWith("ask")) {
      const codex = a.text.includes("codex");
      emit({ type: "userMessage", sessionId: a.sessionId, text: a.text, ts: Date.now() }, { type: "sessionState", sessionId: a.sessionId, state: "running", error: null });
      const schema = codex
        ? { type: "object", required: ["preferred_color", "include_tests"], properties: {
            include_tests: { type: "string", title: "Should tests be included?", description: "Tests", _meta: { codex: { isOther: true } }, oneOf: [{ const: "Yes", title: "Yes", description: "Include tests." }, { const: "No", title: "No", description: "Do not include tests." }, { const: "None of the above", title: "None of the above", description: "Provide a different answer in the note field." }] },
            include_tests_note: { type: "string", title: "Additional answer or note", _meta: { codex: { role: "user_note", questionId: "include_tests" } } },
            preferred_color: { type: "string", title: "What is your preferred color?", description: "Color", _meta: { codex: { isOther: true } }, oneOf: [{ const: "Red", title: "Red", description: "Use red." }, { const: "Blue", title: "Blue", description: "Use blue." }] },
            preferred_color_note: { type: "string", title: "Additional answer or note", _meta: { codex: { role: "user_note", questionId: "preferred_color" } } },
          } }
        : { type: "object", properties: {
            question_0: { type: "string", title: "Storage", description: "Where should rate-limit counters live?", oneOf: [{ const: "Redis", title: "Redis", description: "Shared across instances; needs a Redis server.", _meta: { "_claude/askUserQuestionOption": { preview: "const store = new RedisStore(redis);" } } }, { const: "In memory", title: "In memory", description: "Simplest; per-instance limits." }] },
            question_0_custom: { type: "string", title: "Other", description: "Type your own answer, or add a note to the option you chose above (optional)." },
            question_1: { type: "array", title: "Routes", description: "Which routes should be limited?", items: { anyOf: [{ const: "/api/public", title: "/api/public" }, { const: "/api/auth", title: "/api/auth" }, { const: "/api/admin", title: "/api/admin" }] } },
            question_1_custom: { type: "string", title: "Other", description: "Type your own answer to add to your selection above (optional)." },
          } };
      setTimeout(() => {
        emit({ type: "question", sessionId: a.sessionId, requestId: "q" + Date.now(), message: codex ? "Codex needs your input to continue." : "Please answer the following questions.", schema, toolCallId: null, autoResolveMs: codex ? 60000 : null });
        const session = Object.values(sessions).flat().find((x) => x.id === a.sessionId);
        if (a.text.includes("disconnect") && isCloudWorkspace(workspaces.find((w) => w.id === session?.workspaceId))) emit({ type: "cloudConnection", sessionId: a.sessionId, connected: false, error: "Preview connection interrupted. Reconnect to check task status." });
      }, 300);
      return;
    }
    const ws = workspaces.find((w) => sessions[w.id]?.some((x) => x.id === a.sessionId));
    if (ws && !ws.title) {
      const quick = a.text.split(/\s+/).slice(0, 5).join(" ");
      emit({ type: "workspaceTitle", workspaceId: ws.id, title: quick }, { type: "sessionTitle", sessionId: a.sessionId, title: quick });
      setTimeout(() => {
        ws.title = "Summarized title";
        emit({ type: "workspaceTitle", workspaceId: ws.id, title: ws.title }, { type: "sessionTitle", sessionId: a.sessionId, title: ws.title });
        if (settings.renameBranches && ws.branch.endsWith(ws.name)) {
          ws.branch = "suneiro/summarized-title";
          emit({ type: "workspaceBranch", workspaceId: ws.id, branch: ws.branch });
        }
      }, 1500);
    }
    void streamReply(a.sessionId, a.text, a.images);
  },
  create_workspace: (a) => {
    const n = workspaces.length + 1;
    const ws = { id: `w${n}`, repoId: a.repoId, name: `city${n}`, branch: `suneiro/city${n}`, baseBranch: "main", path: `/tmp/city${n}`, status: "creating", createdAt: Date.now(), title: "", archivedAt: null, unread: false };
    workspaces.unshift(ws);
    sessions[ws.id] = [];
    setTimeout(() => {
      ws.status = "ready";
      emit({ type: "workspaceStatus", workspaceId: ws.id, status: "ready" });
    }, 2000);
    return { ...ws };
  },
  list_branches: () => [
    { name: "feature/dark-mode", remote: false, updatedAt: Date.now() - 2 * 3600e3, subject: "Add theme toggle" },
    { name: "fix/checkout-race", remote: true, updatedAt: Date.now() - 3 * 86400e3, subject: "Serialize cart updates" },
    { name: "main", remote: false, updatedAt: Date.now() - 600e3, subject: "Merge #41" },
  ],
  open_prs: async () => {
    await sleep(300);
    return [
      { number: 44, title: "Upgrade to React 19.3", headRefName: "deps/react-19", baseRefName: "main", author: { login: "octocat" }, isCrossRepository: false, isDraft: false, updatedAt: new Date(Date.now() - 5 * 3600e3).toISOString() },
      { number: 43, title: "Docs: rate limits", headRefName: "docs-limits", baseRefName: "main", author: { login: "contrib" }, isCrossRepository: true, isDraft: true, updatedAt: new Date(Date.now() - 86400e3).toISOString() },
    ];
  },
  create_workspace_from: async (a) => {
    await sleep(300);
    const ws = handlers.create_workspace(a);
    const target = workspaces.find((w) => w.id === ws.id)!;
    target.branch = ws.branch = a.branch ?? `pr-${a.pr}`;
    target.title = ws.title = a.pr ? `PR #${a.pr}` : "";
    return ws;
  },
  create_session: (a) => mockCreateSession(a),
  create_child_session: (a) => mockCreateSession(a, a.parentSessionId),
  create_sibling_session: (a) => {
    const sibling = Object.values(sessions).flat().find((x) => x.id === a.siblingSessionId);
    if (!sibling) throw new Error("sibling chat does not exist");
    if (workspaces.find((w) => w.id === sibling.workspaceId)?.repoId !== workspaces.find((w) => w.id === a.workspaceId)?.repoId) throw new Error("sibling chats must belong to the same repository");
    return mockCreateSession(a, sibling.parentSessionId);
  },
  detach_session: (a) => {
    const session = Object.values(sessions).flat().find((x) => x.id === a.sessionId);
    if (!session) throw new Error("chat does not exist");
    session.parentSessionId = null;
    emit({ type: "sessionHierarchyChanged", sessionId: session.id, parentSessionId: null });
    return { ...session };
  },
  delete_session: (a) => {
    const session = Object.values(sessions).flat().find((x) => x.id === a.sessionId);
    if (!session) throw new Error("chat does not exist");
    if (sessions[session.workspaceId].length <= 1) throw new Error("a workspace must keep at least one chat");
    for (const child of Object.values(sessions).flat().filter((x) => x.parentSessionId === a.sessionId)) {
      child.parentSessionId = null;
      emit({ type: "sessionHierarchyChanged", sessionId: child.id, parentSessionId: null });
    }
    sessions[session.workspaceId] = sessions[session.workspaceId].filter((x) => x.id !== a.sessionId);
    emit({ type: "sessionRemoved", sessionId: a.sessionId, workspaceId: session.workspaceId });
  },
  respond_permission: (a) => {
    emit({ type: "permissionResolved", sessionId: a.sessionId, requestId: a.requestId }, { type: "turnEnd", sessionId: a.sessionId, stopReason: "end_turn", ts: Date.now() }, { type: "sessionState", sessionId: a.sessionId, state: "idle", error: null });
  },
  ...queuePreview.handlers,
  cancel_prompt: (a) => queuePreview.cancel(a.sessionId),
  commit_and_push: async () => sleep(800),
  draft_pr: async () => {
    await sleep(1200);
    return ["Add rate limiting to the public API", "Public endpoints now go through a token bucket limiter, so a single client can't exhaust the API.\n\n- `rateLimit()` middleware with per-IP buckets\n- 60 requests/minute, bursts of 20\n- Tests for the limiter"];
  },
  sync_status: (a) => mergeState[a.workspaceId] ?? { ahead: 3, behind: 2, merging: false, conflicts: [] },
  merge_base_branch: async (a) => {
    await sleep(600);
    mergeState[a.workspaceId] = { ahead: 4, behind: 0, merging: true, conflicts: ["src/server/routes.ts"] };
    return ["src/server/routes.ts"];
  },
  abort_merge: (a) => void delete mergeState[a.workspaceId],
  save_attachment: (a) => {
    const path = `/mock/attachments/${Date.now()}.png`;
    attachments.set(path, `data:${a.mimeType};base64,${a.data}`);
    return path;
  },
  import_attachment: (a) => a.path,
  attachment_data_url: (a) => attachments.get(a.path) ?? "data:image/svg+xml;base64," + btoa('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60"><rect width="80" height="60" fill="#8ab"/></svg>'),
  restore_checkpoint: (a) => {
    const undo = `u${Date.now()}`;
    emit({ type: "checkpointRestored", sessionId: a.sessionId, commit: a.commit, undo, ts: Date.now() });
    return undo;
  },
  steer: (a) => {
    emit(
      { type: "userMessage", sessionId: a.sessionId, text: a.text, ts: Date.now() },
      { type: "sessionUpdate", sessionId: a.sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: `st${Date.now()}`, content: { type: "text", text: `On it — also handling: ${a.text}` } } },
    );
    return "injected";
  },
  cached_prs: () => ({
    w1: { number: 42, url: "https://github.com/acme/web/pull/42", state: "OPEN", title: "Add API rate limiting", isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", statusCheckRollup: [{ name: "ci", conclusion: "FAILURE" }, { name: "lint", conclusion: "SUCCESS" }] },
    w2: { number: 38, url: "https://github.com/acme/web/pull/38", state: "MERGED", title: "Fix flaky checkout test", isDraft: false, mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN", statusCheckRollup: [{ name: "ci", conclusion: "SUCCESS" }] },
  }),
  refresh_prs: () => {
    for (const w of workspaces) if (w.id !== "w1" && w.id !== "w2") emit({ type: "workspacePr", workspaceId: w.id, pr: null });
  },
  fetch_image: (a) => a.url,
  pr_details: async () => {
    await sleep(300);
    const img = "https://raw.githubusercontent.com/theopenco/llmgateway/019a437c68afa72f1ba04a6f8c7f9bbdb98a2d9d/agents-light.png";
    const user = { login: "steebchen", avatar_url: "https://avatars.githubusercontent.com/u/6099000?v=4" };
    return {
      repo: "acme/web",
      pull: {
        number: 42, title: "Add API rate limiting", html_url: "https://github.com/acme/web/pull/42", state: "open", draft: false, merged: false,
        additions: 46, deletions: 1, changed_files: 2, user, base: { ref: "main" }, head: { ref: "suneiro/tokyo" },
        body_html: `<h2>Problem</h2><p>Public endpoints have no rate limiting, so a single client can exhaust the API.</p><h2>Approach</h2><ul><li><strong>Limiter</strong>: token bucket per IP in <code>src/server/limiter.ts</code> (60/min, burst 20)</li><li><strong>Routes</strong>: applied to <code>/api/public</code>, returns <code>429</code> with <code>Retry-After</code></li></ul><ul class="contains-task-list"><li class="task-list-item"><input type="checkbox" checked disabled> Unit tests</li><li class="task-list-item"><input type="checkbox" disabled> Load test in staging</li></ul><h2>Screenshots</h2><p><img src="${img}" alt="agents view"></p><details><summary>Benchmark</summary><pre><code>p50 1.2ms  p99 3.4ms</code></pre></details>`,
      },
      comments: [{ id: 1, user: { login: "reviewer-bot", avatar_url: "" }, created_at: new Date(Date.now() - 3600e3).toISOString(), html_url: "https://github.com/acme/web/pull/42#issuecomment-1", body_html: "<p>Bundle size unchanged ✅</p>" }],
      reviews: [{ id: 10, user, state: "CHANGES_REQUESTED", submitted_at: new Date(Date.now() - 1800e3).toISOString(), html_url: "https://github.com/acme/web/pull/42#pullrequestreview-10", body_html: "<p>Looks good overall, one concern about memory growth.</p>" }],
      reviewComments: [{ id: 100, pull_request_review_id: 10, path: "src/server/limiter.ts", line: 7, diff_hunk: "@@ -1,3 +1,14 @@\n+export function rateLimit(opts) {\n+  const buckets = new Map<string, number>();", body_html: "<p>This map never shrinks. Evict idle keys?</p>" }],
      checks: [{ name: "ci", workflowName: "CI", conclusion: "FAILURE", detailsUrl: "https://github.com" }, { name: "lint", workflowName: "CI", conclusion: "SUCCESS", detailsUrl: "https://github.com" }],
    };
  },
  usage: () => usageRows(),
  check_for_updates: () => updateStatus,
  update_status: () => updateStatus,
  install_update: (a) => {
    updateStatus = { ...updateStatus, phase: a.whenIdle ? "waiting" : "installing", activity: { agents: 1, workspaces: 1 } };
    mockUpdateEvent();
    if (!a.whenIdle) setTimeout(() => location.reload(), 1500);
  },
  cancel_update: () => {
    updateStatus = { ...updateStatus, phase: "available", activity: { agents: 0, workspaces: 0 }, automatic: false };
    mockUpdateEvent();
  },
  "plugin:event|listen": (a) => {
    if (a.event === "update") updateListener = a.handler;
    return a.handler;
  },
  "plugin:event|unlisten": () => {},
  connect_session: (a) => {
    const session = Object.values(sessions).flat().find((x) => x.id === a.sessionId);
    if (!isCloudWorkspace(workspaces.find((w) => w.id === session?.workspaceId))) return;
    const pending = new Map<string, any>();
    for (const event of cloudHistory.get(a.sessionId) ?? []) {
      if (event.type === "question") pending.set(event.requestId, event);
      if (event.type === "questionResolved") pending.delete(event.requestId);
    }
    emit({ type: "sessionConfig", sessionId: a.sessionId, configOptions: mockSessionConfig(a.sessionId) }, { type: "cloudConnection", sessionId: a.sessionId, connected: true, error: null }, ...publishPreview.task(session!.workspaceId), { type: "sessionCapabilities", sessionId: a.sessionId, capabilities: { steering: false, images: false, resume: true, load: true } }, { type: "sessionState", sessionId: a.sessionId, state: pending.size ? "running" : "idle", error: null }, ...pending.values(), ...queuePreview.connect(a.sessionId));
  },
  recent_projects: () => [
    { path: "/Users/dev/projects/obsidian", name: "obsidian", lastUsed: Date.now() },
    { path: "/Users/dev/projects/example-project", name: "example-project", lastUsed: Date.now() },
    { path: "/Users/dev/projects/contracts", name: "contracts", lastUsed: Date.now() },
  ],
  conductor_scan: () => ({
    detected: true,
    root: "/Users/dev/conductor",
    dbError: null,
    workspaces: conductorWorkspaces.map((w) => ({ ...w })),
    unavailable: [{ path: "/Users/dev/conductor/workspaces/runner/skopje", reason: "its repository moved or the worktree was pruned; run `git worktree repair` in the repository first" }],
  }),
  conductor_import: async (a) => {
    await sleep(600);
    const imported: any[] = [];
    for (const key of a.keys as string[]) {
      const c = conductorWorkspaces.find((w) => w.key === key);
      if (!c || c.imported) continue;
      let repo = repos.find((r) => r.path === c.repoPath);
      if (!repo) repos.push((repo = { id: `r${Date.now()}${repos.length}`, name: c.repoName, path: c.repoPath, defaultBranch: "main" }));
      const ws = { id: `cw${Date.now()}${imported.length}`, repoId: repo.id, name: c.name, branch: c.branch, baseBranch: "main", path: c.path, status: "ready", createdAt: Date.now(), title: c.title, archivedAt: null, unread: false };
      workspaces.unshift(ws as any);
      sessions[ws.id] = [{ id: `${ws.id}-s`, workspaceId: ws.id, agentId: "claude", acpSessionId: null, parentSessionId: null, title: c.title, createdAt: Date.now(), model: null, effort: null }];
      c.imported = ws.id;
      imported.push({ ...ws });
    }
    return { imported, skipped: [], scriptsFor: [] };
  },
  github_problem: () => null,
  github_repositories: async () => {
    await sleep(300);
    return [
      { name: "octocat/notes", private: true, canPush: true, archived: false, description: "Personal notes" },
      { name: "acme/billing", private: true, canPush: true, archived: false, description: "Invoices and payments" },
      { name: "acme/handbook", private: true, canPush: false, archived: false, description: null },
      { name: "octocat/hello-world", private: false, canPush: true, archived: true, description: "My first repository" },
    ];
  },
  clone_repo: async (a) => {
    await sleep(800);
    return { id: `r${Date.now()}`, name: a.spec.split("/").pop(), path: `/Users/dev/projects/${a.spec.split("/").pop()}`, defaultBranch: "main" };
  },
  list_files: () => ["README.md", "package.json", "src/server/limiter.ts", "src/server/limiter.test.ts", "src/server/routes.ts", "src/app.tsx", "docs/rate-limits.md"],
  model_catalogs: () => catalogs,
  refresh_catalog: async (a) => {
    await sleep(300);
    return catalogs[a.agentId];
  },
  rename_workspace: (a) => {
    const ws = workspaces.find((w) => w.id === a.workspaceId);
    if (ws) ws.title = a.title;
    emit({ type: "workspaceTitle", workspaceId: a.workspaceId, title: a.title });
  },
  set_workspace_unread: (a) => {
    const ws: any = workspaces.find((w) => w.id === a.workspaceId);
    if (ws) ws.unread = a.unread;
  },
  switch_model: (a) => {
    const session = Object.values(sessions).flat().find((x) => x.id === a.sessionId);
    if (!session) throw new Error("no such chat");
    const ref = () => ({ agent: session.agentId, model: session.model ?? "", name: session.model ?? "" });
    const from = ref();
    Object.assign(session, { agentId: a.agentId, model: a.model, effort: a.effort ?? session.effort });
    emit({ type: "modelSwitched", sessionId: session.id, from, to: ref(), ts: Date.now() }, { type: "sessionChanged", session: { ...session } });
  },
  set_config: (a) => {
    const session = Object.values(sessions).flat().find((x) => x.id === a.sessionId);
    if (session && isCloudWorkspace(workspaces.find((w) => w.id === session.workspaceId))) {
      if (a.configId === "model") session.model = a.value;
      emit({ type: "sessionConfig", sessionId: a.sessionId, configOptions: mockSessionConfig(a.sessionId) });
      return;
    }
    const o: any = config.find((c) => c.id === a.configId);
    if (o) o.currentValue = a.value;
    emit({ type: "sessionConfig", sessionId: a.sessionId, configOptions: config.map((c) => ({ ...c })) });
  },
  set_plan_mode: (a) => emit({ type: "sessionMode", sessionId: a.sessionId, plan: a.plan }),
  changed_files: () => [
    { path: "src/server/limiter.ts", status: "M", additions: 12, deletions: 1 },
    { path: "src/server/limiter.test.ts", status: "A", additions: 34, deletions: 0 },
  ],
  file_diff: () => patch,
  pr_status: () => null,
  repo_config: () => ({ scripts: { run: "pnpm dev" }, copy: [] }),
  repo_settings: () => ({ config: repoSettings, file: { name: "conductor.json", config: { scripts: { setup: "pnpm install" }, copy: [] } } }),
  save_repo_settings: (a) => void (repoSettings = a.config),
  terminal_open: (a) => {
    const out = a.command
      ? `$ ${a.command}\r\n\r\n  \x1b[32mVITE\x1b[0m v8.3.1  ready in 212 ms\r\n\r\n  ➜  Local:   \x1b[36mhttp://localhost:\x1b[1m50120\x1b[22m/\x1b[0m\r\n`
      : "\x1b[32m➜\x1b[0m tokyo git:(suneiro/tokyo) ";
    setTimeout(() => send(a.onData, new TextEncoder().encode(out).buffer), 50);
  },
  setup_terminal_open: (a) => {
    setTimeout(() => send(a.onData, new TextEncoder().encode("Opening browser to sign in…\r\n").buffer), 100);
    if (a.command.includes("auth login")) setTimeout(() => send(a.onExit, true), 2500);
  },
  terminal_write: () => {},
  terminal_resize: () => {},
  terminal_kill: () => {},
  "plugin:window|set_badge_count": () => {},
};

(window as any).__TAURI_INTERNALS__ = {
  transformCallback(cb: (d: any) => void) {
    const id = nextCb++;
    callbacks.set(id, cb);
    return id;
  },
  unregisterCallback(id: number) {
    callbacks.delete(id);
  },
  async invoke(cmd: string, args: any) {
    const h = handlers[cmd];
    if (!h) {
      console.warn("[mock] unhandled", cmd, args);
      return null;
    }
    return h(args ?? {});
  },
  metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
};
(window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
export {};
function mockCreateSession(a: any, parentSessionId: string | null = null) {
  const ws = workspaces.find((w) => w.id === a.workspaceId);
  if (!ws) throw new Error("workspace does not exist");
  if (isCloudWorkspace(ws) && sessions[ws.id]?.length) throw new Error("Cloud tasks have one primary chat.");
  let next = parentSessionId;
  let depth = 0;
  const seen = new Set<string>();
  while (next) {
    if (seen.has(next)) throw new Error("tab hierarchy cannot contain a cycle");
    seen.add(next);
    const parent = Object.values(sessions).flat().find((x) => x.id === next);
    if (!parent) throw new Error("parent chat does not exist");
    if (workspaces.find((w) => w.id === parent.workspaceId)?.repoId !== ws.repoId) throw new Error("parent and child chats must belong to the same repository");
    if (++depth > settings.maxTabDepth) throw new Error(`maximum tab depth (${settings.maxTabDepth}) exceeded`);
    next = parent.parentSessionId;
  }
  const x = { id: crypto.randomUUID(), workspaceId: a.workspaceId, agentId: a.agentId, acpSessionId: null, title: "", createdAt: Date.now(), parentSessionId, model: a.model ?? null, effort: a.effort ?? null };
  sessions[a.workspaceId] = [...(sessions[a.workspaceId] ?? []), x];
  if (isCloudWorkspace(ws)) previewCloudDrafts.add(x.id);
  emit({ type: "sessionAdded", session: x });
  setTimeout(() => emit({ type: "sessionCapabilities", sessionId: x.id, capabilities: { steering: false, images: false, resume: true, load: false } }, { type: "sessionConfig", sessionId: x.id, configOptions: mockSessionConfig(x.id) }, { type: "sessionUpdate", sessionId: x.id, update: commands }, { type: "sessionState", sessionId: x.id, state: "idle", error: null }), 200);
  return { ...x };
}
