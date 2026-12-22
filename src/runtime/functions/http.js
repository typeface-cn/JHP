/**
 * HTTP response helpers: headers, cookies, redirects, JSON responses.
 */

import { toStr, toArray, toNum } from '../values.js';

export function install(rt) {
  const def = (name, fn) => rt.define(name, fn);

  def('header', (line, replace = true, responseCode = 0) => {
    rt.header(toStr(line), Boolean(replace), Number(responseCode) || 0);
    return null;
  });

  def('header_remove', (name = null) => {
    rt.header_remove(name);
    return null;
  });

  def('headers_list', () => rt.headers_list());
  def('headers_sent', () => rt.headers_sent());
  def('http_response_code', (code = null) => (code === null ? rt.statusCode : rt.http_response_code(code)));

  def('setcookie', (name, value = '', expires = 0, cookiePath = '/', domain = '', secure = false, httponly = false, options = {}) => {
    const opts = typeof expires === 'object' && expires !== null
      ? {
          expires: 0,
          path: cookiePath,
          domain,
          secure,
          httponly,
          ...expires,
        }
      : { expires, path: cookiePath, domain, secure, httponly, ...options };
    return rt.setcookie(toStr(name), toStr(value), {
      ...opts,
      httponly: Boolean(opts.httponly),
      secure: Boolean(opts.secure),
    });
  });

  def('setrawcookie', (name, value = '', expires = 0, cookiePath = '/', domain = '', secure = false, httponly = false) => {
    rt.setcookie(toStr(name), encodeURIComponent(toStr(value)), {
      expires: Number(expires) || 0,
      path: toStr(cookiePath) || '/',
      domain: toStr(domain),
      secure: Boolean(secure),
      httponly: Boolean(httponly),
    });
    return true;
  });

  def('getallheaders', () => {
    const out = Object.create(null);
    for (const [key, value] of Object.entries(rt.$_SERVER)) {
      if (!key.startsWith('HTTP_')) continue;
      const header = key
        .slice(5)
        .toLowerCase()
        .replace(/(^|-)([a-z])/g, (m, dash, ch) => dash + ch.toUpperCase());
      out[header] = value;
    }
    if (rt.$_SERVER.CONTENT_TYPE) out['Content-Type'] = rt.$_SERVER.CONTENT_TYPE;
    if (rt.$_SERVER.CONTENT_LENGTH) out['Content-Length'] = rt.$_SERVER.CONTENT_LENGTH;
    return out;
  });

  /** Effective environment: request overlay on top of the process env. */
  const readEnv = (name) => {
    const key = toStr(name);
    if (key in rt.env) return rt.env[key] === null ? undefined : rt.env[key];
    return process.env[key];
  };

  def('getenv', (name = null) => {
    if (name === null) {
      const out = { ...process.env };
      for (const [key, value] of Object.entries(rt.env)) {
        if (value === null) delete out[key];
        else out[key] = value;
      }
      return out;
    }
    const value = readEnv(name);
    return value === undefined ? false : value;
  });

  def('putenv', (assignment) => {
    const text = toStr(assignment);
    const eq = text.indexOf('=');
    if (eq === -1) {
      rt.env[text] = null;
      delete rt.$_ENV[text];
      return true;
    }
    const key = text.slice(0, eq);
    const value = text.slice(eq + 1);
    rt.env[key] = value;
    rt.$_ENV[key] = value;
    return true;
  });

  def('getmypid', () => process.pid);

  // ---------------------------------------------------------- convenience

  def('redirect', (url, status = 302) => {
    rt.header(`Location: ${toStr(url)}`);
    rt.http_response_code(toNum(status) || 302);
    return true;
  });

  def('json_response', (data, status = 200, flags = 0) => {
    rt.header('Content-Type: application/json');
    rt.http_response_code(toNum(status) || 200);
    rt.write(rt.functions.get('json_encode')(data, flags));
    return true;
  });

  def('http_response', (data, status = 200, contentType = 'text/plain') => {
    if (contentType) rt.header(`Content-Type: ${contentType}`);
    rt.http_response_code(toNum(status) || 200);
    rt.write(toStr(data));
    return true;
  });
}
