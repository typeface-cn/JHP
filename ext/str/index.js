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
  def('mb_convert_encoding', (value, toEncoding = 'UTF-8', fromEncoding = 'UTF-8') => {
    // Node strings are UTF-16 internally; convert through Buffer for latin1 etc.
    const from = String(fromEncoding).toUpperCase();
    const to = String(toEncoding).toUpperCase();
    if (from === 'UTF-8' && (to === 'UTF-8' || to === 'UTF8')) return String(value ?? '');
    if (from === 'UTF-8' && /^(ISO-8859-1|LATIN1|CP1252)$/.test(to)) {
      return Buffer.from(String(value ?? ''), 'utf8').toString('latin1');
    }
    if (/^(ISO-8859-1|LATIN1|CP1252)$/.test(from) && (to === 'UTF-8' || to === 'UTF8')) {
      return Buffer.from(String(value ?? ''), 'latin1').toString('utf8');
    }
    return String(value ?? '');
  });
  def('utf8_encode', (value) => Buffer.from(String(value ?? ''), 'latin1').toString('utf8'));
  def('utf8_decode', (value) => Buffer.from(String(value ?? ''), 'utf8').toString('latin1'));
  def('mb_check_encoding', (value) => {
    try {
      return Buffer.from(String(value ?? ''), 'utf8').toString('utf8') === String(value ?? '');
    } catch {
      return false;
    }
  });
  def('str_word_count', (value) => {
    const words = String(value ?? '').match(/[\p{L}\p{N}'’-]+/gu);
    return words ? words.length : 0;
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
