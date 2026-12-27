import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// Web: Cloud chats are the cloud's. The app shows its list, order, titles and history, and keeps no copy.
const app = await webApp();
const { s, act, api, actions, fake, settle, until, text, $, button, click, doc, win } = app;
test.after(() => app.stop());

let runs = 0;
const phantom = (options = {}) => fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), ...options });
/** One test's cloud and a fresh browser on it. */
const run = async (options, body) => {
  app.clearStorage();
  const p = phantom(options);
  // Another device of the same account.
  p.call = async (method, path, value) => {
    const response = await p.fetch(`${p.endpoint}/v1${path}`, { method, headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() }, body: value && JSON.stringify(value) });
    const answer = await response.json();
    assert.ok(response.ok, JSON.stringify(answer));
    return answer;
  };
  p.start = async (prompt, repositoryId = fake.FAKE_REPO.id) => (await p.call("POST", "/tasks", { source: { repositoryId, revision: fake.REVISION }, agent: { family: "claude" }, prompt })).task.id;
  try {
    await body(p);
  } finally {
    await app.close();
  }
};
const main = () => text($("main"));
const writes = (p) => p.requests.filter((r) => r.method !== "GET" && !r.path.includes("/web-auth/"));
const openPanel = async () => {
  await click($('[aria-label="Show changes and terminal"]'));
  await until("the changes", () => !/Loading/.test(text($("#workspace-details"))));
  return () => text($("#workspace-details"));
};
const rightClick = async (title) => {
  const row = [...doc.querySelectorAll("[data-repo-id] [role=button]")].find((r) => text(r).includes(title));
  await act(async () => void row.dispatchEvent(new win.MouseEvent("contextmenu", { bubbles: true, clientX: 5, clientY: 5 })));
  return [...doc.querySelectorAll("body > .fixed button")];
};
const contextMenu = async (title) => {
  const items = await rightClick(title);
  await act(async () => void win.dispatchEvent(new win.MouseEvent("mousedown", { bubbles: true })));
  return items.map((b) => [text(b), b.disabled]);
};

test("every page of the list, each chat once and in the cloud's order, also when one moves up while it is read", { timeout: 60_000 }, () =>
  run({}, async (p) => {
    const ids = [];
    for (let i = 0; i < 250; i++) ids.push(await p.start(`Chat ${i}`));
    let pages = 0;
    const fetch = async (url, init) => {
      const response = await p.fetch(url, init);
      // The oldest chat, still on the last page, gets a message once the first page is read.
      if (String(url).includes("/v1/tasks?") && ++pages === 1) await p.call("POST", `/tasks/${ids[0]}/messages`, { prompt: "More" });
      return response;
    };
    await app.open(p.endpoint, fetch);
    await app.look();
    const server = [...p.tasks.values()].sort((a, b) => (a.turns.at(-1).completedAt < b.turns.at(-1).completedAt ? 1 : -1)).map((t) => t.title);
    assert.deepEqual(app.titles(), server);
    assert.equal(server[0], "Chat 0");
    assert.equal(new Set(s().workspaces.map((w) => w.id)).size, 250);
    // Later reads: the minute's look at what is new takes one page.
    const before = p.requests.length;
    await p.start("From the phone");
    await act(() => api.cloudRefresh(true));
    assert.equal(app.titles()[0], "From the phone");
    assert.deepEqual(p.requests.slice(before).filter((r) => r.method === "GET" && r.path.startsWith("/v1/tasks?")).map((r) => r.path), ["/v1/tasks?limit=100"]);
  }));

test("the title is the cloud's; a rename is stored there, and one it refuses doesn't stay", () =>
  run({}, async (p) => {
    let refuse = false;
    let hold = null;
    await app.open(p.endpoint, async (url, init) => {
      if (init?.method === "PATCH" && refuse) return new Response(JSON.stringify({ error: { code: "internal_error", message: "no" } }), { status: 500 });
      const response = await p.fetch(url, init);
      if (hold && String(url).includes("/v1/tasks?")) await hold;
      return response;
    });
    const long = "Please rewrite the whole checkout so that it keeps the basket when the payment fails twice";
    const id = await app.newChat(`\n  ${long}\nand more`);
    const task = [...p.tasks.values()][0];
    assert.ok(task.title.endsWith("…") && long.startsWith(task.title.slice(0, -1)));
    assert.deepEqual(app.titles(), [task.title], "not shortened a second way here");

    const rename = (name) => act(() => actions.renameWorkspace(id, name));
    await rename("  Keep the\tbasket ");
    assert.equal(task.title, "Keep the basket");
    assert.deepEqual(app.titles(), ["Keep the basket"]);
    const patch = p.requests.find((r) => r.method === "PATCH");
    assert.deepEqual([patch.path, patch.body, !!patch.headers["idempotency-key"]], [`/v1/tasks/${task.id}`, { title: "Keep the basket" }, true]);

    // A list asked for before the rename and answered after it is out of date.
    let answer;
    hold = new Promise((r) => (answer = r));
    const look = api.cloudRefresh();
    await settle(10);
    await rename("Basket");
    answer();
    hold = null;
    await act(() => look);
    assert.deepEqual(app.titles(), ["Basket"]);

    refuse = true;
    await rename("Not taken");
    assert.deepEqual(app.titles(), ["Basket"]);
    assert.ok(s().toast);
    await rename("x".repeat(201));
    assert.deepEqual(app.titles(), ["Basket"]);
    refuse = false;

    // Named before its first message: the name goes along with it.
    const draft = await app.newChat();
    await act(() => actions.renameWorkspace(draft, "Named first"));
    await app.send("Do it");
    await until("stored", () => [...p.tasks.values()].at(-1).title === "Named first");
    assert.equal(app.titles()[0], "Named first");
  }));

test("a list read while a chat is being started doesn't show it twice", () =>
  run({}, async (p) => {
    let accepted;
    const wait = new Promise((r) => (accepted = r));
    await app.open(p.endpoint, async (url, init) => {
      const response = await p.fetch(url, init);
      if (init?.method === "POST" && String(url).endsWith("/v1/tasks")) await wait;
      return response;
    });
    const id = await app.newChat();
    const sending = actions.send(app.sessionOf(id), "Once");
    await until("created", () => p.tasks.size === 1);
    await act(() => api.cloudRefresh());
    assert.equal(s().workspaces.length, 1);
    accepted();
    await act(() => sending);
    await app.look();
    assert.deepEqual(app.titles(), ["Once"]);
  }));

test("archived, restored, deleted or expired elsewhere: this list follows", () =>
  run({ retentionDays: 7 }, async (p) => {
    const a = await p.start("Alpha");
    const b = await p.start("Beta");
    const c = await p.start("Gamma");
    await app.open(p.endpoint, p.fetch);
    assert.deepEqual(app.titles(), ["Gamma", "Beta", "Alpha"]);
    await p.call("POST", `/tasks/${b}/archive`, {});
    await app.look();
    assert.deepEqual(app.titles(), ["Gamma", "Alpha"]);
    await p.call("POST", `/tasks/${b}/restore`, {});
    await app.look();
    assert.deepEqual(app.titles(), ["Gamma", "Beta", "Alpha"]);
    await app.openChat("Beta");
    assert.equal(app.messages().length, 2);
    await p.call("DELETE", `/tasks/${a}`, { confirm: a });
    p.expire(c);
    await app.look();
    assert.deepEqual(app.titles(), ["Beta"]);
  }));

test("a history that can't be read right now says so, is asked for again and never looks empty", () =>
  run({ eventPage: 3 }, async (p) => {
    const id = await p.start("Long story");
    for (const more of ["Two", "Three"]) await p.call("POST", `/tasks/${id}/messages`, { prompt: more });
    p.archive.unavailable = true;
    await app.open(p.endpoint, p.fetch);
    await until("told", () => /can't read this chat's history right now/.test(main()));
    assert.match(main(), /Nothing is lost/);
    assert.doesNotMatch(main(), /Describe a task|chat_archive_unavailable/);
    assert.equal(s().toast, null, "no raw error");
    const asked = p.requests.length;
    await until("asked again by itself", () => p.requests.slice(asked).some((r) => r.path.includes("/events")));
    assert.ok(button("Try again", $("main")));
    p.archive.unavailable = false;
    await until("there", () => app.messages().length === 6);
    assert.doesNotMatch(main(), /can't read/);
    // It is connected now: what another device writes arrives.
    await p.call("POST", `/tasks/${id}/messages`, { prompt: "Four" });
    await until("live", () => app.messages().at(-1) === "assistant: Reply: Four");
    assert.deepEqual(app.messages().filter((m) => m.startsWith("user")), ["user: Long story", "user: Two", "user: Three", "user: Four"]);
  }));

/** The cloud with a fault (500) in the reads that `broken` names, as long as `left` lasts. `asked`: how often one of them came. */
const faulty = (p, broken) => {
  const fault = { left: Infinity, asked: 0 };
  fault.fetch = async (url, init) => {
    if ((init?.method ?? "GET") !== "GET" || !broken.test(String(url))) return p.fetch(url, init);
    fault.asked++;
    return fault.left-- > 0 ? Response.json({ error: { code: "internal_error", message: "raw server words" } }, { status: 500 }) : p.fetch(url, init);
  };
  return fault;
};

for (const [what, path] of [["its events", "/events"], ["the task itself", ""]])
  test(`one server error for ${what} while a chat loads: it loads by itself and is connected`, () =>
    run({}, async (p) => {
      const id = await p.start("Long story");
      const fault = faulty(p, new RegExp(`/v1/tasks/${id}${path}(\\?|$)`));
      fault.left = 1;
      const toasts = [];
      const stop = app.useStore.subscribe((now) => now.toast && toasts.push(now.toast));
      try {
        await app.open(p.endpoint, fault.fetch);
        await until("there", () => s().views[app.sessionOf(s().selectedWorkspace)]?.loaded);
        assert.equal(app.messages().length, 2);
        assert.ok(fault.left < 0, "it was refused, and asked for again");
        assert.doesNotMatch(main(), /can't read|couldn't be loaded/);
        // The stream runs: what another device writes arrives.
        await p.call("POST", `/tasks/${id}/messages`, { prompt: "Two" });
        await until("live", () => app.messages().at(-1) === "assistant: Reply: Two");
        assert.deepEqual(toasts, []);
      } finally {
        stop();
      }
    }));

test("a chat that always gets a server error is asked for four more times, then only by hand", () =>
  run({}, async (p) => {
    await p.start("Broken row");
    const fault = faulty(p, /\/events/);
    await app.open(p.endpoint, fault.fetch);
    await until("told", () => /can't read this chat's history right now/.test(main()));
    assert.ok(button("Try again", $("main")));
    const given = async () => {
      await until("given up", () => /This chat couldn't be loaded/.test(main()));
      await settle(150);
      assert.match(main(), /This chat couldn't be loaded/);
      assert.doesNotMatch(main(), /raw server words|internal_error/);
      assert.equal(s().toast, null, "no raw error");
    };
    await given();
    // The history and the connection fail together, with one read: that is one try.
    assert.equal(fault.asked, 1 + 4);
    // The user's own try starts a new row.
    await click(button("Try again", $("main")));
    await given();
    assert.equal(fault.asked, 2 * (1 + 4));
    fault.left = 0;
    await click(button("Try again", $("main")));
    await until("there", () => app.messages().length === 2);
  }));

test("an archive that can't be read is asked for without an end, and a server error after it still has its own tries", () =>
  run({}, async (p) => {
    await p.start("Long story");
    p.archive.unavailable = true;
    const fault = faulty(p, /\/events/);
    fault.left = 0;
    await app.open(p.endpoint, fault.fetch);
    await until("asked more than four times", () => fault.asked > 7);
    assert.match(main(), /can't read this chat's history right now/);
    p.archive.unavailable = false;
    fault.left = 2;
    await until("there", () => app.messages().length === 2);
  }));

test("a chat with a server error is not asked for while another one is open", () =>
  run({}, async (p) => {
    await p.start("Whole");
    const id = await p.start("Broken row");
    const fault = faulty(p, new RegExp(`/v1/tasks/${id}/events`));
    const { historyRetryMs } = await app.load("/src/lib/store.ts");
    const pauses = historyRetryMs.splice(0, Infinity, 300);
    try {
      await app.open(p.endpoint, fault.fetch);
      await until("told", () => /can't read this chat's history right now/.test(main()));
      await app.openChat("Whole");
      const { asked } = fault;
      await settle(700);
      assert.equal(fault.asked, asked);
      // Opened again, it is asked for at once.
      fault.left = 0;
      await app.openChat("Broken row");
      assert.equal(app.messages().length, 2);
    } finally {
      historyRetryMs.splice(0, Infinity, ...pauses);
    }
  }));

test("a chat that can't be loaded for another reason can be asked for again by hand", () =>
  run({}, async (p) => {
    await p.start("Broken line");
    let down = true;
    await app.open(p.endpoint, async (url, init) => {
      if (down && String(url).includes("/events")) throw new TypeError("Failed to fetch");
      return p.fetch(url, init);
    });
    await until("told", () => /This chat couldn't be loaded/.test(main()));
    down = false;
    await click(button("Try again", $("main")));
    await until("there", () => app.messages().length === 2);
  }));

test("without its sandbox a task shows the newest saved diff, read-only", () =>
  run({}, async (p) => {
    const id = await p.start("Greet by name");
    await app.open(p.endpoint, p.fetch);
    await app.openChat("Greet by name");
    let panel = await openPanel();
    assert.match(panel(), /2 changed files · b{12}/);
    assert.ok(button("Commit changes"));
    await click($('[aria-label="Hide changes and terminal"]'));

    const newest = "diff --git a/notes/über uns.md b/notes/über uns.md\nnew file mode 100644\n--- /dev/null\n+++ b/notes/über uns.md\n@@ -0,0 +1,3 @@\n+one\n+++ two\n+--- three\n";
    p.saveChanges(p.tasks.get(id), newest);
    // The runner's own diff has no new files; it is never taken for the whole one.
    p.tasks.get(id).artifacts.push({ ...p.tasks.get(id).artifacts[0], name: `${crypto.randomUUID()}.diff`, createdAt: "2027-01-01T00:00:00.000Z" });
    p.endSandbox(id);
    panel = await openPanel();
    await until("saved", () => /saved diff/.test(panel()));
    assert.match(panel(), /1 changed file · saved diff/);
    assert.match(panel(), /Saved at .*, after the agent had finished\. ?The task's sandbox has ended/);
    assert.ok(!button("Commit changes") && !button("Create PR"));
    assert.deepEqual(s().diffStats[id], { files: 1, add: 3, del: 0 });
    assert.ok(!$("#workspace-details [role=alert]"));
  }));

test("a saved diff that is older, missing or not what the cloud recorded is said to be so", () =>
  run({ features: { savedChanges: true } }, async (p) => {
    const id = await p.start("One");
    const task = p.tasks.get(id);
    await p.call("POST", `/tasks/${id}/messages`, { prompt: "Two" });
    task.artifacts.pop();
    p.endSandbox(id);
    await app.open(p.endpoint, p.fetch);
    let panel = await openPanel();
    await until("saved", () => /Saved at .*, after an earlier message\. Later changes are not in it/.test(panel()));
    const [kept] = task.artifacts;
    for (const [artifacts, expected] of [
      [[{ ...kept, sha256: "0".repeat(64) }], /The changes can't be shown right now\. Try again in a moment\./],
      [[], /The task's sandbox has ended\. No changed files were saved in this task\. Pushed branches are on GitHub\./],
    ]) {
      task.artifacts = artifacts;
      await click($('[aria-label="Refresh cloud review"]'));
      await until(String(expected), () => expected.test(panel()));
    }
  }));

test("a chat whose repository the account lost can be read, and only read", () =>
  run({}, async (p) => {
    const id = await p.start("Old work");
    p.repositories.length = 0;
    p.requests.length = 0;
    await app.open(p.endpoint, p.fetch);
    assert.deepEqual(app.titles(), ["Old work"]);
    await until("read", () => app.messages().length === 2);
    assert.match(main(), /Your account no longer has access to this chat's repository\. You can read the chat, but not change it\./);
    assert.ok(!$("[data-composer]"));
    assert.match(text($("aside")), /Repository not connected/);
    assert.ok(![...doc.querySelectorAll("button")].some((b) => /^New workspace|^Archive workspace|^Remove repository/.test(b.title + (b.getAttribute("aria-label") ?? ""))));
    assert.equal($('[aria-label="New chat"]').disabled, true);
    const why = "No access to this chat's repository";
    assert.deepEqual(await contextMenu("Old work"), [["Mark as unread", false], [`Rename…${why}`, true], [`Archive${why}`, true], ["Delete chat", false]]);
    await click($('header [aria-label^="Chat options"]'));
    const items = [...doc.querySelectorAll("[role=menuitem]")];
    assert.deepEqual(items.map((i) => i.getAttribute("aria-disabled")), ["true", "true", "false"]);
    const blocked = items.slice(0, 2);
    assert.deepEqual(blocked.map((i) => doc.getElementById(i.getAttribute("aria-describedby"))?.textContent), [why, why]);
    for (const item of blocked) await click(item);
    for (const act_ of [() => actions.renameWorkspace(id, "New"), () => actions.archiveWorkspace(id), () => actions.newRelatedChat(id, "sibling"), () => actions.createWorkspace(fake.FAKE_REPO.id)]) {
      app.useStore.setState({ toast: null });
      await act(act_);
      assert.match(s().toast.text, /no longer has access/);
    }
    assert.deepEqual(writes(p), [], "nothing was even tried");
    // The diff was saved, so it can be read too.
    const panel = await openPanel();
    await until("saved", () => /2 changed files · saved diff/.test(panel()));
    assert.match(panel(), /No access to this chat's repository, so its files can't be changed here/);
    assert.deepEqual(writes(p), []);

    // Connected again: everything is back.
    p.repositories.push(fake.FAKE_REPO);
    await app.look();
    await until("back", () => $("[data-composer]"));
    assert.match(text($("aside")), /octo\/hello/);
    await app.send("Go on");
    assert.equal(app.messages().at(-1), "assistant: Reply: Go on");
  }));

/** Home's archived chats, and the row of one of them. */
const archivedRow = async (title) => {
  await act(async () => actions.openHome());
  await click([...doc.querySelectorAll("main header button")].find((b) => /^Archived/.test(b.textContent)));
  let row;
  await until(title, () => (row = $(`main [aria-label="Chat options: ${title}"]`)?.parentElement.parentElement));
  return row;
};
const readArchived = async (title) => {
  await click(button("Open", await archivedRow(title)));
  await until("read", () => s().page === "workspace" && app.messages().length >= 2);
};

test("an archived chat opens read-only straight from the cloud, and goes on once it is restored", () =>
  run({ retentionDays: null }, async (p) => {
    const id = await p.start("Old work");
    await p.start("New work");
    await p.call("POST", `/tasks/${id}/archive`, {});
    p.requests.length = 0;
    await app.open(p.endpoint, p.fetch);
    assert.deepEqual(app.titles(), ["New work"]);
    assert.ok(button("Restore", await archivedRow("Old work")));
    await readArchived("Old work");
    assert.deepEqual(app.messages(), ["user: Old work", "assistant: Done: Old work"]);
    assert.match(main(), /This chat is archived\. You can read it here, but not continue it\./);
    assert.ok(!$("[data-composer]"));
    assert.equal($('[aria-label="New chat"]').disabled, true);
    const listed = [...doc.querySelectorAll("[data-repo-id] [role=button]")].map(text);
    assert.ok(listed.length === 1 && /New work/.test(listed[0]), "it is still not in the list");
    const panel = await openPanel();
    await until("saved", () => /saved diff/.test(panel()));
    assert.match(panel(), /This chat is archived, so its files can't be changed here/);
    await click($('header [aria-label^="Chat options"]'));
    assert.deepEqual([...doc.querySelectorAll("[role=menuitem]")].map((i) => [text(i), i.getAttribute("aria-disabled")]), [["Rename…", "false"], ["Delete chat", "false"]]);
    await click($('header [aria-label^="Chat options"]'));
    // Neither the list's next look nor another chat's turn takes it away.
    await app.look();
    assert.equal(s().selectedWorkspace, id);
    assert.deepEqual(writes(p), []);

    await click(button("Restore", $("main [role=note]").closest("main")));
    await until("back", () => $("[data-composer]"));
    assert.equal(writes(p)[0].path, `/v1/tasks/${id}/restore`);
    assert.equal(doc.querySelectorAll("[data-repo-id] [role=button]").length, 2);
    await app.send("Go on");
    assert.equal(app.messages().at(-1), "assistant: Reply: Go on");
  }));

test("an archived chat still says that one turn had too much output, and keeps what was stored", () =>
  run({ retentionDays: null, launch: () => "keeps-running" }, async (p) => {
    const id = await p.start("Long work");
    p.say(id, "The first part");
    p.emit(id, "interrupted", { code: "turn_log_limit", message: "raw" });
    p.tasks.get(id).availabilityReason = "turn_log_limit";
    p.emit(id, "status", { status: "interrupted", reason: "sandbox_released" });
    p.tasks.get(id).sandboxDeleted = true;
    await p.call("POST", `/tasks/${id}/archive`, {});
    await app.open(p.endpoint, p.fetch);
    await readArchived("Long work");
    assert.deepEqual(app.messages().slice(0, 2), ["user: Long work", "assistant: The first part"]);
    const said = s().views[app.sessionOf(s().selectedWorkspace)].transcript.items.filter((it) => it.kind === "error");
    assert.deepEqual(said.map((it) => [it.failure.code, it.text]), [["turn_log_limit", "This task stopped because one turn produced more output than Suneiro Cloud can store. Its work up to then may be incomplete. Start a new task, and ask for shorter output or smaller steps."]], "said once");
    assert.match(main(), /its cloud workspace has ended, so it can't be restored\. You can still read it\./);
  }));

test("restore is offered only where the cloud allows it; reading and deleting stay", () =>
  run({ retentionDays: null, launch: (body) => (body.prompt === "Failed" ? "turn-fails" : undefined) }, async (p) => {
    const ids = {};
    for (const title of ["Ended", "Failed", "Refused", "Lost"]) {
      ids[title] = await p.start(title, title === "Lost" ? (p.repositories.push({ ...fake.FAKE_REPO, id: "github_43", label: "octo/lost", url: "https://github.com/octo/lost" }), "github_43") : undefined);
      await p.call("POST", `/tasks/${ids[title]}/archive`, {});
    }
    p.endSandbox(ids.Ended);
    // Phantom gave this sandbox back and says so nowhere.
    p.tasks.get(ids.Refused).sandboxDeleted = true;
    p.repositories.pop();
    await app.open(p.endpoint, p.fetch);
    for (const [title, offered] of Object.entries({ Ended: false, Failed: false, Refused: true, Lost: false })) assert.equal(!!button("Restore", await archivedRow(title)), offered, title);

    await readArchived("Ended");
    assert.match(main(), /This chat is archived, and its cloud workspace has ended, so it can't be restored\. You can still read it\./);
    assert.ok(!button("Restore", $("main")) && !$("[data-composer]"));

    await readArchived("Lost");
    assert.match(main(), /no longer has access to this chat's repository.*Once the repository is connected again, you can restore it/);
    assert.ok(!button("Restore", $("main")));
    await click($('header [aria-label^="Chat options"]'));
    assert.deepEqual([...doc.querySelectorAll("[role=menuitem]")].map((i) => i.getAttribute("aria-disabled")), ["true", "false"]);
    await click($('header [aria-label^="Chat options"]'));

    await readArchived("Refused");
    await click(button("Restore", $("main")));
    await until("told", () => /it can't be restored/.test(main()));
    assert.equal(s().toast.text, "This chat is archived, and its cloud workspace has ended, so it can't be restored. You can still read it.");
    assert.ok(!button("Restore", $("main")));
    assert.equal(app.messages().length, 2);
    assert.ok(!button("Restore", await archivedRow("Refused")));

    await readArchived("Ended");
    await click($('header [aria-label^="Chat options"]'));
    await click([...doc.querySelectorAll("[role=menuitem]")].at(-1));
    await click(button("Delete chat", $("[role=alertdialog]")));
    await until("deleted", () => p.tasks.get(ids.Ended).status === "expired" && s().page === "home");
    assert.ok(!s().workspaces.some((w) => w.id === ids.Ended));
  }));

test("a chat is renamed from its menu, without a right click, also an archived one in Home", () =>
  run({ retentionDays: null }, async (p) => {
    const id = await p.start("Fix the login");
    const old = await p.start("Old work");
    await p.call("POST", `/tasks/${old}/archive`, {});
    await app.open(p.endpoint, p.fetch);
    const rename = async (within, title, key = "Enter") => {
      await click(within.querySelector("[aria-haspopup=menu]"));
      await click([...doc.querySelectorAll("[role=menuitem]")].find((i) => text(i) === "Rename…"));
      const field = $('main input[aria-label="Title"]');
      assert.ok(doc.activeElement === field);
      await act(async () => {
        Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value").set.call(field, title);
        field.dispatchEvent(new win.Event("input", { bubbles: true }));
      });
      await act(async () => void field.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true })));
      assert.ok(!$('main input[aria-label="Title"]'));
    };
    await app.openChat("Fix the login");
    await rename($("main header"), "Not this", "Escape");
    await rename($("main header"), "Login");
    await until("stored", () => p.tasks.get(id).title === "Login");
    assert.match(text($("main header")), /^Login/);
    await rename(await archivedRow("Old work"), "Older work");
    await until("stored", () => p.tasks.get(old).title === "Older work");
    await archivedRow("Older work");
    assert.equal(writes(p).filter((r) => r.method === "PATCH").length, 2);
  }));

test("the repository is lost while the chat is open: the refusal says why, and the unsent text stays", () =>
  run({}, async (p) => {
    await app.open(p.endpoint, p.fetch);
    const id = await app.newChat("Start");
    p.repositories.length = 0;
    await act(() => actions.send(app.sessionOf(id), "One more thing"));
    await until("told", () => /no longer has access/.test(main()));
    assert.match(main(), /One more thing ?Not sent\. Your account no longer has access to this repository\./);
    assert.ok(!app.button("Try again", $("main")) && !app.button("Edit", $("main")), "it can only be read");
    assert.equal(app.messages().length, 2);
    assert.deepEqual(app.titles(), ["Start"]);
    assert.match(text($("aside")), /octo\/hello/, "the name it had is still known in this tab");
  }));

// ---- Deleting a chat whose repository the account lost: it is still the user's ----

/** The account has another repository now, and no longer that of the chats. */
const lose = (p) => void p.repositories.splice(0, Infinity, { ...fake.FAKE_REPO, id: "github_43", label: "octo/other", url: "https://github.com/octo/other" });
const dialog = () => $("[role=alertdialog]");
const deletions = (p) => p.requests.filter((r) => r.method === "DELETE");
const listed = (id) => s().workspaces.some((w) => w.id === id);
/** "Delete chat" in the menu of `within`. */
const deleteItem = async (within) => {
  await click(within.querySelector("[aria-haspopup=menu]"));
  return [...doc.querySelectorAll("[role=menuitem]")].find((i) => text(i).startsWith("Delete chat"));
};
const offered = (item) => assert.ok(!item.disabled && item.getAttribute("aria-disabled") !== "true", `it is offered, not: ${text(item)}`);
const WAIT = "A turn is still running. Wait until it has finished, then delete the chat.";

for (const [place, find] of Object.entries({
  "its header": () => deleteItem($("main header")),
  "Home, archived": async () => deleteItem(await archivedRow("Old work")),
  "the sidebar": async () => (await rightClick("Old work")).find((b) => text(b).startsWith("Delete chat")),
}))
  test(`without its repository a chat is deleted from ${place}`, () =>
    run({ retentionDays: null }, async (p) => {
      const id = await p.start("Old work");
      const archived = place === "Home, archived";
      if (archived) await p.call("POST", `/tasks/${id}/archive`, {});
      lose(p);
      await app.open(p.endpoint, p.fetch);
      const shown = () => (archived ? !!$('main [aria-label="Chat options: Old work"]') : listed(id));
      const item = await find();
      offered(item);
      if (!archived) assert.match(main(), /You can still delete/);
      await click(item);
      assert.match(text(dialog()), /Delete this chat\?.*Old work/);
      assert.deepEqual(deletions(p), [], "it asks first");
      let answer;
      p.deletion.hold = new Promise((r) => (answer = r));
      await click(button("Delete chat", dialog()));
      await settle(20);
      assert.ok(shown(), "still there while the cloud works on it");
      answer();
      await until("gone", () => !shown());
      assert.deepEqual(deletions(p).map((r) => [r.path, r.body]), [[`/v1/tasks/${id}`, { confirm: id }]]);
      assert.equal(p.tasks.get(id).status, "expired");
      assert.equal(s().toast.text, "Chat deleted.");
    }));

test("without its repository a turn can't be stopped: the menu says to wait", () =>
  run({ launch: () => "keeps-running" }, async (p) => {
    const id = await p.start("Old work");
    lose(p);
    await app.open(p.endpoint, p.fetch);
    await until("running", () => s().views[id].state === "running");
    const item = await deleteItem($("main header"));
    assert.equal(item.getAttribute("aria-disabled"), "true");
    assert.equal(doc.getElementById(item.getAttribute("aria-describedby")).textContent, WAIT);
    await click(item);
    assert.ok(!dialog());
    assert.deepEqual(deletions(p), []);
    assert.ok(listed(id));
  }));

test("without its repository, a turn this page doesn't know of: the cloud's refusal says to wait", () =>
  run({ launch: (body) => (body.prompt === "Old work" ? "keeps-running" : undefined) }, async (p) => {
    const id = await p.start("Old work");
    await p.start("New work");
    lose(p);
    await app.open(p.endpoint, p.fetch);
    await act(async () => actions.openHome());
    let row;
    await until("listed", () => (row = $('main [aria-label="Chat options: Old work"]')?.parentElement.parentElement));
    assert.equal(s().views[id].state, "disconnected", "not opened since the page was loaded");
    const item = await deleteItem(row);
    offered(item);
    await click(item);
    await click(button("Delete chat", dialog()));
    await until("refused", () => text(dialog().querySelector("[role=alert]")));
    assert.equal(text(dialog().querySelector("[role=alert]")), WAIT);
    assert.ok(listed(id));
    assert.equal(deletions(p).length, 1);
  }));

for (const [what, options] of Object.entries({ "it still reads the chat": { deleteNeedsRepository: true }, "it answers 404 to everything": { legacy: true } }))
  test(`an older cloud doesn't delete without the repository, and nobody says that it did: ${what}`, () =>
    run(options, async (p) => {
      const id = await p.start("Old work");
      await app.open(p.endpoint, p.fetch);
      await until("read", () => app.messages().length === 2);
      lose(p);
      await app.look();
      await until("read-only", () => !$("[data-composer]"));
      const said = [];
      const stop = app.useStore.subscribe((now) => said.push(now.toast?.text));
      const item = await deleteItem($("main header"));
      offered(item);
      await click(item);
      await click(button("Delete chat", dialog()));
      await until("answered", () => !dialog() || text(dialog().querySelector("[role=alert]")));
      assert.equal(text(dialog()?.querySelector("[role=alert]")), "Suneiro Cloud didn't delete this chat: your account no longer has access to this chat's repository. The chat is still in your list. Connect the repository again, then retry.");
      assert.ok(listed(id));
      assert.equal(deletions(p).length, 1);
      // Asked again by hand: one more, and none by itself.
      await click(button("Try again", dialog()));
      await until("asked again", () => deletions(p).length === 2);
      await settle(40);
      stop();
      assert.equal(deletions(p).length, 2);
      assert.ok(listed(id));
      assert.ok(!said.includes("Chat deleted."), said.join());
    }));

test("without the repository, a 404 for a chat that was deleted on another device meanwhile: it leaves the list", () =>
  run({ deleteNeedsRepository: true }, async (p) => {
    const id = await p.start("Old work");
    lose(p);
    await app.open(p.endpoint, p.fetch);
    await until("read", () => app.messages().length === 2);
    // Without an event, so that this page can't know it yet.
    Object.assign(p.tasks.get(id), { status: "expired", retentionUntil: Date.now() });
    const item = await deleteItem($("main header"));
    offered(item);
    await click(item);
    await click(button("Delete chat", dialog()));
    await until("gone", () => !listed(id));
    assert.equal(deletions(p).length, 1);
    assert.equal(s().toast.text, "Chat deleted.");
  }));

for (const way of ["the list", "the chat's own stream"])
  test(`archived elsewhere while it is open, as ${way} says: it stays open and turns read-only, with the unsent text`, () =>
    run({ retentionDays: null }, async (p) => {
      const id = await p.start("Old work");
      await p.start("New work");
      // For the list to be the first to say it, the stream says nothing.
      await app.open(p.endpoint, (url, init) =>
        way === "the list" && init?.headers?.Accept === "text/event-stream" ? new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted")))) : p.fetch(url, init),
      );
      await app.openChat("Old work");
      await until("connected", () => $("textarea[data-composer]") && s().views[id].cloudConnection?.connected);
      await act(async () => {
        actions.setDraft(id, "Half a thought");
        $("textarea[data-composer]").focus();
      });
      assert.ok(doc.activeElement === $("textarea[data-composer]"));
      await p.call("POST", `/tasks/${id}/archive`, {});
      p.requests.length = 0;
      if (way === "the list") await app.look();
      await until("noticed", () => s().selectedWorkspace !== id || s().workspaces.find((w) => w.id === id)?.status === "archived");
      await settle(20);
      assert.equal(s().selectedWorkspace, id, "the chat the user is in stays open");
      assert.ok(!$("[data-composer]"), "nothing to type into");
      assert.ok(!doc.activeElement?.matches?.("[data-composer]"));
      assert.match(main(), /Not sent:Half a thought/);
      assert.match(main(), /This chat is archived\. You can read it here/);
      assert.ok(button("Restore", $("main")));
      const rows = [...doc.querySelectorAll("[data-repo-id] [role=button]")].map(text);
      assert.ok(rows.length === 1 && /New work/.test(rows[0]), rows.join());
      assert.deepEqual(writes(p), []);

      await p.call("POST", `/tasks/${id}/restore`, {});
      await app.look();
      await until("back", () => $("textarea[data-composer]"));
      assert.equal(s().selectedWorkspace, id);
      assert.equal($("textarea[data-composer]").value, "Half a thought");
    }));

test("today's cloud has none of this: its own order, titles from the first message, no rename, nothing asked for", { timeout: 60_000 }, () =>
  run({ legacy: true }, async (p) => {
    for (let i = 0; i < 120; i++) await p.start(`Chat ${i}`);
    await app.open(p.endpoint, p.fetch);
    assert.equal(s().workspaces.length, 120, "both pages");
    const newest = [...p.tasks.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    assert.deepEqual(s().workspaces.map((w) => w.id), newest.map((t) => t.id));
    // It sends no title, so an unopened chat has only its number.
    assert.equal(s().workspaces.at(-1).title, "");
    await until("named by its first message", () => app.titles()[0] === "Chat 119");
    const id = await app.newChat("Fix the login\nplease");
    assert.equal(app.titles()[0], "Fix the login");
    assert.ok(!(await contextMenu("Fix the login")).some(([label]) => label.startsWith("Rename")));
    const task = [...p.tasks.values()].at(-1);
    p.endSandbox(task.id);
    const panel = await openPanel();
    await until("one plain sentence", () => panel().includes("The changes can't be shown right now. Try again in a moment."));
    assert.doesNotMatch(panel(), /workspace_unavailable/);
    await app.look();
    assert.equal(s().workspaces.find((w) => w.id === id).title, "Fix the login");
    assert.ok(!p.requests.some((r) => r.method === "PATCH" || r.path.includes("/artifacts")));
  }));

test("the browser keeps no message, title, file name or diff of a Cloud chat", () =>
  run({}, async (p) => {
    await app.open(p.endpoint, p.fetch);
    const id = await app.newChat("Secret launch plan");
    await act(() => actions.renameWorkspace(id, "Secret name"));
    await openPanel();
    await act(async () => actions.setDraft(app.sessionOf(id), "Unsent words"));
    await act(() => api.cloudKeepDrafts(true));
    const billing = await app.load("/src/lib/web/billing.ts");
    billing.browser.assign = () => {};
    await act(() => billing.openPasswordPage());
    assert.match(app.stored(), /Unsent words/, "what was not sent exists only here");
    assert.doesNotMatch(app.stored(), /Secret|Done:|hello\.ts|diff --git/);
  }));

test("the desktop keeps its order and titles", async () => {
  const { createServer } = await import("vite");
  const server = await createServer({ root: fileURLToPath(new URL("../..", import.meta.url)), logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
  try {
    const [store, { setTransport }] = await Promise.all(["/src/lib/store.ts", "/src/lib/transport.ts"].map((path) => server.ssrLoadModule(path)));
    const ws = (id, createdAt, lastActivityAt) => ({ id, repoId: "r", name: id, branch: "b", baseBranch: "main", path: `phantom://${id}`, status: "ready", createdAt, title: id, archivedAt: null, unread: false, lastActivityAt });
    const calls = [];
    setTransport({
      kind: "tauri",
      subscribe: async () => {},
      stream: async () => {},
      invoke: async (command, args) => {
        calls.push(command);
        if (command === "rename_workspace") throw new Error(`no: ${args.title}`);
      },
    });
    const { useStore, canRename, repositoryLost, actions: desktop } = store;
    useStore.setState({ ready: true, workspaces: [ws("a", 1, 9), ws("b", 2)], repos: [{ id: "r", name: "r", path: "", defaultBranch: "main", unavailable: true }] });
    assert.equal(canRename(useStore.getState(), ws("a", 1)), true);
    assert.equal(repositoryLost(useStore.getState(), "r"), false);
    await desktop.renameWorkspace("a", "Mine");
    assert.deepEqual(useStore.getState().workspaces.map((w) => w.title), ["Mine", "b"]);
    assert.deepEqual(calls.at(-1), "rename_workspace");
  } finally {
    await server.close();
  }
});

