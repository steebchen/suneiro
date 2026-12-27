import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { createServer } from "vite";

// Mac app: a chat keeps the errors it got, also those from when the core named the service behind Suneiro Cloud. No screen shows that name.
const win = new Window({ url: "http://localhost/", width: 1440, height: 900 });
for (const name of ["document", "localStorage", "sessionStorage", "HTMLElement", "Element", "Node", "Event", "KeyboardEvent", "MouseEvent", "MutationObserver", "ResizeObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "innerWidth", "innerHeight"])
  Object.defineProperty(globalThis, name, { value: typeof win[name] === "function" && /^[a-z]/.test(name) ? win[name].bind(win) : win[name], configurable: true, writable: true });
globalThis.window = win;
globalThis.CSS ??= {};
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
win.document.hasFocus = () => true;
win.HTMLElement.prototype.scrollIntoView ??= () => {};
// Without a size the virtual transcript has no rows.
for (const [name, large, small] of [["offsetHeight", 5000, 40], ["offsetWidth", 800, 800]])
  Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, get() { return /overflow/.test(this.className) ? large : small; } });

const server = await createServer({ root: fileURLToPath(new URL("../..", import.meta.url)), logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
test.after(async () => {
  await server.close();
  await win.happyDOM.close();
});
const load = (path) => server.ssrLoadModule(path);
const [{ setTransport }, { setPlatform }] = await Promise.all(["/src/lib/transport.ts", "/src/lib/platform.ts"].map(load));

const core = { emit: null, path: "", history: [], account: {}, refuse: {} };
const COMMANDS = {
  session_accounts: () => ({}),
  get_settings: () => ({ theme: "system", loadout: [], enabledAgents: ["claude"], opencodeModels: [] }),
  chrome_info: () => ({ available: false, extensionUrl: null, status: null }),
  list_repos: () => [{ id: "repo", name: "octo/hello", path: "/tmp/hello", defaultBranch: "main" }],
  list_workspaces: () => [{ id: "ws", repoId: "repo", name: "Oslo", branch: "main", baseBranch: "main", path: core.path, status: "ready", createdAt: 1, title: "", archivedAt: null, unread: false }],
  list_sessions: () => [{ id: "chat", workspaceId: "ws", agentId: "claude", acpSessionId: null, title: "", createdAt: 1, model: null, effort: null, parentSessionId: null }],
  session_events: () => core.history,
  cloud_config: () => ({ endpoint: "https://cloud.test" }),
  cloud_account: () => ({ configured: true, endpoint: "https://cloud.test", connected: true, subject: "user_1", notice: null, error: null, ...core.account }),
  cloud_capabilities: () => ({
    schemaVersion: 1,
    agents: [{ family: "claude", available: true, models: ["m"] }],
    features: { events: true, providerConnections: true, workspaceReview: true, workspaceCommands: true, publicRepositories: true },
    auth: { nativeOwner: true, capabilities: ["repositories:write", "workspace:write"] },
  }),
  cloud_connections: () => ({ connections: [], agents: [] }),
  cloud_repository_access: () => ({ available: true, status: "available", reason: null, repositoryUrl: "https://github.com/octo/hello" }),
  supervision_inbox: () => [],
};
setTransport({
  kind: "tauri",
  subscribe: async (listener) => void (core.emit = listener),
  stream: async () => {},
  invoke: async (command, args) => {
    // Tauri rejects with a plain string.
    if (core.refuse[command]) throw core.refuse[command];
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
const { usePlanStore } = await load("/src/lib/plans.ts");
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
/** Everything on the page that a person reads, hovers or hears. */
const said = () => [doc.body.textContent, ...[...doc.querySelectorAll("*")].flatMap((el) => ["title", "aria-label", "alt", "placeholder"].map((name) => el.getAttribute(name) ?? ""))].filter(Boolean).join("\n");
const unnamed = (where) => assert.doesNotMatch(said(), /phantom|\bploy\b|\bboat\b/i, where);
const toast = () => useStore.getState().toast?.text;

const run = async ({ path = "phantom://task", history = [], account = {}, refuse = {} }, body) => {
  Object.assign(core, { path, account, refuse, history: history.map((event, i) => ({ sessionId: "chat", ...(path.startsWith("phantom:") ? { cloudSeq: i + 1 } : {}), ...event })) });
  usePlanStore.getState().reset();
  useStore.setState(initial, true);
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const ui = createRoot(container);
  try {
    await act(async () => ui.render(createElement(App)));
    await until("the app", () => useStore.getState().ready);
    await act(async () => actions.selectWorkspace("ws"));
    await until("the chat", () => useStore.getState().views.chat?.loaded);
    await settle(20);
    await body();
  } finally {
    await act(async () => ui.unmount());
    container.remove();
  }
};
const asked = { type: "userMessage", text: "Fix it", ts: 1 };
const failed = (error) => ({ type: "sessionState", state: "error", error });

for (const [stored, shown] of [
  ["Phantom http_error (HTTP 409); command was not retried", "Suneiro Cloud refused this (http_error, HTTP 409); it was not retried."],
  ["Phantom execution_allocation_ending (HTTP 409); This task ends soon. Command was not retried.", "Suneiro Cloud refused this (execution_allocation_ending, HTTP 409); This task ends soon. It was not retried."],
  ["New cloud tasks are paused (Phantom admission_paused, HTTP 409); the command was not accepted.", "New cloud tasks are paused (Suneiro Cloud admission_paused, HTTP 409); the command was not accepted."],
  ["Verify your email address (check your inbox for the Ploy link), then sign in again (Phantom email_verification_required, HTTP 403); the command was not accepted.", "Verify your email address (check your inbox for the link), then sign in again (Suneiro Cloud email_verification_required, HTTP 403); the command was not accepted."],
])
  test(`stored in a cloud chat: ${stored.slice(0, 50)}`, () =>
    run({ history: [asked, failed(stored)] }, async () => {
      await until("shown", () => said().includes(shown));
      unnamed("the chat");
    }));

test("a stored refusal still has its own notice, whichever name it was written with", async () => {
  for (const name of ["Phantom", "Suneiro Cloud"])
    for (const [code, words, notice] of [
      ["plan_required", "Suneiro Cloud needs an active plan", /plan/i],
      ["plan_limit_reached", "Your plan runs 1 cloud task at a time; wait for it to finish", /Your plan runs 1 cloud task at a time; wait for it to finish\./],
      ["cloud_invite_required", "Suneiro Cloud access is not open for this account yet", /isn't open for/],
    ])
      await run({ history: [asked, failed(`${words} (${name} ${code}, HTTP 402); the command was not accepted.`)] }, async () => {
        await until(`${name} ${code}`, () => notice.test(text($("main"))));
        assert.doesNotMatch(text($("main")), /HTTP 402|not accepted/, `${name} ${code}: the notice, not the error`);
        unnamed(code);
      });
});

test("what an agent on this Mac says stays as it is", () =>
  run({ path: "/Users/dev/oslo", history: [asked, failed("Phantom http_error (HTTP 409); command was not retried")] }, async () => {
    await until("shown", () => /Phantom http_error \(HTTP 409\); command was not retried/.test(said()));
  }));

test("an action that the cloud refuses, in the message at the edge of the window", () =>
  run({}, async () => {
    for (const [stored, shown] of [
      ["Phantom http_error (HTTP 404); command was not retried", "Suneiro Cloud refused this (http_error, HTTP 404); it was not retried."],
      ["New cloud tasks are paused (Phantom admission_paused, HTTP 409); the command was not accepted.", "New cloud tasks are paused (Suneiro Cloud admission_paused, HTTP 409); the command was not accepted."],
    ]) {
      core.refuse = { archive_workspace: stored };
      await act(() => actions.archiveWorkspace("ws"));
      await until("told", () => toast());
      assert.equal(toast(), shown);
      unnamed("the toast");
      useStore.setState({ toast: null });
    }
  }));

test("the cloud settings: the key form, the provider's consent, and both errors", () =>
  run({ account: { error: "Phantom rejected this tenant key (HTTP 403)" }, refuse: { cloud_connect_key: "Phantom rejected this tenant key (HTTP 401)" } }, async () => {
    await act(async () => actions.openSettings(true));
    await until("the settings", () => /I authorize/.test(said()));
    assert.match(text(doc.body), /I authorize Suneiro Cloud to store this provider API key encrypted and use it for my cloud tasks\./);
    assert.match(text(doc.body), /Use a tenant-scoped Suneiro Cloud service key\. Credentials are kept in the system keyring, never browser storage\./);
    assert.match(text(doc.body), /Suneiro Cloud rejected this key \(HTTP 403\)/);
    unnamed("the settings");
    const input = [...doc.querySelectorAll('input[type="password"]')].find((el) => /key/i.test(`${el.placeholder} ${el.getAttribute("aria-label")}`) && /Manual connection/.test(el.closest("details")?.textContent ?? ""));
    await act(async () => {
      Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value").set.call(input, "wrong");
      input.dispatchEvent(new win.Event("input", { bubbles: true }));
    });
    await act(async () => void input.form.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true })));
    await until("told", () => /Suneiro Cloud rejected this key \(HTTP 401\)/.test(said()));
    unnamed("a key that isn't taken");
  }));

test("a refused change of the files, and a lost connection", () =>
  run({ history: [asked], refuse: { cloud_workspace_state: "Phantom http_error (HTTP 409); command was not retried" } }, async () => {
    await act(async () => core.emit([{ sessionId: "chat", type: "cloudConnection", connected: false, error: "Invalid Phantom event envelope" }]));
    await until("lost", () => /Cloud connection interrupted/.test(said()));
    assert.match(said(), /Invalid Suneiro Cloud event envelope/);
    unnamed("the connection");
    await act(async () => $('[aria-label="Show changes and terminal"]').click());
    await until("told", () => said().includes("The changes can't be shown right now. Try again in a moment."));
    assert.doesNotMatch(said(), /http_error|not retried/);
    unnamed("the changes");
  }));

test("a branch that only a cloud task is on can still be opened on this Mac", () =>
  run({}, async () => {
    const [cloud] = COMMANDS.list_workspaces();
    COMMANDS.list_branches = () => ["feature/cloud", "feature/mac"].map((name) => ({ name, subject: "", remote: true, updatedAt: 1 }));
    useStore.setState({ workspaces: [{ ...cloud, branch: "feature/cloud" }, { ...cloud, id: "mac", path: "/Users/dev/oslo", branch: "feature/mac" }] });
    const { NewWorkspaceDialog } = await load("/src/components/NewWorkspaceDialog.tsx");
    const dialog = doc.body.appendChild(doc.createElement("div"));
    const root = createRoot(dialog);
    await act(async () => root.render(createElement(NewWorkspaceDialog, { repoId: "repo", onClose: () => {}, initialLocation: "local" })));
    const listed = () => text(dialog);
    await until("the branches", () => /feature\//.test(listed()));
    assert.match(listed(), /feature\/cloud/);
    assert.doesNotMatch(listed(), /feature\/mac/, "that one has a checkout already");
    await act(async () => root.unmount());
    dialog.remove();
  }));

test("no sentence about saved changes, and no name of a downloaded patch, says who is behind it", async () => {
  const { SAVED, patchName } = await load("/src/lib/savedChanges.ts");
  const texts = [...Object.values(SAVED).map((x) => (typeof x === "function" ? x("3:35 PM") : x)), patchName("0a1b2c3d-0000-4000-8000-000000000001")];
  assert.ok(texts.length >= 13);
  for (const x of texts) assert.doesNotMatch(x, /phantom|ploy|\bboat\b|runner|sandbox|artifact/i, x);
  assert.equal(texts.at(-1), "suneiro-changes-0a1b2c3d.patch");
});
