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

const core = { calls: [], emit: null, path: "", connect: () => null, send: async () => null, steer: async () => "sent" };
const COMMANDS = {
  session_accounts: () => ({}),
  get_settings: () => ({ theme: "system", loadout: [], enabledAgents: ["claude"], opencodeModels: [] }),
  chrome_info: () => ({ available: false, extensionUrl: null, status: null }),
  list_repos: () => [{ id: "repo", name: "octo/hello", path: "/tmp/hello", defaultBranch: "main" }],
  list_workspaces: () => [{ id: "ws", repoId: "repo", name: "Oslo", branch: "oslo", baseBranch: "main", path: core.path, status: "ready", createdAt: 1, title: "", archivedAt: null, unread: false }],
  list_sessions: () => [{ id: "chat", workspaceId: "ws", agentId: "claude", acpSessionId: null, title: "", createdAt: 1, model: null, effort: null, parentSessionId: null }],
  session_events: () => [],
  cloud_account: () => ({ configured: true, endpoint: "https://cloud.test", connected: true, subject: "user_1", notice: null }),
  // The Mac app has no part in the cloud's own queue, whatever the cloud offers.
  cloud_capabilities: () => ({ schemaVersion: 1, agents: [], features: { events: true, messageQueue: true } }),
  supervision_inbox: () => [],
  connect_session: () => core.connect(),
  send_prompt: (args) => core.send(args),
  steer: (args) => core.steer(args),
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
  Object.assign(core, { calls: [], path, connect: () => null, send: async () => null, steer });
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
