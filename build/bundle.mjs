/**
 * Bundles the whole engine into one CommonJS file:
 *
 *     dist/jhp-runtime.cjs   ← build/entries/host.mjs
 *
 *   node build/bundle.mjs
 *
 * This single file is the whole engine. On Windows `jhp8ts.dll` (libnode)
 * loads it for `jhp.exe`, `jhp-cgi.exe`, `jhpdbg.exe`, `jhp-win.exe` and
 * `jhp-fpm.exe`; on Linux/macOS `node bin/jhp` runs the sources directly.
 */

import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'dist');

fs.mkdirSync(OUT, { recursive: true });
// Node 22 SEA needs one script per executable; everything is inlined here.
const result = await esbuild.build({
  absWorkingDir: ROOT,
  entryPoints: {
    'jhp-runtime': 'build/entries/host.mjs',
    // Loaded by a host through libnode (FrankenJHP): init() + handle().
    'jhp-embed': 'build/entries/embed.mjs',
  },
  outdir: OUT,
  outExtension: { '.js': '.cjs' },
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  sourcemap: false,
  minify: false,
  legalComments: 'none',
  logLevel: 'info',
  banner: {
    js: [
      '/* JHP — PHP-style templates for JavaScript.',
      ' * Bundled build: do not edit, regenerate with `node build/bundle.mjs`.',
      ' */',
    ].join('\n'),
  },
  define: {
    // `import.meta` is not available in CJS; the code guards against it.
    'import.meta.url': 'undefined',
  },
  metafile: true,
});

for (const file of Object.keys(result.metafile.outputs)) {
  const size = fs.statSync(path.join(ROOT, file)).size;
  console.log(`bundle: ${file} (${(size / 1024).toFixed(0)} KiB)`);
}
