import assert from "node:assert/strict";
import test from "node:test";
import { pullRequestPage } from "./pullRequestPage.mjs";
import { webApp } from "./webApp.mjs";

// Web: a command that the cloud never finishes. After `UNFINISHED_MS` the chat's text box is open again; the command is still watched,
// its target stays, and nothing is sent a second time.
const app = await webApp();
const { act, until, text, $, click, doc, settle } = app;
const p = pullRequestPage(app);
// Also when a test failed in between: the page forgets its chats a frame later, and until then a step that never ends keeps this file alive.
test.after(async () => {
  await app.close();
  await settle(50);
  await app.stop();
});

const MINUTES = 60_000;
const UNFINISHED = /Suneiro Cloud hasn't finished this step after 5 minutes\. It may still do so, so nothing is sent a second time\. You can write in the chat again\./;
const WAITS = /Your message stays here until then\./;
const CAN_WRITE = /The pull request isn't finished after 5 minutes\. You can write again, but Suneiro Cloud may not take a message before this step has ended\./;
const T18 = "The changes are saved in the task, but GitHub didn't confirm the branch.";
const T27 = "The target can't be changed any more, because a pull request into develop may already be open.";
const composer = () => $("[data-composer]");
const messages = () => p.phantom.requests.filter((r) => r.method === "POST" && r.path.endsWith("/messages"));
const last = () => [...p.phantom.commands.values()].at(-1);
const write = async (words) => {
  await p.setValue(composer(), words);
  await p.press("Enter", {}, composer());
  await settle(50);
};
const begin = async (step, texts = {}) => {
  const phantom = await p.start();
  phantom.publishing.next[step] = { silent: true };
  await p.open();
  await p.fill(texts);
  await p.send();
  await until("the step", () => last()?.payload.operation === step && last().status === "dispatched" && p.step());
  return phantom;
};

test("a commit that never ends: the text box is open again, a message that isn't taken stays, and a late end goes on only by a click", { timeout: 60_000 }, async () => {
  const phantom = await begin("commit");
  await p.pass(4 * MINUTES);
  await settle(1_100);
  await write("And add docs");
  assert.equal(messages().length, 0, "not yet");
  assert.match(text(doc.body), WAITS);
  await p.pass(1.5 * MINUTES);
  await until("it says so", () => UNFINISHED.test(text(p.section())));
  assert.match(text(doc.body), CAN_WRITE);
  assert.doesNotMatch(text(doc.body), WAITS);
  assert.ok(p.submit().disabled, "nothing can be sent a second time");
  assert.match(composer().value, /And add docs/, "what was written is still there");

  // The cloud takes no message while the command is pending. It isn't lost, and its key stays.
  await p.press("Enter", {}, composer());
  await until("it was refused", () => messages().length === 1 && /This task is still working on something\./.test(text(doc.body)));
  assert.match(text($("main [data-outgoing]")), /And add docs/);

  phantom.finishStep(last().id);
  await until("what is done", () => p.note());
  await settle(100);
  assert.ok(p.note().startsWith(T18), p.note());
  assert.deepEqual(p.asked(), ["commit"], "the next step waits for the person");
  assert.doesNotMatch(text(doc.body), CAN_WRITE);

  await click([...doc.querySelectorAll("main [data-outgoing] button")].find((b) => text(b) === "Try again"));
  await until("the message is in the chat", () => messages().length === 2 && !$("main [data-outgoing]"));
  assert.equal(new Set(messages().map((r) => r.headers["idempotency-key"])).size, 1, "the same message");
  await until("its turn has ended", () => p.view().state === "idle" && p.view().turnEnds > 0);
  await settle(50);
  await p.retry();
  assert.equal(p.pulls().length, 1);
  assert.equal(p.asked().filter((step) => step === "commit").length, 1, "never committed twice");
});

test("a pull request that never ends: its target stays, a reload in between doesn't start the time again, and its late end is shown", { timeout: 60_000 }, async () => {
  const phantom = await begin("pr", { title: "Greet", base: "develop" });
  await p.pass(3 * MINUTES);
  await p.again({ empty: true });
  await until("it still runs", () => /Opening the pull request/.test(p.step() ?? ""));
  await settle(1_100);
  assert.match(text(doc.body), WAITS);
  assert.ok(!UNFINISHED.test(text(p.section())), "three minutes");
  await p.pass(2.5 * MINUTES);
  await until("since the command began, not since the reload", () => UNFINISHED.test(text(p.section())));
  assert.match(text(doc.body), CAN_WRITE);
  assert.ok(p.button("Create pull request").disabled);

  await p.again({ empty: true });
  await until("at once after another reload", () => UNFINISHED.test(text(p.section())));
  assert.ok(p.button("Create pull request").disabled);
  await write("And add docs");
  assert.equal(messages().length, 1);
  phantom.finishStep(last().id);
  await until("its row", () => p.rows().length === 1);
  assert.deepEqual(p.rows(), ["Pull request #7 opened · Open on GitHub"]);
  assert.deepEqual(p.pulls(), ["Greet → develop"]);
  assert.deepEqual(p.asked(), ["commit", "push", "pr"]);
  assert.doesNotMatch(text(doc.body), CAN_WRITE);
});

test("in the open form the target is locked meanwhile, and stays so when the end says nothing", { timeout: 60_000 }, async () => {
  const phantom = await begin("pr", { title: "Greet", base: "develop" });
  await p.pass(5.5 * MINUTES);
  await until("it says so", () => UNFINISHED.test(text(p.section())));
  const field = p.field("Into branch");
  assert.equal(field.value, "develop");
  assert.ok(field.readOnly);
  assert.ok(text(p.section()).includes(T27), text(p.section()));
  await p.press("Enter", { metaKey: true }, p.field("Title"));
  await settle(50);
  phantom.finishStep(last().id, { fails: "after" });
  await p.ended();
  assert.ok(p.note().startsWith("The branch is on GitHub, but the pull request was not confirmed."), p.note());
  assert.ok(p.field("Into branch").readOnly);
  assert.ok(text(p.section()).includes(T27));
  assert.deepEqual(p.asked(), ["commit", "push", "pr"]);
  await p.retry();
  assert.deepEqual(p.pulls(), ["Greet → develop"], "one, into the same target");
});

test("the branch of an update that never ends, and a chat that is left meanwhile", { timeout: 60_000 }, async () => {
  await p.start();
  await p.create();
  p.phantom.change(p.taskId);
  await app.send("Greet by name");
  await until("there is something to send", () => p.button("Update pull request"));
  p.phantom.publishing.next.push = { silent: true };
  await p.open();
  await p.send();
  await until("the branch", () => /2 of 2/.test(p.step() ?? ""));
  const first = app.s().selectedWorkspace;
  await app.newChat();
  await p.pass(5.5 * MINUTES);
  await settle(1_100);
  await act(async () => app.actions.selectWorkspace(first));
  await until("the chat says so", () => CAN_WRITE.test(text(doc.body)));
  await p.panel();
  await until("the panel says so", () => UNFINISHED.test(text(p.section())));
  p.phantom.finishStep(last().id);
  await until("it is up to date", () => !p.step() && !p.button("Update pull request"));
  assert.equal(p.pulls().length, 1);
  assert.equal(p.note(), null);
});
