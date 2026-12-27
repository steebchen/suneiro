import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { api } from "../lib/api.ts";
import { actions, useStore } from "../lib/store.ts";

// How often a signed-in app reads the cloud catalogs by itself, on a fake clock.

globalThis.document = { documentElement: { dataset: {} }, hasFocus: () => true };
globalThis.window = new EventTarget();
mock.timers.enable({ apis: ["setTimeout"] });
let jitter = 0;
mock.method(Math, "random", () => jitter);

const UNREACHABLE = "Cloud request failed; reconnect to retry reading server state";
const REFUSED = "Suneiro Cloud refused this (unauthorized, HTTP 401); it was not retried.";
const account = { configured: true, connected: true, endpoint: "https://cloud.test", subject: "dev@example.com", error: null, notice: null };
const signedOut = { ...account, connected: false, subject: null };
let now = 0, reads = [], answer = null, current = signedOut, deliver;
/** As the core: a read takes 100 ms, and a failed one also reports the account (`Cloud::read`). */
const report = (next = current) => deliver([{ type: "cloudAccount", account: (current = { ...next }) }]);
Object.assign(api, {
  subscribe: async (callback) => { deliver = callback; },
  listAgents: async () => [], listRepos: async () => [], listWorkspaces: async () => [], detectAgents: async () => [],
  getSettings: async () => ({ theme: "system", loadout: [], enabledAgents: [], defaultAgent: "claude" }),
  cachedPrs: async () => ({}), modelCatalogs: async () => ({}), recentProjects: async () => [], usage: async () => [], inbox: async () => [],
  updateStatus: async () => ({ phase: "none" }),
  cloudAccount: async () => ({ ...current }),
  cloudCapabilities: async () => {
    reads.push(now);
    const error = answer;
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (!error) return { schemaVersion: 1, agents: [], features: { relatedTasks: true }, repositoryAccess: {} };
    report();
    throw error;
  },
});
const settle = () => new Promise((resolve) => setImmediate(resolve));
async function pass(ms) {
  for (const end = now + ms; now < end; ) {
    now += 100;
    mock.timers.tick(100);
    await settle();
  }
}
const gaps = () => reads.slice(1).map((at, i) => at - reads[i]);
/** A new sign-in, with nothing left from the test before. */
async function signIn(error, random = 0) {
  report(signedOut);
  await pass(1000);
  [reads, answer, jitter] = [[], error, random];
  report(account);
  await settle();
}
await actions.init();
await settle();

test("an unreachable cloud is asked after 1, 2, 4… seconds, at most every 4 minutes", async () => {
  await signIn(UNREACHABLE);
  await pass(30_000);
  assert.deepEqual(gaps(), [1100, 2100, 4100, 8100], "5 reads in 30 seconds, 100 ms each");
  await pass(3_600_000);
  assert.equal(Math.max(...gaps()), 240_100);
  assert.deepEqual(gaps().slice(4, 10), [16_100, 32_100, 64_100, 128_100, 240_100, 240_100]);
});

test("the pauses of different apps spread by up to a quarter, always longer", async () => {
  await signIn(UNREACHABLE, 0.8);
  await pass(3_600_000);
  assert.deepEqual(gaps().slice(0, 3), [1300, 2500, 4900]);
  assert.equal(Math.max(...gaps()), 288_100, "below 5 minutes");
});

test("a success ends the retries and the next failure starts at 1 second", async () => {
  await signIn(UNREACHABLE);
  await pass(10_000);
  answer = null;
  await pass(10_000);
  const done = reads.length;
  assert.equal(useStore.getState().cloudFeatures.relatedTasks, true);
  await pass(3_600_000);
  assert.equal(reads.length, done);
  // Reads of a chat still fail: the core reports the account each time.
  for (let i = 0; i < 20; i++) { report(); await pass(5000); }
  assert.equal(reads.length, done, "the catalogs are there; nothing to read again");
  reads = [];
  answer = UNREACHABLE;
  void actions.loadCloudCatalogs();
  await pass(3200);
  assert.deepEqual(gaps(), [1100, 2100]);
});

test("a retry by the user is immediate and replaces the waiting one", async () => {
  await signIn(UNREACHABLE);
  await pass(20_000);
  const before = reads.length;
  void actions.loadCloudCatalogs();
  assert.equal(reads.length, before + 1, "at once");
  await pass(32_000);
  assert.equal(reads.length, before + 1, "the waiting read is gone and the pause keeps growing");
  await pass(100);
  assert.equal(reads.length, before + 2);
  await actions.refreshCloudAccount();
  assert.equal(reads.length, before + 3, "Settings reads at once, once");
});

test("sign-out ends pending retries; a new sign-in reads at once", async () => {
  await signIn(UNREACHABLE);
  await pass(8000);
  const before = reads.length;
  report(signedOut);
  assert.equal(useStore.getState().cloudAccount.connected, false, "the UI knows at once");
  await pass(3_600_000);
  assert.equal(reads.length, before);
  reads = [];
  report(account);
  assert.equal(reads.length, 1);
  await pass(1100);
  assert.deepEqual(gaps(), [1100], "and starts again at 1 second");
  // Signed out while a read is still on its way.
  report(signedOut);
  await pass(3_600_000);
  assert.equal(reads.length, 2);
});

test("another account or address is read at once; an error text alone is only shown", async () => {
  await signIn(UNREACHABLE);
  await pass(8000);
  const before = reads.length;
  report({ ...account, subject: "other@example.com" });
  assert.equal(reads.length, before + 1);
  report({ ...current, endpoint: "https://other.test" });
  assert.equal(reads.length, before + 2);
  report({ ...current, error: "made-up" });
  assert.equal(useStore.getState().cloudAccount.error, "made-up");
  assert.equal(reads.length, before + 2);
});

test("a refused session is not asked again until the user acts or signs in, and stays signed in", async () => {
  await signIn(REFUSED);
  await pass(3_600_000);
  assert.equal(reads.length, 1);
  for (let i = 0; i < 20; i++) { report(); await pass(5000); }
  assert.equal(reads.length, 1);
  assert.equal(useStore.getState().cloudAccount.connected, true, "nobody is signed out by it");
  void actions.loadCloudCatalogs();
  await pass(3_600_000);
  assert.equal(reads.length, 2, "one read per action of the user");
  answer = null;
  report(signedOut);
  report(account);
  await pass(1000);
  assert.equal(reads.length, 3);
  assert.equal(useStore.getState().cloudFeatures.relatedTasks, true);
});

test("failures at the same time start one retry, not several", async () => {
  await signIn(UNREACHABLE);
  void actions.loadCloudCatalogs();
  void actions.loadCloudCatalogs();
  assert.equal(reads.length, 3);
  for (let i = 0; i < 5; i++) report();
  await pass(30_000);
  assert.deepEqual(reads.slice(2).map((at, i, all) => at - all[0]), [0, 1100, 3200, 7300, 15_400]);
});
