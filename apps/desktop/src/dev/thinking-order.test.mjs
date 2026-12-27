import assert from "node:assert/strict";
import test from "node:test";
import { applyEvents, emptyTranscript } from "../lib/transcript.ts";

const update = (u) => ({ type: "sessionUpdate", sessionId: "s", update: u });
const say = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const think = (text) => update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
const tool = (id) => update({ sessionUpdate: "tool_call", toolCallId: id, title: id });
const done = (id) => update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" });
const plan = (content) => update({ sessionUpdate: "plan", entries: [{ content, priority: "medium", status: "pending" }] });
const user = { type: "userMessage", sessionId: "s", text: "Go", ts: 1, images: [] };
const end = { type: "turnEnd", sessionId: "s", stopReason: "end_turn", ts: 2 };
const question = { type: "question", sessionId: "s", requestId: "q", message: "?", schema: null, toolCallId: null, autoResolveMs: null };

const words = (it) => (it.kind === "tool" ? `${it.call.title}:${it.call.status ?? ""}` : it.kind === "plan" ? `plan:${it.entries[0].content}` : it.kind === "thought" ? `(${it.text})` : (it.text ?? it.kind));
const read = (events, agent = "codex") => {
  const whole = applyEvents(emptyTranscript(), events, agent);
  // Live, event by event, it is the same chat with the same keys as loaded again.
  assert.deepEqual(events.reduce((t, e) => applyEvents(t, [e], agent), emptyTranscript()), whole);
  return whole.items.map(words);
};

test("Codex: a thought that comes after the text of its reply stands above it", () => {
  // The order of a real task (27 Dec 2026).
  const events = [user, say("MAR"), say("KER"), think(""), tool("a"), think("Next"), tool("b"), done("a"), say("I inst"), say("all"), think("Installing"), tool("c"), done("c"), done("b"), say("All done"), think("Preparing"), think(" a report"), end];
  assert.deepEqual(read(events), ["Go", "MARKER", "a:completed", "(Next)", "b:completed", "(Installing)", "I install", "c:completed", "(Preparing a report)", "All done", "turnEnd"]);
});

test("Codex: a message that goes on keeps its row, and thoughts keep their order", () => {
  const before = applyEvents(emptyTranscript(), [user, think("One"), say("Hel")], "codex");
  const after = applyEvents(before, [think("Two"), say("lo")], "codex");
  assert.deepEqual(after.items.map(words), ["Go", "(One)", "(Two)", "Hello"]);
  assert.equal(after.items[3].key, before.items[2].key);
  assert.equal(after.items[1], before.items[1]);
  assert.equal(new Set(after.items.map((it) => it.key)).size, 4);
});

test("Codex: a thought of the next reply stays below the message", () => {
  assert.deepEqual(read([user, say("Which?"), question, think("Now"), say("Fine")]), ["Go", "Which?", "(Now)", "Fine"]);
  // The plan is updated in its place above, and the two replies stay two messages.
  assert.deepEqual(read([user, plan("1"), say("A"), think("a"), plan("2"), say("B"), think("b"), end]), ["Go", "plan:2", "(a)", "A", "(b)", "B", "turnEnd"]);
  assert.deepEqual(read([user, plan("1"), say("A"), plan("2"), think("b"), say("B")]), ["Go", "plan:2", "A", "(b)", "B"]);
});

test("other agents send it in the right place: nothing is moved", () => {
  assert.deepEqual(read([user, think("a"), say("A"), think("b"), say("B")], "claude"), ["Go", "(a)", "A", "(b)", "B"]);
});
