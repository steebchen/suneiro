import assert from "node:assert/strict";
import test from "node:test";
import * as plans from "../lib/plans.ts";
import { webApp } from "./webApp.mjs";

// Suneiro Cloud is full (429 `project_budget_exhausted`): what a customer reads, and what they can do. First the
// sentences, then the real store, transport and screens on the in-memory Phantom.
process.env.TZ = "Europe/Berlin";
// A browser that writes 14:20; the app leaves the way to write it to the browser.
const { toLocaleString } = Date.prototype;
Date.prototype.toLocaleString = function (locale, options) {
  return toLocaleString.call(this, locale ?? "en-GB", options);
};
test.after(() => void (Date.prototype.toLocaleString = toLocaleString));

const NOW = Date.UTC(2026, 11, 24, 12, 40);
const at = (hours, minutes, seconds = 0) => Date.UTC(2026, 11, 24, hours, minutes, seconds);
const finished = (until) => ({ until, running: false });
const running = (until) => ({ until, running: true });
const full = (details, places, now = NOW) => plans.cloudFullText(details, places, now);

const LOST = "all work that wasn't pushed is lost.";
const G = (renews) => `Suneiro Cloud is full right now. Try again in a few minutes. If it stays full for more than an hour, try again after ${renews}.`;
const F1 = (until) => `Suneiro Cloud is full right now. Your finished task still holds a place until about ${until}. Wait until then, or delete its chat to free the place, then try again. Deleting removes the chat for good, and ${LOST}`;
const F2 = (n, until) => `Suneiro Cloud is full right now. Your ${n} finished tasks still hold places, the first until about ${until}. Wait until then, or delete a chat you don't need to free its place, then try again. Deleting removes the chat for good, and ${LOST}`;
const R1 = (until) => `Suneiro Cloud is full right now. Your running task holds a place until about ${until}, even if it finishes sooner. Wait until then, or stop it to free the place, then try again. Stopping ends the task, and ${LOST}`;
const R2 = (n, until) => `Suneiro Cloud is full right now. Your ${n} running tasks hold places, the first until about ${until}, even if they finish sooner. Wait until then, or stop one to free its place, then try again. Stopping ends that task, and ${LOST}`;
const P = "All places in Suneiro Cloud are taken right now. A task holds its place for up to an hour. Try again in a few minutes.";
const D = (renews) => `Suneiro Cloud has reached its daily limit for all customers. It renews at ${renews}. Try again after that.`;

test("each of the seven sentences, word for word", () => {
  assert.equal(full(), "Suneiro Cloud is full right now. Try again in a few minutes. If it stays full for more than an hour, try again after 01:00.");
  assert.equal(full({}, [finished(at(13, 20))]), "Suneiro Cloud is full right now. Your finished task still holds a place until about 14:20. Wait until then, or delete its chat to free the place, then try again. Deleting removes the chat for good, and all work that wasn't pushed is lost.");
  assert.equal(full({}, [finished(at(13, 35)), finished(at(13, 20)), finished(at(13, 30))]), "Suneiro Cloud is full right now. Your 3 finished tasks still hold places, the first until about 14:20. Wait until then, or delete a chat you don't need to free its place, then try again. Deleting removes the chat for good, and all work that wasn't pushed is lost.");
  assert.equal(full({}, [running(at(13, 20))]), "Suneiro Cloud is full right now. Your running task holds a place until about 14:20, even if it finishes sooner. Wait until then, or stop it to free the place, then try again. Stopping ends the task, and all work that wasn't pushed is lost.");
  assert.equal(full({}, [running(at(13, 35)), running(at(13, 20))]), "Suneiro Cloud is full right now. Your 2 running tasks hold places, the first until about 14:20, even if they finish sooner. Wait until then, or stop one to free its place, then try again. Stopping ends that task, and all work that wasn't pushed is lost.");
  assert.equal(full({ limit: "sandboxes" }), "All places in Suneiro Cloud are taken right now. A task holds its place for up to an hour. Try again in a few minutes.");
  assert.equal(full({ limit: "dailyTurns", resetsAt: "2026-12-25T00:00:00.000Z" }), "Suneiro Cloud has reached its daily limit for all customers. It renews at 01:00. Try again after that.");
});

test("finished and running tasks together: only the finished ones are named and counted", () => {
  assert.equal(full({}, [running(at(12, 50)), finished(at(13, 20))]), F1("14:20"));
  assert.equal(full({}, [finished(at(13, 30)), running(at(12, 50)), finished(at(13, 20)), running(at(12, 45))]), F2(2, "14:20"));
});

test("a time is rounded up to the minute, so nobody is sent back too early", () => {
  assert.equal(full({}, [finished(at(13, 19, 1))]), F1("14:20"));
  assert.equal(full({}, [finished(at(13, 20) + 1)]), F1("14:21"));
  assert.equal(full({ limit: "dailyTurns", resetsAt: "2026-12-24T23:59:30Z" }), D("01:00"));
});

test("the server's reason is read strictly", () => {
  const own = [finished(at(13, 20))];
  assert.equal(full({ limit: "sandboxes" }, own), F1("14:20"));
  assert.equal(full({ limit: "sandboxes" }, [running(at(13, 20))]), R1("14:20"));
  // Not this customer's place, so it is not named.
  assert.equal(full({ limit: "dailyTurns", resetsAt: "2026-12-24T17:30:00.000Z" }, own), D("18:30"));
  for (const resetsAt of [undefined, null, "", "tomorrow", "2026-12-25", "2026-13-45T00:00:00Z", "2026-12-24T17:30:00+02:00", "2026-12-24T12:00:00Z", "2026-12-26T05:00:00Z", 1782000000000, {}])
    assert.equal(full({ limit: "dailyTurns", resetsAt }), D("01:00"), String(resetsAt));
  for (const details of [{ limit: "activeTurns" }, { limit: "activeTurns", resetsAt: "2026-12-24T17:30:00Z" }, { limit: "somethingNew" }, { limit: ["sandboxes"] }, { limit: null }, { reason: "sandboxes" }]) {
    assert.equal(full(details), G("01:00"), JSON.stringify(details));
    assert.equal(full(details, own), F1("14:20"), JSON.stringify(details));
  }
});

test("the day ends at midnight UTC, said in the browser's own time", () => {
  try {
    for (const [zone, now, renews] of [
      ["Europe/Berlin", NOW, "01:00"],
      ["Europe/Berlin", Date.UTC(2026, 6, 1, 12), "02:00"],
      ["Europe/Berlin", Date.UTC(2026, 11, 24, 23, 59, 59), "01:00"],
      ["America/Los_Angeles", NOW, "16:00"],
      ["America/Los_Angeles", Date.UTC(2026, 11, 25), "16:00"],
      ["Asia/Kolkata", NOW, "05:30"],
    ]) {
      process.env.TZ = zone;
      assert.equal(full(undefined, undefined, now), G(renews), zone);
      assert.equal(full({ limit: "dailyTurns" }, [], now), D(renews), zone);
    }
  } finally {
    process.env.TZ = "Europe/Berlin";
  }
});

// ---- On the page ----

const app = await webApp({ width: 390, height: 844 });
const { s, act, fake, settle, until, text, $, button, click, doc, win } = app;
test.after(() => app.stop());
// Without a size the virtual transcript has no rows.
for (const [name, large, small] of [["offsetHeight", 5000, 40], ["offsetWidth", 390, 390]])
  Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, get() { return /overflow/.test(this.className) ? large : small; } });

const LIST = "/v1/tasks?limit=100";
const MINUTE = 60_000;
const clock = (ms) => new Date(Math.ceil(ms / MINUTE) * MINUTE).toLocaleString("en-GB", { hour: "numeric", minute: "2-digit" });
const renews = () => clock(Math.ceil((Date.now() + 1) / 86_400_000) * 86_400_000);
const said = () => text($("main [data-send-problem] p"));
const posts = (p) => p.requests.filter((r) => r.method === "POST" && /^\/v1\/tasks(\/[^/]+\/messages)?$/.test(r.path));

let runs = 700;
/** The account's tasks are there, and the app is open. `list` answers the list of tasks instead of the cloud, once the test sets it. */
const run = async (tasks, body) => {
  app.clearStorage();
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), launch: ({ prompt }) => (/^Running/.test(prompt) ? "keeps-running" : undefined) });
  const headers = () => ({ Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() });
  p.start = async (prompt, change) => {
    const response = await p.fetch(`${p.endpoint}/v1/tasks`, { method: "POST", headers: headers(), body: JSON.stringify({ source: { repositoryId: fake.FAKE_REPO.id, revision: fake.REVISION }, agent: { family: "codex" }, prompt }) });
    return Object.assign(p.tasks.get((await response.json()).task.id), change);
  };
  for (const [prompt, change] of tasks) await p.start(prompt, change);
  const net = { list: null, asked: 0 };
  p.net = net;
  p.full = (details) => (p.capacity.refuse = { status: 429, code: "project_budget_exhausted", message: "Project-wide beta capacity or request budget exhausted", ...(details ? { details } : {}) });
  try {
    await app.open(p.endpoint, async (url, init) => {
      if (String(url).endsWith(LIST) && net.list) {
        net.asked++;
        return net.list(url, init);
      }
      return p.fetch(url, init);
    });
    await body(p);
  } finally {
    net.list = null;
    await app.close();
  }
};
const type = (value) =>
  act(async () => {
    const composer = $("[data-composer]");
    Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value").set.call(composer, value);
    composer.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
const say = async (words) => {
  await type(words);
  await act(async () => void $("[data-composer]").dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
};

const soon = Date.now() + 25 * MINUTE;
const later = Date.now() + 40 * MINUTE;
const gone = Date.now() - MINUTE;
for (const [name, tasks, details, expected] of [
  ["no task at all", [], undefined, () => G(renews())],
  ["one finished task", [["Finished one", { executionExpiresAt: soon }]], undefined, () => F1(clock(soon))],
  ["several finished tasks", [["Finished one", { executionExpiresAt: later }], ["Finished two", { executionExpiresAt: soon }], ["Finished three", { executionExpiresAt: later }]], undefined, () => F2(3, clock(soon))],
  ["one running task", [["Running one", { executionExpiresAt: soon }]], undefined, () => R1(clock(soon))],
  ["several running tasks", [["Running one", { executionExpiresAt: later }], ["Running two", { executionExpiresAt: soon, status: "provisioning" }]], undefined, () => R2(2, clock(soon))],
  ["a finished and a running one", [["Running one", { executionExpiresAt: soon }], ["Finished one", { executionExpiresAt: later }]], undefined, () => F1(clock(later))],
  ["an archived finished one still holds its place", [["Finished one", { executionExpiresAt: soon, status: "archived", archivedStatus: "idle" }]], undefined, () => F1(clock(soon))],
  [
    "tasks that hold none: stopped, failed, interrupted, deleted, over, with their sandbox gone, archived after a stop, and without an end",
    [
      ["Stopped", { executionExpiresAt: soon, status: "cancelled" }],
      ["Failed", { executionExpiresAt: soon, status: "failed" }],
      ["Interrupted", { executionExpiresAt: soon, status: "interrupted" }],
      ["Deleted", { executionExpiresAt: soon, status: "expired" }],
      ["Past its end", { executionExpiresAt: gone }],
      ["Sandbox gone", { executionExpiresAt: soon, availabilityReason: "runner_stopped" }],
      ["Archived after a stop", { executionExpiresAt: soon, status: "archived", archivedStatus: "cancelled" }],
      ["Without an end", {}],
    ],
    undefined,
    () => G(renews()),
  ],
  ["the server says it is the places, and one is this customer's", [["Finished one", { executionExpiresAt: soon }]], { limit: "sandboxes" }, () => F1(clock(soon))],
  ["the server says it is the places, and none is this customer's", [], { limit: "sandboxes" }, () => P],
  ["the server says it is the day's turns", [["Finished one", { executionExpiresAt: soon }]], { limit: "dailyTurns", resetsAt: new Date(later).toISOString() }, () => D(clock(later))],
  ["the server says it is the day's turns, with a broken time", [], { limit: "dailyTurns", resetsAt: "soon" }, () => D(renews())],
  ["the server gives a reason this app doesn't know", [["Finished one", { executionExpiresAt: soon }]], { limit: "somethingNew" }, () => F1(clock(soon))],
])
  test(`a new task is refused: ${name}`, () =>
    run(tasks, async (p) => {
      await app.newChat();
      p.full(details);
      const before = p.requests.length;
      await say("Greet by name");
      await until("told", said);
      assert.equal(said(), `Not sent. ${expected()}`);
      const reads = p.requests.slice(before).filter((r) => r.method === "GET" && r.path === LIST).length;
      assert.equal(reads, details?.limit === "dailyTurns" ? 0 : 1, "the list is read once, and only if it can say more");
      assert.ok(button("Try again") && button("Edit"));
      assert.doesNotMatch(said(), /Finished one|Running one|Greet|budget|HTTP|Phantom/);
      assert.equal(posts(p).length, tasks.length + 1, "nothing is sent again by itself");
    }));

test("the list fails: the sentence without the customer's own tasks, and the message can be sent again", () =>
  run([["Finished one", { executionExpiresAt: soon }]], async (p) => {
    await app.newChat();
    p.full();
    p.net.list = async () => Response.json({ error: { code: "storage_pressure", message: "raw server words" } }, { status: 503 });
    await say("Greet by name");
    await until("told", said);
    assert.equal(p.net.asked, 1);
    assert.equal(said(), `Not sent. ${G(renews())}`);
    p.net.list = async () => Response.json({ tasks: [null, 7, { executionExpiresAt: soon }, { id: "x", status: "idle", executionExpiresAt: String(soon) }] });
    await click(button("Try again"));
    await until("asked again", () => p.net.asked === 2 && said());
    assert.equal(said(), `Not sent. ${G(renews())}`, "and so does a list with nonsense in it");
  }));

test("the list doesn't answer: after 5 seconds the message is refused without it", { timeout: 30_000 }, () =>
  run([["Finished one", { executionExpiresAt: soon }]], async (p) => {
    await app.newChat();
    p.full();
    p.net.list = () => new Promise(() => {});
    const start = performance.now();
    await say("Greet by name");
    await until("asked", () => p.net.asked === 1);
    assert.equal(said(), null);
    await settle(4_500);
    assert.equal(said(), null, "it has its 5 seconds");
    await until("told", said);
    assert.ok(performance.now() - start < 8_000);
    assert.equal(said(), `Not sent. ${G(renews())}`);
  }));

test("a follow-up needs no new place: the customer's own tasks are not named, and the list isn't read", () =>
  run([["Finished one", { executionExpiresAt: soon }]], async (p) => {
    await app.openChat("Finished one");
    p.full();
    const before = p.requests.length;
    await say("And the docs");
    await until("told", said);
    assert.equal(said(), `Not sent. ${G(renews())}`);
    assert.equal(p.requests.slice(before).filter((r) => r.path === LIST).length, 0);
    p.full({ limit: "dailyTurns" });
    await click(button("Try again"));
    await until("the day's limit", () => said() === `Not sent. ${D(renews())}`);
  }));

test("Try again sends the message once more under the same key, and it starts one task", () =>
  run([["Finished one", { executionExpiresAt: soon }]], async (p) => {
    await app.newChat();
    p.full();
    await say("Greet by name");
    await until("told", said);
    p.capacity.refuse = undefined;
    await click(button("Try again"));
    await until("answered", () => app.messages().length === 2);
    const [, first, second, ...more] = posts(p);
    assert.equal(more.length, 0);
    assert.equal(first.headers["idempotency-key"], second.headers["idempotency-key"]);
    assert.deepEqual(first.body, second.body);
    assert.equal(p.tasks.size, 2);
    assert.equal(said(), null);
  }));

test("after a reload the sentence stands as it was, and no title is stored with it", () =>
  run([["Finished one", { executionExpiresAt: soon }]], async (p) => {
    await app.newChat();
    p.full();
    await say("Greet by name");
    await until("told", said);
    const before = said();
    await act(async () => void win.dispatchEvent(new win.Event("pagehide")));
    assert.match(app.stored(), /Your finished task still holds a place/);
    assert.doesNotMatch(app.stored(), /Finished one/);
    await app.open(p.endpoint, p.fetch);
    await until("back", said);
    assert.equal(said(), before);
  }));

test("signing out while the list is read leaves nothing of the old account", () =>
  run([["Finished one", { executionExpiresAt: soon }]], async (p) => {
    await app.newChat();
    p.full();
    let release;
    p.net.list = async (url, init) => {
      await new Promise((go) => (release = go));
      return p.fetch(url, init);
    };
    await say("Greet by name");
    await until("asked", () => release);
    await act(() => app.api.cloudSignOut());
    p.net.list = null;
    await act(async () => release());
    await settle(30);
    await act(async () => void win.dispatchEvent(new win.Event("pagehide")));
    assert.ok(!Object.values(s().views).some((v) => v.outgoing));
    assert.equal(s().toast, null);
    assert.doesNotMatch(app.stored() + doc.body.textContent, /Greet by name|holds a place|is full right now/);
  }));
