/**
 * The `jhp` command line interface (CLI SAPI + built-in web server).
 */

import fs from 'node:fs';
import path from 'node:path';

import { Config, findIniFile } from '../config/ini.js';
import { compileSource } from '../compiler/compiler.js';
import { JhpError, JhpParseError, formatErrorText } from '../errors.js';
import { ExtensionManager, loadExtensions } from '../ext/loader.js';
import { Runtime } from '../runtime/runtime.js';
import { installStandardLibrary } from '../runtime/functions/index.js';
import { runRequest } from './engine.js';
import { startServer } from './server.js';
import { JHP_VERSION } from '../version.js';

const USAGE = `JHP ${JHP_VERSION} (cli)

Usage: jhp [options] [-f] <file> [--] [args...]
       jhp [options] -r <code> [--] [args...]
       jhp [options] -S <addr>:<port> [-t docroot]

Options:
  -r <code>            Run JavaScript template code without a file
  -f <file>            Parse and execute <file>
  -l, --lint           Syntax check only
  -i, --info           Show runtime configuration and extensions
  -m, --modules        Show loaded extensions
  -v, --version        Show the JHP version
  -S <addr>:<port>     Run with the built-in web server
  -t <docroot>         Document root for -S (default: current directory)
  -c <path>            Look for jhp.ini in <path>
  -n                   Ignore jhp.ini
  -d <key>[=<value>]   Define an ini entry (repeatable)
  -h, --help           Show this help

Examples:
  jhp hello.jhp
  jhp -r '<?js= "Hello " . "JHP"?>'
  jhp -l app/index.jhp
  jhp -S 127.0.0.1:8000 -t examples/www
`;

export function parseArguments(argv) {
  const options = {
    mode: 'run',
    file: null,
    code: null,
    lint: false,
    docRoot: null,
    address: null,
    iniPath: null,
    noIni: false,
    defines: {},
    scriptArgs: [],
  };

  const positional = [];
  let i = 0;

  while (i < argv.length) {
    const arg = argv[i];

    if (arg === '--') {
      options.scriptArgs = argv.slice(i + 1);
      break;
    }

    switch (arg) {
      case '-h':
      case '--help':
        options.mode = 'help';
        i++;
        continue;
      case '-v':
      case '--version':
        options.mode = 'version';
        i++;
        continue;
      case '-i':
      case '--info':
        options.mode = 'info';
        i++;
        continue;
      case '-m':
      case '--modules':
        options.mode = 'modules';
        i++;
        continue;
      case '-l':
      case '--lint':
        options.lint = true;
        i++;
        continue;
      case '-n':
        options.noIni = true;
        i++;
        continue;
      case '-r':
        options.code = argv[++i] ?? '';
        i++;
        continue;
      case '-f':
        options.file = argv[++i] ?? null;
        i++;
        continue;
      case '-S':
        options.mode = 'server';
        options.address = argv[++i] ?? null;
        i++;
        continue;
      case '-t':
        options.docRoot = argv[++i] ?? null;
        i++;
        continue;
      case '-c':
        options.iniPath = argv[++i] ?? null;
        i++;
        continue;
      case '-d': {
        const assignment = argv[++i] ?? '';
        const eq = assignment.indexOf('=');
        if (eq === -1) options.defines[assignment] = '1';
        else options.defines[assignment.slice(0, eq)] = assignment.slice(eq + 1);
        i++;
        continue;
      }
      default:
        if (arg.startsWith('-d') && arg.length > 2) {
          const assignment = arg.slice(2);
          const eq = assignment.indexOf('=');
          if (eq === -1) options.defines[assignment] = '1';
          else options.defines[assignment.slice(0, eq)] = assignment.slice(eq + 1);
          i++;
          continue;
        }
        positional.push(arg);
        i++;
    }
  }

  if (!options.file && positional.length) {
    options.file = positional.shift();
    if (!options.scriptArgs.length) options.scriptArgs = positional;
  }

  return options;
}

function loadConfig(options) {
  const explicit = options.iniPath || null;
  if (options.noIni) {
    return new Config({}, { baseDir: process.cwd() }).withOverrides(options.defines);
  }
  const iniPath = findIniFile(explicit);
  const config = iniPath
    ? Config.load(iniPath, { baseDir: path.dirname(iniPath) })
    : new Config({}, { baseDir: process.cwd() });
  return config.withOverrides(options.defines);
}

function lintFile(file) {
  const absolute = path.resolve(file);
  if (!fs.existsSync(absolute)) {
    process.stderr.write(`Could not open input file: ${file}\n`);
    return 2;
  }
  const source = fs.readFileSync(absolute, 'utf8');
  try {
    compileSource(source, { filename: absolute });
    process.stdout.write(`No syntax errors detected in ${absolute}\n`);
    return 0;
  } catch (error) {
    if (error instanceof JhpParseError) {
      process.stderr.write(
        `Parse error: ${error.message} in ${absolute} on line ${error.line}\n${error.snippet || ''}\n`,
      );
      process.stderr.write('Errors parsing ' + absolute + '\n');
      return 255;
    }
    throw error;
  }
}

function printModules(config, runtimeExtensions = null) {
  const manager = new ExtensionManager(config);
  const manifests = manager.discover();
  const lines = [`[JHP Modules] ${JHP_VERSION}`, '', 'Built-in modules (always loaded):', '  standard'];
  const shared = [];
  for (const [name, manifest] of manifests) {
    if (!manifest.auto) continue;
    shared.push(`  ${name}${manifest.type === 'native' ? ' (native)' : ''}  ${manifest.version}  ${manifest.description}`);
  }
  lines.push('', 'Shared extensions:');
  lines.push(...(shared.length ? shared : ['  (none)']));
  process.stdout.write(lines.join('\n') + '\n');
  void runtimeExtensions;
}

async function printInfo(config) {
  const manager = new ExtensionManager(config);
  const manifests = manager.discover();
  const lines = [
    `JHP Version => ${JHP_VERSION}`,
    `Node.js Version => ${process.version}`,
    `V8 Version => ${process.versions.v8}`,
    `SAPI => cli`,
    `Platform => ${process.platform} ${process.arch}`,
    `Configuration File (jhp.ini) Path => ${config.file || '(none)'}`,
    '',
    'Configuration',
    '',
  ];
  for (const [key, value] of Object.entries(config.toObject())) {
    lines.push(`${key} => ${Array.isArray(value) ? value.join(',') : value}`);
  }
  lines.push('', 'Extensions', '');
  for (const [name, manifest] of manifests) {
    lines.push(`${name} => ${manifest.version} (${manifest.type}) ${manifest.description}`);
  }
  process.stdout.write(lines.join('\n') + '\n');
}

/**
 * CLI entry point.
 * @returns {Promise<number>} exit code
 */
export async function runCli(argv) {
  const options = parseArguments(argv);
  const config = loadConfig(options);

  if (options.mode === 'help') {
    process.stdout.write(USAGE);
    return 0;
  }
  if (options.mode === 'version') {
    process.stdout.write(`JHP ${JHP_VERSION} (cli) (node ${process.version})\n`);
    return 0;
  }
  if (options.mode === 'info') {
    await printInfo(config);
    return 0;
  }
  if (options.mode === 'modules') {
    printModules(config);
    return 0;
  }
  if (options.mode === 'server') {
    startServer(config, {
      address: options.address || '127.0.0.1:8000',
      docRoot: options.docRoot || config.docRoot || process.cwd(),
      quiet: false,
    });
    return new Promise(() => {}); // run until interrupted
  }

  if (options.lint) {
    if (!options.file) {
      process.stderr.write('jhp: no input file for --lint\n');
      return 2;
    }
    return lintFile(options.file);
  }

  let env;
  if (options.code !== null) {
    env = {
      sapi: 'cli',
      method: 'GET',
      uri: '/',
      scriptFilename: null,
      sourceCode: options.code,
      argv: ['Command line code', ...options.scriptArgs],
      documentRoot: config.docRoot || process.cwd(),
      log: (line) => process.stderr.write(line + '\n'),
    };
  } else if (options.file) {
    const absolute = path.resolve(options.file);
    if (!fs.existsSync(absolute)) {
      process.stderr.write(`Could not open input file: ${options.file}\n`);
      return 2;
    }
    env = {
      sapi: 'cli',
      method: 'GET',
      uri: '/',
      scriptFilename: absolute,
      argv: [absolute, ...options.scriptArgs],
      documentRoot: config.docRoot || path.dirname(absolute),
      log: (line) => process.stderr.write(line + '\n'),
    };
  } else {
    process.stdout.write(USAGE);
    return 0;
  }

  if (options.code !== null) {
    // `-r` executes a string as a template.
    const runtime = new Runtime(config, env);
    installStandardLibrary(runtime);
    await loadExtensions(runtime, config, config.extensions);
    if (config.bool('session.auto_start')) runtime.session_start();

    try {
      // `-r` code is a template body; wrapping it in tags lets the compiler
      // apply the same rewriting (`echo …;`) as inside a real file.
      await runtime.executeSource(
        `<?js\n${options.code}\njs?>`,
        'Command line code',
      );
    } catch (error) {
      if (error.name === 'JhpExit') {
        runtime.exitCode = error.status || 0;
      } else {
        const message = error instanceof JhpError ? formatErrorText(error, { color: process.stderr.isTTY }) : error.stack;
        process.stderr.write(message + '\n');
        runtime.shutdown();
        return 255;
      }
    }
    const response = runtime.shutdown();
    process.stdout.write(response.body);
    return runtime.exitCode || 0;
  }

  const { runtime, error, response } = await runRequest(config, env);
  if (error) {
    process.stderr.write(formatErrorText(error, { color: process.stderr.isTTY }) + '\n');
    return 255;
  }
  process.stdout.write(response.body);
  return runtime.exitCode || 0;
}
