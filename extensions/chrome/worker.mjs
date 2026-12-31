import { clean, webOrigin, validateAction, preview } from './policy.mjs';
import { driveDocument } from './dom.mjs';
// Captured once so a module instance only ever talks to the API it was loaded with.
const browser = globalThis.chrome;
const HOST = 'com.suneiro.computer_use';
const SAVED = 'share';
export const APPROVAL_MS = 45000;
// The agent side gives up 55s after its request, so nothing may start later than this.
const LATEST_MS = 50000;
// How long the page may take after Allow. A script already sent can't be taken back, so this is also
// the longest an action can still happen after Stop.
const ACT_MS = 2000;
const RECHECK_MS = 500;
const POPUP_MS = 1200;
const LOAD_MS = 10000;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
// Driver protocol (shared with the Rust MCP server and the Swift helper): one request at a time,
// answered by {result} or {error, recoverable}. Recoverable errors keep the grant; anything else
// stops it. An open native-messaging port keeps the MV3 service worker alive (Chrome 105+); if
// the worker still dies, the port closes, the MCP side sees EOF, and the restarted worker reports
// the lost share from storage.session instead of resuming it.
class DriverError extends Error {
  constructor(message, recoverable) { super(message); this.recoverable = recoverable; }
}
const retry = message => new DriverError(message, true);
const fatal = message => new DriverError(message, false);
let port, grant, pending, chat, observation, notice, ready = false, busy = false, agentSeen = false, loading = false, acted = false;
let epoch = 0, popupSeen = 0;
function badge(text) { void browser.action.setBadgeText({ text }); }
function remember(value) {
  const area = browser.storage?.session;
  void (value ? area?.set({ [SAVED]: value }) : area?.remove(SAVED))?.catch?.(() => {});
}
const restored = Promise.resolve(browser.storage?.session?.get(SAVED)).then(saved => {
  if (saved?.[SAVED]) { notice = 'The extension restarted, so sharing stopped. Nothing resumes automatically; share the tab again.'; remember(null); }
}).catch(() => {});
function stop(reason = 'Stopped by user') {
  epoch++;
  const previousGrant = grant;
  // Tell the agent why its waiting action will never happen; the port closes right after.
  // The port may be what just closed, and then posting throws: revoking must go on.
  if (pending) try { port?.postMessage({ error: reason + '; no action executed', recoverable: false }); } catch {}
  takePending()?.reject(fatal(reason));
  grant = null;
  observation = null;
  chat = null;
  ready = busy = agentSeen = loading = acted = false;
  if (previousGrant) notice = reason;
  const previous = port;
  port = null;
  previous?.disconnect();
  badge('');
  remember(null);
}
/** Takes the waiting question off the screen; whoever calls this answers it. */
function takePending() {
  const action = pending;
  pending = null;
  if (action?.window !== undefined) void Promise.resolve(browser.windows.remove(action.window)).catch(() => {});
  return action;
}
/** The popup opens under the toolbar button. While its window is in the background Chrome refuses, or never shows it: use a small window then. */
async function showApproval(action) {
  const asked = Date.now();
  // An open popup asks for the status twice a second and shows this by itself.
  if (asked - popupSeen < POPUP_MS) { await pause(700); if (pending !== action || popupSeen > asked) return; }
  const refused = await Promise.race([Promise.resolve().then(() => browser.action.openPopup()).then(() => pause(POPUP_MS), () => true), pause(POPUP_MS)]);
  if (pending !== action || (!refused && popupSeen > asked)) return;
  const created = await browser.windows?.create({ url: browser.runtime.getURL('popup.html'), type: 'popup', width: 420, height: 640, focused: true });
  if (!created) return;
  action.window = created.id;
  if (pending !== action) await browser.windows.remove(created.id);
}
function check(generation) {
  if (!grant || generation !== epoch) throw fatal('Grant revoked; share the tab again');
}
/** The page is no longer the one that was observed: forget its handles and withdraw a waiting approval. */
function invalidate(reason) {
  observation = null;
  const action = takePending();
  if (!action) return;
  badge('ON');
  action.reject(retry(reason));
}
const SETTLE_MS = 250;
/** An action may start a page load or a render shortly after it returns: look at the result, not the past. */
async function loaded(generation) {
  if (acted) { acted = false; await pause(SETTLE_MS); check(generation); }
  for (const end = Date.now() + LOAD_MS; loading && Date.now() < end;) { await pause(100); check(generation); }
}
async function documentCall(method, params, generation, attempt = 0) {
  check(generation);
  if (method === 'observe') await loaded(generation);
  const target = grant;
  const tab = await browser.tabs.get(target.tabId).catch(() => null);
  check(generation);
  if (!tab) throw fatal('Tab closed');
  let tabOrigin = null;
  try { tabOrigin = webOrigin(tab.url); } catch {}
  if (tabOrigin !== target.origin) throw fatal('Origin changed; share the tab again');
  // Pinned to the observed document: a navigation, bfcache swap or replacement makes this fail.
  // Chrome keeps activeTab across same-origin navigations only, so another origin fails too.
  const where = target.documentId ? { tabId: target.tabId, documentIds: [target.documentId] } : { tabId: target.tabId };
  let rows;
  try {
    rows = await browser.scripting.executeScript({ target: where, func: driveDocument, args: [method, params, target.scope, target.origin] });
  } catch (error) {
    check(generation);
    if (method === 'act') throw retry('The page went away during the action. It was sent once and its outcome is unknown: observe again, do not repeat it');
    if (attempt < 2 && (loading || target.documentId)) {
      // Reading is safe to repeat: once more against the page that replaced the observed one.
      target.documentId = null;
      invalidate('The page changed; observe again');
      if (method !== 'observe') throw retry('The page changed; observe again');
      await pause(300);
      return documentCall(method, params, generation, attempt + 1);
    }
    throw fatal('Shared page unavailable: ' + (error?.message || error));
  }
  check(generation);
  const row = rows?.length === 1 ? rows[0] : null;
  const value = row?.result;
  if (!value || typeof value !== 'object') throw fatal('Shared page unavailable');
  if (target.documentId && row.documentId && row.documentId !== target.documentId) {
    target.documentId = null;
    invalidate('The page changed; observe again');
    throw retry('The page changed; observe again');
  }
  if (!target.documentId && row.documentId) target.documentId = row.documentId;
  if (typeof value.error === 'string') throw new DriverError(value.error, value.recoverable === true);
  return value;
}
/** Asks the person. `recheck` keeps running meanwhile: a changed page withdraws the question. */
function approve(summary, generation, recheck, since) {
  if (pending) throw fatal('Another action is awaiting approval');
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => {
      if (pending?.id !== id) return;
      takePending();
      badge('ON');
      reject(retry('Nobody approved within 45s; no action executed. Ask the user before trying again'));
    }, Math.max(0, APPROVAL_MS - (Date.now() - since)));
    pending = { id, generation, preview: summary, resolve: () => { clearTimeout(timer); resolve(); }, reject: error => { clearTimeout(timer); reject(error); } };
    badge('WAIT');
    void showApproval(pending).catch(() => {});
    const watch = () => setTimeout(() => {
      if (pending?.id !== id) return;
      recheck().then(watch, error => {
        if (pending?.id !== id) return;
        takePending();
        badge('ON');
        reject(error);
      });
    }, RECHECK_MS);
    watch();
  });
}
async function act(params, generation) {
  const since = Date.now();
  let action;
  try { action = validateAction(params); } catch (error) { throw retry(error.message); }
  const seen = observation;
  if (!seen || seen.snapshot !== action.snapshot) throw retry('Observe before acting');
  if (action.action !== 'scroll' && !seen.ids.has(action.element)) throw retry('Unknown element; observe again');
  // Validate against the live page before asking a human, and build the preview from it.
  const details = await documentCall('check', action, generation);
  await approve(preview(action, details, grant.origin), generation, () => documentCall('check', action, generation), since);
  const deadline = Math.min(since + LATEST_MS, Date.now() + ACT_MS);
  check(generation);
  if (observation !== seen) throw retry('The page changed while awaiting approval; observe again');
  if (Date.now() - since > LATEST_MS) throw retry('The approval came too late; no action executed. Observe again');
  observation = null;
  acted = true;
  return documentCall('act', { ...action, deadline }, generation);
}
async function request(message, generation) {
  check(generation);
  if (!message || typeof message !== 'object' || typeof message.method !== 'string') throw fatal('Malformed driver request');
  const { method, params } = message;
  if (method !== 'act' && params !== undefined && (!params || typeof params !== 'object' || Object.keys(params).length)) throw retry(method + ' takes no arguments');
  if (method === 'permissions') return { scope: 'one tab, one origin, one controller', origin: grant.origin, actions: ['click', 'fill', 'select', 'press', 'scroll'], approval: 'the user approves every action in Chrome within 45s', screenshots: false, arbitraryExecution: false, fileTransfer: false };
  if (method === 'observe') {
    const result = await documentCall('observe', {}, generation);
    if (!Array.isArray(result.elements) || typeof result.snapshot !== 'string') throw fatal('Malformed observation');
    observation = { snapshot: result.snapshot, ids: new Set(result.elements.map(item => item.element)) };
    return result;
  }
  if (method === 'act') return act(params, generation);
  if (method === 'stop') return { stopped: true };
  throw fatal('Unsupported driver method');
}
async function start(tabId) {
  stop('Shared again');
  // Taken before the first await: Stop at any later moment ends this start.
  const generation = epoch;
  const current = () => { if (generation !== epoch) throw fatal('Sharing stopped before it started; share the tab again'); };
  await restored;
  current();
  notice = null;
  const tab = Number.isInteger(tabId) ? await browser.tabs.get(tabId) : (await browser.tabs.query({ active: true, currentWindow: true }))[0];
  current();
  // activeTab access exists only for the tab whose toolbar button the user just clicked.
  if (!tab?.id || !tab.active) throw new Error('Open the extension on the tab you want to share');
  grant = { tabId: tab.id, origin: webOrigin(tab.url), scope: crypto.randomUUID(), documentId: null };
  try { await documentCall('ping', {}, generation); } catch (error) { if (generation === epoch) stop(error.message); throw error; }
  check(generation);
  const connection = browser.runtime.connectNative(HOST);
  port = connection;
  connection.postMessage({ hello: { origin: grant.origin, version: browser.runtime.getManifest().version } });
  remember({ origin: grant.origin, tabId: tab.id });
  connection.onMessage.addListener(message => {
    if (generation !== epoch) return;
    if (message && typeof message === 'object' && 'event' in message) {
      // The app names the chat this tab goes to, once; later events are ignored.
      if (message.event === 'ready' && !ready) { ready = true; chat = clean(message.chat, 80); badge('ON'); }
      if (message.event === 'refused') stop(clean(message.reason, 200) || 'Suneiro refused this tab');
      return;
    }
    if (busy) {
      connection.postMessage({ error: 'Another driver request is already in flight', recoverable: false });
      stop('Protocol violation: concurrent driver requests');
      return;
    }
    busy = agentSeen = true;
    void request(message, generation).then(result => {
      if (generation !== epoch) return;
      busy = false;
      connection.postMessage({ result });
      if (message.method === 'stop') stop('Stopped by the agent');
    }, error => {
      if (generation !== epoch) return;
      busy = false;
      const recoverable = error instanceof DriverError && error.recoverable;
      connection.postMessage({ error: String(error?.message || error), recoverable });
      if (!recoverable) stop(String(error?.message || error));
    });
  });
  connection.onDisconnect.addListener(() => { if (connection === port) stop(/not found|forbidden/i.test(browser.runtime.lastError?.message) ? 'Open Suneiro and turn on Chrome in a chat first.' : 'Sharing ended in Suneiro.'); });
}
function status() {
  return { origin: grant?.origin, chat, agent: !grant ? null : agentSeen ? 'connected' : ready ? 'waiting' : 'starting', notice, pending: pending && { id: pending.id, preview: pending.preview } };
}
browser.runtime.onMessage.addListener((message, sender, reply) => {
  // No content scripts, externally_connectable or page-facing control channel.
  if (sender.id !== browser.runtime.id || sender.url !== browser.runtime.getURL('popup.html')) return false;
  popupSeen = Date.now();
  void (async () => {
    if (message?.type === 'start') await start(message.tabId);
    else if (message?.type === 'stop') stop();
    else if (message?.type === 'approve' || message?.type === 'deny') {
      const action = pending;
      // The nonce must match the preview the popup rendered; nothing else decides.
      if (!action || typeof message.id !== 'string' || message.id !== action.id || action.generation !== epoch) throw new Error('Approval expired or does not match the displayed request');
      takePending();
      badge('ON');
      if (message.type === 'approve') action.resolve();
      else action.reject(retry('The user declined this action and nothing was executed. Do not try it again unless they ask'));
    } else if (message?.type !== 'status') throw new Error('Unknown popup command');
    return status();
  })().then(result => reply({ result }), error => reply({ error: error.message }));
  return true;
});
browser.commands.onCommand.addListener(command => { if (command === 'stop-computer-use') stop(); });
browser.tabs.onRemoved.addListener(id => { if (id === grant?.tabId) stop('Tab closed; sharing stopped'); });
browser.tabs.onReplaced.addListener((added, removed) => { if (removed === grant?.tabId) stop('Tab was replaced; share again'); });
browser.tabs.onUpdated.addListener((id, change) => {
  if (id !== grant?.tabId) return;
  if (change.discarded) { stop('Chrome unloaded the tab; share again'); return; }
  if (change.url !== undefined) {
    let next = null;
    try { next = webOrigin(change.url); } catch {}
    if (next !== grant.origin) { stop('The tab left ' + grant.origin + '; share again'); return; }
  }
  // Same origin: a page load or an in-page URL change keeps the grant, never the handles.
  if (change.status === 'loading') { loading = true; grant.documentId = null; }
  if (change.status === 'complete') loading = false;
  if (change.status === 'loading' || change.url !== undefined) invalidate('The page changed; observe again');
});
