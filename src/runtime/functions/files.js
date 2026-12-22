/**
 * Filesystem functions and the small set of `php://` stream wrappers that make
 * sense for a Node hosted runtime.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { toStr, toNum, toArray, isPhpArray } from '../values.js';

/** `lstat` that answers "no such file" with null instead of throwing. */
function statOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

export function install(rt) {
  const def = (name, fn) => rt.define(name, fn);

  // ---------------------------------------------------------- existence

  def('file_exists', (filename) => {
    try {
      return fs.existsSync(toStr(filename));
    } catch {
      return false;
    }
  });
  def('is_file', (filename) => statOrNull(toStr(filename))?.isFile() ?? false);
  def('is_dir', (filename) => statOrNull(toStr(filename))?.isDirectory() ?? false);
  def('is_link', (filename) => statOrNull(toStr(filename))?.isSymbolicLink() ?? false);

  // --------------------------------------------------------------- streams

  /* `fopen()` and friends. Jersey has no byte-string type, so a stream hands
   * back UTF-8 text; `__jhpFile` is what `is_resource()` looks for. */
  const handles = new Map();
  let handleSeq = 0;
  let cleanupRegistered = false;

  const registerHandle = (handle) => {
    handles.set(handle.id, handle);
    if (!cleanupRegistered) {
      cleanupRegistered = true;
      rt.shutdownCallbacks.push(() => {
        for (const open of handles.values()) {
          try { fs.closeSync(open.fd); } catch { /* already closed */ }
        }
        handles.clear();
      });
    }
    return handle;
  };

  const resolveHandle = (handle, fnName) => {
    if (!handle || !handle.__jhpFile || !handles.has(handle.id)) {
      rt.warning(`${fnName}(): supplied resource is not a valid stream resource`);
      return null;
    }
    return handle;
  };

  const CHUNK = 64 * 1024;

  /** Reads from the file until the buffer holds `want` bytes, or EOF (Infinity). */
  const fill = (handle, want) => {
    if (!handle.readable) return;
    const target = Number.isFinite(want) ? want : Infinity;
    while (handle.buffer.length < target && !handle.eof) {
      const size = Number.isFinite(target)
        ? Math.min(Math.max(target - handle.buffer.length, CHUNK), 1 << 20)
        : CHUNK;
      const chunk = Buffer.allocUnsafe(size);
      let read = 0;
      try {
        read = fs.readSync(handle.fd, chunk, 0, chunk.length, handle.pos);
      } catch {
        handle.eof = true;
        break;
      }
      if (read <= 0) { handle.eof = true; break; }
      handle.pos += read;
      handle.buffer = Buffer.concat([handle.buffer, chunk.subarray(0, read)]);
    }
  };

  def('fopen', (filename, mode = 'r', useIncludePath = false) => {
    const target = toStr(filename);
    const raw = toStr(mode).replace(/[bt]/g, '') || 'r';
    // `c`/`c+` mean "create if missing, write from the start, never truncate".
    // Node has no letter flag for that, and mapping them to `w`/`w+` (which do
    // truncate) silently wipes the file, so they use the numeric flags instead.
    const numeric = {
      c: fs.constants.O_WRONLY | fs.constants.O_CREAT,
      'c+': fs.constants.O_RDWR | fs.constants.O_CREAT,
    };
    const flags = numeric[raw] ?? { r: 'r', 'r+': 'r+', w: 'w', 'w+': 'w+', a: 'a', 'a+': 'a+', x: 'wx', 'x+': 'wx+' }[raw];
    if (flags === undefined) {
      rt.warning(`fopen(${target}): '"${raw}"' is not a valid mode`);
      return false;
    }
    const resolved = useIncludePath ? rt.resolvePath(target) || target : target;
    let fd;
    try {
      fd = fs.openSync(resolved, flags);
    } catch (error) {
      rt.warning(`fopen(${target}): Failed to open stream: ${error.code === 'ENOENT' ? 'No such file or directory' : error.message}`);
      return false;
    }
    const append = raw.startsWith('a');
    const size = fs.fstatSync(fd).size;
    return registerHandle({
      __jhpFile: 'stream',
      id: ++handleSeq,
      fd,
      path: resolved,
      mode: raw,
      readable: raw.includes('+') || raw.startsWith('r'),
      writable: raw.includes('+') || /^[waxc]/.test(raw),
      append,
      pos: append ? size : 0,
      eof: false,
      buffer: Buffer.alloc(0),
    });
  });

  def('fread', (handle, length) => {
    const stream = resolveHandle(handle, 'fread');
    if (!stream) return false;
    const want = Math.max(0, Math.trunc(toNum(length)));
    if (!want) return '';
    fill(stream, want);
    const out = stream.buffer.subarray(0, want);
    stream.buffer = stream.buffer.subarray(out.length);
    return out.toString('utf8');
  });

  def('fgets', (handle, length = null) => {
    const stream = resolveHandle(handle, 'fgets');
    if (!stream) return false;
    const limit = length === null || length === undefined ? 8192 : Math.max(1, Math.trunc(toNum(length)) - 1);
    let newline = stream.buffer.indexOf(0x0a);
    while (newline === -1 && !stream.eof && stream.buffer.length < limit) {
      fill(stream, Math.min(limit, stream.buffer.length + 8192));
      newline = stream.buffer.indexOf(0x0a);
    }
    if (!stream.buffer.length) return false;
    const end = newline === -1 ? stream.buffer.length : newline + 1;
    const take = Math.min(end, limit);
    const out = stream.buffer.subarray(0, take);
    stream.buffer = stream.buffer.subarray(take);
    return out.toString('utf8');
  });

  def('fgetc', (handle) => {
    const stream = resolveHandle(handle, 'fgetc');
    if (!stream) return false;
    fill(stream, 1);
    if (!stream.buffer.length) return false;
    const out = stream.buffer.subarray(0, 1);
    stream.buffer = stream.buffer.subarray(1);
    return out.toString('utf8');
  });

  def('fwrite', (handle, data, length = null) => {
    const stream = resolveHandle(handle, 'fwrite');
    if (!stream) return false;
    if (!stream.writable) {
      rt.warning('fwrite(): stream is not writable');
      return false;
    }
    let bytes = Buffer.from(toStr(data), 'utf8');
    if (length !== null && length !== undefined) bytes = bytes.subarray(0, Math.max(0, Math.trunc(toNum(length))));
    try {
      const written = fs.writeSync(stream.fd, bytes, 0, bytes.length, stream.append ? null : stream.pos);
      if (!stream.append) stream.pos += written;
      return written;
    } catch (error) {
      rt.warning(`fwrite(): ${error.message}`);
      return false;
    }
  });

  def('fputs', (handle, data, length = null) => rt.functions.get('fwrite')(handle, data, length));

  def('feof', (handle) => {
    const stream = resolveHandle(handle, 'feof');
    if (!stream) return true;
    return stream.eof && stream.buffer.length === 0;
  });

  def('fseek', (handle, offset, whence = 0) => {
    const stream = resolveHandle(handle, 'fseek');
    if (!stream) return -1;
    const size = (() => { try { return fs.fstatSync(stream.fd).size; } catch { return 0; } })();
    const base = whence === 1 ? stream.pos - stream.buffer.length : whence === 2 ? size : 0;
    stream.pos = Math.max(0, base + Math.trunc(toNum(offset)));
    stream.buffer = Buffer.alloc(0);
    stream.eof = false;
    return 0;
  });
  def('rewind', (handle) => rt.functions.get('fseek')(handle, 0, 0));
  def('ftell', (handle) => {
    const stream = resolveHandle(handle, 'ftell');
    return stream ? stream.pos - stream.buffer.length : false;
  });
  def('fflush', (handle) => (handle && handle.__jhpFile ? true : false));

  def('fclose', (handle) => {
    const stream = resolveHandle(handle, 'fclose');
    if (!stream) return false;
    try { fs.closeSync(stream.fd); } catch { /* already gone */ }
    handles.delete(stream.id);
    return true;
  });

  def('stream_get_contents', (handle, length = -1, offset = -1) => {
    const stream = resolveHandle(handle, 'stream_get_contents');
    if (!stream) return false;
    if (toNum(offset) >= 0) rt.functions.get('fseek')(stream, offset, 0);
    const want = toNum(length) < 0 ? Infinity : Math.trunc(toNum(length));
    fill(stream, want === Infinity ? Infinity : stream.buffer.length + want);
    const take = want === Infinity ? stream.buffer.length : Math.min(want, stream.buffer.length);
    const out = stream.buffer.subarray(0, take);
    stream.buffer = stream.buffer.subarray(take);
    return out.toString('utf8');
  });

  /* Minimal CSV: one record per line; embedded newlines inside quoted fields are
   * not supported (PHP's own fgetcsv handles them, but the template use cases
   * are "read the spreadsheet export", not RFC 4180 torture tests). */
  const parseCsvLine = (line, delimiter, enclosure) => {
    const text = line.replace(/\r?\n$/, '');
    if (!text.length) return [];
    const fields = [];
    let current = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quoted) {
        if (ch === enclosure) {
          if (text[i + 1] === enclosure) { current += enclosure; i++; }
          else quoted = false;
        } else current += ch;
      } else if (ch === enclosure) {
        quoted = true;
      } else if (ch === delimiter) {
        fields.push(current);
        current = '';
      } else current += ch;
    }
    fields.push(current);
    return fields;
  };

  def('fgetcsv', (handle, length = null, delimiter = ',', enclosure = '"', escape = '\\') => {
    const line = rt.functions.get('fgets')(handle, length);
    if (line === false) return false;
    if (line === '') return [null];
    return parseCsvLine(line, toStr(delimiter), toStr(enclosure));
  });

  def('fputcsv', (handle, fields, delimiter = ',', enclosure = '"') => {
    const sep = toStr(delimiter);
    const quote = toStr(enclosure);
    const row = toArray(fields)
      .map((field) => {
        const text = toStr(field);
        const needs = text.includes(sep) || text.includes(quote) || /[\r\n]/.test(text);
        return needs ? quote + text.split(quote).join(quote + quote) + quote : text;
      })
      .join(sep) + '\n';
    return rt.functions.get('fwrite')(handle, row);
  });

  // ------------------------------------------------------------ reading

  def('file_get_contents', (filename, useIncludePath = false, context = null, offset = 0, maxLength = null) => {
    const target = toStr(filename);
    const streamed = readStream(target, rt, { offset, maxLength });
    if (streamed !== undefined) return streamed;

    const resolved = useIncludePath ? rt.resolvePath(target) || target : target;
    try {
      const data = fs.readFileSync(resolved);
      const start = Math.trunc(toNum(offset));
      const slice = maxLength === null || maxLength === undefined ? data.subarray(start) : data.subarray(start, start + Math.trunc(toNum(maxLength)));
      return slice.toString('utf8');
    } catch (error) {
      rt.warning(`file_get_contents(${target}): Failed to open stream: ${error.code || error.message}`);
      return false;
    }
  });

  def('file', (filename, flags = 0) => {
    const content = rt.functions.get('file_get_contents')(filename);
    if (content === false) return false;
    const lines = String(content).split(/(?<=\n)/);
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    if (flags & 2) return lines.map((l) => l.replace(/\r?\n$/, ''));
    return lines;
  });

  def('readfile', (filename, useIncludePath = false) => {
    const content = rt.functions.get('file_get_contents')(filename, useIncludePath);
    if (content === false) return false;
    rt.write(content);
    return Buffer.byteLength(content);
  });

  def('file_put_contents', (filename, data, flags = 0) => {
    const target = toStr(filename);
    if (target === 'php://stdout') {
      rt.write(toStr(data));
      return 0;
    }
    if (target === 'php://stderr') {
      process.stderr.write(toStr(data));
      return 0;
    }

    let content;
    if (Buffer.isBuffer(data)) content = data;
    else if (isPhpArray(data)) content = toArray(data).map((v) => toStr(v)).join('');
    else content = toStr(data);

    const append = Boolean(Number(flags) & 8); // FILE_APPEND
    try {
      if (append) fs.appendFileSync(target, content);
      else fs.writeFileSync(target, content);
      return Buffer.byteLength(content);
    } catch (error) {
      rt.warning(`file_put_contents(${target}): Failed to open stream: ${error.code || error.message}`);
      return false;
    }
  });

  // ----------------------------------------------------------- metadata

  const statPredicate = (name, test) =>
    def(name, (filename) => {
      try {
        return test(fs.statSync(toStr(filename)));
      } catch {
        return false;
      }
    });

  statPredicate('file_exists', () => true);
  statPredicate('is_file', (s) => s.isFile());
  statPredicate('is_dir', (s) => s.isDirectory());
  statPredicate('is_link', (s) => s.isSymbolicLink());

  def('is_readable', (filename) => {
    try {
      fs.accessSync(toStr(filename), fs.constants.R_OK);
      return true;
    } catch {
      return false;
    }
  });

  def('is_writable', (filename) => {
    try {
      fs.accessSync(toStr(filename), fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  });

  def('filesize', (filename) => {
    try {
      return fs.statSync(toStr(filename)).size;
    } catch {
      rt.warning(`filesize(): stat failed for ${filename}`);
      return false;
    }
  });

  def('filemtime', (filename) => {
    try {
      return Math.floor(fs.statSync(toStr(filename)).mtimeMs / 1000);
    } catch {
      return false;
    }
  });

  def('fileatime', (filename) => {
    try {
      return Math.floor(fs.statSync(toStr(filename)).atimeMs / 1000);
    } catch {
      return false;
    }
  });

  def('filectime', (filename) => {
    try {
      return Math.floor(fs.statSync(toStr(filename)).ctimeMs / 1000);
    } catch {
      return false;
    }
  });

  def('fileperms', (filename) => {
    try {
      return fs.statSync(toStr(filename)).mode;
    } catch {
      return false;
    }
  });

  def('is_uploaded_file', (filename) => Object.values(rt.$_FILES).some((entry) =>
    Array.isArray(entry) ? entry.some((e) => e.tmp_name === toStr(filename)) : entry.tmp_name === toStr(filename),
  ));

  def('move_uploaded_file', (filename, destination) => {
    try {
      fs.renameSync(toStr(filename), toStr(destination));
      return true;
    } catch (error) {
      try {
        fs.copyFileSync(toStr(filename), toStr(destination));
        fs.unlinkSync(toStr(filename));
        return true;
      } catch {
        rt.warning(`move_uploaded_file(): Unable to move '${filename}' to '${destination}'`);
        return false;
      }
    }
  });

  // ---------------------------------------------------------- modifying

  def('unlink', (filename) => {
    try {
      fs.unlinkSync(toStr(filename));
      return true;
    } catch (error) {
      rt.warning(`unlink(${filename}): ${error.code || error.message}`);
      return false;
    }
  });

  def('mkdir', (directory, mode = 0o777, recursive = false) => {
    try {
      fs.mkdirSync(toStr(directory), { mode: Number(mode) || 0o777, recursive: Boolean(recursive) });
      return true;
    } catch (error) {
      if (error.code === 'EEXIST' && recursive) return true;
      rt.warning(`mkdir(): ${error.code || error.message}`);
      return false;
    }
  });

  def('rmdir', (directory) => {
    try {
      fs.rmdirSync(toStr(directory));
      return true;
    } catch (error) {
      rt.warning(`rmdir(${directory}): ${error.code || error.message}`);
      return false;
    }
  });

  def('rename', (from, to) => {
    try {
      fs.renameSync(toStr(from), toStr(to));
      return true;
    } catch (error) {
      rt.warning(`rename(): ${error.code || error.message}`);
      return false;
    }
  });

  def('copy', (from, to) => {
    try {
      fs.copyFileSync(toStr(from), toStr(to));
      return true;
    } catch (error) {
      rt.warning(`copy(): ${error.code || error.message}`);
      return false;
    }
  });

  def('chmod', (filename, mode) => {
    try {
      fs.chmodSync(toStr(filename), Number(mode));
      return true;
    } catch {
      return false;
    }
  });

  def('touch', (filename, mtime = null) => {
    const time = mtime === null ? new Date() : new Date(toNum(mtime) * 1000);
    try {
      if (fs.existsSync(toStr(filename))) fs.utimesSync(toStr(filename), time, time);
      else fs.writeFileSync(toStr(filename), '');
      return true;
    } catch {
      return false;
    }
  });

  // ------------------------------------------------------------- listing

  def('scandir', (directory, sortingOrder = 0) => {
    try {
      let entries = fs.readdirSync(toStr(directory));
      if (sortingOrder === 0) entries = entries.sort();
      else if (sortingOrder === 1) entries = entries.sort().reverse();
      return ['.', '..', ...entries];
    } catch (error) {
      rt.warning(`scandir(): ${error.code || error.message}`);
      return false;
    }
  });

  def('glob', (pattern, flags = 0) => {
    try {
      const matches = fs.globSync(toStr(pattern)).sort();
      return matches;
    } catch {
      return [];
    }
  });

  def('basename', (filename, suffix = '') => {
    const base = path.basename(toStr(filename));
    const suffixText = toStr(suffix);
    return suffixText && base.endsWith(suffixText) ? base.slice(0, -suffixText.length) : base;
  });

  def('dirname', (filename, levels = 1) => {
    let result = toStr(filename);
    const times = Math.max(1, Math.trunc(toNum(levels)));
    for (let i = 0; i < times; i++) result = path.dirname(result);
    return result;
  });

  def('pathinfo', (filename, option = null) => {
    const target = toStr(filename);
    const info = {
      dirname: path.dirname(target),
      basename: path.basename(target),
      extension: path.extname(target).replace(/^\./, ''),
      filename: path.basename(target, path.extname(target)),
    };
    return info;
  });

  def('realpath', (filename) => {
    try {
      return fs.realpathSync(toStr(filename));
    } catch {
      return false;
    }
  });

  def('tempnam', (directory, prefix) => {
    const file = path.join(toStr(directory) || os.tmpdir(), `${toStr(prefix)}${crypto.randomBytes(6).toString('hex')}`);
    try {
      fs.writeFileSync(file, '', { flag: 'wx' });
      return file;
    } catch {
      return false;
    }
  });

  def('sys_get_temp_dir', () => os.tmpdir());

  def('getcwd', () => process.cwd());
  def('chdir', (directory) => {
    try {
      process.chdir(toStr(directory));
      return true;
    } catch {
      return false;
    }
  });
}

/** Handles `php://` pseudo streams; returns undefined when the path is a real file. */
function readStream(target, rt, { offset = 0, maxLength = null } = {}) {
  const name = target.toLowerCase();
  const slice = (buffer) => {
    const start = Math.trunc(toNum(offset));
    const end = maxLength === null || maxLength === undefined ? undefined : start + Math.trunc(toNum(maxLength));
    return buffer.subarray(start, end).toString('utf8');
  };

  if (name === 'php://input') {
    return slice(rt.stdin || Buffer.alloc(0));
  }
  if (name === 'php://stdin') {
    try {
      return slice(fs.readFileSync(0));
    } catch {
      return '';
    }
  }
  if (name === 'php://memory' || name === 'php://temp') {
    return '';
  }
  return undefined;
}
