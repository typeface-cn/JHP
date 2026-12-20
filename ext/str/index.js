/**
 * JHP extension: `str` — the mbstring equivalent.
 *
 * Everything is UTF-8 aware: strings are measured and sliced by code point,
 * not by UTF-16 code unit. Most functions come from `Intl`.
 */

export function register(rt) {
  const def = (name, fn) => rt.define(name, fn);
  const chars = (value) => Array.from(String(value ?? ''));

  def('mb_strlen', (value, encoding = 'UTF-8') => chars(value).length);
  def('mb_substr', (value, start = 0, length = null, encoding = 'UTF-8') => {
    const list = chars(value);
    let from = Math.trunc(start);
    if (from < 0) from = Math.max(0, list.length + from);
    if (length === null || length === undefined) return list.slice(from).join('');
    let count = Math.trunc(length);
    if (count < 0) count = Math.max(0, list.length - from + count);
    return list.slice(from, from + count).join('');
  });
  def('mb_strpos', (haystack, needle, offset = 0, encoding = 'UTF-8') => {
    const list = chars(haystack);
    const target = String(needle);
    const joined = list.slice(Math.trunc(offset)).join('');
    const index = joined.indexOf(target);
    if (index === -1) return false;
    return chars(joined.slice(0, index)).length + Math.trunc(offset);
  });
  def('mb_strtolower', (value) => String(value ?? '').toLocaleLowerCase());
  def('mb_strtoupper', (value) => String(value ?? '').toLocaleUpperCase());
  def('mb_str_split', (v, length = 1) => {
    const chars = Array.from(toStr(v));
    const size = Math.max(1, Math.trunc(toNum(length)));
    const out = [];
    for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(''));
    return out;
  });

  def('mb_ucfirst', (value) => {
    const list = chars(value);
    if (!list.length) return '';
    return list[0].toLocaleUpperCase() + list.slice(1).join('');
  });
  def('mb_lcfirst', (value) => {
    const list = chars(value);
    if (!list.length) return '';
    return list[0].toLocaleLowerCase() + list.slice(1).join('');
  });
  def('mb_strrev', (value) => chars(value).reverse().join(''));
  def('mb_substr_count', (haystack, needle) => {
    const target = String(needle);
    if (!target) return 0;
    return String(haystack ?? '').split(target).length - 1;
  });
  def('mb_str_pad', (value, length, padString = ' ', type = 1) => {
    const list = chars(value);
    const target = Math.trunc(length);
    if (list.length >= target) return list.join('');
    const pad = chars(padString).length ? chars(padString) : [' '];
    const total = target - list.length;
    const repeat = (count) => {
      const out = [];
      for (let i = 0; i < count; i++) out.push(pad[i % pad.length]);
      return out;
    };
    if (type === 0) return repeat(total).join('') + list.join('');
    if (type === 2) {
      const left = Math.floor(total / 2);
      return repeat(left).join('') + list.join('') + repeat(total - left).join('');
    }
    return list.join('') + repeat(total).join('');
  });
  def('mb_strwidth', (value) => {
    let width = 0;
    for (const ch of String(value ?? '')) {
      const code = ch.codePointAt(0);
      width += (code >= 0x1100 && (code <= 0x115f || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe6f) || (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6))) ? 2 : 1;
    }
    return width;
  });
  def('mb_convert_case', (value, mode = 0) => {
    const str = String(value ?? '');
    if (mode === 0) return str.toLocaleUpperCase();
    if (mode === 1) return str.toLocaleLowerCase();
    if (mode === 2) return str.replace(/\b\p{L}/gu, (c) => c.toLocaleUpperCase());
    return str;
  });
  /* Decoding goes through TextDecoder, which (with the full-ICU Node build JHP
   * ships) knows GBK, Big5, Shift_JIS, the ISO-8859 family and the Windows code
   * pages; encoding is limited to what Buffer can produce. A "byte string" is
   * carried as latin1, one character per byte, so binary input survives. */
  def('mb_convert_encoding', (value, toEncoding = 'UTF-8', fromEncoding = 'UTF-8') => {
    const text = String(value ?? '');
    const to = encodingLabel(toEncoding);
    const from = encodingLabel(fromEncoding);
    const bytes = from === 'utf-8' ? Buffer.from(text, 'utf8') : Buffer.from(text, 'latin1');
    if (!to || to === 'utf-8') return decodeBytes(bytes, from);
    if (to === 'latin1' || to === 'binary') return bytes.toString('latin1');
    if (to === 'utf-16le') return bytes.toString('utf16le');
    if (to === 'ascii') return bytes.toString('latin1').replace(/[^\x00-\x7f]/g, '?');
    rt.warning(`mb_convert_encoding(): encoding to "${toEncoding}" is not available in Node; returning UTF-8`);
    return decodeBytes(bytes, from);
  });
  def('mb_internal_encoding', (encoding = null) => {
    const previous = rt.mbInternalEncoding || 'UTF-8';
    if (encoding !== null && encoding !== undefined && String(encoding) !== '') {
      rt.mbInternalEncoding = String(encoding);
    }
    return previous;
  });
  def('mb_encoding_aliases', (encoding) => [encodingLabel(encoding)]);
  def('utf8_encode', (value) => Buffer.from(String(value ?? ''), 'latin1').toString('utf8'));
  def('utf8_decode', (value) => Buffer.from(String(value ?? ''), 'utf8').toString('latin1'));
  def('mb_check_encoding', (value) => {
    try {
      return Buffer.from(String(value ?? ''), 'utf8').toString('utf8') === String(value ?? '');
    } catch {
      return false;
    }
  });
  def('mb_split', (pattern, value) => String(value ?? '').split(new RegExp(String(pattern), 'u')));
  def('grapheme_strlen', (value) => Array.from(new Intl.Segmenter().segment(String(value ?? ''))).length);
  def('mb_strstr', (haystack, needle, beforeNeedle = false) => {
    const index = String(haystack ?? '').indexOf(String(needle));
    if (index === -1) return false;
    return beforeNeedle ? String(haystack).slice(0, index) : String(haystack).slice(index);
  });
  def('mb_trim', (value) => String(value ?? '').trim());
}

/** PHP's many spellings of an encoding → a WHATWG label. */
function encodingLabel(name) {
  const label = String(name ?? '').trim().toLowerCase();
  if (!label) return '';
  const aliases = {
    utf8: 'utf-8',
    'utf-8': 'utf-8',
    ascii: 'ascii',
    'us-ascii': 'ascii',
    binary: 'latin1',
    latin1: 'latin1',
    'iso-8859-1': 'latin1',
    cp1252: 'windows-1252',
    'windows-1252': 'windows-1252',
    'utf-16': 'utf-16le',
    utf16: 'utf-16le',
    'utf-16le': 'utf-16le',
    'utf-16be': 'utf-16be',
  };
  return aliases[label] || label;
}

function decodeBytes(bytes, encoding) {
  const label = encodingLabel(encoding);
  if (!label || label === 'utf-8') return bytes.toString('utf8');
  if (label === 'latin1') return bytes.toString('latin1');
  if (label === 'ascii') return bytes.toString('latin1').replace(/[^\x00-\x7f]/g, '?');
  if (label === 'utf-16le') return bytes.toString('utf16le');
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return bytes.toString('utf8');
  }
}
