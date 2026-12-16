// The key of a charged call, kept in a file until the call's response has arrived.
//
// The API answers a key that it knows, with the same request, by its first response, for 24 hours, and charges once.
// A command is a new process each time, so a key that lived in memory alone would be lost when a shell ends a command
// after its time limit, and the same command run again would be charged again. So before a charged call goes out, its
// key is written into a small file under a digest of the call, and when the response has arrived the entry is removed.
// The same command, run again while the first runs or after it ended without a response, finds the entry and sends the
// same key.
//
// The file holds for each call one digest, one key and one time: no address, no text of a field, no credential.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync, type BigIntStats } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { oneForm, type FileValue } from "./form.js";
import { look, removeIfLeftBehind, sameFile } from "./lock.js";

export interface KeptKey {
  /** The key to send. */
  key: string;
  /** The time of the first run of this same call, if an entry was found. */
  earlier?: Date;
  /** False if no file could be written: then the key lives in this run alone. */
  kept: boolean;
}
export interface Journal {
  /** Before a charged call goes out: the stored key of the same call, or a new key that is written first. Never throws. */
  begin(call: { operation: string; fields: Record<string, unknown> }): KeptKey;
  /** The response has arrived: the call's entry is removed. Never throws. */
  end(call: { operation: string; fields: Record<string, unknown> }): void;
  /** Whether this key is still kept for the call. Another run of the same command can have got the response and ended it. Never throws. */
  holds(call: { operation: string; fields: Record<string, unknown> }, key: string): boolean;
}

/** The API keeps the first response of a key for 24 hours, so an entry lives as long. */
const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a process tries to take the lock before it goes on without the file. */
const LOCK_WAIT_MS = 2_000;
/** The lock is held for one read and one write. One that is older than this was left behind by a process that ended. */
const LEFT_BEHIND_MS = 10_000;
const FILE_NAME = "idempotency-keys.json";
/** A digest as this module writes it: a sha-256 in lower case hexadecimal. */
const DIGEST = /^[0-9a-f]{64}$/;
/** A key as the API takes it: 1 to 255 visible ASCII characters. */
const KEY = /^[!-~]{1,255}$/;

/**
 * $XDG_STATE_HOME/getclean, or ~/.local/state/getclean if that variable is not set or empty.
 * By the XDG Base Directory Specification, a relative path there counts as no value.
 */
export function stateDirectory(env: NodeJS.ProcessEnv, home: string): string {
  const base = env["XDG_STATE_HOME"];
  return join(base && isAbsolute(base) ? base : join(home, ".local", "state"), "getclean");
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
/**
 * A file as the digest takes it: what is sent of it, which is its bytes, by their sha-256, and its base name.
 * So the same file read from another folder is the same call, and a file that changed or has another name is another.
 */
const sentOf = (file: FileValue) => ({ ...(file.path !== undefined ? { filename: basename(file.path) } : {}), sha256: sha256(file.bytes) });

/** The digest of a call: sha-256 over the operation's id and the one form of its fields, as JSON writes it. */
export function digestOf(operation: string, fields: Record<string, unknown>): string {
  return sha256(`${operation}\n${JSON.stringify(oneForm(fields, sentOf))}`);
}

interface Entry {
  key: string;
  time: Date;
}

/** One entry as the file holds it: exactly a key and a time, the time in the form that toISOString writes. */
function entryOf(value: unknown): Entry | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { key, time, ...more } = value as Record<string, unknown>;
  if (Object.keys(more).length > 0 || typeof key !== "string" || !KEY.test(key) || typeof time !== "string") return undefined;
  const at = new Date(time);
  return !Number.isNaN(at.getTime()) && at.toISOString() === time ? { key, time: at } : undefined;
}

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

/**
 * The entries of the file, and whether each thing in it was taken. A missing file is an empty one. A file that does
 * not parse is taken as empty, and an entry that is not one digest, one key and one time is left out.
 */
function readEntries(file: string): { entries: Map<string, Entry>; whole: boolean } {
  const entries = new Map<string, Entry>();
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (codeOf(error) === "ENOENT") return { entries, whole: true };
    throw error;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { entries, whole: false };
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return { entries, whole: false };
  let whole = true;
  for (const [digest, value] of Object.entries(data)) {
    const entry = DIGEST.test(digest) ? entryOf(value) : undefined;
    if (entry) entries.set(digest, entry);
    else whole = false;
  }
  return { entries, whole };
}

/** Replaces the file whole in one step: the new text is written beside it under another name, then renamed over it. */
function writeEntries(file: string, entries: Map<string, Entry>): void {
  const kept = Object.fromEntries([...entries].map(([digest, entry]) => [digest, { key: entry.key, time: entry.time.toISOString() }]));
  const beside = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    // The text reaches the disk before the rename, so a machine that stops at once leaves either the old file or the new one.
    writeFileSync(beside, `${JSON.stringify(kept, null, 2)}\n`, { flag: "wx", mode: 0o600, flush: true });
    renameSync(beside, file);
  } catch (error) {
    try {
      rmSync(beside, { force: true });
    } catch {
      // The error that counts is the first one.
    }
    throw error;
  }
}

const SLEEPER = new Int32Array(new SharedArrayBuffer(4));
/** Waits without using the processor. A command has nothing else to do while another process holds the lock. */
const pause = (ms: number) => void Atomics.wait(SLEEPER, 0, 0, ms);

/**
 * Takes the lock: a file made with exclusive create, which one process alone can make. Another process tries again for
 * at most 2 seconds. Returns the look at the lock that was made, or undefined if it could not be had.
 */
function takeLock(lock: string): BigIntStats | undefined {
  const start = performance.now();
  for (;;) {
    try {
      closeSync(openSync(lock, "wx", 0o600));
      return look(lock);
    } catch (error) {
      if (codeOf(error) !== "EEXIST") return undefined;
    }
    const waited = performance.now() - start;
    if (waited >= LOCK_WAIT_MS) return undefined;
    // The wait is a little different in each process, so that processes that wait together do not try together.
    if (!removeIfLeftBehind(lock, LEFT_BEHIND_MS)) pause(Math.min(LOCK_WAIT_MS - waited, 2 + Math.random() * 8));
  }
}

/**
 * Whether the lock is still the one this process made. A process that held it past 10 seconds can find it taken over
 * by another. Then it writes nothing and removes nothing, so that it does not undo the work or the lock of the other.
 */
function stillHeld(lock: string, made: BigIntStats): boolean {
  const now = look(lock);
  return now !== undefined && sameFile(now, made);
}

function releaseLock(lock: string, made: BigIntStats): void {
  try {
    if (stillHeld(lock, made)) unlinkSync(lock);
  } catch {
    // A lock that stays is taken over after 10 seconds.
  }
}

export function openJournal(options: { directory: string; now?: () => Date; newKey?: () => string }): Journal {
  const { directory, now = () => new Date(), newKey = () => randomUUID() } = options;
  const file = join(directory, FILE_NAME);
  const lock = `${file}.lock`;
  return {
    begin(call) {
      let key: string | undefined;
      try {
        const digest = digestOf(call.operation, call.fields);
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        const made = takeLock(lock);
        if (!made) return { key: newKey(), kept: false };
        try {
          const at = now();
          const { entries, whole } = readEntries(file);
          let changed = !whole;
          for (const [each, entry] of entries) {
            if (at.getTime() - entry.time.getTime() > DAY_MS) {
              entries.delete(each);
              changed = true;
            }
          }
          const found = entries.get(digest);
          if (found) {
            // The first run sent this key, so it is the key to send, even when the file cannot be written now:
            // the entry stands in the file as it was read, and the write would only have taken old entries out.
            if (changed && stillHeld(lock, made)) {
              try {
                writeEntries(file, entries);
              } catch {
                // The old entries go at the next write.
              }
            }
            return { key: found.key, earlier: found.time, kept: true };
          }
          key = newKey();
          entries.set(digest, { key, time: at });
          if (!stillHeld(lock, made)) return { key, kept: false };
          writeEntries(file, entries);
          return { key, kept: true };
        } finally {
          releaseLock(lock, made);
        }
      } catch {
        return { key: key ?? newKey(), kept: false };
      }
    },
    holds(call, key) {
      try {
        // A read needs no lock: the file is replaced whole, so it is read as it was before a write or after it.
        return readEntries(file).entries.get(digestOf(call.operation, call.fields))?.key === key;
      } catch {
        return false;
      }
    },
    end(call) {
      try {
        const digest = digestOf(call.operation, call.fields);
        // No folder is made here: without the folder there is no entry to remove, and taking the lock fails at once.
        const made = takeLock(lock);
        if (!made) return;
        try {
          const { entries } = readEntries(file);
          if (entries.delete(digest) && stillHeld(lock, made)) writeEntries(file, entries);
        } finally {
          releaseLock(lock, made);
        }
      } catch {
        // An entry that stays ends after 24 hours.
      }
    },
  };
}
