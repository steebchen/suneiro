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

/** `local` and `session`: the storage of a page before, for another tab or a reload. `broken`: a script doesn't load. */
export async function page(url, { broken = false, local, session, size = {} } = {}) {
  hangUp();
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
  const location = { href: url, origin: new URL(url).origin, reload: () => reloads++, assign: (to) => void (went = String(to)) };
  Object.defineProperty(globalThis, "location", { value: location, configurable: true });
  Object.defineProperty(globalThis, "history", { value: { replaceState: (_state, _title, to) => void (location.href = new URL(to, location.href).href) }, configurable: true });
  win.document.body.innerHTML = '<div id="root"></div>';
  const files = {
    name: "test-files",
    enforce: "pre",
    load(id) {
      if (id.endsWith("/src/styles.css")) return "";
      if (broken && id.endsWith("/src/lib/web/boot.ts")) return 'throw new Error("Failed to fetch dynamically imported module");';
    },
  };
  const server = await createServer({ root, mode: "web", logLevel: "silent", appType: "custom", plugins: [files], server: { middlewareMode: true, hmr: false, watch: null } });
  const doc = win.document;
  return {
    server,
    /** The browser leaves the page: nothing of it runs on, in the globals of the next one. */
    async close() {
      await server.close();
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      hangUp();
    },
    text: () => doc.body.textContent.replace(/\s+/g, " ").trim(),
    doc,
    reloads: () => reloads,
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
