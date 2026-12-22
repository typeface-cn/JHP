/**
 * JHP template compiler.
 *
 * A template is compiled into a JavaScript function that receives the request
 * runtime (`__jhp`) and writes its output through `__jhp.echo()`.
 *
 * Template variables use PHP-style assignment: `$name = "JHP";`. All lookups
 * inside a template go through a `with (__jhp.scope)` block whose proxy falls
 * back to the JavaScript global object, so `Array`, `Math`, `JSON`, `Promise`
 * … keep working while `$name` ends up in the request frame shared with
 * `include()`d templates.
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { rewriteStatements } from './rewrite.js';
import { tokenize, computeLineStarts, lineOf, columnOf } from './lexer.js';
import { JhpParseError, buildSnippet } from '../errors.js';

/**
 * Installs the Node globals a template may use directly onto a context: the
 * JS counterpart of PHP's built-in constants and stream wrappers.
 */
function installContextGlobals(target) {
  Object.assign(target, {
    console,
    process,
    Buffer,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    setImmediate,
    clearImmediate,
    queueMicrotask,
    structuredClone,
  });
  return target;
}

/**
 * Creates one template realm.
 *
 * A realm per request is what makes `globalThis.foo = 1` behave like PHP's
 * globals: visible to the rest of that request, gone by the next one. Sharing
 * one realm across requests (or across workers, now that a host can run several
 * isolates in one process) leaks state between them, so every Runtime gets its
 * own.
 *
 * @returns {{context: object, global: object}}
 */
export function createTemplateContext() {
  const context = vm.createContext(Object.create(null));
  installContextGlobals(context);
  return { context, global: vm.runInContext('globalThis', context) };
}

/** Realm used by callers that do not supply one (CLI, tests, one-shot runs). */
const defaultEnvironment = createTemplateContext();

/** @deprecated kept for callers that compiled before realms existed. */
export const defaultContext = defaultEnvironment.context;

/** `globalThis` of the default realm, used for identifier fallback. */
export const contextGlobal = defaultEnvironment.global;

const SYNC_PREFIX_LINES = 1; // `with (__jhp.scope) {`
const ASYNC_PREFIX_LINES = 2; // `return (async function () {` + `with (__jhp.scope) {`

function buildMapping(pieces) {
  const map = [];
  let genLine = 1;
  for (const piece of pieces) {
    const start = genLine + (piece.leadIn || 0);
    map.push([start, piece.line]);
    genLine += countLines(piece.code);
  }
  return map;
}

function countLines(text) {
  let n = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

function createMapper(map, prefixLines) {
  return function mapLine(reportedLine) {
    const target = reportedLine - prefixLines;
    if (!map.length) return reportedLine;
    let lo = 0;
    let hi = map.length - 1;
    if (target < map[0][0]) return map[0][1] + (target - map[0][0]);
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (map[mid][0] <= target) lo = mid;
      else hi = mid - 1;
    }
    return map[lo][1] + (target - map[lo][0]);
  };
}

function escapeForSingleLine(text) {
  return JSON.stringify(text);
}

/**
 * Builds the generated function body from template segments.
 */
function buildPieces(segments) {
  const pieces = [];

  for (const seg of segments) {
    if (seg.type === 'text') {
      if (seg.content === '') continue;
      pieces.push({
        code: `__jhp.echo(${escapeForSingleLine(seg.content)});\n`,
        line: seg.line,
      });
      continue;
    }

    if (seg.type === 'code') {
      const rewritten = rewriteStatements(seg.content);
      const trimmed = rewritten.replace(/^[ \t]*\r?\n/, '');
      // The stripped prefix is at most one newline plus its indentation, so the
      // line offset is 0 or 1. Measuring characters here (the old code did)
      // shifted every diagnostic below a deeply indented line.
      const droppedNewlines = (rewritten.match(/\n/g) || []).length - (trimmed.match(/\n/g) || []).length;
      pieces.push({
        code: `\n${trimmed}\n`,
        line: seg.line + droppedNewlines,
        leadIn: 1,
      });
      continue;
    }

    if (seg.type === 'echo') {
      const code = seg.content;
      pieces.push({ code: '__jhp.echo((', line: seg.line });
      pieces.push({ code: `\n${code}\n`, line: seg.line, leadIn: 1 });
      pieces.push({ code: '));\n', line: seg.line + countLines(code) });
      continue;
    }

    if (seg.type === 'parse-error') {
      throw new JhpParseError(seg.content, { line: seg.line });
    }
  }

  return pieces;
}

/**
 * Compiles template source into an executable function.
 *
 * @param {string} source template source
 * @param {{filename?: string, openTag?: string, closeTag?: string, sourceForErrors?: string}} options
 */
export function compileSource(source, options = {}) {
  const filename = options.filename || 'template.jhp';
  const parsingContext = options.context || defaultContext;
  // A leading shebang is a CLI marker, never output. Blank it out while keeping
  // the line numbering intact.
  const hasShebang = source.startsWith('#!');
  const segments = tokenize(source, options);
  if (hasShebang && segments.length && segments[0].type === 'text') {
    // The `#!` line is a CLI marker, never output. Dropping it from the leading
    // text segment keeps every line number exactly where it was in the file.
    const newline = segments[0].content.indexOf('\n');
    segments[0].content = newline === -1 ? '' : segments[0].content.slice(newline + 1);
  }
  const pieces = buildPieces(segments);
  const core = pieces.map((p) => p.code).join('');
  const map = buildMapping(pieces);

  const syncBody = `with (__jhp.scope) {\n${core}\n}\n`;
  const asyncBody = `return (async function () {\nwith (__jhp.scope) {\n${core}\n}\n}).call(this);\n`;

  const lineStarts = computeLineStarts(source);

  const fail = (error, prefixLines) => {
    // V8 reports `file:line` where line is relative to the compiled body.
    const match = /:(\d+)\s*$/m.exec(String(error.stack || '').split('\n')[0] || '');
    const genLine = match ? Number(match[1]) : null;
    const tplLine = genLine ? createMapper(map, prefixLines)(genLine) : null;
    const columnMatch = new RegExp(`${filename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:(\\d+):(\\d+)`).exec(
      String(error.stack || ''),
    );
    const column = columnMatch ? Number(columnMatch[2]) : null;
    if (tplLine && !column && source) {
      // Approximate: point at the first non-space character of the line.
      const lineStart = lineStarts[tplLine - 1];
      if (lineStart != null) {
        let i = lineStart;
        while (i < source.length && (source[i] === ' ' || source[i] === '\t')) i++;
        return new JhpParseError(error.message, {
          file: filename,
          line: tplLine,
          column: columnOf(lineStarts, i),
          snippet: buildSnippet(source, tplLine, columnOf(lineStarts, i)),
        });
      }
    }
    return new JhpParseError(error.message, {
      file: filename,
      line: tplLine,
      column,
      snippet: tplLine ? buildSnippet(source, tplLine, column) : null,
    });
  };

  let fn;
  let isAsync = false;

  try {
    fn = vm.compileFunction(syncBody, ['__jhp'], {
      filename,
      parsingContext,
    });
  } catch (syncError) {
    if (/await is only valid|await is only allowed|Unexpected reserved word/i.test(String(syncError.message))) {
      try {
        fn = vm.compileFunction(asyncBody, ['__jhp'], {
          filename,
          parsingContext,
        });
        isAsync = true;
      } catch (asyncError) {
        throw fail(asyncError, ASYNC_PREFIX_LINES);
      }
    } else {
      throw fail(syncError, SYNC_PREFIX_LINES);
    }
  }

  const prefixLines = isAsync ? ASYNC_PREFIX_LINES : SYNC_PREFIX_LINES;
  const mapLine = createMapper(map, prefixLines);

  return {
    filename,
    source,
    generated: isAsync ? asyncBody : syncBody,
    segments,
    fn,
    isAsync,
    /**
     * Compiles the same body into another realm.
     *
     * The cache is process wide, a realm is per request, so the cached `fn`
     * cannot be reused across requests without dragging its realm along.
     * Tokenising and code generation are the expensive halves and they stay
     * cached; this only re-parses the generated body.
     *
     * @param {object} [context] realm from createTemplateContext()
     */
    bind(context) {
      return vm.compileFunction(isAsync ? asyncBody : syncBody, ['__jhp'], {
        filename,
        parsingContext: context || defaultContext,
      });
    },
    mapLine,
    lineStarts,
    /** Maps a V8 stack string back to template locations. */
    rewriteStack(stack) {
      if (!stack) return stack;
      return String(stack)
        .split('\n')
        .map((line) => {
          const m = new RegExp(`(${filename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}):(\\d+):(\\d+)`).exec(line);
          if (!m) return line;
          const tpl = mapLine(Number(m[2]));
          return `${m[1]}:${tpl}:${m[3]}`;
        })
        .join('\n');
    },
  };
}

/**
 * Compiled-template cache with mtime based invalidation (PHP opcache-ish).
 */
/**
 * Compiles a source string without involving the template cache.
 *
 * @param {string} source
 * @param {string} filename label used in stack traces
 */
export function compileInline(source, filename = 'Command line code') {
  return compileSource(source, { filename });
}

export class TemplateCache {
  constructor({ enabled = true, validateTimestamps = true } = {}) {
    this.enabled = enabled;
    this.validateTimestamps = validateTimestamps;
    this.entries = new Map();
    this.hits = 0;
    this.misses = 0;
  }

  get(filePath) {
    if (!this.enabled) return this.load(filePath, null);
    const stat = fs.statSync(filePath);
    const cached = this.entries.get(filePath);
    if (
      cached &&
      (!this.validateTimestamps || (cached.mtimeMs === stat.mtimeMs && cached.size === stat.size))
    ) {
      this.hits++;
      return cached;
    }
    this.misses++;
    return this.load(filePath, stat);
  }

  load(filePath, stat) {
    const source = fs.readFileSync(filePath, 'utf8');
    const compiled = compileSource(source, { filename: filePath });
    const entry = {
      ...compiled,
      mtimeMs: stat ? stat.mtimeMs : 0,
      size: stat ? stat.size : 0,
    };
    if (this.enabled) this.entries.set(filePath, entry);
    return entry;
  }

  invalidate(filePath) {
    if (filePath) this.entries.delete(filePath);
    else this.entries.clear();
  }
}

export const defaultCache = new TemplateCache();

/**
 * Resolves an include target the way PHP resolves `include` paths.
 *
 * @param {string} request the file name used in the template
 * @param {{includePath?: string[], baseDir?: string, docRoot?: string}} options
 */
export function resolveTemplatePath(request, options = {}) {
  const candidates = [];

  if (path.isAbsolute(request)) {
    candidates.push(request);
    if (!path.extname(request)) candidates.push(request + '.jhp');
  } else {
    const dirs = [];
    if (options.baseDir) dirs.push(options.baseDir);
    for (const p of options.includePath || []) if (p) dirs.push(p);
    if (options.docRoot) dirs.push(options.docRoot);
    for (const dir of dirs) {
      candidates.push(path.join(dir, request));
      if (!path.extname(request)) candidates.push(path.join(dir, request + '.jhp'));
    }
  }

  for (const candidate of candidates) {
    try {
      const real = fs.realpathSync(candidate);
      if (fs.statSync(real).isFile()) return real;
    } catch {
      /* try next candidate */
    }
  }

  const err = new Error(`Failed opening template '${request}' for inclusion`);
  err.code = 'ENOENT';
  err.searched = candidates;
  throw err;
}
