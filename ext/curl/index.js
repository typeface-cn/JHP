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

/** Default network timeout in seconds (PHP's libcurl default is none). */
const DEFAULT_TIMEOUT = 30;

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
      const init = {
        method: handle.method,
        headers: { ...handle.headers },
        // PHP does not follow redirects unless CURLOPT_FOLLOWLOCATION is set;
        // silently following changed the effective URL and the status code a
        // script observed.
        redirect: handle.options.get(CURLOPT.CURLOPT_FOLLOWLOCATION) ? 'follow' : 'manual',
      };

      const timeout = handle.options.get(CURLOPT.CURLOPT_TIMEOUT);
      const connectTimeout = handle.options.get(CURLOPT.CURLOPT_CONNECTTIMEOUT);
      // A fetch without a signal can hang a single-threaded server forever;
      // PHP's libcurl default is "no timeout", which is not survivable here.
      const seconds = Number(timeout || connectTimeout || DEFAULT_TIMEOUT);
      if (seconds > 0) init.signal = AbortSignal.timeout(seconds * 1000);

      if (handle.body !== null && handle.method !== 'GET' && handle.method !== 'HEAD') {
        if (typeof handle.body === 'string' || Buffer.isBuffer(handle.body)) {
          init.body = handle.body;
        } else {
          init.body = JSON.stringify(handle.body);
          init.headers['Content-Type'] ||= 'application/json';
        }
      }

      const response = await fetch(handle.url, init);
      // `response.text()` decodes UTF-8 and replaces invalid sequences, which
      // corrupts binary payloads (images, archives, protobuf). Read the raw
      // bytes, then decode as UTF-8 only for textual content types.
      const bytes = handle.method === 'HEAD' ? Buffer.alloc(0) : Buffer.from(await response.arrayBuffer());
      const contentType = response.headers.get('content-type') || '';
      const text = decodeBody(bytes, contentType);
      handle.info = {
        http_code: response.status,
        url: response.url,
        total_time: (Date.now() - startedAt) / 1000,
        content_type: contentType,
        size_download: bytes.length,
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
    const response = await fetch(String(url), { headers, signal: AbortSignal.timeout(DEFAULT_TIMEOUT * 1000) });
    const bytes = Buffer.from(await response.arrayBuffer());
    return {
      status: response.status,
      body: decodeBody(bytes, response.headers.get('content-type') || ''),
      headers: Object.fromEntries(response.headers.entries()),
    };
  });

  def('http_post', async (url, data = null, headers = {}) => {
    const init = { method: 'POST', headers: { ...headers } };
    if (typeof data === 'string' || Buffer.isBuffer(data)) {
      init.body = data;
    } else if (data) {
      init.body = JSON.stringify(data);
      init.headers['Content-Type'] ||= 'application/json';
    }
    init.signal = AbortSignal.timeout(DEFAULT_TIMEOUT * 1000);
    const response = await fetch(String(url), init);
    const bytes = Buffer.from(await response.arrayBuffer());
    return {
      status: response.status,
      body: decodeBody(bytes, response.headers.get('content-type') || ''),
      headers: Object.fromEntries(response.headers.entries()),
    };
  });

  def('file_get_contents_async', async (url) => {
    const response = await fetch(String(url), { signal: AbortSignal.timeout(DEFAULT_TIMEOUT * 1000) });
    if (!response.ok) return false;
    const bytes = Buffer.from(await response.arrayBuffer());
    return decodeBody(bytes, response.headers.get('content-type') || '');
  });
}

/**
 * Decodes a raw response body.
 *
 * JHP strings are UTF-16, so arbitrary bytes cannot round-trip through UTF-8
 * decoding. Textual payloads are decoded as UTF-8 (what a script expects);
 * everything else uses latin1, where every byte maps to exactly one code unit
 * and `Buffer.from(text, 'latin1')` restores the original bytes.
 */
function decodeBody(buffer, contentType) {
  const textual =
    !contentType ||
    /^(?:text\/|application\/(?:json|xml|javascript|x-www-form-urlencoded|graphql))/i.test(contentType) ||
    /\+(?:json|xml)\b/i.test(contentType);
  return textual ? buffer.toString('utf8') : buffer.toString('latin1');
}

export const CURLOPT = {};
