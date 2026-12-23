import assert from "node:assert/strict";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// Web: the start when Suneiro Cloud refuses or can't be reached, and starting tasks while it runs none.
const app = await webApp();
const { s, act, api, actions, fake, settle, until, text, $, button, click, doc } = app;
test.after(() => app.stop());
// The page doesn't wait for it: a rejection would end the running test before its assertion, and overlap the next one.
const { init } = actions;
actions.init = () => init().catch(() => false);

const UNREACHABLE = "Suneiro Cloud can't be reached right now.";
const CLOSED = "Cloud tasks aren't available right now. You can still connect repositories.";
const NO_PLAN = "Running tasks needs a Cloud plan. Plans aren't on sale yet. You can already add repositories.";
const PLAN_UNREAD = "Suneiro Cloud can't check your plan right now.";
const screen = () => text(doc.body);
const main = () => text($("main"));
const refused = (status, code, message) => Response.json({ error: { code, message } }, { status });
const tasksDown = (path) => (path === "/v1/tasks" ? refused(503, "storage_pressure", "Upstream storage pressure") : undefined);
const agent = (family, available) => ({ family, available, models: [family === "claude" ? "claude-cheap" : "gpt-cheap"], images: false });

/** One test's cloud and a fresh browser. `net.answer` answers a path instead of the cloud, or holds it. */
const run = async (options, body) => {
  app.clearStorage();
  const p = fake.fakePhantom({ session: { subject: "user_1" }, plan: fake.plan("active"), ...options });
  const net = { answer: () => undefined, fetch: async (input, init) => (await net.answer(new URL(String(input)).pathname)) ?? p.fetch(input, init) };
  p.start = async (prompt) => {
    const response = await p.fetch(`${p.endpoint}/v1/tasks`, {
      method: "POST",
      headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({ source: { repositoryId: fake.FAKE_REPO.id, revision: fake.REVISION }, agent: { family: "claude" }, prompt }),
    });
    assert.ok(response.ok);
  };
  try {
    await body(p, net);
  } finally {
    await app.close();
  }
};

test("out of reach at the start: the page says so, and Try again goes on where the user was", () =>
  run({}, async (p, net) => {
    await p.start("Fix the login");
    // Back from the hosted checkout: that must survive the failed start.
    sessionStorage.setItem("suneiro.web.billingResult", "canceled");
    net.answer = tasksDown;
    await app.open(p.endpoint, net.fetch, () => screen().includes(UNREACHABLE));
    for (const name of ["Try again", "Sign out", "Help and support"]) assert.ok(button(name), name);
    assert.doesNotMatch(screen(), /octo\/hello|Fix the login|HTTP|Phantom|pressure/);

    await click(button("Try again"));
    await until("the second answer", () => button("Try again")?.disabled === false);
    assert.ok(screen().includes(UNREACHABLE));

    net.answer = () => undefined;
    await click(button("Try again"));
    await until("the list", () => app.titles().includes("Fix the login"));
    await until("the billing page", () => /You left checkout without subscribing/.test(screen()));
    assert.ok(!screen().includes(UNREACHABLE));
  }));

test("an account Suneiro Cloud isn't open for: it says so, and Sign out leads to the sign-in page", () =>
  run({}, async (p, net) => {
    net.answer = (path) => (path === "/v1/capabilities" ? refused(403, "cloud_invite_required", "Suneiro Cloud is invite-only. Ask for an invitation.") : undefined);
    await app.open(p.endpoint, net.fetch, () => screen().includes("Suneiro Cloud isn't open for your account yet."));
    assert.doesNotMatch(screen(), /invit/i);
    await click(button("Sign out"));
    await until("the sign-in page", () => button("Sign in to Suneiro Cloud"));
    assert.ok(!button("Try again"));
    await until("the session's end", () => p.requests.some((r) => r.path === "/v1/web-auth/signout"));
  }));

test("signed out while the next try is still reading: nothing of that account comes back", () =>
  run({}, async (p, net) => {
    await p.start("Secret plans");
    net.answer = tasksDown;
    await app.open(p.endpoint, net.fetch, () => screen().includes(UNREACHABLE));
    let release;
    let asked = 0;
    const held = new Promise((resolve) => (release = resolve));
    net.answer = async (path) => {
      if (path !== "/v1/tasks") return;
      asked++;
      await held;
    };
    await click(button("Try again"));
    await until("the list is being read", () => asked > 0);
    await click(button("Sign out"));
    await until("the sign-in page", () => button("Sign in to Suneiro Cloud"));
    release();
    await settle(30);
    assert.ok(button("Sign in to Suneiro Cloud"));
    assert.deepEqual([s().workspaces, s().repos, s().sessions], [[], [], {}]);
    assert.deepEqual(await api.listWorkspaces(), [], "nor in the transport, for the next account in this tab");
  }));

test("with a plan, while the cloud runs no tasks: every place to start one says so, as long as the server does", () => {
  const agents = [agent("claude", false), agent("codex", false)];
  return run({ agents }, async (p, net) => {
    p.repositories.push(fake.PRIVATE_REPO);
    await app.open(p.endpoint, net.fetch);
    await until("the notice", () => main().includes(CLOSED));
    assert.ok(button("Add GitHub repository"));
    assert.doesNotMatch(screen(), /deployment|credential|coming soon/i);

    // The private repository's dialog, with a branch that could be started otherwise.
    await act(() => actions.createWorkspace(fake.PRIVATE_REPO.id));
    await until("the branches", () => $("[data-branch-row]"));
    assert.ok(text($('[role="dialog"]')).includes(CLOSED));
    assert.equal(button("Start task").disabled, true);
    await act(async () => actions.closeNewTask());

    // A public one starts right away: refused in the same words.
    await act(() => actions.createWorkspace(fake.FAKE_REPO.id));
    assert.equal(s().toast.text, CLOSED);
    assert.deepEqual(s().workspaces, []);

    agents[0].available = true;
    await app.look();
    await until("tasks are open", () => !main().includes(CLOSED));
    const sessionId = app.sessionOf(await app.newChat());
    await act(async () => actions.setDraft(sessionId, "Fix it"));
    agents[0].available = false;
    await app.look();
    await until("the notice at the composer", () => main().includes(CLOSED));
    const send = [...doc.querySelectorAll("button")].find((b) => b.title === CLOSED);
    assert.equal(send?.disabled, true);
    assert.equal(s().drafts[sessionId], "Fix it");

    agents[0].available = true;
    await app.look();
    await until("tasks are open again", () => !main().includes(CLOSED));
    assert.ok(![NO_PLAN, PLAN_UNREAD].some((said) => main().includes(said)));
    assert.deepEqual(p.requests.filter((r) => r.method === "POST" && r.path === "/v1/tasks"), []);
  });
});

test("without a plan: said before a task is written, also while no tasks run, without a price, a date or a way to buy", () => {
  const agents = [agent("claude", false)];
  return run({ agents, plan: fake.plan("none") }, async (p, net) => {
    p.repositories.push(fake.PRIVATE_REPO);
    await app.open(p.endpoint, net.fetch);
    const check = (where, element) => {
      assert.ok(text(element).includes(NO_PLAN), `${where}: ${text(element)}`);
      assert.ok(!text(element).includes(CLOSED), where);
      assert.doesNotMatch(text(element), /[$€]|\b20\d\d\b|coming soon|invit/i, where);
      for (const name of ["Subscribe", "Manage billing", "Choose plan"]) assert.ok(!button(name, element), `${where}: ${name}`);
    };
    await until("the notice", () => main().includes("Cloud plan"));
    check("the first page", $("main"));
    assert.ok(button("Add GitHub repository"));
    agents[0].available = true;
    await app.look();
    check("tasks are open", $("main"));
    await act(() => actions.createWorkspace(fake.PRIVATE_REPO.id));
    check("the private repository's dialog", $('[role="dialog"]'));
    await act(async () => actions.closeNewTask());
    await app.newChat();
    check("the composer", $("main"));
    // The server says that there is one now.
    p.accounts.plan = fake.plan("active");
    await act(() => actions.readPlan());
    assert.ok(!main().includes(NO_PLAN));
  });
});

test("a plan that can't be read is never no plan: it says so, and Try again asks again", () =>
  run({ plan: { status: "unknown", plansUrl: "https://suneiro.com/pricing" } }, async (p, net) => {
    await app.open(p.endpoint, net.fetch);
    const unread = async (what) => {
      await until(what, () => main().includes(PLAN_UNREAD));
      assert.ok(button("Try again", $("main")), what);
      assert.doesNotMatch(screen(), /No active plan|No plan|don't have|needs a Cloud plan|needs an active plan/, what);
    };
    await unread("the server can't tell");
    p.accounts.plan = fake.plan("active");
    await click(button("Try again", $("main")));
    await until("the plan", () => !main().includes(PLAN_UNREAD));

    // Known to be missing, and then the cloud doesn't answer.
    p.accounts.plan = fake.plan("none");
    await act(() => actions.readPlan());
    assert.ok(main().includes(NO_PLAN));
    net.answer = (path) => (path === "/v1/capabilities" ? refused(503, "storage_pressure", "Upstream storage pressure") : undefined);
    await act(() => actions.readPlan());
    await unread("no answer");
    net.answer = () => undefined;
    await click(button("Try again", $("main")));
    await until("the plan again", () => main().includes(NO_PLAN));
  }));

test("GitHub's limit while a public repository is added: said as that, and nothing is added", () =>
  run({}, async (p, net) => {
    // steebchen/phantom apps/api/src/source.ts `sourceRateLimited`, thrown by public-repositories.ts.
    net.answer = (path) => (path === "/v1/repositories/public" ? Response.json({ error: { code: "source_verification_rate_limited", message: "GitHub is rate limiting source verification; retry in 1800 seconds", details: { retryAfterSeconds: 1800 } } }, { status: 503 }) : undefined);
    await app.open(p.endpoint, net.fetch);
    const before = s().repos;
    await act(() => actions.cloneRepo("octo/other"));
    assert.equal(s().toast.text, "GitHub is limiting requests right now. Try again in a few minutes.");
    assert.deepEqual(s().repos, before);
  }));

test("one agent of several is unavailable: named in plain words, and the message stays", () => {
  const agents = [agent("claude", true), agent("codex", false)];
  return run({ agents }, async (p, net) => {
    await app.open(p.endpoint, net.fetch);
    const sessionId = app.sessionOf(await app.newChat());
    await assert.rejects(api.configureCloudSession(sessionId, "codex", "gpt-cheap", null), { message: "Codex isn't available in Suneiro Cloud right now. Choose another model." });
    agents[0].available = false;
    agents[1].available = true;
    await app.look();
    await act(() => actions.send(sessionId, "Fix it"));
    assert.equal(s().toast.text, "Claude Code isn't available in Suneiro Cloud right now. Choose another model.");
    assert.equal(s().drafts[sessionId], "Fix it");
  });
});
