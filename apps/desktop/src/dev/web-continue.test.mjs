import assert from "node:assert/strict";
import test from "node:test";
import { browser, phantomServer } from "./browsers.mjs";
import { queuePage } from "./queuePage.mjs";
import { webApp } from "./webApp.mjs";

// Web: a task at its time limit stops, is paused with its files, and goes on with the person's own message.
const app = await webApp({ width: 390, height: 844 });
const { s, act, actions, fake, settle, until, text, $, button, click, doc, win } = app;
const { sessionId, view, composer, type, press, enter, list, inRow, ...page } = queuePage(app);
const { pauseTiming } = await app.load("/src/lib/web/phantomTransport.ts");
test.after(() => app.stop());
// Without a size the virtual transcript has no rows.
for (const [name, large, small] of [["offsetHeight", 5000, 40], ["offsetWidth", 390, 390]])
  Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, get() { return /overflow/.test(this.className) ? large : small; } });

const T1 = "This task reached its time limit and is stopping. If its files can be kept, you can continue here.";
const T2 = "Paused at the time limit. Its files are kept.";
const T3 = "This task reached its time limit, and its files are no longer kept. The chat and its saved changes stay. To go on, start a new task.";
const COSTS = "Uses time of your plan. Programs that were running have stopped.";
const STOPPING = "This task is still stopping. You can send your message as soon as it has stopped.";
const NO_KEY = "The API key this task was started with was removed or replaced, so this task can't go on. To go on, start a new task.";
const IMAGES = "Images can't be sent while the task is paused. Continue first, then add them.";
const NOT_SENT = "Not sent: the task is paused.";

let runs = 2000;
/** A task whose first turn runs until `p.finish(id)`. */
const run = async (body, options) => {
  app.clearStorage();
  pauseTiming.everyMs = 30_000;
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), launch: () => "keeps-running", repliesRun: true, features: { messageQueue: true }, limits: { maxQueuedMessages: 5 }, ...options });
  try {
    await app.open(p.endpoint, p.fetch);
    await body(p, await page.start(p));
  } finally {
    await app.close();
  }
};
const reload = async (p) => {
  await act(async () => void win.dispatchEvent(new win.Event("pagehide")));
  await app.close();
  await app.open(p.endpoint, p.fetch);
};
const posts = (p) => p.requests.filter((r) => r.method === "POST" && /\/messages$/.test(r.path));
const bodies = (p) => posts(p).map((r) => r.body);
const keys = (p) => posts(p).map((r) => r.headers["idempotency-key"]);
const asksMachine = (p) => p.requests.filter((r) => /\/(workspace|files)(\?|$)/.test(r.path));
const turns = (p, id) => p.tasks.get(id).events.filter((e) => e.type === "user_message").map((e) => e.payload.text);
const note = () => $("[data-pause]");
const said = () => text(note()) ?? "";
const problem = () => text($("[data-pause-problem]")) ?? "";
const go = () => button("Continue");
const sendButton = () => doc.querySelector('button[title="Send (Enter)"], button[title="Continue (Enter)"], button[title="This task is still stopping"]');
const alarms = () => [...doc.querySelectorAll('[role="alert"]')].map(text);
const isStopping = () => until("T1", () => said().includes(T1));
const isPaused = () => until("T2", () => said().includes(T2) && !!go());
/** The task reaches its limit, and its machine has stopped. */
const paused = async (p, id, how) => {
  await act(async () => p.reachLimit(id, how));
  await isStopping();
  await act(async () => p.pauseDone(id));
  await isPaused();
};
const idle = async (p, id) => {
  await act(async () => p.finish(id));
  await until("idle", () => view().state === "idle");
};
const works = async (words) => {
  await until("a turn", () => view().state === "running" && app.messages().at(-1) === `user: ${words}`);
  assert.equal(note(), null);
};
const quiet = () => {
  assert.equal(note().getAttribute("role"), "note");
  assert.deepEqual(alarms(), []);
  assert.doesNotMatch(text(doc.body), /start a new task|has ended|not sent again/i);
};
const dot = () => app.load("/src/lib/store.ts").then(({ workspaceActivity }) => workspaceActivity(s(), s().selectedWorkspace));

// ---- 1. The two notes ----

for (const [name, before] of [
  ["idle", idle],
  ["in a turn", async () => {}],
  ["with an open question", async (p, id) => { await act(async () => p.ask(id, "question", "q1")); await until("the question", () => view().questions.length === 1); }],
])
  test(`a task that is ${name} reaches the limit: it stops, then it is paused, without a reload and after one`, () =>
    run(async (p, id) => {
      await before(p, id);
      await act(async () => p.reachLimit(id));
      await isStopping();
      quiet();
      assert.equal(go(), undefined);
      await type("More");
      assert.equal(composer().value, "More");
      assert.equal(sendButton().disabled, true);
      await press("Enter");
      assert.equal(await dot(), "idle");
      await reload(p);
      await isStopping();
      quiet();
      await act(async () => p.pauseDone(id));
      await isPaused();
      assert.ok(said().includes(COSTS));
      quiet();
      assert.deepEqual(view().questions, []);
      assert.equal(await dot(), "idle");
      await reload(p);
      await isPaused();
      quiet();
      assert.deepEqual(posts(p), []);
    }));

for (const status of ["idle", "cancelled", "interrupted"])
  test(`whatever its status says, here ${status}, a paused task is paused`, () =>
    run(async (p, id) => {
      await idle(p, id);
      await paused(p, id, { status });
      quiet();
      await reload(p);
      await isPaused();
      quiet();
      assert.equal(await dot(), "idle");
    }));

test("at no moment does the chat say that something failed", () =>
  run(async (p, id) => {
    const seen = new Set();
    const stop = app.useStore.subscribe(() => view()?.transcript.items.forEach((it) => it.kind === "error" && seen.add(it.text)));
    await paused(p, id);
    stop();
    assert.deepEqual([...seen], []);
  }));

test("while it stops the task is read again and again, also after a read that failed, and no event is needed for the end", () =>
  run(async (p, id) => {
    pauseTiming.everyMs = 40;
    await act(async () => p.reachLimit(id));
    await isStopping();
    const reads = () => p.requests.filter((r) => r.method === "GET" && r.path === `/v1/tasks/${id}`).length;
    const before = reads();
    await until("three more", () => reads() > before + 2);
    p.network.reads = { on: new RegExp(`/v1/tasks/${id}`), status: 503 };
    await settle(150);
    p.network.reads = undefined;
    await act(async () => p.pauseDone(id, { silent: true }));
    await isPaused();
    const after = reads();
    await settle(150);
    assert.ok(reads() - after <= 1, "a paused task isn't looked at");
    assert.deepEqual(posts(p), []);
  }));

test("the files are gone: the chat says so, the text box is locked, and a new task is the way on", () =>
  run(async (p, id) => {
    await act(async () => p.reachLimit(id));
    await isStopping();
    await act(async () => p.pauseDone(id, { gone: true }));
    for (const loaded of [false, true]) {
      if (loaded) await reload(p);
      await until("T3", () => text(doc.body).includes(T3));
      assert.equal(note(), null);
      assert.deepEqual(alarms(), []);
      assert.ok(button("Start a new task"));
      assert.match(composer().placeholder, /^This task has ended/);
      assert.equal(text(doc.body).split(T3).length, 2);
      assert.equal(await dot(), "idle");
    }
  }));

// ---- 2. and 3. One wish, one message ----

for (const [name, words, how] of [
  ["a click with an empty box", "", () => click(go())],
  ["Enter in an empty box", "", () => press("Enter")],
  ["a click with text", "Now the tests", () => click(go())],
  ["Enter with text", "Now the tests", () => press("Enter")],
  ["the Send button", "Now the tests", () => click(sendButton())],
])
  test(`Continue by ${name} is one message, which can't wait in the queue`, () =>
    run(async (p, id) => {
      await paused(p, id);
      if (words) await type(words);
      await how();
      await works(words || "Continue");
      assert.deepEqual(bodies(p), [{ prompt: words || "Continue" }]);
      assert.equal(composer().value, "");
      assert.ok(view().cloudTask.executionExpiresAt > Date.now() + fake.TASK_MS - 60_000);
      await settle(30);
      assert.equal(posts(p).length, 1);
    }));

test("two clicks and Enter at once are one message, and the button is off until the answer", () =>
  run(async (p, id) => {
    await paused(p, id);
    await type("Go on");
    let free;
    p.network.hold = new Promise((r) => (free = r));
    await act(async () => {
      go().click();
      go().click();
      composer().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    assert.equal(go().disabled, true);
    await press("Enter");
    await click(go());
    await settle(30);
    assert.equal(go().disabled, true);
    await act(async () => free());
    await works("Go on");
    assert.deepEqual(turns(p, id), ["Fix it", "Go on"]);
    assert.equal(posts(p).length, 1);
  }));

test("a lost answer: the cloud has the message, and it isn't sent again", () =>
  run(async (p, id) => {
    await paused(p, id);
    p.network.lose = "answer";
    await enter("Go on");
    await works("Go on");
    assert.deepEqual([turns(p, id), posts(p).length], [["Fix it", "Go on"], 1]);
  }));

test("a lost request: trying again uses the same key and the same body", () =>
  run(async (p, id) => {
    await paused(p, id);
    p.network.lose = "request";
    await enter("Go on");
    await until("not confirmed", () => view().outgoing?.state === "unsure");
    assert.equal(posts(p).length, 0);
    await act(() => actions.sendAgain(sessionId()));
    await works("Go on");
    // The first one arrives late.
    const late = await p.network.arrive();
    assert.equal(late.status, 202);
    assert.deepEqual(turns(p, id), ["Fix it", "Go on"]);
    assert.equal(new Set(keys(p)).size, 1);
    assert.deepEqual(bodies(p), [{ prompt: "Go on" }, { prompt: "Go on" }]);
  }));

test("a reload before the answer sends nothing a second time", () =>
  run(async (p, id) => {
    await paused(p, id);
    await type("Go on");
    let free;
    p.network.hold = new Promise((r) => (free = r));
    await click(go());
    await reload(p);
    free();
    await until("the turn", () => turns(p, id).length === 2 && app.messages().includes("user: Go on"));
    await settle(50);
    assert.deepEqual([turns(p, id), posts(p).length], [["Fix it", "Go on"], 1]);
  }));

test("another window went on first: nothing is sent, the task shows, and the text is kept", () =>
  run(async (p, id) => {
    await paused(p, id);
    await type("Mine");
    // Between the click and the read right before the message.
    await page.elsewhere(p, id, "POST", "messages", { prompt: "Theirs" });
    const before = posts(p).length;
    await click(go());
    await works("Theirs");
    assert.deepEqual([composer().value, posts(p).length - before, turns(p, id)], ["Mine", 0, ["Fix it", "Theirs"]]);
  }));

test("refused because another window was faster: the task shows, and the text is kept", () =>
  run(async (p, id) => {
    await paused(p, id);
    await type("Mine");
    let free;
    p.network.hold = new Promise((r) => (free = r));
    p.network.only = (body) => body.prompt === "Mine";
    await click(go());
    await settle(20);
    await page.elsewhere(p, id, "POST", "messages", { prompt: "Theirs" });
    await act(async () => free());
    await until("the text", () => composer().value === "Mine");
    await works("Theirs");
    assert.deepEqual([turns(p, id), view().cloudQueue.items], [["Fix it", "Theirs"], []]);
  }));

test("an old copy of the task that comes after the cloud took the message doesn't bring the pause back", () =>
  run(async (p, id) => {
    let late;
    const slow = async (url, init) => {
      const answer = await p.fetch(url, init);
      if (late && (init?.method ?? "GET") === "GET" && String(url).endsWith(`/v1/tasks/${id}`)) await late.splice(0, 1)[0];
      return answer;
    };
    await app.close();
    await app.open(p.endpoint, slow);
    await paused(p, id);
    let free, release;
    p.network.hold = new Promise((r) => (free = r));
    await click(go());
    await settle(30);
    late = [new Promise((r) => (release = r))];
    const read = actions.reconnectCloud(sessionId());
    await until("the read", () => !late.length);
    await act(async () => free());
    await until("a turn", () => turns(p, id).length === 2);
    await until("no pause", () => !view().pause);
    const back = [];
    const stop = app.useStore.subscribe(() => view()?.pause && back.push(view().pause));
    await act(async () => (release(), await read));
    await works("Continue");
    await settle(30);
    stop();
    assert.deepEqual(back, []);
  }));

test("two windows at the same moment: one message is a turn, and the other window keeps its text", { timeout: 120_000 }, async () => {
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
    phantom.reachLimit(id);
    phantom.pauseDone(id);
    const ready = (app, words) => app.until("paused", () => app.button("Continue")).then(() => app.page.type(words)).then(() => {});
    await one.run(ready, "From one");
    await two.run(ready, "From two");
    const goOn = async (app) => {
      await app.click(app.button("Continue"));
      await app.until("a turn", () => app.page.view().state === "running" && !app.page.view().pause && !app.page.view().outgoing);
      return app.page.composer().value;
    };
    const left = await Promise.all([one.run(goOn), two.run(goOn)]);
    const sent = phantom.tasks.get(id).events.filter((e) => e.type === "user_message").map((e) => e.payload.text);
    assert.equal(sent.length, 2);
    assert.deepEqual(left, sent[1] === "From one" ? ["", "From two"] : ["From one", ""]);
    assert.deepEqual(phantom.tasks.get(id).queue ?? [], []);
  } finally {
    for (const b of browsers) await b.stop();
    await cloud.stop();
  }
});

// ---- 4. After it ----

test("after Continue the chat works as before, and at its second limit it is paused again", () =>
  run(async (p, id) => {
    await paused(p, id);
    await enter("Go on");
    await works("Go on");
    await enter("And then this");
    await until("it waits", () => list().length === 1);
    assert.equal(bodies(p).at(-1).whenBusy, "queue");
    await act(async () => p.finish(id));
    await works("And then this");
    await act(async () => p.finish(id));
    await until("idle", () => view().state === "idle");
    // What the log said of the first limit is over, also when it is read again.
    await reload(p);
    await until("the chat", () => app.messages().length === 5);
    assert.deepEqual([note(), alarms(), view().ended], [null, [], false]);
    assert.doesNotMatch(text(doc.body), /time limit|has ended/);
    await paused(p, id);
    quiet();
    await click(go());
    await works("Continue");
    assert.deepEqual(turns(p, id), ["Fix it", "Go on", "And then this", "Continue"]);
  }));

test("an old reason doesn't explain why the new attempt fails", () =>
  run(async (p, id) => {
    await paused(p, id);
    await enter("Go on");
    await works("Go on");
    await act(async () => p.emit(id, "turn_failed", { message: "Out of tokens" }));
    await until("the failure", () => alarms().some((a) => a.includes("Out of tokens")));
    assert.doesNotMatch(alarms().join(" "), /time limit/);
  }));

// ---- 5. Refusals ----

for (const [code, status, sentence, more] of [
  ["pause_pending", 409, STOPPING, (p, id) => Object.assign(p.tasks.get(id), { pauseState: "pausing" })],
  ["connection_unavailable", 409, NO_KEY],
  ["operation_uncertain", 409, "Suneiro Cloud doesn't have this message. Send it again."],
  ["task_unavailable", 409, "Suneiro Cloud didn't take this message. Try again."],
  ["files_gone", 410, null, (p, id) => p.pauseDone(id, { gone: true })],
])
  test(`refused with ${code}: the chat says why, the text is kept, and nothing goes out again`, () =>
    run(async (p, id) => {
      await paused(p, id);
      await type("Go on");
      let free;
      p.network.hold = new Promise((r) => (free = r));
      p.network.refuse = { status, code };
      await click(go());
      await settle(20);
      more?.(p, id);
      await act(async () => free());
      await until("the text", () => composer().value === "Go on");
      if (sentence) await until("the sentence", () => problem() === sentence);
      else await until("T3", () => text(doc.body).includes(T3) && !note());
      assert.equal(view().outgoing, null);
      await settle(50);
      assert.deepEqual([posts(p).length, turns(p, id)], [1, ["Fix it"]]);
      if (code !== "operation_uncertain") return;
      await click(go());
      await works("Go on");
      assert.equal(new Set(keys(p)).size, 2, "the next click is a new message");
    }));

for (const words of ["Go on", ""])
  test(`Continue with ${words ? "a text" : "nothing in the box"} after the day's model requests are used up: the chat says until when, the task stays paused, and it goes on later`, () =>
    run(async (p, id) => {
      await act(async () => p.requestsUsedUp(id));
      await act(async () => p.pauseDone(id));
      await until("paused", () => said().includes(U2) && !!go());
      if (words) await type(words);
      p.network.refuse = { status: 402, code: "plan_limit_reached", details: { limit: "dailyModelRequests", used: 3012, allowed: 3000, resetsAt: "2027-01-16T00:00:00.000Z", plan: "cloud-pro" } };
      await click(go());
      await until("the day's reason", () => problem() === "You've used all 3000 model requests of your plan for today. You can go on from 2027-01-16 00:00 UTC.");
      assert.ok(said().includes(U2), "it is still paused, for its own reason");
      assert.deepEqual([composer().value, view().outgoing, go().disabled], [words, null, false]);
      await settle(50);
      assert.deepEqual([posts(p).length, turns(p, id)], [1, ["Fix it"]], "nothing goes out by itself");
      quiet();
      await click(go());
      await works(words || "Continue");
      assert.equal(new Set(keys(p)).size, 2, "the next click is a new message");
    }));

test("a refused Continue without text leaves the box empty", () =>
  run(async (p, id) => {
    await paused(p, id);
    p.network.refuse = { status: 409, code: "connection_unavailable" };
    await click(go());
    await until("the sentence", () => problem() === NO_KEY);
    assert.equal(composer().value, "");
    assert.equal(go().disabled, false);
  }));

test("a lost connection: nothing is sent, and the text is kept", () =>
  run(async (p, id) => {
    await paused(p, id);
    p.network.reads = { on: new RegExp(`/v1/tasks/${id}`) };
    await enter("Go on");
    await until("the text", () => composer().value === "Go on" && !view().outgoing);
    p.network.reads = undefined;
    assert.deepEqual(posts(p), []);
    assert.notEqual(problem(), "");
  }));

for (const why of ["failed", "limited"]) test(`a Continue that can't start (${why}): the chat says so, the text is back, and it can be tried again once the task has stopped`, () =>
  run(async (p, id) => {
    const FAILED = fake.ENDS.continue[why];
    await paused(p, id);
    await enter("Go on");
    await works("Go on");
    await act(async () => p.continueFails(id, why));
    await isStopping();
    await until("the sentence", () => alarms().some((a) => a.includes(FAILED)));
    assert.equal(composer().value, "Go on");
    // Its files stay, so nothing sends the person to a new task. The model's hover text is about another model.
    const noNewTask = () => assert.doesNotMatch($("main").innerHTML.replace("Start a new task to use another one.", ""), /new task/i);
    noNewTask();
    await act(async () => p.pauseDone(id));
    await isPaused();
    noNewTask();
    assert.equal(alarms().filter((a) => a.includes(FAILED)).length, 1);
    assert.equal(posts(p).length, 1);
    await click(go());
    await until("a turn", () => view().state === "running" && turns(p, id).length === 3);
    assert.deepEqual(turns(p, id), ["Fix it", "Go on", "Go on"]);
    assert.equal(new Set(keys(p)).size, 2);
  }));

// ---- 6. Images, waiting messages, Changes, archive ----

test("with an image nothing can be sent, and it stays in the box", () =>
  run(async (p, id) => {
    await paused(p, id);
    await type("Look");
    await act(async () => actions.setAttachments(sessionId(), ["web-image:1"]));
    assert.equal(text($("[data-pause-images]")), IMAGES);
    assert.deepEqual([go().disabled, sendButton().disabled], [true, true]);
    await press("Enter");
    await act(() => actions.send(sessionId(), "Look", ["web-image:1"]));
    assert.deepEqual([posts(p), s().attachments[sessionId()], p.requests.filter((r) => /attachments/.test(r.path))], [[], ["web-image:1"], []]);
    await act(async () => actions.setAttachments(sessionId(), []));
    assert.equal(go().disabled, false);
  }));

test("messages that wait in the cloud stay there, and only the person sends them after Continue", () =>
  run(async (p, id) => {
    await enter("One");
    await until("it waits", () => list().length === 1);
    await paused(p, id);
    assert.deepEqual(list(), [["One", NOT_SENT]]);
    assert.equal(inRow("One", "Send"), undefined);
    assert.equal(await dot(), "idle");
    await reload(p);
    await isPaused();
    await until("the list", () => list().length === 1);
    assert.deepEqual(list(), [["One", NOT_SENT]]);
    await click(go());
    await works("Continue");
    await until("it can be sent", () => inRow("One", "Send"));
    await settle(30);
    assert.deepEqual(turns(p, id), ["Fix it", "Continue"]);
    await click(inRow("One", "Send"));
    await act(async () => p.finish(id));
    await works("One");
  }));

test("messages that wait in this page are not sent by themselves, either", () =>
  run(async (p, id) => {
    await enter("One");
    assert.equal(list().length, 1);
    await paused(p, id);
    assert.deepEqual(list(), [["One", NOT_SENT]]);
    assert.equal(inRow("One", "Send"), undefined);
    await act(async () => { actions.flushQueue(sessionId()); await actions.sendCloudQueued(sessionId(), 0); });
    assert.deepEqual(posts(p), []);
    await click(go());
    await works("Continue");
    await act(async () => p.finish(id));
    await until("idle", () => view().state === "idle");
    await settle(30);
    assert.deepEqual(turns(p, id), ["Fix it", "Continue"]);
    await click(inRow("One", "Send"));
    await works("One");
  }, { features: {} }));

test("one that was on its way to the list when the task stopped isn't sent again", () =>
  run(async (p, id) => {
    p.network.refuse = { status: 409, code: "pause_pending" };
    await act(async () => p.reachLimit(id, { silent: true }));
    await isStopping();
    await act(async () => app.load("/src/lib/web/queueActions.ts").then((q) => q.add(sessionId(), "Two", [], "queue")));
    await until("held", () => list()[0]?.[1] === NOT_SENT);
    assert.equal(inRow("Two", "Try again"), undefined);
    await act(async () => p.pauseDone(id));
    await isPaused();
    await settle(30);
    assert.deepEqual(posts(p), []);
  }));

test("Changes shows what was saved last, read only, and no machine is asked", () =>
  run(async (p, id) => {
    await act(async () => p.saveChanges(p.tasks.get(id)));
    await paused(p, id);
    const before = asksMachine(p).length;
    const { CloudChangesPanel } = await app.load("/src/components/CloudChangesPanel.tsx");
    const { createElement } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const el = doc.createElement("div");
    doc.body.appendChild(el);
    const root = createRoot(el);
    await act(async () => root.render(createElement(CloudChangesPanel, { workspaceId: s().selectedWorkspace, sessionId: sessionId() })));
    await until("the saved changes", () => /saved diff/.test(text(el)));
    assert.match(text(el), /The task is paused, so its files can't be changed here\./);
    for (const name of ["Commit changes", "Discard file changes", "Take checkpoint", "Create pull request"]) assert.equal(button(name, el), undefined, name);
    await click(button("Refresh cloud review", el));
    await settle(30);
    assert.deepEqual(await app.api.listFiles(s().selectedWorkspace).catch((e) => e), []);
    assert.equal(asksMachine(p).length, before);
    await click(go());
    await works("Continue");
    await act(async () => p.finish(id));
    await until("the files again", () => button("Commit changes", el));
    await act(async () => root.unmount());
    el.remove();
  }, { publish: true }));

test("an archived chat whose task is paused can be restored, and is paused then", () =>
  run(async (p, id) => {
    await paused(p, id, { status: "interrupted" });
    await act(() => actions.archiveWorkspace(s().selectedWorkspace));
    await until("archived", () => p.tasks.get(id).archivedAt || p.tasks.get(id).status === "archived");
    await reload(p);
    await act(async () => actions.openHome());
    await click([...doc.querySelectorAll("main header button")].find((b) => /^Archived/.test(b.textContent)));
    await until("the row", () => button("Open", $("main")));
    await click(button("Open", $("main")));
    await until("Restore", () => s().page === "workspace" && button("Restore", $("main")));
    assert.deepEqual([note(), go()], [null, undefined]);
    await click(button("Restore", $("main")));
    await isPaused();
    await click(go());
    await works("Continue");
    assert.equal(posts(p).length, 1);
  }, { retentionDays: null }));

// ---- 7. The archive, which deletes a chat after some days ----

const archives = { archiveDays: 30, retentionDays: null, clock: () => Date.now() };
const DAY = 86_400_000;
const main = () => text($("main")) ?? "";
const onlyRead = () => {
  assert.deepEqual([note(), go(), composer()], [null, undefined, null]);
  assert.match(main(), /archived/);
};
const openArchived = async (id) => {
  await act(() => actions.openArchived(id));
  await until("the archived chat", () => s().page === "workspace" && view()?.loaded && button("Restore", $("main")));
};
/** The next reads of this task are answered as the cloud has it then, and come only once `release` is called. */
const slowReads = (p, id) => {
  const slow = { on: false, waiting: 0 };
  const released = new Promise((r) => (slow.release = r));
  slow.fetch = async (url, init) => {
    const answer = await p.fetch(url, init);
    if (slow.on && (init?.method ?? "GET") === "GET" && String(url).endsWith(`/v1/tasks/${id}`)) {
      slow.waiting++;
      await released;
    }
    return answer;
  };
  return slow;
};

for (const [name, stopped] of [["paused", true], ["still stopping", false]])
  test(`a task that is ${name} is archived: no Continue there, and restored it is paused, with Continue`, () =>
    run(async (p, id) => {
      if (stopped) await paused(p, id);
      else {
        await act(async () => p.reachLimit(id));
        await isStopping();
      }
      const ws = s().selectedWorkspace;
      localStorage.setItem("suneiro.archiveTold", "1");
      await act(() => actions.archiveWorkspace(ws));
      assert.equal(p.tasks.get(id).status, "archived");
      if (!stopped) await act(async () => p.pauseDone(id));
      await openArchived(ws);
      onlyRead();
      await reload(p);
      await openArchived(id);
      onlyRead();
      assert.deepEqual(alarms(), []);
      await click(button("Restore", $("main")));
      await isPaused();
      quiet();
      assert.deepEqual(posts(p), []);
      await click(go());
      await works("Continue");
      assert.equal(posts(p).length, 1);
    }, archives));

test("Undo right after archiving shows the pause again", () =>
  run(async (p, id) => {
    await paused(p, id);
    localStorage.setItem("suneiro.archiveTold", "1");
    await act(() => actions.archiveWorkspace(s().selectedWorkspace));
    await until("Undo", () => button("Undo"));
    await click(button("Undo"));
    await isPaused();
    await click(go());
    await works("Continue");
  }, archives));

test("archived in another window just before the click: nothing is sent, and the text is still there after Restore", () =>
  run(async (p, id) => {
    await paused(p, id);
    await type("Go on");
    // This page has not heard of it.
    Object.assign(p.tasks.get(id), { archivedStatus: p.tasks.get(id).status, status: "archived", archivedAt: Date.now() });
    await click(go());
    await until("read only", () => !composer());
    onlyRead();
    assert.deepEqual([posts(p), view().outgoing], [[], null]);
    assert.match(main(), /Go on/);
    await click(button("Restore", $("main")));
    await isPaused();
    assert.equal(composer().value, "Go on");
    assert.deepEqual(posts(p), []);
  }, archives));

test("deleted in another window just before the click: nothing is sent, and the chat is gone", () =>
  run(async (p, id) => {
    await paused(p, id);
    await type("Go on");
    Object.assign(p.tasks.get(id), { status: "expired", retentionUntil: Date.now() - 1000, events: [], purgedAt: new Date().toISOString() });
    assert.equal(p.tasks.get(id).pauseState, "paused");
    await click(go());
    await until("gone", () => !s().workspaces.some((w) => w.id === id) && s().page === "home");
    await settle(30);
    assert.deepEqual([posts(p), note(), go()], [[], null, undefined]);
  }, archives));

test("deleted by the cloud after its days in the archive, a paused task is gone, and an old answer that says paused doesn't bring it back", () =>
  run(async (p, id) => {
    await paused(p, id);
    const slow = slowReads(p, id);
    const ws = s().selectedWorkspace;
    localStorage.setItem("suneiro.archiveTold", "1");
    await act(() => actions.archiveWorkspace(ws));
    await app.close();
    await app.open(p.endpoint, slow.fetch);
    await openArchived(id);
    const chat = sessionId();
    slow.on = true;
    const read = actions.reconnectCloud(chat);
    await until("the read", () => slow.waiting > 0);
    slow.on = false;
    await app.pass(30 * DAY + 4 * 3_600_000);
    await app.look();
    assert.equal(p.tasks.get(id).status, "expired");
    await until("gone", () => !s().workspaces.some((w) => w.id === id));
    await act(async () => (slow.release(), await read));
    await settle(50);
    assert.deepEqual([s().workspaces.some((w) => w.id === id), s().views[chat]?.pause ?? null, note(), go(), posts(p)], [false, null, null, undefined, []]);
    assert.deepEqual((await app.api.listAllWorkspaces()).filter((w) => w.id === id), []);
  }, archives));

test("a message that the cloud took as the chat was deleted doesn't bring the chat back", () =>
  run(async (p, id) => {
    await paused(p, id);
    const slow = { release: null };
    const answered = new Promise((r) => (slow.release = r));
    await app.close();
    await app.open(p.endpoint, async (url, init) => {
      const answer = await p.fetch(url, init);
      if (init?.method === "POST" && /\/messages$/.test(String(url))) await answered;
      return answer;
    });
    await isPaused();
    const chat = sessionId();
    await click(go());
    await until("the message", () => posts(p).length === 1);
    Object.assign(p.tasks.get(id), { status: "expired", retentionUntil: Date.now() - 1000, events: [], purgedAt: new Date().toISOString() });
    await app.look();
    await until("gone", () => !s().workspaces.some((w) => w.id === id));
    await act(async () => slow.release());
    await settle(50);
    assert.deepEqual([s().workspaces.some((w) => w.id === id), !!s().views[chat], posts(p).length], [false, false, 1]);
  }, archives));

// ---- 8. Why it is paused, and a cloud that can't pause ----

const seenErrors = () => {
  const seen = new Set();
  const stop = app.useStore.subscribe(() => view()?.transcript.items.forEach((it) => it.kind === "error" && seen.add(it.text)));
  return () => (stop(), [...seen]);
};
const L1 = "This task is stopping because its cloud computer stopped answering. If its files can be kept, you can continue here.";
const L2 = "Paused because its cloud computer stopped answering. Its files are kept.";
const L3 = "The cloud computer for this task stopped answering, and its files are no longer kept. The chat and its saved changes stay. To go on, start a new task.";

for (const [name, before] of [["in a turn", async () => {}], ["idle", idle]])
  test(`the machine of a task that is ${name} stops answering: the pause says so, never looks like a failure, and goes on`, () =>
    run(async (p, id) => {
      await before(p, id);
      const errors = seenErrors();
      await act(async () => p.reachLimit(id, { lost: true }));
      await until("L1", () => said().includes(L1));
      assert.equal(go(), undefined);
      await act(async () => p.pauseDone(id));
      await until("L2", () => said().includes(L2) && !!go());
      assert.deepEqual(errors(), []);
      quiet();
      await reload(p);
      await until("L2 again", () => said().includes(L2) && !!go());
      quiet();
      assert.doesNotMatch(text(doc.body), /time limit/);
      await click(go());
      await works("Continue");
      // Its next pause is another one.
      await paused(p, id);
      assert.doesNotMatch(text(doc.body), /stopped answering/);
      quiet();
    }));

test("the files of a task whose machine stopped answering are gone: the chat doesn't blame the time limit", () =>
  run(async (p, id) => {
    await act(async () => p.reachLimit(id, { lost: true }));
    await act(async () => p.pauseDone(id, { gone: true }));
    await until("L3", () => text(doc.body).includes(L3) && !note());
    assert.doesNotMatch(text(doc.body), /time limit/);
    assert.equal(go(), undefined);
  }));

const U1 = "This task has used its model requests and is stopping. If its files can be kept, you can continue here.";
const U2 = "This task has used its model requests. Continue gives it as many again. Its files are kept.";
for (const [name, before] of [["whose turn fails for it", async () => {}], ["that had answered", idle]])
  test(`a task ${name} has used its model requests: the pause says so at once, never "stopped with an error", and goes on`, () =>
    run(async (p, id) => {
      const seen = new Set();
      const stop = app.useStore.subscribe(() => view()?.transcript.items.forEach((it) => it.kind === "error" && seen.add(it.text)));
      await before(p, id);
      await act(async () => p.requestsUsedUp(id));
      await until("stopping", () => said().includes(U1));
      stop();
      assert.ok([...seen].every((words) => words === "This task has used its 100 model requests. Continue gives it 100 more."), [...seen].join());
      quiet();
      assert.equal(go(), undefined);
      await act(async () => p.pauseDone(id));
      for (const again of [false, true]) {
        if (again) await reload(p);
        await until("paused", () => said().includes(U2) && !!go());
        assert.ok(said().includes(COSTS));
        quiet();
        assert.equal(await dot(), "idle");
      }
      assert.doesNotMatch(main(), /time limit|task_requests_used_up/);
      await click(go());
      await works("Continue");
    }));

test("used-up model requests, and the files are gone: the cause stays, and a new task is the way on", () =>
  run(async (p, id) => {
    await act(async () => p.requestsUsedUp(id));
    await act(async () => p.pauseDone(id, { gone: true }));
    await until("the end", () => main().includes("This task has used its model requests, and its files are no longer kept. The chat and its saved changes stay. To go on, start a new task."));
    assert.deepEqual([note(), go()], [null, undefined]);
  }));

test("a pause for a reason this app doesn't know names no cause", () =>
  run(async (p, id) => {
    await act(async () => p.reachLimit(id, { why: "paused_for_repairs" }));
    await until("stopping", () => said().includes("This task is stopping. If its files can be kept, you can continue here."));
    await act(async () => p.pauseDone(id));
    await until("paused", () => said().includes("This task is paused. Its files are kept.") && !!go());
    quiet();
    assert.doesNotMatch(text(doc.body), /time limit|stopped answering|repairs/);
    await click(go());
    await works("Continue");
  }));

// The sentences are those of the app before it knew of a pause.
for (const [name, before, ends] of [
  ["in a turn", async () => {}, "This task reached its time limit before the agent was done, so it was stopped. Your message was not sent again."],
  ["idle", idle, "This task reached its time limit and can't be continued. To go on, start a new task."],
])
  test(`a cloud that says nothing of a pause: a task that is ${name} ends at its limit as before, live and after a reload`, () =>
    run(async (p, id) => {
      await before(p, id);
      await act(async () => p.endSandbox(id));
      assert.ok(!("pauseState" in p.tasks.get(id)));
      for (const again of [false, true]) {
        if (again) await reload(p);
        await until("the end", () => main().includes(ends) && view().ended);
        assert.deepEqual([note(), go(), view().pause ?? null], [null, undefined, null]);
        assert.match(main(), /Start a new task/);
        assert.doesNotMatch(main(), /paused|is stopping|files are/i);
      }
      assert.deepEqual(posts(p), []);
    }));
