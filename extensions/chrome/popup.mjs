import { clean, webOrigin } from './policy.mjs';
const $ = id => document.getElementById(id);
const ARM_MS = 1000;
let shown = null;
let activeTab = null;
// Only textContent is ever written: previews contain page- and agent-provided strings.
function list(node, rows) {
  node.replaceChildren();
  for (const [key, value] of rows) {
    if (value === undefined || value === '' || value === null) continue;
    const dt = document.createElement('dt');
    const dd = document.createElement('dd');
    dt.textContent = key;
    dd.textContent = clean(value, 300);
    node.append(dt, dd);
  }
}
function showPreview(preview) {
  const element = preview.element || {};
  const form = element.form;
  // Only what the extension knows itself; what the page says stands below, apart.
  $('headline').textContent = {
    click: 'Allow a click?', fill: 'Allow this text to be entered?', select: 'Allow this option to be chosen?',
    press: 'Allow the ' + preview.key + ' key?', scroll: 'Allow scrolling ' + preview.direction + '?',
  }[preview.action] || 'Unknown action';
  list($('trusted'), [
    ['Text', preview.text],
    ['Length', preview.textLength > 300 ? preview.textLength + ' characters; only the start is shown' : undefined],
    ['Option', preview.option],
    ['Sends a form to', form?.submits ? form.method.toUpperCase() + ' ' + form.action : undefined],
    ['Opens', element.href],
    ['On', preview.origin],
  ]);
  list($('page'), [
    ['Element', [element.tag, element.type && 'type=' + element.type, element.role && 'role=' + element.role].filter(Boolean).join(' ')],
    ['Visible text', element.text],
    ['aria-label', element.ariaLabel],
    ['title', element.title],
    ['Label', element.label],
    ['Placeholder', element.placeholder],
    ['Field name', element.name],
    ['Link target', element.target],
    ['In form', form && !form.submits ? form.method.toUpperCase() + ' ' + form.action : undefined],
  ]);
}
function render(state) {
  const sharing = Boolean(state.origin);
  $('idle').hidden = sharing;
  $('sharing').hidden = $('stop').hidden = !sharing;
  $('status').textContent = sharing ? 'Sharing ' + state.origin : '';
  $('agent').textContent = !state.agent || state.agent === 'starting' ? 'Connecting to Suneiro…' : 'With the chat “' + state.chat + '”';
  $('notice').textContent = failure || (sharing ? '' : state.notice || '');
  const id = state.pending?.id || null;
  if (id === shown) return;
  // A new request re-arms: Allow stays disabled briefly so a swapped preview can't take a click.
  shown = id;
  $('review').hidden = !id;
  $('approve').disabled = true;
  $('deny').disabled = !id;
  if (!id) return;
  showPreview(state.pending.preview);
  setTimeout(() => { if (shown === id) $('approve').disabled = false; }, ARM_MS);
}
async function send(type, extra = {}) {
  const response = await chrome.runtime.sendMessage({ type, ...extra });
  if (!response || response.error) throw new Error(response?.error || 'No response from extension');
  render(response.result);
}
// Kept until the next click: the status poll must not wipe it.
let failure = '';
const report = error => { failure = error.message; $('notice').textContent = failure; };
$('start').onclick = () => { failure = ''; void send('start', { tabId: activeTab?.id }).catch(report); };
$('stop').onclick = () => { failure = ''; void send('stop').catch(report); };
for (const type of ['approve', 'deny']) {
  $(type).onclick = () => {
    const id = shown;
    if (!id) return;
    failure = '';
    $('approve').disabled = $('deny').disabled = true;
    void send(type, { id }).catch(report);
  };
}
void chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
  activeTab = tab;
  try { $('site').textContent = 'Share ' + webOrigin(tab.url) + '?'; } catch { $('start').disabled = true; $('site').textContent = 'This tab can’t be shared'; }
}).catch(() => {});
void send('status').catch(report);
setInterval(() => { void send('status').catch(() => {}); }, 500);
