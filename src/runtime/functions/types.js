/**
 * PHP-style type inspection and conversion helpers.
 */

import { isPhpArray, isPlainObject, toStr, toNum, toInt, toBool, phpType, isEmpty } from '../values.js';
import { printR } from './output.js';

const NUMERIC_LITERAL = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

export function install(rt) {
  const def = (name, fn) => rt.define(name, fn);

  def('gettype', (value) => phpType(value));
  def('get_debug_type', (value) => {
    if (value === null || value === undefined) return 'null';
    if (Array.isArray(value)) return 'array';
    if (typeof value === 'function') return 'Closure';
    if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'float';
    if (typeof value === 'string') return 'string';
    if (typeof value === 'boolean') return 'bool';
    return value?.constructor?.name || 'object';
  });

  def('is_array', (v) => isPhpArray(v));
  def('is_string', (v) => typeof v === 'string');
  def('is_int', (v) => typeof v === 'number' && Number.isInteger(v));
  def('is_integer', (v) => typeof v === 'number' && Number.isInteger(v));
  def('is_long', (v) => typeof v === 'number' && Number.isInteger(v));
  def('is_float', (v) => typeof v === 'number' && !Number.isInteger(v));
  def('is_double', (v) => typeof v === 'number' && !Number.isInteger(v));
  def('is_real', (v) => typeof v === 'number' && !Number.isInteger(v));
  def('is_numeric', (v) => {
    if (typeof v === 'number') return !Number.isNaN(v);
    // PHP 8 only accepts decimal literals with optional surrounding whitespace:
    // `Number('0x1A')` is 26 in JS but is_numeric('0x1A') is false in PHP.
    if (typeof v === 'string') return NUMERIC_LITERAL.test(v.trim());
    return false;
  });
  def('is_bool', (v) => typeof v === 'boolean');
  def('is_null', (v) => v === null || v === undefined);
  def('is_object', (v) => typeof v === 'object' && v !== null && !Array.isArray(v) && !isPlainObject(v));
  def('is_scalar', (v) => ['string', 'number', 'boolean'].includes(typeof v));
  def('is_callable', (v) => typeof v === 'function');
  def('is_iterable', (v) => isPhpArray(v) || v instanceof Map || v instanceof Set);
  def('is_countable', (v) => isPhpArray(v));
  def('is_resource', (v) => Boolean(v && v.__jhpFile));

  def('intval', (v, base = 10) => {
    if (typeof v === 'string' && base !== 10) return parseInt(v, base) || 0;
    return toInt(v);
  });
  def('floatval', (v) => toNum(v));
  def('doubleval', (v) => toNum(v));
  def('strval', (v) => toStr(v));
  def('boolval', (v) => toBool(v));

  def('settype', (value, type) => {
    switch (String(type).toLowerCase()) {
      case 'integer':
      case 'int':
        return toInt(value);
      case 'float':
      case 'double':
        return toNum(value);
      case 'string':
        return toStr(value);
      case 'bool':
      case 'boolean':
        return toBool(value);
      case 'array':
        return isPhpArray(value) ? value : [value];
      case 'null':
        return null;
      default:
        return value;
    }
  });

  def('isset', (...values) => values.every((v) => v !== null && v !== undefined));
  def('empty', (value) => isEmpty(value));

  def('var_export', (value, returnOutput = false) => {
    const text = exportValue(value, 0);
    if (returnOutput) return text;
    rt.write(text);
    return null;
  });

  def('print_r', (value, returnOutput = false) => {
    const text = printR(value);
    if (returnOutput) return text;
    rt.write(text);
    return true;
  });
}

function exportValue(value, depth) {
  const pad = '  '.repeat(depth);
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  if (isPhpArray(value)) {
    const entries = Array.isArray(value) ? value.map((v, i) => [i, v]) : Object.entries(value);
    if (!entries.length) return 'array (\n)';
    const body = entries
      .map(([k, v]) => `${pad}  ${typeof k === 'number' ? k : `'${k}'`} => ${exportValue(v, depth + 1)},`)
      .join('\n');
    return `array (\n${body}\n${pad})`;
  }
  return 'NULL';
}
