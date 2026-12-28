import assert from "node:assert/strict";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// Web: the machine for cloud tasks, from the list in the capabilities to the request that starts a task. The real screens, store and
// transport on the in-memory cloud.
const app = await webApp({ width: 340, height: 800 });
const { s, act, api, actions, fake, load, settle, until, text, $, button, click, doc, win } = app;
test.after(() => app.stop());
const { machineSizes } = await load("/src/lib/cloudMachine.ts");
const { useMachines } = await load("/src/lib/machineStore.ts");

const SMALL = { id: "small", cpus: 2, memoryGb: 4, goodFor: "Small changes, docs and light scripts" };
const MEDIUM = { id: "medium", cpus: 4, memoryGb: 8, goodFor: "Most projects: installs, tests and normal builds" };
const LARGE = { id: "large", cpus: 8, memoryGb: 16, goodFor: "Big builds, large monorepos and several services at once" };
const three = () => ({ selected: "small", options: [SMALL, MEDIUM, LARGE] });
const HINT = "For new cloud tasks. A task keeps the machine it started with.";
const KEEPS = "A task keeps its machine. Start a new task to use another one.";
const GONE = "This machine is no longer offered. Your default is used.";
const NOT_SAVED = "Couldn't save the machine size. Your old one still applies.";
const NOT_AVAILABLE = "This machine isn't available right now. Your default hasn't changed.";
const REFUSED = "This machine isn't available right now. Choose another one, or try again later.";

let runs = 900;
/** One test's cloud and a fresh browser. `sizes` undefined: today's cloud, which refuses the field. */
const run = async (sizes, body, options = {}) => {
  app.clearStorage();
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), ...(sizes === undefined ? {} : { machineSizes: sizes }), ...options });
  try {
    await app.open(p.endpoint, p.fetch);
    await body(p);
  } finally {
    p.network.reads = undefined;
    await app.close();
  }
};
const press = (el, key) => act(async () => void el.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
const composer = () => $("[data-composer]");
const type = (value) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value").set.call(composer(), value);
    composer().dispatchEvent(new win.Event("input", { bubbles: true }));
  });
const enter = () => press(composer(), "Enter");
const answered = (words) => until(`an answer to ${words}`, () => app.messages().at(-1)?.startsWith("assistant: ") && app.messages().includes(`user: ${words}`));

const starts = (p) => p.requests.filter((r) => r.method === "POST" && r.path === "/v1/tasks");
const saves = (p) => p.requests.filter((r) => r.path === "/v1/settings");
const sizesSent = (p) => starts(p).map(({ body }) => ("machineSize" in body ? body.machineSize : "none"));

// ---- Settings ----
const setting = () => $("[data-machine-size]");
const radios = () => [...doc.querySelectorAll("[data-machine-size] [role=radio]")];
const checked = () => radios().filter((r) => r.getAttribute("aria-checked") === "true").map((r) => r.getAttribute("aria-label"));
const spoken = ({ cpus, memoryGb }) => `Machine: ${cpus} CPUs, ${memoryGb} GB memory`;
const radio = (size) => radios().find((r) => r.getAttribute("aria-label") === spoken(size));
const problem = () => text($("[data-machine-size] [role=status] span"));
const busy = () => $("[data-machine-size] [role=radiogroup]").getAttribute("aria-busy") === "true";
const openSettings = async () => {
  await act(async () => actions.openSettings(true));
  await until("the settings", () => /Theme/.test(text(doc.body)));
  await settle(10);
};
/** Holds the next save on its way until the test lets it through. */
const holdSave = (p) => {
  let go;
  p.network.on = /^PATCH .*\/v1\/settings$/;
  p.network.hold = new Promise((r) => (go = r));
  return () => act(async () => go());
};

// ---- Chat ----
const picker = () => $('main button[aria-haspopup=menu][aria-label^="Machine: "], main button[title="Choose the machine for this task"]');
const shown = () => text($("main [data-cloud-machine] [aria-hidden], main button [data-cloud-machine]"));
const items = () => [...doc.querySelectorAll("[role=menuitemradio]")];
const notice = () => text($("main [data-machine-notice]"));
const pick = async (size) => {
  await click(picker());
  await click(items().find((i) => i.getAttribute("aria-label") === spoken(size)));
};
/** What a person reads or hears of machines, anywhere. */
const nothing = (where) => {
  assert.equal(text(setting()), null, where);
  assert.equal(text($("[data-cloud-machine]")), null, where);
  assert.equal(notice(), null, where);
  assert.doesNotMatch(`${text(doc.body)} ${[...doc.querySelectorAll("[aria-label],[title]")].map((e) => `${e.getAttribute("aria-label")} ${e.title}`)}`, /CPU|Machine size|machine for this task/, where);
};

// 1.
for (const [what, sizes] of [
  ["no list, as today", undefined],
  ["one option", { selected: "large", options: [LARGE] }],
  ["two options, one of them unusable", { selected: "large", options: [LARGE, { ...SMALL, cpus: 0 }] }],
])
  test(`${what}: nothing in the settings and the chat, no request about it, and the task's request is as before`, () =>
    run(sizes, async (p) => {
      await openSettings();
      nothing("settings");
      await app.newChat();
      nothing("a new task");
      await type("Fix it");
      await enter();
      await answered("Fix it");
      nothing("a started task");
      assert.deepEqual(saves(p), []);
      assert.deepEqual(starts(p).map((r) => r.body), [{ source: { repositoryId: fake.FAKE_REPO.id, revision: fake.REVISION }, agent: { family: "claude", plan: false, model: "claude-cheap" }, prompt: "Fix it" }]);
    }));

// 2.
test("the settings and the menu have the answer's numbers and texts, and the default is chosen", () =>
  run(three(), async () => {
    await openSettings();
    assert.equal(text(setting().querySelector("h3")), "Machine size");
    assert.deepEqual(radios().map(text), [`2 CPUs · 4 GB memory${SMALL.goodFor}`, `4 CPUs · 8 GB memory${MEDIUM.goodFor}`, `8 CPUs · 16 GB memory${LARGE.goodFor}`]);
    assert.ok(text(setting()).endsWith(HINT));
    assert.deepEqual(checked(), [spoken(SMALL)]);
    await app.newChat();
    assert.equal(shown(), "2 CPUs · 4 GB");
    await click(picker());
    assert.deepEqual(items().map(text), [`2 CPUs · 4 GB memoryYour default${SMALL.goodFor}`, `4 CPUs · 8 GB memory${MEDIUM.goodFor}`, `8 CPUs · 16 GB memory${LARGE.goodFor}`]);
    assert.deepEqual(items().map((i) => i.getAttribute("aria-checked")), ["true", "false", "false"]);
  }));

test("a list with other IDs, five entries and one without a text", () =>
  run({ selected: "m-3_x", options: [1, 2, 3, 6, 12].map((cpus, i) => ({ id: `m-${i}_x`, cpus, memoryGb: cpus * 3, ...(i === 2 ? {} : { goodFor: `Text ${i}` }), price: 7 })) }, async (p) => {
    await openSettings();
    assert.deepEqual(radios().map(text), ["1 CPU · 3 GB memoryText 0", "2 CPUs · 6 GB memoryText 1", "3 CPUs · 9 GB memory", "6 CPUs · 18 GB memoryText 3", "12 CPUs · 36 GB memoryText 4"]);
    assert.deepEqual(checked(), ["Machine: 6 CPUs, 18 GB memory"]);
    assert.equal(radios()[2].getAttribute("aria-describedby"), null);
    await app.newChat();
    await pick({ cpus: 12, memoryGb: 36 });
    await type("Fix it");
    await enter();
    await answered("Fix it");
    assert.deepEqual(sizesSent(p), ["m-4_x"]);
    assert.equal(shown(), "12 CPUs · 36 GB");
  }));

// 3.
test("a new default is one request with nothing but the size; until its answer the old one is chosen, and then what the answer says", () =>
  run(three(), async (p) => {
    await openSettings();
    const go = holdSave(p);
    await click(radio(LARGE));
    assert.deepEqual(checked(), [spoken(SMALL)], "not before the cloud has it");
    assert.ok(busy());
    assert.ok(radios().every((r) => r.getAttribute("aria-disabled") === "true"));
    await click(radio(MEDIUM));
    await go();
    await until("saved", () => !busy());
    assert.deepEqual(saves(p).map(({ method, body }) => [method, body]), [["PATCH", { machineSize: "large" }]]);
    assert.ok(saves(p)[0].headers["idempotency-key"]);
    assert.deepEqual(checked(), [spoken(LARGE)]);
    assert.equal(problem(), null);
    assert.ok(!app.stored().includes("large"), "kept nowhere in the browser");
    await click(radio(LARGE));
    assert.equal(saves(p).length, 1, "the chosen one again asks for nothing");
    // A new task shows it, and still leaves it to the cloud.
    await app.newChat();
    assert.equal(shown(), "8 CPUs · 16 GB");
    await type("Fix it");
    await enter();
    await answered("Fix it");
    assert.deepEqual(sizesSent(p), ["none"]);
    assert.equal(shown(), "8 CPUs · 16 GB");
  }));

test("the answer names another one than was chosen: the answer counts", () =>
  run(three(), async (p) => {
    await openSettings();
    const { cloudSetMachineSize } = api;
    api.cloudSetMachineSize = async () => ({ machineSizes: { selected: "medium", options: [SMALL, MEDIUM] } });
    try {
      await click(radio(LARGE));
      await until("saved", () => !busy());
    } finally {
      api.cloudSetMachineSize = cloudSetMachineSize;
    }
    assert.deepEqual(radios().map((r) => r.getAttribute("aria-label")), [SMALL, MEDIUM].map(spoken));
    assert.deepEqual(checked(), [spoken(MEDIUM)]);
    assert.deepEqual(saves(p), []);
  }));

test("capabilities that were asked for before the save don't bring the old default back", () =>
  run(three(), async (p) => {
    await openSettings();
    let go;
    const old = { schemaVersion: 1, agents: [], features: {}, machineSizes: three() };
    const { cloudCapabilities } = api;
    api.cloudCapabilities = () => new Promise((r) => (go = () => r(old)));
    let read;
    await act(async () => void (read = actions.readPlan()));
    api.cloudCapabilities = cloudCapabilities;
    await click(radio(LARGE));
    await until("saved", () => checked()[0] === spoken(LARGE));
    await act(async () => (go(), await read));
    assert.deepEqual(checked(), [spoken(LARGE)]);
    // The transport's own copy, which `cloud_capabilities` answers from, is the new one, too.
    assert.equal((await api.cloudCapabilities()).machineSizes.selected, "large");
    assert.equal(p.machines.sizes.selected, "large");
  }));

test("the same for a read of the transport itself that was on its way", () =>
  run(three(), async (p) => {
    let waits = null;
    await app.open(p.endpoint, async (url, init) => {
      const answer = await p.fetch(url, init);
      if (String(url).endsWith("/v1/capabilities")) await waits;
      return answer;
    });
    await openSettings();
    let go;
    waits = new Promise((r) => (go = r));
    const read = api.cloudCapabilities(true);
    await settle(5);
    waits = null;
    await click(radio(LARGE));
    await until("saved", () => checked()[0] === spoken(LARGE));
    await act(async () => (go(), await read));
    await settle(5);
    assert.deepEqual(checked(), [spoken(LARGE)]);
    assert.equal((await read).machineSizes.selected, "large");
    assert.equal((await api.cloudCapabilities()).machineSizes.selected, "large");
  }));

// 4.
test("the save fails: the old one stays, with the sentence, and Try again saves it", () =>
  run(three(), async (p) => {
    await openSettings();
    Object.assign(p.network, { on: /^PATCH /, refuse: { status: 500, code: "internal_error" } });
    await click(radio(LARGE));
    await until("the sentence", problem);
    assert.equal(problem(), NOT_SAVED);
    assert.deepEqual(checked(), [spoken(SMALL)]);
    assert.ok(!busy());
    await settle(20);
    assert.equal(problem(), NOT_SAVED);
    await click(button("Try again", setting()));
    await until("saved", () => checked()[0] === spoken(LARGE));
    assert.equal(problem(), null);
    assert.deepEqual(saves(p).map((r) => r.body), [{ machineSize: "large" }, { machineSize: "large" }]);
  }));

test("only the answer to a save was lost: the cloud is read again, and says that it has it", () =>
  run(three(), async (p) => {
    await openSettings();
    Object.assign(p.network, { on: /^PATCH /, lose: "answer" });
    await click(radio(LARGE));
    await until("saved", () => checked()[0] === spoken(LARGE));
    assert.equal(problem(), null);
    assert.equal(saves(p).length, 1, "not sent again by itself");
  }));

test("409 on saving: its own sentence, the old one, no Try again, and the list is read again", () =>
  run(three(), async (p) => {
    await openSettings();
    p.machines.refuse = ["large"];
    const reads = () => p.requests.filter((r) => r.path === "/v1/capabilities").length;
    const before = reads();
    p.machines.sizes = { selected: "small", options: [SMALL, MEDIUM] };
    await click(radio(LARGE));
    await until("the sentence", problem);
    assert.equal(problem(), NOT_AVAILABLE);
    assert.ok(!button("Try again", setting()));
    assert.deepEqual(checked(), [spoken(SMALL)]);
    await until("read again", () => radios().length === 2);
    assert.equal(reads(), before + 1);
    assert.equal(problem(), NOT_AVAILABLE);
    assert.ok(!busy());
    // Later the settings open without it.
    await app.newChat();
    await openSettings();
    assert.equal(problem(), null);
  }));

// 5.
test("a pick is for one task: only its request has it, the next one has none, and the default stays", () =>
  run(three(), async (p) => {
    await app.newChat();
    await settle(20);
    const asked = p.requests.length;
    await pick(LARGE);
    assert.equal(shown(), "8 CPUs · 16 GB");
    assert.deepEqual(p.requests.slice(asked), [], "the cloud isn't asked");
    await type("First");
    await enter();
    await answered("First");
    await app.newChat();
    assert.equal(shown(), "2 CPUs · 4 GB");
    await type("Second");
    await enter();
    await answered("Second");
    assert.deepEqual(sizesSent(p), ["large", "none"]);
    assert.deepEqual(saves(p), []);
    assert.equal(p.machines.sizes.selected, "small");
  }));

test("back to the default is no pick; one sent at once after a pick has it", () =>
  run(three(), async (p) => {
    await app.newChat();
    await pick(LARGE);
    await pick(SMALL);
    assert.equal(shown(), "2 CPUs · 4 GB");
    await type("First");
    await enter();
    await answered("First");
    await app.newChat();
    await type("Second");
    await click(picker());
    await act(async () => {
      items()[1].click();
      composer().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await answered("Second");
    assert.deepEqual(sizesSent(p), ["none", "medium"]);
  }));

test("a related task doesn't take the pick over", () =>
  run(three(), async (p) => {
    const first = await app.newChat();
    await pick(LARGE);
    await act(() => app.transport().invoke("create_related_cloud_workspace", { parentSessionId: app.sessionOf(first), relation: "sibling" }));
    const related = [...app.transport().links.values()].at(-1);
    await act(async () => void (await app.transport().invoke("send_prompt", { sessionId: related.session.id, text: "Related" })));
    assert.deepEqual(sizesSent(p), ["none"]);
  }));

// 6.
test("the pick is there after another chat was open, and after a reload with drafts", () =>
  run(three(), async (p) => {
    const first = await app.newChat();
    await pick(LARGE);
    await type("Fix it");
    await app.newChat();
    assert.equal(shown(), "2 CPUs · 4 GB");
    await act(async () => actions.selectWorkspace(first));
    await until("back", () => shown() === "8 CPUs · 16 GB");
    await act(() => api.cloudKeepDrafts(true));
    useMachines.setState({ picks: {} });
    await app.open(p.endpoint, p.fetch);
    await act(async () => actions.selectWorkspace(first));
    await until("after the reload", () => shown() === "8 CPUs · 16 GB");
    await type("Fix it");
    await enter();
    await answered("Fix it");
    assert.deepEqual(sizesSent(p), ["large"]);
  }));

for (const lose of ["request", "answer"])
  test(`no clear answer (${lose} lost): the size is fixed, and the second try has the same key and the same size, even if it is not offered any more`, () =>
    run(three(), async (p) => {
      await app.newChat();
      await pick(LARGE);
      await type("Fix it");
      p.network.lose = lose;
      p.network.noLookup = true;
      await enter();
      await until("unclear", () => button("Try again"));
      assert.ok(!picker(), "nothing to choose any more");
      assert.equal(shown(), "8 CPUs · 16 GB");
      p.machines.sizes = { selected: "small", options: [SMALL, MEDIUM] };
      await act(() => actions.loadCloudCatalogs(true));
      p.machines.sizes = three();
      p.network.noLookup = false;
      await click(button("Try again"));
      await answered("Fix it");
      const sent = starts(p);
      const known = lose === "answer" ? 1 : sent.length;
      assert.ok(known >= 1);
      assert.deepEqual([...new Set(sent.map((r) => r.body.machineSize))], ["large"]);
      assert.equal(new Set(sent.map((r) => r.headers["idempotency-key"])).size, 1);
      assert.equal(p.tasks.size, 1);
    }));

// 7.
test("the picked machine disappears before the first message: the notice, the text stays, and it goes out without a size", () =>
  run(three(), async (p) => {
    await app.newChat();
    await pick(LARGE);
    await type("Fix it");
    p.machines.sizes = { selected: "medium", options: [SMALL, MEDIUM] };
    await act(() => actions.loadCloudCatalogs(true));
    await until("the notice", notice);
    assert.equal(notice(), GONE);
    assert.equal(shown(), "4 CPUs · 8 GB");
    assert.equal(composer().value, "Fix it");
    await enter();
    await answered("Fix it");
    assert.deepEqual(sizesSent(p), ["none"]);
    assert.equal(notice(), null);
  }));

test("... and another choice takes the notice away", () =>
  run(three(), async (p) => {
    await app.newChat();
    await pick(LARGE);
    p.machines.sizes = { selected: "small", options: [SMALL, MEDIUM] };
    await act(() => actions.loadCloudCatalogs(true));
    await until("the notice", notice);
    await pick(MEDIUM);
    await until("no notice", () => !notice());
    assert.equal(shown(), "4 CPUs · 8 GB");
  }));

test("only the cloud knows that it is gone: nothing starts on another machine unasked, the text is back, and then it goes out without a size", () =>
  run(three(), async (p) => {
    await app.newChat();
    await pick(LARGE);
    await type("Fix it");
    p.machines.sizes = { selected: "small", options: [SMALL, MEDIUM] };
    await enter();
    await until("the notice", notice);
    assert.equal(notice(), GONE);
    assert.equal(composer().value, "Fix it");
    assert.equal(p.tasks.size, 0);
    assert.doesNotMatch(text(doc.body), /internal machine detail|machine_size/);
    await enter();
    await answered("Fix it");
    assert.deepEqual(sizesSent(p), ["large", "none"]);
  }));

test("the cloud doesn't give a machine that it still lists: a sentence at the message, and another one can be picked for it", () =>
  run(three(), async (p) => {
    await app.newChat();
    await pick(LARGE);
    p.machines.refuse = ["large"];
    await type("Fix it");
    await enter();
    await until("the sentence", () => text(doc.body).includes(REFUSED));
    assert.equal(notice(), null);
    assert.equal(p.tasks.size, 0);
    await pick(MEDIUM);
    await click(button("Try again"));
    await answered("Fix it");
    assert.deepEqual(sizesSent(p), ["large", "medium"]);
  }));

// An account can get or lose the choice while the app is open. The app only sees the list.
const without = [["no list", undefined], ["one option", { selected: "small", options: [SMALL] }]];
const plain = (said, where) => assert.doesNotMatch(said ?? "", /plan|\bpro\b|upgrade|subscri|price|\$|€|machine_size|HTTP|\d{3}/i, where);
/** Time, and a look at the page: whatever the app would do by itself has happened. */
const wait = async () => {
  await app.minute();
  await app.look();
  await settle(20);
};
for (const [what, none] of without) {
  test(`the choice begins while a new task is open (before: ${what}): the picker is there, the text stays, and the settings have it`, () =>
    run(none, async (p) => {
      await app.newChat();
      await type("Fix it");
      nothing("before");
      p.machines.sizes = three();
      await app.look();
      await until("the picker", picker);
      assert.equal(shown(), "2 CPUs · 4 GB");
      assert.equal(composer().value, "Fix it");
      assert.equal(notice(), null);
      await click(picker());
      plain(text($("[role=menu]")), "the menu");
      await click(items()[2]);
      await enter();
      await answered("Fix it");
      assert.deepEqual(sizesSent(p), ["large"]);
      await openSettings();
      assert.deepEqual(checked(), [spoken(SMALL)]);
      plain(text(setting()), "the settings");
    }));

  test(`the choice ends while a new task is open (after: ${what}): the picker goes, a pick falls back with the sentence, the text stays`, () =>
    run(three(), async (p) => {
      await app.newChat();
      await pick(LARGE);
      await type("Fix it");
      p.machines.sizes = none;
      await app.look();
      await until("the notice", notice);
      assert.equal(notice(), GONE);
      assert.ok(!picker());
      assert.equal(shown(), null);
      assert.equal(composer().value, "Fix it");
      await wait();
      assert.deepEqual(starts(p), [], "nothing is sent by itself");
      await enter();
      await answered("Fix it");
      assert.deepEqual(sizesSent(p), ["none"]);
      assert.equal(notice(), null);
      await openSettings();
      assert.equal(text(setting()), null);
    }));

  test(`the choice ends and nothing was picked (after: ${what}): it goes without a word`, () =>
    run(three(), async (p) => {
      await app.newChat();
      await type("Fix it");
      p.machines.sizes = none;
      await app.look();
      await until("no picker", () => !picker());
      nothing("after");
      assert.equal(composer().value, "Fix it");
    }));

  test(`a pick from before a reload, and the choice has ended meanwhile (${what}): the sentence, and the text stays`, () =>
    run(three(), async (p) => {
      await app.newChat();
      await pick(LARGE);
      await type("Fix it");
      p.machines.sizes = none;
      await act(async () => void win.dispatchEvent(new win.Event("pagehide")));
      await app.open(p.endpoint, p.fetch);
      if (composer()?.value !== "Fix it") await app.openChat(/^Cloud/);
      await until("the notice", notice);
      assert.equal(notice(), GONE);
      assert.equal(composer().value, "Fix it");
      await enter();
      await answered("Fix it");
      assert.deepEqual(sizesSent(p), ["none"]);
    }));

  test(`only the cloud knows that the choice has ended (${what}), whatever its refusal is called: the sentence, the text is back, one request`, () =>
    run(three(), async (p) => {
      for (const [n, code] of ["machine_size_unavailable", "machine_size_not_allowed", "some_new_refusal"].entries()) {
        p.machines.sizes = three();
        await app.look();
        await app.newChat();
        await until("the picker", picker);
        await pick(LARGE);
        await type("Fix it");
        p.machines.sizes = none;
        Object.assign(p.network, { on: /^POST .*\/v1\/tasks$/, refuse: { status: 403, code } });
        await enter();
        await until(`the notice (${code})`, notice);
        assert.equal(notice(), GONE);
        assert.equal(composer().value, "Fix it");
        assert.ok(!picker());
        assert.doesNotMatch(text($("main")), /some_new_refusal|machine_size|HTTP|\b403\b/);
        await wait();
        assert.equal(starts(p).length, n + 1, "not sent again by itself");
        assert.equal(p.tasks.size, 0);
        await type("");
      }
    }));
}

// A refusal of its own, for a machine that is still on the list.
for (const [status, code] of [[409, "machine_size_unavailable"], [403, "machine_size_not_allowed"], [402, "machine_size_plan_required"]]) {
  test(`a new task's machine is refused with ${status} ${code}: plain words, the text stays, one request`, () =>
    run(three(), async (p) => {
      await app.newChat();
      await pick(LARGE);
      await type("Fix it");
      Object.assign(p.network, { on: /^POST .*\/v1\/tasks$/, refuse: { status, code } });
      await enter();
      await until("the sentence", () => text(doc.body).includes(REFUSED));
      assert.ok(text($("main")).includes("Fix it"));
      assert.doesNotMatch(text($("main")), /machine_size|HTTP|\b40\d\b/);
      await wait();
      assert.equal(starts(p).length, 1, "not sent again by itself");
      assert.equal(p.tasks.size, 0);
      await click(button("Edit"));
      assert.equal(composer().value, "Fix it");
    }));

  test(`a default is refused with ${status} ${code}: plain words, the old one, one request; the words stay when the choice has ended`, () =>
    run(three(), async (p) => {
      await openSettings();
      const refuse = () => Object.assign(p.network, { on: /^PATCH /, refuse: { status, code } });
      refuse();
      await click(radio(LARGE));
      await until("the sentence", problem);
      assert.equal(problem(), NOT_AVAILABLE);
      assert.deepEqual(checked(), [spoken(SMALL)]);
      await wait();
      assert.equal(saves(p).length, 1, "not sent again by itself");
      refuse();
      p.machines.sizes = undefined;
      await click(radio(LARGE));
      await until("no options", () => !radios().length);
      assert.equal(problem(), NOT_AVAILABLE);
      plain(text(setting()), "the settings");
      await wait();
      assert.equal(problem(), NOT_AVAILABLE);
      assert.equal(saves(p).length, 2);
      // Read once: the next time nothing is there.
      await app.newChat();
      await openSettings();
      assert.equal(text(setting()), null);
    }));
}

test("a default is refused in a way the app doesn't know, and the choice has ended: it says that nothing was saved", () =>
  run(three(), async (p) => {
    await openSettings();
    Object.assign(p.network, { on: /^PATCH /, refuse: { status: 403, code: "some_new_refusal" } });
    p.machines.sizes = undefined;
    await click(radio(LARGE));
    await until("no options", () => !radios().length);
    assert.equal(problem(), NOT_SAVED);
    assert.ok(!button("Try again", setting()));
    await wait();
    assert.equal(saves(p).length, 1);
  }));

// 8.
for (const [what, given, expected] of [
  ["another one than was picked", "medium", "4 CPUs · 8 GB"],
  ["none", null, null],
  ["one that isn't in the list", "huge", null],
])
  test(`a started task shows what the cloud says: ${what}`, () =>
    run(three(), async (p) => {
      p.machines.given = given;
      await app.newChat();
      await pick(LARGE);
      await type("Fix it");
      await enter();
      await answered("Fix it");
      await until("the task's machine", () => shown() === expected);
      assert.ok(!picker());
      if (!expected) return;
      const plain = $("main [data-cloud-machine]");
      assert.equal(plain.title, KEEPS);
      assert.equal(text(plain.querySelector(".sr-only")), spoken(MEDIUM));
      // Also after a reload, and with another default.
      p.machines.sizes = { ...three(), selected: "large" };
      await app.open(p.endpoint, p.fetch);
      await app.openChat("Fix it");
      await until("after the reload", () => shown() === expected);
    }));

test("a task paused at its limit shows its machine, and Continue asks for none and keeps it", () =>
  run(three(), async (p) => {
    await app.newChat();
    await pick(LARGE);
    await type("Fix it");
    await enter();
    await answered("Fix it");
    const [id] = p.tasks.keys();
    await act(async () => p.reachLimit(id));
    await act(async () => p.pauseDone(id));
    await until("the pause", () => button("Continue"));
    assert.equal(shown(), "8 CPUs · 16 GB");
    assert.ok(!picker());
    const messages = () => p.requests.filter((r) => r.method === "POST" && /\/messages$/.test(r.path));
    await click(button("Continue"));
    await until("it goes on", () => messages().length === 1 && !button("Continue"));
    assert.deepEqual(Object.keys(messages()[0].body), ["prompt"]);
    assert.equal(starts(p).length, 1);
    await until("its machine", () => shown() === "8 CPUs · 16 GB");
    assert.ok(!picker());
  }));

for (const [what, none] of without)
  test(`a running and a paused task show their machine also when the choice has ended (${what}), and nothing is offered`, () =>
    run(three(), async (p) => {
      const KEPT = "A task keeps its machine.";
      const still = async (where) => {
        await settle(10);
        assert.equal(shown(), "8 CPUs · 16 GB", where);
        assert.ok(!picker(), where);
        assert.equal($("main [data-cloud-machine]").title, KEPT, "there is no other one to start on");
        assert.equal(text($("main [data-cloud-machine] .sr-only")), spoken(LARGE));
        assert.equal(notice(), null, where);
      };
      await app.newChat();
      await pick(LARGE);
      await type("Fix it");
      await enter();
      await until("it runs", () => app.messages().includes("user: Fix it") && s().views[s().selectedSession[s().selectedWorkspace]]?.state === "running");
      assert.equal($("main [data-cloud-machine]").title, KEEPS);
      p.machines.sizes = none;
      await app.look();
      await until("the end of the choice", () => $("main [data-cloud-machine]")?.title !== KEEPS);
      await still("running");
      const [id] = p.tasks.keys();
      await act(async () => p.reachLimit(id));
      await still("stopping");
      await act(async () => p.pauseDone(id));
      await until("the pause", () => button("Continue"));
      await still("paused");
      await click(button("Continue"));
      await until("it goes on", () => !button("Continue"));
      await still("after Continue");
      // The task has only the ID. After a reload the numbers are unknown, and the app doesn't guess.
      await app.open(p.endpoint, p.fetch);
      await app.openChat("Fix it");
      await until("the chat", () => app.messages().includes("user: Fix it"));
      assert.equal(shown(), null);
    }, { launch: () => "keeps-running", repliesRun: true }));

// 9.
test("broken answers are read without an error, and only what is usable counts", async () => {
  const read = (machineSizes_) => machineSizes({ machineSizes: machineSizes_ });
  for (const wrong of [undefined, null, 7, "x", [], {}, { options: null }, { options: "abc" }, { options: {} }, { options: [] }, { options: [null, 7, "x", [], {}] }]) assert.equal(read(wrong), null, JSON.stringify(wrong));
  for (const wrong of [undefined, null, 7, "x"]) assert.equal(machineSizes(wrong), null);
  const bad = [{ ...LARGE, id: "" }, { ...LARGE, id: 7 }, { ...LARGE, id: "a", cpus: "8" }, { ...LARGE, id: "b", cpus: 0 }, { ...LARGE, id: "c", cpus: -1 }, { ...LARGE, id: "d", memoryGb: 1.5 }, { ...LARGE, id: "e", memoryGb: null }, { ...LARGE, id: "f", cpus: 1e400 }];
  assert.deepEqual(read({ selected: "a", options: [...bad, SMALL, { ...LARGE, id: "small" }, { ...MEDIUM, goodFor: 7 }] }), { selected: null, options: [SMALL, { id: "medium", cpus: 4, memoryGb: 8 }] });
  await run({ selected: "nobody", options: [null, ...bad, SMALL, SMALL, MEDIUM] }, async (p) => {
    await openSettings();
    assert.equal(radios().length, 2);
    assert.deepEqual(checked(), []);
    assert.deepEqual(radios().map((r) => r.tabIndex), [0, -1], "the keyboard still gets there");
    await app.newChat();
    assert.equal(picker().getAttribute("aria-label"), "Choose the machine for this task");
    await click(picker());
    assert.deepEqual(items().map((i) => i.getAttribute("aria-checked")), ["false", "false"]);
    assert.ok(!$("[data-default]"));
    await press(doc.activeElement, "Escape");
    await type("Fix it");
    await enter();
    await answered("Fix it");
    assert.deepEqual(sizesSent(p), ["none"]);
  });
});

test("an answer to a save that nobody can read is a failed one", () =>
  run(three(), async (p) => {
    await openSettings();
    const { cloudSetMachineSize } = api;
    api.cloudSetMachineSize = async () => ({ ok: true });
    await click(radio(LARGE));
    api.cloudSetMachineSize = cloudSetMachineSize;
    await until("the sentence", problem);
    assert.equal(problem(), NOT_SAVED);
    assert.deepEqual(checked(), [spoken(SMALL)]);
    assert.equal(p.machines.sizes.selected, "small");
  }));

// 10.
for (const next of ["nobody", "another account"])
  test(`signed out while a save runs, then ${next}: the old answer is dropped`, () =>
    run(three(), async (p) => {
      await openSettings();
      let go;
      const { cloudSetMachineSize } = api;
      api.cloudSetMachineSize = () => new Promise((r) => (go = r));
      await click(radio(LARGE));
      api.cloudSetMachineSize = cloudSetMachineSize;
      const { cloudAccount } = s();
      const tell = (account) => act(async () => app.transport().emit({ type: "cloudAccount", account }));
      await tell({ ...cloudAccount, connected: false, subject: null });
      assert.equal(useMachines.getState().sizes, null);
      assert.deepEqual(useMachines.getState().known, [], "nor the numbers of its machines");
      assert.equal(useMachines.getState().save, null);
      if (next === "another account") {
        await tell({ ...cloudAccount, subject: "user_2" });
        await until("read", () => useMachines.getState().sizes);
      }
      await act(async () => go({ machineSizes: { selected: "large", options: [SMALL, LARGE] } }));
      await settle(10);
      assert.deepEqual(useMachines.getState().sizes?.selected ?? null, next === "nobody" ? null : "small");
      assert.equal(useMachines.getState().save, null);
      assert.equal(p.machines.sizes.selected, "small");
    }));

// 12.
test("the settings by keyboard and for a screen reader", () =>
  run(three(), async (p) => {
    await openSettings();
    const group = $("[data-machine-size] [role=radiogroup]");
    assert.equal(text(doc.getElementById(group.getAttribute("aria-labelledby"))), "Machine size");
    assert.equal(text(doc.getElementById(group.getAttribute("aria-describedby"))), HINT);
    assert.equal(text(doc.getElementById(radio(LARGE).getAttribute("aria-describedby"))), LARGE.goodFor);
    assert.deepEqual(radios().map((r) => r.tabIndex), [0, -1, -1]);
    for (const [key, size] of [["ArrowDown", MEDIUM], ["ArrowRight", LARGE], ["ArrowDown", SMALL], ["ArrowUp", LARGE], ["ArrowLeft", MEDIUM]]) {
      if (!radios().includes(doc.activeElement)) radios()[0].focus();
      await press(doc.activeElement, key);
      assert.ok(doc.activeElement === radio(size), key);
      await until(`${key} saved`, () => checked()[0] === spoken(size));
      assert.ok(doc.activeElement === radio(size), `${key} keeps the focus`);
    }
    assert.equal(saves(p).length, 5);
    assert.deepEqual(radios().map((r) => r.tabIndex), [-1, 0, -1]);
    for (const r of radios()) assert.match(r.className, /\bmin-h-10\b/);
    assert.doesNotMatch(group.className, /(^| )grid-cols-/, "one column on a phone");
  }));

test("the menu by keyboard and for a screen reader, on a narrow screen", () =>
  run(three(), async () => {
    await app.newChat();
    assert.equal(picker().getAttribute("aria-label"), "Machine: 2 CPUs, 4 GB memory");
    assert.equal(picker().getAttribute("aria-haspopup"), "menu");
    picker().focus();
    await click(picker());
    const focused = () => items().indexOf(doc.activeElement);
    assert.equal(focused(), 0);
    for (const [key, at] of [["ArrowDown", 1], ["End", 2], ["ArrowDown", 0], ["ArrowUp", 2], ["Home", 0]]) {
      await press(doc.activeElement, key);
      assert.equal(focused(), at, key);
    }
    assert.match(text(doc.getElementById(items()[0].getAttribute("aria-describedby"))), /^Your default/);
    for (const i of items()) assert.match(i.className, /\bmin-h-10\b/);
    assert.match(picker().className, /\bmin-h-10\b/);
    await press(doc.activeElement, "Escape");
    assert.equal(text($("[role=menu]")), null);
    assert.ok(doc.activeElement === picker());
    // The button goes with the first message, and the focus is where one writes.
    await type("Fix it");
    picker().focus();
    await act(() => actions.send(app.sessionOf(s().selectedWorkspace), "Fix it"));
    await answered("Fix it");
    assert.ok(doc.activeElement === composer());
  }));

test("no internal name, ID or price is on any of the screens", () =>
  run(three(), async (p) => {
    const said = () => [doc.body.textContent, ...[...doc.querySelectorAll("[title],[aria-label]")].flatMap((el) => [el.title, el.getAttribute("aria-label")])].join("\n");
    const clean = (where) => assert.doesNotMatch(said().replaceAll("https://phantom.test", ""), /phantom|\bploy\b|\bboat\b|\bvCPU|sandbox|\b(small|medium|large)\b(?! (changes|monorepos))|machine_size/i, where);
    await openSettings();
    p.machines.refuse = ["large"];
    await click(radio(LARGE));
    await until("refused", problem);
    // The rest of the settings isn't this change's.
    assert.doesNotMatch(text(setting()), /phantom|\bploy\b|\bboat\b|vCPU|sandbox|\bmedium\b|\$|€|machine_size|HTTP/i);
    await app.newChat();
    await click(picker());
    clean("the menu");
    await press(doc.activeElement, "Escape");
    await pick(LARGE);
    await type("Fix it");
    await enter();
    await until("refused", () => text(doc.body).includes(REFUSED));
    clean("a refused task");
  }));
