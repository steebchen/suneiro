import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
function event() {
  const callbacks = [];
  return { addListener: fn => callbacks.push(fn), fire: (...args) => callbacks.forEach(fn => fn(...args)), callbacks };
}
async function fixture() {
  if (!globalThis.crypto) Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
  let actions = 0;
  let disconnected = false;
  let reply;
  const native = { onMessage: event(), onDisconnect: event(), postMessage: value => { reply?.(value); reply = null; }, disconnect: () => { disconnected = true; native.onDisconnect.fire(); } };
  const popupEvent = event();
  const tab = { id: 1, url: 'https://example.com/fixture' };
  globalThis.chrome = {
    action: { setBadgeText() {} },
    runtime: { id: 'test-extension', getURL: path => 'chrome-extension://test-extension/' + path, connectNative: () => native, onMessage: popupEvent },
    commands: { onCommand: event() },
    tabs: { query: async () => [tab], get: async () => tab, onRemoved: event(), onUpdated: event() },
    scripting: { executeScript: async ({ args }) => {
      if (args[0] === 'act') { actions++; return [{ result: { performed: true, requiresObservation: true } }]; }
      return [{ result: { snapshot: 's', elements: [{ element: '1', name: 'Fixture button' }] } }];
    } },
  };
  await import('./worker.mjs?test=' + crypto.randomUUID());
  const popup = (type, id) => new Promise(resolve => popupEvent.callbacks[0]({ type, id }, { id: 'test-extension', url: chrome.runtime.getURL('popup.html') }, resolve));
  const send = message => new Promise(resolve => { reply = resolve; native.onMessage.fire(message); });
  await popup('start');
  native.onMessage.fire({ event: 'ready', socket: '/private/test.sock' });
  await send({ method: 'observe', params: {} });
  return { popup, send, actions: () => actions, disconnected: () => disconnected, native };
}
const turn = () => new Promise(resolve => setImmediate(resolve));
test('mutation is not dispatched before exact, once-only popup approval', async () => {
  const f = await fixture();
  const action = f.send({ method: 'act', params: { action: 'click', snapshot: 's', element: '1' } });
  await turn();
  assert.equal(f.actions(), 0);
  const status = await f.popup('status');
  assert.equal(status.result.pending.preview.target, 'Fixture button');
  assert.match((await f.popup('approve', 'wrong-nonce')).error, /expired/);
  assert.equal(f.actions(), 0);
  await f.popup('approve', status.result.pending.id);
  assert.equal((await action).result.performed, true);
  assert.equal(f.actions(), 1);
  assert.match((await f.popup('approve', status.result.pending.id)).error, /expired/);
  await f.popup('stop');
});
test('Stop during approval revokes access without executing', async () => {
  const f = await fixture();
  void f.send({ method: 'act', params: { action: 'click', snapshot: 's', element: '1' } });
  await turn();
  const id = (await f.popup('status')).result.pending.id;
  await f.popup('stop');
  await turn();
  assert.equal(f.actions(), 0);
  assert.equal(f.disconnected(), true);
  assert.match((await f.popup('approve', id)).error, /expired/);
});
test('navigation revokes a pending grant and requires a new human share', async () => {
  const f = await fixture();
  void f.send({ method: 'act', params: { action: 'click', snapshot: 's', element: '1' } });
  await turn();
  chrome.tabs.onUpdated.fire(1, { status: 'loading' });
  await turn();
  assert.equal(f.actions(), 0);
  assert.equal(f.disconnected(), true);
  assert.equal((await f.popup('status')).result.origin, undefined);
});

test('browser capabilities distinguish supported actions from consent policy', async () => {
  const f = await fixture();
  const permissions = (await f.send({ method: 'permissions', params: {} })).result;
  assert.deepEqual(permissions.actions, ['click', 'fill', 'scroll']);
  assert.equal(permissions.screenshots, false);
  assert.match(permissions.approval, /human approval/);
  await f.popup('stop');
});
