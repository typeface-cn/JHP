/**
 * File backed sessions (`session_start()`, `$_SESSION`, `session_regenerate_id()`).
 *
 * Session payloads are stored as JSON documents named `sess_<id>` in
 * `session.save_path`, mirroring PHP's session file layout.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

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
  }

  ensurePath() {
    try {
      fs.mkdirSync(this.savePath, { recursive: true, mode: 0o700 });
    } catch {
      /* ignore */
    }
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
  }

  /** Called by `session_start()`; returns the `$_SESSION` container. */
  start() {
    if (this.opened) return this.data;
    const rt = this.runtime;
    const cookieValue = rt.cookies[this.name];
    let id = cookieValue && /^[A-Za-z0-9,-]{8,128}$/.test(cookieValue) ? cookieValue : null;
    let data = null;

    if (id) {
      data = this.read(id);
      if (!data) {
        id = null;
      }
    }

    if (!id) {
      id = this.generateId();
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
    this.id = this.generateId();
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
        if (!entry.startsWith('sess_')) continue;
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
