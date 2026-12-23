export const TEXT_LIMIT = 8192;
export function webOrigin(url) {
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Only HTTP(S) tabs can be shared');
  if (parsed.username || parsed.password) throw new Error('URLs with credentials cannot be shared');
  return parsed.origin;
}
export function validateAction(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Action object required');
  const fields = { click: ['action', 'snapshot', 'element'], fill: ['action', 'snapshot', 'element', 'text'], scroll: ['action', 'snapshot', 'direction'], select: ['action', 'snapshot', 'element', 'option'], press: ['action', 'snapshot', 'element', 'key'] }[value.action];
  if (!fields || Object.keys(value).length !== fields.length || fields.some(key => typeof value[key] !== 'string')) throw new Error('Invalid action');
  if (Object.keys(value).some(key => !fields.includes(key)) || !value.snapshot) throw new Error('Invalid action fields');
  // Characters (Unicode scalars), matching the MCP schema's maxLength and Rust's chars().count().
  if (value.action === 'fill' && [...value.text].length > TEXT_LIMIT) throw new Error('Text too long');
  if (value.action === 'scroll' && !['up', 'down'].includes(value.direction)) throw new Error('Invalid scroll direction');
  if (value.action === 'press' && !['Enter', 'Escape'].includes(value.key)) throw new Error('Only Enter and Escape can be pressed');
  return value;
}
// Control, zero-width and bidi-override characters let a page or agent disguise preview text.
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb]/g;
export function clean(value, max = 120) {
  const text = String(value ?? '').replace(HIDDEN, ' ').replace(/\s+/g, ' ').trim();
  const chars = [...text];
  return chars.length > max ? chars.slice(0, max).join('') + '…' : text;
}
const ELEMENT_FIELDS = { tag: 20, role: 40, type: 20, name: 80, text: 160, ariaLabel: 120, title: 120, label: 120, placeholder: 120, href: 300, target: 40 };
// Built only from validated agent input, the granted origin and the page details returned by
// dom.mjs ("check"). Every element field is page-controlled and the popup labels it as such.
export function preview(action, details, origin) {
  const out = { action: action.action, origin };
  if (action.action === 'scroll') out.direction = action.direction;
  if (action.action === 'fill') { out.text = clean(action.text, 300); out.textLength = [...action.text].length; }
  if (action.action === 'select') out.option = clean(action.option);
  if (action.action === 'press') out.key = action.key;
  const element = details?.element;
  if (element && typeof element === 'object') {
    out.element = {};
    for (const [key, max] of Object.entries(ELEMENT_FIELDS)) if (element[key]) out.element[key] = clean(element[key], max);
    if (element.download) out.element.download = true;
    const form = element.form;
    if (form && typeof form === 'object') out.element.form = { action: clean(form.action, 300), method: clean(form.method, 10), target: clean(form.target, 40), submits: form.submits === true };
  }
  return out;
}
