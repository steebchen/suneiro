import assert from "node:assert/strict";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// Web: tasks that a schedule started stand apart from the lists, and what Root says about schedules. The service's part is steebchen/phantom#193, #194 and #196.
const app = await webApp({ width: 1280, height: 900 });
const { s, act, actions, fake, settle, until, text, $, button, click, doc, win } = app;
const schedule = await app.load("/src/lib/schedule.ts");
const { rootStep, noteWords, isAutomatic } = await app.load("/src/lib/root.ts");
const { EventLog } = await app.load("/src/lib/phantomEvents.ts");
const { RootRequestCard, NoteRow, SchedulePausedRow, FromScheduleMessage } = await app.load("/src/components/RootChat.tsx");
const { api } = await app.load("/src/lib/api.ts");
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
test.after(() => app.stop());

const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const CI = { id: "s1", runId: "r1", name: "Failing CI" };
let runs = 7100;
/** `tasks`: prompt -> its mark. Every request of the app is in `asked`. */
const run = async ({ tasks = {}, asking = [], refuseZone = false, ...options }, body) => {
  app.clearStorage();
  schedule.useScheduledShown.setState({ shown: false });
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), features: { schedules: true }, limits: { schedules: { failuresInARow: 4, awayDays: 21 } }, launch: ({ prompt }) => /^(keeps-running):/.exec(prompt)?.[1], ...options });
  const asked = [];
  const fetch = async (url, init = {}) => {
    const { pathname: path } = new URL(String(url));
    asked.push({ method: (init.method ?? "GET").toUpperCase(), path, body: init.body });
    return refuseZone && path === "/v1/settings" ? Response.json({ error: { code: "validation_error", message: "Invalid request" } }, { status: 400 }) : p.fetch(url, init);
  };
  const ids = {};
  for (const [prompt, mark] of Object.entries(tasks)) {
    const answer = await p.fetch(`${p.endpoint}/v1/tasks`, { method: "POST", headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify({ source: { repositoryId: fake.FAKE_REPO.id, revision: fake.REVISION }, agent: { family: "claude" }, prompt }) });
    const { task } = await answer.json();
    assert.ok(task?.id, prompt);
    ids[prompt] = task.id;
    if (mark) p.tasks.get(task.id).schedule = mark;
    if (asking.includes(prompt)) p.ask(task.id, "question", `ask-${task.id}`);
  }
  try {
    await app.open(p.endpoint, fetch);
    await until("the tasks", () => s().workspaces.length === Object.keys(tasks).length);
    await body({ p, ids, asked, reload: async () => { await app.close(); await app.open(p.endpoint, fetch); await until("the tasks", () => s().workspaces.length === Object.keys(tasks).length); } });
  } finally {
    await app.close();
  }
};
const aside = () => $("aside");
const line = (within = aside()) => within.querySelector("[data-scheduled-tasks] > button");
/** The titles of the rows that a selector finds. */
const inRepos = () => [...aside().querySelectorAll("[data-repo-id] [role=button]")].map(text);
const apart = () => [...aside().querySelectorAll("[data-scheduled-tasks] [role=button]")];
const has = (rows, title) => rows.some((row) => row.includes(title));
const count = () => text(button("Tasks", aside()) ?? [...aside().querySelectorAll("button")].find((b) => /^Tasks/.test(text(b))));
const key = (name) => act(async () => void win.dispatchEvent(new win.KeyboardEvent("keydown", { key: name, metaKey: true, bubbles: true, cancelable: true })));

test("tasks of schedules stand apart in the sidebar and under Tasks, with their numbers and keys", () =>
  run({ tasks: { "Mine first": null, "Run one": CI, "Mine second": null, "Run two": { ...CI, runId: "r2" } } }, async ({ reload, asked }) => {
    assert.ok(has(inRepos(), "Mine first") && has(inRepos(), "Mine second"));
    assert.ok(!has(inRepos(), "Run"), inRepos().join(" | "));
    assert.equal(count(), "Tasks2");
    assert.equal(text(line()), "2 tasks from schedules");
    assert.equal(line().getAttribute("aria-expanded"), "false");
    assert.equal(apart().length, 0);
    // The keys only count what stands in the list.
    const shown = inRepos().map((row) => /Mine (first|second)/.exec(row)[0]);
    await key("2");
    assert.equal(s().workspaces.find((w) => w.id === s().selectedWorkspace).title, shown[1]);
    const before = s().selectedWorkspace;
    await key("3");
    assert.equal(s().selectedWorkspace, before);

    await click(line());
    assert.deepEqual(apart().map((row) => /Run (one|two)/.exec(text(row))[0]), ["Run two", "Run one"], "newest first");
    assert.ok(apart().every((row) => row.querySelector("[aria-label='Started by a schedule']")));
    await reload();
    assert.equal(apart().length, 2, "the choice stays on this device");

    await act(async () => actions.openHome());
    const main = () => $("main");
    await until("the page", () => line(main()));
    assert.match(text(main()), /Active 2/);
    assert.equal(text(line(main())), "2 tasks from schedules");
    assert.match(text(main().querySelector("[data-scheduled-tasks]")), /Run two.*Run one/);
    await click(line(main()));
    assert.doesNotMatch(text(main()), /Run (one|two)/);
    // A search finds them all.
    const search = main().querySelector("input[placeholder=Search]");
    await act(async () => {
      Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value").set.call(search, "run one");
      search.dispatchEvent(new win.Event("input", { bubbles: true }));
    });
    assert.match(text(main()), /Run one/);
    assert.deepEqual(asked.filter((x) => /^\/v1\/tasks\/[^/]+$/.test(x.path) && x.method === "GET" && !s().views[x.path.split("/").at(-1)]), [], "no task is asked for one by one");
  }));

test("one that asks something, and one that the user did something with, stand in the list by themselves", () =>
  run({ asking: ["Asking run"], tasks: { "Mine": null, "Quiet run": CI, "Asking run": { ...CI, runId: "r2" }, "Kept run": { ...CI, runId: "r3", kept: true } } }, async ({ p, ids }) => {
    assert.ok(has(inRepos(), "Kept run") && has(inRepos(), "Asking run"), inRepos().join(" | "));
    assert.equal(text(line()), "1 task from schedules");
    // The user writes in it on another device.
    p.tasks.get(ids["Quiet run"]).schedule = { ...CI, kept: true };
    await app.look();
    await until("in the list", () => has(inRepos(), "Quiet run"));
    assert.equal(line(), null);
  }));

test("one that works is counted in the line, and is still opened by its address", () =>
  run({ tasks: { "Mine": null, "keeps-running: Long run": CI } }, async ({ ids }) => {
    await until("working", () => text(line()) === "1 task from schedules · 1 working");
    await act(async () => actions.selectWorkspace(ids["keeps-running: Long run"]));
    await until("open", () => s().selectedWorkspace === ids["keeps-running: Long run"] && $("[data-composer]"));
    assert.ok(!has(inRepos(), "Long run"));
  }));

test("a cloud without schedules: nothing is shown and nothing asked", () =>
  run({ features: {}, limits: {}, tasks: { "Mine": null } }, async ({ asked }) => {
    assert.equal(line(), null);
    assert.equal(count(), "Tasks1");
    assert.equal(s().scheduleLimits, null);
    await settle(20);
    assert.deepEqual(asked.filter((x) => x.path === "/v1/settings"), []);
  }));

test("the time zone is said once per start, only when the cloud has another one, and a refusal shows nothing", async () => {
  const zones = (asked) => asked.filter((x) => x.path === "/v1/settings").map((x) => [x.method, JSON.parse(x.body)]);
  await run({ timeZone: "Antarctica/Troll" }, async ({ asked, reload }) => {
    await until("said", () => zones(asked).length);
    assert.deepEqual(zones(asked), [["PATCH", { timeZone: ZONE }]]);
    await app.look();
    await act(() => actions.loadCloudCatalogs(true));
    await reload();
    await settle(20);
    assert.equal(zones(asked).length, 1);
  });
  await run({ timeZone: ZONE }, async ({ asked }) => {
    await settle(20);
    assert.deepEqual(zones(asked), []);
  });
  await run({ refuseZone: true }, async ({ asked }) => {
    await until("said", () => zones(asked).length);
    await app.look();
    await settle(20);
    assert.equal(zones(asked).length, 1, "the next start tries again");
    assert.equal(s().toast, null);
  });
});

test("a run's first line for the agent is not shown, and nothing else is mistaken for it", () => {
  const LINE = "[Scheduled] Started by a schedule of the user. Nobody is watching: do not ask questions.";
  assert.equal(schedule.scheduledPrompt(`${LINE}\n\nCheck the CI.\n\nThen say why.`), "Check the CI.\n\nThen say why.");
  for (const own of ["Check [Scheduled] runs", "[Scheduled] jobs\nfail, why?", "[Scheduled]\n\nx", ""]) assert.equal(schedule.scheduledPrompt(own), null, own);
  assert.ok(isAutomatic(`${LINE}\n\nCheck the CI.`), "not offered again in the text box");
});

// ---- Root ----

const draw = async (element, body) => {
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const ui = createRoot(container);
  try {
    await act(async () => ui.render(element));
    await body(container);
  } finally {
    await act(async () => ui.unmount());
    container.remove();
  }
};
const PROMPT = `Check the failing CI runs.\n\n**Say** <b>which</b> test fails.\nTask: not a new line of the card.\n${"x".repeat(16_000)}\nLast line.`;
const NEXT = ["2026-12-30T08:00:00.000Z", "2026-12-31T08:00:00.000Z", "2027-01-01T08:00:00.000Z"];
const SAYS = ["Each run starts a task without asking you again and uses your plan. A run works for at most 45 minutes.", "It goes on when you are signed out, until you pause or delete it, or until you haven't opened Suneiro for 21 days.", "While a run works, you can't start another task."];
const card = (more = {}, lines = []) => ({
  verb: "schedule a task", reason: "You asked for it.", project: "octo/hello", chat: "", question: "", chatId: null, workspaceId: null,
  text: [...SAYS, "Name: Failing CI", "When: every weekday at 09:00 (Europe/Vienna)", "Next: Wed 30 Dec, 09:00", "Until: 31 January 2027", ...lines, "Each run: a new task", `Task: ${PROMPT}`].join("\n"),
  schedule: { name: "Failing CI", words: "Every weekday at 09:00", timeZone: "Europe/Vienna", next: NEXT, until: "2027-01-31", run: { kind: "new" }, runMinutes: 45, ...more },
});
const table = (el) => Object.fromEntries([...el.querySelectorAll("dl[aria-label=Schedule] dt")].map((dt) => [text(dt), text(dt.nextElementSibling)]));

test("Root's card about a schedule: what it allows, a table, and the whole prompt as plain text", async () => {
  await draw(createElement(RootRequestCard, { question: { requestId: "q" }, request: card({}, ["Computer: large"]) }), async (el) => {
    for (const said of SAYS) assert.ok(text(el).includes(said), said);
    const shown = table(el);
    assert.deepEqual(Object.keys(shown), ["Name", "When", "Next", "Until", "Computer", "Each run"], "no line of the service is missing");
    assert.equal(shown.When, "every weekday at 09:00 (Europe/Vienna)");
    assert.equal(shown.Next.split(" · ").length, 3);
    assert.ok(shown.Next.endsWith(`(${ZONE})`), shown.Next);
    assert.equal(shown["Each run"], "a new task, at most 45 minutes");
    assert.equal(el.querySelector("[aria-label=Task]").textContent, PROMPT, "to its last line, not formatted");
  });
  await draw(createElement(RootRequestCard, { question: { requestId: "q" }, request: card({ next: ["soon"] }) }), async (el) => assert.equal(table(el).Next, "Wed 30 Dec, 09:00", "the service's own words"));
});

test("a card without the field, and one in a form this app doesn't know, show the whole text", async () => {
  const { schedule: field, ...old } = card();
  for (const request of [old, { ...old, schedule: field, text: "Something new\nTask: x" }, { ...old, schedule: field, text: "Name: A\n<odd>\nTask: x" }])
    await draw(createElement(RootRequestCard, { question: { requestId: "q" }, request }), async (el) => {
      assert.equal(el.querySelector("dl[aria-label=Schedule]"), null);
      assert.equal(el.querySelector("[aria-label=Text]").textContent, request.text);
    });
});

test("Allow on such a card sends what it sends on every card", async () => {
  const real = api.answerQuestion;
  const sent = [];
  api.answerQuestion = async (...args) => void sent.push(args);
  try {
    await draw(createElement(RootRequestCard, { question: { requestId: "q" }, request: card() }), async (el) => {
      await click(button("Allow", el));
      await until("sent", () => sent.length);
    });
    assert.deepEqual(sent, [["root", "q", { action: "accept", content: { decision: "allow" } }]]);
  } finally {
    api.answerQuestion = real;
  }
});

test("Root's rows about schedules are in words", () => {
  const step = (tool, out, input = {}, status = "completed") => {
    const { label, detail, tone } = rootStep({ title: `mcp__suneiro-root__${tool}`, status, rawInput: input, content: [{ type: "content", content: { type: "text", text: typeof out === "string" ? out : JSON.stringify(out) } }] });
    return [label, detail, tone];
  };
  for (const [tool, done, label] of [
    ["schedule_task", "scheduled", "Scheduled"], ["change_schedule", "schedule changed", "Changed the schedule"], ["set_schedule", "schedule paused", "Paused the schedule"],
    ["set_schedule", "schedule resumed", "Resumed the schedule"], ["set_schedule", "run requested", "Started a run"], ["set_schedule", "schedule deleted", "Deleted the schedule"],
  ])
    assert.deepEqual(step(tool, { done, executed: true, name: "Failing CI" }), [label, "Failing CI", "done"]);
  assert.deepEqual(step("list_schedules", { total: 3, schedules: [] }), ["Looked at your schedules (3)", null, "read"]);
  assert.equal(step("schedule_task", "no", {}, "failed")[0], "Didn't schedule it");
  for (const tool of ["change_schedule", "set_schedule"]) assert.equal(step(tool, "no", {}, "failed")[0], "Didn't change the schedule");
});

const NOTE = { noteId: "n1", chatId: "t1", project: "octo/hello", title: "Failing CI", kind: "finished", text: "2 tests fail. See https://example.com/run" };
const rootEvents = (type, payload, root = true) => new EventLog("t", "root", () => ({ root })).append([{ schemaVersion: 1, id: "e1", taskId: "t", seq: 1, turnId: null, ts: "2026-12-01T10:00:00.000Z", type, payload }]);

test("what a run wrote for the user names its schedule, as plain text without a link", async () => {
  const [{ note }] = rootEvents("note", { ...NOTE, schedule: { id: "s1", name: "Failing CI" } });
  assert.deepEqual(note.schedule, { id: "s1", name: "Failing CI" });
  assert.deepEqual(noteWords(note), { chat: "From the schedule Failing CI", says: "", text: NOTE.text });
  await draw(createElement(NoteRow, { note }), async (el) => {
    assert.equal(text(el.querySelector("p")), "From the schedule Failing CI");
    assert.equal(el.querySelector("a"), null);
    assert.equal(el.querySelector("button[title^='Open this task']"), null);
    assert.match(text(el), /Task unavailable/);
  });
  for (const odd of [null, "s1", {}, { id: "s1" }, { id: 1, name: "x" }, { id: "s1", name: " " }]) assert.equal(rootEvents("note", { ...NOTE, schedule: odd })[0].note.schedule, undefined);
});

test("a schedule that paused itself says why, with the cloud's numbers, also for a reason this app doesn't know", async () => {
  const paused = async (code, chatId, limits = { failuresInARow: 4, awayDays: 21 }) => {
    let said;
    await act(async () => app.useStore.setState({ scheduleLimits: limits }));
    const [event] = rootEvents("schedule_paused", { scheduleId: "s1", name: "Failing CI", code, ...(chatId ? { chatId } : {}) });
    assert.equal(event.type, "rootSchedulePaused");
    await draw(createElement(SchedulePausedRow, { schedule: event.schedule }), async (el) => (said = text(el)));
    return said;
  };
  assert.equal(await paused("failing", "t1"), "The schedule Failing CI paused after 4 failed runs. Look at the last one.");
  await run({ tasks: { "Run one": CI } }, async ({ ids }) => {
    const chatId = ids["Run one"];
    assert.match(await paused("failing", chatId), /Open the task$/);
    await draw(createElement(NoteRow, { note: { ...NOTE, chatId, schedule: CI } }), async (el) => {
      assert.ok(el.querySelector("button[title^='Open this task']"));
    });
  });
  assert.equal(await paused("owner_away"), "The schedule Failing CI paused because you haven't opened Suneiro for 21 days.");
  assert.equal(await paused("failing", null, null), "The schedule Failing CI paused after failed runs. Look at the last one.");
  for (const code of ["plan_ended", "repository_unavailable", "model_unavailable", "task_gone", "storage_full"]) assert.match(await paused(code), /paused because .+\.$/, code);
  for (const code of ["toString", "something_new", ""]) assert.equal(await paused(code), "The schedule Failing CI paused.", code);
  assert.equal(rootEvents("schedule_paused", { name: "x" })[0].type, "cloudIgnored");
  assert.equal(rootEvents("schedule_paused", { scheduleId: "s1", name: "x", code: "failing" }, false)[0].type, "cloudIgnored", "only in Root's chat");
});

test("a run's message names the schedule above the prompt", () =>
  run({ tasks: { "Run one": CI } }, async ({ ids }) => {
    await draw(createElement(FromScheduleMessage, { sessionId: ids["Run one"], text: "Check **the** CI." }), async (el) => assert.equal(text(el), "Started by the schedule Failing CICheck **the** CI."));
    await draw(createElement(FromScheduleMessage, { sessionId: "elsewhere", text: "Go." }), async (el) => assert.equal(text(el), "Started by a scheduleGo."));
  }));
