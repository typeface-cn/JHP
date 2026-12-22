/**
 * Advisory session locks.
 *
 * PHP serializes requests that share a session id with `flock(LOCK_EX)` around
 * `sess_<id>`, so a read-modify-write from two requests can never interleave.
 * Node has no `flock()`, so the lock is a sibling `sess_<id>.lock` file created
 * with `O_EXCL` (atomic on every supported filesystem); the owner removes it
 * when the session closes.
 *
 * Two situations need care:
 *
 * - A crashed worker leaves a lock behind, so a lock older than `STALE_MS` is
 *   reclaimed.
 * - JHP handles requests on one thread. If the lock is already held *by this
 *   process*, waiting for it would block the very event loop that must release
 *   it, so that case returns `{ self: true }` and the caller proceeds without
 *   serialization (and reports it) instead of deadlocking.
 */

import fs from 'node:fs';

/** Shared cell used to park the thread between attempts. */
const SLEEP = new Int32Array(new SharedArrayBuffer(4));
const STALE_MS = 30_000;

function ownerOf(lockPath) {
  try {
    return String(fs.readFileSync(lockPath, 'utf8')).trim();
  } catch {
    return '';
  }
}

/**
 * Takes the lock, waiting up to `timeoutMs`.
 *
 * @returns {{path: string, fd: number, self?: false}|{path: string, self: true}|null}
 *   the lock, `{self: true}` when this process already owns it, or `null` when
 *   `timeoutMs` elapsed.
 */
export function acquireLock(lockPath, timeoutMs = 10_000) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeSync(fd, String(process.pid));
      } catch {
        /* the owner tag is advisory */
      }
      return { path: lockPath, fd };
    } catch (error) {
      if (error.code !== 'EEXIST') return null;
      if (ownerOf(lockPath) === String(process.pid)) {
        // Same thread would have to release it: never wait, that deadlocks.
        return { path: lockPath, self: true };
      }
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // The owner released the lock between open and stat: retry at once.
        continue;
      }
      if (Date.now() >= deadline) return null;
      Atomics.wait(SLEEP, 0, 0, 5);
    }
  }
}

/** Keeps a long-running request from being mistaken for an abandoned lock. */
export function touchLock(lock) {
  if (!lock || lock.self) return;
  try {
    const now = new Date();
    fs.utimesSync(lock.path, now, now);
  } catch {
    /* the lock is already gone */
  }
}

/** Releases the lock. Safe to call more than once. */
export function releaseLock(lock) {
  if (!lock || lock.self) return;
  try {
    fs.closeSync(lock.fd);
  } catch {
    /* already closed */
  }
  try {
    fs.unlinkSync(lock.path);
  } catch {
    /* already removed */
  }
}
