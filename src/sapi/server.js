/**
 * The built-in development server (`jhp -S 127.0.0.1:8000`).
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import { runRequest, renderError } from './engine.js';
import { JhpError, formatErrorHtml, formatErrorText } from '../errors.js';
import { JHP_VERSION } from '../version.js';

const MIME = {
  '.html': 'text/html; charset=UTF-8',
  '.htm': 'text/html; charset=UTF-8',
  '.css': 'text/css; charset=UTF-8',
  '.js': 'text/javascript; charset=UTF-8',
  '.mjs': 'text/javascript; charset=UTF-8',
  '.json': 'application/json; charset=UTF-8',
  '.map': 'application/json; charset=UTF-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=UTF-8',
  '.md': 'text/markdown; charset=UTF-8',
  '.pdf': 'application/pdf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.xml': 'application/xml; charset=UTF-8',
};

export function parseAddress(address) {
  const value = String(address || '127.0.0.1:8000').replace(/^http:\/\//, '');
  const ipv6 = /^\[(.+)\]:(\d+)$/.exec(value);
  if (ipv6) return { host: ipv6[1], port: Number(ipv6[2]) };
  const [host, port] = value.split(':');
  return { host: host || '127.0.0.1', port: Number(port || 8000) };
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!name) continue;
    out[name] = decodeURIComponent(value);
  }
  return out;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (limit && size > limit) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function safeJoin(root, requestPath) {
  const decoded = decodeURIComponent(requestPath.split('?')[0]);
  const resolved = path.resolve(root, '.' + path.posix.normalize(decoded));
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  return resolved;
}

function sendStatic(req, res, filePath, stat) {
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Last-Modified': stat.mtime.toUTCString(),
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(filePath).pipe(res);
}

function sendNotFound(res, { method = 'GET' } = {}) {
  const body = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>404 Not Found</title>
<style>body{font:14px/1.6 system-ui,sans-serif;background:#0f1115;color:#c9d1d9;padding:48px}
h1{color:#ff8e8e;font-size:20px}code{background:#161b22;padding:2px 6px;border-radius:4px}</style></head>
<body><h1>404 Not Found</h1><p>The requested resource was not found on this server.</p>
<p style="color:#484f58">JHP/${JHP_VERSION} development server</p></body></html>`;
  res.writeHead(404, { 'Content-Type': 'text/html; charset=UTF-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(method === 'HEAD' ? undefined : body);
}

/**
 * Starts the development server.
 *
 * @param {import('../config/ini.js').Config} config
 * @param {{address: string, docRoot: string, quiet?: boolean, log?: Function}} options
 */
export function startServer(config, options) {
  const { host, port } = parseAddress(options.address);
  const docRoot = path.resolve(options.docRoot || config.docRoot || process.cwd());
  const log = options.log || ((line) => process.stdout.write(line + '\n'));
  const quiet = Boolean(options.quiet);
  const maxBody = config.bytes('post_max_size') || 8 * 1024 * 1024;

  const server = http.createServer(async (req, res) => {
    const startedAt = process.hrtime.bigint();
    let statusCode = 200;
    let bytes = 0;

    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = decodeURIComponent(url.pathname);
      let filePath = safeJoin(docRoot, pathname);

      if (!filePath) {
        statusCode = 400;
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=UTF-8' });
        res.end('Bad Request');
        return;
      }

      let stat = null;
      try {
        stat = fs.statSync(filePath);
      } catch {
        stat = null;
      }

      if (stat && stat.isDirectory()) {
        for (const candidate of ['index.jhp', 'index.html', 'index.htm']) {
          const test = path.join(filePath, candidate);
          if (fs.existsSync(test)) {
            filePath = test;
            stat = fs.statSync(test);
            break;
          }
        }
      }

      if (!stat || stat.isDirectory()) {
        statusCode = 404;
        sendNotFound(res, { method: req.method });
        return;
      }

      if (!filePath.endsWith('.jhp')) {
        statusCode = 200;
        sendStatic(req, res, filePath, stat);
        return;
      }

      const body = await readBody(req, maxBody);
      const { response, error, runtime } = await runRequest(config, {
        sapi: 'server',
        method: req.method,
        uri: req.url,
        headers: req.headers,
        body,
        cookies: parseCookies(req.headers.cookie),
        remoteAddr: req.socket.remoteAddress || '127.0.0.1',
        remotePort: req.socket.remotePort || 0,
        serverName: host,
        serverPort: port,
        protocol: `HTTP/${req.httpVersion}`,
        scriptFilename: filePath,
        scriptName: pathname,
        documentRoot: docRoot,
        log: quiet ? () => {} : (line) => process.stderr.write(line + '\n'),
        stdin: body,
      });

      statusCode = response.statusCode;
      const headers = {};
      for (const header of response.headers) headers[header.name] = header.value;
      if (response.cookies.length) headers['Set-Cookie'] = response.cookies;

      const payload = Buffer.from(response.body, 'utf8');
      bytes = payload.length;
      headers['Content-Length'] = payload.length;

      res.writeHead(response.statusCode, headers);
      if (req.method === 'HEAD') res.end();
      else res.end(payload);

      if (error && quiet) {
        process.stderr.write(formatErrorText(error) + '\n');
      }
      void runtime;
    } catch (error) {
      statusCode = error.statusCode || 500;
      if (statusCode === 413) {
        res.writeHead(413, { 'Content-Type': 'text/plain; charset=UTF-8' });
        res.end('Payload Too Large');
      } else if (!res.headersSent) {
        const html = formatErrorHtml(error, { title: 'JHP Server Error' });
        res.writeHead(500, { 'Content-Type': 'text/html; charset=UTF-8' });
        res.end(html);
      }
    } finally {
      const duration = Number(process.hrtime.bigint() - startedAt) / 1e6;
      if (!quiet) {
        const time = new Date().toISOString().replace('T', ' ').slice(0, 19);
        log(`[${time}] ${req.socket.remoteAddress} ${req.method} ${req.url} ${statusCode} ${bytes}b ${duration.toFixed(1)}ms`);
      }
    }
  });

  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
      process.stderr.write(`jhp: address already in use: ${host}:${port}\n`);
      process.exit(1);
    }
    throw error;
  });

  server.listen(port, host, () => {
    log(`JHP ${JHP_VERSION} development server started`);
    log(`Listening on http://${host}:${port}`);
    log(`Document root is ${docRoot}`);
    log('Press Ctrl-C to quit.');
  });

  return server;
}

export { renderError, JhpError };
