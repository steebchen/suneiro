import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createServer } from "vite";
import { webApp } from "./webApp.mjs";

// Web below 768 px: the sidebar is a drawer, and a chat is one line of status, title, model and menu. The real app on the
// in-memory Phantom. There is no layout here: that everything fits was measured in a real browser (see the pull request).
// Compare elements with ===: printing one in a failed assertion takes minutes.
const PHONE = { width: 390, height: 844 };
const app = await webApp(PHONE);
const { s, act, actions, fake, settle, until, text, $, button, click, doc, win, useStore } = app;
const { fakeRoot } = await app.load("/src/dev/fakeRoot.ts");
const models = await app.load("/src/lib/models.tsx");
test.after(() => app.stop());

const AGENTS = [
  { family: "codex", available: true, models: ["gpt-6-luna", "deepseek-v4.1-flash-latest"], images: false },
  { family: "claude", available: true, models: ["claude-sonnet-5-6"], images: true },
];
/** happy-dom's `matchMedia` takes "no" for its first answer: it has to hear of the width it has before that changes. */
const resize = (size) =>
  act(async () => {
    win.dispatchEvent(new win.Event("resize"));
    win.happyDOM.setViewport(size);
  });
let runs = 1300;
const run = async (options, body) => {
  app.clearStorage();
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), agents: AGENTS, launch: ({ prompt }) => /^(waits|keeps-running|turn-fails):/.exec(prompt)?.[1], ...options });
  p.call = async (method, path, value) => {
    const response = await p.fetch(`${p.endpoint}/v1${path}`, { method, headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() }, body: value && JSON.stringify(value) });
    const answer = await response.json();
    assert.ok(response.ok, JSON.stringify(answer));
    return answer;
  };
  p.start = async (prompt, model = "deepseek-v4.1-flash-latest", family = "codex") => (await p.call("POST", "/tasks", { source: { repositoryId: fake.FAKE_REPO.id, revision: fake.REVISION }, agent: { family, ...(model ? { model } : {}) }, prompt })).task.id;
  try {
    await body(p);
  } finally {
    await app.close();
    await resize(PHONE);
  }
};

const chats = () => [...doc.querySelectorAll("[data-repo-id] [role=button]")];
const chat = (title) => {
  const found = chats().find((r) => text(r).includes(title));
  assert.ok(found, `${title} has no row: ${chats().map(text).join(" | ")}`);
  return found;
};
const menuOf = (title) => button(`Task options: ${title}`, $("aside"));
const items = () => [...doc.querySelectorAll("[role=menuitem]")];
const item = (name) => items().find((i) => text(i).startsWith(name));
const key = (name, el = doc.activeElement) => act(async () => void el.dispatchEvent(new win.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })));
const drawer = () => !!$('[data-testid="drawer-backdrop"]');
const openDrawer = async () => {
  await click(button("Open navigation"));
  assert.ok(drawer());
};
/** The texts of an element, one per piece. `seen`: on the screen, whether or not they fit. `said`: by a screen reader. */
const pieces = (el, skip, named = () => null) => {
  if (el.nodeType === 3) return el.textContent.trim() ? [el.textContent.trim()] : [];
  if (skip(el)) return [];
  return named(el) ?? [...el.childNodes].flatMap((n) => pieces(n, skip, named));
};
const seen = (el) => pieces(el, (e) => e.classList.contains("sr-only"));
const said = (el) => pieces(el, (e) => e.getAttribute("aria-hidden") === "true", (e) => (e.getAttribute("role") === "img" ? [e.getAttribute("aria-label")] : null));
/** What stands for the state: the icon's name, or the dot's colour. */
const mark = (el) => {
  const icon = el.querySelector("svg")?.getAttribute("class").split(" ").filter((c) => /^lucide-|^animate-spin$|^text-warn$/.test(c));
  return icon ?? [...el.querySelectorAll(".rounded-full")].map((d) => d.className.split(" ").filter((c) => /^bg-|^pulse$/.test(c)).join(" "));
};

test("a model's short name", () => {
  const { shortModelName } = models;
  assert.equal(typeof shortModelName, "function", "there is one");
  const names = {
    "deepseek-v4.1-flash-latest": "DeepSeek V4.1",
    "DeepSeek V4.1 Flash": "DeepSeek V4.1",
    "gpt-6-luna": "GPT-6 Luna",
    "claude-sonnet-5-6": "Sonnet 5.6",
    "claude-sonnet-5-6-20261101": "Sonnet 5.6",
    "claude-sonnet-5-6-2026-11-01": "Sonnet 5.6",
    "Claude Sonnet 5.6": "Sonnet 5.6",
    "gpt-5.3-codex": "GPT-5.3 Codex",
    "z-ai/glm-5.3-flash": "GLM-5.3 Flash",
    "GPT-6 Astra": "GPT-6 Astra",
    "gpt-cheap": "GPT Cheap",
    "claude-cheap": "Claude Cheap",
    "supercalifragilistic-model": "Supercalifrag…",
    ["🦊".repeat(20)]: `${"🦊".repeat(13)}…`,
    latest: "Latest",
    "a/": "",
    " - ": "",
    "": "",
  };
  for (const [full, short] of Object.entries(names)) {
    assert.equal(shortModelName(full), short, full);
    assert.ok([...shortModelName(full)].length <= 14, full);
  }
});

test("a chat is its title and its model's short name, and nothing else", () =>
  run({}, async (p) => {
    await p.start("Fix the login");
    await p.start("Add docs", "claude-sonnet-5-6", "claude");
    await app.open(p.endpoint, p.fetch);
    assert.deepEqual(seen(chat("Fix the login")), ["Fix the login", "DeepSeek V4.1"]);
    assert.deepEqual(seen(chat("Add docs")), ["Add docs", "Sonnet 5.6"]);
    for (const row of chats()) assert.doesNotMatch(row.parentElement.outerHTML, /Cloud|phantom|⌘|Archive task/);
    assert.doesNotMatch($("aside").outerHTML, /⌘|phantom|ploy|gateway/i);
    // The line that lets the model go away as a whole: both wrap in a box of one line.
    const [title, model] = [...chat("Fix the login").querySelectorAll(".flex-wrap > *")];
    assert.deepEqual([text(title), text(model)], ["Fix the login", "DeepSeek V4.1"]);
    assert.ok(title.parentElement.classList.contains("overflow-hidden") && title.classList.contains("truncate") && !model.classList.contains("truncate"));
  }));

test("a screen reader hears the model's full name once, and nothing where none is known", () =>
  run({}, async (p) => {
    await p.start("Fix the login");
    await p.start("Any model", null);
    await app.open(p.endpoint, p.fetch);
    assert.deepEqual(said(chat("Fix the login")), ["Fix the login", "Model deepseek-v4.1-flash-latest"]);
    assert.deepEqual(said(chat("Any model")), ["Any model"]);
    assert.deepEqual(seen(chat("Any model")), ["Any model"]);
    assert.equal(chat("Any model").querySelectorAll(".flex-wrap > *").length, 1, "no gap for it");
  }));

test("the model is called what the message box calls it: as the cloud names it, while it is chosen, and when it is gone", () => {
  const luna = { id: "gpt-6-luna", name: "GPT-6 Luna" };
  const agents = [
    { family: "codex", available: true, images: true, models: [luna.id, "gpt-6-astra"], modelDetails: [luna, { id: "gpt-6-astra", name: "GPT-6 Astra" }] },
    { family: "opencode", available: true, images: true, models: ["z"], modelDetails: [{ id: "z", name: "Z.ai/GLM-5.3 Flash" }] },
  ];
  return run({ agents }, async (p) => {
    const same = (title, full, short, why) => {
      assert.equal(text($("main [data-cloud-model]")), full, `${why}: the message box`);
      assert.deepEqual([said(chat(title)).at(-1), seen(chat(title)).at(-1)], [`Model ${full}`, short], `${why}: the row`);
    };
    await p.start("Fix the login", luna.id);
    await p.start("Add docs", "z", "opencode");
    await app.open(p.endpoint, p.fetch);
    await app.openChat("Add docs");
    same("Add docs", "Z.ai/GLM-5.3 Flash", "GLM-5.3 Flash", "a name with its provider");
    await app.openChat("Fix the login");
    same("Fix the login", "GPT-6 Luna", "GPT-6 Luna", "a name from the cloud");

    // The cloud stops offering it: the chat keeps its model, and the model its name.
    agents[0].models = ["gpt-6-astra"];
    agents[0].modelDetails = agents[0].modelDetails.slice(1);
    await app.look();
    assert.ok(!s().cloudCatalogs.codex.models.some((m) => m.value === luna.id));
    same("Fix the login", "GPT-6 Luna", "GPT-6 Luna", "a model that is gone");

    // A new chat: what the user chooses shows at once, also while the cloud hasn't stored it.
    const { configureCloudSession } = app.api;
    let store;
    const stored = new Promise((resolve) => (store = resolve));
    app.api.configureCloudSession = async (...args) => (await stored, configureCloudSession(...args));
    try {
      await app.newChat();
      const title = text(chats().find((r) => !/Fix the login|Add docs/.test(text(r))).querySelector(".flex-wrap > *"));
      await click($('main button[aria-label^="Model: "]'));
      await click([...doc.querySelectorAll("[role=menuitemradio]")].find((c) => text(c) === "GPT-6 Astra"));
      same(title, "GPT-6 Astra", "GPT-6 Astra", "a choice on its way");
      store();
      await until("the choice is stored", () => !s().modelChoices[app.sessionOf(s().selectedWorkspace)]);
      same(title, "GPT-6 Astra", "GPT-6 Astra", "the choice");
    } finally {
      app.api.configureCloudSession = configureCloudSession;
    }
  });
});

test("every state has its mark and its word", () =>
  run({}, async (p) => {
    const works = await p.start("keeps-running: Work");
    const queued = await p.start("waits: Queue");
    await p.start("turn-fails: Fail");
    await p.start("Idle");
    await app.open(p.endpoint, p.fetch);
    for (const title of ["keeps-running: Work", "waits: Queue", "turn-fails: Fail", "Idle"]) await app.openChat(title);
    const MODEL = "Model deepseek-v4.1-flash-latest";
    const is = (title) => [mark(chat(title)), said(chat(title))];
    await until("the states", () => mark(chat("Work"))[0] === "bg-accent pulse" && mark(chat("Queue"))[0] === "bg-accent pulse" && mark(chat("Fail"))[0] === "bg-del-fg");
    assert.deepEqual(is("Idle"), [["bg-faint/50"], ["Idle", MODEL]]);
    assert.ok(chat("Idle").parentElement.classList.contains("bg-hover") && menuOf("Idle").closest(".bg-hover") === chat("Idle").parentElement, "selected, the menu included");
    assert.ok(!chat("Work").parentElement.classList.contains("bg-hover"));
    assert.deepEqual(is("Queue"), [["bg-accent pulse"], ["Waiting to start…", "waits: Queue", MODEL]]);
    assert.deepEqual(is("Fail"), [["bg-del-fg"], ["Failed", "turn-fails: Fail", MODEL]]);
    assert.match(is("Work")[1][0], /^(Working|Waiting for the model)…$/);

    // A question: an icon, its words in the model's place, and said once.
    p.ask(works, "question", "11111111-0000-4000-8000-000000000001");
    await until("the question", () => said(chat("Work"))[0] === "Needs your answer");
    assert.deepEqual(is("Work"), [["lucide-message-circle-question-mark", "lucide-message-circle-question", "text-warn"], ["Needs your answer", "keeps-running: Work", MODEL]]);
    assert.deepEqual(seen(chat("Work")), ["keeps-running: Work", "Needs your answer"]);
    await p.call("POST", `/tasks/${works}/questions/11111111-0000-4000-8000-000000000001/answer`, { expectedVersion: 3, response: { action: "decline" } });
    await until("answered", () => mark(chat("Work"))[0] === "bg-accent pulse");
    assert.deepEqual(seen(chat("Work")), ["keeps-running: Work", "DeepSeek V4.1"]);

    // It ends while the user is in another chat.
    p.emit(works, "turn_completed", { stopReason: "end_turn" });
    p.emit(works, "status", { status: "idle" });
    await until("unread", () => mark(chat("Work"))[0] === "bg-add-fg");
    assert.deepEqual(is("Work"), [["bg-add-fg"], ["Unread", "keeps-running: Work", MODEL]]);
    assert.ok(chat("Work").querySelector(".truncate").classList.contains("font-semibold"));
    await click(chat("Work"));
    await until("read", () => mark(chat("Work"))[0] === "bg-faint/50");
    assert.deepEqual(said(chat("Work")), ["keeps-running: Work", MODEL]);

    // Marked by the user (right-click), with nothing new in it.
    await act(() => actions.markUnread(queued, true));
    await act(() => actions.markUnread(s().workspaces.find((w) => w.title === "Idle").id, true));
    assert.deepEqual(said(chat("Idle")), ["Unread", "Idle", MODEL]);
    assert.equal(said(chat("Queue"))[0], "Waiting to start…");

    // Being set up, and set-up that failed.
    const set = (title, status) => act(async () => useStore.setState({ workspaces: s().workspaces.map((w) => (w.title === title ? { ...w, status } : w)) }));
    await set("turn-fails: Fail", "creating");
    assert.deepEqual(is("Fail"), [["lucide-loader-circle", "lucide-loader-2", "animate-spin"], ["Working", "turn-fails: Fail", MODEL]]);
    await set("Idle", "setup_failed");
    assert.deepEqual(is("Idle"), [["bg-del-fg"], ["Failed", "Idle", MODEL]]);
  }));

test("a message that wasn't sent, and a chat without a title", () =>
  run({}, async (p) => {
    await app.open(p.endpoint, p.fetch);
    const id = await app.newChat();
    const name = s().workspaces.find((w) => w.id === id).name;
    assert.ok(chat(name).querySelector(".truncate").classList.contains("text-muted"));
    assert.deepEqual(seen(chat(name)), [name, "GPT-6 Luna"]);
    p.capacity.full = true;
    await act(() => actions.send(app.sessionOf(id), "Hello"));
    await until("refused", () => said(chats()[0])[0] === "Not sent");
    assert.deepEqual(mark(chats()[0]), ["bg-del-fg"]);
  }));

test("the menu is beside the chat: it opens without going there, and gives the focus back", () =>
  run({}, async (p) => {
    await p.start("Fix the login");
    await app.open(p.endpoint, p.fetch);
    await act(async () => actions.openHome());
    await openDrawer();
    const page = s().page;
    const trigger = menuOf("Fix the login");
    assert.ok(trigger && !chat("Fix the login").contains(trigger), "not inside the chat's button");
    await act(async () => trigger.focus());
    await click(trigger);
    assert.deepEqual(items().map(text), ["Rename…", "Archive", "Delete task"]);
    assert.ok(doc.activeElement === items()[0]);
    assert.deepEqual([s().page, drawer()], [page, true]);
    await key("Escape");
    assert.equal(items().length, 0);
    assert.ok(doc.activeElement === trigger);
    assert.ok(drawer());

    await click(chat("Fix the login"));
    assert.deepEqual([s().page, drawer()], ["workspace", false]);
    // By keyboard, too.
    for (const name of ["Enter", " "]) {
      await act(async () => actions.openHome());
      await openDrawer();
      await key(name, chat("Fix the login"));
      assert.deepEqual([s().page, drawer()], ["workspace", false], JSON.stringify(name));
    }
  }));

test("the menu stays on the screen when large text makes it as wide as that", () =>
  run({}, async (p) => {
    await p.start("Fix the login");
    await app.open(p.endpoint, p.fetch);
    await openDrawer();
    const trigger = menuOf("Fix the login");
    trigger.getBoundingClientRect = () => ({ left: 268, right: 312, top: 100, bottom: 144 });
    const width = Object.getOwnPropertyDescriptor(win.HTMLElement.prototype, "offsetWidth");
    let menu = 240;
    Object.defineProperty(win.HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => menu });
    try {
      for (const [is, right] of [[240, "78px"], [374, "8px"]]) {
        menu = is;
        await click(trigger);
        assert.equal($("[role=menu]").style.right, right);
        await key("Escape");
      }
    } finally {
      Object.defineProperty(win.HTMLElement.prototype, "offsetWidth", width);
    }
  }));

test("rename, archive and delete from the menu", () =>
  run({}, async (p) => {
    const ids = { rename: await p.start("Fix the login"), archive: await p.start("Old work"), remove: await p.start("Wrong idea") };
    await app.open(p.endpoint, p.fetch);
    await act(async () => actions.openHome());
    await openDrawer();
    const type = async (value) => {
      await click(menuOf("Fix the login"));
      await click(item("Rename…"));
      const input = $("aside input");
      assert.ok(input && doc.activeElement === input);
      assert.ok(input.classList.contains("max-md:text-base"), "Safari doesn't zoom into it");
      assert.ok(menuOf("Fix the login"), "the menu stays");
      assert.equal($("aside").textContent.includes("DeepSeek V4.1Fix"), false);
      await click(input);
      assert.ok(drawer() && s().page !== "workspace", "a click into the field goes nowhere");
      Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value").set.call(input, value);
      await act(async () => void input.dispatchEvent(new win.Event("input", { bubbles: true })));
      return input;
    };
    await key("Escape", await type("Not this"));
    assert.ok(chat("Fix the login"));
    // A space is a space in the title, and Enter keeps it: neither opens the chat.
    const input = await type("Sign in");
    await key(" ", input);
    await key("Enter", input);
    await until("renamed", () => p.tasks.get(ids.rename).title === "Sign in");
    assert.deepEqual(seen(chat("Sign in")), ["Sign in", "DeepSeek V4.1"]);
    assert.deepEqual([drawer(), s().page === "workspace"], [true, false]);

    await click(menuOf("Old work"));
    await click(item("Archive"));
    await until("archived", () => p.tasks.get(ids.archive).status === "archived" && !chats().some((r) => text(r).includes("Old work")));

    await click(menuOf("Wrong idea"));
    await click(item("Delete task"));
    const box = $("[role=alertdialog]");
    assert.match(text(box), /Delete this task\?.*Wrong idea/);
    await click(button("Delete task", box));
    await until("deleted", () => p.tasks.get(ids.remove).status === "expired" && !chats().some((r) => text(r).includes("Wrong idea")));
    assert.deepEqual(chats().map((r) => seen(r)[0]), ["Sign in"]);
  }));

test("a chat whose repository isn't connected keeps its row; only Delete works", () =>
  run({}, async (p) => {
    await p.start("Old work");
    await p.start("Newer work");
    p.repositories.length = 0;
    await app.open(p.endpoint, p.fetch);
    assert.deepEqual(seen(chat("Old work")), ["Old work", "DeepSeek V4.1"]);
    assert.ok($("[data-repo-id] .lucide-eye-off"));
    await click(menuOf("Old work"));
    assert.deepEqual(items().map((i) => i.getAttribute("aria-disabled")), ["true", "true", "false"]);
    const why = doc.getElementById(items()[0].getAttribute("aria-describedby"));
    assert.ok(text(why).length > 10);
    await click(item("Rename…"));
    assert.ok(!$("aside input"));
    await click(item("Delete task"));
    assert.ok($("[role=alertdialog]"));
    await click(button("Cancel", $("[role=alertdialog]")));
  }));

test("without repositories there is only the way to add one", () =>
  run({}, async (p) => {
    p.repositories.length = 0;
    await app.open(p.endpoint, p.fetch);
    await act(async () => actions.openHome());
    await openDrawer();
    assert.equal(chats().length, 0);
    const add = $('aside [title="Add GitHub repository"]');
    const top = $("aside").firstElementChild;
    assert.ok(top.contains(add) && text(top) === "Suneiro", "beside the name, in one line, and nothing above it");
    assert.ok(!$("aside .cursor-col-resize"), "a drawer has no edge to drag");
    await click(add);
    assert.ok(drawer());
  }));

test("Root is one line with its status, or isn't there", () =>
  run({}, async (p) => {
    const root = () => $('aside [title="Root"]');
    await p.start("Fix the login");
    await app.open(p.endpoint, p.fetch);
    assert.ok(!root(), "this service has none");
    await app.close();

    const thinking = [];
    const service = fakeRoot(p, () => new Promise((go) => thinking.push(go)), undefined, { atOnce: true });
    await app.open(p.endpoint, service.fetch);
    await until("Root", () => root());
    const line = () => [...root().children].filter((el) => text(el));
    const is = (words) => {
      assert.deepEqual(seen(root()), ["Root", words]);
      assert.deepEqual(line().map(text), ["Root", words], "beside each other, not one below the other");
      assert.ok(root().classList.contains("min-h-11") && line()[1].classList.contains("truncate"));
      assert.ok(!root().parentElement.querySelector("[aria-haspopup=menu]"));
    };
    is("Oversees all your tasks");
    const ws = s().workspaces[0];
    const view = (id, change) => act(async () => useStore.setState({ views: { ...s().views, [id]: { ...s().views[id], ...change } } }));
    await view(ws.id, { questions: [{ requestId: "q" }] });
    is("1 task needs you");
    await view(ws.id, { questions: [] });

    await act(async () => actions.openRoot());
    await until("its chat", () => s().views.root?.loaded);
    const sending = actions.send("root", "Hello");
    await until("at work", () => thinking.length && s().views.root.state === "running");
    is("Working…");
    assert.ok(root().querySelector(".pulse"));
    await act(async () => thinking.shift()("Hello."));
    await act(() => sending);
    await until("done", () => s().views.root.state !== "running");
    is("Oversees all your tasks");
    await view("root", { questions: [{ requestId: "q" }] });
    is("Needs your OK");
    await view("root", { questions: [], unread: true });
    assert.ok(root().querySelector('[aria-label="Unread"]'));
  }));

// ---- From 768 px, and on the Mac: as before ----

/** The markup, a line for each element, without what is drawn inside an icon and without the classes that only count below 768 px. */
const shape = (html) =>
  html
    .replace(/<svg([^>]*)>.*?<\/svg>/gs, (_, attributes) => `<svg ${attributes.match(/(?<![-\w])(width|class)="[^"]*"/g).join(" ")}>`)
    .replace(/ ?\bmax-md:[^" ]+/g, "")
    .replace(/>\s*</g, ">\n<");

test("the web from 768 px: the sidebar is what it was", () =>
  run({}, async (p) => {
    await p.start("Fix the login");
    const asks = await p.start("keeps-running: Add docs");
    await resize({ width: 1280, height: 800 });
    await app.open(p.endpoint, p.fetch);
    await app.openChat("Fix the login");
    p.ask(asks, "question", "11111111-0000-4000-8000-000000000002");
    await app.openChat("keeps-running: Add docs");
    await app.openChat("Fix the login");
    await until("the question", () => chats().some((r) => text(r).includes("Needs your answer")));
    assert.equal(shape($("aside").outerHTML), WEB_SIDEBAR);
    for (const row of chats()) assert.doesNotMatch(row.outerHTML, /max-md/);

    // 768 is the first width without the drawer.
    await resize({ width: 768, height: 800 });
    assert.equal(shape($("aside").outerHTML), WEB_SIDEBAR);
  }));

test("a queued drawer scroll does not dismiss the task menu before Escape returns focus", () =>
  run({}, async (p) => {
    await resize({ width: 320, height: 568 });
    await p.start("Review");
    await app.open(p.endpoint, p.fetch);
    await openDrawer();
    const trigger = menuOf("Review");
    const aside = trigger.closest("aside");
    let top = 260;
    trigger.getBoundingClientRect = () => ({ left: 211, right: 255, top, bottom: top + 88 });
    const scroll = () => act(async () => void aside.dispatchEvent(new win.Event("scroll")));
    // With 200% text the drawer scrolls to the button before the click, but reports it after.
    await click(trigger);
    await scroll();
    assert.equal(items().length, 3, "the trigger has not moved since the menu opened");
    await key("ArrowDown");
    assert.ok(doc.activeElement === items()[1]);
    await key("Escape");
    assert.ok(doc.activeElement === trigger);
    assert.ok(drawer());
    await click(trigger);
    top -= 50;
    await scroll();
    assert.equal(items().length, 0, "moving the trigger still dismisses the menu");
  }));

test("turning the phone changes the row and back", () =>
  run({}, async (p) => {
    await p.start("Fix the login");
    await resize({ width: 1280, height: 800 });
    await app.open(p.endpoint, p.fetch);
    const wide = chat("Fix the login").outerHTML;
    assert.match(wide, /⌘1/);
    await resize({ width: 767, height: 390 });
    assert.deepEqual(seen(chat("Fix the login")), ["Fix the login", "DeepSeek V4.1"]);
    assert.ok(menuOf("Fix the login"));
    await resize({ width: 1280, height: 800 });
    assert.equal(chat("Fix the login").outerHTML === wide, true);
    assert.ok(!menuOf("Fix the login"));
  }));

test("the Mac's sidebar is what it was, however narrow its window is", async () => {
  const mac = await createServer({ root: fileURLToPath(new URL("../..", import.meta.url)), mode: "development", logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
  const { createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const box = doc.createElement("div");
  const ui = createRoot(box);
  const { matchMedia } = win;
  let asked = 0;
  win.matchMedia = (...args) => (asked++, matchMedia.apply(win, args));
  try {
    app.clearStorage();
    const [{ Sidebar }, { useStore: store }] = await Promise.all(["/src/components/Sidebar.tsx", "/src/lib/store.ts"].map((path) => mac.ssrLoadModule(path)));
    const session = (id, more) => [{ id: `s-${id}`, workspaceId: id, agentId: "claude", acpSessionId: null, title: "", createdAt: 0, model: "claude-sonnet-5-6", effort: null, parentSessionId: null, ...more }];
    const ws = { repoId: "r", baseBranch: "main", status: "ready", createdAt: 0, archivedAt: null, unread: false };
    store.setState({
      ready: true,
      page: "workspace",
      selectedWorkspace: "w1",
      repos: [{ id: "r", name: "web-shop", path: "/web-shop", defaultBranch: "main" }],
      workspaces: [
        { ...ws, id: "w1", name: "lisbon", title: "Fix the login", branch: "me/fix-the-login", path: "/w/lisbon" },
        { ...ws, id: "w2", name: "oslo", title: "", branch: "me/oslo", path: "/w/oslo", unread: true },
        { ...ws, id: "w3", name: "rome", title: "Add docs", branch: "me/docs", path: "phantom://w3" },
      ],
      sessions: { w1: session("w1"), w2: session("w2"), w3: session("w3") },
      diffStats: { w1: { files: 2, add: 5, del: 3 } },
    });
    await act(async () => ui.render(createElement(Sidebar)));
    assert.doesNotMatch(box.innerHTML, /max-md/);
    assert.equal(shape(box.innerHTML), MAC_SIDEBAR);
    assert.equal(asked, 0, "it doesn't ask how wide the window is");
  } finally {
    win.matchMedia = matchMedia;
    await act(async () => ui.unmount());
    await mac.close();
  }
});

const WEB_SIDEBAR = `<aside style="width: 280px;" class="relative flex shrink-0 flex-col border-r border-border bg-panel">
<div class="group absolute top-0 bottom-0 z-20 w-2 cursor-col-resize -right-1">
<div class="mx-auto h-full w-px bg-transparent transition-colors group-hover:bg-accent/60 group-active:bg-accent">
</div>
</div>
<div class="flex h-13 shrink-0 items-center justify-end px-2" data-tauri-drag-region="true">
<span class="inline-flex">
<button title="Add GitHub repository" class="rounded p-1.5 text-muted hover:bg-hover hover:text-fg">
<svg width="15" class="lucide lucide-folder-plus">
</button>
</span>
</div>
<div class="mb-3 flex items-center gap-2 px-4 text-fg" data-tauri-drag-region="true">
<span aria-hidden="true" class="suneiro-mark inline-flex " style="width: 26px; height: 26px;">
<svg width="100%">
</span>
<span class="suneiro-wordmark text-base">Suneiro</span>
</div>
<div class="space-y-0.5 px-2 pb-2">
<button data-navigates="true" class="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-fg/90 hover:bg-hover/60">
<svg width="14" class="lucide lucide-list shrink-0 text-muted">
<span class="flex-1">Tasks</span>
<span class="text-[11px] text-faint">2</span>
</button>
<button data-navigates="true" class="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-fg/90 hover:bg-hover/60">
<svg width="14" class="lucide lucide-archive shrink-0 text-muted">
<span class="flex-1">Archive</span>
</button>
</div>
<div class="flex-1 overflow-y-auto px-2 pb-3">
<div data-repo-id="github_42" class="relative pb-3">
<div class="group flex h-7 items-center gap-1 pr-2 pl-1 text-[11px] font-semibold tracking-wide text-muted uppercase">
<button aria-expanded="true" title="https://github.com/octo/hello" class="flex min-w-0 flex-1 items-center gap-1 rounded py-1 text-left tracking-wide uppercase hover:text-fg">
<svg width="12" class="lucide lucide-chevron-right shrink-0 text-faint transition-transform rotate-90">
<span class="truncate">octo/hello</span>
</button>
<button data-no-drag="true" title="New task (⌘N)" class="rounded p-1 hover:bg-hover hover:text-fg">
<svg width="13" class="lucide lucide-plus">
</button>
</div>
<div class="group relative rounded-md hover:bg-hover/60">
<div role="button" class="flex w-full flex-col px-2 py-1.5 text-left">
<div class="flex w-full items-center gap-2">
<span class="h-2 w-2 shrink-0 rounded-full bg-warn" role="img" aria-label="Needs your answer" title="Needs your answer" data-workspace-status="">
</span>
<span class="flex-1 truncate text-fg/90">keeps-running: Add docs</span>
<span class="shrink-0 group-hover:invisible">
<span class="text-[10px] text-faint">⌘1</span>
</span>
</div>
<div class="flex items-center gap-1 pl-4 text-[11px] text-muted">
<span title="Runs in Suneiro Cloud" class="inline-flex shrink-0 items-center gap-1 text-accent">
<svg width="10" class="lucide lucide-cloud shrink-0">Cloud</span>
<span class="text-faint">·</span>
<span class="min-w-0 flex-1 truncate font-medium text-warn" aria-hidden="true" title="Needs your answer">Needs your answer</span>
<span class="shrink-0 group-hover:invisible">
</span>
</div>
</div>
<button tabindex="-1" title="Archive" aria-label="Archive task" class="pointer-events-none absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-1 text-muted opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 hover:bg-hover hover:text-fg">
<svg width="14" class="lucide lucide-archive">
</button>
</div>
<div class="group relative rounded-md bg-hover">
<div role="button" class="flex w-full flex-col px-2 py-1.5 text-left">
<div class="flex w-full items-center gap-2">
<span class="h-2 w-2 shrink-0 rounded-full bg-faint/50">
</span>
<span class="flex-1 truncate font-medium text-fg">Fix the login</span>
<span class="shrink-0 group-hover:invisible">
<span class="text-[10px] text-faint">⌘2</span>
</span>
</div>
<div class="flex items-center gap-1 pl-4 text-[11px] text-muted">
<span title="Runs in Suneiro Cloud" class="inline-flex shrink-0 items-center gap-1 text-accent">
<svg width="10" class="lucide lucide-cloud shrink-0">Cloud</span>
<span class="text-faint">·</span>
<span class="min-w-0 flex-1 truncate">main</span>
<span class="shrink-0 group-hover:invisible">
</span>
</div>
</div>
<button tabindex="-1" title="Archive" aria-label="Archive task" class="pointer-events-none absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-1 text-muted opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 hover:bg-hover hover:text-fg">
<svg width="14" class="lucide lucide-archive">
</button>
</div>
</div>
</div>
<div class="shrink-0 border-t border-border p-2">
<button data-navigates="true" title="Billing" class="flex w-full items-center gap-2 rounded-md px-2 py-1.5 hover:bg-hover text-fg">
<svg width="14" class="lucide lucide-cloud">
<span class="truncate">Cloud Pro · Active</span>
<span class="ml-auto size-1.5 shrink-0 rounded-full bg-accent" aria-label="Signed in">
</span>
</button>
<button data-navigates="true" class="flex w-full items-center gap-2 rounded-md px-2 py-1.5 hover:bg-hover hover:text-fg text-muted">
<svg width="14" class="lucide lucide-user-round lucide-user-2 shrink-0"> Account</button>
<button type="button" class="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-muted hover:bg-hover hover:text-fg">
<svg width="14" class="lucide lucide-life-buoy shrink-0"> Help and support</button>
<button data-navigates="true" class="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-muted hover:bg-hover hover:text-fg">
<svg width="14" class="lucide lucide-settings"> Settings<span class="ml-auto text-[10px] text-faint">⌘,</span>
</button>
</div>
</aside>`;
const MAC_SIDEBAR = `<aside style="width: 280px;" class="relative flex shrink-0 flex-col border-r border-border bg-panel">
<div class="group absolute top-0 bottom-0 z-20 w-2 cursor-col-resize -right-1">
<div class="mx-auto h-full w-px bg-transparent transition-colors group-hover:bg-accent/60 group-active:bg-accent">
</div>
</div>
<div class="flex h-13 shrink-0 items-center justify-end px-2" data-tauri-drag-region="true">
<span class="inline-flex">
<button title="Add repository" class="rounded p-1.5 text-muted hover:bg-hover hover:text-fg">
<svg width="15" class="lucide lucide-folder-plus">
</button>
</span>
</div>
<div class="mb-3 flex items-center gap-2 px-4 text-fg" data-tauri-drag-region="true">
<span aria-hidden="true" class="suneiro-mark inline-flex " style="width: 26px; height: 26px;">
<svg width="100%">
</span>
<span class="suneiro-wordmark text-base">Suneiro</span>
</div>
<div class="space-y-0.5 px-2 pb-2">
<button data-navigates="true" title="Root (⌘0)" class="mb-1.5 flex w-full items-center gap-2.5 rounded-lg border px-2 py-2 text-left border-accent/25 bg-accent/5 hover:bg-accent/10">
<span class="inline-flex shrink-0 items-center justify-center rounded-md bg-accent text-accent-fg" style="width: 26px; height: 26px;">
<svg width="16" class="lucide lucide-network">
</span>
<span class="min-w-0 flex-1">
<span class="block font-medium text-fg">Root</span>
<span class="block truncate text-[11px] text-muted">Oversees all your chats</span>
</span>
</button>
<button data-navigates="true" class="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-fg/90 hover:bg-hover/60">
<svg width="14" class="lucide lucide-list shrink-0 text-muted">
<span class="flex-1">Tasks</span>
<span class="text-[11px] text-faint">3</span>
</button>
<button data-navigates="true" class="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-fg/90 hover:bg-hover/60">
<svg width="14" class="lucide lucide-archive shrink-0 text-muted">
<span class="flex-1">Archive</span>
</button>
<button class="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-fg/90 hover:bg-hover/60">
<svg width="14" class="lucide lucide-chart-column lucide-bar-chart-3 shrink-0 text-muted">
<span class="flex-1">Insights</span>
</button>
</div>
<div class="flex-1 overflow-y-auto px-2 pb-3">
<div data-repo-id="r" class="relative pb-3">
<div class="group flex h-7 items-center gap-1 pr-2 pl-1 text-[11px] font-semibold tracking-wide text-muted uppercase">
<button aria-expanded="true" title="/web-shop" class="flex min-w-0 flex-1 items-center gap-1 rounded py-1 text-left tracking-wide uppercase hover:text-fg">
<svg width="12" class="lucide lucide-chevron-right shrink-0 text-faint transition-transform rotate-90">
<span class="truncate">web-shop</span>
</button>
<button data-no-drag="true" title="New task from a branch or pull request (⌘⇧N)" class="hidden rounded p-1 hover:bg-hover hover:text-fg group-hover:block">
<svg width="12" class="lucide lucide-git-branch">
</button>
<button data-no-drag="true" title="Repository settings (scripts, files to copy)" class="hidden rounded p-1 hover:bg-hover hover:text-fg group-hover:block">
<svg width="12" class="lucide lucide-settings">
</button>
<button data-no-drag="true" title="New task (⌘N)" class="rounded p-1 hover:bg-hover hover:text-fg">
<svg width="13" class="lucide lucide-plus">
</button>
</div>
<div class="group relative rounded-md bg-hover">
<div role="button" class="flex w-full flex-col px-2 py-1.5 text-left">
<div class="flex w-full items-center gap-2">
<span class="h-2 w-2 shrink-0 rounded-full bg-faint/50">
</span>
<span class="flex-1 truncate font-medium text-fg">Fix the login</span>
<span class="shrink-0 group-hover:invisible">
<span class="text-[10px] text-faint">⌘1</span>
</span>
</div>
<div class="flex items-center gap-1 pl-4 text-[11px] text-muted">
<span title="Runs on your Mac" class="inline-flex shrink-0 items-center gap-1 text-muted">
<svg width="10" class="lucide lucide-laptop shrink-0">This Mac</span>
<span class="text-faint">·</span>
<span class="min-w-0 flex-1 truncate">me/fix-the-login</span>
<span class="shrink-0 group-hover:invisible">
<span class="shrink-0 font-mono text-[10px]" title="2 changed files">
<span class="text-add-fg">+5</span>
<span class="text-del-fg">−3</span>
</span>
</span>
</div>
</div>
<button tabindex="-1" title="Archive" aria-label="Archive task" class="pointer-events-none absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-1 text-muted opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 hover:bg-hover hover:text-fg">
<svg width="14" class="lucide lucide-archive">
</button>
</div>
<div class="group relative rounded-md hover:bg-hover/60">
<div role="button" class="flex w-full flex-col px-2 py-1.5 text-left">
<div class="flex w-full items-center gap-2">
<span class="h-2 w-2 shrink-0 rounded-full bg-faint/50">
</span>
<span class="flex-1 truncate font-semibold text-fg">oslo</span>
<span class="shrink-0 group-hover:invisible">
<span class="text-[10px] text-faint">⌘2</span>
</span>
</div>
<div class="flex items-center gap-1 pl-4 text-[11px] text-muted">
<span title="Runs on your Mac" class="inline-flex shrink-0 items-center gap-1 text-muted">
<svg width="10" class="lucide lucide-laptop shrink-0">This Mac</span>
<span class="text-faint">·</span>
<span class="min-w-0 flex-1 truncate">me/oslo</span>
<span class="shrink-0 group-hover:invisible">
</span>
</div>
</div>
<button tabindex="-1" title="Archive" aria-label="Archive task" class="pointer-events-none absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-1 text-muted opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 hover:bg-hover hover:text-fg">
<svg width="14" class="lucide lucide-archive">
</button>
</div>
<div class="group relative rounded-md hover:bg-hover/60">
<div role="button" class="flex w-full flex-col px-2 py-1.5 text-left">
<div class="flex w-full items-center gap-2">
<span class="h-2 w-2 shrink-0 rounded-full bg-faint/50">
</span>
<span class="flex-1 truncate text-fg/90">Add docs</span>
<span class="shrink-0 group-hover:invisible">
<span class="text-[10px] text-faint">⌘3</span>
</span>
</div>
<div class="flex items-center gap-1 pl-4 text-[11px] text-muted">
<span title="Runs in Suneiro Cloud" class="inline-flex shrink-0 items-center gap-1 text-accent">
<svg width="10" class="lucide lucide-cloud shrink-0">Cloud</span>
<span class="text-faint">·</span>
<span class="min-w-0 flex-1 truncate">me/docs</span>
<span class="shrink-0 group-hover:invisible">
</span>
</div>
</div>
<button tabindex="-1" title="Archive" aria-label="Archive task" class="pointer-events-none absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-1 text-muted opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 hover:bg-hover hover:text-fg">
<svg width="14" class="lucide lucide-archive">
</button>
</div>
</div>
</div>
<div class="shrink-0 border-t border-border p-2">
<button data-navigates="true" class="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-muted hover:bg-hover hover:text-fg">
<svg width="14" class="lucide lucide-settings"> Settings<span class="ml-auto text-[10px] text-faint">⌘,</span>
</button>
</div>
</aside>`;
