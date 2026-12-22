/**
 * Entry point of the bundled engine (`jhp-runtime.cjs`).
 *
 * Every Windows front-end (`jhp.exe`, `jhp-cgi.exe`, `jhpdbg.exe`,
 * `jhp-win.exe`, `jhp-fpm.exe`) is a thin executable that links `jhp8ts.dll`
 * and starts this same bundle with a different `JHP_SAPI` value — the JHP
 * version of `php.exe` + `php7.dll`.
 */

import { runCli } from '../../src/sapi/cli.js';
import { runCgiCli } from '../../src/sapi/cgi.js';
import { runDbg } from '../../src/sapi/dbg.js';
import { runFpmCli } from '../../src/sapi/fastcgi/main.js';
import { runApacheWorker } from '../../src/sapi/apache-worker.js';

const argv = process.argv.slice(2);
const sapi = String(process.env.JHP_SAPI || 'cli').toLowerCase();

const handlers = {
  cli: () => runCli(argv),
  win: () => runCli(argv),
  // CGI reads everything from the environment, like php-cgi.
  cgi: () => runCgiCli(argv),
  dbg: () => runDbg(argv),
  fpm: () => runFpmCli(argv),
  // Started on its own thread inside httpd by jhp8apache2_4.dll.
  apache: () => runApacheWorker(argv),
};

const handler = handlers[sapi] || handlers.cli;

Promise.resolve(handler()).then(
  (code) => {
    if (Number.isInteger(code) && code !== 0) process.exitCode = code;
  },
  (error) => {
    process.stderr.write(`${error && error.stack ? error.stack : error}\n`);
    process.exitCode = 255;
  },
);
