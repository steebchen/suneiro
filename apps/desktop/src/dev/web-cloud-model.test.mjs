import assert from "node:assert/strict";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// Web: the model of a cloud task, from the choice to the request that starts the task. The real screens, store and transport
// on the in-memory Phantom; the test decides when a choice is stored.
const app = await webApp({ width: 390, height: 844 });
const { s, act, api, actions, fake, settle, until, text, $, button, click, doc, win } = app;
test.after(() => app.stop());

const LUNA = { id: "gpt-6-luna", name: "GPT-6 Luna" };
const ASTRA = { id: "gpt-6-astra", name: "GPT-6 Astra" };
const HAIKU = { id: "claude-haiku-5", name: "Claude Haiku 5" };
const agent = (family, models, more) => ({ family, available: true, images: true, models: models.map((m) => m.id), modelDetails: models, ...more });
const CHOOSE = "Choose the model for this task";
const KEEPS = "A task keeps its model. Start a new task to use another one.";
const chooseAnother = (name) => `${name} is no longer offered in Suneiro Cloud. Choose another model.`;
const startAnother = (name) => `${name} is no longer offered in Suneiro Cloud. Start a new task to go on.`;
const notChanged = (name) => `The model wasn't changed, so your message was not sent. Choose again, or send it with ${name}.`;

const { configureCloudSession: store } = api;
let runs = 700;
/** One test's cloud and a fresh browser. */
const run = async (agents, body, options = {}) => {
  app.clearStorage();
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), agents, ...options });
  try {
    await app.open(p.endpoint, p.fetch);
    await body(p, agents);
  } finally {
    api.configureCloudSession = store;
    await app.close();
  }
};
/** The next choices are stored only when the test says so, or fail. */
const hold = () => {
  let go;
  const answer = new Promise((resolve, reject) => (go = { store: resolve, fail: () => reject(new Error("Suneiro Cloud didn't take it")) }));
  let asked = 0;
  api.configureCloudSession = async (...args) => {
    asked++;
    await answer;
    return store(...args);
  };
  return { asked: () => asked, store: () => act(async () => go.store()), fail: () => act(async () => go.fail()) };
};

const composer = () => $("[data-composer]");
const type = (value) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value").set.call(composer(), value);
    composer().dispatchEvent(new win.Event("input", { bubbles: true }));
  });
const press = (el, key) => act(async () => void el.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
const enter = () => press(composer(), "Enter");
const picker = () => $('main button[aria-label^="Model: "]');
const menu = () => $("[role=menu]");
const choices = () => [...doc.querySelectorAll("[role=menuitemradio]")];
/** The model's name, as a button or as plain text. */
const shown = () => text($("main [data-cloud-model]"));
const notice = () => text($("main [data-model-notice]"));
const pick = async (name) => {
  await click(picker());
  await click(choices().find((c) => text(c).split(" · ")[0] === name));
};
const sessionId = () => app.sessionOf(s().selectedWorkspace);
const starts = (p) => p.requests.filter((r) => r.method === "POST" && r.path === "/v1/tasks");
const messages = (p) => p.requests.filter((r) => r.method === "POST" && r.path.endsWith("/messages"));
const sentWith = (p) => starts(p).map((r) => [r.body.agent.family, r.body.agent.model, r.body.prompt]);
const sendButton = () => [...doc.querySelectorAll("main button")].filter((b) => b.closest("[data-composer]") === null).at(-1);
const attach = async () => {
  const path = await api.saveAttachment("image/png", "iVBORw0KGgo=");
  await act(async () => actions.setAttachments(sessionId(), [...(s().attachments[sessionId()] ?? []), path]));
  return path;
};
const attached = () => s().attachments[sessionId()] ?? [];
const answered = (words) => until(`an answer to ${words}`, () => app.messages().at(-1)?.startsWith("assistant: ") && app.messages().includes(`user: ${words}`));

// ---- What is shown ----

test("one model: plain text, by its name if the cloud has one, and nothing to click", () =>
  run([agent("codex", [LUNA])], async (p) => {
    await app.newChat();
    assert.equal(shown(), "GPT-6 Luna");
    assert.ok(!picker());
    assert.ok(!$("main select"));
    await type("Fix it");
    await enter();
    await answered("Fix it");
    assert.deepEqual(sentWith(p), [["codex", LUNA.id, "Fix it"]]);
  }));

test("one model of a cloud that has no names: its ID", () =>
  run([{ family: "codex", available: true, images: false, models: [LUNA.id] }], async () => {
    await app.newChat();
    assert.equal(shown(), LUNA.id);
    assert.ok(!picker());
  }));

for (const [what, modelDetails] of [
  ["not a list", { id: LUNA.id, name: "Wrong" }],
  ["wrong entries", [null, 7, "x", [], { id: LUNA.id }, { id: LUNA.id, name: 7 }, { id: LUNA.id, name: "  " }, { id: 1, name: "One" }, { id: "gpt-unknown", name: "Unknown", priceClass: "low" }]],
])
  test(`broken details (${what}): the IDs, and no model that isn't offered`, () =>
    run([{ family: "codex", available: true, images: false, models: [LUNA.id, ASTRA.id], modelDetails }], async () => {
      await app.newChat();
      assert.equal(shown(), LUNA.id);
      await click(picker());
      assert.deepEqual(choices().map(text), [LUNA.id, ASTRA.id]);
    }));

test("two agents: their names are headings, and a choice across them starts the task with the other one", () =>
  run([agent("codex", [LUNA]), agent("claude", [{ ...HAIKU, priceClass: "low" }])], async (p) => {
    await app.newChat();
    assert.equal(shown(), "GPT-6 Luna");
    await click(picker());
    assert.deepEqual([...menu().querySelectorAll("[data-heading], [role=menuitemradio]")].map(text), ["Codex", "GPT-6 Luna", "Claude Code", "Claude Haiku 5"]);
    assert.deepEqual([...menu().querySelectorAll("[role=group]")].map((g) => g.getAttribute("aria-label")), ["Codex", "Claude Code"]);
    await click(choices()[1]);
    await until("chosen", () => shown() === "Claude Haiku 5" && picker().getAttribute("aria-busy") !== "true");
    await type("Fix it");
    await enter();
    await answered("Fix it");
    assert.deepEqual(sentWith(p), [["claude", HAIKU.id, "Fix it"]]);
  }));

test("an agent without a model gets no heading, and one that isn't available has nothing to choose", () =>
  run([agent("codex", [LUNA, ASTRA]), agent("claude", []), agent("opencode", [HAIKU], { available: false })], async () => {
    await app.newChat();
    await click(picker());
    assert.deepEqual(choices().map(text), ["GPT-6 Luna", "GPT-6 Astra"]);
    assert.equal(menu().querySelectorAll("[role=group]").length, 0);
    assert.doesNotMatch(text(menu()), /Codex|Claude/);
  }));

test("by keyboard and for a screen reader; the menu stays inside a narrow screen", () =>
  run([agent("codex", [LUNA, ASTRA, { id: "gpt-6-long", name: `GPT-6 ${"Long".repeat(30)}` }])], async () => {
    await app.newChat();
    assert.equal(picker().getAttribute("aria-label"), "Model: GPT-6 Luna");
    assert.equal(picker().title, CHOOSE);
    assert.equal(picker().getAttribute("aria-haspopup"), "menu");
    await click(picker());
    assert.equal(picker().getAttribute("aria-expanded"), "true");
    assert.deepEqual(choices().map((c) => c.getAttribute("aria-checked")), ["true", "false", "false"]);
    const focused = () => choices().indexOf(doc.activeElement);
    assert.equal(focused(), 0, "the chosen one has the focus");
    for (const [key, at] of [["ArrowDown", 1], ["End", 2], ["ArrowDown", 0], ["ArrowUp", 2], ["Home", 0]]) {
      await press(doc.activeElement, key);
      assert.equal(focused(), at, key);
    }
    await press(doc.activeElement, "Escape");
    assert.ok(!menu());
    assert.ok(doc.activeElement === picker(), "the focus goes back");
    await pick("GPT-6 Astra");
    await until("chosen", () => shown() === "GPT-6 Astra");
    assert.ok(!menu());
    assert.ok(doc.activeElement === picker(), "also after a choice");
    assert.equal(picker().getAttribute("aria-label"), "Model: GPT-6 Astra");
    await click(picker());
    assert.match(menu().className, /max-w-\[calc\(100vw-16px\)\]/);
    for (const row of choices()) assert.match(row.className, /min-h-10/);
  }));

// ---- What is shown is what is sent ----

test("the second model of the same agent: the task starts with it", () =>
  run([agent("codex", [LUNA, ASTRA])], async (p) => {
    await app.newChat();
    await pick("GPT-6 Astra");
    await settle(20);
    await type("Fix it");
    await enter();
    await answered("Fix it");
    assert.deepEqual(sentWith(p), [["codex", ASTRA.id, "Fix it"]]);
  }));

test("the config command stores the model of a chat that hasn't started, too", () =>
  run([agent("codex", [LUNA, ASTRA])], async (p) => {
    await app.newChat();
    await act(() => api.setConfig(sessionId(), "model", ASTRA.id));
    assert.equal(s().sessions[s().selectedWorkspace][0].model, ASTRA.id, "and the app hears of it");
    await assert.rejects(api.setConfig(sessionId(), "model", "gpt-unknown"));
    await app.send("Fix it");
    assert.deepEqual(sentWith(p), [["codex", ASTRA.id, "Fix it"]]);
  }));

test("a choice counts for its chat only, and is still there after a look at another chat", () =>
  run([agent("codex", [LUNA, ASTRA])], async (p) => {
    const first = await app.newChat();
    const held = hold();
    await pick("GPT-6 Astra");
    const second = await app.newChat();
    assert.equal(shown(), "GPT-6 Luna");
    await act(async () => actions.selectWorkspace(first));
    assert.equal(shown(), "GPT-6 Astra");
    assert.equal(picker().getAttribute("aria-busy"), "true", "still being stored");
    await act(async () => actions.selectWorkspace(second));
    await held.store();
    await act(async () => actions.selectWorkspace(first));
    await until("stored", () => picker()?.getAttribute("aria-busy") !== "true");
    assert.equal(shown(), "GPT-6 Astra");
    await type("Fix it");
    await enter();
    await answered("Fix it");
    assert.deepEqual(sentWith(p), [["codex", ASTRA.id, "Fix it"]]);
  }));

test("sent while the choice is being stored: the message waits in the text box, then goes out once with the new model", () =>
  run([agent("codex", [LUNA, ASTRA])], async (p) => {
    await app.newChat();
    const held = hold();
    await pick("GPT-6 Astra");
    assert.equal(picker().getAttribute("aria-busy"), "true");
    assert.ok(picker().querySelector(".animate-spin"));
    await type("Fix it");
    const image = await attach();
    assert.ok(!sendButton().querySelector(".animate-spin"));
    await enter();
    await enter();
    await settle(20);
    assert.equal(starts(p).length, 0);
    assert.equal(composer().value, "Fix it");
    assert.deepEqual(attached(), [image]);
    assert.equal(sendButton().getAttribute("aria-busy"), "true");
    assert.ok(sendButton().querySelector(".animate-spin"));
    assert.equal(held.asked(), 1);
    await held.store();
    await answered("Fix it");
    assert.deepEqual(sentWith(p), [["codex", ASTRA.id, "Fix it"]]);
    assert.equal(starts(p)[0].body.attachments.length, 1);
    assert.equal(composer().value, "");
    assert.deepEqual(attached(), []);
    assert.equal(shown(), "GPT-6 Astra");
    assert.equal(notice(), null);
  }));

test("the choice fails while a message waits: nothing is sent until the user sends it, with the old model", () =>
  run([agent("codex", [LUNA, ASTRA])], async (p) => {
    await app.newChat();
    const held = hold();
    await pick("GPT-6 Astra");
    await type("Fix it");
    const image = await attach();
    await enter();
    await held.fail();
    await until("the reason", () => s().toast?.text === "Suneiro Cloud didn't take it.");
    assert.equal(notice(), notChanged("GPT-6 Luna"));
    assert.equal(shown(), "GPT-6 Luna");
    assert.equal(composer().value, "Fix it");
    assert.deepEqual(attached(), [image]);
    await settle(30);
    assert.equal(starts(p).length, 0);
    await click(sendButton());
    await answered("Fix it");
    assert.deepEqual(sentWith(p), [["codex", LUNA.id, "Fix it"]]);
    assert.equal(starts(p)[0].body.attachments.length, 1);
    assert.equal(notice(), null);
  }));

test("after a failed choice the user chooses again: the notice goes, and the message is sent only by the user", () =>
  run([agent("codex", [LUNA, ASTRA])], async (p) => {
    await app.newChat();
    const held = hold();
    await pick("GPT-6 Astra");
    await type("Fix it");
    await enter();
    await held.fail();
    await until("the notice", notice);
    api.configureCloudSession = store;
    await pick("GPT-6 Astra");
    await until("chosen", () => shown() === "GPT-6 Astra" && !notice());
    await settle(20);
    assert.equal(starts(p).length, 0);
    await enter();
    await answered("Fix it");
    assert.deepEqual(sentWith(p), [["codex", ASTRA.id, "Fix it"]]);
  }));

test("the choice fails and no message waits: the old model and the reason, no notice", () =>
  run([agent("codex", [LUNA, ASTRA])], async (p) => {
    await app.newChat();
    const held = hold();
    await pick("GPT-6 Astra");
    await type("Fix it");
    await held.fail();
    await until("the reason", () => s().toast?.text === "Suneiro Cloud didn't take it.");
    assert.equal(shown(), "GPT-6 Luna");
    assert.notEqual(picker().getAttribute("aria-busy"), "true");
    assert.equal(notice(), null);
    assert.equal(starts(p).length, 0);
  }));

for (const [what, change, kept] of [
  ["changes the text", () => type("Fix it all"), "Fix it all"],
  ["changes the text and changes it back", async () => (await type("Fix it all"), await type("Fix it")), "Fix it"],
  ["adds a picture", attach, "Fix it"],
  ["leaves the chat", () => act(async () => actions.openHome()), "Fix it"],
])
  test(`while the message waits the user ${what}: it is not sent`, () =>
    run([agent("codex", [LUNA, ASTRA])], async (p) => {
      const chat = await app.newChat();
      const id = sessionId();
      const held = hold();
      await pick("GPT-6 Astra");
      await type("Fix it");
      await enter();
      await change();
      if (composer()) assert.notEqual(sendButton().getAttribute("aria-busy"), "true", "the button says so");
      await held.store();
      await settle(30);
      await act(async () => actions.selectWorkspace(chat));
      await settle(30);
      assert.equal(starts(p).length, 0);
      assert.equal(s().drafts[id], kept);
      assert.equal(composer().value, kept);
      assert.equal(shown(), "GPT-6 Astra", "the choice itself counts");
      await enter();
      await answered(kept);
      assert.deepEqual(sentWith(p), [["codex", ASTRA.id, kept]]);
    }));

test("while the message waits the chat becomes read-only: it is not sent, also not once the chat is back", () =>
  run([agent("codex", [LUNA, ASTRA])], async (p) => {
    await app.newChat();
    const held = hold();
    await pick("GPT-6 Astra");
    await type("Fix it");
    await enter();
    const repositories = p.repositories.splice(0);
    await app.look();
    await until("read-only", () => !composer());
    await held.store();
    p.repositories.push(...repositories);
    await app.look();
    await until("the text box", composer);
    await settle(30);
    assert.equal(starts(p).length, 0);
    assert.equal(composer().value, "Fix it");
    assert.equal(shown(), "GPT-6 Astra");
  }));

for (const end of ["store", "fail"])
  test(`signed out while the message waits, and the choice then ${end === "store" ? "is stored" : "fails"}: nothing is sent, shown or kept`, () =>
    run([agent("codex", [LUNA, ASTRA])], async (p) => {
      await app.newChat();
      const held = hold();
      await pick("GPT-6 Astra");
      await type("Secret plans");
      await enter();
      await act(() => api.cloudSignOut());
      await until("signed out", () => !s().cloudAccount?.connected);
      await held[end]();
      await settle(30);
      assert.equal(starts(p).length, 0);
      assert.equal(s().sessions[s().selectedWorkspace]?.[0]?.model ?? LUNA.id, LUNA.id);
      assert.doesNotMatch(app.stored(), /Secret plans|gpt-6-astra/);
      assert.doesNotMatch(text(doc.body), /Secret plans|didn't take it|wasn't changed/);
      assert.equal(s().toast?.text ?? null, null);
    }));

test("a refused first message is sent again while a choice is being stored: it waits, too", () =>
  run([agent("codex", [LUNA, ASTRA])], async (p) => {
    await app.newChat();
    p.capacity.refuse = { status: 429, code: "admission_paused", message: "internal" };
    await type("Fix it");
    await enter();
    await until("refused", () => button("Try again"));
    assert.equal(shown(), "GPT-6 Luna");
    p.capacity.refuse = undefined;
    const first = hold();
    await pick("GPT-6 Astra");
    await click(button("Try again"));
    await settle(20);
    assert.equal(starts(p).length, 1);
    await first.fail();
    await until("the notice", () => notice() === notChanged("GPT-6 Luna"));
    assert.ok(button("Try again"));
    assert.equal(starts(p).length, 1);
    const second = hold();
    await pick("GPT-6 Astra");
    await click(button("Try again"));
    await second.store();
    await answered("Fix it");
    assert.deepEqual(sentWith(p).map(([, model]) => model), [LUNA.id, ASTRA.id]);
  }));

// ---- A started task keeps its model ----

test("a started chat: plain text with two models, and no request to change the model", () =>
  run([agent("codex", [LUNA, ASTRA])], async (p) => {
    const chat = await app.newChat("Fix it");
    const still = async (when) => {
      assert.equal(shown(), "GPT-6 Luna", when);
      assert.ok(!picker(), when);
      assert.equal($("main [data-cloud-model]").title, KEEPS, when);
    };
    await still("after its first turn");
    const asked = p.requests.length;
    await assert.rejects(api.setConfig(sessionId(), "model", ASTRA.id), { message: KEEPS });
    await assert.rejects(api.configureCloudSession(sessionId(), "codex", ASTRA.id, null));
    assert.equal(p.requests.length, asked);
    await app.newChat();
    assert.ok(picker(), "a new one has the choice");
    await act(async () => actions.selectWorkspace(s().workspaces.find((w) => w.id === chat || w.title === "Fix it").id));
    await still("opened again");
    await app.open(p.endpoint, p.fetch);
    await app.openChat("Fix it");
    await still("after a reload");
  }));

for (const launch of ["waits", "keeps-running", "turn-fails"])
  test(`a task that ${launch === "waits" ? "waits to start" : launch === "keeps-running" ? "runs" : "failed"} has no choice either`, () =>
    run(
      [agent("codex", [LUNA, ASTRA])],
      async (p) => {
        await app.newChat();
        await type("Fix it");
        await enter();
        await until("the task", () => p.tasks.size && s().views[sessionId()]?.cloudConnection?.taskId);
        assert.equal(shown(), "GPT-6 Luna");
        assert.ok(!picker());
      },
      { launch: () => launch },
    ));

// ---- A started task goes on with another model ----

const SWITCHES = { features: { taskModels: true } };
const choicesOf = (p) => p.requests.filter((r) => r.method === "PUT" && r.path.endsWith("/model")).map((r) => r.body);
const lines = () => s().views[sessionId()].transcript.items.filter((it) => it.kind === "model").map((it) => it.to.model);

test("a started chat changes its model twice, in its agent and across agents: one chat with everything, also after a reload", () =>
  run(
    [agent("codex", [LUNA, ASTRA]), agent("claude", [HAIKU])],
    async (p) => {
      await app.newChat("Fix it");
      await pick("GPT-6 Astra");
      await until("the choice", () => shown() === "GPT-6 Astra");
      assert.deepEqual(lines(), [], "nothing has changed yet");
      assert.equal(messages(p).length, 0, "a choice sends nothing");
      await type("And the docs");
      await enter();
      await answered("And the docs");
      await until("the line", () => lines().length === 1);
      await pick("Claude Haiku 5");
      await until("the choice", () => shown() === "Claude Haiku 5");
      await type("And the tests");
      await enter();
      await answered("And the tests");
      await until("the line", () => lines().length === 2);
      assert.deepEqual(choicesOf(p), [{ model: ASTRA.id, family: "codex", credentialSource: "ploy_ai" }, { model: HAIKU.id, family: "claude", credentialSource: "ploy_ai" }]);
      assert.equal(p.tasks.size, 1, "the same task");
      const whole = () => {
        assert.deepEqual(lines(), [ASTRA.id, HAIKU.id]);
        assert.deepEqual(app.messages().filter((m) => m.startsWith("user: ")), ["user: Fix it", "user: And the docs", "user: And the tests"]);
        assert.equal(shown(), "Claude Haiku 5");
      };
      whole();
      await app.open(p.endpoint, p.fetch);
      await app.openChat("Fix it");
      await until("the chat", () => lines().length === 2);
      whole();
      assert.doesNotMatch(text($("main")), /phantom/i);
    },
    SWITCHES,
  ));

test("chosen while a turn runs: the turn goes on as it is, and the next message has the new model", () =>
  run(
    [agent("codex", [LUNA, ASTRA]), agent("claude", [HAIKU])],
    async (p) => {
      await app.newChat("Fix it");
      await type("And the docs");
      await enter();
      const [task] = p.tasks.values();
      await until("the turn", () => s().views[sessionId()]?.state === "running");
      await pick("Claude Haiku 5");
      await until("the choice", () => shown() === "Claude Haiku 5");
      assert.equal(task.agent.model, LUNA.id);
      assert.equal(s().views[sessionId()].state, "running");
      assert.deepEqual(lines(), []);
      // Taken back, and chosen again.
      await pick("GPT-6 Luna");
      await until("taken back", () => shown() === "GPT-6 Luna" && !task.nextAgent);
      await pick("Claude Haiku 5");
      await until("the choice", () => task.nextAgent?.model === HAIKU.id);
      await act(async () => p.finish(task.id));
      await until("the end", () => s().views[sessionId()]?.state === "idle");
      await type("And the tests");
      await enter();
      await until("the line", () => lines().length === 1);
      assert.equal(task.agent.model, HAIKU.id);
    },
    { ...SWITCHES, repliesRun: true },
  ));

test("Plan stays with an agent that has it, and goes with one that doesn't", () =>
  run(
    [agent("claude", [HAIKU]), agent("codex", [LUNA])],
    async (p) => {
      await app.newChat("Fix it");
      await act(async () => api.setPlanMode(sessionId(), true));
      const plan = () => s().views[sessionId()].plan;
      await until("plan", plan);
      await pick("GPT-6 Luna");
      await until("the choice", () => shown() === "GPT-6 Luna" && !plan());
      await pick("Claude Haiku 5");
      await until("taken back", () => shown() === "Claude Haiku 5" && plan());
      assert.equal(p.tasks.size, 1);
    },
    SWITCHES,
  ));

const SONNET = { id: "claude-sonnet-6", name: "Claude Sonnet 6" };
const costs = () => text($("main [data-switch-notice]"));
const stops = /Programs the agent left running, such as a dev server, stop with the switch/;

test("what the change costs is said at the text box before the next message, and is gone after it", () =>
  run(
    [agent("claude", [HAIKU, SONNET]), agent("codex", [LUNA], { credentialMode: "api_key" })],
    async (p) => {
      await app.newChat();
      await attach();
      await type("Fix it");
      await enter();
      await answered("Fix it");
      await act(async () => actions.togglePlan(sessionId()));
      const [task] = p.tasks.values();
      await until("plan", () => task.agent.plan === true);
      assert.ok(!$("main [data-switch-notice]"));
      // Inside the agent only the programs stop.
      await pick("Claude Sonnet 6");
      await until("the notice", () => costs().includes("Claude Sonnet 6"));
      assert.match(costs(), stops);
      assert.doesNotMatch(costs(), /Plan|image|key/);
      // The other agent: no Plan, no images, another payer. The menu says who pays before the choice, too.
      await click(picker());
      const row = choices().find((c) => text(c).startsWith("GPT-6 Luna"));
      assert.match(text(row), /Plan goes off.*your own API key/);
      assert.equal(choices().filter((c) => /Plan/.test(text(c))).length, 1, "the agent's own models keep it");
      await click(row);
      await until("the notice", () => costs().includes("GPT-6 Luna"));
      assert.match(costs(), stops);
      assert.match(costs(), /has no Plan in Suneiro Cloud.*may change files/);
      assert.match(costs(), /only the names of earlier images/);
      assert.match(costs(), /runs on your own API key/);
      assert.equal(choicesOf(p).at(-1).credentialSource, "api_key");
      assert.equal(messages(p).length, 0);
      await type("And the docs");
      await enter();
      await answered("And the docs");
      await until("no notice", () => !$("main [data-switch-notice]"));
      assert.equal(task.agent.credentialSource, "api_key");
    },
    SWITCHES,
  ));

test("the payer stays where the other agent has it, and a choice is taken back with everything it changed", () =>
  run(
    [agent("codex", [LUNA]), agent("claude", [HAIKU], { credentialMode: "api_key", credentialModes: ["api_key", "ploy_ai"] })],
    async (p) => {
      await app.newChat("Fix it");
      const [task] = p.tasks.values();
      task.agent.effort = "high";
      await app.look();
      await pick("Claude Haiku 5");
      await until("the choice", () => task.nextAgent?.model === HAIKU.id);
      assert.equal(task.nextAgent.credentialSource, "ploy_ai");
      assert.doesNotMatch(costs(), /key|plan/i);
      await pick("GPT-6 Luna");
      await until("taken back", () => shown() === "GPT-6 Luna" && !$("main [data-switch-notice]"));
      assert.equal(task.nextAgent, undefined);
    },
    SWITCHES,
  ));

for (const order of ["after", "before"])
  test(`Plan switched on ${order} the choice counts for the next message, also while a turn runs`, () =>
    run(
      [agent("claude", [HAIKU, SONNET])],
      async (p) => {
        await app.newChat("Fix it");
        const [task] = p.tasks.values();
        const plan = () => s().views[sessionId()].plan;
        if (order === "before") {
          await act(async () => actions.togglePlan(sessionId()));
          await until("plan", () => task.agent.plan === true);
        }
        await type("And the docs");
        await enter();
        await until("the turn", () => s().views[sessionId()]?.state === "running");
        await pick("Claude Sonnet 6");
        await until("the choice", () => task.nextAgent?.model === SONNET.id);
        const configs = () => p.requests.filter((r) => r.method === "PATCH" && r.path.endsWith("/config")).length;
        const before = configs();
        if (order === "after") await act(async () => actions.togglePlan(sessionId()));
        await until("Plan waits with the choice", () => task.nextAgent?.plan === true);
        await app.look();
        assert.ok(plan(), "and is shown");
        assert.equal(configs(), before, "the settings of the running turn are not touched");
        assert.deepEqual([task.nextAgent.model, task.nextAgent.credentialSource], [SONNET.id, "ploy_ai"]);
        // Off and on again.
        await act(async () => actions.togglePlan(sessionId()));
        await until("off", () => task.nextAgent.plan === false && !plan());
        await act(async () => actions.togglePlan(sessionId()));
        await until("on", () => task.nextAgent.plan === true && plan());
        // Another choice meanwhile keeps it.
        await pick("Claude Haiku 5");
        await until("the other choice", () => shown() === "Claude Haiku 5" && !(task.nextAgent?.model === SONNET.id));
        assert.ok((task.nextAgent ?? task.agent).plan && plan());
        await pick("Claude Sonnet 6");
        await until("the choice", () => task.nextAgent?.model === SONNET.id && task.nextAgent.plan === true);
        await act(async () => p.finish(task.id));
        await until("the end", () => s().views[sessionId()]?.state === "idle");
        await type("And the tests");
        await enter();
        await until("the turn", () => task.agent.model === SONNET.id);
        assert.equal(task.agent.plan, true);
        assert.ok(plan());
      },
      { ...SWITCHES, repliesRun: true },
    ));

test("a refused change: a sentence of its own for each reason, and the chat keeps its model", () =>
  run(
    [agent("codex", [LUNA, ASTRA])],
    async (p) => {
      await app.newChat("Fix it");
      for (const [status, code, said] of [
        [409, "model_switch_unavailable", "This task can't change its model. Start a new task to use another one."],
        [409, "connection_required", "This model runs on your own API key, and none is connected for it. Connect one, or choose another model."],
        [409, "task_unavailable", "This task is archived or deleted. Restore it first, if it is in the archive."],
        [410, "files_gone", "The files of this task are gone, so it can't go on. Start a new task."],
        [403, "execution_not_enabled", "Suneiro Cloud isn't open for your account yet."],
        [409, "provider_unavailable", "This agent isn't available in Suneiro Cloud right now. Choose another model."],
        [409, "payer_change_unconfirmed", "Another payer would pay for this model, so nothing was changed. Choose it again to see who."],
        [409, "plan_unavailable", "This agent has no Plan in Suneiro Cloud."],
      ]) {
        p.controls.refuseModel = { status, code };
        await pick("GPT-6 Astra");
        await until(code, () => s().toast?.text === said);
        assert.equal(shown(), "GPT-6 Luna", code);
        await act(async () => app.useStore.setState({ toast: null }));
      }
    },
    SWITCHES,
  ));

test("the chosen model can't start: the chat says so, and the message is in the text box again", () =>
  run(
    [agent("codex", [LUNA, ASTRA])],
    async (p) => {
      await app.newChat("Fix it");
      await pick("GPT-6 Astra");
      await until("the choice", () => shown() === "GPT-6 Astra");
      await type("And the docs");
      await enter();
      const [task] = p.tasks.values();
      await until("the turn", () => task.turns.length === 2 && app.messages().includes("user: And the docs"));
      const why = "The chosen model could not be started, and the message was not sent. It cost nothing. The chat and its files stay: send the message again in a moment, or choose another model.";
      await act(async () => {
        Object.assign(task, { pauseState: "pausing", pauseReason: "paused_at_limit" });
        p.emit(task.id, "interrupted", { code: "model_switch_failed", message: why });
      });
      await until("the text", () => composer().value === "And the docs");
      assert.ok(s().views[sessionId()].transcript.items.some((it) => it.kind === "error" && it.text === why));
      assert.ok(picker(), "another one can be chosen");
    },
    { ...SWITCHES, repliesWait: true },
  ));

test("the model of a started chat is gone: the user chooses another one and the message goes out in the same chat", () =>
  run(
    [agent("codex", [LUNA, ASTRA])],
    async (p, agents) => {
      await app.newChat("Fix it");
      await type("And the docs");
      withdraw(agents, LUNA);
      await app.look();
      await until("the notice", () => notice() === chooseAnother("GPT-6 Luna"));
      await pick("GPT-6 Astra");
      await until("no notice", () => !notice());
      assert.equal(composer().value, "And the docs");
      await enter();
      await answered("And the docs");
      assert.equal(p.tasks.size, 1);
    },
    SWITCHES,
  ));

// ---- A model that is gone ----

const withdraw = (agents, model) => {
  agents[0].models = agents[0].models.filter((id) => id !== model.id);
  agents[0].modelDetails = agents[0].modelDetails.filter(({ id }) => id !== model.id);
};

test("gone before the first message, and the page knows: the user chooses the only one left, and only then it is sent", () =>
  run([agent("codex", [LUNA, ASTRA])], async (p, agents) => {
    await app.newChat();
    await type("Fix it");
    withdraw(agents, LUNA);
    await app.look();
    await until("the notice", () => notice() === chooseAnother("GPT-6 Luna"));
    await enter();
    await settle(20);
    assert.equal(starts(p).length, 0);
    assert.equal(composer().value, "Fix it");
    assert.equal(shown(), "GPT-6 Luna", "nothing switches by itself");
    await click(picker());
    assert.deepEqual(choices().map(text), ["GPT-6 Astra"]);
    assert.equal(choices()[0].getAttribute("aria-checked"), "false");
    await click(choices()[0]);
    await until("chosen", () => !notice() && shown() === "GPT-6 Astra");
    assert.ok(!picker(), "one model, and the chat has it");
    assert.ok(doc.activeElement === composer(), "the button is gone, so the text box has the focus");
    await settle(20);
    assert.equal(starts(p).length, 0);
    await enter();
    await answered("Fix it");
    assert.deepEqual(sentWith(p), [["codex", ASTRA.id, "Fix it"]]);
  }));

test("gone, chosen and sent at once: it waits for the choice; if that fails, the model is still gone", () =>
  run([agent("codex", [LUNA, ASTRA])], async (p, agents) => {
    await app.newChat();
    await type("Fix it");
    withdraw(agents, LUNA);
    await app.look();
    await until("the notice", notice);
    const failing = hold();
    await pick("GPT-6 Astra");
    await enter();
    await failing.fail();
    await until("the notice again", () => notice() === chooseAnother("GPT-6 Luna"));
    assert.equal(composer().value, "Fix it");
    const held = hold();
    await pick("GPT-6 Astra");
    await enter();
    await held.store();
    await answered("Fix it");
    assert.deepEqual(sentWith(p), [["codex", ASTRA.id, "Fix it"]]);
  }));

for (const known of [true, false])
  test(`gone before the first message, and ${known ? "the page hears of it only as it sends" : "only the cloud's refusal says so"}: the message is back in the text box`, () =>
    run([agent("codex", [LUNA, ASTRA])], async (p, agents) => {
      await app.newChat();
      const image = await attach();
      await type("Fix it");
      withdraw(agents, LUNA);
      // The transport reads it for another reason, and the app's own list is still the old one.
      if (known) {
        await act(() => api.cloudCapabilities(true));
        await act(async () => app.useStore.setState({ cloudCatalogs: { codex: { models: [{ value: LUNA.id, name: LUNA.name }, { value: ASTRA.id, name: ASTRA.name }], efforts: [], hasFast: false, updatedAt: 0 } } }));
      }
      await enter();
      await until("the notice", () => notice() === chooseAnother("GPT-6 Luna"));
      assert.equal(composer().value, "Fix it");
      assert.deepEqual(attached(), [image]);
      assert.ok(!$("main [data-send-problem]"));
      assert.equal(starts(p).length, known ? 0 : 1);
      assert.equal(p.tasks.size, 0);
      await enter();
      await settle(20);
      assert.equal(starts(p).length, known ? 0 : 1, "no second send");
    }));

test("gone in a started chat: the message stays, and the way on is a new task", () =>
  run([agent("codex", [LUNA, ASTRA])], async (p, agents) => {
    await app.newChat("Fix it");
    await type("And the docs");
    withdraw(agents, LUNA);
    await app.look();
    await until("the notice", () => notice() === startAnother("GPT-6 Luna"));
    assert.equal(shown(), "GPT-6 Luna");
    assert.ok(!picker());
    await enter();
    await settle(20);
    assert.equal(messages(p).length, 0);
    assert.equal(composer().value, "And the docs");
    // It is offered again: the user can go on.
    agents[0].models = [LUNA.id, ASTRA.id];
    await app.look();
    await until("no notice", () => !notice());
    await enter();
    await answered("And the docs");
    assert.equal(messages(p).length, 1);
  }));

for (const what of ["model", "agent"])
  test(`the ${what} is gone in a started chat, as only the cloud knows: one refused request, the text is back, and nobody is told to choose`, () =>
    run([agent("codex", [LUNA, ASTRA]), agent("claude", [HAIKU])], async (p, agents) => {
      await app.newChat("Fix it");
      if (what === "model") withdraw(agents, LUNA);
      else agents[0].available = false;
      await type("And the docs");
      await enter();
      await until("the notice", () => notice() === startAnother("GPT-6 Luna"));
      assert.equal(composer().value, "And the docs");
      assert.ok(messages(p).length <= 1);
      assert.doesNotMatch(text($("main")), /Choose another/);
      await enter();
      await settle(20);
      assert.ok(messages(p).length <= 1, "no second send");
    }));

test("the cloud refuses the model of a started chat but still lists it: the chat says to start a new task", () =>
  run([agent("codex", [LUNA, ASTRA])], async (p) => {
    await app.newChat("Fix it");
    p.capacity.refuse = { status: 400, code: "unsupported_model", message: "internal" };
    await type("And the docs");
    await enter();
    await until("the reason", () => $("main [data-send-problem]"));
    assert.match(text($("main [data-send-problem]")), /^Not sent\. GPT-6 Luna is no longer offered in Suneiro Cloud\. Start a new task to go on\./);
    assert.equal(messages(p).length, 1);
  }));

test("no model at all: said as that", () =>
  run([agent("codex", [LUNA])], async (p, agents) => {
    await app.newChat();
    agents[0].models = [];
    await app.look();
    await until("the words", () => /Cloud models unavailable/.test(text($("main"))));
    assert.ok(!picker());
  }));

test("no words about who runs it, and no price", () =>
  run([agent("codex", [{ ...LUNA, priceClass: "premium" }, { ...ASTRA, priceClass: "low" }])], async () => {
    await app.newChat();
    await click(picker());
    assert.doesNotMatch(`${text(menu())} ${picker().title} ${picker().getAttribute("aria-label")}`, /phantom|ploy|gateway|https?:|[$€]|premium|low|price/i);
  }));
