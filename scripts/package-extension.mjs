#!/usr/bin/env node
// Zips extensions/chrome for the Chrome Web Store: only what runs, without the development `key`
// (the store gives the extension its own id).   node scripts/package-extension.mjs <out.zip>
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../extensions/chrome/', import.meta.url));
export const files = () => readdirSync(source).filter(name => !name.endsWith('.test.mjs') && name !== 'package.json' && !name.startsWith('.'));
export function manifest() {
  const { key, ...rest } = JSON.parse(readFileSync(join(source, 'manifest.json'), 'utf8'));
  return rest;
}
export function pack(out) {
  const folder = mkdtempSync(join(tmpdir(), 'suneiro-extension-'));
  try {
    for (const name of files()) cpSync(join(source, name), join(folder, name), { recursive: true });
    writeFileSync(join(folder, 'manifest.json'), JSON.stringify(manifest(), null, 2) + '\n');
    mkdirSync(dirname(out), { recursive: true });
    rmSync(out, { force: true });
    execFileSync('zip', ['-qrX', out, '.'], { cwd: folder });
  } finally { rmSync(folder, { recursive: true, force: true }); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw new Error('usage: package-extension.mjs <out.zip>');
  pack(resolve(process.argv[2]));
}
