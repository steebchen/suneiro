import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createElement } from "react";
import { webApp } from "./webApp.mjs";

// Web: what the app says about a Cloud task is what Suneiro Cloud reports. One real app on the in-memory Phantom.
const app = await webApp();
const { s, act, api, actions, fake, until, text, $, button, click, doc, win } = app;
test.after(() => app.stop());
// Without a size the virtual transcript has no rows.
for (const [name, large, small] of [["offsetHeight", 5000, 40], ["offsetWidth", 800, 800]])
  Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, get() { return /overflow/.test(this.className) ? large : small; } });

let runs = 100;
const run = async (options, body) => {
  app.clearStorage();
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), ...options });
  p.start = async (prompt, { repositoryId = fake.FAKE_REPO.id, family = "claude" } = {}) => {
    const response = await p.fetch(`${p.endpoint}/v1/tasks`, { method: "POST", headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify({ source: { repositoryId, revision: fake.REVISION }, agent: { family }, prompt }) });
    return (await response.json()).task.id;
  };
  try {
    await body(p);
  } finally {
    await app.close();
  }
};
const main = () => text($("main"));
const alerts = () => [...doc.querySelectorAll("main [role=alert]")].map(text);
const view = () => s().views[app.sessionOf(s().selectedWorkspace)];
const openPanel = async () => {
  await click($('[aria-label="Show changes and terminal"]'));
  await until("the changes", () => !/Loading/.test(text($("#workspace-details"))));
  return () => text($("#workspace-details"));
};
const type = async (value) => {
  const composer = $("[data-composer]");
  await act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value").set.call(composer, value);
    composer.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
};
const pressEnter = () => act(async () => void $("[data-composer]").dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
const sent = (p) => p.requests.filter((r) => r.method === "POST" && /\/(tasks|messages)$/.test(r.path)).length;

const OVER = "This task is finished, and its cloud workspace has ended. To go on, start a new task.";

test("a finished task stays finished when its cloud workspace ends, live and after a reload", () =>
  run({}, async (p) => {
    const id = await p.start("Greet by name");
    await app.open(p.endpoint, p.fetch);
    await app.openChat("Greet by name");
    p.endSandbox(id);
    await until("told", () => main().includes(OVER));
    for (const when of ["live", "after a reload"]) {
      await until(`${when}: shown`, () => main().includes(OVER));
      assert.deepEqual(alerts(), [], when);
      assert.equal(view().state, "idle", when);
      assert.equal(view().error, null, when);
      assert.equal(app.api && s().workspaces[0].id, id);
      assert.equal(main().split(OVER).length, 2, `${when}: said once`);
      assert.doesNotMatch(main(), /allocation|interrupted|Stopped|failed|Reconnect/i, when);
      if (when === "live") {
        await app.open(p.endpoint, p.fetch);
        await app.openChat("Greet by name");
      }
    }
    // The way on: a new task, without the message that was already answered.
    await click(button("Start a new task", $("main")));
    await until("a new draft", () => s().selectedWorkspace !== id);
    assert.equal(s().drafts[app.sessionOf(s().selectedWorkspace)] ?? "", "");
    assert.equal(p.tasks.size, 1);
  }));

test("a finished turn also outlives a workspace that stopped for another reason", () =>
  run({ launch: () => "runs-then-stops" }, async (p) => {
    await p.start("One");
    await app.open(p.endpoint, p.fetch);
    await app.openChat("One");
    await until("told", () => main().includes(OVER));
    assert.deepEqual(alerts(), []);
    assert.equal(view().state, "idle");
  }));

test("a task that was cut off in the middle of a turn is still an error", () =>
  run({ launch: (body) => (body.prompt === "Long job" ? "keeps-running" : undefined) }, async (p) => {
    const id = await p.start("Long job");
    await app.open(p.endpoint, p.fetch);
    await app.openChat("Long job");
    p.endSandbox(id);
    await until("told", () => alerts().length > 0);
    assert.match(alerts()[0], /allocation has expired/);
    assert.equal(view().state, "error");
    assert.ok(!main().includes(OVER));
    assert.ok(button("Start a new task with this message", $("main")));
  }));

test("changes that are no longer stored are said calmly", () =>
  run({}, async (p) => {
    const id = await p.start("Greet by name");
    p.endSandbox(id);
    p.saved.gone = true;
    await app.open(p.endpoint, p.fetch);
    await app.openChat("Greet by name");
    const panel = await openPanel();
    await until("said", () => panel().includes("The changes of this task are no longer stored."));
    assert.ok(!$("#workspace-details [role=alert]"));
    assert.doesNotMatch(panel(), /artifact_expired|HTTP|Reconnect|replayed/);
    // Any other failure is still one.
    p.saved.gone = false;
    p.tasks.get(id).artifacts[0].sha256 = "0".repeat(64);
    await click($('[aria-label="Refresh cloud review"]'));
    await until("an error", () => /failed verification/.test(panel()));
    assert.doesNotMatch(panel(), /no longer stored/);
  }));

const mode = (currentValue) => [{ id: "mode", category: "mode", name: "Mode", type: "select", currentValue, options: ["read-only", "auto", "full-access", "agent-full-access", "default", "bypassPermissions"].map((value) => ({ value, name: value })) }];

test("the mode says Auto only when the agent works without asking", () =>
  run({}, async (p) => {
    const id = await p.start("Edit the readme", { family: "codex" });
    await app.open(p.endpoint, p.fetch);
    await app.openChat("Edit the readme");
    const label = () => [...doc.querySelectorAll("main button")].find((b) => /⇧⇥/.test(b.textContent));
    const shows = (word) => text(label()).startsWith(word);
    assert.ok(shows("May ask"), "the cloud reported no mode yet");
    for (const [value, word, title] of [
      ["read-only", "May ask", /may ask you before it changes files or runs commands/],
      ["full-access", "Auto", /without asking/],
      ["auto", "May ask", /may ask/],
      ["agent-full-access", "Auto", /without asking/],
      ["default", "May ask", /may ask/],
      ["bypassPermissions", "Auto", /without asking/],
      ["something-new", "May ask", /may ask/],
    ]) {
      p.configure(id, mode(value));
      await until(value, () => view().config.find((c) => c.id === "mode")?.currentValue === value);
      assert.ok(shows(word), `${value}: ${text(label())}`);
      assert.match(label().title, title, value);
    }
    // Reading the label changes nothing about what the agent may do.
    assert.deepEqual(p.requests.filter((r) => r.path.endsWith("/config")), []);
    await click(label());
    assert.ok(shows("Plan"));
    assert.deepEqual(p.requests.filter((r) => r.path.endsWith("/config")).map((r) => r.body), [{ plan: true }]);
    // A task that doesn't exist yet has no mode to report.
    await app.newChat();
    assert.ok(shows("May ask"));
    await act(async () => void win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true })));
    await until("the palette", () => /Turn Plan on/.test(text(doc.body)));
    assert.doesNotMatch(text(doc.body), /Auto mode/);
    await act(async () => void win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true })));
  }));

test("a switch to Plan that didn't happen isn't shown", () =>
  run({}, async (p) => {
    const id = await p.start("Edit the readme", { family: "codex" });
    p.configure(id, mode("read-only"));
    // As the real stream: it stays open, so nothing else reads the task again meanwhile.
    const open = async (url, init) => {
      if (!String(init?.headers?.Accept).includes("event-stream")) return p.fetch(url, init);
      let sent = Number(new URL(url).searchParams.get("after"));
      let timer;
      const body = new ReadableStream({
        start(c) {
          timer = setInterval(() => {
            for (const e of p.tasks.get(id).events.filter((e) => e.seq > sent)) c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(e)}\n\n`));
            sent = p.tasks.get(id).lastSeq;
          }, 2);
          init.signal.addEventListener("abort", () => (clearInterval(timer), c.error(new Error("aborted"))));
        },
      });
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    };
    await app.open(p.endpoint, open);
    await app.openChat("Edit the readme");
    const label = () => [...doc.querySelectorAll("main button")].find((b) => /⇧⇥/.test(b.textContent));
    p.controls.refuse = true;
    await click(label());
    await until("refused", () => s().toast !== null);
    assert.match(text(label()), /^May ask/);
    p.controls.refuse = false;
    p.controls.reject = true;
    await click(label());
    await until("rejected", () => /^May ask/.test(text(label())) && p.tasks.get(id).events.at(-1).payload.rejected);
    p.controls.reject = false;
    await click(label());
    await app.settle(30);
    assert.match(text(label()), /^Plan/);
  }));

test("without a plan no message can be sent in a chat that already ran, and again once there is one", () =>
  run({ billing: true }, async (p) => {
    await p.start("Greet by name");
    await app.open(p.endpoint, p.fetch);
    await app.openChat("Greet by name");
    const send = () => $("main [data-composer]").parentElement.querySelector('button[title*="Send"], button[title*="plan"]');
    await type("And in French");
    assert.equal(send().disabled, false);
    p.accounts.plan = fake.plan("canceled");
    await act(() => actions.readPlan());
    assert.match(main(), /New messages need an active Cloud plan/);
    assert.equal(send().disabled, true);
    assert.match(send().title, /needs? an active/);
    const before = sent(p);
    await click(send());
    await pressEnter();
    assert.equal(sent(p), before, "nothing was tried");
    assert.equal($("[data-composer]").value, "And in French");
    p.accounts.plan = fake.plan("active");
    await act(() => actions.readPlan());
    assert.equal(send().disabled, false);
    await pressEnter();
    await until("sent", () => app.messages().at(-1) === "assistant: Reply: And in French");
  }));

test("a chat names the default branch the repository really has, or none", () =>
  run({}, async (p) => {
    p.github.defaultBranch = "trunk";
    p.github.down = ["octo/down"];
    p.repositories.push(fake.PRIVATE_REPO, { ...fake.FAKE_REPO, id: "github_43", label: "octo/down", url: "https://github.com/octo/down" });
    await p.start("Public");
    await p.start("Second");
    await p.start("Private", { repositoryId: fake.PRIVATE_REPO.id });
    await p.start("Unreachable", { repositoryId: "github_43" });
    await app.open(p.endpoint, p.fetch);
    const header = () => text($("main header"));
    for (const title of ["Public", "Private"]) {
      await app.openChat(title);
      await until(title, () => header().endsWith("→ trunk") || /→ trunk\b/.test(header()));
      assert.doesNotMatch(header(), /→ main/);
    }
    // Known by now, also for the repository's other chats.
    await app.openChat("Second");
    assert.match(header(), /→ trunk/);
    assert.equal(p.github.asked.filter((path) => path === "/repos/octo/hello").length, 1);
    await app.openChat("Unreachable");
    await until("asked", () => p.github.asked.includes("/repos/octo/down"));
    await app.settle(20);
    assert.doesNotMatch(header(), /→/);
    assert.equal(s().toast, null);
  }));

const NOTICE = "Model metadata for `gpt-cheap` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.";

test("the notice about model metadata never reaches the chat; every other warning does", () =>
  run({ launch: () => "keeps-running" }, async (p) => {
    const id = await p.start("Go", { family: "codex" });
    p.say(id, `${NOTICE}\n\n`);
    await app.open(p.endpoint, p.fetch);
    await app.openChat("Go");
    assert.deepEqual(app.messages(), ["user: Go"]);
    p.say(id, `Warning: ${NOTICE.replaceAll("`", "")}\nLooking.`);
    p.say(id, " Warning: the tests are slow.");
    await until("live", () => app.messages().length === 2 && /slow/.test(app.messages()[1]));
    assert.equal(app.messages()[1], "assistant: Looking. Warning: the tests are slow.");
    p.say(id, `\nThe log says: ${NOTICE}`);
    await until("quoted", () => app.messages()[1].endsWith(NOTICE));
    assert.doesNotMatch(main(), /degrade performance.*Looking/);
  }));

test("tasks at once and time per task are shown only as the cloud enforces them", async () => {
  const usage = { turnsToday: 3, sandboxMinutesThisPeriod: 7, periodEnd: "2027-01-20T12:00:00.000Z", limits: { dailyTurns: 40, monthlySandboxMinutes: 900, maxTurnSeconds: 5400 } };
  for (const [limits, plan, tasks, time] of [
    [{ maxActiveTasks: 5, maxExecutionSeconds: 420 }, { maxConcurrentTasks: 8 }, "5", "7 minutes"],
    [{ maxActiveTasks: 5, maxExecutionSeconds: 60 }, { maxConcurrentTasks: null }, "5", "1 minute"],
    [{ maxActiveTasks: 5, maxExecutionSeconds: 90 }, { maxConcurrentTasks: 5 }, "5", "90 seconds"],
    // The plan allows less than the number reported, or the cloud doesn't say how much it allows: neither is certain.
    [{ maxActiveTasks: 5 }, { maxConcurrentTasks: 4 }, null, null],
    [{ maxActiveTasks: 5 }, { maxConcurrentTasks: undefined }, null, null],
    [{ maxActiveTasks: "5", maxExecutionSeconds: 0 }, { maxConcurrentTasks: null }, null, null],
    [{}, { maxConcurrentTasks: 8 }, null, null],
  ])
    await run({ billing: true, limits, plan: fake.plan("active", { ...plan, usage }) }, async (p) => {
      const what = JSON.stringify([limits, plan]);
      await app.open(p.endpoint, p.fetch);
      await act(async () => actions.openBilling());
      await until("billing", () => /3 \/ 40 turns today/.test(main()));
      const row = (label) => text([...doc.querySelectorAll("main dt")].find((dt) => text(dt) === label)?.nextElementSibling);
      assert.equal(row("Tasks at once"), tasks, what);
      assert.equal(row("Time per task"), time, what);
      await act(async () => actions.openSettings(true));
      await until("settings", () => /3 \/ 40 turns today/.test(text(doc.body)));
      const said = text($('[aria-label="Cloud plan"]').parentElement);
      assert.equal(/ at once/.test(said), tasks !== null, what);
      assert.equal(said.includes(`${time} per task`), time !== null, what);
      if (tasks) assert.match(said, new RegExp(`${tasks} tasks at once`), what);
      assert.doesNotMatch(text(doc.body), /\b[48] tasks at once|90 minutes/, what);
    });
});

const LIMITED = "You've added repositories or changed connections too often. Try again";

test("too many account changes: the web says when it goes on", () =>
  run({}, async (p) => {
    await app.open(p.endpoint, p.fetch);
    for (const [retryAfterSeconds, when] of [[2500, "in 42 minutes"], [60, "in 1 minute"], [61, "in 2 minutes"], [0, "in 1 minute"], ["60", "later"], [86_401, "later"], [1.5, "later"], [undefined, "later"]]) {
      p.changes.refuse = { retryAfterSeconds };
      app.useStore.setState({ toast: null });
      await act(() => actions.addRepo("octo/new"));
      assert.equal(s().toast?.text, `${LIMITED} ${when}.`, String(retryAfterSeconds));
    }
  }));

test("a refused GitHub connection is not an unconfirmed one, and an earlier one stays", () =>
  run({}, async (p) => {
    const t = await app.open(p.endpoint, p.fetch);
    const begin = () => t.invoke("cloud_begin_repository_connection", { permissions: ["read"], ttlSeconds: null });
    const state = async () => (await t.invoke("cloud_repository_access", { repoId: fake.FAKE_REPO.id })).pendingConnection;
    p.changes.refuse = { retryAfterSeconds: 120 };
    const before = await state();
    await assert.rejects(begin(), (e) => e.message.startsWith(`${LIMITED} in 2 minutes (Phantom account_changes_rate_limited, `));
    assert.deepEqual(await state(), before);
    p.changes.refuse = undefined;
    const { consentId } = await begin();
    p.changes.refuse = {};
    await assert.rejects(begin(), /Try again later \(Phantom/);
    assert.equal((await state()).consentId, consentId);
  }));

test("the desktop keeps its words for the mode", async () => {
  const { createServer } = await import("vite");
  const { createRoot } = await import("react-dom/client");
  const server = await createServer({ root: fileURLToPath(new URL("../..", import.meta.url)), logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
  try {
    const [{ Chat }, store, { setTransport }, { emptyTranscript }] = await Promise.all(["/src/components/Chat.tsx", "/src/lib/store.ts", "/src/lib/transport.ts", "/src/lib/transcript.ts"].map((path) => server.ssrLoadModule(path)));
    setTransport({ kind: "tauri", subscribe: async () => {}, stream: async () => {}, invoke: async () => null });
    const blank = { loaded: true, transcript: emptyTranscript(), state: "idle", plan: false, commands: [], permissions: [], questions: [], queued: [], queueHeld: false, unread: false, capabilities: null };
    const session = { id: "c", workspaceId: "w", agentId: "codex", acpSessionId: null, title: "", createdAt: 1, model: null, effort: null, parentSessionId: null };
    for (const path of ["/tmp/w", "phantom://w"]) {
      store.useStore.setState({ ready: true, workspaces: [{ id: "w", repoId: "r", name: "w", branch: "b", baseBranch: "main", path, status: "ready", createdAt: 1, title: "", archivedAt: null, unread: false }], sessions: { w: [session] }, views: { c: { ...blank, config: mode("read-only") } } });
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const ui = createRoot(container);
      await act(async () => ui.render(createElement(Chat, { sessionId: "c", workspaceId: "w" })));
      const label = [...container.querySelectorAll("button")].find((b) => /⇧⇥/.test(b.textContent));
      assert.match(text(label), /^Auto/, path);
      assert.match(label.title, /^Auto: the agent edits files and runs commands without asking\./);
      await act(async () => ui.unmount());
      container.remove();
    }
  } finally {
    await server.close();
  }
});
