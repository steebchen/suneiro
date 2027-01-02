import assert from "node:assert/strict";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// Connecting a repository on GitHub: one button, one line while the browser is open, and the list of what is connected.
const mac = process.env.CONNECT_ON === "mac";
const app = await webApp({ mac });
const { s, act, actions, until, text, $, click, doc, settle, fake, button } = app;
test.after(() => app.stop());

const T20 = "Connect a public GitHub repository, so that you can turn a task's changes into a pull request. You choose the repository on GitHub. Suneiro asks you before every pull request. Private repositories aren't available yet.";
const T21 = "Continue in your browser. This page notices when you are done. If an owner of the organization has to approve Suneiro Cloud first, come back after that and start again.";
const MINUTE = 60_000;
const section = () => $("[data-connect]");
const shown = () => text(section()) ?? "";
const of = (name) => button(name, section());
const asks = (phantom) => phantom.requests.filter((r) => r.path === "/v1/repositories/connect" && r.method === "POST");
const reads = (phantom) => phantom.requests.filter((r) => /^\/v1\/repositories\/connect\/./.test(r.path)).length;

const start = async (options = {}) => {
  app.clearStorage();
  const phantom = fake.fakePhantom({ session: { subject: "user_1" }, plan: fake.plan("active"), publish: true, features: { privateRepositories: false }, ...options });
  phantom.repositories[0] = { ...fake.FAKE_REPO };
  await open(phantom);
  return phantom;
};
const open = async (phantom, there = section) => {
  await app.open(phantom.endpoint, phantom.fetch);
  await act(async () => actions.openSettings());
  await until("the section", there);
};
const connect = async (phantom, name = "Connect on GitHub") => {
  const before = asks(phantom).length;
  await click(of(name));
  await until("the browser", () => asks(phantom).length > before && /Continue in your browser/.test(shown()));
  return [...phantom.consents.keys()].at(-1);
};
const PUBLIC = { ...fake.FAKE_REPO };

test("not connected, then waiting, then connected: no box, no lifetime, no such words", { timeout: 60_000 }, async () => {
  const phantom = await start();
  assert.ok(shown().includes(T20), shown());
  const opened = app.opened.length;
  const id = await connect(phantom);
  assert.deepEqual(asks(phantom)[0].body, { permissions: ["read", "publish"] }, "and no lifetime");
  assert.equal(app.opened.length, opened + 1);
  assert.doesNotMatch(app.stored(), /ticket/, "the address is not stored");
  assert.ok(shown().includes(T21));
  assert.ok(of("Start again") && of("Stop waiting"));
  assert.ok(!section().querySelector("input[type=checkbox],select"));
  phantom.approve(id, PUBLIC, Date.UTC(2027, 0, 26, 12));
  // By itself, without a click or a look.
  await until("connected", async () => (await settle(100), /Connected\. New tasks in this repository can open pull requests\./.test(shown())));
  assert.match(shown(), /octo\/hello/);
  assert.match(shown(), /Can open pull requests/);
  assert.match(shown(), /Connected until 26 January 2027\./);
  assert.doesNotMatch(shown(), /consent|\bgrant|ticket|phantom|ploy|broker/i);
  assert.ok(of("Connect another"));
  await click(of("Manage or disconnect"));
  assert.equal(app.opened.at(-1), `${fake.BROKER_ORIGIN}/github/repositories`);
  // Disconnected there, and back here.
  phantom.repositories[0] = { ...fake.FAKE_REPO };
  await app.look();
  await until("the list is read again", () => shown().includes(T20));
});

test("done after 7 and after 29 minutes, also with a reload while waiting", { timeout: 60_000 }, async () => {
  for (const [minutes, reload] of [[7, false], [29, false], [29, !mac]]) {
    const phantom = await start();
    const id = await connect(phantom);
    await app.pass(minutes * MINUTE);
    if (reload) await open(phantom);
    phantom.approve(id, PUBLIC);
    await app.look();
    await until(`after ${minutes} minutes`, () => /Can open pull requests/.test(shown()));
    assert.equal(asks(phantom).length, 1);
  }
});

test("the link ended, waiting was stopped, and 35 minutes after the link's end nobody looks any more", { timeout: 60_000 }, async () => {
  let phantom = await start();
  let id = await connect(phantom);
  phantom.revoke(id, "link_expired");
  await app.look();
  await until("it ended", () => /The repository is not connected\. The link has expired, or the connection was ended\./.test(shown()));
  assert.ok(of("Connect on GitHub"));
  // Again, and another link.
  id = await connect(phantom);
  await click(of("Stop waiting"));
  assert.ok(shown().includes(T20));
  let before = reads(phantom);
  await app.look();
  assert.equal(reads(phantom), before, "it doesn't look any more");
  id = await connect(phantom);
  await connect(phantom, "Start again");
  assert.equal(asks(phantom).length, 4);

  phantom = await start();
  await connect(phantom);
  await app.pass(41 * MINUTE);
  await app.look();
  assert.ok(reads(phantom) > 0);
  await app.pass(3 * MINUTE);
  before = reads(phantom);
  await app.look();
  assert.equal(reads(phantom), before);
  assert.doesNotMatch(shown(), /Continue in your browser/);
});

test("each refusal has its words, and nothing is opened", { timeout: 60_000 }, async () => {
  for (const [status, code, words] of [
    [403, "repository_identity_required", "Confirm your email address first."],
    [409, "repository_broker_unavailable", "Connecting repositories is switched off right now. Try again later."],
    [429, "repository_connect_rate_limited", "Too many tries. Wait an hour, then try again."],
    [429, "account_changes_rate_limited", /too often/i],
  ]) {
    const phantom = await start();
    phantom.connecting.refuse = { status, code };
    const opened = app.opened.length;
    await click(of("Connect on GitHub"));
    await until(code, () => $("[data-connect] [role=alert]"));
    const said = text($("[data-connect] [role=alert]"));
    if (typeof words === "string") assert.equal(said, words);
    else assert.match(said, words);
    assert.equal(app.opened.length, opened);
    assert.doesNotMatch(shown(), new RegExp(`internal|HTTP|${code}`));
  }
});

test("a private repository isn't offered, and private ones count only where the cloud has them", { timeout: 60_000 }, async () => {
  const phantom = await start();
  const id = await connect(phantom);
  phantom.approve(id, fake.PRIVATE_REPO);
  await app.look();
  await until("the words", () => /This repository is private\. Suneiro Cloud works with public repositories only for now\./.test(shown()));
  assert.doesNotMatch(shown(), /can open pull requests/i);
  assert.equal(s().cloudRepositoryPolicy.privateAvailable, false, "connecting works, private repositories don't");
  const all = await start({ features: { privateRepositories: true } });
  assert.equal(s().cloudRepositoryPolicy.privateAvailable, true);
  assert.doesNotMatch(shown(), /Private repositories aren't available yet/);
  assert.equal(asks(all).length, 0);
});

test("without publishing it asks only for reading, and says nothing about pull requests", { timeout: 60_000 }, async () => {
  const phantom = await start({ features: { privateRepositories: false, gitPublish: false } });
  assert.doesNotMatch(shown(), /pull request/i);
  const id = await connect(phantom);
  assert.deepEqual(asks(phantom)[0].body.permissions, ["read"]);
  phantom.approve(id, PUBLIC);
  await app.look();
  await until("connected", () => /Read only/.test(shown()));
  assert.doesNotMatch(shown(), /pull request/i);
});

test("a cloud that can't connect repositories shows nothing of it", { timeout: 60_000 }, async () => {
  app.clearStorage();
  await open(fake.fakePhantom({ session: { subject: "user_1" }, plan: fake.plan("active"), privateAvailable: false }), () => $('[aria-label="Cloud repository access"]'));
  assert.equal(section(), null);
  assert.doesNotMatch(text(doc.body), /Connect on GitHub|Manage or disconnect|Continue in your browser/);
});

const promise = () => {
  let go;
  return [new Promise((r) => (go = r)), () => act(async () => go())];
};

if (!mac) test("the click opens the tab at once, and only one; the cloud's answer sends it on", { timeout: 60_000 }, async () => {
  const phantom = await start();
  const [answer, go] = promise();
  phantom.connecting.answer = answer;
  const [tabs, opened, asked] = [app.tabs.length, app.opened.length, phantom.requests.length];
  of("Connect on GitHub").click();
  // Nothing was waited for.
  assert.equal(app.tabs.length, tabs + 1);
  const tab = app.tabs.at(-1);
  assert.match(text(tab.document.body), /Opening GitHub…/);
  assert.equal(tab.opener, null);
  assert.ok(tab.cleared, "the tab has no copy of the sign-in or the drafts");
  await settle();
  assert.match(shown(), /^Opening GitHub…\s*Cancel$/);
  assert.ok(section().contains(doc.activeElement), "the focus is where the wait is shown");
  assert.deepEqual(phantom.requests.slice(asked).filter((r) => r.path !== "/v1/repositories/connect").map((r) => r.path), [], "nothing is asked for before the address");
  // Coming back meanwhile doesn't end it, and another call opens nothing.
  await app.look();
  await act(async () => void (await app.load("/src/lib/repositoryConnect.ts")).connectRepository());
  assert.match(shown(), /^Opening GitHub…/);
  assert.equal(asks(phantom).length, 1);
  assert.equal(app.tabs.length, tabs + 1);
  await go();
  await until("the tab went on", () => tab.url);
  assert.match(tab.url, new RegExp(`^${fake.BROKER_ORIGIN}/repository-broker/consent/`));
  assert.equal(app.opened.length, opened + 1);
  assert.equal(tab.closed, false);
  await until("the wait", () => shown().includes(T21));
  await click(of("Stop waiting"));
  assert.equal(tab.closed, false, "GitHub's tab is the person's");
  assert.equal(doc.activeElement, of("Connect on GitHub"));
});

if (!mac) test("no tab stays behind: refused, cancelled, no answer, another account, reloaded", { timeout: 60_000 }, async () => {
  let phantom = await start();
  phantom.connecting.refuse = { status: 409, code: "repository_broker_unavailable" };
  await click(of("Connect on GitHub"));
  await until("the words", () => $("[data-connect] [role=alert]"));
  assert.ok(app.tabs.at(-1).closed);

  for (const end of ["cancel", "late", "account", "reload"]) {
    phantom = await start();
    const opened = app.opened.length;
    const [answer, go] = promise();
    phantom.connecting.answer = answer;
    await click(of("Connect on GitHub"));
    const tab = app.tabs.at(-1);
    assert.equal(tab.closed, false, end);
    if (end === "cancel") await click(of("Cancel"));
    if (end === "late") await app.minute();
    if (end === "account") await act(async () => (await app.load("/src/lib/repositoryConnect.ts")).leaveConnection());
    if (end === "reload") app.win.dispatchEvent(new app.win.Event("pagehide"));
    await settle(10);
    assert.ok(tab.closed, end);
    if (end === "cancel") assert.ok(shown().includes(T20));
    if (end === "late") assert.match(shown(), /Suneiro Cloud didn't answer, so nothing was opened\. Try again\./);
    await go();
    await settle(50);
    assert.equal(app.opened.length, opened, `${end}: the late address goes nowhere`);
    assert.equal(asks(phantom).length, 1, `${end}: and nothing is asked again`);
    if (end === "reload") continue;
    assert.doesNotMatch(shown(), /Continue in your browser/);
    phantom.connecting.answer = undefined;
    await connect(phantom);
    assert.equal(app.opened.length, opened + 1, "trying again works");
  }
});

if (!mac) test("without a tab, blocked or closed, the same address opens with a click", { timeout: 60_000 }, async () => {
  for (const blocked of [true, false]) {
    const phantom = await start();
    const [answer, go] = promise();
    phantom.connecting.answer = answer;
    app.noTabs = blocked;
    const opened = app.opened.length;
    await click(of("Connect on GitHub"));
    app.noTabs = false;
    if (!blocked) app.tabs.at(-1).closed = true;
    await go();
    await until("the button", () => of("Open GitHub"));
    assert.equal(app.opened.length, opened);
    assert.doesNotMatch(app.stored(), /ticket=/);
    await click(of("Open GitHub"));
    assert.equal(app.opened.length, opened + 1);
    assert.match(app.opened.at(-1), /\?ticket=/);
    assert.ok(shown().includes(T21));
    assert.equal(asks(phantom).length, 1);
  }
});

if (!mac) test("blocked twice: the address stays for the next click, and no other is asked for", { timeout: 60_000 }, async () => {
  const phantom = await start();
  app.noTabs = true;
  const opened = app.opened.length;
  await click(of("Connect on GitHub"));
  await until("the button", () => of("Open GitHub"));
  for (let i = 0; i < 2; i++) {
    await click(of("Open GitHub"));
    assert.match(shown(), /Your browser opened no tab again\. Allow pop-ups for this site, then open GitHub\./);
    assert.equal(app.opened.length, opened);
    // The looks in between change nothing of it.
    await app.look();
    assert.ok(of("Open GitHub"));
  }
  app.noTabs = false;
  await click(of("Open GitHub"));
  const tab = app.tabs.at(-1);
  assert.match(tab.url, /\?ticket=/);
  assert.equal(tab.opener, null);
  assert.ok(tab.cleared);
  assert.match(tab.document.head.innerHTML, /name="referrer"/);
  assert.equal(app.opened.length, opened + 1);
  assert.equal(asks(phantom).length, 1, "the one link there was");
  assert.ok(shown().includes(T21));
  assert.ok(!of("Open GitHub"), "it works once");
  assert.doesNotMatch(app.stored(), /ticket=/);
});

if (!mac) test("what can be connected changed before the tab went on: the old address is dropped, at once and with a later click", { timeout: 120_000 }, async () => {
  const changes = {
    "another place": (caps) => void (caps.repositoryAccess.connect.origin = "https://other-broker.test"),
    "no pull requests": (caps) => void (caps.features.gitPublish = false),
    "no connecting": (caps) => void (caps.repositoryAccess.connect = { available: false }),
  };
  for (const [what, change] of Object.entries(changes))
    for (const later of [false, true]) {
      const name = `${what}, ${later ? "later click" : "at once"}`;
      app.clearStorage();
      const phantom = fake.fakePhantom({ session: { subject: "user_1" }, plan: fake.plan("active"), publish: true, features: { privateRepositories: false } });
      phantom.repositories[0] = { ...fake.FAKE_REPO };
      let changed = false;
      const { fetch } = phantom;
      await open({
        endpoint: phantom.endpoint,
        fetch: async (input, init) => {
          const answer = await fetch(input, init);
          if (!changed || new URL(String(input)).pathname !== "/v1/capabilities") return answer;
          const caps = await answer.json();
          change(caps);
          return Response.json(caps);
        },
      });
      const [answer, go] = promise();
      const opened = app.opened.length;
      if (later) app.noTabs = true;
      else phantom.connecting.answer = answer;
      await click(of("Connect on GitHub"));
      app.noTabs = false;
      if (later) await until("the button", () => of("Open GitHub"));
      const tabs = app.tabs.length;
      changed = true;
      // Coming back to this page reads it.
      await app.look();
      await act(() => actions.loadCloudCatalogs(true));
      if (!later) await go();
      else if (section()) await click(of("Open GitHub"));
      await settle(50);
      assert.equal(app.opened.length, opened, name);
      assert.ok(later ? app.tabs.length === tabs : app.tabs.at(-1).closed, name);
      assert.equal(asks(phantom).length, 1, name);
      assert.doesNotMatch(app.stored(), /ticket=/);
      if (what === "no connecting") {
        assert.equal(section(), null);
        if (!later) assert.match(s().toast.text, /^Connecting repositories isn't available right now/);
      } else {
        assert.match(shown(), /What you can connect has changed, so GitHub was not opened\. Try again\./, name);
        assert.ok(of("Connect on GitHub"));
      }
    }
});

if (!mac) test("a look that hangs holds up no later connection, and its late answer takes nothing from it", { timeout: 120_000 }, async () => {
  for (const cancel of [false, true]) {
    app.clearStorage();
    const phantom = fake.fakePhantom({ session: { subject: "user_1" }, plan: fake.plan("active"), publish: true, features: { privateRepositories: false } });
    phantom.repositories[0] = { ...fake.FAKE_REPO };
    const held = new Map();
    const { fetch } = phantom;
    const slow = {
      endpoint: phantom.endpoint,
      fetch: async (input, init) => {
        const answer = held.get(new URL(String(input)).pathname.split("/v1/repositories/connect/")[1]);
        if (answer) await answer;
        return fetch(input, init);
      },
    };
    await open(slow);
    await act(() => actions.createWorkspace(fake.FAKE_REPO.id, "cloud"));
    const workspaceId = s().selectedWorkspace;
    await act(async () => actions.setDraft(app.sessionOf(workspaceId), "Words for B"));
    await act(async () => actions.openSettings());
    const a = await connect(phantom);
    const [answer, go] = promise();
    held.set(a, answer);
    await app.look();
    const before = reads(phantom);
    if (cancel) await click(of("Stop waiting"));
    const b = await connect(phantom, cancel ? "Connect on GitHub" : "Start again");
    assert.notEqual(a, b);
    // B is looked at while A still hangs.
    await app.look();
    await until("B was asked about", () => reads(phantom) > before);
    // Then A comes to an end after all.
    phantom.revoke(a, "link_expired");
    await go();
    await settle(50);
    assert.ok(shown().includes(T21), "B is still waited for");
    assert.match(app.stored(), /suneiro\.web\.drafts=/, "and its drafts are kept");
    assert.match(app.stored(), new RegExp(`"consentId":"${b}"`));
    // The browser drops the page, and B is done when it is back.
    await app.open(slow.endpoint, slow.fetch);
    await act(async () => void (await app.load("/src/lib/web/consentReturn.ts")).resumeConsentReturn());
    await until("the draft is back", () => s().drafts[app.sessionOf(workspaceId)] === "Words for B");
    phantom.approve(b, PUBLIC);
    await app.look();
    await until("B is connected", () => /^Connected\./.test(s().toast?.text ?? ""));
    assert.equal(s().drafts[app.sessionOf(workspaceId)], "Words for B");
    await until("nothing is kept any more", () => !/suneiro\.web\.(drafts|consentReturn)=/.test(app.stored()));
    assert.equal(asks(phantom).length, 2);
  }
});

if (!mac) test("given up without another try: a late answer keeps nothing, and a reload brings no draft back from it", { timeout: 120_000 }, async () => {
  const MODULE = "/src/lib/repositoryConnect.ts";
  const ways = {
    "cancelled before the answer": { late: true, go: () => click(of("Cancel")) },
    "no answer in time": { late: true, go: () => app.minute() },
    "stopped while waiting": { go: () => click(of("Stop waiting")) },
    "what can be connected changed": { late: true, changed: true, go: () => act(() => actions.loadCloudCatalogs(true)) },
    "nobody was done in time": { go: () => app.pass(41 * MINUTE) },
  };
  for (const [name, { late, changed, go }] of Object.entries(ways)) {
    app.clearStorage();
    const phantom = fake.fakePhantom({ session: { subject: "user_1" }, plan: fake.plan("active"), publish: true, features: { privateRepositories: false } });
    phantom.repositories[0] = { ...fake.FAKE_REPO };
    let other = false;
    const fetch = async (input, init) => {
      const answer = await phantom.fetch(input, init);
      if (!other || new URL(String(input)).pathname !== "/v1/capabilities") return answer;
      const caps = await answer.json();
      caps.repositoryAccess.connect.origin = "https://other-broker.test";
      return Response.json(caps);
    };
    await open({ endpoint: phantom.endpoint, fetch });
    await act(() => actions.createWorkspace(fake.FAKE_REPO.id, "cloud"));
    const draft = s().selectedWorkspace;
    await act(async () => actions.setDraft(app.sessionOf(draft), "Words of mine"));
    await act(async () => actions.openSettings());
    const [answer, arrives] = promise();
    if (late) {
      phantom.connecting.answer = answer;
      await click(of("Connect on GitHub"));
    } else await connect(phantom);
    const opened = app.opened.length;
    other = !!changed;
    await go();
    await arrives();
    await settle(50);
    assert.equal(app.opened.length, opened, name);
    assert.doesNotMatch(shown(), /Opening GitHub|Continue in your browser/, name);
    assert.doesNotMatch(app.stored(), /suneiro\.web\.(drafts|consentReturn)=/, name);
    // What the person wrote is still here.
    assert.equal(s().drafts[app.sessionOf(draft)], "Words of mine", name);
    assert.ok(s().workspaces.some((w) => w.id === draft), name);
    await app.open(phantom.endpoint, fetch);
    await act(async () => void (await app.load("/src/lib/web/consentReturn.ts")).resumeConsentReturn());
    assert.deepEqual(s().workspaces.map((w) => w.id), [], name);
    assert.equal((await app.load(MODULE)).useConnection.getState().state.status, "idle", name);
    assert.equal(asks(phantom).length, 1, name);
  }
});

if (!mac) test("it ended, and the person goes on before the list is there: nothing of it comes back with a reload, the draft does", { timeout: 120_000 }, async () => {
  const KEPT = /suneiro\.web\.(drafts|consentReturn)=/;
  for (const how of ["disconnected", "active"])
    for (const next of ["leaves", "leaves, and the browser reloads", "begins another", "begins another, which is refused"]) {
      const name = `${how}, ${next}`;
      app.clearStorage();
      const phantom = fake.fakePhantom({ session: { subject: "user_1" }, plan: fake.plan("active"), publish: true, features: { privateRepositories: false } });
      phantom.repositories[0] = { ...fake.FAKE_REPO };
      const [list, arrives] = promise();
      let held = false;
      let asked = false;
      await open({
        endpoint: phantom.endpoint,
        fetch: async (input, init) => {
          const { pathname } = new URL(String(input));
          if (held && pathname === "/v1/capabilities") await ((asked = true), list);
          const answer = await phantom.fetch(input, init);
          if (how === "disconnected" && pathname.startsWith("/v1/repositories/connect/")) held = true;
          return answer;
        },
      });
      await act(() => actions.createWorkspace(fake.FAKE_REPO.id, "cloud"));
      const draft = s().selectedWorkspace;
      await act(async () => actions.setDraft(app.sessionOf(draft), "Words of mine"));
      await act(async () => actions.openSettings());
      const id = await connect(phantom);
      assert.match(app.stored(), KEPT);
      const { loadCloudCatalogs } = actions;
      if (how === "disconnected") phantom.revoke(id, "disconnected");
      else {
        phantom.approve(id, PUBLIC);
        // The look itself has read the cloud's answer: here it is the list of this page that takes its time.
        actions.loadCloudCatalogs = async (fresh) => (await ((asked = true), list), loadCloudCatalogs(fresh));
      }
      const { checkConnection, useConnection } = await app.load("/src/lib/repositoryConnect.ts");
      let looked;
      await act(async () => void (looked = checkConnection()));
      await until(`${name}: the list is asked for`, () => asked);
      const state = () => useConnection.getState().state;
      assert.equal(state().status, how === "active" ? "active" : "revoked", name);

      let b = null;
      if (next.startsWith("leaves")) await act(async () => actions.selectWorkspace(draft));
      else {
        if (next.endsWith("refused")) phantom.connecting.refuse = { status: 409, code: "repository_broker_unavailable" };
        await click(of("Connect on GitHub") ?? of("Connect another"));
        await settle(20);
        if (!next.endsWith("refused")) b = [...phantom.consents.keys()].at(-1);
      }
      if (b) {
        assert.notEqual(b, id);
        assert.match(app.stored(), new RegExp(`"consentId":"${b}"`), name);
      } else assert.doesNotMatch(app.stored(), KEPT, name);
      await arrives();
      await act(() => looked);
      actions.loadCloudCatalogs = loadCloudCatalogs;
      if (b) {
        assert.equal(state().consentId, b, `${name}: the next one is still waited for`);
        assert.match(app.stored(), new RegExp(`"consentId":"${b}"`), name);
        assert.match(app.stored(), /suneiro\.web\.drafts=/, name);
      } else assert.doesNotMatch(app.stored(), KEPT, name);
      assert.equal(s().drafts[app.sessionOf(draft)], "Words of mine", name);

      const real = next.endsWith("reloads");
      if (real) await act(async () => void app.win.dispatchEvent(new app.win.Event("pagehide")));
      held = false;
      const before = reads(phantom);
      await app.open(phantom.endpoint, phantom.fetch);
      await act(async () => (await app.load("/src/lib/web/consentReturn.ts")).resumeConsentReturn());
      await settle(50);
      if (b) {
        await until(`${name}: waited for again`, () => state().consentId === b);
        await until(`${name}: its draft`, () => s().drafts[app.sessionOf(draft)] === "Words of mine");
        continue;
      }
      assert.equal(reads(phantom), before, `${name}: nobody asks about it`);
      assert.equal(state().status, "idle", name);
      assert.deepEqual(s().workspaces.map((w) => w.id), real ? [draft] : [], name);
      if (real) assert.equal(s().drafts[app.sessionOf(draft)], "Words of mine", name);
    }
});

if (!mac) test("given up while the page keeps drafts for a reload or a hosted page: those stay", { timeout: 60_000 }, async () => {
  const phantom = await start();
  await act(() => actions.createWorkspace(fake.FAKE_REPO.id, "cloud"));
  const draft = s().selectedWorkspace;
  await act(async () => actions.openSettings());
  await connect(phantom);
  // As billing.ts keeps them.
  await app.api.cloudKeepDrafts(true);
  sessionStorage.setItem("suneiro.web.leave", JSON.stringify({ subject: "user_1", at: Date.now(), page: "portal", drafts: {} }));
  await click(of("Stop waiting"));
  assert.match(app.stored(), /suneiro\.web\.drafts=/);
  assert.doesNotMatch(app.stored(), /consentReturn=/);
  await open(phantom);
  assert.ok(s().workspaces.some((w) => w.id === draft));
});

test("the whole time in which the cloud can still find out: it waits that long, and a page that slept looks once more", { timeout: 120_000 }, async () => {
  // The link lives 5 minutes. Opened at its end, it leaves 30 in the browser, and a lost answer takes 3 more.
  for (const [minutes, done] of [[37.9, true], [39.5, true], [90, true], [37.9, false]]) {
    const phantom = await start();
    const id = await connect(phantom);
    await app.pass(36 * MINUTE);
    assert.ok(shown().includes(T21), "36 minutes: still waiting");
    if (done) phantom.approve(id, PUBLIC);
    else phantom.revoke(id, "disconnected");
    await app.pass((minutes - 36) * MINUTE);
    if (done) await until(`after ${minutes} minutes`, () => /Can open pull requests/.test(shown()));
    else await until("it ended", () => /The repository is not connected\. The link has expired, or the connection was ended\./.test(shown()));
    assert.doesNotMatch(shown(), /Continue in your browser/);
    assert.equal(asks(phantom).length, 1, "no other link was asked for");
  }
});

if (!mac) test("the last look gets no answer: it doesn't say that it failed", { timeout: 60_000 }, async () => {
  app.clearStorage();
  const phantom = fake.fakePhantom({ session: { subject: "user_1" }, plan: fake.plan("active"), publish: true, features: { privateRepositories: false } });
  phantom.repositories[0] = { ...fake.FAKE_REPO };
  let down = false;
  await open({ endpoint: phantom.endpoint, fetch: async (input, init) => (down && /\/connect\/./.test(String(input)) ? Response.json({ error: { code: "internal_error" } }, { status: 503 }) : phantom.fetch(input, init)) });
  await connect(phantom);
  down = true;
  await app.pass(38 * MINUTE);
  assert.ok(shown().includes(T21), "an error is no end");
  await app.pass(3 * MINUTE);
  await until("the words", () => /Suneiro Cloud didn't say whether the repository is connected\. Look at your repository list before you start again\./.test(shown()));
  assert.doesNotMatch(shown(), /is not connected|Continue in your browser/);
  assert.ok(of("Connect on GitHub"));
  assert.doesNotMatch(app.stored(), /suneiro\.web\.(drafts|consentReturn)=/);
});

test("disconnected before this page looked: it says so, the list is read again, and nobody looks any more", { timeout: 60_000 }, async () => {
  const phantom = await start();
  let id = await connect(phantom);
  phantom.approve(id, PUBLIC);
  await app.look();
  await until("connected", () => /Can open pull requests/.test(shown()));
  id = await connect(phantom, "Connect another");
  phantom.repositories[0] = { ...fake.FAKE_REPO };
  phantom.revoke(id, "disconnected");
  await act(async () => (await app.load("/src/lib/repositoryConnect.ts")).checkConnection());
  await until("the words", () => /The repository is not connected\. The link has expired, or the connection was ended\./.test(shown()));
  await until("the list", () => !/Can open pull requests/.test(shown()));
  assert.ok(of("Connect on GitHub"));
  const before = reads(phantom);
  await app.look();
  assert.equal(reads(phantom), before);
});

if (!mac) test("a look without an answer ends, and the next one asks again", { timeout: 60_000 }, async () => {
  app.clearStorage();
  const phantom = fake.fakePhantom({ session: { subject: "user_1" }, plan: fake.plan("active"), publish: true, features: { privateRepositories: false } });
  phantom.repositories[0] = { ...fake.FAKE_REPO };
  const { fetch } = phantom;
  let hang = true;
  await open({ endpoint: phantom.endpoint, fetch: (input, init) => (hang && /\/connect\/./.test(String(input)) ? new Promise(() => {}) : fetch(input, init)) });
  const id = await connect(phantom);
  await app.look();
  hang = false;
  phantom.approve(id, PUBLIC);
  await app.look();
  assert.ok(shown().includes(T21), "still the look before");
  await app.minute();
  await app.look();
  await until("connected", () => /^.*Connected\./.test(shown()));
});

test("several repositories in one go: all are listed, also after a reload", { timeout: 60_000 }, async () => {
  const phantom = await start();
  const id = await connect(phantom);
  phantom.approveAll(id, [PUBLIC, ...[1, 2].map((i) => ({ ...PUBLIC, id: `github_90${i}`, label: `octo/more-${i}`, url: `https://github.com/octo/more-${i}` }))]);
  await app.look();
  await until("connected", () => /3 repositories connected\. New tasks in them can open pull requests\./.test(shown()));
  const all = () => [...doc.querySelectorAll('[aria-label="Connected repositories"] li span')].map(text);
  assert.deepEqual(all(), ["octo/hello", "octo/more-1", "octo/more-2"]);
  if (!mac) {
    assert.match(s().toast.text, /^Connected\. 3 repositories are now in your repository list\.$/);
    assert.ok([1, 2].every((i) => s().repos.some((r) => r.id === `github_90${i}`)));
  }
  await open(phantom);
  await until("the list", () => all().length === 3);
});

// The Mac's account is the core's.
if (!mac) test("another account doesn't hear of it", { timeout: 60_000 }, async () => {
  const phantom = await start();
  const id = await connect(phantom);
  phantom.approve(id, PUBLIC);
  const other = fake.fakePhantom({ session: { subject: "user_2" }, plan: fake.plan("active"), publish: true, features: { privateRepositories: false } });
  other.repositories[0] = { ...fake.FAKE_REPO };
  await open(other);
  await app.look();
  assert.ok(shown().includes(T20));
  assert.equal(reads(other), 0);
});
