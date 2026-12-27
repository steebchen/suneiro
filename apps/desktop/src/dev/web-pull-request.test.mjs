import assert from "node:assert/strict";
import test from "node:test";
import { pullRequestPage } from "./pullRequestPage.mjs";
import { webApp } from "./webApp.mjs";

// Web: one button turns a cloud task's changes into a pull request: a form, then commit, push and `pr`, each one bound to the step before.
const app = await webApp();
const { s, actions, act, until, text, $, click, doc, settle } = app;
const p = pullRequestPage(app);
test.after(() => app.stop());

const GITHUB = "https://github.com/octo/hello";
const T17 = "The changes could not be saved. Nothing was sent to GitHub.";
const T18 = "The changes are saved in the task, but GitHub didn't confirm the branch. There is no pull request yet.";
const T19 = "The branch is on GitHub, but the pull request was not confirmed. Look on GitHub first. If it isn't there, try again.";
const ROW = "Pull request #7 opened · Open on GitHub";
/** Neither the request nor the screen has the old names. */
const clean = () => {
  assert.doesNotMatch(JSON.stringify(p.bodies()), /phantom|ploy|"branch"/i, "nothing that goes to GitHub has the old name, or chooses a branch");
  assert.doesNotMatch(text($("[data-pr]") ?? doc.body), /phantom|ploy|sandbox|consent/i);
};

test("the full way: one form, three commands in order, one pull request, and its link stays in the chat", { timeout: 60_000 }, async () => {
  await p.start();
  await p.open();
  assert.equal(p.field("Title").value, "Greet politely", "the chat's title");
  assert.equal(p.field("Description (optional)").value, "");
  assert.equal(p.field("Into branch").value, "main");
  const shown = text(p.section());
  assert.match(shown, /2 files/);
  assert.match(shown, /\+5/);
  assert.match(shown, /src\/hello\.ts/);
  assert.match(shown, /Look at the changes below first\. Once they are on GitHub, this repository's own checks may run this code with the repository's secrets, even before anybody merges it\./);
  assert.match(shown, /This repository is public\. Everybody can see the title, the description and the changes\./);
  assert.ok(!p.section().querySelector("input[type=checkbox]"), "no box to tick");
  assert.deepEqual(p.asked(), [], "nothing before the click");
  await click(p.button("Use the agent's last answer"));
  assert.equal(p.field("Description (optional)").value, "Done: Greet politely");
  await p.fill({ title: "Greet people politely", body: "Trims the name." });
  await p.send();
  await p.ended();
  const [commit, push, pr] = p.bodies();
  assert.deepEqual(p.asked(), ["commit", "push", "pr"]);
  assert.equal(commit.message, "Greet people politely");
  assert.equal(push.expectedRevision, "d".repeat(40), "the revision of the commit");
  assert.notEqual(push.expectedContentHash, commit.expectedContentHash);
  assert.deepEqual([pr.expectedRevision, pr.expectedContentHash], [push.expectedRevision, push.expectedContentHash]);
  assert.deepEqual([pr.title, pr.body, pr.base], ["Greet people politely", "Trims the name.", "main"]);
  clean();
  assert.deepEqual(p.phantom.publishing.pulls.map((x) => [x.head, x.base, x.title]), [[`suneiro/task-${p.taskId}`, "main", "Greet people politely"]]);
  assert.deepEqual(p.rows(), [ROW]);
  assert.ok(p.button("Open pull request #7") && !p.button("Create pull request"));
  await click([...$("[data-pr-row]").querySelectorAll("button,a")].at(-1));
  assert.equal(app.opened.at(-1), `${GITHUB}/pull/7`, "it opens outside the app");
  // Again after a reload, in another browser, and when the machine is gone.
  for (const empty of [false, true]) {
    await p.again({ empty });
    assert.deepEqual(p.rows(), [ROW]);
    assert.ok(p.button("Open pull request #7") && !p.button("Create pull request"));
  }
  p.phantom.endSandbox(p.taskId);
  await p.again({ empty: true });
  assert.deepEqual(p.rows(), [ROW]);
  assert.deepEqual(p.asked(), ["commit", "push", "pr"], "no reload sends anything");
  assert.equal(p.phantom.requests.filter((r) => /api\.github/.test(r.path)).length, 0);
});

test("the old three actions are gone, and committing alone stays", { timeout: 60_000 }, async () => {
  await p.start();
  const names = [...doc.querySelectorAll("#workspace-details button")].map(text);
  for (const gone of ["Push branch", "Create PR"]) assert.ok(!names.includes(gone), gone);
  for (const kept of ["Commit changes", "Discard file changes", "Take checkpoint", "Restore checkpoint"]) assert.ok(names.includes(kept), kept);
});

for (const [operation, sentence, before, after] of [
  // What `Try again` sends: only what isn't done.
  ["commit", T17, ["commit", "push", "pr"], ["push", "pr"]],
  ["push", T18, ["push", "pr"], ["push", "pr"]],
  ["pr", T19, ["pr"], ["pr"]],
])
  for (const fails of ["before", "after"])
    for (const reload of [false, true])
      test(`${operation} fails ${fails} it did its work${reload ? ", then a reload" : ""}: the right words, the right next step, one pull request`, { timeout: 60_000 }, async () => {
        const phantom = await p.start();
        phantom.publishing.next[operation] = { fails };
        await p.create({ title: "Greet", body: "Why" });
        // A commit that worked but said that it failed: nobody can know that it is done.
        assert.equal(p.note().startsWith(sentence), true, p.note());
        assert.deepEqual(p.asked(), ["commit", "push", "pr"].slice(0, ["commit", "push", "pr"].indexOf(operation) + 1), "nothing after the failure, and nothing by itself");
        assert.equal(p.rows().length, 0);
        if (reload) {
          await p.again();
          assert.equal(p.note().startsWith(sentence), true, p.note());
        }
        const sent = p.asked().length;
        await p.retry();
        const again = p.asked().slice(sent);
        if (operation === "commit" && fails === "after") assert.deepEqual(again, ["push", "pr"], "the review says that nothing is uncommitted");
        else assert.deepEqual(again, before);
        assert.equal(p.pulls().length, 1);
        assert.deepEqual(p.rows(), [ROW]);
        clean();
      });

test("the pull request is open and only its clean-up isn't confirmed: that is opened, now and after a reload", { timeout: 60_000 }, async () => {
  const phantom = await p.start();
  phantom.publishing.next.pr = { cleanup: true };
  await p.create();
  assert.deepEqual(p.rows(), [ROW]);
  assert.ok(p.button("Open pull request #7"));
  await p.again({ empty: true });
  assert.deepEqual(p.rows(), [ROW]);
  assert.deepEqual(p.pulls(), ["Greet politely → main"]);
});

test("a double click and Enter twice are one run", { timeout: 60_000 }, async () => {
  await p.start();
  await p.open();
  const button = p.submit();
  await act(async () => {
    button.click();
    button.click();
    button.closest("form").requestSubmit?.();
  });
  await p.ended();
  assert.deepEqual(p.asked(), ["commit", "push", "pr"]);
});

test("no answer to a request: it is asked for under the same key, and never sent twice", { timeout: 60_000 }, async () => {
  for (const operation of ["commit", "push", "pr"]) {
    const phantom = await p.start();
    Object.assign(phantom.network, { on: /\/workspace$/, only: (body) => body.operation === operation, lose: "answer" });
    await p.create();
    assert.deepEqual(p.asked(), ["commit", "push", "pr"], operation);
    assert.equal(p.pulls().length, 1);
    const keys = phantom.requests.filter((r) => r.path.startsWith("/v1/operations/")).map((r) => r.path.split("/").at(-1));
    const sent = phantom.requests.find((r) => r.body?.operation === operation).headers["idempotency-key"];
    assert.ok(keys.length > 0 && keys.every((key) => key === sent), "asked under the key it was sent with");
  }
});

test("a slow command is watched until it has a result, and the page says that nothing is sent twice", { timeout: 60_000 }, async () => {
  const phantom = await p.start();
  phantom.publishing.next.push = { silent: true };
  await p.open();
  await p.send();
  await until("the second step", () => /Sending the branch to GitHub \(2 of 3\)…/.test(p.step()));
  assert.ok(p.submit().disabled, "the button is off");
  await p.pass(20_000);
  await until("it says that it waits", () => /Still waiting for an answer\. Nothing is sent twice\./.test(text(p.section())));
  assert.deepEqual(p.asked(), ["commit", "push"]);
  // The connection breaks and comes back meanwhile.
  phantom.network.reads = { on: /\/commands\// };
  await settle(50);
  phantom.network.reads = undefined;
  phantom.finishStep([...phantom.commands.values()].at(-1).id);
  await p.ended();
  assert.deepEqual(p.asked(), ["commit", "push", "pr"]);
  assert.deepEqual(p.rows(), [ROW]);
});

test("a command that was lost with its runner says so, and Try again starts at its step", { timeout: 60_000 }, async () => {
  const phantom = await p.start();
  phantom.publishing.next.push = { interrupted: true };
  await p.create();
  assert.ok(p.note().startsWith(T18), p.note());
  await p.retry();
  assert.deepEqual(p.asked(), ["commit", "push", "push", "pr"]);
});

test("closing the panel or opening another chat stops nothing; a reload ends after the running command", { timeout: 60_000 }, async () => {
  const phantom = await p.start();
  phantom.publishing.next.commit = { silent: true };
  await p.open();
  await p.send();
  await until("the first step", () => /Saving the changes \(1 of 3\)…/.test(p.step()));
  const first = s().selectedWorkspace;
  await p.closePanel();
  await app.newChat();
  phantom.finishStep([...phantom.commands.values()].at(-1).id);
  await until("the pull request", () => p.pulls().length === 1);
  await act(async () => actions.selectWorkspace(first));
  await until("its row", () => p.rows().length === 1);

  const other = await p.start();
  other.publishing.next.commit = { silent: true };
  await p.open();
  await p.send();
  await until("the first step", () => p.step());
  await p.again();
  await until("it still runs", () => /Saving the changes/.test(p.step() ?? ""));
  other.finishStep([...other.commands.values()].at(-1).id);
  await until("what is done", () => p.note());
  await settle(100);
  assert.ok(p.note().startsWith(T18), p.note());
  assert.deepEqual(p.asked(), ["commit"], "nothing goes on by itself");
});

test("the files changed after they were looked at: nothing is sent, and the new ones are shown", { timeout: 60_000 }, async () => {
  const phantom = await p.start();
  await p.open();
  phantom.change(p.taskId);
  await p.send();
  await p.ended();
  assert.equal(p.note(), "The files have changed since you looked. Nothing was sent. Look at them again.");
  assert.deepEqual(p.asked(), []);
  assert.match(text($("#workspace-details")), /\+another line/);
  await p.send();
  await p.ended();
  assert.equal(p.pulls().length, 1);
});

test("another version of a picture: the diff has the same words, and still nothing is sent", { timeout: 60_000 }, async () => {
  const phantom = await p.start();
  await p.open();
  phantom.change(p.taskId, { diff: p.task.tree.diff });
  await p.send();
  await p.ended();
  assert.equal(p.note(), "The files have changed since you looked. Nothing was sent. Look at them again.");
  assert.deepEqual(p.asked(), []);
});

test("another revision with the same words and another picture: nothing is sent, whoever committed it", { timeout: 60_000 }, async () => {
  for (const who of ["the agent", "another device"]) {
    const phantom = await p.start();
    await p.open();
    phantom.change(p.taskId, { diff: p.task.tree.diff });
    if (who === "another device") await p.elsewhere("commit", { message: "From the phone" });
    else Object.assign(p.task, { head: "a".repeat(40) });
    await p.send();
    await p.ended();
    assert.equal(p.note(), "The files have changed since you looked. Nothing was sent. Look at them again.", who);
    assert.deepEqual(p.asked(), [], who);
    // Looked at again: now they are the ones that were shown.
    await p.send();
    await p.ended();
    assert.equal(p.pulls().length, 1, who);
  }
});

test("another revision that is only the commit of what was shown goes on, without a second commit", { timeout: 60_000 }, async () => {
  await p.start();
  await p.open();
  await p.elsewhere("commit", { message: "From the phone" });
  await p.send();
  await p.ended();
  assert.deepEqual(p.asked(), ["push", "pr"]);
  assert.equal(p.pulls().length, 1);

  // This page's own one, after a step that failed.
  const phantom = await p.start();
  phantom.publishing.next.push = { fails: "before" };
  await p.create();
  assert.ok(p.note().startsWith(T18), p.note());
  await p.retry();
  assert.deepEqual(p.asked(), ["commit", "push", "push", "pr"]);
});

test("each step and each message comes into view, below a long form too", { timeout: 60_000 }, async () => {
  const phantom = await p.start();
  phantom.publishing.next.push = { fails: "before" };
  const proto = window.HTMLElement.prototype;
  const before = proto.scrollIntoView;
  const seen = [];
  // As in newer browsers it answers with a promise, which is no way for React to end an effect.
  proto.scrollIntoView = function () {
    seen.push(text(this));
    return Promise.resolve();
  };
  try {
    await p.open();
    await p.send();
    await p.ended();
    assert.ok(p.note().startsWith(T18), p.note());
    for (const words of ["Saving the changes (1 of 3)…", "Sending the branch to GitHub (2 of 3)…"]) assert.ok(seen.includes(words), seen.join(" | "));
    assert.ok(seen.at(-1).includes(T18) && seen.at(-1).includes("Try again"), "with its buttons");
  } finally {
    if (before) proto.scrollIntoView = before;
    else delete proto.scrollIntoView;
  }
});

test("two tabs of one browser: while the other one makes it, this one sends nothing", { timeout: 60_000 }, async () => {
  await p.start();
  const before = Object.getOwnPropertyDescriptor(globalThis.navigator, "locks");
  let held = true;
  const names = [];
  Object.defineProperty(globalThis.navigator, "locks", { configurable: true, value: { request: async (name, { ifAvailable }, run) => (names.push([name, ifAvailable]), run(held ? null : {})) } });
  try {
    await p.open();
    await p.send();
    await settle(50);
    assert.deepEqual([p.asked(), p.step()], [[], null]);
    held = false;
    await p.send();
    await p.ended();
    assert.deepEqual(p.asked(), ["commit", "push", "pr"]);
    assert.ok(names.every(([name, ifAvailable]) => name === names[0][0] && ifAvailable === true));
  } finally {
    if (before) Object.defineProperty(globalThis.navigator, "locks", before);
    else delete globalThis.navigator.locks;
  }
});

test("a message from another device between two steps: the next one waits for the person", { timeout: 60_000 }, async () => {
  const phantom = await p.start({ repliesRun: true, launch: () => undefined });
  phantom.publishing.next.push = { silent: true };
  await p.open();
  await p.send();
  await until("the second step", () => /2 of 3/.test(p.step() ?? ""));
  // It starts before the app hears that the push has finished.
  const [push] = [...phantom.commands.values()].slice(-1);
  phantom.emit(p.taskId, "status", { status: "running" });
  phantom.finishStep(push.id);
  await p.ended();
  assert.ok(p.note().startsWith("The agent is working again. You can go on when it has finished."), p.note());
  assert.equal(p.pulls().length, 0);
  assert.equal(p.reason(), "The agent is still working.");
});

test("a message typed while it runs stays in the text box, and isn't sent by itself afterwards", { timeout: 60_000 }, async () => {
  const phantom = await p.start();
  phantom.publishing.next.push = { silent: true };
  await p.open();
  await p.send();
  await until("the second step", () => /2 of 3/.test(p.step() ?? ""));
  const composer = $("[data-composer]");
  await p.setValue(composer, "And add docs");
  await p.press("Enter", {}, composer);
  await p.press("Enter", { metaKey: true }, composer);
  await act(async () => void actions.send(app.sessionOf(s().selectedWorkspace), "Around the text box"));
  assert.equal(composer.value.includes("And add docs"), true);
  assert.match(text(doc.body), /The pull request is being created\. Your message stays here until then\./);
  const messages = () => phantom.requests.filter((r) => r.method === "POST" && r.path.endsWith("/messages")).length;
  assert.equal(messages(), 0);
  phantom.finishStep([...phantom.commands.values()].at(-1).id);
  await p.ended();
  await settle(50);
  assert.equal(messages(), 0);
  assert.equal(composer.value.includes("And add docs"), true);
  await p.press("Enter", {}, composer);
  await until("it is sent now", () => messages() === 1);
});

test("Update pull request after another turn: two commands and no second pull request", { timeout: 60_000 }, async () => {
  const phantom = await p.start();
  await p.create();
  assert.ok(!p.button("Update pull request"), "nothing new yet");
  phantom.change(p.taskId);
  await app.send("Add docs");
  await until("the button", () => p.button("Update pull request"));
  assert.ok(p.button("Open pull request #7"), "the link stays");
  await until("the new changes", () => /another line/.test(text($("#workspace-details"))));
  await p.open();
  assert.ok(!p.field("Into branch") && !p.field("Description"), "neither target nor description");
  await p.fill({ title: "Docs" });
  phantom.publishing.next.push = { fails: "before" };
  await p.send();
  await p.ended();
  assert.ok(p.note().startsWith("The changes are saved in the task, but GitHub didn't confirm the branch."), p.note());
  assert.doesNotMatch(p.note(), /There is no pull request yet/, "there is one");
  await p.retry();
  assert.deepEqual(p.asked(), ["commit", "push", "pr", "commit", "push", "push"]);
  assert.equal(p.pulls().length, 1);
  assert.deepEqual(p.rows(), [ROW], "one row per pull request");
  assert.ok(!p.button("Update pull request"));
  clean();
});

test("the words of a cause: no access any more, and the agent at work", { timeout: 60_000 }, async () => {
  const gone = "Suneiro Cloud can't write to this repository any more. Connect it again, then try again or start a new task.";
  for (const [refuse, words] of [
    [{ status: 403, code: "repository_publish_forbidden" }, gone],
    [{ status: 409, code: "repository_broker_unavailable" }, gone],
    [{ status: 409, code: "workspace_busy" }, "The agent is working again. You can go on when it has finished."],
  ]) {
    const phantom = await p.start();
    Object.assign(phantom.network, { on: /\/workspace$/, only: (body) => body.operation === "push", refuse });
    await p.create();
    assert.ok(p.note().startsWith(words), `${refuse.code}: ${p.note()}`);
    assert.doesNotMatch(p.note(), /HTTP|_|internal/, "no code in the sentence");
  }
  const phantom = await p.start();
  phantom.publishing.next.push = { fails: "before", code: "access_ended" };
  await p.create();
  assert.ok(p.note().startsWith(gone), p.note());
  assert.ok(p.noteButton("Connect on GitHub"));
});
