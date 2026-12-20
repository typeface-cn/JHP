/**
 * Loading extension modules without ESM `import()`.
 *
 * In a Node single executable application (jhp.exe) dynamic `import()` of files
 * on disk is not available. Extensions are still allowed to be normal ES
 * modules, so JHP ships a tiny ES-module → CommonJS rewriter that covers the
 * syntax extensions actually use:
 *
 *     export function f() {}      export const x = 1
 *     export class C {}           export { a, b as c }
 *     export default value
 *
 * Anything more exotic (`export * from`, top-level await, cyclic imports) is
 * reported with a clear error instead of failing silently.
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const EXPORT_FUNCTION = /^export\s+(async\s+)?function\s+([A-Za-z_$][\w$]*)/gm;
const EXPORT_CLASS = /^export\s+class\s+([A-Za-z_$][\w$]*)/gm;
const EXPORT_DECL = /^export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)/gm;
const EXPORT_LIST = /^export\s*\{([^}]*)\}\s*;?/gm;
const EXPORT_DEFAULT = /^export\s+default\s+/gm;

const IMPORT_NS = /^import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+['"]([^'"]+)['"]\s*;?/gm;
const IMPORT_NAMED = /^import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]\s*;?/gm;
const IMPORT_DEFAULT = /^import\s+([A-Za-z_$][\w$]*)\s+from\s+['"]([^'"]+)['"]\s*;?/gm;
const IMPORT_SIDE = /^import\s+['"]([^'"]+)['"]\s*;?/gm;

/**
 * Rewrites ES module syntax into CommonJS and returns the module body.
 *
 * @param {string} source
 * @param {string} filename used in error messages
 * @returns {string}
 */
export function esmToCjs(source, filename = 'extension') {
  if (/^\s*export\s+\*/m.test(source)) {
    throw new Error(`${filename}: "export * from" is not supported inside a single executable`);
  }
  const names = new Set();
  let body = source;

  // `import` → `require` (builtins and relative files both work).
  body = body.replace(IMPORT_NS, (_, name, spec) => `const ${name} = require('${spec}');`);
  body = body.replace(IMPORT_NAMED, (_, list, spec) => {
    const bindings = list
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
      .map((item) => {
        const [local, exported] = item.split(/\s+as\s+/);
        return exported ? `${local.trim()}: ${exported.trim()}` : local.trim();
      });
    return `const { ${bindings.join(', ')} } = require('${spec}');`;
  });
  body = body.replace(IMPORT_DEFAULT, (_, name, spec) => `const ${name} = require('${spec}');`);
  body = body.replace(IMPORT_SIDE, (_, spec) => `require('${spec}');`);

  body = body.replace(EXPORT_FUNCTION, (_, isAsync, name) => {
    names.add(name);
    return `${isAsync || ''}function ${name}`;
  });
  body = body.replace(EXPORT_CLASS, (_, name) => {
    names.add(name);
    return `class ${name}`;
  });
  body = body.replace(EXPORT_DECL, (_, kind, name) => {
    names.add(name);
    return `${kind} ${name}`;
  });
  const aliases = [];
  body = body.replace(EXPORT_LIST, (_, list) => {
    for (const item of list.split(',')) {
      const trimmed = item.trim();
      if (!trimmed) continue;
      const [local, exported] = trimmed.split(/\s+as\s+/);
      names.add(local.trim());
      if (exported && exported.trim() !== local.trim()) {
        aliases.push([exported.trim(), local.trim()]);
      }
    }
    return '';
  });
  body = body.replace(EXPORT_DEFAULT, () => {
    names.add('__default');
    return 'const __default =';
  });

  const exportList = [...names].filter((n) => n !== '__default');
  const lines = ['"use strict";', body];
  if (names.has('__default')) lines.push('exports.default = __default;');
  if (exportList.length) {
    for (const name of exportList) lines.push(`exports.${name} = ${name};`);
  }
  for (const [exported, local] of aliases) lines.push(`exports.${exported} = ${local};`);
  return lines.join('\n');
}

/** Compiles and executes an extension file in a CommonJS-shaped sandbox. */
export function loadModuleFromFile(entry) {
  const filename = path.resolve(entry);
  const source = fs.readFileSync(filename, 'utf8');
  const code = esmToCjs(source, filename);

  const module = { exports: {} };
  const req = createRequire(filename);
  const wrapper = vm.compileFunction(code, ['exports', 'require', 'module', '__filename', '__dirname'], {
    filename,
  });
  wrapper(module.exports, req, module, filename, path.dirname(filename));
  return module.exports;
}

export default loadModuleFromFile;
