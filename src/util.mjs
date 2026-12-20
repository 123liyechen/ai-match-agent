import { createHash, randomBytes, randomUUID } from 'node:crypto';

export const nowIso = () => new Date().toISOString();
export const newId = (prefix) => `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
export const newToken = () => randomBytes(32).toString('base64url');
export const sha256 = (text) => createHash('sha256').update(String(text), 'utf8').digest('hex');

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

export function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

export function deepEqual(a, b) {
  return stableStringify(a) === stableStringify(b);
}

export function normalizeForMatch(value) {
  return String(value ?? '').toLowerCase().replace(/[\s\u3000]+/g, '');
}

export function assertString(value, name, { required = true, max = 20000 } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new WorkflowInputError(`${name} 不能为空`);
    return undefined;
  }
  if (typeof value !== 'string') throw new WorkflowInputError(`${name} 必须是字符串`);
  const text = value.trim();
  if (required && text.length === 0) throw new WorkflowInputError(`${name} 不能为空`);
  if (text.length > max) throw new WorkflowInputError(`${name} 超过 ${max} 个字符上限`);
  return text;
}

export function redactText(text, max = 80) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

export class WorkflowInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WorkflowInputError';
    this.code = 'INVALID_INPUT';
  }
}
