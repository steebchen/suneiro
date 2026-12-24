import assert from "node:assert/strict";
import { FAKE_KEY, FAKE_REPO, REVISION } from "./fakePhantom.ts";
import { noAnswer, noteLimits } from "./noAnswer.mjs";
import { APP, browserTest, inApp, REFRESH, refusal, settled, SIGN_OUT, signInPage } from "./webAccounts.mjs";

// Web: a sign-out that Suneiro Cloud doesn't confirm, and a tab whose session becomes another account's.
// Through boot.ts and main.tsx, with the app's own store, and a cloud for each account.
const NOT_OUT = "You aren't signed out yet.";
const MAY_BE_IN = "Suneiro Cloud didn't confirm it, so this browser may still be signed in.";
const TO_SWITCH = "To use another account, sign out first.";
const switched = (to) => `This tab switched to ${to}. Messages you hadn't sent were removed from this tab. ${TO_SWITCH}`;
const SWITCHED = switched("another account, because this browser is now signed in to it");
const SWITCHED_TO = (email) => switched(`${email}, because this browser is now signed in to that account`);
const noNetwork = () => {
  throw new TypeError("Failed to fetch");
};

/** The app of account A with one chat, opened. */
async function openChat(b, first = "Ada's first request") {
  const tab = b.tab();
  b.session = "user_a";
  let p = await b.visit(tab, APP);
  await inApp(p);
  const cloud = b.cloudOf("user_a");
  const made = await cloud.fetch(`${cloud.endpoint}/v1/tasks`, {
    method: "POST",
    headers: { Authorization: `Bearer ${FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() },
    body: JSON.stringify({ source: { repositoryId: FAKE_REPO.id, revision: REVISION }, agent: { family: "claude" }, prompt: first }),
  });
  assert.ok(made.ok);
  p = await b.visit(tab, APP);
  const { actions, useStore } = await p.server.ssrLoadModule("/src/lib/store.ts");
  const { api } = await p.server.ssrLoadModule("/src/lib/api.ts");
  const s = () => useStore.getState();
  await p.until("the chat", () => s().workspaces.length === 1);
  actions.selectWorkspace(s().workspaces[0].id);
  const sessionId = s().selectedSession[s().workspaces[0].id];
  await p.until("its history", () => s().views[sessionId]?.loaded && p.text().includes(first));
  return { tab, p, s, actions, api, sessionId, cloud };
}

/** Everything a browser keeps for the page after this one. */
const kept = (tab, b) => [tab, b.local].flatMap((store) => [...Array(store.length)].map((_, i) => `${store.key(i)}=${store.getItem(store.key(i))}`)).join("\n");
/** Another tab signed in as `account`: from now on the cookie is that account's, and the token of A is refused. */
const signInElsewhere = (b, account = "user_c") => {
  b.session = account;
  b.ended.add("user_a");
};
const notice = (p) => [...p.doc.querySelectorAll('[role="status"]')].find((el) => el.textContent.includes("sign out first"));

/** The tab gave A up and loads again as C. Nothing of A went out with C's token or is left behind. */
async function movedToC(b, { tab, p, s }, words, text = SWITCHED) {
  await p.until("the tab loads again", () => p.reloads() > 0);
  await settled(300);
  assert.equal(p.reloads(), 1);
  for (const word of words) assert.ok(!p.text().includes(word), p.text());
  assert.equal(p.doc.querySelector("main"), null);
  assert.deepEqual([s().drafts, s().sentDrafts, s().attachments, s().newTaskDraft], [{}, {}, {}, null]);
  // What a browser does before the page goes.
  p.doc.defaultView.dispatchEvent(new p.doc.defaultView.Event("pagehide"));
  assert.ok(!b.asked.includes("user_c"), "this page never uses the other account's token");
  for (const word of words) assert.ok(!kept(tab, b).includes(word), kept(tab, b));

  const next = await b.visit(tab, APP);
  await inApp(next);
  await next.until("which account it is", () => notice(next)?.textContent);
  assert.equal(notice(next).textContent, text);
  assert.equal(next.auth().subject, "user_c");
  await settled(300);
  for (const word of words) assert.ok(!next.text().includes(word), next.text());
  const asC = b.requests.filter((r) => r.account === "user_c");
  assert.ok(asC.length > 0);
  assert.deepEqual(asC.filter((r) => r.method !== "GET"), []);
  assert.equal(b.cloudOf("user_c").tasks.size, 0);
  assert.equal(next.reloads(), 0);

  // Said once.
  next.button("Close this message").click();
  await next.until("the message is gone", () => !notice(next));
  const later = await b.visit(tab, APP);
  await inApp(later);
  await settled();
  assert.equal(notice(later), undefined);
}

// ---- Signing out ----

const FAILURES = {
  "no network": noNetwork,
  "HTTP 500": () => refusal(500, "internal"),
  "HTTP 403": () => refusal(403, "origin_forbidden"),
};
for (const [what, answer] of Object.entries(FAILURES))
  browserTest(`signing out, ${what}: the app says so, also after a reload, until Try again works`, async (b) => {
    const { tab, p, s, actions, sessionId } = await openChat(b);
    actions.setDraft(sessionId, "Ada's unsent words");
    let tries = 0;
    b.answer = (path) => (path === SIGN_OUT ? (tries++, answer()) : undefined);
    actions.openAccount();
    await p.until("the account page", () => p.button("Sign out"));
    p.button("Sign out").click();
    const says = async (page) => {
      await page.until("the problem", () => page.doc.querySelector('[role="alert"]'));
      assert.equal(page.doc.querySelector('[role="alert"]').textContent, `${NOT_OUT}${MAY_BE_IN}`);
      assert.ok(!page.button("Sign in to Suneiro Cloud"), "it doesn't look signed out");
      assert.equal(page.doc.querySelector("main"), null);
      assert.doesNotMatch(page.text(), /Ada's/);
      assert.equal(page.button("Try again").getAttribute("type"), "button");
      assert.equal(page.doc.activeElement, page.button("Try again"), "Enter tries again");
    };
    await says(p);
    assert.deepEqual(s().drafts, {});
    assert.equal(b.session, "user_a");

    b.asked.length = 0;
    const reloaded = await b.visit(tab, APP);
    await says(reloaded);
    await settled();
    assert.deepEqual(b.asked, [], "the account isn't opened again");
    assert.equal(reloaded.auth().connected, false);

    // Once more without success, then with.
    reloaded.button("Try again").click();
    await reloaded.until("the next try", () => tries === 2);
    await settled();
    await says(reloaded);
    b.answer = () => undefined;
    reloaded.button("Try again").click();
    await signInPage(reloaded);
    assert.equal(b.session, null);
    const after = await b.visit(tab, APP);
    await signInPage(after);
    assert.ok(!after.text().includes(NOT_OUT));
  });

browserTest("signing out, HTTP 401: the session was gone already, so this is signed out", async (b) => {
  const { tab, p, api } = await openChat(b);
  b.answer = (path) => (path === SIGN_OUT ? refusal(401, "unauthorized") : undefined);
  void api.cloudSignOut();
  await signInPage(p);
  b.session = null;
  const reloaded = await b.visit(tab, APP);
  await signInPage(reloaded);
  assert.ok(!reloaded.text().includes(NOT_OUT));
});

browserTest("signing out, no answer: it isn't called signed out meanwhile, nor by a reload in between, and it ends", async (b) => {
  const { tab, p, api } = await openChat(b);
  const limits = noteLimits();
  try {
    b.answer = (path, init) => (path === SIGN_OUT ? noAnswer(init) : undefined);
    void api.cloudSignOut();
    await p.until("the wait", () => p.text().includes("Signing out…"));
    await settled();
    assert.ok(!p.button("Sign in to Suneiro Cloud"));
    assert.equal(p.doc.querySelector('[role="status"]').textContent, "Signing out…");

    limits.end();
    await p.until("the problem", () => p.text().includes(NOT_OUT));
    p.button("Try again").click();
    await p.until("the wait", () => p.text().includes("Signing out…"));
    b.asked.length = 0;
    const reloaded = await b.visit(tab, APP);
    await reloaded.until("the problem", () => reloaded.text().includes(NOT_OUT));
    assert.deepEqual(b.asked, []);
  } finally {
    limits.restore();
  }
});

browserTest("signing out while a new token is on its way: its cookie doesn't bring the session back", async (b) => {
  const { tab, p, api } = await openChat(b);
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let asked = false;
  b.answer = async (path) => {
    if (path === "/v1/capabilities") return refusal(401, "unauthorized");
    if (path !== REFRESH) return;
    asked = true;
    await held;
    b.session = "user_a";
  };
  void api.cloudRefresh().catch(() => {});
  await p.until("the refresh", () => asked);
  void api.cloudSignOut();
  await settled();
  assert.ok(p.text().includes("Signing out…"));
  release();
  await signInPage(p);
  b.answer = () => undefined;
  assert.equal(b.session, null);
  await signInPage(await b.visit(tab, APP));
});

browserTest("after a sign-out that failed, a sign-in that comes back to this tab opens its account", async (b) => {
  const tab = b.tab();
  const hosted = await b.starts(tab);
  b.session = "user_a";
  const p = await b.visit(tab, APP);
  await inApp(p);
  // The list of started sign-ins goes with the sign-out; this one began in the tab after it.
  const waiting = b.local.getItem("suneiro.webAuth.pendingLink");
  b.answer = (path) => (path === SIGN_OUT ? noNetwork() : undefined);
  const { api } = await p.server.ssrLoadModule("/src/lib/api.ts");
  void api.cloudSignOut();
  await p.until("the problem", () => p.text().includes(NOT_OUT));
  b.local.setItem("suneiro.webAuth.pendingLink", waiting);
  const next = await b.visit(tab, b.signsIn(hosted, "user_c"));
  await inApp(next);
  assert.equal(next.auth().subject, "user_c");
  const reloaded = await b.visit(tab, APP);
  await inApp(reloaded);
});

// ---- Another account ----

browserTest(
  "another account while a chat is open: the tab drops everything of the first one and says which it is on",
  async (b) => {
    const chat = await openChat(b);
    signInElsewhere(b);
    void chat.api.cloudRefresh().catch(() => {});
    await movedToC(b, chat, ["Ada's"], SWITCHED_TO("carl@example.com"));
  },
  { user_a: "ada@example.com", user_c: "carl@example.com" },
);

browserTest("another account while text is typed: in the chat, for a new task, and with an image", async (b) => {
  const chat = await openChat(b);
  const { actions, s, sessionId, api } = chat;
  actions.setDraft(sessionId, "Ada's unsent words");
  actions.setAttachments(sessionId, [await api.saveAttachment("image/png", "aW1hZ2U=")]);
  // As kept for a reload or a hosted page.
  chat.p.doc.defaultView.dispatchEvent(new chat.p.doc.defaultView.Event("pagehide"));
  await settled();
  assert.match(kept(chat.tab, b), /Ada's unsent words/);
  chat.tab.setItem("suneiro.web.billingResult", "success");
  signInElsewhere(b);
  await api.cloudRefresh().catch(() => {});
  assert.deepEqual(s().drafts, {});
  await movedToC(b, chat, ["Ada's"]);
});

browserTest("another account while a message is on its way: it is given up, not sent as the other one", async (b) => {
  const chat = await openChat(b);
  signInElsewhere(b);
  await chat.actions.send(chat.sessionId, "Ada's message on its way");
  // It did go out once, as A, and was refused.
  assert.deepEqual(b.requests.filter((r) => r.body.includes("on its way")).map((r) => r.account), ["user_a"]);
  await movedToC(b, chat, ["Ada's"]);
});

browserTest("another account while a message waits for the new token", async (b) => {
  const chat = await openChat(b);
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let asked = false;
  b.answer = async (path) => {
    if (path !== REFRESH) return;
    asked = true;
    await held;
  };
  signInElsewhere(b);
  void chat.api.cloudRefresh().catch(() => {});
  await chat.p.until("the refresh", () => asked);
  const sent = chat.actions.send(chat.sessionId, "Ada's waiting message");
  await settled();
  release();
  await sent;
  b.answer = () => undefined;
  assert.deepEqual(b.requests.filter((r) => r.body.includes("waiting message")), []);
  await movedToC(b, chat, ["Ada's"]);
});

browserTest("another account with messages queued: neither the one whose turn it is nor the next goes out", async (b) => {
  const chat = await openChat(b);
  const { actions, s, sessionId, p } = chat;
  await p.until("the turn's end", () => s().views[sessionId].state !== "running");
  const { useStore } = await p.server.ssrLoadModule("/src/lib/store.ts");
  const queued = ["Ada's queued message", "Ada's second one"].map((text) => ({ text, images: [] }));
  useStore.setState({ views: { ...s().views, [sessionId]: { ...s().views[sessionId], queued } } });
  signInElsewhere(b);
  // What the end of a turn does.
  actions.flushQueue(sessionId);
  await p.until("the tab loads again", () => p.reloads() > 0);
  assert.deepEqual(b.requests.filter((r) => /queued message|second one/.test(r.body)).map((r) => r.account), ["user_a"]);
  assert.deepEqual(s().views[sessionId].queued, []);
  actions.flushQueue(sessionId);
  await movedToC(b, chat, ["Ada's"]);
});

browserTest("another account with a message unconfirmed: sending it again doesn't send it as the other one", async (b) => {
  const chat = await openChat(b);
  const { actions, s, sessionId, cloud } = chat;
  cloud.network.lose = "request";
  cloud.network.noLookup = true;
  await actions.send(sessionId, "Ada's unconfirmed message");
  // The app still has it, for the user to send again.
  await chat.p.until("the message", () => chat.p.text().includes("unconfirmed message") || s().drafts[sessionId]?.includes("unconfirmed message"));
  signInElsewhere(b);
  await actions.send(sessionId, "Ada's unconfirmed message");
  await movedToC(b, chat, ["Ada's"]);
});

browserTest(
  "the account ID decides, not the address",
  async (b) => {
    const chat = await openChat(b);
    // The same account with a new address: only a new token.
    b.emails.user_a = "ada@new.example.com";
    let once = true;
    b.answer = (path) => (path === "/v1/capabilities" && once ? ((once = false), refusal(401, "unauthorized")) : undefined);
    await chat.api.cloudRefresh();
    await settled();
    assert.equal(once, false);
    assert.equal(chat.p.reloads(), 0);
    assert.equal(chat.p.auth().email, "ada@new.example.com");
    assert.ok(chat.p.text().includes("Ada's first request"));
    // Another account with the same address is another account.
    b.emails.user_c = "ada@new.example.com";
    signInElsewhere(b);
    void chat.api.cloudRefresh().catch(() => {});
    await movedToC(b, chat, ["Ada's"], SWITCHED_TO("ada@new.example.com"));
  },
  { user_a: "ada@example.com" },
);

browserTest("signed out elsewhere, then another account: a late request of this page doesn't use it", async (b) => {
  const chat = await openChat(b);
  b.ended.add("user_a");
  b.session = null;
  await chat.api.cloudRefresh().catch(() => {});
  await signInPage(chat.p);
  b.session = "user_c";
  const { webAuth } = await chat.p.server.ssrLoadModule("/src/lib/web/boot.ts");
  await assert.rejects(webAuth.token());
  await movedToC(b, chat, ["Ada's"]);
});

// ---- The message about a sign-in that wasn't used ----

const NOT_USED = `This browser was already signed in, so this sign-in was not used. ${TO_SWITCH}`;
for (const [what, answer] of Object.entries({
  "a 403": () => refusal(403, "origin_forbidden"),
  "a 200 without a token": () => Response.json({ ok: true }),
  "a 200 that isn't JSON": () => new Response("<html>"),
  "no answer": noNetwork,
}))
  browserTest(`the message waits when the session check gets ${what}, and goes only with a clear no`, async (b) => {
    const tab = b.tab();
    b.session = "user_a";
    const checks = (path) => (path === REFRESH ? answer() : undefined);
    b.answer = checks;
    // Still unclear after a reload.
    for (const url of [`${APP}?code=foreign&state=foreign`, APP]) {
      const unclear = await b.visit(tab, url);
      await unclear.until("a page", () => unclear.button("Try again") || unclear.button("Sign in to Suneiro Cloud"));
      assert.equal(notice(unclear), undefined);
    }

    b.answer = () => undefined;
    const p = await b.visit(tab, APP);
    await inApp(p);
    await p.until("the message", () => notice(p)?.textContent);
    assert.equal(notice(p).textContent, NOT_USED);

    // Also in the app that is open, when its session can't be checked for a moment.
    b.answer = (path) => (path === "/v1/capabilities" ? refusal(401, "unauthorized") : checks(path));
    const { api } = await p.server.ssrLoadModule("/src/lib/api.ts");
    await api.cloudRefresh().catch(() => {});
    b.answer = () => undefined;
    const again = await b.visit(tab, APP);
    await inApp(again);
    await again.until("the message", () => notice(again)?.textContent);

    b.session = null;
    await signInPage(await b.visit(tab, APP));
    b.session = "user_a";
    const later = await b.visit(tab, APP);
    await inApp(later);
    await settled();
    assert.equal(notice(later), undefined);
  });

browserTest("Sign out stands right under the message's last sentence, and Close stays beside the text", async (b) => {
  b.session = "user_a";
  const p = await b.visit(b.tab(), `${APP}?code=foreign&state=foreign`);
  await inApp(p);
  await p.until("the message", () => notice(p)?.textContent);
  const text = notice(p);
  const signOut = p.button("Sign out", text.parentElement);
  assert.equal(text.nextElementSibling, signOut, "the next thing after the text, on every width");
  // One below the other: they aren't in a row, and nothing changes that on a wider screen.
  assert.doesNotMatch(text.parentElement.className, /(^| )(flex|grid|inline)( |$)|md:|sm:|lg:/);
  assert.match(text.className, /wrap-anywhere/);
  const close = text.parentElement.nextElementSibling;
  assert.equal(close.getAttribute("aria-label"), "Close this message");
  assert.match(close.parentElement.className, /\bflex\b/);
  assert.doesNotMatch(close.parentElement.className, /flex-wrap/);
});
