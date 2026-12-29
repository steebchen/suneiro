import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { createServer } from "vite";

// Mac app: what a cloud task says before it starts. The warning before the first one, and no Plan where the agent can't plan.
const win = new Window({ url: "http://localhost/", width: 1440, height: 900 });
for (const name of ["document", "localStorage", "sessionStorage", "HTMLElement", "Element", "Node", "Event", "KeyboardEvent", "MouseEvent", "MutationObserver", "ResizeObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "innerWidth", "innerHeight"])
  Object.defineProperty(globalThis, name, { value: typeof win[name] === "function" && /^[a-z]/.test(name) ? win[name].bind(win) : win[name], configurable: true, writable: true });
globalThis.window = win;
globalThis.CSS ??= {};
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
win.document.hasFocus = () => true;
win.HTMLElement.prototype.scrollIntoView ??= () => {};

const server = await createServer({ root: fileURLToPath(new URL("../..", import.meta.url)), logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
test.after(() => server.close());
const load = (path) => server.ssrLoadModule(path);
const [{ setTransport }, { setPlatform, IS_WEB }] = await Promise.all(["/src/lib/transport.ts", "/src/lib/platform.ts"].map(load));

const WARNING = "The agent works without asking you first. It changes files, runs commands and uses the open internet on its own, in a cloud computer. Text hidden in a repository or on a web page can mislead it, so don't give it repositories or messages with secrets in them.";
/** The core, with a cloud task that hasn't started (or has: `started`) and a chat on this Mac. */
const core = { calls: [], emit: null, agent: "codex", started: false, subject: "user_1" };
const workspace = (id, path) => ({ id, repoId: "repo", name: id, branch: "main", baseBranch: "main", path, status: "ready", createdAt: 1, title: "", archivedAt: null, unread: false });
const session = (id, workspaceId) => ({ id, workspaceId, agentId: core.agent, acpSessionId: null, title: "", createdAt: 1, model: "cheap", effort: null, parentSessionId: null });
const COMMANDS = {
  session_accounts: () => ({}),
  get_settings: () => ({ theme: "system", loadout: [], enabledAgents: ["codex", "claude"], opencodeModels: [], planByDefault: false }),
  chrome_info: () => ({ available: false, extensionUrl: null, status: null }),
  supervision_inbox: () => [],
  usage: () => [],
  agent_status: () => [],
  list_repos: () => [{ id: "repo", name: "octo/hello", path: "/tmp/hello", defaultBranch: "main" }],
  list_workspaces: () => [workspace("cloud", "phantom://cloud"), workspace("local", "/tmp/hello/local")],
  list_sessions: ({ workspaceId }) => [session(workspaceId + "-chat", workspaceId)],
  session_events: () => [],
  cloud_account: () => ({ configured: true, endpoint: "https://cloud.test", connected: true, subject: core.subject, notice: null }),
  cloud_config: () => ({ endpoint: "https://cloud.test" }),
  cloud_connections: () => ({ connections: [], agents: [] }),
  cloud_capabilities: () => ({ schemaVersion: 1, agents: ["codex", "claude"].map((family) => ({ family, available: true, images: true, models: ["cheap"] })), features: { events: true } }),
  connect_session: ({ sessionId }) =>
    core.emit([
      ...(sessionId === "cloud-chat" ? [{ type: "cloudConnection", sessionId, connected: true, error: null, ...(core.started ? { taskId: "task" } : {}) }] : []),
      { type: "sessionState", sessionId, state: "idle", error: null },
    ]),
};
setTransport({
  kind: "tauri",
  subscribe: async (listener) => void (core.emit = listener),
  stream: async () => {},
  invoke: async (command, args) => {
    core.calls.push([command, args]);
    return COMMANDS[command] ? COMMANDS[command](args) : command.startsWith("list_") ? [] : null;
  },
});
setPlatform({
  kind: "desktop",
  openUrl: async () => {}, pickDirectory: async () => null, pickFiles: async () => [], pickBlobs: async () => [], confirm: async () => false,
  notify: async () => {}, hasBadge: () => false, setBadgeCount: async () => {}, reportError: async () => {},
  onMenu: () => () => {}, onUpdate: () => () => {}, onFileDrop: () => () => {},
});
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await load("/src/App.tsx");
const { actions, useStore } = await load("/src/lib/store.ts");
const { CommandPalette } = await load("/src/components/CommandPalette.tsx");
const initial = useStore.getState();

const doc = win.document;
const $ = (selector) => doc.querySelector(selector);
const text = (el) => el?.textContent.replace(/\s+/g, " ").trim() ?? null;
const settle = (ms = 0) => act(() => new Promise((r) => setTimeout(r, ms)));
const until = async (what, done) => {
  for (let i = 0; i < 400; i++) {
    if (done()) return;
    await settle(5);
  }
  assert.fail(`timed out: ${what}`);
};
const click = (el) => act(async () => el.click());
const composer = () => $("[data-composer]");
const calls = (command) => core.calls.filter(([name]) => name === command).map(([, args]) => args);
const type = (value) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value").set.call(composer(), value);
    composer().dispatchEvent(new win.Event("input", { bubbles: true }));
  });
const press = (more) => act(async () => void composer().dispatchEvent(new win.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...more })));
const warning = () => text($('main [aria-label="Before your first task"]'));
const button = (name, within = $("main")) => [...within.querySelectorAll("button")].find((b) => text(b) === name);
const plan = () => [...$("main").querySelectorAll("button")].find((b) => /^(Auto|Plan)/.test(text(b)));
const open = async (id) => {
  await act(async () => actions.selectWorkspace(id));
  await until(id, () => composer() && useStore.getState().selectedWorkspace === id && (id === "local" || useStore.getState().views["cloud-chat"]?.cloudConnection?.connected));
  await settle(5);
};
/** The app started anew; what this Mac remembers stays. */
const run = async (more, body) => {
  Object.assign(core, { calls: [], agent: "codex", started: false, subject: "user_1", ...more });
  useStore.setState(initial, true);
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const ui = createRoot(container);
  try {
    await act(async () => ui.render(createElement(App)));
    await until("the app", () => useStore.getState().ready);
    await body();
  } finally {
    await act(async () => ui.unmount());
    container.remove();
  }
};

test("the warning stands above the first cloud task's text box, never above a local one, and blocks nothing", async () => {
  win.localStorage.clear();
  await run({}, async () => {
    assert.equal(IS_WEB, false, "the Mac app's build");
    await open("local");
    assert.equal(warning(), null);
    await open("cloud");
    assert.equal(warning(), WARNING + "I understand");
    await type("Fix it");
    await press({ key: "Enter" });
    await until("sent", () => calls("send_prompt").length === 1);
  });
  await run({ started: true }, async () => {
    await open("cloud");
    assert.equal(warning(), null, "a task that has started");
  });
});

test("confirmed once, it is gone for this account on this Mac, and another account reads it again", async () => {
  win.localStorage.clear();
  await run({}, async () => {
    await open("cloud");
    await act(async () => button("I understand").click());
    assert.equal(warning(), null);
  });
  await run({}, async () => {
    await open("cloud");
    assert.equal(warning(), null, "after a restart");
  });
  await run({ subject: "user_2" }, async () => {
    await open("cloud");
    assert.equal(warning(), WARNING + "I understand");
  });
});

test("Plan is offered where the agent can plan: not for a Codex cloud task, but for Codex on this Mac and for another agent", async () => {
  const offered = async () => {
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const ui = createRoot(container);
    await act(async () => ui.render(createElement(CommandPalette, { onClose: () => {}, onShortcuts: () => {} })));
    const listed = /Switch to (Plan|Auto) mode/.test(text(doc.body));
    await act(async () => ui.unmount());
    container.remove();
    core.calls = [];
    await press({ key: "Tab", shiftKey: true });
    return [!!plan(), listed, calls("set_plan_mode").length];
  };
  for (const [agent, place, expected] of [["codex", "cloud", [false, false, 0]], ["codex", "local", [true, true, 1]], ["claude", "cloud", [true, true, 1]], ["claude", "local", [true, true, 1]]])
    await run({ agent }, async () => {
      await open(place);
      assert.deepEqual(await offered(), expected, `${agent}, ${place}`);
    });
});
