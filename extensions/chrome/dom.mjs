// Serialized by chrome.scripting.executeScript into the extension's ISOLATED world, so page scripts
// cannot patch the prototypes or globals used here; it never receives source code. DOM named
// properties still apply in every world (<img name="querySelectorAll"> shadows document members,
// <input name="action"> shadows form members, <div id=KEY> appears on window), so document and form
// members are read through prototype accessors and forms never become handles. Returns
// {error, recoverable} instead of throwing: injection errors do not reliably reach the worker.
export function driveDocument(method, params, scope, origin) {
  const LIMIT = 400;
  const TEXT_MAX = 500;
  const KEY = '__suneiroComputerMvp';
  const CLICKABLE = 'button,a[href],summary,[onclick],[tabindex="0"],input[type="button" i],input[type="submit" i],input[type="reset" i],input[type="checkbox" i],input[type="radio" i],[role="button"],[role="checkbox"],[role="radio"],[role="switch"],[role="tab"],[role="menuitem"],[role="option"]';
  // Reported with a handle, and their text covers everything inside them.
  const WIDGET = CLICKABLE + ',input,textarea,select,[contenteditable="true"],[role="textbox"],[role="combobox"],[role="heading"],h1,h2,h3,h4,h5,h6,p,label';
  const KEYS = { Enter: 13, Escape: 27 };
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
  const tag = el => String(read(el, E, 'tagName')).toLowerCase();
  const clean = (value, max = 120) => {
    const chars = [...String(value ?? '').replace(HIDDEN, ' ').replace(/\s+/g, ' ').trim()];
    return chars.length > max ? chars.slice(0, max).join('') + '…' : chars.join('');
  };
  const absolute = value => { try { return new URL(value, read(document, Node.prototype, 'baseURI')).href; } catch { return 'invalid:'; } };
  const parentOf = el => read(el, Node.prototype, 'parentElement');
  // The next element out as rendered: content of a web component stands in one of its slots, so a link
  // or button in the component's own markup can be around it.
  const outward = el => {
    const parent = parentOf(el);
    if (!parent) { const root = read(el, Node.prototype, 'parentNode'); return (root?.nodeType === 11 && root.host) || null; }
    let shadow = null;
    try { shadow = globalThis.chrome?.dom?.openOrClosedShadowRoot(parent); } catch {} // Not for SVG.
    return (shadow && [...shadow.querySelectorAll('slot')].find(slot => slot.assignedNodes().includes(el))) || parent;
  };
  const near = (el, selector) => { while (el && !is(el, selector)) el = outward(el); return el; };
  const hasOwnText = el => [...read(el, Node.prototype, 'childNodes')].some(node => node.nodeType === 3 && node.data.trim());
  const httpSameOrigin = value => { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && url.origin === origin; };
  const typeOf = el => String(el.type ?? '').toLowerCase();
  const visible = el => {
    const rect = el.getBoundingClientRect();
    if (!(rect.width >= 1 && rect.height >= 1)) return false;
    if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) return false;
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility === 'visible' && !(Number(style.opacity) < 0.1);
  };
  const editable = el => ['input', 'textarea', 'select'].includes(tag(el));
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
  // An empty target counts as none.
  const targetOf = own => {
    if (own) return own;
    const base = invoke(document, D, 'querySelector', 'base[target]');
    return base ? attr(base, 'target') || '' : '';
  };
  // Activation follows the nearest submit button / link ancestor, so a span inside one counts.
  const hrefOf = el => attr(el, 'href') ?? invoke(el, E, 'getAttributeNS', 'http://www.w3.org/1999/xlink', 'href');
  const linkOf = el => {
    let link = near(el, 'a,area');
    while (link && hrefOf(link) === null) link = near(outward(link), 'a,area');
    return link;
  };
  const submitterOf = el => {
    const control = near(el, 'button,input');
    if (!control) return null;
    const type = typeOf(control);
    return (tag(control) === 'button' && type === 'submit') || (tag(control) === 'input' && ['submit', 'image'].includes(type)) ? control : null;
  };
  const formOf = (form, submitter) => {
    // The button's own attribute wins even when it is empty.
    const own = name => (submitter && attr(submitter, 'form' + name)) ?? attr(form, name) ?? '';
    const raw = own('method').toLowerCase();
    return {
      action: absolute(/[^\t\n\f\r ]/.test(own('action')) ? own('action') : location.href),
      method: ['get', 'post', 'dialog'].includes(raw) ? raw : 'get',
      target: targetOf(own('target')),
      submits: Boolean(submitter),
    };
  };
  // On links and buttons Enter is a click on that element.
  const enterClicks = el => (tag(el) === 'input' ? ['submit', 'image', 'button', 'reset'].includes(typeOf(el)) : !editable(el));
  // Enter in any other input submits its form the way the browser does: through the first submit button
  // that belongs to it. form="…" can put that button anywhere, and another form's button in this one.
  const implicitSubmit = el => {
    const form = tag(el) === 'input' && !enterClicks(el) ? el.form : null;
    if (!form) return null;
    const submitter = [...invoke(document, D, 'querySelectorAll', 'button,input')].find(item => item.form === form && submitterOf(item) === item) ?? null;
    return { form, submitter };
  };
  const optionsOf = el => [...el.options].map(option => clean(option.label || option.text, 80));
  // Text fields say whether they hold text, and repeat it only while it is exactly what the agent
  // typed there; anything the user or the page put in stays private (see the internal fingerprint).
  const contentOf = (el, typed) => {
    if (tag(el) !== 'textarea' && !(tag(el) === 'input' && TEXT_TYPES.includes(typeOf(el)))) return {};
    const value = String(el.value ?? '');
    if (value && typed.get(el) === value) return { filled: true, typed: clean(value, 200) };
    return { filled: value !== '' };
  };
  const stateOf = el => {
    const out = {};
    if (el.disabled) out.disabled = true;
    if (tag(el) === 'input' && ['checkbox', 'radio'].includes(typeOf(el))) out.checked = Boolean(el.checked);
    for (const key of ['checked', 'expanded', 'selected', 'pressed', 'invalid']) {
      const value = attr(el, 'aria-' + key);
      if (value === 'true' || value === 'false') out[key] = value === 'true';
    }
    if (tag(el) === 'select') { out.options = optionsOf(el).slice(0, 50); out.selected = optionsOf(el)[el.selectedIndex] ?? ''; }
    return out;
  };
  const describe = (el, action) => {
    const t = tag(el);
    const info = { tag: t, role: attr(el, 'role') || '', type: ['input', 'button'].includes(t) ? typeOf(el) : '', name: attr(el, 'name') || '', text: clean(ownText(el), 160), ariaLabel: clean(attr(el, 'aria-label')), title: clean(attr(el, 'title')), label: clean(editable(el) ? el.labels?.[0]?.innerText : ''), placeholder: clean(attr(el, 'placeholder')) };
    const link = linkOf(el);
    if (link) {
      info.href = absolute(hrefOf(link));
      info.target = targetOf(attr(link, 'target'));
      if (attr(link, 'download') !== null) info.download = true;
    }
    const submitter = submitterOf(el);
    const form = submitter ? submitter.form : editable(el) ? el.form : null;
    if (form) info.form = formOf(form, submitter);
    if (action?.action === 'press' && action.key === 'Enter') {
      const implicit = implicitSubmit(el);
      if (implicit) info.form = { ...formOf(implicit.form, implicit.submitter), submits: true };
    }
    return info;
  };
  // Never leaves the page: also covers the field's current value, so typing by the user counts.
  const fingerprint = el => JSON.stringify([describe(el), name(el), stateOf(el), editable(el) ? String(el.value ?? '') : '']);
  const allowSubmit = info => {
    if (!info.form?.submits) return;
    if (!SELF_TARGETS.includes(String(info.form.target).toLowerCase())) fail('Form submission would open another window or tab');
    if (info.form.method !== 'dialog' && !httpSameOrigin(info.form.action)) fail('Form submits to another origin');
  };
  const allowClick = (el, info) => {
    if (near(el, 'label')) fail('Clicking labels is not supported (a label activates its control)');
    if (is(el, 'input[type="file" i]') || info.download) fail('File transfer is not supported');
    if (!is(el, CLICKABLE)) fail('Element does not support click');
    if (info.href !== undefined && (!httpSameOrigin(info.href) || !SELF_TARGETS.includes(String(info.target).toLowerCase()))) fail('Link leaves the granted tab or origin');
    allowSubmit(info);
  };
  const allowFill = el => {
    if (!['input', 'textarea'].includes(tag(el)) || el.readOnly || (tag(el) === 'input' && !TEXT_TYPES.includes(typeOf(el)))) fail('Only ordinary text inputs can be filled');
  };
  const allowPress = (el, info) => {
    if (!editable(el) && !is(el, CLICKABLE)) fail('Element does not take keys');
    if (typeOf(el) === 'file') fail('File transfer is not supported');
    if (params.key === 'Enter' && enterClicks(el)) allowClick(el, info);
    else allowSubmit(info);
  };
  // What the page currently shows, in document order: controls with handles, and any other visible
  // text without one. Long pages are cut to what is on screen, so scrolling reveals the rest.
  function survey() {
    const covered = new WeakSet();
    let found = [];
    for (const el of invoke(document, D, 'querySelectorAll', '*')) {
      if (tag(el) === 'form') continue;
      const parent = parentOf(el);
      const inside = Boolean(parent && covered.has(parent));
      if (inside) covered.add(el);
      const widget = is(el, WIDGET);
      const role = attr(el, 'role');
      if (!widget && !(role && attr(el, 'aria-label')) && (inside || !hasOwnText(el))) continue;
      if (!visible(el) || secure(el)) { if (widget) covered.add(el); continue; }
      if (widget) { covered.add(el); found.push({ el, handle: true, role: role || tag(el), name: name(el) }); continue; }
      if (role && attr(el, 'aria-label')) found.push({ el, role, name: clean(attr(el, 'aria-label')) });
      if (inside || !hasOwnText(el)) continue;
      const whole = !invoke(el, E, 'querySelector', WIDGET);
      if (whole) covered.add(el);
      const text = whole ? el.innerText : [...read(el, Node.prototype, 'childNodes')].filter(node => node.nodeType === 3).map(node => node.data).join(' ');
      if (clean(text)) found.push({ el, role: 'text', name: clean(text, TEXT_MAX) });
    }
    const truncated = found.length > LIMIT;
    if (truncated) {
      const onScreen = found.filter(({ el }) => { const rect = el.getBoundingClientRect(); return !(rect.bottom <= 0 || rect.top >= innerHeight); });
      found = (onScreen.length ? onScreen : found).slice(0, LIMIT);
    }
    return { found, truncated };
  }
  function observe(state) {
    state.snapshot = crypto.randomUUID();
    state.nodes.clear();
    const { found, truncated } = survey();
    state.seen = found.map(({ el, name }) => ({ el, name, print: fingerprint(el) }));
    const elements = found.map(({ el, handle, role, name }, index) => {
      if (!handle) return { role, name };
      const id = String(index + 1);
      state.nodes.set(id, { element: el, fingerprint: state.seen[index].print });
      return { element: id, role, name, ...stateOf(el), ...contentOf(el, state.typed) };
    });
    return { snapshot: state.snapshot, origin, path: clean(location.pathname, 300), title: clean(read(document, D, 'title'), 200), elements, truncated };
  }
  // Compares what was observed, not DOM mutations: a page can set a field's value without one.
  function changed(state) {
    const { found } = survey();
    return found.length !== state.seen.length || found.some(({ el, name }, index) => el !== state.seen[index].el || name !== state.seen[index].name || fingerprint(el) !== state.seen[index].print);
  }
  // Page code runs in every event below, and an alert there stops this script until somebody closes it.
  // So each further step checks the time again, and a click also that it still leads where it was allowed to.
  const inTime = () => Date.now() <= params.deadline;
  const goOn = () => { if (!inTime()) fail('The page held the action up, so it was stopped partway and may have had an effect. Observe again'); };
  const leadsTo = el => { const { href, target, download, form } = describe(el, params); return JSON.stringify([href, target, download, form]); };
  const sameTarget = (el, allowed) => { if (leadsTo(el) !== allowed) fail('The page changed where this leads during the action, so it was not followed. Observe again'); };
  // Menus and other widgets open on pointer or mouse events, not on click.
  function press(el) {
    const allowed = leadsTo(el);
    const rect = el.getBoundingClientRect();
    const at = { bubbles: true, cancelable: true, composed: true, view: globalThis, button: 0, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
    const pointer = { ...at, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    el.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, buttons: 1 }));
    goOn();
    const focus = el.dispatchEvent(new MouseEvent('mousedown', { ...at, buttons: 1 }));
    goOn();
    if (focus) el.focus?.({ preventScroll: true });
    goOn();
    el.dispatchEvent(new PointerEvent('pointerup', pointer));
    goOn();
    el.dispatchEvent(new MouseEvent('mouseup', at));
    if (!el.isConnected) return;
    sameTarget(el, allowed);
    goOn();
    el.click();
  }
  function key(el, value) {
    const allowed = leadsTo(el);
    el.focus?.({ preventScroll: true });
    goOn();
    const init = { key: value, code: value, keyCode: KEYS[value], which: KEYS[value], bubbles: true, cancelable: true, composed: true };
    const proceed = el.dispatchEvent(new KeyboardEvent('keydown', init));
    if (proceed && el.isConnected && value === 'Enter') {
      sameTarget(el, allowed);
      const implicit = implicitSubmit(el);
      goOn();
      if (implicit?.submitter) implicit.submitter.click();
      else if (implicit) invoke(implicit.form, HTMLFormElement.prototype, 'requestSubmit');
      else if (enterClicks(el)) el.click();
    }
    if (inTime()) el.dispatchEvent(new KeyboardEvent('keyup', init));
  }
  function run() {
    if (location.origin !== origin) fail('Origin changed; share this tab again', false);
    let state = Object.getOwnPropertyDescriptor(globalThis, KEY)?.value;
    if (!state || state.scope !== scope) {
      state = { scope, snapshot: null, nodes: new Map(), seen: [], typed: new WeakMap() };
      Object.defineProperty(globalThis, KEY, { value: state, configurable: true, writable: true });
    }
    if (method === 'ping') return { ready: true };
    if (method === 'observe') return observe(state);
    if (method !== 'check' && method !== 'act') fail('Unknown DOM operation', false);
    if (!state.snapshot || params.snapshot !== state.snapshot) fail('Stale snapshot; observe again');
    // Chrome runs this script only once a busy page or an open dialog lets it, so the time is checked
    // here, last thing before acting. Without a deadline nothing runs.
    const begin = () => { if (!inTime()) fail('The page answered too late; no action executed. Observe again'); };
    const unchanged = () => { if (changed(state)) fail('The page changed since it was observed; observe again'); };
    const entry = state.nodes.get(params.element);
    if (method === 'act') { state.snapshot = null; state.nodes.clear(); }
    if (params.action === 'scroll') {
      unchanged();
      if (method === 'check') return { element: null };
      begin();
      scrollBy({ top: (params.direction === 'down' ? 1 : -1) * Math.round(innerHeight * 0.75), behavior: 'instant' });
      return { performed: true, requiresObservation: true };
    }
    const el = entry?.element;
    if (!el) fail('Unknown element; observe again');
    if (!el.isConnected || !visible(el) || el.disabled) fail('Element changed or hidden; observe again');
    if (secure(el)) fail('Element is protected; observe again');
    if (fingerprint(el) !== entry.fingerprint) fail('Element changed since observation; observe again');
    unchanged();
    const info = describe(el, params);
    if (params.action === 'click') allowClick(el, info);
    else if (params.action === 'fill') allowFill(el);
    else if (params.action === 'press') allowPress(el, info);
    else if (params.action === 'select') {
      if (tag(el) !== 'select' || el.multiple) fail('Only single-choice select fields can be set');
      if (!optionsOf(el).includes(params.option)) fail('No such option; use one of the listed options');
    } else fail('Unsupported action');
    if (method === 'check') return { element: info };
    begin();
    el.scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
    if (params.action === 'click') press(el);
    else if (params.action === 'press') key(el, params.key);
    else if (params.action === 'select') {
      member(HTMLSelectElement.prototype, 'selectedIndex').set.call(el, optionsOf(el).indexOf(params.option));
      el.dispatchEvent(new Event('input', { bubbles: true }));
      goOn();
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      member(tag(el) === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value').set.call(el, params.text);
      state.typed.set(el, params.text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      goOn();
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
