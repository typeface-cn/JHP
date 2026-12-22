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
  // Replace only inside the payload: `JSON.stringify` decides where the
  // structural quotes go, and rewriting whole-result `"` characters (as this
  // used to) turned the keys into `\u0022a\u0022` and produced invalid JSON.
  let body = JSON.stringify(text).slice(1, -1);
  if (options & JSON_HEX_TAG) body = body.replace(/</g, '\\u003C').replace(/>/g, '\\u003E');
  if (options & JSON_HEX_AMP) body = body.replace(/&/g, '\\u0026');
  if (options & JSON_HEX_APOS) body = body.replace(/'/g, '\\u0027');
  if (options & JSON_HEX_QUOT) body = body.replace(/\\"/g, '\\u0022');
  return `"${body}"`;
}

function encodeValue(value, options, depth, seen, maxDepth = 512) {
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

  if (depth >= maxDepth) throw Object.assign(new Error(JSON_ERRORS[1]), { code: 1 });
  if (seen.has(value)) throw Object.assign(new Error(JSON_ERRORS[6]), { code: 6 });

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = value.map((item) => encodeValue(item, options, depth + 1, seen, maxDepth));
      return pretty
        ? `[\n${pad}${items.join(`,\n${pad}`)}\n${closePad}]`
        : `[${items.join(',')}]`;
    }
    if (typeof value.toJSON === 'function') {
      return encodeValue(value.toJSON(), options, depth + 1, seen, maxDepth);
    }
    const keys = Object.keys(value).filter((k) => value[k] !== undefined && typeof value[k] !== 'function');
    if (!keys.length) return '{}';
    const items = keys.map(
      (key) => `${quote(key, options)}:${pretty ? ' ' : ''}${encodeValue(value[key], options, depth + 1, seen, maxDepth)}`,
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
  // `json_last_error()` is per request in PHP. A module-level variable made one
  // request's failure visible to the next one served by the same process.
  const state = { code: 0, message: JSON_ERRORS[0] };

  def('json_encode', (value, options = 0, depth = 512) => {
    const flags = Number(options) || 0;
    try {
      state.code = 0;
      state.message = JSON_ERRORS[0];
      return encodeValue(value, flags, 0, new Set(), Math.max(1, Math.trunc(Number(depth) || 512)));
    } catch (error) {
      state.code = error.code || 4;
      state.message = JSON_ERRORS[state.code] || error.message;
      if (flags & JSON_THROW_ON_ERROR) throw error;
      return false;
    }
  });

  def('json_decode', (json, assoc = true, depth = 512, options = 0) => {
    const flags = Number(options) || 0;
    try {
      state.code = 0;
      state.message = JSON_ERRORS[0];
      const parsed = JSON.parse(toStr(json));
      return assoc ? toPhp(parsed) : parsed;
    } catch (error) {
      state.code = 4;
      state.message = JSON_ERRORS[4];
      if (flags & JSON_THROW_ON_ERROR) throw error;
      return null;
    }
  });

  def('json_last_error', () => state.code);
  def('json_last_error_msg', () => state.message);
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
