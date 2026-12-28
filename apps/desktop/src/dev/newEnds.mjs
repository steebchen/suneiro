import assert from "node:assert/strict";
import test from "node:test";
import { pullRequestPage } from "./pullRequestPage.mjs";
import { queuePage } from "./queuePage.mjs";

/**
 * Three codes of the cloud, the same on the web and on the Mac (web-new-ends.test.mjs, desktop-new-ends.test.mjs): `files_after_pause`
 * is news about files in a turn that goes on, `files_not_compared` refuses a commit after a pause, and `start_failed` is a task that never
 * ran. `app` is a webApp.
 */
export const FILES = "After the pause some files of this task are missing or older. Check them before you go on.";
export const OFF = "Commit and push are off for now.";
export const REFUSED = "Commit and push are off: after the pause it isn't certain that every file came back. Download the changes, or let the task pause and send a message.";
export const UNSTARTED = "The cloud computer for this task did not start, so nothing was done and nothing was charged. Your message is still here.";
const WRONG = /without explaining it|not sent again|fail(ed|ure)|interrupted; |raw server words|reconnect/i;

export async function newEnds(app, { mac = false, ids }) {
  const { s, act, actions, fake, until, text, $, button, click, doc, settle } = app;
  const p = pullRequestPage(app);
  const { view, composer, type, press } = queuePage(app);
  const { workspaceActivity } = await app.load("/src/lib/store.ts");
  const noteOf = () => $("[data-files-after-pause]");
  const notes = () => [...doc.querySelectorAll("[data-files-after-pause]")].map(text);
  const alerts = () => [...doc.querySelectorAll("[role=alert]")].map(text);
  const dot = () => workspaceActivity(s(), s().selectedWorkspace);
  let runs = ids;
  const cloud = (options) => {
    app.clearStorage();
    return fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), launch: () => "waits", repliesWait: true, ...options });
  };
  const last = (c) => [...c.tasks.keys()].at(-1);
  const sync = (c) => act(() => actions.reconnectCloud(app.sessionOf(s().selectedWorkspace)).then(() => c));
  const emit = async (c, go) => {
    await act(async () => go(last(c)));
    await sync(c);
  };
  /** A task whose second message continues it: the first turn is done, and the next one starts. */
  const continued = async (options) => {
    const c = cloud(options);
    await app.open(c.endpoint, c.fetch);
    await app.newChat();
    const sessionId = app.sessionOf(s().selectedWorkspace);
    await act(() => actions.send(sessionId, "Fix it"));
    await emit(c, (id) => { c.emit(id, "status", { status: "running" }); c.say(id, "First answer"); c.finish(id); });
    await until("idle", () => view().state === "idle");
    await act(() => actions.send(sessionId, "Go on"));
    await emit(c, (id) => c.emit(id, "status", { status: "provisioning", step: "sandbox" }));
    await until("the second message", () => app.messages().includes("user: Go on"));
    return c;
  };
  const reload = async (c, title) => {
    await app.close();
    await app.open(c.endpoint, c.fetch);
    await app.openChat(title);
    await settle(20);
  };
  const order = () => view().transcript.items.map((it) => it.kind === "user" || it.kind === "assistant" ? it.text : it.kind);

  test("files_after_pause: a notice in its place, while the turn goes on and nothing has failed", { timeout: 60_000 }, async () => {
    const c = await continued();
    const states = new Set();
    const stop = app.useStore.subscribe(() => states.add(view()?.state));
    await emit(c, (id) => c.filesAfterPause(id, { message: "These files are missing after the pause and could not be brought back: src/lost.ts, .env.production.local, config/app.local, app/[id]/page.tsx and 3 more." }));
    await until("the notice", noteOf);
    const said = "These files are missing after the pause and could not be brought back: src/lost.ts, .env.production.local, config/app.local, app/[id]/page.tsx and 3 more.";
    assert.deepEqual(notes(), [said], "with the names of the files");
    assert.equal(noteOf().getAttribute("role"), "note");
    assert.deepEqual(alerts(), []);
    assert.equal(view().state, "connecting", "it still starts");
    assert.notEqual(dot(), "error");
    await emit(c, (id) => { c.emit(id, "status", { status: "running" }); c.say(id, "Second answer"); });
    await until("the answer", () => app.messages().includes("assistant: Second answer"));
    assert.equal(view().state, "running");
    await emit(c, (id) => c.finish(id, "And done"));
    await until("idle", () => view().state === "idle");
    stop();
    assert.ok(!states.has("error"), [...states].join());
    assert.doesNotMatch(text($("main")), WRONG);
    assert.doesNotMatch(text($("aside")), /failed/i);
    const now = order();
    assert.equal(now.indexOf("filesAfterPause"), now.indexOf("Go on") + 1, now.join(" | "));
    await reload(c, "Fix it");
    assert.deepEqual(notes(), [said], "once, after a reload");
    assert.deepEqual(order(), now, "and where it was");
    assert.notEqual(dot(), "error");
    assert.deepEqual(alerts(), []);
  });

  for (const [what, payload, said] of [
    ["no message", { message: undefined }, FILES],
    ["a message that is no text", { message: { html: "x" } }, FILES],
    ["an empty message", { message: " \n\u200b " }, FILES],
    ["no message, and commit is off", { message: "", compared: false }, `${FILES} ${OFF}`],
    ["a message, and commit is off", { message: "These files are missing: src/a.ts.", compared: false }, `These files are missing: src/a.ts. ${OFF}`],
    ["a message that says so itself", { message: "Suneiro Cloud could not compare the files with git after the pause, so commit and push are off for now, and a commit made by the agent could delete files that nobody deleted.", compared: false }, "Suneiro Cloud could not compare the files with git after the pause, so commit and push are off for now, and a commit made by the agent could delete files that nobody deleted."],
    ["a cloud that doesn't say whether it compared", { message: "These files are missing: src/a.ts.", compared: undefined }, "These files are missing: src/a.ts."],
    ["markup, a path of the machine and a key", { message: "Missing: <b>src/a.ts</b>, /home/agent/work/b.ts and sk-abcdefghijklmnop on 10.0.0.4:8080 **x**" }, "Missing: <b>src/a.ts</b>, [path] and [key] on [address] **x**"],
  ])
    test(`files_after_pause with ${what}`, { timeout: 60_000 }, async () => {
      const c = await continued();
      await emit(c, (id) => c.filesAfterPause(id, payload));
      await until("the notice", noteOf);
      assert.deepEqual(notes(), [said]);
      assert.equal(noteOf().querySelector("b"), null, "text only");
    });

  test("files_after_pause is never longer than a screen, and still says that commit is off", { timeout: 60_000 }, async () => {
    const c = await continued();
    await emit(c, (id) => c.filesAfterPause(id, { message: `Missing: ${"src/a-long-folder-name/file.ts, ".repeat(400)} so commit and push are off for now.`, compared: false }));
    await until("the notice", noteOf);
    assert.ok(notes()[0].length <= 2_100, String(notes()[0].length));
    assert.match(notes()[0], /^Missing: src\/a-long-folder-name\/file\.ts, .*… Commit and push are off for now\.$/);
  });

  test("files_not_compared: the way on is not to try again, and everything else stays", { timeout: 60_000 }, async () => {
    const c = await p.start({ ids: ++runs, before: (x) => { x.publishing.compared = false; } });
    await p.create({ title: "Greet" });
    assert.equal(p.note(), REFUSED);
    assert.deepEqual(p.asked(), ["commit"], "nothing is sent again");
    assert.equal(p.noteButton("Try again"), undefined);
    assert.ok(p.noteButton("Copy patch"), "the changes can be taken along");
    assert.equal(!!p.noteButton("Download patch"), !mac);
    assert.equal(p.submit().disabled, true);
    assert.equal(view().state, "idle");
    assert.notEqual(dot(), "error");
    assert.ok(button("Discard file change")?.disabled === false || button("Discard file")?.disabled === false || [...doc.querySelectorAll("button")].some((b) => /discard/i.test(text(b)) && !b.disabled), "other actions stay");
    await type("Go on");
    assert.equal(composer().disabled, false);
    // The task has paused, and a message continues it: the files are looked at again, and it can be sent.
    c.publishing.compared = true;
    await press("Enter");
    await until("the next turn is over", () => view().transcript.items.filter((it) => it.kind === "turnEnd").length === 2 && view().state === "idle");
    await until("the note is gone", () => !p.note());
    if (!p.form()) await p.open();
    await until("it can be sent", () => p.submit() && !p.submit().disabled);
    await p.send();
    await p.ended();
    assert.deepEqual(p.pulls(), ["Greet → main"]);
  });

  test("files_not_compared for a commit in the Changes panel", { timeout: 60_000 }, async () => {
    const c = await p.start({ ids: ++runs, before: (x) => { x.publishing.compared = false; } });
    await click(button("Commit changes"));
    const dialog = $("[role=dialog]");
    await p.setValue(dialog.querySelector("input:not([type=checkbox])"), "Greet");
    await click(dialog.querySelector("input[type=checkbox]"));
    await click(button("Commit changes", dialog));
    await until("told", () => alerts().length);
    assert.match(alerts()[0], new RegExp(`^${REFUSED}`));
    assert.doesNotMatch(alerts().join(), /didn't confirm/);
    assert.ok(button("Copy patch"));
    assert.equal(button("Commit changes").disabled, true);
    assert.ok([...doc.querySelectorAll("button")].some((b) => /discard/i.test(text(b)) && !b.disabled), "other actions stay");
    assert.ok(!c.publishing.pulls.length);
  });

  test("start_failed: nothing was done or charged, and a new task takes the message along", { timeout: 60_000 }, async () => {
    const c = cloud();
    await app.open(c.endpoint, c.fetch);
    await app.newChat();
    const sessionId = app.sessionOf(s().selectedWorkspace);
    await act(() => actions.send(sessionId, "Greet by name"));
    await emit(c, (id) => c.emit(id, "status", { status: "provisioning", step: "sandbox" }));
    await emit(c, (id) => c.startFails(id));
    const told = () => alerts().filter((t) => t.includes(UNSTARTED));
    await until("told", () => told().length);
    const look = () => {
      assert.equal(told().length, 1);
      assert.equal(alerts().length, 1, alerts().join(" | "));
      assert.match(told()[0], new RegExp(`Task ${last(c)} · start_failed`));
      assert.doesNotMatch(text($("main")), /without explaining it|not sent again|no further reason|no prompt was replayed|raw server words|Reconnect/i);
      assert.equal([...$("main").querySelectorAll(".selectable")].filter((el) => text(el) === "Greet by name").length, 1, "the message is still there");
      assert.equal($("[data-cloud-status]") ? text($("[data-cloud-status]")) : "", "");
      assert.match(composer().getAttribute("placeholder"), /^This task has ended\./);
    };
    look();
    await sync(c);
    look();
    await type("Another try");
    await press("Enter");
    assert.equal(c.requests.filter((r) => r.method === "POST" && r.path.endsWith("/messages")).length, 0, "the old task takes nothing more");
    await type("");
    await reload(c, "Greet by name");
    await until("told", () => told().length);
    look();
    const before = s().selectedWorkspace;
    await click(button("Start a new task with this message"));
    if (mac) {
      const form = () => $('form[aria-label="New task"]');
      await until("where it runs", form);
      await click(form().querySelector("[role=radio]"));
      await until("it can start", () => !button("Start in Cloud", form()).disabled);
      await click(button("Start in Cloud", form()));
    }
    await until("a new task", () => s().selectedWorkspace !== before && composer()?.value === "Greet by name");
    assert.equal(c.tasks.size, 1, "nothing is sent by itself");
  });

  test("an older cloud, which sends none of them: a pause without news shows none", { timeout: 60_000 }, async () => {
    const c = await continued({ legacy: true });
    await emit(c, (id) => { c.emit(id, "status", { status: "running" }); c.finish(id, "Second answer"); });
    await until("the answer", () => app.messages().includes("assistant: Second answer"));
    assert.deepEqual(notes(), []);
    assert.deepEqual(alerts(), []);
  });
}
