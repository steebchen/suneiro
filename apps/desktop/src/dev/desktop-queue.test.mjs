import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { createServer } from "vite";

// Mac app: what the user writes while the agent works, in a chat on this Mac and in a cloud chat, over a scripted core.
const win = new Window({ url: "http://localhost/", width: 1440, height: 900 });
for (const name of ["document", "localStorage", "sessionStorage", "HTMLElement", "Element", "Node", "Event", "KeyboardEvent", "MouseEvent", "MutationObserver", "ResizeObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "innerWidth", "innerHeight"])
  Object.defineProperty(globalThis, name, { value: typeof win[name] === "function" && /^[a-z]/.test(name) ? win[name].bind(win) : win[name], configurable: true, writable: true });
globalThis.window = win;
globalThis.CSS ??= {};
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
win.document.hasFocus = () => true;
win.HTMLElement.prototype.scrollIntoView ??= () => {};

const server = await createServer({ root: fileURLToPath(new URL("../..", import.meta.url)), logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
test.after(() => server.close());
const load = (path) => server.ssrLoadModule(path);
const [{ setTransport }, { setPlatform }] = await Promise.all(["/src/lib/transport.ts", "/src/lib/platform.ts"].map(load));

const core = { calls: [], emit: null, path: "", connect: () => null, send: async () => null, steer: async () => "sent", queue: {} };
const COMMANDS = {
  session_accounts: () => ({}),
  get_settings: () => ({ theme: "system", loadout: [], enabledAgents: ["claude"], opencodeModels: [] }),
  chrome_info: () => ({ available: false, extensionUrl: null, status: null }),
  list_repos: () => [{ id: "repo", name: "octo/hello", path: "/tmp/hello", defaultBranch: "main" }],
  list_workspaces: () => [{ id: "ws", repoId: "repo", name: "Oslo", branch: "oslo", baseBranch: "main", path: core.path, status: "ready", createdAt: 1, title: "", archivedAt: null, unread: false }],
  list_sessions: () => [{ id: "chat", workspaceId: "ws", agentId: "claude", acpSessionId: null, title: "", createdAt: 1, model: null, effort: null, parentSessionId: null }],
  session_events: () => [],
  cloud_account: () => ({ configured: true, endpoint: "https://cloud.test", connected: true, subject: "user_1", notice: null }),
  // Only the core's event `cloudQueue` says that messages wait in the cloud, never this.
  cloud_capabilities: () => ({ schemaVersion: 1, agents: [], features: { events: true, messageQueue: true } }),
  supervision_inbox: () => [],
  connect_session: () => core.connect(),
  send_prompt: (args) => core.send(args),
  steer: (args) => core.steer(args),
  queue_message: (args) => core.queue.message(args),
  queue_change: (args) => core.queue.change(args),
  queue_lookup: (args) => core.queue.lookup(args),
};
setTransport({
  kind: "tauri",
  subscribe: async (listener) => void (core.emit = listener),
  stream: async () => {},
  invoke: async (command, args) => {
    core.calls.push([command, args]);
    return COMMANDS[command] ? COMMANDS[command](args) : command.startsWith("list_") ? [] : null;
  },
});
setPlatform({
  kind: "desktop",
  openUrl: async () => {}, pickDirectory: async () => null, pickFiles: async () => [], pickBlobs: async () => [], confirm: async () => false,
  notify: async () => {}, hasBadge: () => false, setBadgeCount: async () => {}, reportError: async () => {},
  onMenu: () => () => {}, onUpdate: () => () => {}, onFileDrop: () => () => {},
});
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await load("/src/App.tsx");
const { actions, useStore } = await load("/src/lib/store.ts");
const initial = useStore.getState();

const doc = win.document;
const $ = (selector) => doc.querySelector(selector);
const text = (el) => el?.textContent.replace(/\s+/g, " ").trim() ?? null;
const settle = (ms = 0) => act(() => new Promise((r) => setTimeout(r, ms)));
const until = async (what, done) => {
  for (let i = 0; i < 400; i++) {
    if (done()) return;
    await settle(5);
  }
  assert.fail(`timed out: ${what}`);
};
const button = (name, within = doc) => [...within.querySelectorAll("button")].find((b) => text(b) === name || b.getAttribute("aria-label") === name);
const click = (el) => act(async () => el.click());
const composer = () => $("[data-composer]");
const set = (el, value) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value").set.call(el, value);
    el.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
const type = (value) => set(composer(), value);
const press = (key, more = {}) => act(async () => void doc.activeElement.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...more })));
const calls = (command) => core.calls.filter(([name]) => name === command).map(([, args]) => args);
const sent = () => calls("send_prompt").map((a) => a.text);
const steered = () => calls("steer").map((a) => a.text);
const view = () => useStore.getState().views.chat;
const rows = () => [...doc.querySelectorAll("[data-queued]")];
const list = () => rows().map((row) => [text(row.querySelector("[data-queued-text]")), text(row.querySelector("[data-queue-state]"))]);
const events = (...all) => act(async () => core.emit(all.map((e) => ({ sessionId: "chat", ...e }))));
const at = (state) => ({ type: "sessionState", state, error: null });
const end = (stopReason = "end_turn") => [{ type: "turnEnd", stopReason, ts: Date.now() }, at("idle")];
/** The core stopped the turn for a message that goes out in its place. No one pressed Stop. */
const replaced = (stopReason = "cancelled") => [{ type: "turnEnd", stopReason, ts: Date.now(), forMessage: true }, at("idle")];
let seq = 0;
const cloud = (event) => ({ type: "cloudEvent", seq: ++seq, event: { sessionId: "chat", cloudSeq: seq, ...event } });
const theirs = (words) => ({ type: "userMessage", text: words, ts: 1 });

const run = async (path, body, steering = false) => {
  // A message that the core has taken is in the chat.
  const steer = async (args) => (core.emit([{ sessionId: "chat", ...theirs(args.text) }]), "sent");
  Object.assign(core, { calls: [], path, connect: () => null, send: async () => null, steer, queue: {} });
  seq += 100;
  useStore.setState(initial, true);
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const ui = createRoot(container);
  try {
    await act(async () => ui.render(createElement(App)));
    await until("the app", () => useStore.getState().ready);
    await act(async () => actions.selectWorkspace("ws"));
    await until("the chat", () => composer() && view()?.loaded);
    await events({ type: "sessionCapabilities", capabilities: { steering, images: true, resume: false, load: false } }, theirs("Fix it"), at("running"));
    await body();
  } finally {
    await act(async () => ui.unmount());
    container.remove();
  }
};
const LOCAL = "/Users/dev/oslo";
const CLOUD = "phantom://task";

test("bug 3: ⌘Enter and Ctrl+Enter go out now, not after the turn", () =>
  run(LOCAL, async () => {
    await act(async () => composer().focus());
    await type("One");
    await press("Enter", { metaKey: true });
    await type("Two");
    await press("Enter", { ctrlKey: true });
    assert.deepEqual([steered(), view().queued.map((q) => q.text)], [["One", "Two"], []]);
  }));

test("a chat on this Mac: Send beside Stop, and its arrow has the two ways", () =>
  run(LOCAL, async () => {
    assert.equal(composer().placeholder, "Add a message for after this turn…");
    assert.ok(!button("Send after this turn") && button("Stop"));
    await type("And docs");
    assert.ok(button("Send after this turn") && button("Stop"));
    const more = button("More ways to send");
    assert.deepEqual([more.getAttribute("aria-haspopup"), more.getAttribute("aria-expanded")], ["menu", "false"]);
    await click(more);
    assert.equal(more.getAttribute("aria-expanded"), "true");
    const ways = [...doc.querySelectorAll("[role=menu] [role=menuitem]")];
    assert.match(text(ways[0]), /^Send after this turn/);
    assert.match(text(ways[1]), /^Stop and send now.*Stops what the agent is doing\. Its files stay\./);
    assert.ok(doc.activeElement === ways[0]);
    await press("ArrowDown");
    assert.ok(doc.activeElement === ways[1]);
    await press("Escape");
    assert.ok(!$("[role=menu]"));
    assert.ok(doc.activeElement === more, "the focus goes back");
    assert.equal(calls("cancel_prompt").length, 0, "that Escape was the menu's");
    await click(more);
    await click([...doc.querySelectorAll("[role=menuitem]")][1]);
    assert.deepEqual([steered(), sent(), composer().value, list()], [["And docs"], [], "", []]);
    assert.ok(doc.activeElement === composer());
  }));

test("a chat on this Mac: Enter waits, ⌘Enter and Ctrl+Enter go now", () =>
  run(LOCAL, async () => {
    await act(async () => composer().focus());
    await type("One");
    await press("Enter");
    assert.deepEqual([list(), steered()], [[["One", "Waiting · 1 of 1"]], []]);
    assert.doesNotMatch(text($("[data-queue]")), /Keep this page open/);
    await type("Two");
    await press("Enter", { metaKey: true });
    await type("Three");
    await press("Enter", { ctrlKey: true });
    assert.deepEqual([steered(), list().map(([w]) => w)], [["Two", "Three"], ["One"]]);
    await type("Four");
    await press("Enter", { shiftKey: true });
    assert.equal(steered().length, 2);
    await press("Escape");
    assert.equal(calls("cancel_prompt").length, 1);
    await events(...end());
    await until("sent", () => sent().length === 1);
    assert.deepEqual(sent(), ["One"]);
  }));

test("an agent that takes a message while it works: Send now", () =>
  run(LOCAL, async () => {
    await type("And docs");
    await click(button("More ways to send"));
    const [, now] = doc.querySelectorAll("[role=menuitem]");
    assert.match(text(now), /^Send now/);
    assert.doesNotMatch(text(now), /Stops/);
    await click(now);
    assert.deepEqual(steered(), ["And docs"]);
  }, true));

test("a message that stops the turn to go out now leaves the others waiting: they go out after it", () =>
  run(LOCAL, async () => {
    await act(async () => composer().focus());
    await type("One");
    await press("Enter");
    let answer;
    core.steer = () => new Promise((r) => (answer = r));
    await type("Now");
    await press("Enter", { metaKey: true });
    // What the core does without steering: it ends the turn, and says that it was for a message, then prompts.
    await events(...replaced());
    await events(theirs("Now"), at("running"));
    await act(async () => answer("sent"));
    assert.deepEqual(list(), [["One", "Waiting · 1 of 1"]]);
    await events(...end());
    await until("sent", () => sent().length === 1);
    assert.deepEqual(sent(), ["One"]);
  }));

const STOPPED = "Not sent: the task was stopped.";
/** What the core answers when the user's Stop came before the agent had the message. */
const BACK = { outcome: "stopped", message: STOPPED };
/** Every message sent now, until the test says what came of it. */
const answers = () => {
  const open = new Map();
  core.steer = ({ text: words }) => new Promise((ok, fail) => open.set(words, { ok: () => act(async () => ok("interrupted")), back: () => act(async () => fail(BACK)), fail: () => act(async () => fail("repository scheduling is paused")) }));
  return (words) => open.get(words);
};
const wait = async (...all) => {
  await act(async () => composer().focus());
  for (const words of all) {
    await type(words);
    await press("Enter");
  }
};
const now = async (words) => {
  await type(words);
  await press("Enter", { metaKey: true });
};
const held = (...all) => all.map((words) => [words, STOPPED]);

for (const [how, stop] of [["the button", () => click(button("Stop"))], ["Esc", () => press("Escape")]])
  for (const [when, turns] of [["before the turn's end", (answer) => [() => events(...end("cancelled")), () => answer.back()]], ["whose answer comes first", (answer) => [() => answer.back(), () => events(...end("cancelled"))]], ["after the turn's end", (answer) => [() => answer.back()]]])
    test(`Stop by ${how}, ${when}: the message sent now is back, with Send, and nothing goes out by itself`, () =>
      run(LOCAL, async () => {
        const answer = answers();
        await wait("One");
        await now("Now");
        // The next turn is being made ready.
        if (when === "after the turn's end") await events(...replaced(), at("running"));
        await stop();
        assert.equal(calls("cancel_prompt").length, 1);
        for (const step of turns(answer("Now"))) await step();
        await events(at("idle"));
        await settle(20);
        assert.deepEqual([list(), sent(), steered()], [held("One", "Now"), [], ["Now"]]);
        assert.equal(useStore.getState().toast, null, "no error");
        core.send = async () => events(theirs("Now"), at("running"));
        await click(button("Send", rows()[1]));
        await until("sent", () => sent().length === 1);
        await events(...end());
        await settle(20);
        assert.deepEqual([sent(), list()], [["Now"], held("One")], "once, and the other still waits for the user");
      }));

test("a waiting message sent now and taken back is in its place again, with its picture", () =>
  run(LOCAL, async () => {
    const answer = answers();
    await wait("One");
    await act(async () => actions.queue("chat", "Two", ["/tmp/a.png"]));
    await wait("Three");
    await click(button("Stop and send now", rows()[1]));
    await press("Escape");
    await events(...end("cancelled"));
    await answer("Two").back();
    assert.deepEqual([list(), view().queued.map((q) => q.images)], [held("One", "Two", "Three"), [[], ["/tmp/a.png"], []]]);
  }));

test("Stop just after the handover: it stops the message's own turn, and the message is only in the chat", () =>
  run(LOCAL, async () => {
    const answer = answers();
    await wait("One");
    await now("Now");
    await events(...replaced(), at("running"), theirs("Now"));
    await press("Escape");
    await answer("Now").ok();
    await events(...end("cancelled"));
    await settle(20);
    assert.deepEqual([list(), sent()], [held("One"), []]);
  }));

test("Stop, and then a message sent now while the agent is still stopping: it goes out, and the others stay held", () =>
  run(LOCAL, async () => {
    const answer = answers();
    await wait("One");
    await press("Escape");
    await now("Now");
    // The end is the user's Stop, whatever came after it.
    await events(...end("cancelled"), at("running"), theirs("Now"));
    await answer("Now").ok();
    await events(...end());
    await settle(20);
    assert.deepEqual([list(), sent(), steered()], [held("One"), [], ["Now"]]);
  }));

test("two messages sent now shortly after each other: the others wait on, and go out after the last one's turn", () =>
  run(LOCAL, async () => {
    const answer = answers();
    await wait("One");
    await now("Two");
    await now("Three");
    await events(...replaced(), at("running"), theirs("Two"));
    await answer("Two").ok();
    assert.deepEqual(list(), [["One", "Waiting · 1 of 1"]]);
    await events(...replaced(), at("running"), theirs("Three"));
    await answer("Three").ok();
    await settle(20);
    assert.deepEqual([list(), sent()], [[["One", "Waiting · 1 of 1"]], []]);
    await events(...end());
    await until("sent", () => sent().length === 1);
    assert.deepEqual(sent(), ["One"]);
  }));

test("the first of two is through, and the turn ends by itself before the second has it: nothing goes out in between", () =>
  run(LOCAL, async () => {
    const answer = answers();
    await wait("One");
    await now("Two");
    await now("Three");
    await events(...replaced(), at("running"), theirs("Two"));
    await answer("Two").ok();
    await events(...end());
    await settle(20);
    assert.deepEqual(sent(), []);
    // All in one frame, and after the answer.
    await answer("Three").ok();
    await events(theirs("Three"), at("running"), ...end());
    await until("sent", () => sent().length === 1);
    assert.deepEqual(sent(), ["One"]);
  }));

test("the turn ends by itself as the message goes out, all in one frame: the next one doesn't go out beside it", () =>
  run(LOCAL, async () => {
    const answer = answers();
    await wait("One");
    await now("Now");
    await answer("Now").ok();
    await events(...end(), theirs("Now"), at("running"));
    await settle(20);
    assert.deepEqual([sent(), list()], [[], [["One", "Waiting · 1 of 1"]]]);
  }));

for (const order of [["Two", "Three"], ["Three", "Two"]])
  test(`Stop takes back both messages sent now, in their order (${order[0]} first)`, () =>
    run(LOCAL, async () => {
      const answer = answers();
      await wait("One");
      await now("Two");
      await now("Three");
      await press("Escape");
      await events(...end("cancelled"));
      for (const words of order) await answer(words).back();
      await settle(20);
      assert.deepEqual([list(), sent()], [held("One", "Two", "Three"), []]);
    }));

test("one of two can't go out for another reason: it is back with its reason, and the others wait for the second one's turn", () =>
  run(LOCAL, async () => {
    const answer = answers();
    await wait("One");
    await now("Two");
    await now("Three");
    await events(...replaced());
    await answer("Two").fail();
    assert.match(useStore.getState().toast.text, /paused/);
    assert.deepEqual(list().map(([words]) => words), ["One", "Two"]);
    assert.match(list()[0][1], /^Waiting/);
    await events(at("running"), theirs("Three"));
    await answer("Three").ok();
    await settle(20);
    assert.deepEqual([sent(), list()[0]], [[], ["One", "Waiting · 1 of 2"]]);
  }));

for (const late of [false, true])
  test(`a message sent now can't go out although the turn was stopped for it${late ? ", said before the turn's end is known" : ""}: the user sends them`, () =>
    run(LOCAL, async () => {
      const answer = answers();
      await wait("One");
      await now("Now");
      if (!late) await events(...replaced());
      await answer("Now").fail();
      if (late) await events(...replaced());
      await settle(20);
      assert.deepEqual([list(), sent()], [[["One", "Not sent."], ["Now", "Not sent."]], []]);
      assert.ok(button("Send", rows()[0]) && button("Send", rows()[1]));
    }));

test("an agent that takes a message while it works: Stop holds only what waits", () =>
  run(LOCAL, async () => {
    await wait("One");
    await now("Now");
    await events(theirs("Now"));
    await press("Escape");
    await events(...end("cancelled"));
    assert.deepEqual([list(), steered(), sent()], [held("One"), ["Now"], []]);
  }, true));

for (const [what, how, said] of [["a Stop", end("cancelled"), "Not sent: the task was stopped."], ["a failed turn", end("refusal"), "Not sent."], ["an error", [{ type: "sessionState", state: "error", error: "gone" }], "Not sent."]])
  test(`a chat on this Mac: after ${what} waiting messages have Send, and no editor sends them`, () =>
    run(LOCAL, async () => {
      await act(async () => composer().focus());
      await type("One");
      await press("Enter");
      await events(...how);
      assert.deepEqual(list(), [["One", said]]);
      await click(button("Edit this message"));
      await click(button("Cancel"));
      await click(button("Edit this message"));
      await set($("[data-queue-editor]"), "One, changed");
      await click(button("Save"));
      await settle(20);
      assert.deepEqual(sent(), []);
      assert.deepEqual(list(), [["One, changed", said]]);
      await click(button("Send", rows()[0]));
      await until("sent", () => sent().length === 1);
      assert.deepEqual([sent(), list()], [["One, changed"], []]);
    }));

for (const save of [true, false])
  test(`the turn ends well while the editor is open: ${save ? "Save sends the new text" : "Cancel the old one"}`, () =>
    run(LOCAL, async () => {
      await act(async () => composer().focus());
      await type("One");
      await press("Enter");
      await click(button("Edit this message"));
      await set($("[data-queue-editor]"), "One, changed");
      await events(...end());
      await settle(20);
      assert.deepEqual(sent(), []);
      await click(button(save ? "Save" : "Cancel"));
      await until("sent", () => sent().length === 1);
      assert.deepEqual(sent(), [save ? "One, changed" : "One"]);
    }));

test("the message above is deleted, or the turn is stopped, while one is edited: the new text stays", () =>
  run(LOCAL, async () => {
    await act(async () => composer().focus());
    for (const words of ["One", "Two"]) {
      await type(words);
      await press("Enter");
    }
    await click(button("Edit this message", rows()[1]));
    await set($("[data-queue-editor]"), "Two, changed");
    await click(button("Delete this message", rows()[0]));
    assert.equal($("[data-queue-editor]")?.value, "Two, changed");
    await events(...end("cancelled"));
    assert.equal($("[data-queue-editor]")?.value, "Two, changed");
    await click(button("Save"));
    assert.deepEqual([list(), sent()], [[["Two, changed", "Not sent: the task was stopped."]], []]);
  }));

test("the Mac app's cloud chat: every way of Enter waits, and nothing is stopped", () =>
  run(CLOUD, async () => {
    await act(async () => composer().focus());
    await type("One");
    await press("Enter");
    await type("Two");
    await press("Enter", { metaKey: true });
    assert.ok(!button("More ways to send") && !button("Stop and send now"));
    assert.deepEqual(list(), [["One", "Waiting · 1 of 2"], ["Two", "Waiting · 2 of 2"]]);
    assert.match(text($("[data-queue]")), /Keep this page open, or these won't be sent\./);
    assert.deepEqual([steered(), sent(), calls("cancel_prompt").length], [[], [], 0]);
  }));

/** The core names only some of the cloud's codes. Any other refusal with this status reads the same. */
const REFUSED = "Suneiro Cloud refused this (http_error, HTTP 409); it was not retried.";
/** Until 0.12.1. */
const OLD_REFUSED = "Phantom http_error (HTTP 409); command was not retried";
/** Two messages wait, and the first is refused when its turn comes. */
const refused = async (said = REFUSED) => {
  await act(async () => composer().focus());
  await events(cloud(theirs("Fix it")), cloud(at("running")));
  await type("One");
  await press("Enter");
  await type("Two");
  await press("Enter");
  core.send = async () => Promise.reject(said);
  await events(...end().map(cloud));
  await until("tried", () => sent().length === 1);
  await settle(20);
};

for (const words of [REFUSED, OLD_REFUSED]) test(`the Mac app's cloud chat: another device's turn is first, and the message waits on in its place (${words.slice(0, 14)}…)`, () =>
  run(CLOUD, async () => {
    // Asked again, the core knows of that turn.
    core.connect = () => sent().length && core.emit([cloud(theirs("From the phone")), cloud(at("running"))].map((e) => ({ sessionId: "chat", ...e })));
    await refused(words);
    assert.deepEqual(list(), [["One", "Waiting · 1 of 2"], ["Two", "Waiting · 2 of 2"]]);
    assert.equal(useStore.getState().toast, null);
    assert.doesNotMatch(text($("[data-queue]")), /paused/);
    core.connect = () => null;
    core.send = async () => null;
    await events(...end().map(cloud));
    await until("sent", () => sent().length === 2);
    assert.deepEqual([sent(), list().map(([w]) => w)], [["One", "One"], ["Two"]]);
  }));

test("the Mac app's cloud chat: refused although no turn runs, the message is held with its reason, as before", () =>
  run(CLOUD, async () => {
    await refused();
    assert.deepEqual(list().map(([w]) => w), ["One", "Two"]);
    assert.match(useStore.getState().toast.text, /HTTP 409/);
    assert.match(text($("[data-queue]")), /paused/);
    assert.ok(button("Send", rows()[0]));
  }));

// ---- A cloud that keeps the messages itself (`features.messageQueue`): the core says so with its list ----

const item = (id, words, more = {}) => ({ id, text: words, images: 0, version: 1, state: "waiting", ...more });
/** The list as the core tells it (`Event::CloudQueue`). */
const waiting = (items, more = {}) => ({ type: "cloudQueue", items, limit: 5, ...more });
const inCloud = (items, body) =>
  run(CLOUD, async () => {
    await events(waiting(items));
    await act(async () => composer().focus());
    await body();
  });
const enter = async (words, more) => {
  await type(words);
  await press("Enter", more);
};
/** Every command that could be a paid turn. */
const goesOut = () => core.calls.filter(([name, args]) => ["send_prompt", "steer", "queue_message"].includes(name) || (name === "queue_change" && args.change.kind === "send")).map(([name, args]) => [name, args.text ?? args.itemId]);
/** As the core rejects (`QueueProblem`). */
const no = (code, details = {}) => ({ name: "PhantomError", code, status: 409, details, message: "raw", definite: true });
const unclear = (operation, missing = false) => ({ status: 0, details: {}, message: "raw", definite: false, operation, ...(missing ? { missing } : {}) });

test("waiting in the cloud: the list with its rows and buttons, and no word of keeping the app open", () =>
  inCloud([item("a", "Goes first", { now: true }), item("b", "Was held", { state: "held", code: "task_stopped" }), item("c", "Waits", { images: 2 })], async () => {
    assert.deepEqual(list(), [["Goes first", "Goes next"], ["Was held", STOPPED], ["Waits", "Waiting · 2 of 2"]]);
    assert.doesNotMatch(text($("[data-queue]")), /Keep this page open/);
    const names = (row) => [...row.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? text(b));
    assert.deepEqual(rows().map(names), [["Delete this message"], ["Send", "Edit this message", "Delete this message"], ["Stop and send now", "Edit this message", "Delete this message"]]);
    assert.equal(text(rows()[2].querySelector("[data-queued-images]")), "2 images");
    core.queue.change = async () => ({ sent: false });
    await click(button("Stop and send now", rows()[2]));
    await click(button("Send", rows()[1]));
    await click(button("Delete this message", rows()[0]));
    assert.deepEqual(calls("queue_change").map((a) => [a.itemId, a.change]), [["c", { kind: "send", now: true }], ["b", { kind: "send", now: false }], ["a", { kind: "delete" }]]);
    assert.equal(new Set(calls("queue_change").map((a) => a.operation)).size, 3, "each has a key of its own");
  }));

test("waiting in the cloud: Enter waits, ⌘Enter stops and sends, and the app sends nothing at the end of a turn", () =>
  inCloud([], async () => {
    core.queue.message = async () => ({ queued: true });
    await enter("One");
    await enter("Now", { metaKey: true });
    assert.deepEqual(calls("queue_message").map((a) => [a.text, a.whenBusy]), [["One", "queue"], ["Now", "stop"]]);
    await events(waiting([item("n", "Now", { now: true }), item("o", "One")]));
    assert.deepEqual(list(), [["Now", "Goes next"], ["One", "Waiting · 2 of 2"]]);
    // The cloud ends the turn and sends the first: it leaves the list as it comes into the chat.
    await events(...[...end("cancelled"), { ...theirs("Now"), queuedId: "n" }, at("running")].map(cloud));
    assert.deepEqual(list(), [["One", "Waiting · 1 of 1"]]);
    // An answer from before that can't bring it back.
    await events(waiting([item("n", "Now", { now: true }), item("o", "One")]));
    assert.deepEqual(list().map(([w]) => w), ["One"]);
    await events(...end().map(cloud));
    await settle(20);
    assert.deepEqual(goesOut(), [["queue_message", "One"], ["queue_message", "Now"]]);
  }));

test("waiting in the cloud: a message without a clear answer goes again under its key, or is taken away for good", () =>
  inCloud([], async () => {
    core.queue.message = async ({ operation }) => Promise.reject(unclear(operation));
    await enter("One");
    assert.match(list()[0][1], /^Not confirmed\. .*it is never sent twice/);
    const [{ operation }] = calls("queue_message");
    // Read again, the core says that nobody knows: it is one message, not another one in the chat.
    await events({ type: "messageLookup", operation, state: "unsure", seen: 0, text: "One", images: [] });
    assert.deepEqual([view().outgoing, rows().length], [null, 1]);
    core.queue.message = async () => Promise.reject(no("earlier_unconfirmed"));
    await enter("Two");
    assert.equal(list()[1][1], "Not sent. First try the message above again.");
    await click(button("Delete this message", rows()[1]));
    core.queue.message = async () => ({ queued: true });
    await click(button("Try again", rows()[0]));
    assert.deepEqual(calls("queue_message").map((a) => [a.text, a.operation === operation]), [["One", true], ["Two", false], ["One", true]]);
    await events(waiting([item("o", "One")]));
    assert.deepEqual(list(), [["One", "Waiting · 1 of 1"]]);
    core.queue.message = async (args) => Promise.reject(unclear(args.operation, true));
    await enter("Three");
    const lost = calls("queue_message").at(-1).operation;
    await click(button("Delete this message", rows()[1]));
    assert.equal(calls("queue_forget").at(-1).operation, lost, "the core lets the next one past it");
  }));

test("waiting in the cloud: the core finds out by itself that a message had arrived", () =>
  inCloud([], async () => {
    core.queue.message = async ({ operation }) => Promise.reject(unclear(operation));
    await enter("One");
    const [{ operation }] = calls("queue_message");
    await events({ type: "messageLookup", operation, state: "found", seen: 0, queued: true }, waiting([item("o", "One")]));
    await settle(5);
    assert.deepEqual(list(), [["One", "Waiting · 1 of 1"]]);
    assert.equal(calls("queue_message").length, 1);
  }));

test("waiting in the cloud: nothing goes out after Stop, neither what waits nor what is on its way", () =>
  inCloud([item("w", "Waits")], async () => {
    let answer;
    core.queue.message = () => new Promise((_, fail) => (answer = fail));
    await enter("On its way");
    await enter("Behind it");
    await click(button("Stop"));
    assert.equal(calls("cancel_prompt").length, 1);
    // The core has not sent it.
    await act(async () => answer({ ...no("task_stopped"), status: 0 }));
    await events(...end("cancelled").map(cloud), waiting([item("w", "Waits", { state: "held", code: "task_stopped" })]));
    await settle(20);
    assert.deepEqual(list(), held("Waits", "On its way", "Behind it"));
    assert.deepEqual(goesOut(), [["queue_message", "On its way"]]);
  }));

test("waiting in the cloud: a message that got there behind the user's Stop is stopped, too", () =>
  inCloud([], async () => {
    let answer;
    core.queue.message = () => new Promise((ok) => (answer = ok));
    await enter("One");
    await click(button("Stop"));
    await act(async () => answer({ queued: false }));
    assert.equal(calls("cancel_prompt").length, 2);
  }));

test("a follow-up that another device's turn kept waiting is in the list, not in the chat", () =>
  inCloud([], async () => {
    await events(...end().map(cloud));
    core.send = async () => (core.emit([{ sessionId: "chat", ...waiting([item("o", "One")]) }]), { queued: true });
    await enter("One");
    await settle(5);
    assert.deepEqual([sent(), list(), view().outgoing], [["One"], [["One", "Waiting · 1 of 1"]], null]);
  }));

/** What the core says of a paused task (`Event::CloudPause`). */
const paused = (pause = "paused", reason = "paused_at_limit", more = {}) => ({ type: "cloudPause", taskId: "task", pause, reason, keptUntil: null, cause: null, ...more });
const note = () => $("[data-pause]");
const says = () => text(note()?.querySelector("p"));
const go = () => button("Continue");
/** It has no name of its own, only a title that says what it does, or why it can't. */
const sendButton = () => doc.querySelector('button[title="Send (Enter)"], button[title="Continue (Enter)"], button[title="This task is still stopping"], button[title^="This task has ended"]');
const wentOut = () => calls("send_prompt").map((a) => [a.text, a.goesOn]);
/** What the core says of an end before the task tells that it is a pause. */
const CORE_ENDS = ["Cloud execution stopped; reconnect for server state", "Cloud task interrupted; no prompt was replayed", "Cloud execution allocation has expired. Saved history and recorded artifacts remain available; no prompt was replayed."];
const mainText = () => text($("main"));
/** What the chat has as errors, with their words. Its rows have no size here, so they are not drawn. */
const errors = () => view().transcript.items.filter((it) => it.kind === "error").map((it) => it.text);

test("a paused task: its messages say so, and can only be changed or deleted", () =>
  inCloud([], async () => {
    await events(at("idle"), paused(), waiting([item("a", "One", { state: "held", code: "task_ended" })]));
    assert.deepEqual(list(), [["One", "Not sent: the task is paused."]]);
    assert.ok(!button("Send", rows()[0]) && !button("Stop and send now") && button("Delete this message", rows()[0]));
    await enter("Go on");
    assert.deepEqual(wentOut(), [["Go on", true]]);
    await events(paused(null, null), at("running"));
    assert.equal(note(), null);
    assert.ok(button("Send", rows()[0]), "only the person sends it now");
    assert.deepEqual(goesOut(), [["send_prompt", "Go on"]]);
  }));

for (const [reason, stopping, stopped, gone] of [
  ["paused_at_limit", "This task reached its time limit and is stopping. If its files can be kept, you can continue here.", "Paused at the time limit. Its files are kept.", "This task reached its time limit, and its files are no longer kept."],
  ["paused_machine_lost", "This task is stopping because its cloud computer stopped answering. If its files can be kept, you can continue here.", "Paused because its cloud computer stopped answering. Its files are kept.", "The cloud computer for this task stopped answering, and its files are no longer kept."],
  ["task_requests_used_up", "This task has used its model requests and is stopping. If its files can be kept, you can continue here.", "This task has used its model requests. Continue gives it as many again. Its files are kept.", "This task has used its model requests, and its files are no longer kept."],
  ["task_ended", "This task is stopping. You can go on in about 2 minutes.", "This task has ended. Its files are kept. Send a message to go on.", "This task has ended, and its files are no longer kept."],
  ["a_new_reason", "This task is stopping. If its files can be kept, you can continue here.", "This task is paused. Its files are kept.", "The files of this task are no longer kept."],
])
  test(`paused for ${reason}: the Mac says why, in the web's words, with Continue only once it has stopped`, () =>
    run(CLOUD, async () => {
      for (const error of CORE_ENDS) await events({ type: "sessionState", state: "error", error });
      assert.deepEqual(errors(), CORE_ENDS);
      await events(at("idle"), paused("pausing", reason));
      assert.deepEqual([says(), go()], [stopping, undefined]);
      assert.deepEqual(errors(), []);
      await type("Not yet");
      assert.equal(sendButton().disabled, true);
      await events(at("idle"), paused("paused", reason));
      assert.equal(says(), stopped);
      assert.match(text(note()), /Uses time of your plan\. Programs that were running have stopped\./);
      assert.ok(!go().disabled);
      await events(at("idle"), paused("files_gone", reason));
      assert.equal(note(), null);
      assert.deepEqual(errors(), [`${gone} The chat and its saved changes stay. To go on, start a new task.`]);
      assert.equal(sendButton().disabled, true);
      assert.equal(sent().length, 0);
    }));

test("a paused task that ended early says until when its files are kept", () =>
  run(CLOUD, async () => {
    const until = new Date(2027, 0, 5, 14, 30).getTime();
    await events(at("idle"), paused("paused", "task_ended", { keptUntil: until }));
    assert.match(says(), /^This task has ended\. Its files are kept until .*(14|2):30.*\. Send a message to go on\.$/);
  }));

test("a task whose turn failed keeps the failure beside its pause, once", () =>
  run(CLOUD, async () => {
    const cause = { type: "turn_failed", ts: "2026-12-28T10:00:00Z", payload: { code: null, message: "overloaded" } };
    await events({ type: "turnEnd", stopReason: "turn_failed", ts: 5 }, { type: "sessionState", state: "error", error: CORE_ENDS[0] });
    for (let i = 0; i < 3; i++) await events(at("idle"), paused("paused", "task_ended", { cause }));
    assert.deepEqual(errors(), ["The agent stopped with an error: overloaded"]);
    assert.ok(go());
  }));

for (const [name, words, expected] of [["the text in the box", "Now the docs", "Now the docs"], ["an empty box", "", "Continue"]])
  test(`Continue with ${name} is one message, however often it is pressed`, () =>
    run(CLOUD, async () => {
      let answer;
      core.send = () => new Promise((ok) => (answer = ok));
      await events(at("idle"), paused());
      await type(words);
      await act(async () => (go().click(), go().click()));
      await press("Enter");
      assert.deepEqual(wentOut(), [[expected, true]]);
      assert.ok(go().disabled && !composer().value);
      await act(async () => answer({ queued: false }));
      await events(paused(null, null), at("connecting"));
      await events(cloud({ type: "userMessage", text: expected, ts: 9 }));
      assert.deepEqual([note(), wentOut().length], [null, 1]);
    }));

/** As the core says that nothing was sent, and why (`Unsent::Refused`). Its events come after it. */
const refuse = (code, ...news) => async () => {
  setTimeout(() => core.emit(news.map((e) => ({ sessionId: "chat", ...e }))), 10);
  throw { outcome: "refused", message: "raw", code, details: {} };
};
const EVENTS = 80;

test("another device went on first: nothing is sent, the text is back, and the chat says so", () =>
  run(CLOUD, async () => {
    core.send = refuse("turn_active", paused(null, null), at("running"));
    await events(at("idle"), paused());
    await type("Mine");
    await click(go());
    await settle(EVENTS);
    assert.deepEqual([note(), composer().value, wentOut().length], [null, "Mine", 1]);
    assert.equal(useStore.getState().toast.text, "This task already went on. Your message was not sent.");
  }));

for (const [code, sentence] of [
  ["pause_pending", "This task is still stopping. You can send your message as soon as it has stopped."],
  ["plan_required", "Suneiro Cloud needs an active plan."],
  ["continue_unconfirmed", "Suneiro Cloud doesn't have this message. Send it again."],
  ["an_unknown_code", "Suneiro Cloud didn't take this message. Try again."],
])
  test(`Continue refused with ${code}: the note says why, the text is kept, and nothing goes out by itself`, () =>
    run(CLOUD, async () => {
      core.send = refuse(code);
      await events(at("idle"), paused());
      await type("Mine");
      await click(go());
      await settle(EVENTS);
      assert.equal(text($("[data-pause-problem]")), sentence);
      assert.deepEqual([composer().value, wentOut().length], ["Mine", 1]);
      await type("");
      await click(go());
      await settle(EVENTS);
      assert.equal(composer().value, "", "the person wrote nothing");
      assert.deepEqual(wentOut(), [["Mine", true], ["Continue", true]]);
    }));

test("Continue without a clear answer is tried again under its key", () =>
  run(CLOUD, async () => {
    core.send = async ({ operation }) => Promise.reject({ outcome: "unclear", message: "raw", operation, missing: true });
    await events(at("idle"), paused());
    await click(go());
    await until("not confirmed", () => /it is never sent twice/.test(mainText()));
    core.send = async () => ({ queued: false });
    await click(button("Try again"));
    const [first, second] = calls("send_prompt");
    assert.deepEqual([second.text, second.operation, second.goesOn], ["Continue", first.operation, true]);
  }));

test("a Continue that could not start says so, and the text is back", () =>
  run(CLOUD, async () => {
    await events(at("idle"), paused());
    await type("Mine");
    await click(go());
    await events(paused(null, null), at("connecting"), cloud({ type: "userMessage", text: "Mine", ts: 9 }));
    const failure = { taskId: "task", code: "continue_failed", at: 10, message: "No machine right now. It cost nothing.", next: null };
    await events(cloud({ type: "turnEnd", stopReason: "interrupted", ts: 10, failure }), at("idle"), paused("pausing"));
    assert.deepEqual(errors(), ["No machine right now. It cost nothing."]);
    assert.deepEqual([composer().value, go()], ["Mine", undefined]);
    await events(at("idle"), paused());
    assert.ok(go());
    assert.deepEqual(errors(), ["No machine right now. It cost nothing."], "why it failed stays");
    assert.equal(wentOut().length, 1);
  }));

test("a chat opened again while its task is paused, or after it went on, shows no end that wasn't one", () =>
  run(CLOUD, async () => {
    const history = (...all) => all.map((e, i) => ({ sessionId: "chat", cloudSeq: i + 1, ...e }));
    const ended = { type: "sessionState", state: "error", error: CORE_ENDS[0] };
    const { applyEvents, emptyTranscript } = await load("/src/lib/transcript.ts");
    const { fromPause } = await load("/src/lib/taskFailure.ts");
    const kinds = (all) => applyEvents(emptyTranscript(), all).items.map((it) => it.kind);
    const first = [theirs("Fix it"), { type: "turnEnd", stopReason: "interrupted", ts: 2 }, ended];
    assert.deepEqual(kinds(history(...first)), ["user", "turnEnd", "error"], "without a pause it is the end");
    assert.deepEqual(kinds([...history(...first), fromPause({ sessionId: "chat", ...paused() })]), ["user", "turnEnd"]);
    assert.deepEqual(kinds(history(...first, theirs("Continue"))), ["user", "turnEnd", "user"]);
  }));

test("an image can't go on with a paused task, and stays in the box", () =>
  run(CLOUD, async () => {
    await events(at("idle"), paused());
    await act(async () => actions.setAttachments("chat", ["/tmp/a.png"]));
    assert.ok(go().disabled);
    assert.match(mainText(), /Images can't be sent while the task is paused\. Continue first, then add them\./);
    await press("Enter");
    assert.equal(sent().length, 0);
  }));

test("a message to a task that isn't paused doesn't say that it goes on with one", () =>
  run(CLOUD, async () => {
    await events(at("idle"));
    await enter("One");
    assert.deepEqual(calls("send_prompt").map((a) => "goesOn" in a), [false]);
  }));

test("switched off, a held message is there with its whole text and only Delete, and new ones wait in the app", () =>
  inCloud([item("a", "One")], async () => {
    await events(waiting(null, { held: [item("a", "One", { state: "held", code: "queue_unavailable" })] }));
    assert.match(list()[0][1], /^Not sent\. Messages can't wait in Suneiro Cloud right now/);
    assert.deepEqual([...rows()[0].querySelectorAll("button")].map((b) => b.getAttribute("aria-label")), ["Delete this message"]);
    assert.ok(rows()[0].querySelector("[data-queued-text]").className.includes("selectable"));
    await enter("Two");
    assert.deepEqual(list()[1], ["Two", "Waiting · 1 of 1"]);
    assert.match(text($("[data-queue]")), /Keep this page open/);
    assert.equal(calls("queue_message").length, 0);
  }));

test("switched off with a message without a clear answer: it can be sent again or deleted, not edited", () =>
  inCloud([], async () => {
    core.queue.message = async ({ operation }) => Promise.reject(unclear(operation));
    await enter("One");
    const [{ operation }] = calls("queue_message");
    await events(waiting(null, { held: [] }));
    assert.deepEqual(list(), [["One", "Not confirmed."]]);
    assert.ok(!button("Edit this message") && button("Send again"));
    await click(button("Delete this message"));
    assert.deepEqual([rows().length, calls("queue_forget").at(-1).operation], [0, operation]);
  }));

test("a full list puts the text back in the text box and says how many wait", () =>
  inCloud([], async () => {
    core.queue.message = async () => Promise.reject(no("queue_full", { allowed: 5 }));
    await enter("One");
    assert.deepEqual([composer().value, rows().length], ["One", 0]);
    assert.equal(text($("[data-queue-note]")), "5 messages are waiting already. Send or delete one first.");
  }));
