import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { Window } from "happy-dom";
import { createServer } from "vite";

// Desktop: what somebody reads who added repositories or changed connections too often (Phantom's
// 429 `account_changes_rate_limited`), on every form that makes such a change.
const win = new Window({ url: "https://desktop.test/" });
for (const name of ["document", "localStorage", "sessionStorage", "HTMLElement", "Element", "Node", "Event"])
  Object.defineProperty(globalThis, name, { value: win[name], configurable: true, writable: true });
globalThis.window = win;
globalThis.addEventListener ??= () => {};
globalThis.removeEventListener ??= () => {};
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const server = await createServer({ root: fileURLToPath(new URL("../..", import.meta.url)), logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
test.after(async () => {
  await server.close();
  await win.happyDOM.close();
});
const load = (path) => server.ssrLoadModule(path);

const LIMIT = "You've added repositories or changed connections too often. Try again";
// Exactly what crates/core/src/cloud/http.rs reports; Tauri rejects with a plain string.
const reported = (words) => `${words} (Suneiro Cloud account_changes_rate_limited, HTTP 429); the command was not accepted.`;

const ORIGIN = "https://broker.test";
let refusal = "";
let reads = 0;
const { setTransport } = await load("/src/lib/transport.ts");
setTransport({
  kind: "tauri",
  subscribe: async () => {},
  stream: async () => {},
  invoke: async (command) => {
    switch (command) {
      case "cloud_account":
        return { configured: true, connected: true, endpoint: "https://cloud.test", subject: "dev@example.com", error: null };
      case "cloud_capabilities":
        reads++;
        return {
          schemaVersion: 1,
          agents: [],
          features: { publicRepositories: true, repositoryConnections: true, providerConnections: true },
          auth: { nativeOwner: true, capabilities: ["repositories:write"] },
          repositoryAccess: { publicRegistration: true, connect: { available: true, origin: ORIGIN } },
        };
      case "cloud_repository_access":
        return { available: false, status: "unavailable", reason: "not registered", repositoryUrl: "https://github.com/octo/hello" };
      case "cloud_connections":
        return { connections: [], agents: [] };
      case "cloud_register_public_repository":
      case "cloud_begin_repository_connection":
      case "cloud_connect_provider":
        throw refusal;
      default:
        throw new Error(`unscripted command ${command}`);
    }
  },
});
const { actions, useStore } = await load("/src/lib/store.ts");
const { CloudRepositoryAccess } = await load("/src/components/CloudRepositoryAccess.tsx");
const { CloudProviders } = await load("/src/components/CloudProviders.tsx");
useStore.setState({ ready: true });
await actions.refreshCloudAccount();
await actions.loadCloudCatalogs();

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 10)));
const click = (el) => act(async () => el.click());
const submit = async (form) => {
  await act(async () => void form.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true })));
  await settle();
};
/** Shows `element`, makes the change and returns what the screen says. */
async function shown(element, change) {
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(element));
    await settle();
    await change(container);
    return { alerts: [...container.querySelectorAll('[role="alert"]')].map((el) => el.textContent), text: container.textContent };
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

const register = () =>
  shown(createElement(CloudRepositoryAccess, { repoId: "repo-1" }), async (container) => {
    const form = container.querySelector("form");
    await click(form.querySelector('input[type="checkbox"]'));
    await submit(form);
  });
const connectRepository = () =>
  shown(createElement(CloudRepositoryAccess, { repoId: "repo-1" }), async (container) => {
    await click([...container.querySelectorAll("button")].find((b) => b.textContent === "Connect on GitHub"));
    await settle();
  });
const connectProvider = () =>
  shown(createElement(CloudProviders), async (container) => {
    const form = container.querySelector("form");
    const key = form.querySelector('input[type="password"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value").set.call(key, "provider-key");
      key.dispatchEvent(new win.Event("input", { bubbles: true }));
    });
    await click(form.querySelector('input[type="checkbox"]'));
    await submit(form);
  });

for (const [name, change] of [
  ["adding a public repository", register],
  ["giving access on GitHub", connectRepository],
  ["connecting a provider", connectProvider],
])
  test(`${name} too often: the sentence, and nothing else about it`, async () => {
    for (const time of ["in 1 minute", "in 42 minutes", "later"]) {
      refusal = reported(`${LIMIT} ${time}`);
      const { alerts, text } = await change();
      assert.deepEqual(alerts, [`${LIMIT} ${time}.`]);
      assert.doesNotMatch(text, /confirmed\.|unconfirmed|Phantom|account_changes|HTTP 429/);
    }
  });

test("opening the screen reads the catalogs once, not over and over", async () => {
  reads = 0;
  await shown(createElement(CloudRepositoryAccess, { repoId: "repo-1" }), () => new Promise((resolve) => setTimeout(resolve, 200)));
  assert.equal(reads, 1);
});

test("other failures keep their words, and words that aren't the app's own are not taken for the limit", async () => {
  for (const other of ["Suneiro Cloud refused this (http_error, HTTP 500); it was not retried.", reported("server text")]) {
    refusal = other;
    assert.match((await register()).alerts.join(), /^Public registration could not be confirmed\./);
    const { alerts } = await connectRepository();
    assert.deepEqual(alerts, ["Suneiro Cloud didn't answer, so nothing was opened. Try again."]);
  }
});
