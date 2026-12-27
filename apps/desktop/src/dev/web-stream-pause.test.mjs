import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { PhantomWebTransport } from "../lib/web/phantomTransport.ts";
import { WebAuth } from "../lib/web/webAuth.ts";
import { FAKE_KEY, FAKE_REPO, REVISION, fakePhantom, fakeResolver } from "./fakePhantom.ts";

// Web: how often an open chat's event stream is asked for again, on a fake clock.

mock.timers.enable({ apis: ["setTimeout"] });
globalThis.window ??= new EventTarget();
let jitter = 0;
mock.method(Math, "random", () => jitter);

const REFRESH = "/v1/web-auth/refresh";
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};
const refused = (status = 401) => Response.json({ error: { code: status === 401 ? "unauthorized" : "busy", message: "Not now" } }, { status });

/** One signed-in browser and a chat with a finished turn. Opening a stream, and every refused read, takes 100 ms. */
async function browser() {
  jitter = 0;
  const phantom = fakePhantom({ session: { subject: "user_1" } });
  const env = { phantom, now: 0, streams: [], renewals: [], reads: [], seen: [], stream: () => undefined, read: () => undefined, renew: () => undefined };
  const fetch = async (input, init) => {
    const url = new URL(String(input));
    const slow = () => new Promise((resolve) => setTimeout(resolve, 100));
    if (url.pathname === REFRESH) {
      env.renewals.push(env.now);
      return env.renew() ?? phantom.fetch(input, init);
    }
    if (init?.headers?.Accept === "text/event-stream") {
      env.streams.push({ at: env.now, after: Number(url.searchParams.get("after")) });
      await slow();
      return env.stream() ?? phantom.fetch(input, init);
    }
    if (url.pathname.startsWith("/v1/tasks/") && (init?.method ?? "GET") === "GET") {
      env.reads.push(env.now);
      const answer = env.read();
      if (answer) await slow();
      return answer ?? phantom.fetch(input, init);
    }
    return phantom.fetch(input, init);
  };
  const created = await phantom.fetch(`${phantom.endpoint}/v1/tasks`, {
    method: "POST",
    headers: { Authorization: `Bearer ${FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() },
    body: JSON.stringify({ source: { repositoryId: FAKE_REPO.id, revision: REVISION }, agent: { family: "claude" }, prompt: "Fix the login" }),
  });
  assert.ok(created.ok);
  env.auth = new WebAuth({ endpoint: phantom.endpoint, redirectUri: "https://app.test/", fetch });
  assert.equal(await env.auth.resume(), true);
  env.renewals = [];
  env.t = new PhantomWebTransport({ endpoint: phantom.endpoint, auth: env.auth, fetch, resolveRevision: fakeResolver });
  await env.t.subscribe((events) => env.seen.push(...events));
  const [ws] = await env.t.invoke("list_workspaces");
  env.workspaceId = env.taskId = ws.id;
  env.sessionId = (await env.t.invoke("list_sessions", { workspaceId: ws.id }))[0].id;
  env.open = () => env.t.invoke("connect_session", { sessionId: env.sessionId });
  env.pass = async (ms) => {
    for (const end = env.now + ms; env.now < end; ) {
      env.now += 100;
      mock.timers.tick(100);
      await settle();
    }
  };
  env.gaps = () => env.streams.slice(1).map(({ at }, i) => at - env.streams[i].at);
  env.seqs = () => env.seen.filter((e) => e.type === "cloudEvent").map((e) => e.seq);
  env.lost = () => env.seen.filter((e) => e.type === "cloudConnection" && !e.connected).map((e) => e.error);
  env.asked = () => env.streams.length + env.reads.length + env.renewals.length;
  return env;
}

test("a stream that stays refused with a new token is asked for after 1, 2, 4… seconds, at most every 4 minutes", async (t) => {
  const b = await browser();
  b.stream = () => refused();
  await b.open();
  await b.pass(30_000);
  t.diagnostic(`30 seconds: ${b.streams.length} stream attempts, ${b.renewals.length} new tokens`);
  assert.deepEqual([b.streams.length, b.renewals.length], [10, 5], "stream attempts and new tokens in 30 seconds");
  assert.deepEqual(b.gaps(), [100, 1100, 100, 2100, 100, 4100, 100, 8100, 100], "once more at once with the new token, then a pause");
  await b.pass(1_800_000);
  assert.equal(Math.max(...b.gaps()), 240_100);
  assert.equal(b.auth.account().connected, true, "nobody is signed out by it");
  assert.deepEqual([...new Set(b.lost())], ["Event stream failed (HTTP 401)"]);
  b.t.close();
});

test("the pauses of different apps spread by up to a quarter, always longer", async () => {
  const b = await browser();
  jitter = 0.8;
  b.stream = () => refused();
  await b.open();
  await b.pass(10_000);
  assert.deepEqual(b.gaps().slice(0, 6), [100, 1300, 100, 2500, 100, 4900]);
  b.t.close();
});

test("when the chat's reads are refused too, a pause ends with one read and one new token, not with a stream as well", async () => {
  const b = await browser();
  await b.open();
  b.reads = [];
  b.stream = b.read = () => refused();
  await b.pass(30_000);
  assert.deepEqual([b.streams.length, b.reads.length, b.renewals.length], [2, 8, 5]);
  b.t.close();
});

test("after a pause the stream goes on from the last event: none lost, none twice; a delivery starts again at 1 second", async () => {
  const b = await browser();
  b.stream = () => refused();
  await b.open();
  const before = b.phantom.tasks.get(b.taskId).lastSeq;
  await b.pass(5000);
  assert.equal(b.streams.length, 6);
  // One while the chat waits, one only once the stream is open again.
  b.phantom.ask(b.taskId, "question", "q1");
  b.stream = () => {
    b.stream = () => refused();
    b.phantom.ask(b.taskId, "question", "q2");
  };
  await b.pass(2900);
  assert.equal(b.streams[6].after, before + 1);
  assert.deepEqual(b.seqs(), Array.from({ length: before + 2 }, (_, i) => i + 1));
  b.streams = b.streams.slice(7);
  await b.pass(5000);
  assert.equal(b.streams[0].after, before + 2);
  assert.deepEqual(b.gaps().slice(0, 4), [100, 1100, 100, 2100]);
  assert.deepEqual(b.seqs(), Array.from({ length: before + 2 }, (_, i) => i + 1));
  b.t.close();
});

test("a stream that opens without delivering anything doesn't reset the pause", async () => {
  const b = await browser();
  b.stream = () => refused();
  await b.open();
  await b.pass(5000);
  b.stream = () => void (b.stream = () => refused());
  await b.pass(2900);
  b.streams = b.streams.slice(7);
  await b.pass(20_000);
  assert.deepEqual(b.gaps().slice(0, 3), [100, 8100, 100]);
  b.t.close();
});

test("opening the chat again or Reconnect asks at once, in place of the waiting retry; the pause keeps growing", async () => {
  const b = await browser();
  b.stream = () => refused();
  await b.open();
  await b.pass(5000);
  assert.equal(b.streams.length, 6);
  await b.open();
  await settle();
  assert.deepEqual([b.streams.length, b.streams.at(-1).at], [7, b.now], "at once");
  await b.pass(200);
  assert.equal(b.streams.length, 8);
  await b.pass(7900);
  assert.equal(b.streams.length, 8, "the waiting retry is gone");
  await b.pass(200);
  assert.equal(b.streams.length, 10);
  b.t.close();
});

test("closing the app, archiving the chat and signing out end a waiting retry", async () => {
  for (const end of [(b) => b.t.close(), (b) => b.t.invoke("archive_workspace", { workspaceId: b.workspaceId }), (b) => b.auth.signOut()]) {
    const b = await browser();
    b.stream = () => refused();
    await b.open();
    await b.pass(5000);
    assert.equal(b.streams.length, 6);
    await end(b);
    await settle();
    const asked = b.asked();
    await b.pass(600_000);
    assert.equal(b.asked(), asked);
  }
});

test("a session that is over ends the stream with its reason, at once or after a pause", async () => {
  for (const waits of [0, 5000]) {
    const b = await browser();
    b.stream = b.read = () => undefined;
    await b.open();
    b.stream = b.read = () => refused();
    if (waits) await b.pass(waits);
    b.renew = () => refused();
    await b.pass(5000);
    const asked = b.asked();
    await b.pass(600_000);
    assert.equal(b.asked(), asked);
    assert.equal(b.auth.account().connected, false);
    assert.equal(b.seen.filter((e) => e.type === "cloudAccount").at(-1).account.error, "Cloud sign-in expired; sign in again.");
    if (!waits) assert.deepEqual([b.streams.length, b.renewals.length, b.lost()], [1, 1, []]);
  }
});

test("a token that only ran out is renewed and the stream goes on at once, without a word", async () => {
  const b = await browser();
  b.stream = () => (b.renewals.length ? undefined : refused());
  await b.open();
  await b.pass(300);
  assert.deepEqual([b.gaps()[0], b.renewals.length, b.lost()], [100, 1, []]);
  b.t.close();
});

test("other failures of the stream keep their own pauses, up to 30 seconds", async () => {
  const b = await browser();
  b.stream = () => refused(503);
  await b.open();
  await b.pass(120_000);
  assert.deepEqual(b.gaps(), [2100, 4100, 8100, 16_100, 30_100, 30_100]);
  assert.equal(b.renewals.length, 0);
  b.t.close();
});

test("back online, a waiting stream asks at once, once per pause; without an answer its pauses start over", async () => {
  const b = await browser();
  const down = () => Response.json({ error: { code: "busy", message: "Not now" } }, { status: 503 });
  b.stream = down;
  await b.open();
  // Three failures: the next try would come 8 seconds after the last one.
  await b.pass(6500);
  assert.deepEqual(b.gaps(), [2100, 4100]);
  const connected = () => b.seen.findLast((e) => e.type === "cloudConnection").connected;
  assert.equal(connected(), false);
  window.dispatchEvent(new Event("online"));
  await b.pass(200);
  assert.deepEqual([b.streams.length, b.streams.at(-1).at], [4, 6600]);
  window.dispatchEvent(new Event("online"));
  b.stream = () => undefined;
  await b.pass(200);
  assert.equal(connected(), true);
  b.t.close();
  const before = b.asked();
  window.dispatchEvent(new Event("online"));
  await b.pass(1000);
  assert.equal(b.asked(), before, "closed, it asks no more");
});

test("back online, a refused stream keeps its pause: that is the cloud's word, not the network's", async () => {
  const b = await browser();
  await b.open();
  b.stream = b.read = () => refused();
  await b.pass(5000);
  const before = b.asked();
  window.dispatchEvent(new Event("online"));
  await b.pass(100);
  assert.equal(b.asked(), before);
  b.t.close();
});
