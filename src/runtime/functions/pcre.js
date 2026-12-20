/**
 * PCRE-compatible regular expression helpers on top of JavaScript RegExp.
 *
 * Patterns use PHP delimiters: `preg_match('/^ab+c$/i', $subject)`.
 */

import { toStr, toArray } from '../values.js';

const PAIRS = { '(': ')', '[': ']', '{': '}', '<': '>' };

/** Converts a PHP pattern (`/foo/iu`) into a JS RegExp. */
export function toRegExp(pattern, { global = false } = {}) {
  const source = toStr(pattern);
  if (!source) throw new Error('preg: Empty regular expression');

  let body;
  let modifiers = '';
  const delimiter = source[0];

  if (/[a-zA-Z0-9\\\s]/.test(delimiter)) {
    // No delimiter: treat the whole string as the pattern body.
    body = source;
  } else {
    const closing = PAIRS[delimiter] || delimiter;
    let end = -1;
    for (let i = source.length - 1; i > 0; i--) {
      if (source[i] !== closing) continue;
      if (source[i - 1] === '\\') continue;
      end = i;
      break;
    }
    if (end === -1) throw new Error(`preg: No ending delimiter '${closing}' found`);
    body = source.slice(1, end);
    modifiers = source.slice(end + 1).replace(/\s+/g, '');
  }

  const flags = new Set();
  if (global || modifiers.includes('g')) flags.add('g');
  if (modifiers.includes('i')) flags.add('i');
  if (modifiers.includes('m')) flags.add('m');
  if (modifiers.includes('s')) flags.add('s');
  if (modifiers.includes('u')) flags.add('u');
  if (modifiers.includes('y')) flags.add('y');
  if (modifiers.includes('A')) {
    if (!body.startsWith('^')) body = '^' + body;
  }
  if (modifiers.includes('D')) {
    body = body.replace(/\$$/, '(?!\\n)');
  }

  // Common PCRE constructs that differ from JavaScript.
  body = body
    .replace(/\(\?P<([a-zA-Z_][a-zA-Z0-9_]*)>/g, '(?<$1>')
    .replace(/\(\?P=([a-zA-Z_][a-zA-Z0-9_]*)\)/g, '\\k<$1>')
    .replace(/\\A/g, '^')
    .replace(/\\Z|\\z/g, '$');

  try {
    return new RegExp(body, [...flags].join(''));
  } catch (error) {
    throw new Error(`preg: ${error.message}`);
  }
}

function fillMatches(matches, values, flags) {
  if (!matches || typeof matches !== 'object') return;
  for (const key of Object.keys(matches)) delete matches[key];
  const captureOffsets = (flags & 256) !== 0;
  values.forEach((value, index) => {
    if (captureOffsets && value && typeof value === 'object' && 'offset' in value) {
      matches[index] = value;
    } else {
      matches[index] = value;
    }
  });
}

export function install(rt) {
  const def = (name, fn) => rt.define(name, fn);

  def('preg_match', (pattern, subject, matches, flags = 0, offset = 0) => {
    const re = toRegExp(pattern);
    const text = toStr(subject);
    const slice = text.slice(Math.trunc(offset));
    const result = re.exec(slice);
    if (!result) {
      fillMatches(matches, [], flags);
      return 0;
    }
    const values = [...result];
    if (flags & 256) {
      // PREG_OFFSET_CAPTURE: [value, byteOffset]
      const base = slice.lastIndexOf(result[0]) + Math.trunc(offset);
    }
    fillMatches(matches, values, flags);
    if (matches && typeof matches === 'object') {
      matches.index = result.index + Math.trunc(offset);
    }
    return 1;
  });

  def('preg_match_all', (pattern, subject, matches, flags = 1, offset = 0) => {
    const re = toRegExp(pattern, { global: true });
    const text = toStr(subject).slice(Math.trunc(offset));
    const found = [];
    let m;
    let guard = 0;
    while ((m = re.exec(text)) !== null && guard++ < 100000) {
      found.push([...m]);
      if (m[0] === '') re.lastIndex++;
    }
    if (flags === 2) {
      fillMatches(matches, found, 0);
    } else {
      const columns = [];
      const width = found.reduce((max, row) => Math.max(max, row.length), 0);
      for (let i = 0; i < width; i++) columns.push(found.map((row) => row[i]));
      fillMatches(matches, columns, 0);
    }
    return found.length;
  });

  def('preg_replace', (pattern, replacement, subject, limit = -1) => {
    const apply = (text) => {
      const patterns = Array.isArray(pattern) ? pattern : [pattern];
      const replacements = Array.isArray(replacement) ? replacement : [replacement];
      let out = toStr(text);
      patterns.forEach((p, i) => {
        const re = toRegExp(p, { global: true });
        const rep = replacements[i] !== undefined ? replacements[i] : replacements[0];
        out = out.replace(re, (...args) => {
          const groups = args.slice(0, -2);
          if (typeof rep === 'function') return rep(...groups);
          return toStr(rep).replace(/\$(\d+)/g, (_, n) => groups[Number(n)] ?? '');
        });
      });
      return out;
    };

    if (Array.isArray(subject)) return subject.map(apply);
    return apply(subject);
  });

  def('preg_replace_callback', (pattern, callback, subject, limit = -1) => {
    const re = toRegExp(pattern, { global: true });
    if (Array.isArray(subject)) return subject.map((s) => toStr(s).replace(re, (...args) => callback(args.slice(0, -2))));
    return toStr(subject).replace(re, (...args) => callback(args.slice(0, -2)));
  });

  def('preg_split', (pattern, subject, limit = -1, flags = 0) => {
    const re = toRegExp(pattern, { global: true });
    let parts = toStr(subject).split(re);
    if (flags & 1) parts = parts.filter((p) => p !== '');
    const n = Math.trunc(limit);
    if (n > 0 && parts.length > n) {
      parts = parts.slice(0, n - 1).concat(parts.slice(n - 1).join(''));
    }
    return parts;
  });

  def('preg_quote', (text, delimiter = null) => {
    let out = toStr(text).replace(/[.\\+*?[^\]$(){}=!<>|:\-#]/g, '\\$&');
    if (delimiter) out = out.split(toStr(delimiter)).join('\\' + delimiter);
    return out;
  });

  def('preg_grep', (pattern, array, flags = 0) => {
    const re = toRegExp(pattern);
    const out = Array.isArray(array) ? [] : Object.create(null);
    for (const [k, v] of Object.entries(array)) {
      const matched = re.test(toStr(v));
      if (flags & 1 ? !matched : matched) {
        if (Array.isArray(out)) out.push(v);
        else out[k] = v;
      }
    }
    return out;
  });

  def('preg_last_error', () => 0);
}
