// One renewal at a time on this machine, across processes: a lock file made with exclusive create.
// Node has no lock of the system's own that ends with its process. So the lock names its holder, the process that made
// it, and a waiting process asks the system whether that process still lives. A lock whose holder is gone was left
// behind, and it is taken over at once. A lock whose holder lives is not taken over because of its age: a process that
// stands still, as after Ctrl-Z or while the machine sleeps, is not gone, and it can have sent the refresh token.
// The holder also touches its lock while it holds it. That decides in 2 cases: a lock that names no holder of this
// machine is left behind by its age, and a holder that lives but did not touch its lock for as long as a waiting
// process watched it is taken as stopped for good, so that an id that another program got cannot hold the lock for ever.
import { mkdir, open, readFile, stat, unlink, utimes } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { look, removeIfLeftBehind, removeSeen } from "../lock.js";
import { SignInStopped } from "./errors.js";

export interface LockTimes {
  /** A lock that names no holder of this machine, and that nobody touched for longer than this, was left behind. */
  leftBehind: number;
  /** How often its holder touches the lock: a third of leftBehind, so that 2 missed touches still keep it. */
  touch: number;
  /** How often a waiting process looks again. */
  retry: number;
  /** A holder that lives and did not touch its lock for this long, while a waiting process watched, stands still for good. */
  stopped: number;
}

/** In milliseconds. A renewal is 2 requests of 120 seconds at most, so a holder that runs touches its lock well within 5 minutes. */
export const LOCK_TIMES: LockTimes = { leftBehind: 30_000, touch: 10_000, retry: 50, stopped: 300_000 };

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;

/** undefined for a file that is not there, and the error itself for any other fault. */
const absent = (error: unknown): undefined => {
  if (codeOf(error) === "ENOENT") return undefined;
  throw error;
};

/** What a lock file says of its holder: the process and the machine. */
const holderText = () => JSON.stringify({ pid: process.pid, host: hostname() });

/**
 * Whether the holder that a lock names is gone or lives, as the system says, or cannot be told: a lock of another
 * machine, one that names no holder, or one that is being written this moment.
 */
async function holderOf(path: string): Promise<"gone" | "lives" | "unknown"> {
  let named: { pid?: unknown; host?: unknown } | null;
  try {
    named = JSON.parse(await readFile(path, "utf8")) as { pid?: unknown; host?: unknown } | null;
  } catch {
    return "unknown";
  }
  const pid = named?.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || named?.host !== hostname()) return "unknown";
  try {
    // Signal 0 sends nothing: it only asks whether the process is there.
    process.kill(pid, 0);
    return "lives";
  } catch (error) {
    // No such process. Any other answer, such as a process of another user, means that it is there.
    return codeOf(error) === "ESRCH" ? "gone" : "lives";
  }
}

/** Takes the lock, waiting while another process holds it, and returns the lock file's identity. */
async function take(path: string, times: LockTimes, stop?: AbortSignal): Promise<bigint> {
  // The lock of a living holder as it was first seen unchanged, and when, on this process's own running clock,
  // which stands still while the machine sleeps, as the holder's does.
  let watched: { ino: bigint; mtimeNs: bigint; since: number } | undefined;
  for (;;) {
    if (stop?.aborted) throw new SignInStopped("stopped");
    try {
      const handle = await open(path, "wx", 0o600);
      try {
        await handle.writeFile(holderText());
        return (await handle.stat({ bigint: true })).ino;
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (codeOf(error) !== "EEXIST") throw error;
    }
    // A lock that was left behind is removed by one process alone, and only while it is still the file that was judged,
    // so that 2 never hold the lock at once: 2 commands that both renew would send one refresh token twice, and the
    // sign in server would end the whole sign in.
    const seen = look(path);
    if (seen === undefined) continue;
    const holder = await holderOf(path);
    if (holder === "gone") {
      if (removeSeen(path, seen, times.leftBehind)) continue;
    } else if (holder === "unknown") {
      if (removeIfLeftBehind(path, times.leftBehind)) continue;
    } else if (watched === undefined || watched.ino !== seen.ino || watched.mtimeNs !== seen.mtimeNs) {
      watched = { ino: seen.ino, mtimeNs: seen.mtimeNs, since: performance.now() };
    } else if (performance.now() - watched.since > times.stopped && removeSeen(path, seen, times.leftBehind)) {
      continue;
    }
    await new Promise(resolve => setTimeout(resolve, times.retry));
  }
}

/** Removes the lock if it is still the file that this process made. */
async function letGo(path: string, mine: bigint): Promise<void> {
  const now = await stat(path, { bigint: true }).catch(absent);
  if (now !== undefined && now.ino === mine) await unlink(path).catch(absent);
}

/**
 * Runs the work while this process alone holds the lock at the path. The work gets a question to ask before a step that
 * cannot be taken back: whether the lock is still the file that this process made.
 */
export async function withLock<T>(path: string, work: (held: () => Promise<boolean>) => Promise<T>, times: LockTimes = LOCK_TIMES, stop?: AbortSignal): Promise<T> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const mine = await take(path, times, stop);
  const held = async () => (await stat(path, { bigint: true }).catch(absent))?.ino === mine;
  const touch = setInterval(() => {
    const now = new Date();
    utimes(path, now, now).catch(() => undefined);
  }, times.touch);
  touch.unref();
  try {
    return await work(held);
  } finally {
    clearInterval(touch);
    await letGo(path, mine);
  }
}
