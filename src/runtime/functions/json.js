/**
 * JSON functions with PHP-compatible container shapes.
 */

import { isPlainObject, toStr } from '../values.js';

const JSON_HEX_TAG = 1;
const JSON_HEX_AMP = 2;
const JSON_HEX_APOS = 4;
const JSON_HEX_QUOT = 8;
const JSON_PRETTY_PRINT = 128;
const JSON_THROW_ON_ERROR = 4194304;

let lastError = 0;
let lastErrorMessage = 'No error';

export const JSON_ERRORS = {
  0: 'No error',
  1: 'Maximum stack depth exceeded',
  2: 'State mismatch (invalid or malformed JSON)',
  3: 'Control character error, possibly incorrectly encoded',
  4: 'Syntax error',
  5: 'Malformed UTF-8 characters, possibly incorrectly encoded',
  6: 'Recursion detected',
  7: 'Inf and NaN cannot be JSON encoded',
  8: 'Type is not supported',
};

function quote(text, options) {
  let out = JSON.stringify(text);
  if (options & JSON_HEX_TAG) out = out.replace(/</g, '\\u003C').replace(/>/g, '\\u003E');
  if (options & JSON_HEX_AMP) out = out.replace(/&/g, '\\u0026');
  if (options & JSON_HEX_APOS) out = out.replace(/'/g, '\\u0027');
  if (options & JSON_HEX_QUOT) out = out.replace(/"/g, '\\u0022');
  return out;
}

function encodeValue(value, options, depth, seen) {
  const pretty = (options & JSON_PRETTY_PRINT) !== 0;
  const pad = '    '.repeat(depth + 1);
  const closePad = '    '.repeat(depth);

  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return quote(value, options);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw Object.assign(new Error(JSON_ERRORS[7]), { code: 7 });
    }
    return String(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'function' || typeof value === 'symbol') return 'null';
  if (value instanceof Date) return quote(value.toISOString(), options);
  if (Array.isArray(value) && value.length === 0) return '[]';
  if (!Array.isArray(value) && isPlainObject(value) && Object.keys(value).length === 0) return '{}';

  if (depth > 512) throw Object.assign(new Error(JSON_ERRORS[1]), { code: 1 });
  if (seen.has(value)) throw Object.assign(new Error(JSON_ERRORS[6]), { code: 6 });

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = value.map((item) => encodeValue(item, options, depth + 1, seen));
      return pretty
        ? `[\n${pad}${items.join(`,\n${pad}`)}\n${closePad}]`
        : `[${items.join(',')}]`;
    }
    if (typeof value.toJSON === 'function') {
      return encodeValue(value.toJSON(), options, depth + 1, seen);
    }
    const keys = Object.keys(value).filter((k) => value[k] !== undefined && typeof value[k] !== 'function');
    if (!keys.length) return '{}';
    const items = keys.map(
      (key) => `${quote(key, options)}:${pretty ? ' ' : ''}${encodeValue(value[key], options, depth + 1, seen)}`,
    );
    return pretty
      ? `{\n${pad}${items.join(`,\n${pad}`)}\n${closePad}}`
      : `{${items.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

export function install(rt) {
  const def = (name, fn) => rt.define(name, fn);

  def('json_encode', (value, options = 0, depth = 512) => {
    try {
      lastError = 0;
      lastErrorMessage = JSON_ERRORS[0];
      return encodeValue(value, Number(options) || 0, 0, new Set());
    } catch (error) {
      lastError = error.code || 4;
      lastErrorMessage = JSON_ERRORS[lastError] || error.message;
      if (Number(options) & JSON_THROW_ON_ERROR) throw error;
      return false;
    }
  });

  def('json_decode', (json, assoc = true, depth = 512, options = 0) => {
    try {
      lastError = 0;
      lastErrorMessage = JSON_ERRORS[0];
      const parsed = JSON.parse(toStr(json));
      return assoc ? toPhp(parsed) : parsed;
    } catch (error) {
      lastError = 4;
      lastErrorMessage = JSON_ERRORS[4];
      if (Number(options) & JSON_THROW_ON_ERROR) throw error;
      return null;
    }
  });

  def('json_last_error', () => lastError);
  def('json_last_error_msg', () => lastErrorMessage);
  def('json_validate', (json) => {
    try {
      JSON.parse(toStr(json));
      return true;
    } catch {
      return false;
    }
  });
}

/** Converts parsed JSON into PHP-shaped arrays (null-prototype objects). */
export function toPhp(value) {
  if (Array.isArray(value)) return value.map(toPhp);
  if (value && typeof value === 'object') {
    const out = Object.create(null);
    for (const [k, v] of Object.entries(value)) out[k] = toPhp(v);
    return out;
  }
  return value;
}
