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
const sendButton = () => $("main [data-composer]").parentElement.querySelector('button[title*="Send"], button[title*="plan"], button[title*="ended"]');

const OVER = "This task is finished and can't be continued. To go on, start a new task.";
const TIME_UP = "This task reached its time limit and can't be continued. To go on, start a new task.";
/** What a finished task says when its workspace ended for this reason. */
const overFor = (reason) => (reason === "execution_allocation_expired" ? TIME_UP : OVER);

test("a finished task stays finished when its cloud workspace ends, live and after a reload", () =>
  run({}, async (p) => {
    const id = await p.start("Greet by name");
    await app.open(p.endpoint, p.fetch);
    await app.openChat("Greet by name");
    p.endSandbox(id);
    await until("told", () => main().includes(TIME_UP));
    for (const when of ["live", "after a reload"]) {
      await until(`${when}: shown`, () => main().includes(TIME_UP));
      assert.deepEqual(alerts(), [], when);
      assert.equal(view().state, "idle", when);
      assert.equal(view().error, null, when);
      assert.equal(app.api && s().workspaces[0].id, id);
      assert.equal(main().split(TIME_UP).length, 2, `${when}: said once`);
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

/** Suneiro Cloud says it in one of two ways: a finished task keeps its state, or it becomes `interrupted`. */
const ENDS = ["execution_allocation_expired", "runner_lease_expired", "runner_stopped"].flatMap((reason) => [true, false].map((keeps) => ({ reason, keeps })));

test("a finished task takes a message only until its workspace has ended", async () => {
  for (const end of ENDS)
    await run({}, async (p) => {
      const what = JSON.stringify(end);
      const id = await p.start("Greet by name");
      await app.open(p.endpoint, stays(p));
      await app.openChat("Greet by name");
      await type("And in French");
      assert.equal(sendButton().disabled, false, "it can still go on");
      p.endSandbox(id, { ...end, released: false });
      await until(what, () => main().includes(overFor(end.reason)));
      const before = sent(p);
      const over = async (when) => {
        assert.deepEqual([view().state, view().error, alerts()], ["idle", null, []], `${what} ${when}`);
        assert.equal(main().split(overFor(end.reason)).length, 2, `${what} ${when}: said once`);
        assert.equal(sendButton().disabled, true, `${what} ${when}`);
        assert.match(sendButton().title, /^This task has ended/);
        await pressEnter();
        assert.equal(sent(p), before, `${what} ${when}: nothing is sent`);
        assert.equal($("[data-composer]").value, "And in French", `${what} ${when}: the text stays`);
      };
      await over("live");
      // The workspace is deleted a little later, which is said with the state alone.
      p.endSandbox(id, end);
      await app.settle(30);
      await over("once it is deleted");
      await app.open(p.endpoint, p.fetch);
      await app.openChat("Greet by name");
      await until("told again", () => main().includes(overFor(end.reason)));
      await type("And in French");
      await over("after a reload");
      // The text goes along to the new task.
      await click(button("Start a new task", $("main")));
      await until("a new draft", () => s().selectedWorkspace !== id);
      assert.equal(s().drafts[app.sessionOf(s().selectedWorkspace)], "And in French");
      assert.equal(sendButton().disabled, false);
      assert.equal(sent(p), before);
    });
});

test("a turn that finishes just before the end is finished, and a message that waited for it is not lost", async () => {
  for (const keeps of [true, false])
    await run({ launch: () => "keeps-running" }, async (p) => {
      const id = await p.start("Long job");
      await app.open(p.endpoint, stays(p));
      await app.openChat("Long job");
      await until("running", () => view().state === "running");
      await type("And docs");
      await pressEnter();
      assert.deepEqual(view().queued.map((q) => q.text), ["And docs"]);
      p.endSandbox(id, { last: true, keeps, released: false });
      await until(`keeps: ${keeps}`, () => main().includes(TIME_UP));
      await app.settle(30);
      assert.deepEqual([view().state, view().error, alerts()], ["idle", null, []]);
      assert.equal(p.tasks.get(id).turns.length, 1);
      assert.deepEqual(view().queued.map((q) => q.text), ["And docs"]);
      assert.equal(sendButton().disabled, true);
      await type("In German");
      await click(button("Start a new task", $("main")));
      await until("a new draft", () => s().selectedWorkspace !== id);
      assert.equal(s().drafts[app.sessionOf(s().selectedWorkspace)], "And docs\n\nIn German");
    });
});

test("a message sent before the app knows that the task has ended comes back, and the chat says why", async () => {
  for (const end of ENDS)
    await run({}, async (p) => {
      const id = await p.start("Greet by name");
      await app.open(p.endpoint, stays(p));
      await app.openChat("Greet by name");
      // The app hears of it only through the answer to the message.
      const events = p.tasks.get(id).events;
      p.tasks.get(id).events = { filter: () => [], push: (...e) => events.push(...e), at: (i) => events.at(i) };
      p.endSandbox(id, { ...end, released: false });
      p.tasks.get(id).events = events;
      await act(() => actions.send(app.sessionOf(id), "And in French"));
      const what = JSON.stringify(end);
      const { outgoing } = s().views[app.sessionOf(id)];
      assert.deepEqual([outgoing.state, outgoing.text, outgoing.reason, outgoing.action], ["refused", "And in French", "This task has ended. Start a new task to go on.", "new-task"], what);
      assert.ok(main().includes(overFor(end.reason)), what);
      assert.equal(sendButton().disabled, true, what);
    });
});

test("a failed or stopped task keeps its own words when its workspace ends", async () => {
  for (const keeps of [true, false]) {
    await run({ launch: () => "turn-fails" }, async (p) => {
      const id = await p.start("Break it");
      await app.open(p.endpoint, stays(p));
      await app.openChat("Break it");
      p.endSandbox(id, { keeps });
      await until("told", () => view().ended);
      for (const when of ["live", "after a reload"]) {
        assert.equal(alerts().length, 1, when);
        assert.match(alerts()[0], /The agent stopped with an error: .*overloaded/, when);
        assert.doesNotMatch(main(), /allocation|is finished|time limit/, when);
        assert.equal(view().state, "error", when);
        assert.equal(sendButton().disabled, true, when);
        if (when === "live") {
          await app.open(p.endpoint, p.fetch);
          await app.openChat("Break it");
          await until("read again", () => view().ended);
        }
      }
    });
    await run({ launch: () => "keeps-running" }, async (p) => {
      const id = await p.start("Long job");
      await app.open(p.endpoint, stays(p));
      await app.openChat("Long job");
      await until("running", () => view().state === "running");
      await act(() => api.cancelPrompt(app.sessionOf(id)));
      await until("stopped", () => view().state === "idle");
      assert.ok(!main().includes(TIME_UP));
      p.endSandbox(id, { keeps });
      await until("told", () => main().includes(TIME_UP));
      assert.deepEqual([view().state, view().error, alerts()], ["idle", null, []]);
      assert.equal(sendButton().disabled, true);
    });
  }
});

test("a failed task that then says its time is over keeps the agent's error, and names that reason only without one", async () => {
  const AGENT = "The agent stopped with an error: Internal error: model gpt-cheap is overloaded, try again later";
  const EXPIRED = "This task reached its time limit before the agent was done, so it was stopped. Your message was not sent again.";
  const errors = () => view().transcript.items.filter((it) => it.kind === "error").map((it) => it.text);
  for (const launch of ["turn-fails", "turn-fails-silently"])
    await run({ launch: () => launch }, async (p) => {
      const id = await p.start("Break it");
      await app.open(p.endpoint, stays(p));
      await app.openChat("Break it");
      await until("failed", () => alerts().length === 1);
      assert.doesNotMatch(main(), /allocation|time limit/, launch);
      const says = (when) => {
        const what = `${launch} ${when}`;
        assert.equal(view().state, "error", what);
        if (launch === "turn-fails") {
          assert.deepEqual(errors(), [AGENT], what);
          assert.equal(view().error, AGENT, what);
          assert.equal(alerts().length, 1, what);
          assert.doesNotMatch(main(), /allocation|time limit/, what);
        } else {
          assert.equal(errors().filter((error) => error === EXPIRED).length, 1, `${what}: ${JSON.stringify(errors())}`);
          assert.equal(view().error, EXPIRED, what);
          assert.ok(alerts().at(-1).startsWith(EXPIRED), what);
        }
        assert.ok(!main().includes(OVER), what);
        assert.equal(sendButton().disabled, true, what);
      };
      // The control that is reported next shows that the app has read the events before it.
      const heard = async (value) => {
        p.configure(id, mode(value));
        await until(value, () => view().config?.find((c) => c.id === "mode")?.currentValue === value);
      };
      p.endSandbox(id, { keeps: true, released: false });
      const { type: kind, payload } = p.tasks.get(id).events.at(-1);
      assert.deepEqual([kind, payload], ["status", { status: "failed", reason: "execution_allocation_expired" }]);
      await heard("default");
      says("live");
      p.endSandbox(id, { keeps: true });
      await heard("acceptEdits");
      says("once its workspace is deleted");
      await app.open(p.endpoint, p.fetch);
      await app.openChat("Break it");
      await until("read again", () => alerts().length > 0);
      says("after a reload");
    });
});

test("a finished task doesn't look busy while its workspace is taken down", () =>
  run({}, async (p) => {
    const id = await p.start("Greet by name");
    p.tasks.get(id).status = "cancelling";
    await app.open(p.endpoint, p.fetch);
    await app.openChat("Greet by name");
    await app.settle(20);
    assert.equal(view().state, "idle");
    assert.equal(sendButton().disabled, true, "it takes no message any more");
    assert.deepEqual(alerts(), []);
  }));

test("the changes a finished task saved stay readable after its workspace has ended", async () => {
  for (const end of [...ENDS, ...ENDS.map((end) => ({ ...end, released: false }))])
    await run({}, async (p) => {
      const what = JSON.stringify(end);
      const id = await p.start("Greet by name");
      p.endSandbox(id, end);
      await app.open(p.endpoint, p.fetch);
      await app.openChat("Greet by name");
      const panel = await openPanel();
      await until(what, () => /saved diff/.test(panel()));
      assert.match(panel(), /[1-9]\d* changed files? · saved diff/, what);
      assert.ok(!$("#workspace-details [role=alert]"), what);
      assert.doesNotMatch(panel(), /no longer stored|internal|HTTP/, what);
    });
});

test("a full list of public repositories is said in the cloud's words, whichever they are", () =>
  run({}, async (p) => {
    await app.open(p.endpoint, p.fetch);
    for (const said of ["The list of repositories is full", "You can add up to 5 public repositories."]) {
      p.changes.full = said;
      app.useStore.setState({ toast: null });
      await act(() => actions.addRepo("octo/new"));
      assert.equal(s().toast?.text, `${said.replace(/\.$/, "")}.`);
      assert.ok(!s().repos.some((r) => r.name === "octo/new"));
    }
  }));

test("a task that was cut off in the middle of a turn is still an error", () =>
  run({ launch: (body) => (body.prompt === "Long job" ? "keeps-running" : undefined) }, async (p) => {
    const id = await p.start("Long job");
    await app.open(p.endpoint, p.fetch);
    await app.openChat("Long job");
    p.endSandbox(id);
    await until("told", () => alerts().length > 0);
    assert.match(alerts()[0], /reached its time limit before/);
    assert.equal(view().state, "error");
    assert.ok(!main().includes(TIME_UP));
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
    await until("an error", () => panel().includes("The changes can't be shown right now. Try again in a moment."));
    assert.doesNotMatch(panel(), /verification/);
    assert.doesNotMatch(panel(), /no longer stored/);
  }));

const mode = (currentValue) => [{ id: "mode", category: "mode", name: "Mode", type: "select", currentValue, options: ["read-only", "auto", "full-access", "agent-full-access", "default", "acceptEdits", "bypassPermissions"].map((value) => ({ value, name: value })) }];

/** The mode in the composer: a button where Plan can be switched, else only a word, or nothing. */
const control = () => [...$("main [data-composer]").nextElementSibling.children].find((el) => /^(Auto|May ask|Plan)/.test(text(el)));
const word = () => (control() ? /^(Auto|May ask|Plan off|Plan)/.exec(text(control()))[0] : null);
const palette = () => act(async () => void win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true })));
const changed = (p) => p.requests.filter((r) => r.path.endsWith("/config")).map((r) => r.body);

test("the mode is named only once the agent has reported one", async () => {
  const asks = /may ask you before it changes files or runs commands/;
  const never = /edits files and runs commands without asking/;
  for (const [family, unknown, reported] of [
    ["codex", null, [["read-only", "May ask", asks], ["auto", "May ask", asks], ["something-new", null], ["agent-full-access", "Auto", never], ["full-access", "Auto", never]]],
    ["claude", "Plan off", [["default", "May ask", asks], ["acceptEdits", "May ask", asks], ["something-new", "Plan off"], ["bypassPermissions", "Auto", never]]],
  ])
    await run({}, async (p) => {
      const id = await p.start("Edit the readme", { family });
      await app.open(p.endpoint, p.fetch);
      await app.openChat("Edit the readme");
      const says = (shown, title, what) => {
        assert.equal(word(), shown, what);
        if (title) assert.match(control().title, title, what);
        else assert.doesNotMatch(control()?.title ?? "", /\bask|without/, what);
      };
      says(unknown, null, `${family}: nothing reported yet`);
      for (const [value, shown, title] of reported) {
        p.configure(id, mode(value));
        await until(value, () => view().config.find((c) => c.id === "mode")?.currentValue === value);
        says(shown, title, `${family}: ${value}`);
      }
      await app.open(p.endpoint, p.fetch);
      await app.openChat("Edit the readme");
      await until("read again", () => word() === "Auto");
      // Reading the label changes nothing about what the agent may do.
      assert.deepEqual(changed(p), []);
      if (family === "codex") return;
      await click(control());
      assert.equal(word(), "Plan");
      assert.deepEqual(changed(p), [{ plan: true }]);
      // A task that doesn't exist yet has no mode to report.
      await app.newChat();
      assert.equal(word(), "Plan off");
      await palette();
      await until("the palette", () => /Turn Plan on/.test(text(doc.body)));
      assert.doesNotMatch(text(doc.body), /Auto mode/);
      await palette();
    });
});

test("Plan is not offered for a Codex task, and none is started with it", () =>
  run({}, async (p) => {
    const id = await p.start("Edit the readme", { family: "codex" });
    p.configure(id, mode("full-access"));
    await app.open(p.endpoint, p.fetch);
    await app.openChat("Edit the readme");
    await until("the mode", () => word() === "Auto");
    assert.notEqual(control().tagName, "BUTTON");
    assert.doesNotMatch(control().title, /Plan/);
    const key = new win.KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
    await act(async () => void $("[data-composer]").dispatchEvent(key));
    assert.equal(key.defaultPrevented, false, "the key only moves the focus");
    await palette();
    await until("the palette", () => /New task in/.test(text(doc.body)));
    assert.doesNotMatch(text(doc.body), /Turn Plan/);
    await palette();
    assert.equal(view().plan, false);
    assert.deepEqual(changed(p), []);
    // Plan was on for Claude, then the user chose Codex.
    const session = app.sessionOf(await app.newChat());
    await click(control());
    assert.equal(word(), "Plan");
    await act(() => actions.configureCloudSession(session, "codex", "gpt-cheap"));
    assert.equal(word(), null);
    await app.send("Say hi");
    const { agent } = p.requests.filter((r) => r.method === "POST" && r.path === "/v1/tasks").at(-1).body;
    assert.deepEqual([agent.family, agent.plan], ["codex", false]);
    assert.equal(app.messages().at(-1), "assistant: Done: Say hi");
    assert.deepEqual(alerts(), []);
  }));

test("a switch to Plan that didn't happen isn't shown", () =>
  run({}, async (p) => {
    const id = await p.start("Edit the readme", { family: "claude" });
    p.configure(id, mode("default"));
    await app.open(p.endpoint, stays(p));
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
      await until(title, () => /\btrunk\b/.test(header()));
      assert.doesNotMatch(header(), /\bmain\b|→/);
    }
    // Known by now, also for the repository's other chats.
    await app.openChat("Second");
    assert.match(header(), /\btrunk\b/);
    assert.equal(p.github.asked.filter((path) => path === "/repos/octo/hello").length, 1);
    await app.openChat("Unreachable");
    await until("asked", () => p.github.asked.includes("/repos/octo/down"));
    await app.settle(20);
    assert.doesNotMatch(header(), /→|trunk|main/);
    assert.equal(s().toast, null);
  }));

const NOTICE = "Model metadata for `gpt-cheap` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.";

test("only Codex's own notice about model metadata is left out of the chat", () =>
  run({ launch: () => "keeps-running" }, async (p) => {
    const id = await p.start("Go", { family: "codex" });
    p.say(id, NOTICE);
    await app.open(p.endpoint, p.fetch);
    await app.openChat("Go");
    assert.deepEqual(app.messages(), ["user: Go"]);
    p.say(id, NOTICE);
    p.say(id, "Looking.");
    await until("live", () => app.messages().length === 2);
    assert.equal(app.messages()[1], "assistant: Looking.");
    // Anything that isn't exactly the notice stays, whole.
    const others = [
      " Warning: the tests are slow.",
      `${NOTICE} The task stops now.`,
      `Warning: ${NOTICE}`,
      "Model metadata for `gpt-cheap` not found.",
      "Model metadata for `gpt-cheap` not found. Defaulting to fallback metadata; the task may fail.",
      `The log says: ${NOTICE}`,
    ];
    for (const other of others) {
      p.say(id, other);
      await until(other, () => app.messages()[1].endsWith(other));
    }
    assert.equal(app.messages()[1], `assistant: Looking.${others.join("")}`);
    // Another agent that writes the same sentence means something else by it.
    p.say(await p.start("Quote it", { family: "claude" }), NOTICE);
    await app.open(p.endpoint, p.fetch);
    await app.openChat("Go");
    assert.equal(app.messages()[1], `assistant: Looking.${others.join("")}`, "after a reload");
    await app.openChat("Quote it");
    assert.deepEqual(app.messages(), ["user: Quote it", `assistant: ${NOTICE}`]);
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
    await assert.rejects(begin(), (e) => e.message.startsWith(`${LIMITED} in 2 minutes (Suneiro Cloud account_changes_rate_limited, `));
    assert.deepEqual(await state(), before);
    p.changes.refuse = undefined;
    const { consentId } = await begin();
    p.changes.refuse = {};
    await assert.rejects(begin(), /Try again later \(Suneiro Cloud /);
    assert.equal((await state()).consentId, consentId);
  }));

test("the desktop keeps its words for the mode, and has no Plan switch for a Codex cloud task", async () => {
  const { createServer } = await import("vite");
  const { createRoot } = await import("react-dom/client");
  const server = await createServer({ root: fileURLToPath(new URL("../..", import.meta.url)), logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
  try {
    const [{ Chat }, store, { setTransport }, { emptyTranscript }] = await Promise.all(["/src/components/Chat.tsx", "/src/lib/store.ts", "/src/lib/transport.ts", "/src/lib/transcript.ts"].map((path) => server.ssrLoadModule(path)));
    setTransport({ kind: "tauri", subscribe: async () => {}, stream: async () => {}, invoke: async () => null });
    const blank = { loaded: true, transcript: emptyTranscript(), state: "idle", plan: false, commands: [], permissions: [], questions: [], queued: [], queueHeld: false, unread: false, capabilities: null };
    const session = { id: "c", workspaceId: "w", agentId: "codex", acpSessionId: null, title: "", createdAt: 1, model: null, effort: null, parentSessionId: null };
    for (const [agentId, path, offered] of [["codex", "/tmp/w", true], ["claude", "phantom://w", true], ["codex", "phantom://w", false]]) {
      store.useStore.setState({ ready: true, workspaces: [{ id: "w", repoId: "r", name: "w", branch: "b", baseBranch: "main", path, status: "ready", createdAt: 1, title: "", archivedAt: null, unread: false }], sessions: { w: [{ ...session, agentId }] }, views: { c: { ...blank, config: mode("read-only") } } });
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const ui = createRoot(container);
      await act(async () => ui.render(createElement(Chat, { sessionId: "c", workspaceId: "w" })));
      const label = [...container.querySelectorAll("button")].find((b) => /⇧⇥/.test(b.textContent));
      assert.equal(!!label, offered, `${agentId}, ${path}`);
      if (offered) {
        assert.match(text(label), /^Auto/, path);
        assert.match(label.title, /^Auto: the agent edits files and runs commands without asking\./);
      }
      await act(async () => ui.unmount());
      container.remove();
    }
  } finally {
    await server.close();
  }
});

// ---- The machine of a task is lost ----

const LOST = "The connection to the cloud computer was lost, so the task was stopped. Your message was not sent again.";
const lostWhile = (command) => `The connection to the cloud computer was lost while ${command} was running, so the task was stopped. Your message was not sent again.`;
const NOTHING_SAVED = "No changed files were saved in this task.";
/** What each red box says, without its task, code and time. */
const said = () => [...doc.querySelectorAll("main [role=alert] > p:first-child")].map(text);
const step = (p, id, toolCallId, update) => p.emit(id, "acp", { update: { sessionUpdate: update.status === "completed" || update.status === "failed" ? "tool_call_update" : "tool_call", toolCallId, ...update } });
const running = (command, more) => ({ kind: "execute", status: "in_progress", title: command, rawInput: { command: ["/bin/bash", "-lc", command] }, ...more });
const lose = (p, id, how) => p.endSandbox(id, { reason: "runner_lease_expired", ...how });
const longJob = { launch: () => "keeps-running" };
/** The chat of a task whose machine was lost after `before`, read from its events. */
const lostChat = (before, body, options = longJob) =>
  run(options, async (p) => {
    const id = await p.start("Long job");
    await before(p, id);
    lose(p, id);
    await app.open(p.endpoint, stays(p));
    await app.openChat("Long job");
    await until("told", () => said().length > 0);
    await body(p, id);
  });

test("a lost machine: the chat names the command that ran and says that nothing was saved, once each, live, after status checks and after a reload", () =>
  run(longJob, async (p) => {
    const id = await p.start("Long job");
    await app.open(p.endpoint, stays(p));
    await app.openChat("Long job");
    step(p, id, "s1", running("pnpm install"));
    step(p, id, "s1", { status: "completed" });
    step(p, id, "s2", running("pnpm build"));
    p.missSave(id);
    await until("nothing saved", () => said().length === 1);
    lose(p, id);
    await until("the end", () => said().length === 2);
    const says = async (when) => {
      await app.settle(20);
      assert.deepEqual(said(), [NOTHING_SAVED, lostWhile("pnpm build")], when);
      assert.equal(text($("main [role=alert] > p:first-child code")), "pnpm build", `${when}: in the code font`);
      for (const sentence of said()) assert.doesNotMatch(sentence, /\d:\d\d|[Mm]emory/, when);
      assert.ok(button("Start a new task with this message", $("main")), when);
      assert.ok(button("Copy details", $("main")), when);
      assert.match(alerts()[1], new RegExp(`${id} · runner_lease_expired · `), when);
    };
    await says("live");
    for (const check of ["one status check", "two status checks"]) {
      await act(() => actions.reconnectCloud(app.sessionOf(id)));
      await says(check);
    }
    await app.open(p.endpoint, stays(p));
    await app.openChat("Long job");
    await until("read again", () => said().length === 2);
    await says("after a reload");
    await act(() => actions.reconnectCloud(app.sessionOf(id)));
    await says("after a reload and a status check");
    // The support details have the task, the code and the time, and nothing of what ran.
    let copied = "";
    Object.defineProperty(win.navigator, "clipboard", { configurable: true, value: { writeText: async (words) => void (copied = words) } });
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: win.navigator });
    await click(button("Copy details", $("main [role=alert] code").closest("[role=alert]")));
    assert.match(copied, /Error: runner_lease_expired/);
    assert.doesNotMatch(copied, /pnpm/);
  }));

for (const [what, after, expected] of [
  ["it still runs", () => {}, lostWhile("pnpm build")],
  ["it had ended just before", (p, id) => step(p, id, "s1", { status: "completed" }), LOST],
  ["another had started just before", (p, id) => step(p, id, "s2", running("pnpm test")), lostWhile("pnpm test")],
])
  test(`a status check tells the end before the events do (${what}): the same as from the history`, () =>
    run(longJob, async (p) => {
      const id = await p.start("Long job");
      step(p, id, "s1", running("pnpm build"));
      const net = stays(p);
      const held = { check: false, events: false };
      const page = async (url, init) => {
        const { pathname } = new URL(url);
        if (held.events && pathname === `/v1/tasks/${id}/events`) throw new TypeError("Failed to fetch");
        if (held.check && pathname === `/v1/tasks/${id}`) {
          Object.assign(held, { check: false, events: true });
          after(p, id);
          lose(p, id, { keeps: true });
        }
        return net(url, init);
      };
      // Without the stream: it would bring the events.
      let cut = true;
      await app.open(p.endpoint, (url, init) => (cut && String(init?.headers?.Accept).includes("event-stream") ? Promise.reject(new TypeError("Failed to fetch")) : page(url, init)));
      await app.openChat("Long job");
      held.check = true;
      await act(() => actions.reconnectCloud(app.sessionOf(id)).catch(() => {}));
      await until("the status check", () => said().length > 0);
      assert.ok(!view().transcript.items.some((it) => it.kind === "turnEnd"), "its events are not here yet");
      held.events = cut = false;
      await act(() => actions.reconnectCloud(app.sessionOf(id)));
      await until("the events", () => view().transcript.items.some((it) => it.kind === "turnEnd"));
      await app.settle(20);
      assert.deepEqual(said(), [expected]);
      await app.open(p.endpoint, net);
      await app.openChat("Long job");
      await until("read again", () => said().length > 0);
      assert.deepEqual(said(), [expected], "from the history");
    }));

test("only a command that still ran in this turn is named, and the newest of several", async () => {
  const edit = { kind: "edit", status: "in_progress", title: "Edit src/app.ts", rawInput: { file_path: "src/app.ts" } };
  const waits = (p, id, toolCallId, command) => {
    p.emit(id, "permission", { request: { id: `ask-${toolCallId}`, version: 1, kind: "permission", options: [], acpRequest: { toolCall: { toolCallId, ...running(command) } } } });
  };
  for (const [what, before, expected] of [
    ["no step", () => {}, LOST],
    ["only words of the agent", (p, id) => p.say(id, "Now I run `pnpm build`."), LOST],
    ["a step with a result", (p, id) => (step(p, id, "s1", running("pnpm build")), step(p, id, "s1", { status: "completed" })), LOST],
    ["a failed one", (p, id) => (step(p, id, "s1", running("pnpm build")), step(p, id, "s1", { status: "failed" })), LOST],
    ["an exit code without a status", (p, id) => (step(p, id, "s1", running("pnpm build")), p.emit(id, "acp", { update: { sessionUpdate: "tool_call_update", toolCallId: "s1", rawOutput: { exit_code: 1, formatted_output: "" } } })), LOST],
    ["two that run", (p, id) => (step(p, id, "s1", running("pnpm dev")), step(p, id, "s2", running("pnpm build"))), lostWhile("pnpm build")],
    ["the newer one has ended", (p, id) => (step(p, id, "s1", running("pnpm dev")), step(p, id, "s2", running("pnpm build")), step(p, id, "s2", { status: "completed" })), lostWhile("pnpm dev")],
    ["a file edit after it", (p, id) => (step(p, id, "s1", running("pnpm build")), step(p, id, "s2", edit)), lostWhile("pnpm build")],
    ["only a file edit", (p, id) => step(p, id, "s1", edit), LOST],
    // Claude's adapter says `pending` until the result is there.
    ["one that is called pending", (p, id) => step(p, id, "s1", running("pnpm build", { status: "pending" })), lostWhile("pnpm build")],
    // It never started.
    ["one that waited for the user's permission", (p, id) => (step(p, id, "s1", running("pnpm dev")), step(p, id, "s2", running("rm -r dist", { status: "pending" })), waits(p, id, "s2", "rm -r dist")), lostWhile("pnpm dev")],
    ["a message sent while it runs", (p, id) => (step(p, id, "s1", running("pnpm build")), p.emit(id, "user_message", { text: "And the docs", steering: true })), lostWhile("pnpm build")],
  ])
    await lostChat(before, () => assert.deepEqual(said(), [expected], what));
});

test("a command of an earlier turn is not named", () =>
  run({ ...longJob, repliesRun: true }, async (p) => {
    const id = await p.start("Long job");
    step(p, id, "s1", running("pnpm dev"));
    p.finish(id, "It runs in the background.");
    await p.fetch(`${p.endpoint}/v1/tasks/${id}/messages`, { method: "POST", headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify({ prompt: "Go on" }) });
    assert.equal(p.tasks.get(id).turns.length, 2);
    lose(p, id);
    await app.open(p.endpoint, stays(p));
    await app.openChat("Long job");
    await until("told", () => said().length > 0);
    assert.deepEqual(said(), [LOST]);
  }));

test("the command is shown as one short line of plain text, and nothing in it is hidden, secret or HTML", async () => {
  const long = `pnpm exec eslint ${"src/components/ ".repeat(20)}`.slice(0, 300);
  const key = "sk-ant-api03-FAKEfake0123456789abcdef";
  for (const [what, call, shown] of [
    ["a list", { rawInput: { command: ["pnpm", "build", "--filter", "my app"] } }, "pnpm build --filter 'my app'"],
    ["a shell's script", { rawInput: { command: ["bash", "-lc", "pnpm build && pnpm test"] } }, "pnpm build && pnpm test"],
    ["a text", { rawInput: { command: "pnpm build" } }, "pnpm build"],
    ["only a title", { title: "pnpm build" }, "pnpm build"],
    ["a title in backticks", { title: "`pnpm build`" }, "pnpm build"],
    ["several lines", { rawInput: { command: "pnpm build\nrm -r dist\n" } }, "pnpm build"],
    ["an empty first line", { rawInput: { command: "\n  pnpm build\npnpm test" } }, "pnpm build"],
    ["300 characters", { rawInput: { command: long } }, `${long.slice(0, 80)}…`],
    ["80 characters", { rawInput: { command: long.slice(0, 80).replace(/ $/, "x") } }, long.slice(0, 80).replace(/ $/, "x")],
    ["a key", { rawInput: { command: `API_KEY=${key} pnpm build` } }, "API_KEY=[key] pnpm build"],
    // Cut first, half of it would stay.
    ["a key at the end of the 80 characters", { rawInput: { command: `pnpm exec deploy --environment production --region eu-west-1 --site ${key}` } }, "pnpm exec deploy --environment production --region eu-west-1 --site [key]"],
    ["a password after a flag", { rawInput: { command: ["deploy", "--password", "hunter 2", "--dry-run"] } }, "deploy --password … --dry-run"],
    ["characters that hide or turn the text", { rawInput: { command: "pnpm\u200b build \u202egnp.exe" } }, "pnpm⟨U+200B⟩ build ⟨U+202E⟩gnp.exe"],
    ["HTML", { rawInput: { command: "echo <img src=x onerror=alert(1)> **b**" } }, "echo <img src=x onerror=alert(1)> **b**"],
    ["an empty command and title", { title: " ", rawInput: { command: " \n " } }, null],
    ["a name that is no command yet", { title: "Terminal", rawInput: {} }, null],
  ])
    await lostChat(
      (p, id) => step(p, id, "s1", { kind: "execute", status: "in_progress", title: "Terminal", ...call }),
      () => {
        assert.deepEqual(said(), [shown === null ? LOST : lostWhile(shown)], what);
        assert.equal($("main [role=alert] code")?.textContent ?? null, shown, what);
        assert.ok(!$("main [role=alert] img, main [role=alert] strong"), what);
        // Found by what is on the screen.
        assert.doesNotMatch(JSON.stringify(view().transcript.items.find((it) => it.failure).failure), /pnpm|echo/, `${what}: not a part of the failure`);
      },
    );
});

test("the command never shows what stands after a flag for a secret, and everything else stays", async () => {
  const { shortCommand } = await import("../lib/taskFailure.ts");
  for (const [command, shown] of [
    ["deploy --token abcd1234efgh", "deploy --token …"],
    ["deploy --password hunter2", "deploy --password …"],
    ["curl -u admin:hunter2 now", "curl -u … now"],
    ["mysql -p hunter2", "mysql -p …"],
    // Written in another way.
    ["mysql -uadmin:hunter2 -phunter2 app", "mysql -u… -p… app"],
    ["curl -sSu admin:hunter2 now", "curl -sSu … now"],
    ["curl --user 'admin:hunter 2' now", "curl --user … now"],
    ["deploy --password 'hunter 2' --token \"a \\\" b\" now", "deploy --password … --token … now"],
    ["deploy --password hunter\\ 2 now", "deploy --password … now"],
    ["deploy --password 'it'\\''s hunter2' now", "deploy --password … now"],
    ["deploy --auth=hunter2 now", "deploy --auth=… now"],
    ["deploy --password=\"hunter 2\" now", "deploy --password=[key] now"],
    ["PASSWORD=\"hunter 2\" deploy", "PASSWORD=[key] deploy"],
    ["deploy --API-Key hunter2 --clientSecret hunter2", "deploy --API-Key … --clientSecret …"],
    ["openssl enc -passin pass:hunter2 -d", "openssl enc -passin … -d"],
    ["curl -H 'X-Pin: hunter2' now", "curl -H … now"],
    ["ssh host 'mysql --password hunter2'", "ssh host 'mysql --password …"],
    ["docker login --password-stdin -u admin:hunter2", "docker login --password-stdin -u …"],
    ["mysql --password -hunter2-", "mysql --password …"],
    ["deploy --password \"hunter 2\nmore\"", "deploy --password …"],
    ["cd app && deploy --token hunter2 && pnpm test", "cd app && deploy --token … && pnpm test"],
    // `-p` often means something harmless. It is hidden all the same: the app can't know.
    ["cargo test -p suneiro-core", "cargo test -p …"],
    // Nothing to hide.
    ...[
      "pnpm build",
      "pnpm --filter desktop build",
      "cd apps/web && pnpm install && pnpm test",
      "cargo test --workspace --no-fail-fast",
      "docker compose up -d --build",
      "docker login --password-stdin && docker push app",
      "mysql -p && pnpm build",
      "git push -u origin main",
      "python -u train.py --port 3000",
      "find . -path ./dist -prune -print",
      "rg -n 'token|password' src",
      "curl -sSfL page | tar -xz",
    ].map((same) => [same, same]),
  ])
    assert.equal(shortCommand(command), shown, command);
  // Long and hostile lines don't hold the page up.
  const started = Date.now();
  for (const part of ["-token", "-", "-p ", "--token ", "\"", "\\", "u:"]) shortCommand(part.repeat(50_000));
  assert.ok(Date.now() - started < 2_000, `${Date.now() - started} ms`);
});

test("no text says that memory was the reason, whatever the events could suggest", () =>
  run(longJob, async (p) => {
    const id = await p.start("Long job");
    step(p, id, "s1", running("pnpm build"));
    p.emit(id, "acp", { update: { sessionUpdate: "tool_call_update", toolCallId: "s1", status: "failed", rawOutput: { exit_code: 137, formatted_output: "", status: "failed" } } });
    step(p, id, "s2", running("pnpm test"));
    p.missSave(id);
    p.emit(id, "interrupted", { code: "runner_lease_expired", message: "Runner lease expired", outOfMemory: true });
    await app.open(p.endpoint, stays(p));
    await app.openChat("Long job");
    await until("told", () => said().length === 2);
    assert.deepEqual(said(), [NOTHING_SAVED, lostWhile("pnpm test")]);
    assert.doesNotMatch(main(), /memory/i);
  }));

test("every other end keeps its words, and names no command", async () => {
  for (const [end, expected] of [
    [(p, id) => p.endSandbox(id), "This task reached its time limit before the agent was done, so it was stopped. Your message was not sent again."],
    [(p, id) => p.endSandbox(id, { reason: "runner_stopped" }), "The cloud computer for this task stopped, or never started. Your message was not sent again."],
    [(p, id) => p.emit(id, "interrupted", { code: "execution_ended" }), "This task ended before the agent was done. Your message was not sent again."],
    [(p, id) => p.emit(id, "interrupted", { code: "runner_restarted" }), "The cloud computer restarted while it worked on your message. The message was not sent again."],
    // Also in the words of an older service.
    [(p, id) => p.emit(id, "turn_failed", { code: "runner_failed", message: "The cloud workspace had an internal error, so the task was stopped." }), "The cloud computer had an internal error, so the task was stopped."],
    [(p, id) => p.emit(id, "interrupted", {}), "This task was interrupted, and Suneiro Cloud gave no further reason. Your message was not sent again."],
    [(p, id) => p.emit(id, "turn_failed", { message: "overloaded" }), "The agent stopped with an error: overloaded"],
  ])
    await run(longJob, async (p) => {
      const id = await p.start("Long job");
      step(p, id, "s1", running("pnpm build"));
      end(p, id);
      await app.open(p.endpoint, stays(p));
      await app.openChat("Long job");
      await until(expected, () => said().length > 0);
      assert.deepEqual(said(), [expected]);
    });
  // A turn that had ended before its machine was lost: finished, or stopped by the person.
  for (const before of [(p, id) => p.finish(id), (p, id) => (p.emit(id, "cancelled", { stopReason: "cancelled" }), p.emit(id, "status", { status: "cancelled" }))])
    await run(longJob, async (p) => {
      const id = await p.start("Long job");
      step(p, id, "s1", running("pnpm dev"));
      before(p, id);
      p.emit(id, "status", { status: p.tasks.get(id).status, reason: "runner_lease_expired" });
      await app.open(p.endpoint, stays(p));
      await app.openChat("Long job");
      await until("told", () => main().includes(OVER));
      assert.deepEqual(said(), []);
      assert.doesNotMatch(main(), /was running/);
    });
});

test("the events can name the lost machine in another order: the same row; and nothing ran any more in a turn that had failed before", async () => {
  const code = "runner_lease_expired";
  const GAVE_NO_REASON = "This task failed, and Suneiro Cloud gave no further reason. Your message was not sent again.";
  for (const [what, events, expected] of [
    ["the task, then the turn", [["status", { status: "interrupted", reason: code }], ["interrupted", { code }]], [lostWhile("pnpm build")]],
    ["the turn, then the task", [["interrupted", { code }], ["status", { status: "interrupted", reason: code }]], [lostWhile("pnpm build")]],
    ["the turn without a reason, then the task", [["interrupted", {}], ["status", { status: "interrupted", reason: code }]], [lostWhile("pnpm build")]],
    ["an end with a word of its own", [["interrupted", { code, stopReason: "runner_lost" }]], [lostWhile("pnpm build")]],
    ["two ends", [["interrupted", { code }], ["interrupted", { code }]], [lostWhile("pnpm build")]],
    ["a turn that had failed", [["turn_failed", {}], ["status", { status: "failed", reason: code }]], [GAVE_NO_REASON, LOST]],
  ])
    await run(longJob, async (p) => {
      const id = await p.start("Long job");
      step(p, id, "s1", running("pnpm build"));
      for (const [type, payload] of events) p.emit(id, type, payload);
      await app.open(p.endpoint, stays(p));
      await app.openChat("Long job");
      await until(what, () => said().length > 0);
      assert.deepEqual(said(), expected, what);
    });
});

test("a status check from before the events, told after them, adds nothing", async () => {
  const { applyEvents, emptyTranscript } = await app.load("/src/lib/transcript.ts");
  const event = (cloudSeq, more) => ({ sessionId: "chat", cloudSeq, ...more });
  const failure = (code, message) => ({ taskId: "task", code, at: 1, message, next: "new-task" });
  const history = [
    event(1, { type: "userMessage", text: "Go", ts: 1, images: [] }),
    event(2, { type: "sessionUpdate", update: { sessionUpdate: "tool_call", toolCallId: "s1", ...running("pnpm build") } }),
    event(3, { type: "turnEnd", stopReason: "interrupted", ts: 2, failure: failure("runner_lease_expired", LOST) }),
  ];
  const { items } = applyEvents(emptyTranscript(), history);
  assert.equal(items.at(-1).command, "pnpm build");
  // As the store does when a chat is opened: the task was read first, and named no reason.
  const check = { type: "sessionState", sessionId: "chat", state: "error", error: "raw", ended: true, failure: failure("interrupted", "This task was interrupted") };
  assert.deepEqual(applyEvents(emptyTranscript(), [...history, check]).items, items);
});

test("without saved changes the Changes panel says so, and speaks of pushed branches only where a task can push", async () => {
  for (const gitPublish of [true, false])
    await run({ ...longJob, features: { gitPublish } }, async (p) => {
      const id = await p.start("Long job");
      lose(p, id);
      await app.open(p.endpoint, p.fetch);
      await app.openChat("Long job");
      const panel = await openPanel();
      await until("said", () => /No changed files/.test(panel()));
      assert.equal(text([...doc.querySelectorAll("#workspace-details p")].find((el) => /No changed files/.test(text(el)))), `The task's sandbox has ended. ${NOTHING_SAVED}${gitPublish ? " Pushed branches are on GitHub." : ""}`);
    });
});
