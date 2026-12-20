import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

// Server rendering reads a store's server snapshot (zustand: its initial state);
// this smoke renders the live client state instead.
const useSyncExternalStore = React.useSyncExternalStore;
React.useSyncExternalStore = (subscribe, getSnapshot) => useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

// Web-mode render smoke: loads the real modules through Vite with `--mode web`
// (so IS_WEB and the web branches are what the static build ships), backs them
// with PhantomWebTransport against the fake Phantom, initializes the store and
// renders the App shell.
const root = fileURLToPath(new URL("../..", import.meta.url));

function browserGlobals() {
  const memory = new Map();
  globalThis.window ??= globalThis;
  globalThis.localStorage = { getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, String(v)), removeItem: (k) => memory.delete(k) };
  globalThis.sessionStorage = globalThis.localStorage;
  globalThis.document ??= { documentElement: { dataset: {} }, hidden: false, title: "" };
  globalThis.dispatchEvent ??= () => true;
  globalThis.addEventListener ??= () => {};
  globalThis.removeEventListener ??= () => {};
  globalThis.innerWidth ??= 1280;
}

async function load() {
  browserGlobals();
  const server = await createServer({ root, mode: "web", logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
  const mod = (path) => server.ssrLoadModule(path);
  return { server, mod };
}

test("web build renders the cloud-only shell with the desktop nudge against a fake Phantom", { timeout: 60_000 }, async () => {
  const { server, mod } = await load();
  try {
    const [{ IS_WEB, platform, setPlatform }, { setTransport }, { PhantomWebTransport }, { WebAuth }, { webPlatform }, store, { App }, fake] = await Promise.all([
      mod("/src/lib/platform.ts"),
      mod("/src/lib/transport.ts"),
      mod("/src/lib/web/phantomTransport.ts"),
      mod("/src/lib/web/webAuth.ts"),
      mod("/src/lib/web/platformWeb.ts"),
      mod("/src/lib/store.ts"),
      mod("/src/App.tsx"),
      mod("/src/dev/fakePhantom.ts"),
    ]);
    assert.equal(IS_WEB, true, "vite --mode web turns on the web branches");
    const phantom = fake.fakePhantom({ plan: { planId: "cloud-pro", status: "active", currentPeriodEnd: "2027-02-01T00:00:00.000Z", entitled: true, plansUrl: "https://suneiro.com/pricing" } });
    const auth = new WebAuth({ endpoint: phantom.endpoint, redirectUri: "https://app.test/", fetch: phantom.fetch });
    const transport = new PhantomWebTransport({ endpoint: phantom.endpoint, auth, fetch: phantom.fetch, resolveRevision: fake.fakeResolver });
    setPlatform(webPlatform);
    setTransport(transport);
    assert.equal(platform.kind, "web");

    const render = () => renderToStaticMarkup(createElement(App));

    await store.actions.init();
    await store.actions.refreshCloudAccount();
    const signedOut = render();
    assert.match(signedOut, /Sign in to Suneiro Cloud/);
    assert.match(signedOut, /Get the desktop app/);
    assert.match(signedOut, /releases\/latest\/download\/Suneiro\.dmg/);

    await transport.invoke("cloud_connect_key", { apiKey: fake.FAKE_KEY });
    await store.actions.refreshCloudAccount();
    const repos = await transport.invoke("list_repos");
    store.useStore.setState({ repos });
    await store.actions.createWorkspace(fake.FAKE_REPO.id);
    const state = store.useStore.getState();
    assert.equal(state.workspaces.length, 1, "web createWorkspace goes straight to a cloud draft");
    assert.equal(state.newTaskRepo, null, "no local/cloud location dialog on the web");
    store.useStore.setState({ page: "home" });
    const html = render();
    assert.match(html, /Get the desktop app/);
    assert.match(html, /octo\/hello/);
    for (const native of ["Insights", "Update available", "Open project", "Import from Conductor"]) assert.ok(!html.includes(native), `${native} is hidden on the web`);

    store.useStore.setState({ page: "settings" });
    // The plan as Cloud settings reads it (its effect does not run in a server render).
    (await mod("/src/lib/plans.ts")).usePlanStore.getState().setFromCapabilities(await transport.invoke("cloud_capabilities"));
    const settings = render();
    assert.match(settings, /Signed in/);
    assert.match(settings, /Theme/);
    assert.match(settings, /aria-label="Cloud plan"/, "web settings show the cloud plan like the desktop");
    assert.match(settings, /Cloud Pro/, "the plan itself, not a loading spinner");
    assert.doesNotMatch(settings, /aria-label="Loading plan"/);
    for (const native of ["Workspaces folder", "Branch prefix", "Send error reports", "Agents"]) assert.ok(!settings.includes(native), `${native} setting is hidden on the web`);
    transport.close();
  } finally {
    await server.close();
  }
});
