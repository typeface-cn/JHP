/**
 * PCRE-compatible regular expression helpers on top of JavaScript RegExp.
 *
 * Patterns use PHP delimiters: `preg_match('/^ab+c$/i', $subject)`.
 */

import { toStr, toNum, toArray } from '../values.js';

const PAIRS = { '(': ')', '[': ']', '{': '}', '<': '>' };

/** Converts a PHP pattern (`/foo/iu`) into a JS RegExp. */
export function toRegExp(pattern, { global = false, indices = false } = {}) {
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
  if (indices) flags.add('d'); // needed for PREG_OFFSET_CAPTURE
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

const PREG_OFFSET_CAPTURE = 256;
const PREG_SPLIT_NO_EMPTY = 1;
const PREG_PATTERN_ORDER = 1;
const PREG_SET_ORDER = 2;
const MATCH_GUARD = 100000;

/** UTF-8 byte offset of `charIndex` inside `text` (PHP offsets are bytes). */
function byteOffset(text, charIndex) {
  return Buffer.byteLength(text.slice(0, charIndex), 'utf8');
}

/** Replaces `$variables` in a replacement string with the captured groups. */
function expandReplacement(replacement, groups) {
  return replacement.replace(/\$(\d+)/g, (match, n) => groups[Number(n)] ?? '');
}

function clearMatches(matches) {
  if (!matches || typeof matches !== 'object') return false;
  for (const key of Object.keys(matches)) delete matches[key];
  return true;
}

export function install(rt) {
  const def = (name, fn) => rt.define(name, fn);

  /** Compiles a pattern the way PHP reports it: warning + false, never a throw. */
  const compile = (pattern, options) => {
    try {
      return toRegExp(pattern, options);
    } catch (error) {
      rt.warning(`preg_match(): ${error.message}`);
      return null;
    }
  };

  def('preg_match', (pattern, subject, matches, flags = 0, offset = 0) => {
    const re = compile(pattern, { indices: Boolean(Number(flags) & PREG_OFFSET_CAPTURE) });
    if (re === null) return false;
    const text = toStr(subject);
    const rawOffset = Math.trunc(toNum(offset));
    const start = rawOffset < 0 ? Math.max(0, text.length + rawOffset) : rawOffset;
    if (start > text.length) {
      clearMatches(matches);
      return 0;
    }
    const slice = text.slice(start);
    const baseBytes = byteOffset(text, start);
    const result = re.exec(slice);
    if (!result) {
      clearMatches(matches);
      return 0;
    }
    const values = [...result];
    if (!clearMatches(matches)) return 1;
    values.forEach((value, i) => {
      matches[i] = flags & PREG_OFFSET_CAPTURE
        ? [value ?? '', result.indices && result.indices[i] ? baseBytes + byteOffset(slice, result.indices[i][0]) : -1]
        : value ?? '';
    });
    if (flags & PREG_OFFSET_CAPTURE) matches.index = baseBytes + byteOffset(slice, result.index);
    else matches.index = start + result.index;
    return 1;
  });

  def('preg_match_all', (pattern, subject, matches, flags = PREG_PATTERN_ORDER, offset = 0) => {
    const re = compile(pattern, { global: true, indices: true });
    if (re === null) return false;
    const text = toStr(subject);
    const rawOffset = Math.trunc(toNum(offset));
    const start = rawOffset < 0 ? Math.max(0, text.length + rawOffset) : rawOffset;
    const slice = text.slice(start);
    const baseBytes = byteOffset(text, start);
    const rows = [];
    let m;
    let steps = 0;
    while ((m = re.exec(slice)) !== null) {
      if (steps++ >= MATCH_GUARD) {
        rt.warning(`preg_match_all(): stopped after ${MATCH_GUARD} matches`);
        break;
      }
      const row = [...m];
      rows.push(
        flags & PREG_OFFSET_CAPTURE
          ? row.map((value, i) => [
              value ?? '',
              m.indices && m.indices[i] ? baseBytes + byteOffset(slice, m.indices[i][0]) : -1,
            ])
          : row,
      );
      if (m[0] === '') re.lastIndex += 1;
    }
    if (!clearMatches(matches)) return rows.length;
    if (flags === PREG_SET_ORDER) {
      rows.forEach((row, i) => {
        matches[i] = row;
      });
    } else {
      const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
      for (let i = 0; i < width; i += 1) matches[i] = rows.map((row) => row[i] ?? '');
    }
    return rows.length;
  });

  def('preg_replace', (pattern, replacement, subject, limit = -1) => {
    const max = Math.trunc(toNum(limit));
    const apply = (text) => {
      const patterns = Array.isArray(pattern) ? pattern : [pattern];
      const replacements = Array.isArray(replacement) ? replacement : [replacement];
      let out = toStr(text);
      for (let i = 0; i < patterns.length; i += 1) {
        const re = compile(patterns[i], { global: true });
        if (re === null) return null;
        const rep = replacements[i] !== undefined ? replacements[i] : replacements[0];
        let count = 0;
        out = out.replace(re, (...args) => {
          const groups = args.slice(0, -2);
          if (max >= 0 && count >= max) return args[0];
          count += 1;
          if (typeof rep === 'function') return rep(...groups);
          return expandReplacement(toStr(rep), groups);
        });
      }
      return out;
    };

    if (Array.isArray(subject)) {
      const out = subject.map(apply);
      return out.some((item) => item === null) ? null : out;
    }
    return apply(subject);
  });

  def('preg_replace_callback', (pattern, callback, subject, limit = -1) => {
    const max = Math.trunc(toNum(limit));
    const apply = (text) => {
      const re = compile(pattern, { global: true });
      if (re === null) return null;
      let count = 0;
      return toStr(text).replace(re, (...args) => {
        const groups = args.slice(0, -2);
        if (max >= 0 && count >= max) return args[0];
        count += 1;
        return callback(groups);
      });
    };
    if (Array.isArray(subject)) {
      const out = subject.map(apply);
      return out.some((item) => item === null) ? null : out;
    }
    return apply(subject);
  });

  def('preg_split', (pattern, subject, limit = -1, flags = 0) => {
    const re = compile(pattern, { global: true });
    if (re === null) return false;
    const max = Math.trunc(toNum(limit));
    const text = toStr(subject);
    const parts = [];
    let last = 0;
    let m;
    let steps = 0;
    while ((m = re.exec(text)) !== null) {
      if (steps++ >= MATCH_GUARD) break;
      if (max > 0 && parts.length >= max - 1) break; // the tail keeps the rest
      parts.push(text.slice(last, m.index));
      last = m.index + m[0].length;
      if (m[0] === '') re.lastIndex += 1;
    }
    parts.push(text.slice(last));
    return flags & PREG_SPLIT_NO_EMPTY ? parts.filter((part) => part !== '') : parts;
  });

  def('preg_quote', (text, delimiter = null) => {
    let out = toStr(text).replace(/[.\\+*?[^\]$(){}=!<>|:\-#]/g, '\\$&');
    if (delimiter) out = out.split(toStr(delimiter)).join('\\' + delimiter);
    return out;
  });

  def('preg_grep', (pattern, array, flags = 0) => {
    const re = compile(pattern);
    if (re === null) return false;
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
