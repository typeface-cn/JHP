/**
 * Tiny FastCGI client used by the JHP test-suite (it also doubles as
 * documentation for the protocol the SAPIs speak).
 */

import net from 'node:net';
import {
  FCGI,
  decodeRecords,
  decodeNameValuePairs,
  encodeBeginRequest,
  encodeNameValuePairs,
  encodeRecord,
} from '../../src/sapi/fastcgi/protocol.js';

export function connect({ host = '127.0.0.1', port = 9000, socketPath = null } = {}) {
  return new Promise((resolve, reject) => {
    const socket = socketPath ? net.connect(socketPath) : net.connect(port, host);
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

/**
 * Performs one FastCGI request.
 *
 * @param {{host?: string, port?: number, socketPath?: string, params: object, body?: Buffer|string, timeout?: number}} options
 */
export async function fastcgiRequest(options) {
  const socket = await connect(options);
  const requestId = 1;
  const timeout = options.timeout || 5000;

  const result = await new Promise((resolve, reject) => {
    const stdout = [];
    const stderr = [];
    let buffer = Buffer.alloc(0);
    let finished = false;

    const finish = (error) => {
      if (finished) return;
      finished = true;
      socket.destroy();
      if (error) reject(error);
      else resolve({ stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) });
    };

    const timer = setTimeout(() => finish(new Error('FastCGI request timed out')), timeout);
    timer.unref?.();

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const { records, rest } = decodeRecords(buffer);
      buffer = rest;
      for (const record of records) {
        if (record.type === FCGI.STDOUT) stdout.push(Buffer.from(record.content));
        else if (record.type === FCGI.STDERR) stderr.push(Buffer.from(record.content));
        else if (record.type === FCGI.END_REQUEST) {
          clearTimeout(timer);
          finish();
        }
      }
    });

    socket.on('error', (error) => finish(error));

    const params = encodeNameValuePairs(options.params);
    const body = Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body || '');

    socket.write(
      Buffer.concat([
        encodeRecord(FCGI.BEGIN_REQUEST, requestId, encodeBeginRequest()),
        encodeRecord(FCGI.PARAMS, requestId, params),
        encodeRecord(FCGI.PARAMS, requestId, Buffer.alloc(0)),
        ...chunkBuffer(body).map((chunk) => encodeRecord(FCGI.STDIN, requestId, chunk)),
        encodeRecord(FCGI.STDIN, requestId, Buffer.alloc(0)),
      ]),
    );
  });

  const raw = result.stdout.toString('utf8');
  const separator = raw.indexOf('\r\n\r\n');
  const head = separator === -1 ? '' : raw.slice(0, separator);
  const body = separator === -1 ? raw : raw.slice(separator + 4);

  const headers = [];
  let status = 200;
  for (const line of head.split('\r\n')) {
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (name.toLowerCase() === 'status') {
      status = parseInt(value.split(' ')[0], 10) || 200;
    } else {
      headers.push([name, value]);
    }
  }

  return {
    status,
    headers,
    headerMap: Object.fromEntries(headers.map(([k, v]) => [k.toLowerCase(), v])),
    body,
    stderr: result.stderr.toString('utf8'),
    raw,
  };
}

function chunkBuffer(buffer, size = 32768) {
  const chunks = [];
  for (let offset = 0; offset < buffer.length; offset += size) {
    chunks.push(buffer.subarray(offset, offset + size));
  }
  return chunks;
}

export { decodeNameValuePairs };
