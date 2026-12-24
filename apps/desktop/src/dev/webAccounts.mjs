import assert from "node:assert/strict";
import test from "node:test";
import { BroadcastChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { pkceChallenge, WebAuth } from "../lib/web/webAuth.ts";
import { FAKE_KEY, FAKE_REPO, fakePhantom, plan, REVISION } from "./fakePhantom.ts";
import { page, tabHistory } from "./webPage.mjs";

/** One browser with several accounts and tabs, through boot.ts and main.tsx, for tests. */
export const APP = "https://app.test/";
export const [TOKEN, REFRESH, SIGN_OUT] = ["token", "refresh", "signout"].map((name) => `/v1/web-auth/${name}`);
export const refusal = (status, code) => Response.json({ error: { code, message: code } }, { status });
// A page that is still there after its test never reaches a real server.
globalThis.fetch = async () => {
  throw new TypeError("Failed to fetch");
};

/** One browser and the cloud, where each account has its own chats. As at Phantom, one cookie holds the session (`b.session`), and a code works once, with its verifier. */
function browser(emails = {}) {
  const local = new Window({ url: APP }).localStorage;
  const clouds = new Map();
  const lines = [];
  const histories = new WeakMap();
  // Until the first page says it (boot.ts).
  let endpoint = "https://api.cloud.suneiro.com";
  let open = null;
  const cloudOf = (account) => {
    if (!clouds.has(account)) clouds.set(account, fakePhantom({ endpoint, plan: plan("active"), ids: clouds.size }));
    return clouds.get(account);
  };
  const signedIn = (account) => Response.json({ accessToken: `access-${account}`, expiresAt: Date.now() + 3_600_000, subject: account, ...(emails[account] ? { email: emails[account] } : {}) });
  const b = {
    local,
    /** The address Suneiro Cloud sends for each account. */
    emails,
    session: null,
    /** Codes nobody has redeemed. */
    codes: new Map(),
    /** Codes the app sent. */
    sent: [],
    /** Whose token each request had. */
    asked: [],
    /** The same, with what was sent. */
    requests: [],
    /** Accounts whose tokens Suneiro Cloud no longer takes. */
    ended: new Set(),
    cloudOf,
    /** Answers a path instead of the cloud. */
    answer: () => undefined,
    async fetch(input, init = {}) {
      const { pathname } = new URL(String(input));
      if (pathname === TOKEN) b.sent.push(JSON.parse(init.body).code);
      const other = await b.answer(pathname, init);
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
      if (!account) return cloudOf("nobody").fetch(input, init);
      b.asked.push(account);
      b.requests.push({ account, method: init.method ?? "GET", path: pathname, body: String(init.body ?? "") });
      if (b.ended.has(account)) return refusal(401, "unauthorized");
      return cloudOf(account).fetch(input, { ...init, headers: { ...init.headers, Authorization: `Bearer ${FAKE_KEY}` } });
    },
    tab: () => new Window({ url: APP }).sessionStorage,
    /** The history of a tab. */
    historyOf(tab) {
      if (!histories.has(tab)) histories.set(tab, tabHistory());
      return histories.get(tab);
    },
    /** Loads the entry the tab is on again: a reload, or after a step to an earlier page. */
    reload: (tab) => b.visit(tab, null),
    /** Loads `url` in a tab. `app`: the whole page (main.tsx), otherwise only its start (boot.ts). */
    async visit(tab, url, app = true) {
      await b.leave();
      open = await page(url, { local, session: tab, size: { width: 390, height: 844 }, history: b.historyOf(tab), move: url === null ? "load" : "open" });
      const boot = await open.server.ssrLoadModule("/src/lib/web/boot.ts");
      endpoint = boot.WEB_CLOUD_ENDPOINT;
      if (app) await open.server.ssrLoadModule("/src/main.tsx");
      else await boot.bootWeb();
      return Object.assign(open, { auth: () => boot.webAuth.account() });
    },
    async leave() {
      await open?.close();
      open = null;
    },
    /** `account` signs in in another tab, which stays open beside the page. */
    async signsInBeside(account) {
      const tabs = new BroadcastChannel("suneiro.webAuth");
      lines.push(tabs);
      const auth = new WebAuth({ endpoint, redirectUri: APP, storage: b.tab(), linkStorage: local, fetch: b.fetch, tabs });
      tabs.unref();
      await auth.complete(new URL(b.signsIn(await auth.pageUrl("signIn"), account)));
      assert.equal(auth.account().subject, account);
    },
    /** The user signs out in another tab with the same account. */
    async signsOutBeside() {
      const tabs = new BroadcastChannel("suneiro.webAuth");
      lines.push(tabs);
      const auth = new WebAuth({ endpoint, redirectUri: APP, storage: b.tab(), linkStorage: local, fetch: b.fetch, tabs });
      tabs.unref();
      assert.equal(await auth.resume(), true);
      await auth.signOut();
    },
    closeOthers: () => lines.splice(0).forEach((line) => line.close()),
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
    b.closeOthers();
    globalThis.fetch = fetch;
  }
};
export const browserTest = (name, body, emails) => test(name, { timeout: 180_000 }, () => run(emails, body));

export const settled = (ms = 100) => new Promise((r) => setTimeout(r, ms));
export const inApp = (p) => p.until("the app", () => p.doc.querySelector("main"));
export const signInPage = (p) => p.until("the sign-in page", () => p.button("Sign in to Suneiro Cloud"));
/** Above the app: which account this browser is on, and why. */
export const notice = (p) => [...p.doc.querySelectorAll('[role="status"]')].find((el) => el.textContent.includes("sign out first"));

/** The app of account A with one chat, opened. */
export async function openChat(b, first = "Ada's first request") {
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
