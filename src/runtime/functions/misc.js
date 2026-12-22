/**
 * Miscellaneous runtime functions: process control, hashing, passwords,
 * constants and introspection.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { toStr, toNum, toBool } from '../values.js';
import { JhpExit } from '../../errors.js';
import { JHP_VERSION, JHP_VERSION_ID } from '../../version.js';
import {
  INFO_ALL,
  INFO_CONFIG,
  INFO_ENVIRONMENT,
  INFO_GENERAL,
  INFO_LICENSE,
  INFO_MODULES,
  renderInfo,
} from '../info.js';
import { ExtensionManager } from '../../ext/loader.js';

/** Manifests are cheap to read and only collected when `jhpinfo()` is called. */
function discoverManifests(config) {
  try {
    return new ExtensionManager(config).discover();
  } catch {
    return new Map();
  }
}

export function install(rt) {
  const def = (name, fn) => rt.define(name, fn);

  // ------------------------------------------------------------- control

  def('die', (status = 0) => {
    if (typeof status === 'string') rt.write(status);
    throw new JhpExit(typeof status === 'number' ? status : 0, typeof status === 'string' ? status : '');
  });

  def('jhp_exit', (status = 0) => rt.functions.get('die')(status));
  def('exit', (status = 0) => rt.functions.get('die')(status));

  // `Atomics.wait` blocks the whole thread, and every JHP SAPI serves requests
  // from one event loop: a single `sleep(2)` used to stall every other request
  // for two seconds. These return a Promise instead, so `await sleep(1);` waits
  // without freezing the server (same convention as `await curl_exec()`).
  def('sleep', async (seconds) => {
    const ms = Math.max(0, toNum(seconds) * 1000);
    await new Promise((resolve) => setTimeout(resolve, ms));
    return 0;
  });

  def('usleep', async (microseconds) => {
    const ms = Math.max(0, toNum(microseconds) / 1000);
    await new Promise((resolve) => setTimeout(resolve, ms));
    return null;
  });

  def('set_time_limit', () => true);
  def('ignore_user_abort', () => 0);
  def('connection_aborted', () => 0);
  def('connection_status', () => 0);

  def('register_shutdown_function', (callback) => {
    rt.shutdownCallbacks.push(callback);
    return true;
  });

  def('register_tick_function', (callback) => {
    rt.shutdownCallbacks.push(callback);
    return true;
  });

  // ------------------------------------------------------------- runtime

  def('uniqid', (prefix = '', moreEntropy = false) => {
    const time = Date.now().toString(16);
    const extra = moreEntropy ? (Math.random() * 1e10).toString(16).slice(0, 8) : '';
    return `${toStr(prefix)}${time}${extra}`;
  });

  def('memory_get_usage', (real = false) => {
    const usage = process.memoryUsage();
    return real ? usage.rss : usage.heapUsed;
  });

  def('memory_get_peak_usage', () => process.memoryUsage().heapTotal);

  def('gc_collect_cycles', () => {
    if (typeof global.gc === 'function') global.gc();
    return 0;
  });

  def('gc_enable', () => null);
  def('gc_disable', () => null);

  def('jhpversion', () => JHP_VERSION);
  def('jhpversion_id', () => JHP_VERSION_ID);
  def('jhp_sapi_name', () => rt.sapi);
  def('jhp_uname', (mode = 'a') => `${os.type()} ${os.hostname()} ${os.release()} ${os.arch()}`);

  def('get_included_files', () => Array.from(rt.includedFiles));
  def('get_required_files', () => Array.from(rt.includedFiles));

  // phpinfo() for JHP: sections of settings, the environment and the loaded
  // extensions, as HTML under a web SAPI and as `Key => value` text in the CLI.
  def('jhpinfo', (what) => {
    rt.write(
      renderInfo({
        config: rt.config,
        sapi: rt.sapi,
        loaded: rt.extensions || [],
        manifests: discoverManifests(rt.config),
        what,
      }),
    );
    return true;
  });
  def('phpinfo', (what) => rt.functions.get('jhpinfo')(what));

  const infoConstants = {
    INFO_GENERAL,
    INFO_CONFIG,
    INFO_ENVIRONMENT,
    INFO_MODULES,
    INFO_LICENSE,
    INFO_ALL,
  };
  for (const [name, value] of Object.entries(infoConstants)) {
    if (!rt.constants.has(name)) rt.constants.set(name, value);
  }

  // ----------------------------------------------------------- constants

  def('define', (name, value, caseInsensitive = false) => {
    const key = toStr(name);
    if (rt.constants.has(key)) return false;
    rt.constants.set(key, value);
    return true;
  });

  def('defined', (name) => rt.constants.has(toStr(name)));
  def('constant', (name) => {
    const key = toStr(name);
    if (!rt.constants.has(key)) {
      rt.warning(`constant(): Couldn't find constant ${key}`);
      return null;
    }
    return rt.constants.get(key);
  });

  def('function_exists', (name) => rt.functions.has(toStr(name)));

  def('extension_loaded', (name) => (rt.extensions || new Set()).has(toStr(name).toLowerCase()));

  def('get_loaded_extensions', () => Array.from(rt.extensions || []));

  def('jhp_logo_guid', () => 'jhp');

  // --------------------------------------------------------------- hashes

  def('hash', (algorithm, data, binary = false) => {
    const name = normalizeAlgorithm(algorithm);
    // crc32 is not in Node's digest list; mapping it to sha256 (which this used
    // to do) returned a completely different digest without any error.
    if (name === 'crc32') {
      const digest = Buffer.from(crc32Hex(Buffer.from(toStr(data), 'utf8')), 'hex');
      return binary ? digest.toString('latin1') : digest.toString('hex');
    }
    try {
      const digest = crypto.createHash(name).update(toStr(data), 'utf8').digest();
      return binary ? digest.toString('latin1') : digest.toString('hex');
    } catch {
      return false;
    }
  });

  def('hash_hmac', (algorithm, data, key, binary = false) => {
    try {
      const digest = crypto
        .createHmac(normalizeAlgorithm(algorithm), toStr(key))
        .update(toStr(data), 'utf8')
        .digest();
      return binary ? digest.toString('latin1') : digest.toString('hex');
    } catch {
      return false;
    }
  });

  def('hash_equals', (known, user) => {
    const a = Buffer.from(toStr(known));
    const b = Buffer.from(toStr(user));
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  });

  def('hash_algos', () => crypto.getHashes());

  def('random_bytes', (length) => crypto.randomBytes(Math.max(1, Math.trunc(toNum(length)))).toString('latin1'));

  // JHP cannot produce PHP's `$2y$` bcrypt (that needs a Blowfish
  // implementation) or argon2, so the hash is scrypt and says so. Marking
  // scrypt output as "bcrypt" made hashes look interchangeable with PHP's when
  // they are not, and `password_verify` then rejected every real PHP hash with
  // no explanation.
  def('password_hash', (password, algorithm = 'scrypt', options = {}) => {
    const name = String(algorithm).toLowerCase();
    if (name !== 'scrypt') {
      rt.warning(`password_hash(): algorithm "${algorithm}" is not supported; JHP only implements scrypt`);
      return false;
    }
    const cost = Number(options?.cost) || 16384;
    const salt = crypto.randomBytes(16);
    const derived = crypto.scryptSync(toStr(password), salt, 32, { N: cost, r: 8, p: 1 });
    return `$jhp$scrypt$${cost}$${salt.toString('base64url')}$${derived.toString('base64url')}`;
  });

  def('password_verify', (password, hash) => {
    const text = toStr(hash);
    if (!text.startsWith('$jhp$')) {
      // `$2y$`, `$argon2id$`, `$1$`: a PHP hash. Say so instead of returning a
      // bare false that gets read as "wrong password".
      rt.warning('password_verify(): this hash was produced by PHP (bcrypt/argon2), which JHP cannot verify');
      return false;
    }
    const parts = text.split('$');
    if (parts.length < 6 || parts[2] !== 'scrypt') return false;
    const cost = Number(parts[3]);
    const salt = Buffer.from(parts[4], 'base64url');
    const expected = Buffer.from(parts[5], 'base64url');
    try {
      const derived = crypto.scryptSync(toStr(password), salt, expected.length, { N: cost, r: 8, p: 1 });
      return crypto.timingSafeEqual(derived, expected);
    } catch {
      return false;
    }
  });

  def('password_get_info', (hash) => {
    const text = toStr(hash);
    if (text.startsWith('$jhp$scrypt$')) {
      return { algo: 'scrypt', algoName: 'scrypt', options: { cost: Number(text.split('$')[3]) || 0 } };
    }
    return { algo: null, algoName: null, options: [] };
  });

  def('password_needs_rehash', () => false);
  // PHP's crypt() is deterministic for a given salt (DES/MD5/bcrypt). JHP has
  // none of those primitives, and returning a random-salt scrypt hash meant
  // `crypt($pw, $salt) === $stored` could never match. `*0` is PHP's own
  // "unsupported" marker.
  def('crypt', () => '*0');

  // ---------------------------------------------------------------- errors

  def('error_log', (message, type = 0, destination = '', extraHeaders = null) => {
    const text = toStr(message);
    if (type === 3 && destination) {
      try {
        fs.appendFileSync(toStr(destination), text + '\n');
        return true;
      } catch {
        return false;
      }
    }
    rt.log(text);
    return true;
  });

  def('trigger_error', (message, level = 512) => {
    const kind = Number(level) === 256 ? 'fatal' : 'warning';
    if (kind === 'fatal') rt.fatal(toStr(message));
    rt.warning(toStr(message), { level: Number(level) || 512 });
    return true;
  });

  def('error_reporting', (level = null) => {
    if (level === null) return rt.error_reporting();
    rt.config.set('error_reporting', String(level));
    return rt.error_reporting();
  });

  def('set_error_handler', () => null);
  def('restore_error_handler', () => true);
  def('set_exception_handler', () => null);

  def('version_compare', (version1, version2, operator = null) => {
    const compare = (a, b) => {
      const pa = String(a).split(/[.\-_+]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
      const pb = String(b).split(/[.\-_+]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
      const len = Math.max(pa.length, pb.length);
      // PHP orders special forms dev < alpha < beta < RC < # < pl, all of them
      // *below* a plain number, so "1.0-dev" < "1.0" and "1.0" < "1.0-pl1".
      const SPECIAL = { dev: 0, alpha: 1, a: 1, beta: 2, b: 2, rc: 3, '#': 4, pl: 5, p: 5 };
      const rank = (x) => (typeof x === 'number' ? 999 : SPECIAL[String(x).toLowerCase()] ?? 998);
      for (let i = 0; i < len; i++) {
        const x = pa[i] ?? 0;
        const y = pb[i] ?? 0;
        if (x === y) continue;
        if (typeof x === 'number' && typeof y === 'number') return x < y ? -1 : 1;
        const rx = rank(x);
        const ry = rank(y);
        if (rx !== ry) return rx < ry ? -1 : 1;
        return String(x) < String(y) ? -1 : 1;
      }
      return 0;
    };
    const result = compare(version1, version2);
    if (operator === null) return result;
    switch (operator) {
      case '<':
      case 'lt':
        return result < 0;
      case '<=':
      case 'le':
        return result <= 0;
      case '>':
      case 'gt':
        return result > 0;
      case '>=':
      case 'ge':
        return result >= 0;
      case '==':
      case 'eq':
        return result === 0;
      case '!=':
      case 'ne':
      case '<>':
        return result !== 0;
      default:
        return false;
    }
  });

  def('strval_bool', (v) => (toBool(v) ? 'true' : 'false'));
  def('path_join', (...parts) => path.join(...parts.map((p) => toStr(p))));
}


const CRC32_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
})();

/** Standard CRC-32 (the polynomial PHP's `hash('crc32', …)` uses). */
function crc32Hex(bytes) {
  let crc = -1;
  for (const byte of bytes) crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ byte) & 0xff];
  return ((crc ^ -1) >>> 0).toString(16).padStart(8, '0');
}

function normalizeAlgorithm(name) {
  const map = {
    sha256: 'sha256',
    sha1: 'sha1',
    md5: 'md5',
    sha512: 'sha512',
    sha384: 'sha384',
    sha224: 'sha224',
  };
  const key = String(name).toLowerCase().replace(/-/g, '');
  return map[key] || key;
}
