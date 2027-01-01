import assert from "node:assert/strict";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// Web: one cloud task in several repositories, from the choice before its first message to its changes, and after a reload. The real screens,
// store and transport on the in-memory cloud.
const app = await webApp({ width: 1280, height: 800 });
const { s, act, api, actions, fake, load, settle, until, text, $, button, click, doc, win } = app;
test.after(() => app.stop());
const { additionalSources } = await load("/src/lib/taskRepositories.ts");
const { FAKE_REPO, PRIVATE_REPO, FAKE_BRANCHES } = fake;
const OTHER = { id: "github_90", url: "https://github.com/octo/other", label: "octo/other", visibility: "public" };

let runs = 1700;
const run = async (body, { on = true, ...options } = {}) => {
  app.clearStorage();
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), ...(on ? { features: { multiRepositoryTasks: true }, limits: { maxTaskRepositories: 3 } } : {}), ...options });
  p.repositories.push({ ...PRIVATE_REPO }, { ...OTHER });
  try {
    await app.open(p.endpoint, p.fetch);
    await body(p);
  } finally {
    await app.close();
  }
};
const composer = () => $("[data-composer]");
const send = async (words) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value").set.call(composer(), words);
    composer().dispatchEvent(new win.Event("input", { bubbles: true }));
  });
  await act(async () => void composer().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
};
const starts = (p) => p.requests.filter((r) => r.method === "POST" && r.path === "/v1/tasks");
const commands = (p) => p.requests.filter((r) => r.method === "POST" && r.path.endsWith("/workspace")).map((r) => r.body);
const shown = () => [...doc.querySelectorAll("[data-task-repositories] li")].map((li) => li.querySelectorAll("span")[1].textContent);
const adds = () => $('main button[aria-label="Add repository"]');
const draft = async (repo = FAKE_REPO.id) => {
  await act(async () => actions.createWorkspace(repo));
  await until("the draft", () => composer());
  await settle(5);
  return s().workspaces.find((w) => w.id === s().selectedWorkspace);
};
const chat = () => s().sessions[s().selectedWorkspace][0].id;
const add = async (id) => {
  await act(async () => actions.addTaskRepository(chat(), id));
  await settle();
};
const started = async (p, n = 1) => {
  await until("the task", () => starts(p).length === n && s().views[chat()]?.cloudTask);
  await until("the answer", () => app.messages().at(-1)?.startsWith("assistant: "));
};
const main = FAKE_BRANCHES[0].sha;

test("one repository: nothing new is sent, and a cloud without the feature offers nothing", () =>
  run(
    async (p) => {
      await draft();
      assert.equal(adds(), null);
      await send("Fix it");
      await started(p);
      assert.deepEqual(Object.keys(starts(p)[0].body).sort(), ["agent", "prompt", "source"]);
      assert.equal($("[data-task-repositories]"), null);
      await api.cloudWorkspaceState(s().selectedWorkspace);
      assert.deepEqual(commands(p).at(-1), { operation: "review" });
    },
    { on: false },
  ));

test("with the feature a task still has one repository until another one is added", () =>
  run(async (p) => {
    await draft();
    assert.ok(adds());
    await send("Fix it");
    await started(p);
    assert.equal("additionalSources" in starts(p)[0].body, false);
    assert.equal(adds(), null);
  }));

test("the order of choice goes out, is shown, groups by the first, and survives a reload", () =>
  run(async (p) => {
    const ws = await draft();
    await click(adds());
    const item = (name) => [...doc.querySelectorAll("[role=menuitemcheckbox]")].find((b) => text(b).startsWith(name));
    assert.ok(item("octo/secret") && item("octo/other"));
    await click(item("octo/other"));
    await until("the public one", () => shown().length === 2);
    await click(adds());
    await click(item("octo/secret"));
    await until("its start point", () => $('[role=dialog][aria-label="Add private repository"] [data-branch-row][aria-pressed=true]'));
    await click(button("Add repository", $("[role=dialog]")));
    await until("the private one", () => shown().length === 3);
    assert.deepEqual(shown(), ["octo/hello", "octo/other", "octo/secret"]);
    assert.equal($("[role=dialog]"), null);
    await send("Change all of them");
    await started(p);
    const { source, additionalSources: also } = starts(p)[0].body;
    assert.equal(source.repositoryId, FAKE_REPO.id);
    assert.deepEqual(also.map((x) => [x.repositoryId, Object.keys(x).length]), [[OTHER.id, 2], [PRIVATE_REPO.id, 2]]);
    assert.equal(also[1].revision, main);
    assert.equal(ws.repoId, FAKE_REPO.id);
    assert.equal(button("Remove octo/other"), undefined);

    await app.open(p.endpoint, p.fetch);
    const [listed] = s().workspaces;
    assert.equal(listed.repoId, FAKE_REPO.id);
    await act(async () => actions.selectWorkspace(listed.id));
    await until("the chat again", () => shown().length === 3);
    assert.deepEqual(shown(), ["octo/hello", "octo/other", "octo/secret"]);
    await send("And once more");
    await until("the next turn", () => app.messages().includes("user: And once more"));
  }));

test("the other order is another group, and removing, the limit and a second time are safe", () =>
  run(async (p) => {
    await act(async () => actions.createCloudTaskFrom(PRIVATE_REPO.id, "main", null, main));
    await until("the draft", () => composer());
    await add(FAKE_REPO.id);
    await add(OTHER.id);
    await assert.rejects(api.addTaskRepository(chat(), OTHER.id), /in the task already/);
    p.repositories.push({ ...OTHER, id: "github_91", url: "https://github.com/octo/fourth", label: "octo/fourth" });
    await act(async () => actions.loadCloudCatalogs());
    await act(async () => api.cloudRefresh());
    await act(async () => void (await api.addTaskRepository(chat(), "github_91").then(() => assert.fail("a fourth one"), () => {})));
    await click(button("Remove octo/hello"));
    await until("without it", () => shown().length === 2);
    assert.deepEqual(shown(), ["octo/secret", "octo/other"]);
    await send("Go");
    await started(p);
    assert.equal(starts(p)[0].body.source.repositoryId, PRIVATE_REPO.id);
    assert.deepEqual(starts(p)[0].body.additionalSources.map((x) => x.repositoryId), [OTHER.id]);
  }));

test("a draft keeps them while the page is away on GitHub", () =>
  run(async (p) => {
    await draft();
    await add(PRIVATE_REPO.id);
    await act(async () => api.cloudBeginRepositoryConnection(["read", "publish"]));
    await app.open(p.endpoint, p.fetch);
    await until("the draft", () => s().workspaces.length === 1);
    await act(async () => actions.selectWorkspace(s().workspaces[0].id));
    await until("both", () => shown().length === 2);
    await send("Go");
    await started(p);
    assert.deepEqual(starts(p)[0].body.additionalSources, [{ repositoryId: PRIVATE_REPO.id, revision: main }]);
  }));

test("changes, commits and saved diffs are of the repository that is shown", () =>
  run(async (p) => {
    await draft();
    await add(PRIVATE_REPO.id);
    await send("Change both");
    await started(p);
    const id = s().selectedWorkspace;
    const first = await api.cloudWorkspaceState(id);
    const other = await api.cloudWorkspaceState(id, PRIVATE_REPO.id);
    assert.deepEqual([first.files[0].path, other.files[0].path], ["src/hello.ts", "lib/greeting.ts"]);
    assert.deepEqual(commands(p).slice(-2).map((c) => c.repositoryId), [FAKE_REPO.id, PRIVATE_REPO.id]);
    // What the lists read without asking stays the first repository's.
    assert.deepEqual((await api.changedFiles(id)).map((f) => f.path), ["src/hello.ts", "src/hello.test.ts"]);
    const bound = { expectedRevision: other.revision, expectedContentHash: other.contentHash, confirm: true };
    await api.cloudWorkspaceOperation(id, { operation: "commit", message: "Say hello", repositoryId: PRIVATE_REPO.id, ...bound });
    assert.equal((await api.cloudWorkspaceState(id)).revision, first.revision);
    assert.notEqual((await api.cloudWorkspaceState(id, PRIVATE_REPO.id)).revision, other.revision);
    await assert.rejects(api.cloudWorkspaceState(id, OTHER.id), /not in the task/);
    await assert.rejects(api.cloudWorkspaceOperation(id, { operation: "push", repositoryId: PRIVATE_REPO.id, ...bound }), /first repository/);
    assert.equal(commands(p).some((c) => c.operation === "push" || c.operation === "pr"), false);
    const task = [...p.tasks.values()][0];
    p.saveChanges(task, fake.FAKE_DIFF);
    p.saveChanges(task, fake.ADDED_DIFF, PRIVATE_REPO.id);
    assert.equal((await api.cloudSavedChanges(id)).diff, fake.FAKE_DIFF);
    const saved = await api.cloudSavedChanges(id, PRIVATE_REPO.id);
    assert.deepEqual([saved.diff, saved.base], [fake.ADDED_DIFF, main]);
    // On the screen: one at a time, and no checkpoints.
    const tab = (name) => [...doc.querySelectorAll('[role=group][aria-label="Repository"] button')].find((b) => text(b) === name);
    if (!tab("octo/secret")) await click(button("Show changes and terminal"));
    await until("the switch", () => tab("octo/secret"));
    await click(tab("octo/secret"));
    await until("its files", () => /greeting|1 changed file/.test(text(doc.body)));
    assert.equal(tab("octo/secret").getAttribute("aria-pressed"), "true");
    assert.equal(button("Take checkpoint"), undefined);
  }));

test("no access at the start: the repository is named, nothing starts, and the message stays", () =>
  run(async (p) => {
    await draft();
    await add(PRIVATE_REPO.id);
    p.repositories.splice(p.repositories.findIndex((r) => r.id === PRIVATE_REPO.id), 1);
    await send("Change both");
    await until("the refusal", () => /has no access to octo\/secret/.test(text(doc.body)));
    assert.equal(p.tasks.size, 0);
    assert.match(text(doc.body), /Nothing was started/);
    assert.doesNotMatch(text(doc.body), /repository_forbidden|HTTP 403|internal repository/);
    // Removing it is the way on.
    await click(button("Remove octo/secret"));
    await click(button("Try again"));
    await started(p, 2);
    assert.equal("additionalSources" in starts(p)[1].body, false);
  }));

test("access that ends later: the chat stays, says which one, and every action says so", () =>
  run(async (p) => {
    await draft();
    await add(PRIVATE_REPO.id);
    await send("Change both");
    await started(p);
    p.repositories.splice(p.repositories.findIndex((r) => r.id === PRIVATE_REPO.id), 1);
    await send("More");
    await until("the refusal", () => /can't reach octo\/secret any more/.test(text(doc.body)));
    assert.doesNotMatch(text(doc.body), /task_repository_unavailable|internal repository/);
    await app.open(p.endpoint, p.fetch);
    await act(async () => actions.selectWorkspace(s().workspaces[0].id));
    await until("the notice", () => /No access/.test(text($("[data-task-repositories]") ?? doc.body)));
    assert.equal(shown().length, 2);
    assert.ok(app.messages().includes("user: Change both"));
  }));

test("a new task after this one has the same repositories in the same order; related tasks are refused", () =>
  run(async (p) => {
    await draft();
    await add(OTHER.id);
    await add(PRIVATE_REPO.id);
    await send("Change all");
    await started(p);
    await act(async () => actions.newRelatedChat(chat(), "child"));
    assert.match(s().toast.text, /several repositories can't have related tasks/);
    assert.equal(s().workspaces.length, 1);
    await act(async () => actions.startOver(chat(), false));
    await until("the next draft", () => s().workspaces.length === 2 && shown().length === 3 && button("Remove octo/secret"));
    assert.deepEqual(shown(), ["octo/hello", "octo/other", "octo/secret"]);
    assert.deepEqual(s().newTaskAlso, []);
  }));

test("an answer with wrong repositories is never shown as another task", () => {
  const rev = "a".repeat(40);
  const source = { repositoryId: "a", revision: rev };
  assert.deepEqual(additionalSources({ source }), []);
  assert.throws(() => additionalSources({ source, additionalSources: [source] }));
  assert.throws(() => additionalSources({ source, additionalSources: [{ repositoryId: "b" }] }));
});
