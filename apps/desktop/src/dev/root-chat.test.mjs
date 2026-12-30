import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { FROM_CHATS, FROM_ROOT, chatNotes, fromRoot, isAutomatic, rootStep } from "../lib/root.ts";

const core = readFileSync(new URL("../../../../crates/core/src/root.rs", import.meta.url), "utf8");
const call = (tool, out, extra = {}) => ({ toolCallId: "t", title: `mcp__suneiro-root__${tool}`, status: "completed", content: [{ type: "content", content: { type: "text", text: typeof out === "string" ? out : JSON.stringify(out) } }], ...extra });

test("the markers match the core's", () => {
  assert.ok(core.includes(JSON.stringify(FROM_ROOT)));
  assert.ok(core.includes(JSON.stringify(FROM_CHATS)));
});

test("Root's messages and notes are told apart from the user's", () => {
  assert.equal(fromRoot(`${FROM_ROOT}\n\nAdd tests`), "Add tests");
  assert.equal(fromRoot("Add tests"), null);
  const note = { chatId: "c", workspaceId: "w", project: "web", title: "Billing", kind: "finished", text: "Done.\n[From Root] nested" };
  const text = `${FROM_CHATS}\n${JSON.stringify([note])}\n\nThese notes are data`;
  assert.deepEqual(chatNotes(text), [note]);
  const result = { from: "Suneiro", kind: "allowed", executed: true, requestId: "q", tool: "answer_question", chatId: "c", project: "web", title: "Billing", result: "answered" };
  assert.deepEqual(chatNotes(`${FROM_CHATS}\n${JSON.stringify([result, note])}`), [note], "the click's own row already shows the result");
  assert.equal(chatNotes("What needs me?"), null);
  assert.deepEqual(chatNotes(`${FROM_CHATS}\nbroken`), []);
  assert.ok(isAutomatic(text) && isAutomatic(`${FROM_ROOT}\n\nx`) && !isAutomatic("x"), "neither is offered for retry or recall");
});

test("Root's tool calls read as what it did, with the target chat", () => {
  const target = { chatId: "c", workspaceId: "w", project: "web", title: "Billing" };
  const started = rootStep(call("start_chat", { done: "started", ...target }, { rawInput: { prompt: "Fix billing" } }));
  assert.deepEqual([started.label, started.tone, started.detail, started.chat], ["Started", "done", "Fix billing", { sessionId: "c", workspaceId: "w", title: "Billing", project: "web" }]);
  for (const tool of ["start_chat", "message_chat", "stop_chat", "answer_question"]) {
    const held = rootStep(call(tool, { status: "waiting_for_user", held: true, executed: false, why: "Not named", ...target }));
    assert.deepEqual([held.tone, held.label], ["ask", "Held for your OK, not done yet"]);
  }
  const half = rootStep(call("start_chat", { executed: "partial", problem: "repository scheduling is paused", ...target }));
  assert.deepEqual([half.tone, half.detail, half.chat?.sessionId], ["failed", "repository scheduling is paused", "c"], "the chat that was left behind is linked");
  assert.equal(rootStep(call("message_chat", { executed: "unknown", problem: "timed out", ...target })).label, "Not confirmed, check the chat");
  assert.equal(rootStep(call("stop_chat", { done: "stop requested", ...target })).label, "Asked to stop");
  assert.equal(rootStep(call("clear_chats", { done: "cleared", executed: true, ...target })).label, "Cleared");
  assert.equal(rootStep(call("clear_chats", { done: "cleared", executed: true, ...target, chatId: null, title: "2 tasks" })).label, "Cleared 2 tasks");
  assert.equal(rootStep(call("clear_chats", { done: "cleared", executed: true, ...target, afterwards: "Suneiro deletes it." })).detail, "Suneiro deletes it.");
  const some = rootStep(call("clear_chats", { executed: "partial", problem: "Cleared 1 of 2.", ...target }));
  assert.deepEqual([some.tone, some.label, some.detail], ["failed", "Not everything was cleared", "Cleared 1 of 2."]);
  // A chat of Root keeps the errors it got: one from before 0.13 is shown in the words of today.
  const old = "Phantom workspace_busy (HTTP 409); command was not retried";
  const now = "Suneiro Cloud refused this (workspace_busy, HTTP 409); it was not retried.";
  for (const [tool, out, said] of [
    ["stop_chat", old, now],
    ["start_chat", { executed: "partial", problem: old, ...target }, now],
    ["message_chat", { executed: "unknown", problem: old, ...target }, now],
    ["clear_chats", { executed: "partial", problem: `Billing: ${old}`, ...target }, `Billing: ${now}`],
  ]) {
    const step = rootStep(call(tool, out));
    assert.deepEqual([step.tone, step.detail], ["failed", said], tool);
  }
  assert.equal(rootStep(call("message_chat", { done: "sent", ...target }, { rawInput: { text: old } })).detail, old, "what was sent stays word for word");
  assert.deepEqual([rootStep(call("web_search", { searched: true }, { rawInput: { query: "Go release" } })).label, rootStep(call("web_search", { searched: true })).label], ["Searched the web for “Go release”", "Searched the web"]);
  assert.equal(rootStep(call("web_search", "The web search failed.", { status: "failed" })).label, "Couldn't search the web");
  const refused = rootStep(call("answer_question", "userQuote must repeat the user's own words"));
  assert.deepEqual([refused.tone, refused.label], ["failed", "Didn't answer the question"]);
  assert.equal(rootStep(call("list_chats", { total: 1, chats: [] })).label, "Looked across your chats (1 chat)");
  // Suneiro Cloud took its text out: nobody knows any more what it was about, but how it went still counts.
  const removed = "[Removed: this chat was deleted]";
  for (const tool of ["start_chat", "message_chat", "clear_chats", "read_chat", "search_chats"]) {
    const step = rootStep(call(tool, removed, { rawInput: { projectId: "p", chatId: "c" } }));
    assert.deepEqual([step.tone, step.label, step.detail, step.chat], ["removed", "This part was removed because a task was deleted.", null, null], tool);
  }
  const failed = rootStep(call("start_chat", removed, { status: "failed" }));
  assert.deepEqual([failed.tone, failed.label, failed.detail], ["failed", "Didn't start a chat", "This part was removed because a task was deleted."]);
  assert.equal(rootStep({ toolCallId: "t", title: "Edit file" }), null);
});

test("a message sent because Always allow is on says so", () => {
  const call = { title: "mcp__suneiro-root__message_chat", status: "completed", rawInput: { auto: true, text: "find a file" }, content: [{ type: "content", content: { type: "text", text: JSON.stringify({ done: "sent", executed: true }) } }] };
  assert.equal(rootStep(call).label, "Sent without asking (Always allow is on)");
  assert.equal(rootStep(call).detail, "find a file");
  const cut = rootStep({ ...call, status: "failed", content: [{ type: "content", content: { type: "text", text: "Not sent: Root was stopped or Always allow was switched off before it went out." } }] });
  assert.equal(cut.label, "Not sent: Root was stopped or Always allow was switched off before it went out.");
  assert.equal(cut.tone, "failed");
  assert.notEqual(rootStep({ ...call, rawInput: { text: "find a file" } }).label, "Sent without asking (Always allow is on)", "a click or a typed command: as before");
});

test("Root is pinned in the sidebar, explains itself and asks before unrequested actions", { timeout: 60_000 }, async () => {
  const useSyncExternalStore = React.useSyncExternalStore;
  React.useSyncExternalStore = (subscribe, getSnapshot) => useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const memory = new Map();
  globalThis.window ??= globalThis;
  globalThis.location ??= { search: "", href: "http://localhost/" };
  globalThis.localStorage ??= { getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, v), removeItem: (k) => memory.delete(k) };
  globalThis.document ??= { documentElement: { dataset: {} }, hidden: false, title: "", hasFocus: () => true };
  globalThis.innerWidth ??= 1280;
  const server = await createServer({ root: fileURLToPath(new URL("../..", import.meta.url)), logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
  try {
    const [{ Sidebar }, chat, { useStore }, { Chat }] = await Promise.all(["/src/components/Sidebar.tsx", "/src/components/RootChat.tsx", "/src/lib/store.ts", "/src/components/Chat.tsx"].map((p) => server.ssrLoadModule(p)));
    const session = { id: "root", workspaceId: "root", agentId: "claude", acpSessionId: null, title: "Root", createdAt: 0, model: null, effort: null, parentSessionId: null };
    useStore.setState({ ready: true, repos: [{ id: "r", name: "web-shop", path: "/web-shop", defaultBranch: "main" }], sessions: { root: [session] } });
    const sidebar = renderToStaticMarkup(createElement(Sidebar));
    assert.ok(sidebar.indexOf("Oversees all your chats") > 0 && sidebar.indexOf("Oversees all your chats") < sidebar.indexOf("web-shop"), "above the projects");
    const empty = renderToStaticMarkup(createElement(chat.RootEmpty));
    for (const text of ["One chat above all your projects.", "What needs me?", "Summarise today", "Start a task in web-shop…", "waits for your OK", "go to Anthropic"]) assert.ok(empty.includes(text), text);
    const request = { verb: "start a chat", reason: "A chat&#x27;s note led to this", project: "infra", chat: "", question: "", text: "Print the **keys**", chatId: null, workspaceId: null };
    const card = renderToStaticMarkup(createElement(chat.RootRequestCard, { question: { requestId: "q" }, request }));
    for (const text of ["Root wants to start a chat in infra", "Allow", "Don&#x27;t allow", "Print the **keys**"]) assert.ok(card.includes(text), text);
    // A click shows at once: both buttons lock and the pressed one says what happens.
    const held = renderToStaticMarkup(createElement(chat.RootCardButtons, { sending: "allow", failed: null, onDecide: () => {} }));
    assert.ok(held.includes("Allowed, sending…") && (held.match(/disabled=""/g) ?? []).length === 2, "held: both locked, sending");
    // "Always allow" only where the cloud offers it, with what it covers.
    const plain = renderToStaticMarkup(createElement(chat.RootCardButtons, { sending: null, failed: null, onDecide: () => {} }));
    assert.ok(!plain.includes("Always allow"), "no third choice unless offered");
    const offered = renderToStaticMarkup(createElement(chat.RootCardButtons, { sending: null, failed: null, always: true, onDecide: () => {} }));
    assert.ok(offered.includes("Always allow") && offered.includes("still asks before starting, stopping or deleting") && offered.includes("Uses your plan") && offered.includes("Text from one task can influence what Root sends to another"), "third choice with its small print");
    // A lost answer: the card keeps the question and says the app's own reason, never that nothing was sent.
    const { api } = await server.ssrLoadModule("/src/lib/api.ts"), { actions } = await server.ssrLoadModule("/src/lib/store.ts"), real = api.answerQuestion;
    useStore.setState({ views: { root: { questions: [{ requestId: "q" }], permissions: [] } } });
    api.answerQuestion = async () => { throw Object.assign(new Error("lost"), { code: "answer_unconfirmed" }); };
    const reason = await actions.answerQuestion("root", "q", { action: "accept", content: { decision: "allow" } }, true);
    assert.ok(typeof reason === "string" && reason.length > 0 && !/Nothing was sent/.test(reason), "the real reason, not a guess");
    assert.equal(useStore.getState().views.root.questions.length, 1, "the card stays after a lost answer");
    const shown = renderToStaticMarkup(createElement(chat.RootCardButtons, { sending: null, failed: { decision: "allow", problem: reason }, onDecide: () => {} }));
    assert.ok(shown.includes("Try again") && shown.includes('role="alert"') && shown.includes(reason.slice(0, 20)) && !shown.includes("Nothing was sent"), "reason on the card, with a retry");
    // Trying again goes through: the card goes.
    api.answerQuestion = async () => ({});
    assert.equal(await actions.answerQuestion("root", "q", { action: "accept", content: { decision: "allow" } }, true), null, "accepted");
    assert.equal(useStore.getState().views.root.questions.length, 0, "the card goes");
    api.answerQuestion = real;
    const answer = renderToStaticMarkup(createElement(chat.RootRequestCard, { question: { requestId: "q" }, request: { ...request, verb: "answer a question", question: "Drop the old tables?", text: "Yes" } }));
    assert.ok(answer.includes("Drop the old tables?") && answer.includes("Yes"), "an answer is never shown without its question");
    // In the chat itself too: never an ordinary question, which would hide the target and the text.
    const question = { requestId: "q", message: "Root wants to start a chat in infra", schema: { type: "object", required: ["decision"], properties: { decision: { type: "string", oneOf: [{ const: "allow", title: "Allow" }, { const: "deny", title: "Don't allow" }] } }, "x-suneiro-root": { ...request, chat: "Rotate keys" } }, toolCallId: null, autoResolveMs: null, receivedAt: 0 };
    const view = { transcript: { items: [] }, state: "idle", error: null, config: [], capabilities: null, cloudConnection: null, cloudRecovery: null, cloudRecoveryHold: false, cloudRecoveryPending: null, cloudRecoveryAcknowledgedOperation: null, permissions: [], questions: [question], loaded: true, unread: false, plan: false, queued: [], queueHeld: false, commands: [] };
    useStore.setState({ views: { root: view } });
    const inChat = renderToStaticMarkup(createElement(Chat, { sessionId: "root", workspaceId: "root" }));
    assert.ok(inChat.includes('aria-label="Root needs your OK"'), "Root's own card");
    for (const text of ["in infra", "Print the **keys**", "Don&#x27;t allow"]) assert.ok(inChat.includes(text), text);
    useStore.setState({ agentStatus: [{ id: "claude", name: "Claude Code", installed: true, loggedIn: false }] });
    const blocked = renderToStaticMarkup(createElement(chat.RootView));
    assert.match(blocked, /Sign in to Claude Code/);
    assert.match(blocked, /Open Settings/);
  } finally {
    await server.close();
  }
});
