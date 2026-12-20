/**
 * Minimal FastCGI protocol implementation (records + name/value pairs).
 *
 * Used by both `jhp-fpm` (server side) and the test-suite (client side).
 */

export const FCGI = {
  VERSION: 1,
  BEGIN_REQUEST: 1,
  ABORT_REQUEST: 2,
  END_REQUEST: 3,
  PARAMS: 4,
  STDIN: 5,
  STDOUT: 6,
  STDERR: 7,
  DATA: 8,
  GET_VALUES: 9,
  GET_VALUES_RESULT: 10,
  UNKNOWN_TYPE: 11,

  RESPONDER: 1,
  AUTHORIZER: 2,
  FILTER: 3,

  REQUEST_COMPLETE: 0,
  CANT_MPX_CONN: 1,
  OVERLOADED: 2,
  UNKNOWN_ROLE: 3,
};

/** Encodes a single FastCGI record, padding to an 8 byte boundary. */
export function encodeRecord(type, requestId, content = Buffer.alloc(0)) {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content);
  const paddingLength = (8 - (body.length % 8)) % 8;
  const header = Buffer.alloc(8);
  header[0] = FCGI.VERSION;
  header[1] = type;
  header.writeUInt16BE(requestId, 2);
  header.writeUInt16BE(body.length, 4);
  header[6] = paddingLength;
  header[7] = 0;
  return Buffer.concat([header, body, Buffer.alloc(paddingLength)]);
}

function encodeLength(length) {
  if (length < 128) return Buffer.from([length]);
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(length + 0x80000000);
  return buffer;
}

function decodeLength(buffer, offset) {
  const first = buffer[offset];
  if (first < 128) return { length: first, bytes: 1 };
  return { length: buffer.readUInt32BE(offset) & 0x7fffffff, bytes: 4 };
}

/** Encodes a `{ name: value }` map into FastCGI name/value pairs. */
export function encodeNameValuePairs(values) {
  const chunks = [];
  for (const [name, rawValue] of Object.entries(values)) {
    if (rawValue === undefined || rawValue === null) continue;
    const nameBuffer = Buffer.from(String(name), 'utf8');
    const valueBuffer = Buffer.from(String(rawValue), 'utf8');
    chunks.push(
      encodeLength(nameBuffer.length),
      encodeLength(valueBuffer.length),
      nameBuffer,
      valueBuffer,
    );
  }
  return Buffer.concat(chunks);
}

/** Extracts every complete record from a buffer. */
export function decodeRecords(buffer) {
  const records = [];
  let offset = 0;

  while (buffer.length - offset >= 8) {
    const version = buffer[offset];
    if (version !== FCGI.VERSION) {
      throw new Error(`Unsupported FastCGI version ${version}`);
    }
    const type = buffer[offset + 1];
    const requestId = buffer.readUInt16BE(offset + 2);
    const contentLength = buffer.readUInt16BE(offset + 4);
    const paddingLength = buffer[offset + 6];
    const total = 8 + contentLength + paddingLength;
    if (buffer.length - offset < total) break;

    records.push({
      type,
      requestId,
      content: buffer.subarray(offset + 8, offset + 8 + contentLength),
    });
    offset += total;
  }

  return { records, rest: buffer.subarray(offset) };
}

/** Decodes a PARAMS payload into a plain object. */
export function decodeNameValuePairs(buffer) {
  const out = Object.create(null);
  let offset = 0;
  while (offset < buffer.length) {
    const nameLen = decodeLength(buffer, offset);
    offset += nameLen.bytes;
    const valueLen = decodeLength(buffer, offset);
    offset += valueLen.bytes;
    const name = buffer.subarray(offset, offset + nameLen.length).toString('utf8');
    offset += nameLen.length;
    const value = buffer.subarray(offset, offset + valueLen.length).toString('utf8');
    offset += valueLen.length;
    if (name) out[name] = value;
  }
  return out;
}

/** Builds a backend request body for BEGIN_REQUEST. */
export function encodeBeginRequest({ role = FCGI.RESPONDER, keepConnection = false } = {}) {
  const body = Buffer.alloc(8);
  body.writeUInt16BE(role, 0);
  body[2] = keepConnection ? 1 : 0;
  return body;
}

export function encodeEndRequest(appStatus = 0, protocolStatus = FCGI.REQUEST_COMPLETE) {
  const body = Buffer.alloc(8);
  body.writeUInt32BE(appStatus >>> 0, 0);
  body[4] = protocolStatus;
  return body;
}
