import assert from "node:assert/strict";
import test from "node:test";
import { pullRequestPage } from "./pullRequestPage.mjs";
import { webApp } from "./webApp.mjs";

// The Mac app's build of the same button. The core's half, with the ledger that outlives a restart, is in crates/core/src/cloud/publish_tests.rs.
const app = await webApp({ mac: true });
const { until, click, text, doc, $ } = app;
const p = pullRequestPage(app);
// The page forgets its chats a frame later: until then a step that never ends keeps this file alive.
test.after(async () => {
  await app.close();
  await app.settle(50);
  await app.stop();
});

const ROW = "Pull request #7 opened · Open on GitHub";

test("Mac: one form, three commands in order, one pull request, its row, and again after a restart", { timeout: 60_000 }, async () => {
  await p.start();
  assert.ok(![...doc.querySelectorAll("button")].some((b) => /^(Push branch|Create PR)$/.test(text(b))));
  await p.create({ title: "Greet", body: "Why", base: "develop" });
  assert.deepEqual(p.asked(), ["commit", "push", "pr"]);
  assert.deepEqual(p.pulls(), ["Greet → develop"]);
  assert.doesNotMatch(JSON.stringify(p.bodies()), /phantom|"branch"/i);
  assert.deepEqual(p.rows(), [ROW]);
  await click([...doc.querySelectorAll("[data-pr-row] button, [data-pr-row] a")].at(-1));
  assert.equal(app.opened.at(-1), "https://github.com/octo/hello/pull/7");
  await p.again();
  assert.deepEqual(p.rows(), [ROW]);
  assert.ok(p.button("Open pull request #7"));
});

test("Mac: the answer is lost, then a restart: the field shows the first target and is locked, and one exists", { timeout: 60_000 }, async () => {
  const phantom = await p.start();
  phantom.publishing.next.pr = { fails: "after" };
  await p.create({ title: "Greet", base: "develop" });
  await p.again();
  await until("what is known", () => p.note());
  assert.match(p.note(), /^The branch is on GitHub, but the pull request was not confirmed\./);
  await click(p.noteButton("Try again"));
  await until("the target", () => p.field("Into branch")?.value);
  assert.equal(p.field("Into branch").value, "develop");
  assert.ok(p.field("Into branch").readOnly || p.field("Into branch").disabled);
  await p.send();
  await p.ended();
  assert.deepEqual(p.pulls(), ["Greet → develop"]);
  assert.deepEqual(p.bodies().filter((b) => b.operation === "pr").map((b) => b.base), ["develop", "develop"]);
});

test("Mac: a pull request that the cloud never finishes: the chat can be written in, also after a restart, and the late one is shown", { timeout: 60_000 }, async () => {
  const phantom = await p.start();
  phantom.publishing.next.pr = { silent: true };
  await p.open();
  await p.fill({ title: "Greet", base: "develop" });
  await p.send();
  await until("the last step", () => /3 of 3/.test(p.step() ?? ""));
  assert.match(text(doc.body), /Your message stays here until then\./);
  await p.pass(5.5 * 60_000);
  const said = () => /Suneiro Cloud hasn't finished this step after 5 minutes\./.test(text(p.section())) && !/Your message stays here until then\./.test(text(doc.body));
  await until("it says so", said);
  await p.again();
  await until("at once after a restart", said);
  const composer = $("[data-composer]");
  await p.setValue(composer, "And add docs");
  await p.press("Enter", {}, composer);
  const messages = () => phantom.requests.filter((r) => r.method === "POST" && r.path.endsWith("/messages")).length;
  await until("the message goes to the cloud", () => messages() === 1);
  await until("which doesn't take it yet: it is back in the text box", () => composer.value === "And add docs");
  phantom.finishStep([...phantom.commands.values()].at(-1).id);
  await until("its row", () => p.rows().length === 1);
  assert.deepEqual(p.pulls(), ["Greet → develop"]);
  assert.deepEqual(p.asked(), ["commit", "push", "pr"]);
});

test("Mac: not offered, no button and no request", { timeout: 60_000 }, async () => {
  const phantom = await p.start({ publish: false });
  assert.equal(p.section(), null);
  assert.deepEqual(p.asked(), []);
  assert.equal(phantom.publishing.pulls.length, 0);
});
