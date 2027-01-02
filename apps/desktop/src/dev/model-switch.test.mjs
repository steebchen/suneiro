import assert from "node:assert/strict";
import test from "node:test";
import { applyEvents, emptyTranscript } from "../lib/transcript.ts";
import { modelSwitchText } from "../lib/models.tsx";

// A chat whose model is switched: one conversation, with a line where the other model begins.
const OPUS = { agent: "claude", model: "opus", name: "Opus 5.5" };
const SONNET = { agent: "claude", model: "sonnet", name: "Sonnet 5" };
const CODEX = { agent: "codex", model: "gpt-6", name: "6 Astra" };
const user = (text) => ({ type: "userMessage", sessionId: "s", text, ts: 1 });
const chunk = (kind, text) => ({ type: "sessionUpdate", sessionId: "s", update: { sessionUpdate: `agent_${kind}_chunk`, content: { type: "text", text } } });
const says = (text) => chunk("message", text);
const thinks = (text) => chunk("thought", text);
const end = { type: "turnEnd", sessionId: "s", stopReason: "end_turn", ts: 2 };
const to = (from, to) => ({ type: "modelSwitched", sessionId: "s", from, to, ts: 3 });
const shown = (t) => t.items.map((it) => (it.kind === "model" ? modelSwitchText(it) : it.kind === "turnEnd" ? "end" : `${it.kind}: ${it.text}`));
/** Event by event, as they come, and all at once, as they are read from the history. */
const both = (events, agent) => {
  const live = events.reduce((t, e) => applyEvents(t, [e], agent), emptyTranscript());
  const read = applyEvents(emptyTranscript(), events, agent);
  assert.deepEqual(shown(live), shown(read));
  return shown(read);
};

test("between two turns, and back: the line names the model, and everything before it stays", () => {
  const events = [user("one"), says("a"), end, to(OPUS, CODEX), user("two"), says("b"), end, to(CODEX, OPUS), user("three")];
  assert.deepEqual(both(events, "claude"), ["user: one", "assistant: a", "end", "Switched to GPT-6 Astra", "user: two", "assistant: b", "end", "Switched to Opus 5.5", "user: three"]);
});

test("while a turn runs: its text stays one, and the line says from when the other model answers", () => {
  const events = [user("one"), says("a"), to(OPUS, SONNET), says("b"), end, user("two")];
  assert.deepEqual(both(events, "claude"), ["user: one", "assistant: ab", "Switched to Sonnet 5, from the next message on", "end", "user: two"]);
});

test("several choices in a row are one line, and back to the first model is none", () => {
  assert.deepEqual(both([user("one"), end, to(OPUS, SONNET), to(SONNET, CODEX), user("two")], "codex"), ["user: one", "end", "Switched to GPT-6 Astra", "user: two"]);
  assert.deepEqual(both([user("one"), end, to(OPUS, SONNET), to(SONNET, OPUS), user("two")], "claude"), ["user: one", "end", "user: two"]);
});

test("Codex's late thoughts go above its text only where Codex spoke", () => {
  const turn = (text) => [user(text), says("text"), thinks("thought"), end];
  const order = both([...turn("one"), to(CODEX, OPUS), ...turn("two"), to(OPUS, CODEX), ...turn("three")], "codex").filter((line) => !/^(end|Switched)/.test(line));
  assert.deepEqual(order, ["user: one", "thought: thought", "assistant: text", "user: two", "assistant: text", "thought: thought", "user: three", "thought: thought", "assistant: text"]);
});

test("how full the context is, is the other agent's to say", () => {
  const used = { type: "sessionUpdate", sessionId: "s", update: { sessionUpdate: "usage_update", used: 5, size: 10 } };
  const before = applyEvents(emptyTranscript(), [user("one"), used, end], "claude");
  assert.ok(before.usage);
  assert.equal(applyEvents(before, [to(OPUS, CODEX)], "codex").usage, null);
  assert.ok(applyEvents(before, [to(OPUS, SONNET)], "claude").usage);
});
