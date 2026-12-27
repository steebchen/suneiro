import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// Web: what a customer sees when a Cloud task asks to change a file, after a click on an answer, and when its time is up. One real app on the in-memory Phantom.
const app = await webApp({ width: 390, height: 844 });
const { s, act, actions, api, fake, until, text, $, button, click, doc, win } = app;
test.after(() => app.stop());
// Without a size the virtual transcript has no rows.
for (const [name, large, small] of [["offsetHeight", 5000, 40], ["offsetWidth", 390, 390]])
  Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, get() { return /overflow/.test(this.className) ? large : small; } });
/** How tall the change in a question is, and its box. */
const box = { content: 100, visible: 100 };
for (const [name, value] of [["scrollHeight", () => box.content], ["clientHeight", () => box.visible]])
  Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, get() { return this.hasAttribute("data-change") ? value() : 0; } });

const real = JSON.parse(readFileSync(new URL("./fixtures/edit-questions.json", import.meta.url), "utf8"));
const FILE = "/workspace/repo/cloud-check.md";
const OPTIONS = [
  { optionId: "approved", name: "Yes, proceed", kind: "allow_once" },
  { optionId: "approved-for-session", name: "Always", kind: "allow_always" },
  { optionId: "abort", name: "No, provide feedback", kind: "reject_once" },
];
const COMMAND = { toolCallId: "tc", kind: "execute", title: "npm view is-odd version", rawInput: { command: ["/bin/bash", "-lc", "npm view is-odd version"], reason: "May I look it up?" } };

let runs = 700;
const run = async (options, body) => {
  app.clearStorage();
  Object.assign(box, { content: 100, visible: 100 });
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), ...options });
  p.start = async (prompt) => {
    const response = await p.fetch(`${p.endpoint}/v1/tasks`, { method: "POST", headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify({ source: { repositoryId: fake.FAKE_REPO.id, revision: fake.REVISION }, agent: { family: "codex" }, prompt }) });
    return (await response.json()).task.id;
  };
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
/** An event of the task, at a time of its own if it matters. */
const tell = (p, id, type, payload, { at, turnId = null } = {}) => {
  const task = p.tasks.get(id);
  const seq = ++task.lastSeq;
  task.events.push({ schemaVersion: 1, id: `${id}-q${seq}`, taskId: id, seq, turnId, ts: new Date(at ?? Date.UTC(2026, 11, 1, 10, 5, seq)).toISOString(), type, payload });
};
const ask = (p, id, requestId, toolCall, options = OPTIONS) => {
  const request = { id: requestId, kind: "permission", version: 1, options, acpRequest: { toolCall } };
  p.tasks.get(id).pendingRequests.push(request);
  p.tasks.get(id).status = "waiting_for_input";
  tell(p, id, "permission", request, { turnId: "t" });
};
const main = () => text($("main"));
const view = () => s().views[app.sessionOf(s().selectedWorkspace)];
const question = () => $('main [aria-label="Permission request"]');
const answers = () => [...question().querySelectorAll("button")].filter((b) => OPTIONS.some((o) => o.name === text(b)));
const given = (p) => p.requests.filter((r) => r.path.endsWith("/answer")).map((r) => r.body.response.outcome.optionId);
const reload = async (p, title, net = stays(p)) => {
  await app.open(p.endpoint, net);
  await app.openChat(title);
};
/** A running task that asks about a command. */
const asked = async (p, net = stays(p)) => {
  const id = await p.start("Check the cloud");
  await reload(p, "Check the cloud", net);
  ask(p, id, "p1", COMMAND);
  await until("asked", () => question());
  return id;
};
const later = () => {
  let done;
  const promise = new Promise((r) => (done = r));
  return Object.assign(promise, { done });
};
/** The time limits set from now on; the test ends them itself. */
const limited = (t) => {
  const limits = [];
  t.mock.method(AbortSignal, "timeout", (ms) => {
    const limit = new AbortController();
    limits.push({ ms, end: () => limit.abort(new DOMException("It took too long", "TimeoutError")) });
    return limit.signal;
  });
  return limits;
};

// ---- An answer ----

test("a click on an answer shows at once, locks the others, and counts once", () =>
  run({ launch: () => "keeps-running" }, async (p) => {
    const id = await asked(p);
    p.answers.hold = later();
    assert.deepEqual(answers().map((b) => b.disabled), [false, false, false]);
    const [yes, always, no] = answers();
    // A double click, a click on another one, and the key that comes with it, all before anything is drawn.
    await act(async () => {
      for (const b of [yes, yes, always, no]) b.click();
      yes.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    assert.deepEqual(answers().map((b) => b.disabled), [true, true, true], "at once, before the cloud answers");
    assert.match(text(question().querySelector("[role=status]")), /You answered: Yes, proceed\. Working…/);
    assert.deepEqual(answers().map((b) => b.getAttribute("aria-pressed")), ["true", "false", "false"]);
    for (const b of answers()) await click(b);
    // The task as the cloud still has it: the question is open there, and stays answered here.
    await act(() => api.connectSession(app.sessionOf(s().selectedWorkspace)));
    assert.deepEqual(answers().map((b) => b.disabled), [true, true, true]);
    const { workspaceActivity } = await app.load("/src/lib/store.ts");
    assert.equal(workspaceActivity(s(), id), "running", "nobody is waited for");
    p.answers.hold.done();
    await until("answered", () => !question());
    assert.deepEqual(given(p), ["approved"]);
    assert.match(main(), /Working…/);
    assert.equal(s().toast, null);

    // The next question is a new one.
    p.answers.hold = undefined;
    ask(p, id, "p2", COMMAND);
    await until("asked again", () => question());
    assert.deepEqual(answers().map((b) => b.disabled), [false, false, false]);
    await click(button("No, provide feedback", question()));
    await until("answered", () => !question());
    assert.deepEqual(given(p), ["approved", "abort"]);
  }));

test("an answer that could not be sent says so and gives the buttons back", () =>
  run({ launch: () => "keeps-running" }, async (p) => {
    let down = false;
    const stream = stays(p);
    await asked(p, async (url, init) => {
      if (down && init?.method === "POST" && String(url).endsWith("/answer")) throw new TypeError("Failed to fetch");
      return stream(url, init);
    });
    const problem = () => text(question()?.querySelector("[data-answer-problem]"));
    p.answers.refuse = { status: 409, code: "request_expired" };
    await click(button("Yes, proceed", question()));
    await until("refused", () => problem());
    assert.match(problem(), /^Sending your answer failed\. This question is no longer pending/);
    assert.doesNotMatch(problem(), /internal|409/);
    assert.equal(question().querySelector("[data-answer-problem]").getAttribute("role"), "alert");
    assert.deepEqual(answers().map((b) => [b.disabled, b.getAttribute("aria-pressed")]), [[false, "false"], [false, "false"], [false, "false"]]);
    assert.doesNotMatch(text(question()), /You answered|Working…/);

    // No answer from the cloud: it may have arrived, and it doesn't say that it didn't.
    down = true;
    await click(button("Yes, proceed", question()));
    await until("lost", () => /didn't confirm/.test(problem() ?? ""));
    assert.match(problem(), /only one answer counts/);
    assert.deepEqual(answers().map((b) => b.disabled), [false, false, false]);

    down = false;
    await click(button("No, provide feedback", question()));
    await until("answered", () => !question());
    assert.equal(given(p).at(-1), "abort", "the user may choose another one then");
  }));

test("an answer that arrived although its reply was lost is not asked for again", () =>
  run({ launch: () => "keeps-running" }, async (p) => {
    await asked(p);
    p.answers.lose = true;
    p.answers.runner = false;
    await click(button("Yes, proceed", question()));
    await until("the cloud says that it is answered", () => !question());
    await app.settle(30);
    assert.ok(!question());
    assert.deepEqual(given(p), ["approved"]);
    assert.equal(s().toast, null, "nothing went wrong");
  }));

test("a question that was answered elsewhere goes away and says why", () =>
  run({ launch: () => "keeps-running" }, async (p) => {
    const id = await asked(p);
    // The page hasn't heard of it yet.
    p.tasks.get(id).pendingRequests = [];
    await click(button("Yes, proceed", question()));
    await until("gone", () => !question());
    assert.deepEqual(given(p), []);
    assert.match(s().toast.text, /no longer pending/);
  }));

test("an answer without a reply ends after 15 seconds and gives the buttons back", (t) =>
  run({ launch: () => "keeps-running" }, async (p) => {
    const stream = stays(p);
    const hung = [];
    let hangs = null;
    let arrives = false;
    const id = await asked(p, (url, init) => {
      if (new URL(url).pathname !== hangs) return stream(url, init);
      hung.push(init);
      if (arrives) void stream(url, init);
      return new Promise(() => {});
    });
    const limits = limited(t);
    const problem = () => text(question()?.querySelector("[data-answer-problem]"));
    const read = `/v1/tasks/${id}`;
    for (hangs of [read, `${read}/permissions/p1/answer`]) {
      await click(button("Yes, proceed", question()));
      await until("on its way", () => hung.length);
      assert.match(text(question()), /You answered: Yes, proceed\. Working…/);
      assert.deepEqual(limits.map((l) => l.ms), [15_000], "one limit from the click on");
      await act(async () => limits.pop().end());
      await until("given up", () => problem());
      assert.match(problem(), /^Suneiro Cloud didn't confirm your answer\..* only one answer counts\.$/);
      assert.deepEqual(answers().map((b) => b.disabled), [false, false, false]);
      assert.ok(hung.pop().signal.aborted, "nothing is sent later");
    }
    assert.deepEqual(given(p), []);

    // It arrives, only its reply doesn't: the cloud says that the question is answered.
    arrives = true;
    await click(button("Yes, proceed", question()));
    await until("answered", () => !question());
    await act(async () => limits.pop().end());
    await app.settle(30);
    assert.ok(!question());
    assert.deepEqual(given(p), ["approved"]);
    assert.equal(s().toast, null);
  }));

test("an answer that waits for a new sign-in token ends too, isn't sent later, and leaves the refresh alone", (t) =>
  run({ launch: () => "keeps-running" }, async (p) => {
    const stream = stays(p);
    const slow = later();
    let expired = null;
    let refresh = null;
    let holds = false;
    const id = await asked(p, async (url, init) => {
      const { pathname } = new URL(url);
      if (init?.signal?.aborted) throw init.signal.reason;
      if (pathname === expired) {
        expired = null;
        return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
      }
      if (holds && pathname.endsWith("/web-auth/refresh")) {
        refresh = init;
        await slow;
      }
      return stream(url, init);
    });
    const limits = limited(t);
    holds = true;
    expired = `/v1/tasks/${id}`;
    await click(button("Yes, proceed", question()));
    await until("on its way", () => refresh);
    await act(async () => limits.pop()?.end());
    await until("given up", () => /didn't confirm/.test(text(question()) ?? ""));
    assert.ok(!refresh.signal, "a refresh that is cut off can end the session");
    slow.done();
    await app.settle(30);
    assert.deepEqual(given(p), []);
    await click(button("No, provide feedback", question()));
    await until("answered", () => !question());
    assert.deepEqual(given(p), ["abort"]);
  }));

test("a reload in between invents no answer and asks no answered question again", () =>
  run({ launch: () => "keeps-running" }, async (p) => {
    const stream = stays(p);
    const never = new Promise(() => {});
    const id = await asked(p, (url, init) => (init?.method === "POST" && String(url).endsWith("/answer") ? never : stream(url, init)));
    await click(button("Yes, proceed", question()));
    assert.match(text(question()), /You answered: Yes, proceed/);
    // It never left: the question is open.
    await reload(p, "Check the cloud");
    await until("asked again", () => question());
    assert.deepEqual(answers().map((b) => b.disabled), [false, false, false]);
    assert.doesNotMatch(text(question()), /You answered|Working…/);
    assert.deepEqual(given(p), []);

    // It arrived, and the runner hasn't taken it yet.
    p.answers.runner = false;
    await click(button("Yes, proceed", question()));
    await until("answered", () => !question());
    assert.equal(p.tasks.get(id).status, "waiting_for_input");
    await reload(p, "Check the cloud");
    await app.settle(30);
    assert.ok(!question(), "the cloud has the answer");
    assert.match(main(), /Working…/);
    assert.deepEqual(given(p), ["approved"]);
  }));

test("a read of the task from before the answer doesn't bring the question back", () =>
  run({ launch: () => "keeps-running" }, async (p) => {
    const stream = stays(p);
    const slow = later();
    let id;
    let hold = false;
    id = await asked(p, async (url, init) => {
      const response = await stream(url, init);
      if (!hold || (init?.method ?? "GET") !== "GET" || new URL(url).pathname !== `/v1/tasks/${id}`) return response;
      hold = false;
      await slow;
      return response;
    });
    hold = true;
    const reading = api.connectSession(app.sessionOf(s().selectedWorkspace));
    await until("on its way", () => !hold);
    await click(button("Yes, proceed", question()));
    await until("answered", () => !question());
    slow.done();
    await act(() => reading);
    await app.settle(30);
    assert.ok(!question());
    assert.deepEqual(given(p), ["approved"]);
  }));

// ---- A question about a file ----

const change = () => question()?.querySelector("[data-change]");
const lines = () => [...change().querySelectorAll("[data-line]")].map((el) => `${el.dataset.line === "add" ? "+" : el.dataset.line === "del" ? "-" : el.dataset.line === "ctx" ? " " : "~"}${el.querySelector("[data-text]").textContent}`);

test("a question about a file edit shows what will be written", () =>
  run({ launch: () => "keeps-running" }, async (p) => {
    const id = await p.start("Check the cloud");
    await reload(p, "Check the cloud");
    ask(p, id, "p1", real.create, real.options);
    await until("asked", () => change());
    assert.equal(text(question().querySelector("[role=alert]")), "May the agent write this file?");
    assert.ok(text(change()).includes(FILE), "the whole path");
    assert.match(text(change()), /Whole file.*\+3/);
    assert.deepEqual(lines(), ["+Cloud check", "+Created on 2026-12-24", "+Workspace verification"]);
    // Nothing runs off the side of a phone, and the keyboard can scroll it.
    for (const el of change().querySelectorAll("[data-text]")) assert.match(el.className, /whitespace-pre-wrap.*wrap-anywhere/);
    assert.equal(change().getAttribute("tabindex"), "0");
    assert.doesNotMatch(text(question()), /Not all of|call_1|started_at/);
    await click(button("Yes", question()));
    await until("answered", () => !question());

    ask(p, id, "p2", real.change, real.options);
    await until("asked", () => change());
    assert.equal(text(question().querySelector("[role=alert]")), "May the agent change this file?");
    assert.match(text(change()), /\+1 ?−1/);
    assert.doesNotMatch(text(change()), /already exists/);
    assert.deepEqual(lines(), ["~@@ -1,3 +1,3 @@", " Cloud check", "-Created on 2026-12-24", "+second message works", " Workspace verification"]);
    assert.deepEqual([...question().querySelectorAll("button")].map(text), ["Yes", "No, provide feedback"]);
  }));

for (const [form, toolCall] of [
  ["Claude's write without the old text", { toolCallId: "tc", kind: "edit", title: `Write ${FILE}`, rawInput: { file_path: FILE, content: "one\ntwo\n" }, content: [{ type: "diff", path: FILE, oldText: null, newText: "one\ntwo\n" }], locations: [{ path: FILE }] }],
  ["Codex's add", { toolCallId: "tc", kind: "edit", title: `Edit ${FILE}`, rawInput: { changes: { [FILE]: { type: "add", content: "one\ntwo\n" } } } }],
])
  test(`a file that is written whole isn't called new, because it may exist: ${form}`, () =>
    run({ launch: () => "keeps-running" }, async (p) => {
      const id = await p.start("Check the cloud");
      await reload(p, "Check the cloud");
      ask(p, id, "p1", toolCall);
      await until("asked", () => change());
      assert.equal(text(question().querySelector("[role=alert]")), "May the agent write this file?");
      assert.match(text(change()), /^Whole file.*If this file already exists, its content is replaced\./);
      assert.doesNotMatch(text(question()), /\bnew\b|\bcreate/i);
      assert.deepEqual(lines(), ["+one", "+two"]);
    }));

test("a file that is renamed and changed is shown once", async () => {
  const { editPermission } = await app.load("/src/lib/editPermission.ts");
  const changes = { "/repo/a.txt": { type: "update", unified_diff: "@@ -1 +1 @@\n-x\n+y\n", move_path: "/repo/b.txt" } };
  const moved = { type: "diff", path: "/repo/b.txt", oldText: "x\n", newText: "y\n" };
  const read = (...content) => editPermission({ toolCallId: "tc", kind: "edit", title: "Edit", rawInput: { changes }, content });
  const files = (request) => request.files.map((f) => [f.path, f.to]);
  assert.deepEqual(files(read(moved)), [["/repo/a.txt", "/repo/b.txt"]]);
  assert.equal(read(moved).question, "May the agent change this file?");
  assert.deepEqual(files(read(moved, { ...moved, path: "/repo/c.txt" })), [["/repo/a.txt", "/repo/b.txt"], ["/repo/c.txt", null]], "another file stays");
});

test("a change that isn't all in view says so, and one click shows the whole", () =>
  run({ launch: () => "keeps-running" }, async (p) => {
    const id = await p.start("Check the cloud");
    await reload(p, "Check the cloud");
    const content = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\n");
    const toolCall = { toolCallId: "tc", kind: "edit", title: "Edit", rawInput: { changes: { "a.txt": { type: "add", content }, "z/last.txt": { type: "delete", content: "gone\n" } } } };
    ask(p, id, "p1", toolCall);
    await until("asked", () => change());
    assert.equal(text(question().querySelector("[role=alert]")), "May the agent change these 2 files?");
    assert.match(text(question()), /Not all of the change is visible here\./, "lines that aren't drawn count, too");
    assert.ok(change().querySelectorAll("[data-line]").length < 1000);
    assert.match(change().className, /max-h/);
    await click(button("Show the whole change", question()));
    assert.equal(change().querySelectorAll("[data-line]").length, 5002);
    assert.ok(lines().includes("+line 4999") && lines().includes("-gone") && lines().includes("~No newline at the end of the file"));
    assert.match(text(change()), /z\/last\.txt/);
    assert.doesNotMatch(change().className, /max-h/);
    assert.doesNotMatch(text(question()), /Not all of/);
    await click(button("Yes, proceed", question()));
    await until("answered", () => !question());

    // Short, but the box is shorter.
    Object.assign(box, { content: 900, visible: 200 });
    ask(p, id, "p2", real.create);
    await until("asked", () => change());
    assert.match(text(question()), /Not all of the change is visible here\./);
    box.visible = 900;
    await click(button("Show the whole change", question()));
    assert.doesNotMatch(text(question()), /Not all of/);
  }));

test("a request without the content says that it is missing", () =>
  run({ launch: () => "keeps-running" }, async (p) => {
    const id = await p.start("Check the cloud");
    await reload(p, "Check the cloud");
    for (const [requestId, toolCall] of [
      ["p1", { toolCallId: "tc", kind: "edit", title: `Edit ${FILE}` }],
      ["p2", { toolCallId: "tc", kind: "edit", title: `Edit ${FILE}`, locations: [{ path: FILE }], rawInput: { changes: {} } }],
      ["p3", { toolCallId: "tc", kind: "edit", title: `Edit ${FILE}`, rawInput: { changes: { [FILE]: { type: "update", unified_diff: "", move_path: null } } } }],
    ]) {
      ask(p, id, requestId, toolCall);
      await until(requestId, () => question());
      assert.ok(text(question()).includes(FILE), requestId);
      assert.match(text(question()), /This request doesn't say what will be written\./, requestId);
      assert.deepEqual(answers().map((b) => b.disabled), [false, false, false], "the user can still decide");
      await click(button("No, provide feedback", question()));
      await until("answered", () => !question());
    }
  }));

test("nothing in a request about files is left out without a word", async () => {
  const { editPermission } = await app.load("/src/lib/editPermission.ts");
  const read = (rawInput, more = {}) => editPermission({ toolCallId: "tc", kind: "edit", title: "Edit", rawInput, ...more });
  const file = (changes) => read({ changes }).files;
  const drawn = ({ lines }) => lines?.map((l) => `${{ add: "+", del: "-", ctx: " ", gap: "~" }[l.type]}${l.text}`) ?? null;

  assert.deepEqual(file({ a: { type: "update", unified_diff: "@@ -1 +1 @@\n-x\n+y\n\\ No newline at end of file\n", move_path: "b" } }).map((f) => [f.path, f.to, f.kind, drawn(f)]), [["a", "b", "edit", ["~@@ -1 +1 @@", "-x", "+y", "~No newline at end of file"]]]);
  assert.deepEqual(file({ a: { type: "update", unified_diff: "", move_path: "b" } }).map((f) => [f.to, drawn(f)]), [["b", []]], "only moved");
  assert.deepEqual(file({ a: { type: "add", content: "" } }).map(drawn), [[]], "an empty file is no missing content");
  assert.deepEqual(file({ a: { type: "add", content: "x\n\n" } }).map(drawn), [["+x", "+"]]);
  assert.deepEqual(file({ a: { type: "delete", content: "x" } }).map((f) => [f.kind, drawn(f)]), [["delete", ["-x", "~No newline at the end of the file"]]]);
  // A kind of change this app doesn't know, or an unknown word in one it does.
  assert.match(drawn(file({ a: { type: "link", target: "/etc/passwd" } })[0]).join("\n"), /\/etc\/passwd/);
  assert.deepEqual(read({ changes: { a: { type: "add", content: "x\n", mode: "0777" } } }).more, [["a: mode", "0777"]]);
  // Characters that hide or reorder text are drawn as what they are.
  assert.deepEqual(file({ "a\u202Etxt": { type: "add", content: "x\u200B\ny\r\n" } }).map((f) => [f.path, drawn(f)]), [["a⟨U+202E⟩txt", ["+x⟨U+200B⟩", "+y⟨U+000D⟩"]]]);
  // What the adapter shows and Codex's own list doesn't name is still there.
  assert.deepEqual(read({ changes: { a: { type: "add", content: "x\n" } } }, { content: [{ type: "diff", path: "a", newText: "x\n" }, { type: "diff", path: "b", oldText: "1\n2\n", newText: "1\n3\n" }] }).files.map((f) => [f.path, drawn(f)]), [["a", ["+x"]], ["b", [" 1", "-2", "+3"]]]);
  // A right for more than this change.
  assert.deepEqual(read({ changes: { a: { type: "add", content: "x\n" } }, reason: "Need it", grant_root: "/workspace" }).more, [["Also asks to write in this folder for the rest of the session", "/workspace"]]);
  assert.equal(read({ changes: { a: { type: "add", content: "x\n" } }, reason: "Need it" }).question, "Need it");
  // Claude: the words of its own tools are in the diff, "everywhere" is not.
  const claude = (input) => read(input, { title: "Edit src/a.ts", content: [{ type: "diff", path: "/repo/src/a.ts", oldText: "one", newText: "two" }] });
  assert.deepEqual(claude({ file_path: "/repo/src/a.ts", old_string: "one", new_string: "two", replace_all: false }).more, []);
  assert.deepEqual(claude({ file_path: "/repo/src/a.ts", old_string: "one", new_string: "two", replace_all: true }).more, [["replace_all", "true"]]);
  assert.equal(claude({}).question, "Edit src/a.ts", "a title that says more than the paths stays");
  assert.deepEqual(read({}, { content: [{ type: "content", content: { type: "text", text: "Why" } }, { type: "terminal", terminalId: "t1" }] }).more, [["content", '{"type":"terminal","terminalId":"t1"}']]);

  // Not about a file.
  for (const other of [COMMAND, { kind: "switch_mode", rawInput: { plan: "1. Do it" } }, { title: "Run tests" }, null]) assert.equal(editPermission(other), null);
});

// ---- Why the task ended ----

const OVER = "This task is finished, and its cloud workspace has ended. To go on, start a new task.";
const LIMIT = "This task reached its time limit of 10 minutes, and its cloud workspace has ended. To go on, start a new task.";
const CUT = "This task reached its time limit of 10 minutes before the agent was done, so it was stopped. Your message was not sent again.";
const STOPPED = "The cloud workspace for this task stopped, or never started. Your message was not sent again.";
const TOO_MUCH = "This task stopped because one turn produced more output than Suneiro Cloud can store. Its work up to then may be incomplete. Start a new task, and ask for shorter output or smaller steps.";
/** Each step is one the cloud reported in this order, so many seconds before the task's time was up. */
const RELEASED = (status, before) => ["status", { status, reason: "sandbox_released" }, before];
const EXPIRED = (status) => ["status", { status, reason: "execution_allocation_expired" }, -45];
for (const [what, launch, steps, status, expected] of [
  // As in the real task: 13.7 and 3.5 seconds before the end, and 45 seconds after it.
  ["the time limit stopped the runner", undefined, [["status", { status: "idle", reason: "runner_stopped" }, 13.7], RELEASED("idle", 3.5), EXPIRED("idle")], "idle", LIMIT],
  ["a runner's clock is a little ahead", undefined, [["status", { status: "idle", reason: "runner_stopped" }, 17], RELEASED("idle", 5), EXPIRED("idle")], "idle", LIMIT],
  ["a runner stopped early", undefined, [["status", { status: "idle", reason: "runner_stopped" }, 300], RELEASED("idle", 290), EXPIRED("idle")], "idle", OVER],
  ["the time limit cut a turn off", "keeps-running", [["interrupted", { code: "runner_stopped", message: "raw" }, 13.7, "t"], EXPIRED("interrupted")], "interrupted", CUT],
  ["a runner stopped early in a turn", "keeps-running", [["interrupted", { code: "runner_stopped", message: "raw" }, 300, "t"], RELEASED("interrupted", 290), EXPIRED("interrupted")], "interrupted", STOPPED],
  ["one turn had too much output", "keeps-running", [["interrupted", { code: "turn_log_limit", message: "raw" }, 300, "t"], RELEASED("interrupted", 290)], "interrupted", TOO_MUCH],
  ["one turn had too much output just before the time limit", "keeps-running", [["interrupted", { code: "turn_log_limit", message: "raw" }, 5, "t"], RELEASED("interrupted", 2)], "interrupted", TOO_MUCH],
  ["the user stopped the task", "keeps-running", [["cancelled", { stopReason: "cancelled" }, 40, "t"], RELEASED("cancelled", 12), EXPIRED("cancelled")], "cancelled", OVER],
  ["its connection was removed", undefined, [["status", { status: "interrupted", reason: "connection_revoked" }, 10], RELEASED("interrupted", 5), EXPIRED("interrupted")], "interrupted", "The provider connection this task used was removed, so the task was stopped."],
])
  test(`the end of a task names its real reason: ${what}`, () =>
    run({ limits: { maxExecutionSeconds: 600 }, launch: () => launch }, async (p) => {
      const id = await p.start("Greet by name");
      const task = p.tasks.get(id);
      const end = Date.parse(task.createdAt) + 600_000;
      task.executionExpiresAt = end;
      await reload(p, "Greet by name");
      const step = ([type, payload, before, turnId]) => {
        tell(p, id, type, payload, { at: end - before * 1000, turnId });
        if (type !== "status") task.turns.at(-1).outcome = type;
        task.status = type === "status" ? payload.status : type;
        if (payload.reason && payload.reason !== "sandbox_released") task.availabilityReason = payload.reason;
        if (payload.code === "turn_log_limit") task.availabilityReason = payload.code;
      };
      const says = () => view().transcript.items.filter((it) => it.kind === "error").map((it) => it.text);
      for (const each of steps.slice(0, -1)) step(each);
      await until("its end", () => says().length > 0);
      await app.settle(20);
      step(steps.at(-1));
      assert.equal(task.status, status);
      await until(`${what}, live: ${says()}`, () => says().includes(expected));
      for (const when of ["live", "after a reload", "with the chat list alone"]) {
        await app.settle(30);
        assert.deepEqual(says(), [expected], `${what}, ${when}: said once`);
        assert.ok(main().includes(expected.replace(/ To go on, start a new task\.$/, "")), when);
        await reload(p, "Greet by name", when === "live" ? stays(p) : p.fetch);
        await until("read again", () => says().length > 0);
      }
    }));
