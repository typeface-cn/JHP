/**
 * The JHP request runtime.
 *
 * One Runtime instance == one request (or one CLI execution). It owns the
 * variable frame (`$name`), the superglobals (`$_GET`, `$_POST`, …), the output
 * buffers, response headers, sessions and the function registry that the
 * standard library and extensions populate.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import {
  TemplateCache,
  resolveTemplatePath,
  compileSource,
  compileInline,
  createTemplateContext,
} from '../compiler/compiler.js';
import {
  E,
  parseErrorReporting,
  iniParseBool,
  iniParseBytes,
} from '../config/ini.js';
import { JhpError, JhpFatalError, JhpExit, buildSnippet } from '../errors.js';
import { JHP_VERSION, JHP_VERSION_ID, JHP_MAJOR_VERSION } from '../version.js';
import { toStr, parseQuery, buildQuery, phpType, toBool, toNum } from './values.js';
import { SessionManager } from './session.js';
import { parseMultipart } from './upload.js';

export { JHP_VERSION, JHP_VERSION_ID, JHP_MAJOR_VERSION };

const LN = '\n';

function normalizeHeaders(headers = {}) {
  const out = Object.create(null);
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    out[String(key).toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return out;
}

function headerToServerKey(name) {
  return 'HTTP_' + name.toUpperCase().replace(/-/g, '_');
}

export class Runtime {
  /**
   * @param {import('../config/ini.js').Config} config
   * @param {object} env SAPI environment description
   */
  constructor(config, env = {}) {
    this.config = config;
    this.env = env;
    this.sapi = env.sapi || 'cli';
    this.startedAt = Date.now();
    this.scriptFilename = env.scriptFilename ? path.resolve(env.scriptFilename) : null;
    this.documentRoot = env.documentRoot ? path.resolve(env.documentRoot) : config.docRoot || '';
    this.currentTemplate = null;
    this.templateStack = [];
    this.includedFiles = new Set();
    this.templates =
      env.cache ||
      new TemplateCache({
        enabled: iniParseBool(config.get('opcache.enable')),
        validateTimestamps: iniParseBool(config.get('opcache.validate_timestamps')),
      });

    // One realm per request: globals a template creates stay in this request.
    const realm = createTemplateContext();
    this.context = realm.context;
    this.contextGlobal = realm.global;
    this.boundTemplates = new Map();

    this.functions = new Map();
    this.constants = new Map();
    this.extensions = new Set(['standard']);
    this.shutdownCallbacks = [];
    this.buffers = [{ chunks: [], callback: null, implicit: true, name: 'default' }];
    this.headers = [];
    this.statusCode = 200;
    this.statusText = null;
    this.rawCookies = [];
    this.headersSent = false;
    this.bodyWritten = false;
    this.warnings = [];
    this.adminNotes = [];
    this.exitCode = 0;
    this.finished = false;
    this.stdin = env.stdin || null; // Buffer with raw request body for php://input
    this.wallClockStart = process.hrtime.bigint();

    this.#initRequest(env);
    this.#initFrame();
    this.#initScope();

    this.sessionManager = new SessionManager(this);

    // Default constants that the standard library and templates expect.
    for (const [name, value] of Object.entries(DEFAULT_CONSTANTS)) this.define(name, value);
    // `JHP_SAPI` describes this request, so it cannot live in the shared
    // DEFAULT_CONSTANTS table (which is always built as "cli").
    this.constants.set('JHP_SAPI', this.sapi);
  }

  // ------------------------------------------------------------------ setup

  #initRequest(env) {
    const method = String(env.method || 'GET').toUpperCase();
    const uri = env.uri || env.requestUri || '/';
    const qIndex = uri.indexOf('?');
    const pathname = qIndex === -1 ? uri : uri.slice(0, qIndex);
    const queryString = env.queryString != null ? env.queryString : qIndex === -1 ? '' : uri.slice(qIndex + 1);

    this.method = method;
    this.uri = uri;
    this.pathname = pathname;
    this.queryString = queryString;

    this.$_GET = parseQuery(queryString);
    this.$_POST = Object.create(null);
    this.$_FILES = Object.create(null);
    this.$_COOKIE = Object.create(null);
    this.$_ENV = Object.assign(Object.create(null), process.env);
    // Per-request overlay written by putenv(). Never touch `process.env`:
    // one Runtime per request means a mutation there would leak into every
    // later request served by the same process, and `null` removes a name.
    this.env = Object.create(null);
    this.$_SESSION = Object.create(null);
    this.$_REQUEST = Object.create(null);

    for (const [key, value] of Object.entries(env.cookies || {})) {
      this.$_COOKIE[key] = typeof value === 'string' ? value : String(value);
    }
    this.cookies = this.$_COOKIE;

    this.#parseBody(env);

    const serverVars = this.#buildServerVars(env, pathname, queryString);
    this.$_SERVER = serverVars;

    // request_order defaults to "GP" in PHP: cookies are *not* part of
    // `$_REQUEST`, and letting them in would let a cookie shadow a POST field.
    Object.assign(this.$_REQUEST, this.$_GET, this.$_POST);
  }

  #parseBody(env) {
    const body = env.body;
    if (!body || !body.length) return;
    const headers = normalizeHeaders(env.headers);
    const contentType = headers['content-type'] || '';
    const maxPost = this.config.bytes('post_max_size');
    if (maxPost && body.length > maxPost) {
      this.warning(
        `POST Content-Length of ${body.length} bytes exceeds the limit of ${maxPost} bytes in Unknown on line 0`,
        { level: E.E_WARNING },
      );
      return;
    }

    if (/^application\/x-www-form-urlencoded/i.test(contentType)) {
      Object.assign(this.$_POST, parseQuery(body.toString('utf8')));
    } else if (/^multipart\/form-data/i.test(contentType)) {
      const { fields, files } = parseMultipart(body, contentType, {
        tmpDir: this.config.uploadTmpDir,
      });
      Object.assign(this.$_POST, fields);
      Object.assign(this.$_FILES, files);
    } else if (/^application\/json/i.test(contentType) && body.length) {
      try {
        this.jsonBody = JSON.parse(body.toString('utf8'));
      } catch {
        this.jsonBody = null;
      }
    }
  }

  #buildServerVars(env, pathname, queryString) {
    const headers = normalizeHeaders(env.headers);
    const vars = Object.create(null);

    vars.SERVER_SOFTWARE = env.serverSoftware || `JHP/${JHP_VERSION}`;
    vars.SERVER_NAME = env.serverName || 'localhost';
    vars.SERVER_PORT = String(env.serverPort || (env.https ? 443 : 80));
    vars.SERVER_ADDR = env.serverAddr || '127.0.0.1';
    vars.SERVER_PROTOCOL = env.protocol || 'HTTP/1.1';
    vars.REQUEST_METHOD = this.method;
    vars.REQUEST_URI = this.uri;
    vars.QUERY_STRING = queryString || '';
    vars.DOCUMENT_ROOT = this.documentRoot || '';
    vars.GATEWAY_INTERFACE = 'CGI/1.1';
    vars.REQUEST_TIME = Math.floor(this.startedAt / 1000);
    vars.REQUEST_TIME_FLOAT = this.startedAt / 1000;
    vars.SCRIPT_FILENAME = this.scriptFilename || '';
    vars.SCRIPT_NAME = env.scriptName || pathname;
    vars.PHP_SELF = env.scriptName || pathname;
    vars.JHP_SELF = env.scriptName || pathname;
    vars.PATH_INFO = env.pathInfo || '';
    vars.REMOTE_ADDR = env.remoteAddr || '127.0.0.1';
    vars.REMOTE_PORT = String(env.remotePort || 0);
    vars.HTTPS = env.https ? 'on' : '';
    vars.CONTENT_TYPE = headers['content-type'] || '';
    vars.CONTENT_LENGTH = headers['content-length'] || '';
    vars.JHP_SAPI = this.sapi;

    for (const [name, value] of Object.entries(headers)) {
      vars[headerToServerKey(name)] = value;
    }

    if (this.sapi === 'cli') {
      const argv = env.argv || [];
      vars.argv = argv;
      vars.argc = argv.length;
    }

    return vars;
  }

  #initFrame() {
    const frame = Object.create(null);
    frame.$GLOBALS = frame;
    frame.$_GET = this.$_GET;
    frame.$_POST = this.$_POST;
    frame.$_FILES = this.$_FILES;
    frame.$_COOKIE = this.$_COOKIE;
    frame.$_SERVER = this.$_SERVER;
    frame.$_ENV = this.$_ENV;
    frame.$_REQUEST = this.$_REQUEST;
    frame.$_SESSION = this.$_SESSION;
    if (this.sapi === 'cli') {
      // PHP exposes the argument vector as `$argv` / `$argc` in CLI scripts.
      const argv = this.env.argv || [];
      frame.$argv = argv;
      frame.$argc = argv.length;
    }
    this.frame = frame;
  }

  #initScope() {
    const rt = this;
    const handler = {
      has() {
        return true;
      },
      get(target, key) {
        if (key === '__jhp') return rt;
        // Superglobals live on the Runtime, not on the frame: `session_start()`
        // swaps `$_SESSION` for a fresh container after the frame was built.
        if (typeof key === 'string' && key.startsWith('$_') && key in rt) return rt[key];
        if (typeof key === 'symbol' || key === 'then') {
          // `then` must stay undefined so templates are not treated as thenables.
          if (key === 'then') return undefined;
          return undefined;
        }
        if (key in target) return target[key];
        const fn = rt.functions.get(key);
        if (fn !== undefined) return fn;
        if (rt.constants.has(key)) return rt.constants.get(key);
        return rt.contextGlobal[key];
      },
      set(target, key, value) {
        if (typeof key === 'symbol') return true;
        target[key] = value;
        return true;
      },
      deleteProperty(target, key) {
        delete target[key];
        return true;
      },
    };
    this.scope = new Proxy(this.frame, handler);
  }

  // ------------------------------------------------------------- execution

  /**
   * Runs the script for this request (auto_prepend_file -> script -> auto_append_file).
   */
  async run() {
    const prepend = this.config.get('auto_prepend_file');
    if (prepend) {
      const file = this.resolvePath(prepend);
      if (file) await this.executeFile(file);
    }

    if (this.scriptFilename) {
      if (!fs.existsSync(this.scriptFilename)) {
        const missing = new JhpFatalError(
          `Primary script unknown: ${this.scriptFilename}`,
          { file: this.scriptFilename, line: 0 },
        );
        missing.notFound = true;
        throw missing;
      }
      await this.executeFile(this.scriptFilename);
    }

    const append = this.config.get('auto_append_file');
    if (append) {
      const file = this.resolvePath(append);
      if (file) await this.executeFile(file);
    }
  }

  /** Compiles and runs a source string as a template. */
  async executeSource(source, filename = 'Command line code') {
    const compiled = compileInline(source, filename);
    return this.runCompiled(compiled);
  }

  async executeFile(filePath) {
    const compiled = this.templates.get(path.resolve(filePath));
    return this.runCompiled(compiled);
  }

  /**
   * Returns the template function bound to this request's realm.
   *
   * The compiled cache is shared by the whole process; the realm is not. Binding
   * per request keeps `globalThis` isolated between requests and between the
   * worker threads of a host that embeds several isolates.
   */
  templateFunction(compiled) {
    let fn = this.boundTemplates.get(compiled);
    if (fn === undefined) {
      fn = typeof compiled.bind === 'function' ? compiled.bind(this.context) : compiled.fn;
      this.boundTemplates.set(compiled, fn);
    }
    return fn;
  }

  async runCompiled(compiled) {
    const prevTemplate = this.currentTemplate;
    this.currentTemplate = compiled;
    this.templateStack.push(compiled.filename);
    try {
      let result = this.templateFunction(compiled)(this);
      if (result && typeof result.then === 'function') result = await result;
      return result;
    } catch (error) {
      throw this.decorateError(error, compiled);
    } finally {
      this.currentTemplate = prevTemplate;
      this.templateStack.pop();
    }
  }

  /**
   * Adds template location information to errors and maps V8 stack frames.
   */
  decorateError(error, compiled) {
    if (error instanceof JhpExit) return error;
    if (error instanceof JhpError) {
      if (!error.trace) error.trace = compiled.rewriteStack(error.stack);
      return error;
    }

    const stack = compiled.rewriteStack(error.stack);
    const location = locateInStack(stack, compiled.filename);
    const line = location?.line || null;
    const wrapped = new JhpFatalError(error.message, {
      file: compiled.filename,
      line,
      trace: stack,
      snippet: line && compiled.source ? buildSnippet(compiled.source, line, location?.column) : null,
      context: { version: JHP_VERSION },
    });
    wrapped.cause = error;
    wrapped.code = error.code;
    return wrapped;
  }

  // ---------------------------------------------------------------- output

  /** `echo` / `<?js= … js?>` target. */
  echo(...values) {
    for (const value of values) this.write(toStr(value));
  }

  write(text) {
    if (text === '') return;
    const buffer = this.buffers[this.buffers.length - 1];
    buffer.chunks.push(text);
  }

  /** Raw write used by `print`/`printf` and the SAPI layer. */
  writeRaw(text) {
    this.write(String(text));
  }

  get currentBuffer() {
    return this.buffers[this.buffers.length - 1];
  }

  get bufferedOutput() {
    return this.buffers[0].chunks.join('');
  }

  ob_start(callback = null) {
    this.buffers.push({ chunks: [], callback, implicit: false, name: 'ob_' + this.buffers.length });
    return true;
  }

  ob_get_level() {
    return this.buffers.length;
  }

  ob_get_contents() {
    return this.currentBuffer.chunks.join('');
  }

  ob_get_clean() {
    if (this.buffers.length <= 1) return false;
    const buffer = this.buffers.pop();
    return buffer.chunks.join('');
  }

  ob_end_clean() {
    if (this.buffers.length <= 1) return false;
    this.buffers.pop();
    return true;
  }

  ob_end_flush() {
    if (this.buffers.length <= 1) return false;
    const buffer = this.buffers.pop();
    let content = buffer.chunks.join('');
    if (typeof buffer.callback === 'function') {
      const replaced = buffer.callback(content, 8 /* PHP_OUTPUT_HANDLER_FINAL */);
      if (typeof replaced === 'string') content = replaced;
    }
    this.write(content);
    return true;
  }

  ob_flush() {
    if (this.buffers.length <= 1) return false;
    const buffer = this.currentBuffer;
    const content = buffer.chunks.join('');
    buffer.chunks = [];
    this.buffers.pop();
    this.write(content);
    this.buffers.push(buffer);
    return true;
  }

  ob_clean() {
    this.currentBuffer.chunks = [];
    return true;
  }

  ob_get_flush() {
    if (this.buffers.length <= 1) return false;
    const content = this.ob_get_clean();
    this.write(content);
    return content;
  }

  flush() {
    return true;
  }

  // --------------------------------------------------------------- headers

  header(headerLine, replace = true, responseCode = 0) {
    if (this.headersSent) {
      this.warning('Cannot modify header information - headers already sent');
      return;
    }
    const raw = String(headerLine);

    if (/^HTTP\//i.test(raw)) {
      const m = /^HTTP\/[\d.]+\s+(\d{3})\s*(.*)$/i.exec(raw);
      if (m) {
        this.statusCode = Number(m[1]);
        this.statusText = m[2] || null;
      }
      return;
    }

    // A header value must not contain CR/LF: the CGI/FastCGI serializers join
    // headers with "\r\n", so `header('Location: ' . $_GET['next'])` with a
    // crafted `next` used to inject extra response headers (PHP rejects this
    // since 5.1.2 with "Header may not contain more than a single header").
    if (/[\r\n\0]/.test(raw)) {
      this.warning('header(): Header may not contain more than a single header, new line detected');
      return;
    }

    const colon = raw.indexOf(':');
    if (colon === -1) return;
    const name = raw.slice(0, colon).trim();
    const value = raw.slice(colon + 1).trim();
    if (name === '') {
      this.warning('header(): Empty header name');
      return;
    }

    if (/^location$/i.test(name) && this.statusCode === 200) {
      this.statusCode = 302;
      this.statusText = 'Found';
    }
    if (/^content-type$/i.test(name) && /^text\//i.test(value) && !/charset=/i.test(value)) {
      this.headers.push({ name, value: `${value}; charset=${this.config.charset}`, replace });
      return;
    }

    this.headers.push({ name, value, replace });
    if (responseCode) this.statusCode = Number(responseCode);
  }

  header_remove(name) {
    if (name == null) {
      this.headers = [];
      return;
    }
    const lower = String(name).toLowerCase();
    this.headers = this.headers.filter((h) => h.name.toLowerCase() !== lower);
  }

  headers_list() {
    return this.headers.map((h) => `${h.name}: ${h.value}`);
  }

  headers_sent() {
    return this.headersSent;
  }

  http_response_code(code) {
    if (code === undefined) return this.statusCode;
    const n = Number(code);
    if (n >= 100 && n <= 599) {
      this.statusCode = n;
      this.statusText = null;
    }
    return this.statusCode;
  }

  setcookie(name, value = '', options = {}) {
    const opts = typeof options === 'number' ? { expires: options } : options || {};
    // Attributes are concatenated into one Set-Cookie line, so the same CRLF
    // rule as `header()` applies to every attribute.
    const unsafe = /[\r\n\0]/;
    for (const attr of [name, opts.path, opts.domain, opts.samesite]) {
      if (attr !== undefined && attr !== null && unsafe.test(String(attr))) {
        this.warning('setcookie(): Cookie names and attributes may not contain control characters');
        return false;
      }
    }
    const parts = [`${name}=${encodeURIComponent(String(value))}`];
    if (opts.expires) {
      const expires = opts.expires < 0 ? new Date(0) : new Date(opts.expires * 1000);
      parts.push(`Expires=${expires.toUTCString()}`);
      parts.push(`Max-Age=${Math.max(0, Math.floor(opts.expires - Date.now() / 1000))}`);
    }
    if (opts.path !== undefined) parts.push(`Path=${opts.path || '/'}`);
    if (opts.domain) parts.push(`Domain=${opts.domain}`);
    if (opts.secure) parts.push('Secure');
    if (opts.httponly) parts.push('HttpOnly');
    if (opts.samesite) parts.push(`SameSite=${opts.samesite}`);
    this.rawCookies.push(parts.join('; '));
    return true;
  }

  /** Removes an already queued Set-Cookie header. */
  clear_cookie(name) {
    this.rawCookies = this.rawCookies.filter((c) => !c.startsWith(`${name}=`));
  }

  // ------------------------------------------------------------------ paths

  resolvePath(request, { baseDir } = {}) {
    try {
      return resolveTemplatePath(String(request), {
        baseDir: baseDir || (this.currentTemplate ? path.dirname(this.currentTemplate.filename) : process.cwd()),
        includePath: this.config.includePath,
        docRoot: this.documentRoot,
      });
    } catch {
      return null;
    }
  }

  // --------------------------------------------------------------- includes

  /**
   * PHP-style `include`. Included templates share the request variable frame.
   */
  include(request, { once = false, required = false, async: asyncInclude = false } = {}) {
    const file = this.resolvePath(request);
    if (!file) {
      const message = `${required ? 'require' : 'include'}(${request}): Failed to open stream: No such file or directory`;
      if (required) throw new JhpFatalError(message);
      this.warning(message);
      return false;
    }
    if (once && this.includedFiles.has(file)) return true;
    this.includedFiles.add(file);

    const compiled = this.templates.get(file);
    if (compiled.isAsync && !asyncInclude) {
      throw new JhpFatalError(
        `Template '${request}' uses top-level await; use "await includeAsync('${request}')" instead of include().`,
        { file: compiled.filename },
      );
    }

    const prevTemplate = this.currentTemplate;
    this.currentTemplate = compiled;
    try {
      // Bind through `templateFunction` so the included template runs inside
      // *this* request's realm. Calling `compiled.fn(this)` would evaluate its
      // literals (objects, regexps, functions) against the module-level shared
      // context, leaking prototypes between requests.
      const result = this.templateFunction(compiled)(this);
      if (result && typeof result.then === 'function') {
        // The caller asked for a synchronous include but the template is async.
        throw new JhpFatalError(`Template '${request}' is asynchronous`, { file: compiled.filename });
      }
      return result === undefined ? 1 : result;
    } catch (error) {
      throw this.decorateError(error, compiled);
    } finally {
      this.currentTemplate = prevTemplate;
    }
  }

  async includeAsync(request, options = {}) {
    const file = this.resolvePath(request);
    if (!file) {
      const message = `${options.required ? 'require' : 'include'}(${request}): Failed to open stream: No such file or directory`;
      if (options.required) throw new JhpFatalError(message);
      this.warning(message);
      return false;
    }
    if (options.once && this.includedFiles.has(file)) return true;
    this.includedFiles.add(file);
    return this.executeFile(file);
  }

  /** Captures a template into a string: `$html = render('card.jhp', ['user' => $user])`. */
  render(request, data = {}) {
    const saved = new Map();
    const assign = (key, value) => {
      const name = key.startsWith('$') ? key : '$' + key;
      if (!saved.has(name)) saved.set(name, this.frame[name]);
      this.frame[name] = value;
    };

    for (const [key, value] of Object.entries(data || {})) assign(key, value);

    this.ob_start();
    try {
      this.include(request, { required: true });
      return this.ob_get_clean();
    } catch (error) {
      this.ob_end_clean();
      throw error;
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete this.frame[name];
        else this.frame[name] = value;
      }
    }
  }

  // ------------------------------------------------------------- functions

  define(name, fn) {
    if (typeof fn === 'function') {
      this.functions.set(name, fn);
      return fn;
    }
    // Constant definition.
    this.constants.set(name, fn);
    return fn;
  }

  defineFunction(name, fn) {
    return this.define(name, fn);
  }

  call(name, ...args) {
    const fn = this.functions.get(name);
    if (!fn) throw new JhpFatalError(`Call to undefined function ${name}()`);
    return fn(...args);
  }

  // --------------------------------------------------------------- sessions

  session_start() {
    this.sessionManager.start();
    return true;
  }

  session_id(id) {
    if (id === undefined) return this.sessionManager.id || '';
    this.sessionManager.id = String(id);
    this.sessionManager.opened = false;
    return this.sessionManager.id;
  }

  session_regenerate_id(deleteOld = true) {
    return this.sessionManager.regenerate(deleteOld);
  }

  session_destroy() {
    return this.sessionManager.destroy();
  }

  session_write_close() {
    this.sessionManager.write();
    this.sessionManager.opened = false;
    return true;
  }

  session_status() {
    if (!this.sessionManager.opened) return 1; // PHP_SESSION_NONE
    return 2; // PHP_SESSION_ACTIVE
  }

  // ----------------------------------------------------------------- errors

  error_reporting() {
    return parseErrorReporting(this.config.get('error_reporting'));
  }

  /**
   * Emits a PHP-style warning / notice into the output stream and the log.
   */
  warning(message, options = {}) {
    const level = options.level || E.E_WARNING;
    const kind = level === E.E_NOTICE ? 'Notice' : level === E.E_DEPRECATED ? 'Deprecated' : 'Warning';
    const location = this.#locate(options);
    const entry = { level, kind, message, file: location.file, line: location.line };
    this.warnings.push(entry);

    if (this.error_reporting() & level) {
      if (this.config.bool('display_errors')) {
        // PHP prints "in Unknown on line 0" when a warning has no template position.
        const file = location.file || 'Unknown';
        const line = location.file ? location.line || 0 : 0;
        const text = `${kind}: ${message} in ${file} on line ${line}`;
        if (this.sapi === 'cli') this.write(`${LN}${text}${LN}`);
        else this.write(`<br />${LN}<b>${kind}</b>:  ${escapeHtml(message)} in <b>${escapeHtml(file)}</b> on line <b>${line}</b><br />${LN}`);
      }
    }
    if (this.config.bool('log_errors') && !this.config.bool('display_errors')) {
      this.log(`${kind}: ${message} in ${location.file || 'Unknown'} on line ${location.file ? location.line || 0 : 0}`);
    }
    return entry;
  }

  notice(message, options = {}) {
    return this.warning(message, { ...options, level: E.E_NOTICE });
  }

  deprecated(message, options = {}) {
    return this.warning(message, { ...options, level: E.E_DEPRECATED });
  }

  fatal(message, options = {}) {
    const location = this.#locate(options);
    throw new JhpFatalError(
      message,
      {
        file: location.file,
        line: location.line,
        trace: options.trace,
        snippet: this.currentTemplate?.source && location.line
          ? buildSnippet(this.currentTemplate.source, location.line)
          : null,
        context: { version: JHP_VERSION },
      },
    );
  }

  #locate(options = {}) {
    if (options.file) return { file: options.file, line: options.line || null };
    const stack = new Error().stack || '';
    if (this.currentTemplate) {
      const hit = locateInStack(this.currentTemplate.rewriteStack(stack), this.currentTemplate.filename);
      if (hit) return hit;
      return { file: this.currentTemplate.filename, line: null };
    }
    return { file: null, line: null };
  }

  log(message) {
    const line = `[JHP] ${message}`;
    if (typeof this.env.log === 'function') {
      this.env.log(line);
      return;
    }
    const target = this.config.get('error_log');
    if (target && target !== 'syslog') {
      try {
        fs.appendFileSync(target, `[${new Date().toISOString()}] ${message}\n`);
        return;
      } catch {
        /* fall through */
      }
    }
    process.stderr.write(line + '\n');
  }

  ini_get(name) {
    const value = this.config.get(name);
    if (Array.isArray(value)) return value.join(',');
    return value == null ? '' : String(value);
  }

  ini_set(name, value) {
    const previous = this.ini_get(name);
    this.config.set(name, value);
    return previous;
  }

  // --------------------------------------------------------------- response

  /**
   * Final response: status, headers, cookies and the flushed body.
   */
  getResponse() {
    const headers = [];
    const seen = new Map();
    for (const h of this.headers) {
      const lower = h.name.toLowerCase();
      if (h.replace && seen.has(lower)) {
        headers[seen.get(lower)] = { name: h.name, value: h.value };
      } else {
        seen.set(lower, headers.length);
        headers.push({ name: h.name, value: h.value });
      }
    }

    const hasContentType = headers.some((h) => h.name.toLowerCase() === 'content-type');
    if (!hasContentType) headers.push({ name: 'Content-Type', value: `text/html; charset=${this.config.charset}` });
    if (this.config.bool('expose_jhp') && !headers.some((h) => h.name.toLowerCase() === 'x-powered-by')) {
      headers.push({ name: 'X-Powered-By', value: `JHP/${JHP_VERSION}` });
    }

    return {
      statusCode: this.statusCode,
      statusText: this.statusText,
      headers,
      cookies: this.rawCookies.slice(),
      body: this.bufferedOutput,
    };
  }

  /** Runs end-of-request work (sessions, buffers). */
  shutdown() {
    if (this.finished) return this.getResponse();
    this.finished = true;
    try {
      while (this.buffers.length > 1) this.ob_end_flush();
    } catch {
      /* ignore */
    }
    for (const callback of this.shutdownCallbacks) {
      try {
        callback();
      } catch (error) {
        this.log(`shutdown function failed: ${error.message}`);
      }
    }
    try {
      this.sessionManager.write();
    } catch {
      /* ignore */
    }
    this.headersSent = true;
    return this.getResponse();
  }

  elapsedMs() {
    return Number(process.hrtime.bigint() - this.wallClockStart) / 1e6;
  }

  // ---------------------------------------------------------------- helpers

  get json() {
    return this.jsonBody ?? null;
  }

  /** Convenience wrappers used by stdlib modules. */
  static get VERSION() {
    return JHP_VERSION;
  }
}

export const DEFAULT_CONSTANTS = {
  E_ERROR: E.E_ERROR,
  E_WARNING: E.E_WARNING,
  E_PARSE: E.E_PARSE,
  E_NOTICE: E.E_NOTICE,
  E_DEPRECATED: E.E_DEPRECATED,
  E_USER_ERROR: E.E_USER_ERROR,
  E_USER_WARNING: E.E_USER_WARNING,
  E_USER_NOTICE: E.E_USER_NOTICE,
  E_ALL: E.E_ALL,
  JHP_VERSION,
  JHP_VERSION_ID,
  JHP_OS: os.platform(),
  JHP_EOL: os.EOL,
  PHP_EOL: '\n',
  PATH_SEPARATOR: ':',
  DIRECTORY_SEPARATOR: path.sep,
  JHP_SAPI: 'cli',
  M_PI: Math.PI,
  M_E: Math.E,
  NAN: NaN,
  INF: Infinity,
  SORT_REGULAR: 0,
  SORT_NUMERIC: 1,
  SORT_STRING: 2,
  SORT_DESC: 3,
  SORT_ASC: 4,
  COUNT_NORMAL: 0,
  COUNT_RECURSIVE: 1,
  ENT_QUOTES: 3,
  ENT_COMPAT: 2,
  ENT_NOQUOTES: 0,
  ENT_HTML5: 48,
  ENT_SUBSTITUTE: 8,
  JSON_HEX_TAG: 1,
  JSON_HEX_AMP: 2,
  JSON_HEX_APOS: 4,
  JSON_HEX_QUOT: 8,
  JSON_PRETTY_PRINT: 128,
  JSON_UNESCAPED_SLASHES: 64,
  JSON_UNESCAPED_UNICODE: 256,
  JSON_THROW_ON_ERROR: 4194304,
  STR_PAD_RIGHT: 1,
  STR_PAD_LEFT: 0,
  STR_PAD_BOTH: 2,
  ARRAY_FILTER_USE_KEY: 2,
  ARRAY_FILTER_USE_BOTH: 1,
  PREG_PATTERN_ORDER: 1,
  PREG_SET_ORDER: 2,
  PREG_OFFSET_CAPTURE: 256,
  PREG_SPLIT_NO_EMPTY: 1,
  PREG_SPLIT_DELIM_CAPTURE: 2,
};

/** Extracts `file:line:column` for a template from a V8 stack trace. */
export function locateInStack(stack, filename) {
  if (!stack) return null;
  const escaped = filename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${escaped}:(\\d+):(\\d+)`).exec(stack);
  if (!match) return null;
  return { file: filename, line: Number(match[1]), column: Number(match[2]) };
}

function escapeHtml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export { toStr, buildQuery, phpType, toBool, toNum };
