/**
 * Shared request engine used by every SAPI (CLI, built-in server, FastCGI,
 * Apache). It wires the runtime, the standard library and the extensions
 * together and turns a template execution into a plain HTTP response object.
 */

import { Runtime } from '../runtime/runtime.js';
import { installStandardLibrary } from '../runtime/functions/index.js';
import { loadExtensions } from '../ext/loader.js';
import path from 'node:path';

import { JhpError, JhpExit, formatErrorHtml, formatErrorText } from '../errors.js';
import { JHP_VERSION } from '../version.js';

/**
 * Creates a runtime with the standard library and the configured extensions.
 *
 * @param {import('../config/ini.js').Config} config
 * @param {object} env SAPI environment
 */
export async function createRuntime(config, env = {}) {
  const runtime = new Runtime(config, env);
  installStandardLibrary(runtime);
  await loadExtensions(runtime, config, config.extensions);
  if (config.bool('session.auto_start')) runtime.session_start();
  return runtime;
}

/**
 * Runs one script and returns the finished response.
 *
 * @returns {Promise<{runtime: Runtime, error: Error|null, response: object}>}
 */
export async function runRequest(config, env = {}) {
  const runtime = await createRuntime(config, env);
  let error = null;

  try {
    await runtime.run();
  } catch (caught) {
    if (caught instanceof JhpExit) {
      runtime.exitCode = caught.status || 0;
    } else {
      error = caught;
    }
  }

  const response = runtime.shutdown();

  if (error && error.notFound) {
    // PHP-FPM answers "File not found." when the primary script is missing.
    response.statusCode = 404;
    response.statusText = 'Not Found';
    response.headers = [
      { name: 'Content-Type', value: 'text/html; charset=UTF-8' },
      { name: 'X-Powered-By', value: `JHP/${JHP_VERSION}` },
    ];
    response.body = notFoundPage(runtime);
    return { runtime, error: null, response };
  }

  if (error) {
    logError(error, runtime);
    if (runtime.config.bool('display_errors')) {
      const rendered = renderError(error, runtime);
      response.statusCode = rendered.statusCode;
      response.headers = response.headers.filter((h) => h.name.toLowerCase() !== 'content-type');
      response.headers.push({ name: 'Content-Type', value: rendered.contentType });
      response.body = rendered.body;
    } else {
      response.statusCode = 500;
      response.headers = response.headers.filter((h) => !['content-type', 'x-powered-by'].includes(h.name.toLowerCase()));
      response.headers.push({ name: 'Content-Type', value: 'text/plain; charset=UTF-8' });
      response.body = 'Internal Server Error\n';
    }
  }

  return { runtime, error, response };
}

/** Renders an error for the current SAPI. */
export function renderError(error, runtime) {
  const isCli = runtime.sapi === 'cli';
  if (!(error instanceof JhpError)) {
    error = runtime.decorateError(error, runtime.currentTemplate || { filename: 'unknown', rewriteStack: (s) => s, source: '' });
  }

  if (isCli) {
    return {
      statusCode: 255,
      contentType: 'text/plain; charset=UTF-8',
      body: formatErrorText(error, { color: process.stdout.isTTY }) + '\n',
    };
  }

  const accept = String(runtime.$_SERVER.HTTP_ACCEPT || '');
  if (accept && !accept.includes('text/html') && accept.includes('application/json')) {
    return {
      statusCode: 500,
      contentType: 'application/json; charset=UTF-8',
      // JSON clients (APIs) get the location but never the server's absolute
      // path: `display_errors` is meant for developers, not for leaking the
      // deployment layout to whoever triggered the error.
      body: JSON.stringify({
        error: {
          type: error.kind || 'Error',
          message: error.message,
          file: error.file ? path.basename(error.file) : error.file,
          line: error.line,
        },
      }),
    };
  }

  return {
    statusCode: 500,
    contentType: 'text/html; charset=UTF-8',
    body: formatErrorHtml(error, { title: 'JHP ' + (error.kind || 'Error') }),
  };
}

function notFoundPage(runtime) {
  const requested = runtime.$_SERVER.REQUEST_URI || runtime.scriptFilename || '/';
  return [
    '<!DOCTYPE html>',
    '<html lang="en"><head><meta charset="utf-8"><title>404 Not Found</title>',
    '<style>body{font:16px/1.6 system-ui,sans-serif;margin:0;padding:48px;color:#222}',
    'h1{font-size:22px;margin:0 0 8px}code{background:#f2f2f2;padding:2px 6px;border-radius:4px}</style>',
    '</head><body>',
    '<h1>404 Not Found</h1>',
    `<p><code>${String(requested).replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))}</code> 不存在。</p>`,
    '</body></html>',
    '',
  ].join('\n');
}

export function logError(error, runtime) {
  if (!(error instanceof JhpError)) {
    runtime.log(`Uncaught ${error?.name || 'Error'}: ${error?.message}\n${error?.stack || ''}`);
    return;
  }
  runtime.log(
    `${error.kind}: ${error.message} in ${error.file || 'unknown'} on line ${error.line || 0}`,
  );
}

/** Small helper used by the CLI to produce a standalone HTML error page. */
export function errorPageHtml(error) {
  return formatErrorHtml(error, { title: 'JHP Error' });
}

export { JHP_VERSION };
