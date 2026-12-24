import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { PhantomWebTransport } from "../lib/web/phantomTransport.ts";
import { WebAuth } from "../lib/web/webAuth.ts";
import { FAKE_KEY, FAKE_REPO, REVISION, fakePhantom, fakeResolver } from "./fakePhantom.ts";

// Web: several tabs of one browser with the same account, on a fake clock. They share the refresh
// cookie and so one Ploy Auth session, in which a new access token ends the one before it.

mock.timers.enable({ apis: ["setTimeout"] });
mock.method(Math, "random", () => 0);
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const HOUR = 3_600_000;
const MINUTE = 60_000;

/** One exclusive lock per name, in order, as `navigator.locks` gives them. */
function fakeLocks() {
  const held = new Map();
  return {
    held,
    request(name, options, step) {
      const before = held.get(name) ?? Promise.resolve();
      const run = before.then(() => (step ?? options)());
      held.set(name, run.catch(() => {}));
      return run;
    },
  };
}

/** `ttl`: how long a new access token lasts. */
async function browser({ ttl = HOUR } = {}) {
  const phantom = fakePhantom();
  const b = { now: Date.now(), phantom, tabs: [], minted: 0, refreshes: 0, live: null, cookie: null, answer: () => undefined };
  const channels = new Set();
  const channel = () => {
    const own = {
      onmessage: null,
      postMessage(data) {
        const copy = structuredClone(data);
        for (const other of channels) if (other !== own) setImmediate(() => channels.has(other) && other.onmessage?.({ data: copy }));
      },
    };
    channels.add(own);
    return own;
  };
  const locks = fakeLocks();
  b.locks = locks;
  /** Ploy Auth: the session knows its newest access token only. */
  const mint = () => ({ accessToken: (b.live = `access-${++b.minted}`), expiresAt: b.now + ttl, subject: b.cookie });
  b.signIn = (subject) => {
    b.cookie = subject;
    b.live = null;
  };
  const refused = () => Response.json({ error: { code: "unauthorized", message: "Unauthorized" } }, { status: 401 });

  const network = (tab) => async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname === "/v1/web-auth/refresh") {
      b.refreshes++;
      await sleep(100);
      return b.answer() ?? (b.cookie ? Response.json(mint()) : refused());
    }
    if (pathname === "/v1/web-auth/token") {
      b.signIn(tab.signsInAs);
      return Response.json(mint());
    }
    if (pathname === "/v1/web-auth/signout") {
      await b.signOut;
      b.cookie = b.live = null;
      return new Response(null, { status: 204 });
    }
    if (pathname === "/.well-known/phantom") return phantom.fetch(input, init);
    const token = init?.headers?.Authorization?.slice("Bearer ".length);
    tab.sent.push(token);
    if (init?.headers?.Accept === "text/event-stream") tab.streams++;
    if (tab.slow) await sleep(tab.slow);
    if (!token || token !== b.live) return refused();
    const response = await phantom.fetch(input, { ...init, headers: { ...init.headers, Authorization: `Bearer ${FAKE_KEY}` } });
    if (init.headers.Accept !== "text/event-stream") return response;
    if (b.noStreams) return refused();
    // Phantom asks Ploy Auth again every 500 ms and closes the stream after 25 seconds.
    const first = new Uint8Array(await response.arrayBuffer());
    const end = b.now + 25_000;
    return new Response(
      new ReadableStream({
        async start(controller) {
          controller.enqueue(first);
          while (!init.signal?.aborted) {
            if (token !== b.live) {
              tab.broken++;
              return controller.error(new Error("Event stream ended; reauthenticate and resume cursor"));
            }
            if (b.now >= end) return controller.close();
            await sleep(500);
          }
        },
      }),
      { headers: { "Content-Type": "text/event-stream" } },
    );
  };

  await phantom.fetch(`${phantom.endpoint}/v1/tasks`, {
    method: "POST",
    headers: { Authorization: `Bearer ${FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() },
    body: JSON.stringify({ source: { repositoryId: FAKE_REPO.id, revision: REVISION }, agent: { family: "claude" }, prompt: "Fix the login" }),
  });
  b.signIn("user_1");
  b.requests = phantom.requests;

  b.pass = async (ms) => {
    for (const end = b.now + ms; b.now < end; ) {
      b.now += 100;
      mock.timers.tick(100);
      await settle();
    }
  };
  /** Waits for `work` while the clock runs. */
  b.during = async (work) => {
    let done = false;
    const result = Promise.resolve(work).finally(() => (done = true));
    result.catch(() => {});
    for (let i = 0; i < 600 && !done; i++) await b.pass(100);
    assert.ok(done, "it ends");
    return result;
  };
  /** A tab of the app that nothing was asked of yet. */
  b.tab = () => {
    const tab = { sent: [], seen: [], broken: 0, streams: 0, slow: 0, signsInAs: "user_1", channel: channel() };
    const fetch = network(tab);
    const session = new Map();
    const storage = { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => void session.set(k, v), removeItem: (k) => void session.delete(k) };
    tab.auth = new WebAuth({ endpoint: phantom.endpoint, redirectUri: "https://app.test/", fetch, storage, locks, tabs: tab.channel, now: () => b.now });
    tab.t = new PhantomWebTransport({ endpoint: phantom.endpoint, auth: tab.auth, fetch, resolveRevision: fakeResolver });
    tab.lost = () => tab.seen.filter((e) => e.type === "cloudConnection" && !e.connected).map((e) => e.error);
    tab.subject = () => tab.auth.account().subject;
    tab.read = () => tab.t.invoke("cloud_refresh");
    tab.close = () => {
      channels.delete(tab.channel);
      tab.t.close();
    };
    b.tabs.push(tab);
    return tab;
  };
  /** A tab that starts, opens the chat and follows it. */
  b.open = async () => {
    const tab = b.tab();
    await tab.t.subscribe((events) => tab.seen.push(...events));
    assert.equal(await b.during(tab.auth.resume()), true);
    const [ws] = await b.during(tab.t.invoke("list_workspaces"));
    const [{ id }] = await tab.t.invoke("list_sessions", { workspaceId: ws.id });
    await b.during(tab.t.invoke("connect_session", { sessionId: id }));
    return tab;
  };
  b.lost = () => b.tabs.map((tab) => tab.lost());
  b.broken = () => b.tabs.map((tab) => tab.broken);
  b.stop = () => b.tabs.forEach((tab) => tab.close());
  return b;
}

test("one to five tabs for ten minutes: one token, and no stream breaks", async (t) => {
  for (const count of [1, 2, 5]) {
    const b = await browser();
    for (let i = 0; i < count; i++) {
      await b.open();
      await b.pass(1000);
    }
    await b.pass(10 * MINUTE);
    t.diagnostic(`${count} tabs: ${b.minted} new tokens, ${b.broken().reduce((a, n) => a + n)} broken streams`);
    assert.equal(b.minted, 1, `${count} tabs`);
    assert.deepEqual(b.broken(), b.tabs.map(() => 0));
    assert.deepEqual(b.lost(), b.tabs.map(() => []));
    b.stop();
  }
});

test("a token that runs out is renewed once for all tabs, and no chat says that its connection broke", async () => {
  const counts = [];
  for (const count of [1, 2, 5]) {
    const b = await browser({ ttl: 5 * MINUTE });
    for (let i = 0; i < count; i++) await b.open();
    await b.pass(10 * MINUTE);
    counts.push(b.minted);
    assert.deepEqual(b.lost(), b.tabs.map(() => []));
    b.phantom.ask([...b.phantom.tasks.keys()][0], "question", "q1");
    await b.pass(26_000);
    for (const tab of b.tabs) {
      const seqs = tab.seen.filter((e) => e.type === "cloudEvent").map((e) => e.seq);
      assert.deepEqual(seqs, Array.from({ length: seqs.at(-1) }, (_, i) => i + 1), "none lost, none twice");
      assert.equal(seqs.at(-1), [...b.phantom.tasks.values()][0].lastSeq);
    }
    b.stop();
  }
  assert.deepEqual(counts, [3, 3, 3], "as many as one tab needs");
});

test("tabs that start at the same moment share one token", async () => {
  const b = await browser();
  const tabs = Array.from({ length: 5 }, () => b.tab());
  assert.deepEqual(await b.during(Promise.all(tabs.map((tab) => tab.auth.resume()))), [true, true, true, true, true]);
  assert.equal(b.minted, 1);
  b.stop();
});

test("an answer to the token before does not cost the new one", async () => {
  const b = await browser();
  const first = b.tab();
  const second = b.tab();
  await b.during(first.auth.resume());
  await b.during(second.auth.resume());
  // Three reads leave with the old token; while they are on their way the other tab gets a new one.
  first.slow = 1000;
  const reads = [first.read(), first.read(), first.t.invoke("cloud_capabilities").catch(() => {})];
  await settle();
  b.live = null;
  await b.during(second.read());
  await b.during(Promise.all(reads));
  assert.equal(b.minted, 2);
  assert.equal(await first.auth.token(), "access-2");
  b.stop();
});

test("streams that stay refused are asked for after growing pauses in every tab, as in one", async () => {
  const b = await browser();
  const tabs = [await b.open(), await b.open(), await b.open()];
  // An answer takes long enough for another tab to get a new token meanwhile.
  for (const tab of tabs) Object.assign(tab, { streams: 0, slow: 1000 });
  b.noStreams = true;
  await b.pass(120_000);
  for (const tab of tabs) assert.ok(tab.streams <= 20, `${tab.streams} attempts in two minutes`);
  assert.ok(b.minted <= 30, `${b.minted} new tokens`);
  b.stop();
});

test("signing out in one tab ends every tab, and a tab that starts then asks Suneiro Cloud", async () => {
  const b = await browser();
  const [first, second, third] = [await b.open(), await b.open(), await b.open()];
  await b.during(first.auth.signOut());
  await b.pass(1000);
  assert.deepEqual([first, second, third].map((tab) => tab.auth.account().connected), [false, false, false], "within a second");
  const late = b.tab();
  assert.equal(await b.during(late.auth.resume()), false);
  assert.equal(late.auth.account().error, null, "it was never signed in");
  assert.deepEqual([first, second, third, late].map((tab) => tab.auth.account().connected), [false, false, false, false]);
  assert.equal(b.minted, 1, "nobody got a new token");
  const asked = b.refreshes;
  await b.pass(10 * MINUTE);
  assert.equal(b.refreshes, asked, "and nobody asks again");
  b.stop();
});

test("while a sign-out is on its way, a tab that starts gets no other tab's token", async () => {
  const b = await browser();
  const [first, second] = [b.tab(), b.tab()];
  await b.during(first.auth.resume());
  await b.during(second.auth.resume());
  let arrive;
  b.signOut = new Promise((resolve) => (arrive = resolve));
  const leaving = first.auth.signOut();
  await settle();
  const late = b.tab();
  b.answer = () => new Response(null, { status: 401 });
  assert.equal(await b.during(late.auth.resume()), false);
  arrive();
  await b.during(leaving);
  await b.pass(1000);
  assert.equal(second.auth.account().connected, false);
  b.stop();
});

test("a sign-out that did not reach Suneiro Cloud ends no other tab", async () => {
  const b = await browser();
  const [first, second] = [b.tab(), b.tab()];
  await b.during(first.auth.resume());
  await b.during(second.auth.resume());
  b.signOut = Promise.reject(new TypeError("Failed to fetch"));
  b.signOut.catch(() => {});
  await b.during(first.auth.signOut());
  await b.pass(1000);
  assert.deepEqual([first, second].map((tab) => tab.auth.account().connected), [false, true]);
  assert.equal(await second.auth.token(), b.live);
  b.stop();
});

test("a revoked session stays refused in every tab, whatever tokens they still hold", async () => {
  const b = await browser();
  const tabs = [await b.open(), await b.open(), await b.open()];
  b.cookie = b.live = null;
  await b.pass(5000);
  assert.deepEqual(tabs.map((tab) => tab.auth.account().connected), [false, false, false]);
  assert.equal(b.minted, 1);
  b.stop();
});

test("another account: its token is never mixed with the one before", async () => {
  const b = await browser();
  const ada = b.tab();
  await b.during(ada.auth.resume());
  const other = b.tab();
  other.signsInAs = "user_2";
  const url = new URL(await other.auth.pageUrl("signIn"));
  await other.auth.complete(new URL(`https://app.test/?code=c&state=${url.searchParams.get("state")}`));
  await b.pass(500);
  assert.equal(ada.subject(), "user_1", "an open tab does not change its account by itself");
  other.close();
  const late = b.tab();
  await b.during(late.auth.resume());
  assert.equal(late.subject(), "user_2", "a new tab gets the account that is signed in now, not the old tab's");
  b.stop();
});

test("a tab that signed out takes no token from another one", async () => {
  const b = await browser();
  const [first, second] = [b.tab(), b.tab()];
  await b.during(first.auth.resume());
  await b.during(second.auth.resume());
  // It signs out while it waits for the others.
  const waiting = first.auth.unauthorized();
  await settle();
  void first.auth.signOut();
  assert.equal(await b.during(waiting), false);
  b.signIn("user_1");
  await b.during(second.auth.unauthorized());
  await b.pass(500);
  assert.equal(second.auth.account().connected, true);
  assert.equal(first.auth.account().connected, false);
  b.stop();
});

test("a tab that hangs with the refresh, or never answers, does not stop the others", async () => {
  const b = await browser();
  const frozen = b.tab();
  await b.during(frozen.auth.resume());
  frozen.channel.onmessage = null;
  const next = b.tab();
  assert.equal(await b.during(next.auth.resume()), true);
  assert.equal(b.minted, 2, "without an answer it gets a token of its own");
  b.stop();

  const c = await browser();
  const tab = c.tab();
  // The lock is never given: the request ends as `signal` says.
  c.locks.request = (_name, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  mock.method(AbortSignal, "timeout", (ms) => {
    const end = new AbortController();
    setTimeout(() => end.abort(new Error("timeout")), ms);
    return end.signal;
  }, { times: 1 });
  assert.equal(await c.during(tab.auth.resume()), true);
  c.stop();
});

test("while Suneiro Cloud can't say, the tabs stay signed in and one answer serves all", async () => {
  const b = await browser();
  const tabs = [b.tab(), b.tab()];
  for (const tab of tabs) await b.during(tab.auth.resume());
  b.live = null;
  b.answer = () => new Response(null, { status: 503 });
  await assert.rejects(b.during(tabs[0].auth.unauthorized()), { code: "cloud_unavailable" });
  assert.equal(tabs[0].auth.account().connected, true);
  b.answer = () => undefined;
  // The other tab still holds the token that is refused by now.
  assert.equal(await b.during(tabs[1].auth.unauthorized()), true);
  await b.pass(200);
  assert.equal(await tabs[0].auth.token(), await tabs[1].auth.token());
  assert.equal(b.minted, 2);
  b.stop();
});
