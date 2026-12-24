import assert from "node:assert/strict";
import test from "node:test";
import { FAKE_KEY, FAKE_REPO, REVISION } from "./fakePhantom.ts";
import { APP, browserTest, inApp, notice, refusal, settled, signInPage } from "./webAccounts.mjs";
import { page } from "./webPage.mjs";

// Web: the open task is in the address. Through boot.ts and main.tsx, with the app's own store, a tab's history that
// lasts over its pages, and the in-memory cloud. An answer that has to come late is held back by the test.
const MISSING = "We couldn't find this task";
const WHY = "It may have been deleted, or it belongs to another account.";
const LOOKING = "Looking for this task…";
const UNREACHABLE = "Suneiro Cloud can't be reached right now.";
const TO_OPEN = "Sign in to open this task.";
const NOBODYS = "0b6e4a52-3f7c-4f0e-9a51-000000000001";
/** Root's own task (fakeRoot.ts). */
const ROOTS = "00000000-0000-4000-9000-000000000001";

const LIST = "/v1/tasks";
const events = (id) => `${LIST}/${id}/events`;
/** What the real GitHub says about the public repository; the cloud's fake knows only the repository itself. */
const github = (path) => (/^\/repos\/octo\/hello\/commits\//.test(path) ? Response.json({ sha: REVISION }) : undefined);

/** A task of `account`, started on another device. */
async function make(b, prompt, account = "user_a") {
  const cloud = b.cloudOf(account);
  const response = await cloud.fetch(`${cloud.endpoint}${LIST}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() },
    body: JSON.stringify({ source: { repositoryId: FAKE_REPO.id, revision: REVISION }, agent: { family: "claude" }, prompt }),
  });
  assert.ok(response.ok);
  return (await response.json()).task.id;
}
const archive = (b, id, account = "user_a") => {
  const cloud = b.cloudOf(account);
  return cloud.fetch(`${cloud.endpoint}${LIST}/${id}/archive`, { method: "POST", headers: { Authorization: `Bearer ${FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() }, body: "{}" });
};

/** The page of now, with its store. `path`: null loads the entry the tab is on. */
async function load(b, tab, path) {
  b.requests.length = 0;
  b.answer = b.answer.held ? b.answer : github;
  const p = await b.visit(tab, path === null ? null : new URL(path, APP).href);
  const [{ actions, useStore }, { api }] = await Promise.all(["/src/lib/store.ts", "/src/lib/api.ts"].map((m) => p.server.ssrLoadModule(m)));
  const t = {
    p, tab, actions, api,
    h: b.historyOf(tab),
    s: () => useStore.getState(),
    path: () => p.href().replace(/^https:\/\/app\.test/, ""),
    main: () => p.doc.querySelector("main")?.textContent.replace(/\s+/g, " ").trim() ?? "",
    /** The task is the open one, and its history was read. */
    shows: (text) =>
      p.until(`"${text}" in the open chat`, () => {
        const s = t.s();
        const view = s.page === "workspace" ? s.views[s.selectedSession[s.selectedWorkspace]] : null;
        return view?.loaded && t.main().includes(text) && JSON.stringify(view.transcript.items).includes(`Done: ${text}`);
      }),
    at: (path) => p.until(`the address ${path}, not ${t.path()}`, () => t.path() === path),
    missing: () => p.until("the page for a missing task", () => t.main().includes(MISSING)),
    /** A row of the sidebar. */
    click(title) {
      const row = [...p.doc.querySelectorAll("aside *, nav *")].findLast((el) => el.textContent.trim() === title);
      assert.ok(row, `${title} is not in the sidebar: ${p.text()}`);
      row.click();
    },
    press(name) {
      const button = p.button(name);
      assert.ok(button, `no button ${name}: ${p.text()}`);
      button.click();
    },
    asked: (path) => b.requests.filter((r) => r.path === path).length,
    /** What a browser does before a page goes. */
    async leaves() {
      p.doc.defaultView.dispatchEvent(new p.doc.defaultView.Event("pagehide"));
      await settled(30);
    },
    module: (m) => p.server.ssrLoadModule(m),
  };
  return t;
}
const signedIn = async (b, tab, path) => {
  const t = await load(b, tab, path);
  await inApp(t.p);
  return t;
};
/** Holds the answer to every request `which` names, until `release`. */
function hold(b, which) {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const h = { asked: 0, release: () => (release(), (b.answer = github)) };
  b.answer = Object.assign(async (path, init) => {
    if (!which(path, init)) return github(path);
    h.asked++;
    await held;
  }, { held: true });
  return h;
}
const down = (which) => Object.assign((path, init) => (which(path, init) ? refusal(503, "storage_pressure") : github(path)), { held: true });
/** Everything the browser keeps of the app: this tab's, for all tabs, and in the tab's history. */
const kept = (b, tab) => [tab, b.local].flatMap((store) => [...Array(store.length)].map((_, i) => `${store.key(i)}=${store.getItem(store.key(i))}`)).join("\n") + JSON.stringify(b.historyOf(tab).entries.filter((e) => e.href.startsWith(APP)));

/** An entry of this page the app doesn't know, as if from before a reload. */
function typed(t, path) {
  const { load } = t.h.now();
  t.h.open(new URL(path, APP).href);
  Object.assign(t.h.now(), { load });
  t.h.onStep();
}

/** A new task with its page open, before its first message. */
async function newTask(t) {
  await t.actions.createWorkspace(t.s().repos[0].id);
  await t.at("/new");
  const workspaceId = t.s().selectedWorkspace;
  return { workspaceId, sessionId: t.s().selectedSession[workspaceId] };
}

// ---- 1 ----

test("1. address to place and back", { timeout: 60_000 }, async () => {
  const p = await page(APP);
  try {
    const { placeOf, pathOf } = await p.server.ssrLoadModule("/src/lib/web/address.ts");
    const id = "0b6e4a52-3f7c-4f0e-9a51-00000000abcd";
    const task = (taskId) => ({ kind: "task", taskId });
    for (const [path, place, back] of [
      ["/", { kind: "start" }, "/"],
      ["/new", { kind: "new" }, "/new"],
      ["/new/", { kind: "new" }, "/new"],
      ["/tasks", { kind: "tasks" }, "/tasks"],
      ["/tasks/", { kind: "tasks" }, "/tasks"],
      [`/tasks/${id}`, task(id), `/tasks/${id}`],
      [`/tasks/${id}/`, task(id), `/tasks/${id}`],
      [`/tasks/${id.toUpperCase()}`, task(id), `/tasks/${id}`],
      ["/tasks/x", task(null), null],
      ["/tasks/%E0%A4%A", task(null), null],
      ["/tasks/%", task(null), null],
      [`/tasks/${id}1`, task(null), null],
      [`/tasks/${id}/events`, task(null), null],
      [`/tasks/1${id}`, task(null), null],
      ["/tasksx", { kind: "start" }, "/"],
      ["/anything/else", { kind: "start" }, "/"],
      ["//evil.test/tasks", { kind: "start" }, "/"],
    ]) {
      assert.deepEqual(placeOf(path), place, path);
      assert.equal(pathOf(place), back, path);
    }
  } finally {
    await p.close();
  }
});

// ---- 2 ----

browserTest("2. two tasks, Settings, Home and the other pages: one entry each, none for the same again", async (b) => {
  b.session = "user_a";
  const [one, two] = [await make(b, "First thing"), await make(b, "Second thing")];
  const t = await signedIn(b, b.tab(), "/");
  await t.shows("Second thing");
  await t.at(`/tasks/${two}`);
  assert.equal(t.h.entries.length, 1, "the first address of a page is a correction");
  const step = async (what, go, path, entries) => {
    go();
    await t.at(path);
    await settled(30);
    assert.deepEqual([t.path(), t.h.entries.length], [path, entries], what);
  };
  await step("the same task", () => t.click("Second thing"), `/tasks/${two}`, 1);
  await step("another task", () => t.click("First thing"), `/tasks/${one}`, 2);
  await t.shows("First thing");
  await step("again", () => t.click("First thing"), `/tasks/${one}`, 2);
  await step("Settings", () => t.actions.openSettings(), "/", 3);
  await step("Settings again", () => t.actions.openSettings(), "/", 3);
  await step("Home", () => t.actions.openHome(), "/tasks", 4);
  await step("Home again", () => t.actions.openHome(), "/tasks", 4);
  await step("Billing", () => t.actions.openBilling(), "/", 5);
  await step("Account", () => t.actions.openAccount(), "/", 6);
  await step("Insights", () => t.actions.openInsights(), "/", 7);
  await step("a task", () => t.click("Second thing"), `/tasks/${two}`, 8);
  // Nothing but the page's name, and no title anywhere.
  assert.deepEqual(t.h.entries.map((e) => e.state?.page ?? null), [null, null, "settings", null, "billing", "account", "insights", null]);
  assert.doesNotMatch(JSON.stringify(t.h.entries), /thing|octo/);
  assert.equal(t.p.doc.title, "");
});

browserTest("2. nothing to open: `/`, and an unknown path or a query does what `/` does", async (b) => {
  b.session = "user_a";
  const empty = await signedIn(b, b.tab(), "/what/is/this");
  await empty.at("/");
  assert.equal(empty.h.entries.length, 1);
  const id = await make(b, "First thing");
  for (const path of ["/what/is/this", "/?utm=1"]) {
    const t = await signedIn(b, b.tab(), path);
    await t.at(`/tasks/${id}`);
    assert.equal(t.h.entries.length, 1, path);
  }
});

browserTest("2. capitals, a slash and a query on a task's address are corrected, and its query means nothing", async (b) => {
  b.session = "user_a";
  const [one] = [await make(b, "First thing"), await make(b, "Second thing")];
  for (const path of [`/tasks/${one.toUpperCase()}`, `/tasks/${one}/`, `/tasks/${one}?checkout=success`, `/tasks/${one}?code=c&state=s#x`]) {
    const t = await signedIn(b, b.tab(), path);
    await t.shows("First thing");
    assert.deepEqual([t.path(), t.h.entries.length], [`/tasks/${one}`, 1], path);
    assert.deepEqual(b.sent, [], "no code was sent");
    assert.ok(!notice(t.p));
  }
});

// ---- 3 ----

for (const [what, end] of [
  ["a running or idle task", async () => {}],
  ["an ended task", async (b, id) => b.cloudOf("user_a").endSandbox(id)],
  ["an archived task", async (b, id) => void (await archive(b, id))],
  ["a task whose repository is lost", async (b) => void b.cloudOf("user_a").repositories.splice(0)],
])
  browserTest(`3. reload on the second task: ${what}`, async (b) => {
    b.session = "user_a";
    const [one, two] = [await make(b, "First thing"), await make(b, "Second thing")];
    await end(b, one);
    // Whichever is the first of the list, it isn't the one in the address.
    const tab = b.tab();
    const first = await signedIn(b, tab, `/tasks/${one}`);
    await first.shows("First thing");
    for (const path of [null, `/tasks/${one}`]) {
      const t = await load(b, tab, path);
      const seen = new Set();
      const watch = new t.p.doc.defaultView.MutationObserver(() => seen.add(t.main().includes("Second thing")));
      watch.observe(t.p.doc.body, { childList: true, subtree: true, characterData: true });
      await t.shows("First thing");
      watch.disconnect();
      assert.equal(t.path(), `/tasks/${one}`);
      assert.ok(!seen.has(true), "the first task of the list didn't flash up");
      await settled(50);
      assert.equal(t.asked(events(two)), 0);
      assert.equal(t.s().selectedSession[one], one);
    }
    assert.deepEqual(b.historyOf(tab).paths(), [`/tasks/${one}`, `/tasks/${one}`]);
  });

browserTest("3. a reload on Home stays there", async (b) => {
  b.session = "user_a";
  const one = await make(b, "First thing");
  const t = await signedIn(b, b.tab(), "/tasks/");
  await t.p.until("Home", () => t.main().startsWith("Workspaces"));
  assert.deepEqual([t.path(), t.h.entries.length], ["/tasks", 1]);
  await settled(50);
  assert.equal(t.asked(events(one)), 0);
});

// ---- 4 ----

browserTest("4. Back and Forward over tasks, Home, Settings and a new task, with its unsent text", async (b) => {
  b.session = "user_a";
  const [one, two] = [await make(b, "First thing"), await make(b, "Second thing")];
  const t = await signedIn(b, b.tab(), `/tasks/${one}`);
  await t.shows("First thing");
  t.actions.setDraft(one, "For the first");
  t.actions.openHome();
  t.actions.openSettings();
  t.click("Second thing");
  await t.shows("Second thing");
  const draft = await newTask(t);
  t.actions.setDraft(draft.sessionId, "For the new one");
  t.actions.openBilling();
  const paths = [`/tasks/${one}`, "/tasks", "/", `/tasks/${two}`, "/new", "/"];
  assert.deepEqual(t.h.paths(), paths);
  const calls = t.h.calls.length;
  const is = [
    () => t.s().page === "workspace" && t.s().selectedWorkspace === one,
    () => t.s().page === "home",
    () => t.s().page === "settings",
    () => t.s().page === "workspace" && t.s().selectedWorkspace === two,
    () => t.s().page === "workspace" && t.s().selectedWorkspace === draft.workspaceId,
    () => t.s().page === "billing",
  ];
  for (const i of [4, 3, 2, 1, 0]) {
    assert.ok(t.h.step(-1));
    await t.p.until(`back to ${paths[i]} (${i})`, is[i]);
  }
  await t.p.until("its text", () => t.p.doc.querySelector("textarea")?.value === "For the first");
  for (const i of [1, 2, 3, 4, 5]) {
    assert.ok(t.h.step(1));
    await t.p.until(`forward to ${paths[i]} (${i})`, is[i]);
  }
  await settled(50);
  assert.deepEqual(t.h.paths(), paths);
  assert.equal(t.h.calls.length, calls, "the browser's own steps write nothing");
  assert.deepEqual([t.s().drafts[one], t.s().drafts[draft.sessionId]], ["For the first", "For the new one"]);
});

browserTest("4. quick steps: a late answer for an address that is left opens nothing and changes none", async (b) => {
  b.session = "user_a";
  const [one, two, late] = [await make(b, "First thing"), await make(b, "Second thing"), await make(b, "Late thing")];
  const tab = b.tab();
  const before = await signedIn(b, tab, `/tasks/${late}`);
  await before.shows("Late thing");
  before.click("First thing");
  before.click("Second thing");
  await before.shows("Second thing");
  // The page after the reload doesn't know that task: it isn't in the list it read.
  const cloud = b.cloudOf("user_a");
  const task = cloud.tasks.get(late);
  cloud.tasks.delete(late);
  const t = await signedIn(b, tab, null);
  await t.shows("Second thing");
  cloud.tasks.set(late, task);
  const paths = t.h.paths();
  assert.deepEqual(paths, [late, one, two].map((id) => `/tasks/${id}`));

  const list = hold(b, (path) => path === LIST);
  t.h.step(-1);
  t.h.step(-1);
  await t.p.until("the question", () => list.asked > 0);
  assert.equal(t.main(), LOOKING);
  assert.equal(t.path(), paths[0]);
  t.h.step(1);
  await t.shows("First thing");
  list.release();
  await t.p.until("the late answer", () => t.s().workspaces.some((w) => w.id === late));
  await settled(50);
  assert.deepEqual([t.s().selectedWorkspace, t.path(), t.h.paths()], [one, paths[1], paths]);
  // Now it is known.
  t.h.step(-1);
  await t.shows("Late thing");
  assert.deepEqual(t.h.paths(), paths);
});

browserTest("4. two clicks: the last one counts, although the first one's answer comes later", async (b) => {
  b.session = "user_a";
  const [one, two, old] = [await make(b, "First thing"), await make(b, "Second thing"), await make(b, "Old thing")];
  await archive(b, old);
  const t = await signedIn(b, b.tab(), `/tasks/${two}`);
  await t.shows("Second thing");
  // An archived chat is looked up first; the answer is held in the app's own call.
  let release;
  const { api } = t;
  const { listAllWorkspaces } = api;
  api.listAllWorkspaces = async () => {
    await new Promise((r) => (release = r));
    return listAllWorkspaces();
  };
  const opening = t.actions.openArchived(old);
  t.click("First thing");
  await t.shows("First thing");
  release();
  await opening;
  await settled(50);
  assert.deepEqual([t.s().selectedWorkspace, t.path(), t.h.entries.length], [one, `/tasks/${one}`, 2]);
  // Alone it opens, to read.
  api.listAllWorkspaces = listAllWorkspaces;
  await t.actions.openArchived(old);
  await t.shows("Old thing");
  assert.deepEqual([t.path(), t.h.entries.length], [`/tasks/${old}`, 3]);
});

// ---- 5 ----

browserTest("5. a task that isn't there: the same page for every reason, and nothing open behind it", async (b) => {
  b.session = "user_a";
  const [one, deleted, gone, old] = [await make(b, "First thing"), await make(b, "Deleted thing"), await make(b, "Erased thing"), await make(b, "Expired thing")];
  const cloud = b.cloudOf("user_a");
  cloud.expire(deleted, false);
  cloud.expire(old);
  cloud.tasks.delete(gone);
  const others = await make(b, "Carl's thing", "user_c");
  const pages = new Set();
  let t;
  for (const [what, id, asks = true] of [["another account's", others], ["never existed", NOBODYS], ["Root's", ROOTS], ["deleted", deleted], ["erased", gone], ["past its time", old], ["not an ID", "x", false], ["not an ID at all", "%E0%A4%A", false], ["something added", `${one}1`, false]]) {
    t = await signedIn(b, b.tab(), `/tasks/${id}`);
    await t.missing();
    await settled(50);
    pages.add(t.p.doc.querySelector("main").innerHTML);
    assert.equal(t.path(), `/tasks/${id}`, what);
    assert.equal(t.h.entries.length, 1);
    assert.ok(id === "x" || !t.p.text().includes(id), what);
    assert.equal(t.asked(LIST), asks ? 3 : 2, `${what}: the cloud is asked for it only if it is an ID`);
    assert.equal(b.requests.filter((r) => r.path.startsWith(`${LIST}/`)).length, 0, what);
    assert.equal(t.p.doc.activeElement?.textContent, MISSING, "the heading has the focus");
  }
  assert.equal(pages.size, 1, "one page for all of them");
  assert.equal(t.main(), `${MISSING}${WHY}Show my tasks`);
  assert.equal(t.p.doc.querySelector("main h1").textContent, MISSING);
  // The sidebar still works.
  t.click("First thing");
  await t.shows("First thing");
  assert.deepEqual([t.path(), t.h.entries.length], [`/tasks/${one}`, 2]);
  t.h.step(-1);
  await t.missing();
  t.click("First thing");
  await t.at(`/tasks/${one}`);
  t.h.step(-1);
  await t.missing();
  t.press("Show my tasks");
  await t.at("/tasks");
  assert.equal(t.h.entries.length, 2);
});

browserTest("5. no answer is not \"not found\": Try again, and the address stays", async (b) => {
  b.session = "user_a";
  await make(b, "First thing");
  const tab = b.tab();
  const t = await signedIn(b, tab, "/");
  // Started elsewhere since then.
  const late = await make(b, "Late thing");
  b.answer = down((path) => path === LIST);
  typed(t, `/tasks/${late}`);
  await t.p.until("that there is no answer", () => t.main().includes(UNREACHABLE));
  assert.doesNotMatch(t.p.text(), /couldn't find/);
  t.press("Try again");
  await settled(50);
  await t.p.until("still none", () => t.main().includes(UNREACHABLE));
  assert.equal(t.path(), `/tasks/${late}`);
  b.answer = github;
  t.press("Try again");
  await t.shows("Late thing");
  assert.deepEqual([t.path(), t.h.entries.length], [`/tasks/${late}`, 2]);

  // The same at the start, where the app itself has nothing to show yet.
  b.answer = down((path) => path === LIST);
  const cold = await load(b, tab, null);
  await cold.p.until("the start's own page", () => cold.p.text().includes(UNREACHABLE));
  assert.equal(cold.path(), `/tasks/${late}`);
  b.answer = github;
  cold.press("Try again");
  await cold.shows("Late thing");
  assert.equal(cold.path(), `/tasks/${late}`);
});

// ---- 6 ----

browserTest("6. the first message turns /new into the task's address, and Back skips the new task", async (b) => {
  b.session = "user_a";
  const one = await make(b, "First thing");
  const t = await signedIn(b, b.tab(), `/tasks/${one}`);
  const { sessionId } = await newTask(t);
  assert.equal(t.h.entries.length, 2);
  const post = hold(b, (path, init) => path === LIST && init.method === "POST");
  const sent = t.actions.send(sessionId, "New thing");
  await t.p.until("the message to leave", () => post.asked === 1);
  assert.equal(t.path(), "/new");
  post.release();
  await sent;
  const id = [...b.cloudOf("user_a").tasks.keys()].at(-1);
  await t.at(`/tasks/${id}`);
  await t.shows("New thing");
  assert.deepEqual(t.h.paths(), [`/tasks/${one}`, `/tasks/${id}`]);
  t.h.step(-1);
  await t.shows("First thing");
  t.h.step(1);
  await t.shows("New thing");
  assert.equal(t.h.entries.length, 2);
  await t.leaves();
  const again = await signedIn(b, t.tab, null);
  await again.shows("New thing");
  assert.equal(again.path(), `/tasks/${id}`);
});

browserTest("6. refused: it stays /new, over a reload too", async (b) => {
  b.session = "user_a";
  const one = await make(b, "First thing");
  const t = await signedIn(b, b.tab(), `/tasks/${one}`);
  const { sessionId } = await newTask(t);
  b.cloudOf("user_a").capacity.refuse = { status: 429, code: "concurrency_limit", message: "internal", details: {} };
  await t.actions.send(sessionId, "New thing");
  assert.equal(t.s().views[sessionId].outgoing.state, "refused");
  assert.deepEqual(t.h.paths(), [`/tasks/${one}`, "/new"]);
  await t.leaves();
  const again = await signedIn(b, t.tab, null);
  await again.p.until("the message", () => again.main().includes("New thing"));
  assert.deepEqual(again.h.paths(), [`/tasks/${one}`, "/new"]);
  assert.equal(again.asked(events(one)), 0);
});

for (const reload of [false, true])
  browserTest(`6. no clear answer, then the cloud turns out to have it${reload ? ", after a reload" : ""}`, async (b) => {
    b.session = "user_a";
    const one = await make(b, "First thing");
    const cloud = b.cloudOf("user_a");
    let t = await signedIn(b, b.tab(), `/tasks/${one}`);
    const { sessionId } = await newTask(t);
    Object.assign(cloud.network, { lose: "answer", noLookup: true });
    await t.actions.send(sessionId, "New thing");
    assert.equal(t.s().views[sessionId].outgoing.state, "unsure");
    assert.equal(t.path(), "/new");
    const id = [...cloud.tasks.keys()].at(-1);
    if (reload) {
      await t.leaves();
      t = await signedIn(b, t.tab, null);
      // The list has it already, and still nobody knows that it is this one.
      await t.p.until("the message", () => t.main().includes("New thing"));
      assert.equal(t.path(), "/new");
    }
    cloud.network.noLookup = false;
    await t.api.cloudRefresh();
    await t.at(`/tasks/${id}`);
    await t.shows("New thing");
    assert.deepEqual(t.h.paths(), [`/tasks/${one}`, `/tasks/${id}`]);
  });

browserTest("6. a reload that finds the message at once opens its task", async (b) => {
  b.session = "user_a";
  const cloud = b.cloudOf("user_a");
  const t = await signedIn(b, b.tab(), "/");
  const { sessionId } = await newTask(t);
  Object.assign(cloud.network, { lose: "answer", noLookup: true });
  await t.actions.send(sessionId, "New thing");
  await t.leaves();
  cloud.network.noLookup = false;
  const [id] = cloud.tasks.keys();
  await make(b, "Newer thing");
  const again = await signedIn(b, t.tab, null);
  await again.shows("New thing");
  assert.deepEqual(again.h.paths(), ["/", `/tasks/${id}`]);
});

browserTest("6. the first read fails after the cloud took the message: the address is the task's, and stays", async (b) => {
  b.session = "user_a";
  const t = await signedIn(b, b.tab(), "/");
  const { sessionId } = await newTask(t);
  b.answer = down((path) => path.startsWith(`${LIST}/`));
  await t.actions.send(sessionId, "New thing");
  const [id] = b.cloudOf("user_a").tasks.keys();
  await t.at(`/tasks/${id}`);
  assert.equal(t.s().views[sessionId].cloudConnection.connected, false);
  await t.actions.reconnectCloud(sessionId).catch(() => {});
  assert.equal(t.path(), `/tasks/${id}`);
  b.answer = github;
  await t.actions.reconnectCloud(sessionId);
  await t.shows("New thing");
  assert.deepEqual(t.h.paths(), ["/", `/tasks/${id}`]);
});

browserTest("6. another task opened before the answer: neither page nor address change, and Back leads to the new one", async (b) => {
  b.session = "user_a";
  const one = await make(b, "First thing");
  const t = await signedIn(b, b.tab(), "/tasks");
  const { sessionId } = await newTask(t);
  const post = hold(b, (path, init) => path === LIST && init.method === "POST");
  const sent = t.actions.send(sessionId, "New thing");
  await t.p.until("the message to leave", () => post.asked === 1);
  t.click("First thing");
  await t.shows("First thing");
  post.release();
  await sent;
  await settled(50);
  const id = [...b.cloudOf("user_a").tasks.keys()].at(-1);
  assert.deepEqual(t.h.paths(), ["/tasks", "/new", `/tasks/${one}`]);
  assert.equal(t.s().selectedWorkspace, one);
  t.h.step(-1);
  await t.shows("New thing");
  assert.deepEqual(t.h.paths(), ["/tasks", `/tasks/${id}`, `/tasks/${one}`]);
});

browserTest("6. a link is opened while the first message is on its way: the list can't say yet that a task is missing", async (b) => {
  b.session = "user_a";
  const t = await signedIn(b, b.tab(), "/");
  const { sessionId } = await newTask(t);
  const late = await make(b, "Late thing");
  const post = hold(b, (path, init) => path === LIST && init.method === "POST");
  const sent = t.actions.send(sessionId, "New thing");
  await t.p.until("the message to leave", () => post.asked === 1);
  typed(t, `/tasks/${late}`);
  await t.p.until("that there is no answer", () => t.main().includes(UNREACHABLE));
  post.release();
  await sent;
  t.press("Try again");
  await t.shows("Late thing");
  assert.equal(t.path(), `/tasks/${late}`);
});

browserTest("6. a reload of /new: the unsent text is back; without any it does what `/` does", async (b) => {
  b.session = "user_a";
  const [one, two] = [await make(b, "First thing"), await make(b, "Second thing")];
  let t = await signedIn(b, b.tab(), `/tasks/${one}`);
  const { sessionId } = await newTask(t);
  t.actions.setDraft(sessionId, "Not sent yet");
  await t.leaves();
  t = await signedIn(b, t.tab, null);
  await t.p.until("the text", () => t.p.doc.querySelector("textarea")?.value === "Not sent yet");
  assert.deepEqual(t.h.paths(), [`/tasks/${one}`, "/new"]);
  assert.doesNotMatch(JSON.stringify(t.h.entries), /Not sent/);

  const bare = await signedIn(b, b.tab(), "/new");
  await bare.at(`/tasks/${two}`);
  assert.equal(bare.h.entries.length, 1);
});

// ---- 7 ----

const PAGES = { "sign in": "Sign in to Suneiro Cloud", "create account": "Create account", "forgot password": "Forgot password?" };
/** Leaves for the hosted page with one of the three buttons: its authorize request. */
async function goes(t, name = "sign in") {
  t.press(PAGES[name]);
  await t.p.until("the hosted page", () => t.p.went());
  const went = new URL(t.p.went());
  const authorize = name === "sign in" ? went : new URL(went.searchParams.get("redirectTo"), went);
  t.h.open(went.href);
  assert.equal(authorize.searchParams.get("redirect_uri"), APP, "the registered address, and nothing else");
  return authorize.href;
}
const noTrace = (b, tab, ...words) => {
  for (const word of ["code-", "access-", "code=", "state=", ...words]) assert.ok(!kept(b, tab).includes(word), `${word} in ${kept(b, tab)}`);
};

for (const name of Object.keys(PAGES))
  browserTest(`7. signed out with a link, ${name}: the task opens after it`, async (b) => {
    const [one] = [await make(b, "First thing"), await make(b, "Second thing")];
    const tab = b.tab();
    const out = await load(b, tab, `/tasks/${one}`);
    await signInPage(out.p);
    assert.ok(out.p.text().includes(TO_OPEN));
    assert.equal(out.path(), `/tasks/${one}`);
    const authorize = await goes(out, name);
    assert.ok(!decodeURIComponent(authorize).includes(one), "the task doesn't pass through the sign-in");
    const t = await signedIn(b, tab, b.signsIn(authorize, "user_a"));
    await t.shows("First thing");
    assert.equal(t.path(), `/tasks/${one}`);
    noTrace(b, tab);
    assert.ok(!tab.getItem("suneiro.webAuth.pending") && !b.local.getItem("suneiro.webAuth.pendingLink"), "gone after one use");
  });

browserTest("7. the email's link in another tab opens the task there, once", async (b) => {
  const [one, two] = [await make(b, "First thing"), await make(b, "Second thing")];
  const first = b.tab();
  const out = await load(b, first, `/tasks/${one}`);
  await signInPage(out.p);
  const authorize = await goes(out, "create account");
  const mail = b.tab();
  const link = b.signsIn(authorize, "user_a");
  const t = await signedIn(b, mail, link);
  await t.shows("First thing");
  assert.deepEqual(t.h.paths(), [`/tasks/${one}`]);
  // The first tab comes back too, too late: its own copy still has the task.
  const later = await signedIn(b, first, b.signsIn(authorize, "user_a"));
  await later.shows("First thing");
  assert.equal(later.path(), `/tasks/${one}`);
  // The link once more, in a third one: nothing is kept for it any more.
  const third = await signedIn(b, b.tab(), link);
  await third.at(`/tasks/${two}`);
});

browserTest("7. cancelled and tried again: the task's address is back, and the next try leads to it", async (b) => {
  const [one] = [await make(b, "First thing"), await make(b, "Second thing")];
  const tab = b.tab();
  let out = await load(b, tab, `/tasks/${one}`);
  await signInPage(out.p);
  const state = new URL(await goes(out)).searchParams.get("state");
  out = await load(b, tab, `/?error=access_denied&state=${state}`);
  await signInPage(out.p);
  await out.p.until("why", () => out.p.text().includes("Sign-in was cancelled or refused."));
  assert.ok(out.p.text().includes(TO_OPEN));
  assert.equal(out.path(), `/tasks/${one}`);
  noTrace(b, tab, "access_denied");
  const t = await signedIn(b, tab, b.signsIn(await goes(out), "user_a"));
  await t.shows("First thing");
  assert.equal(t.path(), `/tasks/${one}`);
});

browserTest("7. a foreign return, and a stored task that isn't an ID, lead nowhere", async (b) => {
  const [, two] = [await make(b, "First thing"), await make(b, "Second thing")];
  const tab = b.tab();
  const out = await load(b, tab, `/tasks/${NOBODYS}`);
  await signInPage(out.p);
  const authorize = await goes(out);
  for (const store of [tab, b.local])
    for (const key of ["suneiro.webAuth.pending", "suneiro.webAuth.pendingLink"]) {
      const value = store.getItem(key);
      if (value) store.setItem(key, value.replaceAll(NOBODYS, "../evil?x="));
    }
  const t = await signedIn(b, tab, b.signsIn(authorize, "user_a"));
  await t.at(`/tasks/${two}`);
});

/** Signs in with a tenant key, whose account the fake keeps as "nobody". */
async function useKey(t) {
  t.press("Use a tenant API key");
  await t.p.until("the field", () => t.p.doc.querySelector("input[type=password]"));
  const input = t.p.doc.querySelector("input[type=password]");
  const { HTMLInputElement, Event } = t.p.doc.defaultView;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, FAKE_KEY);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await t.p.until("the button", () => t.p.button("Use key")?.disabled === false);
  input.closest("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

browserTest("7. a tenant API key, without leaving the page: the task opens too", async (b) => {
  const [one] = [await make(b, "Key's first", "nobody"), await make(b, "Key's second", "nobody")];
  const t = await load(b, b.tab(), `/tasks/${one}`);
  await signInPage(t.p);
  await useKey(t);
  await t.shows("Key's first");
  assert.deepEqual(t.h.paths(), [`/tasks/${one}`]);
  assert.ok(!kept(b, t.tab).includes(FAKE_KEY));
});

browserTest("7. signed out: a query leaves the task's address at once, and without a task the page says nothing of one", async (b) => {
  let t = await load(b, b.tab(), `/tasks/${NOBODYS.toUpperCase()}/?code=c&state=s`);
  await signInPage(t.p);
  assert.ok(t.p.text().includes(TO_OPEN) && !t.p.text().includes(NOBODYS));
  assert.deepEqual([t.h.paths(), b.sent], [[`/tasks/${NOBODYS}`], []]);
  for (const path of ["/tasks", "/tasks/x", "/"]) {
    t = await load(b, b.tab(), path);
    await signInPage(t.p);
    assert.ok(!t.p.text().includes("open this task"), path);
  }
});

// ---- 8 ----

/** A's session ends while a task of A is open. */
async function expiresOn(b, prompt = "Ada's thing") {
  b.session = "user_a";
  const id = await make(b, prompt);
  const t = await signedIn(b, b.tab(), `/tasks/${id}`);
  await t.shows(prompt);
  b.session = null;
  b.ended.add("user_a");
  await t.api.cloudRefresh().catch(() => {});
  await signInPage(t.p);
  return { t, id };
}

browserTest("8. A's session ends on a task and C signs in: C gets the normal start, without a word", async (b) => {
  const { t, id } = await expiresOn(b);
  const carls = await make(b, "Carl's thing", "user_c");
  assert.equal(t.path(), `/tasks/${id}`);
  const authorize = await goes(t);
  assert.ok(!(b.local.getItem("suneiro.webAuth.pendingLink") ?? "").includes(id), "not in the list of all tabs");
  const c = await signedIn(b, t.tab, b.signsIn(authorize, "user_c"));
  await c.shows("Carl's thing");
  assert.equal(c.path(), `/tasks/${carls}`);
  assert.ok(!c.p.text().includes(MISSING) && !c.p.text().includes("Ada's"));
  assert.deepEqual(b.requests.filter((r) => r.path.includes(id)), []);
  // The entry from before is the browser's; nothing else is.
  assert.ok(![...Array(t.tab.length)].some((_, i) => t.tab.getItem(t.tab.key(i)).includes(id)));
});

browserTest("8. A's session ends on a task and A signs in again, also after a cancelled try: the task is back", async (b) => {
  const { t, id } = await expiresOn(b);
  await make(b, "Newer thing");
  const state = new URL(await goes(t)).searchParams.get("state");
  const out = await load(b, t.tab, `/?error=access_denied&state=${state}`);
  await signInPage(out.p);
  const authorize = await goes(out);
  assert.ok(!(b.local.getItem("suneiro.webAuth.pendingLink") ?? "").includes(id), "still A's after the cancelled one");
  b.ended.clear();
  const again = await signedIn(b, t.tab, b.signsIn(authorize, "user_a"));
  await again.shows("Ada's thing");
  assert.equal(again.path(), `/tasks/${id}`);
});

browserTest("8. A's session ends on a task and another account's API key is used in the page", async (b) => {
  const { t, id } = await expiresOn(b);
  b.requests.length = 0;
  await useKey(t);
  await inApp(t.p);
  await t.at("/");
  await settled(100);
  assert.ok(!t.p.text().includes("Ada's"), t.p.text());
  assert.deepEqual(b.requests.filter((r) => r.path.includes(id)), []);
});

browserTest("8. C opens a link of A: C's list, the page for a missing task, and nothing of A", async (b) => {
  const id = await make(b, "Ada's thing");
  await make(b, "Carl's thing", "user_c");
  b.session = "user_c";
  const t = await signedIn(b, b.tab(), `/tasks/${id}`);
  await t.missing();
  assert.ok(t.p.text().includes("Carl's thing"));
  assert.ok(!t.p.text().includes("Ada"));
  assert.ok(!kept(b, t.tab).includes("Ada"));
});

browserTest("8. another tab signs in as C while a task of A is open: this one goes to C's start", async (b) => {
  b.session = "user_a";
  const id = await make(b, "Ada's thing");
  const carls = await make(b, "Carl's thing", "user_c");
  const t = await signedIn(b, b.tab(), `/tasks/${id}`);
  await t.shows("Ada's thing");
  await b.signsInBeside("user_c");
  await t.p.until("the tab loads again", () => t.p.reloads() > 0);
  assert.equal(t.path(), "/");
  const c = await signedIn(b, t.tab, null);
  await c.shows("Carl's thing");
  assert.deepEqual(c.h.paths(), [`/tasks/${carls}`]);
  assert.match(notice(c.p).textContent, /This tab switched to another account/);
  assert.ok(!kept(b, t.tab).includes(id) && !c.p.text().includes("Ada"));
  assert.deepEqual(b.requests.filter((r) => r.path.includes(id)), []);
});

browserTest("8. A signs out: the address is `/`, and no task is remembered", async (b) => {
  b.session = "user_a";
  const [one, two] = [await make(b, "First thing"), await make(b, "Second thing")];
  const t = await signedIn(b, b.tab(), `/tasks/${one}`);
  await t.shows("First thing");
  await t.api.cloudSignOut();
  await signInPage(t.p);
  assert.deepEqual(t.h.paths(), ["/"]);
  assert.ok(!t.p.text().includes(TO_OPEN));
  const authorize = await goes(t);
  assert.ok(!kept(b, t.tab).includes(one));
  const again = await signedIn(b, t.tab, b.signsIn(authorize, "user_a"));
  await again.at(`/tasks/${two}`);
});

browserTest("8. A signs out in another tab: this one names no task either, unless the cloud didn't confirm it", async (b) => {
  b.session = "user_a";
  const one = await make(b, "First thing");
  const t = await signedIn(b, b.tab(), `/tasks/${one}`);
  await t.shows("First thing");
  b.answer = Object.assign((path) => (path === "/v1/web-auth/signout" ? refusal(500, "internal") : github(path)), { held: true });
  await b.signsOutBeside();
  await settled();
  assert.equal(t.path(), `/tasks/${one}`, "the session goes on");
  await t.shows("First thing");
  b.answer = github;
  await b.signsOutBeside();
  await signInPage(t.p);
  await t.at("/");
  await settled();
  assert.ok(!t.p.text().includes(TO_OPEN));
  assert.deepEqual(t.h.paths(), ["/"]);
  assert.ok(!kept(b, t.tab).includes(one));
});

// ---- 9 ----

for (const elsewhere of [false, true])
  browserTest(`9. the open task is deleted ${elsewhere ? "on another device" : "here"}: Home in its place, and an older entry finds nothing`, async (b) => {
    b.session = "user_a";
    const [one, two] = [await make(b, "First thing"), await make(b, "Second thing")];
    const t = await signedIn(b, b.tab(), `/tasks/${one}`);
    await t.shows("First thing");
    t.click("Second thing");
    await t.shows("Second thing");
    t.click("First thing");
    await t.at(`/tasks/${one}`);
    if (elsewhere) {
      b.cloudOf("user_a").expire(one, false);
      await t.api.cloudRefresh();
    } else await t.api.deleteCloudChat(one);
    await t.at("/tasks");
    assert.equal(t.s().page, "home");
    assert.equal(t.p.text().includes("This chat was deleted from Suneiro Cloud."), elsewhere);
    assert.deepEqual(t.h.paths(), [`/tasks/${one}`, `/tasks/${two}`, "/tasks"]);
    t.h.step(-1);
    await t.shows("Second thing");
    t.h.step(-1);
    await t.missing();
    assert.deepEqual(t.h.paths(), [`/tasks/${one}`, `/tasks/${two}`, "/tasks"]);
  });

// ---- 10 ----

/** On a task, with unsent text in another one, off to Stripe. */
async function toStripe(b) {
  b.session = "user_a";
  const cloud = b.cloudOf("user_a");
  Object.assign(cloud.accounts, { billing: true, plan: { ...cloud.accounts.plan, status: "none", entitled: false } });
  const [one, two] = [await make2(b, "First thing"), await make2(b, "Second thing")];
  const t = await signedIn(b, b.tab(), `/tasks/${one}`);
  await t.shows("First thing");
  t.actions.setDraft(two, "Unsent in the second");
  const { openCheckout } = await t.module("/src/lib/web/billing.ts");
  await openCheckout("cloud-pro");
  assert.match(t.p.went(), /^https:\/\/billing\.test\/checkout/);
  await t.leaves();
  t.h.open(t.p.went());
  return { t, one, two };
}
/** A task from before the plan ended. */
async function make2(b, prompt) {
  const { accounts } = b.cloudOf("user_a");
  const { plan } = accounts;
  accounts.plan = undefined;
  const id = await make(b, prompt);
  accounts.plan = plan;
  return id;
}
const planReads = (b) => b.requests.filter((r) => r.path === "/v1/capabilities").length;

for (const query of ["checkout=success", "checkout=canceled", "billing=return"])
  browserTest(`10. back from Stripe with ?${query}: Billing at \`/\`, the task behind it, the text in its own`, async (b) => {
    const { t, one, two } = await toStripe(b);
    const back = await signedIn(b, t.tab, `/?${query}`);
    await back.p.until("Billing", () => back.s().page === "billing" && back.s().selectedWorkspace === one);
    await settled(50);
    assert.deepEqual(back.h.paths().at(-1), "/");
    assert.equal(back.h.entries.length, 3, "no entry of its own");
    assert.equal(back.s().drafts[two], "Unsent in the second");
    back.actions.openSettings(false);
    await back.at(`/tasks/${one}`);
  });

browserTest("10. the browser's Back from Stripe opens the task again, not Billing, and the plan is read", async (b) => {
  const { t, one, two } = await toStripe(b);
  assert.equal(t.h.step(-1), false, "another page load");
  const back = await signedIn(b, t.tab, null);
  await back.shows("First thing");
  await back.p.until("the text", () => back.s().drafts[two] === "Unsent in the second");
  const reads = planReads(b);
  assert.ok(reads > 1, "once for the start, and again for the plan");
  await settled(50);
  assert.deepEqual([back.s().page, back.s().selectedWorkspace, back.path()], ["workspace", one, `/tasks/${one}`]);
});

browserTest("10. a reload while GitHub is open: the address wins, and the new task's text is back", async (b) => {
  b.session = "user_a";
  const [one] = [await make(b, "First thing"), await make(b, "Second thing")];
  const t = await signedIn(b, b.tab(), `/tasks/${one}`);
  await t.shows("First thing");
  const { sessionId, workspaceId } = await newTask(t);
  t.actions.setDraft(sessionId, "Unsent in the new one");
  const { waitForConsent } = await t.module("/src/lib/web/consentReturn.ts");
  const { consentId } = await t.api.cloudBeginRepositoryConnection(["read"], null);
  waitForConsent(consentId, null);
  await t.api.cloudKeepDrafts(true);
  t.click("First thing");
  await t.at(`/tasks/${one}`);
  await t.leaves();
  const back = await signedIn(b, t.tab, null);
  await back.shows("First thing");
  await back.p.until("the text", () => back.s().drafts[sessionId] === "Unsent in the new one");
  await settled(50);
  assert.deepEqual([back.s().selectedWorkspace, back.path()], [one, `/tasks/${one}`]);
  back.h.step(-1);
  await back.p.until("the new task", () => back.s().selectedWorkspace === workspaceId);
  assert.equal(back.path(), "/new");
});

// ---- 11 ----

test("11. the desktop never touches the browser's history, and opens the first workspace", { timeout: 60_000 }, async () => {
  const p = await page(`${APP}tasks/${NOBODYS}`, { mode: "development" });
  try {
    const touched = [];
    Object.defineProperty(globalThis, "history", { value: new Proxy({}, { get: (_, name) => void touched.push(String(name)) }), configurable: true });
    const workspace = (id, name) => ({ id, repoId: "repo", name, branch: name, baseBranch: "main", path: `/x/${id}`, status: "ready", createdAt: 1, title: name, archivedAt: null, unread: false });
    const answers = {
      list_agents: () => [],
      list_repos: () => [{ id: "repo", name: "octo/hello", path: "/x", defaultBranch: "main" }],
      list_workspaces: () => [workspace("w1", "Oslo"), workspace("w2", "Lima")],
      list_sessions: ({ workspaceId }) => [{ id: `chat-${workspaceId}`, workspaceId, agentId: "claude", title: null, parentSessionId: null }],
      get_settings: () => ({ theme: "system", loadout: [], enabledAgents: [] }),
      cloud_account: () => ({ configured: false, connected: false, endpoint: "", subject: null, error: null }),
      chrome_info: () => ({ available: false, extensionUrl: null, status: null }),
      update_status: () => ({ version: null, phase: "none", activity: { agents: 0, workspaces: 0 }, automatic: false }),
    };
    const listed = /^(session_events|usage|detect_agents|recent_projects|supervision_inbox|changed_files|list_all_workspaces|delegation_tasks|accounts)$/;
    (await p.server.ssrLoadModule("/src/lib/transport.ts")).setTransport({ kind: "tauri", subscribe: async () => {}, stream: async () => {}, invoke: async (command, args) => (answers[command] ? answers[command](args ?? {}) : listed.test(command) ? [] : Promise.reject(new Error(`unscripted command ${command}`))) });
    const [{ setPlatform }, { webPlatform }] = await Promise.all(["/src/lib/platform.ts", "/src/lib/web/platformWeb.ts"].map((m) => p.server.ssrLoadModule(m)));
    setPlatform(webPlatform);
    const [{ createElement }, { createRoot }, { App }, { actions, useStore }] = [await import("react"), await import("react-dom/client"), ...(await Promise.all(["/src/App.tsx", "/src/lib/store.ts"].map((m) => p.server.ssrLoadModule(m))))];
    createRoot(p.doc.getElementById("root")).render(createElement(App));
    await p.until("the app", () => p.doc.querySelector("main") && useStore.getState().ready);
    assert.deepEqual([useStore.getState().selectedWorkspace, useStore.getState().page], ["w1", "workspace"]);
    actions.selectWorkspace("w2");
    actions.openHome();
    actions.openSettings();
    actions.selectWorkspace("w1");
    p.doc.defaultView.dispatchEvent(new p.doc.defaultView.Event("popstate"));
    await settled();
    assert.equal(useStore.getState().selectedWorkspace, "w1");
    assert.deepEqual(touched, []);
  } finally {
    await p.close();
  }
});
