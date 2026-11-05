let current;
async function send(type, id) {
  const response = await chrome.runtime.sendMessage({ type, id });
  if (response.error) throw new Error(response.error);
  const state = response.result;
  current = state.pending?.id;
  document.querySelector('#status').textContent = state.origin ? 'Sharing ' + state.origin : 'Not sharing';
  document.querySelector('#socket').textContent = state.socket ? 'MCP socket (single use):\n' + state.socket : '';
  document.querySelector('#review').hidden = !state.pending;
  document.querySelector('#preview').textContent = state.pending ? JSON.stringify(state.pending.preview, null, 2) : '';
}
for (const type of ['start', 'stop', 'approve', 'deny']) {
  document.querySelector('#' + type).onclick = () => { void send(type, current).catch(error => { document.querySelector('#status').textContent = error.message; }); };
}
void send('status');
setInterval(() => { void send('status').catch(() => {}); }, 500);
