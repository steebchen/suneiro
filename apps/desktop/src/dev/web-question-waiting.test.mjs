import assert from "node:assert/strict";
import test from "node:test";
import { browserTest, openChat } from "./webAccounts.mjs";
import { webApp } from "./webApp.mjs";

// Web: a question from the agent that waits is seen wherever the user is: in the tab's title, in a notification, in a
// line on every page, with the time left, and in the chat after it ended without an answer.
const app = await webApp({ width: 1440, height: 900 });
const { s, act, actions, fake, until, text, $, button, click, win, doc } = app;
test.after(() => app.stop());
// Without a size the virtual transcript has no rows.
for (const [name, large, small] of [["offsetHeight", 5000, 40], ["offsetWidth", 390, 390]])
  Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, get() { return /overflow/.test(this.className) ? large : small; } });

const WAITING = "Question waiting · Suneiro";
const OPTIONS = [
  { optionId: "yes", name: "Yes, proceed", kind: "allow_once" },
  { optionId: "no", name: "No", kind: "reject_once" },
];
const COMMAND = { toolCallId: "tc", kind: "execute", title: "npm view is-odd version", rawInput: { command: ["/bin/bash", "-lc", "npm view is-odd version"], reason: "May I look it up?" } };
const FILE = { toolCallId: "tc", kind: "edit", title: "Edit a.txt", rawInput: { changes: { "a.txt": { type: "add", content: "one\n" } } } };
const DAY = 86_400_000;

/** The browser's notifications: what was shown, and how often its own prompt was opened. */
const os = { shown: [], prompts: 0, answer: "granted" };
class FakeNotification {
  static permission = "default";
  static async requestPermission() {
    os.prompts++;
    return (FakeNotification.permission = os.answer);
  }
  constructor(title, options) {
    Object.assign(this, { title, body: options.body, closed: false });
    os.shown.push(this);
  }
  close() {
    this.closed = true;
  }
}
const said = () => os.shown.map((n) => [n.title, n.body]);

/** Where the user is: `here` in this tab, `hidden` in another one, `window` in another window in front of it. */
let where = "here";
const goes = async (to, tab = app) => {
  where = to;
  for (const type of ["visibilitychange", to === "here" ? "focus" : "blur"]) await tab.act(async () => void (type === "visibilitychange" ? tab.doc : tab.win).dispatchEvent(new tab.win.Event(type)));
  await tab.settle(20);
};
const watched = (tab) => {
  Object.defineProperty(tab.doc, "hidden", { configurable: true, get: () => where === "hidden" });
  tab.doc.hasFocus = () => where === "here";
};
watched(app);

let runs = 900;
const run = async (body, { permission = "granted", ...options } = {}) => {
  app.clearStorage();
  Object.assign(os, { shown: [], prompts: 0, answer: "granted" });
  FakeNotification.permission = permission;
  globalThis.Notification = win.Notification = FakeNotification;
  where = "here";
  // As index.html.
  doc.title = "Suneiro";
  (await app.load("/src/lib/web/notifications.ts").catch(() => null))?.useOffer.setState({ offer: null });
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), launch: () => "keeps-running", ...options });
  p.start = async (prompt) => (await (await post(p, "/v1/tasks", { source: { repositoryId: fake.FAKE_REPO.id, revision: fake.REVISION }, agent: { family: "codex" }, prompt })).json()).task.id;
  try {
    await body(p);
  } finally {
    await app.close();
  }
};
const post = (p, path, body) => p.fetch(`${p.endpoint}${path}`, { method: "POST", headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify(body) });
/** As the real stream: it stays open, so nothing else reads the task again meanwhile. */
const stays = (p) => async (url, init) => {
  if (!String(init?.headers?.Accept).includes("event-stream")) return p.fetch(url, init);
  const task = p.tasks.get(new URL(url).pathname.split("/")[3]);
  let sent = Number(new URL(url).searchParams.get("after"));
  let timer;
  const body = new ReadableStream({
    start(c) {
      timer = setInterval(() => {
        for (const e of task.events.filter((e) => e.seq > sent)) c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(e)}\n\n`));
        sent = task.lastSeq;
      }, 2);
      init.signal.addEventListener("abort", () => (clearInterval(timer), c.error(new Error("aborted"))));
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
};
const tell = (p, id, type, payload, turnId = null) => {
  const task = p.tasks.get(id);
  const seq = ++task.lastSeq;
  task.events.push({ schemaVersion: 1, id: `${id}-w${seq}`, taskId: id, seq, turnId, ts: new Date(Date.UTC(2026, 11, 1, 10, 5, seq)).toISOString(), type, payload });
};
/** A request's ID is never used again, also not in another test. */
const uuid = (name) => `${runs}-${name}`;
/** As Phantom: the event has the runner's own deadline of a day, and only the task has the one that counts. */
const ask = (p, id, name, { toolCall = COMMAND, options = OPTIONS, schema, message, deadline } = {}) => {
  const request = { id: uuid(name), version: 1, ...(schema === undefined ? { kind: "permission", options, acpRequest: { toolCall } } : { kind: "question", options: null, schema, message, acpRequest: { toolCallId: "tc" } }) };
  p.tasks.get(id).pendingRequests.push({ ...request, ...(deadline ? { deadline } : {}) });
  p.tasks.get(id).status = "waiting_for_input";
  tell(p, id, request.kind, { ...request, deadline: Date.now() + DAY }, "t");
};
/** Nobody answered in time: Phantom stops the task and says nothing about the question itself. */
const timesOut = (p, id) => {
  const task = p.tasks.get(id);
  task.pendingRequests = [];
  task.status = "interrupted";
  task.turns.at(-1).outcome = "interrupted";
  tell(p, id, "interrupted", { code: "request_deadline_expired", message: "Pending request deadline expired" }, "t");
};
const answeredElsewhere = (p, id, requestId, kind = "permissions", response = { outcome: { outcome: "selected", optionId: "yes" } }) => post(p, `/v1/tasks/${id}/${kind}/${uuid(requestId)}/answer`, { expectedVersion: 1, response });
const line = () => $("[data-task-line]");
const box = () => $('main [aria-label="Permission request"]');
const time = () => $("main [data-answer-time]");
const waits = () => until("the question", () => doc.title === WAITING);
const over = () => until("no question", () => doc.title === "Suneiro");
/** Two tasks, the first one open. */
const two = async (p) => {
  const [first, second] = [await p.start("Fix the login"), await p.start("Add docs")];
  await app.open(p.endpoint, stays(p));
  await app.openChat("Add docs");
  await app.openChat("Fix the login");
  return [first, second];
};
const one = async (p, title = "Fix the login") => {
  const id = await p.start(title);
  await app.open(p.endpoint, stays(p));
  await app.openChat(title);
  return id;
};

// ---- 1. The title ----

test("the tab says that a question waits, whether it is in view or not, and never which task", () =>
  run(async (p) => {
    const id = await one(p);
    const icon = doc.createElement("link");
    icon.rel = "icon";
    icon.href = "/suneiro-mark.svg";
    doc.head.appendChild(icon);
    assert.equal(doc.title, "Suneiro");
    for (const place of ["here", "hidden"]) {
      await goes(place);
      ask(p, id, `q-${place}`);
      await waits();
      assert.match(icon.href, /suneiro-mark-waiting\.svg$/);
      await answeredElsewhere(p, id, `q-${place}`);
      await over();
      assert.match(icon.href, /suneiro-mark\.svg$/);
    }
    icon.remove();
  }, { permission: "denied" }));

test("a question in a task that wasn't opened in this tab counts, too", () =>
  run(async (p) => {
    const second = await p.start("Add docs");
    ask(p, second, "q1");
    await p.start("Fix the login");
    await app.open(p.endpoint, stays(p));
    await app.openChat("Fix the login");
    await waits();
    assert.match(text(line()), /The agent is waiting for your answer.*Add docs/);
    await click(button("Open", line()));
    await until("its history", () => box() && text($("main")).includes("Add docs"));
    assert.equal(s().views[app.sessionOf(second)].transcript.items.filter((it) => it.kind === "user").length, 1);
    await answeredElsewhere(p, second, "q1");
    await over();
  }));

test("a hidden tab reads the list as long as a task it doesn't follow runs", () =>
  run(async (p) => {
    const { chatSync } = await app.load("/src/lib/web/chatSync.ts");
    const { everyMs } = chatSync;
    const second = await p.start("Add docs");
    await p.start("Fix the login");
    chatSync.everyMs = 30;
    try {
      await app.open(p.endpoint, stays(p));
      await app.openChat("Fix the login");
      await goes("hidden");
      ask(p, second, "q1");
      await waits();
      await until("told", () => os.shown.length);
      assert.deepEqual(said(), [["The agent needs your answer", "Add docs"]]);
      // Followed now, so the list isn't read any more.
      await app.settle(60);
      const lists = () => p.requests.filter((r) => r.path.startsWith("/v1/tasks?")).length;
      const before = lists();
      await app.settle(120);
      assert.equal(lists(), before);
    } finally {
      chatSync.everyMs = everyMs;
    }
  }));

test("a question that couldn't be read is read with the next list, and its chat has everything once", () =>
  run(async (p) => {
    const second = await p.start("Add docs");
    ask(p, second, "q1");
    await p.start("Fix the login");
    const net = stays(p);
    let down = true;
    await app.open(p.endpoint, (url, init) => (down && new URL(url).pathname === `/v1/tasks/${second}` ? Promise.reject(new TypeError("Failed to fetch")) : net(url, init)));
    await app.openChat("Fix the login");
    await app.settle(30);
    assert.equal(doc.title, "Suneiro");
    down = false;
    await app.look();
    await waits();
    await app.openChat("Add docs");
    assert.deepEqual(app.messages(), ["user: Add docs"]);
  }));

test("a task whose question was read in the background has its full cost once it is opened, and later turns add only their own", () =>
  run(async (p) => {
    const second = await p.start("Add docs");
    const spends = (amount, inputTokens) => tell(p, second, "usage", { model: "gpt-x", inputTokens, outputTokens: 0, cost: { amount, currency: "USD" } }, "t");
    const cost = () => {
      const rows = s().usage.filter((u) => u.sessionId === app.sessionOf(second));
      return [rows.length, Number(rows.reduce((sum, u) => sum + u.cost, 0).toFixed(4)), $("main [title^='This chat:']")?.getAttribute("title").split("\n").slice(0, 2)];
    };
    spends(1, 100);
    spends(0.5, 200);
    ask(p, second, "q1");
    await p.start("Fix the login");
    await app.open(p.endpoint, stays(p));
    await app.openChat("Fix the login");
    await waits();
    // Read in the background, and followed since.
    spends(0.25, 300);
    await app.settle(30);
    await app.openChat("Add docs");
    await until("its cost", () => $("main [title^='This chat:']"));
    assert.deepEqual(cost(), [3, 1.75, ["This chat: 600 tokens", "$1.75 as reported by the agent"]]);
    spends(2, 400);
    await until("the next one", () => cost()[0] !== 3);
    assert.deepEqual(cost(), [4, 3.75, ["This chat: 1.0k tokens", "$3.75 as reported by the agent"]]);
    await app.openChat("Fix the login");
    await app.openChat("Add docs");
    await app.look();
    assert.equal(cost()[1], 3.75);
    await app.close();
    await app.open(p.endpoint, stays(p));
    await app.openChat("Add docs");
    await until("its cost", () => $("main [title^='This chat:']"));
    assert.deepEqual(cost(), [4, 3.75, ["This chat: 1.0k tokens", "$3.75 as reported by the agent"]]);
  }));

// ---- 2. The notification ----

for (const place of ["hidden", "window"])
  test(`one notification per question while the user is elsewhere (${place}), and a click opens it`, () =>
    run(async (p) => {
      const [first, second] = await two(p);
      await goes(place);
      ask(p, second, "q1", { deadline: Date.now() + 600_000 });
      await until("told", () => os.shown.length);
      // The same question again, by the task itself.
      await act(() => app.api.connectSession(app.sessionOf(second)));
      await app.settle(30);
      assert.deepEqual(said(), [["The agent needs your answer", "Add docs"]]);
      ask(p, first, "q2");
      await until("told of the second", () => os.shown.length === 2);

      let front = 0;
      win.focus = () => front++;
      actions.openSettings(true);
      await act(async () => os.shown[0].onclick());
      assert.equal(front, 1);
      assert.equal(s().selectedWorkspace, second);
      assert.ok(box(), "the question is in view");
      assert.equal(os.shown[0].closed, true);

      // Answered in another browser: what is still there goes away.
      await answeredElsewhere(p, first, "q2");
      await answeredElsewhere(p, second, "q1");
      await over();
      assert.equal(os.shown[1].closed, true);
      assert.equal(line(), null);
      assert.equal(os.prompts, 0);
    }));

test("a question the user looks at isn't told, until they leave it", () =>
  run(async (p) => {
    const id = await one(p);
    ask(p, id, "q1");
    await waits();
    await app.settle(30);
    assert.deepEqual(said(), []);
    await goes("hidden");
    await until("told", () => os.shown.length);
    await goes("here");
    await goes("window");
    assert.equal(os.shown.length, 1);
  }));

for (const permission of ["denied", "default"])
  test(`without the permission (${permission}) there is the title and the line, and no prompt by itself`, () =>
    run(async (p) => {
      const [, second] = await two(p);
      await goes("hidden");
      ask(p, second, "q1");
      await waits();
      await app.settle(30);
      assert.match(text(line()), /Add docs/);
      assert.deepEqual([os.prompts, os.shown.length], [0, 0]);
    }, { permission }));

test("two tabs and a reload tell of a question once, and none while the user looks at it in one", () =>
  run(async (p) => {
    const id = await one(p);
    const { localStorage } = globalThis;
    const other = await webApp({ width: 390, height: 844 });
    watched(other);
    globalThis.localStorage = localStorage;
    try {
      await other.open(p.endpoint, stays(p));
      await other.openChat("Fix the login");
      await goes("hidden");
      ask(p, id, "q1");
      await until("told", () => os.shown.length);
      await other.until("there, too", () => other.s().views[id].permissions.length);
      await app.settle(60);
      assert.equal(os.shown.length, 1);
    } finally {
      await other.stop();
    }
    // A new page of the same browser, with nothing in its memory.
    const again = await webApp();
    watched(again);
    globalThis.localStorage = localStorage;
    try {
      await again.open(p.endpoint, stays(p));
      await again.until("the question", () => again.doc.title === WAITING);
      await again.settle(60);
      assert.equal(os.shown.length, 1);
    } finally {
      await again.stop();
      for (const name of ["document", "localStorage", "sessionStorage"]) Object.defineProperty(globalThis, name, { value: win[name], configurable: true, writable: true });
      globalThis.window = win;
    }

    // Another tab is in front. As in a browser, a lock is given back a moment after its holder ends.
    const held = [];
    const locks = {
      async request(name, ...rest) {
        const lock = { name };
        held.push(lock);
        try {
          return await rest.at(-1)(lock);
        } finally {
          await new Promise((r) => setTimeout(r, 5));
          held.splice(held.indexOf(lock), 1);
        }
      },
      query: async () => ({ held: [...held] }),
    };
    Object.defineProperty(navigator, "locks", { configurable: true, value: locks });
    try {
      const inFront = {};
      const looks = locks.request("suneiro.web.looking", () => new Promise((r) => (inFront.leave = r)));
      await answeredElsewhere(p, id, "q1");
      await over();
      ask(p, id, "q2");
      await waits();
      await app.settle(30);
      assert.equal(os.shown.length, 1, "the user sees it there");
      inFront.leave();
      await looks;
      await goes("here");
      assert.equal(os.shown.length, 1);
      // Its own lock doesn't keep it quiet.
      await goes("hidden");
      await until("told", () => os.shown.length === 2);
    } finally {
      await goes("here");
      await answeredElsewhere(p, id, "q2");
      await over();
      await app.settle(20);
      delete navigator.locks;
    }
  }));

test("a browser that can't show notifications from a page is never asked", () =>
  run(async (p) => {
    globalThis.Notification = class {
      static permission = "default";
      static requestPermission = async () => os.prompts++;
      constructor() {
        throw new TypeError("Illegal constructor. Use ServiceWorkerRegistration.showNotification() instead.");
      }
    };
    const { userAgent } = navigator;
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: "Mozilla/5.0 (Linux; Android 15) Chrome/143" });
    try {
      await one(p);
      await type("Go on");
      assert.equal(button("Turn on"), undefined);
    } finally {
      Object.defineProperty(navigator, "userAgent", { configurable: true, value: userAgent });
    }
  }, { launch: () => undefined }));

test("a browser that allows notifications but can't show one isn't called On in Settings any more", () =>
  run(async (p) => {
    const id = await one(p);
    const setting = async () => (await act(async () => actions.openSettings(true)), text($("main")));
    assert.match(await setting(), /On in this browser/);
    globalThis.Notification = win.Notification = class {
      static permission = "granted";
      constructor() {
        throw new TypeError("Illegal constructor");
      }
    };
    await goes("hidden");
    ask(p, id, "q1");
    await waits();
    await until("the truth, also in the open page", () => /This browser can't show notifications from Suneiro/.test(text($("main"))));
    assert.doesNotMatch(text($("main")), /On in this browser/);
    // Also for the next page.
    await app.open(p.endpoint, stays(p));
    assert.match(await setting(), /This browser can't show notifications from Suneiro/);
    // Another version of the browser may.
    const { userAgent } = navigator;
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: "Another/2.0" });
    try {
      await act(async () => app.useStore.setState({ page: "home" }));
      assert.match(await setting(), /On in this browser/);
    } finally {
      Object.defineProperty(navigator, "userAgent", { configurable: true, value: userAgent });
    }
  }));

test("a notification goes with its page: after a reload nothing could take it away or open its question", () =>
  run(async (p) => {
    const [, second] = await two(p);
    await goes("hidden");
    ask(p, second, "q1");
    await until("told", () => os.shown.length);
    assert.equal(os.shown[0].closed, false);
    win.dispatchEvent(new win.Event("pagehide"));
    assert.equal(os.shown[0].closed, true);
  }));

// ---- 3. The permission ----

const type = async (value) => {
  const composer = $("[data-composer]");
  await act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value").set.call(composer, value);
    composer.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
  await act(async () => void composer.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
};
const OFFER = "Get a notification when the agent needs you?";

test("the first Send offers notifications, and only the click opens the browser's prompt", () =>
  run(async (p) => {
    await one(p);
    assert.ok(!text($("main")).includes(OFFER), "nothing was sent yet");
    await type("Go on");
    assert.ok(text($("main")).includes(OFFER));
    assert.equal(os.prompts, 0);
    await click(button("Turn on"));
    assert.equal(os.prompts, 1);
    assert.ok(!text($("main")).includes(OFFER));
    await type("And on");
    assert.ok(!text($("main")).includes(OFFER));
  }, { permission: "default", launch: () => undefined }));

test("Not now is remembered, and Settings still has it", () =>
  run(async (p) => {
    await one(p);
    await type("Go on");
    await click(button("Not now"));
    assert.ok(!text($("main")).includes(OFFER));
    const { useOffer, readOffer } = await app.load("/src/lib/web/notifications.ts");
    useOffer.setState({ offer: readOffer() });
    await app.open(p.endpoint, stays(p));
    await app.openChat("Fix the login");
    await type("Go on again");
    assert.ok(!text($("main")).includes(OFFER));
    assert.equal(os.prompts, 0);
    await act(async () => actions.openSettings(true));
    os.answer = "denied";
    await click(button("Turn on"));
    assert.equal(os.prompts, 1);
    assert.match(text($("main")), /Notifications are blocked in this browser/);
  }, { permission: "default", launch: () => undefined }));

test("blocked notifications are said once, in Settings", () =>
  run(async (p) => {
    await one(p);
    await type("Go on");
    assert.doesNotMatch(text($("main")), /notification/i);
    await act(async () => actions.openSettings(true));
    assert.equal(text($("main")).match(/blocked in this browser/g).length, 1);
    assert.equal(button("Turn on"), undefined);
  }, { permission: "denied", launch: () => undefined }));

// ---- 4. The line on every page ----

test("a line on every page that covers the chat says that the agent waits, and opens it", () =>
  run(async (p) => {
    const [first, second] = await two(p);
    ask(p, first, "q1");
    await waits();
    assert.equal(line(), null, "the question is in view");
    const pages = {
      Home: () => act(async () => app.useStore.setState({ page: "home" })),
      Settings: () => act(async () => actions.openSettings(true)),
      Billing: () => act(async () => app.useStore.setState({ page: "billing" })),
      "another chat": () => app.openChat("Add docs"),
    };
    for (const [name, go] of Object.entries(pages)) {
      await go();
      assert.match(text(line()), /^The agent is waiting for your answer ?· ?Fix the login ?Open$/, name);
      assert.doesNotMatch(line().className, /fixed|absolute|sticky/, "it takes its own place, so it covers nothing");
      await click(button("Open", line()));
      assert.equal(s().page, "workspace");
      assert.equal(s().selectedWorkspace, first);
      assert.ok(box());
      assert.equal(line(), null);
    }

    // Several: the number, and the one that has waited longest.
    tell(p, second, "acp", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "." } } }, "t");
    for (let i = 0; i < 9; i++) tell(p, second, "acp", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "." } } }, "t");
    ask(p, second, "q2");
    await until("the other one", () => line());
    assert.match(text(line()), /Add docs/, "only the one that isn't in view");
    await pages.Home();
    assert.match(text(line()), /^2 questions are waiting for your answer ?· ?Oldest: Fix the login ?Open$/);
    await click(button("Open", line()));
    assert.equal(s().selectedWorkspace, first);
  }));

test("on a phone the Changes panel covers the chat, so the line is there and closes it", () =>
  run(async (p) => {
    const id = await one(p);
    ask(p, id, "q1");
    await waits();
    await click(button("Show changes and terminal"));
    assert.match(text(line()), /The agent is waiting for your answer.*Fix the login/);
    // Beside the chat from `md` on: 1440 px shows the question itself.
    assert.match(line().className, /(^| )md:hidden( |$)/);
    win.happyDOM.setViewport({ width: 390, height: 844 });
    try {
      await click(button("Open", line()));
      assert.equal($("#workspace-details"), null);
      assert.equal(line(), null);
      assert.ok(box());
    } finally {
      win.happyDOM.setViewport({ width: 1440, height: 900 });
    }
  }));

// ---- 5. The time left ----

test("the box says how long the question still waits, as the task says it", (t) => {
  const { now } = Date;
  let later = 0;
  t.mock.method(Date, "now", () => now() + later);
  return run(async (p) => {
    const id = await one(p);
    ask(p, id, "q1", { deadline: Date.now() + 6 * 60_000 });
    await until("the time", () => /left/.test(text(time()) ?? ""));
    assert.equal(text(time()), "Waiting for your answer · 6 min left", "not the day that the event says");
    assert.doesNotMatch(time().className, /text-warn/);
    assert.equal(time().closest("[role=status], [aria-live]"), null, "it isn't read out again when it changes");
    const read = () => [...box().querySelectorAll("[role=status]")].map(text).filter(Boolean);
    assert.deepEqual(read(), ["Waiting for your answer. 6 min left."]);
    later = 4.6 * 60_000;
    await until("a warning", () => /text-warn/.test(time().className));
    assert.equal(text(time()), "Waiting for your answer · 1 min left");
    assert.doesNotMatch(read().join(), /1 min/);
    later = 5.5 * 60_000;
    await until("seconds in the last minute", () => /· [23]\d s left$/.test(text(time())));

    // The task ends before that.
    later = 0;
    await answeredElsewhere(p, id, "q1");
    await over();
    p.tasks.get(id).executionExpiresAt = Date.now() + 3 * 60_000;
    ask(p, id, "q2", { schema: { type: "object", properties: { a: { type: "string", enum: ["x"] } } }, message: "Which?", deadline: Date.now() + 50 * 60_000 });
    await until("the time", () => /left/.test(text(time()) ?? ""));
    assert.equal(text(time()), "Waiting for your answer · 3 min left");
  });
});

test("without a time from the task none is shown", () =>
  run(async (p) => {
    const id = await one(p);
    ask(p, id, "q1");
    await until("asked", () => box());
    await act(() => app.api.connectSession(app.sessionOf(id)));
    await app.settle(30);
    assert.equal(text(time()), "Waiting for your answer");
  }));

// ---- 6. After the end ----

const QUESTION = { schema: { type: "object", properties: { a: { type: "string", enum: ["x"] } } }, message: "Which?" };
for (const [what, asked, expected] of [
  ["a command", {}, "The agent asked to run a command and got no answer."],
  ["a file", { toolCall: FILE }, "The agent asked to change a file and got no answer."],
  ["a question", QUESTION, "The agent asked a question and got no answer."],
  ["something else", { toolCall: { toolCallId: "tc", title: "Use a tool" } }, "The agent asked for permission and got no answer."],
])
  test(`a question nobody answered leaves a line, also after a reload: ${what}`, () =>
    run(async (p) => {
      const id = await one(p);
      ask(p, id, "q0", asked);
      await waits();
      await answeredElsewhere(p, id, "q0", ...(asked.schema ? ["questions", { action: "accept", content: { a: "x" } }] : []));
      await over();
      ask(p, id, "q1", asked);
      await waits();
      await goes("hidden");
      timesOut(p, id);
      await over();
      for (const when of ["live", "after a reload"]) {
        await until("the end", () => /not answered in time/.test(text($("main"))));
        const main = text($("main"));
        assert.equal(main.split("got no answer").length - 1, 1, `${when}: only the one without an answer`);
        assert.ok(main.includes(expected), `${when}: ${main}`);
        assert.ok(main.indexOf(expected) < main.indexOf("not answered in time"), "the end note is below it");
        assert.equal(line(), null);
        await app.open(p.endpoint, stays(p));
        await app.openChat("Fix the login");
      }
    }));

// ---- 7. A question without choices ----

test("a question without choices shows its text, says so, and leaves the page alone", () =>
  run(async (p) => {
    const id = await one(p);
    for (const [requestId, asked, says] of [
      ["p1", { options: null }, "npm view is-odd version"],
      ["p2", { options: [] }, "npm view is-odd version"],
      ["p3", { options: [null, { name: "?" }], toolCall: { toolCallId: "tc", title: "Use a tool" } }, "Use a tool"],
      ["q1", { schema: null, message: "What now?" }, "What now?"],
      ["q2", { schema: { type: "object", properties: { a: { type: "string", oneOf: [] } } }, message: "Which one?" }, "Which one?"],
      ["q3", { schema: { type: "object", properties: { a: null, b: { type: "string", enum: "x" } } }, message: "Broken?" }, "Broken?"],
    ]) {
      ask(p, id, requestId, asked);
      await until(requestId, () => text($("main"))?.includes(says));
      assert.match(text($("main")), /can't be answered here/, requestId);
      assert.ok($("[data-composer]"), requestId);
      const kind = asked.schema === undefined ? "permission" : "question";
      p.tasks.get(id).pendingRequests = [];
      tell(p, id, "request_answered", { requestId: uuid(requestId), kind }, "t");
      await over();
    }
  }));

// ---- From the live box ----

test("on a phone a long question scrolls inside, so its answers and Stop stay on the screen", () =>
  run(async (p) => {
    const id = await one(p);
    const long = Array.from({ length: 80 }, (_, i) => `line ${i}`).join("\n");
    const choices = Array.from({ length: 9 }, (_, i) => ({ const: `o${i}`, title: `Option ${i}`, description: "What it means." }));
    for (const [requestId, asked, answer, content] of [
      ["p1", { toolCall: { ...FILE, rawInput: { changes: { "a.txt": { type: "add", content: long } } } } }, "Yes, proceed", "[data-change]"],
      ["p2", { toolCall: { ...COMMAND, rawInput: { command: ["/bin/bash", "-lc", long] } } }, "Yes, proceed", "[data-command]"],
      ["q1", { schema: { type: "object", properties: { a: { type: "string", oneOf: choices } } }, message: "Which?" }, "Submit", "main button[class*=items-start]"],
    ]) {
      ask(p, id, requestId, asked);
      await until(requestId, () => $(content) && button(answer));
      const has = (el, ...names) => names.every((name) => el.classList.contains(`max-md:${name}`));
      const ancestors = (el) => (el ? [el, ...ancestors(el.parentElement)] : []);
      const stop = $('main button[title^="Stop"]');
      assert.ok(stop, requestId);
      // What is below the chat may not be higher than the screen, and of it only the question gets smaller.
      const below = ancestors(stop).find((el) => el.contains(button(answer)));
      assert.ok(has(below, "flex", "flex-col", "min-h-0"), `${requestId}: ${below.className}`);
      const question = [...below.children].find((el) => el.contains(button(answer)));
      assert.ok(has(question, "min-h-0", "overflow-y-auto") && !question.contains(stop), `${requestId}: ${question.className}`);
      // And of the question what the agent wrote, not the answers.
      const scrolls = ancestors($(content)).find((el) => has(el, "overflow-y-auto") && el !== question && question.contains(el) && !el.contains(button(answer)));
      assert.ok(scrolls && has(scrolls, "min-h-24"), `${requestId}: its content scrolls`);
      for (const el of ancestors(scrolls).slice(1, ancestors(scrolls).indexOf(question))) assert.ok(has(el, "flex", "flex-col", "min-h-0"), `${requestId}: ${el.className}`);
      p.tasks.get(id).pendingRequests = [];
      tell(p, id, "request_answered", { requestId: uuid(requestId), kind: asked.schema ? "question" : "permission" }, "t");
      await over();
    }
  }));

test("the task list says in words which task needs an answer", () =>
  run(async (p) => {
    const [, second] = await two(p);
    const row = (title) => [...doc.querySelectorAll('aside [role="button"], nav [role="button"], [role="button"]')].find((el) => text(el).includes(title));
    assert.doesNotMatch(text(row("Add docs")), /Needs your answer/);
    ask(p, second, "q1");
    await waits();
    assert.match(text(row("Add docs")), /Needs your answer/);
    const dot = row("Add docs").querySelector("[data-workspace-status]");
    assert.deepEqual([dot.getAttribute("title"), dot.getAttribute("aria-label")], ["Needs your answer", "Needs your answer"]);
    assert.doesNotMatch(text(row("Fix the login")), /Needs your answer/);
    await answeredElsewhere(p, second, "q1");
    await over();
    assert.doesNotMatch(row("Add docs").outerHTML, /Needs your answer/);
  }));

test("a task that ended while its question waited isn't told as finished", () =>
  run(async (p) => {
    const [first, second] = await two(p);
    await goes("hidden");
    ask(p, second, "q1");
    await until("told", () => os.shown.length === 1);
    timesOut(p, second);
    await until("its end", () => os.shown.length === 2);
    // One that was answered did finish.
    ask(p, first, "q2");
    await until("told", () => os.shown.length === 3);
    await answeredElsewhere(p, first, "q2");
    await over();
    p.tasks.get(first).status = "ready";
    tell(p, first, "turn_completed", { stopReason: "end_turn" }, "t");
    await until("its end", () => os.shown.length === 4);
    assert.deepEqual(said(), [
      ["The agent needs your answer", "Add docs"],
      ["Add docs", "A question got no answer"],
      ["The agent needs your answer", "Fix the login"],
      ["Fix the login", "Finished"],
    ]);
  }));

// ---- A turn that ended with a question ----

const { workspaceActivity } = await app.load("/src/lib/store.ts");
/** The turn ends well, and Phantom says of it whether its last words ask the user something. */
const ends = (p, id, asks) => {
  const task = p.tasks.get(id);
  Object.assign(task.turns.at(-1), { outcome: "completed", ...(asks ? { asks: true } : {}) });
  task.status = "idle";
  tell(p, id, "turn_completed", { stopReason: "end_turn" }, task.turns.at(-1).id);
};
const activity = (id) => workspaceActivity(s(), id);
const listRow = (title) => [...doc.querySelectorAll('aside [role="button"]')].find((el) => text(el).includes(title));

test("a turn that ended with a question: the list says so, and one notice does, in place of Finished", () =>
  run(async (p) => {
    const [first, second] = await two(p);
    await goes("hidden");
    ends(p, second, true);
    await until("told", () => os.shown.length);
    await app.settle(30);
    assert.deepEqual(said(), [["The agent needs your answer", "Add docs"]]);
    assert.equal(activity(second), "needs-input");
    assert.match(text(listRow("Add docs")), /Needs your answer/);
    assert.equal(line(), null, "no request waits, so there is no line and no deadline");
    ends(p, first, false);
    await until("told", () => os.shown.length === 2);
    assert.deepEqual(said()[1], ["Fix the login", "Finished"]);
    // Looking at it is no answer.
    await goes("here");
    await app.openChat("Add docs");
    assert.equal(activity(second), "needs-input");
  }));

test("a task that wasn't opened says it from the list alone, without a notice, and only for its last turn", () =>
  run(async (p) => {
    const [asked, answered] = [await p.start("Add docs"), await p.start("Bump the version")];
    ends(p, asked, true);
    ends(p, answered, true);
    const { turns } = p.tasks.get(answered);
    turns.push({ ...turns.at(-1), id: uuid("next"), asks: undefined });
    await p.start("Fix the login");
    await goes("hidden");
    await app.open(p.endpoint, stays(p));
    await until("the list", () => activity(asked) === "needs-input");
    assert.notEqual(activity(answered), "needs-input");
    await app.settle(30);
    assert.deepEqual(said(), []);
  }));

test("sending ends it before the cloud answers, and a refused message brings it back", () =>
  run(async (p) => {
    const id = await one(p);
    ends(p, id, true);
    await until("asked", () => activity(id) === "needs-input");
    let go;
    p.network.hold = new Promise((r) => (go = r));
    p.network.refuse = { status: 403, code: "forbidden" };
    const sent = act(() => actions.send(app.sessionOf(id), "Blue.").catch(() => {}));
    await until("on its way", () => activity(id) !== "needs-input");
    go();
    await sent;
    await until("refused", () => s().views[app.sessionOf(id)].outgoing?.state === "refused");
    assert.equal(activity(id), "needs-input");
  }));

// ---- Another account ----

test("signing out leaves nothing of the question", () =>
  run(async (p) => {
    const [, second] = await two(p);
    await goes("hidden");
    ask(p, second, "q1");
    await until("told", () => os.shown.length);
    await act(() => app.api.cloudSignOut());
    await over();
    assert.equal(os.shown[0].closed, true);
    assert.equal(line(), null);
    assert.doesNotMatch(app.stored(), /Add docs|user_1/);
    await act(async () => os.shown[0].onclick());
    assert.doesNotMatch(doc.body.textContent, /Add docs/);
  }));

browserTest("another account in the browser takes the question of the first one away", async (b) => {
  Object.assign(os, { shown: [] });
  FakeNotification.permission = "granted";
  globalThis.Notification = FakeNotification;
  const { p, cloud, s: state } = await openChat(b);
  p.doc.hasFocus = () => false;
  const [id] = cloud.tasks.keys();
  cloud.ask(id, "permission", "q1");
  await p.until("the question", () => p.doc.title === WAITING);
  await p.until("told", () => os.shown.length === 1);
  assert.equal(state().views[id]?.permissions.length, 1);
  await b.signsInBeside("user_b");
  await p.until("the page loads again", () => p.reloads() > 0);
  assert.equal(p.doc.title, "Suneiro");
  assert.equal(os.shown[0].closed, true);
});
