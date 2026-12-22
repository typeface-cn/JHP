/**
 * Entry point of the embeddable engine (`dist/jhp-embed.cjs`).
 *
 * This is the file a host process dlopen()s libnode for: FrankenJHP (or any
 * C/C++/Go program) starts a Node isolate, `require`s this bundle and then
 * calls `init()` once and `handle()` per request. No process, no socket, no
 * FastCGI — the template runs on the caller's thread, which is what lets
 * FrankenJHP run N JHP workers inside the Caddy process the way FrankenPHP
 * runs PHP threads inside frankenphp.
 *
 * Everything here is plain CommonJS because the host loads it with
 * `require()`, not with `import`.
 */

import { runRequest } from '../../src/sapi/engine.js';
import { Config } from '../../src/config/ini.js';
import { JHP_VERSION, JHP_VERSION_ID } from '../../src/version.js';

/** @type {{config: Config, root: string}|null} */
let state = null;

/**
 * Prepares the engine for one document root.
 *
 * @param {string|object} optionsJson `{root, ini, appRoot, values}`
 * @returns {string} JSON describing the runtime
 */
export function init(optionsJson) {
  const options = typeof optionsJson === 'string' ? JSON.parse(optionsJson) : (optionsJson || {});
  const root = options.root || process.cwd();
  const appRoot = options.appRoot || process.env.JHP_ROOT || root;

  const config = options.ini
    ? Config.load(options.ini, { baseDir: root, appRoot })
    : new Config({}, { baseDir: root, appRoot });
  for (const [key, value] of Object.entries(options.values || {})) config.set(key, value);

  state = { config, root };
  return JSON.stringify({ version: JHP_VERSION, versionId: JHP_VERSION_ID, root });
}

/**
 * Runs one request and returns `{status, headers, body}` as JSON.
 *
 * `body` (request and response) is base64 so binary output survives the hop.
 *
 * @param {string} requestJson
 * @returns {Promise<string>}
 */
export async function handle(requestJson) {
  if (!state) throw new Error('jhp embed: init() was not called');
  const request = typeof requestJson === 'string' ? JSON.parse(requestJson) : (requestJson || {});

  const body = Buffer.from(request.body || '', 'base64');
  const env = {
    sapi: 'embed',
    method: request.method || 'GET',
    uri: request.uri || '/',
    queryString: request.query || '',
    headers: request.headers || {},
    cookies: request.cookies || {},
    remoteAddr: request.remoteAddr || '127.0.0.1',
    remotePort: Number(request.remotePort) || 0,
    serverName: request.serverName || 'localhost',
    serverPort: Number(request.serverPort) || 80,
    protocol: request.protocol || 'HTTP/1.1',
    scriptFilename: request.scriptFilename || null,
    scriptName: request.scriptName || '',
    pathInfo: request.pathInfo || '',
    documentRoot: state.root,
    https: Boolean(request.https),
    // FrankenJHP sends `frankenjhp/0.1.0`; keep whatever the host advertises.
    serverSoftware: request.serverSoftware || `JHP/${JHP_VERSION}`,
    body,
  };

  const { response } = await runRequest(state.config, env);

  const lines = [];
  for (const header of response.headers || []) {
    if (!header || !header.name) continue;
    if (String(header.name).toLowerCase() === 'status') continue;
    lines.push(`${header.name}: ${header.value}`);
  }
  for (const cookie of response.cookies || []) lines.push(`Set-Cookie: ${cookie}`);

  return JSON.stringify({
    status: response.statusCode || 200,
    headers: lines.join('\r\n'),
    body: Buffer.from(response.body || '', 'utf8').toString('base64'),
  });
}

/** Version of the engine inside this bundle. */
export { JHP_VERSION, JHP_VERSION_ID };
