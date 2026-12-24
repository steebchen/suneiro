import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { createServer } from "vite";

/** One loaded page for tests of the web app's own entry (main.tsx, boot.ts), with its own modules. It takes over the globals of its process. */
const root = fileURLToPath(new URL("../..", import.meta.url));
const { setInterval: every, setTimeout: after } = globalThis;
// Nothing unmounts the page here, so its timers and later tries must not keep the process.
const timers = new Set();
const noted = (timer) => (timers.add(timer), timer);
globalThis.setInterval = (...args) => noted(every(...args).unref());
globalThis.setTimeout = (...args) => noted(args[1] >= 1000 ? after(...args).unref() : after(...args));
// Its line to the other tabs ends with it: the next page is another test's browser, or the same tab.
const { BroadcastChannel: Channel } = globalThis;
const lines = new Set();
const hangUp = () => {
  for (const line of lines) line.close();
  lines.clear();
};
globalThis.BroadcastChannel = class extends Channel {
  constructor(name) {
    super(name);
    lines.add(this);
  }
  set onmessage(listener) {
    super.onmessage = listener;
    this.unref();
  }
};

/**
 * What the browser keeps of one tab: its history, over every page it loads. A step inside one load is a `popstate`,
 * one to an earlier load needs that page again (`page` with `move: "load"`).
 */
export function tabHistory() {
  const h = {
    entries: [],
    at: -1,
    /** What the app called, in order. */
    calls: [],
    /** The page of now hears of a step. */
    onStep: () => {},
    now: () => h.entries[h.at],
    add(entry) {
      h.entries.splice(++h.at, Infinity, entry);
    },
    /** Another page, of this app or elsewhere. */
    open: (href) => h.add({ href, state: null, load: {} }),
    /** The browser's own Back and Forward. True when the page of now goes on, false when the browser loads another one. */
    step(by) {
      const { load } = h.now();
      assert.ok(h.entries[h.at + by], `nothing ${by < 0 ? "before" : "after"} ${h.now().href}`);
      h.at += by;
      if (h.now().load !== load) return false;
      h.onStep();
      return true;
    },
    paths: () => h.entries.map(({ href }) => href.replace("https://app.test", "")),
    history: {
      get state() {
        return structuredClone(h.now().state);
      },
      get length() {
        return h.entries.length;
      },
      pushState(state, _title, to) {
        h.calls.push(["push", to]);
        h.add({ href: new URL(to, h.now().href).href, state: structuredClone(state), load: h.now().load });
      },
      replaceState(state, _title, to) {
        h.calls.push(["replace", to]);
        Object.assign(h.now(), { href: new URL(to, h.now().href).href, state: structuredClone(state) });
      },
    },
  };
  return h;
}

/** `mode`: "web", or the desktop's. `history`: the tab's. `move: "load"`: a reload, or a step to an entry of an earlier page; `url` is that entry's then. `local` and `session`: the storage of a page before, for another tab or a reload. `broken`: a script doesn't load. */
export async function page(url, { broken = false, local, session, size = {}, mode = "web", history: tab = tabHistory(), move = "open" } = {}) {
  hangUp();
  if (move === "open") tab.open(url);
  else url = tab.now().href;
  const win = new Window({ url, ...size });
  for (const name of ["document", "localStorage", "sessionStorage", "HTMLElement", "Element", "Node", "Event", "KeyboardEvent", "MouseEvent", "MutationObserver", "ResizeObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "innerWidth", "innerHeight"])
    Object.defineProperty(globalThis, name, { value: typeof win[name] === "function" && /^[a-z]/.test(name) ? win[name].bind(win) : win[name], configurable: true, writable: true });
  if (local) globalThis.localStorage = local;
  if (session) globalThis.sessionStorage = session;
  globalThis.window = win;
  globalThis.CSS ??= {};
  win.document.hasFocus = () => true;
  win.HTMLElement.prototype.scrollIntoView ??= () => {};
  let reloads = 0;
  let went = null;
  const at = () => new URL(tab.now().href);
  const location = {
    get href() { return at().href; },
    get origin() { return at().origin; },
    get pathname() { return at().pathname; },
    get search() { return at().search; },
    get hash() { return at().hash; },
    reload: () => reloads++,
    assign: (to) => void (went = String(to)),
  };
  Object.defineProperty(globalThis, "location", { value: location, configurable: true });
  Object.defineProperty(globalThis, "history", { value: tab.history, configurable: true });
  tab.onStep = () => void win.dispatchEvent(new win.Event("popstate"));
  win.document.body.innerHTML = '<div id="root"></div>';
  const files = {
    name: "test-files",
    enforce: "pre",
    load(id) {
      if (id.endsWith("/src/styles.css")) return "";
      if (broken && id.endsWith("/src/lib/web/boot.ts")) return 'throw new Error("Failed to fetch dynamically imported module");';
    },
  };
  const server = await createServer({ root, mode, logLevel: "silent", appType: "custom", plugins: [files], server: { middlewareMode: true, hmr: false, watch: null } });
  const doc = win.document;
  const text = () => doc.body.textContent.replace(/\s+/g, " ").trim();
  return {
    server,
    /** The browser leaves the page: nothing of it runs on, in the globals of the next one. */
    async close() {
      await server.close();
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      hangUp();
    },
    text,
    doc,
    reloads: () => reloads,
    /** This tab's history. */
    tab,
    /** What the address bar says now. */
    href: () => location.href,
    /** Where the page sent the browser. */
    went: () => went,
    button: (name, within = doc) => [...within.querySelectorAll("button")].find((b) => b.textContent.trim() === name || b.getAttribute("aria-label") === name),
    async until(what, done) {
      for (let i = 0; i < 400; i++) {
        if (done()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.fail(`timed out: ${what}; the page says: ${doc.body.textContent}`);
    },
  };
}
