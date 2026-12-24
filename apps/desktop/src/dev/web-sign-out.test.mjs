import assert from "node:assert/strict";
import { noAnswer, noteLimits } from "./noAnswer.mjs";
import { APP, browserTest, inApp, notice, openChat, REFRESH, refusal, settled, SIGN_OUT, signInPage } from "./webAccounts.mjs";

// Web: a sign-out that Suneiro Cloud doesn't confirm, and the message about an unused sign-in, which waits for a
// clear answer about the session. Through boot.ts and main.tsx, with the app's own store.
const NOT_OUT = "You aren't signed out yet.";
const MAY_BE_IN = "Suneiro Cloud didn't confirm it, so this browser may still be signed in.";
const noNetwork = () => {
  throw new TypeError("Failed to fetch");
};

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
      assert.ok(!page.doc.querySelector("main"));
      assert.doesNotMatch(page.text(), /Ada's/);
      assert.equal(page.button("Try again").getAttribute("type"), "button");
      assert.ok(page.doc.activeElement === page.button("Try again"), "Enter tries again");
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

// ---- The message about a sign-in that wasn't used ----

const NOT_USED = "This browser was already signed in, so this sign-in was not used. To use another account, sign out first.";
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
      assert.ok(!notice(unclear));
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
    assert.ok(!notice(later));
  });

browserTest("Sign out stands right under the message's last sentence, and Close stays beside the text", async (b) => {
  b.session = "user_a";
  const p = await b.visit(b.tab(), `${APP}?code=foreign&state=foreign`);
  await inApp(p);
  await p.until("the message", () => notice(p)?.textContent);
  const text = notice(p);
  const signOut = p.button("Sign out", text.parentElement);
  assert.ok(signOut && text.nextElementSibling === signOut, "the next thing after the text, on every width");
  // One below the other: they aren't in a row, and nothing changes that on a wider screen.
  assert.doesNotMatch(text.parentElement.className, /(^| )(flex|grid|inline)( |$)|md:|sm:|lg:/);
  assert.match(text.className, /wrap-anywhere/);
  const close = text.parentElement.nextElementSibling;
  assert.equal(close.getAttribute("aria-label"), "Close this message");
  assert.match(close.parentElement.className, /\bflex\b/);
  assert.doesNotMatch(close.parentElement.className, /flex-wrap/);
});
