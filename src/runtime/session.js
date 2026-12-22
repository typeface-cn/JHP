/**
 * File backed sessions (`session_start()`, `$_SESSION`, `session_regenerate_id()`).
 *
 * Session payloads are stored as JSON documents named `sess_<id>` in
 * `session.save_path`, mirroring PHP's session file layout.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { acquireLock, releaseLock, touchLock } from './session-lock.js';

export class SessionManager {
  constructor(runtime) {
    this.runtime = runtime;
    this.config = runtime.config;
    this.savePath = this.config.sessionSavePath;
    this.name = String(this.config.get('session.name') || 'JHPSESSID');
    this.lifetime = this.config.int('session.gc_maxlifetime') || 1440;
    this.id = null;
    this.data = null;
    this.opened = false;
    this.isNew = false;
    this.destroyed = false;
    this.lock = null;
    this.lockTimeout = this.config.int('jhp.session_lock_timeout') || 10_000;
  }

  ensurePath() {
    try {
      fs.mkdirSync(this.savePath, { recursive: true, mode: 0o700 });
    } catch {
      /* ignore */
    }
  }

  /** Lock path for a session id (`sess_<id>.lock`). */
  lockFor(id) {
    const file = this.fileFor(id);
    return file ? `${file}.lock` : null;
  }

  /**
   * Takes the session lock, replacing any lock held for another id.
   *
   * Failures are not fatal: PHP warns and carries on without serialization when
   * `flock()` fails, and refusing to serve the page would be worse.
   */
  holdLock(id) {
    const next = this.lockFor(id);
    if (this.lock && this.lock.path === next) {
      touchLock(this.lock);
      return;
    }
    this.releaseLock();
    if (!next) return;
    this.lock = acquireLock(next, this.lockTimeout);
    if (this.lock && this.lock.self) {
      // Another request in this process is mid-flight for the same session.
      // JHP serves requests on one thread, so blocking here would deadlock the
      // event loop that must release the lock; proceed and say so.
      this.lock = null;
      this.runtime.warning('session_start(): Another request in this process holds the session lock; continuing unserialized');
      return;
    }
    if (!this.lock) {
      this.runtime.warning(`session_start(): Unable to lock session file ${next} after ${this.lockTimeout}ms`);
    }
  }

  releaseLock() {
    if (!this.lock) return;
    releaseLock(this.lock);
    this.lock = null;
  }

  fileFor(id) {
    if (!/^[A-Za-z0-9,-]{8,128}$/.test(String(id))) return null;
    return path.join(this.savePath, `sess_${id}`);
  }

  read(id) {
    const file = this.fileFor(id);
    if (!file) return null;
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const doc = JSON.parse(raw);
      if (doc && typeof doc === 'object' && doc.data && typeof doc.data === 'object') {
        if (doc.expires && Date.now() > doc.expires) return null;
        return doc.data;
      }
    } catch {
      return null;
    }
    return null;
  }

  write() {
    if (!this.opened || this.destroyed) return;
    const id = this.id;
    const file = this.fileFor(id);
    if (!file) return;
    this.ensurePath();
    const payload = JSON.stringify({
      created: Date.now(),
      expires: this.lifetime > 0 ? Date.now() + this.lifetime * 1000 : 0,
      data: this.data,
    });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, payload, { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* ignore */
      }
    }
    // PHP releases the session lock when the request finishes writing.
    this.releaseLock();
  }

  /** Called by `session_start()`; returns the `$_SESSION` container. */
  start() {
    if (this.opened) return this.data;
    const rt = this.runtime;
    const cookieValue = rt.cookies[this.name];
    let id = cookieValue && /^[A-Za-z0-9,-]{8,128}$/.test(cookieValue) ? cookieValue : null;
    let data = null;

    if (id) {
      // Hold the lock across read .. write so two requests sharing an id cannot
      // interleave their modifications (PHP's flock(LOCK_EX) semantics).
      this.holdLock(id);
      data = this.read(id);
      if (!data) {
        this.releaseLock();
        id = null;
      }
    }

    if (!id) {
      id = this.generateId();
      this.holdLock(id);
      data = Object.create(null);
      this.isNew = true;
    }

    this.id = id;
    this.data = rt.$_SESSION = data;
    this.opened = true;

    rt.setcookie(this.name, id, {
      path: '/',
      httponly: this.config.bool('session.cookie_httponly'),
      samesite: String(this.config.get('session.cookie_samesite') || 'Lax'),
      expires: 0,
    });

    this.maybeGc();
    return data;
  }

  generateId() {
    return crypto.randomBytes(16).toString('hex');
  }

  regenerate(deleteOld = true) {
    if (!this.opened) this.start();
    const old = this.id;
    this.releaseLock();
    this.id = this.generateId();
    this.holdLock(this.id);
    this.isNew = true;
    this.runtime.setcookie(this.name, this.id, {
      path: '/',
      httponly: this.config.bool('session.cookie_httponly'),
      samesite: String(this.config.get('session.cookie_samesite') || 'Lax'),
      expires: 0,
    });
    if (deleteOld && old) {
      try {
        fs.unlinkSync(this.fileFor(old));
      } catch {
        /* ignore */
      }
    }
    this.write();
    return true;
  }

  destroy() {
    this.releaseLock();
    if (this.id) {
      try {
        fs.unlinkSync(this.fileFor(this.id));
      } catch {
        /* ignore */
      }
    }
    this.destroyed = true;
    this.opened = false;
    this.id = null;
    this.data = Object.create(null);
    this.runtime.$_SESSION = this.data;
    return true;
  }

  maybeGc() {
    // 1% chance, like PHP's session.gc_probability
    if (Math.random() > 0.01) return;
    const cutoff = Date.now() - this.lifetime * 1000 * 10;
    try {
      for (const entry of fs.readdirSync(this.savePath)) {
        // Locks and partially written payloads are not session data.
        if (!entry.startsWith('sess_') || /\.(lock|tmp)$/.test(entry)) continue;
        const file = path.join(this.savePath, entry);
        try {
          if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file);
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }
}
