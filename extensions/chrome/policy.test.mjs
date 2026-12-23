import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webOrigin, validateAction, clean, preview } from './policy.mjs';
import { readFile } from 'node:fs/promises';
import { files, manifest as packaged } from '../../scripts/package-extension.mjs';
test('only explicit HTTP(S) origins, never internal browser pages or credential URLs', () => {
  assert.equal(webOrigin('https://example.com/path?q=1'), 'https://example.com');
  assert.equal(webOrigin('http://localhost:1420'), 'http://localhost:1420');
  for (const url of ['file:///secret', 'chrome://settings', 'javascript:alert(1)', 'https://user:secret@example.com']) assert.throws(() => webOrigin(url));
});
test('strict actions exclude arbitrary execution and malformed/oversized input', () => {
  assert.deepEqual(validateAction({ action: 'click', snapshot: 'fresh', element: '1' }), { action: 'click', snapshot: 'fresh', element: '1' });
  for (const action of [null, { action: 'eval', script: 'bad' }, { action: 'click', snapshot: '', element: '1' }, { action: 'click', snapshot: 's', element: '1', script: 'bad' }, { action: 'scroll', snapshot: 's', direction: 'sideways' }, { action: 'fill', snapshot: 's', element: '1', text: 'é'.repeat(8193) }]) assert.throws(() => validateAction(action));
  // The limit counts characters like the MCP schema and Rust, not UTF-8 bytes.
  assert.equal(validateAction({ action: 'fill', snapshot: 's', element: '1', text: 'é'.repeat(8192) }).text.length, 8192);
});
test('select and press take exactly their own fields', () => {
  assert.equal(validateAction({ action: 'press', snapshot: 's', element: '1', key: 'Enter' }).key, 'Enter');
  assert.throws(() => validateAction({ action: 'press', snapshot: 's', element: '1', key: 'F5' }), /Enter and Escape/);
  assert.throws(() => validateAction({ action: 'select', snapshot: 's', element: '1' }), /Invalid action/);
  assert.equal(preview({ action: 'select', option: 'Large' }, {}, 'https://example.com').option, 'Large');
});
test('preview text is sanitized, truncated and keeps page fields separate', () => {
  assert.equal(clean('a\u202eb\nc\u0000d'), 'a b c d');
  assert.equal(clean('x'.repeat(500), 10), 'x'.repeat(10) + '…');
  const shown = preview({ action: 'fill', snapshot: 's', element: '1', text: 'hi\u202e' }, { element: { tag: 'input', ariaLabel: 'Cancel', text: 'Pay', form: { action: 'https://example.com/pay', method: 'post', target: '', submits: false }, evil: 'x' } }, 'https://example.com');
  assert.deepEqual(shown, { action: 'fill', origin: 'https://example.com', text: 'hi', textLength: 3, element: { tag: 'input', text: 'Pay', ariaLabel: 'Cancel', form: { action: 'https://example.com/pay', method: 'post', target: '', submits: false } } });
});
test('extension has no blanket host access, page messaging or debugger permission', async () => {
  const manifest = JSON.parse(await readFile(new URL('./manifest.json', import.meta.url)));
  // storage: storage.session only, so a restarted worker reports a lost share instead of resuming.
  assert.deepEqual(manifest.permissions, ['activeTab', 'scripting', 'nativeMessaging', 'storage']);
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.content_scripts, undefined);
});
test('the store package holds what runs, nothing else, and every file the manifest and popup name', async () => {
  assert.deepEqual(files().sort(), ['dom.mjs', 'icons', 'manifest.json', 'policy.mjs', 'popup.css', 'popup.html', 'popup.mjs', 'worker.mjs']);
  const manifest = packaged();
  assert.equal(manifest.key, undefined);
  for (const icon of Object.values(manifest.icons)) await readFile(new URL('./' + icon, import.meta.url));
  // Nothing is loaded from elsewhere.
  for (const name of files().filter(name => /\.(mjs|html|css)$/.test(name))) {
    const text = (await readFile(new URL('./' + name, import.meta.url), 'utf8')).replaceAll('http://www.w3.org/2000/svg', '');
    assert.doesNotMatch(text, /(?:src|href|from|import|fetch|url)\W{1,3}https?:/, name);
  }
});
