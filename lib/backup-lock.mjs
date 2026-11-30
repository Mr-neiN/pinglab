/**
 * An exclusive lock for a data file, so two PingLab processes cannot read the same version of
 * a file and have the second write wipe out the first one's change.
 *
 * The lock is a file created with O_EXCL, which local filesystems and network shares implement
 * atomically: the create either wins or it does not. The wait is bounded, because a write takes
 * milliseconds and a user should never sit behind a stuck one; when it runs out the caller
 * reports that another action is writing instead of overwriting it.
 *
 * Recovery is based on the owner, not the clock: a lock whose process is alive is never
 * displaced just because the operation took longer than expected. A lock is broken when its
 * recorded owner is provably gone (after a short grace period for the pid to be written), or
 * when an incomplete lock with no readable owner is older than the stale threshold. A real,
 * live owner whose pid was reused indefinitely is an availability problem, not a concurrency
 * problem: the bounded wait reports it, and the lock can be removed by hand.
 */
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";

const sleepCell = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms) => Atomics.wait(sleepCell, 0, 0, ms);

/** A just-created lock may not have its pid in it yet. */
const OWNER_GRACE_MS = 500;

/** True when a pid exists. EPERM means it exists and belongs to someone else. */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/**
 * Read the lock's owner, token and age. A partially written file has no usable owner; that is
 * different from a dead owner, and only that case may fall back to age.
 */
function readLock(file) {
  try {
    const stats = statSync(file);
    const [pidText, token] = String(readFileSync(file, "utf8")).trim().split(/\s+/);
    const pid = Number(pidText);
    return {
      age: Date.now() - stats.mtimeMs,
      owner: Number.isInteger(pid) && pid > 0 ? pid : null,
      token: token || null,
    };
  } catch {
    return null;
  }
}

/**
 * Remove a lock after claiming it by rename. The rename is the arbitration between two
 * waiters: only one can move the file, and the winner deletes what it claimed.
 */
function claimAndRemove(file) {
  const claimed = `${file}.stale-${process.pid}-${Date.now()}-${randomUUID()}`;
  try {
    renameSync(file, claimed);
  } catch {
    return false; // somebody else broke it and holds the new lock
  }
  try {
    rmSync(claimed, { force: true });
  } catch {
    /* a leftover .stale- file is harmless and never read again */
  }
  return true;
}

/**
 * Break a lock only when the system can tell that its owner is gone, or when the lock is an
 * old incomplete file with no owner at all. Age alone never displaces a live process.
 */
function breakAbandoned(file, staleMs) {
  const lock = readLock(file);
  if (!lock) return false; // gone, or still being written: the next attempt settles it

  if (lock.owner === null) {
    // A partially created lock has no owner to ask about; only age can settle it.
    if (lock.age < staleMs) return false;
    return claimAndRemove(file);
  }

  // A live owner may simply be in a slow critical section. Its age is not evidence of death.
  if (alive(lock.owner)) return false;
  if (lock.age < OWNER_GRACE_MS) return false;
  return claimAndRemove(file);
}

/**
 * Take the lock, waiting up to `waitMs`. Returns a release function, or null when the wait ran
 * out - the caller turns that into a sentence rather than writing anyway.
 */
export function acquireLock(file, { waitMs = 5000, staleMs = 30000, pollMs = 20 } = {}) {
  const deadline = Date.now() + Math.max(0, waitMs);
  for (;;) {
    try {
      const token = randomUUID();
      const fd = openSync(file, "wx");
      try {
        writeSync(fd, `${process.pid} ${token}\n`);
      } finally {
        closeSync(fd);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        // Only remove the lock this call still owns. If it was broken and another process
        // took a new lock, the old owner's release must not delete that one.
        const held = readLock(file);
        if (held?.token !== token) return;
        try {
          rmSync(file, { force: true });
        } catch {
          /* already gone */
        }
      };
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
    }
    breakAbandoned(file, staleMs);
    if (Date.now() >= deadline) return null;
    sleep(pollMs);
  }
}
