import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

// The web app for a new customer: accounts, support, failed tasks, private repositories,
// the way back from GitHub and narrow screens. Real modules through Vite, in the web build's
// mode (and once in the desktop's), backed by the in-memory Phantom.
const useSyncExternalStore = React.useSyncExternalStore;
React.useSyncExternalStore = (subscribe, getSnapshot) => useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

const storage = () => {
  const map = new Map();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) };
};
const listeners = new Map();
globalThis.window ??= globalThis;
globalThis.localStorage = storage();
globalThis.sessionStorage = storage();
globalThis.addEventListener = (type, fn) => listeners.set(type, (listeners.get(type) ?? new Set()).add(fn));
globalThis.removeEventListener = (type, fn) => listeners.get(type)?.delete(fn);
globalThis.document ??= { documentElement: { dataset: {} }, hidden: false, title: "", hasFocus: () => true, addEventListener: globalThis.addEventListener, removeEventListener: globalThis.removeEventListener };
globalThis.dispatchEvent = () => true;
globalThis.innerWidth ??= 390;

const root = fileURLToPath(new URL("../..", import.meta.url));
const vite = (mode) => createServer({ root, mode, logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
const server = await vite("web");
test.after(() => server.close());
const mod = (path) => server.ssrLoadModule(path);
const [{ setTransport }, { PhantomWebTransport }, { WebAuth }, { githubResolver }, support, store, consent, { App }, { CloudTaskFailure }, { SupportDialog }, { setPlatform }, { webPlatform }, fake, { PrivateRepositoryRow }, { CloudRepositoryAccess }, retention] = await Promise.all(
  ["/src/lib/transport.ts", "/src/lib/web/phantomTransport.ts", "/src/lib/web/webAuth.ts", "/src/lib/web/github.ts", "/src/lib/web/support.ts", "/src/lib/store.ts", "/src/lib/web/consentReturn.ts", "/src/App.tsx", "/src/components/CloudTaskFailure.tsx", "/src/components/WebSupport.tsx", "/src/lib/platform.ts", "/src/lib/web/platformWeb.ts", "/src/dev/fakePhantom.ts", "/src/components/AddRepoMenu.tsx", "/src/components/CloudRepositoryAccess.tsx", "/src/lib/retention.ts"].map(mod),
);
setPlatform(webPlatform);
const { actions, useStore } = store;
const initial = useStore.getState();
const until = async (what, done) => {
  for (let i = 0; i < 200; i++) {
    if (await done()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`timed out: ${what}`);
};

/** A signed-in tab: a fresh store and transport on `phantom` (pass the same one for a reload). */
async function tab(phantom, draftStorage) {
  useStore.setState(initial, true);
  const auth = new WebAuth({ endpoint: phantom.endpoint, redirectUri: "https://app.test/", fetch: phantom.fetch });
  const t = new PhantomWebTransport({ endpoint: phantom.endpoint, auth, fetch: phantom.fetch, resolveRevision: fake.fakeResolver, reconnectMs: 5, draftStorage });
  await t.invoke("cloud_connect_key", { apiKey: fake.FAKE_KEY });
  setTransport(t);
  await actions.init();
  await until("signed in", () => useStore.getState().cloudAccount?.connected && useStore.getState().repos.length > 0);
  return t;
}
const open = () => {
  const s = useStore.getState();
  const sessionId = s.selectedSession[s.selectedWorkspace];
  return { workspaceId: s.selectedWorkspace, sessionId, view: s.views[sessionId], draft: s.drafts[sessionId] ?? "" };
};
const failures = () => (open().view?.transcript.items ?? []).filter((it) => it.kind === "error");

test("accounts: create account and reset password open the hosted pages and lead back to this app", async () => {
  const phantom = fake.fakePhantom();
  const requests = [];
  const fetcher = async (input, init) => {
    const url = new URL(String(input));
    requests.push(url.pathname);
    if (url.pathname === "/v1/web-auth/token") return Response.json({ accessToken: "a", expiresAt: Date.now() + 3600_000, subject: "user-1" });
    return phantom.fetch(input, init);
  };
  const shared = storage();
  let now = Date.now();
  let navigated = "";
  const newTab = () => new WebAuth({ endpoint: phantom.endpoint, redirectUri: "https://app.test/", fetch: fetcher, storage: storage(), linkStorage: shared, navigate: (u) => (navigated = u), now: () => now });
  const t = new PhantomWebTransport({ endpoint: phantom.endpoint, auth: newTab(), fetch: fetcher });

  await t.invoke("cloud_sign_up");
  const signUp = new URL(navigated);
  // Through the authorize request, so that Suneiro Cloud knows this browser started it; it leads on to Ploy Auth's page.
  assert.equal(signUp.origin + signUp.pathname, "https://phantom.test/v1/web-auth/authorize");
  const authorize = signUp.searchParams;
  assert.equal(authorize.get("page"), "sign-up");
  assert.equal(authorize.get("redirect_uri"), "https://app.test/");
  assert.equal(authorize.get("code_challenge_method"), "S256");

  // The verification email opens another tab (its own sessionStorage); the sign-in still completes, once.
  const done = new URL(`https://app.test/?code=c&state=${authorize.get("state")}`);
  const emailTab = newTab();
  assert.equal(await emailTab.complete(done), true);
  assert.equal(emailTab.account().connected, true);
  assert.equal(shared.map.size, 0, "the shared verifier is removed after use");
  await assert.rejects(newTab().complete(done), /already used\. Sign in again/);

  const reset = new URL(await t.invoke("cloud_forgot_password_url"));
  assert.equal(reset.pathname, "/v1/web-auth/authorize");
  assert.equal(reset.searchParams.get("page"), "forgot-password");
  const state = reset.searchParams.get("state");
  now += 86_400_001;
  await assert.rejects(newTab().complete(new URL(`https://app.test/?code=c&state=${state}`)), /Sign in again/, "a day-old link is refused");

  // A plain sign-in is shared between tabs too: it can turn into an account flow on the hosted page (web-signin-tabs.test.mjs).
  assert.equal(shared.map.size, 0, "the day-old one is gone");
  await newTab().begin();
  assert.equal(new URL(navigated).pathname, "/v1/web-auth/authorize");
  assert.ok(!new URL(navigated).searchParams.has("page"));
  assert.deepEqual(JSON.parse(shared.map.get("suneiro.webAuth.pendingLink")).map((started) => started.state), [new URL(navigated).searchParams.get("state")]);
  assert.ok(!requests.some((p) => p.startsWith("/_ploy/")), "the app itself never calls the account endpoints");

  const without = new WebAuth({ endpoint: phantom.endpoint, redirectUri: "https://app.test/", fetch: async () => Response.json({ schemaVersion: 1, authentication: { mode: "bearer", web: { clientId: "c", authorizePath: "/a", tokenPath: "/t", refreshPath: "/r", signOutPath: "/s" } } }) });
  await assert.rejects(without.pageUrl("signUp"), /does not offer accounts/);
  const offline = new WebAuth({ endpoint: phantom.endpoint, redirectUri: "https://app.test/", fetch: async () => { throw new TypeError("Failed to fetch"); } });
  await assert.rejects(offline.pageUrl("signUp"), /can't be reached right now/);
  assert.equal(support.lastCloudError().code, "cloud_unreachable");
});

test("the sign-in screen offers sign in, create account, reset password and support", () => {
  useStore.setState({ ...initial, ready: true, cloudAccount: { configured: true, connected: false, endpoint: "https://phantom.test", subject: null, error: null } }, true);
  const html = renderToStaticMarkup(createElement(App));
  for (const label of ["Sign in to Suneiro Cloud", "Create account", "Forgot password\\?", "Help and support"]) assert.match(html, new RegExp(`${label}</button>`), label);
});

test("support details carry the task, error code, time and version, and nothing else", () => {
  const taskId = "00000000-0000-4000-8000-000000000001";
  const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  assert.equal(support.supportDetails({ taskId, code: "launch_uncertain", at: Date.UTC(2026, 11, 1) }), `App: Suneiro web ${version}\nTask: ${taskId}\nError: launch_uncertain\nTime: 2026-12-01T00:00:00.000Z`);
  // Anything that isn't an identifier is left out, whatever a server put there.
  const hostile = support.supportDetails({ taskId: "eyJhbGciOi.secret.token", code: "Bearer ghs_secret ada@example.com", at: 0 });
  assert.equal(hostile, `App: Suneiro web ${version}\nTask: none\nError: none\nTime: 1970-01-01T00:00:00.000Z`);
  const html = renderToStaticMarkup(createElement(SupportDialog, { onClose: () => {} }));
  assert.match(html, /href="https:\/\/discord\.gg\/EG6qxExkm9"/);
  assert.match(html, /Copy details/);
});

test("failed cloud tasks show the cause once, with the task ID and a step that fits", { timeout: 30_000 }, async () => {
  let launch;
  const phantom = fake.fakePhantom({ launch: () => launch });
  const t = await tab(phantom);
  const fail = async (scenario) => {
    launch = scenario;
    await actions.createWorkspace(fake.FAKE_REPO.id);
    const { sessionId } = open();
    await actions.send(sessionId, `Fix the login (${scenario})`);
    const taskId = [...phantom.tasks.keys()].at(-1);
    // Checking again, as the stream and Reconnect do, must not repeat the message.
    await actions.reconnectCloud(sessionId);
    return { sessionId, taskId, shown: failures().map((it) => it.failure) };
  };
  try {
    for (const [scenario, code, message] of [
      ["revision-missing", "source_revision_unavailable", /start commit is not in the repository/],
      ["allocation-expired", "execution_allocation_expired", /reached its time limit before/],
      ["turn-fails", "turn_failed", /^The agent stopped with an error: Internal error: model gpt-cheap is overloaded/],
      ["turn-leaks", "turn_failed", /^The agent stopped with an error: Internal error: can't read \[path\], connect ECONNREFUSED \[address\] \(\[address\]\), key \[key\]$/],
      ["connection-revoked", "connection_revoked", /provider connection this task used was removed/],
      ["unnamed", "interrupted", /gave no further reason/],
    ]) {
      const { sessionId, taskId, shown } = await fail(scenario);
      assert.equal(shown.length, 1, `${scenario}: one message, got ${JSON.stringify(shown)}`);
      assert.equal(shown[0].code, code, scenario);
      assert.match(shown[0].message, message, scenario);
      assert.equal(shown[0].taskId, taskId, `${scenario}: Phantom's task, not the local draft`);
      assert.ok(shown[0].at > 0);
      assert.equal(shown[0].next, "new-task", `${scenario}: Phantom refuses follow-ups to this task`);
      const html = renderToStaticMarkup(createElement(CloudTaskFailure, { sessionId, failure: shown[0] }));
      assert.ok(html.includes(taskId) && html.includes(code));
      assert.match(html, /Start a new task with this message/);
      assert.doesNotMatch(html, /reconnect|internal detail/i);
    }
    // The turn was finished before its workspace stopped: a note without an alarm, and nothing to send again.
    const finished = await fail("runs-then-stops");
    assert.deepEqual(finished.shown.map((f) => [f.code, f.finished]), [["runner_lease_expired", true]]);
    const note = renderToStaticMarkup(createElement(CloudTaskFailure, { sessionId: finished.sessionId, failure: finished.shown[0] }));
    assert.match(note, /^<div role="note".*This task is finished.*Start a new task<\/button>/s);
    assert.doesNotMatch(note, /role="alert"|runner_lease_expired|with this message/);
    const lost = await fail("machine-lost");
    assert.deepEqual(failures().map((it) => [it.failure.code, it.text, it.command]), [
      ["diff_unavailable", "No changed files were saved in this task.", undefined],
      ["runner_lease_expired", "The connection to the cloud computer was lost, so the task was stopped. Your message was not sent again.", "pnpm build"],
    ]);
    assert.match(renderToStaticMarkup(createElement(CloudTaskFailure, { sessionId: lost.sessionId, failure: lost.shown[1], command: "pnpm build" })), /was lost while <code[^>]*>pnpm build<\/code> was running, so .*Start a new task with this message/s);
    const uncertain = await fail("uncertain-then-runs");
    assert.deepEqual(uncertain.shown, [], "the cloud looks again by itself");

    // The next step: a new draft with the message in the composer, and nothing sent.
    const failed = await fail("turn-fails");
    const tasks = phantom.tasks.size;
    await actions.startOver(failed.sessionId);
    assert.notEqual(open().sessionId, failed.sessionId);
    assert.equal(open().draft, "Fix the login (turn-fails)");
    assert.equal(phantom.tasks.size, tasks);
    assert.equal(useStore.getState().newTaskDraft, null);
  } finally {
    t.close();
  }
});

/** Loads the app on a cloud that keeps chats for `retentionDays` (left out: it doesn't say), with one task that ran. */
async function ranTask(options) {
  const phantom = fake.fakePhantom(options);
  const t = await tab(phantom);
  await actions.createWorkspace(fake.FAKE_REPO.id);
  const { sessionId } = open();
  await actions.send(sessionId, "Add tests");
  await until("answered", () => open().view.transcript.items.some((it) => it.kind === "assistant"));
  return { phantom, t, sessionId, taskId: [...phantom.tasks.keys()].at(-1) };
}

test("an expired task says what happened to its chat, and promises nothing the cloud doesn't", { timeout: 30_000 }, async () => {
  const ENDED = "This task reached the end of its storage period. Its chat history was deleted.";
  for (const [options, expired, purged] of [
    [{ retentionDays: 7 }, ENDED, ENDED],
    [{ retentionDays: null }, "This task expired. Its history is kept.", "This task expired. Its chat history was deleted."],
    // It named the cause, but not how long it keeps chats.
    [{}, ENDED, ENDED],
  ]) {
    const what = JSON.stringify(options);
    // The build that still lists expired tasks: only there can one be opened later.
    const { phantom, t, sessionId, taskId } = await ranTask({ ...options, legacy: true });
    try {
      phantom.expire(taskId, false);
      await actions.reconnectCloud(sessionId);
      await until(`${what}: expired`, () => failures().length > 0);
      assert.deepEqual(failures().map((it) => it.text), [expired], what);
      phantom.expire(taskId);
      await until(`${what}: deleted`, () => failures().at(-1)?.text === purged);
      assert.equal(failures().length, 1, `${what}: one message, the latest`);
    } finally {
      t.close();
    }
    // Opened later: the messages are gone in the cloud, and the task still explains itself.
    const later = await tab(phantom);
    try {
      actions.selectWorkspace(taskId);
      await actions.loadHistory(taskId);
      await actions.reconnectCloud(taskId);
      assert.deepEqual(useStore.getState().views[taskId].transcript.items.map((it) => it.text), [options.retentionDays === 7 ? ENDED : "This task expired. Its chat history was deleted."], what);
      assert.equal(useStore.getState().toast, null, `${what}: no raw resync error`);
      const html = renderToStaticMarkup(createElement(CloudTaskFailure, { sessionId: taskId, failure: useStore.getState().views[taskId].transcript.items[0].failure }));
      assert.match(html, /Start a new task<\/button>/, "no message is left to start with");
      const reads = () => phantom.requests.filter((r) => r.path.includes(`${taskId}/events`)).length;
      const before = reads();
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(reads(), before, "deleted events are not asked for again and again");
    } finally {
      later.close();
    }
  }
});

test("how long chats are kept is only said when the cloud says it", async () => {
  const { chatRetention, chatsKept, expiredMessage } = retention;
  assert.equal(chatRetention({ limits: { retentionDays: 7 } }), 7);
  assert.equal(chatRetention({ limits: { retentionDays: null } }), null);
  for (const caps of [null, {}, { limits: {} }, { limits: { retentionDays: "7" } }, { limits: { retentionDays: 0 } }, { limits: { retentionDays: 1.5 } }]) assert.equal(chatRetention(caps), undefined, JSON.stringify(caps));
  assert.equal(chatsKept(7), "Tasks are deleted 7 days after they were created.");
  assert.equal(chatsKept(1), "Tasks are deleted 1 day after they were created.");
  assert.equal(chatsKept(null), "Tasks are kept until you delete them.");
  assert.equal(chatsKept(undefined), "");
  assert.equal(expiredMessage(undefined, false), "This task expired.");

  const { eventCause } = await mod("/src/lib/taskFailure.ts");
  const expired = (payload, days) => eventCause({ type: "status", taskId: "t", ts: "2026-12-01T10:00:00Z", payload: { status: "expired", ...payload } }, undefined, days).failure.message;
  assert.equal(expired({}, 7), "This task reached the end of its storage period. Its chat history was deleted.");
  assert.equal(expired({}, null), "This task expired. Its history is kept.");
  assert.equal(expired({}, undefined), "This task expired.");
  assert.equal(expired({ purged: true }, null), "This task expired. Its chat history was deleted.");

  // A task that can't be resumed keeps its chat for just as long.
  const stopped = (days) => eventCause({ type: "error", taskId: "t", ts: "2026-12-01T10:00:00Z", payload: { code: "resume_unavailable" } }, undefined, days).failure.message;
  assert.equal(stopped(undefined), "This task stopped and can't be continued.");
  assert.match(stopped(7), /can't be continued\. Tasks are deleted 7 days after/);
  assert.match(stopped(null), /can't be continued\. This task is kept\./);
});

test("private repositories: the way to give access only where the cloud can connect them", async () => {
  const text = (html) => html.replaceAll("&#x27;", "'");
  for (const available of [true, false]) {
    const phantom = fake.fakePhantom({ privateAvailable: available });
    const t = await tab(phantom);
    try {
      await until("capabilities", () => Object.keys(useStore.getState().cloudFeatures).length > 0);
      const menu = text(renderToStaticMarkup(createElement(PrivateRepositoryRow, { onClose: () => {} })));
      const settings = text(renderToStaticMarkup(createElement(CloudRepositoryAccess)));
      const unavailable = "Private repositories aren't available in Suneiro Cloud yet.";
      assert.equal(/Give access on GitHub<\/button>/.test(menu), available);
      assert.equal(/Connect on GitHub<\/button>/.test(settings), available);
      assert.equal(menu.includes(unavailable), !available);
      assert.equal(settings.includes(unavailable), !available);

      // The same in the answer to a repository GitHub doesn't show, with the transport's own lookup.
      for (const github of [() => Response.json({}, { status: 404 }), () => Response.json({ private: true })]) {
        const auth = new WebAuth({ endpoint: phantom.endpoint, redirectUri: "https://app.test/", fetch: phantom.fetch });
        const real = new PhantomWebTransport({ endpoint: phantom.endpoint, auth, fetch: async (input, init) => (String(input).startsWith("https://api.github.com/") ? github() : phantom.fetch(input, init)) });
        await real.invoke("cloud_connect_key", { apiKey: fake.FAKE_KEY });
        await assert.rejects(real.invoke("create_cloud_workspace", { repoId: fake.FAKE_REPO.id, branch: null, pr: null }), (e) => {
          assert.equal(/give access on GitHub in Settings → Cloud/.test(e.message), available, e.message);
          assert.equal(e.message.includes(unavailable), !available, e.message);
          assert.doesNotMatch(e.message, /desktop app|only public/);
          return true;
        });
        real.close();
      }
    } finally {
      t.close();
    }
  }
  useStore.setState({ cloudFeatures: {} });
  assert.equal(renderToStaticMarkup(createElement(PrivateRepositoryRow, { onClose: () => {} })), "", "nothing is claimed before the cloud answered");
});

/** The user writes a task, goes to Settings and opens GitHub to give access to a private repository. */
async function openGitHub(phantom) {
  await actions.createWorkspace(fake.FAKE_REPO.id);
  const draft = open();
  actions.setDraft(draft.sessionId, "Use the secret API client");
  actions.openSettings(true);
  const connect = await mod("/src/lib/repositoryConnect.ts");
  await until("connecting is offered", () => useStore.getState().cloudRepositoryPolicy.connections);
  await connect.connectRepository();
  const { consentId } = connect.useConnection.getState().state;
  assert.ok(phantom.consents.has(consentId));
  return { ...draft, consentId };
}

test("several repositories come back in one go: the draft is the same, in its own repository", async () => {
  const phantom = fake.fakePhantom();
  const t = await tab(phantom, sessionStorage);
  try {
    const draft = await openGitHub(phantom);
    const at = () => useStore.getState().workspaces.find((w) => w.id === draft.workspaceId).repoId;
    const repoId = at();
    phantom.approveAll(draft.consentId, [fake.PRIVATE_REPO, { ...fake.PRIVATE_REPO, id: "github_901", label: "octo/second", url: "https://github.com/octo/second" }]);
    for (const fn of listeners.get("focus")) fn();
    await until("back in the draft", () => useStore.getState().page === "workspace");
    assert.equal(open().sessionId, draft.sessionId);
    assert.equal(open().draft, "Use the secret API client");
    assert.equal(at(), repoId, "no repository was added to the task");
    assert.ok([fake.PRIVATE_REPO.id, "github_901"].every((id) => useStore.getState().repos.some((r) => r.id === id)));
    await until("told", () => /^Connected\. 2 repositories are now in your repository list\./.test(useStore.getState().toast?.text ?? ""));
  } finally {
    t.close();
  }
});

test("after GitHub access is granted the draft reopens and the repository list is fresh", async () => {
  const phantom = fake.fakePhantom();
  const t = await tab(phantom, sessionStorage);
  try {
    const draft = await openGitHub(phantom);
    await consent.checkConsentReturn();
    assert.equal(useStore.getState().page, "settings", "still pending: nothing moves");
    assert.ok(!useStore.getState().repos.some((r) => r.id === fake.PRIVATE_REPO.id));

    phantom.approve(draft.consentId);
    // Coming back to the tab is enough.
    for (const fn of listeners.get("focus")) fn();
    await until("back in the draft", () => useStore.getState().page === "workspace");
    assert.equal(open().sessionId, draft.sessionId);
    assert.equal(open().draft, "Use the secret API client");
    assert.ok(useStore.getState().repos.some((r) => r.id === fake.PRIVATE_REPO.id && r.visibility === "private"));
    await until("told", () => /^Connected\. octo\/secret is now in your repository list\./.test(useStore.getState().toast?.text ?? ""));
    assert.equal(sessionStorage.getItem("suneiro.web.consentReturn"), null);
    assert.equal(phantom.requests.filter((r) => r.method === "POST" && r.path === "/v1/repositories/connect").length, 1, "the request is never repeated");
  } finally {
    consent.stop();
    t.close();
  }
});

test("a tab the browser discarded meanwhile comes back with the draft, and only for the same account", async () => {
  const phantom = fake.fakePhantom();
  const first = await tab(phantom, sessionStorage);
  const draft = await openGitHub(phantom);
  const kept = JSON.stringify([...sessionStorage.map]);
  assert.doesNotMatch(kept, /ticket=|phantom-test-key/, "neither the one-time link nor a credential is kept");
  first.close();
  const second = await tab(phantom, sessionStorage);
  try {
    await consent.resumeConsentReturn();
    assert.equal(open().workspaceId, draft.workspaceId);
    assert.equal(open().draft, "Use the secret API client");
    // The restored draft is a working one, and once sent it is not restored again.
    await actions.send(draft.sessionId, open().draft);
    assert.equal(phantom.tasks.size, 1);
    assert.deepEqual(JSON.parse(sessionStorage.getItem("suneiro.web.drafts")).drafts, []);
    // The wait goes on after the reload, too.
    phantom.approve(draft.consentId);
    await consent.checkConsentReturn();
    assert.ok(useStore.getState().repos.some((r) => r.id === fake.PRIVATE_REPO.id));
    assert.equal(sessionStorage.getItem("suneiro.web.drafts"), null, "nothing is kept once GitHub is done");
  } finally {
    consent.stop();
    second.close();
  }
  sessionStorage.setItem("suneiro.web.drafts", JSON.stringify({ at: Date.now(), subject: "someone-else", drafts: [{ workspace: { id: "x" }, session: { id: "y" }, repositoryId: fake.FAKE_REPO.id, revision: fake.REVISION, plan: false }] }));
  const other = await tab(phantom, sessionStorage);
  other.close();
  assert.ok(!useStore.getState().workspaces.some((w) => w.id === "x"));
  assert.equal(sessionStorage.getItem("suneiro.web.drafts"), null);
});

test("signing out while GitHub is open leaves no unsent text behind", async () => {
  const phantom = fake.fakePhantom();
  const t = await tab(phantom, sessionStorage);
  try {
    await openGitHub(phantom);
    assert.match(JSON.stringify([...sessionStorage.map]), /Use the secret API client/);
    await t.invoke("cloud_sign_out");
    assert.deepEqual([...sessionStorage.map], []);
    assert.doesNotMatch(JSON.stringify(useStore.getState().drafts), /secret/);
    assert.equal(listeners.get("focus")?.size ?? 0, 0, "it no longer waits for GitHub");
    // Nothing writes it back when the tab is looked at again.
    await consent.checkConsentReturn();
    assert.deepEqual([...sessionStorage.map], []);
  } finally {
    consent.stop();
    t.close();
  }
});

test("narrow screens: the web sidebar is a drawer behind a menu button; the desktop's is unchanged", async () => {
  const phantom = fake.fakePhantom();
  const t = await tab(phantom);
  useStore.setState({ page: "home" });
  const web = renderToStaticMarkup(createElement(App));
  t.close();
  const aside = web.match(/<aside[^>]*>/)[0];
  assert.match(aside, /max-md:hidden/, "closed by default below md");
  assert.match(aside, /max-md:fixed/, "over the content, not beside it");
  assert.match(web, /aria-label="Open navigation"/);
  assert.match(web, /Help and support/);

  const desktop = await vite("development");
  try {
    const [{ Sidebar }, desktopStore] = await Promise.all(["/src/components/Sidebar.tsx", "/src/lib/store.ts"].map((path) => desktop.ssrLoadModule(path)));
    desktopStore.useStore.setState({ ready: true });
    const html = renderToStaticMarkup(createElement(Sidebar));
    assert.match(html, /<aside style="width:280px" class="relative flex shrink-0 flex-col border-r border-border bg-panel">/);
    assert.doesNotMatch(html, /max-md|Help and support/);
  } finally {
    await desktop.close();
  }
});
