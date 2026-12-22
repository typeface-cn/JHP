/**
 * JHP extension: `crypto`.
 *
 * `openssl_encrypt()/openssl_decrypt()` compatible-ish helpers built on
 * node:crypto. Supported ciphers: aes-256-gcm, aes-256-cbc, aes-128-cbc,
 * chacha20-poly1305.
 */

import crypto from 'node:crypto';

const CIPHERS = {
  'aes-256-gcm': { algorithm: 'aes-256-gcm', keyLength: 32, ivLength: 12, tag: true },
  'aes-128-gcm': { algorithm: 'aes-128-gcm', keyLength: 16, ivLength: 12, tag: true },
  'aes-256-cbc': { algorithm: 'aes-256-cbc', keyLength: 32, ivLength: 16, tag: false },
  'aes-128-cbc': { algorithm: 'aes-128-cbc', keyLength: 16, ivLength: 16, tag: false },
  'chacha20-poly1305': { algorithm: 'chacha20-poly1305', keyLength: 32, ivLength: 12, tag: true },
};

export function register(rt) {
  const def = (name, fn) => rt.define(name, fn);

  def('openssl_encrypt', (data, method, key, options = 0, iv = '') => {
    const spec = CIPHERS[String(method).toLowerCase()];
    if (!spec) {
      rt.warning(`openssl_encrypt(): Unknown cipher algorithm "${method}"`);
      return false;
    }
    const keyBuffer = alignKey(rt, key, spec.keyLength, 'openssl_encrypt');
    const ivBuffer = iv ? Buffer.from(String(iv), 'latin1').subarray(0, spec.ivLength) : crypto.randomBytes(spec.ivLength);
    if (ivBuffer.length !== spec.ivLength) {
      rt.warning(`openssl_encrypt(): IV is ${ivBuffer.length} bytes, ${spec.ivLength} required`);
      return false;
    }

    const cipher = crypto.createCipheriv(spec.algorithm, keyBuffer, ivBuffer);
    const encrypted = Buffer.concat([cipher.update(String(data), 'utf8'), cipher.final()]);
    const tag = spec.tag ? cipher.getAuthTag() : Buffer.alloc(0);
    return Buffer.concat([ivBuffer, tag, encrypted]).toString('base64');
  });

  def('openssl_decrypt', (data, method, key, options = 0, iv = '') => {
    const spec = CIPHERS[String(method).toLowerCase()];
    if (!spec) return false;
    try {
      const payload = Buffer.from(String(data), 'base64');
      const ivBuffer = iv ? Buffer.from(String(iv), 'latin1') : payload.subarray(0, spec.ivLength);
      const tag = spec.tag ? payload.subarray(spec.ivLength, spec.ivLength + 16) : null;
      const body = payload.subarray(spec.ivLength + (spec.tag ? 16 : 0));
      if (ivBuffer.length !== spec.ivLength) {
        rt.warning(`openssl_decrypt(): IV is ${ivBuffer.length} bytes, ${spec.ivLength} required`);
        return false;
      }
      const keyBuffer = alignKey(rt, key, spec.keyLength, 'openssl_decrypt');
      const decipher = crypto.createDecipheriv(spec.algorithm, keyBuffer, ivBuffer);
      if (tag) decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
    } catch {
      return false;
    }
  });

  def('openssl_random_pseudo_bytes', (length) => crypto.randomBytes(Math.max(1, Number(length) || 1)).toString('latin1'));
  def('openssl_cipher_iv_length', (method) => CIPHERS[String(method).toLowerCase()]?.ivLength ?? false);

  def('hash_pbkdf2', (algorithm, password, salt, iterations = 1000, length = 32, binary = false) => {
    const key = crypto.pbkdf2Sync(String(password), String(salt), Number(iterations) || 1000, Number(length) || 32, normalize(algorithm));
    return binary ? key.toString('latin1') : key.toString('hex');
  });

  def('hash_hkdf', (algorithm, key, length = 32, info = '', salt = '') => {
    const out = crypto.hkdfSync(normalize(algorithm), Buffer.from(String(key)), Buffer.from(String(salt)), Buffer.from(String(info)), Number(length) || 32);
    return Buffer.from(out).toString('hex');
  });

  def('sign_hmac', (algorithm, data, key) => crypto.createHmac(normalize(algorithm), String(key)).update(String(data)).digest('hex'));

  def('constant_time_compare', (a, b) => {
    const left = Buffer.from(String(a));
    const right = Buffer.from(String(b));
    return left.length === right.length && crypto.timingSafeEqual(left, right);
  });

  def('uuid_v4', () => crypto.randomUUID());
  def('base64url_encode', (value) => Buffer.from(String(value), 'utf8').toString('base64url'));
  def('base64url_decode', (value) => Buffer.from(String(value), 'base64url').toString('utf8'));
  def('crypto_available', () => true);
}

/**
 * Fits `key` to the cipher's key length.
 *
 * PHP zero-pads short keys and truncates long ones, so the transformation
 * itself must stay as-is; what used to be wrong was doing it silently, which
 * made two different passwords produce identical ciphertext with no hint at
 * all. Keep the PHP-compatible result, report the adjustment.
 */
function alignKey(rt, key, length, fn) {
  const buffer = Buffer.from(String(key), 'utf8');
  if (buffer.length === length) return buffer;
  rt.warning(
    `${fn}(): key is ${buffer.length} bytes, ${length} required; ` +
      (buffer.length < length ? 'zero-padded' : 'truncated') +
      ' to match the cipher',
  );
  if (buffer.length > length) return buffer.subarray(0, length);
  return Buffer.concat([buffer, Buffer.alloc(length - buffer.length)]);
}

function normalize(algorithm) {
  const name = String(algorithm || 'sha256').toLowerCase().replace(/-/g, '');
  return name === 'sha1' ? 'sha1' : name === 'md5' ? 'md5' : name;
}
