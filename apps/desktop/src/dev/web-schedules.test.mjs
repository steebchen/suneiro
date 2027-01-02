import assert from "node:assert/strict";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// Web: the page of schedules, against a small stand-in for `/v1/schedules` (steebchen/phantom#193): see them, make, change, pause, start and delete one.
const app = await webApp({ width: 1280, height: 900 });
const { s, act, actions, fake, settle, until, text, $, click, doc, win } = app;
const { runWords, pausedWords, scheduleProblem } = await app.load("/src/lib/web/schedules.ts");
const { placeOf, pathOf } = await app.load("/src/lib/web/address.ts");
test.after(() => app.stop());

const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const LIMITS = { kept: 20, runsPerDay: 10, minMinutes: 60, runMinutes: 45, runRequests: 90, places: 2, waitMinutes: 120, awayDays: 21, failuresInARow: 4 };
const NEXT = ["2027-01-04T08:00:00.000Z", "2027-01-05T08:00:00.000Z", "2027-01-06T08:00:00.000Z"];
const refuse = (status, code, details) => Response.json({ error: { code, message: "internal words", details } }, { status });
let runs = 8200;

/** `r.kept`: the schedules the service has. `r.on`: what answers the next request of this kind instead ("lost": it arrives, its answer doesn't). */
const run = async ({ limits = LIMITS, features = { schedules: true }, kept = [], history = {} }, body) => {
  app.clearStorage();
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), features, limits: { schedules: limits }, timeZone: ZONE });
  const r = { p, kept: kept.map((k) => ({ ...k })), asked: [], on: {}, answers: new Map(), runs: history };
  const service = (method, path, key, value) => {
    const [, id, action] = path.split("/");
    const found = r.kept.find((k) => k.id === id);
    if (method === "GET" && !id) return Response.json({ schedules: r.kept, runsToday: 3, dayEndsAt: "2026-12-30T00:00:00.000Z" });
    if (id === "preview") return value.when.line === "bad" ? refuse(400, "invalid_schedule", { field: "when" }) : Response.json({ next: NEXT, words: "Every weekday at 09:00", runsOnBusiestDay: 1 });
    if (id && !found) return refuse(404, "schedule_not_found");
    if (method === "GET") return Response.json({ schedule: found, runs: r.runs[id] ?? [], nextCursor: null, month: { runs: 2, seconds: 540 } });
    if (r.answers.has(key)) return Response.json(r.answers.get(key));
    let answer;
    if (method === "POST" && !id) {
      const made = { id: `s${r.kept.length + 1}`, version: 1, status: "active", branch: null, repository: "octo/hello", words: "Every weekday at 09:00", nextAt: NEXT[0], model: "m", ...value, name: value.name ?? "Check the CI" };
      r.kept.push(made);
      answer = { schedule: made };
    } else if (action === "run") answer = { run: { id: "r9", plannedAt: NEXT[0], cause: "now", status: "started" } };
    else if (method === "DELETE") {
      r.kept = r.kept.filter((k) => k !== found);
      answer = { deleted: true, id };
    } else {
      const { expectedVersion, paused, ...more } = value;
      if (expectedVersion !== found.version) return refuse(409, "stale_schedule", { schedule: found });
      Object.assign(found, more, { version: found.version + 1 }, paused === undefined ? {} : paused ? { status: "paused", code: "user" } : { status: "active", code: undefined });
      answer = { schedule: found };
    }
    r.answers.set(key, answer);
    return Response.json(answer);
  };
  r.fetch = async (url, init = {}) => {
    const { pathname } = new URL(String(url));
    if (!pathname.startsWith("/v1/schedules")) return p.fetch(url, init);
    const method = (init.method ?? "GET").toUpperCase();
    const path = pathname.slice("/v1/schedules".length);
    const key = new Headers(init.headers).get("idempotency-key");
    const value = init.body ? JSON.parse(init.body) : undefined;
    r.asked.push({ method, path, key, value });
    const what = r.on[`${method} ${path}`];
    delete r.on[`${method} ${path}`];
    if (what && what !== "lost") return what;
    const answer = service(method, path, key, value);
    if (what === "lost") throw new TypeError("Failed to fetch");
    return answer;
  };
  r.changes = () => r.asked.filter((x) => x.method !== "GET" && x.path !== "/preview");
  try {
    await app.open(p.endpoint, r.fetch);
    await body(r);
  } finally {
    await app.close();
  }
};
const main = () => $("main");
const named = (name, within = main()) => [...within.querySelectorAll("button")].find((b) => text(b) === name);
const entry = () => named("Schedules", $("aside"));
const open = async () => {
  await click(entry());
  await until("the page", () => /Runs use your plan|couldn't be loaded/.test(text(main())));
};
const row = (id) => $(`main [data-schedule="${id}"]`);
const field = (label) => {
  const found = [...main().querySelectorAll("label[for]")].find((l) => text(l) === label);
  assert.ok(found, `${label} is there`);
  return doc.getElementById(found.getAttribute("for"));
};
const fill = (label, value) =>
  act(async () => {
    const el = field(label);
    Object.getOwnPropertyDescriptor(win[{ SELECT: "HTMLSelectElement", TEXTAREA: "HTMLTextAreaElement" }[el.tagName] ?? "HTMLInputElement"].prototype, "value").set.call(el, value);
    el.dispatchEvent(new win.Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
const submit = () => act(async () => void main().querySelector("form").dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true })));
const CI = { id: "ci", version: 3, status: "active", name: "Failing CI", repositoryId: fake.FAKE_REPO.id, repository: "octo/hello", branch: null, prompt: "Check the CI.", when: { kind: "daily", time: "09:00", days: [1, 2, 3, 4, 5] }, words: "Every weekday at 09:00", timeZone: ZONE, run: { kind: "new" }, nextAt: NEXT[0] };

test("without the feature there is no entry, nothing is asked, and the address says so", () =>
  run({ features: {} }, async (r) => {
    assert.equal(entry(), undefined);
    await act(async () => actions.openSchedules());
    assert.match(text(main()), /Schedules aren't available for your account\./);
    assert.deepEqual(r.asked, []);
  }));

test("a new one: the service says the next runs, the form sends what was chosen, and the page shows it", () =>
  run({}, async (r) => {
    await open();
    assert.match(text(main()), /Runs use your plan: 3 of 10 today\./);
    assert.match(text(main()), /Nothing scheduled yet/);
    await click(named("New schedule"));
    await until("the times", () => /^Next runs: .+ · .+ · /.test(text($("main [data-preview]"))));
    assert.deepEqual(r.asked.at(-1).value, { when: { kind: "daily", time: "09:00", days: [1, 2, 3, 4, 5] }, timeZone: ZONE });
    assert.match(text(main()), /works for at most 45 minutes.*haven't opened Suneiro for 21 days/);
    assert.ok(named("Create schedule").disabled, "a task is needed");
    await fill("What should it do?", "Check the CI.");
    await fill("When", "every");
    await fill("Hours between two runs", "6");
    await fill("Until (empty: no end)", "2027-01-31");
    await submit();
    await until("made", () => r.kept.length === 1 && /All schedules/.test(text(main())));
    const [made] = r.changes();
    assert.deepEqual([made.method, made.path, made.value], ["POST", "", { repositoryId: fake.FAKE_REPO.id, prompt: "Check the CI.", when: { kind: "every", hours: 6, from: "09:00" }, timeZone: ZONE, run: { kind: "new" }, until: "2027-01-31" }]);
    assert.ok(made.key);
    assert.match(s().toast.text, /^Schedule created\. First run: /);
  }));

test("an answer that was lost: the same click again keeps its key, so there is one schedule", () =>
  run({}, async (r) => {
    await open();
    await click(named("New schedule"));
    await fill("What should it do?", "Check the CI.");
    r.on["POST "] = "lost";
    await submit();
    await until("told", () => /didn't confirm this/.test(text(main())));
    await submit();
    await until("made", () => /All schedules/.test(text(main())));
    const [first, second] = r.changes();
    assert.equal(first.key, second.key);
    assert.equal(r.kept.length, 1);
  }));

test("a refusal stays on the form in plain words, with what was typed", () =>
  run({}, async (r) => {
    await open();
    await click(named("New schedule"));
    await fill("What should it do?", "Check the CI.");
    await fill("When", "cron");
    await fill("Cron line", "bad");
    await until("told", () => /This time isn't valid/.test(text($("main [data-preview]"))));
    await fill("Cron line", "0 * * * *");
    r.on["POST "] = refuse(400, "schedule_too_many_runs", { allowed: 10, wanted: 24 });
    await submit();
    await until("told", () => /Your schedules may run 10 times a day together\. This one would make it 24\./.test(text(main())));
    assert.doesNotMatch(text(main()), /internal words/);
    assert.equal(field("What should it do?").value, "Check the CI.");
  }));

test("pause, resume, run now and delete, each with the version or a key", () =>
  run({ kept: [CI] }, async (r) => {
    await open();
    assert.match(text(row("ci")), /Failing CI.*octo\/hello · Every weekday at 09:00.*Next: .*Last run: none yet/);
    await click(named("Pause", row("ci")));
    await until("paused", () => /Paused by you\./.test(text(row("ci"))));
    assert.deepEqual(r.changes().at(-1).value, { paused: true, expectedVersion: 3 });
    assert.ok(named("Run now", row("ci")), "also while the user has paused it");
    await click(named("Resume", row("ci")));
    await until("resumed", () => named("Pause", row("ci")));
    assert.match(s().toast.text, /^Resumed\. Next run: /);
    await click(named("Run now", row("ci")));
    await until("started", () => s().toast.text === "Started.");
    assert.equal(r.changes().at(-1).path, "/ci/run");
    await click(named("Delete", row("ci")));
    assert.match(text(row("ci")), /Delete this schedule\? It won't run again\. Its tasks stay\./);
    assert.equal(r.kept.length, 1, "it asks first");
    await click(named("Delete schedule", row("ci")));
    await until("gone", () => /Nothing scheduled yet/.test(text(main())));
    assert.equal(r.kept.length, 0);
  }));

test("one that the service paused says why, and can be resumed but not started", () =>
  run({ kept: [{ ...CI, status: "paused", code: "failing", nextAt: undefined }] }, async () => {
    await open();
    assert.match(text(row("ci")), /Paused after 4 failed runs\. Look at the last one before you resume\./);
    assert.ok(!named("Run now", row("ci")) && named("Resume", row("ci")));
  }));

test("Edit sends only what was changed, and a change from another window is told and shown", () =>
  run({ kept: [{ ...CI, when: { kind: "daily", time: "09:00", days: [1, 3] }, words: "Mon and Wed at 09:00" }] }, async (r) => {
    await open();
    await click(named("Edit", row("ci")));
    assert.equal(field("When").value, "kept", "days that this form has no fields for stay");
    await fill("What should it do?", "Check the CI and the docs.");
    await submit();
    await until("saved", () => row("ci"));
    assert.deepEqual(r.changes().at(-1).value, { prompt: "Check the CI and the docs.", expectedVersion: 3 });
    r.kept[0].version = 9;
    await click(named("Pause", row("ci")));
    await until("told", () => /changed in another window/.test(text(row("ci"))));
    await click(named("Pause", row("ci")));
    await until("paused", () => /Paused by you/.test(text(row("ci"))));
  }));

test("one schedule: its prompt and its runs, each of which opens its task", () => {
  const history = {
    ci: [
      { id: "r3", plannedAt: "2026-12-29T08:00:00.000Z", status: "done", taskId: "t3", seconds: 240, result: "2 tests fail in gateway\nmore", posted: true },
      { id: "r2", plannedAt: "2026-12-28T08:00:00.000Z", status: "failed", code: "time_limit", taskId: "t2", taskGone: true, seconds: 2700 },
      { id: "r1", plannedAt: "2026-12-27T08:00:00.000Z", status: "skipped", code: "no_place" },
    ],
  };
  return run({ kept: [CI], history }, async () => {
    const real = actions.openChat;
    const opened = [];
    actions.openChat = async (...ids) => void opened.push(ids);
    try {
      await open();
      await click(named("Failing CI", row("ci")));
      await until("its runs", () => doc.querySelectorAll("main [data-run]").length === 3);
      const rows = [...doc.querySelectorAll("main [data-run]")].map(text);
      assert.match(rows[0], /2 tests fail in gateway · Posted to Root4 min$/);
      assert.match(rows[1], /Failed: the task reached its 45 minutes\.45 min$/);
      assert.match(rows[2], /Skipped: no place was free in time\.$/);
      assert.equal(text($("main [aria-label=Task]")), "Check the CI.");
      assert.match(text(main()), /2 runs, 9 minutes this month\. Included in your plan\.$/);
      await click(named("2 tests fail in gateway"));
      assert.deepEqual(opened, [["t3", "t3"]]);
      assert.equal(named("Failed: the task reached its 45 minutes."), undefined, "a deleted task isn't a link");
      await click(named("All schedules"));
      await until("the list", () => row("ci"));
    } finally {
      actions.openChat = real;
    }
  });
});

test("a list that can't be loaded says so, and Try again reads it", () =>
  run({ kept: [CI] }, async (r) => {
    r.on["GET "] = refuse(503, "internal_error");
    await open();
    assert.match(text(main()), /Your schedules couldn't be loaded\./);
    await click(named("Try again"));
    await until("the list", () => row("ci"));
  }));

test("a plan with one place says so, and no limit a day is not mentioned", () =>
  run({ kept: [CI], limits: { ...LIMITS, places: 1, runsPerDay: null } }, async () => {
    await open();
    assert.match(text(main()), /Runs use your plan: 3 today\./);
    assert.match(text(main()), /Your plan runs one task at a time/);
    assert.doesNotMatch(text(main()), /null|undefined| of /);
  }));

test("every code of the service has its words, and an unknown one a plain sentence", async () => {
  await settle();
  for (const code of ["still_working", "no_place", "task_busy", "day_limit", "plan_limit", "service_day", "source_unavailable", "no_answer", "schedule_off"]) assert.match(runWords({ status: "skipped", code }, {}), /^Skipped: .+\.$/, code);
  for (const code of ["start_failed", "task_failed", "time_limit", "branch_missing"]) assert.match(runWords({ status: "failed", code }, {}), /^Failed: .+\.$/, code);
  assert.equal(runWords({ status: "failed", code: "stopped" }, {}), "Stopped by you.");
  assert.deepEqual([runWords({ status: "failed", code: "toString" }, {}), runWords({ status: "skipped", code: "new" }, {})], ["Failed.", "Skipped."]);
  for (const code of ["user", "failing", "plan_ended", "repository_unavailable", "model_unavailable", "owner_away", "task_gone", "storage_full"]) assert.match(pausedWords(code, {}), /^Paused .+\.$/, code);
  assert.equal(pausedWords("something_new", {}), "Paused.");
  for (const code of ["invalid_schedule", "schedule_time_over", "schedule_too_often", "schedule_too_many_runs", "schedule_too_many", "plan_required", "schedule_paused", "schedule_not_found", "stale_schedule", "repository_forbidden", "schedule_changes_rate_limited"])
    assert.doesNotMatch(scheduleProblem({ status: 400, code }, {}), /undefined|NaN|_|went wrong/, code);
});

test("the page has an address", () => {
  assert.deepEqual(placeOf("/schedules/"), { kind: "schedules" });
  assert.equal(pathOf({ kind: "schedules" }), "/schedules");
});
