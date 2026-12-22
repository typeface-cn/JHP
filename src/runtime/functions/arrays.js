/**
 * PHP-style array functions. Arrays are JS arrays for lists and plain objects
 * for associative maps, exactly like a PHP array behaves.
 */

import { isPhpArray, isPlainObject, toArray, toEntries, toStr, toNum, toBool } from '../values.js';

function container(value) {
  if (Array.isArray(value)) return value;
  if (isPlainObject(value)) return value;
  return Object.create(null);
}

function length(value) {
  if (Array.isArray(value)) return value.length;
  if (value && typeof value === 'object') return Object.keys(value).length;
  return 0;
}

function nextIndex(value) {
  if (Array.isArray(value)) return value.length;
  let max = -1;
  for (const key of Object.keys(value)) {
    if (/^\d+$/.test(key)) max = Math.max(max, Number(key));
  }
  return max + 1;
}

function pushValue(array, item) {
  if (Array.isArray(array)) {
    array.push(item);
    return;
  }
  array[nextIndex(array)] = item;
}

function reorderObject(target, entries) {
  for (const key of Object.keys(target)) delete target[key];
  for (const [k, v] of entries) target[k] = v;
}

export function phpCompare(a, b) {
  if (a === b) return 0;
  if (a === null || a === undefined) return b === null || b === undefined ? 0 : -1;
  if (b === null || b === undefined) return 1;
  if (typeof a === 'number' || typeof b === 'number' || typeof a === 'boolean' || typeof b === 'boolean') {
    return toNum(a) < toNum(b) ? -1 : toNum(a) > toNum(b) ? 1 : 0;
  }
  const sa = toStr(a);
  const sb = toStr(b);
  if (/^-?\d+(\.\d+)?$/.test(sa) && /^-?\d+(\.\d+)?$/.test(sb)) {
    const na = parseFloat(sa);
    const nb = parseFloat(sb);
    return na < nb ? -1 : na > nb ? 1 : 0;
  }
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

export function install(rt) {
  const def = (name, fn) => rt.define(name, fn);

  def('count', (value, mode = 0) => {
    if (mode === 1 && isPhpArray(value)) {
      let total = length(value);
      for (const [k, v] of toEntries(value)) if (isPhpArray(v)) total += rt.functions.get('count')(v, 1);
      return total;
    }
    if (value instanceof Map || value instanceof Set) return value.size;
    return length(value);
  });
  def('sizeof', (value, mode = 0) => rt.functions.get('count')(value, mode));

  def('array_keys', (array, searchValue, strict = false) => {
    const entries = toEntries(array);
    if (searchValue === undefined) return entries.map(([k]) => (/^\d+$/.test(k) ? Number(k) : k));
    return entries
      .filter(([, v]) => (strict ? v === searchValue : toStr(v) === toStr(searchValue)))
      .map(([k]) => (/^\d+$/.test(k) ? Number(k) : k));
  });

  def('array_values', (array) => toArray(array));

  def('array_merge', (...arrays) => {
    const out = Array.isArray(arrays[0]) ? [] : Object.create(null);
    for (const array of arrays) {
      if (!isPhpArray(array)) continue;
      for (const [k, v] of toEntries(array)) {
        if (Array.isArray(out) && /^\d+$/.test(k)) out.push(v);
        else if (Array.isArray(out)) out[toStr(k)] = v;
        else out[k] = v;
      }
    }
    return out;
  });

  def('array_combine', (keys, values) => {
    const out = Object.create(null);
    const ks = toArray(keys);
    const vs = toArray(values);
    ks.forEach((k, i) => {
      out[toStr(k)] = vs[i];
    });
    return out;
  });

  def('array_fill', (startIndex, count, value) => {
    const out = Object.create(null);
    for (let i = 0; i < Math.trunc(toNum(count)); i++) out[toNum(startIndex) + i] = value;
    return out;
  });

  def('array_fill_keys', (keys, value) => {
    const out = Object.create(null);
    for (const key of toArray(keys)) out[toStr(key)] = value;
    return out;
  });

  def('array_flip', (array) => {
    const out = Object.create(null);
    for (const [k, v] of toEntries(array)) out[toStr(v)] = /^\d+$/.test(k) ? Number(k) : k;
    return out;
  });

  def('array_unique', (array, flags = 2) => {
    const out = Array.isArray(array) ? [] : Object.create(null);
    const seen = new Set();
    for (const [k, v] of toEntries(array)) {
      const key = flags === 1 ? String(toNum(v)) : toStr(v);
      if (seen.has(key)) continue;
      seen.add(key);
      if (Array.isArray(out)) out.push(v);
      else out[k] = v;
    }
    return out;
  });

  def('array_column', (array, columnKey, indexKey = null) => {
    const asList = indexKey === null && Array.isArray(array);
    const out = asList ? [] : Object.create(null);
    for (const [, row] of toEntries(array)) {
      const value = row && typeof row === 'object' ? row[columnKey] : undefined;
      if (indexKey !== null && row && typeof row === 'object' && row[indexKey] !== undefined) {
        out[toStr(row[indexKey])] = value;
      } else if (asList) {
        out.push(value);
      } else {
        out[Object.keys(out).length] = value;
      }
    }
    return out;
  });

  def('array_slice', (array, offset, lengthArg = null, preserveKeys = false) => {
    const entries = toEntries(array);
    const n = entries.length;
    let start = Math.trunc(toNum(offset));
    if (start < 0) start = Math.max(0, n + start);
    let end;
    if (lengthArg === null || lengthArg === undefined) end = n;
    else {
      const len = Math.trunc(toNum(lengthArg));
      end = len < 0 ? n + len : start + len;
    }
    const slice = entries.slice(start, end);
    return rebuild(slice, preserveKeys);
  });

  def('array_splice', (array, offset, lengthArg = null, replacement = []) => {
    const entries = toEntries(array);
    const n = entries.length;
    let start = Math.trunc(toNum(offset));
    if (start < 0) start = Math.max(0, n + start);
    const removeCount = lengthArg === null || lengthArg === undefined ? n - start : Math.max(0, Math.trunc(toNum(lengthArg)));
    const removed = entries.slice(start, start + removeCount);
    const replacementEntries = isPhpArray(replacement)
      ? toEntries(replacement).map(([k, v]) => [k, v])
      : [[0, replacement]];
    const next = [...entries.slice(0, start), ...replacementEntries, ...entries.slice(start + removeCount)];
    if (Array.isArray(array)) {
      array.length = 0;
      for (const [, v] of next) array.push(v);
    } else {
      reorderObject(array, next);
    }
    return rebuild(removed, false);
  });

  def('array_sum', (array) => toArray(array).reduce((sum, v) => sum + toNum(v), 0));
  def('array_product', (array) => toArray(array).reduce((product, v) => product * toNum(v), 1));

  def('array_reverse', (array, preserveKeys = false) => {
    const entries = toEntries(array).reverse();
    return rebuild(entries, preserveKeys);
  });

  def('array_pad', (array, size, value) => {
    const entries = toEntries(array);
    const target = Math.abs(Math.trunc(toNum(size)));
    const out = Array.isArray(array) ? entries.map(([, v]) => v) : Object.create(null);
    const fill = [];
    while (entries.length + fill.length < target) fill.push(value);
    if (Array.isArray(out)) {
      return Math.trunc(toNum(size)) > 0 ? [...out, ...fill] : [...fill, ...out];
    }
    const merged = [...(Math.trunc(toNum(size)) > 0 ? [...entries, ...fill.map((v, i) => [entries.length + i, v])] : [...fill.map((v, i) => [i, v]), ...entries.map(([k, v], i) => [k, v])])];
    for (const [k, v] of merged) out[k] = v;
    return out;
  });

  def('array_chunk', (array, size, preserveKeys = false) => {
    const entries = toEntries(array);
    const chunkSize = Math.max(1, Math.trunc(toNum(size)));
    const out = [];
    for (let i = 0; i < entries.length; i += chunkSize) {
      out.push(rebuild(entries.slice(i, i + chunkSize), preserveKeys));
    }
    return out;
  });

  def('array_rand', (array, num = 1) => {
    const keys = toEntries(array).map(([k]) => (/^\d+$/.test(k) ? Number(k) : k));
    if (num === 1) return keys[Math.floor(Math.random() * keys.length)];
    // `sort(() => Math.random() - 0.5)` is not a shuffle: the comparator is
    // inconsistent and biases the result. Fisher-Yates is uniform.
    return fisherYates(keys).slice(0, Math.trunc(toNum(num)));
  });

  def('shuffle', (array) => {
    const values = fisherYates(toArray(array));
    if (Array.isArray(array)) {
      array.length = 0;
      array.push(...values);
    } else {
      reorderObject(array, values.map((v, i) => [i, v]));
    }
    return true;
  });

  // PHP's loose `==`: comparing stringified values made `in_array(0, [false])`
  // false where PHP says true, and `in_array(0, ["a"])` true where PHP 8 says
  // false.
  def('in_array', (needle, haystack, strict = false) =>
    toArray(haystack).some((v) => (strict ? v === needle : looseEquals(v, needle))),
  );

  def('array_search', (needle, haystack, strict = false) => {
    for (const [k, v] of toEntries(haystack)) {
      if (strict ? v === needle : looseEquals(v, needle)) return /^\d+$/.test(k) ? Number(k) : k;
    }
    return false;
  });

  def('array_key_exists', (key, array) => {
    if (array == null) return false;
    if (Array.isArray(array)) return Number(key) < array.length && array[Number(key)] !== undefined;
    return Object.prototype.hasOwnProperty.call(array, toStr(key));
  });
  def('key_exists', (key, array) => rt.functions.get('array_key_exists')(key, array));

  def('array_key_first', (array) => {
    const entries = toEntries(array);
    if (!entries.length) return null;
    return /^\d+$/.test(entries[0][0]) ? Number(entries[0][0]) : entries[0][0];
  });
  def('array_key_last', (array) => {
    const entries = toEntries(array);
    if (!entries.length) return null;
    const key = entries[entries.length - 1][0];
    return /^\d+$/.test(key) ? Number(key) : key;
  });

  def('array_is_list', (array) => {
    if (!Array.isArray(array)) return false;
    return array.every((_, i) => i in array);
  });

  def('array_map', (callback, ...arrays) => {
    const lists = arrays.map((a) => toArray(a));
    const n = Math.max(...lists.map((l) => l.length));
    const out = [];
    for (let i = 0; i < n; i++) {
      const args = lists.map((l) => l[i]);
      out.push(typeof callback === 'function' ? callback(...args) : args.length === 1 ? args[0] : args);
    }
    return out;
  });

  def('array_filter', (array, callback = null, mode = 0) => {
    const out = Array.isArray(array) ? [] : Object.create(null);
    for (const [k, v] of toEntries(array)) {
      let keep;
      if (typeof callback !== 'function') keep = toBool(v);
      else if (mode === 2) keep = callback(/^\d+$/.test(k) ? Number(k) : k);
      else if (mode === 1) keep = callback(v, /^\d+$/.test(k) ? Number(k) : k);
      else keep = callback(v);
      if (!keep) continue;
      if (Array.isArray(out)) out.push(v);
      else out[k] = v;
    }
    return out;
  });

  def('array_reduce', (array, callback, initial = null) => {
    let carry = initial;
    for (const [, v] of toEntries(array)) carry = callback(carry, v);
    return carry;
  });

  def('array_walk', (array, callback, userData = null) => {
    if (Array.isArray(array)) {
      for (let i = 0; i < array.length; i++) {
        const result = callback(array[i], i, userData);
        if (result !== undefined) array[i] = result;
      }
      return true;
    }
    for (const key of Object.keys(array)) {
      const result = callback(array[key], key, userData);
      if (result !== undefined) array[key] = result;
    }
    return true;
  });

  def('array_diff', (first, ...others) => {
    const compare = others.map((o) => new Set(toArray(o).map((v) => toStr(v))));
    const out = Array.isArray(first) ? [] : Object.create(null);
    for (const [k, v] of toEntries(first)) {
      if (compare.some((set) => set.has(toStr(v)))) continue;
      if (Array.isArray(out)) out.push(v);
      else out[k] = v;
    }
    return out;
  });

  def('array_intersect', (first, ...others) => {
    const compare = others.map((o) => new Set(toArray(o).map((v) => toStr(v))));
    const out = Array.isArray(first) ? [] : Object.create(null);
    for (const [k, v] of toEntries(first)) {
      if (compare.some((set) => !set.has(toStr(v)))) continue;
      if (Array.isArray(out)) out.push(v);
      else out[k] = v;
    }
    return out;
  });

  def('array_count_values', (array) => {
    const out = Object.create(null);
    for (const [, v] of toEntries(array)) {
      const key = toStr(v);
      out[key] = (out[key] || 0) + 1;
    }
    return out;
  });

  // ---------------------------------------------------------------- stack

  def('array_push', (array, ...values) => {
    for (const value of values) pushValue(array, value);
    return length(array);
  });
  def('array_pop', (array) => {
    if (Array.isArray(array)) return array.pop();
    const keys = Object.keys(array);
    if (!keys.length) return null;
    const key = keys[keys.length - 1];
    const value = array[key];
    delete array[key];
    return value;
  });
  def('array_shift', (array) => {
    if (Array.isArray(array)) return array.shift();
    const keys = Object.keys(array);
    if (!keys.length) return null;
    const key = keys[0];
    const value = array[key];
    delete array[key];
    return value;
  });
  def('array_unshift', (array, ...values) => {
    if (Array.isArray(array)) {
      array.unshift(...values);
      return array.length;
    }
    const entries = toEntries(array);
    reorderObject(array, [...values.map((v, i) => [i, v]), ...entries.map(([k, v], i) => [values.length + i, v])]);
    return length(array);
  });

  // --------------------------------------------------------------- sorting

  /* PHP's in-place sorting family. `sort`/`rsort` drop the keys and renumber
   * from 0, `a*` keep key→value pairs and compare values, `k*` compare keys. */
  const inPlaceSort = (array, comparator, keepKeys) => {
    const entries = toEntries(array).sort(comparator);
    if (Array.isArray(array)) {
      array.length = 0;
      if (keepKeys) {
        for (const [, value] of entries) array.push(value);
      } else {
        for (const [, value] of entries) array.push(value);
      }
    } else {
      reorderObject(array, keepKeys ? entries : entries.map(([, value], index) => [index, value]));
    }
    return true;
  };

  def('sort', (array, flags = 0) => inPlaceSort(array, (a, b) => sortComparator(flags, false)(a[1], b[1]), false));
  def('rsort', (array, flags = 0) => inPlaceSort(array, (a, b) => sortComparator(flags, true)(a[1], b[1]), false));
  def('ksort', (array, flags = 0) => inPlaceSort(array, (a, b) => compareKeys(a[0], b[0], flags), true));
  def('krsort', (array, flags = 0) => inPlaceSort(array, (a, b) => compareKeys(b[0], a[0], flags), true));
  def('asort', (array, flags = 0) => inPlaceSort(array, (a, b) => sortComparator(flags, false)(a[1], b[1]), true));
  def('arsort', (array, flags = 0) => inPlaceSort(array, (a, b) => sortComparator(flags, true)(a[1], b[1]), true));

  def('array_replace', (...arrays) => {
    const entries = [];
    const seen = new Map();
    for (const array of arrays) {
      for (const pair of toEntries(array)) {
        if (seen.has(pair[0])) entries[seen.get(pair[0])] = pair;
        else { seen.set(pair[0], entries.length); entries.push(pair); }
      }
    }
    return rebuild(entries, true);
  });

  def('usort', (array, comparator) => {
    const values = toArray(array).sort(comparator);
    if (Array.isArray(array)) {
      array.length = 0;
      array.push(...values);
    } else {
      reorderObject(array, values.map((v, i) => [i, v]));
    }
    return true;
  });

  def('uasort', (array, comparator) => {
    const entries = toEntries(array).sort((a, b) => comparator(a[1], b[1]));
    if (Array.isArray(array)) {
      array.length = 0;
      for (const [, v] of entries) array.push(v);
    } else {
      reorderObject(array, entries);
    }
    return true;
  });

  def('uksort', (array, comparator) => {
    const entries = toEntries(array).sort((a, b) => comparator(a[0], b[0]));
    if (Array.isArray(array)) {
      array.length = 0;
      for (const [, v] of entries) array.push(v);
    } else {
      reorderObject(array, entries);
    }
    return true;
  });

  def('natsort', (array) => {
    const values = toArray(array).sort((a, b) => toStr(a).localeCompare(toStr(b), undefined, { numeric: true }));
    if (Array.isArray(array)) {
      array.length = 0;
      array.push(...values);
    } else {
      reorderObject(array, values.map((v, i) => [i, v]));
    }
    return true;
  });

  // ------------------------------------------------------------- utilities

  def('range', (start, end, step = 1) => {
    const out = [];
    const stepValue = Math.abs(toNum(step)) || 1;
    if (typeof start === 'string' && typeof end === 'string' && !/^\d+$/.test(start)) {
      const from = start.charCodeAt(0);
      const to = end.charCodeAt(0);
      const dir = from <= to ? 1 : -1;
      for (let c = from; dir > 0 ? c <= to : c >= to; c += dir) out.push(String.fromCharCode(c));
      return out;
    }
    let from = toNum(start);
    const to = toNum(end);
    if (from <= to) {
      for (; from <= to; from += stepValue) out.push(from);
    } else {
      for (; from >= to; from -= stepValue) out.push(from);
    }
    return out;
  });

  def('compact', (...names) => {
    const out = Object.create(null);
    const flat = names.flatMap((n) => (Array.isArray(n) ? n : [n]));
    for (const rawName of flat) {
      const name = toStr(rawName);
      const key = name.startsWith('$') ? name : '$' + name;
      if (key in rt.frame) out[name] = rt.frame[key];
    }
    return out;
  });

  def('extract', (data) => {
    let count = 0;
    for (const [k, v] of Object.entries(data || {})) {
      rt.frame[k.startsWith('$') ? k : '$' + k] = v;
      count++;
    }
    return count;
  });

  def('array_table', (rows, options = {}) => rows);
}

/* SORT_REGULAR (0) / SORT_NUMERIC (1) / SORT_STRING (2) / SORT_FLAG_CASE (8). */
function sortComparator(flags, descending) {
  const numeric = Boolean(flags & 1);
  const text = Boolean(flags & 2);
  const foldCase = text && Boolean(flags & 8);
  return (a, b) => {
    let result;
    if (numeric) {
      const na = toNum(a);
      const nb = toNum(b);
      result = na < nb ? -1 : na > nb ? 1 : 0;
    } else if (text) {
      let sa = toStr(a);
      let sb = toStr(b);
      if (foldCase) { sa = sa.toLowerCase(); sb = sb.toLowerCase(); }
      result = sa < sb ? -1 : sa > sb ? 1 : 0;
    } else {
      result = phpCompare(a, b);
    }
    return descending ? -result : result;
  };
}

/** Keys compare as numbers when both sides look numeric, as strings otherwise. */
function compareKeys(a, b, flags) {
  if (flags & 1) return toNum(a) - toNum(b);
  const numeric = /^-?\d+$/.test(String(a)) && /^-?\d+$/.test(String(b));
  if (numeric || !(flags & 2)) return phpCompare(a, b);
  const sa = toStr(a);
  const sb = toStr(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/** Uniform in-place Fisher-Yates. */
function fisherYates(values) {
  const list = values.slice();
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

/**
 * PHP's loose `==` (PHP 8 rules):
 *   - booleans compare by truthiness, so `0 == false` and `"0" == false`
 *   - number vs string only matches when the string is numeric
 *   - `null` equals `""`, `0` and `false`
 *   - arrays compare by key/value, anything else compares by identity
 */
function looseEquals(a, b) {
  if (a === b) return true;
  const isNumberish = (v) => typeof v === 'number' || typeof v === 'bigint';
  const isString = (v) => typeof v === 'string';
  const isContainer = (v) => v !== null && typeof v === 'object';

  if (a === null || a === undefined) {
    return b === null || b === undefined || b === false || b === 0 || b === '' || b === 0n;
  }
  if (b === null || b === undefined) return looseEquals(b, a);
  if (typeof a === 'boolean' || typeof b === 'boolean') return toBool(a) === toBool(b);
  if ((isNumberish(a) && isString(b)) || (isString(a) && isNumberish(b))) {
    const text = isString(a) ? a : b;
    const number = isNumberish(a) ? a : b;
    if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(text.trim())) return false;
    return Number(text) === Number(number);
  }
  if (isNumberish(a) && isNumberish(b)) return Number(a) === Number(b);
  if (isString(a) && isString(b)) return a === b;
  if (isContainer(a) && isContainer(b)) {
    const left = Object.entries(a);
    const right = Object.entries(b);
    if (left.length !== right.length) return false;
    return left.every(([k, v]) => Object.prototype.hasOwnProperty.call(b, k) && looseEquals(v, b[k]));
  }
  return false;
}

function rebuild(entries, preserveKeys) {
  if (preserveKeys) {
    const out = Object.create(null);
    for (const [k, v] of entries) out[k] = v;
    return out;
  }
  return entries.map(([, v]) => v);
}
