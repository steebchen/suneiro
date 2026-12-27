import assert from "node:assert/strict";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// Web: the product is Suneiro Cloud. No screen names the service behind it, and a task has no branch that nobody made.
const app = await webApp();
const { s, act, api, actions, fake, until, settle, text, $, button, click, doc, win } = app;
test.after(() => app.stop());
// Without a size the virtual transcript has no rows.
for (const [name, large, small] of [["offsetHeight", 5000, 40], ["offsetWidth", 800, 800]])
  Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, get() { return /overflow/.test(this.className) ? large : small; } });

let runs = 700;
const run = async (options, body) => {
  app.clearStorage();
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), ...options });
  p.start = async (prompt, { repositoryId = fake.FAKE_REPO.id } = {}) => {
    const response = await p.fetch(`${p.endpoint}/v1/tasks`, { method: "POST", headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify({ source: { repositoryId, revision: fake.REVISION }, agent: { family: "claude" }, prompt }) });
    return (await response.json()).task.id;
  };
  try {
    await body(p);
  } finally {
    await app.close();
  }
};
const header = () => text($("main header"));
/** Everything on the page that a person reads, hovers or hears. */
const said = () => [doc.body.textContent, ...[...doc.querySelectorAll("*")].flatMap((el) => ["title", "aria-label", "alt", "placeholder"].map((name) => el.getAttribute(name) ?? ""))].filter(Boolean).join("\n");
/** The settings show the address, which is the fake's own here and `api.cloud.suneiro.com` in the app. */
const unnamed = (where) => assert.doesNotMatch(said().replaceAll("https://phantom.test", "https://cloud.test"), /phantom|\bploy\b|\bboat\b/i, where);
const json = (status, code, message) => new Response(JSON.stringify({ error: { code, message } }), { status, headers: { "Content-Type": "application/json" } });
/** `p.fetch`, but the requests that `which` picks are answered by it. */
const answering = (p, which) => async (url, init) => which(new URL(url).pathname, init) ?? p.fetch(url, init);

test("a task after a reload is on the repository's own branch, or names none until that is known", () =>
  run({}, async (p) => {
    p.github.defaultBranch = "trunk";
    p.github.down = ["octo/down"];
    p.repositories.push({ ...fake.FAKE_REPO, id: "github_43", label: "octo/down", url: "https://github.com/octo/down" });
    const id = await p.start("Greet by name");
    const down = await p.start("Unreachable", { repositoryId: "github_43" });
    await app.open(p.endpoint, p.fetch);
    const branch = (of) => s().workspaces.find((w) => w.id === of).branch;
    assert.deepEqual([branch(id), branch(down)], ["", ""]);
    unnamed("the list before anything is known");
    await app.openChat("Greet by name");
    await until("known", () => branch(id) === "trunk");
    assert.match(header(), /\btrunk\b/);
    assert.doesNotMatch(header(), /→/, "it goes where it came from");
    unnamed("the open chat");
    await app.openChat("Unreachable");
    await settle(20);
    assert.equal(branch(down), "");
    assert.equal($("main header .lucide-git-branch"), null, "no sign for a branch that nobody knows");
    unnamed("a chat whose branch is not known");
    await act(async () => actions.openHome?.());
    unnamed("all tasks");
  }));

test("a task on the branch that the cloud names, if that is one", () =>
  run({}, async (p) => {
    p.github.defaultBranch = "trunk";
    const [named, wrong] = [await p.start("Named"), await p.start("Wrong")];
    p.tasks.get(named).source.branch = "feature/login";
    p.tasks.get(wrong).source.branch = "--force";
    await app.open(p.endpoint, p.fetch);
    const branch = (of) => s().workspaces.find((w) => w.id === of).branch;
    await app.openChat("Named");
    await until("the default", () => s().workspaces.find((w) => w.id === named).baseBranch === "trunk");
    assert.deepEqual([branch(named), branch(wrong)], ["feature/login", "trunk"]);
    assert.match(header(), /feature\/login → trunk/);
  }));

test("a draft that this browser kept from before loses the made-up branch, and no other one does", () =>
  run({}, async (p) => {
    for (const [stored, shown] of [["phantom/1a2b3c4d", "main"], ["phantom/opera", "phantom/opera"], ["feature", "feature"]]) {
      app.clearStorage();
      await app.open(p.endpoint, p.fetch);
      const id = await app.newChat();
      await api.cloudKeepDrafts(true);
      const key = "suneiro.web.drafts";
      const kept = JSON.parse(win.sessionStorage.getItem(key));
      assert.equal(kept.drafts[0].workspace.branch, "main");
      kept.drafts[0].workspace.branch = stored;
      win.sessionStorage.setItem(key, JSON.stringify(kept));
      await app.open(p.endpoint, p.fetch);
      assert.equal(s().workspaces.find((w) => w.id === id)?.branch, shown);
      await act(async () => actions.selectWorkspace(id));
      assert.ok(header().includes(shown), header());
    }
  }));

test("a refusal says Suneiro Cloud, wherever it is shown", () =>
  run({}, async (p) => {
    await p.start("Greet by name");
    let refuse = null;
    const t = await app.open(p.endpoint, answering(p, (path, init) => (refuse && refuse.path.test(path) && (init?.method ?? "GET") === refuse.method ? json(refuse.status, refuse.code, "Not possible here") : undefined)));
    await app.openChat("Greet by name");
    refuse = { path: /\/workspace$/, method: "POST", status: 403, code: "forbidden" };
    const workspaceId = s().selectedWorkspace;
    await assert.rejects(t.invoke("cloud_workspace_state", { workspaceId }), (e) => e.message === "Not possible here (Suneiro Cloud forbidden, HTTP 403)" && e.code === "forbidden" && e.status === 403);
    await click($('[aria-label="Show changes and terminal"]'));
    await until("told in the panel", () => /saved diff/.test(said()));
    assert.match(said(), /The current files can't be shown right now, so you can't discard or commit changes here\./);
    assert.doesNotMatch(said(), /Not possible here|HTTP/, "the panel has its own words");
    unnamed("the changes");
    for (const code of ["cloud_invite_required", "plan_required", "plan_limit_reached", "concurrency_limit", "project_budget_exhausted", "native_sign_in_required", "conflict"]) {
      refuse = { path: /\/title$|\/tasks\/[^/]+$/, method: "PATCH", status: 403, code };
      await act(() => actions.renameWorkspace(workspaceId, `Named after ${code}`));
      await settle(5);
      unnamed(code);
      app.useStore.setState({ toast: null });
    }
    // The connection is lost: the line about it has the error for the mouse.
    refuse = { path: /\/events|\/tasks\/[^/]+$/, method: "GET", status: 500, code: "internal_error" };
    await act(() => actions.reconnectCloud(app.sessionOf(workspaceId)).catch(() => {}));
    await until("lost", () => /connection to Suneiro Cloud is lost/.test(said()));
    unnamed("a lost connection");
  }));

test("a key that isn't taken: the sentence has no other name either", () =>
  run({ session: null }, async (p) => {
    const t = await app.open(p.endpoint, p.fetch, () => s().ready);
    unnamed("the sign-in");
    await assert.rejects(t.invoke("cloud_connect_key", { apiKey: "wrong" }), { message: "Suneiro Cloud rejected this key (HTTP 401)", code: "key_rejected" });
    // One that the cloud would take, but that can't be sent on.
    for (const key of ["", "two\nlines"]) assert.throws(() => t.options.auth.connectKey(key, "key"), { message: "A tenant-scoped Suneiro Cloud key is required" });
  }));

test("a push comes back under either name of the task's own branch, and goes nowhere else", () =>
  run({}, async (p) => {
    p.repositories[0] = { ...fake.FAKE_REPO, permissions: ["read", "publish"] };
    const id = await p.start("Greet by name");
    let named = null;
    const t = await app.open(p.endpoint, async (url, init) => {
      const response = await p.fetch(url, init);
      if (!named || !/\/commands\//.test(url)) return response;
      const value = await response.json();
      if (value.command?.result?.result?.operation === "push") value.command.result.result.branch = named;
      return new Response(JSON.stringify(value), { status: response.status, headers: { "Content-Type": "application/json" } });
    });
    await app.openChat("Greet by name");
    const state = await t.invoke("cloud_workspace_state", { workspaceId: id });
    const bound = { expectedRevision: state.revision, expectedContentHash: state.contentHash, confirm: true };
    const push = (more = {}) => t.invoke("cloud_workspace_operation", { workspaceId: id, request: { operation: "push", ...bound, ...more } });
    for (named of [`phantom/task-${id}`, `suneiro/task-${id}`]) assert.equal((await push()).branch, named);
    for (named of ["main", `suneiro/task-${crypto.randomUUID()}`, `phantom/task-${crypto.randomUUID()}`, 7]) await assert.rejects(push(), /not bound/, String(named));
    named = null;
    const before = p.requests.length;
    for (const base of [`phantom/task-${id}`, `suneiro/task-${id}`]) await assert.rejects(push({ operation: "pr", title: "Change", base }), /differ from the task branch/);
    await assert.rejects(push({ branch: "main" }), (e) => /own branch/.test(e.message) && !/phantom/i.test(e.message));
    assert.equal(p.requests.slice(before).filter((r) => r.path.endsWith("/workspace")).length, 0);
  }));

// Phantom's `main` takes only the first name and steebchen/phantom#138 only the second one. Both fill in their own.
for (const publishes of ["phantom", "suneiro"])
  test(`the pull request from the Changes panel, where the cloud takes only ${publishes}/task-<id>`, () =>
    run({ publish: true, publishes }, async (p) => {
      p.repositories[0] = { ...fake.FAKE_REPO, permissions: ["read", "publish"] };
      const id = await p.start("Greet by name");
      const t = await app.open(p.endpoint, p.fetch);
      await app.openChat("Greet by name");
      await click($('[aria-label="Show changes and terminal"]'));
      await until("the changes", () => /src\/hello\.ts/.test(said()));
      await settle(20);
      const state = await t.invoke("cloud_workspace_state", { workspaceId: id });
      const request = { operation: "push", expectedRevision: state.revision, expectedContentHash: state.contentHash, confirm: true };
      const asked = () => p.requests.filter((r) => ["commit", "push", "pr"].includes(r.body?.operation));
      if (publishes === "phantom") {
        // Its branch would have the old name, so nothing is offered and nothing asked for.
        assert.equal(button("Create pull request"), undefined);
        await assert.rejects(api.cloudPublishStep(id, request, crypto.randomUUID()), /doesn't offer a pull request/);
        assert.deepEqual(asked(), []);
      } else {
        await until("the button", () => button("Create pull request") && !button("Create pull request").disabled);
        await click(button("Create pull request"));
        const form = await until("the form", () => $("[data-pr-form]")).then(() => $("[data-pr-form]"));
        await until("the target", () => !form.querySelector("button[type=submit]").disabled);
        await click(form.querySelector("button[type=submit]"));
        await until("the link", () => button("Open pull request #7"));
        assert.deepEqual(asked().map((r) => [r.body.operation, "branch" in r.body]), [["commit", false], ["push", false], ["pr", false]]);
        assert.deepEqual(p.publishing.pulls.map((pull) => pull.head), [`suneiro/task-${id}`]);
      }
      unnamed("the changes");
      // The fake is as strict as the cloud: the other name is refused there.
      const now = await t.invoke("cloud_workspace_state", { workspaceId: id });
      const other = publishes === "phantom" ? "suneiro" : "phantom";
      const wrong = { ...request, expectedRevision: now.revision, expectedContentHash: now.contentHash, branch: `${other}/task-${id}` };
      await assert.rejects(t.invoke("cloud_workspace_operation", { workspaceId: id, request: wrong }), { status: 403, code: "branch_scope_mismatch" });
      // And without a name it takes the command.
      const { branch: _branch, ...unnamedOne } = wrong;
      assert.equal((await t.invoke("cloud_workspace_operation", { workspaceId: id, request: unnamedOne })).branch, `${publishes}/task-${id}`);
    }));

test("the whole app, page by page", () =>
  run({ billing: true }, async (p) => {
    p.repositories.push(fake.PRIVATE_REPO);
    await p.start("Greet by name");
    await p.start("Second");
    await app.open(p.endpoint, p.fetch);
    unnamed("the start");
    await app.openChat("Greet by name");
    await click($('[aria-label="Show changes and terminal"]'));
    await until("the changes", () => /src\/hello\.ts/.test(said()));
    unnamed("a chat with its changes");
    await app.newChat();
    unnamed("a new task");
    p.capacity.refuse = { status: 429, code: "daily_limit", message: "raw", details: {} };
    await act(() => actions.send(app.sessionOf(s().selectedWorkspace), "Do it"));
    await until("refused", () => $("[data-send-problem]"));
    unnamed("a message that was refused");
    await act(async () => actions.openSettings(true));
    await settle(20);
    assert.match(said(), /Settings/);
    unnamed("the settings");
  }));

test("no sentence about saved changes, and no name of a downloaded patch, says who is behind it", async () => {
  const { SAVED, patchName } = await app.load("/src/lib/savedChanges.ts");
  const texts = [...Object.values(SAVED).map((x) => (typeof x === "function" ? x("3:35 PM") : x)), patchName("0a1b2c3d-0000-4000-8000-000000000001")];
  assert.ok(texts.length >= 13);
  for (const x of texts) assert.doesNotMatch(x, /phantom|ploy|\bboat\b|runner|sandbox|artifact/i, x);
  assert.equal(texts.at(-1), "suneiro-changes-0a1b2c3d.patch");
});
