import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';

// Node 18 lacks a global crypto; on 19+ it is a read-only getter that already works.
if (!globalThis.crypto) Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
const MANIFEST = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'));
const ORIGIN = 'https://example.com';
const POPUP = { id: 'test-extension', url: 'chrome-extension://test-extension/popup.html' };
let loads = 0;
function event() {
  const callbacks = [];
  return { addListener: fn => callbacks.push(fn), fire: (...args) => callbacks.map(fn => fn(...args)), callbacks };
}
const turn = () => new Promise(resolve => setImmediate(resolve));
async function settle() { for (let i = 0; i < 10; i++) await turn(); }

// Each test gets its own chrome fake, module instance (which captures that fake at load), fake
// timers (no live 45s timers) and an explicit stop afterwards.
// node:test mock.timers where available (Node >= 18.19 / 20.4: {apis}; older releases: an array);
// a minimal manual setTimeout clock on older Node 18.
function fakeTimers(t) {
  if (mock.timers) {
    try { mock.timers.enable({ apis: ['setTimeout'] }); } catch { mock.timers.enable(['setTimeout']); }
    t.after(() => mock.timers.reset());
    return ms => mock.timers.tick(ms);
  }
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  let now = 0, next = 1;
  const due = new Map();
  globalThis.setTimeout = (fn, ms = 0) => { due.set(next, { at: now + ms, fn }); return next++; };
  globalThis.clearTimeout = id => { due.delete(id); };
  t.after(() => Object.assign(globalThis, real));
  return ms => {
    now += ms;
    for (const [id, timer] of [...due].sort((a, b) => a[1].at - b[1].at)) if (timer.at <= now && due.delete(id)) timer.fn();
  };
}
async function fixture(t, { saved, restoring } = {}) {
  const tick = fakeTimers(t);
  const posted = [];
  const waiters = [];
  const calls = [];
  const targets = [];
  let disconnected = false;
  let gone = false;
  let connects = 0;
  const native = {
    onMessage: event(),
    onDisconnect: event(),
    postMessage(value) {
      if (gone) throw new Error('Attempting to use a disconnected port object');
      posted.push(value); waiters.shift()?.(value);
    },
    disconnect() { disconnected = true; },
  };
  const popupEvent = event();
  const tab = { id: 1, active: true, url: ORIGIN + '/fixture' };
  const session = new Map(saved ? [['share', saved]] : []);
  const page = {
    documentId: 'doc-1',
    ping: { ready: true },
    observe: { snapshot: 's', origin: ORIGIN, title: 'Fixture', elements: [{ element: '1', role: 'button', name: 'Fixture', disabled: false }], truncated: false },
    check: { element: { tag: 'button', type: 'submit', text: 'Fixture button', ariaLabel: 'Fixture', form: { action: ORIGIN + '/pay', method: 'post', target: '', submits: true } } },
    act: { performed: true, requiresObservation: true },
  };
  const chrome = {
    action: { setBadgeText() {} },
    storage: { session: {
      get: async key => (await restoring, session.has(key) ? { [key]: session.get(key) } : {}),
      set: async values => { for (const [key, value] of Object.entries(values)) session.set(key, value); },
      remove: async key => { session.delete(key); },
    } },
    runtime: { id: 'test-extension', getManifest: () => MANIFEST, getURL: path => 'chrome-extension://test-extension/' + path, connectNative: () => { connects++; return native; }, onMessage: popupEvent },
    commands: { onCommand: event() },
    tabs: { query: async () => [tab], get: async id => { if (id !== tab.id) throw new Error('No tab'); return tab; }, onRemoved: event(), onUpdated: event(), onReplaced: event() },
    scripting: { executeScript: async ({ target, args }) => {
      calls.push(args[0]);
      targets.push(target);
      return [{ documentId: page.documentId, frameId: 0, result: page[args[0]] }];
    } },
  };
  globalThis.chrome = chrome;
  await import('./worker.mjs?test=' + ++loads);
  const popup = (type, extra = {}, sender = POPUP) => new Promise(resolve => {
    if (popupEvent.callbacks[0]({ type, ...extra }, sender, resolve) === false) resolve(false);
  });
  t.after(() => popup('stop'));
  return {
    chrome, tab, page, session, calls, targets, posted, native, popup, tick,
    /** The other end closes the port, as when the app stops sharing. */
    close: () => { gone = true; native.onDisconnect.fire(); },
    send: message => new Promise(resolve => { waiters.push(resolve); native.onMessage.fire(message); }),
    status: async () => (await popup('status')).result,
    actions: () => calls.filter(method => method === 'act').length,
    disconnected: () => disconnected,
    connects: () => connects,
  };
}
async function shared(t, options) {
  const f = await fixture(t, options);
  assert.equal((await f.popup('start', { tabId: 1 })).result.origin, ORIGIN);
  f.native.onMessage.fire({ event: 'ready', chat: 'Fix the counter' });
  assert.equal((await f.send({ method: 'observe', params: {} })).result.snapshot, 's');
  return f;
}
const click = f => f.send({ method: 'act', params: { action: 'click', snapshot: 's', element: '1' } });
async function awaitingApproval(f) {
  const reply = click(f);
  await settle();
  const pending = (await f.status()).pending;
  assert.ok(pending, 'approval should be pending');
  return { reply, pending };
}

test('mutation is not dispatched before exact, once-only popup approval', async t => {
  const f = await shared(t);
  const { reply, pending } = await awaitingApproval(f);
  assert.equal(f.actions(), 0);
  const status = await f.status();
  assert.deepEqual([status.agent, status.chat], ['connected', 'Fix the counter']);
  // The preview keeps page-provided text apart and shows where a submit button sends the form.
  assert.deepEqual(pending.preview, { action: 'click', origin: ORIGIN, element: { tag: 'button', type: 'submit', text: 'Fixture button', ariaLabel: 'Fixture', form: { action: ORIGIN + '/pay', method: 'post', target: '', submits: true } } });
  for (const id of [undefined, 'wrong-nonce', { id: pending.id }]) assert.match((await f.popup('approve', { id })).error, /expired/);
  assert.equal(f.actions(), 0);
  await f.popup('approve', { id: pending.id });
  assert.deepEqual(await reply, { result: { performed: true, requiresObservation: true } });
  assert.equal(f.actions(), 1);
  assert.match((await f.popup('approve', { id: pending.id })).error, /expired/);
  // Injection is pinned to the document that was shared.
  assert.deepEqual([f.targets[0], f.targets.at(-1)], [{ tabId: 1 }, { tabId: 1, documentIds: ['doc-1'] }]);
  // Handles are consumed by the action; the grant stays.
  assert.deepEqual(await click(f), { error: 'Observe before acting', recoverable: true });
  assert.equal(f.disconnected(), false);
});
test('Stop during approval revokes access without executing', async t => {
  const f = await shared(t);
  const { pending } = await awaitingApproval(f);
  const replies = f.posted.length;
  await f.popup('stop');
  await settle();
  assert.equal(f.actions(), 0);
  assert.equal(f.disconnected(), true);
  // The agent hears once why, and the action can no longer be approved.
  assert.deepEqual(f.posted.slice(replies), [{ error: 'Stopped by user; no action executed', recoverable: false }]);
  assert.match((await f.popup('approve', { id: pending.id })).error, /expired/);
});
test('a same-origin page load withdraws the approval and the handles but keeps the grant', async t => {
  const f = await shared(t);
  const { reply, pending } = await awaitingApproval(f);
  f.chrome.tabs.onUpdated.fire(1, { status: 'loading' });
  assert.deepEqual(await reply, { error: 'The page changed; observe again', recoverable: true });
  assert.match((await f.popup('approve', { id: pending.id })).error, /expired/);
  assert.equal(f.actions(), 0);
  assert.equal(f.disconnected(), false);
  assert.deepEqual(await click(f), { error: 'Observe before acting', recoverable: true });
  f.page.documentId = 'doc-2';
  f.chrome.tabs.onUpdated.fire(1, { status: 'complete' });
  assert.equal((await f.send({ method: 'observe', params: {} })).result.snapshot, 's');
  assert.deepEqual(f.targets.at(-1), { tabId: 1 });
});
test('the approval opens by itself under the toolbar button', async t => {
  const f = await shared(t);
  let popups = 0;
  f.chrome.action.openPopup = async () => { popups++; };
  f.chrome.windows = { create: async () => assert.fail('no window needed') };
  void click(f);
  await settle();
  f.tick(700);
  await settle();
  assert.equal(popups, 1);
  await f.popup('status');
  f.tick(1200);
  await settle();
});
test('the app hears which site is shared and by which version, and can refuse it', async t => {
  const f = await fixture(t);
  await f.popup('start', { tabId: 1 });
  assert.deepEqual(f.posted, [{ hello: { origin: ORIGIN, version: MANIFEST.version } }]);
  f.native.onMessage.fire({ event: 'refused', reason: 'Open Suneiro and turn on Chrome in a chat first.' });
  const status = await f.status();
  assert.deepEqual([status.origin, status.notice], [undefined, 'Open Suneiro and turn on Chrome in a chat first.']);
  assert.equal(f.disconnected(), true);
});
test('with Chrome in the background the approval gets its own window, which closes with it', async t => {
  const f = await shared(t);
  const opened = [], removed = [];
  f.chrome.action.openPopup = async () => { throw new Error('Could not find an active browser window.'); };
  f.chrome.windows = { create: async options => { opened.push(options.url); return { id: 7 }; }, remove: async id => { removed.push(id); } };
  const reply = click(f);
  await settle();
  f.tick(700);
  await settle();
  assert.deepEqual([opened, removed], [[POPUP.url], []]);
  const { pending } = await f.status();
  await f.popup('approve', { id: pending.id });
  await reply;
  assert.deepEqual(removed, [7]);
});
test('a page that changes during the approval withdraws the question', async t => {
  const f = await shared(t);
  const { reply, pending } = await awaitingApproval(f);
  f.page.check = { error: 'The page changed since it was observed; observe again', recoverable: true };
  f.tick(500);
  assert.deepEqual(await reply, { error: 'The page changed since it was observed; observe again', recoverable: true });
  assert.equal((await f.status()).pending, null);
  assert.match((await f.popup('approve', { id: pending.id })).error, /expired/);
  assert.equal(f.actions(), 0);
});
test('an action whose page goes away is reported as sent once with an unknown outcome', async t => {
  const f = await shared(t);
  const { reply, pending } = await awaitingApproval(f);
  const run = f.chrome.scripting.executeScript;
  f.chrome.scripting.executeScript = async options => { if (options.args[0] === 'act') { await run(options); throw new Error('Frame was removed'); } return run(options); };
  await f.popup('approve', { id: pending.id });
  const { error, recoverable } = await reply;
  assert.match(error, /unknown.*do not repeat/);
  assert.equal(recoverable, true);
  assert.equal(f.actions(), 1);
});
test('browser capabilities distinguish supported actions from consent policy', async t => {
  const f = await shared(t);
  const permissions = (await f.send({ method: 'permissions', params: {} })).result;
  assert.deepEqual(permissions.actions, ['click', 'fill', 'select', 'press', 'scroll']);
  assert.equal(permissions.screenshots, false);
  assert.match(permissions.approval, /approves every action.*45s/);
});
test('approval expires after 45s without executing; the share stays', async t => {
  const f = await shared(t);
  const { reply, pending } = await awaitingApproval(f);
  // The worker subtracts the real milliseconds this test has taken so far.
  f.tick(44000);
  await settle();
  assert.ok((await f.status()).pending);
  f.tick(1000);
  assert.deepEqual(await reply, { error: 'Nobody approved within 45s; no action executed. Ask the user before trying again', recoverable: true });
  assert.match((await f.popup('approve', { id: pending.id })).error, /expired/);
  assert.equal(f.actions(), 0);
  assert.equal((await f.status()).origin, ORIGIN);
});
for (const [when, waited, left] of [['soon after Allow', 1000, 2000], ['before the agent gives up', 49000, 1000]]) test('the page is told to act ' + when + ' or not at all', async t => {
  const f = await shared(t);
  const now = Date.now;
  t.after(() => { Date.now = now; });
  const run = f.chrome.scripting.executeScript;
  let sent;
  f.chrome.scripting.executeScript = options => { if (options.args[0] === 'act') sent = options.args[1]; return run(options); };
  Date.now = () => 1_000_000;
  const { reply, pending } = await awaitingApproval(f);
  Date.now = () => 1_000_000 + waited;
  await f.popup('approve', { id: pending.id });
  assert.equal((await reply).result?.performed, true);
  assert.equal(sent.deadline, 1_000_000 + waited + left);
});
test('an approval that arrives after the agent has given up executes nothing', async t => {
  const f = await shared(t);
  const { reply, pending } = await awaitingApproval(f);
  const now = Date.now;
  Date.now = () => now() + 50001;
  try {
    await f.popup('approve', { id: pending.id });
    assert.match((await reply).error, /too late; no action executed/);
  } finally { Date.now = now; }
  assert.equal(f.actions(), 0);
});
test('the app going away during an approval revokes the tab and the waiting action', async t => {
  const f = await shared(t);
  const { pending } = await awaitingApproval(f);
  f.close();
  const status = await f.status();
  assert.deepEqual([status.origin, status.pending], [undefined, null]);
  assert.match((await f.popup('approve', { id: pending.id })).error, /expired/);
  assert.equal(f.actions(), 0);
});
test('a declined action does not run; the tab stays shared', async t => {
  const f = await shared(t);
  const { reply, pending } = await awaitingApproval(f);
  await f.popup('deny', { id: pending.id });
  assert.deepEqual(await reply, { error: 'The user declined this action and nothing was executed. Do not try it again unless they ask', recoverable: true });
  assert.equal(f.actions(), 0);
  assert.equal(f.disconnected(), false);
  assert.match((await f.popup('approve', { id: pending.id })).error, /expired/);
});
test('native stop method acknowledges, then disconnects', async t => {
  const f = await shared(t);
  assert.deepEqual(await f.send({ method: 'stop', params: {} }), { result: { stopped: true } });
  assert.equal(f.disconnected(), true);
  assert.equal((await f.status()).origin, undefined);
});
test('origin change between observe and act never injects', async t => {
  const f = await shared(t);
  f.tab.url = 'https://evil.com/';
  assert.deepEqual(await click(f), { error: 'Origin changed; share the tab again', recoverable: false });
  assert.deepEqual(f.calls, ['ping', 'observe']);
  assert.equal(f.disconnected(), true);
});
test('origin change while awaiting approval blocks the approved action', async t => {
  const f = await shared(t);
  const { reply, pending } = await awaitingApproval(f);
  f.tab.url = 'https://evil.com/';
  await f.popup('approve', { id: pending.id });
  assert.deepEqual(await reply, { error: 'Origin changed; share the tab again', recoverable: false });
  assert.equal(f.actions(), 0);
  assert.equal(f.disconnected(), true);
});
test('handles never carry over to a different document in the tab', async t => {
  const f = await shared(t);
  f.page.documentId = 'doc-2';
  assert.deepEqual(await click(f), { error: 'The page changed; observe again', recoverable: true });
  assert.deepEqual(await click(f), { error: 'Observe before acting', recoverable: true });
  assert.equal(f.actions(), 0);
  assert.equal(f.disconnected(), false);
});
test('a concurrent second request is a protocol violation that stops everything', async t => {
  const f = await shared(t);
  await awaitingApproval(f);
  const before = f.posted.length;
  f.native.onMessage.fire({ method: 'observe', params: {} });
  await settle();
  assert.deepEqual(f.posted[before], { error: 'Another driver request is already in flight', recoverable: false });
  assert.equal(f.actions(), 0);
  assert.equal(f.disconnected(), true);
  assert.equal((await f.status()).pending, null);
});
test('recoverable errors keep the grant; a non-recoverable page error stops it', async t => {
  const f = await shared(t);
  const act = params => f.send({ method: 'act', params });
  assert.deepEqual(await act({ action: 'click', snapshot: 'old', element: '1' }), { error: 'Observe before acting', recoverable: true });
  assert.deepEqual(await act({ action: 'click', snapshot: 's', element: '9' }), { error: 'Unknown element; observe again', recoverable: true });
  assert.deepEqual(await act({ action: 'eval', snapshot: 's' }), { error: 'Invalid action', recoverable: true });
  assert.deepEqual(await f.send({ method: 'observe', params: { x: 1 } }), { error: 'observe takes no arguments', recoverable: true });
  for (const error of ['Stale snapshot; observe again', 'Element changed since observation; observe again', 'Link leaves the granted tab or origin']) {
    f.page.check = { error, recoverable: true };
    assert.deepEqual(await click(f), { error, recoverable: true });
  }
  assert.equal(f.actions(), 0);
  assert.equal((await f.status()).pending, null);
  assert.equal(f.disconnected(), false);
  assert.equal((await f.send({ method: 'observe', params: {} })).result.snapshot, 's');
  f.page.observe = { error: 'Origin changed; share this tab again', recoverable: false };
  assert.deepEqual(await f.send({ method: 'observe', params: {} }), { error: 'Origin changed; share this tab again', recoverable: false });
  assert.equal(f.disconnected(), true);
});
test('popup commands from any other sender are ignored', async t => {
  const f = await shared(t);
  const { pending } = await awaitingApproval(f);
  for (const sender of [{ id: 'other', url: POPUP.url }, { id: POPUP.id, url: ORIGIN + '/' }, { id: POPUP.id, url: 'chrome-extension://test-extension/other.html' }]) {
    assert.equal(await f.popup('approve', { id: pending.id }, sender), false);
    assert.equal(await f.popup('stop', {}, sender), false);
  }
  assert.equal(f.actions(), 0);
  assert.equal((await f.status()).pending.id, pending.id);
});
for (const [name, fire, notice] of [
  ['closed', chrome => chrome.tabs.onRemoved.fire(1), /closed/],
  ['replaced (prerender/discard swap)', chrome => chrome.tabs.onReplaced.fire(2, 1), /replaced/],
  ['discarded', chrome => chrome.tabs.onUpdated.fire(1, { discarded: true }), /unloaded/],
  ['moved to another origin', chrome => chrome.tabs.onUpdated.fire(1, { url: 'https://evil.com/' }), /left https:\/\/example.com/],
  ['moved to about:blank', chrome => chrome.tabs.onUpdated.fire(1, { url: 'about:blank' }), /left/],
]) {
  test(`tab ${name} stops the grant`, async t => {
    const f = await shared(t);
    fire(f.chrome);
    assert.equal(f.disconnected(), true);
    assert.match((await f.status()).notice, notice);
  });
}
test('same-origin URL change (SPA) keeps the grant but invalidates handles', async t => {
  const f = await shared(t);
  const { reply, pending } = await awaitingApproval(f);
  f.chrome.tabs.onUpdated.fire(1, { url: ORIGIN + '/other#x' });
  assert.deepEqual(await reply, { error: 'The page changed; observe again', recoverable: true });
  assert.match((await f.popup('approve', { id: pending.id })).error, /expired/);
  assert.equal(f.actions(), 0);
  assert.equal(f.disconnected(), false);
  assert.equal((await f.send({ method: 'observe', params: {} })).result.snapshot, 's');
});
test('sharing requires the active tab and a verified document before starting the host', async t => {
  const f = await fixture(t);
  f.tab.active = false;
  assert.match((await f.popup('start', { tabId: 1 })).error, /tab you want to share/);
  f.tab.active = true;
  f.page.ping = { error: 'Origin changed; share this tab again', recoverable: false };
  assert.match((await f.popup('start', { tabId: 1 })).error, /Origin changed/);
  assert.equal(f.connects(), 0);
});
// Holds one Chrome call open, so that Stop arrives while startup waits for it.
function hold(object, name) {
  const real = object[name];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  object[name] = async (...args) => { object[name] = real; const value = await real(...args); await gate; return value; };
  return { release, reached: () => object[name] === real };
}
for (const [name, extra, arrange] of [
  ['the lookup of the given tab', { tabId: 1 }, chrome => hold(chrome.tabs, 'get')],
  ['the lookup of the active tab', {}, chrome => hold(chrome.tabs, 'query')],
  ['the origin check', {}, chrome => hold(chrome.tabs, 'get')],
  ['the page check', { tabId: 1 }, chrome => hold(chrome.scripting, 'executeScript')],
]) {
  test(`Stop during ${name} cancels the share`, async t => {
    const f = await fixture(t);
    const held = arrange(f.chrome);
    const start = f.popup('start', extra);
    await settle();
    assert.equal(held.reached(), true);
    f.chrome.commands.onCommand.fire('stop-computer-use');
    held.release();
    assert.match((await start).error, /share the tab again/);
    await settle();
    assert.equal(f.connects(), 0);
    assert.equal((await f.status()).origin, undefined);
    assert.equal(f.session.has('share'), false);
    // Stop ends that start only.
    assert.equal((await f.popup('start', { tabId: 1 })).result.origin, ORIGIN);
    assert.equal(f.connects(), 1);
  });
}
test('Stop while the worker still restores cancels the share', async t => {
  let release;
  const f = await fixture(t, { restoring: new Promise(resolve => { release = resolve; }) });
  const start = f.popup('start', { tabId: 1 });
  await settle();
  f.chrome.commands.onCommand.fire('stop-computer-use');
  release();
  assert.match((await start).error, /share the tab again/);
  assert.deepEqual([f.connects(), f.calls, (await f.status()).origin], [0, [], undefined]);
});
test('Stop before the app answers closes the connection for good', async t => {
  const f = await fixture(t);
  await f.popup('start', { tabId: 1 });
  f.chrome.commands.onCommand.fire('stop-computer-use');
  assert.equal(f.disconnected(), true);
  f.native.onMessage.fire({ event: 'ready', chat: 'Late' });
  const status = await f.status();
  assert.deepEqual([status.origin, status.chat, status.agent], [undefined, null, null]);
});
test('a start that was overtaken by another leaves the newer share alone', async t => {
  const f = await fixture(t);
  const held = hold(f.chrome.tabs, 'get');
  const first = f.popup('start', { tabId: 1 });
  await settle();
  assert.equal((await f.popup('start', { tabId: 1 })).result.origin, ORIGIN);
  held.release();
  assert.match((await first).error, /share the tab again/);
  assert.deepEqual([f.connects(), f.disconnected(), (await f.status()).origin], [1, false, ORIGIN]);
});
test('a worker restart fails closed with a clear status and never resumes', async t => {
  const f = await fixture(t, { saved: { origin: ORIGIN, tabId: 1 } });
  await settle();
  const status = await f.status();
  assert.equal(status.origin, undefined);
  assert.match(status.notice, /restarted.*share the tab again/);
  assert.equal(f.session.has('share'), false);
  assert.equal(f.connects(), 0);
  await f.popup('start', { tabId: 1 });
  await settle();
  assert.deepEqual(f.session.get('share'), { origin: ORIGIN, tabId: 1 });
  await f.popup('stop');
  await settle();
  assert.equal(f.session.has('share'), false);
});
