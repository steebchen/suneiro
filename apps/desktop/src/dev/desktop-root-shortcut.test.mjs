import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { createServer } from "vite";

// Mac app: Root is its own, whatever Suneiro Cloud offers, and ⌘0 opens it. The web names no key for it (web-cost-words.test.mjs).
const win = new Window({ url: "http://localhost/", width: 1280, height: 800 });
for (const name of ["document", "localStorage", "sessionStorage", "HTMLElement", "Element", "Node", "Event", "KeyboardEvent", "MouseEvent", "MutationObserver", "ResizeObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "innerWidth", "innerHeight"])
  Object.defineProperty(globalThis, name, { value: typeof win[name] === "function" && /^[a-z]/.test(name) ? win[name].bind(win) : win[name], configurable: true, writable: true });
globalThis.window = win;
globalThis.CSS ??= {};
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
win.HTMLElement.prototype.scrollIntoView ??= () => {};

const server = await createServer({ root: fileURLToPath(new URL("../..", import.meta.url)), logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
test.after(() => server.close());
const load = (path) => server.ssrLoadModule(path);
const [{ setTransport }, { setPlatform, IS_WEB }] = await Promise.all(["/src/lib/transport.ts", "/src/lib/platform.ts"].map(load));
const LISTS = { session_accounts: () => ({}), get_settings: () => ({ theme: "system", loadout: [] }), chrome_info: () => ({ available: false, extensionUrl: null, status: null }) };
setTransport({ kind: "tauri", subscribe: async () => {}, stream: async () => {}, invoke: async (command) => (LISTS[command] ? LISTS[command]() : command.startsWith("list_") ? [] : null) });
setPlatform({
  kind: "desktop",
  openUrl: async () => {}, pickDirectory: async () => null, pickFiles: async () => [], pickBlobs: async () => [], confirm: async () => false,
  notify: async () => {}, hasBadge: () => false, setBadgeCount: async () => {}, reportError: async () => {},
  onMenu: () => () => {}, onUpdate: () => () => {}, onFileDrop: () => () => {},
});
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await load("/src/App.tsx");
const { useStore } = await load("/src/lib/store.ts");

test("the Mac still lists Open Root, also when the cloud has no Root", async () => {
  assert.equal(IS_WEB, false, "the Mac app's build");
  const doc = win.document;
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const ui = createRoot(container);
  const press = (key, more) => act(async () => void win.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...more })));
  try {
    await act(async () => ui.render(createElement(App)));
    for (let i = 0; i < 400 && !useStore.getState().ready; i++) await act(() => new Promise((r) => setTimeout(r, 5)));
    for (const cloudFeatures of [{}, { root: false }, { root: true }]) {
      const cloud = JSON.stringify(cloudFeatures);
      await act(async () => useStore.setState({ cloudFeatures, page: "home" }));
      assert.ok([...doc.querySelectorAll("button")].some((b) => b.title === "Root (⌘0)"), `the sidebar's button, ${cloud}`);

      await press("/", { metaKey: true });
      const rows = [...doc.querySelectorAll("kbd")].filter((k) => k.closest(".fixed.inset-0")).map((k) => [k.textContent, k.previousElementSibling.textContent]);
      assert.equal(rows.length, 24);
      assert.deepEqual(rows.slice(3, 6), [["⇧⌘O", "Add repository"], ["⌘0", "Open Root"], ["⌘1 – ⌘9", "Go to workspace"]], cloud);
      await press("Escape");

      await press("k", { metaKey: true });
      const entry = [...doc.querySelectorAll(".fixed.inset-0 [data-index]")].find((b) => /^Root/.test(b.textContent));
      assert.equal(entry?.textContent, "Root: ask about all chats⌘0", cloud);
      await press("k", { metaKey: true });
      assert.ok(!doc.querySelector(".fixed.inset-0"), "both are closed");
    }
    const root = { id: "root", workspaceId: "root", agentId: "claude", title: null, parentSessionId: null };
    await act(async () => useStore.setState((s) => ({ page: "home", sessions: { ...s.sessions, root: [root] } })));
    await press("0", { metaKey: true });
    assert.equal(useStore.getState().page, "root", "the key works");
  } finally {
    await act(async () => ui.unmount());
  }
});
