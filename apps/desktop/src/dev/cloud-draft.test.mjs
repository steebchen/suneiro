import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { api } from "../lib/api.ts";
import { actions, useStore } from "../lib/store.ts";

const workspace = {
  id: "cloud-draft",
  repoId: "repo",
  path: "phantom://test/draft",
  name: "Draft",
  branch: "draft",
  baseBranch: "main",
  status: "ready",
  createdAt: 1,
  title: "",
  archivedAt: null,
  unread: false,
};
const primary = {
  id: "primary",
  workspaceId: workspace.id,
  agentId: "claude",
  model: "light-a",
  effort: null,
  title: "",
  acpSessionId: null,
  parentSessionId: "parent",
  createdAt: 1,
};
const child = { ...primary, id: "child", parentSessionId: primary.id };
const view = {
  transcript: {
    items: [
      {
        kind: "assistant",
        key: "existing",
        text: "client history must not be replaced",
      },
    ],
    toolIndex: {},
    planIndex: null,
    usage: null,
    seq: 1,
  },
  state: "idle",
  error: null,
  config: [],
  capabilities: null,
  cloudConnection: null,
  permissions: [],
  questions: [],
  loaded: true,
  unread: false,
  plan: false,
  queued: [],
  queueHeld: false,
  commands: [],
};

test("draft agent reconfiguration preserves session, hierarchy, view and transcript identities", async () => {
  const saved = useStore.getState(),
    original = { ...api };
  const changed = { ...primary, agentId: "codex", model: "light-b" };
  const calls = [];
  useStore.setState({
    ready: true,
    workspaces: [workspace],
    sessions: { [workspace.id]: [primary, child] },
    views: { [primary.id]: view },
    selectedSession: { [workspace.id]: primary.id },
  });
  const before = useStore.getState();
  api.configureCloudSession = async (...args) => {
    calls.push(args);
    return changed;
  };
  api.sendPrompt =
    api.createSession =
    api.createChildSession =
    api.createRelatedCloudWorkspace =
      async () => {
        throw Error("must not start inference or replace a task");
      };
  try {
    const result = await actions.configureCloudSession(
      primary.id,
      "codex",
      "light-b",
      null,
    );
    const after = useStore.getState();
    assert.deepEqual(calls, [[primary.id, "codex", "light-b", null]]);
    assert.equal(result.id, primary.id);
    assert.equal(after.sessions[workspace.id][0].parentSessionId, "parent");
    assert.equal(after.sessions[workspace.id][1], child);
    assert.equal(after.sessions[workspace.id].length, 2);
    assert.equal(after.views, before.views);
    assert.equal(after.views[primary.id], view);
    assert.equal(after.views[primary.id].transcript, view.transcript);
    assert.equal(after.selectedSession, before.selectedSession);
    assert.equal(after.workspaces, before.workspaces);
  } finally {
    Object.assign(api, original);
    useStore.setState(saved, true);
  }
});

test("an empty client transcript does not prove a draft; native rejection has no fallback", async () => {
  const saved = useStore.getState(),
    original = { ...api };
  const calls = [];
  useStore.setState({
    ready: true,
    workspaces: [workspace],
    sessions: { [workspace.id]: [primary] },
    views: {
      [primary.id]: { ...view, transcript: { ...view.transcript, items: [] } },
    },
  });
  const before = useStore.getState();
  api.configureCloudSession = async (...args) => {
    calls.push(args);
    throw Error("Task creation is pending or the cloud task already started");
  };
  api.sendPrompt =
    api.createSession =
    api.createChildSession =
    api.createRelatedCloudWorkspace =
      async () => {
        calls.push("forbidden fallback");
        throw Error("must not start or replace a task");
      };
  try {
    assert.equal(
      await actions.configureCloudSession(primary.id, "codex", "light-b", null),
      undefined,
    );
    assert.deepEqual(calls, [[primary.id, "codex", "light-b", null]]);
    assert.equal(useStore.getState().sessions, before.sessions);
    assert.equal(useStore.getState().views, before.views);
    assert.equal(useStore.getState().workspaces, before.workspaces);
  } finally {
    Object.assign(api, original);
    useStore.setState(saved, true);
  }
});

test("cloud picker renders all advertised families and lets native Core decide draft eligibility", () => {
  const source = readFileSync(
    new URL("../components/ModelPicker.tsx", import.meta.url),
    "utf8",
  );
  const picker = source.slice(source.indexOf("function CloudModelPicker"));
  assert.ok(picker.includes("Object.entries(catalogs)"));
  assert.ok(picker.includes("<optgroup"));
  assert.ok(picker.includes("actions.configureCloudSession"));
  assert.ok(!picker.includes("transcript"));
  assert.ok(!picker.includes("createRelated"));
  assert.ok(!picker.includes("createSession("));
});

test("draft reconfiguration API forwards metadata only to the same-session native command", async () => {
  const original = globalThis.window;
  const calls = [];
  globalThis.window = {
    __TAURI_INTERNALS__: {
      invoke: async (command, args) => {
        calls.push({ command, args });
        return {
          ...primary,
          agentId: args.agentId,
          model: args.model,
          effort: args.effort,
        };
      },
    },
  };
  try {
    const changed = await api.configureCloudSession(
      primary.id,
      "codex",
      "light-b",
      null,
    );
    assert.equal(changed.id, primary.id);
    assert.deepEqual(calls, [
      {
        command: "configure_cloud_session",
        args: {
          sessionId: primary.id,
          agentId: "codex",
          model: "light-b",
          effort: null,
        },
      },
    ]);
  } finally {
    globalThis.window = original;
  }
});
