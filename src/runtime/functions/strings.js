/**
 * PHP-style string functions.
 */

import crypto from 'node:crypto';
import { toStr, toNum, isPhpArray, toArray, parseQuery, buildQuery } from '../values.js';
import { vsprintf, numberFormat } from './output.js';

const DEFAULT_TRIM_CHARS = ' \t\n\r\0\x0B';

function trimSet(charlist) {
  return new Set(Array.from(charlist === undefined ? DEFAULT_TRIM_CHARS : String(charlist)));
}

function trimGeneric(value, charlist, side) {
  const chars = trimSet(charlist);
  let str = toStr(value);
  if (chars.size === 0) return str;
  let start = 0;
  let end = str.length;
  if (side !== 'right') {
    while (start < end && chars.has(str[start])) start++;
  }
  if (side !== 'left') {
    while (end > start && chars.has(str[end - 1])) end--;
  }
  return str.slice(start, end);
}

export function install(rt) {
  const def = (name, fn) => rt.define(name, fn);

  // ---------------------------------------------------------------- basics

  // PHP measures strings in bytes. JHP stores them as JS strings, so the byte
  // count is the UTF-8 length — the same number `Content-Length` and every
  // length check inside a template expects.
  def('strlen', (value) => Buffer.byteLength(toStr(value), 'utf8'));
  // `iconv_strlen` counts characters in the target encoding, so it stays a
  // code-point count.
  def('iconv_strlen', (value) => Array.from(toStr(value)).length);

  def('substr', (value, start, length) => {
    // Slice by code point, never by UTF-16 unit: cutting "😀" in half yields an
    // unpaired surrogate that no encoder can round-trip.
    const chars = Array.from(toStr(value));
    const n = chars.length;
    let s = Math.trunc(toNum(start));
    if (s < 0) s = Math.max(0, n + s);
    if (s > n) return '';
    if (length === undefined || length === null) return chars.slice(s).join('');
    let len = Math.trunc(toNum(length));
    if (len < 0) return chars.slice(s, Math.max(s, n + len)).join('');
    return chars.slice(s, s + len).join('');
  });

  def('strtolower', (v) => toStr(v).toLowerCase());
  def('strtoupper', (v) => toStr(v).toUpperCase());
  def('lcfirst', (v) => {
    const s = toStr(v);
    return s ? s[0].toLowerCase() + s.slice(1) : s;
  });
  def('ucfirst', (v) => {
    const s = toStr(v);
    return s ? s[0].toUpperCase() + s.slice(1) : s;
  });
  def('ucwords', (v, delimiters = ' \t\r\n\f\v') => {
    const re = new RegExp(`(^|[${escapeRe(delimiters)}])([a-z])`, 'g');
    return toStr(v).replace(re, (m, p, c) => p + c.toUpperCase());
  });

  def('trim', (v, chars) => trimGeneric(v, chars, 'both'));
  def('ltrim', (v, chars) => trimGeneric(v, chars, 'left'));
  def('rtrim', (v, chars) => trimGeneric(v, chars, 'right'));
  def('chop', (v, chars) => trimGeneric(v, chars, 'right'));

  def('strrev', (v) => Array.from(toStr(v)).reverse().join(''));
  def('str_repeat', (v, times) => toStr(v).repeat(Math.max(0, Math.trunc(toNum(times)))));
  def('str_pad', (v, length, padString = ' ', type = 1) => {
    const str = toStr(v);
    const target = Math.trunc(toNum(length));
    const pad = toStr(padString) || ' ';
    if (str.length >= target) return str;
    const total = target - str.length;
    if (type === 0) return pad.repeat(Math.ceil(total / pad.length)).slice(0, total) + str;
    if (type === 2) {
      const left = Math.floor(total / 2);
      const right = total - left;
      return (
        pad.repeat(Math.ceil(left / pad.length)).slice(0, left) +
        str +
        pad.repeat(Math.ceil(right / pad.length)).slice(0, right)
      );
    }
    return str + pad.repeat(Math.ceil(total / pad.length)).slice(0, total);
  });

  def('str_split', (v, length = 1) => {
    const str = toStr(v);
    const size = Math.max(1, Math.trunc(toNum(length)));
    const out = [];
    for (let i = 0; i < str.length; i += size) out.push(str.slice(i, i + size));
    return out;
  });

  def('chunk_split', (v, length = 76, end = '\r\n') => {
    const str = toStr(v);
    const size = Math.max(1, Math.trunc(toNum(length)));
    let out = '';
    for (let i = 0; i < str.length; i += size) out += str.slice(i, i + size) + toStr(end);
    return out;
  });

  def('wordwrap', (v, width = 75, brk = '\n', cut = false) => {
    const str = toStr(v);
    const w = Math.max(1, Math.trunc(toNum(width)));
    return str
      .split('\n')
      .map((line) => {
        if (line.length <= w) return line;
        const words = line.split(' ');
        const out = [];
        let current = '';
        for (const word of words) {
          if (current === '') current = word;
          else if ((current + ' ' + word).length <= w) current += ' ' + word;
          else {
            out.push(current);
            current = word;
          }
        }
        if (current !== '') out.push(current);
        return out.join(brk);
      })
      .join('\n');
  });

  // ------------------------------------------------------------- searching

  def('strpos', (haystack, needle, offset = 0) => {
    const index = toStr(haystack).indexOf(toStr(needle), Math.trunc(toNum(offset)));
    return index === -1 ? false : index;
  });
  def('stripos', (haystack, needle, offset = 0) => {
    const index = toStr(haystack).toLowerCase().indexOf(toStr(needle).toLowerCase(), Math.trunc(toNum(offset)));
    return index === -1 ? false : index;
  });
  def('strrpos', (haystack, needle, offset = 0) => {
    const index = toStr(haystack).lastIndexOf(toStr(needle), Math.trunc(toNum(offset)) || undefined);
    return index === -1 ? false : index;
  });
  def('strripos', (haystack, needle, offset = 0) => {
    const index = toStr(haystack).toLowerCase().lastIndexOf(toStr(needle).toLowerCase(), Math.trunc(toNum(offset)) || undefined);
    return index === -1 ? false : index;
  });
  def('strstr', (haystack, needle, beforeNeedle = false) => {
    const h = toStr(haystack);
    const index = h.indexOf(toStr(needle));
    if (index === -1) return false;
    return beforeNeedle ? h.slice(0, index) : h.slice(index);
  });
  def('stristr', (haystack, needle, beforeNeedle = false) => {
    const h = toStr(haystack);
    const index = h.toLowerCase().indexOf(toStr(needle).toLowerCase());
    if (index === -1) return false;
    return beforeNeedle ? h.slice(0, index) : h.slice(index);
  });
  def('strrchr', (haystack, needle) => {
    const h = toStr(haystack);
    const index = h.lastIndexOf(toStr(needle));
    return index === -1 ? false : h.slice(index);
  });
  def('str_contains', (haystack, needle) => toStr(haystack).includes(toStr(needle)));
  def('str_starts_with', (haystack, needle) => toStr(haystack).startsWith(toStr(needle)));
  def('str_ends_with', (haystack, needle) => toStr(haystack).endsWith(toStr(needle)));
  def('substr_count', (haystack, needle, offset = 0, length = null) => {
    const h = toStr(haystack);
    const n = toStr(needle);
    if (!n) return 0;
    const from = Math.trunc(toNum(offset));
    const part = length === null || length === undefined ? h.slice(from) : h.slice(from, from + Math.trunc(toNum(length)));
    return part.split(n).length - 1;
  });

  def('strcmp', (a, b) => {
    const x = toStr(a);
    const y = toStr(b);
    return x === y ? 0 : x < y ? -1 : 1;
  });
  def('strcasecmp', (a, b) => {
    const x = toStr(a).toLowerCase();
    const y = toStr(b).toLowerCase();
    return x === y ? 0 : x < y ? -1 : 1;
  });
  def('strncmp', (a, b, length) => {
    const n = Math.trunc(toNum(length));
    const x = toStr(a).slice(0, n);
    const y = toStr(b).slice(0, n);
    return x === y ? 0 : x < y ? -1 : 1;
  });
  def('strnatcmp', (a, b) => toStr(a).localeCompare(toStr(b), undefined, { numeric: true }));
  def('substr_compare', (haystack, needle, offset, length = null) => {
    const h = toStr(haystack);
    const n = toStr(needle);
    const start = Math.trunc(toNum(offset));
    const sub = h.slice(start, length === null ? start + n.length : start + Math.trunc(toNum(length)));
    return sub === n ? 0 : sub < n ? -1 : 1;
  });

  // ----------------------------------------------------------- replacement

  def('str_replace', (search, replace, subject, count) => {
    const searches = isPhpArray(search) ? toArray(search) : [search];
    const replaces = isPhpArray(replace) ? toArray(replace) : [replace];
    let total = 0;
    const apply = (input) => {
      let out = toStr(input);
      searches.forEach((needle, i) => {
        const from = toStr(needle);
        if (from === '') return;
        const to = toStr(replaces[i] !== undefined ? replaces[i] : replaces[0]);
        const pieces = out.split(from);
        total += pieces.length - 1;
        out = pieces.join(to);
      });
      return out;
    };
    const walk = (value) => {
      if (isPhpArray(value)) {
        const out = Array.isArray(value) ? [] : Object.create(null);
        for (const [k, v] of Object.entries(value)) out[k] = walk(v);
        return out;
      }
      return apply(value);
    };
    const result = walk(subject);
    if (count && typeof count === 'object') count.value = total;
    return result;
  });

  def('str_ireplace', (search, replace, subject, count) => {
    // An empty needle matches everywhere in JS but is a no-op in PHP, so it is
    // filtered out before a RegExp is built (`new RegExp('', 'gi')` inserts the
    // replacement between every character).
    const searches = isPhpArray(search) ? toArray(search) : [search];
    const replaces = isPhpArray(replace) ? toArray(replace) : [replace];
    let total = 0;
    let out = toStr(subject);
    searches.forEach((needle, i) => {
      const text = toStr(needle);
      if (text === '') return;
      const re = new RegExp(escapeRe(text), 'gi');
      const to = toStr(replaces[i] !== undefined ? replaces[i] : replaces[0]);
      out = out.replace(re, () => {
        total++;
        return to;
      });
    });
    if (count && typeof count === 'object') count.value = total;
    return out;
  });

  def('strtr', (subject, from, to) => {
    let out = toStr(subject);
    if (typeof from === 'object' && from !== null) {
      // PHP scans once, longest key first, and never re-examines replaced text.
      // Chaining `split/join` per key re-replaces the output ("ab" + {a:b,b:c}
      // used to give "cc" instead of "bc").
      const pairs = Object.entries(from)
        .filter(([key]) => key !== '')
        .map(([key, value]) => [key, toStr(value)])
        .sort((a, b) => b[0].length - a[0].length);
      if (!pairs.length) return out;
      const map = new Map(pairs);
      const maxKey = pairs[0][0].length;
      let result = '';
      let i = 0;
      while (i < out.length) {
        let hit = null;
        for (let size = Math.min(maxKey, out.length - i); size >= 1; size -= 1) {
          const candidate = out.slice(i, i + size);
          if (map.has(candidate)) {
            hit = candidate;
            break;
          }
        }
        if (hit === null) {
          result += out[i];
          i += 1;
        } else {
          result += map.get(hit);
          i += hit.length;
        }
      }
      return result;
    }
    const f = toStr(from);
    const t = toStr(to);
    const map = new Map();
    Array.from(f).forEach((ch, i) => map.set(ch, Array.from(t)[i] ?? ch));
    return Array.from(out).map((ch) => (map.has(ch) ? map.get(ch) : ch)).join('');
  });

  def('substr_replace', (subject, replace, start, length = null) => {
    const str = toStr(subject);
    let s = Math.trunc(toNum(start));
    if (s < 0) s = Math.max(0, str.length + s);
    const len = length === null || length === undefined ? str.length - s : Math.trunc(toNum(length));
    return str.slice(0, s) + toStr(replace) + str.slice(s + Math.max(0, len));
  });

  def('addslashes', (v) =>
    toStr(v).replace(/[\\'"\0]/g, (c) => ({ '\\': '\\\\', "'": "\\'", '"': '\\"', '\0': '\\0' })[c]),
  );
  def('stripslashes', (v) => toStr(v).replace(/\\(.)/g, '$1'));
  def('quotemeta', (v) => toStr(v).replace(/[.\\+*?[^\]$(){}=!<>|:#-]/g, '\\$&'));
  def('escapeshellarg', (v) => `'${toStr(v).replace(/'/g, "'\\''")}'`);
  def('escapeshellcmd', (v) => toStr(v).replace(/[#&;`|*?~<>^()[\]{}$\\\x0A\xFF]/g, '\\$&'));

  // ---------------------------------------------------------------- arrays

  def('explode', (delimiter, value, limit = null) => {
    const d = toStr(delimiter);
    const str = toStr(value);
    if (d === '') return [str];
    let parts = str.split(d);
    if (limit === null || limit === undefined) return parts;
    const n = Math.trunc(toNum(limit));
    if (n > 0) parts = parts.slice(0, n - 1).concat(parts.slice(n - 1).join(d));
    else if (n < 0) parts = parts.slice(0, n);
    return parts;
  });

  def('implode', (glue, pieces = undefined) => {
    if (pieces === undefined) {
      pieces = glue;
      glue = '';
    }
    if (!isPhpArray(pieces)) return '';
    return toArray(pieces).map((v) => toStr(v)).join(toStr(glue));
  });
  def('join', (glue, pieces = undefined) => rt.functions.get('implode')(glue, pieces));

  // --------------------------------------------------------------- escaping

  def('htmlspecialchars', (value, flags = 3, encoding = null, doubleEncode = true) => {
    let out = toStr(value);
    if (doubleEncode) out = out.replace(/&/g, '&amp;');
    out = out.replace(/</g, '&lt;').replace(/>/g, '&gt;');
    if (flags & 2) out = out.replace(/"/g, '&quot;');
    if (flags & 1) out = out.replace(/'/g, '&#039;');
    return out;
  });

  def('htmlentities', (value, flags = 3) => rt.functions.get('htmlspecialchars')(value, flags));

  def('htmlspecialchars_decode', (value, flags = 3) => {
    let out = toStr(value).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    if (flags & 2) out = out.replace(/&quot;/g, '"');
    if (flags & 1) out = out.replace(/&#0?39;/g, "'");
    return out;
  });

  def('html_entity_decode', (value) => decodeEntities(toStr(value)));
  def('strip_tags', (value, allowed = '') => {
    const allow = new Set(
      String(allowed || '')
        .match(/<[a-z][a-z0-9]*>/gi)
        ?.map((t) => t.slice(1, -1).toLowerCase()) || [],
    );
    return toStr(value).replace(/<\/?([a-z][a-z0-9]*)\b[^>]*>/gi, (m, tag) =>
      allow.has(tag.toLowerCase()) ? m : '',
    );
  });

  def('nl2br', (value, useXhtml = true) =>
    toStr(value).replace(/\r\n|\n\r|\n|\r/g, (m) => (useXhtml ? '<br />' : '<br>') + m),
  );

  def('word_filter', (value) => toStr(value));

  // ------------------------------------------------------------------ url

  def('urlencode', (value) =>
    encodeURIComponent(toStr(value))
      .replace(/!/g, '%21')
      .replace(/'/g, '%27')
      .replace(/\(/g, '%28')
      .replace(/\)/g, '%29')
      .replace(/\*/g, '%2A')
      .replace(/%20/g, '+'),
  );

  def('urldecode', (value) => {
    try {
      return decodeURIComponent(toStr(value).replace(/\+/g, ' '));
    } catch {
      return toStr(value);
    }
  });

  def('rawurlencode', (value) =>
    encodeURIComponent(toStr(value))
      .replace(/!/g, '%21')
      .replace(/'/g, '%27')
      .replace(/\(/g, '%28')
      .replace(/\)/g, '%29')
      .replace(/\*/g, '%2A'),
  );

  def('rawurldecode', (value) => {
    try {
      return decodeURIComponent(toStr(value));
    } catch {
      return toStr(value);
    }
  });

  def('http_build_query', (value, prefix = '') => buildQuery(value, prefix));
  def('parse_str', (query, target) => {
    const parsed = parseQuery(toStr(query));
    if (target && typeof target === 'object') {
      for (const [k, v] of Object.entries(parsed)) target[k] = v;
      return undefined;
    }
    return parsed;
  });

  def('parse_url', (value) => parseUrl(toStr(value)));

  // --------------------------------------------------------------- base64

  def('base64_encode', (value) => Buffer.from(toStr(value), 'utf8').toString('base64'));
  def('base64_decode', (value, strict = false) => {
    const clean = toStr(value).replace(/[\t\n\r ]/g, '');
    // `Buffer.from(x, 'base64')` never throws: it silently drops junk, so the
    // old `catch` was unreachable and `$strict = true` could not fail. PHP's
    // strict mode returns false for anything outside the base64 alphabet.
    const wellFormed = /^[A-Za-z0-9+/]*={0,2}$/.test(clean) && clean.length % 4 !== 1;
    if (!wellFormed && strict) return false;
    return binaryAware(Buffer.from(clean, 'base64'));
  });
  def('bin2hex', (value) => Buffer.from(toStr(value), 'utf8').toString('hex'));
  def('hex2bin', (value) => {
    const text = toStr(value);
    // `Buffer.from(x, 'hex')` stops at the first invalid byte instead of
    // failing, which used to turn a truncated hex string into silent garbage.
    if (text.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(text)) {
      rt.warning('hex2bin(): Input string must be hexadecimal string');
      return false;
    }
    return binaryAware(Buffer.from(text, 'hex'));
  });
  def('md5', (value, rawOutput = false) => hashString('md5', value, rawOutput));
  def('sha1', (value, rawOutput = false) => hashString('sha1', value, rawOutput));
  def('crc32', (value) => {
    let crc = 0xffffffff;
    for (const byte of Buffer.from(toStr(value), 'utf8')) {
      crc ^= byte;
      for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    return (crc ^ 0xffffffff) >>> 0;
  });

  // ------------------------------------------------------------- formatting

  // -------------------------------------------------- bytes & multibyte

  /* JHP strings are Unicode text, so `chr()`/`ord()` work on bytes like PHP's:
   * `ord()` reads the first UTF-8 byte, `chr()` masks to 0..255. */
  def('chr', (code) => String.fromCharCode(((Math.trunc(toNum(code)) % 256) + 256) % 256));
  def('ord', (value) => {
    const text = toStr(value);
    if (!text.length) return 0;
    return Buffer.from(text, 'utf8')[0];
  });

  def('str_word_count', (value, format = 0, characters = null) => {
    // Everything in the character class is escaped to a `\u{…}` escape: appending
    // raw characters used to produce an invalid range (`'’-y`) that made the
    // RegExp constructor throw whenever the third argument was given.
    const extra = Array.from(toStr(characters || ''))
      .map((ch) => `\\u{${ch.codePointAt(0).toString(16)}}`)
      .join('');
    const pattern = new RegExp(`[\\p{L}'-${extra}][\\p{L}\\p{N}'-${extra}]*`, 'gu');
    const words = toStr(value).match(pattern) || [];
    if (format === 1) return words;
    if (format === 2) {
      const out = Object.create(null);
      let position = 0;
      for (const word of words) {
        position = toStr(value).indexOf(word, position);
        out[position] = word;
        position += word.length;
      }
      return out;
    }
    return words.length;
  });

  /* Classic Soundex: keep the first letter, then map consonants to digits,
   * merging runs and letting vowels reset the previous code (h/w neither merge
   * nor reset). Matches PHP's output for the manual's examples. */
  def('soundex', (value) => {
    const text = toStr(value).toUpperCase().replace(/[^A-Z]/g, '');
    if (!text) return '';
    const codes = {
      B: '1', F: '1', P: '1', V: '1',
      C: '2', G: '2', J: '2', K: '2', Q: '2', S: '2', X: '2', Z: '2',
      D: '3', T: '3', L: '4', M: '5', N: '5', R: '6',
    };
    let out = text[0];
    let last = codes[text[0]] || '';
    for (let i = 1; i < text.length && out.length < 4; i += 1) {
      const ch = text[i];
      if (ch === 'H' || ch === 'W') continue;
      const code = codes[ch];
      if (!code) {
        last = '';
        continue;
      }
      if (code === last) continue;
      out += code;
      last = code;
    }
    return (out + '000').slice(0, 4);
  });

  /* sscanf: returns the parsed values (PHP returns them too when no by-ref
   * arguments are given). Widths are honoured for %s/%c, ignored elsewhere. */
  def('sscanf', (text, format) => {
    const source = toStr(text);
    const specs = [];
    let pattern = '';
    const fmt = toStr(format);
    for (let i = 0; i < fmt.length; i += 1) {
      const ch = fmt[i];
      if (ch !== '%') {
        pattern += escapeRe(ch);
        continue;
      }
      let j = i + 1;
      let width = '';
      while (j < fmt.length && /[0-9]/.test(fmt[j])) {
        width += fmt[j];
        j += 1;
      }
      const kind = fmt[j];
      if (kind === undefined) {
        pattern += '%';
        break;
      }
      if (kind === '%') {
        pattern += '%';
        i = j;
        continue;
      }
      specs.push(kind);
      const limited = width ? `{1,${Number(width)}}` : '+';
      if (kind === 'd' || kind === 'i' || kind === 'u') pattern += `([+-]?\\d${limited})`;
      else if (kind === 'x' || kind === 'X') pattern += `((?:0[xX])?[0-9a-fA-F]${limited})`;
      else if (kind === 'o') pattern += `([0-7]${limited})`;
      else if (kind === 'f' || kind === 'e' || kind === 'g' || kind === 'E' || kind === 'G')
        pattern += `([+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?)`;
      else if (kind === 'c') pattern += `([\\s\\S]${width ? `{${Number(width)}}` : ''})`;
      else pattern += `(\\S${limited})`;
      i = j;
    }
    const match = new RegExp(`^\\s*${pattern}`).exec(source);
    if (!match) return -1;
    return specs.map((kind, index) => {
      const raw = match[index + 1];
      if (kind === 'd' || kind === 'i' || kind === 'u') return Number.parseInt(raw, 10);
      if (kind === 'x' || kind === 'X') return Number.parseInt(raw, 16);
      if (kind === 'o') return Number.parseInt(raw, 8);
      if (kind === 'f' || kind === 'e' || kind === 'g' || kind === 'E' || kind === 'G')
        return Number.parseFloat(raw);
      return raw;
    });
  });

  def('vsprintf', (format, args) => vsprintf(format, toArray(args)));

  def('sprintf', (format, ...args) => vsprintf(format, args));
  def('printf', (format, ...args) => {
    const out = vsprintf(format, args);
    rt.write(out);
    return out.length;
  });
  def('vprintf', (format, args) => rt.functions.get('printf')(format, ...toArray(args)));
  def('number_format', (value, decimals = 0, decPoint = '.', thousandsSep = ',') =>
    numberFormat(value, decimals, decPoint, thousandsSep),
  );

  def('levenshtein', (a, b) => levenshtein(toStr(a), toStr(b)));
  def('similar_text', (a, b, percent) => {
    const result = similarText(toStr(a), toStr(b));
    if (percent && typeof percent === 'object') percent.value = result.percent;
    return result.count;
  });

  // --------------------------------------------------------------- helpers

  /**
   * Turns raw bytes into a JHP string.
   *
   * A JS string cannot hold arbitrary bytes, so decode as UTF-8 when that is
   * lossless (the common case: text) and fall back to latin1, where each byte
   * is exactly one code unit, for binary payloads.
   */
  function binaryAware(buffer) {
    const text = buffer.toString('utf8');
    return Buffer.from(text, 'utf8').equals(buffer) ? text : buffer.toString('latin1');
  }

  function hashString(algorithm, value, rawOutput) {
    const digest = crypto.createHash(algorithm).update(toStr(value), 'utf8').digest();
    return rawOutput ? digest.toString('latin1') : digest.toString('hex');
  }
}

function escapeRe(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function decodeEntities(text) {
  const named = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: '\u00a0',
    copy: '\u00a9',
    reg: '\u00ae',
    hellip: '\u2026',
    mdash: '\u2014',
    ndash: '\u2013',
  };
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, entity) => {
    if (entity[0] === '#') {
      const code = entity[1] === 'x' || entity[1] === 'X'
        ? parseInt(entity.slice(2), 16)
        : parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    const lower = entity.toLowerCase();
    return named[lower] !== undefined ? named[lower] : match;
  });
}

function parseUrl(url) {
  if (!url) return false;
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(url);
  // `//host/a` is protocol-relative: it has a host but no scheme, and must not
  // be glued onto the placeholder base (`http://jhp.local//host/a` used to give
  // `host=jhp.local`).
  const protocolRelative = !hasScheme && url.startsWith('//');
  try {
    const base = hasScheme ? url : protocolRelative ? `http:${url}` : `http://jhp.local${url.startsWith('/') ? '' : '/'}${url}`;
    const parsed = new URL(base);
    const out = {};
    if (hasScheme) out.scheme = parsed.protocol.replace(':', '');
    if (hasScheme || protocolRelative) {
      if (parsed.hostname) out.host = parsed.hostname;
      if (parsed.port) out.port = Number(parsed.port);
      if (parsed.username) out.user = decodeURIComponent(parsed.username);
      if (parsed.password) out.pass = decodeURIComponent(parsed.password);
      out.path = parsed.pathname || '/';
    } else {
      // Relative reference: PHP keeps the path exactly as written, without a
      // leading slash and without the query/fragment.
      out.path = url.split(/[?#]/)[0] || '/';
    }
    if (parsed.search) out.query = parsed.search.slice(1);
    if (parsed.hash) out.fragment = parsed.hash.slice(1);
    return out;
  } catch {
    return false;
  }
}

function levenshtein(a, b) {
  const matrix = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) matrix[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      matrix[i][j] = Math.min(
        matrix[i - 1][j] + 1,
        matrix[i][j - 1] + 1,
        matrix[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
  }
  return matrix[a.length][b.length];
}

function similarText(first, second) {
  const count = (() => {
    if (!first.length || !second.length) return 0;
    let max = 0;
    let posFirst = 0;
    let posSecond = 0;
    for (let i = 0; i < first.length; i++) {
      for (let j = 0; j < second.length; j++) {
        let k = 0;
        while (first[i + k] && first[i + k] === second[j + k]) k++;
        if (k > max) {
          max = k;
          posFirst = i;
          posSecond = j;
        }
      }
    }
    return { max, posFirst, posSecond };
  })();

  if (!count.max) return { count: 0, percent: 0 };
  const prefix = similarText(first.slice(0, count.posFirst), second.slice(0, count.posSecond));
  const suffix = similarText(
    first.slice(count.posFirst + count.max),
    second.slice(count.posSecond + count.max),
  );
  const total = prefix.count + count.max + suffix.count;
  return { count: total, percent: (total * 2 * 100) / (first.length + second.length) };
}
