import assert from "node:assert/strict";
import test from "node:test";
import { queuePage } from "./queuePage.mjs";
import { webApp } from "./webApp.mjs";

// Web: what the user writes while a cloud task works, with a cloud that keeps no messages itself (no `features.messageQueue`).
// The list lives in the page, and the app never stops a turn to send something.
const app = await webApp({ width: 390, height: 844 });
const { s, act, api, actions, fake, settle, until, text, $, button, click, doc } = app;
const { sessionId, view, composer, set, type, press, enter, list, inRow, ...page } = queuePage(app);
test.after(() => app.stop());

let runs = 900;
/** A task whose first turn runs until `p.finish(id)`, and its replies as well. */
const run = async (body, options = {}) => {
  app.clearStorage();
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), launch: () => "keeps-running", repliesRun: true, ...options });
  try {
    await app.open(p.endpoint, p.fetch);
    const id = await page.start(p);
    await body(p, id);
    // Whatever happened: a cloud without the queue never hears of it.
    assert.ok(!p.requests.some((r) => r.path.includes("/queue") || r.body?.whenBusy !== undefined), "no call of the queue");
  } finally {
    await app.close();
  }
};
const messages = (p) => p.requests.filter((r) => r.method === "POST" && r.path.endsWith("/messages")).map((r) => r.body.prompt);
const cancels = (p) => p.requests.filter((r) => r.path.endsWith("/cancel")).length;

// The four bugs, seen only through what the page had before them as well.
const waiting = () => view().queued.map((q) => q.text);

test("bug 1: a phone has no Enter, so the text needs a button while the task works", () =>
  run(async () => {
    await type("And docs");
    const names = [...$("main").querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? text(b));
    assert.ok(names.includes("Stop"));
    assert.ok(names.some((name) => /^Send/.test(name)), `only ${names.join(", ")}`);
  }));

test("bug 2: after a Stop, opening and closing the editor of a waiting message sends nothing", () =>
  run(async (p) => {
    await enter("One");
    await act(() => actions.cancel(sessionId()));
    await until("stopped", () => view().state === "idle");
    await act(async () => actions.holdQueue(sessionId(), true));
    await act(async () => actions.holdQueue(sessionId(), false));
    await settle(40);
    assert.deepEqual([messages(p), waiting()], [[], ["One"]]);
  }));

test("bug 4: a waiting message that meets another device's turn waits on, and isn't a failed one", () =>
  run(async (p, id) => {
    await enter("One");
    await act(async () => {
      p.finish(id);
      await page.elsewhere(p, id, "POST", "messages", { prompt: "From the phone" });
    });
    await until("tried", () => messages(p).includes("One"));
    await settle(60);
    assert.deepEqual([view().outgoing, waiting()], [null, ["One"]]);
  }));

test("while the task works there is a Send button beside Stop, as soon as there is something to send", () =>
  run(async (p) => {
    assert.equal(composer().placeholder, "Add a message for after this turn…");
    assert.ok(button("Stop"));
    assert.ok(!button("Send after this turn"));
    await type("And docs");
    const [send, stop] = [button("Send after this turn"), button("Stop")];
    assert.ok(send && stop);
    for (const b of [send, stop]) assert.match(b.className, /max-md:(h-10|min-h-10|size-10)/, "40 px on a phone");
    assert.ok(!button("More ways to send"), "there is one way");
    await click(send);
    assert.deepEqual(list(), [["And docs", "Waiting · 1 of 1"]]);
    assert.equal(composer().value, "");
    assert.ok(doc.activeElement === composer(), "the focus stays in the text box");
    assert.ok(!button("Send after this turn"));
    assert.deepEqual([messages(p), cancels(p)], [[], 0]);
  }));

test("a picture alone can be sent, too", () =>
  run(async () => {
    await until("images allowed", () => view().capabilities?.images);
    const path = await api.saveAttachment("image/png", "iVBORw0KGgo=");
    await act(async () => actions.setAttachments(sessionId(), [path]));
    await click(button("Send after this turn"));
    assert.deepEqual(view().queued.map((q) => q.images), [[path]]);
  }));

test("Enter, ⌘Enter and Ctrl+Enter wait for the end of the turn, Shift+Enter sends nothing, Esc stops", () =>
  run(async (p) => {
    await enter("One");
    await type("Two");
    await press("Enter", { metaKey: true });
    await type("Three");
    await press("Enter", { ctrlKey: true });
    await type("Four");
    await press("Enter", { shiftKey: true });
    assert.deepEqual(list(), [["One", "Waiting · 1 of 3"], ["Two", "Waiting · 2 of 3"], ["Three", "Waiting · 3 of 3"]]);
    assert.ok(!button("Stop and send now"));
    assert.deepEqual([messages(p), cancels(p)], [[], 0], "nothing is stopped for them");
    await press("Escape");
    await until("stopped", () => cancels(p) === 1);
  }));

test("a machine that takes a message while it works, without the cloud's own queue: a picture waits, and nothing is ever stopped for it", () =>
  run(async (p) => {
    await until("images allowed", () => view().capabilities?.images);
    await act(async () => app.useStore.setState({ views: { ...s().views, [sessionId()]: { ...view(), capabilities: { ...view().capabilities, steering: true } } } }));
    await type("Look");
    assert.ok(button("More ways to send"), "text can go into the turn");
    const path = await api.saveAttachment("image/png", "iVBORw0KGgo=");
    await act(async () => actions.setAttachments(sessionId(), [path]));
    assert.ok(!button("More ways to send"));
    await press("Enter", { metaKey: true });
    assert.deepEqual(list(), [["Look", "Waiting · 1 of 1"]]);
    assert.ok(!button("Stop and send now") && !button("Send now"));
    assert.deepEqual([messages(p), cancels(p)], [[], 0]);
  }));

test("the list says that the page must stay open, and that a question comes first", () =>
  run(async (p, id) => {
    await enter("And docs");
    assert.match(text($("[data-queue]")), /Keep this page open, or these won't be sent\./);
    await act(async () => p.ask(id, "question", "q1"));
    await until("asked", () => view().questions.length);
    assert.match(text($("[data-queue]")), /Answer the question above first\./);
    assert.doesNotMatch(text($("[data-queue]")), /stop and send/);
  }));

test("after a Stop the waiting messages are not sent, whatever is done with their editor, until the user sends them", () =>
  run(async (p, id) => {
    await enter("One");
    await enter("Two");
    await click(button("Stop"));
    await until("not sent", () => list().every(([, state]) => state === "Not sent: the task was stopped."));
    assert.doesNotMatch(text($("[data-queue]")), /Keep this page open/);
    // Opened and closed, then opened and saved.
    await click(inRow(0, "Edit this message"));
    await click(button("Cancel"));
    await click(inRow(0, "Edit this message"));
    await set($("[data-queue-editor]"), "One, changed");
    await click(button("Save"));
    await settle(40);
    assert.deepEqual(messages(p), []);
    assert.deepEqual(list(), [["One, changed", "Not sent: the task was stopped."], ["Two", "Not sent: the task was stopped."]]);
    // Another turn begins and ends: still nothing by itself.
    await enter("Something else");
    await until("working", () => view().state === "running");
    await act(async () => p.finish(id));
    await until("idle", () => view().state === "idle");
    await settle(40);
    assert.deepEqual(messages(p), ["Something else"]);
    await click(inRow(1, "Send"));
    await until("sent", () => messages(p).length === 2);
    assert.deepEqual([messages(p)[1], list().map(([words]) => words)], ["Two", ["One, changed"]]);
  }));

test("Send on such a message while another turn runs: it waits for that one's end", () =>
  run(async (p, id) => {
    await enter("One");
    await click(button("Stop"));
    await until("not sent", () => list()[0][1] === "Not sent: the task was stopped.");
    await enter("Something else");
    await until("working", () => view().state === "running");
    await click(inRow(0, "Send"));
    assert.deepEqual(list(), [["One", "Waiting · 1 of 1"]]);
    await act(async () => p.finish(id));
    await until("sent", () => messages(p).includes("One"));
    assert.deepEqual(messages(p), ["Something else", "One"]);
  }));

test("after a failed turn the waiting messages are not sent either: that ends a cloud task", () =>
  run(async (p, id) => {
    await enter("One");
    await act(async () => p.finish(id, "", "failed"));
    await until("not sent", () => list()[0][1] === "Not sent: the task has ended.");
    await settle(30);
    assert.deepEqual(messages(p), []);
    assert.ok(!inRow(0, "Send"));
    assert.ok(inRow(0, "Start a new task with it"));
  }));

for (const save of [true, false])
  test(`the turn ends well while a waiting message is edited: ${save ? "Save sends the new text" : "Cancel sends the old one"}`, () =>
    run(async (p, id) => {
      await enter("One");
      await click(inRow(0, "Edit this message"));
      assert.match(text($("[data-queue]")), /This message and those below wait while you edit\./);
      await set($("[data-queue-editor]"), "One, changed");
      await act(async () => p.finish(id));
      await until("idle", () => view().state === "idle");
      await settle(30);
      assert.deepEqual(messages(p), []);
      await click(button(save ? "Save" : "Cancel"));
      await until("sent", () => messages(p).length === 1);
      assert.deepEqual(messages(p), [save ? "One, changed" : "One"]);
    }));

test("another device's turn is first: the message goes back to its place, without an error, and out after that turn", () =>
  run(async (p, id) => {
    await enter("One");
    await enter("Two");
    await act(async () => {
      p.finish(id);
      await page.elsewhere(p, id, "POST", "messages", { prompt: "From the phone" });
    });
    await until("tried", () => messages(p).includes("One"));
    await until("back in the list", () => list().length === 2);
    await settle(30);
    assert.deepEqual(list(), [["One", "Waiting · 1 of 2"], ["Two", "Waiting · 2 of 2"]]);
    assert.equal(view().outgoing, null);
    assert.equal(s().toast, null);
    assert.ok(!button("Try again"));
    await until("the phone's turn", () => view().state === "running");
    await act(async () => p.finish(id));
    await until("sent", () => app.messages().includes("user: One"));
    assert.equal(p.tasks.get(id).events.filter((e) => e.type === "user_message" && e.payload.text === "One").length, 1);
    assert.deepEqual(list(), [["Two", "Waiting · 1 of 1"]]);
  }));

test("the task has ended: its waiting messages can go into a new one, one or all", () =>
  run(async (p, id) => {
    await enter("One");
    await enter("Two");
    await act(async () => p.endSandbox(id));
    await until("ended", () => list().every(([, state]) => state === "Not sent: the task has ended."));
    assert.ok(!inRow(0, "Send"));
    assert.ok(inRow(0, "Start a new task with it"));
    const old = s().selectedWorkspace;
    await click(button("Start a new task with all"));
    await until("a new task", () => s().selectedWorkspace !== old && composer()?.value);
    assert.equal(composer().value, "One\n\nTwo");
    assert.deepEqual(messages(p), []);
  }));

test("while a choice of the model is being stored, ⌘Enter sends as little as Enter", async () => {
  const { configureCloudSession } = api;
  app.clearStorage();
  const agents = [{ family: "codex", available: true, images: true, models: ["one", "two"] }];
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), agents });
  try {
    await app.open(p.endpoint, p.fetch);
    await act(() => actions.createWorkspace(s().repos[0].id));
    let store;
    const stored = new Promise((r) => (store = r));
    api.configureCloudSession = async (...args) => (await stored, configureCloudSession(...args));
    await click($('main button[aria-label^="Model: "]'));
    await click([...doc.querySelectorAll("[role=menuitemradio]")].at(-1));
    await type("Fix it");
    await press("Enter", { metaKey: true });
    await press("Enter", { ctrlKey: true });
    await settle(20);
    assert.equal(composer().value, "Fix it");
    assert.equal(p.tasks.size, 0);
    await act(async () => store());
    await until("sent once", () => p.tasks.size === 1);
    assert.equal([...p.tasks.values()][0].agent.model, "two");
    await settle(30);
    assert.equal(p.tasks.size, 1);
  } finally {
    api.configureCloudSession = configureCloudSession;
    await app.close();
  }
});

test("Root keeps its queue as it was", async () => {
  app.clearStorage();
  const phantom = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active") });
  const { fakeRoot } = await app.load("/src/dev/fakeRoot.ts");
  const root = fakeRoot(phantom, () => new Promise(() => {}));
  try {
    await app.open(phantom.endpoint, root.fetch);
    await until("Root", () => s().sessions.root);
    await act(async () => actions.openRoot());
    void act(() => actions.send("root", "What is new?"));
    await until("working", () => s().views.root.state === "running");
    await type("And then?");
    assert.ok(!button("Send after this turn"));
    await press("Enter");
    assert.deepEqual(s().views.root.queued.map((q) => q.text), ["And then?"]);
    assert.ok(!$("[data-queue-state]"));
  } finally {
    await app.close();
  }
});
