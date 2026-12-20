/**
 * Where is JHP running from?
 *
 * The same code has to work in three very different shapes:
 *
 *   1. plain source      `node bin/jhp …`           → project root holds jhp.ini and ext/
 *   2. installed bundle  `jhp.exe …` (Windows)      → JHP_ROOT, else next to jhp-runtime.cjs
 *   3. bundled CommonJS  `node dist/jhp-runtime.cjs` → walk up to the package root
 *
 * `APP_ROOT` is the directory that owns `jhp.ini` and `ext/`, and `isSea` tells
 * the rest of the code whether dynamic `import()` is available.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/** Resolves the directory of the current module in both ESM and CJS builds. */
function moduleDir() {
  if (typeof __dirname === 'string') return __dirname; // esbuild CJS bundle
  return path.dirname(fileURLToPath(import.meta.url));
}

function detectSea() {
  try {
    const sea = createRequire(path.join(process.cwd(), 'noop.js'))('node:sea');
    return Boolean(sea && typeof sea.isSea === 'function' && sea.isSea());
  } catch {
    return false;
  }
}

/** True when running as a Node single executable application (jhp.exe). */
export const isSea = detectSea();

/** Walks up from `start` until it finds JHP's package.json. */
function findPackageRoot(start) {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    const pkg = path.join(dir, 'package.json');
    try {
      const parsed = JSON.parse(fs.readFileSync(pkg, 'utf8'));
      if (parsed.name === 'jhp') return dir;
    } catch {
      /* keep walking */
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function resolveAppRoot() {
  if (process.env.JHP_ROOT) return path.resolve(process.env.JHP_ROOT);
  if (isSea) return path.dirname(process.execPath);

  // Source checkout or dist/: the package.json above the module marks the root.
  const fromModule = findPackageRoot(moduleDir());
  if (fromModule) return fromModule;

  // Installed layout (jhp8ts.dll + jhp-runtime.cjs + jhp.ini in one folder):
  // the directory of the running script is the application root.
  const script = process.argv[1];
  if (script) {
    const scriptDir = path.dirname(path.resolve(script));
    const fromScript = findPackageRoot(scriptDir);
    if (fromScript) return fromScript;
    if (!isSea && script.endsWith('.cjs')) return scriptDir;
  }

  const fromCwd = findPackageRoot(process.cwd());
  if (fromCwd) return fromCwd;
  return process.cwd();
}

/** Directory owning `jhp.ini` and `ext/`. */
export const APP_ROOT = resolveAppRoot();

/** Directory of this module (`src/` in source, `dist/` in a bundle). */
export const MODULE_DIR = moduleDir();
