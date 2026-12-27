import assert from "node:assert/strict";
import test from "node:test";
import {
  cloudCatalogs,
  isCloudWorkspace,
  mergeCloudHistory,
  cloudFeatures,
} from "../lib/cloud.ts";
import { applyEvents, emptyTranscript } from "../lib/transcript.ts";
import { readFileSync } from "node:fs";

const chunk = (seq, text) => ({
  type: "sessionUpdate",
  sessionId: "remote",
  cloudSeq: seq,
  update: {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
  },
});
test("only phantom URI paths identify cloud workspaces", () => {
  assert.equal(isCloudWorkspace({ path: "phantom://tenant/task" }), true);
  for (const value of [
    null,
    undefined,
    { path: "/tmp/phantom://task" },
    { path: "/worktrees/main" },
  ])
    assert.equal(isCloudWorkspace(value), false);
});
test("cloud models only come from server-enabled agents with verified allowlists", () => {
  const catalogs = cloudCatalogs({
    agents: [
      { family: "claude", available: false, models: ["local-only"] },
      {
        family: "opencode",
        available: true,
        models: ["provider/model", 42, ""],
      },
      { family: "unknown", available: true, models: ["x"] },
    ],
  });
  assert.deepEqual(Object.keys(catalogs), ["opencode"]);
  assert.deepEqual(catalogs.opencode.models, [
    { value: "provider/model", name: "provider/model" },
  ]);
  assert.deepEqual(cloudCatalogs(null), {});
  assert.deepEqual(cloudCatalogs({ agents: "invalid" }), {});
});
test("a cloud model has the server's name; what may be chosen is only what `models` lists", () => {
  const models = (more) => cloudCatalogs({ agents: [{ family: "codex", available: true, models: ["gpt-a", "gpt-b", "gpt-a"], ...more }] }).codex.models;
  const ids = [{ value: "gpt-a", name: "gpt-a" }, { value: "gpt-b", name: "gpt-b" }];
  assert.deepEqual(models({}), ids);
  assert.deepEqual(models({ modelDetails: [{ id: "gpt-c", name: "C" }, { id: "gpt-b", name: " GPT B ", priceClass: "low" }] }), [ids[0], { value: "gpt-b", name: "GPT B" }]);
  for (const modelDetails of [null, "gpt-a", 7, {}, [null, 1, "gpt-a", []], [{ id: "gpt-a" }, { id: "gpt-a", name: "" }, { id: "gpt-b", name: 5 }, { name: "A" }]]) assert.deepEqual(models({ modelDetails }), ids, JSON.stringify(modelDetails));
});
test("live cloud chunks after an older history snapshot are never overwritten", () => {
  const history = [chunk(1, "old ")];
  const live = [chunk(2, "live")];
  const transcript = applyEvents(
    emptyTranscript(),
    mergeCloudHistory(history, live),
  );
  assert.equal(transcript.items[0].text, "old live");
});
test("overlapping and duplicated cloud events render exactly once", () => {
  const history = [chunk(1, "old "), chunk(2, "already saved ")];
  const live = [chunk(2, "already saved "), chunk(3, "live"), chunk(3, "live")];
  const merged = mergeCloudHistory(history, live);
  assert.deepEqual(
    merged.map((e) => e.cloudSeq),
    [1, 2, 3],
  );
  assert.equal(
    applyEvents(emptyTranscript(), merged).items[0].text,
    "old already saved live",
  );
});
test("cloud highwater excludes older deliveries even if snapshot compacted them", () => {
  const history = [chunk(4, "merged history ")];
  const live = [chunk(2, "duplicate"), chunk(5, "new")];
  assert.deepEqual(
    mergeCloudHistory(history, live).map((e) => e.cloudSeq),
    [4, 5],
  );
});
test("local history retains suffix-prefix overlap compatibility", () => {
  const old = { type: "userMessage", sessionId: "local", text: "hello", ts: 1 };
  const live = {
    type: "turnEnd",
    sessionId: "local",
    stopReason: "end_turn",
    ts: 2,
  };
  assert.deepEqual(mergeCloudHistory([old], [old, live]), [old, live]);
});

test("store buffers in-flight cloud history, deduplicates snapshots, and reuses the atomic primary chat", async () => {
  const { api } = await import("../lib/api.ts");
  const { actions, useStore } = await import("../lib/store.ts");
  const original = { ...api };
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  globalThis.document = {
    documentElement: { dataset: {} },
    hasFocus: () => true,
  };
  globalThis.window = new EventTarget();
  let deliver;
  let creates = 0;
  let reads = 0;
  let finishHistory;
  const primary = {
    id: "remote",
    workspaceId: "cloud",
    agentId: "opencode",
    model: "provider/model",
    effort: null,
    acpSessionId: null,
    parentSessionId: null,
    title: "",
    createdAt: 1,
  };
  const workspace = {
    id: "cloud",
    repoId: "repo",
    name: "cloud",
    branch: "task",
    baseBranch: "main",
    path: "phantom://tenant/task",
    status: "ready",
    title: "",
    createdAt: 1,
    archivedAt: null,
    unread: false,
  };
  Object.assign(api, {
    subscribe: async (callback) => {
      deliver = callback;
    },
    listAgents: async () => [],
    listRepos: async () => [],
    listWorkspaces: async () => [],
    getSettings: async () => ({
      theme: "system",
      loadout: [],
      enabledAgents: [],
      defaultAgent: "claude",
    }),
    cachedPrs: async () => ({}),
    modelCatalogs: async () => ({}),
    detectAgents: async () => [],
    recentProjects: async () => [],
    usage: async () => [],
    inbox: async () => [],
    cloudAccount: async () => ({
      configured: false,
      connected: false,
      endpoint: "",
      subject: null,
      error: null,
    }),
    updateStatus: async () => ({ phase: "none" }),
    createSession: async () => {
      creates++;
      throw new Error("must reuse primary");
    },
    listSessions: async () => [primary],
    connectSession: async () => {},
    sessionEvents: () => {
      reads++;
      return new Promise((resolve) => {
        finishHistory = resolve;
      });
    },
  });
  try {
    await actions.init();
    await actions.workspaceCreated(workspace);
    assert.equal(creates, 0);
    assert.equal(useStore.getState().selectedSession.cloud, "remote");
    assert.equal(useStore.getState().sessions.cloud.length, 1);
    const first = actions.loadHistory("remote");
    const second = actions.loadHistory("remote");
    assert.equal(reads, 1);
    deliver([
      {
        type: "cloudEvent",
        sessionId: "remote",
        seq: 2,
        event: chunk(2, "already saved "),
      },
    ]);
    finishHistory([chunk(1, "old "), chunk(2, "already saved ")]);
    await Promise.all([first, second]);
    deliver([
      {
        type: "cloudEvent",
        sessionId: "remote",
        seq: 2,
        event: chunk(2, "already saved "),
      },
      {
        type: "cloudEvent",
        sessionId: "remote",
        seq: 3,
        event: chunk(3, "live"),
      },
    ]);
    assert.equal(useStore.getState().views.remote.loaded, true);
    assert.equal(
      useStore.getState().views.remote.transcript.items[0].text,
      "old already saved live",
    );
    await actions.createWorkspace("repo");
    assert.equal(useStore.getState().newTaskRepo, "repo");
  } finally {
    Object.assign(api, original);
    globalThis.document = previousDocument;
    globalThis.window = previousWindow;
  }
});

test(
  "default, shortcut, palette and branch/PR task entry points preserve the location choice",
  testEntryPoints,
);
test(
  "cloud errors reconnect without retrying prompts and hide local mutation controls",
  testCloudControls,
);
function testEntryPoints() {
  const source = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
  assert.ok(source("../App.tsx").includes("actions.createWorkspace(repoId)"));
  assert.ok(
    source("../components/Sidebar.tsx").includes(
      "actions.createWorkspace(repo.id)",
    ),
  );
  assert.ok(
    source("../components/CommandPalette.tsx").includes(
      "actions.createWorkspace(r.id)",
    ),
  );
  const from = source("../components/NewWorkspaceDialog.tsx");
  assert.ok(from.includes("<TaskLocationPicker"));
  assert.ok(
    from.includes(
      "createWorkspaceFrom(repoId, row.branch ?? null, row.pr ?? null, location)",
    ),
  );
}
function testCloudControls() {
  const source = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
  const chat = source("../components/Chat.tsx");
  assert.ok(chat.includes("Reconnect cloud task"));
  assert.ok(chat.includes("Check status without resending your message"));
  const changes = source("../components/ChangesPanel.tsx");
  assert.ok(changes.includes("onRevert={cloud ? undefined"));
  assert.ok(changes.includes("!cloud && wsPath && selected"));
}

test(
  "cloud provider controls require advertised support and explicit API-key consent",
  testCloudProviders,
);
function testCloudProviders() {
  assert.deepEqual(
    cloudFeatures({
      features: {
        providerConnections: true,
        subscriptionConnections: false,
        bad: "true",
      },
    }),
    { providerConnections: true, subscriptionConnections: false },
  );
  assert.deepEqual(cloudFeatures(null), {});
  const source = readFileSync(
    new URL("../components/CloudProviders.tsx", import.meta.url),
    "utf8",
  );
  for (const text of [
    "providerConnections === true",
    "not Claude or ChatGPT subscriptions",
    "setSecret(",
    "!consent",
    "Revocation pending",
    "Confirm disconnect",
  ])
    assert.ok(source.includes(text), text);
  assert.ok(!source.includes("localStorage"));
}

test("rejected cloud question answers remain visible for explicit recovery", testQuestionFailure);
async function testQuestionFailure() {
  const { api } = await import("../lib/api.ts");
  const { actions, useStore } = await import("../lib/store.ts");
  const original = api.answerQuestion;
  const saved = useStore.getState();
  const question = { requestId: "still-pending", message: "Choose", schema: {}, toolCallId: null, autoResolveMs: null, receivedAt: 1 };
  useStore.setState({ views: { ...saved.views, remote: { ...saved.views.remote, questions: [question] } } });
  api.answerQuestion = async () => { throw new Error("Cloud request could not be confirmed"); };
  try {
    await actions.answerQuestion("remote", question.requestId, { action: "accept", content: { choice: "yes" } });
    assert.deepEqual(useStore.getState().views.remote.questions, [question]);
  } finally { api.answerQuestion = original; useStore.setState(saved, true); }
}

test("cloud images and disconnected queue sends are blocked before touching the backend", testCloudAttachmentsAndQueue);
async function testCloudAttachmentsAndQueue() {
  const { api } = await import("../lib/api.ts");
  const { actions, useStore } = await import("../lib/store.ts");
  const saved = useStore.getState();
  const original = { ...api };
  const queued = { text: "queued follow-up", images: [] };
  let imports = 0;
  let sends = 0;
  Object.assign(api, { importAttachment: async () => { imports++; return "stored"; }, saveAttachment: async () => { imports++; return "stored"; }, sendPrompt: async () => { sends++; throw new Error("Cloud admission uncertain; reconnect"); }, steer: async () => { sends++; return "sent"; } });
  useStore.setState({ views: { ...saved.views, remote: { ...saved.views.remote, state: "idle", cloudConnection: { connected: false, error: "offline" }, queued: [queued], queueHeld: false } } });
  try {
    await actions.attachFiles("remote", ["/tmp/image.png"]);
    await actions.attachBlob("remote", new Blob(["image"], { type: "image/png" }));
    actions.flushQueue("remote");
    await actions.steerQueued("remote", 0);
    assert.equal(imports, 0);
    assert.equal(sends, 0);
    assert.deepEqual(useStore.getState().views.remote.queued, [queued]);
    useStore.setState({ views: { ...useStore.getState().views, remote: { ...useStore.getState().views.remote, cloudConnection: { connected: true, error: null } } } });
    await actions.sendCloudQueued("remote");
    assert.equal(sends, 1);
    assert.deepEqual(useStore.getState().views.remote.queued, [queued]);
    assert.equal(useStore.getState().views.remote.queueHeld, true);
    actions.flushQueue("remote");
    assert.equal(sends, 1);
  } finally { Object.assign(api, original); useStore.setState(saved, true); }
}
