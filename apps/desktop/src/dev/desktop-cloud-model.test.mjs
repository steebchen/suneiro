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
/** The core, with one cloud task that hasn't started, or has (`started`). `send`: what comes of a message that passed the core's own check. */
const core = { calls: [], models: [LUNA, ASTRA], emit: null, answer: null, session: null, started: false, send: null };
const workspace = { id: "ws", repoId: "repo", name: "Cloud", branch: "main", baseBranch: "main", path: "phantom://ws", status: "ready", createdAt: 1, title: "", archivedAt: null, unread: false };
const config = () => ({ type: "sessionConfig", sessionId: "chat", configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: core.session.model, options: core.models.map((value) => ({ value, name: value })) }] });
const COMMANDS = {
  session_accounts: () => ({}),
  get_settings: () => ({ theme: "system", loadout: [], enabledAgents: ["codex"], opencodeModels: [] }),
  chrome_info: () => ({ available: false, extensionUrl: null, status: null }),
  supervision_inbox: () => [],
  usage: () => [],
  list_repos: () => [{ id: "repo", name: "octo/hello", path: "/tmp/hello", defaultBranch: "main" }],
  list_workspaces: () => [workspace],
  list_sessions: () => [core.session],
  session_events: () => [],
  cloud_account: () => ({ configured: true, endpoint: "https://cloud.test", connected: true, subject: "user_1", notice: null }),
  cloud_capabilities: () => ({ schemaVersion: 1, agents: [{ family: "codex", available: true, images: true, models: [...core.models], modelDetails: [{ id: LUNA, name: "GPT-6 Luna" }, { id: ASTRA, name: "GPT-6 Astra" }] }], features: { events: true } }),
  connect_session: () => core.emit([config(), { type: "cloudConnection", sessionId: "chat", connected: true, error: null, ...(core.started ? { taskId: "task" } : {}) }, { type: "sessionCapabilities", sessionId: "chat", capabilities: { steering: false, images: true, resume: false, load: false } }, { type: "sessionState", sessionId: "chat", state: "idle", error: null }]),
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
    await core.send?.();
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
const run = async (body, started = false) => {
  Object.assign(core, { calls: [], models: [LUNA, ASTRA], answer: null, started, send: null, session: { id: "chat", workspaceId: "ws", agentId: "codex", acpSessionId: null, title: "", createdAt: 1, model: LUNA, effort: null, parentSessionId: null } });
  useStore.setState(initial, true);
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const ui = createRoot(container);
  try {
    await act(async () => ui.render(createElement(App)));
    await until("the app", () => useStore.getState().ready);
    await act(async () => actions.selectWorkspace("ws"));
    await until("the choice", () => (started ? useStore.getState().views.chat?.cloudConnection?.taskId && $("main [data-cloud-model]") : picker()));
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

// ---- The server refuses the model: it left the list after the core had read it, or is on it still ----

/** What the core passes on then: a_model_that_is_not_offered_any_more_is_named_by_its_code_and_nothing_else_is_tried in cloud/send_tests.rs. */
const refuses = (then = () => {}) => (core.send = async () => {
  then();
  throw { outcome: "refused", message: "Suneiro Cloud refused this (unsupported_model, HTTP 400); it was not retried." };
});
const notice = () => text($("main [data-model-notice]"));
const toasted = () => useStore.getState().toast?.text ?? null;
const events = (...all) => act(async () => core.emit(all.map((e) => ({ sessionId: "chat", ...e }))));
const state = (name) => ({ type: "sessionState", state: name, error: null });
/** Nowhere on the screen are words or codes of the server or the core. */
const plain = () => assert.doesNotMatch(text(doc.body), /HTTP|unsupported|_error|refused|retried|advertised|\b400\b/);
const SAID = { false: "GPT-6 Luna is no longer offered in Suneiro Cloud. Choose another model.", true: "GPT-6 Luna is no longer offered in Suneiro Cloud. Start a new task to go on." };

for (const started of [false, true])
  for (const listed of [false, true])
    test(`the server refuses the model of a ${started ? "started" : "new"} task, and ${listed ? "still lists it" : "the list says so, too"}: the web's sentence, and the text is back`, () =>
      run(async () => {
        const image = "/data/attachments/a.png";
        await act(async () => actions.setAttachments("chat", [image]));
        await type("Fix it");
        refuses(() => listed || (core.models = [ASTRA]));
        await enter();
        await until("the sentence", () => (listed ? toasted() : notice()));
        assert.equal(listed ? toasted() : notice(), SAID[started]);
        assert.equal(listed ? notice() : toasted(), null, "said once");
        plain();
        assert.equal(composer().value, "Fix it");
        assert.deepEqual(useStore.getState().attachments.chat, [image]);
        await settle(20);
        assert.equal(calls("send_prompt").length, 1, "no retry");
        assert.deepEqual([calls("configure_cloud_session"), calls("set_config"), core.session.model], [[], [], LUNA], "no other model");
        assert.equal(!!picker(), !started);
      }, started));

test("a message that waited for the turn's end, and the server refuses the model: it waits on, with the same sentence", () =>
  run(async () => {
    await events(state("running"));
    await type("And the docs");
    await enter();
    assert.equal(calls("send_prompt").length, 0);
    refuses();
    await events({ type: "turnEnd", stopReason: "end_turn", ts: 1 }, state("idle"));
    await until("the sentence", toasted);
    assert.equal(toasted(), SAID.true);
    plain();
    assert.equal(text($("[data-queued-text]")), "And the docs");
    await settle(20);
    assert.equal(calls("send_prompt").length, 1, "no retry");
  }, true));

test("a started task whose model is gone: Stop, a new name and the changes go on working", () =>
  run(async () => {
    await type("And the docs");
    refuses(() => (core.models = [ASTRA]));
    await enter();
    await until("the notice", notice);
    await events(state("running"));
    await act(async () => $('button[aria-label="Stop"]').click());
    assert.deepEqual(calls("cancel_prompt"), [{ sessionId: "chat" }]);
    await act(async () => actions.renameWorkspace("ws", "Docs"));
    assert.deepEqual(calls("rename_workspace"), [{ workspaceId: "ws", title: "Docs" }]);
    await act(async () => useStore.setState({ cloudFeatures: { ...useStore.getState().cloudFeatures, savedChanges: true } }));
    await act(async () => $('button[aria-label="Show changes and terminal"]').click());
    await until("the changes", () => calls("cloud_saved_changes").length);
    assert.equal(notice(), SAID.true);
    assert.equal(composer().value, "And the docs");
  }, true));
