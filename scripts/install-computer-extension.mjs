#!/usr/bin/env node
// Registers only a host manifest; never edits Chrome profiles or enables extensions.
import { access, mkdir, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { parseArgs } from 'node:util';
export function hostManifest(extensionId, binary) {
  if (!/^[a-p]{32}$/.test(extensionId || '')) throw new Error('Chrome extension ID must be 32 characters a-p');
  if (!isAbsolute(binary || '') || /[\x00-\x1f]/.test(binary)) throw new Error('Absolute binary path required');
  return { name: 'com.suneiro.computer_use', description: 'Suneiro opt-in local computer-use bridge', path: binary, type: 'stdio', allowed_origins: ['chrome-extension://' + extensionId + '/'] };
}
export async function install(args) {
  const { values } = parseArgs({ args, options: { 'extension-id': { type: 'string' }, binary: { type: 'string' }, 'dry-run': { type: 'boolean', default: false } } });
  const manifest = hostManifest(values['extension-id'], values.binary);
  if (values['dry-run']) return JSON.stringify(manifest, null, 2);
  if (process.platform !== 'darwin') throw new Error('MVP host installer currently supports macOS Chrome only');
  await access(values.binary, constants.X_OK);
  const directory = join(homedir(), 'Library/Application Support/Google/Chrome/NativeMessagingHosts');
  await mkdir(directory, { recursive: true });
  const path = join(directory, manifest.name + '.json');
  // Never overwrite an existing host registration silently.
  await writeFile(path, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return path;
}
if (process.argv[1] && import.meta.url === new URL('file://' + process.argv[1]).href) {
  install(process.argv.slice(2)).then(console.log).catch(error => { console.error(error.message); process.exitCode = 1; });
}
