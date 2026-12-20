/**
 * `jhp-fpm` command line front-end (FastCGI process manager).
 *
 * Lives in its own module so the exact same code can be started three ways:
 *
 *   node bin/jhp-fpm …            (source checkout)
 *   jhp-fpm.exe …                 (Windows: thin exe → jhp8ts.dll)
 *   node jhp-runtime.cjs -l …     (JHP_SAPI=fpm)
 */

import fs from 'node:fs';
import cluster from 'node:cluster';
import path from 'node:path';

import { Config, findIniFile } from '../../config/ini.js';
import { startFpm } from './fpm.js';
import { JHP_VERSION } from '../../version.js';

export const FPM_USAGE = `JHP ${JHP_VERSION} (fpm)

Usage: jhp-fpm [options]

Options:
  -l, --listen <addr>   Listen address: 127.0.0.1:9000, unix:/run/jhp-fpm.sock
  -w, --workers <n>     Number of worker processes (default: 1)
  -c, --config <path>   Path to jhp.ini
  -d <key>[=<value>]    Define an ini entry
  -t, --docroot <dir>   Default document root
      --pid <file>      Write the master pid to <file>
  -q, --quiet           Do not log requests
  -v, --version         Show the JHP version
  -h, --help            Show this help
`;

export function parseFpmArguments(argv) {
  const options = {
    listen: null,
    workers: 1,
    iniPath: null,
    defines: {},
    docRoot: null,
    pidFile: null,
    quiet: false,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '-h':
      case '--help':
        options.help = true;
        break;
      case '-v':
      case '--version':
        options.version = true;
        break;
      case '-q':
      case '--quiet':
        options.quiet = true;
        break;
      case '-l':
      case '--listen':
        options.listen = argv[++i];
        break;
      case '-w':
      case '--workers':
        options.workers = Math.max(1, parseInt(argv[++i], 10) || 1);
        break;
      case '-c':
      case '--config':
        options.iniPath = argv[++i];
        break;
      case '-t':
      case '--docroot':
        options.docRoot = argv[++i];
        break;
      case '--pid':
        options.pidFile = argv[++i];
        break;
      case '-d': {
        const assignment = argv[++i] || '';
        const eq = assignment.indexOf('=');
        if (eq === -1) options.defines[assignment] = '1';
        else options.defines[assignment.slice(0, eq)] = assignment.slice(eq + 1);
        break;
      }
      default:
        break;
    }
  }

  return options;
}

function loadConfig(options) {
  const iniPath = findIniFile(options.iniPath);
  const config = iniPath
    ? Config.load(iniPath, { baseDir: path.dirname(iniPath) })
    : new Config({}, { baseDir: process.cwd() });
  const overrides = { ...options.defines };
  if (options.docRoot) overrides.doc_root = options.docRoot;
  if (options.listen) overrides['jhp_fpm.listen'] = options.listen;
  return config.withOverrides(overrides);
}

/**
 * Runs `jhp-fpm`.
 *
 * @param {string[]} argv command line arguments (without the program name)
 * @returns {number|Promise<never>} exit code, or a promise that never settles
 */
export function runFpmCli(argv = process.argv.slice(2)) {
  const options = parseFpmArguments(argv);

  if (options.help) {
    process.stdout.write(FPM_USAGE);
    return 0;
  }
  if (options.version) {
    process.stdout.write(`JHP ${JHP_VERSION} (fpm) (node ${process.version})\n`);
    return 0;
  }

  const config = loadConfig(options);
  // Cluster workers do not inherit the command line, so the listen address
  // travels through the environment as well.
  const listen = process.env.JHP_FPM_LISTEN || options.listen || config.get('jhp_fpm.listen') || '127.0.0.1:9000';

  if (options.workers > 1 && !process.env.JHP_FPM_LISTEN) {
    if (cluster.isPrimary) {
      if (options.pidFile) fs.writeFileSync(options.pidFile, String(process.pid));
      process.stdout.write(`[jhp-fpm] master ${process.pid} starting ${options.workers} workers on ${listen}\n`);
      process.env.JHP_FPM_LISTEN = String(listen);

      for (let i = 0; i < options.workers; i++) cluster.fork();

      cluster.on('exit', (worker, code, signal) => {
        process.stdout.write(`[jhp-fpm] worker ${worker.process.pid} exited (${signal || code}), respawning\n`);
        setTimeout(() => cluster.fork(), 500);
      });

      const stop = (signal) => {
        process.stdout.write(`[jhp-fpm] master received ${signal}, stopping workers\n`);
        for (const worker of Object.values(cluster.workers || {})) worker?.kill('SIGTERM');
        setTimeout(() => process.exit(0), 500);
      };
      process.on('SIGTERM', () => stop('SIGTERM'));
      process.on('SIGINT', () => stop('SIGINT'));
      return new Promise(() => {});
    }
  }

  if (options.pidFile && !process.env.JHP_FPM_LISTEN) fs.writeFileSync(options.pidFile, String(process.pid));
  startFpm(config, { listen, quiet: options.quiet });
  return new Promise(() => {});
}
