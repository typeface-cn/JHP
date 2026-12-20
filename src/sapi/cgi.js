/**
 * CGI SAPI (`jhp-cgi.exe`), the JHP equivalent of `php-cgi`.
 *
 * Reads the request from the environment plus stdin and writes a CGI response
 * (headers, blank line, body) to stdout, exactly like PHP's CGI binary. Works
 * with Apache's `mod_cgi`/`mod_cgid`, IIS via FastCGI-to-CGI shims, and any
 * server that can execute a CGI program.
 */

import path from 'node:path';

import { Config, findIniFile } from '../config/ini.js';
import { runRequest } from './engine.js';
import { buildCgiResponse } from './fastcgi/fpm.js';
import { JHP_VERSION } from '../version.js';

const DEFAULT_MAX_BODY = 8 * 1024 * 1024;

/** Collects stdin, honouring CONTENT_LENGTH and a hard cap. */
async function readStdin(limit) {
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > limit) {
      const error = new Error('Request body exceeds post_max_size');
      error.code = 'E_BODY_TOO_LARGE';
      throw error;
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function cookieMap(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    try {
      out[name] = decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      out[name] = part.slice(eq + 1).trim();
    }
  }
  return out;
}

function headerMap(env) {
  const headers = Object.create(null);
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith('HTTP_')) continue;
    headers[key.slice(5).toLowerCase().replace(/_/g, '-')] = value;
  }
  if (env.CONTENT_TYPE) headers['content-type'] = env.CONTENT_TYPE;
  if (env.CONTENT_LENGTH) headers['content-length'] = env.CONTENT_LENGTH;
  return headers;
}

function resolveScriptFilename(env) {
  const direct = env.SCRIPT_FILENAME || env.PATH_TRANSLATED;
  if (direct) return path.resolve(direct);

  const docRoot = env.DOCUMENT_ROOT ? path.resolve(env.DOCUMENT_ROOT) : '';
  const scriptName = env.SCRIPT_NAME || '';
  if (docRoot && scriptName) return path.join(docRoot, scriptName.replace(/^\/+/, ''));
  return '';
}

/** Message printed by PHP when it cannot work out which script to run. */
function noInputFile() {
  process.stdout.write(
    `Status: 404 Not Found\r\nContent-Type: text/html; charset=UTF-8\r\nX-Powered-By: JHP/${JHP_VERSION}\r\n\r\n` +
      '<br />\n<b>No input file specified.</b><br />\n',
  );
}

/**
 * Runs one CGI request.
 *
 * @param {import('../config/ini.js').Config} config
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<number>} exit code
 */
export async function runCgi(config, env = process.env) {
  const method = env.REQUEST_METHOD || 'GET';
  const queryString = env.QUERY_STRING || '';
  const scriptFilename = resolveScriptFilename(env);

  if (!scriptFilename) {
    noInputFile();
    return 0;
  }

  const maxBody = config.bytes('post_max_size') || DEFAULT_MAX_BODY;
  let body = Buffer.alloc(0);
  if (method !== 'GET' && method !== 'HEAD') {
    try {
      body = await readStdin(maxBody);
    } catch (error) {
      const payload = 'Request body too large';
      process.stdout.write(
        `Status: 413 Payload Too Large\r\nContent-Type: text/plain; charset=UTF-8\r\n` +
          `Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`,
      );
      process.stderr.write(`jhp-cgi: ${error.message}\n`);
      return 0;
    }
  }

  const scriptName = env.SCRIPT_NAME || '/' + path.basename(scriptFilename);
  const uri = env.REQUEST_URI || `${scriptName}${queryString ? '?' + queryString : ''}`;
  const serverName = env.SERVER_NAME || 'localhost';
  const serverPort = Number(env.SERVER_PORT || 80);

  const { response } = await runRequest(config, {
    sapi: 'cgi',
    method,
    uri,
    queryString,
    headers: headerMap(env),
    cookies: cookieMap(env.HTTP_COOKIE),
    body,
    stdin: body,
    remoteAddr: env.REMOTE_ADDR || '127.0.0.1',
    remotePort: Number(env.REMOTE_PORT || 0) || 0,
    serverName,
    serverPort,
    protocol: env.SERVER_PROTOCOL || 'HTTP/1.1',
    scriptFilename,
    scriptName,
    pathInfo: env.PATH_INFO || '',
    documentRoot: env.DOCUMENT_ROOT ? path.resolve(env.DOCUMENT_ROOT) : config.docRoot,
    https: env.HTTPS === 'on' || env.HTTPS === '1',
    serverSoftware: `JHP/${JHP_VERSION}`,
    log: (line) => process.stderr.write(line + '\n'),
  });

  const payload = buildCgiResponse(response, { head: method === 'HEAD' });
  await new Promise((resolve) => process.stdout.write(payload, resolve));
  return 0;
}

/**
 * Entry point used by `jhp-cgi.exe` and `JHP_SAPI=cgi`.
 *
 * `argv` is accepted for symmetry with the CLI; the CGI SAPI takes everything
 * from the environment.
 */
export async function runCgiCli(argv = []) {
  void argv;
  const iniPath = findIniFile(null);
  const config = iniPath
    ? Config.load(iniPath, { baseDir: path.dirname(iniPath) })
    : new Config({}, { baseDir: process.cwd() });
  return runCgi(config, process.env);
}
