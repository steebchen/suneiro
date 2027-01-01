import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { createServer } from "vite";

const window = new Window({ url: "http://localhost/" });
for (const name of ["document", "localStorage", "HTMLElement", "Element", "Node", "Event"]) globalThis[name] = window[name];
globalThis.window = window;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const server = await createServer({ root: fileURLToPath(new URL("../..", import.meta.url)), logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
test.after(() => server.close());
const [{ act, createElement }, { createRoot }, { setTransport }, { mockMcp }, { McpServers }] = await Promise.all(
  ["react", "react-dom/client", "/src/lib/transport.ts", "/src/dev/mcpMock.ts", "/src/components/McpServers.tsx"].map((path) => (path.startsWith("/") ? server.ssrLoadModule(path) : import(path))),
);

test("a saved server is edited without showing what is stored, and an empty field keeps it", async () => {
  const mock = mockMcp();
  const calls = [];
  setTransport({ kind: "tauri", invoke: async (command, args) => (calls.push([command, args]), mock[command](args ?? {})), subscribe: async () => {}, stream: async () => {} });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(McpServers)));
  assert.match(host.textContent, /docshttps:\/\/mcp\.example\.com · Authorization/);
  assert.match(host.textContent, /From your agents.*context7.*only in suneiro.*node_repl.*Off/s);

  await act(async () => host.querySelector('[aria-label="Edit docs"]').click());
  const [name, address, header, value] = host.querySelectorAll("input");
  assert.deepEqual([name.value, address.value, header.value, value.value], ["docs", "", "Authorization", ""]);
  assert.match(address.placeholder, /leave empty to keep/);
  await act(async () => host.querySelector("form").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
  assert.deepEqual(calls.at(-1), ["save_mcp_server", { server: { id: "m1", name: "docs", kind: "http", address: null, values: { Authorization: null } } }]);
  assert.equal(host.querySelector("form"), null);

  await act(async () => host.querySelector('[aria-label="Use docs"]').click());
  assert.deepEqual(calls.at(-1), ["enable_mcp_server", { id: "m1", enabled: false }]);
  await act(async () => root.unmount());
});

test("the commands the page calls exist in the desktop app", () => {
  const tauri = readFileSync(new URL("../../src-tauri/src/lib.rs", import.meta.url), "utf8");
  for (const command of Object.keys(mockMcp())) assert.ok(tauri.includes(`            ${command},\n`), command);
});
