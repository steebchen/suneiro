import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { createServer } from "vite";

/**
 * The whole web app in a real DOM, for tests: one browser with its own storage, store and module
 * graph. It takes over the globals of its process, so a second browser needs a process (webAppProcess.mjs).
 * `mac`: the Mac app's build instead, with the web's connection to the cloud in place of the core (whose own tests are in Rust).
 * `core`: and it says no more than the core does: an error is plain text, with a code only from the core's list, no state tells
 * that the task has ended, and of the ends of a turn only `start_failed` has its cause.
 */
export async function webApp({ width = 1280, height = 800, mac = false, core = false } = {}) {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const server = await createServer({ root, mode: mac ? "test" : "web", logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
  const win = new Window({ url: "https://app.test/", width, height });
  for (const name of ["document", "localStorage", "sessionStorage", "HTMLElement", "Element", "Node", "Event", "KeyboardEvent", "MouseEvent", "MutationObserver", "ResizeObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "innerWidth", "innerHeight"])
    Object.defineProperty(globalThis, name, { value: typeof win[name] === "function" && /^[a-z]/.test(name) ? win[name].bind(win) : win[name], configurable: true, writable: true });
  globalThis.window = win;
  globalThis.CSS ??= {};
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  // The cloud answers whenever it does; React would say so for every event.
  const { error } = console;
  console.error = (...args) => void (/not wrapped in act/.test(String(args[0])) || error(...args));
  win.document.hasFocus = () => true;
  win.HTMLElement.prototype.scrollIntoView ??= () => {};
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const load = (path) => server.ssrLoadModule(path);
  const [{ setTransport, UnsupportedCommand }, { api }, { PhantomWebTransport }, { WebAuth }, store, { chatSync }, { App }, { setPlatform }, { webPlatform }, fake] = await Promise.all(
    ["/src/lib/transport.ts", "/src/lib/api.ts", "/src/lib/web/phantomTransport.ts", "/src/lib/web/webAuth.ts", "/src/lib/store.ts", "/src/lib/web/chatSync.ts", "/src/App.tsx", "/src/lib/platform.ts", "/src/lib/web/platformWeb.ts", "/src/dev/fakePhantom.ts"].map(load),
  );
  const opened = [];
  /** Every tab the web app opened in a click, before its address was known. What `noTabs` keeps from opening is in neither list. */
  const tabs = [];
  win.open = (url, _target, features = "") => {
    if (app.noTabs) return null;
    // As in a browser: nobody hears whether this one opened.
    if (/noopener/.test(features)) return void opened.push(url) ?? null;
    const { document } = new Window({ url: "about:blank" });
    const tab = { document, opener: win, closed: false, cleared: false, url: null, sessionStorage: { clear: () => void (tab.cleared = true) }, close: () => void (tab.closed = true), location: { replace: (url) => (opened.push(url), (tab.url = url)) } };
    tabs.push(tab);
    return tab;
  };
  const notified = [];
  setPlatform(mac ? { ...webPlatform, kind: "desktop", openUrl: async (url) => void opened.push(url), notify: async (...said) => void notified.push(said), hasBadge: () => false, setBadgeCount: async () => {}, onMenu: () => () => {}, onUpdate: () => () => {}, onFileDrop: () => () => {} } : webPlatform);
  chatSync.atMostEveryMs = 0;
  const { actions, useStore, historyRetryMs } = store;
  historyRetryMs.splice(0, Infinity, 20);
  const initial = useStore.getState();
  const doc = win.document;
  const s = () => useStore.getState();
  const settle = (ms = 0) => act(() => new Promise((r) => setTimeout(r, ms)));
  const until = async (what, done) => {
    for (let i = 0; i < 400; i++) {
      if (await done()) return;
      await settle(5);
    }
    assert.fail(`timed out: ${what}`);
  };
  // A minute passes when a test says so (`minute`).
  const clock = { passed: 0, waits: new Map(), now: Date.now, set: setTimeout, clear: clearTimeout };
  Date.now = () => clock.now() + clock.passed;
  globalThis.setTimeout = (go, ms, ...args) => {
    if (!(ms > 30_000 && ms <= 60_000)) return clock.set.call(globalThis, go, ms, ...args);
    const id = clock.set.call(globalThis, () => {}, 0);
    clock.waits.set(id, go);
    return id;
  };
  globalThis.clearTimeout = (id) => (clock.waits.delete(id), clock.clear.call(globalThis, id));
  let close = async () => {};
  let transport;
  const text = (el) => el?.textContent.replace(/\s+/g, " ").trim() ?? null;

  /** What only the Mac's core answers. */
  const MAC = { get_settings: () => ({ theme: "system", loadout: [], enabledAgents: ["claude"], opencodeModels: [] }), chrome_info: () => ({ available: false, extensionUrl: null, status: null }), session_accounts: () => ({}) };
  const CODES = ["not_found", "workspace_busy", "workspace_unavailable", "resume_unavailable", "execution_allocation_expired", "execution_allocation_ending", "internal_error", "artifact_expired", "files_not_compared"];
  const plain = (e) => (core ? (typeof e?.status === "number" ? `Suneiro Cloud refused this (${CODES.includes(e.code) ? e.code : "http_error"}, HTTP ${e.status}); it was not retried.` : String(e?.message ?? e)) : e);
  const lessKnown = (e) => {
    if (!core || !e) return e;
    if (e.type === "cloudEvent") return { ...e, event: lessKnown(e.event) };
    const { ended: _ended, failure, ...rest } = e;
    // Of all ends of a turn the core explains one: that the task never started.
    return e.type === "sessionState" || (e.type === "turnEnd" && failure?.code !== "start_failed") ? rest : e;
  };
  const app = {
    /** Every address that was opened outside the app. */
    opened,
    tabs,
    /** The browser blocks new tabs. */
    noTabs: false,
    /** `mac`: every notification, as [title, text]. */
    notified,
    win, doc, s, act, api, actions, fake, load, settle, until, text, useStore,
    $: (selector) => doc.querySelector(selector),
    button: (name, within = doc) => [...within.querySelectorAll("button")].find((b) => text(b) === name || b.getAttribute("aria-label") === name),
    click: (el) => act(async () => el.click()),
    /** What talks to the cloud, with everything it keeps. */
    transport: () => transport,
    /** Loads the page, signed in through the session cookie. The same storage again is a reload. `shown`: when it is there, if not signed in. */
    async open(endpoint, fetch = globalThis.fetch, shown = () => s().ready && s().cloudAccount?.connected && Object.keys(s().cloudFeatures).length > 0) {
      await close();
      useStore.setState(initial, true);
      const auth = new WebAuth({ endpoint, redirectUri: "https://app.test/", fetch, storage: sessionStorage, linkStorage: localStorage });
      const t = new PhantomWebTransport({ endpoint, auth, fetch: (...args) => fetch(...args), resolveRevision: fake.fakeResolver, reconnectMs: 5, storage: localStorage, draftStorage: sessionStorage });
      setTransport(!mac ? t : {
        kind: "tauri",
        subscribe: (listener) => t.subscribe((events) => listener(events.map(lessKnown))),
        stream: async () => {},
        invoke: async (command, args) => {
          if (MAC[command]) return MAC[command](args);
          const answer = await t.invoke(command, args).catch((e) => {
            if (!(e instanceof UnsupportedCommand)) throw plain(e);
            return command.startsWith("list_") ? [] : null;
          });
          return command === "session_events" ? answer.map(lessKnown) : answer;
        },
      });
      transport = t;
      // As in boot.ts: no answer is the app's to say.
      await auth.resume().catch(() => {});
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const ui = createRoot(container);
      await act(async () => ui.render(createElement(App)));
      close = async () => {
        close = async () => {};
        await act(async () => ui.unmount());
        container.remove();
        // The store's module stays, where a real reload starts it anew: it must not remember which events it had, or the next page's replay is dropped.
        t.emit(...Object.values(s().sessions).flat().map(({ id, workspaceId }) => ({ type: "sessionRemoved", sessionId: id, workspaceId })));
        t.close();
      };
      await until("the page", shown);
      return t;
    },
    close: () => close(),
    /** The user comes back to this tab, and the chat list was read again. */
    async look() {
      await act(async () => {
        win.dispatchEvent(new win.Event("focus"));
        await transport.syncing.catch(() => {});
      });
      await settle(20);
    },
    /** A minute later: what the app does up to a minute from now has come. */
    minute: () =>
      act(async () => {
        clock.passed += 61_000;
        const due = [...clock.waits.values()];
        clock.waits.clear();
        for (const go of due) go();
      }),
    /** The same, `ms` later, and the page is looked at again: a clock that slept catches up. */
    pass: async (ms) => {
      clock.passed += ms - 61_000;
      await app.minute();
      await act(async () => win.dispatchEvent(new win.Event("focus")));
      await settle(10);
    },
    sessionOf: (workspaceId) => s().selectedSession[workspaceId],
    async newChat(message) {
      await act(() => actions.createWorkspace(s().repos.find((r) => !r.unavailable).id, "cloud"));
      const workspaceId = s().selectedWorkspace;
      if (message) await app.send(message);
      return workspaceId;
    },
    /** Sends in the open chat and waits for the answer. */
    async send(message) {
      const sessionId = app.sessionOf(s().selectedWorkspace);
      await act(() => actions.send(sessionId, message));
      await until(`an answer to ${message}`, () => {
        const items = s().views[sessionId]?.transcript.items ?? [];
        const asked = items.findLastIndex((it) => it.kind === "user" && it.text === message);
        return asked >= 0 && items.slice(asked).some((it) => it.kind === "turnEnd" || it.kind === "error");
      });
    },
    async openChat(title) {
      const ws = s().workspaces.find((w) => w.title === title);
      assert.ok(ws, `${title} is not in the list: ${s().workspaces.map((w) => w.title).join(", ")}`);
      await act(async () => actions.selectWorkspace(ws.id));
      await until(`${title} loaded`, () => s().views[app.sessionOf(ws.id)]?.loaded);
      return ws.id;
    },
    titles: () => s().workspaces.map((w) => w.title),
    /** What the open chat shows: every message in order. */
    messages: () => (s().views[app.sessionOf(s().selectedWorkspace)]?.transcript.items ?? []).flatMap((it) => (it.kind === "user" || it.kind === "assistant" ? [`${it.kind}: ${it.text}`] : [])),
    /** Everything the browser keeps, as text. */
    stored: () => [sessionStorage, localStorage].flatMap((store) => [...Array(store.length)].map((_, i) => `${store.key(i)}=${store.getItem(store.key(i))}`)).join("\n"),
    clearStorage() {
      sessionStorage.clear();
      localStorage.clear();
    },
    async stop() {
      await close();
      await server.close();
      await win.happyDOM.close();
    },
  };
  return app;
}
