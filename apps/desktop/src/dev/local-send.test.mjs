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
const core = { sent: [], keys: [], answered: [], givenUp: [], giveUp: async () => [], answer: async () => null, path: "", history: [], usage: [], emit: null };
const LISTS = {
  list_agents: () => [{ id: "claude", name: "Claude Code", installed: true, signedIn: true }],
  list_repos: () => [{ id: "repo", name: "octo/hello", path: "/Users/dev/hello", defaultBranch: "main" }],
  list_workspaces: () => [{ id: "ws", repoId: "repo", name: "Oslo", branch: "oslo", baseBranch: "main", path: core.path, status: "ready", title: "" }],
  list_sessions: () => [{ id: "chat", workspaceId: "ws", agentId: "claude", title: null, parentSessionId: null }],
  get_settings: () => ({ theme: "system", loadout: [] }),
  session_events: () => core.history,
  usage: () => core.usage,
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
    if (command === "cloud_give_up") {
      core.givenUp.push([args.sessionId, args.operation]);
      return core.giveUp();
    }
    if (command === "switch_model") return core.switchTo(args);
    if (command !== "send_prompt") throw new Error(`unscripted command ${command}`);
    core.sent.push([args.text, args.images]);
    core.keys.push(args.operation);
    return core.answer();
  },
});
const { actions, useStore } = await server.ssrLoadModule("/src/lib/store.ts");
const { Chat } = await server.ssrLoadModule("/src/components/Chat.tsx");

const first = useStore.getState();
const open = async (path, more) => {
  Object.assign(core, { sent: [], keys: [], answered: [], givenUp: [], giveUp: async () => [], answer: async () => null, path, history: [], usage: [], ...more });
  useStore.setState(first, true);
  await actions.init();
  await actions.loadHistory("chat");
  await events({ type: "sessionState", state: "idle", error: null });
};
const view = () => useStore.getState().views.chat;
const markup = () => renderToStaticMarkup(createElement(Chat, { sessionId: "chat", workspaceId: "ws" }));
const screen = () => markup().replace(/<[^>]+>/g, " ").replaceAll("&#x27;", "'");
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
  assert.deepEqual(core.keys, [undefined], "a key is the cloud's business");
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
  assert.match(screen(), /Starting the cloud computer… This usually takes about a minute\./);
  await events(cloud(3, { type: "sessionState", state: "running", error: null }));
  assert.match(screen(), /Waiting for the model…/);
  await events(cloud(4, { type: "sessionUpdate", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } } }));
  assert.match(screen(), /Working…/);
  // A follow-up in a workspace that runs.
  await events(cloud(5, { type: "turnEnd", stopReason: "end_turn", ts: Date.now() }), cloud(6, { type: "sessionState", state: "idle", error: null }));
  await events(cloud(7, { type: "userMessage", text: "And docs", images: [], ts: Date.now() }), cloud(8, { type: "sessionState", state: "connecting", error: null }));
  assert.match(screen(), /Sending…/);
  assert.doesNotMatch(screen(), /Starting the cloud computer/);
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
  assert.doesNotMatch(screen(), /Starting the cloud computer|Sending…/, "a workspace that wakes up for something else");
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

// ---- The desktop's Cloud chat: the same states and the same words as on the web ----

// The store remembers how far it read a chat's events, and every test here opens the same chat: each counts from further on.
let base = 1000;
const cloud = (seq, event) => ({ type: "cloudEvent", seq: base + seq, event: { sessionId: "chat", ...event } });
const at = (status, more) => ({ type: "sessionState", state: { queued: "connecting", provisioning: "connecting", ready: "connecting", idle: "idle" }[status] ?? "running", error: null, phase: { status, ...more } });
const theirs = (seq, text) => cloud(seq, { type: "userMessage", text, images: [], ts: Date.now() });
const openCloud = async () => {
  base += 100;
  await open("phantom://task");
};
/** The chat of a task that has had a message. */
const openTask = async () => {
  await openCloud();
  await events({ type: "sessionCapabilities", capabilities: { steering: false, images: true, resume: false, load: false } });
  await events(theirs(1, "Set it up"), cloud(2, { type: "turnEnd", stopReason: "end_turn", ts: 1 }), cloud(3, at("idle")));
};
/** How the core's `send_prompt` ends without a clear answer. */
const unclear = (missing) => async () => Promise.reject({ outcome: "unclear", message: "Phantom mutation acknowledgement is uncertain", operation: core.keys.at(-1), missing });
const refused = async () => Promise.reject({ outcome: "refused", message: "Suneiro Cloud is full right now. Try again later." });
const lookup = (state, seen = 0) => ({ type: "messageLookup", operation: core.keys.at(-1), state, seen: base + seen });
const users = () => view().transcript.items.filter((it) => it.kind === "user").map((it) => it.text);
const count = (text) => screen().split(text).length - 1;
const UNSURE = /Not confirmed\.\s+Suneiro Cloud can't say right now whether it has this message\. Trying again is safe: it is never sent twice\./;
const MISSING = /Not confirmed\.\s+Suneiro Cloud didn't confirm this message and doesn't have it yet\. Trying again is safe: it is never sent twice\./;

for (const [name, phase, text] of [
  ["queued", ["queued"], /Waiting to start…/],
  ["the sandbox", ["provisioning", { step: "sandbox" }], /Starting the sandbox…/],
  ["the repository", ["provisioning", { step: "repository" }], /Getting the repository…/],
  ["the agent", ["provisioning", { step: "agent" }], /Starting the agent…/],
  ["a step it doesn't know", ["provisioning", { step: "warp" }], /Starting the cloud computer… This usually takes about a minute\./],
  ["a cloud without steps", ["provisioning"], /Starting the cloud computer… This usually takes about a minute\./],
  ["a start that is late", ["provisioning", { late: true }], /The start is taking longer than usual\. Suneiro Cloud is checking it…/],
  ["a late start whose step is known", ["provisioning", { step: "agent", late: true }], /The start is taking longer than usual\. Suneiro Cloud is checking it…/],
  ["ready", ["ready"], /The agent is ready…/],
])
  test(`the desktop's Cloud chat says how the start is going: ${name}`, async () => {
    await openCloud();
    // From the event, and from the task itself after it.
    for (const event of [cloud(2, at(...phase)), at(...phase)]) {
      await events(theirs(1, "Fix the login"), event);
      assert.match(screen(), text);
      assert.doesNotMatch(markup(), /role="alert"/);
      assert.doesNotMatch(screen(), /warp|Reconnect cloud task/);
    }
  });

test("the desktop's Cloud chat: a message without a clear answer stays, and Try again sends it under the same key", async () => {
  await openTask();
  let answer;
  core.answer = () => new Promise((resolve, reject) => (answer = { resolve, reject }));
  const sending = actions.send("chat", "Fix the login", ["/Users/dev/a.png"]);
  assert.match(core.keys[0], /^[0-9a-f-]{36}$/);
  await events(lookup("checking"));
  assert.match(screen(), /Fix the login.*No clear answer\. Checking whether Suneiro Cloud has your message…/s);
  assert.doesNotMatch(screen(), /Try again/);
  answer.reject({ outcome: "unclear", message: "raw", operation: core.keys[0], missing: false });
  await sending;
  assert.match(screen(), UNSURE);
  assert.match(markup(), /<button[^>]*>(?:<svg.*?<\/svg>)?\s*Try again<\/button>/);
  assert.doesNotMatch(screen(), /raw|Not sent/);
  const s = useStore.getState();
  assert.deepEqual([s.drafts.chat ?? "", s.attachments.chat ?? []], ["", []], "it is at the message, nowhere else");
  assert.doesNotMatch(s.toast?.text ?? "", /raw|uncertain|confirm/);
  // The core's events come in batches, so one can be later than the answer.
  await events(lookup("checking"));
  assert.match(screen(), UNSURE);
  // Time and the cloud's other events send nothing.
  await events(lookup("missing", 3), at("idle"));
  assert.match(screen(), MISSING);
  assert.equal(core.sent.length, 1);
  core.answer = unclear(true);
  await actions.sendAgain("chat");
  assert.match(screen(), MISSING);
  core.answer = async () => null;
  await actions.sendAgain("chat");
  assert.deepEqual(core.sent, Array(3).fill(["Fix the login", ["/Users/dev/a.png"]]));
  assert.equal(new Set(core.keys).size, 1);
  await events(theirs(4, "Fix the login"), cloud(5, at("running")));
  assert.deepEqual([view().outgoing, users(), count("Fix the login")], [null, ["Set it up", "Fix the login"], 0], "the transcript has it now");
  await actions.sendAgain("chat");
  assert.equal(core.sent.length, 3, "there is nothing left to send");
});

test("the desktop's Cloud chat: only the cloud's own no puts an unclear message back in the text box", async () => {
  await openTask();
  core.answer = unclear(false);
  await actions.send("chat", "Fix the login", []);
  // Its own trouble isn't an answer.
  await events({ type: "cloudConnection", connected: false, error: "offline" });
  await actions.sendAgain("chat");
  assert.deepEqual([view().outgoing.state, core.sent.length], ["unsure", 1]);
  await events({ type: "cloudConnection", connected: true, error: null });
  core.answer = refused;
  await actions.sendAgain("chat");
  assert.deepEqual([useStore.getState().drafts.chat, view().outgoing, new Set(core.keys).size], ["Fix the login", null, 1]);
  assert.equal(useStore.getState().toast.text, "Suneiro Cloud is full right now. Try again later.");
});

test("the desktop's Cloud chat: a message the cloud turns out to have is not sent again, and what waited goes on", async () => {
  await openTask();
  core.answer = unclear(true);
  await actions.send("chat", "Fix the login", []);
  await actions.send("chat", "And docs", []);
  assert.deepEqual([core.sent.length, view().queued.map((q) => q.text)], [1, ["And docs"]], "nothing goes past it");
  // A message from another device isn't this one.
  await events(theirs(4, "From the phone"), cloud(5, { type: "turnEnd", stopReason: "end_turn", ts: 2 }), cloud(6, at("idle")), lookup("missing", 6));
  assert.match(screen(), MISSING);
  assert.deepEqual([core.sent.length, count("Fix the login")], [1, 1]);
  core.answer = async () => null;
  await events(theirs(7, "Fix the login"), cloud(8, { type: "turnEnd", stopReason: "end_turn", ts: 3 }), cloud(9, at("idle")), lookup("found", 6));
  assert.equal(count("Fix the login"), 0, "only the transcript has it");
  assert.equal(users().filter((text) => text === "Fix the login").length, 1);
  assert.deepEqual(core.sent, [["Fix the login", []], ["And docs", []]]);
  assert.notEqual(core.keys[0], core.keys[1]);
});

test("the desktop's Cloud chat: a queued message without a clear answer is shown like any other, and the next one waits", async () => {
  await openTask();
  await events(cloud(4, at("running")));
  actions.queue("chat", "One", []);
  actions.queue("chat", "Two", []);
  core.answer = unclear(false);
  await events(cloud(5, { type: "turnEnd", stopReason: "end_turn", ts: 2 }), cloud(6, at("idle")));
  assert.match(screen(), UNSURE);
  assert.deepEqual([core.sent, view().queued.map((q) => q.text)], [[["One", []]], ["Two"]]);
  actions.flushQueue("chat");
  assert.equal(core.sent.length, 1);
  core.answer = async () => null;
  await actions.sendAgain("chat");
  assert.equal(core.keys[0], core.keys[1]);
  await events(theirs(7, "One"), cloud(8, at("running")), cloud(9, { type: "turnEnd", stopReason: "end_turn", ts: 3 }), cloud(10, at("idle")));
  assert.deepEqual(core.sent.slice(1), [["One", []], ["Two", []]]);
});

test("the desktop's Cloud chat: after a restart an unclear message is there again with Try again, and nothing was sent", async () => {
  await openTask();
  const operation = "0b6f5c1e-6d0f-4f5a-9b57-0a4f3f0f3c11";
  const shown = { type: "messageLookup", operation, state: "unsure", seen: base + 3, text: "Fix the login", images: ["/Users/dev/a.png"] };
  await events(shown);
  assert.match(screen(), UNSURE);
  assert.deepEqual([core.sent, count("Fix the login")], [[], 1]);
  core.answer = async () => null;
  await actions.sendAgain("chat");
  assert.deepEqual([core.sent, core.keys], [[["Fix the login", ["/Users/dev/a.png"]]], [operation]]);
  // Said again by the core, it doesn't undo what came of it.
  await events(shown);
  assert.equal(view().outgoing.state, "accepted");
});

// ---- A message whose image was changed or deleted after it was sent: it can't go out again as it was ----

const IMAGE_LOST = /Not confirmed\.\s+Suneiro Cloud doesn't have this message, and it can't be sent again: an image in it was changed or deleted\. Choose Edit to get the text back, then attach the image again\./;
const button = (name) => new RegExp(`<button[^>]*>(?:<svg.*?</svg>)?\\s*${name}</button>`);
const imageLost = async () => Promise.reject({ outcome: "unclear", message: "raw", operation: core.keys.at(-1), missing: true, imageLost: true });
/** A new task whose first message got lost, and whose image is another one by now. */
const openStuck = async () => {
  await openCloud();
  await events({ type: "sessionCapabilities", capabilities: { steering: false, images: true, resume: false, load: false } });
  core.answer = unclear(true);
  await actions.send("chat", "Look at this", ["/data/a.png", "/data/b.png"]);
  assert.doesNotMatch(markup(), button("Edit"), "it can still be sent");
  core.answer = imageLost;
  await actions.sendAgain("chat");
  core.answer = async () => null;
};

test("the desktop's Cloud chat: a message whose image is gone can be edited, and the chat takes new messages", async () => {
  await openStuck();
  assert.match(screen(), IMAGE_LOST);
  assert.match(markup(), button("Edit"));
  // The core looks for it every second and says so.
  await events(lookup("missing", 0));
  assert.match(screen(), IMAGE_LOST);
  await actions.send("chat", "And docs", []);
  assert.deepEqual([core.sent.length, view().queued.map((q) => q.text)], [2, ["And docs"]], "nothing goes past it");
  actions.setDraft("chat", "typed meanwhile");
  // Only what is as it was comes back.
  core.giveUp = async () => ["/data/b.png"];
  await actions.giveUp("chat");
  assert.deepEqual(core.givenUp, [["chat", core.keys[0]]]);
  const s = useStore.getState();
  assert.deepEqual([view().outgoing, s.drafts.chat, s.attachments.chat], [null, "Look at this\n\ntyped meanwhile", ["/data/b.png"]]);
  assert.doesNotMatch(screen(), /Not confirmed|Try again|didn't confirm/);
  assert.equal(core.sent.length, 2, "nothing was sent for that");
  await events(at("idle"));
  assert.deepEqual([core.sent.length, view().queued.length], [2, 1], "what waited behind it waits for the user");
  await actions.send("chat", "Look at this", ["/data/c.png"]);
  assert.deepEqual(core.sent[2], ["Look at this", ["/data/c.png"]]);
  assert.notEqual(core.keys[2], core.keys[0], "a new message");
});

test("the desktop's Cloud chat: without a connection nothing is given up, and the chat says what is needed", async () => {
  await openStuck();
  const why = "Suneiro Cloud can't be reached, so nobody can say whether it has this message. Check your internet connection, then try again.";
  let answer;
  core.giveUp = () => new Promise((_, reject) => (answer = reject));
  const asking = actions.giveUp("chat");
  assert.match(screen(), /Checking whether Suneiro Cloud has your message…/);
  await actions.giveUp("chat");
  assert.equal(core.givenUp.length, 1, "asked once");
  answer(why);
  await asking;
  assert.ok(screen().includes(why), screen());
  assert.match(markup(), button("Edit"));
  assert.match(markup(), button("Try again"));
  assert.deepEqual([view().outgoing.state, useStore.getState().drafts.chat ?? ""], ["unsure", ""], "the text is in one place");
  // The same without a try: this chat knows already that it is offline.
  await events({ type: "cloudConnection", connected: false, error: "offline" });
  await actions.sendAgain("chat");
  assert.ok(screen().includes(why), screen());
  await events({ type: "cloudConnection", connected: true, error: null });
});

test("the desktop's Cloud chat: a message that turns out to have arrived is not put back", async () => {
  await openStuck();
  core.giveUp = async () => null;
  await actions.giveUp("chat");
  assert.deepEqual([view().outgoing.state, useStore.getState().drafts.chat ?? ""], ["accepted", ""]);
  await events(theirs(1, "Look at this"), cloud(2, at("running")));
  assert.deepEqual([view().outgoing, users()], [null, ["Look at this"]]);
  // The events were faster than the answer.
  await openStuck();
  let answer;
  core.giveUp = () => new Promise((resolve) => (answer = resolve));
  const asking = actions.giveUp("chat");
  await events(lookup("found", 0), theirs(1, "Look at this"), cloud(2, at("running")));
  answer(null);
  await asking;
  assert.deepEqual([view().outgoing, users(), useStore.getState().drafts.chat ?? ""], [null, ["Look at this"], ""]);
});

test("the desktop's Cloud chat: what a chat used is the core's own count, also after a message was given up and its history is read again", async () => {
  const row = (sessionId, cost) => ({ sessionId, workspaceId: "ws", repoId: "repo", agent: "claude", model: "m", ts: 1, inputTokens: 100, cachedTokens: 0, outputTokens: 10, costUsd: null, cost, estimated: cost !== null });
  await openStuck();
  await actions.giveUp("chat");
  assert.deepEqual(useStore.getState().usage, [], "a given-up message used nothing");
  await actions.send("chat", "Look at this", ["/data/c.png"]);
  const turn = [theirs(1, "Look at this"), cloud(2, { type: "usage", usage: row("chat", 0.5) }), cloud(3, { type: "turnEnd", stopReason: "end_turn", ts: 2 })];
  await events(...turn);
  assert.deepEqual([view().outgoing, useStore.getState().usage.map((u) => u.cost)], [null, [0.5]]);
  // The app starts again. The core estimates the price when it is asked, so its rows know more than the history does.
  const usage = [row("elsewhere", 2), row("chat", 0.5)];
  const history = turn.map(({ seq, event }) => ({ ...event, cloudSeq: seq, ...(event.usage ? { usage: row("chat", null) } : {}) }));
  await open("phantom://task", { usage, history });
  assert.deepEqual([users(), useStore.getState().usage], [["Look at this"], usage]);
});

/** The amount beside Send, as it is drawn: its whole element. */
const amount = () => /<span class="[^"]*" title="This chat:[^"]*">[^<]*<\/span>/.exec(markup())?.[0] ?? null;
const drawn = (words, used) => `<span class="mr-1 shrink-0 text-[11px] text-muted" title="This chat: 12.0k tokens\n${used ? `${used}\n` : ""}At API prices; subscription plans aren&#x27;t billed per token.">${words}</span>`;

test("the Mac app shows amounts as before, in a local and in a Cloud chat", async () => {
  const row = (cost, more) => ({ sessionId: "chat", workspaceId: "ws", repoId: "repo", agent: "claude", model: "m", ts: 1, inputTokens: 12_000, cachedTokens: 0, outputTokens: 0, costUsd: cost, cost, estimated: false, ...more });
  for (const path of ["/Users/dev/oslo", "phantom://task"]) {
    await open(path);
    assert.equal(amount(), null, "nothing used, nothing shown");
    for (const [usage, words, used] of [
      [row(0.42), "$0.42", "$0.42 as reported by the agent"],
      [row(0.0004), "$0.000", "$0.000 as reported by the agent"],
      [row(0), "$0.00", "$0.00 as reported by the agent"],
      [row(0.42, { estimated: true }), "≈ $0.42", "≈ $0.42 (partly estimated from tokens)"],
      [row(null), "12.0k tok", "1 turn(s) on models without a catalog price"],
    ]) {
      await open(path, { usage: [usage] });
      // The Mac's core doesn't say who pays. Not even if it did.
      if (path.startsWith("phantom:")) await events({ type: "cloudConnection", connected: true, error: null, taskId: "task", planPays: true });
      assert.equal(amount(), drawn(words, used), `${path}: ${words}`);
      assert.doesNotMatch(markup(), /extra charge|under \$/);
    }
  }
});

test("a task that was stopped once says so once, with its time", async () => {
  await openCloud();
  const stopped = (seq, ts) => cloud(seq, { type: "turnEnd", stopReason: "cancelled", ts });
  await events(cloud(1, { type: "userMessage", text: "Fix the login", images: [], ts: 1000 }), stopped(2, 70_000));
  await events(cloud(3, { type: "sessionState", state: "idle", error: null }), stopped(4, 70_500));
  const ends = () => view().transcript.items.filter((it) => it.kind === "turnEnd").map((it) => [it.ts, it.startedAt]);
  assert.deepEqual(ends(), [[70_000, 1000]]);
  // The next message has an end of its own.
  await events(cloud(5, { type: "userMessage", text: "Again", images: [], ts: 80_000 }), stopped(6, 90_000));
  assert.deepEqual(ends(), [[70_000, 1000], [90_000, 80_000]]);
});

test("a local chat has no message without a clear answer", async () => {
  await open("/Users/dev/oslo");
  await events({ type: "messageLookup", operation: "0b6f5c1e-6d0f-4f5a-9b57-0a4f3f0f3c11", state: "unsure", seen: 0, text: "Fix the login", images: [] });
  assert.equal(view().outgoing, null);
  assert.doesNotMatch(screen(), /Fix the login|Not confirmed|Try again/);
});

test("the model chosen during a turn is shown without the effort of the one before, whatever that one still says", async () => {
  await open("/Users/dev/oslo");
  const option = (id, category, currentValue, ...values) => ({ id, category, type: "select", currentValue, options: values.map((value) => ({ value, name: value })) });
  const config = [option("model", "model", "opus", "opus", "haiku"), option("effort", "thought_level", "high", "low", "high"), option("fast", "model_config", "off", "on", "off")];
  await events({ type: "userMessage", text: "Fix it", ts: 1 }, { type: "sessionState", state: "running", error: null }, { type: "sessionConfig", configOptions: config });
  core.switchTo = async () => {};
  await actions.switchModel("ws", "chat", { agent: "claude", model: "haiku" });
  const session = () => useStore.getState().sessions.ws[0];
  assert.deepEqual([session().model, session().effort], ["haiku", null]);
  assert.deepEqual(view().config.map((c) => c.id), ["model"], "controls of the model that answers now aren't the chosen one's");
  assert.doesNotMatch(screen(), /high/);
  await actions.switchModel("ws", "chat", { agent: "claude", model: "opus", effort: "low" });
  assert.equal(session().effort, "low", "one that the user picked is shown");
});

test("a local chat goes on with another agent's model: shown at once, and put back if it can't", async () => {
  await open("/Users/dev/oslo");
  const config = [{ id: "model", category: "model", type: "select", currentValue: "opus", options: [{ value: "opus", name: "Opus" }] }];
  await events({ type: "userMessage", text: "Fix it", ts: 1 }, { type: "turnEnd", stopReason: "end_turn", ts: 2 }, { type: "sessionConfig", configOptions: config });
  const session = () => useStore.getState().sessions.ws[0];
  const asked = [];
  let answer;
  core.switchTo = (args) => (asked.push(args), new Promise((resolve, reject) => (answer = { resolve, reject })));
  const switching = actions.switchModel("ws", "chat", { agent: "codex", model: "gpt-6" });
  assert.deepEqual([session().agentId, session().model, view().config], ["codex", "gpt-6", []]);
  assert.deepEqual(asked, [{ sessionId: "chat", agentId: "codex", model: "gpt-6", effort: null }]);
  await events({ type: "modelSwitched", from: { agent: "claude", model: "opus", name: "Opus" }, to: { agent: "codex", model: "gpt-6", name: "6" }, ts: 3 });
  answer.resolve();
  await switching;
  assert.deepEqual(view().transcript.items.map((it) => it.kind), ["user", "turnEnd", "model"]);
  assert.match(screen(), /gpt-6/);
  const stops = /Programs the agent left running, such as a dev server, stop with the switch\. Your files stay\./;
  assert.match(screen(), stops);
  await events({ type: "userMessage", text: "Go on", ts: 4 });
  assert.doesNotMatch(screen(), stops, "until the next message");
  // Inside one agent its programs go on.
  await events({ type: "turnEnd", stopReason: "end_turn", ts: 5 }, { type: "modelSwitched", from: { agent: "codex", model: "gpt-6", name: "6" }, to: { agent: "codex", model: "gpt-6-mini", name: "6 mini" }, ts: 6 });
  assert.doesNotMatch(screen(), stops);
  assert.equal(useStore.getState().sessions.ws.length, 1, "no other chat");
  const back = actions.switchModel("ws", "chat", { agent: "claude", model: "gone" });
  answer.reject("no such model");
  await back;
  assert.deepEqual([session().agentId, session().model], ["codex", "gpt-6"]);
  assert.match(useStore.getState().toast.text, /no such model/);
});
