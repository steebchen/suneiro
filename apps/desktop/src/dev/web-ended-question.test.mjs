import assert from "node:assert/strict";
import test from "node:test";
import { FAKE_KEY, FAKE_REPO, REVISION } from "./fakePhantom.ts";
import { APP, browserTest, inApp } from "./webAccounts.mjs";
import { webApp } from "./webApp.mjs";

// Web: a question is open only while its turn runs and nothing has closed it, whether the page saw that or reads it
// after a reload; and a step of a turn that has ended doesn't look as if it still ran.
const app = await webApp({ width: 1440, height: 900 });
const { s, act, actions, fake, until, text, $, button, click, win, doc } = app;
test.after(() => app.stop());
// Without a size the virtual transcript has no rows.
for (const [name, large, small] of [["offsetHeight", 5000, 40], ["offsetWidth", 390, 390]])
  Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, get() { return /overflow/.test(this.className) ? large : small; } });

const WAITING = "Question waiting · Suneiro";
const NO_ANSWER = "The agent asked to run a command and got no answer.";
const LIMIT = "This task reached its time limit";
const TITLE = "Look up is-odd";
const OPTIONS = [
  { optionId: "yes", name: "Yes, proceed", kind: "allow_once" },
  { optionId: "no", name: "No", kind: "reject_once" },
];
const COMMAND = { kind: "execute", title: "npm view is-odd version", rawInput: { command: ["/bin/bash", "-lc", "npm view is-odd version"] } };

const shown = [];
class FakeNotification {
  static permission = "granted";
  constructor(title, options) {
    shown.push([title, options.body]);
  }
  close() {}
}
/** Every title the tab had, so one that only flashes counts, too. */
const titles = [];
new win.MutationObserver(() => titles.push(doc.title)).observe(doc.head, { childList: true, subtree: true, characterData: true });
let here = true;
Object.defineProperty(doc, "hidden", { configurable: true, get: () => !here });
doc.hasFocus = () => here;

let runs = 700;
const run = async (body, options = {}) => {
  app.clearStorage();
  globalThis.Notification = win.Notification = FakeNotification;
  here = true;
  doc.title = "Suneiro";
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), launch: () => "keeps-running", ...options });
  try {
    await body(p);
  } finally {
    await app.close();
    win.happyDOM.setViewport({ width: 1440, height: 900 });
  }
};
const post = (p, path, body) => p.fetch(`${p.endpoint}${path}`, { method: "POST", headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify(body) });
const start = async (p, prompt = TITLE) => (await (await post(p, "/v1/tasks", { source: { repositoryId: fake.FAKE_REPO.id, revision: fake.REVISION }, agent: { family: "codex" }, prompt })).json()).task.id;
/** As the real stream: it stays open, so nothing else reads the task again meanwhile. `cut`: it brings nothing any more. */
const stays = (p, stream = {}) => async (url, init) => {
  if (!String(init?.headers?.Accept).includes("event-stream")) return p.fetch(url, init);
  const task = p.tasks.get(new URL(url).pathname.split("/")[3]);
  let sent = Number(new URL(url).searchParams.get("after"));
  let timer;
  const body = new ReadableStream({
    start(c) {
      timer = setInterval(() => {
        if (stream.cut) return;
        for (const e of task.events.filter((e) => e.seq > sent)) c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(e)}\n\n`));
        sent = task.lastSeq;
      }, 2);
      init.signal.addEventListener("abort", () => (clearInterval(timer), c.error(new Error("aborted"))));
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
};
const tell = (p, id, type, payload, turnId = "t") => {
  const task = p.tasks.get(id);
  const seq = ++task.lastSeq;
  task.events.push({ schemaVersion: 1, id: `${id}-w${seq}`, taskId: id, seq, turnId, ts: new Date(Date.UTC(2026, 11, 24, 10, 0, seq)).toISOString(), type, payload });
};
const uuid = (name) => `${runs}-${name}`;
const ask = (p, id, name, { turnId = "t", listed = true, ...more } = {}) => {
  const request = { id: uuid(name), version: 1, kind: "permission", options: OPTIONS, acpRequest: { toolCall: { ...COMMAND, toolCallId: uuid(name) } } };
  if (listed) p.tasks.get(id).pendingRequests.push({ ...request, ...more });
  p.tasks.get(id).status = "waiting_for_input";
  tell(p, id, "permission", { ...request, deadline: Date.now() + 86_400_000 }, turnId);
};
const step = (p, id, toolCallId, update, turnId = "t") => tell(p, id, "acp", { update: { sessionUpdate: update.title ? "tool_call" : "tool_call_update", toolCallId, ...update } }, turnId);
const closed = { response: { action: "cancel" }, resolvedAt: "2026-12-24T10:10:00.000Z" };
/** The ways a turn with an open question ends. Nothing is said about the question itself. */
const ENDS = {
  // As recorded: the task's time was up.
  "the limit": (p, id, turnId = "t") => {
    const task = p.tasks.get(id);
    Object.assign(task, { status: "cancelled", availabilityReason: "execution_allocation_expired" });
    for (const request of task.pendingRequests) Object.assign(request, closed);
    task.turns.at(-1).outcome = "cancelled";
    tell(p, id, "cancelled", { stopReason: "cancelled" }, turnId);
    tell(p, id, "status", { status: "cancelled", reason: "execution_allocation_expired" }, null);
    tell(p, id, "status", { status: "cancelled", reason: "sandbox_released" }, null);
  },
  Stop: (p, id, turnId = "t") => {
    const task = p.tasks.get(id);
    task.status = "cancelled";
    task.turns.at(-1).outcome = "cancelled";
    tell(p, id, "cancelled", { stopReason: "cancelled" }, turnId);
  },
  "an error": (p, id, turnId = "t") => {
    const task = p.tasks.get(id);
    task.status = "failed";
    task.turns.at(-1).outcome = "failed";
    tell(p, id, "turn_failed", { message: "Internal error" }, turnId);
    tell(p, id, "status", { status: "failed" }, null);
  },
};
const box = () => $('main [aria-label="Permission request"]');
const main = () => text($("main"));
const times = (part) => main().split(part).length - 1;
const row = (title = TITLE) => [...doc.querySelectorAll('[role="button"]')].find((el) => text(el).includes(title));
const waits = () => until("the question", () => box() && doc.title === WAITING);
/** The page opens its only chat by itself. Opened once more by the test, the task would be read a second time, which hides what one read leaves. */
const open = async (p, net = stays(p)) => {
  await app.open(p.endpoint, net);
  await until("its history", () => s().views[app.sessionOf(s().selectedWorkspace)]?.loaded);
  await app.settle(30);
};
/** A reload, of which everything counts that the tab showed meanwhile. */
const reload = async (p, net) => {
  await app.close();
  doc.title = "Suneiro";
  await app.settle();
  titles.length = shown.length = 0;
  await open(p, net);
};
const asksNothing = (when) => {
  assert.ok(!box(), `${when}: no box`);
  assert.doesNotMatch(main(), /Waiting for your answer/, when);
  assert.ok(!button("Yes, proceed"), when);
  assert.equal(doc.title, "Suneiro", when);
  assert.ok(!$("[data-task-line]"), `${when}: no line at the top`);
  if (row()) assert.doesNotMatch(row().outerHTML, /Needs your answer/, when);
};
const neverAsked = (when) => {
  asksNothing(when);
  assert.ok(!titles.includes(WAITING), `${when}: not for a moment either`);
  assert.deepEqual(shown, [], `${when}: no notification`);
};

// ---- After the end ----

for (const [width, height] of [[1440, 900], [390, 844]])
  for (const [how, end] of Object.entries(ENDS))
    test(`${width} px, ended by ${how}: the question is over, live and after a reload, and its line stays once`, () =>
      run(async (p) => {
        win.happyDOM.setViewport({ width, height });
        const id = await start(p);
        await open(p);
        ask(p, id, "q1");
        await waits();
        end(p, id);
        await until("the end", () => main().includes(NO_ANSWER));
        await app.settle(30);
        const says = (when) => {
          assert.equal(times(NO_ANSWER), 1, when);
          if (how === "the limit") {
            assert.equal(times(LIMIT), 1, when);
            assert.ok(main().indexOf(NO_ANSWER) < main().indexOf(LIMIT), when);
          }
        };
        asksNothing("live");
        says("live");
        for (const place of ["in front", "in the background"]) {
          here = place === "in front";
          await reload(p);
          neverAsked(`after a reload ${place}`);
          says(`after a reload ${place}`);
        }
      }));

test("a reload before the end keeps the question with its time left, and the end then closes it", () =>
  run(async (p) => {
    const id = await start(p);
    ask(p, id, "q1", { deadline: Date.now() + 6 * 60_000 });
    for (let i = 0; i < 2; i++) {
      await open(p);
      await waits();
      assert.equal(text($("main [data-answer-time]")), "Waiting for your answer · 6 min left");
      assert.match(row().outerHTML, /Needs your answer/);
    }
    ENDS["the limit"](p, id);
    await until("the end", () => main().includes(LIMIT));
    asksNothing("live");
    await reload(p);
    neverAsked("after a reload");
  }));

test("a long history is read in parts: a question whose end is in a later one isn't shown meanwhile", () =>
  run(async (p) => {
    const id = await start(p);
    ask(p, id, "q1");
    ENDS["the limit"](p, id);
    here = false;
    await reload(p);
    neverAsked("after a reload");
    assert.equal(times(NO_ANSWER), 1);
  }, { eventPage: 1 }));

for (const [what, says] of Object.entries({
  "a response": { response: { action: "cancel" } },
  "the time it was closed": { resolvedAt: "2026-12-24T10:10:00.000Z" },
  "nothing about it any more": null,
}))
  test(`the task says that the question is closed (${what}), its events don't: the task counts`, () =>
    run(async (p) => {
      const id = await start(p);
      ask(p, id, "q1", says ?? { listed: false });
      p.tasks.get(id).status = "running";
      here = false;
      await reload(p);
      neverAsked("after a reload");
      // The next one of the same turn is open.
      ask(p, id, "q2");
      await waits();
    }));

test("a read of the task that began before the question doesn't close it", () =>
  run(async (p) => {
    const id = await start(p);
    const net = stays(p);
    let hold = false;
    let release;
    let asked = 0;
    await open(p, async (url, init) => {
      const answer = await net(url, init);
      if (hold && new URL(url).pathname === `/v1/tasks/${id}`) {
        hold = false;
        asked++;
        await new Promise((r) => (release = r));
      }
      return answer;
    });
    hold = true;
    void app.api.connectSession(app.sessionOf(id));
    await until("the read", () => asked);
    ask(p, id, "q1");
    await until("the question", () => box());
    await act(async () => release());
    await app.settle(30);
    assert.ok(box());
    assert.equal(doc.title, WAITING);
  }));

test("the task can't be read after a reload: what its events say counts, and the open question is there", () =>
  run(async (p) => {
    const id = await start(p);
    ask(p, id, "q1");
    const net = stays(p);
    await app.open(p.endpoint, (url, init) => (new URL(url).pathname === `/v1/tasks/${id}` ? Promise.reject(new TypeError("Failed to fetch")) : net(url, init)));
    await waits();
  }));

test("a task whose time is about to end still runs: its question is open everywhere and its step spins", () =>
  run(async (p) => {
    const id = await start(p);
    step(p, id, "s1", { ...COMMAND, status: "in_progress" });
    ask(p, id, "q1");
    p.tasks.get(id).availabilityReason = "execution_allocation_ending";
    await open(p);
    await waits();
    assert.match(row().outerHTML, /Needs your answer/);
    assert.match(cards()[0], SPINS);
    // One that comes while the end of the task is looked for.
    const net = stays(p, { cut: true });
    let late = true;
    await reload(p, async (url, init) => {
      const answer = await net(url, init);
      if (late && new URL(url).pathname === `/v1/tasks/${id}`) {
        late = false;
        ask(p, id, "q2");
      }
      return answer;
    });
    assert.deepEqual(s().views[id].permissions.map((x) => x.requestId).sort(), [uuid("q1"), uuid("q2")]);
  }));

test("answered in another browser: no box after a reload, and no line that nobody answered", () =>
  run(async (p) => {
    const id = await start(p);
    await open(p);
    ask(p, id, "q1");
    await waits();
    await post(p, `/v1/tasks/${id}/permissions/${uuid("q1")}/answer`, { expectedVersion: 1, response: { outcome: { outcome: "selected", optionId: "yes" } } });
    await until("no question", () => !box());
    await reload(p);
    neverAsked("after a reload");
    ENDS.Stop(p, id);
    await until("the end", () => main().includes("Stopped (cancelled)"));
    assert.equal(times("got no answer"), 0);
  }));

test("two questions, one answered: only the other one is there after a reload, and the end closes it", () =>
  run(async (p) => {
    const id = await start(p);
    ask(p, id, "q1");
    ask(p, id, "q2");
    await post(p, `/v1/tasks/${id}/permissions/${uuid("q1")}/answer`, { expectedVersion: 1, response: { outcome: { outcome: "selected", optionId: "yes" } } });
    await reload(p);
    await waits();
    assert.deepEqual(s().views[id].permissions.map((x) => x.requestId), [uuid("q2")]);
    ENDS["the limit"](p, id);
    await until("the end", () => main().includes(LIMIT));
    asksNothing("live");
    await reload(p);
    neverAsked("after a reload");
    assert.equal(times(NO_ANSWER), 1);
  }));

test("events that come twice or late bring nothing back, and leave one line", () =>
  run(async (p) => {
    const id = await start(p);
    await open(p);
    ask(p, id, "q1");
    await waits();
    const [question] = p.tasks.get(id).events.slice(-1);
    ENDS["the limit"](p, id);
    tell(p, id, "permission", question.payload);
    tell(p, id, "cancelled", { stopReason: "cancelled" });
    // Its turn has ended before anyone could see it.
    ask(p, id, "q-late", { listed: false });
    p.tasks.get(id).status = "cancelled";
    step(p, id, "last", { title: "The last event" });
    const items = (kind) => app.useStore.getState().views[id].transcript.items.filter((it) => it.kind === kind);
    await until("the last event", () => items("tool").some((it) => it.call.title === "The last event"));
    await app.settle(30);
    assert.equal(items("turnEnd").length, 1, "one turn has one end");
    asksNothing("live");
    assert.equal(times(NO_ANSWER), 1);
    await reload(p);
    neverAsked("after a reload");
    assert.equal(times(NO_ANSWER), 1);
  }));

test("the end of a turn doesn't close the question of the next one, also after a reload", () =>
  run(async (p) => {
    const id = await start(p);
    await open(p);
    ask(p, id, "q1");
    await waits();
    const task = p.tasks.get(id);
    task.turns.push({ id: "t2", commandId: crypto.randomUUID(), outcome: "running", createdAt: "2026-12-24T10:00:00.000Z" });
    tell(p, id, "user_message", { text: "Go on" }, "t2");
    ask(p, id, "q2", { turnId: "t2" });
    await until("both", () => s().views[id].permissions.length === 2);
    Object.assign(task.pendingRequests[0], closed);
    tell(p, id, "cancelled", { stopReason: "cancelled" }, "t");
    const left = () => s().views[id].permissions.map((x) => x.requestId);
    await until("the first one's end", () => left().length === 1);
    for (const when of ["live", "after a reload"]) {
      assert.deepEqual(left(), [uuid("q2")], when);
      assert.ok(box(), when);
      assert.equal(doc.title, WAITING, when);
      assert.match(row().outerHTML, /Needs your answer/, when);
      if (when === "live") await reload(p);
    }
  }));

test("the list says that the task has ended while its stream brings nothing: the question is over", () =>
  run(async (p) => {
    const stream = {};
    const id = await start(p);
    await open(p, stays(p, stream));
    ask(p, id, "q1");
    await waits();
    await app.settle(30);
    stream.cut = true;
    ENDS["the limit"](p, id);
    await app.look();
    await until("the end", () => !box());
    asksNothing("after the list");
  }));

test("an archived chat asks nothing", () =>
  run(async (p) => {
    const id = await start(p);
    ask(p, id, "q1");
    ENDS.Stop(p, id);
    assert.ok((await post(p, `/v1/tasks/${id}/archive`, {})).ok);
    await app.open(p.endpoint, stays(p));
    await act(() => actions.openArchived(id));
    await until("its history", () => main().includes(NO_ANSWER));
    await app.settle(30);
    asksNothing("archived");
    assert.deepEqual(s().views[id].permissions, []);
    assert.equal(times(NO_ANSWER), 1);
  }));

browserTest("a finished chat opened by its address asks nothing", async (b) => {
  b.session = "user_a";
  const cloud = b.cloudOf("user_a");
  const made = await cloud.fetch(`${cloud.endpoint}/v1/tasks`, {
    method: "POST",
    headers: { Authorization: `Bearer ${FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() },
    body: JSON.stringify({ source: { repositoryId: FAKE_REPO.id, revision: REVISION }, agent: { family: "codex" }, prompt: TITLE }),
  });
  const { id } = (await made.json()).task;
  // Its first turn has ended already.
  tell(cloud, id, "user_message", { text: "Go on" }, "t2");
  ask(cloud, id, "q1", { turnId: "t2" });
  ENDS["the limit"](cloud, id, "t2");
  const page = await b.visit(b.tab(), new URL(`/tasks/${id}`, APP).href);
  await inApp(page);
  const { useStore } = await page.server.ssrLoadModule("/src/lib/store.ts");
  await page.until("its history", () => useStore.getState().views[id]?.transcript.items.some((it) => it.kind === "unanswered"));
  await page.until("the task", () => useStore.getState().views[id].ended);
  assert.deepEqual(useStore.getState().views[id].permissions, []);
  assert.notEqual(page.doc.title, WAITING);
  assert.ok(!page.doc.querySelector('[aria-label="Permission request"]'));
  assert.doesNotMatch(page.text(), /Needs your answer|Waiting for your answer/);
});

// ---- Steps that never got their end ----

const cards = () => [...doc.querySelectorAll("main button")].filter((el) => text(el).includes(COMMAND.title)).map((el) => el.querySelector("svg").getAttribute("class"));
const SPINS = /animate-spin/;
const RESULT = /lucide-check|lucide-x\b/;

for (const [how, end] of Object.entries(ENDS))
  test(`a step without an end doesn't spin once its turn has ended (${how}), and shows no result`, () =>
    run(async (p) => {
      const id = await start(p);
      await open(p);
      step(p, id, "s1", { ...COMMAND, status: "in_progress" });
      step(p, id, "s2", { ...COMMAND, status: "in_progress" });
      step(p, id, "s2", { status: "completed" });
      await until("both steps", () => cards().length === 2 && RESULT.test(cards()[1]));
      assert.match(cards()[0], SPINS, "its turn runs");
      end(p, id);
      await until("the end", () => s().views[id].transcript.items.some((it) => it.kind === "turnEnd"));
      // Late news of a step that still can't be running.
      step(p, id, "s1", { status: "in_progress" });
      await app.settle(30);
      for (const when of ["live", "after a reload"]) {
        const [first, second] = cards();
        assert.doesNotMatch(first, SPINS, when);
        assert.doesNotMatch(first, RESULT, when);
        assert.match(second, /lucide-check/, `${when}: one that ended keeps its result`);
        if (when === "live") await reload(p);
      }
      // Its result came after all.
      step(p, id, "s1", { status: "completed" });
      await until("its result", () => /lucide-check/.test(cards()[0]));
    }));

test("a step of the turn that runs spins, also after an earlier turn ended, and after a reload", () =>
  run(async (p) => {
    const id = await start(p);
    await open(p);
    step(p, id, "s1", { ...COMMAND, status: "in_progress" });
    tell(p, id, "turn_completed", { stopReason: "end_turn" });
    p.tasks.get(id).turns.push({ id: "t2", commandId: crypto.randomUUID(), outcome: "running", createdAt: "2026-12-24T10:00:00.000Z" });
    tell(p, id, "user_message", { text: "Go on" }, "t2");
    step(p, id, "s2", { ...COMMAND, status: "in_progress" }, "t2");
    await until("both steps", () => cards().length === 2);
    await reload(p);
    assert.doesNotMatch(cards()[0], SPINS);
    assert.match(cards()[1], SPINS);
  }));

test("the desktop's local chats keep their steps as the agent reported them", async () => {
  const { applyEvents, emptyTranscript } = await app.load("/src/lib/transcript.ts");
  const update = { sessionUpdate: "tool_call", toolCallId: "s1", ...COMMAND, status: "in_progress" };
  const { items } = applyEvents(emptyTranscript(), [{ type: "sessionUpdate", sessionId: "x", update }, { type: "turnEnd", sessionId: "x", stopReason: "cancelled", ts: 1 }]);
  assert.equal(items[0].call.status, "in_progress");
});
