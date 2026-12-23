import assert from "node:assert/strict";
import test from "node:test";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

// The note about the move to production accounts, through the real store and components.

// Server rendering reads a store's server snapshot (zustand: its initial state); render the live state instead.
const useSyncExternalStore = React.useSyncExternalStore;
React.useSyncExternalStore = (subscribe, getSnapshot) => useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
const memory = new Map();
globalThis.window ??= globalThis;
globalThis.localStorage = { getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, String(v)), removeItem: (k) => memory.delete(k) };
globalThis.document ??= { documentElement: { dataset: {} }, hidden: false, title: "", hasFocus: () => true };
globalThis.addEventListener ??= () => {};
globalThis.removeEventListener ??= () => {};

// The real modules through Vite: the sidebar imports the brand mark as an asset.
const server = await createServer({ root: fileURLToPath(new URL("../..", import.meta.url)), logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
test.after(() => server.close());
const load = (path) => server.ssrLoadModule(path);
const { api } = await load("/src/lib/api.ts");
const cloud = { account: { configured: true, connected: false, endpoint: "https://cloud.test", subject: null, error: null, notice: null }, workspaces: [] };
Object.assign(api, {
  cloudAccount: async () => ({ ...cloud.account }),
  cloudCapabilities: async () => ({ schemaVersion: 1, agents: [], features: {}, repositoryAccess: {} }),
  listWorkspaces: async () => cloud.workspaces,
});
const { actions, useStore } = await load("/src/lib/store.ts");
const { CloudSettings } = await load("/src/components/CloudSettings.tsx");
const { CloudMovedNote } = await load("/src/components/Sidebar.tsx");
// As after `init` (events are buffered until the store is ready).
useStore.setState({ ready: true });

/** As in the core (`cloud/endpoint.rs`). */
const MOVED = "Suneiro Cloud has moved, and accounts from the earlier version don't work here. Sign in with your app.suneiro.com account, or create one. Earlier Cloud chats are no longer listed; agents and chats on your Mac are unchanged.";

test("someone moved off the previous deployment reads why once, and signing in clears it", async () => {
  await actions.refreshCloudAccount();
  const note = () => renderToStaticMarkup(createElement(CloudMovedNote));
  const settings = () => renderToStaticMarkup(createElement(CloudSettings));
  assert.equal(note(), "", "nobody else sees it");
  assert.doesNotMatch(settings(), /cloud-notice/);
  cloud.account = { ...cloud.account, notice: MOVED };
  await actions.refreshCloudAccount();
  assert.match(note(), /role="note".*Sign in with your app\.suneiro\.com account, or create one\..*Got it/);
  assert.match(settings(), /data-testid="cloud-notice"/);
  memory.set("suneiro.cloudMovedDismissed", "1");
  assert.equal(note(), "", "dismissed for good");
  assert.match(settings(), /data-testid="cloud-notice"/, "Settings keeps it until sign-in");
  memory.clear();
  cloud.account = { ...cloud.account, connected: true, subject: "dev@example.com", notice: null };
  await actions.refreshCloudAccount();
  assert.equal(note(), "");
  assert.doesNotMatch(settings(), /cloud-notice/);
});

test("the note's button opens Settings, where Cloud is, and leaves the note there", async () => {
  cloud.account = { ...cloud.account, connected: false, subject: null, notice: MOVED };
  await actions.refreshCloudAccount();
  useStore.setState({ page: "workspace" });
  let note;
  // No DOM here: the note's own elements, with their handlers, taken while it renders.
  const Probe = () => (note = CloudMovedNote());
  const html = renderToStaticMarkup(createElement(Probe));
  const buttons = (node) => (Array.isArray(node) ? node.flatMap(buttons) : !node?.props ? [] : node.type === "button" ? [node] : buttons(node.props.children));
  assert.deepEqual(buttons(note).map((b) => b.props.children), ["Cloud settings", "Got it"]);
  buttons(note)[0].props.onClick();
  assert.equal(useStore.getState().page, "settings");
  assert.equal(memory.get("suneiro.cloudMovedDismissed"), undefined, "only Got it dismisses it");
  assert.equal(renderToStaticMarkup(createElement(CloudMovedNote)), html);
});

test("after another cloud address is saved, only the chats the core still lists are shown", async () => {
  const local = { id: "local", repoId: "repo", path: "/tmp/local", status: "ready" };
  useStore.setState({ workspaces: [{ id: "old", repoId: "repo", path: "phantom://old", status: "ready" }, local], selectedWorkspace: "old" });
  cloud.workspaces = [local];
  await actions.reloadWorkspaces();
  assert.deepEqual(useStore.getState().workspaces.map((w) => w.id), ["local"]);
  assert.equal(useStore.getState().selectedWorkspace, "local", "an unlisted chat does not stay open");
  await actions.reloadWorkspaces();
  assert.equal(useStore.getState().selectedWorkspace, "local", "a listed one does");
});
