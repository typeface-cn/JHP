/**
 * Math functions.
 */

import crypto from 'node:crypto';

import { toNum, toArray } from '../values.js';

export function install(rt) {
  const def = (name, fn) => rt.define(name, fn);

  def('abs', (v) => Math.abs(toNum(v)));
  def('ceil', (v) => Math.ceil(toNum(v)));
  def('floor', (v) => Math.floor(toNum(v)));
  def('round', (v, precision = 0, mode = null) => {
    const p = Math.trunc(toNum(precision));
    const factor = 10 ** p;
    // Multiplying by `factor` introduces representation noise (0.285 * 100 is
    // 28.499999999999996), so trim to 14 significant digits before deciding
    // which half we are on — PHP's round() applies the same kind of correction.
    const n = Number((toNum(v) * factor).toPrecision(14));
    const sign = n < 0 ? -1 : 1;
    const abs = Math.abs(n);
    const floor = Math.floor(abs);
    const fraction = abs - floor;
    let rounded;
    if (fraction === 0.5) {
      switch (Number(mode)) {
        case 2: // PHP_ROUND_HALF_DOWN
          rounded = floor;
          break;
        case 3: // PHP_ROUND_HALF_EVEN
          rounded = floor % 2 === 0 ? floor : floor + 1;
          break;
        case 4: // PHP_ROUND_HALF_ODD
          rounded = floor % 2 === 0 ? floor + 1 : floor;
          break;
        default: // PHP_ROUND_HALF_UP
          rounded = floor + 1;
          break;
      }
    } else {
      rounded = Math.round(abs);
    }
    return (sign * rounded) / factor;
  });

  def('sqrt', (v) => Math.sqrt(toNum(v)));
  def('pow', (base, exp) => Math.pow(toNum(base), toNum(exp)));
  def('exp', (v) => Math.exp(toNum(v)));
  def('log', (v, base = null) => (base === null ? Math.log(toNum(v)) : Math.log(toNum(v)) / Math.log(toNum(base))));
  def('log10', (v) => Math.log10(toNum(v)));
  def('log2', (v) => Math.log2(toNum(v)));
  def('sin', (v) => Math.sin(toNum(v)));
  def('cos', (v) => Math.cos(toNum(v)));
  def('tan', (v) => Math.tan(toNum(v)));
  def('asin', (v) => Math.asin(toNum(v)));
  def('acos', (v) => Math.acos(toNum(v)));
  def('atan', (v) => Math.atan(toNum(v)));
  def('atan2', (y, x) => Math.atan2(toNum(y), toNum(x)));
  def('sinh', (v) => Math.sinh(toNum(v)));
  def('cosh', (v) => Math.cosh(toNum(v)));
  def('tanh', (v) => Math.tanh(toNum(v)));
  def('deg2rad', (v) => (toNum(v) * Math.PI) / 180);
  def('rad2deg', (v) => (toNum(v) * 180) / Math.PI);
  def('fmod', (a, b) => toNum(a) % toNum(b));
  def('intdiv', (a, b) => Math.trunc(toNum(a) / toNum(b)));
  def('hypot', (a, b) => Math.hypot(toNum(a), toNum(b)));
  def('is_nan', (v) => Number.isNaN(toNum(v)));
  def('is_finite', (v) => Number.isFinite(toNum(v)));
  def('is_infinite', (v) => !Number.isFinite(toNum(v)));

  def('pi', () => Math.PI);

  def('max', (...args) => {
    const values = args.length === 1 ? toArray(args[0]) : args;
    if (!values.length) return false;
    return values.reduce((best, v) => (compare(v, best) > 0 ? v : best));
  });

  def('min', (...args) => {
    const values = args.length === 1 ? toArray(args[0]) : args;
    if (!values.length) return false;
    return values.reduce((best, v) => (compare(v, best) < 0 ? v : best));
  });

  def('rand', (min = 0, max = 2147483647) => randomInt(min, max));
  def('mt_rand', (min = 0, max = 2147483647) => randomInt(min, max));
  def('mt_srand', () => true);
  def('srand', () => true);
  // PHP's random_int() is a CSPRNG ("cryptographically secure"); Math.random is
  // predictable and must not be used for tokens.
  def('random_int', (min, max) => cryptoRandomInt(min, max));
  def('random_float', (min = 0, max = 1) => Math.random() * (toNum(max) - toNum(min)) + toNum(min));

  def('fdiv', (a, b) => toNum(a) / toNum(b));
  def('base_convert', (value, fromBase, toBase) => parseInt(String(value), Math.trunc(toNum(fromBase))).toString(Math.trunc(toNum(toBase))));
  def('bindec', (v) => parseInt(String(v), 2) || 0);
  def('decbin', (v) => Math.trunc(toNum(v)).toString(2));
  def('hexdec', (v) => parseInt(String(v), 16) || 0);
  def('dechex', (v) => Math.trunc(toNum(v)).toString(16));
  def('octdec', (v) => parseInt(String(v), 8) || 0);
  def('decoct', (v) => Math.trunc(toNum(v)).toString(8));
}

function compare(a, b) {
  const na = toNum(a);
  const nb = toNum(b);
  if (!Number.isNaN(na) && !Number.isNaN(nb) && (typeof a === 'number' || typeof b === 'number')) {
    return na === nb ? 0 : na < nb ? -1 : 1;
  }
  const sa = String(a);
  const sb = String(b);
  return sa === sb ? 0 : sa < sb ? -1 : 1;
}

function cryptoRandomInt(min, max) {
  let lo = Math.trunc(toNum(min));
  let hi = Math.trunc(toNum(max));
  if (lo > hi) [lo, hi] = [hi, lo];
  return crypto.randomInt(lo, hi + 1);
}

function randomInt(min, max) {
  let lo = Math.trunc(toNum(min));
  let hi = Math.trunc(toNum(max));
  if (lo > hi) [lo, hi] = [hi, lo];
  return Math.floor(Math.random() * (hi - lo + 1)) + lo;
}
