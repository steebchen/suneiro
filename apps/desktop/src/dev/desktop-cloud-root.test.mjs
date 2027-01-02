import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { createServer } from "vite";

// Mac app: Root in Suneiro Cloud beside the Mac's own Root. The core is cloudRootMock.ts; its own rules are in crates/core/src/cloud/root_tests.rs.
const win = new Window({ url: "http://localhost/", width: 1280, height: 800 });
for (const name of ["document", "localStorage", "sessionStorage", "HTMLElement", "Element", "Node", "Event", "KeyboardEvent", "MouseEvent", "MutationObserver", "ResizeObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "innerWidth", "innerHeight"])
  Object.defineProperty(globalThis, name, { value: typeof win[name] === "function" && /^[a-z]/.test(name) ? win[name].bind(win) : win[name], configurable: true, writable: true });
globalThis.window = win;
globalThis.CSS ??= {};
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
win.HTMLElement.prototype.scrollIntoView ??= () => {};
const doc = win.document;

const server = await createServer({ root: fileURLToPath(new URL("../..", import.meta.url)), logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
test.after(() => server.close());
const load = (path) => server.ssrLoadModule(path);
const [{ setTransport }, { setPlatform, IS_WEB }, { cloudRootMock }] = await Promise.all(["/src/lib/transport.ts", "/src/lib/platform.ts", "/src/dev/cloudRootMock.ts"].map(load));

const LOCAL = "LOCAL-PRIVATE";
const ENDPOINT = "https://api.cloud.suneiro.com";
let mock, emit, calls, opened;
const account = () => ({ configured: true, endpoint: ENDPOINT, connected: !!mock.world.subject, subject: mock.world.subject, error: null, notice: null });
const LISTS = {
  session_accounts: () => ({}),
  get_settings: () => ({ theme: "system", loadout: [], enabledAgents: ["claude"], opencodeModels: [] }),
  chrome_info: () => ({ available: false, extensionUrl: null, status: null }),
  root_chat: () => ({ session: { id: "root", workspaceId: "root", agentId: "claude", acpSessionId: null, title: "Root", createdAt: 1, model: null, effort: null, parentSessionId: null }, held: 0 }),
  session_events: ({ sessionId }) => (sessionId === "root" ? [{ type: "userMessage", sessionId: "root", text: LOCAL, ts: 1 }] : []),
  cloud_account: account,
  cloud_capabilities: () => ({ schemaVersion: 1, agents: [], features: { root: mock.world.on, rootModels: true } }),
};
setTransport({
  kind: "tauri",
  subscribe: async (on) => void (emit = on),
  stream: async () => {},
  invoke: async (command, args) => {
    calls.push({ command, args });
    if (mock.handlers[command]) return mock.handlers[command](args);
    return LISTS[command] ? LISTS[command](args) : command.startsWith("list_") ? [] : null;
  },
});
setPlatform({
  kind: "desktop",
  openUrl: async (url) => void opened.push(url), pickDirectory: async () => null, pickFiles: async () => [], pickBlobs: async () => [], confirm: async () => false,
  notify: async () => {}, hasBadge: () => false, setBadgeCount: async () => {}, reportError: async () => {},
  onMenu: () => () => {}, onUpdate: () => () => {}, onFileDrop: () => () => {},
});
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await load("/src/App.tsx");
const { useStore } = await load("/src/lib/store.ts");
const { useCloudRoot, readCloudRoot, openCloudRoot, sendCloudRoot, chooseCloudRootModel, seenCloudRoot } = await load("/src/lib/cloudRoot.ts");

const settle = (ms = 0) => act(() => new Promise((r) => setTimeout(r, ms)));
async function until(what, done) {
  for (let i = 0; i < 400 && !done(); i++) await settle(5);
  assert.ok(done(), what);
}
const view = () => doc.querySelector("[data-cloud-root]");
const shown = () => view()?.textContent ?? "";
const box = () => doc.querySelector("[data-cloud-root-composer]");
const named = (name, all = doc) => [...all.querySelectorAll("button")].find((b) => b.textContent.trim() === name || b.getAttribute("aria-label") === name);
const entry = () => [...doc.querySelectorAll("button")].find((b) => b.title.startsWith("Root · Cloud"));
const local = () => [...doc.querySelectorAll("button")].find((b) => b.title === "Root (⌘0)");
const click = (el) => act(async () => el.click());
const press = (el, key, more) => act(async () => void el.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...more })));
const type = (text) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value").set.call(box(), text);
    box().dispatchEvent(new win.Event("input", { bubbles: true }));
  });
const sends = () => mock.world.calls.filter((c) => c.command === "cloud_root_send");
const signIn = (subject) =>
  act(async () => {
    mock.world.subject = subject;
    emit([{ type: "cloudAccount", account: account() }]);
  });
/** Stops the next call of this kind at one point of the core, and says when it is there. */
function hold(point, command) {
  let go;
  const here = new Promise((arrived) => {
    mock.world[point] = (c) => {
      if (command && c !== command) return;
      mock.world[point] = null;
      arrived();
      return new Promise((r) => (go = r));
    };
  });
  return { here: () => act(() => here), go: () => act(async () => go()) };
}
const refresh = () => click(named("Read the chat again", view()));
const ready = () => until("the chat is read", () => useCloudRoot.getState().phase === "ready" && useCloudRoot.getState().complete);
const unconfirmed = () => until("it says so", () => /Not confirmed\./.test(shown()));
const read = () => act(() => readCloudRoot());

/** The app with Ada signed in, and the page open unless `page` says otherwise. */
async function app(t, { page = true, prepare } = {}) {
  mock = cloudRootMock({ page: 3, answers: false });
  [calls, opened] = [[], []];
  mock.world.subject = "ada@example.com";
  const ada = mock.world.of("ada@example.com");
  prepare?.(ada);
  useStore.setState({ ready: false, page: "workspace", cloudFeatures: {}, cloudAccount: null, drafts: {} });
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const ui = createRoot(container);
  t.after(async () => {
    await act(async () => ui.unmount());
    container.remove();
  });
  await act(async () => ui.render(createElement(App)));
  await until("the app is there", () => useStore.getState().ready && useStore.getState().cloudFeatures.root !== undefined);
  if (page) {
    await click(entry());
    await until("the chat is there", () => shown().includes("Nothing is blocked"));
    await until("all of it", () => useCloudRoot.getState().complete);
  }
  return ada;
}

test("both Roots stand apart, and neither has anything of the other", async (t) => {
  assert.equal(IS_WEB, false);
  const ada = await app(t, { page: false });
  assert.ok(local() && entry(), "two entries");
  assert.equal(mock.world.calls.length, 0, "the entry asks nothing");

  await press(win, "0", { metaKey: true });
  await until("the Mac's own opens", () => doc.body.textContent.includes("Sees all your chats, on this Mac"));
  assert.equal(useStore.getState().page, "root");
  await act(async () => useStore.setState((s) => ({ drafts: { ...s.drafts, root: LOCAL } })));
  const before = JSON.stringify([useStore.getState().sessions.root, useStore.getState().drafts.root]);

  calls.length = 0;
  await click(entry());
  await until("the whole chat", () => useCloudRoot.getState().complete);
  assert.ok(!shown().includes(LOCAL) && box().value === "", "nothing is filled in");
  assert.ok(doc.activeElement === box(), "the text box has the focus");
  assert.match(shown(), /What needs me, ada\?/);
  assert.match(shown(), /Looked across your tasks \(3 tasks\)/);
  assert.equal(view().querySelector(".md strong").textContent, "Nothing is blocked");
  const notes = [...view().querySelectorAll("[data-root-note]")];
  assert.match(notes[0].textContent, /From task · Fix the flaky test.*It is fixed/s);
  assert.ok(!notes[0].textContent.includes("unavailable") && !notes[0].querySelector("button[title]"), "a cloud ID opens nothing on this Mac");
  assert.equal(notes[1].textContent, "A task that was deleted");

  await type("What is new?");
  await press(box(), "Enter");
  await until("the chat has it", () => shown().includes("What is new?") && !useCloudRoot.getState().outgoing);
  assert.deepEqual(sends().map((c) => c.args), [{ view: useCloudRoot.getState().view, text: "What is new?", seen: { model: "flash", payer: null, alwaysAllow: false }, operation: sends()[0].args.operation, again: false }]);
  assert.match(sends()[0].args.operation, /^[0-9a-f-]{36}$/);
  assert.equal(ada.events.filter((e) => e.payload.text === "What is new?").length, 1);

  // Every command since is the cloud Root's own, and nothing of the Mac's went into one.
  const asked = calls.filter((c) => !c.command.startsWith("cloud_root_")).map((c) => c.command);
  assert.ok(!asked.some((c) => /send_prompt|session|root_chat|answer/.test(c)), asked.join());
  assert.ok(!JSON.stringify(mock.world.calls).includes(LOCAL));
  assert.equal(JSON.stringify([useStore.getState().sessions.root, useStore.getState().drafts.root]), before);
  assert.ok(!Object.keys(useStore.getState().views).some((id) => id !== "root"), "it is no session of the app");

  await press(win, "0", { metaKey: true });
  assert.equal(useStore.getState().page, "root", "the key stays the Mac's own");
  assert.equal(useCloudRoot.getState().transcript.items.length, 0, "the cloud's chat is gone from memory");
  await click(entry());
  await until("it is read again from its first event", () => useCloudRoot.getState().complete && shown().includes("What is new?"));
});

test("no entry without the capability, an account, or on a cloud that took Root away", async (t) => {
  await app(t, { page: false });
  await act(async () => useStore.setState({ cloudFeatures: { root: false } }));
  assert.ok(!entry() && local());
  await act(async () => useStore.setState({ cloudFeatures: { root: true, rootModels: true } }));
  mock.world.on = false;
  await click(entry());
  await until("it says so", () => /no Root for this account/.test(shown()));
  assert.equal(useStore.getState().page, "cloudRoot", "the Mac's own doesn't take its place");
  await signIn(null);
  assert.ok(!entry() && !view() && local());
  assert.equal(useStore.getState().page, "home");
});

test("who pays and Always allow stand there before a message, and anything unknown stops it", async (t) => {
  const ada = await app(t);
  await type("hello");
  const send = () => named("Send", view());
  assert.match(shown(), /DeepSeek V4\.1 Flash · included in Suneiro Cloud/);
  assert.match(shown(), /Always allow is off: Root asks before/);
  assert.equal(send().disabled, false);
  for (const [change, says] of [
    [{ alwaysAllow: null }, /doesn't say whether Always allow is on/],
    [{ models: null }, /doesn't say which model Root has, or who pays/],
    [{ offered: false }, /can't answer with this model/],
    [{ models: [{ id: "flash", name: "Flash", payer: "other" }] }, /doesn't know who pays/],
  ]) {
    const was = { ...ada };
    Object.assign(ada, change);
    await read();
    assert.match(shown(), says);
    assert.equal(send().disabled, true);
    await press(box(), "Enter");
    Object.assign(ada, was);
    await read();
    assert.equal(send().disabled, false, "as it was seen before");
  }
  mock.world.down = true;
  await read();
  assert.equal(send().disabled, true, "what is shown may be old");
  mock.world.down = false;
  await click(named("Read again", view()));
  assert.equal(send().disabled, false);
  assert.equal(sends().length, 0);

  // Switched on somewhere else, after this was read: the core refuses, and the user looks before the next click.
  ada.alwaysAllow = true;
  await press(box(), "Enter");
  await until("it came back", () => box().value === "hello");
  assert.match(shown(), /Nothing was sent/);
  assert.match(shown(), /Always allow is on: Root sends messages to your tasks without asking/);
  assert.equal(send().disabled, true);
  await press(box(), "Enter");
  assert.equal(sends().length, 1);
  await click(named("OK, go on", view()));
  await click(send());
  await until("sent", () => sends().length === 2 && box().value === "");
  assert.equal(sends()[1].args.seen.alwaysAllow, true);
  assert.ok(!calls.some((c) => /always_allow|answer/.test(c.command)), "nothing here changes the permission");
});

test("the model comes from the cloud's list, with who pays", async (t) => {
  const ada = await app(t);
  await type("hello");
  const picker = () => view().querySelector("[aria-haspopup=menu]");
  await click(picker());
  const all = [...doc.querySelectorAll("[role=menuitemradio]")].map((m) => m.textContent);
  assert.deepEqual(all, ["DeepSeek V4.1 Flash · included in Suneiro Cloud", "GPT-6 Luna · included in Suneiro Cloud", "Claude Opus · your Claude plan"]);
  await click([...doc.querySelectorAll("[role=menuitemradio]")][2]);
  await until("it is changed", () => ada.model === "opus" && !useCloudRoot.getState().choosing);
  assert.deepEqual(mock.world.calls.filter((c) => c.command === "cloud_root_model").map((c) => [c.args.model, c.args.payer]), [["opus", "claude_plan"]]);
  assert.match(shown(), /Claude Opus · your Claude plan/);
  assert.match(shown(), /Model changed to Claude Opus\./);
  assert.equal(named("Send", view()).disabled, false, "the user chose it");
  // Not by a click here.
  ada.model = "luna";
  await read();
  assert.equal(named("Send", view()).disabled, true);
  assert.match(shown(), /changed since you last looked/);
  assert.equal(sends().length, 0);
});

test("a message without a clear answer waits for the user", async (t) => {
  const ada = await app(t);
  mock.world.next = "never";
  await type("once");
  await press(box(), "Enter");
  await until("it says so", () => /Not confirmed\./.test(shown()));
  await type("another");
  await press(box(), "Enter");
  await read();
  await settle(20);
  assert.equal(sends().length, 1, "nothing goes out by itself, and nothing past it");
  await click(named("Check", view()));
  await until("asked", () => /doesn't have this message yet/.test(shown()));
  // Another page and back: still the same message.
  await click(local());
  await click(entry());
  await until("it is still there", () => /Not confirmed\./.test(shown()) && useCloudRoot.getState().complete);
  assert.equal(sends().length, 1);
  await click(named("Send it again", view()));
  await until("sent", () => !useCloudRoot.getState().outgoing);
  assert.deepEqual(sends().map((c) => [c.args.text, c.args.again]), [["once", false], ["once", true]]);
  assert.equal(sends()[0].args.operation, sends()[1].args.operation, "under its first key");
  assert.equal(ada.events.filter((e) => e.payload.text === "once").length, 1);
  assert.equal(box().value, "another");

  // Done, and its answer lost: asking finds it.
  mock.world.next = "lost";
  await press(box(), "Enter");
  await until("it says so", () => /Not confirmed\./.test(shown()));
  await click(named("Check", view()));
  await until("found", () => !useCloudRoot.getState().outgoing);
  assert.equal(sends().length, 3);

  mock.world.next = { refuse: "Root is still working on something. Try again in a moment. (Suneiro Cloud root_busy, HTTP 409)", code: "root_busy" };
  await type("busy");
  await press(box(), "Enter");
  await until("the text is back", () => box().value === "busy");
  assert.match(shown(), /Try again in a moment\./);
  assert.ok(!/HTTP|root_busy/.test(shown()));
});

test("a retry that is stopped first keeps the message, its key and its buttons", async (t) => {
  const ada = await app(t);
  mock.world.next = "never";
  await type("once");
  await press(box(), "Enter");
  await unconfirmed();
  await type("draft");
  for (const [stop, says] of [
    [() => (mock.world.preflight = "Cloud request failed; reconnect to retry reading server state"), /Cloud request failed/],
    [() => (ada.alwaysAllow = true), /isn't what you saw/],
  ]) {
    stop();
    await click(named("Send it again", view()));
    await until("it has its answer", () => useCloudRoot.getState().outgoing?.state === "unclear");
    assert.match(view().querySelector("[data-outgoing]").textContent, says);
    assert.ok(named("Check", view()) && named("Send it again", view()));
    assert.equal(box().value, "draft", "it is no draft");
    assert.equal(named("Send", view()).disabled, true);
  }
  await click(named("OK, go on", view()));
  await click(named("Send it again", view()));
  await until("sent", () => !useCloudRoot.getState().outgoing);
  assert.equal(new Set(sends().map((c) => c.args.operation)).size, 1);
  assert.equal(ada.events.filter((e) => e.payload.text === "once").length, 1);
  assert.equal(box().value, "draft");
});

test("a message that a check finds while the chat is opened again is no draft, in either order", async (t) => {
  for (const openFirst of [true, false]) {
    await t.test(openFirst ? "the open answers first" : "the check answers first", async (t) => {
      const ada = await app(t);
      mock.world.next = "lost";
      await type("once");
      await press(box(), "Enter");
      await unconfirmed();
      const check = hold("before", "cloud_root_lookup");
      await click(named("Check", view()));
      await check.here();
      const open = hold("network");
      await refresh();
      await open.here();
      assert.equal(useCloudRoot.getState().outgoing.state, "checking");
      if (!openFirst) await check.go();
      await open.go();
      await ready();
      assert.equal(useCloudRoot.getState().outgoing, null);
      if (openFirst) await check.go();
      await settle(20);
      assert.equal(useCloudRoot.getState().outgoing, null);
      assert.equal(box().value, "");
      assert.ok(!/Not confirmed|can't be checked/.test(shown()));
      assert.equal(sends().length, 1);
      assert.equal(ada.events.filter((e) => e.payload.text === "once").length, 1);
    });
  }
});

test("an old answer to a message leaves everything newer alone", async (t) => {
  const REFUSED = { refuse: "Root is still working on something. Try again in a moment." };
  for (const leave of ["refresh", "another chat", "Bob and back"])
    for (const next of [null, REFUSED]) {
      await t.test(`${leave}, ${next ? "refused" : "sent"}`, async (t) => {
        await app(t);
        mock.world.next = next;
        await type("first");
        const late = hold("before", "cloud_root_send");
        await press(box(), "Enter");
        await late.here();
        if (leave === "Bob and back") {
          await signIn("bob@example.com");
          await ready();
          await signIn("ada@example.com");
        } else {
          if (leave === "another chat") mock.world.accounts.set("ada@example.com", mock.world.blank());
          await refresh();
        }
        await ready();
        // The core has said how the first one ended, unless another account came between.
        const back = next && leave !== "Bob and back" ? "first" : "";
        assert.equal(box().value, back);
        assert.equal(useCloudRoot.getState().outgoing, null);

        mock.world.next = "never";
        await type("second");
        await press(box(), "Enter");
        await unconfirmed();
        await type("a new draft");
        const before = useCloudRoot.getState().outgoing;
        await late.go();
        await settle(20);
        assert.equal(useCloudRoot.getState().outgoing, before);
        assert.equal(before.text, "second");
        assert.equal(box().value, "a new draft");
      });
    }
});

test("a send that the core begins too late costs a newer message nothing", async (t) => {
  for (const back of [false, true]) {
    await t.test(back ? "Ada, Bob, Ada" : "Ada, Bob", async (t) => {
      const ada = await app(t);
      await type("first");
      const late = hold("enter", "cloud_root_send");
      await press(box(), "Enter");
      await late.here();
      await signIn("bob@example.com");
      await ready();
      if (back) {
        await signIn("ada@example.com");
        await ready();
      }
      mock.world.next = "lost";
      await type("second");
      await press(box(), "Enter");
      await unconfirmed();
      const { operation } = useCloudRoot.getState().outgoing;
      const check = hold("before", "cloud_root_lookup");
      await click(named("Check", view()));
      await check.here();
      // The core has found the second one, and the window doesn't know yet. Now the first one begins.
      await late.go();
      await settle(20);
      assert.equal(useCloudRoot.getState().outgoing.operation, operation);
      assert.equal(box().value, "");
      await refresh();
      await ready();
      assert.equal(useCloudRoot.getState().outgoing, null, "confirmed, not lost");
      assert.ok(!/Not confirmed|can't be checked|I've looked/.test(shown()));
      await type("a new draft");
      await check.go();
      await settle(20);
      assert.equal(useCloudRoot.getState().outgoing, null);
      assert.equal(box().value, "a new draft");
      const events = [...ada.events, ...mock.world.of("bob@example.com").events].map((e) => e.payload.text);
      assert.ok(!events.includes("first"));
      assert.equal(events.filter((text) => text === "second").length, 1);
    });
  }
});

test("a model that isn't shown can't be acknowledged", async (t) => {
  const ada = await app(t);
  await type("hello");
  const features = (rootModels) => act(async () => useStore.setState({ cloudFeatures: { root: true, rootModels } }));
  const ok = () => named("OK, go on", view());
  const stays = async () => {
    assert.ok(!ok(), "no button for it");
    await act(async () => seenCloudRoot(useCloudRoot.getState().status.consent ?? { model: "opus", payer: "claude_plan", alwaysAllow: false }));
    assert.equal(useCloudRoot.getState().review, true);
    await press(box(), "Enter");
    await act(() => sendCloudRoot());
  };
  await features(false);
  // The core can still read it: somebody chose another model, and who pays, somewhere else.
  ada.model = "opus";
  await read();
  assert.ok(useCloudRoot.getState().status.consent && !shown().includes("Claude Opus ·"));
  await stays();
  await act(() => chooseCloudRootModel({ id: "luna", name: "Luna" }));
  // A click on what stood there before is none for what stands there now.
  await features(true);
  assert.match(shown(), /Claude Opus · your Claude plan/);
  assert.match(shown(), /changed since you last looked/);
  await read();
  await act(async () => seenCloudRoot({ model: "flash", payer: null, alwaysAllow: false }));
  assert.equal(named("Send", view()).disabled, true);
  await press(box(), "Enter");
  // Nor while the last read failed.
  mock.world.down = true;
  await read();
  await stays();
  mock.world.down = false;
  await read();
  assert.ok(!mock.world.calls.some((c) => ["cloud_root_send", "cloud_root_model"].includes(c.command)), "nothing was written");
  await click(ok());
  assert.equal(named("Send", view()).disabled, false);
  await press(box(), "Enter");
  await until("sent", () => !useCloudRoot.getState().outgoing);
  assert.deepEqual(sends().map((c) => c.args.seen), [{ model: "opus", payer: "claude_plan", alwaysAllow: false }]);
});

test("a chat that opens without a shown model has to be looked at once there is one", async (t) => {
  await app(t, { page: false });
  const features = (rootModels) => act(async () => useStore.setState({ cloudFeatures: { root: true, rootModels } }));
  const waits = async (after) => {
    assert.match(shown(), /DeepSeek V4\.1 Flash · included in Suneiro Cloud/, after);
    assert.match(shown(), /changed since you last looked/, after);
    assert.ok(named("OK, go on", view()), after);
    assert.equal(named("Send", view()).disabled, true, after);
    await press(box(), "Enter");
    await act(() => sendCloudRoot());
    assert.equal(sends().length, 0, after);
  };
  await features(false);
  await click(entry());
  await ready();
  await type("hello");
  await refresh();
  await ready();
  await features(true);
  await read();
  await waits("a read");
  await refresh();
  await ready();
  await waits("the chat read again");
  await click(local());
  await click(entry());
  await ready();
  await waits("another page and back");
  // Root is gone for a moment.
  await act(async () => useStore.setState({ cloudFeatures: { root: false, rootModels: false } }));
  assert.match(shown(), /no Root for this account/);
  await click(named("Open again", view()));
  await ready();
  await waits("Root was missing");
  mock.world.network = () => {
    mock.world.network = null;
    throw "Cloud request failed; reconnect to retry reading server state";
  };
  await refresh();
  await until("it failed", () => useCloudRoot.getState().phase === "failed");
  await click(named("Open again", view()));
  await ready();
  await waits("an open that failed");
  mock.world.signInAgain();
  await read();
  await ready();
  await waits("a view that ended");
  assert.equal(box().value, "hello");

  // Another account has neither that nor the draft: it sees all of its own at once.
  await signIn("bob@example.com");
  await ready();
  assert.ok(box().value === "" && !named("OK, go on", view()));
  await type("bob's");
  assert.equal(named("Send", view()).disabled, false);
  await signIn("ada@example.com");
  await ready();
  assert.equal(box().value, "");
});

test("once the user has looked at a model that was hidden at first, a message goes out under it", async (t) => {
  await app(t, { page: false });
  const features = (rootModels) => act(async () => useStore.setState({ cloudFeatures: { root: true, rootModels } }));
  await features(false);
  await click(entry());
  await ready();
  await type("hello");
  await features(true);
  await refresh();
  await ready();
  assert.equal(named("Send", view()).disabled, true);
  await click(named("OK, go on", view()));
  assert.equal(named("Send", view()).disabled, false);
  // It was said once: opening the chat again doesn't ask for the same values.
  await refresh();
  await ready();
  assert.ok(!named("OK, go on", view()));
  await press(box(), "Enter");
  await until("sent", () => !useCloudRoot.getState().outgoing);
  assert.deepEqual(sends().map((c) => [c.args.text, c.args.seen]), [["hello", { model: "flash", payer: null, alwaysAllow: false }]]);
});

test("an older open that answers last changes nothing", async (t) => {
  await app(t);
  await type("hello");
  const older = hold("network");
  await refresh();
  await older.here();
  await act(async () => void openCloudRoot());
  await ready();
  const { view: id } = useCloudRoot.getState();
  // By then it would find none.
  await older.go();
  await settle(20);
  assert.equal(useCloudRoot.getState().view, id);
  await press(box(), "Enter");
  await until("sent", () => !useCloudRoot.getState().outgoing && shown().includes("hello"));
  assert.equal(sends()[0].args.view, id);
});

test("an open page closes with the capability, and a choice of models goes with its own", async (t) => {
  await app(t);
  await type("draft");
  const features = (cloudFeatures) => act(async () => useStore.setState({ cloudFeatures }));
  await features({ root: true, rootModels: false });
  assert.match(shown(), /doesn't say which model Root has/);
  assert.equal(named("Send", view()).disabled, true);
  assert.ok(!view().querySelector("[aria-haspopup=menu]"));
  await act(() => chooseCloudRootModel({ id: "luna", name: "Luna" }));
  await press(box(), "Enter");
  await features({ root: true, rootModels: true });
  assert.equal(named("Send", view()).disabled, false);

  // With a read under way: what it brings is for nobody.
  const late = hold("before", "cloud_root_read");
  await act(async () => void readCloudRoot());
  await late.here();
  await features({ root: false, rootModels: false });
  assert.match(shown(), /no Root for this account/);
  assert.ok(!box() && !shown().includes("Nothing is blocked"));
  await late.go();
  await settle(20);
  const asked = mock.world.calls.length;
  await act(() => openCloudRoot());
  await act(() => sendCloudRoot());
  assert.equal(useCloudRoot.getState().phase, "missing");
  assert.equal(mock.world.calls.length, asked);
  assert.ok(!mock.world.calls.some((c) => ["cloud_root_send", "cloud_root_model"].includes(c.command)));
  // It is back: the user's click reads that, and the draft is still there.
  await click(named("Open again", view()));
  await ready();
  assert.equal(box().value, "draft");
});

test("a choice that was interrupted or failed acknowledges nothing later", async (t) => {
  for (const interrupted of [true, false]) {
    await t.test(interrupted ? "interrupted" : "failed", async (t) => {
      const ada = await app(t);
      await type("hello");
      if (!interrupted) ada.models = ada.models.map((m) => (m.id === "opus" ? { ...m, payer: "anthropic_key" } : m));
      const choice = hold("enter", "cloud_root_model");
      await act(async () => void chooseCloudRootModel({ id: "opus", name: "Claude Opus", payer: "claude_plan" }));
      await choice.here();
      if (interrupted) {
        await refresh();
        await ready();
      }
      await choice.go();
      await until("it is over", () => !useCloudRoot.getState().choosing);
      assert.equal(ada.model, "flash", "nothing was changed");
      // The same model and payer, switched on somewhere else.
      ada.models = ada.models.map((m) => (m.id === "opus" ? { ...m, payer: "claude_plan" } : m));
      ada.model = "opus";
      await read();
      assert.match(shown(), /changed since you last looked/);
      await press(box(), "Enter");
      assert.equal(sends().length, 0);
    });
  }
});

test("a message whose key is gone stays apart until the user has looked", async (t) => {
  await app(t);
  mock.world.next = "lost";
  await type("once");
  await press(box(), "Enter");
  await until("it says so", () => /Not confirmed\./.test(shown()));
  await type("draft");
  mock.world.signInAgain();
  await read();
  await until("it is open again", () => useCloudRoot.getState().complete && /can't be checked any more/.test(shown()));
  assert.equal(box().value, "draft", "it may have arrived, so it is no draft");
  assert.ok(!named("Send it again", view()) && named("Send", view()).disabled);
  await press(box(), "Enter");
  assert.equal(sends().length, 1);
  await click(named("I've looked, remove it here", view()));
  assert.equal(named("Send", view()).disabled, false);
});

test("a card is shown whole, without buttons that would do nothing", async (t) => {
  await app(t);
  const card = view().querySelector("[data-waiting-card]");
  assert.match(card.textContent, /Root wants to start a task in runner/);
  assert.match(card.textContent, /Add a dark theme\./);
  assert.match(card.textContent, /can't answer this in the Mac app yet.*Root on the web/s);
  assert.deepEqual([...card.querySelectorAll("button")].map((b) => b.textContent.trim()), ["Open Suneiro on the web"]);
  await click(card.querySelector("button"));
  assert.deepEqual(opened, ["https://app.suneiro.com"]);
  assert.ok(!view().querySelector("[data-root-history-card]"), "once");
});

test("a late answer for another account shows nothing and changes nothing", async (t) => {
  for (const command of ["cloud_root_open", "cloud_root_read", "cloud_root_send", "cloud_root_model"]) {
    await t.test(command, async (t) => {
      const opens = command === "cloud_root_open";
      await app(t, { page: !opens });
      const bob = mock.world.of("bob@example.com");
      let go, here;
      const arrived = new Promise((r) => (here = r));
      mock.world.before = (c) => {
        if (c !== command) return;
        mock.world.before = null;
        here();
        return new Promise((r) => (go = r));
      };
      if (opens) await click(entry());
      else {
        await type("ada's words");
        if (command === "cloud_root_read") void readCloudRoot();
        else if (command === "cloud_root_send") await press(box(), "Enter");
        else {
          await click(view().querySelector("[aria-haspopup=menu]"));
          await click([...doc.querySelectorAll("[role=menuitemradio]")][1]);
        }
      }
      await act(() => arrived);
      await signIn("bob@example.com");
      assert.ok(!shown().includes("ada"), "at once");
      await until("Bob's own", () => shown().includes("What needs me, bob?") && useCloudRoot.getState().complete);
      await act(async () => go());
      await settle(20);
      assert.ok(!doc.body.textContent.includes("ada's words") && !/, ada/.test(shown()));
      assert.equal(box().value, "");
      assert.equal(useCloudRoot.getState().outgoing, null);
      assert.ok(!JSON.stringify(bob.events).includes("ada"));
      assert.equal(useCloudRoot.getState().status.chatId, bob.chatId);
      await signIn(null);
      assert.ok(!view() && !doc.body.textContent.includes("bob?"));
      assert.equal(useCloudRoot.getState().transcript.items.length, 0);
    });
  }
});

test("a chat that was replaced goes, and the new one opens without sending anything", async (t) => {
  await app(t);
  await type("unsent");
  const next = mock.world.blank();
  mock.world.push(next, "user_message", { text: "a new start" }, "t9");
  mock.world.accounts.set("ada@example.com", next);
  await read();
  await until("the new one", () => shown().includes("a new start") && useCloudRoot.getState().complete);
  assert.ok(!shown().includes("Nothing is blocked"));
  assert.equal(box().value, "unsent");
  assert.equal(sends().length, 0);
});
