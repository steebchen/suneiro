import assert from "node:assert/strict";
import test from "node:test";
import { noAnswer, noteLimits } from "./noAnswer.mjs";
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
const NO_PLAN = "Running tasks needs a Cloud plan. Subscribing isn't available right now.";
const CONNECTING = "Connecting to Suneiro Cloud…";
const REFRESH = "/v1/web-auth/refresh";
const signIn = () => button("Sign in to Suneiro Cloud");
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
  const net = { answer: () => undefined, fetch: async (input, init) => (await net.answer(new URL(String(input)).pathname, init)) ?? p.fetch(input, init) };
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

test("signed in with a tenant API key: the tasks are there at once, without looking at the page again", () =>
  run({ session: undefined }, async (p) => {
    await p.start("Fix the login");
    await app.open(p.endpoint, p.fetch, signIn);
    await click(button("Use a tenant API key"));
    const field = $("input[type=password]");
    await act(async () => {
      Object.getOwnPropertyDescriptor(app.win.HTMLInputElement.prototype, "value").set.call(field, fake.FAKE_KEY);
      field.dispatchEvent(new app.win.Event("input", { bubbles: true }));
    });
    await click(button("Use key"));
    await until("the list", () => app.titles().includes("Fix the login"));
    assert.match(text($("aside [data-repo-id]")), /Fix the login/);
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

test("while the first reads have no answer yet: the page says that it is connecting", () =>
  run({}, async (p, net) => {
    await p.start("Fix the login");
    let release;
    let asked = 0;
    const held = new Promise((resolve) => (release = resolve));
    net.answer = async (path) => {
      if (path !== "/v1/capabilities") return;
      asked++;
      await held;
    };
    await app.open(p.endpoint, net.fetch, () => asked > 0);
    assert.equal(screen(), CONNECTING);
    release();
    await until("the list", () => app.titles().includes("Fix the login"));
    assert.ok(!screen().includes(CONNECTING));
  }));

for (const held of ["/v1/capabilities", "/v1/tasks"])
  test(`no answer from ${held} within 15 seconds at the first start: out of reach, and Try again goes on`, () =>
    run({}, async (p, net) => {
      await p.start("Fix the login");
      const limits = noteLimits();
      try {
        let asked = 0;
        net.answer = (path, init) => {
          if (path !== held) return;
          asked++;
          return noAnswer(init);
        };
        await app.open(p.endpoint, net.fetch, () => asked > 0);
        assert.deepEqual(limits.seconds(), [15]);
        await act(async () => limits.end());
        await until("the page", () => screen().includes(UNREACHABLE));
        assert.ok(button("Try again"));
        assert.ok(!signIn());
        net.answer = () => undefined;
        await click(button("Try again"));
        await until("the list", () => app.titles().includes("Fix the login"));
        assert.ok(!screen().includes(UNREACHABLE));
      } finally {
        limits.restore();
      }
    }));

test("after the start nothing has a limit: not reading, not starting a task, not its stream", () =>
  run({}, async (p, net) => {
    const limits = noteLimits();
    try {
      await app.open(p.endpoint, net.fetch);
      const atStart = limits.count();
      assert.ok(atStart > 0, "the reads at the start have one");
      const sent = [];
      net.answer = (path, init) => void sent.push([init?.method ?? "GET", path]);
      await app.newChat("Fix it");
      await app.look();
      assert.ok(sent.some(([method, path]) => method === "POST" && path === "/v1/tasks"));
      assert.ok(sent.some(([, path]) => path.endsWith("/events")));
      assert.ok(sent.some(([method, path]) => method === "GET" && path === "/v1/tasks"));
      assert.equal(limits.count(), atStart);
    } finally {
      limits.restore();
    }
  }));

for (const status of [429, 500, 503])
  test(`the session can't be checked at the start (${status}): out of reach, not signed out`, () =>
    run({}, async (p, net) => {
      await p.start("Fix the login");
      net.answer = (path) => (path === REFRESH ? refused(status, "busy", "Upstream busy") : undefined);
      await app.open(p.endpoint, net.fetch, () => s().ready);
      assert.ok(screen().includes(UNREACHABLE), screen());
      assert.ok(!signIn());
      await click(button("Try again"));
      await until("the second answer", () => button("Try again")?.disabled === false);
      assert.ok(screen().includes(UNREACHABLE));
      net.answer = () => undefined;
      await click(button("Try again"));
      await until("the list", () => app.titles().includes("Fix the login"));
    }));

test("signed out while Try again still asks for the session: its answer signs nobody in", () =>
  run({}, async (p, net) => {
    await p.start("Secret plans");
    net.answer = (path) => (path === REFRESH ? refused(503, "busy", "Upstream busy") : undefined);
    await app.open(p.endpoint, net.fetch, () => screen().includes(UNREACHABLE));
    let release;
    let asked = 0;
    const held = new Promise((resolve) => (release = resolve));
    net.answer = async (path) => {
      if (path !== REFRESH) return;
      asked++;
      await held;
    };
    await click(button("Try again"));
    await until("the session is being read", () => asked > 0);
    await click(button("Sign out"));
    // Its answer can still set a cookie, so the sign-out goes out after it, and until then nobody is called signed out.
    await until("the wait", () => screen().includes("Signing out…"));
    await settle(30);
    assert.ok(!signIn());
    const signedOut = () => p.requests.some((r) => r.path === "/v1/web-auth/signout");
    assert.ok(!signedOut());
    release();
    await until("the sign-in page", signIn);
    assert.ok(signedOut());
    await settle(30);
    assert.ok(signIn());
    assert.equal(s().cloudAccount.connected, false);
    assert.deepEqual(s().workspaces, []);
  }));

test("the session can't be renewed later on: 429 and 5xx keep the user signed in, a refusal says that the sign-in expired", () =>
  run({}, async (p, net) => {
    await p.start("Fix the login");
    await app.open(p.endpoint, net.fetch);
    let asked = 0;
    const renewal = (status) => (path) => {
      if (path === "/v1/tasks") return refused(401, "unauthorized", "Unauthorized");
      if (path !== REFRESH) return;
      asked++;
      return refused(status, "busy", "Upstream busy");
    };
    for (const status of [429, 503]) {
      asked = 0;
      net.answer = renewal(status);
      await app.look();
      await until("the renewal", () => asked > 0);
      await settle(30);
      assert.ok(!signIn(), String(status));
      assert.equal(s().cloudAccount.connected, true, String(status));
      assert.deepEqual(app.titles(), ["Fix the login"]);
      assert.ok(asked < 20, `asked ${asked} times`);
      net.answer = () => undefined;
      await act(() => api.cloudRefresh());
      assert.deepEqual(app.titles(), ["Fix the login"]);
    }
    net.answer = renewal(401);
    await app.look();
    await until("the sign-in page", signIn);
    assert.ok(screen().includes("Cloud sign-in expired; sign in again."));
  }));

test("capabilities that stay refused with a new token are not asked in a loop; after a failure they are read again after a pause", () =>
  run({}, async (p, net) => {
    await app.open(p.endpoint, net.fetch);
    let [asked, renewed, status] = [0, 0, 401];
    net.answer = async (path) => {
      if (path === REFRESH) renewed++;
      if (path !== "/v1/capabilities") return;
      asked++;
      // A loop must not keep the test's own timers from running.
      await new Promise((resolve) => setTimeout(resolve, 5));
      return status ? refused(status, status === 401 ? "unauthorized" : "busy", "Not now") : undefined;
    };
    try {
      await act(() => api.cloudCapabilities(true).catch(() => {}));
      await settle(300);
      assert.deepEqual([asked, renewed], [2, 1], "once more with the new token, and no more");
      await act(() => actions.loadCloudCatalogs());
      await settle(1500);
      assert.deepEqual([asked, renewed], [4, 2], "one read per action of the user");
      assert.equal(s().cloudAccount.connected, true);

      [asked, status] = [0, 503];
      await act(() => actions.loadCloudCatalogs());
      await settle(300);
      assert.equal(asked, 1);
      status = 0;
      await settle(1200);
      assert.equal(asked, 2, "read again by itself");
    } finally {
      status = 0;
    }
  }));

test("the sign-in page says that signing up is free and a task needs a plan, above Create account", () =>
  run({ session: undefined }, async (p, net) => {
    await app.open(p.endpoint, net.fetch, signIn);
    const said = "Sign-up is free. You need a plan to start a task.";
    assert.ok(screen().includes(said), screen());
    assert.ok(screen().indexOf(said) < screen().indexOf("Create account"));
    assert.doesNotMatch(screen(), /Run coding tasks/);
  }));

test("before the first task: what the agent can reach, until it is confirmed once in this browser", () =>
  run({ plan: fake.plan("none"), billing: true }, async (p, net) => {
    const said = "The agent works without asking you first. It changes files, runs commands and uses the open internet on its own, in a cloud computer. Text hidden in a repository or on a web page can mislead it, so don't give it repositories or messages with secrets in them.";
    await app.open(p.endpoint, net.fetch);
    await act(() => actions.createWorkspace(fake.FAKE_REPO.id));
    await until("the plan's notice", () => main().includes("Starting a Cloud task needs an active plan."));
    assert.ok(!main().includes(said), "one thing at a time: nothing can be started without a plan");
    p.accounts.plan = fake.plan("active");
    await act(() => actions.readPlan());
    await until("the sentence", () => main().includes(said));
    await click(button("I understand"));
    assert.ok(!main().includes(said));
    await act(() => actions.createWorkspace(fake.FAKE_REPO.id));
    await settle(30);
    assert.ok(!main().includes(said), "not at the next task");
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
    assert.equal(s().toast.text, "GitHub is limiting requests right now. Try again in 30 minutes.");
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
    const { outgoing } = s().views[sessionId];
    assert.deepEqual([outgoing.state, outgoing.text, outgoing.reason], ["refused", "Fix it", "Claude Code isn't available in Suneiro Cloud right now. Choose another model."]);
  });
});
