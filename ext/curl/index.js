/**
 * JHP extension: `curl` — HTTP client.
 *
 * PHP's curl_exec() is blocking; in JHP the fetch API is asynchronous, so these
 * functions return Promises and are written with `await`:
 *
 *   <?js
 *     $ch = curl_init("https://example.com");
 *     curl_setopt($ch, CURLOPT_TIMEOUT, 5);
 *     $body = await curl_exec($ch);
 *   js?>
 *
 * Templates that use `await` at top level are compiled in async mode, which is
 * fully supported by every SAPI.
 */

export function register(rt) {
  const def = (name, fn) => rt.define(name, fn);

  const CURLOPT = {
    CURLOPT_URL: 10002,
    CURLOPT_RETURNTRANSFER: 19913,
    CURLOPT_POST: 47,
    CURLOPT_POSTFIELDS: 10015,
    CURLOPT_HTTPHEADER: 10023,
    CURLOPT_TIMEOUT: 13,
    CURLOPT_CONNECTTIMEOUT: 78,
    CURLOPT_FOLLOWLOCATION: 52,
    CURLOPT_CUSTOMREQUEST: 10036,
    CURLOPT_USERAGENT: 10018,
    CURLOPT_NOBODY: 44,
    CURLOPT_HTTPGET: 80,
  };
  for (const [key, value] of Object.entries(CURLOPT)) def(key, value);

  class CurlHandle {
    constructor(url = '') {
      this.url = url;
      this.options = new Map();
      this.method = 'GET';
      this.headers = {};
      this.body = null;
      this.info = { http_code: 0, total_time: 0, url };
      this.error = '';
    }
  }

  def('curl_init', (url = '') => new CurlHandle(String(url)));

  def('curl_setopt', (handle, option, value) => {
    if (!(handle instanceof CurlHandle)) return false;
    handle.options.set(option, value);
    switch (option) {
      case CURLOPT.CURLOPT_URL:
        handle.url = String(value);
        break;
      case CURLOPT.CURLOPT_POST:
        if (value) handle.method = 'POST';
        break;
      case CURLOPT.CURLOPT_HTTPGET:
        if (value) handle.method = 'GET';
        break;
      case CURLOPT.CURLOPT_NOBODY:
        if (value) handle.method = 'HEAD';
        break;
      case CURLOPT.CURLOPT_CUSTOMREQUEST:
        handle.method = String(value).toUpperCase();
        break;
      case CURLOPT.CURLOPT_POSTFIELDS:
        handle.body = value;
        if (handle.method === 'GET') handle.method = 'POST';
        break;
      case CURLOPT.CURLOPT_HTTPHEADER:
        for (const line of Array.isArray(value) ? value : [value]) {
          const index = String(line).indexOf(':');
          if (index > 0) handle.headers[String(line).slice(0, index).trim()] = String(line).slice(index + 1).trim();
        }
        break;
      case CURLOPT.CURLOPT_USERAGENT:
        handle.headers['User-Agent'] = String(value);
        break;
      default:
        break;
    }
    return true;
  });

  def('curl_setopt_array', (handle, options) => {
    for (const [key, value] of Object.entries(options || {})) {
      rt.functions.get('curl_setopt')(handle, Number(key), value);
    }
    return true;
  });

  def('curl_exec', async (handle) => {
    if (!(handle instanceof CurlHandle)) return false;
    const startedAt = Date.now();
    try {
      const init = { method: handle.method, headers: { ...handle.headers }, redirect: 'follow' };

      const timeout = handle.options.get(CURLOPT.CURLOPT_TIMEOUT);
      if (timeout) init.signal = AbortSignal.timeout(Number(timeout) * 1000);

      if (handle.body !== null && handle.method !== 'GET' && handle.method !== 'HEAD') {
        if (typeof handle.body === 'string' || Buffer.isBuffer(handle.body)) {
          init.body = handle.body;
        } else {
          init.body = JSON.stringify(handle.body);
          init.headers['Content-Type'] ||= 'application/json';
        }
      }

      const response = await fetch(handle.url, init);
      const text = handle.method === 'HEAD' ? '' : await response.text();
      handle.info = {
        http_code: response.status,
        url: response.url,
        total_time: (Date.now() - startedAt) / 1000,
        content_type: response.headers.get('content-type') || '',
        size_download: Buffer.byteLength(text),
      };
      handle.responseHeaders = Object.fromEntries(response.headers.entries());
      return text;
    } catch (error) {
      handle.error = error.message;
      handle.info = { ...handle.info, total_time: (Date.now() - startedAt) / 1000, http_code: 0 };
      return false;
    }
  });

  def('curl_getinfo', (handle, option = null) => {
    if (!(handle instanceof CurlHandle)) return false;
    return option === null ? { ...handle.info } : handle.info[option] ?? null;
  });

  def('curl_error', (handle) => (handle instanceof CurlHandle ? handle.error : ''));
  def('curl_errno', (handle) => (handle instanceof CurlHandle && handle.error ? 1 : 0));
  def('curl_close', () => true);
  def('curl_reset', (handle) => {
    if (handle instanceof CurlHandle) {
      handle.options.clear();
      handle.headers = {};
      handle.body = null;
      handle.method = 'GET';
    }
    return true;
  });

  // ------------------------------------------------------------- helpers

  def('http_get', async (url, headers = {}) => {
    const response = await fetch(String(url), { headers });
    const body = await response.text();
    return { status: response.status, body, headers: Object.fromEntries(response.headers.entries()) };
  });

  def('http_post', async (url, data = null, headers = {}) => {
    const init = { method: 'POST', headers: { ...headers } };
    if (typeof data === 'string' || Buffer.isBuffer(data)) {
      init.body = data;
    } else if (data) {
      init.body = JSON.stringify(data);
      init.headers['Content-Type'] ||= 'application/json';
    }
    const response = await fetch(String(url), init);
    const body = await response.text();
    return { status: response.status, body, headers: Object.fromEntries(response.headers.entries()) };
  });

  def('file_get_contents_async', async (url) => {
    const response = await fetch(String(url));
    if (!response.ok) return false;
    return response.text();
  });
}

export const CURLOPT = {};
