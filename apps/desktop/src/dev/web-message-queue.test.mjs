import assert from "node:assert/strict";
import test from "node:test";
import { queuePage } from "./queuePage.mjs";
import { webApp } from "./webApp.mjs";

// Web: a cloud that keeps the waiting messages itself (`features.messageQueue`). Its list is the only one, the app sends nothing at the end
// of a turn, and "Stop and send now" is one request. Two windows on the same task: web-two-queues.test.mjs.
const app = await webApp({ width: 390, height: 844 });
const { s, act, api, actions, fake, settle, until, text, $, button, click, doc, win } = app;
const { sessionId, view, composer, set, type, press, enter, rows, list, inRow, said, editor, note, elsewhere, ...page } = queuePage(app);
/** Every 30 seconds, and 15 seconds for an answer. */
const { queueTiming = {} } = await app.load("/src/lib/web/queueActions.ts").catch(() => ({}));
test.after(() => app.stop());

let runs = 1000;
const FEATURES = { messageQueue: true };
const cloud = (options) => fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), launch: () => "keeps-running", repliesRun: true, features: FEATURES, limits: { maxQueuedMessages: 5 }, ...options });
/** A task whose turns run until `p.finish(id)`. */
const run = async (body, options) => {
  app.clearStorage();
  Object.assign(queueTiming, { holdEveryMs: 30_000, answerWithinMs: 15_000 });
  const p = cloud(options);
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
const sent = (p, method, end) => p.requests.filter((r) => r.method === method && end.test(r.path));
const posts = (p) => sent(p, "POST", /\/messages$/);
const cancels = (p) => sent(p, "POST", /\/cancel$/);
const holds = (p) => sent(p, "POST", /\/editing$/);
const saves = (p) => sent(p, "PATCH", /\/queue\//);
const keys = (all) => all.map((r) => r.headers["idempotency-key"]);
/** The messages that became turns, in their order. */
const turns = (p, id) => p.tasks.get(id).events.filter((e) => e.type === "user_message").map((e) => e.payload.text);
const queued = (p, id) => (p.tasks.get(id).queue ?? []).map((i) => i.text);
const finish = (p, id, ...more) => act(async () => p.finish(id, ...more));
const now = () => press("Enter", { metaKey: true });
const stopSend = async (words) => (await type(words), await now());
const hold = () => {
  let go;
  return { hold: new Promise((r) => (go = r)), go: () => act(async () => go()) };
};
const edit = async (words) => {
  await click(inRow(words, "Edit this message"));
  await until("the editor", editor);
};
const DELETE = "Delete this message";
const NOW = "Stop and send now";
const STOPPED = "Not sent: the task was stopped.";
const ALREADY = "This message was already sent.";
const LATE_SENT = "This message was already sent with its old text. Your new text is in the text box.";
const LATE_DELETED = "This message was deleted. Your text is in the text box.";
const CHANGED = "This message was changed in another window. Save again to use your text.";
const ELSEWHERE = "Being edited in another window.";
const TOO_LONG = "The waiting messages are too long together. Send or delete one first, or shorten this one.";
/** The editor of another window. */
const OTHER = crypto.randomUUID();

// ---- The cloud's list ----

test("Enter puts the message in the cloud's list: at once as Sending…, then waiting; after the turn the cloud sends it, and the app nothing", () =>
  run(async (p, id) => {
    const wait = hold();
    p.network.hold = wait.hold;
    await enter("One");
    assert.deepEqual(list(), [["One", "Sending…"]]);
    assert.equal(composer().value, "");
    assert.ok(doc.activeElement === composer());
    await wait.go();
    await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
    await enter("Two");
    await until("both", () => list().length === 2 && list()[1][1] === "Waiting · 2 of 2");
    assert.doesNotMatch(said(), /Keep this page open/);
    assert.deepEqual(posts(p).map((r) => r.body), [{ prompt: "One", whenBusy: "queue" }, { prompt: "Two", whenBusy: "queue" }]);
    await finish(p, id);
    await until("a turn", () => app.messages().includes("user: One"));
    assert.deepEqual(list(), [["Two", "Waiting · 1 of 1"]]);
    await finish(p, id);
    await until("the other", () => app.messages().includes("user: Two"));
    await settle(30);
    assert.deepEqual([list(), posts(p).length, turns(p, id)], [[], 2, ["Fix it", "One", "Two"]]);
    assert.deepEqual(app.messages().filter((m) => m.startsWith("user: ")), ["user: Fix it", "user: One", "user: Two"]);
  }));

test("a chat that is idle: the message is in the chat at once, not in the list", () =>
  run(async (p, id) => {
    await finish(p, id);
    await until("idle", () => view().state === "idle");
    const wait = hold();
    p.network.hold = wait.hold;
    await enter("One");
    assert.deepEqual([list(), view().outgoing?.text], [[], "One"]);
    await wait.go();
    await until("in the chat", () => app.messages().includes("user: One") && !view().outgoing);
    assert.deepEqual([turns(p, id), posts(p)[0].body.whenBusy], [["Fix it", "One"], "queue"]);
  }));

for (const [when, body] of [["before the cloud has it", async (p, id, wait) => (await finish(p, id), await wait.go())], ["just after", async (p, id, wait) => (await wait.go(), await finish(p, id))]])
  test(`the turn ends in the moment of Enter, ${when}: the message is in the chat once`, () =>
    run(async (p, id) => {
      const wait = hold();
      p.network.hold = wait.hold;
      await enter("One");
      await body(p, id, wait);
      await until("in the chat", () => app.messages().includes("user: One"));
      await settle(30);
      assert.deepEqual([list(), turns(p, id), posts(p).length], [[], ["Fix it", "One"], 1]);
      assert.equal(app.messages().filter((m) => m === "user: One").length, 1);
      assert.equal(view().outgoing, null);
    }));

test("another device sends just before: the message waits in the list, and is not called failed", () =>
  run(async (p, id) => {
    await finish(p, id);
    await until("idle", () => view().state === "idle");
    const wait = hold();
    p.network.hold = wait.hold;
    await enter("One");
    await elsewhere(p, id, "POST", "messages", { prompt: "From the phone", whenBusy: "queue" });
    await wait.go();
    await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
    assert.equal(view().outgoing, null);
    assert.ok(!button("Try again"));
  }));

test("Enter twice and a double click: one message each", () =>
  run(async (p, id) => {
    await type("One");
    await act(async () => {
      for (let i = 0; i < 2; i++) composer().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await type("Two");
    await act(async () => {
      const send = button("Send after this turn");
      send.click();
      send.click();
    });
    await until("both", () => queued(p, id).length === 2);
    await settle(20);
    assert.deepEqual([posts(p).length, queued(p, id)], [2, ["One", "Two"]]);
    // The same for the row's button.
    p.stops.slow = true;
    await act(async () => {
      const button = inRow("Two", NOW);
      button.click();
      button.click();
    });
    await until("next", () => list()[0][1] === "Goes next");
    assert.equal(sent(p, "POST", /\/send$/).length, 1);
  }));

test("the list is full: the text is in the text box again, and the app says so", () =>
  run(async (p, id) => {
    for (const words of ["1", "2", "3", "4"]) await enter(words);
    await until("four", () => list().length === 4 && list().every(([, state]) => /^Waiting/.test(state)));
    // Another window was faster, and this one doesn't know yet.
    p.network.refuse = { status: 409, code: "queue_full", details: { allowed: 5 } };
    await enter("5");
    await until("back", () => composer().value === "5");
    assert.equal(note(), "5 messages are waiting already. Send or delete one first.");
    await press("Enter");
    await until("five", () => list().length === 5);
    await enter("6");
    assert.equal(composer().value, "6", "it isn't even sent");
    assert.equal(note(), "5 messages are waiting already. Send or delete one first.");
    assert.equal(queued(p, id).length, 5);
    await click(inRow("1", DELETE));
    await until("four again", () => list().length === 4);
    await press("Enter");
    await until("six", () => queued(p, id).includes("6"));
  }));

test("the waiting messages are too long together: the app says that, not how many there are, until there is room", () =>
  run(async (p, id) => {
    const [a, b, c] = ["a", "b", "c"].map((letter) => letter.repeat(90_000));
    await enter(a);
    await enter(b);
    await until("both", () => queued(p, id).length === 2 && list().every(([, state]) => /^Waiting/.test(state)));
    await enter(c);
    await until("back", () => composer().value === c);
    assert.deepEqual([note(), queued(p, id).length], [TOO_LONG, 2]);
    await click(inRow(a, DELETE));
    await until("room", () => list().length === 1);
    assert.equal(note(), null);
    await press("Enter");
    await until("waiting", () => queued(p, id).length === 2);
    // A saved text can be too long as well.
    await enter("One");
    await until("three", () => queued(p, id).length === 3);
    await edit("One");
    await set(editor(), "d".repeat(50_000));
    await click(button("Save"));
    await until("told", () => said().includes(`Not saved. ${TOO_LONG}`));
    assert.deepEqual([editor().value.length, queued(p, id)[2]], [50_000, "One"]);
  }));

test("the queue is off by now: the row says so, and the next try goes without it", () => {
  const features = { ...FEATURES };
  return run(async (p, id) => {
    await enter("One");
    await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
    features.messageQueue = false;
    p.tasks.get(id).queue = [];
    await enter("Two");
    await until("the page's own list", () => view().cloudQueue === null);
    assert.deepEqual(list(), [["Two", "Not sent."]]);
    assert.match(said(), /Keep this page open|Not sent/);
    await finish(p, id);
    await until("idle", () => view().state === "idle");
    await settle(20);
    assert.deepEqual(turns(p, id), ["Fix it"], "nothing sends it but the user");
    await click(inRow("Two", "Send"));
    await until("sent", () => app.messages().includes("user: Two"));
    assert.equal(posts(p).at(-1).body.whenBusy, undefined);
  }, { features });
});

test("this task can't keep messages: the row says why", () =>
  run(async (p) => {
    p.network.refuse = { status: 409, code: "queue_unavailable" };
    await enter("One");
    await until("told", () => list()[0]?.[1] === "Not sent. Messages can't wait in this task right now. Send it again once the agent is done.");
  }));

for (const [how, change] of [
  ["one goes out", (p, id) => finish(p, id)],
  ["another window shortens one", (p, id) => elsewhere(p, id, "PATCH", `queue/${view().cloudQueue.items[0].id}`, { prompt: "Short", expectedVersion: 1 })],
])
  test(`too long together, until ${how}`, () =>
    run(async (p, id) => {
      const [a, b] = ["a", "b"].map((letter) => letter.repeat(99_000));
      await enter(a);
      await enter(b);
      await until("both", () => list().length === 2 && list().every(([, state]) => /^Waiting/.test(state)));
      await enter("c".repeat(5_000));
      await until("told", () => note() === TOO_LONG);
      await change(p, id);
      await until("room", () => note() === null);
    }));

for (const [what, refuse, reason] of [
  ["no plan", { status: 402, code: "plan_required" }, /^Not sent\. Suneiro Cloud needs an active plan\./],
  ["the day's turns", { status: 402, code: "plan_limit_reached", details: { limit: "dailyTurns", allowed: 100 } }, /^Not sent\. You've used all 100 cloud turns of the last 24 hours\./],
])
  test(`refused (${what}): the row says why and keeps the text`, () =>
    run(async (p, id) => {
      p.network.refuse = refuse;
      await enter("One");
      await until("refused", () => reason.test(list()[0]?.[1] ?? ""));
      assert.deepEqual(queued(p, id), []);
      // It is nowhere else, so a reload keeps it.
      await act(async () => void win.dispatchEvent(new win.Event("pagehide")));
      assert.match(app.stored(), /One/);
      await click(inRow("One", DELETE));
      assert.deepEqual(list(), []);
    }));

test("messages that failed are not passed by one that was on its way behind them", () =>
  run(async (p, id) => {
    const wait = hold();
    Object.assign(p.network, { hold: wait.hold, refuse: { status: 429, code: "admission_paused" } });
    await enter("One");
    await enter("Two");
    await wait.go();
    await until("refused", () => list().every(([, state]) => /^Not sent\./.test(state)));
    assert.deepEqual(queued(p, id), []);
    await click(inRow("One", "Try again"));
    await until("waiting", () => queued(p, id).length === 1);
    await click(inRow("Two", "Try again"));
    await until("both", () => queued(p, id).length === 2);
    assert.deepEqual(queued(p, id), ["One", "Two"]);
  }));

// ---- Stop and send now ----

test("Stop and send now: one request, no cancel; the next one goes behind it and doesn't stop its turn", () =>
  run(async (p, id) => {
    p.stops.slow = true;
    await enter("Ordinary");
    await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
    const wait = hold();
    p.network.hold = wait.hold;
    await type("First");
    await click(button("More ways to send"));
    const [, way] = doc.querySelectorAll("[role=menuitem]");
    assert.match(text(way), /^Stop and send now.*Stops what the agent is doing\. Its files stay\./);
    await click(way);
    assert.deepEqual(list().at(-1), ["First", "Sending…"]);
    assert.ok(doc.activeElement === composer());
    await type("Second");
    await click(button("More ways to send"));
    assert.match(text(doc.querySelectorAll("[role=menuitem]")[1]), /^Stopping…/);
    assert.ok(doc.querySelectorAll("[role=menuitem]")[1].disabled);
    await click(button("More ways to send"));
    await now();
    assert.equal(composer().value, "Second", "nothing goes out, and the text stays");
    await wait.go();
    await until("next", () => list()[0]?.[1] === "Goes next");
    await now();
    await until("after that", () => list()[1]?.[1] === "Goes out after that");
    assert.deepEqual(list(), [["First", "Goes next"], ["Second", "Goes out after that"], ["Ordinary", "Waiting · 3 of 3"]]);
    assert.ok(!inRow("First", "Edit this message") && inRow("First", DELETE));
    assert.deepEqual(posts(p).slice(1).map((r) => r.body), [{ prompt: "First", whenBusy: "stop" }, { prompt: "Second", whenBusy: "stop" }]);
    await act(async () => p.stopped(id));
    await until("its turn", () => app.messages().includes("user: First"));
    await settle(20);
    assert.equal(view().state, "running", "the second doesn't stop it");
    assert.deepEqual(list(), [["Second", "Goes next"], ["Ordinary", "Waiting · 2 of 2"]]);
    await finish(p, id);
    await until("the second", () => app.messages().includes("user: Second"));
    await finish(p, id);
    await until("the last", () => app.messages().includes("user: Ordinary"));
    assert.deepEqual([turns(p, id), cancels(p).length], [["Fix it", "First", "Second", "Ordinary"], 0]);
  }));

test("a waiting message can go now, too", () =>
  run(async (p, id) => {
    await enter("One");
    await enter("Two");
    await until("both", () => list().length === 2 && !said().includes("Sending"));
    const wait = hold();
    Object.assign(p.network, { hold: wait.hold, on: /\/send$/ });
    await click(inRow("Two", NOW));
    const stopping = inRow("Two", "Stopping…");
    assert.ok(stopping?.disabled);
    await wait.go();
    await until("its turn", () => app.messages().includes("user: Two"));
    assert.deepEqual([sent(p, "POST", /\/send$/)[0].body, cancels(p).length, list()], [{ whenBusy: "stop" }, 0, [["One", "Waiting · 1 of 1"]]]);
    assert.deepEqual(turns(p, id), ["Fix it", "Two"]);
  }));

for (const from of ["the text box", "its row"])
  test(`the turn has not begun in the cloud, "Stop and send now" from ${from}: it is not stopped, and the message doesn't quietly wait instead`, () =>
    run(async (p, id) => {
      const early = "The agent is still starting. Try again in a moment.";
      const row = from === "its row";
      if (row) {
        await enter("One");
        await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
      }
      // The page doesn't know yet.
      p.tasks.get(id).status = "queued";
      await (row ? click(inRow("One", NOW)) : stopSend("One"));
      await until("told", () => text(rows()[0] ?? doc.body).includes(early));
      assert.deepEqual([sent(p, "POST", /\/(send|messages)$/).at(-1).body.whenBusy, queued(p, id), cancels(p).length], ["stop", row ? ["One"] : [], 0]);
      assert.equal(sent(p, "POST", /\/send$/).length, row ? 1 : 0, "not sent again without a word");
      await act(async () => p.emit(id, "status", { status: "running" }));
      await until("running", () => view().state === "running" && inRow("One", row ? NOW : "Try again"));
      await click(inRow("One", row ? NOW : "Try again"));
      await until("its turn", () => app.messages().includes("user: One"));
      assert.deepEqual(turns(p, id), ["Fix it", "One"]);
    }));

for (const way of ["the button", "Esc"])
  for (const when of ["while the turn is being stopped", "after it has ended"])
    test(`Stop after "Stop and send now", by ${way}, ${when}: nothing goes out`, () =>
      run(async (p, id) => {
        p.stops.slow = true;
        await stopSend("First");
        await until("next", () => list()[0]?.[1] === "Goes next");
        await stopSend("Second");
        await until("both", () => list().length === 2);
        if (when === "after it has ended") {
          p.places.refuse = { code: "concurrency_limit" };
          await act(async () => p.stopped(id));
          await until("no turn runs", () => view().state === "idle");
        }
        const stop = () => (way === "Esc" ? press("Escape") : click(button("Stop")));
        await stop();
        await until("held", () => list().every(([, state]) => state === STOPPED));
        assert.equal(cancels(p).length, 1);
        if (when !== "after it has ended") {
          await stop();
          await until("again", () => cancels(p).length === 2);
          assert.equal(new Set(keys(cancels(p))).size, 2, "each press has a key of its own");
          await act(async () => p.stopped(id));
          await until("idle", () => view().state === "idle");
        } else assert.ok(!button("Stop"));
        p.places.refuse = undefined;
        await settle(30);
        assert.deepEqual([list().map(([w]) => w), turns(p, id)], [["First", "Second"], ["Fix it"]]);
        // Only the user sends them.
        await click(inRow("First", "Send"));
        await until("sent", () => app.messages().includes("user: First"));
        assert.deepEqual(sent(p, "POST", /\/send$/).at(-1).body, {});
      }));

test("Stop while a message to go now has no answer yet: it isn't sent after that", () =>
  run(async (p, id) => {
    const wait = hold();
    p.network.hold = wait.hold;
    await stopSend("First");
    await press("Escape");
    await until("stopped", () => cancels(p).length === 1);
    await wait.go();
    await until("held", () => list()[0]?.[1] === STOPPED || turns(p, id).length > 1);
    // The message arrived behind the stop, so its turn is stopped as well.
    await settle(30);
    assert.ok(cancels(p).length === 2);
    assert.notEqual(p.tasks.get(id).status, "running");
  }));

test("not offered while the task starts, without a connection, and once the task has ended", async () => {
  await run(async (p, id) => {
    await enter("One");
    await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
    assert.ok(inRow("One", NOW));
    await type("Two");
    assert.ok(button("More ways to send"));
    await act(async () => p.emit(id, "status", { status: "provisioning", step: "agent" }));
    await until("starting", () => view().state === "connecting");
    assert.ok(!inRow("One", NOW) && !button("More ways to send"));
    await now();
    await until("queued", () => queued(p, id).length === 2);
    assert.equal(posts(p).at(-1).body.whenBusy, "queue");
    await act(async () => p.emit(id, "status", { status: "running" }));
    await until("working", () => inRow("One", NOW));
    await act(async () => app.transport().emit({ type: "cloudConnection", sessionId: sessionId(), connected: false, error: "offline" }));
    assert.ok(!inRow("One", NOW));
    await until("connected again", () => view().cloudConnection.connected || (void actions.reconnectCloud(sessionId()), false));
    await act(async () => p.endSandbox(id));
    await until("ended", () => list().every(([, state]) => state === "Not sent: the task has ended."));
    assert.ok(!inRow("One", NOW) && !inRow("One", "Send") && !button("More ways to send"));
    const old = s().selectedWorkspace;
    await click(inRow("Two", "Start a new task with it"));
    await until("a new task", () => s().selectedWorkspace !== old && composer()?.value);
    assert.equal(composer().value, "Two");
  });
});

test("a machine that takes a message while it works: Send now, for text; a picture stops the turn", () =>
  run(async (p, id) => {
    const steers = [];
    const task = p.tasks.get(id);
    task.runtimeCapabilities = { images: true, steering: true, steeringMode: "session_steering" };
    await act(() => app.transport().syncOnce(app.transport().bySession(sessionId())));
    const { steer } = api;
    api.steer = async (...args) => void steers.push(args);
    try {
      await type("One");
      await click(button("More ways to send"));
      assert.match(text(doc.querySelectorAll("[role=menuitem]")[1]), /^Send now/);
      await click(doc.querySelectorAll("[role=menuitem]")[1]);
      assert.deepEqual(steers.map((a) => a[1]), ["One"]);
      await enter("Two");
      await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
      await click(inRow("Two", "Send now"));
      await until("steered", () => steers.length === 2);
      assert.deepEqual([queued(p, id), cancels(p).length], [[], 0]);
      const path = await api.saveAttachment("image/png", "iVBORw0KGgo=");
      await act(async () => actions.setAttachments(sessionId(), [path]));
      await type("Look");
      await click(button("More ways to send"));
      assert.match(text(doc.querySelectorAll("[role=menuitem]")[1]), /^Stop and send now/);
    } finally {
      api.steer = steer;
    }
  }));


// ---- Why one waits, or was not sent ----

test("no place is free: the message waits without an error and goes out once when there is one", () =>
  run(async (p, id) => {
    await enter("One");
    await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
    p.places.refuse = { code: "plan_limit_reached", limit: "maxConcurrentTasks" };
    await finish(p, id);
    await until("says so", () => list()[0]?.[1] === "Goes out when a place is free.");
    assert.doesNotMatch(said(), /Not sent/);
    await settle(30);
    assert.equal(posts(p).length, 1, "the app sends nothing itself");
    await act(async () => p.placeFree(id));
    await until("sent", () => app.messages().includes("user: One"));
    assert.deepEqual([turns(p, id), list()], [["Fix it", "One"], []]);
  }));

test("the day's turns are used up: not sent, with the sentence for turns", () =>
  run(async (p, id) => {
    await enter("One");
    await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
    p.places.refuse = { code: "plan_limit_reached", limit: "dailyTurns" };
    await finish(p, id);
    await until("not sent", () => /^Not sent\. You've used all your cloud turns of the last 24 hours\./.test(list()[0]?.[1] ?? ""));
    assert.ok(inRow("One", "Send"));
  }));

test("a failed turn holds the messages behind it; a question and a permission come first", () =>
  run(async (p, id) => {
    await enter("One");
    await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
    for (const kind of ["question", "permission"]) {
      await act(async () => p.ask(id, kind, kind));
      await until("asked", () => /Answer the question above first, or stop and send\./.test(said()));
      await elsewhere(p, id, "POST", `${kind}s/${kind}/answer`, kind === "question" ? { expectedVersion: 3, response: { action: "decline" } } : { expectedVersion: 2, response: {} });
      await until("answered", () => !/Answer the question/.test(said()));
    }
    await finish(p, id, "", "failed");
    // A failed turn ends a cloud task.
    await until("held", () => list()[0]?.[1] === "Not sent: the task has ended.");
    assert.ok(!inRow("One", "Send"));
    assert.ok(inRow("One", "Start a new task with it"));
    assert.ok(!app.messages().includes("user: One"));
  }));

test("a chat that was archived and restored: its messages wait for the user, and the task isn't called ended", () =>
  run(async (p, id) => {
    await enter("One");
    await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
    p.places.refuse = { code: "concurrency_limit" };
    await finish(p, id);
    await until("no place", () => list()[0]?.[1] === "Goes out when a place is free.");
    await act(async () => {
      for (const step of ["archive", "restore"]) assert.equal((await elsewhere(p, id, "POST", step)).status, 200);
    });
    p.places.refuse = undefined;
    await until("held", () => list()[0]?.[1] === "Not sent.");
    assert.equal(p.tasks.get(id).queue[0].code, "task_ended");
    await click(inRow("One", "Send"));
    await until("sent", () => app.messages().includes("user: One"));
  }));

test("why a message is held, in the cloud's codes", async () => {
  const { itemState } = await app.load("/src/lib/web/messageQueue.ts");
  const says = (code, more = {}) => itemState({ id: "1", text: "One", images: 0, version: 1, state: "held", code, ...more }, { at: 1, of: 1, next: false, ended: more.ended === true });
  assert.equal(says("task_stopped"), STOPPED);
  assert.equal(says("task_ended", { ended: true }), "Not sent: the task has ended.");
  assert.equal(says("task_ended"), "Not sent.");
  assert.equal(says(undefined), "Not sent.");
  assert.equal(says("native_sign_in_required"), "Not sent. It waited too long. Send it again.");
  assert.match(says("plan_required"), /^Not sent\. Suneiro Cloud needs an active plan\./);
  assert.equal(says("plan_limit_reached", { limit: "dailyModelRequests" }), "Not sent. You've used all model requests of your plan for today.");
  assert.match(says("plan_limit_reached", { limit: "dailyTurns" }), /^Not sent\. You've used all your cloud turns of the last 24 hours\./);
});

// ---- The queue is switched off (the emergency way), with messages in it ----

const OFF = "Not sent. Messages can't wait in Suneiro Cloud right now. To send it, copy it into the text box.";
const BACK = "Not sent. Messages couldn't wait in Suneiro Cloud for a while. Send it again.";
const LONG = ["First line", "second line", "third line", "the end"].join("\n");
/** A task with these messages waiting, whose cloud can switch its queue off and on. `calls`: what the app asked of the queue since `off`. */
const switched = (body, messages = ["One", LONG]) => {
  const features = { ...FEATURES };
  let from = Infinity;
  return run(async (p, id) => {
    for (const words of messages) await enter(words);
    await until("waiting", () => list().length === messages.length && list().every(([, state]) => /^Waiting/.test(state)));
    await body(p, id, {
      off: () => ((from = p.requests.length), (features.messageQueue = false)),
      on: () => (features.messageQueue = true),
      calls: () => p.requests.slice(from).filter((r) => /\/queue\//.test(r.path)).map((r) => r.method),
    });
  }, { features });
};
const pass = (p, id) => act(async () => p.pass(id));
const names = (at) => [...rows()[at].querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? text(b));
const isOff = () => view().cloudQueue === null && list().length > 0 && list().every(([, state]) => state === OFF);

for (const [when, how] of [
  ["the cloud's next pass, while the turn runs", pass],
  ["the end of the turn", (p, id) => finish(p, id)],
])
  test(`switched off with the page open, noticed at ${when}: the messages stay with their whole text and Delete, and nothing else`, () =>
    switched(async (p, id, queue) => {
      queue.off();
      await how(p, id);
      await until("held", isOff);
      assert.deepEqual(rows().map((r) => r.querySelector("[data-queued-text]").textContent), ["One", LONG]);
      const long = rows()[1].querySelector("[data-queued-text]");
      assert.match(long.className, /selectable/);
      assert.doesNotMatch(long.className, /line-clamp|cursor-text/);
      assert.deepEqual([names(0), names(1)], [[DELETE], [DELETE]]);
      await click(long);
      assert.equal(editor(), null);
      await click(inRow("One", DELETE));
      await until("deleted", () => list().length === 1);
      assert.deepEqual([queued(p, id), queue.calls()], [[LONG], ["DELETE"]]);
    }));

test("while it is off, a new message is the page's own: it goes out after the turn, and the held ones don't", () =>
  switched(async (p, id, queue) => {
    queue.off();
    await pass(p, id);
    await until("held", isOff);
    await enter("New");
    assert.deepEqual(list(), [["One", OFF], ["New", "Waiting · 1 of 1"]]);
    // That line is only true of the page's own messages.
    assert.ok(said().indexOf("copy it into") < said().indexOf("Keep this page open") && said().indexOf("Keep this page open") < said().indexOf("New"), said());
    await finish(p, id);
    await until("sent", () => app.messages().includes("user: New"));
    assert.equal(posts(p).at(-1).body.whenBusy, undefined);
    assert.deepEqual(list(), [["One", OFF]]);
    await click(button("Stop"));
    await until("stopped", () => view().state === "idle");
    assert.deepEqual([list(), turns(p, id), queue.calls()], [[["One", OFF]], ["Fix it", "New"], []]);
  }, ["One"]));

test("a reload while it is off: the messages are there, and stay deletable", () =>
  switched(async (p, id, queue) => {
    queue.off();
    await pass(p, id);
    await reload(p);
    await until("held", () => isOff() && list().length === 2);
    assert.deepEqual([names(0), names(1)], [[DELETE], [DELETE]]);
    await click(inRow("One", DELETE));
    await until("deleted", () => list().length === 1);
    await finish(p, id);
    await until("idle", () => view().state === "idle");
    assert.deepEqual([queued(p, id), turns(p, id), queue.calls()], [[LONG], ["Fix it"], ["DELETE"]]);
  }));

for (const running of [true, false])
  test(`on again ${running ? "while a turn runs" : "with no turn"}: the messages stay held, and Send works again`, () =>
    switched(async (p, id, queue) => {
      queue.off();
      await (running ? pass(p, id) : finish(p, id));
      await until("held", isOff);
      queue.on();
      // The app reads the list of tasks again every few minutes.
      await act(async () => api.cloudRefresh());
      await until("on again", () => view().cloudQueue !== null && list().every(([, state]) => state === BACK));
      assert.deepEqual([list().map(([w]) => w), turns(p, id), queue.calls()], [["One", "Two"], ["Fix it"], []]);
      assert.equal(inRow("One", "Send").title, running ? "Sends it after this turn" : "Send");
      await click(inRow("One", "Send"));
      if (running) {
        await until("waiting", () => list().some(([w, state]) => w === "One" && state === "Waiting · 1 of 1"));
        await finish(p, id);
      }
      await until("sent", () => app.messages().includes("user: One"));
      assert.deepEqual([list(), turns(p, id)], [[["Two", BACK]], ["Fix it", "One"]]);
    }, ["One", "Two"]));

test("a cloud without a queue, whose task says nothing of one: no list, and the page keeps its own", () =>
  run(async (p, id) => {
    await until("read", () => view().cloudConnection?.connected);
    assert.deepEqual([view().cloudQueue, view().cloudHeld, $("[data-queue]")], [null, null, null]);
    await enter("Mine");
    assert.deepEqual(list(), [["Mine", "Waiting · 1 of 1"]]);
    assert.ok(!("queue" in p.tasks.get(id)) || !p.tasks.get(id).queue.length);
    await finish(p, id);
    await until("sent", () => app.messages().includes("user: Mine"));
  }, { features: {} }));

test("switched off under an open editor: the changed text goes into the text box, the old one stays in the list, and nothing asks for the message any more", () =>
  switched(async (p, id, queue) => {
    await edit("One");
    await set(editor(), "One, but better");
    queueTiming.holdEveryMs = 20;
    queue.off();
    await pass(p, id);
    await until("held", isOff);
    const before = queue.calls().length;
    await settle(80);
    assert.deepEqual([composer().value, list(), queue.calls().length], ["One, but better", [["One", OFF]], before]);
  }, ["One"]));

test("switched off, and Delete gets no clear answer: Try again has the same key", () =>
  switched(async (p, id, queue) => {
    queue.off();
    await pass(p, id);
    await until("held", isOff);
    Object.assign(p.network, { on: /^DELETE /, lose: "request", noLookup: true });
    await click(inRow("One", DELETE));
    await until("unclear", () => /Not confirmed/.test(said()));
    assert.deepEqual(names(0), ["Try again"]);
    p.network.noLookup = false;
    await click(inRow("One", "Try again"));
    await until("deleted", () => list().length === 0);
    const all = sent(p, "DELETE", /\/queue\//);
    assert.deepEqual([queued(p, id), new Set(keys(all)).size, new Set(queue.calls())], [[], 1, new Set(["DELETE"])]);
  }, ["One"]));

test("a message that the cloud took without an answer, and then the queue is switched off: it is there once, and not sent twice", () =>
  switched(async (p, id, queue) => {
    Object.assign(p.network, { lose: "answer", noLookup: true });
    await enter("Two");
    await until("unclear", () => list().some(([, state]) => /^Not confirmed\./.test(state)));
    p.network.noLookup = false;
    queue.off();
    await pass(p, id);
    await until("once", () => isOff() && list().length === 2);
    assert.deepEqual([list().map(([w]) => w), queued(p, id)], [["One", "Two"], ["One", "Two"]]);
    await finish(p, id);
    await until("idle", () => view().state === "idle");
    await settle(20);
    assert.deepEqual([turns(p, id), queue.calls()], [["Fix it"], []]);
  }, ["One"]));

test("switched off, and the task has ended: its messages can go into a new task", () =>
  switched(async (p, id, queue) => {
    queue.off();
    await act(async () => p.endSandbox(id));
    await until("ended", () => view().ended && list().every(([, state]) => state === "Not sent: the task has ended."));
    assert.deepEqual(names(0), ["Start a new task with it", DELETE]);
    await click(button("Start a new task with all"));
    await until("in the text box", () => composer()?.value === "One\n\nTwo");
    assert.deepEqual(queue.calls(), []);
  }, ["One", "Two"]));

test("switched off, and signed out: nothing of the list stays", () =>
  switched(async (p, id, queue) => {
    queue.off();
    await pass(p, id);
    await until("held", isOff);
    const chat = sessionId();
    await act(() => api.cloudSignOut());
    assert.equal(s().views[chat]?.cloudHeld ?? null, null);
    assert.doesNotMatch(app.stored(), /One/);
  }, ["One"]));

test("what a held message says while the queue is off, and on again", async () => {
  const { itemState } = await app.load("/src/lib/web/messageQueue.ts");
  const says = (state, code, more) => itemState({ id: "1", text: "One", images: 0, version: 1, state, ...(code ? { code } : {}) }, { at: 1, of: 1, next: false, ended: false, ...more });
  // Before the cloud's next pass it still calls them waiting, but it sends none.
  for (const [state, code] of [["waiting"], ["held", "queue_unavailable"], ["held", "native_sign_in_required"], ["held", "task_ended"]]) assert.equal(says(state, code, { off: true }), OFF);
  assert.equal(says("held", "task_stopped", { off: true }), STOPPED);
  assert.equal(says("held", "queue_unavailable", { off: true, ended: true }), "Not sent: the task has ended.");
  assert.equal(says("held", "queue_unavailable"), BACK);
});

for (const [name, method] of [[DELETE, "DELETE"], [NOW, "POST"]])
  test(`"${name}" comes too late: the list is read again, and the app says so`, () =>
    run(async (p, id) => {
      await enter("One");
      await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
      const wait = hold();
      Object.assign(p.network, { hold: wait.hold, on: new RegExp(`^${method} .*/queue/`) });
      await click(inRow("One", name));
      await finish(p, id);
      await wait.go();
      await until("told", () => note() === ALREADY);
      await until("in the chat", () => app.messages().includes("user: One"));
      assert.deepEqual([list(), turns(p, id)], [[], ["Fix it", "One"]]);
    }));

// ---- No clear answer ----

for (const lost of ["answer", "request"])
  test(`the ${lost} of a new message is lost: Try again has the same key, and the cloud has it once`, () =>
    run(async (p, id) => {
      Object.assign(p.network, { lose: lost, noLookup: true });
      await enter("One");
      await until("unclear", () => list().some(([, state]) => /^Not confirmed\./.test(state)));
      p.network.noLookup = false;
      await click(button("Try again"));
      await until("waiting", () => list().length === 1 && list()[0][1] === "Waiting · 1 of 1");
      if (lost === "request") assert.equal(new Set(keys(posts(p))).size, 1);
      await act(async () => void (await p.network.arrive?.()));
      assert.equal(new Set(keys(posts(p))).size, 1);
      assert.deepEqual(queued(p, id), ["One"]);
    }));

test("a lost answer is found by its key, without the user", () =>
  run(async (p, id) => {
    p.network.lose = "answer";
    await enter("One");
    await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
    assert.deepEqual([posts(p).length, queued(p, id), list().length], [1, ["One"], 1]);
    assert.ok(p.requests.some((r) => r.path === `/v1/operations/${keys(posts(p))[0]}`));
  }));

for (const [what, on, act1, done] of [
  ["Delete", /^DELETE .*\/queue\//, () => click(inRow("One", DELETE)), (p, id) => !queued(p, id).includes("One")],
  ["Stop and send now", /\/send$/, () => click(inRow("One", NOW)), (p, id) => turns(p, id).includes("One")],
])
  test(`${what} without a clear answer: Try again has the same key`, () =>
    run(async (p, id) => {
      await enter("One");
      await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
      Object.assign(p.network, { on, lose: "request", noLookup: true });
      await act1();
      await until("unclear", () => inRow("One", "Try again"));
      p.network.noLookup = false;
      await click(inRow("One", "Try again"));
      await until("done", () => done(p, id));
      await act(async () => void (await p.network.arrive()));
      const all = p.requests.filter((r) => on.test(`${r.method} ${r.path}`));
      assert.deepEqual([all.length, new Set(keys(all)).size], [2, 1]);
      await until("gone from the list", () => list().length === 0);
      assert.equal(turns(p, id).filter((t) => t === "One").length, what === "Delete" ? 0 : 1);
    }));

test("a message to go now without a clear answer keeps its way and its key", () =>
  run(async (p, id) => {
    Object.assign(p.network, { lose: "request", noLookup: true });
    await stopSend("One");
    await until("unclear", () => /^Not confirmed\./.test(list()[0]?.[1] ?? ""));
    p.network.noLookup = false;
    await click(inRow("One", "Try again"));
    await until("its turn", () => app.messages().includes("user: One"));
    await act(async () => void (await p.network.arrive()));
    assert.deepEqual([posts(p).map((r) => r.body.whenBusy), new Set(keys(posts(p))).size, turns(p, id)], [["stop", "stop"], 1, ["Fix it", "One"]]);
  }));

test("a Stop without an answer: the next press is another one, and nothing is lost", () =>
  run(async (p, id) => {
    await enter("One");
    await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
    Object.assign(p.network, { on: /\/cancel$/, lose: "request" });
    await click(button("Stop"));
    await settle(20);
    assert.ok(button("Stop"));
    await click(button("Stop"));
    await until("held", () => list()[0][1] === STOPPED);
    assert.deepEqual([queued(p, id), turns(p, id)], [["One"], ["Fix it"]]);
  }));

test("a reload: what waits is the cloud's; an unconfirmed message comes back and is asked for", () =>
  run(async (p, id) => {
    await until("images allowed", () => view().capabilities?.images);
    const path = await api.saveAttachment("image/png", "iVBORw0KGgo=");
    await act(async () => actions.setAttachments(sessionId(), [path]));
    await enter("With a picture");
    await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
    assert.match(text(rows()[0]), /1 image|With a picture/);
    assert.ok(rows()[0].querySelector("[data-queued-images]"));
    Object.assign(p.network, { lose: "answer", noLookup: true });
    await enter("Only here");
    await until("unclear", () => list().some(([, state]) => /^Not confirmed\./.test(state)));
    await act(async () => void win.dispatchEvent(new win.Event("pagehide")));
    assert.match(app.stored(), /Only here/);
    assert.doesNotMatch(app.stored(), /With a picture/);
    p.network.noLookup = false;
    const before = posts(p).length;
    await reload(p);
    await until("the list", () => list().length === 2 && !/Only here/.test(composer()?.value ?? "x"));
    assert.deepEqual([list().map(([w]) => w), posts(p).length], [["With a picture", "Only here"], before]);
    await act(async () => void win.dispatchEvent(new win.Event("pagehide")));
    assert.doesNotMatch(app.stored(), /Only here/);
    await finish(p, id);
    await until("sent", () => app.messages().includes("user: With a picture"));
    assert.equal(p.tasks.get(id).events.findLast((e) => e.type === "user_message").payload.attachments.length, 1);
  }));

test("a picture that the cloud refuses: the message keeps its text and its picture", () =>
  run(async (p, id) => {
    await until("images allowed", () => view().capabilities?.images);
    const path = await api.saveAttachment("image/png", "iVBORw0KGgo=");
    await act(async () => actions.setAttachments(sessionId(), [path]));
    Object.assign(p.network, { on: /\/attachments$/, refuse: { status: 429, code: "attachment_limit" } });
    await enter("Look");
    await until("refused", () => /^Not sent\. This task can't take more images\./.test(list()[0]?.[1] ?? ""));
    await click(inRow("Look", "Edit this message"));
    assert.equal(composer().value, "Look");
    assert.deepEqual([s().attachments[sessionId()], list(), queued(p, id)], [[path], [], []]);
  }));

// ---- Editing ----

test("the editor opens once the cloud holds the message; Save sends the new text once, also when the turn has ended meanwhile", () =>
  run(async (p, id) => {
    await enter("One");
    await enter("Two");
    await until("both", () => list().length === 2 && !said().includes("Sending"));
    const wait = hold();
    Object.assign(p.network, { hold: wait.hold, on: /\/editing$/ });
    await click(inRow("One", "Edit this message"));
    assert.ok(!editor());
    assert.ok(rows()[0].querySelector(".animate-spin"));
    await wait.go();
    await until("the editor", editor);
    assert.ok(doc.activeElement === editor());
    assert.match(said(), /This message and those below wait while you edit\./);
    const [first] = holds(p);
    assert.equal(first.headers["idempotency-key"], undefined);
    assert.deepEqual([first.body.expectedVersion, typeof first.body.editId], [1, "string"]);
    await finish(p, id);
    await until("idle", () => view().state === "idle");
    await settle(30);
    assert.deepEqual(turns(p, id), ["Fix it"]);
    await set(editor(), "One, changed");
    await press("Enter", {}, editor());
    await until("sent", () => app.messages().includes("user: One, changed"));
    assert.deepEqual([saves(p)[0].body, turns(p, id), Boolean(editor())], [{ prompt: "One, changed", expectedVersion: 1, editId: first.body.editId }, ["Fix it", "One, changed"], false]);
  }));

test("no yes from the cloud: the editor doesn't open, and the row says why", () =>
  run(async (p, id) => {
    queueTiming.answerWithinMs = 30;
    await enter("One");
    await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
    Object.assign(p.network, { on: /\/editing$/, lose: "request" });
    await click(inRow("One", "Edit this message"));
    await until("told", () => /This message can't be edited right now\. Try again\./.test(text(rows()[0])));
    assert.ok(!editor());
    // No answer at all.
    Object.assign(p.network, { hold: new Promise(() => {}) });
    await click(inRow("One", "Edit this message"));
    assert.ok(rows()[0].querySelector(".animate-spin"));
    await until("told again", () => !rows()[0].querySelector(".animate-spin"));
    assert.match(text(rows()[0]), /This message can't be edited right now\. Try again\./);
    const { items } = view().cloudQueue;
    await elsewhere(p, id, "POST", `queue/${items[0].id}/editing`, { editId: OTHER, expectedVersion: 1 }, null);
    await click(inRow("One", "Edit this message") ?? rows()[0].querySelector("[data-queued-text]"));
    await until("elsewhere", () => list()[0][1] === ELSEWHERE);
    assert.ok(!editor());
    await click(inRow("One", DELETE));
    await until("deleted", () => list().length === 0);
  }));

test("the hold is extended, also after the page was hidden, and ends on Cancel and on leaving the chat", () =>
  run(async (p) => {
    queueTiming.holdEveryMs = 25;
    await enter("One");
    await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
    await edit("One");
    await until("extended", () => holds(p).length >= 3);
    assert.equal(new Set(holds(p).map((r) => r.body.editId)).size, 1);
    await click(button("Cancel"));
    await until("ended", () => holds(p).at(-1).body.done === true);
    const count = holds(p).length;
    await settle(80);
    assert.equal(holds(p).length, count, "nothing is extended after that");
    queueTiming.holdEveryMs = 30_000;
    await edit("One");
    const before = holds(p).length;
    await act(async () => void doc.dispatchEvent(new win.Event("visibilitychange")));
    await until("at once", () => holds(p).length === before + 1);
    await act(async () => void win.dispatchEvent(new win.Event("online")));
    await until("at once, online again", () => holds(p).length === before + 2);
    await set(editor(), "One, changed");
    const chat = s().selectedWorkspace;
    await act(async () => actions.openHome());
    await until("ended", () => holds(p).at(-1).body.done === true);
    // The text isn't lost: back in the chat, the editor asks for the message again.
    await act(async () => actions.selectWorkspace(chat));
    await until("the editor", editor);
    assert.equal(editor().value, "One, changed");
    assert.equal(saves(p).length, 0);
  }));

for (const [how, reason] of [["sent", LATE_SENT], ["deleted", LATE_DELETED]])
  for (const [where, before, after] of [["an empty text box", "", "One, changed"], ["a text box with text", "And this", "One, changed\n\nAnd this"]])
    for (const when of ["on Save", "while extending"])
      test(`too late ${when}, ${how}, with ${where}: the text goes there, and nothing is sent`, () =>
        run(async (p, id) => {
          await enter("One");
          await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
          await type(before);
          await edit("One");
          await set(editor(), "One, changed");
          const item = view().cloudQueue.items[0].id;
          if (how === "sent") await act(async () => (p.holdRanOut(id), p.finish(id)));
          else await elsewhere(p, id, "DELETE", `queue/${item}`);
          // The app may know already from the list. The words are the same.
          if (when === "on Save" && button("Save")) await click(button("Save"));
          else await act(async () => void doc.dispatchEvent(new win.Event("visibilitychange")));
          await until("in the text box", () => composer().value === after);
          assert.equal(note(), reason);
          assert.ok(!editor() && doc.activeElement === composer());
          await settle(30);
          assert.deepEqual([posts(p).length, composer().value], [1, after]);
          assert.deepEqual(turns(p, id), how === "sent" ? ["Fix it", "One"] : ["Fix it"]);
        }));

test("too late without a change: the editor only closes", () =>
  run(async (p, id) => {
    await enter("One");
    await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
    await edit("One");
    await act(async () => (p.holdRanOut(id), p.finish(id)));
    await act(async () => void doc.dispatchEvent(new win.Event("visibilitychange")));
    await until("closed", () => !editor());
    assert.deepEqual([composer().value, note()], ["", null]);
  }));

test("it is being sent right now: the changed text goes into the text box", () =>
  run(async (p) => {
    await enter("One");
    await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
    await edit("One");
    await set(editor(), "One, changed");
    Object.assign(p.network, { on: /^PATCH/, refuse: { status: 409, code: "queue_item_sending" } });
    await click(button("Save"));
    await until("in the text box", () => composer().value === "One, changed");
    assert.ok(!editor());
    assert.equal(posts(p).length, 1);
  }));

test("changed in another window: the text stays, the app says so, and the next Save uses it", () =>
  run(async (p, id) => {
    await enter("One");
    await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
    await edit("One");
    await set(editor(), "Mine");
    await act(async () => p.holdRanOut(id));
    const item = view().cloudQueue.items[0].id;
    await elsewhere(p, id, "PATCH", `queue/${item}`, { prompt: "Theirs", expectedVersion: 1, editId: OTHER });
    await click(button("Save"));
    await until("told", () => said().includes(CHANGED));
    assert.equal(editor().value, "Mine");
    assert.deepEqual(queued(p, id), ["Theirs"]);
    await click(button("Save"));
    await until("saved", () => queued(p, id)[0] === "Mine" && !editor());
    assert.equal(saves(p).at(-1).body.expectedVersion, 2);
  }));

test("the hold ran out and another window edits: the text stays, Save is off, and works again after that", () =>
  run(async (p, id) => {
    await enter("One");
    await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
    await edit("One");
    await set(editor(), "Mine");
    await act(async () => p.holdRanOut(id));
    const item = view().cloudQueue.items[0].id;
    await elsewhere(p, id, "POST", `queue/${item}/editing`, { editId: OTHER, expectedVersion: 1 }, null);
    queueTiming.holdEveryMs = 25;
    await act(async () => void doc.dispatchEvent(new win.Event("visibilitychange")));
    await until("told", () => said().includes("Being edited in another window. Your text is kept here."));
    assert.ok(button("Save").disabled);
    assert.equal(editor().value, "Mine");
    const mine = holds(p).filter((r) => r.body.editId !== OTHER);
    assert.equal(new Set(mine.map((r) => r.body.editId)).size, 1);
    await elsewhere(p, id, "POST", `queue/${item}/editing`, { editId: OTHER, done: true }, null);
    await until("free", () => !button("Save").disabled);
    await click(button("Save"));
    await until("saved", () => queued(p, id)[0] === "Mine");
  }));

test("another window's editor runs out without a word: the row, and an editor that waits for it, notice by themselves", () =>
  run(async (p, id) => {
    await enter("One");
    await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
    const path = `queue/${view().cloudQueue.items[0].id}/editing`;
    const theirs = () => elsewhere(p, id, "POST", path, { editId: OTHER, expectedVersion: 1 }, null);
    p.editors.ms = 400;
    await theirs();
    await until("elsewhere", () => list()[0][1] === ELSEWHERE);
    // The other window is still there: it asked again, and no event said so.
    p.editors.ms = 1_500;
    await theirs();
    await settle(600);
    assert.equal(list()[0][1], ELSEWHERE);
    await until("over", () => list()[0][1] === "Waiting · 1 of 1");
    p.editors.ms = 120_000;
    await edit("One");
    await set(editor(), "Mine");
    await act(async () => p.holdRanOut(id));
    p.editors.ms = 600;
    await theirs();
    p.editors.ms = 120_000;
    await act(async () => void doc.dispatchEvent(new win.Event("visibilitychange")));
    await until("told", () => said().includes("Being edited in another window. Your text is kept here."));
    await until("free", () => !button("Save").disabled);
    await click(button("Save"));
    await until("saved", () => queued(p, id)[0] === "Mine");
  }));

test("another window sends the message now while this one opens its editor: it isn't called sent before it is", () =>
  run(async (p) => {
    await enter("One");
    await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
    Object.assign(p.network, { on: /\/editing$/, refuse: { status: 409, code: "queue_item_sending" } });
    await click(inRow("One", "Edit this message"));
    await until("not open", () => !rows()[0].querySelector(".animate-spin"));
    assert.deepEqual([Boolean(editor()), note()], [false, null]);
  }));

for (const lost of ["answer", "request"])
  test(`the ${lost} of Save is lost: the editor stays with the text, and Try again has the same key`, () =>
    run(async (p, id) => {
      await enter("One");
      await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
      await edit("One");
      await set(editor(), "One, changed");
      Object.assign(p.network, { on: /^PATCH/, lose: lost, noLookup: true });
      await click(button("Save"));
      await until("unclear", () => button("Try again"));
      assert.equal(editor().value, "One, changed");
      p.network.noLookup = false;
      await click(button("Try again"));
      await until("saved", () => !editor() && queued(p, id)[0] === "One, changed");
      await act(async () => void (await p.network.arrive?.()));
      assert.deepEqual([new Set(keys(saves(p))).size, queued(p, id), p.tasks.get(id).queue[0].version], [1, ["One, changed"], 2]);
      assert.equal(composer().value, "");
    }));

// ---- The account ----

test("the user leaves the chat while Save has no answer: the hold ends, and the text is there when they are back", () =>
  run(async (p, id) => {
    await enter("One");
    await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
    await edit("One");
    await set(editor(), "One, changed");
    const wait = hold();
    Object.assign(p.network, { on: /^PATCH/, hold: wait.hold, lose: "request", noLookup: true });
    await click(button("Save"));
    const chat = s().selectedWorkspace;
    await act(async () => actions.openHome());
    await wait.go();
    await until("ended", () => holds(p).at(-1).body.done === true);
    p.network.noLookup = false;
    await act(async () => actions.selectWorkspace(chat));
    await until("back", editor);
    assert.equal(editor().value, "One, changed");
    await click(button("Try again"));
    await until("saved", () => !editor() && queued(p, id)[0] === "One, changed");
    assert.equal(new Set(keys(saves(p))).size, 1);
  }));

test("taken, but the list can't be read: the message stays in it as Sending… until it can", () =>
  run(async (p, id) => {
    const t = app.transport();
    const read = t.syncOnce;
    t.syncOnce = async () => Promise.reject(new TypeError("Failed to fetch"));
    await enter("One");
    await until("taken", () => queued(p, id).length === 1);
    await settle(20);
    assert.deepEqual(list(), [["One", "Sending…"]]);
    t.syncOnce = read;
    await elsewhere(p, id, "POST", "messages", { prompt: "Two", whenBusy: "queue" });
    await until("both", () => list().length === 2);
    assert.deepEqual(list(), [["One", "Waiting · 1 of 2"], ["Two", "Waiting · 2 of 2"]]);
  }));

test("without a connection no editor opens, and the row says so", () =>
  run(async (p) => {
    await enter("One");
    await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
    await act(async () => app.useStore.setState({ views: { ...s().views, [sessionId()]: { ...view(), cloudConnection: { ...view().cloudConnection, connected: false } } } }));
    await click(inRow("One", "Edit this message"));
    assert.match(text(rows()[0]), /This message can't be edited right now\. Try again\./);
    assert.deepEqual([editor(), holds(p)], [null, []]);
  }));

test("signing out, and another account: nothing of the old one stays, and nothing goes out as the new one", () =>
  run(async (p, id) => {
    await enter("Secret one");
    await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
    Object.assign(p.network, { lose: "request", noLookup: true });
    await enter("Secret two");
    await until("unclear", () => /^Not confirmed\./.test(list()[1]?.[1] ?? ""));
    await edit("Secret one");
    await set(editor(), "Secret three");
    await act(() => api.cloudSignOut());
    await settle(20);
    await act(async () => void win.dispatchEvent(new win.Event("pagehide")));
    assert.doesNotMatch(app.stored(), /Secret/);
    assert.doesNotMatch(JSON.stringify(Object.values(s().views).map(({ cloudQueue, queued }) => [cloudQueue, queued])) + JSON.stringify(s().drafts), /Secret/);
    await app.close();
    const count = p.requests.length;
    const other = cloud({ session: { subject: "user_2" } });
    await app.open(other.endpoint, other.fetch);
    await page.start(other);
    await settle(30);
    assert.doesNotMatch(text(doc.body), /Secret/);
    assert.doesNotMatch(JSON.stringify(other.requests), /Secret/);
    assert.equal(p.requests.length, count);
    assert.ok(queued(p, id).includes("Secret one"), "the cloud keeps it for its owner");
  }));

test("every button has a name, and 40 px on a phone", () =>
  run(async () => {
    await enter("One");
    await until("waiting", () => list()[0]?.[1] === "Waiting · 1 of 1");
    await type("Two");
    const check = () => {
      const all = [...$("[data-queue]").querySelectorAll("button"), ...["Send after this turn", "More ways to send", "Stop"].map((n) => button(n))];
      for (const b of all) {
        assert.ok(b.getAttribute("aria-label") || text(b), b.outerHTML);
        assert.match(b.className, /max-md:(min-h-10|h-10|size-10)/, b.outerHTML);
      }
    };
    check();
    await edit("One");
    check();
    assert.ok(editor().getAttribute("aria-label"));
    assert.ok($("[data-queue] [role=list]") || $("ul[data-queue], [data-queue] ul"));
  }));
