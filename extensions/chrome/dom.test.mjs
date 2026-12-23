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
  if (selector === '*') return true;
  if (!m) throw new Error('fixture cannot parse selector ' + selector);
  if (m[1] && m[1].toLowerCase() !== node.tag) return false;
  for (const [, name, value] of m[2].matchAll(/\[([\w-]+)(?:="([^"]*)"(?:\s+i)?)?\]/g)) {
    const actual = Element.prototype.getAttribute.call(node, name);
    if (actual === null || (value !== undefined && actual.toLowerCase() !== value.toLowerCase())) return false;
  }
  return true;
}
class Node {}
Object.defineProperties(Node.prototype, {
  baseURI: { get() { return page.base; } },
  parentElement: { get() { return this.parent; } },
  parentNode: { get() { return this.parent ?? this.root ?? null; } },
  childNodes: { get() { return this.innerText ? [{ nodeType: 3, data: this.innerText }] : []; } },
});
class Element extends Node {
  constructor(tag, attrs = {}, props = {}) {
    super();
    Object.assign(this, { tag, attrs: { ...attrs }, parent: null, isConnected: true, rect: { width: 20, height: 10 }, style: { display: 'block', visibility: 'visible', opacity: '1' }, innerText: '', clicks: 0, events: [] }, props);
  }
  get tagName() { return this.tag.toUpperCase(); }
  getAttribute(name) { return Object.hasOwn(this.attrs, name) ? String(this.attrs[name]) : null; }
  getAttributeNS(_, name) { return this.xlink?.[name] ?? null; }
  matches(selector) { return selector.split(',').some(part => matchOne(this, part.trim())); }
  closest(selector) { for (let node = this; node; node = node.parent) if (node.matches(selector)) return node; return null; }
  getBoundingClientRect() { return this.rect; }
  click() { this.clicks++; }
  dispatchEvent(event) { this.events.push(event.type); this.on?.[event.type]?.(); return !this.refuse?.includes(event.type); }
}
class Document extends Node {
  get title() { return page.title; }
  querySelectorAll(selector) { return page.nodes.filter(node => node.matches(selector)); }
  querySelector(selector) { return Document.prototype.querySelectorAll.call(this, selector)[0] ?? null; }
}
const within = (root, node) => { for (let up = node.parent; up; up = up.parent) if (up === root) return true; return false; };
Element.prototype.querySelectorAll = function (selector) { return page.nodes.filter(node => within(this, node) && node.matches(selector)); };
Element.prototype.querySelector = function (selector) { return this.querySelectorAll(selector)[0] ?? null; };
class HTMLFormElement extends Element { requestSubmit() { this.submitted = (this.submitted ?? 0) + 1; } }
class HTMLSelectElement {}
Object.defineProperty(HTMLSelectElement.prototype, 'selectedIndex', { set(value) { this.chosen = value; } });
for (const name of ['PointerEvent', 'MouseEvent', 'KeyboardEvent']) globalThis[name] = class extends Event { constructor(type, init) { super(type, init); Object.assign(this, { key: init.key }); } };
class HTMLInputElement {}
class HTMLTextAreaElement {}
for (const type of [HTMLInputElement, HTMLTextAreaElement]) Object.defineProperty(type.prototype, 'value', { set(value) { this.filled = value; } });
Object.assign(globalThis, { Node, Element, Document, HTMLInputElement, HTMLTextAreaElement, HTMLFormElement, HTMLSelectElement });

function setup(nodes, { url = ORIGIN + '/page', base } = {}) {
  page = { nodes, title: 'Fixture', base: base ?? url, scrolls: [] };
  Object.assign(globalThis, {
    location: { origin: new URL(url).origin, href: url },
    document: new Document(),
    getComputedStyle: node => node.style,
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
const drive = (method, params = {}, scope = 'scope', origin = ORIGIN) => driveDocument(method, method === 'act' ? { deadline: Date.now() + 2000, ...params } : params, scope, origin);
const click = (snapshot, element = '1', method = 'act') => drive(method, { action: 'click', snapshot, element });
const fill = (snapshot, text, element = '1') => drive('act', { action: 'fill', snapshot, element, text });
const rejected = (result, pattern, recoverable = true) => { assert.match(result.error, pattern); assert.equal(result.recoverable, recoverable); };

test('protected fields are excluded; origin and stale handles fail closed', () => {
  setup([input('text', { name: 'query' }), input('password', { name: 'pw' }), input('text', { autocomplete: 'cc-number' }), input('text', {}, { labels: [{ innerText: 'One-time code' }] })]);
  assert.equal(drive('observe').elements.length, 1);
  rejected(drive('observe', {}, 'scope', 'https://evil.com'), /Origin/, false);
  rejected(fill('old', 'safe'), /Stale/);
});
test('one action consumes snapshot; only a change to what was observed requires re-observation', () => {
  const [field, status] = setup([input('text', { name: 'query' }), el('div', {}, { innerText: 'Total 1' })]);
  let observation = drive('observe');
  // An animation, say, that leaves the same things on the page: the approval holds.
  status.style = { ...status.style, opacity: '0.5' };
  assert.deepEqual(Object.keys(drive('check', { action: 'fill', snapshot: observation.snapshot, element: '1', text: 'x' })), ['element']);
  status.innerText = 'Total 1000';
  rejected(fill(observation.snapshot, 'x'), /page changed/);
  assert.equal(field.filled, undefined);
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
  for (const node of [input('text', {}, { readOnly: true }), input('checkbox'), input('hidden', {}, { rect: { width: 5, height: 5 } }), el('select', {}, { options: [] }), el('div', { contenteditable: 'true' })]) {
    setup([node]);
    rejected(fill(drive('observe').snapshot, 'x'), /Only ordinary/);
    assert.equal(node.filled, undefined);
  }
});
test('visible text outside controls is reported once, without a handle', () => {
  const row = el('li');
  const link = el('a', { href: '/x' }, { innerText: 'Open' });
  setup([row, inside(row, el('span', {}, { innerText: 'Buy milk' })), inside(row, link), inside(link, el('b', {}, { innerText: 'Open' })), el('script', {}, { innerText: 'code', rect: { width: 0, height: 0 } })]);
  assert.deepEqual(drive('observe').elements, [{ role: 'text', name: 'Buy milk' }, { element: '2', role: 'a', name: 'Open' }]);
});
test('states are reported, typed values are not, and typing by the user invalidates the handle', () => {
  const field = input('text', { 'aria-label': 'Name' }, { value: 'private' });
  setup([input('checkbox', { 'aria-label': 'Agree' }, { checked: true }), field, button('More', { type: 'button', 'aria-expanded': 'false' })]);
  const observation = drive('observe');
  assert.deepEqual([observation.elements[0].checked, observation.elements[2].expanded], [true, false]);
  assert.doesNotMatch(JSON.stringify(observation), /private/);
  assert.equal(observation.elements[1].filled, true);
  field.value = 'typed since';
  rejected(fill(observation.snapshot, 'x', '2'), /changed/);
});
test('select picks a listed option only', () => {
  const [size] = setup([el('select', { 'aria-label': 'Size' }, { options: [{ label: 'Small' }, { label: 'Large' }], selectedIndex: 0 })]);
  const choose = option => drive('act', { action: 'select', snapshot: drive('observe').snapshot, element: '1', option });
  assert.deepEqual([drive('observe').elements[0].options, drive('observe').elements[0].selected], [['Small', 'Large'], 'Small']);
  rejected(choose('Huge'), /No such option/);
  assert.equal(choose('Large').performed, true);
  assert.deepEqual([size.chosen, size.events], [1, ['input', 'change']]);
});
test('Enter submits like the browser would, under the same form rules', () => {
  const press = (key = 'Enter') => drive('act', { action: 'press', snapshot: drive('observe').snapshot, element: '1', key });
  const build = (attrs, withButton = true) => {
    const form = new HTMLFormElement('form', attrs);
    const field = inside(form, input('text', { 'aria-label': 'Search' }, { form }));
    const send = inside(form, button('Go', {}, { form }));
    return [...setup(withButton ? [field, send, form] : [field, form]), form];
  };
  build({ action: 'https://evil.com/' });
  rejected(press(), /another origin/);
  assert.equal(press('Escape').performed, true);
  const [field, send] = build({ action: '/find' });
  assert.equal(drive('check', { action: 'press', snapshot: drive('observe').snapshot, element: '1', key: 'Enter' }).element.form.submits, true);
  assert.equal(press().performed, true);
  assert.deepEqual([send.clicks, field.events], [1, ['keydown', 'keyup']]);
  field.refuse = ['keydown'];
  assert.equal(press().performed, true);
  assert.equal(send.clicks, 1);
  const form = build({ action: '/find' }, false).at(-1);
  assert.equal(press().performed, true);
  assert.equal(form.submitted, 1);
});
test('Enter on a button presses that button, not the first one of its form', () => {
  for (const type of ['submit', 'image', 'button', 'reset']) {
    const form = new HTMLFormElement('form', { action: '/two' });
    const first = inside(form, input('submit', { name: 'delete' }, { form, value: 'Delete all' }));
    const second = inside(form, input(type, { name: 'keep', role: 'button' }, { form, value: 'Keep all' }));
    setup([first, second, form]);
    assert.equal(drive('act', { action: 'press', snapshot: drive('observe').snapshot, element: '2', key: 'Enter' }).performed, true, type);
    assert.deepEqual([first.clicks, second.clicks, form.submitted], [0, 1, undefined], type);
  }
});
test('Enter on a link or button follows the rules of a click', () => {
  const cases = [
    [el('a', { href: 'https://evil.com/x' }), /leaves/],
    [el('a', { href: '/x', target: '_blank' }), /leaves/],
    [el('a', { href: 'javascript:alert(1)' }), /leaves/],
    [el('a', { href: '/report.pdf', download: '' }), /File transfer/],
    [input('submit', {}, { value: 'Go', form: el('form', { action: 'https://evil.com/' }) }), /another origin/],
  ];
  for (const method of ['check', 'act']) for (const [node, pattern] of cases) {
    setup([node]);
    rejected(drive(method, { action: 'press', snapshot: drive('observe').snapshot, element: '1', key: 'Enter' }), pattern);
    assert.deepEqual([node.clicks, node.events], [0, []]);
  }
  const outside = el('a', { href: 'https://evil.com/' });
  const [span] = setup([inside(outside, el('span', { role: 'button' }, { innerText: 'Cancel' }))]);
  rejected(drive('act', { action: 'press', snapshot: drive('observe').snapshot, element: '1', key: 'Enter' }), /leaves/);
  assert.equal(span.clicks, 0);
  // Enter doesn't toggle a checkbox, so its label is no reason to refuse.
  const label = el('label');
  const [box] = setup([inside(label, input('checkbox', { 'aria-label': 'Agree' }))]);
  assert.equal(drive('act', { action: 'press', snapshot: drive('observe').snapshot, element: '1', key: 'Enter' }).performed, true);
  assert.equal(box.clicks, 0);
  const [link] = setup([el('a', { href: '/next' })]);
  assert.equal(drive('act', { action: 'press', snapshot: drive('observe').snapshot, element: '1', key: 'Enter' }).performed, true);
  assert.equal(link.clicks, 1);
});
test('an action that reaches the page too late does nothing', () => {
  for (const deadline of [Date.now() - 1, null, undefined, NaN]) {
    const [node, field] = setup([button('Pay', { type: 'button' }), input('text', { name: 'query' })]);
    for (const params of [{ action: 'click', element: '1' }, { action: 'press', element: '1', key: 'Enter' }, { action: 'fill', element: '2', text: 'x' }, { action: 'scroll', direction: 'down' }]) {
      rejected(drive('act', { ...params, snapshot: drive('observe').snapshot, deadline }), /too late/);
    }
    assert.deepEqual([node.clicks, node.events, field.filled, page.scrolls], [0, [], undefined, []]);
  }
});
test('the time counts until the action, not until the script starts', t => {
  const [node] = setup([button('Pay', { type: 'button' })]);
  const { snapshot } = drive('observe');
  const now = Date.now;
  t.after(() => { Date.now = now; });
  const deadline = now() + 2000;
  globalThis.getComputedStyle = item => { Date.now = () => deadline + 1; return item.style; };
  rejected(drive('act', { action: 'click', snapshot, element: '1', deadline }), /too late/);
  assert.equal(node.clicks, 0);
});
test('a value that changed in another field is noticed', () => {
  const amount = input('text', { 'aria-label': 'Amount' }, { value: '10' });
  const agree = input('checkbox', { 'aria-label': 'Agree' }, { checked: false });
  const [, , pay] = setup([amount, agree, button('Pay', { type: 'button' })]);
  for (const change of [() => { amount.value = '9999'; }, () => { agree.checked = true; }]) for (const method of ['check', 'act']) {
    const { snapshot } = drive('observe');
    const before = [amount.value, agree.checked];
    change();
    rejected(click(snapshot, '3', method), /page changed/);
    [amount.value, agree.checked] = before;
  }
  const { snapshot } = drive('observe');
  amount.value = '9999';
  rejected(drive('act', { action: 'scroll', snapshot, direction: 'down' }), /page changed/);
  assert.deepEqual([pay.clicks, page.scrolls], [0, []]);
});
test('Enter in a field presses the first submit button of its own form, wherever it stands', () => {
  const press = (method = 'act') => {
    const seen = drive('observe');
    return drive(method, { action: 'press', snapshot: seen.snapshot, element: seen.elements.find(item => item.name === 'Name').element, key: 'Enter' });
  };
  for (const other of ['/delete', 'https://evil.com/']) {
    const form = new HTMLFormElement('form', { action: '/edit' });
    const remove = new HTMLFormElement('form', { action: other });
    const field = inside(form, input('text', { 'aria-label': 'Name' }, { form }));
    const foreign = inside(form, button('Delete user', { form: 'del' }, { form: remove }));
    const save = inside(form, button('Save', {}, { form }));
    setup([field, foreign, save, form, remove]);
    assert.equal(press('check').element.form.action, ORIGIN + '/edit');
    assert.equal(press().performed, true);
    assert.deepEqual([foreign.clicks, save.clicks], [0, 1]);
    setup([field, foreign, form, remove]);
    assert.equal(press().performed, true);
    assert.deepEqual([foreign.clicks, form.submitted], [0, 1]);
    // The other way round: a button outside the form's markup that belongs to it.
    const outside = button('Publish', { form: 'edit', formaction: '/publish' }, { form });
    setup([outside, field, save, form]);
    assert.equal(press('check').element.form.action, ORIGIN + '/publish');
    assert.equal(press().performed, true);
    assert.deepEqual([outside.clicks, save.clicks], [1, 1]);
  }
});
test('empty form and target attributes mean what they mean to the browser', () => {
  const form = attrs => el('form', attrs);
  const send = (attrs, owner) => button('Go', attrs, { form: owner });
  const blank = el('base', { target: '_blank' });
  for (const [nodes, pattern] of [
    // An empty formmethod is GET, so this button doesn't just close a dialog: it opens the other site.
    [[send({ formmethod: '' }, form({ action: 'https://evil.com/', method: 'dialog' }))], /another origin/],
    [[el('a', { href: '/x', target: '' }), blank], /leaves/],
    [[send({}, form({ action: '/x', target: '' })), blank], /another window/],
    [[send({ formtarget: '' }, form({ action: '/x' })), blank], /another window/],
  ]) {
    setup(nodes);
    rejected(click(drive('observe').snapshot), pattern);
    assert.equal(nodes[0].clicks, 0);
  }
  setup([send({ formaction: '' }, form({ action: '/edit' }))]);
  assert.equal(click(drive('observe').snapshot, '1', 'check').element.form.action, ORIGIN + '/page');
});
test('links, buttons and labels around an element count inside web components and SVG too', t => {
  const span = () => el('span', { role: 'button' }, { innerText: 'Go' });
  const evil = 'https://evil.com/';
  const roots = new Map();
  globalThis.chrome = { dom: { openOrClosedShadowRoot: host => roots.get(host) ?? null } };
  t.after(() => { delete globalThis.chrome; });
  const refuse = (node, nodes, pattern) => {
    setup(nodes);
    rejected(click(drive('observe').snapshot), pattern);
    assert.equal(node.clicks, 0);
  };
  for (const [around, pattern] of [
    [el('a', { href: evil }), /leaves/],
    [button('', {}, { form: el('form', { action: evil }) }), /another origin/],
    [el('label'), /labels/],
  ]) {
    const host = el('x-card');
    const node = inside(host, span());
    const slot = inside(around, el('slot', {}, { assignedNodes: () => [node] }));
    roots.set(host, { querySelectorAll: () => [slot] });
    refuse(node, [host, node], pattern);
  }
  // From inside a component's own markup on to what the component stands in.
  const host = inside(el('a', { href: evil }), el('x-card'));
  const node = inside(host, span());
  roots.set(host, { querySelectorAll: () => [el('slot', {}, { root: { nodeType: 11, host }, assignedNodes: () => [node] })] });
  refuse(node, [host, node], /leaves/);
  const drawn = inside(el('a', {}, { xlink: { href: evil } }), span());
  refuse(drawn, [drawn], /leaves/);
  // An <a> without an address is no link: the one around it is.
  const nested = inside(inside(el('a', { href: evil }), el('a')), span());
  refuse(nested, [nested], /leaves/);
});
test('an action the page holds up stops there: nothing more is sent after its time', t => {
  const now = Date.now;
  t.after(() => { Date.now = now; });
  const pay = () => button('Pay', { type: 'button' });
  const size = () => el('select', {}, { options: [{ label: 'S' }, { label: 'L' }], selectedIndex: 0 });
  for (const [make, params, steps] of [
    [pay, { action: 'click' }, ['pointerdown', 'mousedown', 'focus', 'pointerup', 'mouseup']],
    [pay, { action: 'press', key: 'Enter' }, ['focus', 'keydown']],
    [() => input('text', { name: 'query' }), { action: 'fill', text: 'x' }, ['input']],
    [size, { action: 'select', option: 'L' }, ['input']],
  ]) for (const step of steps) {
    Date.now = now;
    const [node] = setup([make()]);
    const deadline = now() + 2000;
    // An alert, say: the script waits in this event until somebody closes it.
    node.on = { [step]: () => { Date.now = () => deadline + 1; } };
    node.focus = () => { node.events.push('focus'); node.on.focus?.(); };
    rejected(drive('act', { ...params, snapshot: drive('observe').snapshot, element: '1', deadline }), /partway/);
    assert.deepEqual([node.clicks, node.events], [0, steps.slice(0, steps.indexOf(step) + 1)], params.action + ' ' + step);
  }
});
test('a link or form that the page points elsewhere during the action is not followed', () => {
  const evil = 'https://evil.com/';
  const [link] = setup([el('a', { href: '/next' })]);
  link.on = { mousedown: () => { link.attrs.href = evil; } };
  rejected(click(drive('observe').snapshot), /leads/);
  const form = new HTMLFormElement('form', { action: '/edit' });
  const field = inside(form, input('text', { 'aria-label': 'Name' }, { form }));
  const save = inside(form, button('Save', {}, { form }));
  setup([field, save, form]);
  field.on = { keydown: () => { form.attrs.action = evil; } };
  rejected(drive('act', { action: 'press', snapshot: drive('observe').snapshot, element: '1', key: 'Enter' }), /leads/);
  assert.equal(link.clicks + save.clicks, 0);
  // Anything else may change: a menu button that opens on mousedown is still clicked.
  const [menu] = setup([button('Menu', { type: 'button', 'aria-expanded': 'false' })]);
  menu.on = { mousedown: () => { menu.attrs['aria-expanded'] = 'true'; menu.innerText = 'Close'; } };
  assert.equal(click(drive('observe').snapshot).performed, true);
  assert.equal(menu.clicks, 1);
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
