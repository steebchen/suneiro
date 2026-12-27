import assert from "node:assert/strict";
import test from "node:test";
import { pullRequestPage } from "./pullRequestPage.mjs";
import { webApp } from "./webApp.mjs";

// Web: when the button is there, why it is off, how long it can be used, what may be written, and that a keyboard and a screen reader are enough.
const app = await webApp();
const { s, act, until, text, $, click, doc, settle, fake, actions } = app;
const p = pullRequestPage(app);
test.after(() => app.stop());

const MINUTE = 60_000;
const publishes = (phantom) => phantom.requests.filter((r) => r.method === "POST" && /\/workspace$|\/repositories\/connect$/.test(r.path) && r.body.operation !== "review");
const ends = async (ms) => {
  p.task.executionExpiresAt = Date.now() + ms;
  await p.again();
};

test("not offered: each condition alone missing, an old cloud and the old branch name give no button and no request", { timeout: 90_000 }, async () => {
  const scopes = ["tasks:read", "tasks:create", "tasks:write", "repositories:write", "artifacts:read", "workspace:write"];
  for (const [what, options, before] of [
    ["the feature", { features: { gitPublish: false } }],
    ["the account's right", { scopes }],
    ["an old cloud", { publish: false }],
    ["not available", {}, (cloud) => (cloud.publishing.available = false)],
    ["the old branch name", {}, (cloud) => (cloud.publishing.branch = (id) => `phantom/task-${id}`)],
    ["another task's branch", {}, (cloud) => (cloud.publishing.branch = () => `suneiro/task-${crypto.randomUUID()}`)],
    ["the default branch", {}, (cloud) => (cloud.publishing.branch = () => "main")],
    ["reading only, and no way to connect", { privateAvailable: false, repository: { ...fake.FAKE_REPO, permissions: ["read"] } }],
    ["publishing only, and no way to connect", { privateAvailable: false, repository: { ...fake.FAKE_REPO, permissions: ["publish"] } }],
  ]) {
    const phantom = await p.start({ ...options, before });
    assert.equal(text(p.section()), null, what);
    assert.doesNotMatch(text($("#workspace-details")), /pull request|Connect on GitHub|Push branch|Create PR/i, what);
    assert.deepEqual(publishes(phantom), [], what);
    assert.equal(phantom.requests.filter((r) => /\/commands\/|\/operations\//.test(r.path) && r.method === "GET").length > 8, false, what);
  }
});

test("a repository that isn't connected, or was connected later, gets the way to connect instead", { timeout: 60_000 }, async () => {
  const phantom = await p.start({ repository: { ...fake.FAKE_REPO, permissions: ["read"] } });
  assert.match(text(p.section()), /^To open a pull request, connect this repository on GitHub\. Then start a new task\./);
  assert.ok(p.button("Connect on GitHub") && !p.button("Create pull request"));
  await click(p.button("Connect on GitHub"));
  assert.deepEqual(phantom.requests.find((r) => r.path === "/v1/repositories/connect" && r.method === "POST").body.permissions, ["read", "publish"]);
  assert.ok(app.opened.at(-1).startsWith(`${fake.BROKER_ORIGIN}/`));
  assert.match(text(p.section()), /Continue in your browser\./);

  await p.start({ before: (cloud) => Object.assign(cloud.publishing, { available: false, reason: "connected_later" }) });
  assert.match(text(p.section()), /^This task started before the repository was connected\. Start a new task to open a pull request\./);
  await p.start({ before: (cloud) => Object.assign(cloud.publishing, { available: false, reason: "access_ended" }) });
  assert.match(text(p.section()), /^Suneiro Cloud can't write to this repository any more\. Connect it again, then try again or start a new task\./);
  // The connection ran out by its date.
  await p.start({ repository: { ...p.connected, connectedUntil: Date.now() - 1 } });
  assert.match(text(p.section()), /^To open a pull request, connect this repository on GitHub\./);
});

test("why it is off: the agent works or asks, no changes, too large, workflow files", { timeout: 60_000 }, async () => {
  let phantom = await p.start({ repliesRun: true });
  await p.setValue($("[data-composer]"), "More");
  await p.press("Enter", {}, $("[data-composer]"));
  await until("the turn runs", () => p.reason());
  assert.equal(p.reason(), "The agent is still working.");
  assert.ok(p.button("Create pull request").disabled);
  phantom.ask(p.taskId, "question", crypto.randomUUID());
  await until("the question", () => /question first/.test(p.reason() ?? ""));
  assert.equal(p.reason(), "Answer the agent's question first.");

  const off = async (reason, { tree, result } = {}) => {
    phantom = await p.start();
    if (tree) phantom.change(p.taskId, tree);
    if (result) phantom.publishing.next.review = result;
    await p.again();
    await until(reason, () => p.reason());
    assert.equal(p.reason(), reason);
    assert.ok(p.button("Create pull request").disabled);
    assert.deepEqual(publishes(phantom), []);
  };
  await off("There are no changes yet.", { tree: { diff: "", files: [] } });
  await off("The changes are too large to show here. Ask the agent to remove files that don't belong in them.", { result: { fails: "before", code: "workspace_result_too_large" } });
  await off("Suneiro can't send changes to .github/workflows. Ask the agent to undo them.", { tree: { files: [{ path: ".github/workflows/ci.yml", status: "M", additions: 1, deletions: 0 }] } });
});

test("the time that is left: calm, then with emphasis, off below two minutes, and read out only twice", { timeout: 60_000 }, async () => {
  await p.start();
  assert.equal(p.time(), null, "a cloud that names no end");
  await ends(30 * MINUTE + 5_000);
  const clock = new Date(p.task.executionExpiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  assert.equal(p.time(), `This task runs until ${clock} (30 minutes left). Create the pull request before then.`);
  const line = () => $("[data-pr-time]");
  const said = () => text($("[data-pr-time-said]")) ?? "";
  assert.ok(!line().hasAttribute("data-soon") && !line().closest("[role=status],[aria-live=polite]"), "calm, and not read out");
  assert.equal(said(), "");
  await p.pass(19 * MINUTE);
  assert.match(p.time(), /\(11 minutes left\)/);
  assert.equal(said(), "");
  await p.pass(MINUTE);
  assert.match(p.time(), /\(10 minutes left\)/);
  assert.ok(line().hasAttribute("data-soon"));
  assert.match(said(), /10 minutes left/);
  await p.pass(3 * MINUTE);
  assert.match(p.time(), /\(7 minutes left\)/);
  assert.doesNotMatch(said(), /7 minutes/, "only at 10 and 2 minutes");
  await p.pass(5 * MINUTE);
  assert.match(said(), /2 minutes left/);
  assert.ok(!p.button("Create pull request").disabled);
  await p.pass(MINUTE);
  assert.equal(p.reason(), "Less than 2 minutes are left. That is too short to open a pull request.");
  assert.ok(p.button("Create pull request").disabled);
});

test("over before the click, and over between two steps", { timeout: 60_000 }, async () => {
  let phantom = await p.start();
  phantom.endSandbox(p.taskId, { keeps: true });
  await until("it is over", () => /This task has ended/.test(text(p.section())));
  assert.match(text(p.section()), /^This task has ended, so it can't open a pull request any more\./);
  assert.ok(p.button("Start a new task") && !p.button("Create pull request"));

  phantom = await p.start();
  phantom.publishing.next.push = { silent: true };
  await p.open();
  await p.fill({ base: "develop" });
  await p.send();
  await until("the second step", () => /2 of 3/.test(p.step() ?? ""));
  phantom.finishStep([...phantom.commands.values()].at(-1).id);
  phantom.endSandbox(p.taskId, { keeps: true });
  await p.ended();
  await until("the branch is there", () => /Its branch is on GitHub/.test(text(p.section())));
  assert.match(text(p.section()), /This task has ended\. Its branch is on GitHub, so you can open the pull request there\./);
  assert.doesNotMatch(text(p.section()), /can't open a pull request any more/);
  await click(p.button("Open it on GitHub"));
  assert.match(app.opened.at(-1), /^https:\/\/github\.com\/octo\/hello\/compare\/(main|develop)\.\.\.suneiro\/task-[0-9a-f-]{36}\?expand=1$/);
  assert.equal(phantom.publishing.pulls.length, 0);
});

test("what is written: one line of 200 characters without hidden ones, and a description that fits", { timeout: 60_000 }, async () => {
  await p.start({ message: "Greet\u202e everybody\u200b" });
  await p.open();
  assert.equal(p.field("Title").value, "Greet everybody");
  await p.fill({ title: `<img src=x onerror=alert(1)>\n\u2066tab\tand\u0007 more` });
  assert.doesNotMatch(p.field("Title").value, /[\n\t\u0007\u2066]/);
  await p.fill({ title: "👋".repeat(150), body: `${"b".repeat(65_535)}👋${"b".repeat(5_000)}` });
  await p.send();
  await p.ended();
  const pr = p.bodies().at(-1);
  assert.equal(pr.title, "👋".repeat(100), "200 characters, and no half of one");
  assert.equal(pr.body, "b".repeat(65_535));
  assert.ok(!doc.querySelector("img[src=x]"));

  await p.start();
  await p.create({ title: "<img src=x onerror=alert(1)>" });
  assert.equal(p.bodies().at(-1).title, "<img src=x onerror=alert(1)>", "the person's own words, as text");
  assert.ok(!doc.querySelector("img[src=x]"));
  await p.start();
  await p.open();
  await p.fill({ title: " \u200b " });
  assert.ok(p.submit().disabled, "a title is needed");
  await p.fill({ title: "Greet", base: `suneiro/task-${p.taskId}` });
  assert.ok(p.submit().disabled, "not into its own branch");
  await p.fill({ base: "--upload-pack=x" });
  assert.ok(p.submit().disabled);
});

test("only the address of a pull request becomes a link", { timeout: 60_000 }, async () => {
  const phantom = await p.start();
  for (const [i, url] of ["https://github.com.evil.test/octo/hello/pull/7", "http://github.com/octo/hello/pull/7", "https://user@github.com/octo/hello/pull/7", "https://github.com/octo/hello/pull/7?next=x", "https://github.com/octo/hello/pull/7#x", "https://github.com/octo/hello/issues/7", "https://github.com/octo/hello/pull/8", "https://github.com/octo/../pull/7", "javascript:alert(1)"].entries()) {
    phantom.emit(p.taskId, "workspace_queued", { commandId: `c${i}`, operation: "pr" });
    phantom.emit(p.taskId, "workspace_result", { commandId: `c${i}`, operation: "pr", result: { operation: "pr", url, number: 7 } });
  }
  await settle(50);
  assert.deepEqual(p.rows(), []);
  for (const id of ["d1", "d2"]) phantom.emit(p.taskId, "workspace_result", { commandId: id, operation: "pr", result: { operation: "pr", url: "https://github.com/octo/hello/pull/7", number: 7 } });
  await until("the row", () => p.rows().length);
  assert.deepEqual(p.rows(), ["Pull request #7 opened · Open on GitHub"], "once");
});

test("the keyboard alone: open, write, send, Esc, try again; and what a screen reader hears", { timeout: 60_000 }, async () => {
  const phantom = await p.start();
  await until("the button", () => p.button("Create pull request") && !p.button("Create pull request").disabled);
  p.button("Create pull request").focus();
  await click(doc.activeElement);
  await until("the title has the focus", () => doc.activeElement === p.field("Title"));
  for (const field of p.form().querySelectorAll("input,textarea")) assert.ok(field.closest("label") || field.getAttribute("aria-label"), "every field has a name");
  await p.fill({ title: "Kept", body: "Kept too" });
  await p.press("Escape");
  assert.equal(p.form(), null);
  assert.equal(doc.activeElement, p.button("Create pull request"), "back to the button");
  await click(doc.activeElement);
  await until("the title has the focus", () => doc.activeElement === p.field("Title"));
  assert.deepEqual([p.field("Title").value, p.field("Description").value], ["Kept", "Kept too"]);
  await p.press("Enter");
  await settle(20);
  assert.deepEqual(p.asked(), [], "Enter in the title doesn't send");
  phantom.publishing.next.commit = { silent: true };
  await p.press("Enter", { ctrlKey: true });
  await until("the first step", () => p.step());
  assert.ok($("[data-pr-step]").closest("[role=status]"), "steps are announced politely");
  phantom.finishStep([...phantom.commands.values()].at(-1).id, { fails: "before" });
  await until("the message", () => p.note());
  assert.equal($("[data-pr-section] [role=alert], [data-pr] [role=alert]") !== null, true);
  assert.equal(doc.querySelectorAll("[data-pr] [role=alert]").length, 1, "once");
  assert.ok($("[data-pr-note]").contains(doc.activeElement) || doc.activeElement === $("[data-pr-note]"), "the focus is on the message");
  const again = p.noteButton("Try again");
  again.focus();
  await click(again);
  await p.ended();
  assert.equal(p.pulls().length, 1);
  assert.doesNotMatch(app.stored(), /Kept/, "neither text is stored");
});

test("the texts last until the pull request is open or the account changes", { timeout: 60_000 }, async () => {
  await p.start();
  await p.open();
  await p.fill({ title: "Mine", body: "Mine too" });
  const first = s().selectedWorkspace;
  await app.newChat();
  await act(async () => actions.selectWorkspace(first));
  await p.panel();
  await until("the form is still there", () => p.form());
  assert.equal(p.field("Title").value, "Mine");
  await p.closePanel();
  await p.panel();
  assert.equal(p.field("Description").value, "Mine too");
  await p.again();
  assert.equal(p.form(), null, "a reload forgets them");
});

test("support details have the code and the time, the sentence doesn't", { timeout: 60_000 }, async () => {
  const phantom = await p.start();
  phantom.publishing.next.push = { fails: "before", code: "branch_refused" };
  await p.create();
  assert.doesNotMatch(p.note(), /branch_refused/);
  let copied = "";
  Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: { writeText: async (value) => void (copied = value) } });
  await click(p.noteButton("Copy support details"));
  assert.match(copied, /branch_refused/);
  assert.match(copied, /20\d\d-\d\d-\d\dT/);
});
