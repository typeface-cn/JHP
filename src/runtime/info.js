/**
 * `phpinfo()` for JHP — the data behind `jhpinfo()` / `phpinfo()` and `jhp -i`.
 *
 * The information is collected once into plain rows so the two renderers (the
 * HTML table used by a web SAPI, the `Key => value` text used by the CLI) can
 * never drift apart.
 *
 * Sections can be selected with the same idea as PHP's `INFO_*` flags:
 *
 *     jhpinfo();                                  // everything
 *     jhpinfo(INFO_GENERAL | INFO_MODULES);       // two sections
 *     jhpinfo('modules');                          // by name
 */

import fs from 'node:fs';
import os from 'node:os';

import { parseIni } from '../config/ini.js';
import { JHP_VERSION, JHP_VERSION_ID } from '../version.js';

export const INFO_GENERAL = 1;
export const INFO_CONFIG = 2;
export const INFO_ENVIRONMENT = 4;
export const INFO_MODULES = 8;
export const INFO_LICENSE = 16;
export const INFO_ALL = INFO_GENERAL | INFO_CONFIG | INFO_ENVIRONMENT | INFO_MODULES | INFO_LICENSE;

/** Accepts numbers, section names or arrays of either; defaults to everything. */
export function normalizeMask(what) {
  if (what === undefined || what === null || what === '' || what === true) return INFO_ALL;
  const values = Array.isArray(what) ? what : [what];
  let mask = 0;
  for (const value of values) {
    if (typeof value === 'number') { mask |= value; continue; }
    const name = String(value).trim().toLowerCase();
    if (name === 'all' || name === '') { mask |= INFO_ALL; continue; }
    const hit = SECTIONS.find((section) => section.key === name || section.title.toLowerCase() === name);
    if (hit) mask |= hit.mask;
  }
  return mask || INFO_ALL;
}

const SECTIONS = [
  { key: 'general', mask: INFO_GENERAL, title: 'JHP Core' },
  { key: 'config', mask: INFO_CONFIG, title: 'Configuration' },
  { key: 'environment', mask: INFO_ENVIRONMENT, title: 'Environment' },
  { key: 'modules', mask: INFO_MODULES, title: 'Extensions' },
  { key: 'license', mask: INFO_LICENSE, title: 'License' },
];

/** Environment variables whose value is hidden: they are credentials, not data. */
const SECRET = /(KEY|TOKEN|SECRET|PASS|PWD|CREDENTIAL|AUTH)/i;

function yesNo(value) {
  return value ? 'On' : 'Off';
}

/**
 * Collects the report.
 *
 * @param {{config: import('../config/ini.js').Config, sapi?: string,
 *          loaded?: Iterable<string>, manifests?: Map<string, object>}} options
 * @returns {{key: string, title: string, rows: [string, string][]}[]}
 */
export function collectInfo({ config, sapi = 'cli', loaded = [], manifests = null, mask = INFO_ALL }) {
  const sections = [];

  if (mask & INFO_GENERAL) {
    sections.push({
      key: 'general',
      title: 'JHP Core',
      rows: [
        ['JHP Version', JHP_VERSION],
        ['JHP Version ID', String(JHP_VERSION_ID)],
        ['System', `${os.type()} ${os.release()} ${os.arch()}`],
        ['Server API (SAPI)', sapi],
        ['Node.js Version', process.version],
        ['V8 Version', process.versions.v8],
        ['Node-API Version', process.versions.napi || '(unknown)'],
        ['OpenSSL Version', process.versions.openssl || '(none)'],
        ['ICU Version', process.versions.icu || '(none)'],
        ['libuv Version', process.versions.uv || '(unknown)'],
        ['zlib Version', process.versions.zlib || '(unknown)'],
        ['Timezone', config.timezone || '(system)'],
        ['Memory Limit', String(config.get('memory_limit') ?? '')],
        ['Loaded Configuration File', config.file || '(none)'],
      ],
    });
  }

  if (mask & INFO_CONFIG) {
    // Which keys actually came from the ini file (as opposed to the defaults)?
    const fromFile = new Set();
    if (config.file) {
      try {
        const { entries } = parseIni(fs.readFileSync(config.file, 'utf8'));
        for (const entry of entries) fromFile.add(entry.key);
      } catch {
        /* unreadable ini: report everything as default */
      }
    }
    const rows = [['extension_dir (resolved)', config.extensionDir]];
    for (const [key, value] of Object.entries(config.toObject())) {
      const text = Array.isArray(value) ? value.join(',') : String(value ?? '');
      const shown = text === '' ? '(empty)' : text;
      rows.push([key, fromFile.has(key) ? shown : `${shown}   [default]`]);
    }
    sections.push({ key: 'config', title: 'Configuration', rows });
  }

  if (mask & INFO_ENVIRONMENT) {
    const loadedSet = new Set(Array.from(loaded, (name) => String(name).toLowerCase()));
    const rows = Object.keys(process.env)
      .sort()
      .map((name) => [name, SECRET.test(name) ? '[hidden]' : String(process.env[name])]);
    if (loadedSet.size) rows.unshift(['JHP loaded extensions', Array.from(loadedSet).join(', ')]);
    sections.push({ key: 'environment', title: 'Environment', rows });
  }

  if (mask & INFO_MODULES) {
    const loadedSet = new Set(Array.from(loaded, (name) => String(name).toLowerCase()));
    const rows = [['standard', 'built in (always loaded)']];
    const list = manifests instanceof Map ? manifests : new Map();
    for (const [name, manifest] of list) {
      const state = loadedSet.has(String(name).toLowerCase()) ? '' : '   [not loaded]';
      rows.push([name, `${manifest.version || '0.0.0'} (${manifest.type || 'js'}) ${manifest.description || ''}${state}`]);
    }
    if (!list.size) rows.push(['(no extensions found)', config.extensionDir]);
    sections.push({ key: 'modules', title: 'Extensions', rows });
  }

  if (mask & INFO_LICENSE) {
    sections.push({
      key: 'license',
      title: 'License',
      rows: [
        ['JHP License', 'MIT License'],
        ['Copyright', 'Copyright (c) 2026 JHP contributors'],
        ['Bundled runtime', `Node.js ${process.version} (MIT), V8 ${process.versions.v8}`],
        ['Thread safety', yesNo(true)],
      ],
    });
  }

  return sections;
}

/** `Key => value` text, the shape `jhp -i` has always printed. */
export function renderText(sections) {
  const lines = [];
  sections.forEach((section, index) => {
    if (index > 0 || section.key !== 'general') lines.push('', section.title, '');
    for (const [name, value] of section.rows) lines.push(`${name} => ${value}`);
  });
  return lines.join('\n') + '\n';
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** phpinfo-style tables; readable in a terminal's view-source too. */
export function renderHtml(sections) {
  const css = `
.jhpinfo{font-family:-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
 font-size:13px;color:#000;background:#fff;padding:0 0 8px}
.jhpinfo h1{font-size:22px;margin:0;padding:10px 12px;background:#5a7a9e;color:#fff}
.jhpinfo h1 small{font-weight:400;font-size:13px;opacity:.85;margin-left:8px}
.jhpinfo h2{font-size:15px;margin:18px 0 6px;padding:4px 12px;background:#dfe6ef;color:#234}
.jhpinfo table{border-collapse:collapse;width:100%;max-width:980px;margin:0 0 6px 12px}
.jhpinfo td{border:1px solid #d8dee6;padding:3px 8px;vertical-align:top;word-break:break-all}
.jhpinfo td:first-child{width:32%;background:#f2f5f9;font-weight:600;color:#234}
.jhpinfo .odd{background:#fbfcfe}`;
  const parts = [`<div class="jhpinfo"><style>${css}</style>`];
  parts.push(`<h1>JHP Version ${escapeHtml(JHP_VERSION)}<small>${escapeHtml(process.versions.v8)}</small></h1>`);
  for (const section of sections) {
    parts.push(`<h2>${escapeHtml(section.title)}</h2>`, '<table>');
    section.rows.forEach(([name, value], index) => {
      const cls = index % 2 ? ' class="odd"' : '';
      parts.push(`<tr${cls}><td>${escapeHtml(name)}</td><td>${escapeHtml(value)}</td></tr>`);
    });
    parts.push('</table>');
  }
  parts.push('</div>');
  return parts.join('\n') + '\n';
}

/** The one entry point both `jhpinfo()` and `jhp -i` go through. */
export function renderInfo(options) {
  const sections = collectInfo({ ...options, mask: normalizeMask(options.what) });
  return options.sapi === 'cli' ? renderText(sections) : renderHtml(sections);
}
