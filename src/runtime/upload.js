/**
 * `multipart/form-data` parser used to populate `$_POST` / `$_FILES`.
 * Small and dependency free, sized for typical web form posts.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const CRLF = Buffer.from('\r\n');
const DOUBLE_CRLF = Buffer.from('\r\n\r\n');

export function parseMultipart(body, contentType, options = {}) {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  const boundary = boundaryMatch && (boundaryMatch[1] || boundaryMatch[2]);
  if (!boundary) return { fields: Object.create(null), files: Object.create(null) };

  const delimiter = Buffer.from(`--${boundary}`);
  const fields = Object.create(null);
  const files = Object.create(null);
  const tmpDir = options.tmpDir || os.tmpdir();

  let index = body.indexOf(delimiter);
  if (index === -1) return { fields, files };

  while (index !== -1) {
    let start = index + delimiter.length;
    if (body[start] === 0x2d && body[start + 1] === 0x2d) break; // closing --
    if (body[start] === 0x0d && body[start + 1] === 0x0a) start += 2;

    const next = body.indexOf(delimiter, start);
    if (next === -1) break;
    let end = next;
    if (body[end - 2] === 0x0d && body[end - 1] === 0x0a) end -= 2;

    const part = body.subarray(start, end);
    index = next;

    const headerEnd = part.indexOf(DOUBLE_CRLF);
    if (headerEnd === -1) continue;

    const headerText = part.subarray(0, headerEnd).toString('utf8');
    const data = part.subarray(headerEnd + 4);
    const headers = Object.create(null);
    for (const line of headerText.split(CRLF.toString('utf8'))) {
      const colon = line.indexOf(':');
      if (colon === -1) continue;
      headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }

    const disposition = headers['content-disposition'] || '';
    const name = /name="([^"]*)"/i.exec(disposition)?.[1];
    const filename = /filename="([^"]*)"/i.exec(disposition)?.[1];
    const filenameStar = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
    if (name === undefined) continue;

    if (filename === undefined && filenameStar === undefined) {
      fields[name] = data.toString('utf8');
      continue;
    }

    const originalName = filenameStar ? safeDecode(filenameStar) : filename || '';
    if (originalName === '' && data.length === 0) continue;

    const tmpName = path.join(tmpDir, `jhp-upload-${crypto.randomBytes(8).toString('hex')}`);
    fs.writeFileSync(tmpName, data);

    const entry = {
      name: originalName,
      type: headers['content-type'] || 'application/octet-stream',
      tmp_name: tmpName,
      error: 0,
      size: data.length,
    };

    const key = name.endsWith('[]') ? name.slice(0, -2) : name;
    if (name.endsWith('[]')) {
      if (!Array.isArray(files[key])) files[key] = [];
      files[key].push(entry);
    } else if (files[key] === undefined) {
      files[key] = entry;
    } else if (Array.isArray(files[key])) {
      files[key].push(entry);
    } else {
      files[key] = [files[key], entry];
    }
  }

  return { fields, files };
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
