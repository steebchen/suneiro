import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { EventLog, cloudState, normalizeEvent, projectEvent, snapshotEvents } from "../lib/phantomEvents.ts";
import { applyEvents, emptyTranscript } from "../lib/transcript.ts";

// Same mapping as crates/core/src/cloud/cache.rs `normalize` / `project` and cloud.rs `emit_snapshot`.
const fixture = JSON.parse(readFileSync(new URL("./fixtures/phantom-task-events.json", import.meta.url), "utf8"));
const events = fixture.pages.flatMap((p) => p.events);
const session = "chat";
const FINISHED = "This task is finished and can't be continued. To go on, start a new task.";
const TIME_UP = "This task reached its time limit and can't be continued. To go on, start a new task.";
const EXPIRED = "This task reached its time limit before the agent was done, so it was stopped. Your message was not sent again.";

function replay() {
  const log = new EventLog(fixture.taskId, session, () => ({ agent: "claude", model: "claude-sonnet", workspaceId: "ws", repoId: "github_123" }));
  const out = fixture.pages.flatMap((page) => log.append(page.events));
  return { log, out };
}

test("Root's model can't answer: only a reason beside the user's payer says that it was the Claude connection", () => {
  const gone = (payer, reason) => normalizeEvent("root", { schemaVersion: 1, id: "e", taskId: fixture.taskId, seq: 1, ts: "2026-12-01T10:00:00.000Z", type: "model_unavailable", payload: { model: { id: "m", name: "M", ...(payer ? { payer } : {}) }, ...(reason ? { reason, message: "words" } : {}) } }, 0, { root: true }).needsClaude;
  for (const payer of ["claude_plan", "anthropic_key"]) {
    for (const reason of ["claude_not_connected", "claude_refused", "claude_reconnect"]) assert.equal(gone(payer, reason), true, `${payer} ${reason}`);
    assert.equal(gone(payer), false, "no longer offered");
  }
  // An included model, a service that doesn't say it, and a payer this app doesn't know.
  assert.equal(gone(), undefined);
  assert.equal(gone("someone", "claude_refused"), undefined);
});

for (const [whose, root] of [["a task", false], ["Root", true]]) {
  const usage = (payload) => normalizeEvent(session, { schemaVersion: 1, id: "e", taskId: fixture.taskId, seq: 1, ts: "2026-12-01T10:00:00.000Z", type: "usage", payload }, 0, { root }).usage;

  test(`usage of ${whose}: cached tokens are those read and written, and the old name counts only without both`, () => {
    const cached = (payload) => usage({ inputTokens: 100, outputTokens: 5, ...payload }).cachedTokens;
    assert.equal(cached({ cachedReadTokens: 40, cachedWriteTokens: 7 }), 47);
    assert.equal(cached({ cachedReadTokens: 40 }), 40);
    assert.equal(cached({ cachedWriteTokens: 7 }), 7);
    assert.equal(cached({ cachedTokens: 30 }), 30);
    assert.equal(cached({ cachedReadTokens: 40, cachedTokens: 30 }), 40);
    assert.equal(cached({ cachedWriteTokens: 7, cachedTokens: 30 }), 7);
    assert.equal(cached({ cachedReadTokens: 0, cachedWriteTokens: 0, cachedTokens: 30 }), 0, "none is an answer, too");
    assert.equal(cached({ cachedReadTokens: "40", cachedWriteTokens: 7 }), 7);
    assert.equal(cached({}), 0);
  });

  test(`usage of ${whose}: thinking counts as output, and the input stays as it was reported`, () => {
    const tokens = (payload) => (({ inputTokens, outputTokens }) => [inputTokens, outputTokens])(usage(payload));
    // More was cached than sent anew: the input is without it already.
    assert.deepEqual(tokens({ inputTokens: 193, cachedReadTokens: 23936, cachedWriteTokens: 50, outputTokens: 5, thoughtTokens: 7 }), [193, 12]);
    assert.deepEqual(tokens({ inputTokens: 193, outputTokens: 5 }), [193, 5]);
    assert.deepEqual(tokens({ thoughtTokens: 7 }), [0, 7]);
    assert.deepEqual(tokens({ outputTokens: 5, thoughtTokens: -7 }), [0, 5]);
  });

  test(`usage of ${whose}: the reported cost is in US dollars, or there is none`, () => {
    const cost = (payload) => {
      const { costUsd, cost, estimated } = usage(payload);
      assert.deepEqual([cost, estimated], [costUsd, false], "shown as reported");
      return costUsd;
    };
    assert.equal(cost({ cost: { amount: 0.25, currency: "USD" } }), 0.25);
    assert.equal(cost({ cost: { amount: 0.25, currency: "usd" } }), 0.25);
    assert.equal(cost({ cost: { amount: 0, currency: "Usd" } }), 0);
    assert.equal(cost({ cost: { amount: 0.25, currency: "USD" }, costUsd: 0.1 }), 0.25);
    assert.equal(cost({ costUsd: 0.1 }), 0.1);
    for (const none of [{ cost: { amount: 0.25, currency: "EUR" } }, { cost: { amount: 0.25 } }, { cost: { amount: -1, currency: "USD" } }, { cost: { amount: "0.25", currency: "USD" } }, { cost: null }, { costUsd: -1 }, {}]) assert.equal(cost(none), null, JSON.stringify(none));
  });
}

test("every Phantom event type maps to the core event the desktop emits", () => {
  const { out } = replay();
  assert.equal(out.length, 16);
  assert.deepEqual(out.map((e) => e.cloudSeq), events.map((e) => e.seq));
  const bySeq = Object.fromEntries(out.map((e) => [e.cloudSeq, e]));
  assert.deepEqual(bySeq[1], {
    type: "userMessage",
    sessionId: session,
    text: "Fix the login bug",
    ts: Date.parse("2026-12-01T10:00:00.000Z"),
    // Only UUID attachment ids become references (cache.rs filters with Uuid::parse_str).
    images: [`phantom-attachment://${session}/0b6e4a52-3f7c-4f0e-9a51-6c2f1d8e9b10`],
    cloudSeq: 1,
  });
  assert.deepEqual(bySeq[2], { type: "sessionState", sessionId: session, state: "connecting", error: null, phase: { status: "provisioning" }, cloudSeq: 2 }, "the web adds which part of the start it is");
  assert.equal(bySeq[3].type, "cloudIgnored", "session events only update the projection");
  assert.equal(bySeq[4].type, "sessionConfig");
  assert.equal(bySeq[4].configOptions[0].id, "model");
  assert.equal(bySeq[5].state, "running");
  assert.deepEqual(bySeq[6], { type: "sessionUpdate", sessionId: session, update: events[5].payload.update, cloudSeq: 6 });
  assert.deepEqual(bySeq[8], { type: "question", sessionId: session, requestId: "q1", message: "Which provider?", schema: events[7].payload.request.schema, toolCallId: "tc2", autoResolveMs: null, cloudSeq: 8 });
  assert.deepEqual(bySeq[9], { type: "questionResolved", sessionId: session, requestId: "q1", cloudSeq: 9 });
  assert.deepEqual(bySeq[10], { type: "permissionRequest", sessionId: session, requestId: "p1", toolCall: { toolCallId: "tc3", title: "Run npm test" }, options: events[9].payload.request.options, cloudSeq: 10 });
  assert.equal(bySeq[11].type, "usage");
  assert.deepEqual(
    { ...bySeq[11].usage },
    { sessionId: session, workspaceId: "ws", repoId: "github_123", agent: "claude", model: "claude-sonnet", ts: Date.parse("2026-12-01T10:00:06.000Z"), inputTokens: 1200, cachedTokens: 300, outputTokens: 250, costUsd: 0.0123, cost: 0.0123, estimated: false },
  );
  assert.deepEqual(bySeq[12], { type: "checkpoint", sessionId: session, commit: "0123456789abcdef0123456789abcdef01234567", cloudSeq: 12 });
  assert.deepEqual(bySeq[13], { type: "turnEnd", sessionId: session, stopReason: "end_turn", ts: Date.parse("2026-12-01T10:00:08.000Z"), cloudSeq: 13, unanswered: ["permission"], waiting: ["tc3"], waited: 4000 }, "p1 got no answer, and q1 did; the turn waited for both");
  assert.equal(bySeq[14].type, "cloudIgnored");
  // A turn-less interruption with an allocation reason is a state change, not a turn end.
  assert.deepEqual(bySeq[15], {
    type: "sessionState",
    sessionId: session,
    // The turn had ended before, so the web shows no error (the desktop does); it adds why, which task and what to do next.
    state: "idle",
    error: null,
    ended: true,
    failure: { taskId: fixture.taskId, code: "execution_allocation_expired", at: Date.parse(events[14].ts), message: TIME_UP, next: "new-task", finished: true },
    cloudSeq: 15,
  });
  // resume_unavailable takes the allocation message from the projected task.
  assert.deepEqual([bySeq[16].state, bySeq[16].error, bySeq[16].failure], ["idle", null, bySeq[15].failure]);
});

test("a card of Root's that outlives its turn isn't called unanswered", () => {
  const log = new EventLog(fixture.taskId, session, () => ({ root: true }));
  const out = log.append(events);
  assert.ok(out.every((e) => e.unanswered === undefined));
  assert.ok(log.asked.has("p1"));
});

/** Root's log with these payloads as its `note` events, after each other. */
const REMOVED = "[Removed: this chat was deleted]";
const NOTE = { noteId: "n1", chatId: "t1", project: "octo/hello", title: "Add a dark theme", kind: "finished", text: "Done." };
const noteEvents = (payloads, root = true) =>
  new EventLog("t", "root", () => ({ root })).append(payloads.map((payload, i) => ({ schemaVersion: 1, id: `e${i}`, taskId: "t", seq: i + 1, turnId: null, ts: "2026-12-01T10:00:00.000Z", type: "note", payload })));

test("a note is a row of Root's, with its kind, and nothing in a task's chat", () => {
  for (const kind of ["finished", "failed", "waiting", "question"]) {
    const payload = { ...NOTE, kind, later: "a field this app doesn't know" };
    assert.deepEqual(noteEvents([payload]), [{ type: "rootNote", sessionId: "root", note: { ...NOTE, kind }, cloudSeq: 1 }]);
    assert.equal(noteEvents([payload], false)[0].type, "cloudIgnored");
  }
});

test("the note of a deleted chat has neither its name nor its words", () => {
  const [event] = noteEvents([{ ...NOTE, title: REMOVED, text: REMOVED }]);
  assert.deepEqual(event.note, { ...NOTE, title: "", text: "", deleted: true });
  assert.equal(noteEvents([{ ...NOTE, text: REMOVED }])[0].note.deleted, undefined, "a task can write these words, too");
});

test("a malformed note only counts, and a text may have 4 KB in bytes", () => {
  const without = Object.keys(NOTE).map((key) => ({ ...NOTE, [key]: undefined }));
  const wrong = Object.keys(NOTE).flatMap((key) => [null, 7, ["finished"], {}].map((value) => ({ ...NOTE, [key]: value })));
  const bad = [{}, ...without, ...wrong, { ...NOTE, noteId: "" }, { ...NOTE, chatId: "" }, { ...NOTE, kind: "merged" }, { ...NOTE, kind: "toString" }, { ...NOTE, text: "x".repeat(4097) }, { ...NOTE, text: "ä".repeat(2049) }];
  const out = noteEvents([...bad, NOTE]);
  assert.deepEqual(out.map((e) => e.cloudSeq), out.map((_, i) => i + 1), "each one counts");
  assert.deepEqual([...new Set(out.slice(0, -1).map((e) => e.type))], ["cloudIgnored"]);
  assert.equal(out.at(-1).type, "rootNote");
  for (const text of ["x".repeat(4096), "ä".repeat(2048), ""]) assert.equal(noteEvents([{ ...NOTE, text }])[0].note.text, text);
});

test("a note has its place in the chat, once, and changes nothing around it", () => {
  const chunk = (text) => ({ type: "sessionUpdate", sessionId: "root", update: { sessionUpdate: "agent_message_chunk", messageId: "m", content: { type: "text", text } } });
  const note = (noteId) => ({ type: "rootNote", sessionId: "root", note: { ...NOTE, noteId } });
  const events = [{ type: "userMessage", sessionId: "root", text: "Hi", ts: 1000 }, chunk("One "), note("n1"), chunk("sentence."), { type: "turnEnd", sessionId: "root", stopReason: "end_turn", ts: 5000 }, note("n2"), note("n1")];
  // Together, and one after the other.
  for (const batches of [[events], events.map((e) => [e])]) {
    const { items } = batches.reduce(applyEvents, emptyTranscript());
    assert.deepEqual(items.map((it) => it.note?.noteId ?? it.text ?? it.kind), ["Hi", "One sentence.", "n1", "turnEnd", "n2"]);
    assert.equal(items[3].startedAt, 1000);
    // Its chat is deleted later: the same row, without its words.
    const after = applyEvents({ ...emptyTranscript(), items }, [{ type: "rootNote", sessionId: "root", note: { ...NOTE, title: "", text: "", deleted: true } }]).items;
    assert.deepEqual([after.length, after[2].key, after[2].note.deleted, after[4] === items[4]], [5, items[2].key, true, true]);
  }
});

test("a question is open while its turn runs and nothing has closed it, whatever order the events come in", () => {
  let seq = 0;
  const at = (type, turnId, payload = {}) => ({ ...events[0], id: `o${++seq}`, seq, type, payload, turnId });
  const ask = (id, turnId) => at("permission", turnId, { request: { id, options: [] } });
  const expired = { status: "cancelled", reason: "execution_allocation_expired" };
  for (const [what, build, open, lines] of [
    ["asked", () => [ask("a", "t1")], ["a"], 0],
    ["its turn ended", () => [ask("a", "t1"), at("cancelled", "t1")], [], 1],
    ["ended without naming the turn", () => [ask("a", "t1"), at("cancelled", null)], [], 1],
    ["the end of the turn before", () => [ask("a", "t1"), at("user_message", "t2"), ask("b", "t2"), at("cancelled", "t1")], ["b"], 1],
    ["a status of the turn before", () => [ask("a", "t1"), at("cancelled", "t1"), at("user_message", "t2"), ask("b", "t2"), at("status", "t1", { status: "failed" })], ["b"], 1],
    ["asked before its turn's message", () => [at("cancelled", "t1"), ask("b", "t2"), at("user_message", "t2")], ["b"], 0],
    ["late, after its turn", () => [at("cancelled", "t1"), at("user_message", "t2"), ask("a", "t1")], [], 0],
    ["late, after the task", () => [at("cancelled", "t1"), at("status", null, expired), ask("b", "t2")], [], 0],
    ["the task ended first", () => [ask("a", "t1"), at("status", null, expired), at("cancelled", "t1")], [], 1],
    ["twice", () => [ask("a", "t1"), ask("a", "t1"), at("cancelled", "t1"), ask("a", "t1"), at("cancelled", "t1")], [], 1],
    ["answered, then asked again", () => [ask("a", "t1"), at("request_answered", "t1", { requestId: "a", kind: "permission" }), ask("a", "t1")], [], 0],
    ["two, one answered", () => [ask("a", "t1"), ask("b", "t1"), at("request_answered", "t1", { requestId: "a", kind: "permission" })], ["b"], 0],
  ]) {
    seq = 0;
    const log = new EventLog(fixture.taskId, session);
    const out = log.append(build());
    assert.deepEqual(log.open().map((e) => e.requestId), open, what);
    assert.equal(out.flatMap((e) => e.unanswered ?? []).length, lines, `${what}: a line for each without an answer, once`);
  }
});

test("only a turn that ended well makes the end of the workspace a calm one", () => {
  const at = (seq, type, payload, turnId = "t1") => ({ ...events[0], id: `x${seq}`, seq, type, payload, turnId });
  const ended = (before, error = { code: "resume_unavailable", message: "Execution allocation expired" }) => {
    const log = new EventLog(fixture.taskId, session);
    const out = log.append([at(1, "user_message", { text: "Go" }), ...before.map(([type, payload], i) => at(i + 2, type, payload)), at(before.length + 2, "error", error, null)]).at(-1);
    const snapshot = (outcome) => snapshotEvents(session, { task: { status: "interrupted", availabilityReason: "execution_allocation_expired", turns: [{ outcome }] } }, null, {}, log.failure)[0];
    return { out, snapshot };
  };
  const done = ended([["turn_completed", { stopReason: "end_turn" }]]);
  assert.deepEqual([done.out.state, done.out.error, done.out.failure.message], ["idle", null, TIME_UP]);
  assert.deepEqual(["completed", "cancelled", undefined].map((outcome) => done.snapshot(outcome).state), ["idle", "idle", "idle"]);
  assert.equal(done.snapshot("interrupted").state, "error", "the task's own word about its last turn counts");
  assert.equal(ended([["cancelled", {}]]).out.state, "idle");
  assert.equal(ended([]).out.state, "error", "the turn was still open");
  assert.equal(ended([["turn_failed", { message: "overloaded" }]]).out.state, "error");
  // Another message after the finished turn: that one was cut off.
  const cut = ended([["turn_completed", { stopReason: "end_turn" }], ["user_message", { text: "And docs" }]]);
  assert.deepEqual([cut.out.state, cut.out.error], ["error", EXPIRED]);
  // Why the account's own change ended it stays readable.
  const revoked = new EventLog(fixture.taskId, session).append([at(1, "user_message", { text: "Go" }), at(2, "turn_completed", {}), at(3, "status", { status: "interrupted", reason: "connection_revoked" }, null)]).at(-1);
  assert.equal(revoked.state, "idle");
  assert.match(revoked.failure.message, /provider connection this task used was removed/);
});

test("one turn with too much output has its own sentence; the desktop's events carry none of it", () => {
  const TOO_MUCH = "This task stopped because one turn produced more output than Suneiro Cloud can store. Its work up to then may be incomplete. Start a new task, and ask for shorter output or smaller steps.";
  const at = (seq, type, payload, turnId = "t1") => ({ ...events[0], id: `x${seq}`, seq, type, payload, turnId });
  const ended = (code) => {
    const log = new EventLog(fixture.taskId, session);
    const out = log.append([at(1, "user_message", { text: "Go" }), at(2, "interrupted", { code, message: "The turn produced more output than can be stored; it was stopped" }), at(3, "status", { status: "interrupted", reason: "sandbox_released" }, null)]);
    const task = { id: fixture.taskId, status: "interrupted", availabilityReason: code, turns: [{ outcome: "interrupted" }] };
    return { out, snapshot: snapshotEvents(session, { task }, null, {}, log.failure)[0] };
  };
  const { out, snapshot } = ended("turn_log_limit");
  assert.deepEqual([out[1].failure.code, out[1].failure.message, out[1].failure.next, out[1].failure.finished], ["turn_log_limit", TOO_MUCH, "new-task", undefined]);
  assert.deepEqual([snapshot.state, snapshot.error, snapshot.ended], ["error", TOO_MUCH, true]);
  // A reason without a sentence keeps the plain one, with its code for support.
  for (const code of ["storage_pressure", "storage_limit", "something_new"]) {
    const { failure } = ended(code).out[1];
    assert.deepEqual([failure.code, failure.message], [code, "This task was interrupted, and Suneiro Cloud gave no further reason. Your message was not sent again."]);
  }
  // Desktop: the core sends a turn's end without a failure, whatever the reason was, and local chats know no such reason.
  const local = applyEvents(emptyTranscript(), [{ type: "userMessage", sessionId: session, text: "Go", ts: 1, images: [] }, { type: "turnEnd", sessionId: session, stopReason: "interrupted", ts: 2 }]);
  assert.deepEqual(local.items.map((it) => it.kind), ["user", "turnEnd"]);
});

test("replay projects status, session capabilities, config, checkpoints and pending requests", () => {
  const { log } = replay();
  const task = log.snapshot.task;
  assert.equal(task.status, "interrupted");
  assert.equal(task.availabilityReason, "execution_allocation_expired");
  assert.equal(task.executionExpiresAt, 1796122800000);
  assert.equal(task.acpSessionId, "acp-1");
  assert.deepEqual(task.runtimeCapabilities, { images: true, steering: true, steeringMode: "session_steering" });
  assert.equal(task.checkpoints.length, 1);
  assert.deepEqual(log.snapshot.pendingRequests.map((r) => [r.id, r.kind]), [["p1", "permission"]]);
});

test("the transcript reducer renders the normalized history", () => {
  const { out } = replay();
  const transcript = applyEvents(emptyTranscript(), out);
  const text = JSON.stringify(transcript);
  assert.match(text, /Fix the login bug/);
  assert.match(text, /Looking at the login form\./);
  assert.match(text, /Read src\/login\.ts/);
});

test("replays are idempotent; gaps, changed events and foreign tasks are refused", () => {
  const { log } = replay();
  assert.deepEqual(log.append(events.slice(0, 3)), [], "already-seen events are skipped");
  assert.throws(() => log.append([{ ...events[0], payload: { text: "changed" } }]), /immutable/);
  const fresh = new EventLog(fixture.taskId, session);
  assert.throws(() => fresh.append([events[1]]), /gap: expected 1, received 2/);
  assert.throws(() => fresh.append([{ ...events[0], taskId: "other" }]), /envelope/);
  assert.throws(() => fresh.append([{ ...events[0], schemaVersion: 2 }]), /envelope/);
  assert.throws(() => fresh.append([{ ...events[0], ts: "not a date" }]), /timestamp/);
  assert.equal(fresh.cursor, 0);
});

test("an idle or stopped task says by its reason that it takes no more messages", () => {
  const told = (...events) => {
    const log = new EventLog(fixture.taskId, session);
    const base = { schemaVersion: 1, taskId: fixture.taskId, ts: "2026-12-01T11:00:00.000Z" };
    const out = log.append(events.map(([type, payload, turnId = null], i) => ({ ...base, id: `s${i}`, seq: i + 1, turnId, type, payload })));
    const snapshot = (task) => snapshotEvents(session, { task: { id: fixture.taskId, ...task } }, null, {}, log.failure)[0];
    return { out, last: out.at(-1), snapshot };
  };
  const done = [["user_message", { text: "Go" }, "t1"], ["turn_completed", { stopReason: "end_turn" }, "t1"]];
  const brief = ({ state, error, ended, failure }) => [state, error, ended, failure?.code, failure?.message];
  for (const status of ["idle", "cancelled"])
    for (const reason of ["execution_allocation_expired", "runner_lease_expired", "runner_stopped", "sandbox_released"]) {
      const { last, snapshot } = told(...done, ["status", { status, reason }]);
      const message = reason === "execution_allocation_expired" ? TIME_UP : FINISHED;
      assert.deepEqual(brief(last), ["idle", null, true, reason, message], `${status} ${reason}`);
      // The task itself, with and without the reason; its own later word doesn't open it again.
      assert.deepEqual(brief(snapshot({ status, availabilityReason: reason })), ["idle", null, true, reason, message]);
      assert.equal(snapshot({ status }).ended, true);
    }
  // No reason, or one that isn't an end: the task goes on.
  for (const payload of [{ status: "idle" }, { status: "cancelled" }, { status: "idle", reason: "something_else" }, { status: "idle", reason: "launch_uncertain" }]) {
    const { last, snapshot } = told(...done, ["status", payload]);
    assert.deepEqual(brief(last), ["idle", null, undefined, undefined, undefined], JSON.stringify(payload));
    assert.deepEqual(brief(snapshot({ status: payload.status })), ["idle", null, false, undefined, undefined]);
  }
  // Only the task has it, also with a reason this app doesn't know yet.
  for (const reason of ["runner_stopped", "something_new"])
    assert.deepEqual(brief(told(...done).snapshot({ status: "idle", availabilityReason: reason, turns: [{ outcome: "completed" }] })), ["idle", null, true, reason, FINISHED]);
  // A next message starts over.
  assert.equal(told(...done, ["status", { status: "idle", reason: "something_else" }], ["user_message", { text: "More" }, "t2"], ["status", { status: "running" }, "t2"]).snapshot({ status: "running", turns: [{ outcome: "completed" }, { outcome: "running" }] }).ended, false);
  // Being stopped is not an end yet while the turn still runs.
  assert.deepEqual(brief(told().snapshot({ status: "cancelling", turns: [{ outcome: "running" }] })), ["running", null, false, undefined, undefined]);
  for (const [outcome, state] of [["completed", "idle"], ["cancelled", "idle"], ["failed", "error"]]) {
    const { state: shown, ended } = told().snapshot({ status: "cancelling", turns: [{ outcome }] });
    assert.deepEqual([shown, ended], [state, true], outcome);
  }
  // What failed is the turn, not its workspace.
  const failed = told(["user_message", { text: "Go" }, "t1"], ["turn_failed", { message: "overloaded" }, "t1"], ["status", { status: "failed", reason: "sandbox_released" }]);
  assert.match(failed.last.error, /The agent stopped with an error: overloaded/);
  assert.match(failed.snapshot({ status: "failed", availabilityReason: "execution_allocation_expired", turns: [{ outcome: "failed" }] }).error, /overloaded/);
  assert.equal(told().snapshot({ status: "archived", availabilityReason: "runner_stopped" }).ended, false, "an archived chat has its own notice");
  // The task names its end in an event of its own right after the failure: the agent's error stays, and only a failure without one takes the reason.
  for (const [reason, message] of [["execution_allocation_expired", EXPIRED], ["private_execution_unavailable", "Suneiro Cloud can't run this task right now. Nothing was sent again."]])
    for (const [payload, code, error] of [[{ message: "overloaded" }, "turn_failed", "The agent stopped with an error: overloaded"], [{}, reason, message]]) {
      const { last, snapshot } = told(["user_message", { text: "Go" }, "t1"], ["turn_failed", payload, "t1"], ["status", { status: "failed", reason }]);
      for (const shown of [last, snapshot({ status: "failed", availabilityReason: reason, turns: [{ outcome: "failed" }] })])
        assert.deepEqual(brief(shown), ["error", error, true, code, error], `${reason} ${JSON.stringify(payload)}`);
    }
});

test("a turn that fails for used-up model requests says so in the cloud's words, and without them in the app's own", () => {
  const code = "task_requests_used_up";
  for (const [payload, error] of [
    [{ code, message: "This task has used its 100 model requests." }, "This task has used its 100 model requests."],
    [{ code }, "This task has used its model requests."],
    [{ code: "a_new_code", message: "overloaded" }, "The agent stopped with an error: overloaded"],
  ]) {
    const log = new EventLog(fixture.taskId, session);
    const event = (seq, type, body) => ({ schemaVersion: 1, id: `e${seq}`, taskId: fixture.taskId, seq, turnId: "t1", ts: "2026-12-01T11:00:00.000Z", type, payload: body });
    const last = log.append([event(1, "user_message", { text: "Go" }), event(2, "turn_failed", payload)]).at(-1);
    const task = { id: fixture.taskId, status: "failed", turns: [{ outcome: "failed" }] };
    for (const shown of [last, snapshotEvents(session, { task }, null, {}, log.failure)[0]]) assert.equal(shown.failure?.message, error, JSON.stringify(payload));
  }
  const news = (reason) => normalizeEvent(session, { seq: 9, taskId: "task", turnId: null, type: "status", ts: "2026-12-01T10:00:00Z", payload: { status: "failed", reason } }, 1);
  assert.deepEqual([news(code).state, news(code).error], ["idle", null], "at the pause nothing failed");
  assert.equal(news("a_new_code").state, "error");
});

test("snapshot events match emit_snapshot: state, negotiated capabilities, mode and open requests", () => {
  const features = { imageUploads: true, steering: true };
  const out = snapshotEvents(session, fixture.snapshot, { pendingRequests: [{ id: "q-old", kind: "question" }] }, features);
  const { failure, phase, ...state } = out[0];
  assert.deepEqual(phase, { status: "interrupted" });
  assert.deepEqual(state, { type: "sessionState", sessionId: session, state: "error", error: EXPIRED, ended: true });
  assert.deepEqual([failure.taskId, failure.code, failure.next], [fixture.taskId, "execution_allocation_expired", "new-task"]);
  assert.deepEqual(out[1].capabilities, { images: true, steering: true, resume: false, load: false });
  assert.ok(out.some((e) => e.type === "sessionConfig"));
  assert.ok(out.some((e) => e.type === "sessionMode" && e.plan === false));
  assert.ok(out.some((e) => e.type === "questionResolved" && e.requestId === "q-old"));
  assert.ok(out.some((e) => e.type === "permissionRequest" && e.requestId === "p1" && e.toolCall.title === "Run npm test"));
  const noFeatures = snapshotEvents(session, fixture.snapshot, null, {});
  assert.deepEqual(noFeatures[1].capabilities, { images: false, steering: false, resume: false, load: false }, "runtime support alone does not enable a feature");
  const failed = snapshotEvents(session, { task: { status: "failed" } }, null, {});
  assert.match(failed[0].error, /^This task failed, and Suneiro Cloud gave no further reason\./, "no reason is invented");
  assert.equal(failed[0].failure.code, "failed");
});

test("status mapping and invalid checkpoints follow the core", () => {
  assert.deepEqual(["queued", "ready", "running", "cancelling", "waiting_for_input", "failed", "expired", "idle", "archived"].map(cloudState), ["connecting", "connecting", "running", "running", "running", "error", "error", "idle", "idle"]);
  const bad = { ...events[11], payload: { checkpoint: { version: 1, sha: "not-a-sha" } } };
  assert.equal(normalizeEvent(session, bad, 0).type, "cloudIgnored");
  assert.equal(projectEvent({}, bad).task.checkpoints, undefined);
  const restored = { ...events[11], type: "checkpoint_restored", payload: { checkpoint: "0123456789abcdef0123456789abcdef01234567", undoCheckpoint: { version: 1, sha: "89abcdef0123456789abcdef0123456789abcdef" } } };
  assert.deepEqual(normalizeEvent(session, restored, 5), { type: "checkpointRestored", sessionId: session, commit: restored.payload.checkpoint, undo: restored.payload.undoCheckpoint.sha, ts: 5, cloudSeq: 12 });
});

test("a read of the task that is newer than its events keeps what they said of the start, and can be of a new prompt", () => {
  const log = new EventLog(fixture.taskId, session);
  const add = (type, payload, turnId = "t1") => log.append([{ ...events[0], id: `x${log.cursor + 1}`, seq: log.cursor + 1, type, payload, turnId }]);
  const read = (status, lastSeq = log.cursor) => {
    const { state, phase } = snapshotEvents(session, { task: { status }, lastSeq }, null, {}, null, undefined, undefined, log.start(lastSeq))[0];
    return [state, phase];
  };
  add("user_message", { text: "Hi" });
  add("status", { status: "provisioning", step: "agent" });
  assert.deepEqual(read("provisioning"), ["connecting", { status: "provisioning" }]);
  add("status", { status: "ready" });
  assert.deepEqual([read("provisioning"), read("provisioning", 9)], Array(2).fill(["connecting", { status: "ready" }]));
  assert.deepEqual(read("running"), ["running", { status: "running" }], "the task is further");
  add("error", { code: "launch_uncertain" });
  assert.deepEqual([read("provisioning"), read("provisioning", 9)], Array(2).fill(["connecting", { status: "provisioning", late: true }]));
  add("turn_completed", { stopReason: "end_turn" });
  assert.deepEqual([read("provisioning"), read("queued")], Array(2).fill(["idle", { status: "idle" }]), "its workspace wakes up for something else");
  assert.deepEqual(read("queued", 9), ["connecting", { status: "queued" }], "another browser's prompt, whose event is still to come");
  assert.deepEqual(read("running"), ["running", { status: "running" }]);
  assert.deepEqual(add("status", { status: "ready" })[0].type, "cloudIgnored");
  add("user_message", { text: "And?" }, "t2");
  assert.deepEqual(add("status", { status: "queued" }, "t2")[0].state, "connecting");
});

test("a save of the whole diff is told, and the runner's own diff only counts", () => {
  const command = "aaaaaaaa-0000-4000-8000-000000000001";
  const read = (artifact) => normalizeEvent("s", { schemaVersion: 1, id: "e1", taskId: "t", seq: 1, turnId: null, ts: "2026-12-01T10:10:00.000Z", type: "artifact", payload: { artifact } }, 0);
  // `cache.rs` has the same list for the Mac.
  assert.deepEqual(read({ kind: "diff", name: `${command}.changes.diff` }), { type: "changesStored", sessionId: "s", cloudSeq: 1 });
  for (const other of [{ kind: "diff", name: `${command}.diff` }, { kind: "log", name: `${command}.changes.diff` }, { kind: "diff", name: "notes.changes.diff" }, { kind: "diff", name: `${command}.changes.diff.txt` }, { kind: "diff", name: 5 }, { kind: "diff" }, null])
    assert.deepEqual(read(other), { type: "cloudIgnored", sessionId: "s", cloudSeq: 1 }, JSON.stringify(other));
  // It is no row of the chat.
  const chat = applyEvents(emptyTranscript(), [{ type: "userMessage", sessionId: "s", text: "Go", ts: 1, images: [], cloudSeq: 1 }]);
  assert.deepEqual(applyEvents(chat, [{ type: "changesStored", sessionId: "s", cloudSeq: 2 }]).items, chat.items);
});
