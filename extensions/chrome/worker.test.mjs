import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';

// Node 18 lacks a global crypto; on 19+ it is a read-only getter that already works.
if (!globalThis.crypto) Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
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
async function fixture(t, { saved } = {}) {
  const tick = fakeTimers(t);
  const posted = [];
  const waiters = [];
  const calls = [];
  const targets = [];
  let disconnected = false;
  let connects = 0;
  const native = {
    onMessage: event(),
    onDisconnect: event(),
    postMessage(value) { posted.push(value); waiters.shift()?.(value); },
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
      get: async key => (session.has(key) ? { [key]: session.get(key) } : {}),
      set: async values => { for (const [key, value] of Object.entries(values)) session.set(key, value); },
      remove: async key => { session.delete(key); },
    } },
    runtime: { id: 'test-extension', getURL: path => 'chrome-extension://test-extension/' + path, connectNative: () => { connects++; return native; }, onMessage: popupEvent },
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
  f.native.onMessage.fire({ event: 'ready', socket: '/tmp/sncu-501/chrome.sock' });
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
  assert.deepEqual([status.agent, status.socket], ['connected', '/tmp/sncu-501/chrome.sock']);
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
  assert.equal(f.posted.length, replies);
  assert.match((await f.popup('approve', { id: pending.id })).error, /expired/);
});
test('navigation revokes a pending grant and requires a new human share', async t => {
  const f = await shared(t);
  await awaitingApproval(f);
  f.chrome.tabs.onUpdated.fire(1, { status: 'loading' });
  await settle();
  assert.equal(f.actions(), 0);
  assert.equal(f.disconnected(), true);
  const status = await f.status();
  assert.deepEqual([status.origin, status.pending], [undefined, null]);
  assert.match(status.notice, /Navigation/);
});
test('browser capabilities distinguish supported actions from consent policy', async t => {
  const f = await shared(t);
  const permissions = (await f.send({ method: 'permissions', params: {} })).result;
  assert.deepEqual(permissions.actions, ['click', 'fill', 'scroll']);
  assert.equal(permissions.screenshots, false);
  assert.match(permissions.approval, /human approval.*45s/);
});
test('approval expires after 45s, replies non-recoverably and revokes the grant', async t => {
  const f = await shared(t);
  const { reply } = await awaitingApproval(f);
  f.tick(44999);
  await settle();
  assert.ok((await f.status()).pending);
  f.tick(1);
  assert.deepEqual(await reply, { error: 'Approval expired after 45s; no action executed', recoverable: false });
  assert.equal(f.actions(), 0);
  assert.equal(f.disconnected(), true);
  assert.equal((await f.status()).origin, undefined);
});
test('denial replies non-recoverably and stops', async t => {
  const f = await shared(t);
  const { reply, pending } = await awaitingApproval(f);
  await f.popup('deny', { id: pending.id });
  assert.deepEqual(await reply, { error: 'User declined; no action executed', recoverable: false });
  assert.equal(f.actions(), 0);
  assert.equal(f.disconnected(), true);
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
test('a different document in the tab is non-recoverable', async t => {
  const f = await shared(t);
  f.page.documentId = 'doc-2';
  assert.deepEqual(await f.send({ method: 'observe', params: {} }), { error: 'Document changed; share the tab again', recoverable: false });
  assert.equal(f.disconnected(), true);
});
test('a concurrent second request is a protocol violation that stops everything', async t => {
  const f = await shared(t);
  await awaitingApproval(f);
  const before = f.posted.length;
  f.native.onMessage.fire({ method: 'observe', params: {} });
  await settle();
  assert.deepEqual(f.posted.slice(before), [{ error: 'Another driver request is already in flight', recoverable: false }]);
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
  ['discarded', chrome => chrome.tabs.onUpdated.fire(1, { discarded: true }), /Navigation/],
  ['moved to another origin', chrome => chrome.tabs.onUpdated.fire(1, { url: 'https://evil.com/' }), /Origin/],
  ['moved to about:blank', chrome => chrome.tabs.onUpdated.fire(1, { url: 'about:blank' }), /Origin/],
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
  await f.popup('approve', { id: pending.id });
  assert.deepEqual(await reply, { error: 'The page changed while awaiting approval; observe again', recoverable: true });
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
