import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webOrigin, validateAction } from './policy.mjs';
import { hostManifest } from '../../scripts/install-computer-extension.mjs';
import { readFile } from 'node:fs/promises';
test('only explicit HTTP(S) origins, never internal browser pages or credential URLs', () => {
  assert.equal(webOrigin('https://example.com/path?q=1'), 'https://example.com');
  assert.equal(webOrigin('http://localhost:1420'), 'http://localhost:1420');
  for (const url of ['file:///secret', 'chrome://settings', 'javascript:alert(1)', 'https://user:secret@example.com']) assert.throws(() => webOrigin(url));
});
test('strict actions exclude arbitrary execution and malformed/oversized input', () => {
  assert.deepEqual(validateAction({ action: 'click', snapshot: 'fresh', element: '1' }), { action: 'click', snapshot: 'fresh', element: '1' });
  for (const action of [null, { action: 'eval', script: 'bad' }, { action: 'click', snapshot: '', element: '1' }, { action: 'click', snapshot: 's', element: '1', script: 'bad' }, { action: 'scroll', snapshot: 's', direction: 'sideways' }, { action: 'fill', snapshot: 's', element: '1', text: 'é'.repeat(4097) }]) assert.throws(() => validateAction(action));
});
test('native host is restricted to one extension and an absolute binary', () => {
  const manifest = hostManifest('a'.repeat(32), '/tmp/suneiro-computer');
  assert.deepEqual(manifest.allowed_origins, ['chrome-extension://' + 'a'.repeat(32) + '/']);
  for (const id of ['*', 'abc', 'q'.repeat(32), 'a'.repeat(32) + '/']) assert.throws(() => hostManifest(id, '/tmp/bin'));
  assert.throws(() => hostManifest('a'.repeat(32), 'relative'));
});
test('extension has no blanket host access, page messaging or debugger permission', async () => {
  const manifest = JSON.parse(await readFile(new URL('./manifest.json', import.meta.url)));
  assert.deepEqual(manifest.permissions, ['activeTab', 'scripting', 'nativeMessaging']);
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.content_scripts, undefined);
});
