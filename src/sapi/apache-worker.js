/**
 * The FastCGI worker that `jhp8apache2_4.dll` starts **inside httpd**.
 *
 * Apache is multi-threaded on Windows, and a single V8 isolate is not. So the
 * module keeps one engine thread per httpd process: that thread runs this
 * worker (a normal FastCGI listener bound to 127.0.0.1:<port>), and every
 * Apache worker thread talks to it over loopback. The template therefore runs
 * in the httpd process — `mod_php`-style, no separate `jhp-fpm.exe` daemon —
 * without ever sharing V8 between threads.
 */

import path from 'node:path';

import { Config, findIniFile } from '../config/ini.js';
import { startFpm } from './fastcgi/fpm.js';
import { JHP_VERSION } from '../version.js';

/**
 * @param {string[]} argv `[port]` — the port chosen by the Apache module
 * @returns {Promise<never>}
 */
export function runApacheWorker(argv = []) {
  const port = Number(argv[0] || process.env.JHP_APACHE_PORT || 0);
  if (!port) {
    process.stderr.write('[jhp-apache] missing port\n');
    process.exit(2);
  }

  const iniPath = findIniFile(process.env.JHP_APACHE_INI || null);
  const config = iniPath
    ? Config.load(iniPath, { baseDir: path.dirname(iniPath) })
    : new Config({}, { baseDir: process.cwd() });

  process.stdout.write(`[jhp-apache] engine thread ready on 127.0.0.1:${port} (JHP ${JHP_VERSION}, pid ${process.pid})\n`);

  startFpm(config, {
    listen: `127.0.0.1:${port}`,
    sapi: 'apache',
    quiet: true,
    log: (line) => process.stdout.write(line + '\n'),
  });

  // Keep the event loop alive and log unexpected exits from the socket server.
  process.on('uncaughtException', (error) => {
    process.stdout.write(`[jhp-apache] ${error?.message || error}\n`);
  });
  return new Promise(() => {});
}
