import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { createServer } from "vite";

// Mac app: private repositories as the GitHub CLI's login sees them. The core's half is crates/core/tests/private_github.rs.
const win = new Window({ url: "http://localhost/", width: 1440, height: 900 });
for (const name of ["document", "localStorage", "sessionStorage", "HTMLElement", "Element", "Node", "Event", "KeyboardEvent", "MouseEvent", "MutationObserver", "ResizeObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"])
  Object.defineProperty(globalThis, name, { value: typeof win[name] === "function" && /^[a-z]/.test(name) ? win[name].bind(win) : win[name], configurable: true, writable: true });
globalThis.window = win;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
win.HTMLElement.prototype.scrollIntoView ??= () => {};
const server = await createServer({ root: fileURLToPath(new URL("../..", import.meta.url)), logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
test.after(async () => {
  await server.close();
  await win.happyDOM.close();
});
const load = (path) => server.ssrLoadModule(path);
const { setTransport } = await load("/src/lib/transport.ts");
const SIGNED_OUT = "You aren't signed in to GitHub on this Mac. Run `gh auth login` in a terminal, then try again.";
const REPO = { id: "repo", name: "api", path: "/tmp/api", defaultBranch: "main" };
const WS = { id: "ws", repoId: "repo", name: "Oslo", branch: "suneiro/oslo", baseBranch: "main", path: "/tmp/oslo", status: "ready", createdAt: 1, title: "", archivedAt: null, unread: false };
let answers = {};
let emit;
const calls = [];
setTransport({
  kind: "tauri",
  subscribe: async (listener) => void (emit = listener),
  stream: async () => {},
  invoke: async (command, args) => {
    calls.push([command, args]);
    return answers[command] ? answers[command](args) : command.startsWith("list_") ? [] : null;
  },
});
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { actions, useStore } = await load("/src/lib/store.ts");
// The store listens to the core, as in the app, whichever test runs.
test.before(async () => {
  answers = { get_settings: () => ({ theme: "system", loadout: [], enabledAgents: [], opencodeModels: [] }) };
  await act(() => actions.init());
});
const doc = win.document;
const said = () => doc.body.textContent.replace(/\s+/g, " ");
const button = (name) => [...doc.querySelectorAll("button")].find((b) => b.textContent.includes(name));
const click = (name) => act(async () => button(name).click());
const refuse = async () => {
  throw SIGNED_OUT;
};
async function until(what, done) {
  for (let i = 0; i < 200; i++) {
    if (done()) return;
    await act(() => new Promise((r) => setTimeout(r, 5)));
  }
  assert.fail(`timed out: ${what}; ${said()}`);
}
async function show(element, replies, check) {
  answers = replies;
  calls.length = 0;
  const at = doc.body.appendChild(doc.createElement("div"));
  const root = createRoot(at);
  await act(async () => root.render(element));
  try {
    await check();
  } finally {
    await act(async () => root.unmount());
    at.remove();
  }
}
const { AddRepoMenu } = await load("/src/components/AddRepoMenu.tsx");
const { NewWorkspaceDialog } = await load("/src/components/NewWorkspaceDialog.tsx");
// All are loaded before the first test: a wait between two lets a filtered run end, and close the window, before the rest is there.
const { PrActions } = await load("/src/components/PrActions.tsx");
const { PrView } = await load("/src/components/PrView.tsx");
const menu = createElement(AddRepoMenu, { trigger: (open) => createElement("button", { onClick: open }, "Add repository") });

test("own and organizations' private repositories are listed, filtered and cloned by a click", () => {
  const row = (name, rest) => ({ name, private: true, canPush: true, archived: false, description: null, ...rest });
  const list = [row("octocat/notes"), row("acme/billing", { canPush: false }), row("octocat/hello", { private: false })];
  return show(menu, { github_repositories: () => list, clone_repo: refuse }, async () => {
    await click("Add repository");
    assert.ok(!calls.some(([command]) => command === "github_repositories"), "GitHub is asked only for this");
    await click("Clone from GitHub");
    await until("the list", () => button("octocat/notes"));
    assert.ok(button("octocat/notes").querySelector('[aria-label="Private"]') && button("octocat/hello").querySelector('[aria-label="Public"]'));
    assert.match(button("acme/billing").textContent, /Read only/);
    const input = doc.querySelector("input");
    await act(async () => {
      Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value").set.call(input, "ACME");
      input.dispatchEvent(new win.Event("input", { bubbles: true }));
    });
    assert.ok(button("acme/billing") && !button("octocat/notes"));
    await click("acme/billing");
    await until("the refusal", () => useStore.getState().toast);
    assert.deepEqual(calls.filter(([command]) => command === "clone_repo"), [["clone_repo", { spec: "acme/billing" }]]);
    assert.ok(button("acme/billing"), "it stays open to try again");
  });
});

test("signed out: the way to sign in is in place of the list, and typing a name still works", () =>
  show(menu, { github_repositories: refuse }, async () => {
    await click("Add repository");
    await click("Clone from GitHub");
    await until("the reason", () => said().includes(SIGNED_OUT));
    assert.ok(doc.querySelector("input") && !doc.querySelector("input").disabled);
  }));

test("branches: those on this Mac at once, then those on GitHub, or why not", async () => {
  useStore.setState({ repos: [REPO], workspaces: [] });
  const branch = (name) => ({ name, subject: "", remote: true, updatedAt: 1 });
  const dialog = createElement(NewWorkspaceDialog, { repoId: "repo", onClose: () => {}, initialLocation: "local" });
  await show(dialog, { list_branches: ({ fetch }) => (fetch ? [branch("known"), branch("pushed-later")] : [branch("known")]) }, async () => {
    await until("both", () => /known.*pushed-later/.test(said()));
    assert.deepEqual(calls.filter(([command]) => command === "list_branches").map(([, args]) => args), [{ repoId: "repo" }, { repoId: "repo", fetch: true }]);
  });
  await show(dialog, { list_branches: ({ fetch }) => (fetch ? refuse() : [branch("known")]) }, async () => {
    await until("the reason", () => said().includes(`Branches as of the last fetch. ${SIGNED_OUT}`));
    assert.ok(button("known"));
  });
});

const PR = { number: 7, url: "https://github.com/acme/api/pull/7", state: "OPEN", title: "Secret plan", isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", statusCheckRollup: [] };
const DETAILS = { pull: { title: PR.title, number: 7, state: "open", html_url: PR.url, body_html: "" }, comments: [], reviews: [], reviewComments: [], checks: [] };
const pullRequest = () => {
  useStore.setState({ workspaces: [WS], sessions: {}, prs: { ws: PR } });
  return createElement("div", null, createElement(PrActions, { workspace: WS }), createElement(PrView, { workspaceId: "ws" }));
};

test("a refused refresh of the page alone, without a poll, takes the pull request away; a lost connection doesn't", async () => {
  let read = () => DETAILS;
  const refresh = () => act(async () => doc.querySelector('[title="Refresh"]').click());
  await show(pullRequest(), { pr_details: () => read(), github_problem: () => SIGNED_OUT }, async () => {
    await until("the pull request", () => button("Merge") && button("Push") && /Secret plan/.test(said()));
    read = async () => {
      throw "error connecting to api.github.com";
    };
    await refresh();
    assert.equal(calls.filter(([command]) => command === "pr_details").length, 2);
    assert.ok(button("Merge") && button("Push") && button("#7") && /Secret plan/.test(said()), "it stays without a connection");
    read = () => ({ refused: SIGNED_OUT });
    await refresh();
    for (const name of ["Merge", "Push", "Create PR", "#7"]) assert.ok(!button(name), name);
    assert.doesNotMatch(said(), /Secret plan/);
    assert.ok(said().includes(SIGNED_OUT) && button("No access to GitHub"));
    assert.ok(!("ws" in useStore.getState().prs));
  });
});

test("access that ends takes the pull request and everything to do with it off the screen", async () => {
  let late;
  let read = () => DETAILS;
  await show(pullRequest(), { pr_details: () => read(), github_problem: () => SIGNED_OUT }, async () => {
    await until("the pull request", () => button("Merge") && button("Push") && /Secret plan/.test(said()));
    // One more question is on its way when access ends, and its answer comes after that.
    read = () => new Promise((resolve) => (late = resolve));
    await act(async () => doc.querySelector('[title="Refresh"]').click());
    read = () => ({ refused: SIGNED_OUT });
    await act(async () => emit([{ type: "workspacePr", workspaceId: "ws", pr: null, refused: true }]));
    await until("why", () => button("No access to GitHub") && said().includes(SIGNED_OUT));
    await act(async () => late(DETAILS));
    for (const name of ["Merge", "Push", "Create PR", "#7"]) assert.ok(!button(name), name);
    assert.doesNotMatch(said(), /Secret plan/);
    read = () => DETAILS;
    await act(async () => emit([{ type: "workspacePr", workspaceId: "ws", pr: PR }]));
    await until("it is back", () => button("Merge") && /Secret plan/.test(said()));
  });
});

test("access that is given again: the page, its buttons and the reason agree, whether the refusal or the poll comes first", async () => {
  const waiting = [];
  const answer = (details) => act(async () => waiting.shift()(details));
  const poll = (title) => act(async () => emit([{ type: "workspacePr", workspaceId: "ws", pr: { ...PR, title } }]));
  const refresh = () => act(async () => doc.querySelector('[title="Refresh"]').click());
  const titled = (title) => ({ ...DETAILS, pull: { ...DETAILS.pull, title } });
  const open = (title, why) => {
    assert.ok(button("Merge") && button("Push") && !button("No access to GitHub"), why);
    assert.ok(said().includes(title), `${why}: ${said()}`);
    assert.ok(!said().includes(SIGNED_OUT), why);
  };
  const closed = (why) => {
    for (const name of ["Merge", "Push", "Create PR", "#7"]) assert.ok(!button(name), `${why}: ${name}`);
    assert.doesNotMatch(said(), /Secret plan|Recovered/, why);
    assert.ok(said().includes(SIGNED_OUT) && button("No access to GitHub"), why);
  };
  await show(pullRequest(), { pr_details: () => new Promise((resolve) => waiting.push(resolve)), github_problem: () => SIGNED_OUT }, async () => {
    await answer(DETAILS);
    open("Secret plan", "at first");

    // The poll first: the refusal that was on its way is out of date.
    await refresh();
    await poll("Recovered");
    await answer({ refused: SIGNED_OUT });
    open("Secret plan", "after the late refusal");
    assert.equal(waiting.length, 1, "it asks again at once");
    await answer(titled("Recovered"));
    open("Recovered", "with the new answer");
    assert.equal(waiting.length, 0);

    // The same, but access ends again: the refusal of the second question has nothing newer to it.
    await refresh();
    await poll("Recovered again");
    await answer({ refused: SIGNED_OUT });
    await answer({ refused: SIGNED_OUT });
    closed("refused after the poll");
    await answer({ refused: SIGNED_OUT });
    closed("and when the page asks once more");

    // The refusal first, then the poll: the reason goes with it, also while the page is still being read.
    await poll("Recovered");
    assert.ok(button("Merge") && !button("No access to GitHub") && !said().includes(SIGNED_OUT));
    await answer(titled("Recovered"));
    open("Recovered", "after the refusal");
    assert.equal(waiting.length, 0);
  });
});

test("a workspace whose pull requests can't be read says why, and asks again", async () => {
  useStore.setState({ workspaces: [WS], prs: {}, sessions: {} });
  const page = createElement(PrActions, { workspace: WS });
  let why = SIGNED_OUT;
  await show(page, { github_problem: () => why }, async () => {
    await until("the reason", () => button("No access to GitHub"));
    assert.equal(button("No access to GitHub").title, SIGNED_OUT);
    assert.ok(!button("Create PR"));
    why = null;
    calls.length = 0;
    await click("No access to GitHub");
    await until("solved", () => !button("No access to GitHub"));
    assert.ok(calls.some(([command]) => command === "refresh_prs"));
    await act(async () => useStore.setState({ prs: { ws: null } }));
    assert.ok(button("Create PR"));
  });
  useStore.setState({ prs: {} });
  await show(page, {}, async () => assert.ok(!button("No access to GitHub"), "a repository that isn't on GitHub"));
});
