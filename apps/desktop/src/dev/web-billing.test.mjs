import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

// The web's account and billing pages, the way through a hosted page and back, and what a
// missing plan blocks. Real modules through Vite in the web build's mode, on the in-memory Phantom.
const useSyncExternalStore = React.useSyncExternalStore;
React.useSyncExternalStore = (subscribe, getSnapshot) => useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

const storage = () => {
  const map = new Map();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) };
};
const listeners = new Map();
const fire = (type, event = {}) => {
  for (const fn of listeners.get(type) ?? []) fn(event);
};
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
const [{ setTransport }, { PhantomWebTransport }, { WebAuth }, store, plans, billing, { App }, { PrivateTaskDialog }, { setPlatform }, { webPlatform }, fake] = await Promise.all(
  ["/src/lib/transport.ts", "/src/lib/web/phantomTransport.ts", "/src/lib/web/webAuth.ts", "/src/lib/store.ts", "/src/lib/plans.ts", "/src/lib/web/billing.ts", "/src/App.tsx", "/src/components/PrivateTaskDialog.tsx", "/src/lib/platform.ts", "/src/lib/web/platformWeb.ts", "/src/dev/fakePhantom.ts"].map(mod),
);
setPlatform(webPlatform);
const { actions, useStore } = store;
const { usePlanStore, PLANS } = plans;
const { useBilling } = billing;
const initial = useStore.getState();
const idle = useBilling.getState();
Object.assign(billing.timing, { pollMs: 5, successMs: 400, settleMs: 40 });
let opened = [];
billing.browser.assign = (url) => opened.push(url);

const until = async (what, done) => {
  for (let i = 0; i < 200; i++) {
    if (await done()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`timed out: ${what}`);
};

const SESSION = { subject: "user_1" };
/** A signed-in tab on `phantom`; the same phantom and sessionStorage again is the page after a full navigation. */
async function tab(phantom) {
  useStore.setState(initial, true);
  useBilling.setState(idle, true);
  usePlanStore.getState().reset();
  const auth = new WebAuth({ endpoint: phantom.endpoint, redirectUri: "https://app.test/", fetch: phantom.fetch, storage: sessionStorage, linkStorage: localStorage });
  const t = new PhantomWebTransport({ endpoint: phantom.endpoint, auth, fetch: phantom.fetch, resolveRevision: fake.fakeResolver, reconnectMs: 5, draftStorage: sessionStorage });
  setTransport(t);
  await auth.resume();
  await actions.init();
  await until("signed in", () => useStore.getState().cloudAccount?.connected && Object.keys(useStore.getState().cloudFeatures).length > 0);
  return t;
}
/** The app starting at `address`, as boot.ts and App do it. */
async function arrive(phantom, address) {
  billing.noteReturn(new URL(address, "https://app.test"));
  const t = await tab(phantom);
  return { t, done: billing.resumeBilling() };
}
const phantom = (options = {}) => {
  sessionStorage.map.clear();
  opened = [];
  return fake.fakePhantom({ session: SESSION, billing: true, plan: fake.plan("none"), ...options });
};
const open = () => {
  const s = useStore.getState();
  const sessionId = s.selectedSession[s.selectedWorkspace];
  return { workspaceId: s.selectedWorkspace, sessionId, draft: s.drafts[sessionId] ?? "" };
};
const page = (name) => {
  useStore.setState({ page: name });
  return renderToStaticMarkup(createElement(App));
};
const calls = (p, method, path) => p.requests.filter((r) => r.method === method && r.path === path);
/** Buttons by their text or label. */
const button = (html, name) => html.match(/<button[^>]*>.*?<\/button>/gs)?.find((b) => b.includes(`aria-label="${name}"`) || b.replace(/<[^>]+>/g, "").trim() === name);

test("billing calls send the caller's sign-in and a plan ID, and take only a hosted page back", async () => {
  const p = phantom();
  const t = await tab(p);
  try {
    assert.equal(await t.invoke("cloud_billing_checkout", { planId: "cloud-pro" }), "https://billing.test/checkout?plan=cloud-pro");
    const [call] = calls(p, "POST", "/v1/billing/checkout");
    assert.deepEqual(call.body, { planId: "cloud-pro" });
    assert.equal(call.headers.authorization, `Bearer ${fake.FAKE_KEY}`);
    assert.equal(call.headers["idempotency-key"], undefined);
    p.accounts.plan = fake.plan("active");
    assert.equal(await t.invoke("cloud_billing_portal"), "https://billing.test/portal");
    assert.deepEqual(calls(p, "POST", "/v1/billing/portal")[0].body, {});
    for (const url of ["javascript:alert(1)", "http://billing.test/x", "https://user:pw@billing.test/", undefined]) {
      const auth = new WebAuth({ endpoint: p.endpoint, redirectUri: "https://app.test/", fetch: p.fetch });
      auth.connectKey("k", "key:t:k");
      const hostile = new PhantomWebTransport({ endpoint: p.endpoint, auth, fetch: async () => Response.json({ url }) });
      await assert.rejects(hostile.invoke("cloud_billing_portal"), /without a billing page/, String(url));
    }
  } finally {
    t.close();
  }
});

test("each refusal gets its own sentence, never the server's text", async () => {
  const p = phantom();
  const t = await tab(p);
  try {
    for (const [status, code, details, message] of [
      [400, "unknown_plan", undefined, /can't be subscribed to right now/],
      [403, "native_sign_in_required", undefined, /signed in with an API key/],
      [404, "no_billing_account", undefined, /no billing record/],
      [409, "already_subscribed", undefined, /already has a subscription\. Open Manage billing/],
      [409, "payment_open", undefined, /^An earlier checkout is still open\. This does not confirm payment\. To avoid paying twice, wait until it closes before subscribing again\./],
      [429, "billing_rate_limited", { retryAfterSeconds: 130 }, /Try again in 3 minutes/],
      [429, "billing_rate_limited", undefined, /in a few minutes/],
      [503, "billing_unavailable", undefined, /isn't available right now/],
      [500, "boom", undefined, /couldn't be opened/],
    ]) {
      p.accounts.refuse = { status, code, details };
      await billing.openCheckout("cloud-pro");
      const { problem, leaving } = useBilling.getState();
      assert.match(problem.message, message, code);
      assert.doesNotMatch(problem.message, /internal billing detail/);
      assert.equal(leaving, null, `${code}: the buttons work again`);
    }
    assert.deepEqual(opened, []);
    assert.equal(sessionStorage.getItem("suneiro.web.leave"), null, "nothing is kept when the user never left");

    // The next step fits: an existing subscription is managed, not bought again.
    p.accounts.refuse = { status: 409, code: "already_subscribed" };
    await billing.openCheckout("cloud-pro");
    let html = page("billing");
    assert.ok(button(html, "Manage billing"));
    assert.ok(!button(html, "Subscribe to Cloud Pro"));

    // An outage shows as one, without buttons that can't work.
    p.accounts.refuse = { status: 503, code: "billing_unavailable" };
    await billing.openCheckout("cloud-pro");
    html = page("billing");
    assert.match(html, /Billing isn(&#x27;|')t available right now/);
    assert.ok(button(html, "Try again") && !button(html, "Manage billing") && !button(html, "Subscribe to Cloud Pro"));
  } finally {
    t.close();
  }
});

test("the plan in plain words: state, paid until, cancelled, failed payment, ended", async () => {
  const p = phantom();
  const t = await tab(p);
  const end = billing.day("2027-01-20T12:00:00.000Z");
  const show = async (plan) => {
    p.accounts.plan = plan;
    await actions.readPlan();
    return page("billing").replaceAll("&#x27;", "'");
  };
  try {
    for (const [plan, texts, action, never] of [
      [fake.plan("active"), ["Your plan is active.", "Cloud Pro", "Paid until", end], "Manage billing", /renew/],
      [fake.plan("active", { cancelAtPeriodEnd: false }), ["Your plan is active.", `It renews on ${end}.`], "Manage billing", /cancelled/i],
      [fake.plan("active", { cancelAtPeriodEnd: true }), ["Your plan is cancelled.", `You can use it until ${end}. It won't renew.`], "Manage billing", /plan is active/],
      [fake.plan("trialing"), ["You are on a trial.", "Trial until", end], "Manage billing", /Paid until/],
      [fake.plan("past_due"), ["Your last payment failed.", "You can't start Cloud tasks until it is paid.", "Paid until"], "Manage billing", /You can still start/],
      [fake.plan("past_due", { entitled: true }), ["Your last payment failed.", "You can still start tasks for now."], "Manage billing", /can't start/],
      [fake.plan("canceled"), ["Your plan has ended.", "Starting a Cloud task needs an active plan."], "Subscribe to Cloud Pro", /renew/],
      [fake.plan("active", { entitled: false }), ["Your plan doesn't allow new Cloud tasks right now."], "Manage billing", /plan is active/],
      [fake.plan("none"), ["You don't have a Cloud plan."], "Subscribe to Cloud Pro", /Paid until/],
      [{ status: "unknown", plansUrl: "https://suneiro.com/pricing" }, ["Suneiro Cloud can't check your plan right now."], "Check again", /don't have/],
      [undefined, ["Suneiro Cloud doesn't report a plan for this account."], "Subscribe to Cloud Pro", /don't have|active/],
    ]) {
      const html = await show(plan);
      const main = html.slice(html.indexOf("<main"));
      const what = JSON.stringify(plan);
      for (const text of texts) assert.ok(main.includes(text), `${what}: "${text}"`);
      assert.ok(button(main, action), `${what}: ${action}`);
      assert.doesNotMatch(main, never, what);
    }
    // Usage is shown exactly as the API sends it.
    const usage = { turnsToday: 7, sandboxMinutesThisPeriod: 40, periodEnd: "2027-01-20T12:00:00.000Z", limits: { dailyTurns: 55, monthlySandboxMinutes: null } };
    const used = await show(fake.plan("active", { usage }));
    assert.match(used, /7 \/ 55 turns today/);
    assert.doesNotMatch(used, /sandbox min/);
  } finally {
    t.close();
  }
});

test("billing says how long chats are kept exactly as Suneiro Cloud does, or not at all", async () => {
  for (const [options, sentence] of [
    [{ retentionDays: 7 }, "Tasks are deleted 7 days after they were created."],
    [{ retentionDays: null }, "Tasks are kept until you delete them."],
    [{}, null],
  ]) {
    for (const billingOn of [true, false]) {
      const p = phantom({ plan: fake.plan("active"), billing: billingOn, ...options });
      const t = await tab(p);
      const what = JSON.stringify({ ...options, billingOn });
      const check = (html, where) => {
        assert.doesNotMatch(html, /history stay|not affected/, `${what}, ${where}`);
        assert.equal(html.split(/Tasks are [^<]*? (?:created|them)\./).length - 1, sentence ? 1 : 0, `${what}, ${where}: said once, if at all`);
        if (sentence) assert.ok(html.includes(sentence), `${what}, ${where}`);
      };
      try {
        await actions.createWorkspace(fake.FAKE_REPO.id);
        const { sessionId, workspaceId } = open();
        await actions.send(sessionId, "Add tests");
        await until("answered", () => useStore.getState().views[sessionId].transcript.items.some((it) => it.kind === "assistant"));
        if (!billingOn) check(page("billing"), "active plan, billing unavailable");
        for (const plan of [fake.plan("none"), fake.plan("canceled"), fake.plan("past_due"), fake.plan("active", { entitled: false })]) {
          p.accounts.plan = plan;
          await actions.readPlan();
          check(page("billing"), `billing, ${plan.status}`);
          useStore.setState({ selectedWorkspace: workspaceId });
          check(page("workspace"), `task, ${plan.status}`);
        }
      } finally {
        t.close();
      }
    }
  }
});

test("the three plans stand there with price and features, and each button sends its own plan", async () => {
  const p = phantom();
  const t = await tab(p);
  try {
    for (const plan of [fake.plan("none"), fake.plan("canceled", { planId: "cloud-starter" }), fake.plan("canceled", { planId: "cloud-team" })]) {
      p.accounts.plan = plan;
      await actions.readPlan();
      const html = page("billing");
      assert.deepEqual(html.match(/aria-label="Subscribe to [^"]*"/g), PLANS.map(({ name }) => `aria-label="Subscribe to ${name}"`), String(plan.planId));
      for (const { features, priceDisplay } of PLANS) for (const text of [...features, priceDisplay]) assert.ok(html.includes(text), text);
      assert.match(html, /When a task has used its minutes or model requests, you can continue it with the same amount again\. All of it counts towards your plan\./);
      assert.doesNotMatch(html, /Your choice/);
    }
    for (const { id } of PLANS) {
      await billing.openCheckout(id);
      useBilling.setState({ leaving: null });
    }
    assert.deepEqual(calls(p, "POST", "/v1/billing/checkout").map((call) => call.body), PLANS.map(({ id }) => ({ planId: id })));
  } finally {
    t.close();
  }
});

test("the terms and the refund policy are linked where a plan can be bought, and nothing says that anybody agrees to them", async () => {
  const p = phantom();
  const t = await tab(p);
  try {
    for (const plan of ["none", "active", "past_due", "canceled"]) {
      p.accounts.plan = fake.plan(plan);
      await actions.readPlan();
      for (const outcome of [null, "active", "late", "canceled"]) {
        useBilling.setState({ outcome });
        for (const name of ["billing", "account"]) {
          const html = page(name);
          const links = html.match(/href="https:\/\/suneiro\.com\/(terms|refunds)"/g) ?? [];
          assert.equal(links.length, html.includes('aria-label="Subscribe to ') ? 2 : 0, `${name}, ${plan}, ${outcome}`);
          assert.doesNotMatch(html, /\bagree/i, `${name}, ${plan}, ${outcome}`);
        }
      }
    }
  } finally {
    t.close();
  }
});

test("a plan picked on the website is marked on the Billing page after the sign-in; it starts no checkout", async () => {
  const p = phantom();
  const goTo = async (address) => {
    const { t, done } = await arrive(p, address);
    await done;
    const { page: at } = useStore.getState();
    const html = page("billing");
    t.close();
    return { at, marked: html.match(/<li[^>]*aria-current="true".*?Subscribe to [^"]*/gs)?.map((li) => li.match(/Subscribe to .*/)[0]) ?? [], html };
  };
  const signedIn = await goTo("/?plan=cloud-team");
  assert.deepEqual([signedIn.at, signedIn.marked], ["billing", ["Subscribe to Cloud Team"]]);
  assert.match(signedIn.html, /Your choice/);
  assert.equal(sessionStorage.getItem("suneiro.web.plan"), null);
  assert.notEqual((await goTo("/")).at, "billing", "once");

  // Signed out: it waits for the sign-in, which loads the page again.
  assert.equal(billing.noteReturn(new URL("https://app.test/?plan=cloud-starter")), true);
  setTransport({ invoke: async (command) => (command === "cloud_account" ? { connected: false } : []) });
  await billing.resumeBilling();
  assert.equal(sessionStorage.getItem("suneiro.web.plan"), "cloud-starter");
  assert.deepEqual((await goTo("/?code=x")).marked, ["Subscribe to Cloud Starter"]);

  for (const id of ["cloud-free", "", "%3Cscript%3E"]) {
    const { at, marked } = await goTo(`/?plan=${id}`);
    assert.notEqual(at, "billing", id);
    assert.deepEqual(marked, [], id);
  }
  assert.equal(calls(p, "POST", "/v1/billing/checkout").length, 0);
  assert.deepEqual(opened, []);
});

test("the account page names the plan and leads to Billing", async () => {
  const p = phantom();
  const t = await tab(p);
  try {
    for (const [plan, said, label] of [
      [fake.plan("none"), /You don&#x27;t have a Cloud plan/, "See plans"],
      [fake.plan("active", { planId: "cloud-team" }), /Your plan is active.*Cloud Team/s, "Billing"],
      [fake.plan("canceled"), /Your plan has ended/, "See plans"],
    ]) {
      p.accounts.plan = plan;
      await actions.readPlan();
      const html = page("account").match(/<section aria-label="Plan".*?<\/section>/s)[0];
      assert.match(html, said);
      assert.ok(button(html, label), label);
    }
  } finally {
    t.close();
  }
});

test("outside the plans on offer, no limit, price or amount appears that the API did not send", async () => {
  const p = phantom();
  const t = await tab(p);
  try {
    await actions.createWorkspace(fake.FAKE_REPO.id);
    for (const plan of [fake.plan("none"), fake.plan("active"), fake.plan("canceled")]) {
      p.accounts.plan = plan;
      await actions.readPlan();
      for (const name of [...(plan.status === "active" ? ["billing"] : []), "account", "settings", "workspace"]) {
        const html = page(name);
        assert.doesNotMatch(html, /TBA|[$€£]\s?\d|\d+ (turns|cloud tasks?|sandbox)|at a time|per (month|day)/i, `${name}, ${plan.status}`);
        for (const { features, priceDisplay } of PLANS) for (const text of [...features, priceDisplay]) assert.ok(!html.includes(text), `${name}: ${text}`);
      }
    }
  } finally {
    t.close();
  }
});

test("while billing is unavailable the page says so and has no subscribe or manage button", async () => {
  const notOnSale = /Running tasks needs a Cloud plan\. Subscribing isn't available right now\./;
  for (const [options, message, start] of [
    [{ billing: false }, /Billing isn't available right now, so you can't subscribe or change a plan here/, notOnSale],
    // A Phantom from before the billing routes says nothing about them.
    [{ billing: false, features: { billing: undefined } }, /Billing isn't available right now/, notOnSale],
    [{ nativeOwner: false, session: { subject: "key:tenant-1:key-1" } }, /You are signed in with an API key/, /Starting a Cloud task needs an active plan\..*Subscribing isn't available right now\./s],
  ]) {
    const p = phantom(options);
    const t = await tab(p);
    try {
      await actions.createWorkspace(fake.FAKE_REPO.id);
      const html = page("billing").replaceAll("&#x27;", "'");
      assert.match(html, message);
      assert.match(html, /You don't have a Cloud plan/);
      for (const name of ["Subscribe to Cloud Pro", "Subscribe", "Manage billing"]) assert.ok(!button(html, name), name);
      const draft = page("workspace").replaceAll("&#x27;", "'");
      assert.match(draft.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "), start);
      assert.ok(!button(draft, "Subscribe"));
      assert.equal(p.requests.filter((r) => r.path.startsWith("/v1/billing")).length, 0);
    } finally {
      t.close();
    }
  }
});

test("without a plan nothing is started: the draft stays, and the way to subscribe is next to it", async () => {
  const p = phantom();
  const t = await tab(p);
  try {
    await actions.createWorkspace(fake.FAKE_REPO.id);
    const { sessionId } = open();
    actions.setDraft(sessionId, "Fix the login");
    let html = page("workspace");
    assert.match(html, /aria-label="Plan needed"/);
    assert.ok(button(html, "Subscribe"));
    assert.match(html.match(/<button[^>]*title="Starting a Cloud task needs an active plan"[^>]*>/)[0], /disabled=""/);
    const dialog = renderToStaticMarkup(createElement(PrivateTaskDialog, { repoId: fake.FAKE_REPO.id, onClose: () => {} }));
    assert.match(dialog, /aria-label="Plan needed"/);

    // The plan ended a moment ago and this tab doesn't know yet: Suneiro Cloud refuses, the message comes back.
    p.accounts.plan = fake.plan("active");
    await actions.readPlan();
    html = page("workspace");
    assert.doesNotMatch(html, /Plan needed/);
    p.accounts.plan = fake.plan("canceled");
    actions.setDraft(sessionId, "");
    await actions.send(sessionId, "Fix the login");
    await until("explained", () => usePlanStore.getState().current?.status === "canceled");
    const kept = () => useStore.getState().views[sessionId].outgoing;
    assert.deepEqual([kept().state, kept().text, kept().reason, open().draft], ["refused", "Fix the login", "Suneiro Cloud needs an active plan.", ""]);
    assert.equal(p.tasks.size, 0);
    assert.equal(useStore.getState().toast, null, "the notice explains it, not the server's text");
    assert.match(page("workspace"), /aria-label="Plan needed"/);

    // A refusal still counts when the cloud can't say which plan it is.
    p.accounts.plan = fake.plan("active");
    await actions.readPlan();
    const real = t.handlers.cloud_capabilities;
    p.accounts.plan = fake.plan("none");
    t.handlers.cloud_capabilities = async (a) => ({ ...(await real(a)), plan: { status: "unknown" } });
    await actions.sendAgain(sessionId);
    await until("asked again", () => usePlanStore.getState().current?.status === "unknown");
    assert.equal(usePlanStore.getState().required, true);
    t.handlers.cloud_capabilities = real;
  } finally {
    t.close();
  }
});

// Statuses, codes, messages and details as Phantom sends them (service.ts, principals.ts, plan-admission.ts).
const TURNS = "Each turn comes back 24 hours after you used it. No plan has more turns.";
for (const [name, refuse, said] of [
  ["50 turns in 24 hours", { status: 429, code: "daily_limit", message: "Tenant daily admission limit reached" }, `You've used all your cloud turns of the last 24 hours. ${TURNS}`],
  ["the plan's turns", { status: 402, code: "plan_limit_reached", message: "Your plan's daily turn limit is reached", details: { limit: "dailyTurns", used: 50, allowed: 50, resetsAt: "2027-01-16T00:00:00.000Z", plan: "cloud-pro" } }, `You've used all 50 cloud turns of the last 24 hours. ${TURNS}`],
  ["3 running tasks", { status: 429, code: "concurrency_limit", message: "Tenant concurrency limit reached" }, "You already run as many cloud tasks as you can at once. Wait for one to finish, or stop one."],
  ["5 held tasks, all finished", { status: 429, code: "concurrency_limit", message: "Your cloud tasks already hold 5 of 5 sandboxes.", details: { limit: "sandboxes", used: 5, allowed: 5 } }, "You hold the most cloud tasks you can (5), running and finished together. A finished task counts until its time is over, up to about two and a half hours after you created it. Continue in one of them, or try again later."],
])
  test(`an account limit is said as it is, without a paywall: ${name}`, async () => {
    const p = phantom({ plan: fake.plan("active") });
    const t = await tab(p);
    try {
      await actions.createWorkspace(fake.FAKE_REPO.id);
      const { sessionId } = open();
      p.capacity.refuse = refuse;
      await actions.send(sessionId, "Fix the login");
      const { outgoing } = useStore.getState().views[sessionId];
      assert.deepEqual([outgoing.state, outgoing.text, outgoing.reason], ["refused", "Fix the login", said]);
      assert.equal(usePlanStore.getState().required, false);
      assert.doesNotMatch(page("workspace").replace(/<[^>]+>/g, " "), /UTC|HTTP|Phantom|Tenant|Subscribe|Upgrade|needs an active/);
    } finally {
      t.close();
    }
  });

test("the plan's model requests of the day are used up: the message stays and says when it goes on", async () => {
  const p = phantom({ plan: fake.plan("active") });
  const t = await tab(p);
  try {
    await actions.createWorkspace(fake.FAKE_REPO.id);
    const { sessionId } = open();
    p.capacity.refuse = { status: 402, code: "plan_limit_reached", message: "Your plan's model requests for today are used up", details: { limit: "dailyModelRequests", used: 3012, allowed: 3000, resetsAt: "2027-01-16T00:00:00.000Z", plan: "cloud-pro", upgradeUrl: "https://suneiro.com/pricing" } };
    await actions.send(sessionId, "Fix the login");
    const { outgoing } = useStore.getState().views[sessionId];
    assert.deepEqual([outgoing.state, outgoing.text, outgoing.reason], ["refused", "Fix the login", "You've used all 3000 model requests of your plan for today. You can go on from 2027-01-16 00:00 UTC."]);
    assert.equal(usePlanStore.getState().required, false);
    assert.doesNotMatch(page("workspace").replace(/<[^>]+>/g, " "), /HTTP|Phantom|needs an active/);
  } finally {
    t.close();
  }
});

test("Suneiro Cloud is full: said in plain words, the message and image stay, no paywall, and it can be sent again", async () => {
  const p = phantom({ plan: fake.plan("active") });
  const t = await tab(p);
  try {
    await actions.createWorkspace(fake.FAKE_REPO.id);
    const { sessionId } = open();
    const image = await t.invoke("save_attachment", { mimeType: "image/png", data: "iVBORw0KGgo=" });
    p.capacity.full = true;
    await actions.send(sessionId, "Fix the login", [image]);
    const html = page("workspace");
    assert.match(html, /role="alert"[^>]*><p[^>]*><span[^>]*>Not sent\.<\/span> Suneiro Cloud is full right now\. Try again in a few minutes\. If it stays full for several hours, try again after [^.<]+\.</);
    assert.doesNotMatch(html.replace(/<[^>]+>/g, " "), /beta|budget|exhausted|HTTP|Phantom|Subscribe|Upgrade|needs an active|limit reached/i);
    const { outgoing } = useStore.getState().views[sessionId];
    assert.deepEqual([outgoing.text, outgoing.images], ["Fix the login", [image]]);
    const { required, limitReached, inviteRequired } = usePlanStore.getState();
    assert.deepEqual({ required, limitReached, inviteRequired }, { required: false, limitReached: null, inviteRequired: false });
    p.capacity.full = false;
    await actions.sendAgain(sessionId);
    assert.equal(p.tasks.size, 1);
    assert.equal(calls(p, "POST", "/v1/tasks").length, 2, "one request per click, nothing is resent by itself");
  } finally {
    t.close();
  }
});

test("a failed payment or an ended plan blocks new messages too; the chat and what was typed stay", async () => {
  const p = phantom({ plan: fake.plan("active") });
  const t = await tab(p);
  try {
    await actions.createWorkspace(fake.FAKE_REPO.id);
    const { sessionId, workspaceId } = open();
    await actions.send(sessionId, "Add tests");
    await until("answered", () => useStore.getState().views[sessionId].transcript.items.some((it) => it.kind === "assistant"));
    for (const status of ["past_due", "canceled"]) {
      p.accounts.plan = fake.plan(status);
      await actions.readPlan();
      useStore.setState({ page: "workspace", selectedWorkspace: workspaceId });
      actions.setDraft(sessionId, "And docs");
      const s = useStore.getState();
      assert.ok(s.workspaces.some((w) => w.id === workspaceId));
      assert.ok(s.views[sessionId].transcript.items.some((it) => it.kind === "user" && it.text === "Add tests"));
      const html = page("workspace");
      assert.match(html, /New messages need an active Cloud plan\./);
      assert.ok(button(html, status === "past_due" ? "Manage billing" : "Subscribe"));
      if (status === "past_due") assert.match(html, /Your last payment failed\./);
      assert.match(html.match(/<button[^>]*title="New messages need an active Cloud plan"[^>]*>/)[0], /disabled=""/);
      // The plan can end before the app knows: a refused message stays in the chat.
      actions.setDraft(sessionId, "");
      if (useStore.getState().views[sessionId].outgoing) await actions.sendAgain(sessionId);
      else await actions.send(sessionId, "And docs");
      assert.deepEqual([useStore.getState().views[sessionId].outgoing.state, useStore.getState().views[sessionId].outgoing.text], ["refused", "And docs"]);
    }
    assert.equal((await t.invoke("session_events", { sessionId })).length > 0, true);
  } finally {
    t.close();
  }
});

/** A draft, and Subscribe clicked: the browser is on the hosted page now. */
async function subscribe(p) {
  opened = [];
  const t = await tab(p);
  await actions.createWorkspace(fake.FAKE_REPO.id);
  const draft = open();
  actions.setDraft(draft.sessionId, "Fix the login");
  actions.openBilling();
  await billing.openCheckout("cloud-pro");
  assert.deepEqual(opened, ["https://billing.test/checkout?plan=cloud-pro"], "in this tab");
  assert.doesNotMatch(JSON.stringify([...sessionStorage.map]), new RegExp(`${fake.FAKE_KEY}|billing\\.test`), "neither the sign-in nor the hosted address is kept");
  fire("pagehide");
  t.close();
  return draft;
}

test("back from checkout: the page waits for the confirmation, then the plan is active and the draft is there", async () => {
  const p = phantom();
  const draft = await subscribe(p);
  const { t, done } = await arrive(p, "/?checkout=success");
  try {
    await until("waiting", () => useBilling.getState().wait === "success");
    assert.equal(useStore.getState().page, "billing");
    let html = page("billing");
    assert.match(html, /Waiting for the confirmation to reach Suneiro Cloud/);
    assert.doesNotMatch(html, /Your plan is active/, "a return address is not a payment");
    assert.ok(!button(html, "Subscribe to Cloud Pro"), "nobody pays twice");
    p.accounts.plan = fake.plan("active");
    await done;
    assert.equal(useBilling.getState().outcome, "active");
    html = page("billing");
    assert.match(html, /You can start Cloud tasks/);
    assert.ok(button(html, "Back to your draft"));
    assert.deepEqual({ sessionId: open().sessionId, draft: open().draft }, { sessionId: draft.sessionId, draft: "Fix the login" });
    assert.deepEqual([...sessionStorage.map.keys()], [], "nothing is kept once the draft is back");
    await actions.send(draft.sessionId, open().draft);
    assert.equal(p.tasks.size, 1);
  } finally {
    t.close();
  }
});

test("the wait is bounded, a late confirmation can be checked, and a reload keeps the draft", { timeout: 20_000 }, async () => {
  const p = phantom();
  const draft = await subscribe(p);
  billing.timing.successMs = 40;
  const first = await arrive(p, "/?checkout=success");
  await first.done;
  assert.equal(useBilling.getState().outcome, "late");
  const html = page("billing");
  assert.match(html, /You don(&#x27;|')t need to subscribe again/);
  assert.ok(button(html, "Check again") && !button(html, "Subscribe to Cloud Pro"));
  const reads = calls(p, "GET", "/v1/capabilities").length;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(calls(p, "GET", "/v1/capabilities").length, reads, "it stopped asking");
  // Edited and reloaded meanwhile: the newer text comes back, and the reload doesn't wait again.
  actions.setDraft(draft.sessionId, "Fix the login page");
  fire("pagehide");
  first.t.close();
  const second = await arrive(p, "/");
  try {
    await second.done;
    assert.equal(useStore.getState().page, "workspace");
    assert.equal(open().draft, "Fix the login page");
    assert.equal(useBilling.getState().outcome, null);
    p.accounts.plan = fake.plan("active");
    await billing.waitForPlan("success");
    assert.equal(useBilling.getState().outcome, "active");
  } finally {
    billing.timing.successMs = 400;
    second.t.close();
  }
});

test("leaving checkout, coming back without a word, and a changed plan from the portal", async () => {
  const p = phantom();
  await subscribe(p);
  const left = await arrive(p, "/?checkout=canceled");
  await left.done;
  let html = page("billing");
  assert.match(html, /You left checkout without subscribing/);
  assert.ok(button(html, "Subscribe to Cloud Pro"));
  assert.equal(open().draft, "Fix the login");
  fire("pagehide");
  left.t.close();
  const reloaded = await arrive(p, "/");
  await reloaded.done;
  assert.equal(useStore.getState().page, "workspace", "a reload does not go back to billing");
  assert.equal(open().draft, "Fix the login");
  reloaded.t.close();

  // The provider returned to the plain address, or the user pressed Back.
  await subscribe(p);
  const plain = await arrive(p, "/");
  await until("checking", () => useBilling.getState().wait === "maybe");
  html = page("billing");
  assert.doesNotMatch(html, /Checkout is finished/);
  assert.ok(button(html, "Subscribe to Cloud Pro"));
  await plain.done;
  assert.equal(useBilling.getState().outcome, null);
  plain.t.close();

  p.accounts.plan = fake.plan("active", { cancelAtPeriodEnd: false });
  opened = [];
  const before = await tab(p);
  await billing.openPortal();
  assert.deepEqual(opened, ["https://billing.test/portal"]);
  before.close();
  const back = await arrive(p, "/?billing=return");
  try {
    await until("checking", () => useBilling.getState().wait === "portal");
    p.accounts.plan = fake.plan("active", { cancelAtPeriodEnd: true });
    await back.done;
    assert.match(page("billing"), /Your plan is cancelled\./);
  } finally {
    back.t.close();
  }
});

test("signed out on the way back: the result and the draft wait for the sign-in, for the same account only", async () => {
  const p = phantom();
  const draft = await subscribe(p);
  p.accounts.plan = fake.plan("active");
  billing.noteReturn(new URL("https://app.test/?checkout=success"));
  const out = new WebAuth({ endpoint: p.endpoint, redirectUri: "https://app.test/", fetch: async () => new Response("{}", { status: 401 }) });
  setTransport(new PhantomWebTransport({ endpoint: p.endpoint, auth: out, fetch: p.fetch, draftStorage: sessionStorage }));
  await billing.resumeBilling();
  assert.equal(sessionStorage.getItem("suneiro.web.billingResult"), "success");
  const kept = [...sessionStorage.map];

  const same = await arrive(p, "/");
  await same.done;
  assert.equal(open().draft, "Fix the login");
  assert.equal(useBilling.getState().outcome, "active");
  same.t.close();

  sessionStorage.map.clear();
  for (const [k, v] of kept) sessionStorage.setItem(k, v);
  // Even where both accounts can open the task the text was written in.
  const shared = fake.fakePhantom({ session: { subject: "user_2" }, billing: true, plan: fake.plan("active") });
  const owner = await tab(shared);
  await actions.createWorkspace(fake.FAKE_REPO.id);
  await actions.send(open().sessionId, "Start");
  owner.close();
  const [taskId] = shared.tasks.keys();
  sessionStorage.setItem("suneiro.web.leave", JSON.stringify({ ...JSON.parse(sessionStorage.getItem("suneiro.web.leave")), drafts: { [taskId]: "Fix the login" } }));
  const other = await arrive(shared, "/");
  await other.done;
  assert.deepEqual(useStore.getState().drafts, {});
  assert.equal(useStore.getState().page, "billing", "the result itself still shows the plan");
  assert.equal(sessionStorage.getItem("suneiro.web.leave"), null);
  other.t.close();
});

test("the browser's Back button and a plan bought elsewhere are noticed", async () => {
  const p = phantom();
  const t = await tab(p);
  try {
    await billing.resumeBilling();
    await billing.openCheckout("cloud-pro");
    assert.equal(useBilling.getState().leaving, "checkout");
    fire("pageshow", { persisted: true });
    await until("usable again", () => useBilling.getState().leaving === null && useBilling.getState().wait === null);
    p.accounts.plan = fake.plan("active");
    assert.equal(usePlanStore.getState().required, true);
    fire("focus");
    await until("noticed", () => !usePlanStore.getState().required);
  } finally {
    t.close();
  }
});

for (const status of ["none", "canceled"])
  test(`an open payment blocks another checkout until the user returns later (${status})`, async () => {
    const p = phantom({ plan: fake.plan(status) });
    const t = await tab(p);
    try {
      p.accounts.refuse = { status: 409, code: "payment_open" };
      await billing.openCheckout("cloud-pro");
      const check = () => {
        const html = page("billing");
        assert.match(html, /role="alert"[^>]*>An earlier checkout is still open\. This does not confirm payment\. To avoid paying twice, wait until it closes before subscribing again\./);
        assert.match(html, /Check again to see if your plan is active.*support@suneiro\.com/);
        assert.doesNotMatch(html, /internal billing detail|payment_open/);
        assert.ok(button(html, "Check again"));
        assert.ok(!button(html, "Manage billing"));
        assert.match(button(html, "Subscribe to Cloud Pro"), /disabled/);
        assert.doesNotMatch(html, /<button(?![^>]*disabled)[^>]*aria-label="Subscribe to/);
      };
      check();
      await actions.readPlan();
      check();
      p.accounts.plan = fake.plan("active");
      await actions.readPlan();
      const active = page("billing");
      assert.doesNotMatch(active, /earlier checkout|Subscribe to Cloud Pro/);
      assert.ok(button(active, "Manage billing"));
      assert.equal(calls(p, "POST", "/v1/billing/checkout").length, 1);
      assert.equal(calls(p, "POST", "/v1/billing/portal").length, 0);
      assert.deepEqual(opened, []);
    } finally {
      t.close();
    }
  });

test("account page: identity, password reset with the draft kept, sign out, deletion by mail", async () => {
  const p = phantom({ session: { subject: "user_1", email: "ada@example.com" } });
  const t = await tab(p);
  try {
    let html = page("account").replaceAll("&#x27;", "'");
    assert.match(html, /ada@example\.com/);
    assert.match(html, /user_1/);
    const deletion = html.match(/<section aria-label="Delete account".*?<\/section>/s)[0];
    assert.match(deletion.replace(/<[^>]+>/g, ""), /You can't delete your account in the app yet\. To have it deleted, write to privacy@suneiro\.com from your account's email address\./);
    const mail = new URL(deletion.match(/href="([^"]*)"/)[1].replaceAll("&amp;", "&"));
    assert.deepEqual([mail.protocol, mail.pathname, ...mail.searchParams], ["mailto:", "privacy@suneiro.com", ["subject", "Delete my Suneiro account"], ["body", "Account ID: user_1"]]);
    assert.doesNotMatch(deletion, /<button|Discord|support|\bdays?\b/i, "not our public Discord, and no promise of a time");
    // Phantom does not send an address today: then there is no email row.
    useStore.setState({ cloudAccount: { ...useStore.getState().cloudAccount, email: undefined } });
    html = page("account");
    assert.doesNotMatch(html, />Email</);

    await actions.createWorkspace(fake.FAKE_REPO.id);
    actions.setDraft(open().sessionId, "Fix the login");
    await billing.openPasswordPage();
    const reset = new URL(opened[0]);
    assert.equal(reset.pathname, "/v1/web-auth/authorize");
    assert.equal(reset.searchParams.get("page"), "forgot-password");
    t.close();
    const back = await arrive(p, "/");
    await back.done;
    assert.equal(useStore.getState().page, "account");
    assert.equal(open().draft, "Fix the login");

    assert.ok(sessionStorage.getItem("suneiro.web.leave"));
    await back.t.invoke("cloud_sign_out");
    assert.equal(sessionStorage.getItem("suneiro.web.leave"), null, "no draft text outlives the sign-out");
    assert.equal(calls(p, "POST", "/v1/web-auth/signout").length, 1);

    useStore.setState({ cloudAccount: { configured: true, connected: true, endpoint: p.endpoint, subject: "key:t:k", error: null } });
    html = page("account");
    assert.match(html, /Signed in with an API key/);
    assert.ok(!button(html, "Change password") && !html.includes("mailto:"));
  } finally {
    t.close();
  }
});

test("web screens name no agent the cloud may not offer", () => {
  for (const connected of [false, true]) {
    useStore.setState({ ...initial, ready: true, selectedWorkspace: null, page: "workspace", cloudAccount: { configured: true, connected, endpoint: "https://phantom.test", subject: null, error: null } }, true);
    const html = renderToStaticMarkup(createElement(App));
    assert.match(html, connected ? /Run coding tasks in Suneiro Cloud on your GitHub repositories\./ : /Suneiro on the web is for coding tasks that run in Suneiro Cloud\./);
    assert.doesNotMatch(html, /Claude|Codex|OpenCode|gpt/i);
  }
});

test("the desktop keeps its paywall and has none of the web's pages", async () => {
  const desktop = await vite("development");
  try {
    const [{ Sidebar }, desktopStore, desktopPlans, { PlanStatus }] = await Promise.all(["/src/components/Sidebar.tsx", "/src/lib/store.ts", "/src/lib/plans.ts", "/src/components/Paywall.tsx"].map((path) => desktop.ssrLoadModule(path)));
    desktopStore.useStore.setState({ ready: true, cloudAccount: { configured: true, connected: true, endpoint: "e", subject: "s", error: null } });
    desktopPlans.usePlanStore.setState({ required: true });
    const html = renderToStaticMarkup(createElement(Sidebar));
    assert.match(html, /Choose a Cloud plan/);
    assert.doesNotMatch(html, /title="Billing"|> Account</);
    // The one shared change: a plan that won't renew doesn't say "Renews".
    const status = (more) => renderToStaticMarkup(createElement(PlanStatus, { current: desktopPlans.planFromCapabilities({ plan: fake.plan("active", more) }), required: false, load: "loaded" }));
    assert.match(status({}), /Renews/);
    assert.match(status({ cancelAtPeriodEnd: true }), /Ends/);
  } finally {
    await desktop.close();
  }
});
