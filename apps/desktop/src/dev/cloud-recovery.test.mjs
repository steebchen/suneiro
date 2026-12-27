import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { api } from "../lib/api.ts";
import { actions, useStore } from "../lib/store.ts";
import { CloudRecoveryNotice } from "../components/CloudRecoveryNotice.tsx";
import {
  acknowledgeRecoverySend,
  confirmRecoverySnapshot,
  foldRecoveryMetadata,
  parseRecoveryMetadata,
  parseRecoveryPreview,
  recoveryBlocksSend,
  recoveryCanPreview,
  recoveryPausesQueue,
} from "../lib/cloudRecovery.ts";
import { createRecoveryMock } from "./recoveryMock.ts";

const workspace = {
  id: "resource-workspace",
  repoId: "repo",
  path: "phantom://fixture/resource",
  name: "Resources",
  branch: "task",
  baseBranch: "main",
  status: "ready",
  createdAt: 1,
  title: "",
  archivedAt: null,
  unread: false,
};
const session = {
  id: "resource-session",
  workspaceId: workspace.id,
  agentId: "opencode",
  model: "fixture-light",
  effort: null,
  parentSessionId: "parent",
  title: "Same conversation",
  createdAt: 1,
  acpSessionId: "fixture-conversation",
};
const identity = {
  workspaceId: workspace.id,
  sessionId: session.id,
  endpoint: "https://phantom.fixture.invalid",
  subject: "fixture-owner",
};
const settings = {
  loadout: [],
  opencodeModels: [],
  enabledAgents: [],
  defaultAgent: "opencode",
  planByDefault: false,
  branchPrefix: "",
  workspacesRoot: "",
  editor: "",
  theme: "system",
  renameBranches: true,
  maxTabDepth: 4,
};

function wireFixture(options = {}) {
  const events = [];
  const mock = createRecoveryMock(
    { enabled: true, ...options },
    (id) => (id === workspace.id ? session.id : null),
    (event) => events.push(event),
  );
  return {
    mock,
    events,
    wire: mock.handlers.cloud_recovery_preview({ workspaceId: workspace.id }),
  };
}

async function clientFixture(options = {}) {
  const saved = useStore.getState(),
    original = { ...api };
  const oldDocument = globalThis.document,
    oldWindow = globalThis.window;
  globalThis.document = {
    documentElement: { dataset: {} },
    hasFocus: () => true,
  };
  globalThis.window = new EventTarget();
  let deliver = () => {};
  const events = [],
    prompts = [],
    steers = [],
    forbidden = [],
    connects = [];
  const mock = createRecoveryMock(
    { enabled: true, ...options },
    (id) => (id === workspace.id ? session.id : null),
    (event) => {
      events.push(event);
      deliver([event]);
    },
  );
  useStore.setState({ ready: false });
  Object.assign(api, {
    subscribe: async (callback) => {
      deliver = callback;
    },
    listAgents: async () => [],
    listRepos: async () => [],
    listWorkspaces: async () => [workspace],
    listSessions: async () => [session],
    getSettings: async () => settings,
    cachedPrs: async () => ({}),
    modelCatalogs: async () => ({}),
    detectAgents: async () => [],
    recentProjects: async () => [],
    usage: async () => [],
    inbox: async () => [],
    updateStatus: async () => ({ phase: "none" }),
    cloudAccount: async () => ({
      configured: false,
      connected: false,
      endpoint: "",
      subject: null,
      error: null,
    }),
    cloudRecoveryPreview: async (workspaceId) =>
      mock.handlers.cloud_recovery_preview({ workspaceId }),
    cloudRequestRecovery: async (workspaceId, request) =>
      mock.handlers.cloud_request_recovery({ workspaceId, request }),
    cloudRecoveryStatus: async (workspaceId) =>
      mock.handlers.cloud_recovery_status({ workspaceId }),
    connectSession: async (...args) => {
      connects.push(args);
    },
    // The key is another each time.
    sendPrompt: async (...args) => {
      prompts.push(args.slice(0, 3));
      mock.acknowledgeSend(workspace.id);
    },
    steer: async (...args) => {
      steers.push(args);
      return "injected";
    },
    createSession: async () => {
      forbidden.push("createSession");
      throw Error("must not create a conversation");
    },
    createCloudWorkspace: async () => {
      forbidden.push("createTask");
      throw Error("must not create a task");
    },
    createRelatedCloudWorkspace: async () => {
      forbidden.push("relatedTask");
      throw Error("must not create a related task");
    },
    answerQuestion: async () => {
      forbidden.push("answerQuestion");
      throw Error("must not auto-answer questions");
    },
    restoreCheckpoint: async () => {
      forbidden.push("restoreCheckpoint");
      throw Error("resource recovery is not git restore");
    },
  });
  await actions.init();
  await actions.refreshCloudAccount();
  await Promise.resolve();
  const base = useStore.getState().views[session.id];
  const queued = [
    { text: "unsent first follow-up", images: [] },
    { text: "unsent second follow-up", images: [] },
  ];
  const question = {
    requestId: "still-pending",
    message: "Keep the explicit answer",
    schema: {},
    toolCallId: null,
    autoResolveMs: null,
    receivedAt: 1,
  };
  const view = {
    ...base,
    loaded: true,
    state: "idle",
    transcript: {
      ...base.transcript,
      items: [
        {
          kind: "assistant",
          key: "existing",
          text: "Existing chat stays intact",
        },
      ],
    },
    capabilities: { images: false, steering: true, resume: true, load: true },
    queued,
    questions: [question],
    cloudConnection: { connected: true, error: null },
  };
  useStore.setState({
    ready: true,
    page: "workspace",
    selectedWorkspace: workspace.id,
    selectedSession: { [workspace.id]: session.id },
    cloudFeatures: { recovery: options.enabled !== false },
    cloudScopes: ["tasks:read", "tasks:write"],
    cloudAccount: {
      configured: true,
      connected: true,
      endpoint: identity.endpoint,
      subject: identity.subject,
      error: null,
    },
    views: { [session.id]: view },
  });
  return {
    mock,
    events,
    prompts,
    steers,
    forbidden,
    connects,
    queued,
    question,
    view,
    deliver: (batch) => deliver(batch),
    cleanup: () => {
      Object.assign(api, original);
      useStore.setState(saved, true);
      globalThis.document = oldDocument;
      globalThis.window = oldWindow;
    },
  };
}

async function beginRecovery() {
  const snapshot = await actions.previewCloudRecovery(session.id);
  assert.ok(snapshot?.preview.available);
  const confirmation = confirmRecoverySnapshot(
    snapshot,
    snapshot.preview.backups[0].generation,
    true,
  );
  return {
    snapshot,
    confirmation,
    result: await actions.requestCloudRecovery(session.id, confirmation),
  };
}

test("resource preview and confirmation are immutable, scoped and contain no private backup material", () => {
  const { wire } = wireFixture();
  const source = {
    ...wire,
    privateObject: "do-not-copy",
    backups: wire.backups.map((backup) => ({
      ...backup,
      objectKey: "private-bucket/key",
      sessionKey: "private-session",
      ticket: "private-ticket",
    })),
  };
  const snapshot = parseRecoveryPreview(source, identity);
  const confirmation = confirmRecoverySnapshot(
    snapshot,
    snapshot.preview.backups[0].generation,
    true,
  );
  assert.ok(
    Object.isFrozen(snapshot) &&
      Object.isFrozen(snapshot.identity) &&
      Object.isFrozen(snapshot.preview.backups[0]) &&
      Object.isFrozen(confirmation.request) &&
      Object.isFrozen(confirmation.nativeRequest),
  );
  assert.deepEqual(Object.keys(confirmation.request).sort(), [
    "expectedContentHash",
    "expectedLastSeq",
    "expectedRevision",
    "generation",
  ]);
  assert.equal(confirmation.request.expectedLastSeq, wire.lastSeq);
  assert.equal(confirmation.request.expectedRevision, wire.backups[0].revision);
  assert.equal(confirmation.resources.sourceRevision, wire.sourceRevision);
  assert.equal(
    confirmation.resources.executionExpiresAt,
    wire.executionExpiresAt,
  );
  source.lastSeq = 999;
  source.backups[0].revision = "d".repeat(40);
  assert.equal(confirmation.request.expectedLastSeq, wire.lastSeq);
  assert.equal(confirmation.request.expectedRevision, "a".repeat(40));
  assert.throws(() => {
    confirmation.request.expectedLastSeq = 100;
  });
  assert.throws(() =>
    confirmRecoverySnapshot(
      snapshot,
      snapshot.preview.backups[0].generation,
      false,
    ),
  );
  assert.throws(() =>
    confirmRecoverySnapshot(snapshot, crypto.randomUUID(), true),
  );
  for (const forbidden of [
    "private-bucket",
    "private-session",
    "private-ticket",
    "do-not-copy",
    "objectKey",
    "sessionKey",
  ])
    assert.ok(!JSON.stringify(snapshot).includes(forbidden));
});

test("invalid generation, publication sequence, revision, hash and identity previews fail closed", () => {
  const { wire } = wireFixture();
  for (const change of [
    { generation: "private-object-id" },
    { version: 2 },
    { capturedSeq: 9 },
    { publishedSeq: 99 },
    { revision: "latest" },
    { contentHash: "short" },
    { createdAt: "invalid" },
  ])
    assert.throws(() =>
      parseRecoveryPreview(
        { ...wire, backups: [{ ...wire.backups[0], ...change }] },
        identity,
      ),
    );
  assert.throws(() =>
    parseRecoveryPreview({ ...wire, sourceRevision: "replaced" }, identity),
  );
  assert.throws(() =>
    parseRecoveryPreview({ ...wire, available: true, backups: [] }, identity),
  );
  assert.throws(() => parseRecoveryPreview({ ...wire, lastSeq: 0 }, identity));
  const unavailable = parseRecoveryPreview(
    { ...wire, available: false, backups: [], reason: "No published snapshot" },
    identity,
  );
  assert.equal(unavailable.preview.available, false);
  assert.throws(() =>
    confirmRecoverySnapshot(unavailable, wire.backups[0].generation, true),
  );
});

test("202 stopping and reserved are not ready; restored retains a once-per-operation explicit-send hold", () => {
  const { mock, wire } = wireFixture();
  const request = confirmRecoverySnapshot(
    parseRecoveryPreview(wire, identity),
    wire.backups[0].generation,
    true,
  ).nativeRequest;
  const stopping = parseRecoveryMetadata(
    mock.handlers.cloud_request_recovery({
      workspaceId: workspace.id,
      request,
    }),
  );
  let view = foldRecoveryMetadata({}, stopping);
  assert.equal(stopping.status, "stopping");
  assert.equal(recoveryBlocksSend(view), true);
  const reserved = parseRecoveryMetadata(
    mock.handlers.cloud_recovery_status({ workspaceId: workspace.id }),
  );
  view = foldRecoveryMetadata(view, reserved);
  assert.equal(reserved.status, "reserved");
  assert.equal(recoveryBlocksSend(view), true);
  const restored = parseRecoveryMetadata(
    mock.handlers.cloud_recovery_status({ workspaceId: workspace.id }),
  );
  view = foldRecoveryMetadata(view, restored);
  assert.equal(restored.status, "restored");
  assert.equal(recoveryBlocksSend(view), false);
  assert.equal(recoveryPausesQueue(view), true);
  assert.equal(recoveryCanPreview(view), false);
  assert.equal(restored.executionExpiresAt, wire.executionExpiresAt);
  view = { ...view, ...acknowledgeRecoverySend(view) };
  view = foldRecoveryMetadata(view, restored);
  assert.equal(recoveryPausesQueue(view), false);
  assert.equal(view.cloudRecoveryAcknowledgedOperation, restored.operationId);
  assert.equal(
    foldRecoveryMetadata(view, reserved).cloudRecovery.status,
    "restored",
  );
  const newer = { ...stopping, operationId: crypto.randomUUID() };
  assert.equal(recoveryPausesQueue(foldRecoveryMetadata(view, newer)), true);
});

test("recovery status cannot replace conversation/source identity or claim readiness without an operation", () => {
  const { mock, wire } = wireFixture();
  const request = confirmRecoverySnapshot(
    parseRecoveryPreview(wire, identity),
    wire.backups[0].generation,
    true,
  ).nativeRequest;
  const state = parseRecoveryMetadata(
    mock.handlers.cloud_request_recovery({
      workspaceId: workspace.id,
      request,
    }),
  );
  assert.throws(() => parseRecoveryMetadata({ ...state, status: "ready" }));
  assert.throws(() => parseRecoveryMetadata({ ...state, operationId: null }));
  assert.throws(() =>
    parseRecoveryMetadata({ ...state, requiresExplicitSend: false }),
  );
  assert.throws(() =>
    foldRecoveryMetadata(
      { cloudRecovery: state },
      { ...state, conversationId: "replacement-conversation" },
    ),
  );
  assert.throws(() =>
    acknowledgeRecoverySend({ cloudRecovery: state, cloudRecoveryHold: true }),
  );
});

test("preview is a read; confirming preserves original task, session, history, hierarchy and questions", async () => {
  const fixture = await clientFixture();
  try {
    const before = useStore.getState();
    const snapshot = await actions.previewCloudRecovery(session.id);
    assert.equal(
      useStore.getState().views[session.id],
      before.views[session.id],
    );
    assert.equal(
      fixture.mock.calls.filter((call) => call.operation === "request").length,
      0,
    );
    const confirmation = confirmRecoverySnapshot(
      snapshot,
      snapshot.preview.backups[0].generation,
      true,
    );
    const result = await actions.requestCloudRecovery(session.id, confirmation);
    const after = useStore.getState();
    assert.equal(result.status, "stopping");
    assert.equal(after.sessions, before.sessions);
    assert.equal(after.workspaces, before.workspaces);
    assert.equal(after.selectedSession, before.selectedSession);
    assert.equal(
      after.views[session.id].transcript,
      before.views[session.id].transcript,
    );
    assert.equal(
      after.views[session.id].questions,
      before.views[session.id].questions,
    );
    assert.equal(
      after.views[session.id].permissions,
      before.views[session.id].permissions,
    );
    assert.equal(after.views[session.id].queued, fixture.queued);
    assert.ok(
      fixture.events.every((event) => event.type === "cloudRecoveryState"),
    );
    assert.deepEqual(fixture.prompts, []);
    assert.deepEqual(fixture.forbidden, []);
    assert.deepEqual(
      fixture.mock.calls.find((call) => call.operation === "request").request,
      confirmation.nativeRequest,
    );
  } finally {
    fixture.cleanup();
  }
});

test("all desktop queue/send paths stay blocked through stopping, reserved and uncertain", async () => {
  const fixture = await clientFixture({ uncertain: true });
  try {
    await beginRecovery();
    for (const phase of ["stopping", "reserved", "uncertain"]) {
      if (phase !== "stopping") await actions.checkCloudRecovery(session.id);
      assert.equal(
        useStore.getState().views[session.id].cloudRecovery.status,
        phase,
      );
      await actions.sendCloudQueued(session.id);
      actions.flushQueue(session.id);
      actions.holdQueue(session.id, false);
      await actions.steerQueued(session.id, 0);
      await actions.sendHeldCloudQueued(session.id, 0);
      await actions.send(
        session.id,
        "explicit text must remain unsent while recovery is pending",
      );
      assert.deepEqual(fixture.prompts, []);
      assert.deepEqual(fixture.steers, []);
      assert.deepEqual(
        useStore.getState().views[session.id].queued,
        fixture.queued,
      );
    }
    assert.equal(
      fixture.mock.calls.filter((call) => call.operation === "request").length,
      1,
    );
    assert.deepEqual(fixture.forbidden, []);
  } finally {
    fixture.cleanup();
  }
});

test("metadata-only restored status, reconnect and queue editing cannot replay held desktop work", async () => {
  const fixture = await clientFixture();
  try {
    await beginRecovery();
    await actions.checkCloudRecovery(session.id);
    const restored = await actions.checkCloudRecovery(session.id);
    assert.equal(restored.status, "restored");
    await actions.reconnectCloud(session.id);
    actions.holdQueue(session.id, false);
    await actions.sendCloudQueued(session.id);
    actions.flushQueue(session.id);
    fixture.deliver([
      { type: "cloudRecoveryState", sessionId: session.id, state: restored },
    ]);
    assert.equal(useStore.getState().views[session.id].cloudRecoveryHold, true);
    assert.deepEqual(fixture.prompts, []);
    assert.deepEqual(
      useStore.getState().views[session.id].queued,
      fixture.queued,
    );
    await actions.sendHeldCloudQueued(session.id, 0);
    assert.deepEqual(fixture.prompts, [
      [session.id, fixture.queued[0].text, []],
    ]);
    assert.equal(
      useStore.getState().views[session.id].cloudRecoveryHold,
      false,
    );
    assert.deepEqual(useStore.getState().views[session.id].queued, [
      fixture.queued[1],
    ]);
    fixture.deliver([
      { type: "cloudRecoveryState", sessionId: session.id, state: restored },
    ]);
    assert.equal(
      useStore.getState().views[session.id].cloudRecoveryHold,
      false,
    );
    assert.deepEqual(fixture.forbidden, []);
  } finally {
    fixture.cleanup();
  }
});

test("ordinary explicit send after restored releases the hold, not receipt of restored metadata", async () => {
  const fixture = await clientFixture();
  try {
    await beginRecovery();
    await actions.checkCloudRecovery(session.id);
    await actions.checkCloudRecovery(session.id);
    assert.equal(useStore.getState().views[session.id].cloudRecoveryHold, true);
    await actions.send(session.id, "user explicitly starts the next reply", []);
    assert.deepEqual(fixture.prompts, [
      [session.id, "user explicitly starts the next reply", []],
    ]);
    assert.equal(
      useStore.getState().views[session.id].cloudRecoveryHold,
      false,
    );
    assert.equal(useStore.getState().views[session.id].queued.length, 2);
  } finally {
    fixture.cleanup();
  }
});

test("a failed explicit next send restores the hold and never drops the queued follow-up", async () => {
  const fixture = await clientFixture();
  try {
    await beginRecovery();
    await actions.checkCloudRecovery(session.id);
    await actions.checkCloudRecovery(session.id);
    api.sendPrompt = async () => {
      throw Error("acknowledgement unavailable");
    };
    await actions.sendHeldCloudQueued(session.id, 0);
    assert.equal(useStore.getState().views[session.id].cloudRecoveryHold, true);
    assert.deepEqual(
      useStore.getState().views[session.id].queued,
      fixture.queued,
    );
    await actions.sendCloudQueued(session.id);
    assert.deepEqual(fixture.prompts, []);
  } finally {
    fixture.cleanup();
  }
});

test("lost recovery acknowledgement uses GET status only and never resubmits recovery", async () => {
  const fixture = await clientFixture({ loseAcknowledgement: true });
  try {
    const result = await beginRecovery();
    assert.equal(result.result, undefined);
    assert.equal(
      useStore.getState().views[session.id].cloudRecoveryPending,
      "unconfirmed",
    );
    await actions.reconnectCloud(session.id);
    actions.holdQueue(session.id, false);
    await actions.sendCloudQueued(session.id);
    assert.equal(
      fixture.mock.calls.filter((call) => call.operation === "request").length,
      1,
    );
    assert.equal(
      (await actions.checkCloudRecovery(session.id)).status,
      "reserved",
    );
    assert.equal(
      (await actions.checkCloudRecovery(session.id)).status,
      "restored",
    );
    assert.equal(useStore.getState().views[session.id].cloudRecoveryHold, true);
    assert.deepEqual(fixture.prompts, []);
    assert.equal(
      fixture.mock.calls.filter((call) => call.operation === "request").length,
      1,
    );
  } finally {
    fixture.cleanup();
  }
});

test("a stale preview is never rewritten or retried; confirmed idle status permits a fresh explicit preview", async () => {
  const fixture = await clientFixture({ stalePreview: true });
  try {
    const { confirmation, result } = await beginRecovery();
    assert.equal(result, undefined);
    assert.deepEqual(
      fixture.mock.calls.find((call) => call.operation === "request").request,
      confirmation.nativeRequest,
    );
    assert.equal((await actions.checkCloudRecovery(session.id)).status, "idle");
    const view = useStore.getState().views[session.id];
    assert.equal(view.cloudRecoveryHold, true);
    assert.equal(recoveryCanPreview(view), true);
    assert.equal(
      fixture.mock.calls.filter((call) => call.operation === "request").length,
      1,
    );
    assert.deepEqual(fixture.prompts, []);
  } finally {
    fixture.cleanup();
  }
});

test("a changed local account or missing advertised capability cannot submit a recovery", async () => {
  const fixture = await clientFixture();
  try {
    const snapshot = await actions.previewCloudRecovery(session.id);
    const confirmation = confirmRecoverySnapshot(
      snapshot,
      snapshot.preview.backups[0].generation,
      true,
    );
    useStore.setState({
      cloudAccount: {
        ...useStore.getState().cloudAccount,
        subject: "different-owner",
      },
    });
    assert.equal(
      await actions.requestCloudRecovery(session.id, confirmation),
      undefined,
    );
    assert.equal(
      fixture.mock.calls.filter((call) => call.operation === "request").length,
      0,
    );
    useStore.setState({ cloudFeatures: {} });
    assert.equal(await actions.previewCloudRecovery(session.id), undefined);
    assert.deepEqual(fixture.prompts, []);
    assert.deepEqual(fixture.forbidden, []);
  } finally {
    fixture.cleanup();
  }
});

test("a real turn-end arriving during recovery cannot drain the desktop queue", async () => {
  const fixture = await clientFixture();
  const originalTimer = globalThis.setTimeout;
  let queueTimers = 0;
  try {
    await beginRecovery();
    globalThis.setTimeout = (callback, delay, ...args) => {
      if (delay === 0) queueTimers++;
      return originalTimer(callback, delay, ...args);
    };
    fixture.deliver([
      {
        type: "turnEnd",
        sessionId: session.id,
        stopReason: "end_turn",
        ts: 10,
      },
      {
        type: "sessionState",
        sessionId: session.id,
        state: "idle",
        error: null,
      },
    ]);
    assert.equal(queueTimers, 0);
    assert.deepEqual(fixture.prompts, []);
    assert.deepEqual(
      useStore.getState().views[session.id].queued,
      fixture.queued,
    );
  } finally {
    globalThis.setTimeout = originalTimer;
    fixture.cleanup();
  }
});

test("resource recovery notice defaults hidden and is distinct from reconnect or git checkpoint restore", () => {
  assert.equal(
    renderToStaticMarkup(
      createElement(CloudRecoveryNotice, {
        sessionId: "unknown",
        workspaceId: "unknown",
      }),
    ),
    "",
  );
  const source = readFileSync(
    new URL("../components/CloudRecoveryNotice.tsx", import.meta.url),
    "utf8",
  );
  for (const text of [
    "This is not ready",
    "Restoration is not complete",
    "accepted, undispatched server work may continue",
    "Confirm resource recovery",
    "Check recovery status",
  ])
    assert.ok(source.toLowerCase().includes(text.toLowerCase()), text);
  for (const forbidden of [
    "actions.send(",
    "actions.newChat",
    "api.sendPrompt",
    "answerQuestion",
    "localStorage",
  ])
    assert.ok(!source.includes(forbidden));
});

test("a duplicate confirmation and stale idle metadata cannot clear an in-flight recovery guard", async () => {
  const fixture = await clientFixture();
  try {
    const snapshot = await actions.previewCloudRecovery(session.id);
    const confirmation = confirmRecoverySnapshot(
      snapshot,
      snapshot.preview.backups[0].generation,
      true,
    );
    const idle = fixture.mock.metadata(workspace.id);
    let finish;
    let requests = 0;
    api.cloudRequestRecovery = (workspaceId, request) => {
      requests++;
      return new Promise((resolve) => {
        finish = () =>
          resolve(
            fixture.mock.handlers.cloud_request_recovery({
              workspaceId,
              request,
            }),
          );
      });
    };
    const pending = actions.requestCloudRecovery(session.id, confirmation);
    fixture.deliver([
      { type: "cloudRecoveryState", sessionId: session.id, state: idle },
    ]);
    assert.equal(
      useStore.getState().views[session.id].cloudRecoveryPending,
      "requesting",
    );
    assert.equal(
      await actions.requestCloudRecovery(session.id, confirmation),
      undefined,
    );
    assert.equal(requests, 1);
    await actions.sendCloudQueued(session.id);
    assert.deepEqual(fixture.prompts, []);
    finish();
    assert.equal((await pending).status, "stopping");
  } finally {
    fixture.cleanup();
  }
});

test("recovery metadata and failed cloud actions cannot hold an ordinary local conversation", async () => {
  const fixture = await clientFixture();
  try {
    const state = useStore.getState();
    const localWorkspace = {
      ...workspace,
      id: "local",
      path: "/tmp/local-checkout",
    };
    const localSession = {
      ...session,
      id: "local-session",
      workspaceId: localWorkspace.id,
    };
    const localView = {
      ...fixture.view,
      cloudRecovery: null,
      cloudRecoveryHold: false,
      cloudRecoveryPending: null,
    };
    useStore.setState({
      workspaces: [...state.workspaces, localWorkspace],
      sessions: { ...state.sessions, [localWorkspace.id]: [localSession] },
      views: { ...state.views, [localSession.id]: localView },
    });
    fixture.deliver([
      {
        type: "cloudRecoveryState",
        sessionId: localSession.id,
        state: fixture.mock.metadata(workspace.id),
      },
    ]);
    assert.equal(useStore.getState().views[localSession.id], localView);
    await actions.checkCloudRecovery(localSession.id);
    assert.equal(useStore.getState().views[localSession.id], localView);
    assert.equal(
      fixture.mock.calls.filter((call) => call.operation === "request").length,
      0,
    );
  } finally {
    fixture.cleanup();
  }
});

test("recovery native hooks carry the frozen displayed preview binder and nested immutable CAS pins", async () => {
  const { wire } = wireFixture();
  const confirmation = confirmRecoverySnapshot(
    parseRecoveryPreview(wire, identity),
    wire.backups[0].generation,
    true,
  );
  const original = globalThis.window;
  const calls = [];
  globalThis.window = {
    __TAURI_INTERNALS__: {
      invoke: async (command, args) => {
        calls.push({ command, args });
        return {};
      },
    },
  };
  try {
    await api.cloudRecoveryPreview(workspace.id);
    await api.cloudRequestRecovery(workspace.id, confirmation.nativeRequest);
    await api.cloudRecoveryStatus(workspace.id);
    assert.deepEqual(calls, [
      {
        command: "cloud_recovery_preview",
        args: { workspaceId: workspace.id },
      },
      {
        command: "cloud_request_recovery",
        args: {
          workspaceId: workspace.id,
          request: confirmation.nativeRequest,
        },
      },
      { command: "cloud_recovery_status", args: { workspaceId: workspace.id } },
    ]);
    assert.ok(!JSON.stringify(calls).includes("idempotency"));
    assert.equal(
      calls[1].args.request.executionExpiresAt,
      wire.executionExpiresAt,
    );
    assert.equal(calls[1].args.request.conversationId, wire.conversationId);
    assert.equal(calls[1].args.request.previewId, wire.previewId);
  } finally {
    globalThis.window = original;
  }
});

test("external restored metadata may omit local CAS pins but still holds once by public operation identity", () => {
  const { mock, wire } = wireFixture();
  const request = confirmRecoverySnapshot(
    parseRecoveryPreview(wire, identity),
    wire.backups[0].generation,
    true,
  ).nativeRequest;
  const accepted = mock.handlers.cloud_request_recovery({
    workspaceId: workspace.id,
    request,
  });
  const external = parseRecoveryMetadata({
    ...accepted,
    status: "restored",
    generation: null,
    expectedLastSeq: null,
    attemptId: "external-attempt",
    epoch: 0,
  });
  let view = foldRecoveryMetadata({}, external);
  assert.equal(recoveryBlocksSend(view), false);
  assert.equal(recoveryPausesQueue(view), true);
  view = { ...view, ...acknowledgeRecoverySend(view) };
  assert.equal(
    recoveryPausesQueue(foldRecoveryMetadata(view, external)),
    false,
  );
});

test("a definitive rejection returns matching idle metadata, keeps the queue held and permits fresh explicit preview", async () => {
  const fixture = await clientFixture({ definitiveReject: true });
  try {
    const { result, confirmation } = await beginRecovery();
    assert.equal(result.status, "idle");
    assert.ok(result.operationId);
    assert.equal(result.generation, confirmation.request.generation);
    assert.equal(result.expectedLastSeq, confirmation.request.expectedLastSeq);
    let view = useStore.getState().views[session.id];
    assert.equal(view.cloudRecoveryPending, null);
    assert.equal(view.cloudRecoveryHold, true);
    assert.equal(recoveryBlocksSend(view), false);
    assert.equal(recoveryCanPreview(view), true);
    actions.flushQueue(session.id);
    await actions.sendCloudQueued(session.id);
    assert.deepEqual(fixture.prompts, []);
    const refreshed = await actions.previewCloudRecovery(session.id);
    assert.equal(refreshed.preview.available, true);
    assert.equal(
      fixture.mock.calls.filter((call) => call.operation === "request").length,
      1,
    );
    assert.equal((await actions.checkCloudRecovery(session.id)).status, "idle");
    view = useStore.getState().views[session.id];
    assert.equal(view.cloudRecoveryHold, true);
    assert.deepEqual(view.queued, fixture.queued);
  } finally {
    fixture.cleanup();
  }
});

const coreSendAck = JSON.parse(
  readFileSync(
    new URL("./fixtures/core-recovery-send-ack.json", import.meta.url),
    "utf8",
  ),
);

test("actual Core terminal acknowledgement DTOs accept requiresExplicitSend false", () => {
  for (const dto of [coreSendAck.restored, coreSendAck.rejectedIdle]) {
    const state = parseRecoveryMetadata(dto);
    assert.equal(state.operationId, dto.operationId);
    assert.equal(state.requiresExplicitSend, false);
    assert.equal(state.status, dto.status);
  }
});

test("actual Core acknowledgement is delivered before an accepted explicit send RPC resolves", async () => {
  for (const dto of [coreSendAck.restored, coreSendAck.rejectedIdle]) {
    const fixture = await clientFixture();
    try {
      fixture.deliver([
        {
          type: "cloudRecoveryState",
          sessionId: session.id,
          state: { ...dto, requiresExplicitSend: true },
        },
      ]);
      const before = useStore.getState();
      const order = [];
      api.sendPrompt = async (...args) => {
        fixture.prompts.push(args.slice(0, 3));
        order.push("accepted");
        fixture.deliver([
          { type: "cloudRecoveryState", sessionId: session.id, state: dto },
        ]);
        order.push("native-ack-false");
        await Promise.resolve();
        order.push("rpc-resolved");
      };
      api.cloudRecoveryStatus = async () => dto;
      await actions.send(session.id, "one accepted explicit input", []);
      let view = useStore.getState().views[session.id];
      assert.deepEqual(order, ["accepted", "native-ack-false", "rpc-resolved"]);
      assert.deepEqual(fixture.prompts, [
        [session.id, "one accepted explicit input", []],
      ]);
      assert.equal(view.cloudRecoveryPending, null);
      assert.equal(view.cloudRecoveryHold, false);
      assert.equal(view.cloudRecovery.requiresExplicitSend, false);
      assert.equal(view.cloudRecoveryAcknowledgedOperation, dto.operationId);
      assert.equal(view.transcript, before.views[session.id].transcript);
      assert.equal(view.questions, before.views[session.id].questions);
      assert.equal(useStore.getState().sessions, before.sessions);
      assert.equal(
        useStore.getState().drafts[session.id] ?? "",
        before.drafts[session.id] ?? "",
      );
      assert.deepEqual(view.queued, fixture.queued);
      const status = await actions.checkCloudRecovery(session.id);
      assert.equal(status.requiresExplicitSend, false);
      view = useStore.getState().views[session.id];
      assert.equal(view.cloudRecoveryPending, null);
      assert.equal(view.cloudRecoveryHold, false);
      assert.equal(fixture.prompts.length, 1);
      assert.deepEqual(fixture.forbidden, []);
    } finally {
      fixture.cleanup();
    }
  }
});

test("accepted held follow-up is not restored or poisoned by the real false acknowledgement event/status", async () => {
  const fixture = await clientFixture();
  const dto = coreSendAck.restored;
  try {
    fixture.deliver([
      {
        type: "cloudRecoveryState",
        sessionId: session.id,
        state: { ...dto, requiresExplicitSend: true },
      },
    ]);
    api.sendPrompt = async (...args) => {
      fixture.prompts.push(args.slice(0, 3));
      fixture.deliver([
        { type: "cloudRecoveryState", sessionId: session.id, state: dto },
      ]);
    };
    api.cloudRecoveryStatus = async () => dto;
    await actions.sendHeldCloudQueued(session.id, 0);
    await actions.checkCloudRecovery(session.id);
    const view = useStore.getState().views[session.id];
    assert.deepEqual(fixture.prompts, [
      [session.id, fixture.queued[0].text, []],
    ]);
    assert.deepEqual(view.queued, [fixture.queued[1]]);
    assert.equal(view.cloudRecoveryPending, null);
    assert.equal(view.cloudRecoveryHold, false);
    assert.ok(
      !(useStore.getState().drafts[session.id] ?? "").includes(
        fixture.queued[0].text,
      ),
    );
    fixture.deliver([
      { type: "cloudRecoveryState", sessionId: session.id, state: dto },
    ]);
    assert.equal(
      useStore.getState().views[session.id].cloudRecoveryHold,
      false,
    );
    assert.equal(fixture.prompts.length, 1);
  } finally {
    fixture.cleanup();
  }
});

test("terminal false metadata never passively releases an unrelated window hold or pending guard", () => {
  for (const dto of [coreSendAck.restored, coreSendAck.rejectedIdle]) {
    const metadata = parseRecoveryMetadata(dto);
    const view = {
      cloudRecovery: { ...metadata, requiresExplicitSend: true },
      cloudRecoveryHold: true,
      cloudRecoveryPending: "unconfirmed",
      cloudRecoveryAcknowledgedOperation: null,
    };
    const folded = foldRecoveryMetadata(view, metadata);
    assert.equal(folded.cloudRecoveryHold, true);
    assert.equal(folded.cloudRecoveryPending, "unconfirmed");
    assert.equal(recoveryPausesQueue(folded), true);
  }
});

test("cold cached false or a different operation still requires local explicit-send intent", () => {
  const state = parseRecoveryMetadata(coreSendAck.restored);
  const cold = foldRecoveryMetadata(
    {
      cloudRecoveryHold: false,
      cloudRecoveryPending: null,
      cloudRecoveryAcknowledgedOperation: null,
    },
    state,
  );
  assert.equal(cold.cloudRecoveryHold, true);
  const acknowledged = { ...cold, ...acknowledgeRecoverySend(cold) };
  assert.equal(
    foldRecoveryMetadata(acknowledged, state).cloudRecoveryHold,
    false,
  );
  const different = {
    ...state,
    operationId: "55555555-5555-4555-8555-555555555555",
  };
  assert.equal(
    foldRecoveryMetadata(acknowledged, different).cloudRecoveryHold,
    true,
  );
});

test("native false acknowledgement is rejected for every active or uncertain recovery phase", () => {
  for (const status of ["unconfirmed", "stopping", "reserved", "uncertain"])
    assert.throws(() =>
      parseRecoveryMetadata({ ...coreSendAck.restored, status }),
    );
});

test("the browser/native mock persists false before ordinary accepted-send response and status reads", async () => {
  const fixture = await clientFixture();
  try {
    await beginRecovery();
    await actions.checkCloudRecovery(session.id);
    await actions.checkCloudRecovery(session.id);
    let beforeRpcReturn = false;
    const send = api.sendPrompt;
    api.sendPrompt = async (...args) => {
      await send(...args);
      beforeRpcReturn =
        fixture.mock.metadata(workspace.id).requiresExplicitSend === false;
    };
    await actions.send(session.id, "explicit fixture send", []);
    assert.equal(beforeRpcReturn, true);
    assert.equal(fixture.events.at(-1).state.requiresExplicitSend, false);
    const status = await actions.checkCloudRecovery(session.id);
    assert.equal(status.requiresExplicitSend, false);
    assert.equal(
      useStore.getState().views[session.id].cloudRecoveryPending,
      null,
    );
    assert.equal(
      useStore.getState().views[session.id].cloudRecoveryHold,
      false,
    );
    assert.equal(fixture.prompts.length, 1);
  } finally {
    fixture.cleanup();
  }
});

test("rejected-idle status copy does not falsely claim a hold after native send acknowledgement", () => {
  const source = readFileSync(
    new URL("../components/CloudRecoveryNotice.tsx", import.meta.url),
    "utf8",
  );
  assert.ok(
    source.includes(
      "Recovery request was rejected. Review a fresh preview before confirming again.",
    ),
  );
  assert.ok(
    !source.includes("confirming again; desktop follow-ups remain held"),
  );
  assert.ok(source.includes("(held || blocked)"));
});

test("native recovery confirmation binds the frozen displayed preview, not a later window preview", async () => {
  const fixture = await clientFixture();
  try {
    const displayed = await actions.previewCloudRecovery(session.id);
    const confirmation = confirmRecoverySnapshot(
      displayed,
      displayed.preview.backups[0].generation,
      true,
    );
    const later = await actions.previewCloudRecovery(session.id);
    assert.notEqual(later.preview.previewId, displayed.preview.previewId);
    assert.equal(
      confirmation.nativeRequest.previewId,
      displayed.preview.previewId,
    );
    assert.equal(
      await actions.requestCloudRecovery(session.id, confirmation),
      undefined,
    );
    assert.deepEqual(fixture.mock.posts, []);
    assert.deepEqual(fixture.mock.receipts, []);
    assert.deepEqual(fixture.prompts, []);
    assert.deepEqual(fixture.forbidden, []);
    assert.equal(
      fixture.mock.calls.filter((call) => call.operation === "request").length,
      1,
    );
    assert.equal(
      fixture.mock.calls.filter((call) => call.operation === "preview").length,
      2,
    );
    assert.deepEqual(
      fixture.mock.calls.find((call) => call.operation === "request").request,
      confirmation.nativeRequest,
    );
    assert.equal(
      useStore.getState().views[session.id].transcript,
      fixture.view.transcript,
    );
    assert.deepEqual(
      useStore.getState().views[session.id].queued,
      fixture.queued,
    );
  } finally {
    fixture.cleanup();
  }
});
async function rejectsChangedRecoveryPreview(change) {
  const fixture = await clientFixture({ replacementPreview: change });
  try {
    const displayed = await actions.previewCloudRecovery(session.id);
    const later = await actions.previewCloudRecovery(session.id);
    assert.deepEqual(later.preview.backups, displayed.preview.backups);
    assert.equal(later.preview.lastSeq, displayed.preview.lastSeq);
    const confirmation = confirmRecoverySnapshot(
      displayed,
      displayed.preview.backups[0].generation,
      true,
    );
    assert.equal(
      confirmation.nativeRequest.previewId,
      displayed.preview.previewId,
    );
    for (const key of [
      "taskId",
      "conversationId",
      "sourceRevision",
      "executionExpiresAt",
    ]) {
      assert.equal(confirmation.nativeRequest[key], displayed.preview[key]);
    }
    assert.equal(
      await actions.requestCloudRecovery(session.id, confirmation),
      undefined,
    );
    assert.deepEqual(fixture.mock.posts, []);
    assert.deepEqual(fixture.mock.receipts, []);
    assert.deepEqual(fixture.prompts, []);
    assert.deepEqual(fixture.forbidden, []);
    assert.deepEqual(fixture.events, []);
    assert.deepEqual(
      fixture.mock.calls
        .filter((call) => call.operation === "request")
        .map((call) => call.request),
      [confirmation.nativeRequest],
    );
    assert.equal(
      fixture.mock.calls.filter((call) => call.operation === "preview").length,
      2,
    );
    const view = useStore.getState().views[session.id];
    assert.equal(view.transcript, fixture.view.transcript);
    assert.deepEqual(view.queued, fixture.queued);
    assert.deepEqual(view.questions, fixture.view.questions);
    assert.deepEqual(useStore.getState().sessions[workspace.id], [session]);
    assert.deepEqual(useStore.getState().workspaces, [workspace]);
  } finally {
    fixture.cleanup();
  }
}

for (const [label, change] of [
  ["conversation", { conversationId: "replacement-conversation" }],
  ["deadline", { executionExpiresAt: Date.now() + 1200000 }],
  ["source revision", { sourceRevision: "d".repeat(40) }],
  [
    "conversation, deadline and source",
    {
      conversationId: "replacement-conversation",
      executionExpiresAt: Date.now() + 1200000,
      sourceRevision: "d".repeat(40),
    },
  ],
]) {
  test(`same-pin second-window ${label} replacement rejects the frozen confirmation before receipt or POST`, () =>
    rejectsChangedRecoveryPreview(change));
}

test("native preview nonce is mandatory, bounded and immutable while HTTP receives only four CAS pins", async () => {
  const { wire } = wireFixture();
  for (const previewId of [
    undefined,
    null,
    "",
    "not-a-uuid",
    "x".repeat(1000),
  ]) {
    assert.throws(() => parseRecoveryPreview({ ...wire, previewId }, identity));
  }
  const fixture = await clientFixture();
  try {
    const snapshot = await actions.previewCloudRecovery(session.id);
    const confirmation = confirmRecoverySnapshot(
      snapshot,
      snapshot.preview.backups[0].generation,
      true,
    );
    assert.ok(Object.isFrozen(snapshot.preview));
    assert.ok(Object.isFrozen(confirmation.nativeRequest));
    assert.ok(Object.isFrozen(confirmation.nativeRequest.request));
    assert.deepEqual(Object.keys(confirmation.nativeRequest).sort(), [
      "conversationId",
      "executionExpiresAt",
      "previewId",
      "request",
      "sourceRevision",
      "taskId",
    ]);
    assert.throws(() => {
      confirmation.nativeRequest.previewId = crypto.randomUUID();
    });
    assert.ok(await actions.requestCloudRecovery(session.id, confirmation));
    assert.deepEqual(fixture.mock.posts, [confirmation.request]);
    assert.equal(fixture.mock.receipts.length, 1);
    assert.deepEqual(Object.keys(fixture.mock.posts[0]).sort(), [
      "expectedContentHash",
      "expectedLastSeq",
      "expectedRevision",
      "generation",
    ]);
    assert.ok(
      !JSON.stringify(confirmation.nativeRequest).includes("idempotency"),
    );
  } finally {
    fixture.cleanup();
  }
});
