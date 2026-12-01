// Serialized by chrome.scripting.executeScript into the extension's ISOLATED world, so page scripts
// cannot patch the prototypes or globals used here; it never receives source code. DOM named
// properties still apply in every world (<img name="querySelectorAll"> shadows document members,
// <input name="action"> shadows form members, <div id=KEY> appears on window), so document and form
// members are read through prototype accessors and forms never become handles. Returns
// {error, recoverable} instead of throwing: injection errors do not reliably reach the worker.
export function driveDocument(method, params, scope, origin) {
  const LIMIT = 400;
  const KEY = '__suneiroComputerMvp';
  const SELECTOR = 'button,a[href],input,textarea,select,[role],[contenteditable="true"],h1,h2,h3,p,label';
  const CLICKABLE = 'button,a[href],input[type="button" i],input[type="submit" i],input[type="reset" i],input[type="checkbox" i],input[type="radio" i],[role="button"],[role="checkbox"],[role="radio"],[role="switch"],[role="tab"],[role="menuitem"],[role="option"]';
  const TEXT_TYPES = ['text', 'search', 'email', 'url', 'tel', 'number'];
  // Only the main frame is ever injected, so these all mean "this tab".
  const SELF_TARGETS = ['', '_self', '_top', '_parent'];
  const SECRET = /pass(word|wd|code|phrase)|\bpass\b|pwd|secret|token|one.?time|\botp\b|\b2fa\b|\bmfa\b|totp|\bcc-|card.?(num|no)|credit|\bcvv|\bcvc|\bcsc\b|security.?code|\bssn\b|social.?security|\biban\b|routing|api.?key|private.?key|\bpin\b/i;
  const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb]/g;
  const fail = (message, recoverable = true) => { const error = new Error(message); error.recoverable = recoverable; throw error; };
  const member = (proto, name) => {
    for (let p = proto; p; p = Object.getPrototypeOf(p)) { const d = Object.getOwnPropertyDescriptor(p, name); if (d) return d; }
    return fail('Unsupported browser', false);
  };
  const read = (object, proto, name) => member(proto, name).get.call(object);
  const invoke = (object, proto, name, ...args) => member(proto, name).value.apply(object, args);
  const E = Element.prototype;
  const D = Document.prototype;
  const attr = (el, name) => invoke(el, E, 'getAttribute', name);
  const is = (el, selector) => invoke(el, E, 'matches', selector);
  const near = (el, selector) => invoke(el, E, 'closest', selector);
  const tag = el => String(read(el, E, 'tagName')).toLowerCase();
  const clean = (value, max = 120) => {
    const chars = [...String(value ?? '').replace(HIDDEN, ' ').replace(/\s+/g, ' ').trim()];
    return chars.length > max ? chars.slice(0, max).join('') + '…' : chars.join('');
  };
  const absolute = value => { try { return new URL(value, read(document, Node.prototype, 'baseURI')).href; } catch { return 'invalid:'; } };
  const httpSameOrigin = value => { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && url.origin === origin; };
  const typeOf = el => String(el.type ?? '').toLowerCase();
  const visible = el => {
    const rect = el.getBoundingClientRect();
    if (!(rect.width >= 1 && rect.height >= 1)) return false;
    if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) return false;
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility === 'visible' && !(Number(style.opacity) < 0.1);
  };
  const editable = el => ['input', 'textarea'].includes(tag(el));
  const secure = el => {
    if (tag(el) === 'input' && typeOf(el) === 'password') return true;
    const hint = [typeOf(el), attr(el, 'name'), attr(el, 'id'), attr(el, 'autocomplete'), attr(el, 'aria-label'), attr(el, 'placeholder'), editable(el) ? el.labels?.[0]?.innerText : ''];
    return SECRET.test(hint.join(' '));
  };
  // The element's own visible text, kept separate from aria-label/title in previews.
  const ownText = el => {
    const t = tag(el);
    if (t === 'input') return ['submit', 'button', 'reset'].includes(typeOf(el)) ? el.value : typeOf(el) === 'image' ? attr(el, 'alt') : '';
    return t === 'textarea' || t === 'select' ? '' : el.innerText;
  };
  const name = el => clean(attr(el, 'aria-label') || (editable(el) && el.labels?.[0]?.innerText) || ownText(el) || attr(el, 'placeholder') || attr(el, 'title'), 200);
  const targetOf = el => {
    const own = attr(el, 'target');
    if (own !== null) return own;
    const base = invoke(document, D, 'querySelector', 'base[target]');
    return base ? attr(base, 'target') || '' : '';
  };
  // Activation follows the nearest submit button / link ancestor, so a span inside one counts.
  const submitterOf = el => {
    const control = near(el, 'button,input');
    if (!control) return null;
    const type = typeOf(control);
    return (tag(control) === 'button' && type === 'submit') || (tag(control) === 'input' && ['submit', 'image'].includes(type)) ? control : null;
  };
  const formOf = (form, submitter) => {
    const raw = String((submitter && attr(submitter, 'formmethod')) || attr(form, 'method') || 'get').toLowerCase();
    return {
      action: absolute((submitter && attr(submitter, 'formaction')) || attr(form, 'action') || location.href),
      method: ['get', 'post', 'dialog'].includes(raw) ? raw : 'get',
      target: submitter && attr(submitter, 'formtarget') !== null ? attr(submitter, 'formtarget') : targetOf(form),
      submits: Boolean(submitter),
    };
  };
  const describe = el => {
    const t = tag(el);
    const info = { tag: t, role: attr(el, 'role') || '', type: ['input', 'button'].includes(t) ? typeOf(el) : '', name: attr(el, 'name') || '', text: clean(ownText(el), 160), ariaLabel: clean(attr(el, 'aria-label')), title: clean(attr(el, 'title')), label: clean(editable(el) ? el.labels?.[0]?.innerText : ''), placeholder: clean(attr(el, 'placeholder')) };
    const link = near(el, 'a[href],area[href]');
    if (link) {
      info.href = absolute(attr(link, 'href'));
      info.target = targetOf(link);
      if (attr(link, 'download') !== null) info.download = true;
    }
    const submitter = submitterOf(el);
    const form = submitter ? submitter.form : editable(el) ? el.form : null;
    if (form) info.form = formOf(form, submitter);
    return info;
  };
  const allowClick = (el, info) => {
    if (near(el, 'label')) fail('Clicking labels is not supported (a label activates its control)');
    if (is(el, 'input[type="file" i]') || info.download) fail('File transfer is not supported');
    if (!is(el, CLICKABLE)) fail('Element does not support click');
    if (info.href !== undefined && (!httpSameOrigin(info.href) || !SELF_TARGETS.includes(String(info.target).toLowerCase()))) fail('Link leaves the granted tab or origin');
    if (info.form?.submits) {
      if (!SELF_TARGETS.includes(String(info.form.target).toLowerCase())) fail('Form submission would open another window or tab');
      if (info.form.method !== 'dialog' && !httpSameOrigin(info.form.action)) fail('Form submits to another origin');
    }
  };
  const allowFill = el => {
    if (!editable(el) || el.readOnly || (tag(el) === 'input' && !TEXT_TYPES.includes(typeOf(el)))) fail('Only ordinary text inputs can be filled');
  };
  function observe(state) {
    state.observer.takeRecords();
    state.dirty = false;
    state.snapshot = crypto.randomUUID();
    state.nodes.clear();
    const elements = [];
    let truncated = false;
    for (const el of invoke(document, D, 'querySelectorAll', SELECTOR)) {
      if (tag(el) === 'form' || !visible(el) || secure(el)) continue;
      if (elements.length >= LIMIT) { truncated = true; break; }
      const id = String(elements.length + 1);
      state.nodes.set(id, { element: el, fingerprint: JSON.stringify(describe(el)) });
      elements.push({ element: id, role: attr(el, 'role') || tag(el), name: name(el), disabled: Boolean(el.disabled) });
    }
    return { snapshot: state.snapshot, origin, title: clean(read(document, D, 'title'), 200), elements, truncated };
  }
  function run() {
    if (location.origin !== origin) fail('Origin changed; share this tab again', false);
    let state = Object.getOwnPropertyDescriptor(globalThis, KEY)?.value;
    if (!state || state.scope !== scope) {
      state?.observer?.disconnect();
      const fresh = { scope, snapshot: null, nodes: new Map(), dirty: false };
      fresh.observer = new MutationObserver(() => { fresh.dirty = true; });
      fresh.observer.observe(read(document, D, 'documentElement'), { subtree: true, childList: true, attributes: true, characterData: true });
      Object.defineProperty(globalThis, KEY, { value: fresh, configurable: true, writable: true });
      state = fresh;
    }
    if (method === 'ping') return { ready: true };
    if (method === 'observe') return observe(state);
    if (method !== 'check' && method !== 'act') fail('Unknown DOM operation', false);
    if (state.observer.takeRecords().length) state.dirty = true;
    if (!state.snapshot || params.snapshot !== state.snapshot || state.dirty) fail('Stale snapshot; observe again');
    const entry = state.nodes.get(params.element);
    if (method === 'act') { state.snapshot = null; state.nodes.clear(); }
    if (params.action === 'scroll') {
      if (method === 'check') return { element: null };
      scrollBy({ top: (params.direction === 'down' ? 1 : -1) * Math.round(innerHeight * 0.75), behavior: 'instant' });
      return { performed: true, requiresObservation: true };
    }
    const el = entry?.element;
    if (!el) fail('Unknown element; observe again');
    if (!el.isConnected || !visible(el) || el.disabled) fail('Element changed or hidden; observe again');
    if (secure(el)) fail('Element is protected; observe again');
    const info = describe(el);
    if (JSON.stringify(info) !== entry.fingerprint) fail('Element changed since observation; observe again');
    if (params.action === 'click') allowClick(el, info);
    else if (params.action === 'fill') allowFill(el);
    else fail('Unsupported action');
    if (method === 'check') return { element: info };
    if (params.action === 'click') el.click();
    else {
      member(tag(el) === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value').set.call(el, params.text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return { performed: true, requiresObservation: true };
  }
  try {
    return run();
  } catch (error) {
    return { error: clean(error?.message || error, 300) || 'Page operation failed', recoverable: error?.recoverable === true };
  }
}
