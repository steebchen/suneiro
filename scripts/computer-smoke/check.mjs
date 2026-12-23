#!/usr/bin/env node
// Real Chrome, real extension, real host, MCP server and app core; no model, no login, no cost.
//   cargo build -p suneiro-core --example computer_smoke && node --test scripts/computer-smoke/check.mjs
// Needs a desktop session: Chrome opens a window with a throwaway profile.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { launch, sleep, until } from './chrome.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(here, '../..');
const binary = join(root, 'target/debug/examples/computer_smoke');
const runtime = mkdtempSync(join(tmpdir(), 'scu'));
const env = { SUNEIRO_COMPUTER_RUNTIME_DIR: runtime };
const pages = {
  '/tasks': readFileSync(join(here, 'fixture.html'), 'utf8'),
  '/one': '<title>One</title><h1>Page one</h1><a href="/two">Next page</a><a href="OTHER">Elsewhere</a>',
  '/two': '<title>Two</title><h1>Page two</h1><p>You arrived</p>',
  '/form': '<title>Form</title><form action="/two"><input aria-label="Search" name="q"><select aria-label="Size"><option>Small</option><option>Large</option></select><button>Go</button></form><form action="OTHER"><input aria-label="Leaves" name="q"><button>Send away</button></form><input type="password" aria-label="Password">',
  '/live': '<title>Live</title><button onclick="document.title=\'clicked\'">Pay 1 euro</button><i id="spin"></i><script>setInterval(() => { spin.style.opacity = Math.random(); }, 50)</script>',
  '/enter': '<title>Enter</title><form action="/two"><input type="submit" name="delete" value="Delete all"><input type="submit" name="keep" value="Keep all"></form><a href="OTHER">Elsewhere</a><a href="/two" target="_blank">New tab</a><a href="/two" download>Report</a>',
  '/edit': '<title>Edit</title><form id="gone" action="OTHER"></form><form action="/two"><input aria-label="Name" name="name" value="Ann"><button form="gone">Delete user</button><button name="save" value="yes">Save</button></form><button form="late" name="publish" value="yes">Publish</button><form id="late" action="/one"><input aria-label="Title" name="title" value="News"><button>Draft</button></form>',
  '/around': '<title>Around</title><x-open><span role="button">Open card</span></x-open><x-closed><span role="button">Closed card</span></x-closed><x-label><span role="button">Label card</span></x-label><svg width="200" height="60"><a xlink:href="OTHER"><foreignObject width="200" height="60"><span role="button">Drawn</span></foreignObject></a></svg><form method="dialog" action="OTHER"><button formmethod="">Close</button></form><a href="/two" onmousedown="this.href=\'OTHER\'">Moving</a><script>for (const [name, mode, html] of [["x-open", "open", "<a href=OTHER><slot></slot></a>"], ["x-closed", "closed", "<a href=OTHER><slot></slot></a>"], ["x-label", "open", "<label><slot></slot><input type=checkbox></label>"]]) document.querySelector(name).attachShadow({ mode }).innerHTML = html;</script>',
  '/alert': '<title>Alert</title><button onpointerdown="alert(1)" onclick="document.title=\'clicked\'">Point</button><button onkeydown="alert(1)" onclick="document.title=\'clicked\'">Key</button><input id="amount" aria-label="Amount" onblur="alert(1)"><button onclick="document.title=\'clicked\'">Leave</button>',
  '/pay': '<title>Pay</title><input id="amount" aria-label="Amount" value="10"><button onclick="document.title=\'paid \' + amount.value">Pay</button>',
  '/menu': '<title>Menu</title><button id="b">Options</button><div id="m"></div><script>b.addEventListener("pointerdown", () => { m.innerHTML = "<div role=menuitem>Archive</div>"; })</script>',
};
let chrome, server, other, origin;
let app;
const listen = handler => new Promise(done => { const it = createServer(handler).listen(0, '127.0.0.1', () => done(it)); });

/** The app core with one chat whose switch is on; its scripted agent makes the tool calls. */
function startApp() {
  const child = spawn(binary, ['--tools'], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
  let answer = null;
  const it = { status: null, say: line => child.stdin.write(line + '\n'), close: () => child.kill() };
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line);
    if ('status' in message) it.status = message.status;
    if ('reply' in message) { answer?.(message.reply); answer = null; }
  });
  it.call = async (name, args = {}) => {
    const reply = new Promise(done => { answer = done; });
    it.say(JSON.stringify({ name: 'suneiro_computer_' + name, arguments: args }));
    const text = await reply;
    return text.startsWith('{') ? JSON.parse(text) : { error: text };
  };
  return it;
}
/** Opens `path` and shares it through the real toolbar button and popup. */
async function share(path) {
  await chrome.closePopup();
  const page = await chrome.open(origin + path);
  const popup = await chrome.popup(origin + path);
  if (await popup.evaluate('!document.querySelector("#stop").hidden')) await popup.click('#stop');
  await until(() => !app.status?.origin, 'the last share to end');
  await until(() => popup.evaluate('!document.querySelector("#idle").hidden'), 'the share button');
  await popup.click('#start');
  await until(() => app.status?.origin === origin, 'the share');
  await until(async () => (await popup.text()).includes('Test the task app'), 'the chat name');
  return { page, popup, mcp: app };
}
const handle = (observation, name) => { const found = observation.elements?.find(item => item.name === name && item.element); assert.ok(found, name + ' in ' + JSON.stringify(observation)); return found.element; };
const waiting = async popup => { let live = popup; await until(async () => { try { return await live.evaluate('!document.querySelector("#review").hidden && !document.querySelector("#approve").disabled'); } catch { const target = await chrome.findPopup(); if (target) live = await chrome.popup(origin); return false; } }, 'the approval'); return live; };
const withdrawn = () => until(async () => { try { return await (await chrome.popup(origin)).evaluate('document.querySelector("#review").hidden'); } catch { return false; } }, 'the approval to go');
async function act({ mcp, popup }, args, answer = '#approve') {
  const result = mcp.call('act', args);
  const live = await Promise.race([waiting(popup), result.then(() => null)]);
  if (!live) return { ...await result, asked: null };
  const asked = await live.evaluate('document.querySelector("#review").innerText');
  await live.click(answer);
  return { ...await result, asked };
}

before(async () => {
  other = await listen((_, response) => response.end('other'));
  const elsewhere = 'http://127.0.0.1:' + other.address().port + '/';
  server = await listen((request, response) => { response.setHeader('content-type', 'text/html'); response.end((pages[new URL(request.url, 'http://x').pathname] ?? '').replaceAll('OTHER', elsewhere)); });
  origin = 'http://127.0.0.1:' + server.address().port;
  app = startApp();
  await until(() => app.status, 'the app');
  chrome = await launch({ extension: process.env.EXTENSION || join(root, 'extensions/chrome'), binary, env });
});
after(async () => { app?.close(); await chrome?.close(); server?.close(); other?.close(); rmSync(runtime, { recursive: true, force: true }); });

test('a task app can be driven and read, one approval per action', async () => {
  const share1 = await share('/tasks');
  const { mcp, page } = share1;
  let seen = await mcp.call('observe');
  assert.ok(seen.elements.some(item => item.name === 'Write release notes'), JSON.stringify(seen));
  assert.ok(seen.elements.some(item => item.name === '1 tasks, 0 completed'), JSON.stringify(seen));
  const filled = await act(share1, { action: 'fill', snapshot: seen.snapshot, element: handle(seen, 'New task'), text: 'Buy milk' });
  assert.equal(filled.performed, true, JSON.stringify(filled));
  assert.match(filled.asked, /Buy milk/);
  seen = await mcp.call('observe');
  // Without this an agent cannot tell that typing worked (Codex gave up on it).
  assert.equal(seen.elements.find(item => item.name === 'New task').typed, 'Buy milk');
  await page.evaluate('title.value = "private words"');
  seen = await mcp.call('observe');
  assert.equal(seen.elements.find(item => item.name === 'New task').filled, true);
  assert.doesNotMatch(JSON.stringify(seen), /private words/);
  await page.evaluate('title.value = "Buy milk"');
  seen = await mcp.call('observe');
  assert.equal((await act(share1, { action: 'press', snapshot: seen.snapshot, element: handle(seen, 'New task'), key: 'Enter' })).performed, true);
  seen = await mcp.call('observe');
  assert.equal((await act(share1, { action: 'click', snapshot: seen.snapshot, element: handle(seen, 'Complete Buy milk') })).performed, true);
  assert.match(await page.text(), /2 tasks, 1 completed/);
});

test('the approval opens by itself when the popup is closed', async () => {
  const shared = await share('/live');
  const seen = await shared.mcp.call('observe');
  await chrome.closePopup();
  const result = shared.mcp.call('act', { action: 'click', snapshot: seen.snapshot, element: handle(seen, 'Pay 1 euro') });
  await until(chrome.findPopup, 'the approval popup');
  await (await waiting(await chrome.popup(origin))).click('#approve');
  assert.equal((await result).performed, true);
});

test('an unanswered approval expires on time, nothing runs, and the share survives', async () => {
  const shared = await share('/live');
  const seen = await shared.mcp.call('observe');
  const start = Date.now();
  const result = await shared.mcp.call('act', { action: 'click', snapshot: seen.snapshot, element: handle(seen, 'Pay 1 euro') });
  assert.match(result.error, /Nobody approved/);
  const took = Date.now() - start;
  assert.ok(took >= 44000 && took < 55000, 'expired after ' + took + 'ms');
  assert.equal(await shared.page.evaluate('document.title'), 'Live');
  assert.equal((await shared.mcp.call('observe')).title, 'Live');
});

test('nothing happens before approval, and Stop during an approval prevents it', async () => {
  const shared = await share('/live');
  const seen = await shared.mcp.call('observe');
  const result = shared.mcp.call('act', { action: 'click', snapshot: seen.snapshot, element: handle(seen, 'Pay 1 euro') });
  const popup = await waiting(shared.popup);
  await popup.click('#stop');
  assert.match((await result).error, /Stopped by user/);
  await sleep(300);
  assert.equal(await shared.page.evaluate('document.title'), 'Live');
  assert.match((await shared.mcp.call('observe')).error, /share/);
});

test('stopping the agent, or turning Chrome off in the app, prevents a waiting action', async () => {
  for (const how of ['cancel', 'off']) {
    const shared = await share('/live');
    const seen = await shared.mcp.call('observe');
    void shared.mcp.call('act', { action: 'click', snapshot: seen.snapshot, element: handle(seen, 'Pay 1 euro') });
    await waiting(shared.popup);
    await until(() => app.status?.phase === 'approval', 'the app to show the approval');
    app.say(how);
    await until(() => (how === 'off' ? app.status === null : app.status?.phase === 'waiting'), 'the app to stop');
    await withdrawn();
    let said = '';
    await until(async () => { said = await (await chrome.popup(origin)).text().catch(() => ''); return /Sharing ended in Suneiro/.test(said); }, 'Chrome to say so', 8000).catch(error => assert.fail(error.message + ': ' + said));
    await sleep(300);
    assert.equal(await shared.page.evaluate('document.title'), 'Live');
  }
  // With the switch off, a tab can't be shared at all.
  await chrome.closePopup();
  await chrome.open(origin + '/one');
  const popup = await chrome.popup(origin + '/one');
  await popup.click('#start');
  await until(async () => /turn on Chrome in a chat/.test(await popup.text()), 'the refusal');
  app.say('on');
  await until(() => app.status, 'the switch');
});

test('a declined action does not run and the tab stays shared', async () => {
  const shared = await share('/live');
  const seen = await shared.mcp.call('observe');
  const declined = await act(shared, { action: 'click', snapshot: seen.snapshot, element: handle(seen, 'Pay 1 euro') }, '#deny');
  assert.match(declined.error, /declined/);
  assert.equal(await shared.page.evaluate('document.title'), 'Live');
  assert.equal((await shared.mcp.call('observe')).title, 'Live');
});

test('a page that changes during the approval withdraws it; cosmetic changes do not', async () => {
  const shared = await share('/live');
  const seen = await shared.mcp.call('observe');
  const result = shared.mcp.call('act', { action: 'click', snapshot: seen.snapshot, element: handle(seen, 'Pay 1 euro') });
  await waiting(shared.popup);
  await shared.page.evaluate('document.querySelector("button").textContent = "Pay 1000 euro"');
  assert.match((await result).error, /changed/);
  await withdrawn();
  assert.equal(await shared.page.evaluate('document.title'), 'Live');
  const again = await shared.mcp.call('observe');
  assert.equal((await act(shared, { action: 'click', snapshot: again.snapshot, element: handle(again, 'Pay 1000 euro') })).performed, true);
  assert.equal(await shared.page.evaluate('document.title'), 'clicked');
});

test('the grant survives a same-origin page load and ends on another origin', async () => {
  const shared = await share('/one');
  let seen = await shared.mcp.call('observe');
  const refused = await act(shared, { action: 'click', snapshot: seen.snapshot, element: handle(seen, 'Elsewhere') });
  assert.equal(refused.asked, null);
  assert.match(refused.error, /leaves/);
  const clicked = await act(shared, { action: 'click', snapshot: seen.snapshot, element: handle(seen, 'Next page') });
  assert.ok(clicked.performed || /outcome is unknown/.test(clicked.error), JSON.stringify(clicked));
  seen = await shared.mcp.call('observe');
  assert.equal(seen.path, '/two', JSON.stringify(seen));
  assert.ok(seen.elements.some(item => item.name === 'You arrived'));
  await shared.page.send('Page.navigate', { url: 'http://127.0.0.1:' + other.address().port + '/' });
  await sleep(500);
  assert.match((await shared.mcp.call('observe')).error, /share/);
});

test('forms: Enter submits, options can be chosen, other origins and passwords are off limits', async () => {
  const shared = await share('/form');
  let seen = await shared.mcp.call('observe');
  assert.ok(!seen.elements.some(item => item.name === 'Password'));
  for (const args of [{ action: 'click', element: handle(seen, 'Send away') }, { action: 'press', key: 'Enter', element: handle(seen, 'Leaves') }]) {
    const refused = await act(shared, { snapshot: seen.snapshot, ...args });
    assert.equal(refused.asked, null);
    assert.match(refused.error, /another origin/);
  }
  assert.equal((await act(shared, { action: 'select', snapshot: seen.snapshot, element: handle(seen, 'Size'), option: 'Large' })).performed, true);
  seen = await shared.mcp.call('observe');
  assert.equal(seen.elements.find(item => item.name === 'Size').selected, 'Large');
  const sent = await act(shared, { action: 'press', snapshot: seen.snapshot, element: handle(seen, 'Search'), key: 'Enter' });
  assert.match(sent.asked, /Sends a form to\s+GET http/);
  assert.equal((await shared.mcp.call('observe')).path, '/two');
});

test('menus that open on pointer events work', async () => {
  const shared = await share('/menu');
  const seen = await shared.mcp.call('observe');
  assert.equal((await act(shared, { action: 'click', snapshot: seen.snapshot, element: handle(seen, 'Options') })).performed, true);
  handle(await shared.mcp.call('observe'), 'Archive');
});

test('Enter on a button or link does what the question said, under the rules of a click', async () => {
  const shared = await share('/enter');
  let seen = await shared.mcp.call('observe');
  for (const [name, why] of [['Elsewhere', /leaves/], ['New tab', /leaves/], ['Report', /File transfer/]]) {
    const refused = await act(shared, { action: 'press', snapshot: seen.snapshot, element: handle(seen, name), key: 'Enter' });
    assert.equal(refused.asked, null, name);
    assert.match(refused.error, why);
  }
  const sent = await act(shared, { action: 'press', snapshot: seen.snapshot, element: handle(seen, 'Keep all'), key: 'Enter' });
  assert.match(sent.asked, /Keep all/);
  await until(() => shared.page.evaluate('location.search === "?keep=Keep+all"').catch(() => false), 'the form to be sent');
});

test('a value the page changes without touching the DOM is noticed', async () => {
  const shared = await share('/pay');
  const seen = await shared.mcp.call('observe');
  await shared.page.evaluate('amount.value = "9999"');
  const refused = await act(shared, { action: 'click', snapshot: seen.snapshot, element: handle(seen, 'Pay') });
  assert.equal(refused.asked, null);
  assert.match(refused.error, /changed/);
  assert.equal(await shared.page.evaluate('document.title'), 'Pay');
});

test('Enter in a field sends the form the question names, also with buttons of other forms around', async () => {
  for (const [field, asks, sent] of [['Name', '/two', '/two?name=Ann&save=yes'], ['Title', '/one', '/one?publish=yes&title=News']]) {
    const shared = await share('/edit');
    const seen = await shared.mcp.call('observe');
    const done = await act(shared, { action: 'press', snapshot: seen.snapshot, element: handle(seen, field), key: 'Enter' });
    assert.ok(done.asked?.includes('GET ' + origin + asks), done.asked ?? done.error);
    await until(() => shared.page.evaluate('location.pathname !== "/edit"').catch(() => false), 'the form to be sent');
    assert.equal(await shared.page.evaluate('location.href'), origin + sent);
  }
});

test('links around a control are seen inside web components and SVG, and followed only where they were allowed to lead', async () => {
  const shared = await share('/around');
  let seen = await shared.mcp.call('observe');
  for (const [name, why] of [['Open card', /leaves/], ['Closed card', /leaves/], ['Label card', /labels/], ['Drawn', /leaves/], ['Close', /another origin/]]) {
    const refused = await act(shared, { action: 'click', snapshot: seen.snapshot, element: handle(seen, name) });
    assert.equal(refused.asked, null, name);
    assert.match(refused.error, why, name);
  }
  const moved = await act(shared, { action: 'click', snapshot: seen.snapshot, element: handle(seen, 'Moving') });
  assert.match(moved.asked, /\/two/);
  assert.match(moved.error, /leads/);
  await sleep(500);
  assert.equal(await shared.page.evaluate('location.pathname'), '/around');
});

test('a page that opens a dialog during an allowed action does not get the click later', async () => {
  for (const [name, args] of [['Point', { action: 'click' }], ['Key', { action: 'press', key: 'Enter' }], ['Leave', { action: 'click' }]]) {
    const shared = await share('/alert');
    await shared.page.send('Page.enable');
    await shared.page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    if (name === 'Leave') await shared.page.evaluate('amount.focus()');
    const seen = await shared.mcp.call('observe');
    const result = shared.mcp.call('act', { ...args, snapshot: seen.snapshot, element: handle(seen, name) });
    const popup = await waiting(shared.popup);
    await popup.click('#approve');
    await sleep(3000);
    await shared.page.send('Page.handleJavaScriptDialog', { accept: true });
    assert.match((await result).error, /partway/, name);
    await sleep(500);
    assert.equal(await shared.page.evaluate('document.title'), 'Alert', name);
  }
});

test('an action allowed while the page is busy never runs later, after Stop or without it', async () => {
  for (const stop of [true, false]) {
    const shared = await share('/live');
    const seen = await shared.mcp.call('observe');
    const result = shared.mcp.call('act', { action: 'click', snapshot: seen.snapshot, element: handle(seen, 'Pay 1 euro') });
    const popup = await waiting(shared.popup);
    await shared.page.evaluate('void setTimeout(() => { for (const end = Date.now() + 6000; Date.now() < end;); }, 0)');
    await sleep(300);
    await popup.click('#approve');
    await sleep(500);
    if (stop) await popup.click('#stop');
    assert.match((await result).error, stop ? /./ : /too late/);
    // Answers only once the page is free again; the script Chrome kept has had its turn by then.
    await shared.page.evaluate('1');
    await sleep(1000);
    assert.equal(await shared.page.evaluate('document.title'), 'Live');
  }
});
