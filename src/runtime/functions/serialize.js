/**
 * PHP value serialization (`serialize` / `unserialize`).
 *
 * The wire format is PHP's own, not JSON: `s:` lengths are **byte** counts, so
 * a serialized blob produced here can be read by PHP and vice versa. Keeping the
 * same format matters because templates routinely store these blobs in files,
 * sessions and caches shared with PHP code.
 */

import { toArray, toStr } from '../values.js';

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIndexKey(key) {
  return /^(0|[1-9][0-9]*)$/.test(String(key));
}

/** Bytes in the UTF-8 encoding — PHP measures string length in bytes. */
function byteLength(text) {
  return Buffer.byteLength(text, 'utf8');
}

export function phpSerialize(value, seen = new Set()) {
  switch (typeof value) {
    case 'undefined':
      return 'N;';
    case 'boolean':
      return `b:${value ? 1 : 0};`;
    case 'number':
      if (Number.isNaN(value)) return 'd:NAN;';
      if (!Number.isFinite(value)) return `d:${value > 0 ? 'INF' : '-INF'};`;
      return Number.isInteger(value) ? `i:${value};` : `d:${value};`;
    case 'bigint':
      return `i:${value};`;
    case 'string':
      return `s:${byteLength(value)}:"${value}";`;
    case 'function':
      return 'N;';
    case 'object':
      break;
    default:
      return 'N;';
  }
  if (value === null) return 'N;';
  if (seen.has(value)) {
    throw new Error('serialize(): recursive references are not supported');
  }
  seen.add(value);
  try {
    const entries = Array.isArray(value)
      ? value.map((item, index) => [index, item])
      : Object.entries(value);
    let body = '';
    for (const [key, item] of entries) {
      body += isIndexKey(key) ? `i:${Number(key)};` : `s:${byteLength(String(key))}:"${key}";`;
      body += phpSerialize(item, seen);
    }
    return `a:${entries.length}:{${body}}`;
  } finally {
    seen.delete(value);
  }
}

export function phpUnserialize(text) {
  const source = toStr(text);
  let pos = 0;

  const fail = (why) => {
    throw new Error(`${why} at offset ${pos}`);
  };

  const expect = (token) => {
    if (source.startsWith(token, pos)) {
      pos += token.length;
      return;
    }
    fail(`expected "${token}"`);
  };

  const readUntil = (end) => {
    const at = source.indexOf(end, pos);
    if (at === -1) fail(`missing "${end}"`);
    const chunk = source.slice(pos, at);
    pos = at + end.length;
    return chunk;
  };

  const readLength = () => {
    const raw = readUntil(':');
    const size = Number.parseInt(raw, 10);
    if (!Number.isFinite(size) || size < 0) fail('bad length');
    return size;
  };

  /** Reads a length-prefixed UTF-8 payload (`s:` / `O:` names). */
  const readBytes = (size) => {
    let bytes = 0;
    let end = pos;
    while (bytes < size) {
      const code = source.codePointAt(end);
      if (code === undefined) fail('string runs past the end of input');
      bytes += Buffer.byteLength(String.fromCodePoint(code), 'utf8');
      end += String.fromCodePoint(code).length;
    }
    const text = source.slice(pos, end);
    pos = end;
    return text;
  };

  const readValue = () => {
    if (pos >= source.length) fail('unexpected end of input');
    const type = source[pos];
    pos += 1;
    if (type === 'N') {
      expect(';'); // `N;` is the only form without a colon
      return null;
    }
    expect(':');
    switch (type) {
      case 'b': {
        const raw = readUntil(';');
        return raw === '1';
      }
      case 'i':
        return Number.parseInt(readUntil(';'), 10);
      case 'd': {
        const raw = readUntil(';');
        if (raw === 'NAN') return Number.NaN;
        if (raw === 'INF') return Number.POSITIVE_INFINITY;
        if (raw === '-INF') return Number.NEGATIVE_INFINITY;
        return Number.parseFloat(raw);
      }
      case 's': {
        const size = readLength();
        expect('"');
        // `size` counts UTF-8 bytes, not characters: walk bytes to find the
        // closing quote so multi-byte strings are cut at the right place.
        const text = readBytes(size);
        expect('";');
        return text;
      }
      case 'O': {
        // `O:<len>:"Class":<n>:{...}`. JHP has no PHP class to instantiate, so
        // the properties are returned on a plain object tagged with the class
        // name (non-enumerable, so it survives neither json_encode nor a
        // round-trip through serialize()). Failing outright, as before, made
        // every object payload unreadable.
        const nameSize = readLength();
        expect('"');
        const className = readBytes(nameSize);
        expect('":');
        const count = readLength();
        expect('{');
        const out = {};
        for (let i = 0; i < count; i += 1) {
          const key = readValue();
          const item = readValue();
          out[String(key)] = item;
        }
        expect('}');
        Object.defineProperty(out, '__phpClass', { value: className, enumerable: false });
        return out;
      }
      case 'a': {
        const count = readLength();
        expect('{');
        const isList = [];
        const pairs = [];
        for (let i = 0; i < count; i += 1) {
          const key = readValue();
          const item = readValue();
          pairs.push([key, item]);
          isList.push(Number.isInteger(key) && key === i);
        }
        expect('}');
        if (isList.every(Boolean)) return pairs.map(([, item]) => item);
        const out = {};
        for (const [key, item] of pairs) out[String(key)] = item;
        return out;
      }
      default:
        return fail(`unknown type "${type}"`);
    }
  };

  const value = readValue();
  if (pos !== source.length) fail('trailing data');
  return value;
}

export function install(rt) {
  const def = (name, fn) => rt.define(name, fn);

  def('serialize', (value) => phpSerialize(value));
  def('unserialize', (text) => {
    try {
      return phpUnserialize(toStr(text));
    } catch (error) {
      rt.warning(`unserialize(): ${error.message}`);
      return false;
    }
  });
  def('var_export', (value, returnValue = false) => {
    const text = exportValue(value, 0);
    if (returnValue) return text;
    rt.echo(text);
    return null;
  });
  // keep `toArray` referenced so tree-shakers don't drop the shared helper
  void toArray;
}

function exportValue(value, depth) {
  const pad = '  '.repeat(depth + 1);
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (typeof value === 'string') return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  const entries = Array.isArray(value) ? value.map((item, index) => [index, item]) : Object.entries(value);
  if (!entries.length) return 'array (\n)';
  const body = entries
    .map(([key, item]) => `${pad}${isIndexKey(key) ? key : `'${key}'`} => ${exportValue(item, depth + 1)},`)
    .join('\n');
  return `array (\n${body}\n${'  '.repeat(depth)})`;
}
