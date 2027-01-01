import assert from "node:assert/strict";
import test from "node:test";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

// Cloud-first desktop, driven through the real store, plan store and screens: where a new
// task runs by default, what blocks Cloud, and what onboarding promises.

// Server rendering reads a store's server snapshot (zustand: its initial state); render the live state instead.
const useSyncExternalStore = React.useSyncExternalStore;
React.useSyncExternalStore = (subscribe, getSnapshot) => useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
const memory = new Map();
globalThis.window ??= globalThis;
globalThis.localStorage = { getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, String(v)), removeItem: (k) => memory.delete(k) };
globalThis.document ??= { documentElement: { dataset: {} }, hidden: false, title: "" };
globalThis.addEventListener ??= () => {};
globalThis.removeEventListener ??= () => {};

const ACTIVE = { planId: "cloud-pro", status: "active", currentPeriodEnd: "2027-02-01T00:00:00.000Z", entitled: true, plansUrl: "https://suneiro.com/pricing" };
const LAPSED = { ...ACTIVE, status: "canceled", entitled: false };
const REPO = { id: "repo-1", name: "octo/hello", path: "/Users/dev/hello", defaultBranch: "main" };

/** The backend the store talks to: one scripted Suneiro Cloud account. */
const cloud = { account: { configured: true, connected: false, endpoint: "https://cloud.test", subject: null, error: null }, plan: ACTIVE, repo: "authorized", refuse: null, calls: [], begun: [], cancelled: [] };
// The real modules through Vite (the screens import assets like the brand mark), as the app loads them.
const server = await createServer({ root: fileURLToPath(new URL("../..", import.meta.url)), logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
test.after(() => server.close());
const load = (path) => server.ssrLoadModule(path);
const { setTransport } = await load("/src/lib/transport.ts");
setTransport({
  kind: "tauri",
  subscribe: async () => {},
  stream: async () => {},
  invoke: async (command, args) => {
    cloud.calls.push(command);
    switch (command) {
      case "cloud_account":
        return { ...cloud.account };
      case "cloud_config":
        return { endpoint: cloud.account.endpoint };
      case "cloud_capabilities": {
        if (!cloud.account.connected) throw new Error("Connect to Suneiro Cloud first.");
        // The answer (or refusal) for the account signed in when the read was sent.
        const refuse = cloud.capabilitiesRefuse;
        const answer = { schemaVersion: 1, agents: [], features: {}, repositoryAccess: {}, ...cloud.onboarding, ...(cloud.plan ? { plan: cloud.plan } : {}) };
        const hold = cloud.hold;
        cloud.hold = null;
        if (hold) await hold;
        if (refuse) throw new Error(refuse);
        return answer;
      }
      case "cloud_repository_access":
        if (cloud.repo === "no-origin") throw new Error("Repository origin is not a supported secret-free remote");
        return cloud.repo === "authorized" ? { available: true, status: "authorized", reason: null } : { available: false, status: "unavailable", reason: "not registered", ...cloud.access };
      case "create_cloud_workspace":
        throw new Error(cloud.refuse ?? "unexpected cloud task");
      case "send_prompt":
        // As Tauri: the core's error as a plain string.
        throw cloud.refuse;
      case "cloud_begin_sign_in":
        cloud.begun.push(args);
        if (cloud.beginRefuse) throw cloud.beginRefuse;
        return { id: `sign-in-${cloud.begun.length}`, url: "https://cloud.test/v1/desktop-auth/authorize?state=s" };
      case "cloud_finish_sign_in":
        return new Promise((resolve, reject) => (cloud.browser = { id: args.id, resolve, reject }));
      case "cloud_cancel_sign_in":
        cloud.cancelled.push(args.id);
        return null;
      case "list_branches":
        return [{ name: "feature/login", subject: "Redesign the login", updatedAt: Date.now(), remote: false }];
      case "open_prs":
        return [];
      default:
        throw new Error(`unscripted command ${command}`);
    }
  },
});
const { actions, useStore } = await load("/src/lib/store.ts");
const { usePlanStore } = await load("/src/lib/plans.ts");
const { useRepoAccess, rememberLocation, canStart, cloudReadiness, LOCATION_LABEL, LOCATION_HINT } = await load("/src/lib/taskLocation.ts");
const { checkRepoAccess } = await load("/src/lib/cloudReadiness.ts");
const { NewTaskDialog, CloudSettings } = await load("/src/components/CloudSettings.tsx");
const { NewWorkspaceDialog } = await load("/src/components/NewWorkspaceDialog.tsx");
const { Welcome, cloudPoints } = await load("/src/components/Welcome.tsx");
const { CloudMovedNote } = await load("/src/components/Sidebar.tsx");
const { LocationTag } = await load("/src/components/LocationTag.tsx");
const { PlanStatus, CloudAccessPendingNotice, CloudPlan, refreshPlan } = await load("/src/components/Paywall.tsx");
// As after `init` (events are buffered until the store is ready).
useStore.setState({ ready: true, repos: [REPO] });

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
async function signIn(subject = "dev@example.com") {
  cloud.account = { ...cloud.account, connected: true, subject };
  await actions.refreshCloudAccount();
  await actions.loadCloudCatalogs();
  await checkRepoAccess(REPO.id);
  await settle();
}
async function signOut() {
  cloud.account = { ...cloud.account, connected: false, subject: null };
  await actions.refreshCloudAccount();
  await settle();
}
/** A fresh device and account: nothing remembered, nothing refused. */
async function reset({ plan = ACTIVE, repo = "authorized" } = {}) {
  memory.clear();
  cloud.plan = plan;
  cloud.repo = repo;
  cloud.refuse = null;
  cloud.capabilitiesRefuse = null;
  cloud.onboarding = null;
  cloud.access = null;
  cloud.hold = null;
  await signOut();
}

/** What a dialog shows: which location is selected, the Cloud reason, and whether Start is enabled. */
function read(html) {
  const [cloudChecked, localChecked] = [...html.matchAll(/role="radio" aria-checked="(true|false)"/g)].map((m) => m[1] === "true");
  const reason = html.match(/data-testid="cloud-reason"[^>]*>(.*?)<\/(span|p)>/)?.[1]?.replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'") ?? null;
  const label = html.match(/Start in Cloud|Start on this Mac/)?.[0] ?? null;
  const tag = label ? html.slice(html.lastIndexOf("<button", html.indexOf(label)), html.indexOf(">", html.lastIndexOf("<button", html.indexOf(label)))) : null;
  return { selected: cloudChecked ? "cloud" : localChecked ? "local" : null, reason, start: label, startEnabled: tag ? !/ disabled=""/.test(tag) : null };
}
const newTask = () => read(renderToStaticMarkup(createElement(NewTaskDialog, { repoId: REPO.id, onClose: () => {} })));
const newFrom = () => read(renderToStaticMarkup(createElement(NewWorkspaceDialog, { repoId: REPO.id, onClose: () => {} })));
const welcome = (props = {}) => renderToStaticMarkup(createElement(Welcome, props));

/** As in the core (`cloud/endpoint.rs`). */
const MOVED = "Suneiro Cloud has moved, and accounts from the earlier version don't work here. Sign in with your app.suneiro.com account, or create one. Earlier Cloud chats are no longer listed; agents and chats on your Mac are unchanged.";

test("someone moved off the previous deployment reads why once, and signing in clears it", async () => {
  await reset();
  const note = () => renderToStaticMarkup(createElement(CloudMovedNote));
  assert.equal(note(), "", "nobody else sees it");
  cloud.account = { ...cloud.account, notice: MOVED };
  await actions.refreshCloudAccount();
  assert.match(note(), /role="note".*Sign in with your app\.suneiro\.com account, or create one\..*Got it/);
  assert.match(renderToStaticMarkup(createElement(CloudSettings)), /data-testid="cloud-notice"/);
  memory.set("suneiro.cloudMovedDismissed", "1");
  assert.equal(note(), "", "dismissed for good");
  memory.clear();
  cloud.account = { ...cloud.account, notice: null };
  await signIn();
  assert.equal(note(), "");
});

test("signed in with an active plan and a reachable repository: Cloud is the default and can start", async () => {
  await reset();
  await signIn();
  assert.equal(usePlanStore.getState().load, "loaded", "loadCloudCatalogs reads the plan");
  assert.deepEqual(newTask(), { selected: "cloud", reason: null, start: "Start in Cloud", startEnabled: true });
  assert.equal(newFrom().selected, "cloud");
  assert.match(welcome(), /Add a repository to start a Cloud task/);
});

test("signed out: This Mac is the default, Cloud says why, and local work starts right away", async () => {
  await reset();
  rememberLocation("cloud");
  const dialog = newTask();
  assert.deepEqual(dialog, { selected: "local", reason: "Sign in to Suneiro Cloud to run tasks there.", start: "Start on this Mac", startEnabled: true });
  assert.equal(newFrom().selected, "local");
  assert.match(welcome(), /Create an account/);
  assert.ok(!cloud.calls.includes("create_cloud_workspace"));
});

test("plan lapsed: This Mac by default even after choosing Cloud last time, and Cloud is blocked", async () => {
  await reset({ plan: LAPSED });
  rememberLocation("cloud");
  await signIn();
  assert.equal(usePlanStore.getState().required, true);
  const dialog = newTask();
  assert.equal(dialog.selected, "local", "the remembered Cloud choice never lands on a refusal");
  assert.equal(dialog.reason, "This account needs a Cloud plan to start tasks there.");
  assert.equal(newFrom().selected, "local");
  const readiness = cloudReadiness({ connected: true, plan: usePlanStore.getState().current, planRequired: true, inviteRequired: false, planLoad: "loaded", repo: { state: "authorized" } });
  assert.equal(canStart("cloud", readiness, true), false, "picking Cloud does not start a task the cloud refuses");
  assert.equal(canStart("local", readiness, true), true);
  const html = welcome();
  assert.doesNotMatch(html, /start a Cloud task/);
  assert.match(html, /Cloud needs an active plan/);
});

test("invite required: a refused Cloud task blocks Cloud until sign-out, without promising an email", async () => {
  await reset();
  await signIn();
  cloud.refuse = "Suneiro Cloud isn't open yet (Phantom cloud_invite_required, HTTP 403)";
  await actions.createWorkspace(REPO.id, "cloud");
  assert.equal(usePlanStore.getState().inviteRequired, true, "the store learns the refusal");
  rememberLocation("cloud");
  const dialog = newTask();
  assert.equal(dialog.selected, "local");
  assert.equal(dialog.reason, "Suneiro Cloud isn't open for this account yet.");
  const html = welcome();
  assert.match(html, /isn(’|'|&#x27;)t open for this account yet/);
  assert.doesNotMatch(html, /start a Cloud task/);
  assert.doesNotMatch(renderToStaticMarkup(createElement(CloudAccessPendingNotice)), /email/i);
  await signOut();
  assert.equal(usePlanStore.getState().inviteRequired, false, "sign-out forgets the refusal");
  assert.deepEqual(useRepoAccess.getState().access, {}, "and the repository answers");
});

test("no plan advertised or repository unreachable: Cloud is never the default", async () => {
  await reset({ plan: null });
  await signIn();
  assert.equal(usePlanStore.getState().current, null);
  let dialog = newTask();
  assert.equal(dialog.selected, "local");
  assert.equal(dialog.reason, "Suneiro Cloud hasn't confirmed that this account can start tasks.");
  assert.equal(dialog.startEnabled, true);
  assert.doesNotMatch(welcome(), /start a Cloud task/);

  await reset({ repo: "denied" });
  await signIn();
  dialog = newTask();
  assert.equal(dialog.selected, "local");
  assert.equal(dialog.reason, "Suneiro Cloud can't reach this repository yet.");

  await reset({ repo: "no-origin" });
  await signIn();
  assert.match(newTask().reason, /no GitHub origin/);
});

test("the remembered choice: This Mac stays This Mac, Cloud returns once Cloud is ready", async () => {
  await reset();
  await signIn();
  rememberLocation("local");
  assert.equal(newTask().selected, "local");
  assert.equal(newFrom().selected, "local");
  rememberLocation("cloud");
  assert.equal(newTask().selected, "cloud");
});

test("account switch and sign-out reset the plan store; a new sign-in reads it again", async () => {
  await reset({ plan: LAPSED });
  await signIn("a@example.com");
  assert.equal(usePlanStore.getState().required, true);
  cloud.plan = ACTIVE;
  cloud.account = { ...cloud.account, subject: "b@example.com" };
  await actions.refreshCloudAccount();
  await settle();
  await settle();
  assert.equal(usePlanStore.getState().required, false, "another account's lapsed plan is not carried over");
  assert.equal(usePlanStore.getState().current?.status, "active");
  await signOut();
  assert.deepEqual({ current: usePlanStore.getState().current, required: usePlanStore.getState().required, load: usePlanStore.getState().load }, { current: null, required: false, load: "idle" });
});

test("while Cloud is still being checked, the dialog waits instead of starting somewhere else", async () => {
  await reset();
  cloud.account = { ...cloud.account, connected: true, subject: "dev@example.com" };
  await actions.refreshCloudAccount();
  useRepoAccess.getState().reset();
  usePlanStore.setState({ load: "loading" });
  const dialog = newTask();
  assert.equal(dialog.reason, "Checking Suneiro Cloud…");
  assert.equal(dialog.startEnabled, false);
  assert.equal(canStart("local", cloudReadiness({ connected: true, plan: null, planRequired: false, inviteRequired: false, planLoad: "loading" }), true), true, "one click on This Mac starts right away");
});

test("onboarding only names the clients that work today", () => {
  assert.deepEqual(cloudPoints({ web: false, iphone: false }), ["Tasks run in Suneiro Cloud and keep going when your Mac sleeps", "Follow them and send the next message from this Mac", "Needs a Suneiro account and a Cloud plan"]);
  assert.match(cloudPoints({ web: true, iphone: true })[1], /from this Mac, the web or your iPhone/);
  assert.match(cloudPoints({ web: false, iphone: true })[1], /from this Mac, your iPhone$/);
  const html = welcome();
  assert.doesNotMatch(html, /iPhone|the web/, "this build promises neither");
});

test("onboarding says which agents run where", () => {
  const html = welcome();
  assert.match(html, /gpt-6-luna in Suneiro Cloud, or Claude Code, Codex and OpenCode on your Mac\./);
  assert.doesNotMatch(html, /OpenCode[^<]*Suneiro Cloud/);
});

test("the desktop says an account limit in plain words, without a paywall", async () => {
  await reset();
  await signIn();
  const before = useStore.getState();
  useStore.setState({ workspaces: [{ id: "limit", repoId: REPO.id, path: "phantom://limit", status: "ready", title: "" }], sessions: { limit: [{ id: "limit-1", workspaceId: "limit", agentId: "codex", parentSessionId: null }] }, views: { "limit-1": { state: "disconnected", queued: [], capabilities: {} } } });
  try {
    cloud.refuse = "You already run as many cloud tasks as you can at once. Wait for one to finish, or stop one (Phantom concurrency_limit, HTTP 429); the command was not accepted.";
    await actions.send("limit-1", "Fix the login", []);
    const { toast, drafts } = useStore.getState();
    assert.equal(toast?.text, "You already run as many cloud tasks as you can at once. Wait for one to finish, or stop one.");
    assert.equal(drafts["limit-1"], "Fix the login");
    assert.equal(usePlanStore.getState().limitReached, null);
  } finally {
    useStore.setState({ workspaces: before.workspaces, sessions: before.sessions, views: before.views, drafts: before.drafts, toast: null });
  }
});

test("tasks are labelled Cloud or This Mac with the shared wording", () => {
  assert.deepEqual(LOCATION_LABEL, { cloud: "Cloud", local: "This Mac" });
  assert.deepEqual(LOCATION_HINT, { cloud: "Runs in Suneiro Cloud", local: "Runs on your Mac" });
  assert.match(renderToStaticMarkup(createElement(LocationTag, { workspace: { path: "phantom://abc" } })), /Cloud/);
  assert.match(renderToStaticMarkup(createElement(LocationTag, { workspace: { path: "/Users/dev/repo" } })), /This Mac/);
});

test("a missing plan reads once, not twice", () => {
  const html = renderToStaticMarkup(createElement(PlanStatus, { current: { status: "none", planId: null, currentPeriodEnd: null, entitled: false, plansUrl: "https://suneiro.com/pricing" }, required: true, load: "loaded" }));
  assert.equal(html.match(/No plan/g)?.length, 1);
});

// Cloud picked in the dialog while the cloud would refuse: the start is refused on screen, with the reason.
const newTaskInCloud = () => {
  const html = renderToStaticMarkup(createElement(NewTaskDialog, { repoId: REPO.id, onClose: () => {}, initialLocation: "cloud" }));
  return { ...read(html), html: html.replace(/&#x27;/g, "'") };
};
const newFromInCloud = () => {
  const html = renderToStaticMarkup(createElement(NewWorkspaceDialog, { repoId: REPO.id, onClose: () => {}, initialLocation: "cloud" }));
  return { ...read(html), refused: html.includes("data-start-refused"), html: html.replace(/&#x27;/g, "'") };
};

test("Cloud picked while the plan has lapsed: neither dialog starts, and both say why", async () => {
  await reset({ plan: LAPSED });
  await signIn();
  const task = newTaskInCloud();
  assert.deepEqual([task.selected, task.start, task.startEnabled], ["cloud", "Start in Cloud", false]);
  assert.equal(task.reason, "This account needs a Cloud plan to start tasks there.");
  assert.match(task.html, /Cloud needs an active plan/);
  const from = newFromInCloud();
  assert.equal(from.selected, "cloud");
  assert.equal(from.refused, true, "branch and PR rows can't start a task");
  assert.equal(from.reason, "This account needs a Cloud plan to start tasks there.");
  assert.match(from.html, /Cloud needs an active plan/);
});

test("Cloud picked while an invite is required: neither dialog starts, and both say why", async () => {
  await reset();
  await signIn();
  cloud.refuse = "Suneiro Cloud isn't open yet (Phantom cloud_invite_required, HTTP 403)";
  await actions.createWorkspace(REPO.id, "cloud");
  const task = newTaskInCloud();
  assert.deepEqual([task.selected, task.startEnabled], ["cloud", false]);
  assert.equal(task.reason, "Suneiro Cloud isn't open for this account yet.");
  assert.match(task.html, /Suneiro Cloud isn't open for this account yet\.<\/span> Tasks on this Mac keep working/);
  const from = newFromInCloud();
  assert.equal(from.refused, true);
  assert.equal(from.reason, "Suneiro Cloud isn't open for this account yet.");
});

test("Cloud picked while signed out: neither dialog starts, and both offer sign-in", async () => {
  await reset();
  const task = newTaskInCloud();
  assert.deepEqual([task.selected, task.startEnabled], ["cloud", false]);
  assert.equal(task.reason, "Sign in to Suneiro Cloud to run tasks there.");
  assert.match(task.html, /Sign in or create account/);
  const from = newFromInCloud();
  assert.equal(from.refused, true);
  assert.match(from.html, /Sign in or create account/);
});

test("Cloud picked when this account can start there: both dialogs start (the refusals above are not the default)", async () => {
  await reset();
  await signIn();
  const task = newTaskInCloud();
  assert.deepEqual([task.selected, task.startEnabled, task.reason], ["cloud", true, null]);
  assert.equal(newFromInCloud().refused, false);
});

// As #24 on main: a plan over one of its limits is still entitled. Only the refused turn shows the
// limit prompt (PlanLimitNotice); the dialogs neither block Cloud nor change the default, since limits free up.
test("a plan over its limit (plan_limit_reached) keeps Cloud the default and startable", async () => {
  await reset();
  await signIn();
  assert.equal(usePlanStore.getState().noteError("You've used all 50 cloud turns of the last 24 hours. Each turn comes back 24 hours after you used it. No plan has more turns (Phantom plan_limit_reached, HTTP 402); the command was not accepted."), true);
  assert.match(usePlanStore.getState().limitReached ?? "", /^You've used all 50 cloud turns/);
  const fresh = read(renderToStaticMarkup(createElement(NewTaskDialog, { repoId: REPO.id, onClose: () => {} })));
  assert.deepEqual([fresh.selected, fresh.startEnabled, fresh.reason], ["cloud", true, null]);
  assert.equal(newFromInCloud().refused, false);
});

test("Suneiro Cloud is full: said in plain words, the message and image stay, and there is no paywall", async () => {
  await reset();
  await signIn();
  const before = useStore.getState();
  useStore.setState({ workspaces: [{ id: "full", repoId: REPO.id, path: "phantom://full", status: "ready", title: "" }], sessions: { full: [{ id: "full-1", workspaceId: "full", agentId: "codex", parentSessionId: null }] }, views: { "full-1": { state: "disconnected", queued: [], capabilities: { images: true } } } });
  try {
    // Exactly what crates/core/src/cloud/http.rs reports for Phantom's 429.
    cloud.refuse = "Suneiro Cloud is full right now; try again later (Phantom project_budget_exhausted, HTTP 429); the command was not accepted.";
    await actions.send("full-1", "Fix the login", ["/data/shot.png"]);
    const { toast, drafts, attachments } = useStore.getState();
    assert.match(toast.text, /^Suneiro Cloud is full right now\. Try again in a few minutes\. If it stays full for several hours, try again after \d[^.]+\.$/);
    assert.equal(toast.kind, "error");
    assert.equal(drafts["full-1"], "Fix the login");
    assert.deepEqual(attachments["full-1"], ["/data/shot.png"]);
    const plans = usePlanStore.getState();
    assert.deepEqual([plans.required, plans.limitReached, plans.inviteRequired], [false, null, false]);
    const task = newTaskInCloud();
    assert.deepEqual([task.selected, task.startEnabled, task.reason], ["cloud", true, null], "the next try is not blocked");
    assert.doesNotMatch(task.html, /Upgrade|Choose plan/);
  } finally {
    useStore.setState({ workspaces: before.workspaces, sessions: before.sessions, views: before.views, drafts: before.drafts, attachments: before.attachments, toast: null });
  }
});

// The keyboard path: Enter in the branch filter starts the highlighted row. Rendered in a real DOM
// (happy-dom) so the key press goes through React's handlers, as in the app.
const { Window } = await import("happy-dom");
const { createRoot } = await import("react-dom/client");
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
/** Opens "New workspace from…" with Cloud picked, presses Enter in the filter, and returns whether a Cloud task was started. */
async function enterInFilter() {
  const win = new Window();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);
  const before = cloud.calls.filter((c) => c === "create_cloud_workspace").length;
  try {
    await React.act(async () => root.render(createElement(NewWorkspaceDialog, { repoId: REPO.id, onClose: () => {}, initialLocation: "cloud" })));
    await React.act(async () => settle());
    assert.match(container.textContent ?? "", /feature\/login/, "the branch row is listed, so Enter has a row to start");
    const input = container.querySelector("input");
    await React.act(async () => {
      input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await settle();
    });
    return cloud.calls.filter((c) => c === "create_cloud_workspace").length > before;
  } finally {
    await React.act(async () => root.unmount());
    await win.happyDOM.close();
  }
}

test("Enter in the branch filter never starts a Cloud task the cloud would refuse", async () => {
  await reset({ plan: LAPSED });
  await signIn();
  assert.equal(await enterInFilter(), false, "plan lapsed: Enter starts nothing");
  await reset();
  assert.equal(await enterInFilter(), false, "signed out: Enter starts nothing");
  // Control: the same key press does start when this account can start in Cloud.
  await signIn();
  assert.equal(await enterInFilter(), true, "a ready account starts from Enter");
});

/** Renders "New task" with Cloud picked in a real DOM, lets the repository check finish, and hands over the dialog. */
async function withNewTaskInCloud(check) {
  const win = new Window();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await React.act(async () => root.render(createElement(NewTaskDialog, { repoId: REPO.id, onClose: () => {}, initialLocation: "cloud" })));
    await React.act(async () => settle());
    await check(container.querySelector('[aria-label="Cloud repository access"]'));
  } finally {
    await React.act(async () => root.unmount());
    await win.happyDOM.close();
  }
}

const { setPlatform } = await load("/src/lib/platform.ts");
const { desktopPlatform } = await load("/src/lib/platformDesktop.ts");
/** Renders a screen while signed out, with a browser that `opens` or doesn't. */
async function withSignIn(screen, check, { opens = true } = {}) {
  const win = new Window();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);
  const opened = [];
  setPlatform({
    ...desktopPlatform,
    openUrl: async (url) => {
      opened.push(url);
      if (!opens) throw new Error("no browser");
    },
  });
  Object.assign(cloud, { begun: [], cancelled: [], browser: null, beginRefuse: null });
  const act = (run) => React.act(async () => (await run(), await settle(), await settle()));
  const labels = () => [...container.querySelectorAll('[aria-label="Suneiro account"] button, [aria-label="Sign-in in the browser"] button')].map((b) => b.textContent.trim());
  const press = (label) => act(() => [...container.querySelectorAll("button")].find((b) => b.textContent.trim() === label).click());
  try {
    await act(() => root.render(createElement(screen)));
    await check({ container, opened, act, labels, press, leave: () => act(() => root.render(null)) });
  } finally {
    setPlatform(desktopPlatform);
    await React.act(async () => root.unmount());
    await win.happyDOM.close();
  }
}
const alertOf = (container) => container.querySelector('[role="alert"]')?.textContent ?? null;

test("someone moved off the previous deployment is offered a new account first in Settings", async () => {
  await reset();
  cloud.account = { ...cloud.account, notice: MOVED };
  await actions.refreshCloudAccount();
  try {
    await withSignIn(CloudSettings, ({ container, labels }) => {
      assert.equal(container.querySelector('[data-testid="cloud-notice"]').textContent, MOVED);
      assert.deepEqual(labels(), ["Create an account", "Sign in"]);
    });
  } finally {
    cloud.account = { ...cloud.account, notice: null };
    await actions.refreshCloudAccount();
  }
});

test("no screen of the Mac app asks for an email or a password, and sign-in goes through the browser", async () => {
  await reset();
  for (const [screen, order] of [
    [CloudSettings, ["Sign in", "Create an account"]],
    [Welcome, ["Create an account", "Sign in"]],
  ])
    await withSignIn(screen, async ({ container, opened, act, labels, press }) => {
      await signOut();
      assert.deepEqual(labels(), order);
      const fields = [...container.querySelectorAll('input[type="password"], input[type="email"]')].map((input) => input.getAttribute("aria-label"));
      assert.deepEqual(fields, [], "no Cloud credential fields");
      assert.doesNotMatch(container.textContent, /Manual connection|Connect key/);
      await press("Create an account");
      assert.deepEqual(cloud.begun, [{ create: true }]);
      assert.deepEqual(opened, ["https://cloud.test/v1/desktop-auth/authorize?state=s"]);
      assert.match(container.textContent, /Finish signing in in your browser\./);
      assert.deepEqual(labels(), ["Open the page again", "Cancel"]);
      await press("Open the page again");
      assert.equal(opened.length, 2);
      cloud.account = { ...cloud.account, connected: true, subject: "ada@example.com" };
      cloud.calls = [];
      await act(() => cloud.browser.resolve(cloud.account));
      assert.match(container.textContent, /ada@example\.com/);
      assert.ok(cloud.calls.includes("cloud_capabilities"), "the catalogs are read again");
      assert.deepEqual(labels(), []);
    });
  await signOut();
});

test("a sign-in that is cancelled, fails or can't open the browser says what to do", async () => {
  await reset();
  await withSignIn(CloudSettings, async ({ container, act, labels, press }) => {
    await press("Sign in");
    assert.deepEqual(cloud.begun, [{ create: false }]);
    await press("Cancel");
    assert.deepEqual(cloud.cancelled, ["sign-in-1"]);
    assert.deepEqual(labels(), ["Sign in", "Create an account"]);
    await act(() => cloud.browser.reject("Sign-in was cancelled."));
    assert.equal(alertOf(container), null, "the person knows");
    await press("Sign in");
    await act(() => cloud.browser.reject("Sign-in took too long. Click Sign in to try again."));
    assert.equal(alertOf(container), "Sign-in took too long. Click Sign in to try again.");
    assert.deepEqual(labels(), ["Sign in", "Create an account"]);
    cloud.beginRefuse = "Suneiro Cloud can't sign you in through the browser yet. Try again later.";
    await press("Sign in");
    assert.equal(alertOf(container), cloud.beginRefuse);
  });
  await withSignIn(
    CloudSettings,
    async ({ container, press }) => {
      await press("Sign in");
      assert.match(container.textContent, /The browser didn't open\. Copy this address into it: https:\/\/cloud\.test\/v1\/desktop-auth\/authorize\?state=s/);
    },
    { opens: false },
  );
});

test("leaving the page ends a sign-in that waits for the browser", async () => {
  await reset();
  await withSignIn(CloudSettings, async ({ press, leave }) => {
    await press("Sign in");
    await leave();
    assert.deepEqual(cloud.cancelled, ["sign-in-1"]);
  });
});

test("Refresh tasks in Settings reads the catalogs again at once", async () => {
  await reset();
  await signIn();
  const win = new Window();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await React.act(async () => root.render(createElement(CloudSettings)));
    await React.act(async () => settle());
    cloud.calls = [];
    await React.act(async () => {
      [...container.querySelectorAll("button")].find((b) => b.textContent.trim() === "Refresh tasks").click();
      await settle();
    });
    assert.deepEqual(cloud.calls.filter((c) => c === "cloud_capabilities" || c === "cloud_refresh"), ["cloud_capabilities", "cloud_refresh"]);
  } finally {
    await React.act(async () => root.unmount());
    await win.happyDOM.close();
  }
});

const OWNER = { nativeOwner: true, capabilities: ["repositories:write"] };

test("an unreachable repository without private connections: the public form is open and prefilled, never confirmed or sent", async () => {
  await reset({ repo: "denied" });
  cloud.onboarding = { auth: OWNER, features: { publicRepositories: true }, repositoryAccess: { publicRegistration: true, connect: { available: false } } };
  cloud.access = { reason: "Private repositories can't be connected on this service yet.", repositoryUrl: "https://github.com/octo/hello" };
  await signIn();
  await withNewTaskInCloud((access) => {
    assert.match(access.textContent, /Private repositories can't be connected on this service yet\. If this repository is public, register it below\./);
    const url = access.querySelector('[aria-label="Public GitHub repository URL"]');
    assert.equal(url.value, "https://github.com/octo/hello");
    assert.equal(url.closest("details").open, true);
    const form = url.closest("form");
    assert.equal(form.querySelector('input[type="checkbox"]').checked, false, "the user confirms it is public");
    assert.equal(form.querySelector("button").disabled, true);
    assert.doesNotMatch(access.textContent, /GitHub App/);
  });
  assert.ok(!cloud.calls.includes("cloud_register_public_repository"));

  // Without a URL to offer (e.g. the service lists the repository as private) nothing points at the public form.
  cloud.access = { ...cloud.access, repositoryUrl: null };
  await withNewTaskInCloud((access) => {
    assert.doesNotMatch(access.textContent, /register it below/);
    const url = access.querySelector('[aria-label="Public GitHub repository URL"]');
    assert.equal(url.value, "");
    assert.equal(url.closest("details").open, false);
  });
});

test("an unreachable repository with connections available: one button to connect it on GitHub, and what that is for", async () => {
  await reset({ repo: "denied" });
  cloud.onboarding = { auth: OWNER, features: { repositoryConnections: true, publicRepositories: true }, repositoryAccess: { publicRegistration: true, connect: { available: true, origin: "https://broker.test" } } };
  cloud.access = { available: true, status: "authorizationRequired", reason: "Suneiro Cloud needs access to this repository on GitHub.", repositoryUrl: "https://github.com/octo/hello" };
  await signIn();
  await withNewTaskInCloud((access) => {
    assert.match(access.textContent, /Suneiro Cloud needs access to this repository on GitHub\./);
    assert.match(access.textContent, /Connect a public GitHub repository, so that tasks can work in it\. You choose the repository on GitHub\. Private repositories aren't available yet\./);
    const buttons = [...access.querySelectorAll("button")].map((b) => b.textContent.trim());
    assert.ok(buttons.includes("Connect on GitHub"), buttons.join(", "));
    assert.ok(buttons.includes("Refresh repository access"));
    assert.doesNotMatch(access.textContent, /register it below|Private repositories can't/);
  });
  assert.ok(!cloud.calls.includes("cloud_begin_repository_connection"));
});

const INVITE = "Suneiro Cloud isn't open yet (Phantom cloud_invite_required, HTTP 403)";
const PLAN_REQUIRED = "Suneiro Cloud needs a plan (Phantom plan_required, HTTP 402)";
const PLAN_LIMIT = "You've used all 50 cloud turns of the last 24 hours. Each turn comes back 24 hours after you used it. No plan has more turns (Phantom plan_limit_reached, HTTP 402); the command was not accepted.";

/** A pending Phantom answer for the next call, released by the test. */
function holdNext() {
  let release;
  cloud.hold = new Promise((resolve) => (release = resolve));
  return () => release();
}

// Account A's guarded capabilities read is refused, and the refusal arrives after B signed in:
// before B's own read answers, or after. It belongs to A and must not block B.
for (const [name, refusal] of [["cloud_invite_required", INVITE], ["plan_required", PLAN_REQUIRED], ["plan_limit_reached", PLAN_LIMIT]])
  for (const order of ["before", "after"])
    test(`a ${name} refusal to the previous account arriving ${order} the next account's read never blocks it`, async () => {
      await reset();
      await signIn("a@example.com");
      cloud.capabilitiesRefuse = refusal;
      const releaseA = holdNext();
      const readA = actions.loadCloudCatalogs();
      // B signs in (an active plan); its own read is held too, so the order is the test's.
      cloud.capabilitiesRefuse = null;
      cloud.account = { ...cloud.account, connected: true, subject: "b@example.com" };
      const releaseB = holdNext();
      await actions.refreshCloudAccount();
      const [first, second] = order === "before" ? [releaseA, releaseB] : [releaseB, releaseA];
      first();
      await settle();
      second();
      await readA;
      await settle();
      await checkRepoAccess(REPO.id);
      const plans = usePlanStore.getState();
      assert.deepEqual([plans.inviteRequired, plans.required, plans.limitReached, plans.current?.status], [false, false, null, "active"], "B carries none of A's refusal");
      const task = newTaskInCloud();
      assert.deepEqual([task.selected, task.startEnabled, task.reason], ["cloud", true, null], "B can start in Cloud");
    });

test("a refused invite stays until sign-out or another account, even after a successful read", async () => {
  await reset();
  await signIn();
  cloud.refuse = INVITE;
  await actions.createWorkspace(REPO.id, "cloud");
  await actions.loadCloudCatalogs();
  await refreshPlan();
  assert.equal(usePlanStore.getState().inviteRequired, true);
  assert.equal(newTaskInCloud().startEnabled, false);
  await signIn("other@example.com");
  assert.equal(usePlanStore.getState().inviteRequired, false, "another account starts unrefused");
});

test("the plan read that opens a dialog for one account never lands in the next account", async () => {
  // Account A (lapsed plan) has no plan read yet; opening the dialog starts `loadPlan`.
  await reset({ plan: LAPSED });
  await signIn("a@example.com");
  usePlanStore.getState().reset();
  const win = new Window();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    const releaseA = holdNext();
    await React.act(async () => root.render(createElement(NewTaskDialog, { repoId: REPO.id, onClose: () => {} })));
    assert.equal(usePlanStore.getState().load, "loading", "the dialog started A's plan read");
    cloud.plan = ACTIVE;
    await React.act(async () => signIn("b@example.com"));
    assert.equal(usePlanStore.getState().current?.status, "active", "B's own plan");
    await React.act(async () => {
      releaseA();
      await settle();
    });
    assert.equal(usePlanStore.getState().current?.status, "active", "A's late plan is dropped");
    assert.equal(usePlanStore.getState().required, false);
  } finally {
    await React.act(async () => root.unmount());
    await win.happyDOM.close();
  }
});

test("a plan read started for one account never lands in the next account", async () => {
  // Account A has a lapsed plan; its read is still in flight when B (active plan) signs in.
  await reset({ plan: LAPSED });
  await signIn("a@example.com");
  const win = new Window();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    // Cloud settings reads A's plan; a direct refresh for A is in flight too.
    let releaseSettings, releaseRefresh;
    cloud.hold = new Promise((resolve) => (releaseSettings = resolve));
    await React.act(async () => root.render(createElement(CloudPlan)));
    cloud.hold = new Promise((resolve) => (releaseRefresh = resolve));
    const refresh = refreshPlan();
    cloud.plan = ACTIVE;
    await signIn("b@example.com");
    assert.equal(usePlanStore.getState().current?.status, "active", "B's own plan");
    await React.act(async () => {
      releaseSettings();
      releaseRefresh();
      await refresh;
      await settle();
    });
    assert.equal(usePlanStore.getState().current?.status, "active", "A's late answers are dropped");
    assert.equal(usePlanStore.getState().required, false);
    assert.equal(newTaskInCloud().startEnabled, true);
  } finally {
    await React.act(async () => root.unmount());
    await win.happyDOM.close();
  }
});
