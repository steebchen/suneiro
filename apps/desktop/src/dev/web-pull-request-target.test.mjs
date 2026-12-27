import assert from "node:assert/strict";
import test from "node:test";
import { pullRequestPage } from "./pullRequestPage.mjs";
import { webApp } from "./webApp.mjs";

// Web: never two pull requests for one task. GitHub refuses a second one for the same branch and target and takes one for another
// target, so the target of the first request is the only one that is ever sent, whatever became of that request.
const app = await webApp();
const { until, click, settle, text } = app;
const p = pullRequestPage(app);
test.after(() => app.stop());

const T19 = "The branch is on GitHub, but the pull request was not confirmed.";
const T27 = "The target can't be changed any more, because a pull request into develop may already be open.";
const T28 = "Suneiro couldn't check whether a pull request was already sent. Nothing was sent now.";
const locked = async () => {
  await until("the target", () => p.field("Into branch")?.value);
  const field = p.field("Into branch");
  assert.equal(field.value, "develop");
  assert.ok(field.readOnly || field.disabled, "locked");
  assert.ok(text(p.section()).includes(T27), text(p.section()));
};
const requests = () => p.bodies().filter((b) => b.operation === "pr").map((b) => b.base);

for (const where of ["on the same page", "after a reload", "in a second browser"])
  for (const codes of [true, false])
    test(`the pull request opened, its answer is lost${codes ? "" : ", and the cloud names no causes"}: Try again ${where} has the same target, and one exists`, { timeout: 60_000 }, async () => {
      const phantom = await p.start();
      phantom.publishing.codes = codes;
      phantom.publishing.next.pr = { fails: "after", code: "publish_uncertain" };
      await p.create({ title: "Greet", body: "Why", base: "develop" });
      assert.ok(p.note().startsWith(T19), p.note());
      assert.deepEqual(p.pulls(), ["Greet → develop"]);
      if (where !== "on the same page") {
        await p.again({ empty: where === "in a second browser" });
        assert.ok(p.note().startsWith(T19), p.note());
        await click(p.noteButton("Try again"));
        await until("the form", () => p.form());
      }
      await until("the target", () => p.field("Into branch").value);
      const base = p.field("Into branch");
      const form = [base.value, base.readOnly, p.field("Title").value, p.field("Description").value, text(p.section()).includes(T27)];
      if (where === "on the same page") await p.retry();
      else {
        await p.send();
        await p.ended();
      }
      // First of all: without the rule about the target there are two.
      assert.deepEqual(p.pulls(), ["Greet → develop"], "one pull request");
      assert.deepEqual(form, ["develop", true, "Greet", "Why", true], "locked, and as the cloud was sent it");
      assert.deepEqual(requests(), ["develop", "develop"]);
      if (codes) assert.deepEqual(p.rows(), ["Pull request #7 opened · Open on GitHub"], "GitHub said that it exists");
      else assert.ok(p.note().startsWith(T19), p.note());
    });

test("the answer to the request itself is lost, then a reload: the history has the pull request, and nothing is sent again", { timeout: 60_000 }, async () => {
  const phantom = await p.start();
  Object.assign(phantom.network, { on: /\/workspace$/, only: (body) => body.operation === "pr", lose: "answer", noLookup: true });
  await p.open();
  await p.fill({ title: "Greet", body: "Why", base: "develop" });
  await p.send();
  await until("it was sent", () => p.pulls().length);
  assert.doesNotMatch(app.stored(), /Greet"|Why/, "no text of it is stored");
  await p.again();
  assert.deepEqual(p.rows(), ["Pull request #7 opened · Open on GitHub"]);
  assert.ok(p.button("Open pull request #7"));
  assert.deepEqual(requests(), ["develop"]);
});

test("the request itself is on its way, then a reload: its target is locked, and no other one goes out", { timeout: 60_000 }, async () => {
  const phantom = await p.start();
  Object.assign(phantom.network, { on: /\/workspace$/, only: (body) => body.operation === "pr", lose: "request" });
  await p.open();
  await p.fill({ title: "Greet", base: "develop" });
  await p.send();
  await until("it is on its way", () => phantom.network.arrive);
  await p.again();
  await until("why nothing can be sent", () => p.note()?.startsWith(T28));
  assert.ok(!p.submit() || p.submit().disabled);
  assert.ok(!p.button("Create pull request") || p.button("Create pull request").disabled);
  // Nobody can say: the cloud doesn't answer about it.
  phantom.network.noLookup = true;
  await click(p.noteButton("Check again"));
  await settle(50);
  assert.ok(p.note()?.startsWith(T28));
  phantom.network.noLookup = false;
  await phantom.network.arrive();
  await click(p.noteButton("Check again"));
  await until("its row", () => p.rows().length === 1);
  assert.deepEqual(p.pulls(), ["Greet → develop"]);
  assert.deepEqual(requests(), ["develop"]);
  assert.doesNotMatch(app.stored(), /develop/, "nothing is kept once the cloud has it");
});

test("a request that never arrived: once it can't any more, the target is free again", { timeout: 60_000 }, async () => {
  const phantom = await p.start();
  Object.assign(phantom.network, { on: /\/workspace$/, only: (body) => body.operation === "pr", lose: "request" });
  await p.open();
  await p.fill({ title: "Greet", base: "develop" });
  await p.send();
  await until("the last step", () => /3 of 3/.test(p.step() ?? "") || p.note());
  await p.pass(61_000);
  await p.pass(61_000);
  await p.ended();
  assert.ok(p.note().startsWith(T19), p.note());
  const field = p.field("Into branch");
  assert.ok(!field.readOnly && !field.disabled, "the cloud has no command, and gets none");
  await p.fill({ base: "main" });
  await p.retry();
  assert.deepEqual(p.pulls(), ["Greet → main"]);
});

test("the command still runs: it is watched, and nothing is sent", { timeout: 60_000 }, async () => {
  const phantom = await p.start();
  phantom.publishing.next.pr = { silent: true };
  await p.open();
  await p.fill({ base: "develop" });
  await p.send();
  await until("the last step", () => /Opening the pull request \(3 of 3\)…/.test(p.step() ?? ""));
  await p.again({ empty: true });
  await until("it still runs", () => /Opening the pull request/.test(p.step() ?? ""));
  assert.ok(!p.submit() || p.submit().disabled);
  phantom.finishStep([...phantom.commands.values()].at(-1).id);
  await until("its row", () => p.rows().length === 1);
  assert.deepEqual(requests(), ["develop"]);
});

test("the command was lost with its runner: the same target, also in a second browser", { timeout: 60_000 }, async () => {
  const phantom = await p.start();
  phantom.publishing.next.pr = { interrupted: true, fails: "after" };
  await p.create({ title: "Greet", base: "develop" });
  assert.ok(p.note().startsWith(T19), p.note());
  await p.again({ empty: true });
  await until("what is known", () => p.note());
  await click(p.noteButton("Try again"));
  await until("the form", () => p.form());
  await locked();
  await p.send();
  await p.ended();
  assert.deepEqual(p.pulls(), ["Greet → develop"]);
});

test("the earlier request can't be read, or has no target: nothing is sent and nothing is guessed", { timeout: 90_000 }, async () => {
  for (const broken of [{ status: 500 }, { status: 404 }, {}, "without base", "events"]) {
    const phantom = await p.start();
    phantom.publishing.next.pr = { fails: "after" };
    await p.create({ title: "Greet", base: "develop" });
    const command = [...phantom.commands.values()].at(-1);
    if (broken === "without base") command.payload = { operation: "pr" };
    await p.again({ empty: true });
    const breaks = () => (phantom.network.reads = broken === "without base" ? undefined : broken === "events" ? { on: /\/events\?after=\d+$/, status: 503 } : { on: new RegExp(`/commands/${command.id}`), ...broken });
    await until("what is known", () => p.note());
    breaks();
    await click(p.noteButton("Try again") ?? p.noteButton("Check again"));
    await until("why not", () => p.note()?.startsWith(T28));
    assert.ok(!p.submit() || p.submit().disabled, `${JSON.stringify(broken)}: it can't be sent`);
    assert.deepEqual(requests(), ["develop"]);
    phantom.network.reads = undefined;
    command.payload = { ...command.payload, base: "develop", title: "Greet" };
    await click(p.noteButton("Check again"));
    await until("the form", () => p.form() && p.field("Into branch")?.value);
    await locked();
    assert.deepEqual(p.pulls(), ["Greet → develop"]);
  }
});

test("another device sends another target between the form and the last step: it stops, and shows that one", { timeout: 60_000 }, async () => {
  const phantom = await p.start();
  phantom.publishing.next.push = { silent: true };
  await p.open();
  assert.equal(p.field("Into branch").value, "main");
  await p.send();
  await until("the second step", () => /2 of 3/.test(p.step() ?? ""));
  const mine = [...phantom.commands.values()].at(-1);
  phantom.finishStep(mine.id);
  // At once, before the app asks again.
  const other = await phantom.fetch(`${phantom.endpoint}/v1/tasks/${p.taskId}/workspace`, {
    method: "POST",
    headers: { Authorization: `Bearer ${app.fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() },
    body: JSON.stringify({ operation: "pr", title: "From the phone", base: "develop", expectedRevision: mine.payload.expectedRevision, expectedContentHash: mine.payload.expectedContentHash, confirm: true }),
  });
  assert.equal(other.status, 202);
  await p.ended();
  assert.deepEqual(p.pulls(), ["From the phone → develop"]);
  assert.deepEqual(p.rows(), ["Pull request #7 opened · Open on GitHub"], "its pull request is shown");

  // The same, and the other one failed without a word whether it opened.
  const next = await p.start();
  next.publishing.next.push = { silent: true };
  await p.open();
  await p.send();
  await until("the second step", () => /2 of 3/.test(p.step() ?? ""));
  const push = [...next.commands.values()].at(-1);
  next.finishStep(push.id);
  next.publishing.next.pr = { fails: "after" };
  await next.fetch(`${next.endpoint}/v1/tasks/${p.taskId}/workspace`, {
    method: "POST",
    headers: { Authorization: `Bearer ${app.fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() },
    body: JSON.stringify({ operation: "pr", title: "From the phone", base: "develop", expectedRevision: push.payload.expectedRevision, expectedContentHash: push.payload.expectedContentHash, confirm: true }),
  });
  await until("it stopped", () => !p.step());
  await locked();
  assert.equal(requests().length, 1, "only the other device's");
  await p.send();
  await p.ended();
  assert.equal(p.pulls().length, 1);
});

test("only the code for a missing branch unlocks the target, never the same words as text", { timeout: 60_000 }, async () => {
  let phantom = await p.start();
  await p.create({ title: "Greet", base: "mian" });
  assert.ok(p.note().includes("GitHub has no branch mian."), p.note());
  const field = p.field("Into branch");
  assert.ok(!field.readOnly && !field.disabled);
  await p.fill({ base: "main" });
  await p.retry();
  assert.deepEqual(p.pulls(), ["Greet → main"]);
  assert.deepEqual(p.asked(), ["commit", "push", "pr", "pr"]);

  phantom = await p.start();
  phantom.publishing.next.pr = { fails: "before", code: "workspace_failed", message: "base_not_found: GitHub has no branch `mian`" };
  await p.create({ title: "Greet", base: "develop" });
  assert.ok(p.note().startsWith(T19), p.note());
  await locked();
  // The way out is GitHub's own page.
  await click(p.noteButton("Open it on GitHub yourself"));
  assert.equal(app.opened.at(-1), `https://github.com/octo/hello/compare/develop...suneiro/task-${p.taskId}?expand=1`);
  await click(p.noteButton("Look on GitHub"));
  assert.equal(app.opened.at(-1), `https://github.com/octo/hello/pulls?q=${encodeURIComponent(`is:pr head:suneiro/task-${p.taskId}`).replaceAll("%20", "+")}`);
});
