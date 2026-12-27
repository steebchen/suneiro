import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

// Mac app: a project's archive script that fails is told, and the workspace is archived all the same.
const server = await createServer({ root: fileURLToPath(new URL("../..", import.meta.url)), logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
test.after(() => server.close());
const [{ setTransport }, { actions, useStore }] = await Promise.all(["/src/lib/transport.ts", "/src/lib/store.ts"].map((path) => server.ssrLoadModule(path)));
const answers = { a: { scriptFailed: "no such container" }, b: { scriptFailed: null }, c: { scriptFailed: "port 5432 is busy" }, d: null };
setTransport({
  kind: "tauri",
  subscribe: async () => {},
  stream: async () => {},
  invoke: async (command, { workspaceId }) => {
    assert.equal(command, "archive_workspace");
    if (workspaceId === "e") throw "workspace is busy";
    return answers[workspaceId];
  },
});
const workspace = (id, title = "") => ({ id, repoId: "repo", name: `city-${id}`, branch: id, baseBranch: "main", path: `/tmp/${id}`, status: "ready", createdAt: 1, title, archivedAt: null, unread: false });
const s = () => useStore.getState();
const show = (...workspaces) => useStore.setState({ workspaces, toast: null });

// What archiving means was said before (desktop-archive.test.mjs).
globalThis.localStorage ??= { getItem: () => "1", setItem() {}, removeItem() {} };

test("a failing archive script is named, with what it said, until the user has seen it, and the workspace is archived", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  show(workspace("a", "Fix the login"));
  assert.equal(await actions.archiveWorkspace("a"), true);
  t.mock.timers.tick(600_000);
  assert.deepEqual(s().toast, { kind: "error", text: "“Fix the login” is archived, but its archive script failed: no such container" });
  assert.deepEqual(s().workspaces, []);
});

test("without a failure nothing is said, whether there was a script or not", async () => {
  show(workspace("b"), workspace("d"));
  assert.ok((await actions.archiveWorkspace("b")) && (await actions.archiveWorkspace("d")));
  assert.equal(s().toast, null);
});

test("of several archived one after the other, every failure stays readable", async () => {
  show(workspace("a"), workspace("b"), workspace("c"));
  useStore.setState({ sessions: { a: [{ id: "chat", title: "" }, { id: "second", title: "Try the new checkout" }] } });
  for (const id of ["a", "b", "c"]) await actions.archiveWorkspace(id);
  assert.equal(s().toast.text, "“Try the new checkout” is archived, but its archive script failed: no such container\n“city-c” is archived, but its archive script failed: port 5432 is busy");
});

test("one that couldn't be archived comes back", async () => {
  show(workspace("e"));
  assert.equal(await actions.archiveWorkspace("e"), false);
  assert.deepEqual(s().workspaces.map((w) => w.id), ["e"]);
  assert.match(s().toast.text, /busy/);
});
