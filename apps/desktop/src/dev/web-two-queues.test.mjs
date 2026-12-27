import assert from "node:assert/strict";
import test from "node:test";
import { browser, phantomServer } from "./browsers.mjs";

// Two windows on one task of a cloud that keeps the waiting messages (`features.messageQueue`). They share nothing but the cloud.
const [one, two] = await Promise.all([browser({ width: 1440, height: 900 }), browser({ width: 390, height: 844 })]);
test.after(() => Promise.allSettled([one.stop(), two.stop()]));

const STOPPED = "Not sent: the task was stopped.";
const waitFor = async (what, done) => {
  for (let i = 0; i < 300; i++) {
    if (await done()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`timed out: ${what}`);
};
const list = (b) => b.run(async (app) => (await app.settle(), app.page.list()));
const shows = (b, expected) => waitFor(`the list ${JSON.stringify(expected)}`, async () => JSON.stringify(await list(b)) === JSON.stringify(expected)).catch(async (e) => assert.deepEqual(await list(b), expected, e.message));
const enter = (b, words, meta = false) => b.run((app, [words, metaKey]) => app.page.enter(words, { metaKey }), [words, meta]);
const click = (b, words, name) => b.run((app, [words, name]) => app.click(words ? app.page.inRow(words, name) : app.button(name)), [words, name]);
const edit = async (b, words, text) => {
  await click(b, words, "Edit this message");
  await b.run((app) => app.until("the editor", app.page.editor));
  if (text) await b.run((app, text) => app.page.set(app.page.editor(), text), text);
};
const said = (b) => b.run(async (app) => (await app.settle(), app.page.said()));
const chat = (b) => b.run(async (app) => (await app.settle(), app.messages()));
const box = (b) => b.run((app) => app.page.composer().value);
const note = (b) => b.run(async (app) => (await app.settle(), app.page.note()));

/** Both windows show the same task, whose turns run until `p.finish(id)`. */
const run = async (body) => {
  const cloud = await phantomServer({ launch: () => "keeps-running", repliesRun: true, features: { messageQueue: true }, limits: { maxQueuedMessages: 5 } });
  const p = cloud.phantom;
  try {
    for (const b of [one, two]) await b.run((app) => app.clearStorage());
    await one.open(p.endpoint);
    await one.run((app) => app.page.start(null).then(() => {}));
    await two.open(p.endpoint);
    await two.run((app) => app.openChat(app.titles()[0]).then(() => {}));
    const [id] = p.tasks.keys();
    await body(p, id);
  } finally {
    for (const b of [one, two]) await b.run((app) => app.close());
    await cloud.stop();
  }
};
const turns = (p, id) => p.tasks.get(id).events.filter((e) => e.type === "user_message").map((e) => e.payload.text);
const post = (p, end) => p.requests.filter((r) => r.method === "POST" && end.test(r.path));
const timeout = { timeout: 120_000 };

test("both add a message, both see both, and one deletes what the other edits", timeout, () =>
  run(async (p, id) => {
    await enter(one, "From one");
    await shows(two, [["From one", "Waiting · 1 of 1"]]);
    await enter(two, "From two");
    for (const b of [one, two]) await shows(b, [["From one", "Waiting · 1 of 2"], ["From two", "Waiting · 2 of 2"]]);
    await edit(one, "From one", "From one, changed");
    await waitFor("edited elsewhere", async () => (await list(two))[0][1] === "Being edited in another window.");
    await click(two, "From one", "Delete this message");
    await waitFor("in the text box", async () => (await box(one)) === "From one, changed");
    assert.equal(await note(one), "This message was deleted. Your text is in the text box.");
    for (const b of [one, two]) await shows(b, [["From two", "Waiting · 1 of 1"]]);
    p.finish(id);
    for (const b of [one, two]) await waitFor("sent", async () => (await chat(b)).filter((m) => m === "user: From two").length === 1);
    assert.deepEqual(turns(p, id), ["Fix it", "From two"]);
  }));

for (const end of ["cancels", "saves", "lets it go out"])
  test(`a hold ran out, and the other window edits the message: it ${end}`, timeout, () =>
    run(async (p, id) => {
      await enter(one, "Old");
      await shows(two, [["Old", "Waiting · 1 of 1"]]);
      // The first window sleeps, and its two minutes are over soon.
      p.editors.ms = 1_000;
      await edit(one, "Old", "Mine");
      await waitFor("edited elsewhere", async () => (await list(two))[0][1] === "Being edited in another window.");
      p.editors.ms = 120_000;
      await waitFor("free", async () => (await list(two))[0][1] === "Waiting · 1 of 1");
      await edit(two, "Old", "Theirs");
      const again = () => one.run((app) => app.act(async () => void app.doc.dispatchEvent(new app.win.Event("visibilitychange"))));
      await again();
      await waitFor("told", async () => (await said(one)).includes("Being edited in another window. Your text is kept here."));
      assert.deepEqual(await one.run((app) => [app.page.editor().value, app.button("Save").disabled]), ["Mine", true]);
      if (end === "cancels") {
        await click(two, null, "Cancel");
        await again();
        await waitFor("Save is on", () => one.run(async (app) => (await app.settle(), !app.button("Save").disabled)));
        await click(one, null, "Save");
        await shows(two, [["Mine", "Waiting · 1 of 1"]]);
      } else if (end === "saves") {
        await click(two, null, "Save");
        // The first window's editor is still open, and holds the message again as soon as it can.
        await shows(two, [["Theirs", "Being edited in another window."]]);
        await again();
        await waitFor("told", async () => (await said(one)).includes("This message was changed in another window. Save again to use your text."));
        assert.equal(await one.run((app) => app.page.editor().value), "Mine");
        await click(one, null, "Save");
        await shows(two, [["Mine", "Waiting · 1 of 1"]]);
      } else {
        await click(two, null, "Cancel");
        p.holdRanOut(id);
        p.finish(id);
        await waitFor("in the text box", async () => (await box(one)) === "Mine");
        assert.equal(await note(one), "This message was already sent with its old text. Your new text is in the text box.");
        assert.deepEqual(turns(p, id), ["Fix it", "Old"]);
      }
    }));

test("both press \"Stop and send now\" on the same message: one turn, and the other is told", timeout, () =>
  run(async (p, id) => {
    await enter(one, "Now");
    for (const b of [one, two]) await shows(b, [["Now", "Waiting · 1 of 1"]]);
    // The second one's request is on its way while the first one's message is sent.
    let go;
    Object.assign(p.network, { on: /\/send$/, hold: new Promise((r) => (go = r)) });
    await click(two, "Now", "Stop and send now");
    await waitFor("on its way", () => !p.network.hold);
    await click(one, "Now", "Stop and send now");
    await waitFor("a turn", () => turns(p, id).length === 2);
    go();
    await waitFor("told", async () => (await note(two)) === "This message was already sent.");
    for (const b of [one, two]) await waitFor("sent", async () => (await chat(b)).filter((m) => m === "user: Now").length === 1);
    for (const b of [one, two]) await shows(b, []);
    assert.deepEqual(turns(p, id), ["Fix it", "Now"]);
  }));

test("the first window closes, and its message still goes out, once", timeout, () =>
  run(async (p, id) => {
    await enter(one, "Later");
    await shows(one, [["Later", "Waiting · 1 of 1"]]);
    await one.run((app) => app.close());
    p.finish(id);
    await waitFor("sent", async () => (await chat(two)).includes("user: Later"));
    await one.open(p.endpoint);
    await one.run((app) => app.openChat(app.titles()[0]).then(() => {}));
    await waitFor("in both", async () => (await chat(one)).filter((m) => m === "user: Later").length === 1);
    assert.deepEqual([turns(p, id), post(p, /\/messages$/).length], [["Fix it", "Later"], 1]);
  }));

test("two \"Stop and send now\" go out in the order in which they were pressed; a Stop after that holds both", timeout, () =>
  run(async (p, id) => {
    p.stops.slow = true;
    await enter(one, "First", true);
    await shows(two, [["First", "Goes next"]]);
    await enter(two, "Second", true);
    const both = [["First", "Goes next"], ["Second", "Goes out after that"]];
    for (const b of [one, two]) await shows(b, both);
    p.stopped(id);
    for (const b of [one, two]) await waitFor("the first", async () => (await chat(b)).includes("user: First"));
    for (const b of [one, two]) await shows(b, [["Second", "Goes next"]]);
    assert.equal(p.tasks.get(id).status, "running", "the second doesn't stop the first one's turn");
    p.finish(id);
    for (const b of [one, two]) await waitFor("the second", async () => (await chat(b)).includes("user: Second"));
    assert.deepEqual([turns(p, id), post(p, /\/cancel$/).length], [["Fix it", "First", "Second"], 0]);

    await enter(one, "Third", true);
    await shows(two, [["Third", "Goes next"]]);
    await enter(two, "Fourth", true);
    await shows(one, [["Third", "Goes next"], ["Fourth", "Goes out after that"]]);
    await one.run((app) => app.page.press("Escape"));
    for (const b of [one, two]) await shows(b, [["Third", STOPPED], ["Fourth", STOPPED]]);
    p.stopped(id);
    await click(two, "Fourth", "Send");
    await waitFor("only that one", async () => (await chat(one)).includes("user: Fourth"));
    assert.deepEqual(turns(p, id), ["Fix it", "First", "Second", "Fourth"]);
  }));
