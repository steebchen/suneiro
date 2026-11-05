import { test } from 'node:test';
import assert from 'node:assert/strict';
import { driveDocument } from './dom.mjs';
import { webcrypto } from "node:crypto";

function fixture() {
    if (!globalThis.crypto) Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
  const field = { tagName: 'INPUT', type: 'text', name: 'query', id: 'query', autocomplete: '', isConnected: true, disabled: false, innerText: '', getAttribute: () => null, getBoundingClientRect: () => ({ width: 10, height: 10 }), matches: value => value === 'input,textarea', dispatchEvent() {} };
  const password = { ...field, type: 'password', name: 'password' };
  globalThis.location = { origin: 'https://example.com' };
  globalThis.document = { title: 'Fixture', documentElement: {}, querySelectorAll: () => [field, password] };
  globalThis.getComputedStyle = () => ({ visibility: 'visible', display: 'block' });
  let changed = false;
  globalThis.MutationObserver = class { observe() {} disconnect() {} takeRecords() { const result = changed ? [{}] : []; changed = false; return result; } };
  globalThis.HTMLInputElement = class {};
  globalThis.HTMLTextAreaElement = class {};
  Object.defineProperty(HTMLInputElement.prototype, 'value', { set(value) { this.value = value; } });
  delete globalThis.__suneiroComputerMvp;
  return { field, change: () => { changed = true; } };
}
test('protected fields are excluded; origin and stale handles fail closed', () => {
  fixture();
  const observation = driveDocument('observe', {}, 'scope', 'https://example.com');
  assert.equal(observation.elements.length, 1);
  assert.throws(() => driveDocument('observe', {}, 'scope', 'https://evil.com'), /Origin/);
  assert.throws(() => driveDocument('act', { action: 'fill', snapshot: 'old', element: '1', text: 'safe' }, 'scope', 'https://example.com'), /Stale/);
});
test('one action consumes snapshot and DOM mutation requires re-observation', () => {
  const f = fixture();
  let observation = driveDocument('observe', {}, 'scope', 'https://example.com');
  f.change();
  assert.throws(() => driveDocument('act', { action: 'fill', snapshot: observation.snapshot, element: '1', text: 'x' }, 'scope', 'https://example.com'), /Stale/);
  observation = driveDocument('observe', {}, 'scope', 'https://example.com');
  assert.equal(driveDocument('act', { action: 'fill', snapshot: observation.snapshot, element: '1', text: 'safe' }, 'scope', 'https://example.com').performed, true);
  assert.equal(f.field.value, 'safe');
  assert.throws(() => driveDocument('act', { action: 'fill', snapshot: observation.snapshot, element: '1', text: 'again' }, 'scope', 'https://example.com'), /Stale/);
});
test('a field becoming protected after observation is rejected', () => {
  const f = fixture();
  const observation = driveDocument('observe', {}, 'scope', 'https://example.com');
  f.field.type = 'password';
  assert.throws(() => driveDocument('act', { action: 'fill', snapshot: observation.snapshot, element: '1', text: 'secret' }, 'scope', 'https://example.com'), /protected/);
});
