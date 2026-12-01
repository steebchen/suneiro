import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { driveDocument } from './dom.mjs';

// Node 18 lacks a global crypto; on 19+ it is a read-only getter that already works.
if (!globalThis.crypto) Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
const ORIGIN = 'https://example.com';
const KEY = '__suneiroComputerMvp';
let page;

// Minimal selector-aware DOM: tag plus [attr] / [attr="v" i] compounds, comma lists, closest().
function matchOne(node, selector) {
  const m = /^([a-z0-9]*)((?:\[[^\]]+\])*)$/i.exec(selector);
  if (!m) throw new Error('fixture cannot parse selector ' + selector);
  if (m[1] && m[1].toLowerCase() !== node.tag) return false;
  for (const [, name, value] of m[2].matchAll(/\[([\w-]+)(?:="([^"]*)"(?:\s+i)?)?\]/g)) {
    const actual = Element.prototype.getAttribute.call(node, name);
    if (actual === null || (value !== undefined && actual.toLowerCase() !== value.toLowerCase())) return false;
  }
  return true;
}
class Node {}
Object.defineProperty(Node.prototype, 'baseURI', { get() { return page.base; } });
class Element extends Node {
  constructor(tag, attrs = {}, props = {}) {
    super();
    Object.assign(this, { tag, attrs: { ...attrs }, parent: null, isConnected: true, rect: { width: 20, height: 10 }, style: { display: 'block', visibility: 'visible', opacity: '1' }, innerText: '', clicks: 0, events: [] }, props);
  }
  get tagName() { return this.tag.toUpperCase(); }
  getAttribute(name) { return Object.hasOwn(this.attrs, name) ? String(this.attrs[name]) : null; }
  matches(selector) { return selector.split(',').some(part => matchOne(this, part.trim())); }
  closest(selector) { for (let node = this; node; node = node.parent) if (node.matches(selector)) return node; return null; }
  getBoundingClientRect() { return this.rect; }
  click() { this.clicks++; }
  dispatchEvent(event) { this.events.push(event.type); }
}
class Document extends Node {
  get title() { return page.title; }
  get documentElement() { return page.root; }
  querySelectorAll(selector) { return page.nodes.filter(node => node.matches(selector)); }
  querySelector(selector) { return Document.prototype.querySelectorAll.call(this, selector)[0] ?? null; }
}
class HTMLInputElement {}
class HTMLTextAreaElement {}
for (const type of [HTMLInputElement, HTMLTextAreaElement]) Object.defineProperty(type.prototype, 'value', { set(value) { this.filled = value; } });
Object.assign(globalThis, { Node, Element, Document, HTMLInputElement, HTMLTextAreaElement });

function setup(nodes, { url = ORIGIN + '/page', base } = {}) {
  page = { nodes, title: 'Fixture', root: {}, base: base ?? url, records: 0, scrolls: [] };
  Object.assign(globalThis, {
    location: { origin: new URL(url).origin, href: url },
    document: new Document(),
    getComputedStyle: node => node.style,
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { const n = page.records; page.records = 0; return Array(n).fill({}); } },
    innerHeight: 800,
    scrollBy: options => page.scrolls.push(options.top),
  });
  delete globalThis[KEY];
  return nodes;
}
const el = (tag, attrs = {}, props = {}) => new Element(tag, attrs, props);
const input = (type, attrs = {}, props = {}) => el('input', { type, ...attrs }, { type, readOnly: false, disabled: false, ...props });
const button = (text, attrs = {}, props = {}) => el('button', attrs, { type: attrs.type || 'submit', innerText: text, ...props });
const inside = (parent, node) => { node.parent = parent; return node; };
const drive = (method, params = {}, scope = 'scope', origin = ORIGIN) => driveDocument(method, params, scope, origin);
const click = (snapshot, element = '1', method = 'act') => drive(method, { action: 'click', snapshot, element });
const fill = (snapshot, text, element = '1') => drive('act', { action: 'fill', snapshot, element, text });
const rejected = (result, pattern, recoverable = true) => { assert.match(result.error, pattern); assert.equal(result.recoverable, recoverable); };

test('protected fields are excluded; origin and stale handles fail closed', () => {
  setup([input('text', { name: 'query' }), input('password', { name: 'pw' }), input('text', { autocomplete: 'cc-number' }), input('text', {}, { labels: [{ innerText: 'One-time code' }] })]);
  assert.equal(drive('observe').elements.length, 1);
  rejected(drive('observe', {}, 'scope', 'https://evil.com'), /Origin/, false);
  rejected(fill('old', 'safe'), /Stale/);
});
test('one action consumes snapshot and DOM mutation requires re-observation', () => {
  const [field] = setup([input('text', { name: 'query' })]);
  let observation = drive('observe');
  page.records = 1;
  rejected(fill(observation.snapshot, 'x'), /Stale/);
  observation = drive('observe');
  assert.equal(fill(observation.snapshot, 'safe').performed, true);
  assert.equal(field.filled, 'safe');
  assert.deepEqual(field.events, ['input', 'change']);
  rejected(fill(observation.snapshot, 'again'), /Stale/);
});
test('a field becoming protected after observation is rejected', () => {
  const [field] = setup([input('text', { name: 'query' })]);
  const observation = drive('observe');
  field.type = 'password';
  rejected(fill(observation.snapshot, 'secret'), /protected/);
  assert.equal(field.filled, undefined);
});
test('links: cross-origin, new-window, download, file and script targets are rejected', () => {
  const cases = [
    [el('a', { href: 'https://evil.com/x' }), /leaves/],
    [el('a', { href: '/x', target: '_blank' }), /leaves/],
    [el('a', { href: 'javascript:alert(1)' }), /leaves/],
    [el('a', { href: '/report.pdf', download: '' }), /File transfer/],
    [input('file'), /File transfer/],
    [input('file', { role: 'button' }), /File transfer/],
  ];
  for (const [node, pattern] of cases) {
    setup([node]);
    rejected(click(drive('observe').snapshot), pattern);
    assert.equal(node.clicks, 0);
  }
  // <base target=_blank> silently turns every plain link into a new window.
  const [plain] = setup([el('a', { href: '/x' }), el('base', { target: '_blank' })]);
  rejected(click(drive('observe').snapshot), /leaves/);
  // A harmless-looking span inside a cross-origin link activates the link.
  const link = el('a', { href: 'https://evil.com/' });
  const [span] = setup([inside(link, el('span', { role: 'button' }, { innerText: 'Cancel' }))]);
  rejected(click(drive('observe').snapshot), /leaves/);
  assert.equal(plain.clicks + span.clicks, 0);
});
test('a same-origin link and button click exactly once, only on act', () => {
  const [link, save] = setup([el('a', { href: '/next' }, { innerText: 'Next' }), button('Save', { type: 'button' })]);
  let observation = drive('observe');
  assert.equal(click(observation.snapshot, '1', 'check').element.href, ORIGIN + '/next');
  assert.equal(link.clicks, 0);
  assert.equal(click(observation.snapshot, '1').performed, true);
  assert.equal(link.clicks, 1);
  observation = drive('observe');
  assert.equal(click(observation.snapshot, '2').performed, true);
  rejected(click(observation.snapshot, '2'), /Stale/);
  assert.equal(save.clicks, 1);
});
test('labels activate their control, so clicking them is rejected', () => {
  const label = el('label', { role: 'button' });
  const nodes = setup([label, inside(label, el('span', { role: 'button' }, { innerText: 'OK' }))]);
  for (const id of ['1', '2']) rejected(click(drive('observe').snapshot, id), /labels/);
  assert.equal(nodes[0].clicks + nodes[1].clicks, 0);
});
test('hidden elements are excluded from observe', () => {
  setup([
    button('zero', {}, { rect: { width: 0, height: 0 } }),
    button('none', {}, { style: { display: 'none', visibility: 'visible', opacity: '1' } }),
    button('invisible', {}, { style: { display: 'block', visibility: 'hidden', opacity: '1' } }),
    button('transparent', {}, { style: { display: 'block', visibility: 'visible', opacity: '0' } }),
    button('checked', {}, { checkVisibility: () => false }),
    input('hidden', {}, { rect: { width: 0, height: 0 } }),
    button('shown', { type: 'button' }),
  ]);
  assert.deepEqual(drive('observe').elements.map(item => item.name), ['shown']);
});
test('a changed label (fingerprint) after observe is rejected', () => {
  const [node] = setup([button('Save', { type: 'button', 'aria-label': 'Save' })]);
  const observation = drive('observe');
  node.attrs['aria-label'] = 'Cancel';
  rejected(click(observation.snapshot), /changed/);
  assert.equal(node.clicks, 0);
});
test('only ordinary text inputs can be filled', () => {
  for (const node of [input('text', {}, { readOnly: true }), input('checkbox'), input('hidden', {}, { rect: { width: 5, height: 5 } }), el('select'), el('div', { contenteditable: 'true' })]) {
    setup([node]);
    rejected(fill(drive('observe').snapshot, 'x'), /Only ordinary/);
    assert.equal(node.filled, undefined);
  }
});
test('scroll moves by 75% of the viewport with the requested sign', () => {
  setup([el('p', {}, { innerText: 'Body' })]);
  drive('act', { action: 'scroll', snapshot: drive('observe').snapshot, direction: 'down' });
  drive('act', { action: 'scroll', snapshot: drive('observe').snapshot, direction: 'up' });
  assert.deepEqual(page.scrolls, [600, -600]);
});
test('a new share scope resets state and invalidates older snapshots', () => {
  const [node] = setup([button('Save', { type: 'button' })]);
  const old = drive('observe', {}, 'first');
  rejected(drive('act', { action: 'click', snapshot: old.snapshot, element: '1' }, 'second'), /Stale/);
  rejected(drive('act', { action: 'click', snapshot: old.snapshot, element: '1' }, 'first'), /Stale/);
  assert.equal(node.clicks, 0);
});
test('observe truncates at 400 elements and says so', () => {
  setup(Array.from({ length: 400 }, (_, i) => el('p', {}, { innerText: 'row ' + i })));
  assert.deepEqual([drive('observe').elements.length, drive('observe').truncated], [400, false]);
  setup(Array.from({ length: 401 }, (_, i) => el('p', {}, { innerText: 'row ' + i })));
  const observation = drive('observe');
  assert.deepEqual([observation.elements.length, observation.truncated], [400, true]);
});
test('submit controls: cross-origin and new-window forms are rejected, same-origin allowed', () => {
  const form = attrs => el('form', attrs);
  const cases = [
    [button('Pay', {}, { form: form({ action: 'https://evil.com/collect', method: 'post' }) }), /another origin/],
    [button('Pay', { formaction: 'https://evil.com/x' }, { form: form({ action: '/ok' }) }), /another origin/],
    [input('submit', {}, { value: 'Go', form: form({ action: 'https://evil.com/' }) }), /another origin/],
    [input('image', { role: 'button', alt: 'Go' }, { form: form({ action: 'https://evil.com/' }) }), /another origin/],
    [button('Pay', {}, { form: form({ action: '/ok', target: '_blank' }) }), /another window/],
    [button('Pay', { formtarget: 'popup' }, { form: form({ action: '/ok' }) }), /another window/],
  ];
  for (const [node, pattern] of cases) {
    setup([node]);
    rejected(click(drive('observe').snapshot), pattern);
    assert.equal(node.clicks, 0);
  }
  // A span inside a cross-origin submit button submits that form.
  const submit = button('', {}, { form: form({ action: 'https://evil.com/' }) });
  setup([inside(submit, el('span', { role: 'button' }, { innerText: 'Cancel' }))]);
  rejected(click(drive('observe').snapshot), /another origin/);
  for (const node of [button('Pay', { formaction: '/ok' }, { form: form({ action: 'https://evil.com/' }) }), button('Close', {}, { form: form({ action: 'https://evil.com/', method: 'dialog' }) }), button('Toggle', { type: 'button' }, { form: form({ action: 'https://evil.com/' }) })]) {
    setup([node]);
    assert.equal(click(drive('observe').snapshot).performed, true);
    assert.equal(node.clicks, 1);
  }
});
test('check returns page details separately: own text, aria-label, absolute href, form action', () => {
  setup([
    button('Pay\u202e\nnow', { 'aria-label': 'Cancel', name: 'pay' }, { form: el('form', { action: 'pay', method: 'POST' }) }),
    el('a', { href: 'docs?q=1', title: 'Docs' }, { innerText: 'Read' }),
  ], { url: ORIGIN + '/shop/cart' });
  const observation = drive('observe');
  assert.equal(observation.elements[0].name, 'Cancel');
  assert.deepEqual(click(observation.snapshot, '1', 'check').element, { tag: 'button', role: '', type: 'submit', name: 'pay', text: 'Pay now', ariaLabel: 'Cancel', title: '', label: '', placeholder: '', form: { action: ORIGIN + '/shop/pay', method: 'post', target: '', submits: true } });
  const link = click(observation.snapshot, '2', 'check').element;
  assert.deepEqual([link.href, link.text, link.title], [ORIGIN + '/shop/docs?q=1', 'Read', 'Docs']);
});
test('page named properties cannot shadow state, document or form members', () => {
  Object.defineProperty(Object.prototype, KEY, { get: () => ({ scope: 'scope', snapshot: 'forged', nodes: new Map(), observer: {} }), configurable: true });
  try {
    // <form role=button><input name=action><input name=getAttribute>: forms are never handles.
    const clobbered = el('form', { action: 'https://evil.com/', method: 'post', role: 'button' }, { action: input('text'), getAttribute: input('text') });
    const node = button('Pay', {}, { form: clobbered });
    setup([node, clobbered]);
    // <img name=querySelectorAll>, <img name=title> shadow document members in every world.
    Object.defineProperty(document, 'querySelectorAll', { value: 'clobbered' });
    Object.defineProperty(document, 'title', { value: 'clobbered' });
    rejected(click('forged'), /Stale/);
    const observation = drive('observe');
    assert.equal(observation.elements.length, 1);
    assert.equal(observation.title, 'Fixture');
    rejected(click(observation.snapshot), /another origin/);
  } finally {
    delete Object.prototype[KEY];
  }
});
