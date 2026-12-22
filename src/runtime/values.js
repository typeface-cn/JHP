/**
 * PHP-flavoured value semantics shared by the runtime and the standard library.
 */

export const PHP_INT_MAX = Number.MAX_SAFE_INTEGER;

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto === null) return true;
  // Templates run inside a separate V8 context, so prototype identity checks
  // must be realm agnostic.
  if (Object.prototype.toString.call(value) !== '[object Object]') return false;
  const ctor = proto.constructor;
  return typeof ctor === 'function' && ctor.name === 'Object';
}

/** PHP considers both arrays and associative maps "arrays". */
export function isPhpArray(value) {
  return Array.isArray(value) || isPlainObject(value);
}

/** PHP string casting (used by echo / string interpolation). */
export function toStr(value) {
  if (value === null || value === undefined) return '';
  const t = typeof value;
  if (t === 'string') return value;
  if (t === 'number') return formatNumber(value);
  if (t === 'boolean') return value ? '1' : '';
  if (t === 'bigint') return value.toString();
  if (Array.isArray(value)) return 'Array';
  if (t === 'object') {
    if (value instanceof Date) return formatDateIso(value);
    if (typeof value.toString === 'function' && value.toString !== Object.prototype.toString) {
      return value.toString();
    }
    return 'Object';
  }
  if (t === 'function') return '';
  if (t === 'symbol') return value.toString();
  return String(value);
}

function formatNumber(n) {
  if (Number.isInteger(n)) return String(n);
  if (!Number.isFinite(n)) return n > 0 ? 'INF' : n < 0 ? '-INF' : 'NAN';
  return String(n);
}

function formatDateIso(d) {
  return d.toISOString();
}

/** PHP boolean casting. */
export function toBool(value) {
  if (value === null || value === undefined) return false;
  const t = typeof value;
  if (t === 'boolean') return value;
  if (t === 'number') return value !== 0 && !Number.isNaN(value);
  if (t === 'string') return value !== '' && value !== '0';
  if (t === 'bigint') return value !== 0n;
  if (Array.isArray(value)) return value.length > 0;
  // A plain object is how JHP spells PHP's array, so it follows array truthiness;
  // anything else with a prototype (Date, Map, class instance) is a PHP object
  // and objects are always truthy.
  if (t === 'object') return isPlainObject(value) ? Object.keys(value).length > 0 : true;
  return false;
}

/** PHP numeric casting: leading numeric prefix of a string. */
export function toNum(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value === null || value === undefined) return 0;
  if (typeof value === 'string') {
    const m = /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/.exec(value);
    return m ? parseFloat(m[0]) : 0;
  }
  return 0;
}

export function toInt(value) {
  const n = toNum(value);
  if (!Number.isFinite(n)) return 0;
  return Math.trunc(n);
}

/** PHP `gettype()` name. */
export function phpType(value) {
  if (value === null || value === undefined) return 'NULL';
  if (Array.isArray(value)) return 'array';
  switch (typeof value) {
    case 'boolean':
      return 'boolean';
    case 'number':
      return Number.isInteger(value) ? 'integer' : 'double';
    case 'string':
      return 'string';
    case 'object':
      return 'object';
    case 'function':
      return 'object';
    default:
      return typeof value;
  }
}

/** PHP `isset()`: defined and not null. */
export function isSet(value) {
  return value !== null && value !== undefined;
}

/** PHP `empty()`. */
export function isEmpty(value) {
  return !toBool(value);
}

/** Normalises a PHP array-ish value into a real JS array of values. */
export function toArray(value) {
  if (Array.isArray(value)) return value.slice();
  if (isPlainObject(value)) return Object.values(value);
  return [];
}

/** Normalises a PHP array-ish value into array of [key, value] pairs. */
export function toEntries(value) {
  if (Array.isArray(value)) return value.map((v, i) => [i, v]);
  if (isPlainObject(value)) return Object.entries(value);
  return [];
}

/** PHP array key casting: numeric strings become numbers, bools become 0/1. */
export function arrayKey(raw) {
  if (typeof raw === 'number') return Number.isInteger(raw) ? String(raw) : String(Math.trunc(raw));
  if (typeof raw === 'boolean') return raw ? '1' : '0';
  if (raw === null || raw === undefined) return '';
  const s = String(raw);
  if (/^(0|-?[1-9]\d*)$/.test(s)) return String(parseInt(s, 10));
  return s;
}

export function getKey(container, key) {
  if (container == null) return undefined;
  if (Array.isArray(container)) {
    if (key === 'length') return undefined;
    const idx = typeof key === 'number' ? key : /^\d+$/.test(String(key)) ? Number(key) : null;
    return idx === null ? undefined : container[idx];
  }
  return container[arrayKey(key)];
}

export function setKey(container, key, value) {
  if (Array.isArray(container)) {
    if (key === null || key === undefined || key === '') container.push(value);
    else container[typeof key === 'number' ? key : Number(key)] = value;
    return;
  }
  container[arrayKey(key)] = value;
}

export function hasKey(container, key) {
  return getKey(container, key) !== undefined;
}

/**
 * PHP `parse_str()`: supports `a=1&a=2`, `a[]=1`, `a[b][c]=2`.
 */
export function parseQuery(query) {
  const result = Object.create(null);
  if (!query) return result;
  const str = String(query).replace(/^\?/, '');
  if (!str) return result;
  /* Containers whose integer keys were written out of order (`a[1]=x&a[0]=y`).
   * PHP keeps those as a hash (`{"1":"x","0":"y"}`), a JS array would silently
   * reorder them into a list, so they are excluded from list promotion. */
  const unordered = new Set();

  for (const pair of str.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const rawKey = eq === -1 ? pair : pair.slice(0, eq);
    const rawValue = eq === -1 ? '' : pair.slice(eq + 1);
    const key = decodeComponent(rawKey);
    const value = decodeComponent(rawValue);
    if (key === '') continue;

    const m = /^([^[]+)((?:\[[^\]]*\])*)$/.exec(key);
    if (!m) {
      assignLeaf(result, key, value);
      continue;
    }

    const base = m[1];
    const indexes = [];
    const re = /\[([^\]]*)\]/g;
    let im;
    while ((im = re.exec(m[2]))) indexes.push(im[1]);

    if (indexes.length === 0) {
      assignLeaf(result, base, value);
      continue;
    }

    let parent = result;
    let parentKey = base;
    if (result[base] === undefined) result[base] = indexes[0] === '' ? [] : Object.create(null);
    let cursor = result[base];
    for (let i = 0; i < indexes.length; i++) {
      const idx = indexes[i];
      const last = i === indexes.length - 1;
      if (idx === '') {
        // `a[]` always appends at the next integer index. When the container is
        // an object (because an earlier `a[0]` / `a[5]` created one) it is
        // promoted to an array first, which may produce a *new* object, so the
        // parent slot and the key written have to be carried back out.
        const slot = appendValue(cursor, last ? value : indexes[i + 1] === '' ? [] : Object.create(null));
        if (slot.container !== cursor) {
          parent[parentKey] = slot.container;
          cursor = slot.container;
        }
        if (!last) {
          parent = cursor;
          parentKey = slot.key;
          cursor = cursor[slot.key];
        }
        continue;
      }
      if (last) {
        // An explicit index assigns (PHP: `?a[0]=1&a[0]=2` is `[2]`); it does
        // not accumulate the way a repeated bare key does.
        if (cursor[idx] === undefined && /^(0|[1-9][0-9]*)$/.test(idx) && Number(idx) !== nextIntegerKey(cursor)) {
          unordered.add(cursor);
        }
        cursor[idx] = value;
      } else {
        if (cursor[idx] === undefined || typeof cursor[idx] !== 'object') {
          cursor[idx] = indexes[i + 1] === '' ? [] : Object.create(null);
        }
        parent = cursor;
        parentKey = idx;
        cursor = cursor[idx];
      }
    }
  }

  return listify(result, unordered);
}

/** Turns ordered integer-keyed hashes back into JS arrays (PHP lists). */
function listify(node, unordered) {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      if (node[i] && typeof node[i] === 'object') node[i] = listify(node[i], unordered);
    }
    return node;
  }
  if (node === null || typeof node !== 'object') return node;
  const keys = Object.keys(node);
  for (const k of keys) node[k] = listify(node[k], unordered);
  if (keys.length && !unordered.has(node) && keys.every((k, i) => k === String(i))) {
    return keys.map((k) => node[k]);
  }
  return node;
}

/**
 * PHP's `$arr[] = $v`: append at the highest integer key + 1.
 *
 * Returns the container that actually holds the slot (a fresh array when an
 * integer-keyed object had to be promoted) plus the key that was written, so
 * the caller can write the promoted container back into its parent.
 */
function appendValue(container, value) {
  if (Array.isArray(container)) {
    const key = String(container.length);
    container.push(value);
    return { container, key };
  }
  const keys = Object.keys(container);
  // Only promote a *list* (0, 1, 2 …): `a[5]=x` followed by `a[]=y` must stay a
  // hash with keys 5 and 6, not become a sparse array with holes.
  const isList = keys.length > 0 && keys.every((k, i) => k === String(i));
  if (isList) {
    const list = [];
    for (const k of keys) list[Number(k)] = container[k];
    const key = String(list.length);
    list.push(value);
    return { container: list, key };
  }
  const key = String(nextIntegerKey(container));
  container[key] = value;
  return { container, key };
}

function nextIntegerKey(container) {
  let max = -1;
  for (const k of Object.keys(container)) {
    if (/^(0|[1-9][0-9]*)$/.test(k)) {
      const n = Number(k);
      if (n > max) max = n;
    }
  }
  return max + 1;
}

function assignLeaf(container, key, value) {  if (Array.isArray(container) && key === '') {
    container.push(value);
    return;
  }
  if (container[key] === undefined) {
    container[key] = value;
  } else if (Array.isArray(container[key])) {
    container[key].push(value);
  } else {
    container[key] = [container[key], value];
  }
}

function decodeComponent(text) {
  const replaced = text.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(replaced);
  } catch {
    return replaced;
  }
}

/** PHP `http_build_query()`. */
export function buildQuery(value, prefix = '') {
  const parts = [];
  const walk = (val, key) => {
    if (val === null || val === undefined) return;
    if (typeof val === 'boolean') val = val ? '1' : '0';
    if (typeof val === 'function') return;
    if (isPhpArray(val)) {
      for (const [k, v] of toEntries(val)) {
        walk(v, key === '' ? String(k) : `${key}[${k}]`);
      }
      return;
    }
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(toStr(val))}`);
  };
  if (isPhpArray(value)) {
    for (const [k, v] of toEntries(value)) walk(v, prefix ? `${prefix}[${k}]` : String(k));
  } else {
    walk(value, prefix);
  }
  return parts.join('&');
}

/** Deep clone for PHP arrays and plain values. */
export function deepClone(value) {
  if (Array.isArray(value)) return value.map(deepClone);
  if (isPlainObject(value)) {
    const out = Object.create(Object.getPrototypeOf(value) === null ? null : Object.prototype);
    for (const [k, v] of Object.entries(value)) out[k] = deepClone(v);
    return out;
  }
  return value;
}

/** Creates an empty PHP array container (object) with optional ordered keys. */
export function phpArray(init) {
  const obj = Object.create(null);
  if (Array.isArray(init)) {
    init.forEach((v, i) => {
      obj[i] = v;
    });
    return obj;
  }
  return Object.assign(obj, init || {});
}
