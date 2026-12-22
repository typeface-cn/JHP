/**
 * Output helpers: sprintf family, print_r, var_dump, number_format.
 */

import { isPlainObject, toStr, toNum, phpType } from '../values.js';

export function vsprintf(format, args) {
  let argIndex = 0;
  const list = Array.isArray(args) ? args : [args];

  return String(format).replace(
    /%(\d+\$)?([-+ 0']*)(\d+)?(?:\.(\d+))?([bcdeEfFgGosuxX%])/g,
    (match, position, flags, widthRaw, precisionRaw, type) => {
      if (type === '%') return '%';

      let value;
      if (position) value = list[parseInt(position, 10) - 1];
      else value = list[argIndex++];

      const width = widthRaw ? parseInt(widthRaw, 10) : 0;
      const precision = precisionRaw !== undefined ? parseInt(precisionRaw, 10) : null;
      const leftAlign = flags.includes('-');
      const zeroPad = flags.includes('0') && !leftAlign;
      const plusSign = flags.includes('+');
      const spaceSign = flags.includes(' ') && !plusSign;

      let out;
      switch (type) {
        case 's':
          out = toStr(value);
          if (precision !== null) out = out.slice(0, precision);
          break;
        case 'c':
          out = String.fromCharCode(toNum(value));
          break;
        case 'd':
        case 'i': {
          const n = Math.trunc(toNum(value));
          out = String(Math.abs(n));
          if (n < 0) out = '-' + out;
          else if (plusSign) out = '+' + out;
          else if (spaceSign) out = ' ' + out;
          if (zeroPad && width > out.length) out = (n < 0 ? '-' : '') + out.replace('-', '').padStart(width - (n < 0 ? 1 : 0), '0');
          break;
        }
        case 'u': {
          // PHP's %u is an unsigned 64-bit value; `>>> 0` truncates to 32 bits
          // (sprintf('%u', -1) gave 4294967295 instead of 18446744073709551615).
          const n = Math.trunc(toNum(value));
          out = n < 0 ? BigInt.asUintN(64, BigInt(n)).toString() : String(n);
          break;
        }
        case 'f':
        case 'F': {
          const n = toNum(value);
          out = n.toFixed(precision === null ? 6 : precision);
          if (plusSign && n >= 0) out = '+' + out;
          else if (spaceSign && n >= 0) out = ' ' + out;
          break;
        }
        case 'e':
        case 'E': {
          const n = toNum(value);
          out = n.toExponential(precision === null ? 6 : precision);
          if (type === 'E') out = out.toUpperCase();
          break;
        }
        case 'g':
        case 'G': {
          const n = toNum(value);
          out = String(Number(n.toPrecision(precision === null ? 6 : Math.max(1, precision))));
          if (type === 'G') out = out.toUpperCase();
          break;
        }
        case 'x':
          out = unsigned(numeric(value)).toString(16);
          break;
        case 'X':
          out = unsigned(numeric(value)).toString(16).toUpperCase();
          break;
        case 'o':
          out = unsigned(numeric(value)).toString(8);
          break;
        case 'b':
          out = unsigned(numeric(value)).toString(2);
          break;
        default:
          out = match;
      }

      if (!leftAlign && width > out.length) {
        out = zeroPad ? out.padStart(width, '0') : out.padStart(width, ' ');
      } else if (leftAlign && width > out.length) {
        out = out.padEnd(width, ' ');
      }
      return out;
    },
  );
}

/** PHP renders negative %x/%o/%b values as 64-bit two's complement. */
function numeric(value) {
  return Math.trunc(toNum(value));
}

function unsigned(n) {
  return n < 0 ? BigInt.asUintN(64, BigInt(n)) : BigInt(n);
}

export function printR(value, { indent = 0, seen = new Set() } = {}) {
  const pad = '    '.repeat(indent);

  if (Array.isArray(value) || isPlainObject(value)) {
    if (seen.has(value)) return 'Array\n *RECURSION*';
    seen.add(value);
    const entries = Array.isArray(value)
      ? Array.from(value.entries())
      : Object.entries(value);
    const lines = ['Array', `${pad}(`];
    for (const [k, v] of entries) {
      lines.push(`${pad}    [${k}] => ${printR(v, { indent: indent + 2, seen })}`);
    }
    lines.push(`${pad})`);
    seen.delete(value);
    // PHP prints a blank line before the closing bracket of every nested array.
    return lines.join('\n') + (indent > 0 ? '\n' : '');
  }

  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? '1' : '';
  if (typeof value === 'object' && value instanceof Date) return value.toISOString();
  return toStr(value);
}

export function varDump(value, { indent = 0, seen = new Set() } = {}) {
  const pad = '  '.repeat(indent);

  if (value === null || value === undefined) return `${pad}NULL\n`;
  if (typeof value === 'boolean') return `${pad}bool(${value})\n`;
  if (typeof value === 'number') {
    return `${pad}${Number.isInteger(value) ? 'int' : 'float'}(${Number.isInteger(value) ? value : formatFloat(value)})\n`;
  }
  if (typeof value === 'string') return `${pad}string(${Buffer.byteLength(value)}) "${value}"\n`;
  if (typeof value === 'bigint') return `${pad}int(${value})\n`;
  if (typeof value === 'function') return `${pad}object(Closure)\n`;

  if (seen.has(value)) return `${pad}*RECURSION*\n`;
  seen.add(value);

  const entries = Array.isArray(value)
    ? value.map((v, i) => [i, v])
    : Object.entries(value);
  let out = `${pad}${Array.isArray(value) ? 'array' : 'object'}(${entries.length}) {\n`;
  for (const [k, v] of entries) {
    out += `${pad}  [${typeof k === 'number' ? k : `"${k}"`}]=>\n`;
    out += varDump(v, { indent: indent + 1, seen });
  }
  out += `${pad}}\n`;
  seen.delete(value);
  return out;
}

function formatFloat(n) {
  if (Number.isNaN(n)) return 'NAN';
  if (!Number.isFinite(n)) return n > 0 ? 'INF' : '-INF';
  return String(n);
}

/** PHP `number_format()`. */
export function numberFormat(value, decimals = 0, decimalPoint = '.', thousandsSep = ',') {
  const n = toNum(value);
  const fixed = Math.abs(n).toFixed(decimals);
  const [intPart, fracPart] = fixed.split('.');
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, thousandsSep);
  return (n < 0 ? '-' : '') + grouped + (decimals > 0 ? decimalPoint + fracPart : '');
}

export function typeName(value) {
  return phpType(value);
}
