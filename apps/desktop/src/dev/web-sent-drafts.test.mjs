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
  // The wait for GitHub lived in the page before; what it stored stays.
  const kept = ["suneiro.web.consentReturn", "suneiro.web.drafts"].map((key) => [key, sessionStorage.getItem(key)]);
  consent.stop();
  for (const [key, value] of kept) if (value) sessionStorage.setItem(key, value);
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
    await edit();
    assert.equal(s().sentDrafts[sessionId()].state, "draft");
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

// ---- A send that ended without a clear answer: the cloud may have the message ----

const POSTS = /^\/v1\/tasks(\/[^/]+\/messages)?$/;
const posts = (p) => p.requests.filter((r) => r.method === "POST" && POSTS.test(r.path)).length;
const asked = (p) => p.requests.some((r) => r.path.startsWith("/v1/operations/"));
const pending = () => s().sentDrafts[sessionId()]?.pending;
/** The message in the chat that was not sent, or isn't confirmed. */
const failed = () => {
  const out = s().views[sessionId()]?.outgoing;
  return ["refused", "unsure"].includes(out?.state) ? out : null;
};
/** It fails, and "Edit" moves it back to the text box. */
const edit = async (words = SENT) => {
  await until("not confirmed", () => failed()?.text === words);
  assert.equal(draft(), "", "never in both places");
  await act(async () => actions.editFailed(sessionId()));
  assert.equal(draft(), words);
};
const UNSURE = /Suneiro Cloud didn't confirm this message, so it may have been sent\./;
/** `lose`: `answer` (the cloud has the message) or `request` (it doesn't). `first`: the message that starts the task. */
const unanswered = async (p, lose, { first = false, words = SENT } = {}) => {
  await app.newChat(first ? undefined : "Blueprint");
  p.network.lose = lose;
  p.network.noLookup = true;
  await type(words);
  await key("Enter");
  await edit(words);
  assert.ok(pending());
  assert.match(main(), UNSURE);
};
const keptText = () => Object.fromEntries(["drafts", "leave", "consentReturn"].map((name) => [name, /Secret/.test(sessionStorage.getItem(`suneiro.web.${name}`) ?? "")]));

for (const first of [true, false]) {
  const which = first ? "a task's first message" : "a reply";
  test(`${which} without a clear answer leaves the composer and the browser once a refresh finds it`, () =>
    run({}, async (p) => {
      await unanswered(p, "answer", { first });
      await WAYS["a billing page"]();
      await WAYS.GitHub();
      assert.deepEqual(keptText(), { drafts: false, leave: true, consentReturn: true }, "perhaps the only copy");
      const sent = posts(p);
      p.network.noLookup = false;
      await app.look();
      await until("taken out", () => draft() === "" && !s().sentDrafts[sessionId()]);
      assert.doesNotMatch(app.stored(), /Secret/);
      await act(async () => void win.dispatchEvent(new win.Event("pagehide")));
      assert.doesNotMatch(app.stored(), /Secret/);
      await backInChat();
      assert.doesNotMatch(main(), UNSURE);
      assert.equal(app.messages().filter((m) => m === `user: ${SENT}`).length, 1);
      assert.equal(s().workspaces.length, 1, "one chat, not the draft and the task");
      assert.equal(posts(p), sent);
    }));

  test(`${which} without a clear answer: after a reload the cloud is asked before it is a draft again`, () =>
    run({}, async (p) => {
      for (const way of ["a billing page", "GitHub"]) {
        await unanswered(p, "answer", { first });
        const id = [...p.tasks.keys()].at(-1);
        await WAYS[way]();
        await act(async () => void win.dispatchEvent(new win.Event("pagehide")));
        assert.match(app.stored(), /Secret/);
        // This page is gone before the cloud can answer it.
        await app.close();
        const shown = [];
        const stop = app.useStore.subscribe((now) => shown.push(...Object.values(now.drafts)));
        p.network.noLookup = false;
        const sent = posts(p);
        await load(p);
        await until("asked", () => !/Secret/.test(app.stored()) && Object.keys(s().sentDrafts).length === 0);
        stop();
        assert.deepEqual(shown.filter(Boolean), [], "it was never shown as unsent");
        assert.equal(s().workspaces.filter((w) => w.id === id).length, 1);
        assert.equal(s().workspaces.length, p.tasks.size);
        assert.equal(posts(p), sent);
        consent.stop();
        app.clearStorage();
      }
    }));

  test(`${which} that never arrived is a draft again after a reload, and is sent once`, () =>
    run({}, async (p) => {
      await unanswered(p, "request", { first });
      await WAYS["a billing page"]();
      await app.close();
      p.network.noLookup = false;
      await load(p);
      await until("back", () => Object.values(s().drafts).includes(SENT));
      const [id] = Object.entries(s().drafts).find(([, words]) => words === SENT);
      await act(async () => actions.selectWorkspace(s().workspaces.find((w) => app.sessionOf(w.id) === id).id));
      assert.match(main(), /didn't confirm this message, so it may have been sent\./, "it can still be on its way");
      await app.minute();
      await until("not there", () => /Suneiro Cloud doesn't have this message\. It was not sent\./.test(main()));
      const sent = posts(p);
      await key("Enter");
      await until("sent", () => app.messages().includes(`user: ${SENT}`));
      assert.equal(posts(p), sent + 1);
      assert.equal(draft(), "");
      assert.doesNotMatch(app.stored(), /Secret/);
    }));
}

test("a first message without a clear answer, in a chat that was not open: one chat after a reload, its task", () =>
  run({}, async (p) => {
    await unanswered(p, "answer", { first: true });
    const id = [...p.tasks.keys()].at(-1);
    await app.newChat("Blueprint");
    await WAYS.GitHub();
    assert.doesNotMatch(app.stored(), /Secret/);
    await app.close();
    p.network.noLookup = false;
    await load(p);
    await settle(40);
    assert.deepEqual(s().workspaces.map((w) => w.id).sort(), [...p.tasks.keys()].sort());
    assert.ok(s().workspaces.some((w) => w.id === id));
  }));

test("the chat's stream shows it: taken out, and by its key, not because of the same words", () =>
  run({}, async (p) => {
    await app.newChat("Blueprint");
    const { id } = taskOf(p, "Blueprint");
    p.network.lose = "request";
    await type(SENT);
    await key("Enter");
    await edit();
    await WAYS["a billing page"]();
    // The same words from another device are another message.
    await p.fetch(`${p.endpoint}/v1/tasks/${id}/messages`, { method: "POST", headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify({ prompt: SENT }) });
    await until("shown", () => app.messages().includes(`user: ${SENT}`));
    await settle(40);
    assert.equal(draft(), SENT);
    assert.ok(pending());
    // Now the lost one arrives late.
    await p.network.arrive();
    await until("taken out", () => draft() === "" && !s().sentDrafts[sessionId()]);
    assert.doesNotMatch(app.stored(), /Secret/);
  }));

test("a lost answer that can be looked up right away is an ordinary send", () =>
  run({}, async (p) => {
    await app.newChat("Blueprint");
    p.network.lose = "answer";
    await type(SENT);
    await key("Enter");
    await until("sent", () => app.messages().includes(`user: ${SENT}`));
    assert.equal(draft(), "");
    assert.deepEqual(s().sentDrafts, {});
    assert.equal(s().toast, null);
  }));

test("a refused message is an ordinary draft, and nobody looks for it", () =>
  run({}, async (p) => {
    await app.newChat("Blueprint");
    p.accounts.plan = fake.plan("none");
    await type("My own words");
    await key("Enter");
    await edit("My own words");
    assert.deepEqual(s().sentDrafts, {});
    await WAYS["the account's password page"]();
    await load(p);
    assert.ok(Object.values(s().drafts).includes("My own words"));
    assert.ok(!asked(p));
  }));

test("what the user changed since stays; what they added to it, too", () =>
  run({}, async (p) => {
    await unanswered(p, "answer");
    await type(`${SENT}, but blue`);
    p.network.noLookup = false;
    await app.look();
    await until("confirmed", () => s().sentDrafts[sessionId()] && !pending());
    assert.equal(draft(), `${SENT}, but blue`);
    // It is an edited sent message now, and those are not stored.
    await leaveAndReturn(p, WAYS["a billing page"]);
    await until("back", () => draft() === SENT);

    app.clearStorage();
    await unanswered(p, "answer");
    await type(`${SENT}\n\nAnd docs`);
    p.network.noLookup = false;
    await app.look();
    await until("confirmed", () => draft() === "And docs");
    assert.deepEqual(s().sentDrafts[sessionId()], undefined);
  }));

for (const [name, way] of Object.entries(WAYS)) {
  test(`${name}: what was added to a message without a clear answer stays kept once the cloud has it`, () =>
    run({}, async (p) => {
      await unanswered(p, "answer");
      await type(`${SENT}\n\nAnd docs`);
      await way();
      p.network.noLookup = false;
      await app.look();
      await until("confirmed", () => draft() === "And docs");
      assert.doesNotMatch(app.stored(), /Secret/);
      // The browser drops the page without a last word.
      await load(p);
      await until("back", () => Object.values(s().drafts).includes("And docs"));
    }));

  for (const [what, composer, after] of [["unchanged", SENT, undefined], ["with words added", `${SENT}\n\nAnd docs`, "And docs"], ["changed", `${SENT}, but blue`, `${SENT}, but blue`]])
    test(`${name}: a first message without a clear answer, ${what}, whose task is listed after a reload: only the user's own words go there`, () =>
      run({}, async (p) => {
        await unanswered(p, "answer", { first: true });
        const id = [...p.tasks.keys()].at(-1);
        await type(composer);
        await way();
        await app.close();
        p.network.noLookup = false;
        await load(p);
        await until("asked", () => !/Secret/.test(app.stored()));
        await until("its own words", () => (s().drafts[id] || undefined) === after);
        await settle(40);
        assert.deepEqual(Object.values(s().drafts).filter(Boolean), after ? [after] : []);
        assert.deepEqual(s().workspaces.map((w) => w.id), [id]);
        assert.doesNotMatch(app.stored(), /Secret/);
      }));
}

test("a first message whose task the list showed before the lookup answered: what was added goes to the task", () =>
  run({}, async (p) => {
    await unanswered(p, "answer", { first: true });
    const id = [...p.tasks.keys()].at(-1);
    await type(`${SENT}\n\nAnd docs`);
    await WAYS["a billing page"]();
    await app.look();
    await until("listed", () => s().workspaces.some((w) => w.id === id));
    p.network.noLookup = false;
    await app.look();
    await until("one chat", () => s().workspaces.length === 1 && s().drafts[id] === "And docs");
    assert.deepEqual(s().sentDrafts, {});
    assert.doesNotMatch(app.stored(), /Secret/);
  }));

test("while the cloud can't say, the message is not sent again", () =>
  run({}, async (p) => {
    await unanswered(p, "answer");
    await WAYS["a billing page"]();
    await load(p);
    await until("back", () => draft() === SENT);
    await backInChat();
    assert.match(main(), UNSURE);
    const sent = posts(p);
    await key("Enter");
    await edit();
    assert.ok(pending());
    // The cloud answers again: it has the message, and sending it now is no second one.
    p.network.noLookup = false;
    await key("Enter");
    await until("taken out", () => draft() === "" && !s().sentDrafts[sessionId()]);
    await settle(40);
    assert.equal(draft(), "");
    assert.equal(posts(p), sent);
    assert.doesNotMatch(app.stored(), /Secret/);
  }));

test("a queued reply without a clear answer leaves the queue once the cloud shows it", () =>
  run({}, async (p) => {
    await app.newChat("Blueprint");
    p.network.lose = "answer";
    p.network.noLookup = true;
    await act(async () => actions.queue(sessionId(), SENT));
    await act(() => actions.sendCloudQueued(sessionId()));
    assert.deepEqual([failed().text, queued()], [SENT, []], "it has its place in the chat");
    p.network.noLookup = false;
    await act(() => actions.reconnectCloud(sessionId()));
    await until("taken out", () => !s().views[sessionId()].outgoing);
    assert.equal(app.messages().filter((m) => m === `user: ${SENT}`).length, 1);
  }));

test("so does one that was held and sent by hand", () =>
  run({}, async (p) => {
    await app.newChat("Blueprint");
    p.network.lose = "answer";
    p.network.noLookup = true;
    await act(async () => actions.queue(sessionId(), SENT));
    await act(() => actions.sendHeldCloudQueued(sessionId(), 0));
    assert.deepEqual([failed().text, queued()], [SENT, []], "it has its place in the chat");
    p.network.noLookup = false;
    await act(() => actions.reconnectCloud(sessionId()));
    await until("taken out", () => !s().views[sessionId()].outgoing);
  }));

test("a message called back and sent again without a clear answer is stored neither way", () =>
  run({}, async (p) => {
    await app.newChat("Blueprint");
    await app.send(SENT);
    await key("ArrowUp");
    p.network.lose = "answer";
    p.network.noLookup = true;
    await key("Enter");
    await edit();
    await leaveAndReturn(p, WAYS["a billing page"], async () => {
      await app.close();
      p.network.noLookup = false;
    });
    await until("asked", () => Object.keys(s().sentDrafts).length === 0);
    assert.equal(draft(), "");
  }));

test("Root: a message without a clear answer, also after a reload", async () => {
  app.clearStorage();
  const phantom = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), billing: true });
  const { fakeRoot } = await app.load("/src/dev/fakeRoot.ts");
  const root = fakeRoot(phantom, async () => {});
  let down = true;
  const p = { ...phantom, fetch: async (input, init = {}) => {
    const path = new URL(String(input)).pathname;
    if (down && path.startsWith("/v1/operations/")) throw new TypeError("Failed to fetch");
    const answer = await root.fetch(input, init);
    if (down && path === "/v1/root/messages") throw new TypeError("Failed to fetch");
    return answer;
  } };
  try {
    await load(p);
    await until("Root", () => s().sessions.root);
    await act(async () => actions.openRoot());
    await act(() => actions.send("root", SENT));
    assert.equal(s().views.root.outgoing.state, "unsure");
    await act(() => billing.openPortal());
    assert.match(app.stored(), /Secret/);
    await app.close();
    down = false;
    await load(p);
    await until("asked", () => !/Secret/.test(app.stored()));
    await settle(20);
    await act(async () => actions.openRoot());
    await until("in the chat", () => !s().views.root.outgoing && s().views.root.transcript.items.some((it) => it.kind === "user" && it.text === SENT));
    assert.ok(!s().drafts.root);
    assert.equal(root.events.filter((e) => e.type === "user_message" && e.payload.text === SENT).length, 1);
  } finally {
    consent.stop();
    await app.close();
  }
});

for (const first of [true, false])
  test(`signing out, and another account, get nothing of ${first ? "a first message" : "a reply"} without a clear answer`, () =>
    run({}, async (p) => {
      const portal = WAYS["a billing page"];
      await unanswered(p, "answer", { first });
      await portal();
      await WAYS.GitHub();
      await act(() => api.cloudSignOut());
      await act(async () => void win.dispatchEvent(new win.Event("pagehide")));
      assert.doesNotMatch(app.stored(), /Secret/);
      assert.deepEqual([s().drafts, s().sentDrafts], [{}, {}]);

      await load(p);
      await unanswered(p, "answer", { first });
      await portal();
      await WAYS.GitHub();
      const other = fake.fakePhantom({ ids: ++runs, session: { subject: "user_2" }, plan: fake.plan("active"), billing: true });
      await load(other);
      await until("dropped", () => !/Secret/.test(app.stored()));
      await settle(40);
      assert.deepEqual([s().drafts, s().sentDrafts], [{}, {}]);
      assert.ok(!asked(other));
    }));

test("in a chat that can only be read, it is not called unsent", () =>
  run({}, async (p) => {
    await unanswered(p, "answer");
    const { ReadOnlyNotice } = await app.load("/src/components/CloudChatNotices.tsx");
    const { createElement } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const box = app.doc.createElement("div");
    const ui = createRoot(box);
    await act(async () => ui.render(createElement(ReadOnlyNotice, { sessionId: sessionId(), workspaceId: s().selectedWorkspace, reason: "archived" })));
    assert.match(text(box), /Not confirmed, it may have been sent: ?Secret launch plan/);
    await act(async () => ui.unmount());
  }));

// ---- Sent while offline: the user sends it again, and the cloud has it once ----

const sends = (p) => p.requests.filter((r) => r.method === "POST" && POSTS.test(r.path));
/** How many messages with these words the cloud has. */
const copies = (p, words = SENT) => [...p.tasks.values()].flatMap((t) => t.events).filter((e) => e.type === "user_message" && e.payload.text === words).length;
const queued = () => s().views[sessionId()].queued.map((q) => q.text);
/** The page's last word before a reload. */
const leavePage = () => act(async () => void win.dispatchEvent(new win.Event("pagehide")));
/** An ordinary reload: the user was on no hosted page. The cloud can be asked again. */
const reload = async (p) => {
  await app.close();
  p.network.noLookup = false;
  await load(p);
};
/** Enter, until the message was accepted, or is in the text box again after "Edit". Returns what the chat said about it. */
const enter = async () => {
  await key("Enter");
  await until("answered", () => !["sending", "checking"].includes(s().views[sessionId()]?.outgoing?.state));
  const reason = failed()?.reason ?? null;
  if (reason) await edit(failed().text);
  return reason;
};
const attach = async () => {
  await until("images allowed", () => s().views[sessionId()]?.capabilities?.images);
  const path = await api.saveAttachment("image/png", "iVBORw0KGgo=");
  await act(async () => actions.setAttachments(sessionId(), [path]));
  return path;
};
/** The first request gets through after all: it has the key of the second one, and nothing of the message is left here. */
const arriveLate = async (p, count = 1) => {
  await act(async () => void (await p.network.arrive()));
  const keys = sends(p).slice(-2).map((r) => r.headers["idempotency-key"]);
  assert.ok(keys[0]);
  assert.equal(keys[0], keys[1], "the same key");
  assert.equal(copies(p), count, "the cloud has it once");
  await app.look();
  await nothingLeft();
};
const nothingLeft = async () => {
  assert.deepEqual(Object.values(s().drafts).filter(Boolean), []);
  assert.deepEqual(s().sentDrafts, {});
  await leavePage();
  assert.doesNotMatch(app.stored(), /Secret/);
};

for (const first of [true, false]) {
  const which = first ? "a task's first message" : "a reply";
  test(`${which} sent while offline goes out with the next Enter, once`, () =>
    run({}, async (p) => {
      await unanswered(p, "request", { first });
      p.network.noLookup = false;
      const before = posts(p);
      await app.look();
      assert.equal(posts(p), before, "not by itself");
      const note = main();
      await enter();
      assert.equal(posts(p), before + 1, "sent again");
      assert.match(note, /It leaves the composer once the cloud shows it\. Sending it again unchanged is safe: it is never sent twice\./);
      await until("shown", () => app.messages().includes(`user: ${SENT}`));
      await arriveLate(p);
      assert.equal(s().workspaces.length, 1, "one chat");
    }));

  test(`${which} sent while offline survives an ordinary reload, and goes out with the next Enter, once`, () =>
    run({}, async (p) => {
      await unanswered(p, "request", { first });
      await leavePage();
      assert.match(app.stored(), /Secret/, "it may be the only copy");
      assert.ok(!/Secret/.test(sessionStorage.getItem("suneiro.web.drafts") ?? ""));
      await reload(p);
      await until("back", () => draft() === SENT);
      assert.match(main(), /Sending it again unchanged is safe: it is never sent twice\./);
      const before = posts(p);
      await enter();
      assert.equal(posts(p), before + 1);
      await until("shown", () => app.messages().includes(`user: ${SENT}`));
      await arriveLate(p);
      assert.equal(s().workspaces.length, 1, "one chat");
    }));
}

/** A queued reply whose request is lost. */
const queueOffline = async (p) => {
  await app.newChat("Blueprint");
  Object.assign(p.network, { lose: "request", noLookup: true });
  await act(async () => actions.queue(sessionId(), SENT));
  await act(() => actions.sendCloudQueued(sessionId()));
  assert.deepEqual([failed().text, queued()], [SENT, []]);
};

test("a queued reply sent while offline goes out when the user sends it, once", () =>
  run({}, async (p) => {
    await queueOffline(p);
    p.network.noLookup = false;
    const before = posts(p);
    // Looking into it, and leaving it as it is, sends nothing.
    await act(async () => actions.holdQueue(sessionId(), true));
    await act(async () => actions.holdQueue(sessionId(), false));
    await settle(40);
    assert.equal(posts(p), before, "not by itself");
    await act(() => actions.sendAgain(sessionId()));
    assert.equal(posts(p), before + 1, "sent again");
    assert.deepEqual(queued(), []);
    await arriveLate(p);
  }));

test("a queued reply sent while offline is in the chat after an ordinary reload; other queued ones are not kept", () =>
  run({}, async (p) => {
    await queueOffline(p);
    await act(async () => actions.queue(sessionId(), "Later"));
    await type("And docs");
    await leavePage();
    assert.match(app.stored(), /Secret/, "it may be the only copy");
    assert.doesNotMatch(app.stored(), /Later/);
    await reload(p);
    await until("back", () => failed()?.text === SENT);
    assert.equal(draft(), "And docs");
    await type("");
    const before = posts(p);
    await act(() => actions.sendAgain(sessionId()));
    assert.equal(posts(p), before + 1);
    await arriveLate(p);
  }));

test("a sent message that is called back and queued is not stored either; what is in the composer is", () =>
  run({}, async (p) => {
    await app.newChat("Blueprint");
    await app.send(SENT);
    await key("ArrowUp");
    // As the composer does it while a turn runs.
    await act(async () => {
      actions.takeDraft(sessionId());
      actions.queue(sessionId(), SENT);
    });
    Object.assign(p.network, { lose: "request", noLookup: true });
    await act(() => actions.sendCloudQueued(sessionId()));
    assert.equal(failed().text, SENT);
    await type("And docs");
    await leavePage();
    assert.match(app.stored(), /And docs/);
    assert.match(app.stored(), /"seq":\d/, "its place is kept");
    assert.doesNotMatch(app.stored(), /Secret/);
    await reload(p);
    await until("read again", () => draft() === `${SENT}\n\nAnd docs`);
    await type(SENT);
    const before = posts(p);
    await enter();
    assert.equal(posts(p), before + 1);
    await arriveLate(p, 2);
  }));

test("Root: a message sent while offline goes out when the user sends it again, once", async () => {
  app.clearStorage();
  const phantom = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), billing: true });
  const { fakeRoot } = await app.load("/src/dev/fakeRoot.ts");
  const root = fakeRoot(phantom, async () => {});
  const keys = [];
  let offline = true;
  let arrive;
  const p = { ...phantom, fetch: async (input, init = {}) => {
    const path = new URL(String(input)).pathname;
    if (path === "/v1/root/messages") keys.push(init.headers["Idempotency-Key"]);
    if (offline && path === "/v1/root/messages") arrive = () => root.fetch(input, init);
    if (offline && (path === "/v1/root/messages" || path.startsWith("/v1/operations/"))) throw new TypeError("Failed to fetch");
    return root.fetch(input, init);
  } };
  const again = () => act(() => actions.sendAgain("root"));
  try {
    await load(p);
    await until("Root", () => s().sessions.root);
    await act(async () => actions.openRoot());
    await act(() => actions.send("root", SENT));
    assert.equal(s().views.root.outgoing.state, "unsure");
    offline = false;
    await again();
    assert.equal(keys.length, 2, "sent again");
    assert.equal(keys[0], keys[1], "the same key");
    await act(async () => void (await arrive()));
    assert.equal(root.events.filter((e) => e.type === "user_message" && e.payload.text === SENT).length, 1);
    await nothingLeft();
  } finally {
    consent.stop();
    await app.close();
  }
});

test("with an image: the first request arrives just before the second one, and that is no error", () =>
  run({}, async (p) => {
    // The image goes up again under a new ID, so the second request is another one under the same key.
    await load({ ...p, fetch: async (input, init) => {
      const { arrive } = p.network;
      if (arrive && init?.method === "POST" && String(input).endsWith("/attachments")) {
        p.network.arrive = undefined;
        await arrive();
      }
      return p.fetch(input, init);
    } });
    await app.newChat("Blueprint");
    await attach();
    Object.assign(p.network, { lose: "request", noLookup: true });
    await type(SENT);
    await key("Enter");
    await edit();
    p.network.noLookup = false;
    const before = posts(p);
    assert.equal(await enter(), null);
    assert.equal(posts(p), before + 2, "both requests reached the cloud");
    const [one, two] = sends(p).slice(-2);
    assert.equal(one.headers["idempotency-key"], two.headers["idempotency-key"]);
    assert.notDeepEqual(one.body, two.body);
    assert.equal(copies(p), 1);
    assert.deepEqual(s().attachments[sessionId()] ?? [], []);
    await nothingLeft();
  }));

test("an ordinary reload keeps what was not sent, in every chat, until it is sent", () =>
  run({ retentionDays: null }, async (p) => {
    const words = { Blueprint: "Secret one", Elsewhere: "Secret two", Open: "Secret three" };
    for (const [title, own] of Object.entries(words)) {
      await app.newChat(title);
      await type(own);
    }
    const ids = Object.keys(words).map((title) => taskOf(p, title).id);
    // One of them is archived on another device meanwhile.
    const answer = await p.fetch(`${p.endpoint}/v1/tasks/${ids[1]}/archive`, { method: "POST", headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() }, body: "{}" });
    assert.ok(answer.ok);
    await app.look();
    await leavePage();
    for (const own of Object.values(words)) assert.ok(app.stored().includes(own), `${own} is kept`);
    await reload(p);
    await until("back", () => Object.keys(s().drafts).length === 3);
    assert.deepEqual(ids.map((id) => s().drafts[id]), Object.values(words));
    assert.equal(s().selectedWorkspace, ids[2], "the chat that was open");

    for (const [id, own] of [[ids[2], "Secret three"], [ids[0], "Secret one"]]) {
      await act(async () => actions.selectWorkspace(id));
      await key("Enter");
      await until("sent", () => app.messages().includes(`user: ${own}`));
      await until("dropped", () => !app.stored().includes(own));
    }
    // Not in a chat: the next page opens none because of it.
    await act(async () => actions.openHome());
    await leavePage();
    assert.doesNotMatch(app.stored(), /Secret (one|three)/);
    const kept = JSON.parse(sessionStorage.getItem("suneiro.web.leave"));
    assert.deepEqual([kept.workspaceId, kept.drafts], [null, { [ids[1]]: "Secret two" }]);
  }));

test("while GitHub is open: a reload brings back what was written last", () =>
  run({}, async (p) => {
    await app.newChat("Blueprint");
    await type("My first idea");
    await WAYS.GitHub();
    await type("My second idea");
    await leavePage();
    await reload(p);
    await until("back", () => draft());
    assert.equal(draft(), "My second idea");
  }));

test("a message called back with the arrow key: an ordinary reload stores only its place", () =>
  run({}, async (p) => {
    await app.newChat("Blueprint");
    await app.send(SENT);
    await key("ArrowUp");
    await leavePage();
    assert.doesNotMatch(app.stored(), /Secret/);
    assert.match(app.stored(), /"seq":\d/, "its place is kept");
    await reload(p);
    await until("read again", () => draft() === SENT);
    assert.doesNotMatch(app.stored(), /Secret/);
  }));

test("changed since it was sent without a clear answer, it is not sent, and stays", () =>
  run({}, async (p) => {
    await unanswered(p, "request");
    await type(`${SENT}, but blue`);
    p.network.noLookup = false;
    const before = posts(p);
    assert.match(await enter(), /Suneiro Cloud hasn't confirmed your earlier message, so this one was not sent\. Reload the page, then send it\. Your text is kept\.$/);
    assert.equal(draft(), `${SENT}, but blue`);
    assert.equal(posts(p), before);
    await leavePage();
    await reload(p);
    await until("back", () => draft() === `${SENT}, but blue`);
    assert.match(await enter(), /Suneiro Cloud hasn't confirmed your earlier message, so this one was not sent\. Try again in a minute\. Your text is kept\.$/);
    assert.equal(posts(p), before, "the first request can still be on its way");
    await app.minute();
    await enter();
    await until("sent", () => app.messages().includes(`user: ${SENT}, but blue`));
    assert.equal(posts(p), before + 1);
    assert.equal(copies(p), 0);
  }));

for (const what of ["a first message", "a reply", "a queued reply"])
  test(`${what} that fails after the user signed out comes back nowhere`, () =>
    run({}, async (p) => {
      let fail;
      const lost = new Promise((_, reject) => (fail = () => reject(new TypeError("Failed to fetch"))));
      lost.catch(() => {});
      let held = false;
      await load({ ...p, fetch: (input, init) => (held && init?.method === "POST" && POSTS.test(new URL(String(input)).pathname) ? lost : p.fetch(input, init)) });
      await app.newChat(what === "a first message" ? undefined : "Blueprint");
      held = true;
      if (what === "a queued reply") {
        await act(async () => actions.queue(sessionId(), SENT));
        await act(async () => void actions.sendCloudQueued(sessionId()));
      } else {
        await type(SENT);
        await key("Enter");
      }
      await act(() => api.cloudSignOut());
      fail();
      await settle(40);
      assert.deepEqual([s().drafts, s().sentDrafts, Object.values(s().views).flatMap((v) => [...v.queued, v.outgoing].filter(Boolean))], [{}, {}, []]);
      await leavePage();
      assert.doesNotMatch(app.stored(), /Secret/);
      await load(fake.fakePhantom({ ids: ++runs, session: { subject: "user_2" }, plan: fake.plan("active"), billing: true }));
      await settle(40);
      assert.deepEqual([s().drafts, s().sentDrafts], [{}, {}]);
    }));

test("an expired sign-in is no sign-out: the text stays, and so does what was kept of it", () =>
  run({}, async (p) => {
    let expired = false;
    await load({ ...p, fetch: (input, init) => (expired ? Promise.resolve(new Response("{}", { status: 401 })) : p.fetch(input, init)) });
    await app.newChat("Blueprint");
    await type(SENT);
    await WAYS["a billing page"]();
    expired = true;
    await key("Enter");
    await until("back", () => !s().cloudAccount.connected && Object.values(s().views).some((v) => v.outgoing?.state === "refused" && v.outgoing.text === SENT));
    await leavePage();
    const kept = JSON.parse(sessionStorage.getItem("suneiro.web.leave"));
    assert.deepEqual([kept.subject, Object.values(kept.drafts)], ["user_1", [SENT]]);
  }));

for (const edited of [true, false])
  test(`a first message whose task is listed already, sent again ${edited ? "changed: the text and its image go" : "as it was: the user goes"} to that task's chat`, () =>
    run({}, async (p) => {
      const { workspaceId, chat } = await app.newChat().then((workspaceId) => ({ workspaceId, chat: sessionId() }));
      const image = await attach();
      Object.assign(p.network, { lose: "answer", noLookup: true });
      await type(SENT);
      await key("Enter");
      await edit();
      const id = [...p.tasks.keys()].at(-1);
      await app.look();
      await until("listed", () => s().workspaces.some((w) => w.id === id));
      p.network.noLookup = false;
      const before = posts(p);
      if (edited) await type(`${SENT}, but blue`);
      app.useStore.setState({ toast: null });
      await key("Enter");
      await until("one chat", () => s().workspaces.length === 1);
      await settle(40);
      if (edited) await edit(`${SENT}, but blue`);
      assert.equal(s().drafts[id] ?? "", edited ? `${SENT}, but blue` : "");
      assert.deepEqual([s().page, s().selectedWorkspace], ["workspace", id]);
      assert.deepEqual(s().attachments[id] ?? [], edited ? [image] : []);
      if (edited) assert.match(await api.attachmentDataUrl(image), /^data:image\/png/);
      else assert.deepEqual([s().toast, s().sentDrafts], [null, {}]);
      assert.equal(posts(p), before, "nothing is sent by itself");
      for (const kept of ["drafts", "sentDrafts", "attachments"]) assert.ok(!(chat in s()[kept]) && !(workspaceId in s()[kept]), `${kept} of the chat that is gone`);
      await leavePage();
      assert.doesNotMatch(app.stored(), /Secret|blue/);
    }));
