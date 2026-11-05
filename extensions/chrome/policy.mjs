export function webOrigin(url) {
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Only HTTP(S) tabs can be shared');
  if (parsed.username || parsed.password) throw new Error('URLs with credentials cannot be shared');
  return parsed.origin;
}
export function validateAction(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Action object required');
  const fields = { click: ['action', 'snapshot', 'element'], fill: ['action', 'snapshot', 'element', 'text'], scroll: ['action', 'snapshot', 'direction'] }[value.action];
  if (!fields || Object.keys(value).length !== fields.length || fields.some(key => typeof value[key] !== 'string')) throw new Error('Invalid action');
  if (Object.keys(value).some(key => !fields.includes(key)) || !value.snapshot) throw new Error('Invalid action fields');
  if (value.action === 'fill' && new TextEncoder().encode(value.text).length > 8192) throw new Error('Text too long');
  if (value.action === 'scroll' && !['up', 'down'].includes(value.direction)) throw new Error('Invalid scroll direction');
  return value;
}
