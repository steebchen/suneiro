// The person's time zone, not the cloud's.
process.env.TZ = "Asia/Kolkata";
import assert from "node:assert/strict";
import test from "node:test";
import { EventLog } from "../lib/phantomEvents.ts";
import { applyEvents, emptyTranscript } from "../lib/transcript.ts";
import { webApp } from "./webApp.mjs";

// Web: the cloud saves the changes of a running turn every few minutes (steebchen/phantom#76). What the app says when
// that failed (`error` with `diff_unavailable` and `since`), when a later save worked (`status` with `changes_saved`),
// and of a diff saved in the middle of a turn.
const app = await webApp({ width: 390, height: 844 });
const { s, act, fake, until, text, $, click, win } = app;
test.after(() => app.stop());
// Without a size the virtual transcript has no rows.
for (const [name, large, small] of [["offsetHeight", 5000, 40], ["offsetWidth", 390, 390]])
  Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, get() { return /overflow/.test(this.className) ? large : small; } });

const SINCE = "2026-12-01T10:05:40.000Z";
const LATER = "2026-12-01T10:20:00.000Z";
const missing = (since) => ({ code: "diff_unavailable", message: `Suneiro Cloud could not save the changes made after ${since.slice(11, 16)} UTC.`, since });
/** An older cloud, and the runner about its own diff: git's words, and no time. */
const OLDER = { code: "diff_unavailable", message: "stdout maxBuffer length exceeded" };
const saved = (status) => ({ status, reason: "changes_saved" });
/** 10:05 UTC is 3:35 PM there. */
const NOT_SAVED = /Suneiro Cloud could not save the changes made after 0?3:35\sPM\./;
const NO_TIME = "Suneiro Cloud could not collect the changes of this turn.";

// ---- What the events become ----

const at = (seq, type, payload, turnId = "t1") => ({ schemaVersion: 1, id: `e${seq}`, taskId: "task", seq, turnId, ts: new Date(Date.UTC(2026, 11, 1, 10, 0, seq)).toISOString(), type, payload });
const says = (words, messageId) => ["acp", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: words }, ...(messageId ? { messageId } : {}) } }];
const tool = (status, sessionUpdate = "tool_call_update") => ["acp", { update: { sessionUpdate, toolCallId: "tc", title: "Run tests", status } }];
const plan = (status) => ["acp", { update: { sessionUpdate: "plan", entries: [{ content: "Fix it", priority: "high", status }] } }];
/** The chat after these events, read `size` at a time. */
const chat = (list, size = 1) => {
  const log = new EventLog("task", "chat");
  const events = log.append(list.map(([type, payload, turnId], i) => at(i + 1, type, payload, turnId)));
  let transcript = emptyTranscript();
  for (let i = 0; i < events.length; i += size) transcript = applyEvents(transcript, events.slice(i, i + size));
  return { log, events, transcript };
};
/** Without the keys, which say only in which order the items came. */
const items = (transcript) => transcript.items.map(({ key: _key, ts: _ts, startedAt: _startedAt, ...item }) => item);
const start = [["user_message", { text: "Go" }], ["status", { status: "running" }]];

test("a failed save says nothing about the task, and neither does the one that takes it back", () => {
  const { log, events } = chat([...start, ["error", missing(SINCE)], ["status", saved("waiting_for_input")]]);
  for (const event of events.slice(2)) assert.ok(!("state" in event) && event.type !== "turnEnd", JSON.stringify(event));
  assert.equal(log.failure, null);
  assert.equal(log.snapshot.task.status, "running");
  // Other codes stay what they were.
  for (const code of ["config_rejected", "container_user_unmapped", "something_new"]) assert.equal(chat([...start, ["error", { code }]]).events[2].state, "error", code);
});

test("a chat whose failed save was made up for is the one it would have been without it", () => {
  const story = [...start, plan("pending"), tool("in_progress", "tool_call"), says("The fi"), "gap", says("le is "), tool("completed"), plan("completed"), "back", says("ready."), ["turn_completed", { stopReason: "end_turn" }], ["status", { status: "idle" }]];
  const told = (list, gaps) => list.flatMap((e) => (e === "gap" ? gaps.gap : e === "back" ? gaps.back : [e]));
  const plain = chat(told(story, { gap: [], back: [] })).transcript;
  for (const lost of [missing(SINCE), OLDER])
    for (const size of [1, 4, 100]) {
      const { transcript } = chat(told(story, { gap: [["error", lost]], back: [["status", saved("running")]] }), size);
      assert.deepEqual(items(transcript), items(plain));
      // A later word about a step finds it.
      const [update] = chat([["acp", { update: { sessionUpdate: "tool_call_update", toolCallId: "tc", title: "Run all tests" } }]]).events;
      assert.deepEqual(items(applyEvents(transcript, [update])), items(applyEvents(plain, [update])));
    }
  // While it stands, it splits no text either.
  const { transcript } = chat([...start, says("The fi"), ["error", missing(SINCE)], says("le.")]);
  assert.deepEqual(transcript.items.map((it) => it.kind), ["user", "assistant", "error"]);
  assert.equal(transcript.items[1].text, "The file.");
  const two = chat([...start, says("One.", "m1"), ["error", missing(SINCE)], says("Two.", "m2")]).transcript;
  assert.deepEqual(two.items.map((it) => it.kind), ["user", "assistant", "error", "assistant"], "another message stays another one");
});

test("a save of a later turn has all changes, so it takes back what an earlier turn said; a new loss is told with its own time", () => {
  const lost = (list) => chat(list).transcript.items.filter((it) => it.kind === "error").map((it) => it.text);
  const first = [...start, ["error", missing(SINCE)], ["turn_completed", { stopReason: "end_turn" }], ["status", { status: "idle" }], ["user_message", { text: "More" }, "t2"], ["status", { status: "running" }, "t2"]];
  assert.equal(lost(first).length, 1);
  assert.match(lost(first)[0], NOT_SAVED);
  const back = [...first, ["status", saved("running"), "t2"]];
  assert.deepEqual(lost(back), []);
  // The workspace can be starting then, for the Changes panel: that start is none of the chat's, but the save is.
  assert.deepEqual(lost([...first.slice(0, 5), ["status", saved("provisioning"), null]]), []);
  const again = lost([...back, ["error", missing(LATER), "t2"]]);
  assert.equal(again.length, 1);
  assert.match(again[0], /made after 0?3:50\sPM\./);
});

test("a time that can't be read isn't shown, and nothing the cloud wrote is", () => {
  for (const since of [undefined, null, "", "soon", 5, { a: 1 }]) assert.equal(chat([...start, ["error", { ...missing(SINCE), since }]]).transcript.items.at(-1).text, NO_TIME, String(since));
});

test("the failure of a task stays the last word when its last save failed too", () => {
  const ended = [["interrupted", { code: "execution_allocation_expired", message: "Execution allocation expired" }], ["status", { status: "interrupted", reason: "sandbox_released" }, null]];
  for (const list of [[...start, ["error", missing(SINCE)], ...ended], [...start, ...ended, ["error", missing(SINCE)]]]) {
    const { log, transcript } = chat(list);
    assert.deepEqual(transcript.items.filter((it) => it.kind === "error").map((it) => it.failure.code).sort(), ["diff_unavailable", "execution_allocation_expired"]);
    assert.equal(log.failure.code, "execution_allocation_expired");
  }
  // A finished task: its note is the last thing, also after a save that failed later.
  const done = [...start, ["turn_completed", { stopReason: "end_turn" }], ["status", { status: "idle", reason: "sandbox_released" }, null], ["error", missing(SINCE)]];
  assert.deepEqual(chat(done).transcript.items.map((it) => it.failure?.code ?? it.kind), ["user", "turnEnd", "diff_unavailable", "sandbox_released"]);
  assert.deepEqual(chat([...done, ["status", saved("idle")]]).transcript.items.map((it) => it.failure?.code ?? it.kind), ["user", "turnEnd", "sandbox_released"]);
});

test("the desktop's cloud chats show the same sentence as plain text; a local chat's errors stay", () => {
  const session = { sessionId: "chat" };
  const user = { type: "userMessage", ...session, text: "Go", ts: 1, images: [] };
  const own = { type: "sessionState", ...session, state: "error", error: "The agent stopped" };
  const local = applyEvents(emptyTranscript(), [user, own]);
  assert.deepEqual(items(local), [{ kind: "user", text: "Go", images: undefined }, { kind: "error", text: "The agent stopped" }]);
  const desktop = applyEvents(local, [{ type: "changesMissing", ...session, since: SINCE, cloudSeq: 3 }]);
  assert.match(desktop.items.at(-1).text, NOT_SAVED);
  assert.equal(desktop.items.at(-1).failure, undefined);
  assert.deepEqual(items(applyEvents(desktop, [{ type: "changesSaved", ...session, cloudSeq: 4 }])), items(local));
});

// ---- The app ----

let runs = 900;
const run = async (options, body) => {
  app.clearStorage();
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), ...options });
  p.call = async (method, path, value) => {
    const response = await p.fetch(`${p.endpoint}/v1${path}`, { method, headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify(value) });
    assert.ok(response.ok, String(response.status));
    return response.json();
  };
  p.start = async (prompt) => (await p.call("POST", "/tasks", { source: { repositoryId: fake.FAKE_REPO.id, revision: fake.REVISION }, agent: { family: "claude" }, prompt })).task.id;
  try {
    await body(p);
  } finally {
    await app.close();
  }
};
/** As the real stream: it stays open, so nothing else reads the task again meanwhile. */
const stays = (p) => async (url, init) => {
  if (!String(init?.headers?.Accept).includes("event-stream")) return p.fetch(url, init);
  const task = p.tasks.get(new URL(url).pathname.split("/")[3]);
  let sent = Number(new URL(url).searchParams.get("after"));
  let timer;
  const body = new ReadableStream({
    start(c) {
      timer = setInterval(() => {
        for (const e of task.events.filter((e) => e.seq > sent)) c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(e)}\n\n`));
        sent = task.lastSeq;
      }, 2);
      init.signal.addEventListener("abort", () => (clearInterval(timer), c.error(new Error("aborted"))));
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
};
const main = () => text($("main"));
const view = () => s().views[app.sessionOf(s().selectedWorkspace)];
const stop = () => $('[title="Stop (Esc)"]');

const openPanel = async () => {
  await click($('[aria-label="Show changes and terminal"]'));
  await until("the changes", () => !/Loading/.test(text($("#workspace-details"))));
  return () => text($("#workspace-details"));
};

test("while a turn runs, a failed save is told with its time and the task goes on; a later save takes it back, also after a reload", () =>
  run({ launch: () => "keeps-running", eventPage: 2 }, async (p) => {
    const id = await p.start("Fix it");
    await app.open(p.endpoint, stays(p));
    await app.openChat("Fix it");
    await until("running", () => stop());
    p.emit(id, "error", missing(SINCE));
    await until("told", () => NOT_SAVED.test(main()));
    assert.equal(view().state, "running");
    assert.ok(stop(), "the turn can be stopped");
    assert.doesNotMatch(main(), /UTC|Phantom|Check status|Reconnect/);
    p.say(id, "Still at it");
    await until("more of the agent", () => /Still at it/.test(main()));
    // A message is one of a running turn: it waits for the end, and nothing is sent.
    const composer = $("[data-composer]");
    await act(async () => {
      Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value").set.call(composer, "And the tests");
      composer.dispatchEvent(new win.Event("input", { bubbles: true }));
    });
    await act(async () => void $("[data-composer]").dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    await until("queued", () => view().queued.length === 1);
    assert.ok(!p.requests.some((r) => r.method === "POST" && r.path.endsWith("/messages")));

    await app.open(p.endpoint, stays(p));
    await app.openChat("Fix it");
    await until("told again", () => NOT_SAVED.test(main()));
    assert.ok(stop() && view().state === "running", "after a reload too");

    p.emit(id, "status", saved("running"));
    await until("taken back", () => !/could not save/.test(main()));
    assert.ok(stop() && view().state === "running");
    assert.match(main(), /Still at it/);

    await app.open(p.endpoint, stays(p));
    await app.openChat("Fix it");
    await until("read", () => /Still at it/.test(main()));
    await app.settle(20);
    assert.doesNotMatch(main(), /could not (save|collect)/, "nor in the history");
    assert.ok(stop());
  }));

test("a save that failed after the turn's end leaves the chat ready for the next message", () =>
  run({}, async (p) => {
    const id = await p.start("Fix it");
    await app.open(p.endpoint, stays(p));
    await app.openChat("Fix it");
    p.emit(id, "error", missing(SINCE));
    await until("told", () => NOT_SAVED.test(main()));
    assert.equal(view().state, "idle");
    assert.equal(view().error, null);
    assert.ok(!stop());
    assert.doesNotMatch(main(), /Reconnect cloud task/);
    p.emit(id, "status", saved("idle"));
    await until("taken back", () => !/could not save/.test(main()));
    assert.equal(view().state, "idle");
  }));

test("an older cloud without a time gets a sentence without one, and the task goes on too", () =>
  run({ launch: () => "keeps-running" }, async (p) => {
    const id = await p.start("Fix it");
    await app.open(p.endpoint, stays(p));
    await app.openChat("Fix it");
    p.emit(id, "error", OLDER);
    await until("told", () => main().includes(NO_TIME));
    assert.doesNotMatch(main(), /maxBuffer|after/);
    assert.ok(stop());
  }));

test("the Changes panel says whether the diff is from the middle of a turn, and when it was saved", () =>
  run({ launch: (body) => (/^Long/.test(body.prompt) ? "keeps-running" : undefined) }, async (p) => {
    const show = async (id, title) => {
      await app.open(p.endpoint, p.fetch);
      await app.openChat(title);
      const panel = await openPanel();
      await until("the saved diff", () => /saved diff/.test(panel()));
      return panel;
    };
    const time = (id) => new Date(p.tasks.get(id).artifacts.at(-1).createdAt).toLocaleString();
    const refresh = async () => {
      await click($('[aria-label="Refresh cloud review"]'));
      await until("read again", () => !$('[aria-label="Refresh cloud review"]').disabled);
    };

    // Cut off by the end of its time: the last save is from before.
    const long = await p.start("Long work");
    p.saveChanges(p.tasks.get(long));
    p.endSandbox(long);
    let panel = await show(long, "Long work");
    const during = `Saved during the last turn, ${time(long)}. Later changes may be missing.`;
    assert.ok(panel().includes(during), panel());
    assert.doesNotMatch(panel(), /Saved after/);
    // A turn that still runs has no end yet.
    const turn = p.tasks.get(long).turns.at(-1);
    const { completedAt } = turn;
    delete turn.completedAt;
    await refresh();
    await until("the same", () => panel().includes(during));
    // Read at the very end, or after it.
    for (const end of [p.tasks.get(long).artifacts.at(-1).createdAt, "2026-12-01T10:00:00.000Z"]) {
      turn.completedAt = end;
      await refresh();
      await until(end, () => panel().includes(`Saved after the last turn, ${time(long)}.The task's`));
    }
    turn.completedAt = completedAt;

    // An earlier turn's, during it and after it.
    const two = await p.start("Two turns");
    await p.call("POST", `/tasks/${two}/messages`, { prompt: "More" });
    p.tasks.get(two).artifacts.pop();
    p.endSandbox(two);
    panel = await show(two, "Two turns");
    assert.ok(panel().includes(`Saved after an earlier turn, ${time(two)}. Later changes are not in it.`), panel());
    p.tasks.get(two).turns[0].completedAt = "2026-12-01T23:00:00.000Z";
    await refresh();
    await until("during", () => panel().includes(`Saved during an earlier turn, ${time(two)}. Later changes may be missing.`));
  }));
