#!/usr/bin/env node
// Opt-in, billed: a real agent tests a fixture web app in a real Chrome through computer use.
//   cargo build -p suneiro-core --bin suneiro-computer --example computer_smoke
//   node scripts/computer-smoke/run.mjs <claude|codex|opencode> [model] [--out dir] [--task file]
//     [--delay ms before answering] [--answer '#approve' | '#deny' | '#stop']
// This script plays the person: it shares the tab and answers each approval, printing the preview.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { launch, sleep, until } from './chrome.mjs';

const { values, positionals: [agent, model = '-'] } = parseArgs({ allowPositionals: true, options: { out: { type: 'string' }, task: { type: 'string' }, extension: { type: 'string' }, answer: { type: 'string', default: '#approve' }, delay: { type: 'string', default: '0' } } });
if (!agent) throw new Error('usage: run.mjs <claude|codex|opencode> [model] [--out dir] [--task file]');
const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(here, '../..');
const binary = join(root, 'target/debug/suneiro-computer');
const out = values.out && resolve(values.out);
if (out) mkdirSync(out, { recursive: true });
// Its own socket folder: several runs, and the user's own Suneiro, do not meet.
const runtime = mkdtempSync(join(tmpdir(), 'scu'));
const server = createServer((_, response) => { response.setHeader('content-type', 'text/html'); response.end(readFileSync(join(here, 'fixture.html'))); }).listen(0, '127.0.0.1');
await new Promise(done => server.once('listening', done));
const url = 'http://127.0.0.1:' + server.address().port + '/';
const chrome = await launch({ extension: values.extension ? resolve(values.extension) : join(root, 'extensions/chrome'), binary, env: { SUNEIRO_COMPUTER_RUNTIME_DIR: runtime } });
const log = [];
const note = entry => { log.push(entry); console.log(JSON.stringify(entry)); };
let exit = 1;
try {
  const page = await chrome.open(url);
  let popup = await chrome.popup(url);
  await popup.click('#start');
  await until(async () => (await popup.text()).includes('waiting for agent'), 'the shared tab');
  note({ shared: url });
  const child = spawn(join(root, 'target/debug/examples/computer_smoke'), [agent, model, values.task || join(here, 'task.md')], {
    env: { ...process.env, SUNEIRO_COMPUTER_SESSION: randomUUID(), SUNEIRO_COMPUTER_BINARY: binary, SUNEIRO_COMPUTER_RUNTIME_DIR: runtime },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  createInterface({ input: child.stdout }).on('line', line => { try { note(JSON.parse(line)); } catch { console.log(line); } });
  let code;
  child.once('exit', value => { code = value ?? 1; });
  for (let count = 0; code === undefined; await sleep(200)) {
    try {
      if (!await popup.evaluate('!document.querySelector("#review").hidden && !document.querySelector("#approve").disabled')) continue;
      note({ asked: await popup.evaluate('document.querySelector("#review").innerText'), answer: values.answer });
      if (out) await popup.screenshot(join(out, `${agent}-approval-${++count}.png`));
      await sleep(Number(values.delay));
      await popup.click(values.answer);
    } catch { popup = await chrome.popup(url).catch(() => popup); }
  }
  exit = code;
  note({ page: await page.text(), exit });
  if (out) {
    await page.screenshot(join(out, `${agent}-page.png`));
    writeFileSync(join(out, `${agent}.jsonl`), log.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  }
} finally { await chrome.close(); server.close(); rmSync(runtime, { recursive: true, force: true }); }
process.exit(exit);
