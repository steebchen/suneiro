// The person's time zone, not the cloud's.
process.env.TZ = "Asia/Kolkata";
// It is the afternoon of these tests' events, and stays so on every day they run; `days` later when a test says so.
const clock = Date.now;
const shift = Date.UTC(2026, 11, 1, 10, 30) - clock();
let days = 0;
Date.now = () => clock() + shift + days * 86_400_000;
import assert from "node:assert/strict";
import test from "node:test";
import { EventLog } from "../lib/phantomEvents.ts";
import { changesMissing } from "../lib/taskFailure.ts";
import { applyEvents, emptyTranscript } from "../lib/transcript.ts";
import { webApp } from "./webApp.mjs";

// Web: the cloud saves the changes of a running turn every few minutes (steebchen/phantom#76). What the app says when
// that failed (`error` with `diff_unavailable`, `since` and, from steebchen/phantom#77 on, `reason`), when a later save worked (`status` with `changes_saved`),
// and of a diff saved in the middle of a turn.
const app = await webApp({ width: 390, height: 844 });
const { s, act, fake, until, text, $, click, win } = app;
test.after(() => app.stop());
// Without a size the virtual transcript has no rows.
for (const [name, large, small] of [["offsetHeight", 5000, 40], ["offsetWidth", 390, 390]])
  Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, get() { return /overflow/.test(this.className) ? large : small; } });

const SINCE = "2026-12-01T10:05:40.000Z";
const LATER = "2026-12-01T10:20:00.000Z";
const missing = (since, reason) => ({ code: "diff_unavailable", message: `Suneiro Cloud could not save the changes made after ${since.slice(11, 16)} UTC${reason ? ": Commit and push them." : "."}`, since, ...(reason === undefined ? {} : { reason }) });
/** An older cloud, and the runner about its own diff: git's words, and no time. */
const OLDER = { code: "diff_unavailable", message: "stdout maxBuffer length exceeded" };
const saved = (status) => ({ status, reason: "changes_saved" });
/** 10:05 UTC is 3:35 PM there. */
const NOT_SAVED = /Suneiro Cloud could not save the changes made after 0?3:35\sPM\./;
const PLAIN = "Suneiro Cloud could not save the changes made after 3:35 PM.";
/** What follows the time, by the cloud's `reason`. */
const WHY = {
  too_large: ": the changes of this task are larger than 1 MB. Add uncommitted folders that don't belong in the repository to .gitignore, remove large new files, or split the work into smaller tasks.",
  too_many_files: ": this task changed more than 1,000 files. Add uncommitted folders that don't belong in the repository to .gitignore, remove new files that aren't needed, or split the work into smaller tasks.",
  symbolic_link: ": one of the new or changed files is a symbolic link. Remove the link, or add it to .gitignore if it isn't committed.",
};
const because = (reason, sentence = PLAIN) => sentence.slice(0, -1) + WHY[reason];
/** The locale's own spaces are other ones. */
const spaced = (words) => words.replace(/\s/g, " ");
const NO_TIME = "Suneiro Cloud could not collect the changes of this turn.";

// ---- What the events become ----

const at = (seq, type, payload, turnId = "t1") => ({ schemaVersion: 1, id: `e${seq}`, taskId: "task", seq, turnId, ts: new Date(Date.UTC(2026, 11, 1, 10, 0, seq)).toISOString(), type, payload });
const says = (words, messageId) => ["acp", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: words }, ...(messageId ? { messageId } : {}) } }];
const tool = (status, sessionUpdate = "tool_call_update") => ["acp", { update: { sessionUpdate, toolCallId: "tc", title: "Run tests", status } }];
const plan = (status) => ["acp", { update: { sessionUpdate: "plan", entries: [{ content: "Fix it", priority: "high", status }] } }];
/** The chat after these events, read `size` at a time. */
const chat = (list, size = 1, context = { maxDiffBytes: 1_000_000 }) => {
  const log = new EventLog("task", "chat", () => context);
  const events = log.append(list.map(([type, payload, turnId], i) => at(i + 1, type, payload, turnId)));
  let transcript = emptyTranscript();
  for (let i = 0; i < events.length; i += size) transcript = applyEvents(transcript, events.slice(i, i + size));
  return { log, events, transcript };
};
/** Without the keys, which say only in which order the items came. */
const items = (transcript) => transcript.items.map(({ key: _key, ts: _ts, startedAt: _startedAt, ...item }) => item);
/** What the chat says of lost changes. */
const lost = (transcript) => transcript.items.filter((it) => it.unsaved).map((it) => spaced(it.text));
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
  const first = [...start, ["error", missing(SINCE)], ["turn_completed", { stopReason: "end_turn" }], ["status", { status: "idle" }], ["user_message", { text: "More" }, "t2"], ["status", { status: "running" }, "t2"]];
  const said = (list) => lost(chat(list).transcript);
  assert.deepEqual(said(first), [PLAIN]);
  const back = [...first, ["status", saved("running"), "t2"]];
  assert.deepEqual(said(back), []);
  // The workspace can be starting then, for the Changes panel: that start is none of the chat's, but the save is.
  assert.deepEqual(said([...first.slice(0, 5), ["status", saved("provisioning"), null]]), []);
  assert.deepEqual(said([...back, ["error", missing(LATER), "t2"]]), [PLAIN.replace("3:35", "3:50")]);
});

test("each reason the cloud names says why and what helps, in the app's words; an unknown one or none says neither", () => {
  for (const reason of Object.keys(WHY)) {
    const { events, transcript } = chat([...start, ["error", missing(SINCE, reason)]]);
    assert.deepEqual(lost(transcript), [because(reason)]);
    assert.equal(spaced(transcript.items.at(-1).failure.message), because(reason), "the web shows the same");
    assert.equal(events.at(-1).reason, reason);
    // A task can't always push, and the saved diff has what is committed and pushed, too.
    assert.doesNotMatch(lost(transcript)[0], /push|publish|Commit |Phantom|UTC/);
  }
  for (const reason of [undefined, null, "", "sandbox_gone", "constructor", 5, {}]) assert.deepEqual(lost(chat([...start, ["error", missing(SINCE, reason)]]).transcript), [PLAIN], String(reason));
});

test("the size is the limit the cloud reports, and none when it reports none", () => {
  const large = (maxDiffBytes) => lost(chat([...start, ["error", missing(SINCE, "too_large")]], 1, { maxDiffBytes }).transcript)[0];
  assert.equal(large(500_000), because("too_large").replace("1 MB", "0.5 MB"));
  for (const none of [undefined, null, "1000000", 0, NaN]) assert.equal(large(none), because("too_large").replace("larger than 1 MB", "too large"), String(none));
});

test("a second event of the same loss names its cause in the sentence that is there", () => {
  const list = [...start, tool("in_progress", "tool_call"), says("The fi"), ["error", missing(SINCE)], says("le is "), ["error", missing(SINCE, "too_many_files")], says("ready."), tool("completed")];
  for (const size of [1, 2, 100]) {
    const { transcript } = chat(list, size);
    assert.deepEqual(transcript.items.map((it) => it.kind), ["user", "tool", "assistant", "error"]);
    assert.deepEqual(lost(transcript), [because("too_many_files")]);
    assert.equal(transcript.items[2].text, "The file is ready.");
    assert.equal(transcript.items[1].call.status, "completed");
  }
  // Also when the cause is found in the next turn, and the save that works takes back all of it.
  const next = [...start, ["error", missing(SINCE)], ["turn_completed", { stopReason: "end_turn" }], ["user_message", { text: "More" }, "t2"], ["error", missing(SINCE, "symbolic_link"), "t2"]];
  assert.deepEqual(chat(next).transcript.items.map((it) => it.kind), ["user", "error", "turnEnd", "user"]);
  assert.deepEqual(lost(chat(next).transcript), [because("symbolic_link")]);
  assert.deepEqual(chat([...next, ["status", saved("running"), "t2"]]).transcript.items.map((it) => it.kind), ["user", "turnEnd", "user"]);
});

test("of several losses only the newest is told, at its own place; one without a time says less than one with it", () => {
  const more = [["error", missing(SINCE, "too_large")], tool("in_progress", "tool_call"), plan("pending"), says("One."), ["error", missing(LATER)], tool("completed"), plan("completed")];
  const { transcript } = chat([...start, ...more]);
  assert.deepEqual(transcript.items.map((it) => it.kind), ["user", "tool", "plan", "assistant", "error"]);
  assert.deepEqual(lost(transcript), [PLAIN.replace("3:35", "3:50")]);
  assert.equal(transcript.items[1].call.status, "completed");
  assert.equal(transcript.items[2].entries[0].status, "completed");
  // The runner's word about its own diff, at the end of each turn.
  assert.deepEqual(lost(chat([...start, ["error", missing(SINCE, "too_large")], ["error", OLDER]]).transcript), [because("too_large")]);
  assert.deepEqual(lost(chat([...start, ["error", OLDER], ["error", missing(SINCE)]]).transcript), [PLAIN]);
  const twice = chat([...start, ["error", OLDER], ["turn_completed", { stopReason: "end_turn" }], ["user_message", { text: "More" }, "t2"], ["error", OLDER, "t2"]]).transcript;
  assert.deepEqual(twice.items.map((it) => it.kind), ["user", "turnEnd", "user", "error"], "about this turn");
});

test("a time that is not from today has its date, in the person's own time zone", () => {
  const says = (zone, since, now, reason) => {
    process.env.TZ = zone;
    try {
      return spaced(changesMissing({ since, reason }, Date.parse(now))).replace("Suneiro Cloud could not save the changes ", "");
    } finally {
      process.env.TZ = "Asia/Kolkata";
    }
  };
  // The same moments: today in one zone, yesterday in the other.
  const [evening, night] = ["2026-12-23T19:00:00.000Z", "2026-12-24T05:00:00.000Z"];
  assert.equal(says("Asia/Kolkata", evening, night), "made after 12:30 AM.");
  assert.equal(says("America/New_York", evening, night), "made after Dec 23, 2:00 PM.");
  assert.equal(says("America/New_York", evening, "2026-12-23T20:00:00.000Z"), "made after 2:00 PM.");
  assert.equal(says("Asia/Kolkata", evening, "2026-12-25T05:00:00.000Z"), "made after Dec 24, 12:30 AM.");
  // Another year.
  const [last, first] = ["2025-12-31T20:00:00.000Z", "2026-01-01T06:00:00.000Z"];
  assert.equal(says("Asia/Kolkata", last, first), "made after 1:30 AM.");
  assert.equal(says("America/New_York", last, first), "made after Dec 31, 2025, 3:00 PM.");
  assert.equal(says("Asia/Kolkata", last, "2027-01-01T06:00:00.000Z"), "made after Jan 1, 2026, 1:30 AM.");
  assert.equal(says("America/New_York", evening, night, "symbolic_link"), `made after Dec 23, 2:00 PM${WHY.symbolic_link}`);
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
  // It passes on the reason, and knows no limit.
  const named = applyEvents(desktop, [{ type: "changesMissing", ...session, since: SINCE, reason: "too_large", cloudSeq: 4 }]);
  assert.deepEqual(lost(named), [because("too_large").replace("larger than 1 MB", "too large")]);
  assert.deepEqual(items(applyEvents(named, [{ type: "changesSaved", ...session, cloudSeq: 5 }])), items(local));
  assert.deepEqual(items(applyEvents(desktop, [{ type: "changesSaved", ...session, cloudSeq: 4 }])), items(local));
});

const NOTHING = "No changed files were saved in this task.";
const nothing = (since, reason) => ({ ...missing(since, reason), saved: false });

test("`saved: false`: nothing was saved, without a time or a word about earlier changes; otherwise today's sentence", () => {
  const said = (...events) => lost(chat([...start, ...events.map((e) => (e.status ? ["status", e] : ["error", e]))]).transcript);
  assert.deepEqual(said(nothing(SINCE)), [NOTHING]);
  assert.deepEqual(said({ ...OLDER, saved: false }), [NOTHING], "also without a time");
  for (const reason of Object.keys(WHY)) assert.deepEqual(said(nothing(SINCE, reason)), [because(reason, NOTHING)]);
  for (const reason of [null, "", "sandbox_gone", "constructor"]) assert.deepEqual(said(nothing(SINCE, reason)), [NOTHING], String(reason));
  for (const other of [true, undefined, null, "false", 0]) assert.deepEqual(said({ ...missing(SINCE), saved: other }), [PLAIN], String(other));
  // The web's red box has the same words.
  assert.equal(chat([...start, ["error", nothing(SINCE)]]).transcript.items.at(-1).failure.message, NOTHING);

  // One row, by the same rules: the cause of the same loss, and another loss.
  assert.deepEqual(said(nothing(SINCE), nothing(SINCE, "too_large")), [because("too_large", NOTHING)]);
  assert.deepEqual(said(nothing(SINCE), nothing(LATER)), [NOTHING]);
  assert.deepEqual(said(nothing(SINCE), { ...OLDER, saved: false }), [NOTHING]);
  // The newest is right.
  assert.deepEqual(said(missing(SINCE), nothing(SINCE)), [NOTHING]);
  // A later save takes it back, and then something is saved.
  assert.deepEqual(said(nothing(SINCE), saved("running")), []);
  assert.deepEqual(said(nothing(SINCE), saved("running"), { ...missing(LATER), saved: true }), [PLAIN.replace("3:35", "3:50")]);
});

test("the desktop's cloud chats say it, too, as the core passes it on", () => {
  const says = (event) => lost(applyEvents(emptyTranscript(), [{ type: "changesMissing", sessionId: "chat", since: SINCE, reason: null, cloudSeq: 3, ...event }]));
  assert.deepEqual(says({ saved: false }), [NOTHING]);
  for (const other of [true, null]) assert.deepEqual(says({ saved: other }), [PLAIN], String(other));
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

test("the cause that a later try finds replaces the sentence, once, also after a reload and on another day; a later save takes it back", () =>
  run({ launch: () => "keeps-running", eventPage: 2, limits: { maxArtifactBytes: 750_000 } }, async (p) => {
    const id = await p.start("Fix it");
    await app.open(p.endpoint, stays(p));
    await app.openChat("Fix it");
    p.emit(id, "error", missing(SINCE));
    await until("told", () => NOT_SAVED.test(main()));
    p.emit(id, "error", missing(SINCE, "too_large"));
    const told = because("too_large").replace("1 MB", "0.75 MB");
    const once = () => main().split("could not save").length === 2;
    await until("the cause", () => main().includes(told));
    assert.ok(once(), main());
    assert.doesNotMatch(main(), /push|Phantom/);
    await app.open(p.endpoint, stays(p));
    await app.openChat("Fix it");
    await until("after a reload", () => main().includes(told));
    assert.ok(once(), main());

    // The app stays open over night, and the person comes back to this chat.
    await app.newChat();
    try {
      days = 1;
      await app.openChat("Fix it");
      await until("with its date", () => main().includes(told.replace("3:35 PM", "Dec 1, 3:35 PM")));
      assert.ok(once(), main());
    } finally {
      days = 0;
    }
    p.emit(id, "status", saved("running"));
    await until("taken back", () => !/could not save/.test(main()));
    assert.ok(stop());
  }));

test("a task that never saved anything says so until a save works; the next loss is then told with its time", () =>
  run({ launch: () => "keeps-running" }, async (p) => {
    const id = await p.start("Fix it");
    await app.open(p.endpoint, stays(p));
    await app.openChat("Fix it");
    const once = (words) => main().split(words).length === 2;
    p.missSave(id, { since: SINCE });
    await until("nothing saved", () => once(NOTHING));
    assert.doesNotMatch(main(), /could not (save|collect)|3:35/);
    p.missSave(id, { since: SINCE, reason: "too_many_files" });
    await until("the cause", () => once(because("too_many_files", NOTHING)));
    await app.open(p.endpoint, stays(p));
    await app.openChat("Fix it");
    await until("after a reload", () => once(because("too_many_files", NOTHING)));
    assert.ok(stop(), "the turn goes on");
    p.saveChanges(p.tasks.get(id));
    p.emit(id, "status", saved("running"));
    await until("taken back", () => !main().includes("No changed files"));
    p.missSave(id, { since: LATER });
    await until("a new loss", () => main().includes("could not save the changes made after"));
    assert.match(spaced(main()), /made after 3:50 PM\./);
    assert.ok(!main().includes("No changed files"));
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
    /** 10:00 UTC is 3:30 PM there. The task's own times are of its start. */
    const time = (id) => {
      const at = new Date(p.tasks.get(id).artifacts.at(-1).createdAt);
      return `${at.getHours() - 12}:${String(at.getMinutes()).padStart(2, "0")} PM`;
    };
    const refresh = async () => {
      await click($('[aria-label="Refresh cloud review"]'));
      await until("read again", () => !$('[aria-label="Refresh cloud review"]').disabled);
    };

    // Cut off by the end of its time: the last save is from before.
    const long = await p.start("Long work");
    p.saveChanges(p.tasks.get(long));
    p.endSandbox(long);
    let panel = await show(long, "Long work");
    const during = `Saved at ${time(long)}, before the agent had finished. Later changes may be missing.`;
    assert.ok(panel().includes(during), panel());
    assert.doesNotMatch(panel(), /after the agent|while the agent/);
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
      await until(end, () => panel().includes(`Saved at ${time(long)}, after the agent had finished.The task's`));
    }
    turn.completedAt = completedAt;

    // An earlier turn's, during it and after it.
    const two = await p.start("Two turns");
    await p.call("POST", `/tasks/${two}/messages`, { prompt: "More" });
    p.tasks.get(two).artifacts.pop();
    p.endSandbox(two);
    panel = await show(two, "Two turns");
    assert.ok(panel().includes(`Saved at ${time(two)}, after an earlier message. Later changes are not in it.`), panel());
    p.tasks.get(two).turns[0].completedAt = "2026-12-01T23:00:00.000Z";
    await refresh();
    await until("during", () => panel().includes(`Saved at ${time(two)}, before the agent had finished. Later changes may be missing.`));
  }));
