import assert from "node:assert/strict";
import test from "node:test";
import { browser, phantomServer } from "./browsers.mjs";
import { queuePage } from "./queuePage.mjs";
import { webApp } from "./webApp.mjs";

// Web: a task that ended before its time limit (`task_ended`: a Stop, a failure, or the agent's program ended) keeps its files, too. What a
// pause does in general: web-continue.test.mjs.
const app = await webApp({ width: 390, height: 844 });
const { act, fake, settle, until, text, $, button, click, doc, win } = app;
const { sessionId, view, composer, type, enter, list, ...page } = queuePage(app);
const { pauseTiming } = await app.load("/src/lib/web/phantomTransport.ts");
const { GO_ON_IN, pauseText, timeOf } = await app.load("/src/lib/taskFailure.ts");
test.after(() => app.stop());
// Without a size the virtual transcript has no rows.
for (const [name, large, small] of [["offsetHeight", 5000, 40], ["offsetWidth", 390, 390]])
  Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, get() { return /overflow/.test(this.className) ? large : small; } });

const STOPPING = `This task is stopping. You can go on ${GO_ON_IN}.`;
const GONE = "This task has ended, and its files are no longer kept. The chat and its saved changes stay. To go on, start a new task.";
const FAILED = "The agent stopped with an error: The model is overloaded";
const EXITED = "The cloud workspace for this task stopped, or never started. Your message was not sent again.";
const OVER = /start a new task|not sent again/i;

let runs = 6000;
/** A task whose first turn runs until `p.finish(id)`. */
const run = async (body) => {
  app.clearStorage();
  Object.assign(pauseTiming, { everyMs: 30_000, looks: 10 });
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), launch: () => "keeps-running", repliesRun: true, features: { messageQueue: true }, limits: { maxQueuedMessages: 5 } });
  try {
    await app.open(p.endpoint, p.fetch);
    await body(p, await page.start(p));
  } finally {
    await app.close();
  }
};
/** `watching`: from the first moment on; returns what `watch` does. */
const reload = async (p, watching = false) => {
  await act(async () => void win.dispatchEvent(new win.Event("pagehide")));
  await app.close();
  const seen = watching ? watch() : undefined;
  await app.open(p.endpoint, p.fetch);
  return seen;
};
const posts = (p) => p.requests.filter((r) => r.method === "POST" && /\/messages$/.test(r.path));
const reads = (p, id) => p.requests.filter((r) => r.method === "GET" && r.path === `/v1/tasks/${id}`).length;
const turns = (p, id) => p.tasks.get(id).events.filter((e) => e.type === "user_message").map((e) => e.payload.text);
const note = () => $("[data-pause]");
const said = () => text(note()) ?? "";
const problem = () => text($("[data-pause-problem]")) ?? "";
const go = () => button("Continue");
const alarms = () => [...doc.querySelectorAll('[role="alert"]')].map(text);
const ended = (p, id) => `This task has ended. Its files are kept until ${timeOf(new Date(p.tasks.get(id).keptUntil))}. Send a message to go on.`;
const isStopping = () => until("it is stopping", () => said().includes(STOPPING));
const isPaused = (p, id) => until("it is paused", () => p.tasks.get(id).keptUntil && said().includes(ended(p, id)) && !!go());
const works = async (words) => {
  await until("a turn", () => view().state === "running" && app.messages().at(-1) === `user: ${words}`);
  assert.equal(note(), null);
};
/** Everything the page says from now on, also for a moment. */
const watch = () => {
  const seen = new Set();
  const look = () => {
    const v = view();
    if (!v) return;
    if (v.state === "error") seen.add("state: error");
    if (v.ended) seen.add("ended");
    v.transcript.items.forEach((it) => it.kind === "error" && seen.add(it.text));
    for (const a of alarms()) seen.add(a);
  };
  const stop = app.useStore.subscribe(look);
  const observer = new win.MutationObserver(look);
  observer.observe(doc.body, { childList: true, subtree: true, characterData: true });
  return () => (stop(), observer.disconnect(), [...seen]);
};
const stops = async () => {
  await click(button("Stop"));
  await until("stopped", () => view().state === "idle");
};

test("the sentences: the date is only the cloud's, and never later than it says", () => {
  const at = new Date(2026, 5, 3, 14, 5, 59, 900).getTime();
  const shown = timeOf(new Date(2026, 5, 3, 14, 5));
  assert.equal(pauseText("paused", "task_ended", at), `This task has ended. Its files are kept until ${shown}. Send a message to go on.`);
  for (const none of [undefined, NaN, 1e300]) assert.equal(pauseText("paused", "task_ended", none), "This task has ended. Its files are kept. Send a message to go on.");
  assert.equal(pauseText("pausing", "task_ended", at), STOPPING);
  assert.equal(pauseText("files_gone", "task_ended"), GONE);
  // The other pauses name no date, as before.
  assert.equal(pauseText("paused", "paused_at_limit", at), "Paused at the time limit. Its files are kept.");
});

// ---- A Stop ----

for (const idleAnyway of [false, true])
  test(`Stop${idleAnyway ? ", and a reload while it stops and after it" : ""}: it stops, then it is paused, and at no moment does anything look like a failure`, () =>
    run(async (p, id) => {
      pauseTiming.everyMs = 40;
      const seen = [watch()];
      await stops();
      // About a minute later, and no event says it.
      await act(async () => p.endsEarly(id, "stopped"));
      await isStopping();
      assert.equal(go(), undefined);
      await type("And the tests");
      if (idleAnyway) {
        seen.push(await reload(p, true));
        await isStopping();
      }
      assert.equal(composer().value, "And the tests");
      await act(async () => p.pauseDone(id));
      await isPaused(p, id);
      if (idleAnyway) {
        seen.push(await reload(p, true));
        await isPaused(p, id);
      }
      assert.deepEqual(seen.flatMap((stop) => stop()), []);
      assert.equal(note().getAttribute("role"), "note");
      assert.doesNotMatch(text(doc.body), OVER);
      assert.deepEqual([composer().value, posts(p)], ["And the tests", []]);
      await click(go());
      await works("And the tests");
      assert.deepEqual([turns(p, id), posts(p).map((r) => r.body)], [["Fix it", "And the tests"], [{ prompt: "And the tests" }]]);
    }));

test("the machine of a stopped turn was gone before it could say so: that is no failure, either", () =>
  run(async (p, id) => {
    pauseTiming.everyMs = 40;
    p.stops.slow = true;
    const seen = watch();
    await click(button("Stop"));
    await until("it is being stopped", () => p.tasks.get(id).status === "cancelling" && view().phase?.status === "cancelling");
    await act(async () => p.endsEarly(id, "exited"));
    await isStopping();
    await act(async () => p.pauseDone(id));
    await isPaused(p, id);
    assert.deepEqual(seen(), []);
    await reload(p);
    await isPaused(p, id);
    assert.deepEqual(alarms(), []);
    assert.doesNotMatch(text(doc.body), OVER);
  }));

test("after a Stop the task is looked at for a while, and a message until then goes out as always", () =>
  run(async (p, id) => {
    Object.assign(pauseTiming, { everyMs: 20, looks: 3 });
    await stops();
    await settle(300);
    const before = reads(p, id);
    await settle(150);
    assert.equal(reads(p, id), before, "not for ever, for a cloud that keeps no files of it");
    assert.equal(note(), null);
    await enter("Something else");
    await works("Something else");
    assert.equal(posts(p).at(-1).body.whenBusy, "queue");
  }));

test("a message too early: the chat says when it goes on and not that anything is wrong, and the text is kept", () =>
  run(async (p, id) => {
    const seen = watch();
    await stops();
    // The page has not heard of it yet.
    await act(async () => p.endsEarly(id, "stopped"));
    assert.equal(note(), null);
    await enter("Go on");
    await isStopping();
    await until("the text", () => composer().value === "Go on" && !view().outgoing);
    assert.deepEqual([problem(), list(), turns(p, id), posts(p).length], ["", [], ["Fix it"], 1]);
    pauseTiming.everyMs = 40;
    await settle(100);
    await act(async () => p.pauseDone(id));
    await isPaused(p, id);
    await settle(50);
    assert.deepEqual([seen(), posts(p).length, composer().value], [[], 1, "Go on"]);
    await click(go());
    await works("Go on");
    assert.deepEqual(turns(p, id), ["Fix it", "Go on"]);
  }));

test("still stopping at the click on Continue: the same sentence", () =>
  run(async (p, id) => {
    await stops();
    await act(async () => p.endsEarly(id, "stopped"));
    await act(async () => p.pauseDone(id));
    await isPaused(p, id);
    await type("Go on");
    p.tasks.get(id).pauseState = "pausing";
    await click(go());
    await isStopping();
    await until("the text", () => composer().value === "Go on" && !view().outgoing);
    assert.deepEqual([problem(), alarms(), posts(p)], ["", [], []]);
  }));

// ---- A failure, and the end of the agent's program ----

for (const [name, how, error] of [["a failure", "failed", FAILED], ["the agent's program ends in its turn", "exited", EXITED]])
  test(`${name}: its own error stays, once, and the note stands beside it`, () =>
    run(async (p, id) => {
      pauseTiming.everyMs = 40;
      const both = async (isNow) => {
        await isNow(p, id);
        await until("its error", () => alarms().length === 1);
        assert.ok(alarms()[0].includes(error));
        assert.equal(text(doc.body).split(error).length, 2);
        // This chat goes on: no other way is offered beside it.
        assert.ok(!button("Start a new task with this message"));
        assert.equal(view().state, "idle");
      };
      await act(async () => p.endsEarly(id, how));
      await both(isStopping);
      await reload(p);
      await both(isStopping);
      // The news of the pause is no failure of its own, not for a moment.
      const seen = watch();
      await act(async () => p.pauseDone(id));
      await both(isPaused);
      assert.deepEqual(seen().filter((what) => !what.includes(error)), []);
      await reload(p);
      await both(isPaused);
      await click(go());
      await works("Continue");
      // Why the first turn ended is still true, and stays in its place.
      for (const again of [false, true]) {
        if (again) await reload(p);
        await until("the chat", () => alarms().length === 1 && app.messages().at(-1) === "user: Continue");
        assert.ok(alarms()[0].includes(error));
        assert.ok(!button("Start a new task with this message"));
      }
      assert.deepEqual(turns(p, id), ["Fix it", "Continue"]);
    }));

test("the agent's program ends after its answer: nothing failed", () =>
  run(async (p, id) => {
    await act(async () => p.finish(id));
    await until("idle", () => view().state === "idle");
    const seen = watch();
    await act(async () => p.endsEarly(id, "exited"));
    await isStopping();
    await act(async () => p.pauseDone(id));
    await isPaused(p, id);
    assert.deepEqual(seen(), []);
    const again = await reload(p, true);
    await isPaused(p, id);
    assert.deepEqual(again(), []);
    assert.doesNotMatch(text(doc.body), OVER);
  }));

test("the files are gone: the chat says so beside the error, and a new task is the way on", () =>
  run(async (p, id) => {
    await act(async () => p.endsEarly(id, "exited"));
    await isStopping();
    await act(async () => p.pauseDone(id, { gone: true }));
    for (const loaded of [false, true]) {
      if (loaded) await reload(p);
      await until("the note", () => text(doc.body).includes(GONE));
      assert.deepEqual([note(), alarms().length], [null, 1]);
      assert.ok(alarms()[0].includes(EXITED));
      assert.ok(button("Start a new task"));
    }
  }));

test("a Continue that can't start doesn't say when it goes on: its machine can run longer", () =>
  run(async (p, id) => {
    await stops();
    await act(async () => p.endsEarly(id, "stopped"));
    await act(async () => p.pauseDone(id));
    await isPaused(p, id);
    await enter("Go on");
    await works("Go on");
    await act(async () => (p.continueFails(id), (p.tasks.get(id).pauseReason = "task_ended")));
    await until("it is stopping", () => said() === "This task is stopping. If its files can be kept, you can continue here.");
    assert.equal(alarms().length, 1);
    assert.equal(composer().value, "Go on");
    await act(async () => p.pauseDone(id));
    await isPaused(p, id);
  }));

// ---- Two windows ----

test("two windows: a Stop in one shows in both, and only one message goes on", { timeout: 120_000 }, async () => {
  const cloud = await phantomServer({ launch: () => "keeps-running", repliesRun: true, features: { messageQueue: true } });
  const browsers = [];
  try {
    for (const size of [{}, { width: 390, height: 844 }]) browsers.push(await browser(size));
    const { phantom } = cloud;
    for (const b of browsers) await b.open(phantom.endpoint);
    const [one, two] = browsers;
    await one.run((app) => app.page.start().then(() => {}));
    const id = [...phantom.tasks.keys()][0];
    await two.look();
    await two.run((app) => app.openChat("Fix it").then(() => {}));
    for (const b of browsers) await b.run(async (app) => void ((await app.load("/src/lib/web/phantomTransport.ts")).pauseTiming.everyMs = 40));
    await one.run((app) => app.click(app.button("Stop")).then(() => {}));
    phantom.endsEarly(id, "stopped");
    const says = (app, words) => app.until(words, () => app.text(app.$("[data-pause]"))?.includes(words)).then(() => app.doc.querySelectorAll('[role="alert"]').length);
    for (const b of browsers) assert.equal(await b.run(says, STOPPING), 0);
    await one.run((app) => app.page.type("From one").then(() => {}));
    await two.run((app) => app.page.type("From two").then(() => {}));
    phantom.pauseDone(id);
    for (const b of browsers) assert.equal(await b.run(says, "Send a message to go on."), 0);
    const goOn = async (app) => {
      await app.click(app.button("Continue"));
      await app.until("a turn", () => app.page.view().state === "running" && !app.page.view().pause && !app.page.view().outgoing);
      return app.page.composer().value;
    };
    const left = await Promise.all([one.run(goOn), two.run(goOn)]);
    const sent = phantom.tasks.get(id).events.filter((e) => e.type === "user_message").map((e) => e.payload.text);
    assert.equal(sent.length, 2);
    assert.deepEqual(left, sent[1] === "From one" ? ["", "From two"] : ["From one", ""]);
  } finally {
    for (const b of browsers) await b.stop();
    await cloud.stop();
  }
});
