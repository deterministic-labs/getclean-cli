// A lock between processes is a file that one process alone can make, with exclusive create.
// This file has what every such lock needs besides its making: a look at the lock file as it is,
// and the removal of a lock that a stopped process left behind, by one process alone.
import { closeSync, lstatSync, openSync, rmSync, unlinkSync, type BigIntStats } from "node:fs";

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

/** A look at a path itself, never at what a link points to. Nothing there is undefined. */
export const look = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
/** Whether 2 looks saw one file: the same file, not written since. */
export const sameFile = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.mtimeNs === b.mtimeNs;
const olderThan = (stats: BigIntStats, ms: number) => Date.now() - Number(stats.mtimeMs) > ms;

/**
 * Removes a lock that nobody wrote for longer than a given time, which a process left behind when it ended while it held it.
 * Returns true if the lock is gone, so that the caller tries again at once.
 *
 * Several processes can find the same old lock at once, and only one may remove it: a process that removed it by its
 * name after another had done so would remove the new lock of a third. So a process first makes a claim, a file named
 * by the old lock's identity, with exclusive create. Only the process that made the claim removes the lock, and only
 * while the lock is still that same old file.
 */
export function removeIfLeftBehind(lock: string, leftBehindMs: number): boolean {
  try {
    const seen = look(lock);
    if (!seen) return true;
    if (!olderThan(seen, leftBehindMs)) return false;
    return removeSeen(lock, seen, leftBehindMs);
  } catch {
    return false;
  }
}

/**
 * Removes a lock that was seen and judged as left behind, if it is still that same file, by the process that makes the
 * claim alone. Returns true if that lock is gone. A claim that a process left behind is removed after the given time.
 */
export function removeSeen(lock: string, seen: BigIntStats, claimLeftMs: number): boolean {
  try {
    const claim = `${lock}.${seen.ino}.${seen.mtimeNs}`;
    try {
      closeSync(openSync(claim, "wx", 0o600));
    } catch (error) {
      // A process that ended in the middle of a takeover leaves its claim behind. A claim that old is removed too.
      const other = codeOf(error) === "EEXIST" ? look(claim) : undefined;
      if (other && olderThan(other, claimLeftMs)) rmSync(claim, { force: true });
      return false;
    }
    try {
      const now = look(lock);
      if (now && sameFile(now, seen)) unlinkSync(lock);
    } finally {
      rmSync(claim, { force: true });
    }
    return true;
  } catch {
    return false;
  }
}
