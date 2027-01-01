import assert from "node:assert/strict";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// Web: one cloud task in several repositories, from the choice before its first message to its changes, and after a reload. The real screens,
// store and transport on the in-memory cloud.
const app = await webApp({ width: 1280, height: 800 });
const { s, act, api, actions, fake, load, settle, until, text, $, button, click, doc, win } = app;
test.after(() => app.stop());
const { additionalSources } = await load("/src/lib/taskRepositories.ts");
const { publishState, publishOffer } = await load("/src/lib/cloudPublish.ts");
const { FAKE_REPO, PRIVATE_REPO, FAKE_BRANCHES } = fake;
const OTHER = { id: "github_90", url: "https://github.com/octo/other", label: "octo/other", visibility: "public" };

/** On the way between the app and the cloud: `hold` lets matching requests wait, `change` rewrites the answers. */
const wire = {};
const over = (fetch) => async (input, init = {}) => {
  const what = `${init.method ?? "GET"} ${input}`;
  if (wire.hold?.on.test(what)) await wire.hold.until;
  const answer = await fetch(input, init);
  if (!wire.change || !/\/v1\/(tasks|operations)/.test(what) || !answer.headers.get("content-type")?.includes("json")) return answer;
  return new Response(JSON.stringify(wire.change(await answer.json(), what)), { status: answer.status, headers: answer.headers });
};
const holdOn = (on) => {
  let go;
  wire.hold = { on, until: new Promise((r) => (go = r)) };
  return () => act(async () => void (delete wire.hold, go()));
};
/** Every task in an answer with other repositories than it has. */
const withSources = (change) => (body) => {
  const other = (task) => (task?.additionalSources ? { ...task, additionalSources: change(task.additionalSources) } : task);
  return { ...body, ...(body.task ? { task: other(body.task) } : {}), ...(body.tasks ? { tasks: body.tasks.map(other) } : {}), ...(body.result?.task ? { result: { ...body.result, task: other(body.result.task) } } : {}) };
};
/** Every task in an answer as `change` makes it. */
const everyTask = (change) => (body) => ({ ...body, ...(body.task ? { task: change(body.task) } : {}), ...(body.tasks ? { tasks: body.tasks.map(change) } : {}), ...(body.result?.task ? { result: { ...body.result, task: change(body.result.task) } } : {}) });
/** The second repository as the first one. */
const swapped = everyTask((task) => {
  const [second, ...rest] = task.additionalSources;
  return { ...task, source: { repositoryId: second.repositoryId, revision: second.revision }, additionalSources: [{ ...task.source, path: second.path }, ...rest] };
});
let runs = 1700;
const run = async (body, { on = true, ...options } = {}) => {
  app.clearStorage();
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), ...(on ? { features: { multiRepositoryTasks: true }, limits: { maxTaskRepositories: 3 } } : {}), ...options });
  p.repositories.push({ ...PRIVATE_REPO }, { ...OTHER });
  try {
    p.fetch = over(p.fetch);
    await app.open(p.endpoint, p.fetch);
    await body(p);
  } finally {
    delete wire.hold;
    delete wire.change;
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
    await assert.rejects(api.cloudWorkspaceOperation(id, { operation: "push", repositoryId: PRIVATE_REPO.id, ...bound }), /can't be made from here/);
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
    await until("the refusal", () => /No access/.test(text($("[data-task-repositories]"))) && /can't reach octo\/secret any more/.test(text(doc.body)));
    assert.doesNotMatch(text(doc.body), /task_repository_unavailable|internal repository/);
    await app.open(p.endpoint, p.fetch);
    await act(async () => actions.selectWorkspace(s().workspaces[0].id));
    // Nothing in the cloud's answers says that access is gone, so after a reload nobody claims it until the next refusal.
    await until("the chat", () => shown().length === 2);
    assert.doesNotMatch(text(doc.body), /No access/);
    assert.match(text($("[data-task-repositories]")), /Not in your list/);
    await send("Again");
    await until("it again", () => /No access/.test(text($("[data-task-repositories]"))));
    // Connected again, the next message goes through and takes it back.
    p.repositories.push({ ...PRIVATE_REPO });
    await click(button("Edit"));
    await send("Now");
    await until("the message", () => app.messages().includes("user: Now"));
    await until("no warning", () => !/No access/.test(text($("[data-task-repositories]"))));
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

test("while one is looked up nothing can be sent, by no way, and the order of choice stays", () =>
  run(async (p) => {
    await draft();
    const go = holdOn(/\/refs\?/);
    await act(async () => void actions.addTaskRepository(chat(), PRIVATE_REPO.id));
    await add(OTHER.id);
    assert.deepEqual(shown(), ["octo/hello", "octo/secret", "octo/other"]);
    assert.match(text($("[data-task-repositories]")), /Adding…/);
    await send("Change all");
    await act(async () => void (await api.sendPrompt(chat(), "Change all").then(() => assert.fail("sent"), (e) => assert.match(e.message, /Not every repository/))));
    assert.equal(starts(p).length, 0);
    await go();
    await until("all of them", () => !/Adding/.test(text($("[data-task-repositories]"))));
    await send("Change all");
    await started(p);
    assert.deepEqual(starts(p)[0].body.additionalSources.map((x) => x.repositoryId), [PRIVATE_REPO.id, OTHER.id]);
  }));

test("one removed during its lookup stays removed", () =>
  run(async () => {
    await draft();
    const go = holdOn(/\/refs\?/);
    await act(async () => void actions.addTaskRepository(chat(), PRIVATE_REPO.id));
    await click(button("Remove octo/secret"));
    await go();
    await settle(20);
    assert.equal($("[data-task-repositories]"), null);
  }));

test("a follow-up waits for its repositories from its first moment, and a failed one has to be settled", () =>
  run(async (p) => {
    await draft();
    await add(PRIVATE_REPO.id);
    await add(OTHER.id);
    await send("Change all");
    await started(p);
    // Another page, which has looked nothing up yet.
    await app.open(p.endpoint, p.fetch);
    await act(async () => actions.selectWorkspace(s().workspaces[0].id));
    await until("the chat", () => shown().length === 3);
    const go = holdOn(/\/refs\?/);
    p.network.reads = { on: /\/refs\?/, status: 503 };
    await act(async () => void (await actions.startOver(chat())));
    await until("the next draft", () => s().workspaces.length === 2 && shown().length === 3);
    await send("Change all");
    assert.equal(starts(p).length, 1);
    await go();
    await until("the failure", () => /octo\/secret wasn't added/.test(text(doc.body)));
    await send("Change all");
    assert.equal(starts(p).length, 1);
    assert.match(text($("[data-task-repositories]")), /Nothing can be sent until you try again or remove it/);
    p.network.reads = undefined;
    await click(button("Try octo/secret again"));
    await until("its start point", () => $("[role=dialog] [data-branch-row][aria-pressed=true]"));
    await click(button("Add repository", $("[role=dialog]")));
    await until("all", () => !/Not added|Adding/.test(text($("[data-task-repositories]"))));
    await send("Change all");
    await started(p, 2);
    assert.deepEqual(starts(p)[1].body.additionalSources.map((x) => x.repositoryId), [PRIVATE_REPO.id, OTHER.id]);
  }));

test("an answer to the creation with other repositories: the chat can only be read, and nothing is started again", () =>
  run(async (p) => {
    await draft();
    await add(PRIVATE_REPO.id);
    await add(OTHER.id);
    wire.change = withSources((list) => [...list].reverse());
    await send("Change all");
    await until("the notice", () => /don't match the ones it should have/.test(text(doc.body)));
    assert.equal(starts(p).length, 1);
    assert.equal(composer(), null);
    await assert.rejects(api.sendPrompt(chat(), "More"), /don't match/);
    await assert.rejects(api.cloudWorkspaceState(s().selectedWorkspace), /don't match/);
    await act(async () => api.cloudRefresh());
    assert.equal(starts(p).length, 1);
    assert.equal(s().workspaces.length, 1);
    // The right answer ends it.
    delete wire.change;
    await act(async () => api.cloudRefresh());
    await until("the composer", () => composer());
  }));

test("a lost answer to the creation is found by its key, and its repositories are checked, too", () =>
  run(async (p) => {
    await draft();
    await add(PRIVATE_REPO.id);
    wire.change = withSources((list) => list.map((x) => ({ ...x, revision: "9".repeat(40) })));
    p.network.lose = "answer";
    await send("Change both");
    await until("the notice", () => /don't match the ones it should have/.test(text(doc.body)));
    assert.equal(starts(p).length, 1);
    assert.equal(p.tasks.size, 1);
  }));

/** One chat, listed under the first repository, which its first tab is about, and the added one as the second. */
const isInOrder = async (p) => {
  const [ws, ...more] = s().workspaces;
  assert.deepEqual([ws.repoId, more.length], [FAKE_REPO.id, 0]);
  assert.deepEqual(shown(), ["octo/hello", "octo/secret"]);
  await openChanges("octo/hello");
  await until("its files", () => /2 changed files/.test(text(doc.body)));
  assert.equal(commands(p).at(-1).repositoryId, FAKE_REPO.id);
  await click(tab("octo/secret"));
  await until("the other files", () => /1 changed file ·/.test(text(doc.body)));
  assert.equal(commands(p).at(-1).repositoryId, PRIVATE_REPO.id);
  assert.equal(starts(p).length, 1);
  assert.equal(p.tasks.size, 1);
};
for (const late of [false, true])
  test(`a lost answer to the creation, and a list that had the task under its second repository: ${late ? "only a later answer is right" : "the answer is right"}`, () =>
    run(async (p) => {
      await draft();
      await add(PRIVATE_REPO.id);
      const own = chat();
      p.network.lose = "answer";
      p.network.noLookup = true;
      await send("Change both");
      await until("no clear answer", () => s().views[own].outgoing?.state === "unsure");
      // The list comes first, with the wrong order, and the user opens that chat.
      wire.change = swapped;
      await act(async () => api.cloudRefresh());
      const [{ id }] = [...p.tasks.values()];
      await until("it in the list", () => s().workspaces.some((w) => w.id === id));
      await act(async () => actions.selectWorkspace(id));
      await until("the listed chat", () => s().views[id]?.cloudTask?.additional?.[0].repositoryId === FAKE_REPO.id);
      assert.equal(s().workspaces.find((w) => w.id === id).repoId, PRIVATE_REPO.id);
      if (!late) delete wire.change;
      p.network.noLookup = false;
      await act(async () => void (await actions.sendAgain(own)));
      await until("one chat", () => s().workspaces.length === 1);
      assert.equal(s().workspaces[0].repoId, FAKE_REPO.id);
      if (late) {
        // What was asked for is shown, and nothing can be done until an answer has it.
        await until("the notice", () => /don't match the ones it should have/.test(text(doc.body)));
        await settle(20);
        assert.deepEqual(s().views[id].cloudTask.additional.map((r) => r.repositoryId), [PRIVATE_REPO.id]);
        const before = commands(p).length;
        await assert.rejects(api.cloudWorkspaceState(id), /don't match/);
        await assert.rejects(api.cloudWorkspaceState(id, PRIVATE_REPO.id), /don't match/);
        assert.equal(commands(p).length, before);
        delete wire.change;
        await act(async () => api.cloudRefresh());
      }
      await until("the composer", () => composer());
      await isInOrder(p);
    }));

for (const [what, additional] of [["another repository", [{ repositoryId: OTHER.id, revision: main, path: "/workspace/repos/2" }]], ["something unreadable", [{}]]])
  test(`one repository: an answer with ${what} blocks the chat, and the right one ends that`, () =>
    run(async (p) => {
      await draft();
      wire.change = everyTask((task) => ({ ...task, additionalSources: additional }));
      await send("Fix it");
      await until("the notice", () => /don't match the ones it should have/.test(text(doc.body)));
      assert.equal(composer(), null);
      delete wire.change;
      await act(async () => api.cloudRefresh());
      await until("the composer", () => composer());
      assert.equal(s().workspaces[0].mismatch, false);
      assert.equal($("[data-task-repositories]"), null);
      await send("More");
      await until("the message", () => app.messages().includes("user: More"));
      await api.cloudWorkspaceState(s().selectedWorkspace);
      assert.equal("repositoryId" in commands(p).at(-1), false);
      assert.equal(starts(p).length, 1);
    }));

/** What the cloud's answers say of the first repository, and the added ones as they are. */
const withFirst = (source) => everyTask((task) => ({ ...task, source: { ...task.source, ...source } }));
for (const several of [true, false])
  for (const [what, source] of [["without a start commit", { revision: undefined }], ["with a wrong start commit", { revision: "main" }], ["with an empty ID", { repositoryId: "" }]])
    test(`a task listed ${what} of its ${several ? "first" : "only"} repository can be read, and the first whole answer ends that`, () =>
      run(async (p) => {
        await draft();
        if (several) await add(PRIVATE_REPO.id);
        await send("Change it");
        await started(p);
        wire.change = withFirst(source);
        await app.open(p.endpoint, p.fetch);
        assert.equal(s().workspaces[0].mismatch, true);
        await act(async () => actions.selectWorkspace(s().workspaces[0].id));
        await until("its history", () => app.messages().includes("user: Change it"));
        assert.equal(composer(), null);
        await assert.rejects(api.sendPrompt(chat(), "More"), /don't match/);
        delete wire.change;
        await act(async () => api.cloudRefresh());
        await until("the composer", () => composer());
        if (several) return isInOrder(p);
        await send("More");
        await until("the message", () => app.messages().includes("user: More"));
        assert.equal(starts(p).length, 1);
      }));

test("one repository: an empty list of added ones beside a right first one blocks the chat and doesn't unblock it", () =>
  run(async (p) => {
    await draft();
    await send("Fix it");
    await started(p);
    const answer = async (additionalSources) => {
      if (additionalSources) wire.change = everyTask((task) => ({ ...task, additionalSources }));
      else delete wire.change;
      await act(async () => api.cloudRefresh());
    };
    await answer([]);
    await until("the notice", () => /don't match the ones it should have/.test(text(doc.body)));
    await answer([{}]);
    await answer([]);
    assert.equal(s().workspaces[0].mismatch, true);
    await assert.rejects(api.sendPrompt(chat(), "More"), /don't match/);
    await answer();
    await until("the composer", () => composer());
    assert.equal(starts(p).length, 1);
  }));

test("a cold start on an older service, which names no repository of the task: only its history, until the whole answer is back", () =>
  run(async (p) => {
    await draft();
    await add(PRIVATE_REPO.id);
    await send("Change both");
    await started(p);
    // As agreed for steebchen/phantom#234: the real first commit, and no ID.
    const older = everyTask(({ additionalSources: _, ...task }) => ({ ...task, source: { repositoryId: "", revision: task.source.revision } }));
    wire.change = older;
    await app.open(p.endpoint, p.fetch);
    assert.equal(s().workspaces.length, 1);
    await act(async () => actions.selectWorkspace(s().workspaces[0].id));
    await until("its history", () => app.messages().includes("user: Change both"));
    await until("the notice", () => /don't match the ones it should have/.test(text(doc.body)));
    const writes = () => p.requests.filter((r) => r.method !== "GET").length;
    const before = writes();
    const id = s().selectedWorkspace;
    for (const call of [() => api.sendPrompt(chat(), "More"), () => api.cloudWorkspaceState(id)]) await assert.rejects(call(), /don't match/);
    await assert.rejects(api.cloudWorkspaceState(id, PRIVATE_REPO.id), /not in the task/);
    await act(async () => api.cloudRefresh());
    assert.deepEqual([composer(), writes()], [null, before]);
    delete wire.change;
    await act(async () => api.cloudRefresh());
    await until("the composer", () => composer());
    await isInOrder(p);
    // The same while the chat is open: what it had counts again afterwards.
    wire.change = older;
    await act(async () => api.cloudRefresh());
    await until("the notice again", () => !composer());
    assert.equal(s().workspaces[0].repoId, FAKE_REPO.id);
    delete wire.change;
    await act(async () => api.cloudRefresh());
    await until("the composer again", () => composer());
    await isInOrder(p);
  }));

for (const additionalSources of [null, {}, "none", [{ repositoryId: OTHER.id }]])
  test(`one repository, already open: an answer without its source and with ${JSON.stringify(additionalSources)} as more of them stops every write`, () =>
    run(async (p) => {
      await draft();
      await send("Fix it");
      await started(p);
      assert.ok(composer());
      wire.change = everyTask(({ source: _, ...task }) => ({ ...task, additionalSources }));
      await act(async () => void (await api.connectSession(chat()).catch(() => {})));
      await until("the notice", () => /don't match the ones it should have/.test(text(doc.body)));
      const before = p.requests.filter((r) => r.method !== "GET").length;
      await assert.rejects(api.sendPrompt(chat(), "More"), /don't match/);
      await assert.rejects(api.cloudWorkspaceState(s().selectedWorkspace), /don't match/);
      assert.equal(p.requests.filter((r) => r.method !== "GET").length, before);
      delete wire.change;
      await act(async () => void (await api.connectSession(chat())));
      await until("the composer", () => composer());
      await send("More");
      await until("the message", () => app.messages().includes("user: More"));
      assert.equal(starts(p).length, 1);
    }));

for (const late of [false, true])
  test(`a lost answer to the creation from another branch, and a list with the added ones in another order: branch and base are the chosen ones ${late ? "before and after the right answer" : "at once"}`, () =>
    run(async (p) => {
      const pull = fake.FAKE_PULLS[1];
      await act(async () => actions.createCloudTaskFrom(PRIVATE_REPO.id, null, pull.number, pull.headSha));
      await until("the draft", () => composer());
      await add(FAKE_REPO.id);
      await add(OTHER.id);
      const own = chat();
      const places = () => s().workspaces.map(({ repoId, branch, baseBranch }) => [repoId, branch, baseBranch]);
      const chosen = [[PRIVATE_REPO.id, pull.headRef, pull.baseRef]];
      assert.deepEqual(places(), chosen);
      p.network.lose = "answer";
      p.network.noLookup = true;
      await send("Change all");
      await until("no clear answer", () => s().views[own].outgoing?.state === "unsure");
      wire.change = withSources((list) => [...list].reverse());
      await act(async () => api.cloudRefresh());
      const [{ id }] = [...p.tasks.values()];
      await until("it in the list", () => s().workspaces.some((w) => w.id === id));
      assert.notEqual(s().workspaces.find((w) => w.id === id).branch, pull.headRef);
      if (!late) delete wire.change;
      p.network.noLookup = false;
      await act(async () => void (await actions.sendAgain(own)));
      await until("one chat", () => s().workspaces.length === 1);
      assert.deepEqual(places(), chosen);
      if (late) {
        assert.equal(s().workspaces[0].mismatch, true);
        delete wire.change;
        await act(async () => api.cloudRefresh());
      }
      await until("the composer", () => composer());
      assert.deepEqual(places(), chosen);
      assert.deepEqual(shown(), ["octo/secret", "octo/hello", "octo/other"]);
      await api.cloudWorkspaceState(id);
      await api.cloudWorkspaceState(id, FAKE_REPO.id);
      assert.deepEqual(commands(p).slice(-2).map((c) => c.repositoryId), [PRIVATE_REPO.id, FAKE_REPO.id]);
      assert.equal(starts(p).length, 1);
    }));

test("one repository: a right answer about the repository but not its commit doesn't end it", () =>
  run(async (p) => {
    await draft();
    wire.change = everyTask((task) => ({ ...task, additionalSources: [{}] }));
    await send("Fix it");
    await until("the notice", () => /don't match the ones it should have/.test(text(doc.body)));
    wire.change = everyTask((task) => ({ ...task, source: { ...task.source, revision: "9".repeat(40) } }));
    await act(async () => api.cloudRefresh());
    await settle(20);
    assert.equal(composer(), null);
    await assert.rejects(api.sendPrompt(chat(), "More"), /don't match/);
    delete wire.change;
    await act(async () => api.cloudRefresh());
    await until("the composer", () => composer());
    assert.equal(starts(p).length, 1);
  }));

test("a task that couldn't be read is listed where its first whole answer says", () =>
  run(async (p) => {
    await draft();
    await add(PRIVATE_REPO.id);
    await send("Change both");
    await started(p);
    wire.change = everyTask((task) => ({ ...swapped({ task }).task, additionalSources: [{}] }));
    await app.open(p.endpoint, p.fetch);
    assert.deepEqual([s().workspaces[0].repoId, s().workspaces[0].mismatch], [PRIVATE_REPO.id, true]);
    await act(async () => actions.selectWorkspace(s().workspaces[0].id));
    await until("its history", () => app.messages().includes("user: Change both"));
    delete wire.change;
    await act(async () => api.cloudRefresh());
    await until("the composer", () => composer());
    await isInOrder(p);
  }));

test("a task whose repositories can't be read stays in the list, can be read, and heals", () =>
  run(async (p) => {
    await draft();
    await add(PRIVATE_REPO.id);
    await send("Change both");
    await started(p);
    wire.change = withSources((list) => list.map(({ repositoryId }) => ({ repositoryId })));
    await app.open(p.endpoint, p.fetch);
    assert.equal(s().workspaces.length, 1);
    await act(async () => actions.selectWorkspace(s().workspaces[0].id));
    await until("its history", () => app.messages().includes("user: Change both"));
    assert.equal(composer(), null);
    assert.match(text(doc.body), /You can read the task, but not continue it here/);
    delete wire.change;
    await act(async () => api.cloudRefresh());
    await until("the composer", () => composer());
    await send("More");
    await until("the message", () => app.messages().includes("user: More"));
  }));

test("a repository that the list doesn't have yet is not called lost, and a passing failure isn't either", () =>
  run(async (p) => {
    await draft();
    await add(PRIVATE_REPO.id);
    await act(async () => app.useStore.setState({ cloudRepositories: s().cloudRepositories.filter((r) => r.id !== PRIVATE_REPO.id) }));
    assert.doesNotMatch(text($("[data-task-repositories]")), /No access|Not in your list/);
    await send("Change both");
    await started(p);
    p.network.refuse = { status: 503, code: "source_verification_unavailable" };
    await send("More");
    await until("the refusal", () => button("Try again"));
    assert.doesNotMatch(text($("[data-task-repositories]")), /No access/);
  }));

const tab = (name) => [...doc.querySelectorAll('[role=group][aria-label="Repository"] button')].find((b) => text(b) === name);
const openChanges = async (name) => {
  if (!tab(name)) await click(button("Show changes and terminal"));
  await until("the switch", () => tab(name));
  await click(tab(name));
};
/** Commits what is shown. */
const commit = async () => {
  await until("the files", () => button("Commit changes") && !button("Commit changes").disabled);
  await click(button("Commit changes"));
  const dialog = () => $("[role=dialog]");
  const field = dialog().querySelector("textarea, input:not([type=checkbox])");
  await act(async () => {
    Object.getOwnPropertyDescriptor(win[field.tagName === "TEXTAREA" ? "HTMLTextAreaElement" : "HTMLInputElement"].prototype, "value").set.call(field, "Say hello");
    field.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
  for (const box of dialog().querySelectorAll("input[type=checkbox]")) if (!box.checked) await click(box);
  await click([...dialog().querySelectorAll("button")].at(-1));
};

for (const fails of [false, true])
  test(`an action whose repository isn't shown any more ${fails ? "ends unclear there and nowhere else" : "ends there"}`, () =>
    run(async (p) => {
      await draft();
      await add(PRIVATE_REPO.id);
      await send("Change both");
      await started(p);
      await openChanges("octo/secret");
      p.publishing.next.commit = { silent: true };
      await commit();
      await until("the command", () => commands(p).some((c) => c.operation === "commit"));
      assert.equal(commands(p).find((c) => c.operation === "commit").repositoryId, PRIVATE_REPO.id);
      await click(tab("octo/hello"));
      assert.ok(tab("octo/secret").querySelector('[aria-label="An action is on its way"]'));
      const asked = commands(p).length;
      await settle(20);
      assert.equal(commands(p).length, asked, "nothing else is asked of the task meanwhile");
      const [id] = [...p.commands].find(([, c]) => c.payload.operation === "commit");
      await act(async () => p.finishStep(id, fails ? { fails: "after" } : {}));
      await until("its end", () => !tab("octo/secret").querySelector(".animate-spin"));
      assert.match(s().toast.text, fails ? /in octo\/secret wasn't confirmed/ : /completed in octo\/secret/);
      await until("the first one's files", () => button("Commit changes") && !button("Commit changes").disabled);
      assert.doesNotMatch(text(doc.body), /didn't confirm this/);
      await click(tab("octo/secret"));
      if (!fails) return;
      assert.match(text(doc.body), /didn't confirm this/);
      const before = commands(p).length;
      await settle(20);
      assert.equal(commands(p).length, before, "only the user looks again");
      await click(button("Refresh cloud review"));
      await until("the files again", () => button("Commit changes") && !button("Commit changes").disabled);
      assert.doesNotMatch(text(doc.body), /didn't confirm this/);
      assert.equal(commands(p).filter((c) => c.operation === "commit").length, 1);
    }));

test("a machine from before this shows the saved changes of the added one, never the first one's", () =>
  run(async (p) => {
    await draft();
    await add(PRIVATE_REPO.id);
    await send("Change both");
    await started(p);
    const task = [...p.tasks.values()][0];
    task.oldMachine = true;
    p.saveChanges(task, fake.FAKE_DIFF);
    p.saveChanges(task, fake.ADDED_DIFF, PRIVATE_REPO.id);
    await openChanges("octo/secret");
    await until("what was saved", () => /1 changed file · saved diff/.test(text(doc.body)));
    assert.equal(button("Commit changes"), undefined);
  }));

test("each repository has its own history of commits, and no pull request is offered", () => {
  const event = (repositoryId, commandId, phase, revision) => ({ type: "workspaceCommand", sessionId: "s", ...(repositoryId ? { repositoryId } : {}), commandId, operation: "commit", phase, ...(revision ? { result: { revision, contentHash: "c".repeat(64) } } : {}) });
  const [a, b] = ["a".repeat(40), "b".repeat(40)];
  const state = publishState([event("one", "1", "queued"), event("one", "1", "done", a), event("two", "2", "queued"), event("two", "2", "done", b)]);
  assert.equal(state.commit, undefined);
  assert.deepEqual([state.repositories.one.commit.revision, state.repositories.two.commit.revision], [a, b]);
  assert.equal(publishState([event(null, "1", "done", a)]).commit.revision, a);
  const taskId = "10000000-0000-4000-8000-000000000001";
  const offer = (additional) => publishOffer({ features: { gitPublish: true }, scopes: ["git:publish"], repositories: [{ id: "one", permissions: ["read", "publish"] }], canConnect: true }, { taskId, repositoryId: "one", publish: { branch: `suneiro/task-${taskId}`, available: true }, ...additional }, false);
  assert.equal(offer({}).kind, "button");
  assert.equal(offer({ additional: [{ repositoryId: "two" }] }), null);
});

test("an answer with wrong repositories is never shown as another task", () => {
  const rev = "a".repeat(40);
  const source = { repositoryId: "a", revision: rev };
  assert.deepEqual(additionalSources({ source }), []);
  assert.throws(() => additionalSources({ source, additionalSources: [source] }));
  assert.throws(() => additionalSources({ source, additionalSources: [{ repositoryId: "b" }] }));
});
