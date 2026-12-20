/**
 * Debug SAPI (`jhpdbg.exe`), the loose analogue of PHP's `phpdbg`.
 *
 * Instead of a bespoke bytecode debugger (JHP has none — the engine compiles to
 * V8 functions), this SAPI opens Node's inspector protocol before the template
 * runs. Attach Chrome DevTools (or any CDP client) to set breakpoints, step
 * through `debugger;` statements, inspect the request scope and evaluate
 * expressions with `$` variables visible.
 */

import inspector from 'node:inspector';

import { runCli } from './cli.js';
import { JHP_VERSION } from '../version.js';

const USAGE = `JHP ${JHP_VERSION} (dbg)

Usage: jhpdbg [options] <file.jhp> [--] [args...]
       jhpdbg -r <code>
       jhpdbg --serve [--port 9229]

Options:
      --port <n>   Inspector port (default 9229, 0 = pick a free port)
      --no-wait    Start the script without waiting for a debugger
  -r <code>        Debug a code snippet instead of a file
  -h, --help       Show this help
`;

function parse(argv) {
  const rest = [];
  const options = { port: 9229, wait: true, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') options.help = true;
    else if (arg === '--port') options.port = Number(argv[++i] || 9229);
    else if (arg === '--no-wait') options.wait = false;
    else rest.push(arg);
  }
  return { options, rest };
}

/**
 * Opens the inspector and optionally blocks until a client attaches.
 *
 * @returns {string} the websocket URL a debugger should connect to
 */
export function openInspector({ port = 9229, host = '127.0.0.1' } = {}) {
  inspector.open(port, host, false);
  return inspector.url() || '';
}

/**
 * Runs a template under the inspector.
 *
 * @param {string[]} argv
 * @returns {Promise<number>} exit code
 */
export async function runDbg(argv = process.argv.slice(2)) {
  const { options, rest } = parse(argv);

  if (options.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const url = openInspector({ port: options.port });
  process.stderr.write(`[jhpdbg] inspector listening on ${url}\n`);
  process.stderr.write('[jhpdbg] attach Chrome DevTools (chrome://inspect) or any CDP client; `debugger;` in a template stops there\n');

  if (options.wait) {
    process.stderr.write('[jhpdbg] waiting for a debugger to attach…\n');
    inspector.waitForDebugger();
    process.stderr.write('[jhpdbg] debugger attached, running\n');
  }

  return runCli(rest);
}
