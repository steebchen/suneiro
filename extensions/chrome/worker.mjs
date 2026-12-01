import { webOrigin, validateAction, preview } from './policy.mjs';
import { driveDocument } from './dom.mjs';
// Captured once so a module instance only ever talks to the API it was loaded with.
const browser = globalThis.chrome;
const HOST = 'com.suneiro.computer_use';
const SAVED = 'share';
export const APPROVAL_MS = 45000;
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
let port, grant, pending, socket, observation, notice, ready = false, busy = false, agentSeen = false;
let epoch = 0;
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
  pending?.reject(fatal(reason));
  pending = null;
  grant = null;
  observation = null;
  socket = null;
  ready = busy = agentSeen = false;
  if (previousGrant) notice = reason;
  const previous = port;
  port = null;
  previous?.disconnect();
  badge('');
  remember(null);
}
function check(generation) {
  if (!grant || generation !== epoch) throw fatal('Grant revoked; share the tab again');
}
async function documentCall(method, params, generation) {
  check(generation);
  const target = grant;
  const tab = await browser.tabs.get(target.tabId).catch(() => null);
  check(generation);
  if (!tab) throw fatal('Tab closed');
  let tabOrigin = null;
  try { tabOrigin = webOrigin(tab.url); } catch {}
  if (tabOrigin !== target.origin) throw fatal('Origin changed; share the tab again');
  // Pinned to the shared document: a navigation, bfcache swap or replacement makes this fail.
  const where = target.documentId ? { tabId: target.tabId, documentIds: [target.documentId] } : { tabId: target.tabId };
  let rows;
  try {
    rows = await browser.scripting.executeScript({ target: where, func: driveDocument, args: [method, params, target.scope, target.origin] });
  } catch (error) {
    check(generation);
    throw fatal('Shared page unavailable: ' + (error?.message || error));
  }
  check(generation);
  const row = rows?.length === 1 ? rows[0] : null;
  const value = row?.result;
  if (!value || typeof value !== 'object') throw fatal('Shared page unavailable');
  if (target.documentId && row.documentId && row.documentId !== target.documentId) throw fatal('Document changed; share the tab again');
  if (!target.documentId && row.documentId) target.documentId = row.documentId;
  if (typeof value.error === 'string') throw new DriverError(value.error, value.recoverable === true);
  return value;
}
function approve(summary, generation) {
  if (pending) throw fatal('Another action is awaiting approval');
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => {
      if (pending?.id !== id) return;
      pending = null;
      reject(fatal('Approval expired after 45s; no action executed'));
    }, APPROVAL_MS);
    pending = { id, generation, preview: summary, resolve: () => { clearTimeout(timer); resolve(); }, reject: error => { clearTimeout(timer); reject(error); } };
    badge('WAIT');
  });
}
async function act(params, generation) {
  let action;
  try { action = validateAction(params); } catch (error) { throw retry(error.message); }
  const seen = observation;
  if (!seen || seen.snapshot !== action.snapshot) throw retry('Observe before acting');
  if (action.action !== 'scroll' && !seen.ids.has(action.element)) throw retry('Unknown element; observe again');
  // Validate against the live page before asking a human, and build the preview from it.
  const details = await documentCall('check', action, generation);
  await approve(preview(action, details, grant.origin), generation);
  check(generation);
  if (observation !== seen) throw retry('The page changed while awaiting approval; observe again');
  observation = null;
  return documentCall('act', action, generation);
}
async function request(message, generation) {
  check(generation);
  if (!message || typeof message !== 'object' || typeof message.method !== 'string') throw fatal('Malformed driver request');
  const { method, params } = message;
  if (method !== 'act' && params !== undefined && (!params || typeof params !== 'object' || Object.keys(params).length)) throw retry(method + ' takes no arguments');
  if (method === 'permissions') return { scope: 'one tab, one origin, one controller', origin: grant.origin, actions: ['click', 'fill', 'scroll'], approval: 'human approval in the extension popup for every action, expires after 45s', screenshots: false, arbitraryExecution: false, fileTransfer: false };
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
  await restored;
  stop('Shared again');
  notice = null;
  const tab = Number.isInteger(tabId) ? await browser.tabs.get(tabId) : (await browser.tabs.query({ active: true, currentWindow: true }))[0];
  // activeTab access exists only for the tab whose toolbar button the user just clicked.
  if (!tab?.id || !tab.active) throw new Error('Open the extension on the tab you want to share');
  grant = { tabId: tab.id, origin: webOrigin(tab.url), scope: crypto.randomUUID(), documentId: null };
  const generation = epoch;
  try { await documentCall('ping', {}, generation); } catch (error) { if (generation === epoch) stop(error.message); throw error; }
  check(generation);
  const connection = browser.runtime.connectNative(HOST);
  port = connection;
  remember({ origin: grant.origin, tabId: tab.id });
  connection.onMessage.addListener(message => {
    if (generation !== epoch) return;
    if (message && typeof message === 'object' && 'event' in message) {
      // The host announces its stable socket once; later events are ignored.
      if (message.event === 'ready' && !ready) { ready = true; socket = typeof message.socket === 'string' ? message.socket.slice(0, 300) : ''; badge('ON'); }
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
  connection.onDisconnect.addListener(() => { if (connection === port) stop(browser.runtime.lastError?.message || 'Native bridge disconnected'); });
}
function status() {
  return { origin: grant?.origin, socket, agent: !grant ? null : agentSeen ? 'connected' : ready ? 'waiting' : 'starting', notice, pending: pending && { id: pending.id, preview: pending.preview } };
}
browser.runtime.onMessage.addListener((message, sender, reply) => {
  // No content scripts, externally_connectable or page-facing control channel.
  if (sender.id !== browser.runtime.id || sender.url !== browser.runtime.getURL('popup.html')) return false;
  void (async () => {
    if (message?.type === 'start') await start(message.tabId);
    else if (message?.type === 'stop') stop();
    else if (message?.type === 'approve' || message?.type === 'deny') {
      const action = pending;
      // The nonce must match the preview the popup rendered; nothing else decides.
      if (!action || typeof message.id !== 'string' || message.id !== action.id || action.generation !== epoch) throw new Error('Approval expired or does not match the displayed request');
      pending = null;
      badge('ON');
      if (message.type === 'approve') action.resolve();
      else action.reject(fatal('User declined; no action executed'));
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
  if (change.status === 'loading' || change.discarded) { stop('Navigation revoked the grant; share again'); return; }
  if (change.url === undefined) return;
  let next = null;
  try { next = webOrigin(change.url); } catch {}
  if (next !== grant.origin) { stop('Origin changed; share again'); return; }
  // Same-document URL change (SPA): keep the grant, but handles must be observed again.
  observation = null;
});
