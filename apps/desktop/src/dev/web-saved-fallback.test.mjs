// The person's time zone, not the cloud's. It is 4 PM on the day of these tests' events, whenever they run.
process.env.TZ = "Asia/Kolkata";
const real = Date.now;
const shift = Date.UTC(2026, 11, 1, 10, 30) - real();
Date.now = () => real() + shift;
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// Changes shows what the cloud saved last when it can't show the files as they are now: while the agent works, and whenever that view
// fails. Every sentence is written out here. desktop-saved-fallback.test.mjs runs the same in the Mac app's build.
const mac = process.env.CHANGES_ON === "mac";
const only = { web: mac && "only on the web", mac: !mac && "only on the Mac" };
const app = await webApp({ mac, core: mac });
const { s, act, actions, fake, until, text, $, click, button, win, doc, settle } = app;
test.after(() => app.stop());
for (const [name, large, small] of [["offsetHeight", 5000, 40], ["offsetWidth", 1000, 1000]])
  Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, get() { return /overflow/.test(this.className) ? large : small; } });
const { timing } = await app.load("/src/components/CloudChangesPanel.tsx");
timing.busyMs = 5;
timing.savesMs = 10;

const T4 = "This is the last saved state. The files in the task can be newer.";
const T5 = "You can discard or commit changes once the agent has finished and the current files can be shown.";
const T6 = "The current files can't be shown right now, so you can't discard or commit changes here.";
const T8 = "Some characters in these changes could not be read. The patch may not apply.";
const T9 = "The changes can't be shown right now. Try again in a moment.";
const T10 = "Suneiro Cloud didn't confirm this. Nothing was tried again. Refresh to see the changes before you go on.";
const T11 = "No changes are saved yet.";
const T12 = "The current files can't be shown right now, and there are no saved changes of this task.";
const works = (time) => `Saved at ${time}, while the agent is working. Later changes may be missing.`;
const cut = (time) => `Saved at ${time}, before the agent had finished. Later changes may be missing.`;
const done = (time) => `Saved at ${time}, after the agent had finished.`;
const earlier = (time) => `Saved at ${time}, after an earlier message. Later changes are not in it.`;
const OFF = "The current files can't be shown right now.";
const LINK = "Symlinks and special files are not allowed";
const ACTIONS = ["Commit changes", "Discard file changes", "Take checkpoint", "Restore checkpoint", "Push branch", "Create PR"];

const file = (name, line) => `diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n@@ -0,0 +1 @@\n+${line}\n`;

let runs = 700;
/** A cloud whose clock stands where the test puts it (`at`, UTC: 10:05 is 3:35 PM for the person). A reply runs until `finish`. */
const run = async (options, body) => {
  app.clearStorage();
  timing.liveMs = 20_000;
  let time = 0;
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), repliesRun: true, clock: () => time, ...options });
  p.at = (clock) => (time = Date.parse(`2026-12-01T${clock}Z`));
  p.at("10:00:00");
  // What is saved after a turn comes when a test says so.
  p.saved.late = true;
  p.call = async (method, path, value) => {
    const response = await p.fetch(`${p.endpoint}/v1${path}`, { method, headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify(value) });
    assert.ok(response.ok, String(response.status));
    return response.json();
  };
  p.start = async (prompt) => {
    const { id } = (await p.call("POST", "/tasks", { source: { repositoryId: (options.repository ?? fake.FAKE_REPO).id, revision: fake.REVISION }, agent: { family: "claude" }, prompt })).task;
    p.id = id;
    p.task = p.tasks.get(id);
    return id;
  };
  /** Another message, from another device. */
  p.more = (prompt = "More") => p.call("POST", `/tasks/${p.id}/messages`, { prompt });
  p.save = (clock, diff) => (p.at(clock), p.saveChanges(p.task, diff));
  p.finishAt = (clock) => (p.at(clock), p.finish(p.id));
  /** Every live view from now on does this; `null`: it works. */
  p.breaks = (step) => (p.broken = step);
  p.publishing.next = new Proxy({}, {
    get: (own, name) => (name === "review" ? (p.broken ?? undefined) : own[name]),
    deleteProperty: (own, name) => (delete own[name], true),
  });
  /** What was asked of the machine. */
  p.sent = () => p.requests.filter((r) => r.method === "POST" && r.path.endsWith("/workspace")).map((r) => r.body.operation);
  p.saves = () => p.requests.filter((r) => /\/artifacts\/[^/]+$/.test(r.path)).length;
  p.open = async (fetch = stays(p), title = "Fix it") => {
    await app.open(p.endpoint, fetch);
    await app.openChat(title);
    if (p.task && !["archived"].includes(p.task.status) && !p.task.sandboxDeleted) await until("connected", () => ["idle", "running"].includes(view().state));
    await openPanel();
  };
  try {
    await body(p);
  } finally {
    await app.close();
  }
};
/** As the real stream: it stays open, so nothing else reads the task again meanwhile. */
const stays = (p, fetch = p.fetch) => async (url, init) => {
  if (!String(init?.headers?.Accept).includes("event-stream")) return fetch(url, init);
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
const view = () => s().views[app.sessionOf(s().selectedWorkspace)];
const panel = () => text($("#workspace-details"));
const note = () => text($("#workspace-details [role=note]"));
const alerts = () => [...doc.querySelectorAll("#workspace-details [role=alert]")].map(text);
const lines = () => [...doc.querySelectorAll('[aria-label^="Comment on diff line"]')];
/** An empty line is drawn as one space. */
const diff = () => lines().map((b) => b.querySelector("span:nth-child(2)").textContent.replace(/^ $/, "")).join("\n");
const refreshButton = () => $('[aria-label="Refresh cloud review"]');
const openPanel = async () => {
  await click($('[aria-label="Show changes and terminal"]'));
  await until("the changes", () => refreshButton() && !refreshButton().disabled && !/Loading/.test(panel()));
};
const refresh = async () => {
  await click(refreshButton());
  await until("read again", () => !refreshButton().disabled);
};
const says = async (...sentences) => {
  await until(sentences.join(" "), () => sentences.every((x) => note()?.includes(x))).catch(() => assert.fail(`${sentences.join(" | ")}\nis not in\n${note() ?? panel()}`));
};
const live = (what) => until(what, () => /changed files? · [0-9a-f]{12}/.test(panel()) && !note());
/** Nothing of the server, the machine or the service behind it, anywhere on the page. */
const plain = (what) => {
  const shown = [doc.body.textContent, ...[...doc.querySelectorAll("[aria-label],[title],[placeholder],[href]")].flatMap((el) => ["aria-label", "title", "placeholder", "href"].map((a) => el.getAttribute(a)))].join("\n");
  assert.doesNotMatch(shown, /Symlink|special files|Cloud (workspace|task) command|workspace_|artifact|internal|HTTP \d|phantom|ploy|\bboat\b|replayed|TypeError|Failed to fetch/i, what);
  assert.doesNotMatch(panel(), /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, what);
  assert.doesNotMatch(panel(), /all changes|up to date|nothing is lost/i, what);
};
const noActions = (what) => {
  for (const name of ACTIONS) assert.ok(!button(name), `${what}: ${name}`);
  assert.ok(lines().every((b) => b.disabled), `${what}: no line takes a comment`);
  assert.ok(!$("[role=dialog]"), what);
};

test("1. a project with a symbolic link: the last saved changes, and nothing of the machine's words", () =>
  run({}, async (p) => {
    p.breaks({ fails: "before", message: LINK });
    await p.start("Fix it");
    p.save("10:05:40");
    await p.open();
    await says(done("3:35 PM"), T4, T6);
    assert.match(panel(), /2 changed files · saved diff/);
    assert.equal(diff(), fake.FAKE_DIFF);
    assert.deepEqual(alerts(), []);
    noActions("saved changes");
    plain("a link");
  }));

test("2. whatever the live view fails with: the saved changes, and none of its words", { timeout: 60_000 }, () =>
  run({ publish: true }, async (p) => {
    await p.start("Fix it");
    p.save("10:05:40");
    await p.open();
    await live("the files");
    const cases = {
      "made up, with HTML": () => p.breaks({ fails: "before", message: '<img src=x onerror="alert(1)"> <b>phantom</b>' }),
      "too large": () => p.breaks({ fails: "before", code: "workspace_result_too_large" }),
      interrupted: () => p.breaks({ interrupted: true }),
      "a damaged answer": () => p.breaks({ result: { operation: "review", revision: "no", files: "none", diff: 5 } }),
      "no result": () => p.breaks({ result: null }),
      500: () => Object.assign(p.network, { on: /^POST .*\/workspace$/, refuse: { status: 500, code: "internal_error" } }),
      410: () => Object.assign(p.network, { on: /^POST .*\/workspace$/, refuse: { status: 410, code: "workspace_unavailable" } }),
      "a code nobody knows": () => Object.assign(p.network, { on: /^POST .*\/workspace$/, refuse: { status: 418, code: "brand_new" } }),
      "a cut connection": () => Object.assign(p.network, { on: /^POST .*\/workspace$/, lose: "request" }),
      "cut while it is watched": () => (p.network.reads = { on: /\/commands\// }),
    };
    for (const [what, fail] of Object.entries(cases)) {
      fail();
      await refresh();
      await says(done("3:35 PM"), T4, T6);
      assert.equal(diff(), fake.FAKE_DIFF, what);
      assert.deepEqual(alerts(), [], what);
      assert.ok(!$("#workspace-details img, #workspace-details b"), what);
      noActions(what);
      plain(what);
      p.breaks(null);
      p.network.reads = undefined;
      for (const c of p.commands.values()) if (c.status === "dispatched") p.finishStep(c.id);
      await refresh();
      await live(`after ${what}`);
      assert.ok(button("Commit changes"), what);
    }
  }));

test("3. opened while the agent works: the saves of this turn, no command to the machine, and one live view at its end", () =>
  run({ launch: () => "keeps-running" }, async (p) => {
    await p.start("Fix it");
    p.save("10:05:40");
    await p.open();
    await says(works("3:35 PM"), T4, T5);
    noActions("while it works");
    p.save("10:10:00", file("notes.md", "newer"));
    await says(works("3:40 PM"), T4, T5);
    assert.match(diff(), /\+newer/);
    assert.match(panel(), /1 changed file · saved diff/);
    assert.deepEqual(p.sent(), []);
    p.finishAt("10:12:00");
    await live("the files");
    await until("free", () => button("Commit changes") && !button("Commit changes").disabled);
    await settle(30);
    assert.deepEqual(p.sent(), ["review"]);
    plain("a turn");
  }));

test("3. nothing saved yet, then the first save; several at once are one read, and the same diff stays where it was", () =>
  run({ launch: () => "keeps-running" }, async (p) => {
    await p.start("Fix it");
    await p.open();
    await until("nothing yet", () => panel().includes(T11));
    assert.ok(!panel().includes(T12));
    p.save("10:05:40", file("a.md", "one"));
    await says(works("3:35 PM"));
    const before = p.saves();
    const scroller = $("#workspace-details .overflow-auto");
    scroller.scrollTop = 7;
    // Undone and done again: the same words under another id, and three events at once.
    p.save("10:06:00", file("a.md", "two"));
    p.save("10:07:00", file("a.md", "three"));
    p.save("10:08:00", file("a.md", "one"));
    await says(works("3:38 PM"));
    await settle(30);
    assert.equal(p.saves(), before + 1);
    assert.equal(scroller.scrollTop, 7);
    // The runner's own diff is no save.
    p.emit(p.id, "artifact", { artifact: { ...p.task.artifacts[0], name: `${crypto.randomUUID()}.diff` } });
    await settle(30);
    assert.equal(p.saves(), before + 1);
    assert.deepEqual(p.sent(), []);
  }));

test("a live view from before the turn stays while the agent works", () =>
  run({}, async (p) => {
    await p.start("Fix it");
    p.save("10:05:40");
    await p.open();
    await live("the files");
    const { length } = p.sent();
    await p.more();
    await until("running", () => view().state === "running");
    p.save("10:20:00", file("b.md", "x"));
    await settle(40);
    assert.ok(!note() && /changed files · /.test(panel()));
    assert.equal(p.sent().length, length);
    assert.equal(p.saves(), 0);
  }));

test("4. a second turn runs, and the newest save is from the first: never 'while the agent is working'", { timeout: 60_000 }, async () => {
  for (const [during, sentence] of [[true, cut("3:35 PM")], [false, earlier("3:35 PM")]])
    await run({ launch: () => "keeps-running" }, async (p) => {
      await p.start("Fix it");
      if (during) p.save("10:05:40");
      p.finishAt(during ? "10:08:00" : "10:05:00");
      if (!during) p.save("10:05:40");
      p.at("10:20:00");
      await p.more();
      await p.open();
      await says(sentence, T4, T5);
      assert.doesNotMatch(panel(), /while the agent is working/);
      assert.deepEqual(p.sent(), []);
      p.save("10:25:00", file("c.md", "second"));
      await says(works("3:55 PM"), T4, T5);
    });
});

test("4. the same with a panel that stays open, also when a turn ends and the next one starts between two reads", { timeout: 60_000 }, async () => {
  for (const between of [false, true])
    await run({ launch: () => "keeps-running" }, async (p) => {
      p.breaks({ fails: "before", message: LINK });
      const wrong = [];
      await p.start("Fix it");
      p.save("10:05:40");
      await p.open();
      await says(works("3:35 PM"));
      p.finishAt("10:08:00");
      if (!between) await says(cut("3:35 PM"), T4, T6);
      p.at("10:20:00");
      await p.more();
      const watch = setInterval(() => view().turnEnds && /while the agent is working/.test(panel()) && wrong.push(panel()), 1);
      await says(cut("3:35 PM"), T4, T5);
      await settle(30);
      clearInterval(watch);
      assert.deepEqual(wrong, []);
      p.save("10:25:00", file("c.md", "second"));
      await says(works("3:55 PM"));
    });
});

test("4. a save after the turn: once the next one starts, it is from an earlier message at once, without a read", () =>
  run({}, async (p) => {
    p.breaks({ fails: "before", message: LINK });
    await p.start("Fix it");
    p.save("10:05:40");
    await p.open();
    await says(done("3:35 PM"), T4, T6);
    const reads = p.saves();
    await p.more();
    await says(earlier("3:35 PM"), T4, T5);
    assert.equal(p.saves(), reads);
  }));

test("4. saved during the turn, it ends, and the live view fails: before the agent had finished; 45 seconds later the save without an event is found", () =>
  run({ launch: () => "keeps-running" }, async (p) => {
    p.breaks({ fails: "before", message: LINK });
    await p.start("Fix it");
    p.save("10:05:40");
    await p.open();
    await says(works("3:35 PM"), T4);
    p.finishAt("10:08:00");
    await says(cut("3:35 PM"), T4, T6);
    p.save("10:08:30");
    await settle(30);
    assert.ok(note().includes(cut("3:35 PM")), "no event says it");
    const { length } = p.sent();
    await app.minute();
    await says(done("3:38 PM"), T4, T6);
    // Once: nothing asks again and again.
    const reads = p.saves();
    await app.minute();
    await settle(30);
    assert.equal(p.saves(), reads);
    assert.equal(p.sent().length, length);
  }));

test("4. a file is discarded, then the live view fails: nobody says that the diff is what the task has now", () =>
  run({}, async (p) => {
    await p.start("Fix it");
    p.save("10:05:40");
    await p.open();
    await live("the files");
    await click(button("Discard file changes"));
    const select = $('[aria-label="Reviewed file to discard"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, "value").set.call(select, "src/hello.ts");
      select.dispatchEvent(new win.Event("change", { bubbles: true }));
    });
    await click($("[role=dialog] input[type=checkbox]"));
    p.breaks({ fails: "before", message: LINK });
    await act(async () => void $("[role=dialog]").dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true })));
    await says(done("3:35 PM"), T4, T6);
    assert.deepEqual(p.sent().slice(-2), ["revert_file", "review"]);
    assert.doesNotMatch(panel(), /current changes|as they are now/);
    noActions("after the discard");
  }));

test("4. which sentence: 'while the agent is working' only if nothing speaks against it", async () => {
  const { savedWhen } = await app.load("/src/lib/savedChanges.ts");
  const when = (duringTurn, afterLastTurn, asked, now) => savedWhen({ duringTurn, afterLastTurn, asked: { running: asked[0], turnEnds: asked[1] } }, { running: now[0], turnEnds: now[1] });
  for (const during of [true, false])
    for (const last of [true, false])
      for (const wasRunning of [true, false])
        for (const running of [true, false])
          for (const ended of [0, 1, 2]) {
            const got = when(during, last, [wasRunning, 3], [running, 3 + ended]);
            const what = JSON.stringify({ during, last, wasRunning, running, ended });
            assert.equal(got === "working", during && last && wasRunning && running && ended === 0, what);
            if (during) assert.ok(["working", "cut"].includes(got), what);
            else assert.equal(got, last && !running && (ended === 0 || (ended === 1 && wasRunning)) ? "finished" : "earlier", what);
          }
  // Read after its turn had ended, and before the next one began.
  assert.equal(when(true, true, [false, 1], [true, 1]), "cut");
});

const connected = { ...fake.FAKE_REPO, permissions: ["read", "publish"] };
const pr = () => $("[data-pr]");
test("5. no action with saved changes: the pull request is off with its reason, and an open one keeps its link", { timeout: 60_000 }, async () => {
  for (const opened of [false, true])
    await run({ publish: true }, async (p) => {
      p.repositories[0] = connected;
      await p.start("Fix it");
      p.save("10:05:40");
      if (opened) {
        const url = `${String(connected.url).replace(/\.git$/, "")}/pull/7`;
        const commandId = crypto.randomUUID();
        p.emit(p.id, "workspace_queued", { commandId, operation: "pr" });
        p.emit(p.id, "workspace_result", { commandId, operation: "pr", result: { operation: "pr", revision: fake.REVISION, branch: `suneiro/task-${p.id}`, url, number: 7 } });
      }
      p.breaks({ fails: "before", message: LINK });
      await p.open();
      await says(done("3:35 PM"), T4, T6);
      const before = p.sent().length;
      if (opened) {
        assert.ok(button("Open pull request #7", pr()), text(pr()));
        assert.ok(!button("Create pull request", pr()));
      } else {
        assert.ok(button("Create pull request", pr()).disabled);
        assert.equal(text($("[data-pr-reason]")), OFF);
        await click(button("Create pull request", pr()));
        assert.ok(!$("[data-pr-form]"));
      }
      noActions("saved changes");
      for (const line of lines().slice(0, 3))
        await act(async () => {
          line.focus();
          for (const key of ["Enter", " "]) line.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
          line.click();
        });
      assert.ok(!$("#workspace-details textarea"));
      assert.equal(p.sent().length, before);
      // It works again: everything is back.
      p.breaks(null);
      await refresh();
      await live("the files");
      assert.ok(button("Commit changes"));
      if (!opened) assert.ok(!button("Create pull request", pr()).disabled);
      assert.ok(!$("[data-pr-reason]"));
    });
});

test("5. an open form of a pull request closes with the live view, comes back with it, and its text is still there", () =>
  run({ publish: true }, async (p) => {
    p.repositories[0] = connected;
    await p.start("Fix it");
    p.save("10:05:40");
    await p.open();
    await live("the files");
    await until("the button", () => !button("Create pull request", pr()).disabled);
    await click(button("Create pull request", pr()));
    await until("the form", () => $("[data-pr-form] textarea") && !$("[data-pr-form] textarea").readOnly);
    const box = () => $("[data-pr-form] textarea");
    await act(async () => {
      Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value").set.call(box(), "Why");
      box().dispatchEvent(new win.Event("input", { bubbles: true }));
    });
    p.breaks({ fails: "before", message: LINK });
    await refresh();
    await says(T4, T6);
    assert.ok(!$("[data-pr-form]"));
    assert.ok(button("Create pull request", pr()).disabled);
    assert.equal(text($("[data-pr-reason]")), OFF);
    p.breaks(null);
    await refresh();
    await live("the files");
    assert.equal(box().value, "Why");
  }));

test("5. a comment that is being written stays while saves come in", () =>
  run({}, async (p) => {
    await p.start("Fix it");
    p.save("10:05:40");
    await p.open();
    await live("the files");
    await click(lines()[0]);
    const box = () => $("#workspace-details textarea");
    await act(async () => {
      Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value").set.call(box(), "Why this?");
      box().dispatchEvent(new win.Event("input", { bubbles: true }));
    });
    p.breaks({ fails: "before", message: LINK });
    p.at("10:20:00");
    await p.more();
    await until("running", () => view().state === "running");
    p.save("10:21:00", file("b.md", "x"));
    p.save("10:22:00", file("b.md", "y"));
    p.finishAt("10:23:00");
    await until("over", () => view().turnEnds === 1);
    await settle(40);
    assert.equal(box()?.value, "Why this?");
    assert.ok(!note());
    await click(button("Cancel", $("#workspace-details")));
    await says(cut("3:52 PM"), T4, T6);
  }));

test("5. an open dialog closes when only saved changes are left", { skip: only.web }, () =>
  run({}, async (p) => {
    await p.start("Fix it");
    p.save("10:05:40");
    await p.open();
    await live("the files");
    await click(button("Commit changes"));
    assert.ok($("[role=dialog]"));
    await p.call("POST", `/tasks/${p.id}/archive`, {});
    await app.look();
    await until("saved", () => note());
    noActions("archived");
  }));

test("6. no answer from the machine: the saved changes, and the late answer takes their place", () =>
  run({}, async (p) => {
    await p.start("Fix it");
    p.save("10:05:40");
    await p.open();
    await live("the files");
    timing.liveMs = 30;
    p.breaks({ silent: true });
    await refresh();
    await says(done("3:35 PM"), T4, T6);
    const reads = p.saves();
    p.finishStep([...p.commands.values()].at(-1).id);
    await live("the late answer");
    assert.ok(button("Commit changes") && !button("Commit changes").disabled);
    assert.equal(p.saves(), reads);
    plain("a late answer");
  }));

test("6. a saved read that ends after the late answer doesn't take its place", () =>
  run({}, async (p) => {
    await p.start("Fix it");
    p.save("10:05:40");
    let held = null;
    let hold = false;
    await p.open(stays(p, async (url, init) => {
      if (hold && /\/artifacts\/[^/]+$/.test(new URL(url).pathname)) await new Promise((go) => (held = go));
      return p.fetch(url, init);
    }));
    timing.liveMs = 30;
    p.breaks({ silent: true });
    await refresh();
    await says(done("3:35 PM"), T4, T6);
    hold = true;
    p.save("10:07:00", file("new.md", "a new save"));
    await until("the new save is being read", () => held);
    p.finishStep([...p.commands.values()].at(-1).id);
    await live("the late answer");
    held();
    await settle(40);
    assert.equal(note(), null);
    await live("still the files");
    assert.ok(!button("Commit changes").disabled);
  }));

test("6. a late answer after Refresh, or after another chat was opened, does nothing", () =>
  run({}, async (p) => {
    await p.start("Other");
    await p.start("Fix it");
    p.save("10:05:40");
    timing.liveMs = 30;
    p.breaks({ silent: true });
    await p.open();
    await says(done("3:35 PM"), T4, T6);
    // The cloud still works on the first one, so it refuses another.
    await refresh();
    await says(done("3:35 PM"), T4, T6);
    p.finishStep([...p.commands.values()].at(-1).id);
    await settle(40);
    assert.ok(note(), panel());
    await refresh();
    const command = [...p.commands.values()].at(-1).id;
    p.breaks(null);
    await app.openChat("Other");
    await settle(20);
    const before = panel();
    p.finishStep(command);
    await settle(40);
    assert.equal(panel(), before);
    assert.deepEqual(alerts(), []);
  }));

test("6. a pull request's step that never ends doesn't stop what is saved meanwhile from being shown", () =>
  run({ publish: true }, async (p) => {
    p.repositories[0] = { ...fake.FAKE_REPO, permissions: ["read", "publish"] };
    await p.start("Fix it");
    p.save("10:05:40");
    await p.call("POST", `/tasks/${p.id}/workspace`, { operation: "review" });
    p.publishing.next.push = { silent: true };
    const review = [...p.commands.values()].at(-1).result;
    await p.call("POST", `/tasks/${p.id}/workspace`, { operation: "push", expectedRevision: review.revision, expectedContentHash: review.contentHash, confirm: true });
    try {
      await app.open(p.endpoint, stays(p));
      await app.openChat("Fix it");
      await click($('[aria-label="Show changes and terminal"]'));
      await until("it is watched", () => $("[data-pr-step]"));
      await says(done("3:35 PM"), T4, T6);
      p.save("10:07:00", file("new.md", "a new save"));
      await says("Saved at 3:37 PM", T4);
      assert.match(diff(), /a new save/);
      assert.ok($("[data-pr-step]"), "still watched");
    } finally {
      // It is watched as long as the page is there.
      p.finishStep([...p.commands.values()].at(-1).id);
      await settle(300);
    }
  }));

const replacing = (p, times) => {
  let left = times;
  return async (url, init) => {
    // Replaced just before it is asked for; with another one after this one, its own id is old again by then.
    if (/\/artifacts\/[^/]+$/.test(new URL(url).pathname) && left-- > 0) {
      if (times === 1) p.save("10:07:00", file("new.md", "replaced"));
      else p.task.artifacts[0].id = crypto.randomUUID();
    }
    return p.fetch(url, init);
  };
};
test("7. a save that is replaced between the two reads: the new one, without an error; twice in a row is told", { timeout: 60_000 }, async () => {
  for (const [times, shown] of [[1, true], [2, false]])
    await run({}, async (p) => {
      p.breaks({ fails: "before", message: LINK });
      await p.start("Fix it");
      p.save("10:05:40");
      await p.open(stays(p, replacing(p, times)));
      if (shown) {
        await says(done("3:37 PM"), T4, T6);
        assert.match(diff(), /\+replaced/);
        assert.deepEqual(alerts(), []);
      } else {
        assert.deepEqual(alerts(), [T9]);
        assert.deepEqual(lines(), []);
        assert.equal(p.saves(), 2);
      }
      plain(`replaced ${times} times`);
    });
});

test("7. another SHA-256: no line of it is shown; what was shown stays with its time", () =>
  run({}, async (p) => {
    p.breaks({ fails: "before", message: LINK });
    await p.start("Fix it");
    p.save("10:05:40");
    const { sha256 } = p.task.artifacts[0];
    p.task.artifacts[0].sha256 = "0".repeat(64);
    await p.open();
    await until("told", () => alerts().length);
    assert.deepEqual(alerts(), [T9]);
    assert.deepEqual(lines(), []);
    assert.ok(!panel().includes("hello.ts"));
    assert.ok(ACTIONS.every((name) => !button(name) || button(name).disabled));
    plain("a wrong hash");
    p.task.artifacts[0].sha256 = sha256;
    await refresh();
    await says(done("3:35 PM"), T4, T6);
    assert.deepEqual(alerts(), []);
    p.task.artifacts[0].sha256 = "0".repeat(64);
    await refresh();
    assert.deepEqual(alerts(), [T9]);
    assert.ok(note().includes(done("3:35 PM")));
    assert.equal(diff(), fake.FAKE_DIFF);
  }));

test("7. nothing saved, and the live view fails; a save that is worked on by nobody comes later", () =>
  run({}, async (p) => {
    p.breaks({ fails: "before", message: LINK });
    await p.start("Fix it");
    await p.open();
    await until("said", () => panel().includes(T12));
    assert.ok(!panel().includes(T11));
    assert.deepEqual(alerts(), []);
    noActions("nothing");
    plain("nothing saved");
    p.save("10:05:40");
    await says(done("3:35 PM"), T4, T6);
    assert.ok(!panel().includes(T12));
  }));

test("a lost save that the chat tells of is told here, too, in the same words", () =>
  run({ launch: () => "keeps-running" }, async (p) => {
    await p.start("Fix it");
    p.save("10:05:40");
    p.at("10:12:00");
    p.missSave(p.id, { since: "2026-12-01T10:05:40.000Z", reason: "symbolic_link" });
    await p.open();
    const words = "Suneiro Cloud could not save the changes made after 3:35 PM: one of the new or changed files is a symbolic link. Remove the link, or add it to .gitignore if it isn't committed.";
    await says(works("3:35 PM"), T4, words);
    assert.ok(text($("main")).includes(words));
    p.save("10:15:00", file("d.md", "x"));
    p.emit(p.id, "status", { status: "running", reason: "changes_saved" });
    await says(works("3:45 PM"));
    await until("taken back", () => !/could not save/.test(note()));
  }));

test("8. after the task's end, on the web: why, and one wording for the time", { skip: only.web, timeout: 60_000 }, async () => {
  const OVER = "The task's sandbox has ended, so its files can't be changed here.";
  await run({ launch: () => "keeps-running" }, async (p) => {
    await p.start("Fix it");
    p.save("10:05:40");
    p.at("10:08:00");
    p.endSandbox(p.id);
    await p.open(p.fetch);
    await says(cut("3:35 PM"), OVER);
    for (const never of [T4, T5, T6]) assert.ok(!note().includes(never));
    assert.ok(button("Copy patch") && button("Download patch"));
    noActions("the end");
    plain("the end");
    p.saved.gone = true;
    await refresh();
    await until("expired", () => panel().includes("The changes of this task are no longer stored."));
    assert.deepEqual(alerts(), []);
  });
  await run({}, async (p) => {
    await p.start("Fix it");
    p.save("10:05:40");
    await p.call("POST", `/tasks/${p.id}/archive`, {});
    await app.open(p.endpoint, p.fetch);
    await act(async () => actions.selectWorkspace(p.id));
    await until("loaded", () => view()?.loaded);
    await openPanel();
    await says(done("3:35 PM"), "so its files can't be changed here.");
    assert.ok(!note().includes(T4) && !note().includes(T6));
    assert.ok(button("Copy patch") && button("Download patch"));
    assert.deepEqual(p.sent(), []);
    noActions("archived");
  });
  await run({}, async (p) => {
    await p.start("Fix it");
    p.save("10:05:40");
    p.repositories.length = 0;
    await app.open(p.endpoint, p.fetch);
    await app.openChat("Fix it");
    await openPanel();
    await says(done("3:35 PM"), "so its files can't be changed here.");
    assert.ok(button("Copy patch") && button("Download patch"));
    assert.deepEqual(p.sent(), []);
    noActions("no repository");
  });
});

test("8. after the task's end, on the Mac: the saved changes, and only what is true in both cases", { skip: only.mac }, () =>
  run({ launch: () => "keeps-running" }, async (p) => {
    await p.start("Fix it");
    p.save("10:05:40");
    p.at("10:08:00");
    p.endSandbox(p.id);
    await p.open(p.fetch);
    await says(cut("3:35 PM"), T4, T6);
    assert.ok(button("Copy patch") && !button("Download patch"));
    noActions("the end");
    plain("the end");
    p.saved.gone = true;
    await refresh();
    await until("expired", () => panel().includes("The changes of this task are no longer stored."));
  }));

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
/** What the buttons hand out. */
const taking = async (body) => {
  const taken = { copied: [], blobs: [], names: [], released: [] };
  const { createObjectURL, revokeObjectURL } = URL;
  const clipboard = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");
  const { click: press } = win.HTMLAnchorElement.prototype;
  Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: { writeText: async (x) => (taken.refuse ? Promise.reject(new Error("internal NotAllowedError")) : void taken.copied.push(x)) } });
  URL.createObjectURL = (blob) => (taken.blobs.push(blob), "blob:patch");
  URL.revokeObjectURL = (url) => void taken.released.push(url);
  win.HTMLAnchorElement.prototype.click = function () {
    taken.names.push([this.getAttribute("download"), this.href]);
  };
  try {
    await body(taken);
  } finally {
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    win.HTMLAnchorElement.prototype.click = press;
    if (clipboard) Object.defineProperty(globalThis.navigator, "clipboard", clipboard);
    else delete globalThis.navigator.clipboard;
  }
};

test("9. the patch is the saved one to the byte, and gives the same files on the start commit", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "patch-"));
  const git = (at, ...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "core.autocrlf=false", "-C", at, ...args], { maxBuffer: 1e8 });
  try {
    const [work, fresh] = [join(dir, "work"), join(dir, "fresh")];
    mkdirSync(work);
    git(work, "init", "-q");
    writeFileSync(join(work, "windows.txt"), "one\r\ntwo\r\n");
    writeFileSync(join(work, "open.txt"), "no newline at the end");
    writeFileSync(join(work, "gone.txt"), "x\n");
    writeFileSync(join(work, "picture.bin"), Buffer.from([0, 1, 2, 255, 254, 0, 13, 10]));
    writeFileSync(join(work, "run.sh"), "#!/bin/sh\n");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "start");
    const start = git(work, "rev-parse", "HEAD").toString().trim();
    git(dir, "clone", "-q", work, fresh);
    writeFileSync(join(work, "windows.txt"), "one\r\nzwei\r\n");
    git(work, "commit", "-qam", "a commit of the task");
    writeFileSync(join(work, "open.txt"), "still none");
    writeFileSync(join(work, "über uns.md"), "Grüße\u2028\uFEFFaus Köln\n");
    writeFileSync(join(work, "picture.bin"), Buffer.from([0, 9, 8, 255, 128, 0, 13, 10, 7]));
    writeFileSync(join(work, "empty"), "");
    chmodSync(join(work, "run.sh"), 0o755);
    rmSync(join(work, "gone.txt"));
    git(work, "add", "-A");
    const patch = git(work, "-c", "core.quotepath=false", "diff", "--cached", "--binary", start);
    assert.ok(Buffer.from(patch.toString("utf8")).equals(patch));

    await run({}, async (p) => {
      p.breaks({ fails: "before", message: LINK });
      await p.start("Fix it");
      p.task.source.revision = start;
      p.save("10:05:40", patch.toString("utf8"));
      await p.open();
      await says(`To use it, run git apply with this patch in your repository, on commit ${start.slice(0, 12)}.`);
      assert.deepEqual([...doc.querySelectorAll("#workspace-details [role=note] code")].map(text), ["git apply", start.slice(0, 12)]);
      assert.ok(!note().includes(T8));
      await taking(async (taken) => {
        await click(button("Copy patch"));
        await until("copied", () => taken.copied.length);
        assert.equal(sha256(taken.copied[0]), p.task.artifacts[0].sha256);
        assert.equal(!!button("Download patch"), !mac);
        if (!mac) {
          await click(button("Download patch"));
          assert.equal(sha256(Buffer.from(await taken.blobs[0].arrayBuffer())), p.task.artifacts[0].sha256);
          assert.deepEqual(taken.names, [[`suneiro-changes-${p.id.slice(0, 8)}.patch`, "blob:patch"]]);
          assert.doesNotMatch(taken.names[0][0], /phantom|ploy|boat/i);
          await until("released", () => taken.released.length);
          assert.deepEqual(taken.released, ["blob:patch"]);
        }
        writeFileSync(join(dir, "it.patch"), taken.copied[0]);
        taken.refuse = true;
        await click(button("Copy patch"));
        await until("told", () => /couldn.t/i.test(s().toast?.text ?? ""));
        assert.doesNotMatch(s().toast.text, /internal|NotAllowed/);
      });
      p.task.source.revision = "main";
      await refresh();
      await says(T4);
      assert.doesNotMatch(note(), /git apply|main/);
    });
    git(fresh, "apply", join(dir, "it.patch"));
    for (const name of ["windows.txt", "open.txt", "über uns.md", "picture.bin", "empty", "run.sh"]) assert.ok(readFileSync(join(fresh, name)).equals(readFileSync(join(work, name))), name);
    assert.ok(!existsSync(join(fresh, "gone.txt")));
    assert.ok(statSync(join(fresh, "run.sh")).mode & 0o100);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("9. characters that were lost on the way are told", () =>
  run({}, async (p) => {
    p.breaks({ fails: "before", message: LINK });
    await p.start("Fix it");
    p.save("10:05:40", file("latin.txt", "gr\uFFFD\uFFFDe"));
    await p.open();
    await says(T4, T8);
    assert.ok(button("Copy patch"));
  }));

test("10. an action that fails: one sentence, sent once, and nothing more until Refresh", () =>
  run({}, async (p) => {
    await p.start("Fix it");
    p.save("10:05:40");
    await p.open();
    await live("the files");
    p.publishing.next.checkpoint = { fails: "before", message: LINK };
    await click(button("Take checkpoint"));
    await click($("[role=dialog] input[type=checkbox]"));
    await act(async () => void $("[role=dialog]").dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true })));
    await until("told", () => alerts().length);
    assert.deepEqual(alerts(), [T10]);
    plain("an action");
    const sent = p.sent();
    assert.equal(sent.filter((o) => o === "checkpoint").length, 1);
    assert.ok(ACTIONS.slice(0, 4).every((name) => button(name).disabled));
    await p.more();
    p.save("10:20:00", file("e.md", "x"));
    p.finishAt("10:21:00");
    await until("over", () => view().turnEnds === 1);
    await settle(40);
    assert.deepEqual(alerts(), [T10]);
    assert.deepEqual(p.sent(), sent);
    await refresh();
    await live("the files");
    assert.deepEqual(alerts(), []);
    assert.ok(!button("Commit changes").disabled);
  }));

test("11. a cloud that saves no changes: one plain sentence, and no request for them", () =>
  run({ features: { savedChanges: false } }, async (p) => {
    p.breaks({ fails: "before", message: LINK });
    await p.start("Fix it");
    await p.open();
    await until("told", () => alerts().length);
    assert.deepEqual(alerts(), [T9]);
    assert.equal(p.requests.filter((r) => /artifacts/.test(r.path)).length, 0);
    assert.ok(!note());
    plain("an old cloud");
  }));

test("a save only counts: no row, no unread mark, and no other state of the chat", () =>
  run({}, async (p) => {
    const other = await p.start("Fix it");
    await app.open(p.endpoint, stays(p));
    await app.openChat("Fix it");
    await app.newChat();
    await until("known", () => s().views[app.sessionOf(other)]?.loaded);
    const { changesStored, ...before } = s().views[app.sessionOf(other)];
    assert.equal(changesStored, 0, "what was there before is no news");
    p.save("10:05:40");
    await until("counted", () => s().views[app.sessionOf(other)].changesStored === 1);
    const { changesStored: _one, transcript, cloudTask: _task, ...after } = s().views[app.sessionOf(other)];
    assert.deepEqual(transcript.items, before.transcript.items);
    for (const key of ["state", "unread", "error", "turnEnds", "ended", "phase", "queued"]) assert.deepEqual(after[key], before[key], key);
  }));

test("the note is read out when it appears, and not at every save", () =>
  run({ launch: () => "keeps-running" }, async (p) => {
    await p.start("Fix it");
    p.save("10:05:40");
    await p.open();
    await says(works("3:35 PM"));
    const status = () => text($("#workspace-details [data-saved-said]"));
    await until("read out", () => status().includes(works("3:35 PM")));
    assert.equal($("#workspace-details [data-saved-said]").getAttribute("role"), "status");
    assert.ok(!$("#workspace-details [role=note]").closest("[aria-live],[role=status],[role=alert]"));
    p.save("10:10:00", file("f.md", "x"));
    await says(works("3:40 PM"));
    assert.equal(status(), "");
  }));
