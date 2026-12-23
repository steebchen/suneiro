import assert from "node:assert/strict";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// Web: a message that was already sent can be back in a composer. The browser never stores its text while
// the user is on GitHub or a hosted page, only where the cloud has it.
const app = await webApp();
const { s, act, api, actions, fake, settle, until, text, $, win } = app;
const [billing, consent] = await Promise.all(["/src/lib/web/billing.ts", "/src/lib/web/consentReturn.ts"].map(app.load));
billing.browser.assign = () => {};
Object.assign(billing.timing, { pollMs: 5, successMs: 20, settleMs: 20 });
const idle = billing.useBilling.getState();
test.after(() => app.stop());

const SENT = "Secret launch plan";
let runs = 0;
const run = async (options, body) => {
  app.clearStorage();
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), billing: true, launch: ({ prompt }) => (prompt === SENT ? "turn-fails" : undefined), ...options });
  try {
    await load(p);
    await body(p);
  } finally {
    consent.stop();
    await app.close();
  }
};
/** The page is loaded anew: only what the browser stored is left. */
const load = async (p) => {
  billing.useBilling.setState(idle, true);
  await app.open(p.endpoint, p.fetch);
};
const sessionId = () => app.sessionOf(s().selectedWorkspace);
const draft = () => s().drafts[sessionId()] ?? "";
const main = () => text($("main"));
const taskOf = (p, prompt) => [...p.tasks.values()].find((t) => t.turns[0].prompt === prompt);
/** The user goes back to the chat, wherever the way back led. */
const backInChat = () => act(async () => actions.selectWorkspace(s().selectedWorkspace));
const field = () => $("textarea[data-composer]");
const key = (name) => act(async () => void field().dispatchEvent(new win.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })));
const type = (value, inputType = "insertText") =>
  act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value").set.call(field(), value);
    field().dispatchEvent(new win.InputEvent("input", { bubbles: true, inputType }));
  });

/** A task failed; its message is in a new task's composer. */
const startOver = async (p) => {
  await app.newChat(SENT);
  // "Start a new task with this message" (the DOM here has no layout, so the transcript draws no rows).
  await act(() => actions.startOver(sessionId()));
  await until("copied", () => draft() === SENT && p.tasks.size === 1);
};
const WAYS = {
  "a billing page": () => act(() => billing.openPortal()),
  "the account's password page": () => act(() => billing.openPasswordPage()),
  GitHub: async () => {
    const started = await api.cloudBeginRepositoryConnection(["read"], null);
    await act(async () => consent.waitForConsent(started.consentId, started.ticketExpiresAt));
  },
};
/** Leaves, checks what the browser holds, also after the page's last word, and comes back to a new page. */
const leaveAndReturn = async (p, way, meanwhile) => {
  await way();
  await act(async () => void win.dispatchEvent(new win.Event("pagehide")));
  assert.doesNotMatch(app.stored(), /Secret|launch plan|blue/);
  assert.match(app.stored(), /"seq":\d/, "its place is kept");
  await meanwhile?.();
  await load(p);
  await until("read again", () => s().selectedWorkspace && !Object.values(s().sentDrafts).some((d) => d.state === "reading"));
};

for (const [name, way] of Object.entries(WAYS)) {
  test(`${name}: a sent message is read again from the cloud, never stored`, () =>
    run({}, async (p) => {
      await startOver(p);
      const { id, events } = taskOf(p, SENT);
      const seq = events.find((e) => e.type === "user_message").seq;
      await way();
      assert.ok(app.stored().includes(JSON.stringify({ taskId: id, seq, edited: false })), app.stored());
      await leaveAndReturn(p, way);
      await until("back", () => draft() === SENT);
      await backInChat();
      assert.doesNotMatch(main(), /Your changes to it were lost|can't be read/);
      // Leaving again is no different.
      await leaveAndReturn(p, way);
      await until("back", () => draft() === SENT);
    }));

  test(`${name}: edited, the message comes back without the edits, and says so`, () =>
    run({}, async (p) => {
      await startOver(p);
      await type(`${SENT}, but blue`);
      await leaveAndReturn(p, way);
      await until("back", () => draft() === SENT);
      await backInChat();
      assert.match(main(), /This is the message as you first sent it\. Your changes to it were lost when you left this page\./);
    }));

  test(`${name}: a message that is gone leaves the composer empty, and says so`, () =>
    run({}, async (p) => {
      await startOver(p);
      await leaveAndReturn(p, way, () => p.expire(taskOf(p, SENT).id));
      await backInChat();
      assert.equal(draft(), "");
      assert.match(main(), /The message that was here can't be read from Suneiro Cloud any more\./);
      await type("Something new");
      assert.doesNotMatch(main(), /can't be read/);
    }));

  test(`${name}: another account gets neither the message nor its place`, () =>
    run({}, async (p) => {
      await startOver(p);
      await way();
      assert.doesNotMatch(app.stored(), /Secret/, "whoever signs in here next");
      const { id } = taskOf(p, SENT);
      const other = fake.fakePhantom({ ids: ++runs, session: { subject: "user_2" }, plan: fake.plan("active"), billing: true });
      await load(other);
      await settle(40);
      assert.deepEqual([s().drafts, s().sentDrafts], [{}, {}]);
      assert.ok(!other.requests.some((r) => r.path.includes(id)));
      assert.ok(!app.stored().includes(id), app.stored());
    }));

  test(`${name}: signing out leaves nothing of it`, () =>
    run({}, async (p) => {
      await startOver(p);
      await way();
      assert.doesNotMatch(app.stored(), /Secret/, "not even until then");
      await act(() => api.cloudSignOut());
      await act(async () => void win.dispatchEvent(new win.Event("pagehide")));
      assert.ok(!app.stored().includes(taskOf(p, SENT).id), app.stored());
      assert.doesNotMatch(app.stored(), /Secret/);
      assert.deepEqual([s().drafts, s().sentDrafts], [{}, {}]);
    }));
}

test("a cloud that can't read the message right now: the composer says where it still is", () =>
  run({}, async (p) => {
    await startOver(p);
    await leaveAndReturn(p, WAYS["a billing page"], () => void (p.archive.unavailable = true));
    await backInChat();
    assert.equal(draft(), "");
    assert.match(main(), /can't be read from Suneiro Cloud right now\. You still find it in the task it came from\./);
  }));

test("while a private repository's start point is chosen, and in the chat it leads to", () =>
  run({}, async (p) => {
    p.repositories.push(fake.PRIVATE_REPO);
    const response = await p.fetch(`${p.endpoint}/v1/tasks`, { method: "POST", headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify({ source: { repositoryId: fake.PRIVATE_REPO.id, revision: fake.REVISION }, agent: { family: "claude" }, prompt: SENT }) });
    assert.ok(response.ok);
    await load(p);
    await until("failed", () => s().views[sessionId()]?.transcript.items.some((it) => it.kind === "error"));
    await act(() => actions.startOver(sessionId()));
    await until("asked", () => s().newTaskRepo === fake.PRIVATE_REPO.id && s().newTaskDraft === SENT);
    const portal = WAYS["a billing page"];
    await leaveAndReturn(p, portal);
    await until("back", () => s().newTaskRepo === fake.PRIVATE_REPO.id && s().newTaskDraft === SENT);
    await act(() => actions.createCloudTaskAt(fake.PRIVATE_REPO.id, fake.REVISION, "main"));
    await until("in the composer", () => draft() === SENT && s().newTaskDraft === null);
    await leaveAndReturn(p, portal);
    await until("back", () => draft() === SENT);
  }));

test("a message called back with the arrow key, and one that was refused, are not stored either", () =>
  run({}, async (p) => {
    const portal = WAYS["a billing page"];
    await app.newChat("Blueprint");
    await app.send(SENT);
    await key("ArrowUp");
    assert.equal(draft(), SENT);
    await leaveAndReturn(p, portal);
    await until("back", () => draft() === SENT);
    await backInChat();

    // Sent again and refused: back in the composer, and still the same message.
    p.accounts.plan = fake.plan("none");
    await key("Enter");
    await until("refused", () => s().sentDrafts[sessionId()]?.state === "draft");
    assert.equal(draft(), SENT);
    // Without a plan there is no portal to go to.
    await leaveAndReturn(p, WAYS["the account's password page"]);
    await until("back", () => draft() === SENT);
  }));

test("emptied and brought back by the browser's undo, it is the sent message again", () =>
  run({}, async (p) => {
    await startOver(p);
    await type(`${SENT}, blue`);
    await type("");
    await type(`${SENT.slice(0, 9)}, bl`, "historyUndo");
    await leaveAndReturn(p, WAYS["a billing page"]);
    await until("back", () => draft() === SENT);
  }));

test("the user's own words are kept as before, until they are sent", () =>
  run({}, async (p) => {
    await startOver(p);
    await type("");
    await type("My own words");
    await act(() => billing.openPortal());
    assert.match(app.stored(), /My own words/);
    await load(p);
    assert.equal(draft(), "My own words");
    await backInChat();

    // Kept while away, then sent: from then on it is the cloud's.
    const id = await app.newChat();
    await type("Unsent words");
    await WAYS["the account's password page"]();
    assert.match(app.stored(), /Unsent words/);
    await load(p);
    await until("kept", () => s().drafts[app.sessionOf(id)] === "Unsent words");
    assert.match(app.stored(), /Unsent words/);
    await act(async () => actions.selectWorkspace(id));
    const started = await api.cloudBeginRepositoryConnection(["read"], null);
    await act(async () => consent.waitForConsent(started.consentId, started.ticketExpiresAt));
    await key("Enter");
    await until("sent", () => taskOf(p, "Unsent words"));
    await until("dropped", () => !/Unsent words/.test(app.stored()));

    // In a chat that was started in this tab, too: after a reload it goes by its task's ID.
    await type("And then this");
    await act(() => billing.openPortal());
    await load(p);
    await until("kept", () => s().drafts[taskOf(p, "Unsent words").id] === "And then this");
  }));
