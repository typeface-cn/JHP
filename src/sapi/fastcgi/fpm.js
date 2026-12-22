/**
 * `jhp-fpm` — a FastCGI application server, the JHP equivalent of php-fpm.
 *
 * Works behind nginx (`fastcgi_pass`) and behind the Apache `mod_jhp` module,
 * which speaks the same protocol.
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { runRequest } from '../engine.js';
import { JhpError, formatErrorText } from '../../errors.js';
import {
  FCGI,
  decodeNameValuePairs,
  decodeRecords,
  encodeEndRequest,
  encodeNameValuePairs,
  encodeRecord,
} from './protocol.js';
import { JHP_VERSION } from '../../version.js';

const STATUS_TEXT = {
  200: 'OK',
  201: 'Created',
  204: 'No Content',
  301: 'Moved Permanently',
  302: 'Found',
  304: 'Not Modified',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  413: 'Payload Too Large',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
};

function parseListen(listen) {
  const value = String(listen || '127.0.0.1:9000');
  if (value.startsWith('unix:')) return { type: 'unix', path: value.slice(5) };
  if (value.startsWith('/')) return { type: 'unix', path: value };
  const [host, port] = value.split(':');
  return { type: 'tcp', host: host || '127.0.0.1', port: Number(port || 9000) };
}

function headersFromParams(params) {
  const headers = Object.create(null);
  for (const [key, value] of Object.entries(params)) {
    if (!key.startsWith('HTTP_')) continue;
    const name = key
      .slice(5)
      .toLowerCase()
      .replace(/_/g, '-');
    headers[name] = value;
  }
  if (params.CONTENT_TYPE) headers['content-type'] = params.CONTENT_TYPE;
  if (params.CONTENT_LENGTH) headers['content-length'] = params.CONTENT_LENGTH;
  return headers;
}

function cookiesFromHeader(header) {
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

/**
 * Builds the CGI style response: `Status: …\r\nHeader: …\r\n\r\n<body>`.
 */
const UNSAFE_HEADER = /[\r\n\0]/;

export function buildCgiResponse(response, { head = false } = {}) {
  const statusText = (response.statusText || STATUS_TEXT[response.statusCode] || 'Unknown').replace(/[\r\n\0]/g, ' ');
  const lines = [`Status: ${response.statusCode} ${statusText}`];

  const seen = new Set();
  for (const header of response.headers) {
    const lower = header.name.toLowerCase();
    if (lower === 'status') continue;
    // Defense in depth: `header()`/`setcookie()` already reject CRLF, but a
    // single unsanitized value here would let a request forge extra response
    // headers, so never concatenate one unchecked.
    if (UNSAFE_HEADER.test(header.name) || UNSAFE_HEADER.test(String(header.value))) continue;
    seen.add(lower);
    lines.push(`${header.name}: ${header.value}`);
  }
  for (const cookie of response.cookies) {
    if (UNSAFE_HEADER.test(String(cookie))) continue;
    lines.push(`Set-Cookie: ${cookie}`);
  }

  const body = head ? '' : response.body;
  if (!seen.has('content-length')) lines.push(`Content-Length: ${Buffer.byteLength(response.body, 'utf8')}`);

  return Buffer.concat([Buffer.from(lines.join('\r\n') + '\r\n\r\n', 'utf8'), Buffer.from(body, 'utf8')]);
}

function paramsToEnv(params, config, sapiName = 'fpm') {
  const documentRoot = params.DOCUMENT_ROOT ? path.resolve(params.DOCUMENT_ROOT) : config.docRoot;
  let scriptFilename = params.SCRIPT_FILENAME || '';
  if (!scriptFilename && params.SCRIPT_NAME) {
    scriptFilename = path.join(documentRoot || process.cwd(), params.SCRIPT_NAME);
  }
  if (scriptFilename && !path.isAbsolute(scriptFilename)) {
    scriptFilename = path.resolve(documentRoot || process.cwd(), scriptFilename);
  }

  const queryString = params.QUERY_STRING || '';
  const uri = params.REQUEST_URI || `${params.SCRIPT_NAME || '/'}${queryString ? '?' + queryString : ''}`;

  return {
    sapi: sapiName,
    method: params.REQUEST_METHOD || 'GET',
    uri,
    queryString,
    headers: headersFromParams(params),
    cookies: cookiesFromHeader(params.HTTP_COOKIE),
    remoteAddr: params.REMOTE_ADDR || '127.0.0.1',
    remotePort: Number(params.REMOTE_PORT || 0) || 0,
    serverName: params.SERVER_NAME || 'localhost',
    serverPort: Number(params.SERVER_PORT || 80),
    protocol: params.SERVER_PROTOCOL || 'HTTP/1.1',
    scriptFilename: scriptFilename || null,
    scriptName: params.SCRIPT_NAME || '',
    pathInfo: params.PATH_INFO || '',
    documentRoot,
    https: params.HTTPS === 'on' || params.HTTPS === '1',
    // The front-end decides what to advertise (FrankenJHP sends
    // `frankenjhp/0.1.0`, nginx setups keep JHP's own string).
    serverSoftware: params.SERVER_SOFTWARE || `JHP/${JHP_VERSION}`,
    body: Buffer.alloc(0),
  };
}

class RequestState {
  constructor(requestId, keepConnection) {
    this.requestId = requestId;
    this.keepConnection = keepConnection;
    this.paramsChunks = [];
    this.params = null;
    this.stdinChunks = [];
    this.stdinLength = 0;
    this.finished = false;
    this.aborted = false;
  }

  get stdin() {
    return Buffer.concat(this.stdinChunks);
  }
}

/**
 * @param {import('../../config/ini.js').Config} config
 * @param {{listen: string, quiet?: boolean, log?: Function, maxBody?: number}} options
 */
export function startFpm(config, options = {}) {
  const listen = options.listen || config.get('jhp_fpm.listen') || '127.0.0.1:9000';
  const target = parseListen(listen);
  const log = options.log || ((line) => process.stdout.write(line + '\n'));
  const quiet = Boolean(options.quiet);
  const maxBody = options.maxBody || config.bytes('post_max_size') || 8 * 1024 * 1024;
  /* "fpm" normally; "apache" when the module runs this worker in-process. */
  const sapiName = options.sapi || 'fpm';

  const sockets = new Set();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setNoDelay(true);

    let buffer = Buffer.alloc(0);
    /** @type {Map<number, RequestState>} */
    const requests = new Map();

    const send = (type, requestId, content) => {
      if (!socket.destroyed) socket.write(encodeRecord(type, requestId, content));
    };

    const failRequest = (state, error) => {
      const message = error instanceof JhpError
        ? formatErrorText(error)
        : `${error?.name || 'Error'}: ${error?.message}\n${error?.stack || ''}`;
      send(FCGI.STDERR, state.requestId, Buffer.from(message));

      if (!quiet) log(`[jhp-fpm] request ${state.requestId} failed: ${error?.message}`);
      const body = config.bool('display_errors')
        ? message
        : 'Internal Server Error';
      const payload = Buffer.concat([
        Buffer.from(
          `Status: 500 Internal Server Error\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n`,
        ),
        Buffer.from(body),
      ]);
      send(FCGI.STDOUT, state.requestId, payload);
      send(FCGI.STDOUT, state.requestId, Buffer.alloc(0));
      send(FCGI.END_REQUEST, state.requestId, encodeEndRequest(1, FCGI.REQUEST_COMPLETE));
      if (!state.keepConnection) socket.end();
    };

    const execute = async (state, params) => {
      const startedAt = process.hrtime.bigint();
      const stdin = state.stdin;

      if (maxBody && stdin.length > maxBody) {
        const body = 'Payload Too Large';
        send(
          FCGI.STDOUT,
          state.requestId,
          Buffer.from(`Status: 413 Payload Too Large\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\n\r\n${body}`),
        );
        send(FCGI.STDOUT, state.requestId, Buffer.alloc(0));
        send(FCGI.END_REQUEST, state.requestId, encodeEndRequest(0, FCGI.REQUEST_COMPLETE));
        return;
      }

      try {
        const env = paramsToEnv(params, config, sapiName);
        env.body = stdin;
        env.stdin = stdin;
        env.log = quiet ? () => {} : (line) => process.stderr.write(line + '\n');

        const { response, runtime, error } = await runRequest(config, env);
        const head = String(params.REQUEST_METHOD || '').toUpperCase() === 'HEAD';
        const payload = buildCgiResponse(response, { head });

        const chunkSize = 32768;
        for (let offset = 0; offset < payload.length; offset += chunkSize) {
          send(FCGI.STDOUT, state.requestId, payload.subarray(offset, offset + chunkSize));
        }
        send(FCGI.STDOUT, state.requestId, Buffer.alloc(0));
        send(FCGI.END_REQUEST, state.requestId, encodeEndRequest(0, FCGI.REQUEST_COMPLETE));
        if (!state.keepConnection) socket.end();

        if (!quiet) {
          const duration = Number(process.hrtime.bigint() - startedAt) / 1e6;
          const time = new Date().toISOString().replace('T', ' ').slice(0, 19);
          log(
            `[${time}] ${params.REMOTE_ADDR || '-'} ${params.REQUEST_METHOD} ${params.REQUEST_URI || params.SCRIPT_NAME} ${response.statusCode} ${Buffer.byteLength(response.body)}b ${duration.toFixed(1)}ms`,
          );
        }
        if (error) log(`[jhp-fpm] ${error.kind || 'Error'}: ${error.message}`);
        void runtime;
      } catch (error) {
        failRequest(state, error);
      }
    };

    const handleRecord = (record) => {
      const { type, requestId, content } = record;

      if (type === FCGI.GET_VALUES) {
        send(
          FCGI.GET_VALUES_RESULT,
          0,
          encodeNameValuePairs({
            FCGI_MPXS_CONNS: '1',
            FCGI_MAX_CONNS: '1024',
            FCGI_MAX_REQS: '1024',
          }),
        );
        return;
      }

      if (type === FCGI.BEGIN_REQUEST) {
        const keepConnection = content.length >= 3 && content[2] === 1;
        requests.set(requestId, new RequestState(requestId, keepConnection));
        return;
      }

      const state = requests.get(requestId);
      if (!state) return;

      if (type === FCGI.ABORT_REQUEST) {
        state.aborted = true;
        requests.delete(requestId);
        return;
      }

      if (type === FCGI.PARAMS) {
        if (content.length === 0) {
          state.params = decodeNameValuePairs(Buffer.concat(state.paramsChunks));
          state.paramsChunks = [];
        } else {
          state.paramsChunks.push(Buffer.from(content));
        }
        return;
      }

      if (type === FCGI.STDIN) {
        if (content.length === 0) {
          state.finished = true;
          if (state.params) execute(state, state.params);
        } else {
          // Buffer at most `maxBody + 1` bytes: enough for the 413 check to
          // fire, and bounded so an oversized upload cannot grow memory without
          // limit. Anything past that is counted and dropped.
          const limit = maxBody ? maxBody + 1 : Infinity;
          const room = Math.max(0, Math.min(content.length, limit - state.stdinLength));
          if (room > 0) state.stdinChunks.push(Buffer.from(content.subarray(0, room)));
          state.stdinLength += room;
          if (content.length > room) {
            state.aborted = true;
            state.discardedBytes = (state.discardedBytes || 0) + (content.length - room);
          }
        }
      }
    };

    socket.on('data', (chunk) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      try {
        const { records, rest } = decodeRecords(buffer);
        buffer = rest;
        for (const record of records) handleRecord(record);
      } catch (error) {
        if (!quiet) log(`[jhp-fpm] protocol error: ${error.message}`);
        socket.destroy();
      }
    });

    socket.on('error', () => {
      /* client went away */
    });

    socket.on('close', () => {
      sockets.delete(socket);
      requests.clear();
    });
  });

  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
      process.stderr.write(`jhp-fpm: address already in use: ${listen}\n`);
      process.exit(1);
    }
    throw error;
  });

  if (target.type === 'unix') {
    try {
      fs.mkdirSync(path.dirname(target.path), { recursive: true });
    } catch {
      /* ignore */
    }
    try {
      const stat = fs.statSync(target.path);
      if (stat.isSocket()) fs.unlinkSync(target.path);
    } catch {
      /* ignore */
    }
    server.listen(target.path, () => {
      try {
        fs.chmodSync(target.path, 0o666);
      } catch {
        /* ignore */
      }
      log(`[jhp-fpm] listening on unix:${target.path}`);
      log(`[jhp-fpm] ready to handle connections (JHP ${JHP_VERSION})`);
    });
  } else {
    server.listen(target.port, target.host, () => {
      log(`[jhp-fpm] listening on ${target.host}:${target.port}`);
      log(`[jhp-fpm] ready to handle connections (JHP ${JHP_VERSION})`);
    });
  }

  const shutdown = (signal) => {
    log(`[jhp-fpm] received ${signal}, shutting down`);
    server.close(() => {
      if (target.type === 'unix') {
        try {
          fs.unlinkSync(target.path);
        } catch {
          /* ignore */
        }
      }
      process.exit(0);
    });
    for (const socket of sockets) socket.destroy();
    setTimeout(() => process.exit(0), 2000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  return server;
}
