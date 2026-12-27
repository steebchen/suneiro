import assert from "node:assert/strict";
import test from "node:test";
import { api } from "../lib/api.ts";
import { actions, useStore } from "../lib/store.ts";
import { isSafeCloudBrowserUrl } from "../lib/cloud.ts";

const session = {
  id: "negotiated",
  workspaceId: "remote-capabilities",
  agentId: "opencode",
  title: "",
  model: "provider/light",
  effort: null,
  parentSessionId: null,
  acpSessionId: null,
  createdAt: 1,
};
const workspace = {
  id: session.workspaceId,
  repoId: "repo",
  path: "phantom://test/task",
  name: "test",
  branch: "task",
  baseBranch: "main",
  status: "ready",
  createdAt: 1,
  title: "",
  archivedAt: null,
  unread: false,
};
const view = {
  transcript: {
    items: [],
    toolIndex: {},
    planIndex: null,
    usage: null,
    seq: 0,
  },
  state: "idle",
  error: null,
  config: [],
  capabilities: { images: false, steering: false, resume: true, load: true },
  cloudConnection: { connected: true, error: null },
  permissions: [],
  questions: [],
  loaded: true,
  unread: false,
  plan: false,
  queued: [],
  queueHeld: false,
  commands: [],
};

test("browser URLs permit HTTPS and loopback only, with no embedded credentials", () => {
  for (const url of [
    "https://cloud.example.com/_ploy/auth/forgot-password",
    "http://127.0.0.1:8787/auth",
    "http://[::1]:8787/auth",
  ])
    assert.equal(isSafeCloudBrowserUrl(url), true, url);
  for (const url of [
    "javascript:alert(1)",
    "file:///tmp/token",
    "https://user:secret@identity.example",
    "http://identity.example/auth",
    "not a URL",
    "https://identity.example/\nauth",
  ])
    assert.equal(isSafeCloudBrowserUrl(url), false, url);
});

test("cloud images are enabled only by actual per-session negotiation and are not stripped", async () => {
  const saved = useStore.getState();
  const original = { ...api };
  const imported = [];
  const prompts = [];
  useStore.setState({
    workspaces: [workspace],
    sessions: { [workspace.id]: [session] },
    views: { [session.id]: view },
    attachments: {},
  });
  api.importAttachment = async (path) => {
    imported.push(path);
    return path;
  };
  api.sendPrompt = async (...args) => {
    prompts.push(args);
  };
  try {
    await actions.attachFiles(session.id, ["/tmp/explicit.png"]);
    assert.equal(imported.length, 0);
    useStore.setState({
      views: {
        [session.id]: {
          ...view,
          capabilities: { ...view.capabilities, images: true },
          queued: [
            { text: "Inspect this image", images: ["/tmp/explicit.png"] },
          ],
        },
      },
    });
    await actions.attachFiles(session.id, ["/tmp/explicit.png"]);
    assert.deepEqual(imported, ["/tmp/explicit.png"]);
    await actions.sendCloudQueued(session.id);
    assert.deepEqual(prompts.map((args) => args.slice(0, 3)), [
      [session.id, "Inspect this image", ["/tmp/explicit.png"]],
    ]);
  } finally {
    Object.assign(api, original);
    useStore.setState(saved, true);
  }
});

test("cloud live steering never falls back to interrupt-and-reprompt when unsupported", async () => {
  const saved = useStore.getState();
  const original = api.steer;
  const queued = { text: "Adjust the ongoing work", images: [] };
  const calls = [];
  useStore.setState({
    workspaces: [workspace],
    sessions: { [workspace.id]: [session] },
    views: { [session.id]: { ...view, state: "running", queued: [queued] } },
  });
  api.steer = async (...args) => {
    calls.push(args);
    return "injected";
  };
  try {
    await actions.steerQueued(session.id, 0);
    assert.equal(calls.length, 0);
    assert.deepEqual(useStore.getState().views[session.id].queued, [queued]);
    useStore.setState({
      views: {
        [session.id]: {
          ...useStore.getState().views[session.id],
          capabilities: { ...view.capabilities, steering: true },
        },
      },
    });
    await actions.steerQueued(session.id, 0);
    assert.deepEqual(calls, [[session.id, queued.text, []]]);
    assert.equal(useStore.getState().views[session.id].queued.length, 0);
  } finally {
    api.steer = original;
    useStore.setState(saved, true);
  }
});

test(
  "related cloud tasks stay disabled unless advertised and never share the checkout",
  testRelatedCloudTasks,
);
async function testRelatedCloudTasks() {
  const saved = useStore.getState();
  const original = { ...api };
  const calls = [];
  const related = {
    ...workspace,
    id: "isolated-related",
    path: "phantom://test/isolated-related",
  };
  const primary = {
    ...session,
    id: "related-primary",
    workspaceId: related.id,
    parentSessionId: session.id,
  };
  useStore.setState({
    workspaces: [workspace],
    sessions: { [workspace.id]: [session] },
    views: { [session.id]: view },
    cloudFeatures: {},
    selectedSession: { [workspace.id]: session.id },
  });
  api.createChildSession = async () => {
    throw Error("must not create another same-workspace cloud chat");
  };
  api.createRelatedCloudWorkspace = async (...args) => {
    calls.push(args);
    return related;
  };
  api.listSessions = async () => [primary];
  api.sessionEvents = async () => [];
  api.connectSession = async () => {};
  try {
    await actions.newRelatedChat(session.id, "child");
    assert.equal(calls.length, 0);
    useStore.setState({ cloudFeatures: { relatedTasks: true } });
    await actions.newRelatedChat(session.id, "child");
    assert.deepEqual(calls, [[session.id, "child"]]);
    assert.equal(useStore.getState().selectedWorkspace, related.id);
    assert.notEqual(
      useStore.getState().sessions[related.id][0].workspaceId,
      session.workspaceId,
    );
    assert.equal(
      useStore.getState().sessions[related.id][0].parentSessionId,
      session.id,
    );
    assert.equal(useStore.getState().sessions[workspace.id].length, 1);
  } finally {
    Object.assign(api, original);
    useStore.setState(saved, true);
  }
}
