import assert from "node:assert/strict";
import test from "node:test";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

// Desktop: what Send and the status line do in a chat on this Mac, which the Cloud chats' changes must leave
// alone, and in a Cloud chat. Driven through the real store and screens over a scripted core.

const useSyncExternalStore = React.useSyncExternalStore;
React.useSyncExternalStore = (subscribe, getSnapshot) => useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
const memory = new Map();
globalThis.window ??= globalThis;
globalThis.localStorage = { getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, String(v)), removeItem: (k) => memory.delete(k) };
globalThis.document ??= { documentElement: { dataset: {} }, hidden: false, title: "", hasFocus: () => true };
globalThis.addEventListener ??= () => {};
globalThis.removeEventListener ??= () => {};
globalThis.dispatchEvent ??= () => true;

const server = await createServer({ root: fileURLToPath(new URL("../..", import.meta.url)), logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
test.after(() => server.close());
const { setTransport } = await server.ssrLoadModule("/src/lib/transport.ts");
const core = { sent: [], answered: [], answer: async () => null, path: "", emit: null };
const LISTS = {
  list_agents: () => [{ id: "claude", name: "Claude Code", installed: true, signedIn: true }],
  list_repos: () => [{ id: "repo", name: "octo/hello", path: "/Users/dev/hello", defaultBranch: "main" }],
  list_workspaces: () => [{ id: "ws", repoId: "repo", name: "Oslo", branch: "oslo", baseBranch: "main", path: core.path, status: "ready", title: "" }],
  list_sessions: () => [{ id: "chat", workspaceId: "ws", agentId: "claude", title: null, parentSessionId: null }],
  get_settings: () => ({ theme: "system", loadout: [] }),
  session_events: () => [],
  chrome_info: () => ({ available: false, extensionUrl: null, status: null }),
};
setTransport({
  kind: "tauri",
  subscribe: async (onEvents) => void (core.emit = onEvents),
  stream: async () => {},
  invoke: async (command, args) => {
    if (LISTS[command]) return LISTS[command]();
    if (command === "respond_permission") {
      core.answered.push([args.requestId, args.optionId]);
      return core.answer();
    }
    if (command !== "send_prompt") throw new Error(`unscripted command ${command}`);
    core.sent.push([args.text, args.images]);
    return core.answer();
  },
});
const { actions, useStore } = await server.ssrLoadModule("/src/lib/store.ts");
const { Chat } = await server.ssrLoadModule("/src/components/Chat.tsx");

const first = useStore.getState();
const open = async (path) => {
  Object.assign(core, { sent: [], answered: [], answer: async () => null, path });
  useStore.setState(first, true);
  await actions.init();
  await actions.loadHistory("chat");
  await events({ type: "sessionState", state: "idle", error: null });
};
const view = () => useStore.getState().views.chat;
const markup = () => renderToStaticMarkup(createElement(Chat, { sessionId: "chat", workspaceId: "ws" }));
const screen = () => markup().replace(/<[^>]+>/g, " ");
const events = async (...list) => {
  core.emit(list.map((e) => ({ sessionId: "chat", ...e })));
  await new Promise((r) => setTimeout(r, 0));
};
const said = () => view().transcript.items.map((it) => `${it.kind}: ${it.text}`);

test("a local chat: the core's event shows the message, a turn is Working…, and nothing speaks of the cloud", async () => {
  await open("/Users/dev/oslo");
  let answer;
  core.answer = () => new Promise((r) => (answer = r));
  const sending = actions.send("chat", "Fix the login", []);
  assert.equal(view().outgoing, null, "the core shows it, not the app");
  assert.doesNotMatch(screen(), /Sending…|Waiting|cloud/i);
  await events({ type: "userMessage", text: "Fix the login", ts: 1 }, { type: "sessionState", state: "running", error: null });
  answer(null);
  await sending;
  assert.deepEqual([core.sent, said()], [[["Fix the login", []]], ["user: Fix the login"]]);
  assert.match(screen(), /Working…/);
  assert.doesNotMatch(screen(), /Sending…|Waiting|cloud/i);
  await events({ type: "turnEnd", stopReason: "end_turn", ts: 2 }, { type: "sessionState", state: "idle", error: null });
  assert.doesNotMatch(screen(), /Working…/);
});

test("a local chat: a message that can't be sent is back in the text box, with its image and a toast", async () => {
  await open("/Users/dev/oslo");
  core.answer = async () => Promise.reject("The agent did not start");
  await actions.send("chat", "Fix the login", ["/Users/dev/a.png"]);
  const s = useStore.getState();
  assert.deepEqual([s.drafts.chat, s.attachments.chat, view().outgoing, view().transcript.items.length], ["Fix the login", ["/Users/dev/a.png"], null, 0]);
  assert.match(s.toast.text, /The agent did not start/);
  assert.doesNotMatch(screen(), /Not sent|Try again/);
});

test("a local chat: while the agent works, messages wait and go out one after the other", async () => {
  await open("/Users/dev/oslo");
  await events({ type: "sessionState", state: "running", error: null });
  actions.queue("chat", "One", []);
  actions.queue("chat", "Two", []);
  assert.deepEqual(core.sent, []);
  await events({ type: "turnEnd", stopReason: "end_turn", ts: 2 }, { type: "sessionState", state: "idle", error: null });
  assert.deepEqual([core.sent, view().queued.map((q) => q.text)], [[["One", []]], ["Two"]]);
});

test("the desktop's Cloud chat: the message shows at once, then the start, then the model, from what the core reports", async () => {
  await open("phantom://task");
  let answer;
  core.answer = () => new Promise((r) => (answer = r));
  const sending = actions.send("chat", "Fix the login", []);
  assert.match(screen(), /Fix the login.*Sending…/s);
  answer(null);
  await sending;
  const cloud = (seq, event) => ({ type: "cloudEvent", seq, event: { sessionId: "chat", ...event } });
  await events(cloud(1, { type: "userMessage", text: "Fix the login", images: [], ts: Date.now() }), cloud(2, { type: "sessionState", state: "connecting", error: null }));
  assert.equal(view().outgoing, null);
  assert.match(screen(), /Starting the cloud workspace… This usually takes about a minute\./);
  await events(cloud(3, { type: "sessionState", state: "running", error: null }));
  assert.match(screen(), /Waiting for the model…/);
  await events(cloud(4, { type: "sessionUpdate", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } } }));
  assert.match(screen(), /Working…/);
  // A follow-up in a workspace that runs.
  await events(cloud(5, { type: "turnEnd", stopReason: "end_turn", ts: Date.now() }), cloud(6, { type: "sessionState", state: "idle", error: null }));
  await events(cloud(7, { type: "userMessage", text: "And docs", images: [], ts: Date.now() }), cloud(8, { type: "sessionState", state: "connecting", error: null }));
  assert.match(screen(), /Sending…/);
  assert.doesNotMatch(screen(), /Starting the cloud workspace/);
});

test("the desktop's Cloud chat: a follow-up the cloud took stays in a long chat until its event is there, also without a connection", async () => {
  await open("phantom://task");
  const cloud = (seq, event) => ({ type: "cloudEvent", seq, event: { sessionId: "chat", ...event } });
  // The cloud's numbers run far ahead of the entries in the chat.
  await events(cloud(300, { type: "userMessage", text: "Fix the login", images: [], ts: 1 }), cloud(301, { type: "sessionUpdate", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } } }), cloud(302, { type: "turnEnd", stopReason: "end_turn", ts: 2 }), cloud(303, { type: "sessionState", state: "idle", error: null }));
  // The transcript's rows need a layout to be drawn.
  const copies = () => screen().split("And the docs").length - 1 + said().filter((it) => it === "user: And the docs").length;
  await actions.send("chat", "And the docs", []);
  assert.deepEqual([core.sent.length, copies()], [1, 1]);
  await events({ type: "cloudConnection", connected: false, error: "offline" });
  assert.equal(copies(), 1, "the cloud has it, and nothing else shows it yet");
  await events({ type: "cloudConnection", connected: true, error: null }, cloud(304, { type: "userMessage", text: "And the docs", images: [], ts: 3 }));
  assert.deepEqual([copies(), view().outgoing], [1, null]);
});

test("the desktop's Cloud chat: a turn that ended waits for nothing, also before the task says that it is idle", async () => {
  await open("phantom://task");
  const cloud = (seq, event) => ({ type: "cloudEvent", seq, event: { sessionId: "chat", ...event } });
  await events(cloud(401, { type: "userMessage", text: "Fix the login", images: [], ts: 1 }), cloud(402, { type: "sessionState", state: "running", error: null }));
  assert.match(screen(), /Waiting for the model…/);
  await events(cloud(403, { type: "turnEnd", stopReason: "end_turn", ts: 2 }));
  assert.doesNotMatch(screen(), /Waiting for the model…|Working…/);
  await events(cloud(404, { type: "sessionState", state: "connecting", error: null }));
  assert.doesNotMatch(screen(), /Starting the cloud workspace|Sending…/, "a workspace that wakes up for something else");
});

test("the desktop's Cloud chat: a refused message is back in the text box, as before", async () => {
  await open("phantom://task");
  core.answer = async () => Promise.reject("Suneiro Cloud is full right now. Try again later.");
  await actions.send("chat", "Fix the login", []);
  assert.deepEqual([useStore.getState().drafts.chat, view().outgoing], ["Fix the login", null]);
  assert.match(useStore.getState().toast.text, /Suneiro Cloud is full/);
});

test("a local chat: an answer to a permission question counts once, and one that failed gives the buttons back", async () => {
  await open("/Users/dev/oslo");
  const options = [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }];
  await events({ type: "permissionRequest", requestId: "p1", toolCall: { title: "Run npm test", kind: "execute", rawInput: { command: "npm test" } }, options });
  // A command is asked for as before.
  assert.match(screen(), /Run npm test\s+Allow once\s+Reject/);
  assert.doesNotMatch(markup(), /aria-label="Permission request"|disabled=""[^>]*>Allow once/);
  let answer;
  core.answer = () => new Promise((resolve, reject) => (answer = { resolve, reject }));
  const answering = [actions.respondPermission("chat", "p1", "allow"), actions.respondPermission("chat", "p1", "reject")];
  assert.match(screen(), /You answered: Allow once\. Working…/);
  assert.equal(markup().match(/<button[^>]*disabled=""[^>]*>(?:<svg.*?<\/svg>)?\s*(?:Allow once|Reject)/g)?.length, 2);
  answer.reject("agent not connected");
  await Promise.all(answering);
  assert.deepEqual(core.answered, [["p1", "allow"]]);
  assert.match(screen(), /Sending your answer failed\. agent not connected/);
  assert.doesNotMatch(screen(), /You answered/);
  core.answer = async () => null;
  await actions.respondPermission("chat", "p1", "reject");
  await events({ type: "permissionResolved", requestId: "p1" });
  assert.deepEqual(core.answered, [["p1", "allow"], ["p1", "reject"]]);
  assert.doesNotMatch(screen(), /npm test/);
});

test("a local chat: a question about a file edit shows the change", async () => {
  await open("/Users/dev/oslo");
  const input = { file_path: "/Users/dev/oslo/a.ts", old_string: "one", new_string: "two" };
  await events({ type: "permissionRequest", requestId: "p1", toolCall: { title: "Edit a.ts", kind: "edit", rawInput: input, content: [{ type: "diff", path: input.file_path, oldText: "one", newText: "two" }] }, options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }] });
  assert.match(screen(), /Edit a\.ts[\s\S]*\/Users\/dev\/oslo\/a\.ts[\s\S]*one[\s\S]*two[\s\S]*Allow once/);
  assert.doesNotMatch(screen(), /old_string|file_path/);
  await events({ type: "permissionRequest", requestId: "p1", toolCall: { title: "Fetch example.com", kind: "fetch", rawInput: { url: "https://example.com" } }, options: [{ optionId: "allow", name: "Go", kind: "allow_once" }] });
  assert.match(screen(), /Fetch example\.com\s+Go/, "another request stays as it was");
});

test("on the desktop an image is attached as before, whatever its size: 2 MB in a local chat, and in a Cloud chat", async () => {
  const { api } = await server.ssrLoadModule("/src/lib/api.ts");
  const { saveAttachment } = api;
  const readAs = globalThis.FileReader;
  globalThis.FileReader = class {
    async readAsDataURL(blob) {
      this.result = `data:${blob.type};base64,${Buffer.from(await blob.arrayBuffer()).toString("base64")}`;
      this.onload();
    }
  };
  const saved = [];
  api.saveAttachment = async (...args) => `/data/attachments/${saved.push(args)}.png`;
  try {
    for (const path of ["/Users/dev/oslo", "phantom://task"]) {
      await open(path);
      saved.length = 0;
      await events({ type: "sessionCapabilities", capabilities: { images: true } });
      // This core has no account to tell of.
      useStore.setState({ toast: null });
      const picture = Buffer.alloc(2_000_000, 7);
      for (let i = 0; i < 9; i++) await actions.attachBlob("chat", new Blob([picture], { type: "image/png" }));
      assert.equal(useStore.getState().toast, null, path);
      assert.deepEqual(useStore.getState().attachments.chat, saved.map((_, i) => `/data/attachments/${i + 1}.png`), path);
      assert.deepEqual(saved, Array(9).fill(["image/png", picture.toString("base64")]), path);
      assert.doesNotMatch(screen(), /Remove images until they fit/);
      core.answer = async () => null;
      await actions.send("chat", "Look", useStore.getState().attachments.chat);
      assert.equal(core.sent[0][1].length, 9, path);
    }
  } finally {
    api.saveAttachment = saveAttachment;
    globalThis.FileReader = readAs;
  }
});
