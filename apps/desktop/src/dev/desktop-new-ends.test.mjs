import assert from "node:assert/strict";
import test from "node:test";
import { newEnds } from "./newEnds.mjs";
import { webApp } from "./webApp.mjs";

// The Mac app: the same as web-new-ends.test.mjs. The core's halves are in crates/core/src/cloud/{send_tests,publish_tests}.rs.
const app = await webApp({ mac: true, core: true });
test.after(() => app.stop());
await newEnds(app, { mac: true, ids: 3300 });

const { s, act, actions, fake, until, $, button, click, useStore } = app;
/** A cloud task whose machine never became ready, looked at or not. */
async function neverStarted({ away = false } = {}) {
  app.clearStorage();
  const c = fake.fakePhantom({ ids: away ? 3401 : 3400, session: { subject: "user_1" }, plan: fake.plan("active"), launch: () => "waits" });
  await app.open(c.endpoint, c.fetch);
  await app.newChat();
  const workspaceId = s().selectedWorkspace;
  const sessionId = app.sessionOf(workspaceId);
  await act(() => actions.send(sessionId, "Greet by name"));
  if (away) await act(async () => actions.openHome());
  if (away) await act(async () => useStore.setState({ selectedWorkspace: null }));
  await act(async () => c.startFails([...c.tasks.keys()].at(-1)));
  await act(() => actions.reconnectCloud(sessionId));
  return { c, workspaceId, sessionId };
}

test("Mac: the message also goes along into a task on this Mac, and a cancelled dialog leaves nothing behind", { timeout: 60_000 }, async () => {
  const { workspaceId } = await neverStarted();
  const form = () => $('form[aria-label="New task"]');
  const start = async () => {
    await until("the way on", () => button("Start a new task with this message"));
    await click(button("Start a new task with this message"));
    await until("where it runs", form);
  };
  await start();
  await click(button("Cancel", form()));
  assert.equal(s().newTaskDraft, null);
  assert.equal(s().newTaskRepo, null);
  const t = app.transport();
  const invoke = t.invoke.bind(t);
  const local = { id: "local", repoId: s().workspaces[0].repoId, name: "oslo", branch: "me/oslo", baseBranch: "main", path: "/w/oslo", status: "ready", createdAt: Date.now(), title: "", archivedAt: null, unread: false };
  t.invoke = async (command, args) => {
    if (command === "create_workspace") return local;
    if (command === "create_session" && args.workspaceId === "local") return { id: "local-chat", workspaceId: "local", agentId: "claude", acpSessionId: null, title: "", createdAt: Date.now(), model: null, effort: null, parentSessionId: null };
    if (args?.workspaceId === "local" || args?.sessionId === "local-chat") return command.startsWith("list_") || command === "session_events" ? [] : null;
    return invoke(command, args);
  };
  await start();
  await click(form().querySelectorAll("[role=radio]")[1]);
  await click(button("Start on this Mac", form()));
  await until("the text box", () => s().drafts["local-chat"] === "Greet by name");
  assert.notEqual(s().selectedWorkspace, workspaceId);
  assert.equal(s().newTaskDraft, null);
});

test("Mac: a turn that ended with a question is told as one, once, and not as finished", { timeout: 60_000 }, async () => {
  app.clearStorage();
  app.notified.length = 0;
  const c = fake.fakePhantom({ ids: 3402, session: { subject: "user_1" }, plan: fake.plan("active"), launch: () => "keeps-running" });
  await app.open(c.endpoint, c.fetch);
  await app.newChat();
  const workspaceId = s().selectedWorkspace;
  const sessionId = app.sessionOf(workspaceId);
  await act(() => actions.send(sessionId, "Greet by name"));
  await act(async () => actions.openHome());
  await act(async () => useStore.setState({ selectedWorkspace: null }));
  const id = [...c.tasks.keys()].at(-1);
  c.tasks.get(id).turns.at(-1).asks = true;
  await act(async () => c.finish(id, "Which name?"));
  await act(() => actions.reconnectCloud(sessionId));
  await until("told", () => app.notified.length);
  assert.deepEqual(app.notified.map(([title, words]) => [title, words]), [["The agent needs your answer", "Greet by name"]]);
  const { workspaceActivity } = await app.load("/src/lib/store.ts");
  assert.equal(workspaceActivity(s(), workspaceId), "needs-input");
});

test("Mac: a notification says that it did not start, not that it finished", { timeout: 60_000 }, async () => {
  app.notified.length = 0;
  await neverStarted({ away: true });
  await until("told", () => app.notified.length);
  assert.deepEqual(app.notified.map(([, words]) => words), ["The task did not start"]);
});
