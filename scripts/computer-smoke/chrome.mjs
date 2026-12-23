// Real, branded Chrome with a throwaway profile, driven over the DevTools pipe. The extension is
// loaded unpacked and its toolbar button is really triggered, so activeTab, the popup, native
// messaging and the socket are the ones users get. Never touches the user's own Chrome profile.
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOST = 'com.suneiro.computer_use';
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function until(check, what, ms = 30000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    const value = await check();
    if (value) return value;
  }
  throw new Error('Timed out waiting for ' + what);
}

export async function launch({ extension, binary, env = {}, args = [], exe = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' }) {
  const profile = mkdtempSync(join(tmpdir(), 'sncu-chrome-'));
  const child = spawn(exe, ['--user-data-dir=' + profile, '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', '--no-first-run', '--no-default-browser-check', '--disable-sync', '--window-size=1280,860', ...args, 'about:blank'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  let next = 0, buffer = '';
  const waiting = new Map();
  child.stdio[3].on('error', () => {});
  child.stdio[4].on('data', data => {
    buffer += data;
    for (let end; (end = buffer.indexOf('\0')) >= 0;) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      const wait = waiting.get(message.id);
      if (!wait) continue;
      waiting.delete(message.id);
      if (message.error) wait.reject(new Error(wait.method + ': ' + message.error.message));
      else wait.resolve(message.result);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++next;
    waiting.set(id, { method, resolve, reject });
    child.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
  const targets = async type => (await send('Target.getTargets', { filter: [{ type }] })).targetInfos;
  const evaluate = async (session, expression) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, session);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };
  const attach = async targetId => (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  const view = async targetId => {
    const session = await attach(targetId);
    // A new target starts on an empty document that also reports "complete".
    await until(() => evaluate(session, 'location.href !== "about:blank" && document.readyState === "complete"').catch(() => false), 'page load');
    return {
      targetId,
      session,
      evaluate: expression => evaluate(session, expression),
      text: () => evaluate(session, 'document.body.innerText'),
      click: selector => evaluate(session, `document.querySelector(${JSON.stringify(selector)}).click()`),
      send: (method, params) => send(method, params, session),
      screenshot: async file => writeFileSync(file, Buffer.from((await send('Page.captureScreenshot', {}, session)).data, 'base64')),
    };
  };
  const open = async url => view((await send('Target.createTarget', { url })).targetId);
  const { id } = await send('Extensions.loadUnpacked', { path: extension });
  const hosts = join(profile, 'NativeMessagingHosts');
  mkdirSync(hosts, { recursive: true });
  writeFileSync(join(hosts, HOST + '.json'), JSON.stringify({ name: HOST, description: 'smoke', path: binary, type: 'stdio', allowed_origins: ['chrome-extension://' + id + '/'] }));
  const findPopup = async () => (await targets('page')).find(target => target.url === 'chrome-extension://' + id + '/popup.html');
  /** Clicks the toolbar button on `url`'s tab (which is what grants activeTab) and returns the popup. */
  const popup = async url => {
    if (!await findPopup()) {
      const tab = (await targets('tab')).find(target => target.url.startsWith(url));
      await send('Extensions.triggerAction', { id, targetId: tab.targetId });
    }
    return view((await until(findPopup, 'the popup')).targetId);
  };
  const closePopup = async () => {
    const target = await findPopup();
    if (target) await send('Target.closeTarget', { targetId: target.targetId }).catch(() => {});
    await until(async () => !await findPopup(), 'the popup to close');
  };
  const close = async () => {
    const exited = new Promise(resolve => child.once('exit', resolve));
    send('Browser.close').catch(() => {});
    if (await Promise.race([exited.then(() => false), sleep(4000).then(() => true)])) { child.kill('SIGKILL'); await exited; }
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  return { send, attach, evaluate, targets, open, popup, findPopup, closePopup, close, id, profile };
}
