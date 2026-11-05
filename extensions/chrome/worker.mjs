import { webOrigin, validateAction } from './policy.mjs';
import { driveDocument } from './dom.mjs';
const HOST = 'com.suneiro.computer_use';
let port, grant, pending, socket, observation;
let epoch = 0;
function badge(text) { void chrome.action.setBadgeText({ text }); }
function stop(reason = 'Stopped by user') {
  epoch++;
  pending?.reject(new Error(reason));
  pending = null;
  grant = null;
  observation = null;
  socket = null;
  const previous = port;
  port = null;
  previous?.disconnect();
  badge('');
}
function check(generation) {
  if (!grant || generation !== epoch || !port) throw new Error('Grant revoked; share the tab again');
}
async function documentCall(method, params, generation) {
  check(generation);
  const target = grant;
  const tab = await chrome.tabs.get(target.tabId);
  check(generation);
  if (webOrigin(tab.url) !== target.origin) { stop('Origin changed'); throw new Error('Origin changed'); }
  const rows = await chrome.scripting.executeScript({ target: { tabId: target.tabId }, func: driveDocument, args: [method, params, target.scope, target.origin] });
  check(generation);
  if (rows.length !== 1 || !rows[0].result) throw new Error('Target unavailable');
  return rows[0].result;
}
function approval(action, generation) {
  if (pending) throw new Error('Another action is awaiting approval');
  if (!observation || observation.snapshot !== action.snapshot) throw new Error('Observe before acting');
  const element = observation.elements.find(item => item.element === action.element);
  if (action.action !== 'scroll' && !element) throw new Error('Unknown element');
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => { if (pending?.id === id) { pending = null; badge('ON'); reject(new Error('Approval expired; no action executed')); } }, 90000);
    pending = { id, generation, preview: { ...action, target: element?.name || action.direction, origin: grant.origin }, resolve: () => { clearTimeout(timer); resolve(); }, reject: error => { clearTimeout(timer); reject(error); } };
    badge('WAIT');
  });
}
async function request(message, generation) {
  check(generation);
  if (message.method === 'permissions') return { scope: 'one tab, one origin, one controller', origin: grant.origin, actions: ['click', 'fill', 'scroll'], approval: 'human approval for every action', screenshots: false, arbitraryExecution: false, fileTransfer: false };
  if (message.method === 'observe') {
    observation = await documentCall('observe', {}, generation);
    return observation;
  }
  if (message.method === 'act') {
    const action = validateAction(message.params);
    await approval(action, generation);
    check(generation);
    observation = null;
    return documentCall('act', action, generation);
  }
  if (message.method === 'stop') {
    // Reply first; close the native connection after acknowledgement.
    setTimeout(() => stop(), 0);
    return { stopped: true };
  }
  throw new Error('Unsupported driver method');
}
async function start() {
  stop();
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error('No active tab');
  grant = { tabId: tab.id, origin: webOrigin(tab.url), scope: crypto.randomUUID() };
  const generation = epoch;
  const connection = chrome.runtime.connectNative(HOST);
  port = connection;
  connection.onMessage.addListener(message => {
    if (generation !== epoch) return;
    if (message.event === 'ready') { socket = message.socket; badge('ON'); return; }
    void request(message, generation).then(result => {
      if (generation === epoch) connection.postMessage({ result });
    }).catch(error => {
      if (generation === epoch) { connection.postMessage({ error: error.message }); stop('Action failed; explicitly share again'); }
    });
  });
  connection.onDisconnect.addListener(() => { if (connection === port) stop(chrome.runtime.lastError?.message || 'Native bridge disconnected'); });
}
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  // No content scripts, externally_connectable or page-facing control channel.
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html')) return false;
  void (async () => {
    if (message.type === 'start') await start();
    else if (message.type === 'stop') stop();
    else if (message.type === 'approve' || message.type === 'deny') {
      const action = pending;
      if (!action || message.id !== action.id || action.generation !== epoch) throw new Error('Approval expired');
      pending = null;
      badge('ON');
      if (message.type === 'approve') action.resolve();
      else action.reject(new Error('User declined; no action executed'));
    } else if (message.type !== 'status') throw new Error('Unknown popup command');
    return { origin: grant?.origin, socket, pending: pending && { id: pending.id, preview: pending.preview } };
  })().then(result => reply({ result })).catch(error => reply({ error: error.message }));
  return true;
});
chrome.commands.onCommand.addListener(command => { if (command === 'stop-computer-use') stop(); });
chrome.tabs.onRemoved.addListener(id => { if (id === grant?.tabId) stop('Tab closed'); });
chrome.tabs.onUpdated.addListener((id, change) => {
  if (id === grant?.tabId && (change.status === 'loading' || change.url)) stop('Navigation revoked the grant; share again');
});
