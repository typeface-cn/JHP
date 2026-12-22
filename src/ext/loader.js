/**
 * Extension loader (the JHP equivalent of PHP's `ext/` shared modules).
 *
 * An extension is a directory under `extension_dir` containing `jhp.json` plus
 * either a JavaScript module exporting `register(runtime)` or a native N-API
 * `.node` binary.
 *
 *   {
 *     "name": "curl",
 *     "version": "0.1.0",
 *     "type": "js",            // "js" | "native"
 *     "entry": "index.js",     // js: module path, native: "build/foo.node"
 *     "auto": true             // load without an `extension=` ini line
 *   }
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { isSea } from '../app-paths.js';
import { loadModuleFromFile } from './esm.js';

export class ExtensionManager {
  constructor(config) {
    this.config = config;
    this.dir = config.extensionDir;
    this.manifests = new Map();
    this.loaded = [];
  }

  /** Reads every `jhp.json` manifest under the extension directory. */
  discover() {
    const found = new Map();
    let entries = [];
    try {
      entries = fs.readdirSync(this.dir, { withFileTypes: true });
    } catch {
      return found;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const manifestPath = path.join(this.dir, entry.name, 'jhp.json');
      if (!fs.existsSync(manifestPath)) continue;
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        const name = manifest.name || entry.name;
        found.set(name, {
          name,
          version: manifest.version || '0.0.0',
          type: manifest.type || 'js',
          entry: manifest.entry || manifest.binary || (manifest.type === 'native' ? 'build/module.node' : 'index.js'),
          description: manifest.description || '',
          auto: manifest.auto !== false,
          dir: path.join(this.dir, entry.name),
          manifestPath,
          requires: manifest.requires || [],
        });
      } catch (error) {
        // A malformed manifest is a startup-level problem, exactly like PHP's
        // "Unable to load dynamic library": report it once and keep serving,
        // never throw per request (that would turn every page into a 500).
        reportExtensionProblem(`Extension manifest ${manifestPath}: ${error.message}`);
      }
    }

    this.manifests = found;
    return found;
  }

  /**
   * Loads the requested extensions into `runtime`.
   * @param {import('../runtime/runtime.js').Runtime} runtime
   * @param {{requested?: string[]}} options
   */
  async loadInto(runtime, { requested = [] } = {}) {
    this.discover();

    const wanted = [];
    for (const [name, manifest] of this.manifests) {
      if (manifest.auto) wanted.push(name);
    }
    for (const name of requested) {
      const clean = String(name).trim().replace(/\.(node|js)$/, '');
      if (clean && !wanted.includes(clean)) wanted.push(clean);
    }

    for (const name of wanted) {
      const manifest = this.manifests.get(name);
      if (!manifest) {
        reportExtensionProblem(`Unable to load extension "${name}" - extension not found`);
        continue;
      }
      try {
        await this.loadOne(runtime, manifest);
        runtime.extensions.add(manifest.name);
        this.loaded.push(manifest.name);
      } catch (error) {
        reportExtensionProblem(`Unable to load extension "${manifest.name}": ${error.message}`);
      }
    }

    return this.loaded;
  }

  async loadOne(runtime, manifest) {
    const entry = path.resolve(manifest.dir, manifest.entry);

    // Native manifests keep the portable `.node` spelling; on Windows the file
    // is `jhp_foo.dll`, so the extension resolves before it must exist.
    if (manifest.type === 'native') {
      const exportsObject = loadNativeModule(entry);
      this.#registerExports(runtime, exportsObject, manifest);
      return;
    }

    if (!fs.existsSync(entry)) {
      throw new Error(`entry not found: ${entry}`);
    }

    const module = await importExtension(entry);
    const target = module.default && typeof module.default.register === 'function' ? module.default : module;
    if (typeof target.register === 'function') {
      await target.register(runtime, { manifest, name: manifest.name });
    } else {
      throw new Error('module does not export register()');
    }
  }

  #registerExports(runtime, exportsObject, manifest) {
    if (!exportsObject || typeof exportsObject !== 'object') {
      throw new Error('native module did not export an object');
    }
    if (typeof exportsObject.register === 'function') {
      exportsObject.register(runtime, { manifest });
      return;
    }
    for (const [name, value] of Object.entries(exportsObject)) {
      if (typeof value === 'function') runtime.define(name, value);
    }
  }
}

// ES modules are cached by the loader for the lifetime of the process, which is
// exactly the "compile once, serve many requests" behaviour JHP wants.
const moduleCache = new Map();
// One addon instance per process, like PHP's shared extensions: the extension's
// own state (apcu's cache, a connection pool, …) must survive between requests.
const nativeCache = new Map();

/* A broken or missing extension is a startup problem: PHP reports it on stderr
 * ("PHP Warning: Unable to load dynamic library ..."), never inside the
 * response body, so do the same and only once per process. */
const reportedProblems = new Set();

function reportExtensionProblem(message) {
  if (reportedProblems.has(message)) return;
  reportedProblems.add(message);
  try {
    process.stderr.write(`JHP Warning:  ${message}\n`);
  } catch {
    /* stderr may be closed */
  }
}

/**
 * Loads a native `.node` addon.
 *
 * `process.dlopen()` is used directly instead of `require()` so the same code
 * path works inside a single executable, where `require()` of files on disk is
 * unavailable.
 */
function loadNativeModule(file) {
  const module = { exports: {} };
  let resolved = path.resolve(file);

  // Windows builds name native extensions `jhp_foo.dll` (PHP style) while the
  // manifests keep the portable `jhp_foo.node` spelling.
  if (!fs.existsSync(resolved) && resolved.endsWith('.node')) {
    const candidate = resolved.replace(/\.node$/, '.dll');
    if (fs.existsSync(candidate)) resolved = candidate;
  }

  if (!fs.existsSync(resolved)) {
    throw new Error(`native module not found: ${resolved}`);
  }

  if (nativeCache.has(resolved)) return nativeCache.get(resolved);

  process.dlopen(module, resolved);
  nativeCache.set(resolved, module.exports);
  return module.exports;
}

async function importExtension(entry) {
  if (moduleCache.has(entry)) return moduleCache.get(entry);

  let module;
  if (isSea) {
    // Inside jhp.exe dynamic import() of external files is not available.
    module = loadModuleFromFile(entry);
  } else {
    try {
      module = await import(pathToFileURL(entry).href);
    } catch (error) {
      const code = String((error && (error.code || error.message)) || '');
      if (!/ERR_VM_DYNAMIC_IMPORT|import\(\)|not supported in single executable/i.test(code)) throw error;
      module = loadModuleFromFile(entry);
    }
  }

  moduleCache.set(entry, module);
  return module;
}

/** Convenience: load extensions for a runtime. */
export async function loadExtensions(runtime, config, requested = []) {
  const manager = new ExtensionManager(config);
  await manager.loadInto(runtime, { requested });
  return manager;
}
