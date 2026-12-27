import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { createServer } from "vite";

// Mac app: the web app's guard against dropped files (the browser would open them in place of the app) is not there.
// Tauri delivers file drops as paths (`platform.onFileDrop`); the page keeps the HTML drag events as before.
const win = new Window({ url: "http://localhost/", width: 1280, height: 800 });
for (const name of ["document", "localStorage", "sessionStorage", "HTMLElement", "Element", "Node", "Event", "KeyboardEvent", "MouseEvent", "MutationObserver", "ResizeObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "innerWidth", "innerHeight"])
  Object.defineProperty(globalThis, name, { value: typeof win[name] === "function" && /^[a-z]/.test(name) ? win[name].bind(win) : win[name], configurable: true, writable: true });
globalThis.window = win;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const server = await createServer({ root: fileURLToPath(new URL("../..", import.meta.url)), logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
test.after(() => server.close());
const load = (path) => server.ssrLoadModule(path);
const [{ setTransport }, { setPlatform, IS_WEB }] = await Promise.all(["/src/lib/transport.ts", "/src/lib/platform.ts"].map(load));
const LISTS = { get_settings: () => ({ theme: "system", loadout: [] }), chrome_info: () => ({ available: false, extensionUrl: null, status: null }) };
setTransport({ kind: "tauri", subscribe: async () => {}, stream: async () => {}, invoke: async (command) => (LISTS[command] ? LISTS[command]() : command.startsWith("list_") ? [] : null) });
// The Mac app's platform, without Tauri: it says when the app subscribed to it and let go again.
const seen = [];
const subscribe = (what) => () => (seen.push(what), () => seen.push(`${what} off`));
setPlatform({
  kind: "desktop",
  openUrl: async () => {}, pickDirectory: async () => null, pickFiles: async () => [], pickBlobs: async () => [], confirm: async () => false,
  notify: async () => {}, hasBadge: () => false, setBadgeCount: async () => {}, reportError: async () => {},
  onMenu: subscribe("menu"), onUpdate: subscribe("update"), onFileDrop: subscribe("file drop"),
});
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await load("/src/App.tsx");

const dragEvent = (name, files) => {
  const event = new win.Event(name, { bubbles: true, cancelable: true });
  event.dataTransfer = { files, types: ["Files"], getData: () => "", dropEffect: "copy", effectAllowed: "all" };
  return event;
};

test("the Mac app: a file dragged over the page and dropped is left as before, the page doesn't take the drag events", async () => {
  assert.equal(IS_WEB, false, "the Mac app's build");
  const added = [];
  const { addEventListener } = win;
  win.addEventListener = function (type, ...rest) {
    added.push(type);
    return addEventListener.call(this, type, ...rest);
  };
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const ui = createRoot(container);
  try {
    await act(async () => ui.render(createElement(App)));
    assert.ok(seen.includes("menu") && seen.includes("update"), "the app's start ran");
    const file = new win.File(["x"], "screen.png", { type: "image/png" });
    const [over, dropped] = [dragEvent("dragover", [file]), dragEvent("drop", [file])];
    await act(async () => {
      win.document.body.dispatchEvent(over);
      win.document.body.dispatchEvent(dropped);
    });
    assert.deepEqual([over.defaultPrevented, dropped.defaultPrevented, over.dataTransfer.dropEffect], [false, false, "copy"]);
    assert.deepEqual(added.filter((t) => t.startsWith("drag") || t === "drop"), [], "no listener for the page's drag events");
    await act(async () => void win.document.body.dispatchEvent(dragEvent("dragenter", [file])));
    assert.equal(win.document.documentElement.hasAttribute("data-dragging"), false, "greyed-out controls keep the pointer during a drag, as before");
  } finally {
    await act(async () => ui.unmount());
    win.addEventListener = addEventListener;
  }
  assert.ok(seen.includes("menu off"), "the app's start ran to its end");
});
