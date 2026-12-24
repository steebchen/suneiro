import assert from "node:assert/strict";
import test from "node:test";
import { Window } from "happy-dom";
import { pkceChallenge } from "../lib/web/webAuth.ts";
import { FAKE_KEY, fakePhantom, plan } from "./fakePhantom.ts";
import { page } from "./webPage.mjs";

// Web: a return from the hosted sign-in page that signs nobody in, while this browser has a session.
// The app opens that session and never does so silently. Through boot.ts and main.tsx, in tabs of one browser.
const APP = "https://app.test/";
const LINK_KEY = "suneiro.webAuth.pendingLink";
const [TOKEN, REFRESH, SIGN_OUT] = ["token", "refresh", "signout"].map((name) => `/v1/web-auth/${name}`);
const TO_SWITCH = "To use another account, sign out first.";
const NOT_USED = `This browser was already signed in, so this sign-in was not used. ${TO_SWITCH}`;
const AGAIN = "Sign in once more to continue in this browser.";
const UNREACHABLE = "Suneiro Cloud can't be reached right now.";
const refusal = (status, code) => Response.json({ error: { code, message: code } }, { status });
// A page that is still there after its test never reaches a real server.
globalThis.fetch = async () => {
  throw new TypeError("Failed to fetch");
};

/** One browser and its cloud. As at Phantom, one cookie holds the session (`b.session`), and a code works once, with its verifier. */
function browser(emails = {}) {
  const local = new Window({ url: APP }).localStorage;
  let cloud;
  let open = null;
  const signedIn = (account) => Response.json({ accessToken: `access-${account}`, expiresAt: Date.now() + 3_600_000, subject: account, ...(emails[account] ? { email: emails[account] } : {}) });
  const b = {
    local,
    session: null,
    /** Codes nobody has redeemed. */
    codes: new Map(),
    /** Codes the app sent. */
    sent: [],
    /** Whose token each request had. */
    asked: [],
    /** Answers a path instead of the cloud. */
    answer: () => undefined,
    async fetch(input, init = {}) {
      const { pathname } = new URL(String(input));
      if (pathname === TOKEN) b.sent.push(JSON.parse(init.body).code);
      const other = b.answer(pathname);
      if (other) return other;
      if (pathname === TOKEN) {
        const { code, code_verifier } = JSON.parse(init.body);
        const started = b.codes.get(code);
        b.codes.delete(code);
        if (!started || started.challenge !== (await pkceChallenge(code_verifier))) return refusal(400, "invalid_grant");
        b.session = started.account;
        return signedIn(b.session);
      }
      if (pathname === REFRESH) return b.session ? signedIn(b.session) : refusal(401, "unauthorized");
      if (pathname === SIGN_OUT) {
        b.session = null;
        return Response.json({});
      }
      const account = /^Bearer access-(.+)$/.exec(init.headers?.Authorization ?? "")?.[1];
      if (!account) return cloud.fetch(input, init);
      b.asked.push(account);
      return cloud.fetch(input, { ...init, headers: { ...init.headers, Authorization: `Bearer ${FAKE_KEY}` } });
    },
    tab: () => new Window({ url: APP }).sessionStorage,
    /** Loads `url` in a tab. `app`: the whole page (main.tsx), otherwise only its start (boot.ts). */
    async visit(tab, url, app = true) {
      await b.leave();
      open = await page(url, { local, session: tab, size: { width: 390, height: 844 } });
      const boot = await open.server.ssrLoadModule("/src/lib/web/boot.ts");
      cloud ??= fakePhantom({ endpoint: boot.WEB_CLOUD_ENDPOINT, plan: plan("active") });
      if (app) await open.server.ssrLoadModule("/src/main.tsx");
      else await boot.bootWeb();
      return Object.assign(open, { auth: () => boot.webAuth.account() });
    },
    async leave() {
      await open?.server.close();
      open = null;
    },
    /** *Sign in* in a tab: the hosted page it goes to. */
    async starts(tab) {
      const { session } = b;
      b.session = null;
      const p = await b.visit(tab, APP, false);
      const { webAuth } = await p.server.ssrLoadModule("/src/lib/web/boot.ts");
      await webAuth.begin();
      b.session = session;
      return p.went();
    },
    /** Somebody signs in on that page: where it sends the browser. */
    signsIn(hosted, account) {
      const asked = new URL(hosted).searchParams;
      const code = `code-${b.codes.size + b.sent.length}-of-${account}`;
      b.codes.set(code, { account, challenge: asked.get("code_challenge") });
      return `${asked.get("redirect_uri")}?${new URLSearchParams({ code, state: asked.get("state") })}`;
    },
  };
  return b;
}

const run = async (emails, body) => {
  const { fetch } = globalThis;
  const b = browser(emails);
  globalThis.fetch = b.fetch;
  try {
    await body(b);
  } finally {
    await b.leave();
    globalThis.fetch = fetch;
  }
};
const browserTest = (name, body, emails) => test(name, { timeout: 180_000 }, () => run(emails, body));

/** The message's text, and what it stands in. */
const said = (p) => [...p.doc.querySelectorAll('[role="status"]')].find((el) => el.textContent.includes("sign out first"));
const settled = () => new Promise((r) => setTimeout(r, 100));
const inApp = (p) => p.until("the app", () => p.doc.querySelector("main"));
const signInPage = (p) => p.until("the sign-in page", () => p.button("Sign in to Suneiro Cloud"));
async function says(p, text) {
  await p.until("the message", () => said(p)?.textContent);
  assert.equal(said(p).textContent, text);
  return said(p).parentElement;
}
async function silent(p) {
  await settled();
  assert.ok(!p.text().includes("sign out first"), p.text());
}

/** The first tab starts a sign-in, the mail's link finishes it as `inMail` in a new one, and then `inFirst` signs in on the page the first still shows. */
async function bothTabs(b, inMail, inFirst) {
  const first = b.tab();
  const hosted = await b.starts(first);
  const mail = await b.visit(b.tab(), b.signsIn(hosted, inMail), false);
  assert.equal(mail.auth().subject, inMail);
  const p = await b.visit(first, b.signsIn(hosted, inFirst));
  await inApp(p);
  return { first, p };
}

for (const [what, inFirst] of [
  ["another account in the first tab: it opens the browser's session, and says so", "user_c"],
  // The app can't know that it is the same one: a code that wasn't redeemed doesn't say whose it is.
  ["the same account in both tabs: the same message, without an alarm", "user_a"],
])
  browserTest(what, async (b) => {
    const { first, p } = await bothTabs(b, "user_a", inFirst);
    const notice = await says(p, NOT_USED);
    assert.equal(p.doc.querySelector('[role="alert"]'), null);
    assert.doesNotMatch(notice.innerHTML, /red-|danger|warn|del-/);

    assert.equal(p.auth().subject, "user_a");
    await p.until("the first reads", () => b.asked.length > 0);
    assert.deepEqual([...new Set(b.asked)], ["user_a"]);
    // The second code is never sent, so the browser gets no session from it.
    assert.deepEqual(b.sent, ["code-0-of-user_a"]);
    assert.deepEqual([...b.codes.values()].map((code) => code.account), [inFirst]);
    assert.equal(b.session, "user_a");
    assert.equal(p.href(), APP);

    // It stays, over a reload too.
    await settled();
    await says(p, NOT_USED);
    const reloaded = await b.visit(first, APP);
    await inApp(reloaded);
    await says(reloaded, NOT_USED);
    assert.equal(b.session, "user_a");
  });

browserTest(
  "an address is shown only when Suneiro Cloud sent it for this session",
  async (b) => {
    const first = b.tab();
    const hosted = await b.starts(first);
    b.session = "user_a";
    await b.visit(b.tab(), b.signsIn(hosted, "user_a"), false);
    const p = await b.visit(first, `${b.signsIn(hosted, "user_c")}&email=eve%40example.com`);
    await inApp(p);
    await says(p, `This browser was already signed in as ada@example.com, so this sign-in was not used. ${TO_SWITCH}`);
    assert.doesNotMatch(p.text(), /eve@|carl@/);
  },
  { user_a: "ada@example.com", user_c: "carl@example.com" },
);

browserTest("the message is read out, fits a narrow screen, and closes with the keyboard for good", async (b) => {
  const { first, p } = await bothTabs(b, "user_a", "user_c");
  const notice = await says(p, NOT_USED);
  // 390 px: the buttons go below the text, and a long address breaks. There is no layout here, so this is what the classes say.
  assert.equal(globalThis.innerWidth, 390);
  assert.ok(notice.classList.contains("flex-wrap"));
  assert.ok(said(p).classList.contains("wrap-anywhere"));
  assert.doesNotMatch(notice.innerHTML, /truncate|nowrap|max-md:hidden/);
  const buttons = [...notice.querySelectorAll("button")];
  assert.deepEqual(buttons.map((el) => el.getAttribute("aria-label") ?? el.textContent.trim()), ["Sign out", "Close this message"]);
  for (const el of buttons) {
    // A real button: Tab reaches it, Enter and Space press it.
    assert.equal(el.getAttribute("type"), "button");
    assert.equal(el.getAttribute("tabindex"), null);
    assert.ok(!el.disabled);
    assert.ok(el.classList.contains("max-md:min-h-10"));
    el.focus();
    assert.equal(p.doc.activeElement, el);
  }
  // Not a toast: a click on the text doesn't close it.
  said(p).click();
  await settled();
  await says(p, NOT_USED);

  p.button("Close this message").click();
  await p.until("the message is gone", () => !said(p));
  assert.ok(p.doc.querySelector("main"), "the app stays");
  assert.equal(b.session, "user_a");
  const reloaded = await b.visit(first, APP);
  await inApp(reloaded);
  await silent(reloaded);
});

browserTest("Sign out in the message ends the browser's session, and the next sign-in is the other account", async (b) => {
  const { first, p } = await bothTabs(b, "user_a", "user_c");
  const notice = await says(p, NOT_USED);
  p.button("Sign out", notice).click();
  await signInPage(p);
  await p.until("the session's end", () => b.session === null);
  await silent(p);
  assert.equal(p.doc.querySelector("main"), null);

  const reloaded = await b.visit(first, APP);
  await signInPage(reloaded);
  await silent(reloaded);

  const next = await b.visit(first, b.signsIn(await b.starts(first), "user_c"));
  await inApp(next);
  assert.equal(next.auth().subject, "user_c");
  assert.equal(b.session, "user_c");
  await silent(next);
});

/** Returns that sign nobody in, and what the sign-in page says when there is no session either. */
const REFUSED = {
  "a started sign-in from yesterday": {
    sentence: AGAIN,
    async url(b, tab) {
      const hosted = await b.starts(tab);
      b.local.setItem(LINK_KEY, JSON.stringify(JSON.parse(b.local.getItem(LINK_KEY)).map((entry) => ({ ...entry, expiresAt: Date.now() - 1 }))));
      return b.signsIn(hosted, "user_c");
    },
  },
  "a foreign link": { sentence: AGAIN, url: () => `${APP}?code=foreign&state=foreign` },
  "a foreign link without a state": { sentence: AGAIN, url: () => `${APP}?code=foreign` },
  "a code that Suneiro Cloud refuses": {
    sentence: "Sign-in didn't finish. Try again.",
    async url(b, tab) {
      const url = b.signsIn(await b.starts(tab), "user_c");
      b.codes.clear();
      return url;
    },
  },
  "a cancelled sign-in": {
    sentence: "Sign-in was cancelled or refused.",
    url: async (b, tab) => `${APP}?error=access_denied&state=${new URL(await b.starts(tab)).searchParams.get("state")}`,
  },
};
for (const [what, { sentence, url }] of Object.entries(REFUSED))
  browserTest(`${what}: the message with a session, today's sentence without one`, async (b) => {
    const tab = b.tab();
    const target = await url(b, tab);
    b.session = "user_a";
    const p = await b.visit(tab, target);
    await inApp(p);
    await says(p, NOT_USED);
    assert.equal(p.auth().subject, "user_a");
    assert.equal(p.href(), APP, "a reload is not the same return again");

    const other = b.tab();
    const again = await url(b, other);
    b.session = null;
    const out = await b.visit(other, again);
    await signInPage(out);
    await out.until("the sentence", () => out.text().includes(sentence));
    await silent(out);
  });

browserTest("no answer to the sign-in itself: the app doesn't claim to know which account it is", async (b) => {
  const tab = b.tab();
  const target = b.signsIn(await b.starts(tab), "user_c");
  b.session = "user_a";
  b.answer = (path) => {
    if (path === TOKEN) throw new TypeError("Failed to fetch");
  };
  const p = await b.visit(tab, target);
  await inApp(p);
  await says(p, `Suneiro Cloud didn't confirm this sign-in. This browser is signed in, maybe to another account. ${TO_SWITCH}`);
});

browserTest("the message waits for a session check that gets no answer, and stands above a refused start", async (b) => {
  const tab = b.tab();
  b.session = "user_a";
  b.answer = (path) => (path === REFRESH ? refusal(503, "refresh_unavailable") : undefined);
  const p = await b.visit(tab, `${APP}?code=foreign&state=foreign`);
  await p.until("the page", () => p.text().includes(UNREACHABLE));
  await silent(p);

  b.answer = (path) => (path === "/v1/capabilities" ? refusal(403, "cloud_invite_required") : undefined);
  p.button("Try again").click();
  await p.until("the refusal", () => p.text().includes("Suneiro Cloud isn't open for your account yet."));
  await says(p, NOT_USED);

  b.answer = () => undefined;
  p.button("Try again").click();
  await inApp(p);
  await says(p, NOT_USED);

  // Another tab signed out and in again meanwhile: the message is about a session that is gone.
  b.session = "user_c";
  const later = await b.visit(tab, APP);
  await inApp(later);
  assert.equal(later.auth().subject, "user_c");
  await silent(later);
});

browserTest("a sign-in that works, and an ordinary reload, say nothing", async (b) => {
  const tab = b.tab();
  const p = await b.visit(tab, b.signsIn(await b.starts(tab), "user_a"));
  await inApp(p);
  await silent(p);
  const reloaded = await b.visit(tab, APP);
  await inApp(reloaded);
  await silent(reloaded);
});
