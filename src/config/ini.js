/**
 * jhp.ini parsing and configuration handling (PHP ini dialect).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { APP_ROOT } from '../app-paths.js';

export const TRUE_WORDS = new Set(['1', 'on', 'true', 'yes']);
export const FALSE_WORDS = new Set(['0', 'off', 'false', 'no', 'none', '']);

export function iniParseBool(value) {
  if (typeof value === 'boolean') return value;
  if (value == null) return false;
  const v = String(value).trim().toLowerCase();
  if (TRUE_WORDS.has(v)) return true;
  if (FALSE_WORDS.has(v)) return false;
  return Boolean(v);
}

/** Parses PHP-style size values: 8M, 512K, 1G. Returns bytes. */
export function iniParseBytes(value) {
  if (typeof value === 'number') return value;
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*([kmg])?\s*$/i.exec(String(value));
  if (!m) return 0;
  const n = parseFloat(m[1]);
  const unit = (m[2] || '').toLowerCase();
  const mult = unit === 'k' ? 1024 : unit === 'm' ? 1024 ** 2 : unit === 'g' ? 1024 ** 3 : 1;
  return Math.round(n * mult);
}

function parseValue(raw) {
  const v = raw.trim();
  if (
    (v.startsWith('"') && v.endsWith('"') && v.length >= 2) ||
    (v.startsWith("'") && v.endsWith("'") && v.length >= 2)
  ) {
    return v
      .slice(1, -1)
      .replace(/\\(.)/g, (_, c) => (c === 'n' ? '\n' : c === 't' ? '\t' : c));
  }
  // strip inline comments: `; comment` (PHP allows it outside quotes)
  return v.replace(/\s+;.*$/, '').trim();
}

/**
 * Parses an ini document into `{ entries: [{section, key, value}], sections: {...} }`.
 */
export function parseIni(text) {
  const entries = [];
  let section = 'jhp';
  const lines = String(text).split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;

    const sec = /^\[([^\]]+)\]$/.exec(line);
    if (sec) {
      section = sec[1].trim();
      continue;
    }

    const eq = line.indexOf('=');
    if (eq === -1) continue;

    const key = line.slice(0, eq).trim();
    const value = parseValue(line.slice(eq + 1));
    if (!key) continue;
    entries.push({ section, key, value });
  }

  const sections = {};
  for (const entry of entries) {
    (sections[entry.section] ||= []).push(entry);
  }
  return { entries, sections };
}

const isRelative = (p) => p && !path.isAbsolute(p);

export const DEFAULT_INI = {
  extension_dir: 'ext',
  extension: [],
  include_path: ['.'],
  doc_root: '',
  auto_prepend_file: '',
  auto_append_file: '',
  display_errors: 'On',
  display_startup_errors: 'On',
  error_reporting: 'E_ALL',
  log_errors: 'On',
  error_log: '',
  output_buffering: '4096',
  default_charset: 'UTF-8',
  'date.timezone': '',
  'session.name': 'JHPSESSID',
  'session.save_path': '',
  'session.gc_maxlifetime': '1440',
  'session.auto_start': 'Off',
  'session.cookie_httponly': 'On',
  'session.cookie_samesite': 'Lax',
  upload_tmp_dir: '',
  upload_max_filesize: '8M',
  post_max_size: '8M',
  max_execution_time: '30',
  max_input_vars: '1000',
  memory_limit: '128M',
  'opcache.enable': 'On',
  'opcache.validate_timestamps': 'On',
  'opcache.max_accelerated_files': '4096',
  expose_jhp: 'On',
  server_name: 'jhp',
  cgi_fix_pathinfo: 'On',
};

/** Resolves a config file path: explicit path > JHP_INI env > ./jhp.ini > next to the binary. */
export function findIniFile(explicit) {
  const candidates = [];
  if (explicit) candidates.push(explicit);
  if (process.env.JHP_INI) candidates.push(process.env.JHP_INI);
  candidates.push(path.resolve(process.cwd(), 'jhp.ini'));
  candidates.push(path.resolve(APP_ROOT, 'jhp.ini'));
  for (const candidate of candidates) {
    try {
      if (candidate && fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

export class Config {
  constructor(values = {}, { file = null, baseDir = process.cwd(), appRoot = APP_ROOT } = {}) {
    this.values = { ...DEFAULT_INI, ...values };
    this.file = file;
    this.baseDir = baseDir;
    this.appRoot = appRoot;
    this.extensions = this.#collectExtensions(values);
  }

  #collectExtensions(values) {
    const raw = values.extension;
    if (raw == null) return [];
    const list = Array.isArray(raw) ? raw : String(raw).split(',');
    return list.map((s) => String(s).trim()).filter(Boolean);
  }

  /**
   * Path of the extension directory (absolute).
   *
   * `extension_dir` is an *install* property, like PHP's: a relative value
   * (`./ext`, the default) is resolved against JHP's own root — the directory
   * owning the binary and `jhp-runtime.cjs` — never against the working
   * directory. Otherwise running `jhp.exe` from a source checkout or from a
   * site directory would pick up an unrelated `ext/` that has no binaries.
   */
  get extensionDir() {
    const raw = String(this.values.extension_dir || 'ext');
    if (path.isAbsolute(raw)) return path.normalize(raw);
    // A Windows-style path in a shared ini is absolute even when parsed on a
    // POSIX host, so keep it intact rather than joining it onto appRoot.
    if (path.win32.isAbsolute(raw)) return path.win32.normalize(raw);
    return path.resolve(this.appRoot, raw);
  }

  get docRoot() {
    const v = this.values.doc_root;
    return v ? path.resolve(this.baseDir, String(v)) : '';
  }

  get includePath() {
    const raw = this.values.include_path;
    const list = Array.isArray(raw) ? raw : String(raw || '').split(':');
    return list
      .map((p) => String(p).trim())
      .filter(Boolean)
      .map((p) => path.resolve(this.baseDir, p));
  }

  get(section, key) {
    if (key === undefined) return this.values[section];
    return this.values[`${section}.${key}`] ?? this.values[key];
  }

  set(name, value) {
    this.values[name] = value;
    if (name === 'extension') this.extensions = this.#collectExtensions({ extension: value });
  }

  bool(name) {
    return iniParseBool(this.values[name]);
  }

  int(name) {
    return parseInt(this.values[name], 10) || 0;
  }

  bytes(name) {
    return iniParseBytes(this.values[name]);
  }

  get charset() {
    return String(this.values.default_charset || 'UTF-8');
  }

  get timezone() {
    return String(this.values['date.timezone'] || process.env.TZ || '');
  }

  get sessionSavePath() {
    const configured = this.values['session.save_path'];
    if (configured) return path.resolve(this.baseDir, String(configured));
    return path.join(os.tmpdir(), 'jhp-session');
  }

  get uploadTmpDir() {
    const configured = this.values.upload_tmp_dir;
    if (configured) return path.resolve(this.baseDir, String(configured));
    return os.tmpdir();
  }

  toObject() {
    return { ...this.values };
  }

  static load(file, { baseDir, appRoot } = {}) {
    if (!file) return new Config({}, { baseDir: baseDir || process.cwd(), appRoot });
    const text = fs.readFileSync(file, 'utf8');
    const { entries } = parseIni(text);
    const values = {};
    for (const entry of entries) {
      // PHP treats ini sections as cosmetic; only the [jhp_fpm] block is namespaced.
      const key =
        entry.section.toLowerCase() === 'jhp_fpm' ? `jhp_fpm.${entry.key}` : entry.key;
      if (key === 'extension' || key === 'extension[]') {
        values.extension = [...(Array.isArray(values.extension) ? values.extension : []), entry.value];
      } else {
        values[key] = entry.value;
      }
    }
    return new Config(values, { file, baseDir: baseDir || path.dirname(file), appRoot });
  }

  /** Applies `-d key=value` overrides. */
  withOverrides(overrides = {}) {
    const clone = new Config({ ...this.values }, {
      file: this.file,
      baseDir: this.baseDir,
      appRoot: this.appRoot,
    });
    for (const [key, value] of Object.entries(overrides)) clone.set(key, value);
    return clone;
  }
}

/** Error reporting bitmask. */
export const E = {
  E_ERROR: 1,
  E_WARNING: 2,
  E_PARSE: 4,
  E_NOTICE: 8,
  E_CORE_ERROR: 16,
  E_CORE_WARNING: 32,
  E_COMPILE_ERROR: 64,
  E_COMPILE_WARNING: 128,
  E_USER_ERROR: 256,
  E_USER_WARNING: 512,
  E_USER_NOTICE: 1024,
  E_STRICT: 2048,
  E_RECOVERABLE_ERROR: 4096,
  E_DEPRECATED: 8192,
  E_USER_DEPRECATED: 16384,
  E_ALL: 32767,
};

export function parseErrorReporting(value) {
  if (typeof value === 'number') return value;
  const raw = String(value || 'E_ALL').trim();
  if (/^-?\d+$/.test(raw)) {
    const n = parseInt(raw, 10);
    return n === -1 ? E.E_ALL : n;
  }
  let mask = 0;
  for (const part of raw.split(/[|,+&]/)) {
    const token = part.trim();
    if (!token) continue;
    if (token.startsWith('~')) {
      const inner = parseErrorReporting(token.slice(1));
      mask = (mask || E.E_ALL) & ~inner;
      continue;
    }
    if (token in E) mask |= E[token];
  }
  return mask || E.E_ALL;
}
