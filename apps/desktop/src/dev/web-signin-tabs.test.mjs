import assert from "node:assert/strict";
import test from "node:test";
import { pkceChallenge, WebAuth } from "../lib/web/webAuth.ts";
import { errorText, isSignInAgain } from "../lib/web/errorText.ts";

// Web: a sign-in that finishes in another tab of the same browser, because the link in an email
// opened one. Tabs share localStorage (`shared`) and have a sessionStorage each.
const LINK_KEY = "suneiro.webAuth.pendingLink";
const PENDING_KEY = "suneiro.webAuth.pending";
const DAY = 86_400_000;
const ORIGIN = "https://phantom.test";
const APP = "https://app.test/";

const storage = () => {
  const map = new Map();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, String(v)), removeItem: (k) => void map.delete(k) };
};

function browser({ shared = storage(), locks, status = 200 } = {}) {
  const b = {
    shared,
    now: Date.now(),
    /** What was sent to the token endpoint. */
    redeemed: [],
    tab: () => {
      const session = storage();
      const auth = new WebAuth({ endpoint: ORIGIN, redirectUri: APP, storage: session, linkStorage: shared, locks, now: () => b.now, fetch: answer });
      return Object.assign(auth, { session });
    },
    list: () => JSON.parse(shared.map.get(LINK_KEY) ?? "[]"),
    states: () => b.list().map((entry) => entry.state),
  };
  const web = { clientId: "c", authorizePath: "/authorize", tokenPath: "/token", refreshPath: "/refresh", signOutPath: "/signout" };
  async function answer(input, init) {
    const { pathname } = new URL(String(input));
    if (pathname === "/.well-known/phantom") return Response.json({ schemaVersion: 1, authentication: { mode: "bearer", ployAuth: { path: "/_ploy/auth", signup: true }, web } });
    if (pathname === "/token") {
      b.redeemed.push(JSON.parse(init.body));
      return Response.json({ accessToken: "access-secret", expiresAt: b.now + 3_600_000, subject: "user-1" }, { status });
    }
    return new Response(null, { status: 204 });
  }
  return b;
}

/** Starts a flow in `tab`; what the hosted pages get to know of it. */
async function start(tab, page = "signIn") {
  const url = new URL(await tab.pageUrl(page));
  const authorize = page === "signIn" ? url : new URL(url.searchParams.get("redirectTo"), ORIGIN);
  return { authorize, state: authorize.searchParams.get("state"), challenge: authorize.searchParams.get("code_challenge") };
}
const back = (flow, code = "code-secret") => new URL(`${APP}?code=${code}&state=${flow.state}`);
const refused = (tab, flow, what) => assert.rejects(tab.complete(back(flow)), (e) => isSignInAgain(e) && errorText(e) === "Sign in once more to continue in this browser.", what);

/** `flow` finishes in `tab` with its own verifier, and no tab in `again` can use it a second time. */
async function finishes(b, tab, flow, again = []) {
  const before = b.redeemed.length;
  assert.equal(await tab.complete(back(flow)), true);
  assert.equal(tab.account().connected, true);
  assert.equal(await pkceChallenge(b.redeemed.at(-1).code_verifier), flow.challenge);
  assert.ok(!b.states().includes(flow.state), "the used one is removed");
  for (const other of [tab, b.tab(), ...again]) await refused(other, flow, "used once");
  assert.equal(b.redeemed.length, before + 1);
}

// The link in the email returns to the authorize request the hosted page was opened with.
for (const page of ["sign-up", "forgot-password"])
  test(`Sign in, then the hosted ${page} page: it finishes in the email's tab, exactly once`, async () => {
    const b = browser();
    const first = b.tab();
    const flow = await start(first);
    const hosted = new URL(`/_ploy/auth/${page}`, ORIGIN);
    hosted.searchParams.set("redirectTo", flow.authorize.pathname + flow.authorize.search);
    const returned = new URL(hosted.searchParams.get("redirectTo"), ORIGIN).searchParams;
    // The tab it was started in comes back too, later: its own copy doesn't count a second time.
    await finishes(b, b.tab(), { state: returned.get("state"), challenge: returned.get("code_challenge") }, [first]);
    assert.equal(b.shared.map.size, 0, "no empty list is left");
  });

test("every flow the app starts finishes in its own tab, and then in no other", async () => {
  for (const page of ["signIn", "signUp", "resetPassword"]) {
    const b = browser();
    const first = b.tab();
    await finishes(b, first, await start(first, page));
    assert.equal(b.shared.map.size + first.session.map.size, 0, page);
  }
});

test("a later sign-in doesn't displace a waiting sign-up", async () => {
  const b = browser();
  const first = b.tab();
  const signUp = await start(first, "signUp");
  const signIn = await start(first);
  const reset = await start(b.tab(), "resetPassword");
  assert.deepEqual(b.states(), [signUp.state, signIn.state, reset.state]);
  await finishes(b, first, signIn);
  await finishes(b, b.tab(), signUp);
  await finishes(b, b.tab(), reset);
  assert.equal(b.shared.map.size, 0);
});

test("after a day a started sign-in is refused and removed", async () => {
  const b = browser();
  const first = b.tab();
  const old = await start(first);
  b.now += DAY - 1;
  const late = await start(b.tab(), "signUp");
  assert.deepEqual(b.states(), [old.state, late.state], "still good");
  b.now += 1;
  await refused(b.tab(), old);
  assert.deepEqual(b.states(), [late.state], "a return removes it");
  await refused(first, old, "also in the tab it was started in");

  b.now += DAY;
  const next = await start(b.tab());
  assert.deepEqual(b.states(), [next.state], "and so does a start");
  b.now += DAY;
  await refused(b.tab(), { state: "unknown" });
  assert.equal(b.shared.map.size, 0, "any return");
  assert.equal(b.redeemed.length, 0);
});

test("a sign-up from before the list was there, one object, still works", async () => {
  const flow = async (verifier) => ({ state: `state-of-${verifier}`, challenge: await pkceChallenge(verifier) });
  const single = (b, expiresAt = b.now + 1000) => b.shared.setItem(LINK_KEY, JSON.stringify({ verifier: "old", state: "state-of-old", redirectUri: APP, expiresAt }));
  const b = browser();
  single(b);
  await finishes(b, b.tab(), await flow("old"));
  assert.equal(b.shared.map.size, 0);

  single(b);
  const next = await start(b.tab());
  assert.deepEqual(b.states(), ["state-of-old", next.state], "a start keeps it");
  await finishes(b, b.tab(), await flow("old"));
  await finishes(b, b.tab(), next);

  single(b, b.now);
  await refused(b.tab(), await flow("old"), "too old");
  assert.equal(b.shared.map.size, 0);

  // A plain sign-in from before: only its own tab knows it.
  const tab = b.tab();
  tab.session.setItem(PENDING_KEY, JSON.stringify({ verifier: "plain", state: "state-of-plain", redirectUri: APP }));
  await finishes(b, tab, await flow("plain"));
});

test("at most 10 are kept, the latest", async () => {
  const b = browser();
  const flows = [];
  for (let i = 0; i < 12; i++) flows.push(await start(b.tab(), i % 2 ? "signIn" : "signUp"));
  assert.deepEqual(b.states(), flows.slice(2).map((flow) => flow.state));
  for (const flow of flows.slice(0, 2)) await refused(b.tab(), flow);
  for (const flow of flows.slice(2)) await finishes(b, b.tab(), flow);
  assert.equal(b.shared.map.size, 0);
});

test("broken or foreign content in the storage doesn't break a sign-in", async () => {
  for (const content of ["", "{", "null", "5", '"text"', "[]", "[null,3]", '{"foo":1}', '[{"state":"s","expiresAt":9e15}]', '[[]]']) {
    const b = browser();
    b.shared.map.set(LINK_KEY, content);
    const flow = await start(b.tab());
    assert.deepEqual(b.states(), [flow.state], content);
    await finishes(b, b.tab(), flow);

    // Broken only after the start: the tab it was started in still knows its own.
    const first = b.tab();
    const own = await start(first);
    b.shared.map.set(LINK_KEY, content);
    if (content === "[]") continue;
    await refused(b.tab(), { state: "s" }, content);
    b.shared.map.set(LINK_KEY, content);
    assert.equal(await first.complete(back(own)), true, content);
    assert.equal(b.shared.map.size, 0, content);
  }

  // Good entries next to foreign ones are kept.
  const b = browser();
  const good = await start(b.tab(), "signUp");
  b.shared.map.set(LINK_KEY, JSON.stringify([null, ...b.list(), { foo: 1 }]));
  await finishes(b, b.tab(), good);
});

test("a storage that throws leaves the sign-in to its own tab", async () => {
  const fail = () => {
    throw new DOMException("verifier-secret", "QuotaExceededError");
  };
  for (const broken of [["setItem"], ["getItem"], ["removeItem"], ["getItem", "setItem", "removeItem"]]) {
    for (const when of ["always", "after the start"]) {
      const b = browser();
      const breakIt = () => Object.assign(b.shared, Object.fromEntries(broken.map((name) => [name, fail])));
      if (when === "always") breakIt();
      const first = b.tab();
      const flow = await start(first);
      breakIt();
      assert.equal(await first.complete(back(flow)), true, `${broken} ${when}`);
      await refused(first, flow);
      assert.equal(b.redeemed.length, 1);
      await first.signOut();
      assert.equal(first.account().connected, false);
    }
  }
});

/** The browser's lock between tabs: one after the other, and only while `step` runs. */
function lockManager() {
  let last = Promise.resolve();
  const locks = {
    held: false,
    request: (_name, step) => {
      const run = last.then(async () => {
        await new Promise((r) => setTimeout(r, 1));
        locks.held = true;
        try {
          return step({});
        } finally {
          locks.held = false;
        }
      });
      last = run.catch(() => {});
      return run;
    },
  };
  return locks;
}

test("tabs at the same time: a verifier is used once, and no start is lost", async () => {
  for (const locks of [undefined, lockManager()]) {
    const shared = storage();
    const outside = [];
    for (const name of ["getItem", "setItem", "removeItem"]) {
      const call = shared[name];
      shared[name] = (...args) => {
        if (locks && !locks.held) outside.push(name);
        return call(...args);
      };
    }
    const b = browser({ shared, locks });
    const tabs = [b.tab(), b.tab(), b.tab(), b.tab()];
    const flows = await Promise.all(tabs.map((tab, i) => start(tab, i % 2 ? "signUp" : "signIn")));
    assert.deepEqual(b.states().sort(), flows.map((flow) => flow.state).sort());

    // Two links and the tab it was started in, each with a code of its own; another flow starts meanwhile.
    const results = Promise.allSettled([b.tab(), tabs[0], b.tab()].map((tab, i) => tab.complete(back(flows[0], `code-${i}`))));
    const meanwhile = await start(b.tab());
    const answers = await results;
    assert.equal(answers.filter((r) => r.status === "fulfilled").length, 1);
    assert.ok(answers.every((r) => r.status === "fulfilled" || isSignInAgain(r.reason)));
    assert.equal(b.redeemed.length, 1, "one request with this verifier");
    assert.deepEqual(b.states().sort(), [...flows.slice(1), meanwhile].map((flow) => flow.state).sort());
    await tabs[1].signOut();
    assert.deepEqual(outside, [], "the list is only read and written under the lock");
  }

  // A browser that refuses the lock still signs in.
  const b = browser({ locks: { request: async () => { throw new DOMException("no", "InvalidStateError"); } } });
  await finishes(b, b.tab(), await start(b.tab()));
});

test("a foreign link is refused and changes nothing", async () => {
  const b = browser();
  const first = b.tab();
  const flow = await start(first);
  const kept = b.list();
  for (const query of ["code=c&state=foreign", "code=c", "code=c&state="]) await assert.rejects(b.tab().complete(new URL(`${APP}?${query}`)), isSignInAgain, query);
  await assert.rejects(b.tab().complete(new URL(`${APP}?error=access_denied&state=foreign`)), { code: "sign_in_cancelled" });
  assert.deepEqual(b.list(), kept);
  assert.equal(b.redeemed.length, 0);
  await finishes(b, b.tab(), flow, [first]);
});

test("the shared storage gets what it got before, and no token", async () => {
  const b = browser();
  const written = [];
  const { setItem } = b.shared;
  b.shared.setItem = (k, v) => {
    written.push([k, v]);
    setItem(k, v);
  };
  const flows = [];
  for (const page of ["signIn", "signUp", "resetPassword"]) flows.push(await start(b.tab(), page));
  for (const entry of b.list()) {
    assert.deepEqual(Object.keys(entry).sort(), ["expiresAt", "redirectUri", "state", "verifier"]);
    assert.equal(entry.expiresAt, b.now + DAY);
  }
  for (const flow of flows) await finishes(b, b.tab(), flow);
  assert.deepEqual([...new Set(written.map(([k]) => k))], [LINK_KEY]);
  assert.doesNotMatch(JSON.stringify(written), /access-secret|code-secret|user-1/);
});

test("signing out leaves no verifier behind", async () => {
  const b = browser();
  const tab = b.tab();
  await start(b.tab());
  await start(tab, "signUp");
  const flow = await start(b.tab());
  await tab.complete(back(flow));
  assert.equal(b.list().length, 2, "abandoned ones");
  await start(tab);
  await tab.signOut();
  assert.equal(b.shared.map.size + tab.session.map.size, 0);
  // It isn't in the way of the next one.
  await finishes(b, b.tab(), await start(tab));

  const keyOnly = b.tab();
  await start(keyOnly);
  keyOnly.connectKey("key", "user-1");
  await keyOnly.signOut();
  assert.equal(b.shared.map.size + keyOnly.session.map.size, 0);
});

test("no verifier, state or code in an error or a log", async (t) => {
  const said = [];
  for (const name of ["log", "info", "warn", "error", "debug"]) t.mock.method(console, name, (...args) => said.push(args.map(String).join(" ")));
  const secrets = ["code-secret", "access-secret"];
  const keep = (e) => said.push([e.message, e.stack, e.code, String(e.cause ?? ""), JSON.stringify(e), errorText(e)].join(" "));
  const b = browser({ status: 400 });
  const flow = await start(b.tab());
  secrets.push(...b.list().flatMap((entry) => [entry.verifier, entry.state]));
  await b.tab().complete(back(flow)).then(() => assert.fail("it worked"), keep);
  await b.tab().complete(back(flow)).then(() => assert.fail("it worked"), keep);
  b.shared.map.set(LINK_KEY, `[{"verifier":"${secrets.at(-2)}",`);
  await b.tab().complete(back(flow)).then(() => assert.fail("it worked"), keep);
  assert.equal(said.length, 3, "nothing is logged");
  for (const secret of secrets) assert.ok(!said.join("\n").includes(secret));
});
