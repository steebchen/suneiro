import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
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
const HOUR = 3_600_000;
const MINUTE = 60_000;
const { setTimeout: onTime } = globalThis;
const sleep = (ms) => new Promise((resolve) => onTime(resolve, ms));
/** Work of a hidden tab, whose timers a browser runs once a minute. */
const hidden = new AsyncLocalStorage();
globalThis.setTimeout = (step, ms, ...args) => onTime(step, hidden.getStore() ? Math.max(ms, MINUTE) : ms, ...args);
mock.method(AbortSignal, "timeout", (ms) => {
  const end = new AbortController();
  setTimeout(() => end.abort(new DOMException("It took too long", "TimeoutError")), ms);
  return end.signal;
});

/** One exclusive lock per name, in order, as `navigator.locks` gives them. */
function fakeLocks() {
  const queues = new Map();
  return {
    request(name, options, step) {
      if (!step) [options, step] = [{}, options];
      const queue = queues.get(name) ?? [];
      queues.set(name, queue);
      if (options.ifAvailable && queue.length) return Promise.resolve().then(() => step(null));
      return new Promise((resolve, reject) => {
        const { signal } = options;
        if (signal?.aborted) return reject(signal.reason);
        const entry = {
          async begin() {
            entry.begun = true;
            await Promise.resolve().then(() => step({ name })).then(resolve, reject);
            queue.shift();
            queue[0]?.begin();
          },
        };
        signal?.addEventListener("abort", () => {
          if (entry.begun) return;
          queue.splice(queue.indexOf(entry), 1);
          reject(signal.reason);
        });
        queue.push(entry);
        if (queue[0] === entry) entry.begin();
      });
    },
  };
}

/** Ploy Auth: a used refresh token gets the same answer again for this long. After that it ends the whole session. */
const GRACE = 10_000;

/** `ttl`: how long a new access token lasts. */
async function browser({ ttl = HOUR } = {}) {
  const phantom = fakePhantom();
  const b = { now: Date.now(), phantom, tabs: [], minted: 0, refreshes: 0, cookie: null, answer: () => undefined, delay: 100 };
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
  /** Ploy Auth: a session knows its newest access token only. The cookie holds a session's refresh token. */
  const sessions = [];
  const mint = (cookie) => {
    const { session, refresh } = cookie;
    const used = session.used.get(refresh);
    if (used && b.now - used.at > GRACE) session.live = session.subject = null;
    if (!session.subject) return null;
    if (used) return used.next;
    const next = { accessToken: (session.live = `access-${++b.minted}`), expiresAt: b.now + ttl, subject: session.subject };
    session.used.set(refresh, { at: b.now, next });
    return next;
  };
  /** What the browser does with the answer. */
  const answered = (cookie, next) => {
    b.cookie = next && { session: cookie.session, refresh: next.accessToken };
    return next ? Response.json(next) : refused();
  };
  b.signIn = (subject) => {
    const session = { subject, live: null, used: new Map() };
    sessions.push(session);
    b.cookie = { session, refresh: "first" };
  };
  b.valid = (token) => !!token && sessions.some((session) => session.live === token);
  /** The tokens of every session stop working, their refresh tokens don't. */
  b.expire = () => sessions.forEach((session) => (session.live = null));
  b.revoke = () => sessions.forEach((session) => (session.live = session.subject = null));
  const refused = () => Response.json({ error: { code: "unauthorized", message: "Unauthorized" } }, { status: 401 });

  const network = (tab) => async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname === "/v1/web-auth/refresh") {
      b.refreshes++;
      const { cookie, delay } = b;
      const other = b.answer();
      const next = other || !cookie ? null : mint(cookie);
      await sleep(delay);
      return other ?? answered(cookie, next);
    }
    if (pathname === "/v1/web-auth/token") {
      b.signIn(tab.signsInAs);
      return answered(b.cookie, mint(b.cookie));
    }
    if (pathname === "/v1/web-auth/signout") {
      await b.signOut;
      const session = b.cookie?.session;
      if (session) session.live = session.subject = null;
      b.cookie = null;
      return new Response(null, { status: 204 });
    }
    if (pathname === "/.well-known/phantom") return phantom.fetch(input, init);
    const token = init?.headers?.Authorization?.slice("Bearer ".length);
    tab.sent.push(token);
    if (init?.headers?.Accept === "text/event-stream") tab.streams++;
    if (tab.slow) await sleep(tab.slow);
    if (!b.valid(token)) return refused();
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
            if (!b.valid(token)) {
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
  b.tab = (session = new Map()) => {
    const tab = { sent: [], seen: [], broken: 0, streams: 0, slow: 0, signsInAs: "user_1", channel: channel(), session, left: 0 };
    const fetch = network(tab);
    const storage = { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => void session.set(k, v), removeItem: (k) => void session.delete(k) };
    tab.auth = new WebAuth({ endpoint: phantom.endpoint, redirectUri: "https://app.test/", fetch, storage, locks, tabs: tab.channel, onAccountChange: () => tab.left++, now: () => b.now });
    tab.t = new PhantomWebTransport({ endpoint: phantom.endpoint, auth: tab.auth, fetch, resolveRevision: fakeResolver });
    tab.lost = () => tab.seen.filter((e) => e.type === "cloudConnection" && !e.connected).map((e) => e.error);
    tab.subject = () => tab.auth.account().subject;
    tab.read = () => tab.t.invoke("cloud_refresh");
    tab.signIn = async (subject) => {
      tab.signsInAs = subject;
      const url = new URL(await tab.auth.pageUrl("signIn"));
      await tab.auth.complete(new URL(`https://app.test/?code=c&state=${url.searchParams.get("state")}`));
    };
    /** The page loads again: the same tab, with nothing in memory. */
    tab.reload = () => {
      tab.close();
      return b.tab(session);
    };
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
    assert.deepEqual(b.tabs.map((tab) => tab.left), b.tabs.map(() => 0));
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
  b.expire();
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

for (const reloaded of [false, true])
  test(`a sign-out that Suneiro Cloud did not confirm ends no other tab; Try again${reloaded ? " after a reload" : ""} ends them all`, async () => {
    const b = await browser();
    let [first, second] = [b.tab(), b.tab()];
    await b.during(first.auth.resume());
    await b.during(second.auth.resume());
    const { refreshes } = b;
    b.signOut = Promise.reject(new TypeError("Failed to fetch"));
    b.signOut.catch(() => {});
    await b.during(first.auth.signOut());
    await b.pass(1000);
    assert.deepEqual([first, second].map((tab) => tab.auth.account().connected), [false, true]);
    assert.ok(b.valid(await second.auth.token()));
    assert.equal(b.refreshes, refreshes, "nobody is told that the session ended");

    if (reloaded) first = first.reload();
    b.signOut = undefined;
    await b.during(first.auth.signOut());
    await b.pass(1000);
    assert.equal(second.auth.account().connected, false, "within a second");
    b.stop();
  });

test("a revoked session stays refused in every tab, whatever tokens they still hold", async () => {
  const b = await browser();
  const tabs = [await b.open(), await b.open(), await b.open()];
  b.revoke();
  await b.pass(5000);
  assert.deepEqual(tabs.map((tab) => tab.auth.account().connected), [false, false, false]);
  assert.equal(b.minted, 1);
  b.stop();
});

test("another account signs in: every open tab leaves the one before at once, and gets no token any more", async () => {
  const b = await browser();
  const ada = [b.tab(), b.tab()];
  for (const tab of ada) await b.during(tab.auth.resume());
  const withKey = b.tab();
  withKey.auth.connectKey("a-tenant-key", "key:tenant:1");
  const other = b.tab();
  await other.signIn("user_2");
  await b.pass(500);
  for (const tab of ada) {
    assert.equal(tab.left, 1);
    assert.equal(tab.auth.account().connected, false);
    await assert.rejects(b.during(tab.auth.token()), { code: "account_changed" });
  }
  assert.deepEqual([withKey.left, withKey.subject(), other.left, other.subject()], [0, "key:tenant:1", 0, "user_2"]);
  const again = ada[0].reload();
  await b.during(again.auth.resume());
  assert.equal(again.subject(), "user_2");
  assert.equal(b.refreshes, 1, "with the other tab's token");
  b.stop();
});

test("another account whose sign-in a tab did not hear of: its token from another tab is not taken either", async () => {
  const b = await browser();
  const ada = b.tab();
  await b.during(ada.auth.resume());
  const { onmessage } = ada.channel;
  ada.channel.onmessage = null;
  const other = b.tab();
  await other.signIn("user_2");
  await b.pass(500);
  ada.channel.onmessage = onmessage;
  await assert.rejects(b.during(ada.auth.unauthorized()), { code: "account_changed" });
  await assert.rejects(b.during(ada.auth.token()), { code: "account_changed" });
  assert.equal(ada.left, 1);
  b.stop();
});

test("a tab that learns of another account by its own refresh tells the others, so its reload does not reopen the one before", async () => {
  const b = await browser();
  const [first, second] = [b.tab(), b.tab()];
  await b.during(first.auth.resume());
  await b.during(second.auth.resume());
  // Signed in where no channel reaches the tabs.
  b.signIn("user_2");
  await assert.rejects(b.during(first.auth.unauthorized()), { code: "account_changed" });
  const again = first.reload();
  await b.during(again.auth.resume());
  assert.equal(again.subject(), "user_2");
  assert.equal(second.left, 1);
  b.stop();
});

test("another account signs in while tabs wait for a token: each leaves once, and none asks as the other one", async () => {
  const b = await browser();
  const [first, second] = [b.tab(), b.tab()];
  await b.during(first.auth.resume());
  await b.during(second.auth.resume());
  b.expire();
  b.delay = 3000;
  const waiting = [first, second].map((tab) => tab.auth.unauthorized().then(() => "a token", (e) => e.code));
  await b.pass(1000);
  assert.equal(b.refreshes, 2, "one asks, the other one waits for it");
  const other = b.tab();
  await other.signIn("user_2");
  assert.deepEqual(await b.during(Promise.all(waiting)), ["account_changed", "account_changed"]);
  await b.pass(5000);
  assert.deepEqual([first.left, second.left], [1, 1]);
  assert.deepEqual([other.left, other.subject()], [0, "user_2"], "the late answer to the first tab moves nobody back");
  assert.equal(b.refreshes, 2);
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
  assert.equal(await b.during(second.auth.unauthorized()), true);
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
});

test("a refresh that hangs: the next tab goes on while Ploy Auth still takes the used token, and nobody is signed out", async () => {
  const b = await browser();
  const [first, second] = [b.tab(), b.tab()];
  await b.during(first.auth.resume());
  await b.during(second.auth.resume());
  b.expire();
  // Ploy Auth has renewed the session, but the answer with the new cookie takes its time.
  b.delay = MINUTE;
  const slow = first.auth.unauthorized();
  await b.pass(1000);
  b.delay = 100;
  assert.equal(await b.during(second.auth.unauthorized()), true);
  assert.equal(b.minted, 2, "the same token as the one on its way");
  await b.during(slow);
  await b.pass(1000);
  for (const tab of [first, second]) assert.ok(b.valid(await tab.auth.token()));
  b.stop();
});

test("a hidden tab, whose timers run once a minute, holds no other tab up", async () => {
  const b = await browser();
  const [sleepy, awake] = [b.tab(), b.tab()];
  const waiting = hidden.run(true, () => sleepy.auth.resume());
  await b.pass(1000);
  const from = b.now;
  assert.equal(await b.during(awake.auth.resume()), true);
  assert.ok(b.now - from <= 1000, `${b.now - from} ms`);
  assert.equal(await b.during(waiting), true);
  assert.ok(b.now - from <= 1000, "and it takes the token of the other one");
  assert.equal(b.minted, 1);
  b.stop();
});

test("while Suneiro Cloud can't say, the tabs stay signed in and one answer serves all", async () => {
  const b = await browser();
  const tabs = [b.tab(), b.tab()];
  for (const tab of tabs) await b.during(tab.auth.resume());
  b.expire();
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
