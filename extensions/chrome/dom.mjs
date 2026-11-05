// Serialized by chrome.scripting into an isolated world; never accepts source code.
export function driveDocument(method, params, scope, origin) {
  if (location.origin !== origin) throw new Error('Origin changed; share this tab again');
  const key = '__suneiroComputerMvp';
  let state = globalThis[key];
  if (!state || state.scope !== scope) {
    state?.observer.disconnect();
    state = { scope, snapshot: null, nodes: new Map(), dirty: false };
    state.observer = new MutationObserver(() => { state.dirty = true; });
    state.observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    globalThis[key] = state;
  }
  const secure = element => {
    const hint = [element.type, element.name, element.id, element.autocomplete, element.getAttribute('aria-label')].join(' ');
    return /password|passwd|secret|token|one.time|otp|credit|cc-number|cc-csc|api.?key/i.test(hint);
  };
  const visible = element => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const label = element => (element.getAttribute('aria-label') || element.labels?.[0]?.innerText || element.innerText || element.getAttribute('placeholder') || element.getAttribute('title') || '').trim().slice(0, 200);
  const fingerprint = element => [element.tagName, element.type, label(element), element.getAttribute('href')].join('|');
  if (method === 'observe') {
    state.observer.takeRecords();
    state.dirty = false;
    state.snapshot = crypto.randomUUID();
    state.nodes.clear();
    const elements = [];
    for (const element of document.querySelectorAll('button,a[href],input,textarea,select,[role],[contenteditable="true"],h1,h2,h3,p,label')) {
      if (elements.length >= 400) break;
      if (!visible(element) || secure(element)) continue;
      const id = String(elements.length + 1);
      state.nodes.set(id, { element, fingerprint: fingerprint(element) });
      elements.push({ element: id, role: element.getAttribute('role') || element.tagName.toLowerCase(), name: label(element), disabled: Boolean(element.disabled) });
    }
    return { snapshot: state.snapshot, origin, title: document.title.slice(0, 200), elements, truncated: elements.length === 400 };
  }
  if (method !== 'act') throw new Error('Unknown DOM operation');
  if (!state.snapshot || params.snapshot !== state.snapshot || state.dirty || state.observer.takeRecords().length) throw new Error('Stale snapshot; observe again');
  state.snapshot = null;
  const entry = state.nodes.get(params.element);
  state.nodes.clear();
  if (params.action === 'scroll') {
    window.scrollBy({ top: (params.direction === 'down' ? 1 : -1) * innerHeight * 0.75, behavior: 'instant' });
    return { performed: true, requiresObservation: true };
  }
  const element = entry?.element;
  if (!element?.isConnected || !visible(element) || secure(element) || element.disabled || fingerprint(element) !== entry.fingerprint) throw new Error('Element changed or is protected; observe again');
  if (params.action === 'click') {
    if (!element.matches('button,a[href],input[type="button"],input[type="submit"],[role="button"],[role="checkbox"],[role="tab"]')) throw new Error('Element does not support click');
    if (element.matches('a[download],input[type="file"]')) throw new Error('File transfer is not supported');
    if (element.matches('a[href]')) {
      const url = new URL(element.getAttribute('href'), location.href);
      if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin || element.target === '_blank') throw new Error('Link leaves the granted tab/origin');
    }
    element.click();
  } else if (params.action === 'fill') {
    if (!element.matches('input,textarea') || element.readOnly || (element.tagName === 'INPUT' && !['text', 'search', 'email', 'url', 'tel', 'number'].includes(element.type))) throw new Error('Only ordinary text inputs can be filled');
    const proto = element.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(element, params.text);
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  } else throw new Error('Unsupported action');
  return { performed: true, requiresObservation: true };
}
