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
  if (t === 'object') return Object.keys(value).length > 0;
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

    let cursor = result;
    if (indexes.length === 0) {
      assignLeaf(result, base, value);
      continue;
    }
    if (cursor[base] === undefined) cursor[base] = indexes[0] === '' ? [] : Object.create(null);
    cursor = cursor[base];
    for (let i = 0; i < indexes.length; i++) {
      const idx = indexes[i];
      const last = i === indexes.length - 1;
      if (idx === '') {
        if (!Array.isArray(cursor)) {
          // promote object to array keeping order
        }
        if (last) cursor.push(value);
        else {
          cursor.push(indexes[i + 1] === '' ? [] : Object.create(null));
          cursor = cursor[cursor.length - 1];
        }
        continue;
      }
      if (last) {
        assignLeaf(cursor, idx, value);
      } else {
        if (cursor[idx] === undefined || typeof cursor[idx] !== 'object') {
          cursor[idx] = indexes[i + 1] === '' ? [] : Object.create(null);
        }
        cursor = cursor[idx];
      }
    }
  }

  return result;
}

function assignLeaf(container, key, value) {
  if (Array.isArray(container) && key === '') {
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
