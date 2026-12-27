import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { createServer } from "vite";

// Mac app: the model of a cloud task goes to the core as `configure_cloud_session`, which stores it, never as `set_config`, which doesn't.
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

const LUNA = "gpt-6-luna";
const ASTRA = "gpt-6-astra";
/** The core, with one cloud task that hasn't started. */
const core = { calls: [], models: [LUNA, ASTRA], emit: null, answer: null, session: null };
const workspace = { id: "ws", repoId: "repo", name: "Cloud", branch: "main", baseBranch: "main", path: "phantom://ws", status: "ready", createdAt: 1, title: "", archivedAt: null, unread: false };
const config = () => ({ type: "sessionConfig", sessionId: "chat", configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: core.session.model, options: core.models.map((value) => ({ value, name: value })) }] });
const COMMANDS = {
  session_accounts: () => ({}),
  get_settings: () => ({ theme: "system", loadout: [], enabledAgents: ["codex"], opencodeModels: [] }),
  chrome_info: () => ({ available: false, extensionUrl: null, status: null }),
  list_repos: () => [{ id: "repo", name: "octo/hello", path: "/tmp/hello", defaultBranch: "main" }],
  list_workspaces: () => [workspace],
  list_sessions: () => [core.session],
  session_events: () => [],
  cloud_account: () => ({ configured: true, endpoint: "https://cloud.test", connected: true, subject: "user_1", notice: null }),
  cloud_capabilities: () => ({ schemaVersion: 1, agents: [{ family: "codex", available: true, images: true, models: [...core.models], modelDetails: [{ id: LUNA, name: "GPT-6 Luna" }, { id: ASTRA, name: "GPT-6 Astra" }] }], features: { events: true } }),
  connect_session: () => core.emit([config(), { type: "cloudConnection", sessionId: "chat", connected: true, error: null }, { type: "sessionCapabilities", sessionId: "chat", capabilities: { steering: false, images: true, resume: false, load: false } }, { type: "sessionState", sessionId: "chat", state: "idle", error: null }]),
  configure_cloud_session: async ({ agentId, model, effort }) => {
    await core.answer;
    // The words of `configure_draft` in crates/core/src/cloud/draft.rs.
    if (!core.models.includes(model)) throw "Selected model is not advertised for this cloud agent; no fallback was substituted";
    core.session = { ...core.session, agentId, model, effort };
    core.emit([{ type: "sessionChanged", session: core.session }, config()]);
    return core.session;
  },
  // ... and of `new_prompt` in cloud/send.rs.
  send_prompt: async () => {
    if (!core.models.includes(core.session.model)) throw "Selected model is not advertised for this cloud agent";
  },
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
const picker = () => $('main button[aria-label^="Model: "]');
const composer = () => $("[data-composer]");
const calls = (command) => core.calls.filter(([name]) => name === command).map(([, args]) => args);
const type = (value) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value").set.call(composer(), value);
    composer().dispatchEvent(new win.Event("input", { bubbles: true }));
  });
const enter = () => act(async () => void composer().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
const pick = async (name) => {
  await act(async () => picker().click());
  await act(async () => [...doc.querySelectorAll("[role=menuitemradio]")].find((c) => text(c) === name).click());
};
const run = async (body) => {
  Object.assign(core, { calls: [], models: [LUNA, ASTRA], answer: null, session: { id: "chat", workspaceId: "ws", agentId: "codex", acpSessionId: null, title: "", createdAt: 1, model: LUNA, effort: null, parentSessionId: null } });
  useStore.setState(initial, true);
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const ui = createRoot(container);
  try {
    await act(async () => ui.render(createElement(App)));
    await until("the app", () => useStore.getState().ready);
    await act(async () => actions.selectWorkspace("ws"));
    await until("the choice", () => picker());
    await body();
  } finally {
    await act(async () => ui.unmount());
    container.remove();
  }
};

test("a choice of the same agent goes to configure_cloud_session, never to set_config; a message sent at once waits for it", () =>
  run(async () => {
    assert.equal(IS_WEB, false, "the Mac app's build");
    assert.equal(text(picker()), "GPT-6 Luna");
    let store;
    core.answer = new Promise((go) => (store = go));
    await pick("GPT-6 Astra");
    await type("Fix it");
    await enter();
    await settle(20);
    assert.equal(calls("send_prompt").length, 0);
    assert.equal(composer().value, "Fix it");
    await act(async () => store());
    await until("sent", () => calls("send_prompt").length);
    assert.deepEqual(calls("configure_cloud_session"), [{ sessionId: "chat", agentId: "codex", model: ASTRA, effort: null }]);
    assert.deepEqual(calls("set_config"), []);
    assert.equal(calls("send_prompt").length, 1);
    assert.equal(calls("send_prompt")[0].text, "Fix it");
    assert.equal(composer().value, "");
  }));

test("a model that is gone, as only the core knows: the message is back in the text box, and the notice says it instead of the core's words", () =>
  run(async () => {
    await type("Fix it");
    core.models = [ASTRA];
    await enter();
    await until("the notice", () => text($("main [data-model-notice]")) === "GPT-6 Luna is no longer offered in Suneiro Cloud. Choose another model.");
    assert.equal(composer().value, "Fix it");
    assert.doesNotMatch(text(doc.body), /advertised/);
    await pick("GPT-6 Astra");
    await until("chosen", () => !$("main [data-model-notice]"));
    assert.equal(calls("send_prompt").length, 1);
    await enter();
    await until("sent", () => calls("send_prompt").length === 2);
    assert.equal(core.session.model, ASTRA);
  }));
