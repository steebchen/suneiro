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

test("the link ended, waiting was stopped, and 31 minutes after the link's end nobody looks any more", { timeout: 60_000 }, async () => {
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
  await app.pass(35 * MINUTE);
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
