// The kept key: each of its rules, proven on the real file system, and with real processes where it takes several.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deriveAll } from "../scripts/derive.js";
import { parse, resolve, type Reader, type Request } from "../src/args.js";
import { digestOf, openJournal, stateDirectory, type KeptKey } from "../src/journal.js";

// What the module does to the files of a test, in order, while a test records it. Each call goes on to the real one.
const recorded = vi.hoisted(() => ({ on: false, root: "", calls: [] as string[] }));
vi.mock("node:fs", async importOriginal => {
  const real = await importOriginal<typeof import("node:fs")>();
  const watched = ["openSync", "readFileSync", "writeFileSync", "renameSync", "unlinkSync", "rmSync"] as const;
  const wrapped = Object.fromEntries(
    watched.map(name => [
      name,
      (...args: unknown[]) => {
        const paths = args.filter((arg): arg is string => typeof arg === "string" && recorded.root !== "" && arg.startsWith(recorded.root));
        if (recorded.on && paths.length > 0) recorded.calls.push([name, ...paths.map(path => path.slice(recorded.root.length + 1))].join(" "));
        return (real[name] as (...each: unknown[]) => unknown)(...args);
      },
    ]),
  );
  return { ...real, ...wrapped };
});

const FILE = "idempotency-keys.json";
const LOCK = `${FILE}.lock`;
const repository = fileURLToPath(new URL("..", import.meta.url));
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
/** Keys in a known order, so that a test can name the key it expects. */
const keys = (...list: string[]) => {
  let next = 0;
  return () => list[next++] ?? `unexpected-key-${next}`;
};
const fetchA = { operation: "fetch_contents", fields: { url: "https://example.com/q3", max_characters: 8000 } };
const fetchB = { operation: "fetch_contents", fields: { url: "https://example.com/q4" } };

let root: string;
let directory: string;
let file: string;
let lock: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "getclean-journal-"));
  directory = join(root, "state", "getclean");
  file = join(directory, FILE);
  lock = join(directory, LOCK);
});
afterEach(() => {
  recorded.on = false;
  recorded.root = "";
  recorded.calls = [];
  rmSync(root, { recursive: true, force: true });
});
const entriesIn = () => JSON.parse(readFileSync(file, "utf8")) as Record<string, { key: string; time: string }>;
/** Sets the time of a file's last change to some seconds ago. */
const age = (path: string, seconds: number) => {
  const then = new Date(Date.now() - seconds * 1000);
  utimesSync(path, then, then);
};

describe("the digest is taken over one form of the call", () => {
  it("puts the members of each object in the order of their names, at every depth", () => {
    expect(digestOf("search", { query: "q", contents: { top: 2, formats: ["markdown"], highlights: ["a"] } })).toBe(
      digestOf("search", { contents: { highlights: ["a"], formats: ["markdown"], top: 2 }, query: "q" }),
    );
    expect(digestOf("search_batch", { items: [{ query: "q", country: "DE" }] })).toBe(digestOf("search_batch", { items: [{ country: "DE", query: "q" }] }));
  });
  it("leaves out a member that is null or undefined, at every depth", () => {
    const base = digestOf("search", { query: "q", contents: { top: 2 } });
    expect(digestOf("search", { query: "q", max_cost: null, contents: { top: 2 } })).toBe(base);
    expect(digestOf("search", { query: "q", max_cost: undefined, contents: { top: 2, formats: null } })).toBe(base);
  });
  it("keeps a list in its own order", () => {
    expect(digestOf("fetch_contents", { url: "u", highlights: ["a", "b"] })).not.toBe(digestOf("fetch_contents", { url: "u", highlights: ["b", "a"] }));
  });
  it("leaves the value of json_schema exactly as it is, also inside the contents of a search", () => {
    const titleFirst = { type: "object", properties: { title: { type: "string" }, amount: { type: "number" } } };
    const amountFirst = { type: "object", properties: { amount: { type: "number" }, title: { type: "string" } } };
    expect(digestOf("fill_schema", { contents_id: "c", json_schema: titleFirst })).not.toBe(digestOf("fill_schema", { contents_id: "c", json_schema: amountFirst }));
    expect(digestOf("fill_schema", { contents_id: "c", json_schema: { ...titleFirst, default: null } })).not.toBe(digestOf("fill_schema", { contents_id: "c", json_schema: titleFirst }));
    expect(digestOf("search", { query: "q", contents: { top: 2, json_schema: titleFirst } })).not.toBe(digestOf("search", { query: "q", contents: { top: 2, json_schema: amountFirst } }));
    expect(digestOf("search", { query: "q", contents: { top: 2, json_schema: titleFirst } })).toBe(digestOf("search", { query: "q", contents: { json_schema: titleFirst, top: 2 } }));
  });
  it("enters a file by what is sent of it: the sha-256 of its bytes and its base name, never its folder", () => {
    const upload = (document: { path?: string; bytes: Buffer }) => digestOf("upload_contents", { document });
    const one = Buffer.from("%PDF-1.7 one");
    expect(upload({ path: "board/minutes.pdf", bytes: one })).toBe(upload({ path: "copies/minutes.pdf", bytes: one }));
    expect(upload({ path: "board/minutes.pdf", bytes: one })).not.toBe(upload({ path: "board/renamed.pdf", bytes: one }));
    expect(upload({ path: "board/minutes.pdf", bytes: one })).not.toBe(upload({ bytes: one }));
    expect(upload({ path: "board/minutes.pdf", bytes: one })).not.toBe(upload({ path: "board/minutes.pdf", bytes: Buffer.from("%PDF-1.7 two") }));
  });
  it("gives the same call typed with its flags in another order the same digest", () => {
    const { map, commands } = deriveAll();
    const files: Record<string, string> = { "board/minutes.pdf": "%PDF-1.7 one", "copies/minutes.pdf": "%PDF-1.7 one" };
    const reader: Reader = {
      file: path => {
        if (!(path in files)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return Buffer.from(files[path]!);
      },
      stdin: () => Buffer.alloc(0),
    };
    const typed = (...argv: string[]) => {
      const request = parse(argv, commands, map) as Extract<Request, { kind: "call" }>;
      return digestOf(request.command.operation, resolve(request.command, request.values, map, reader));
    };
    expect(typed("search", "EU AI Act article 50", "--max-candidates", "3", "--contents", '{"top": 2, "formats": ["markdown"]}', "--metadata", "project=alpha", "--metadata", "team=risk")).toBe(
      typed("search", "--metadata", "team=risk", "--contents", '{"formats": ["markdown"], "top": 2}', "--max-candidates", "3", "--metadata", "project=alpha", "--", "EU AI Act article 50"),
    );
    expect(typed("fetch-contents", "https://example.com/q3", "--max-characters", "0", "--summary", "true")).toBe(typed("fetch_contents", "--summary=true", "--max_characters=0", "--url", "https://example.com/q3"));
    expect(typed("upload-contents", "board/minutes.pdf", "--metadata", "project=alpha")).toBe(typed("upload-contents", "--metadata", "project=alpha", "copies/minutes.pdf"));
  });
  it("gives another value, another operation or another file another digest", () => {
    const base = digestOf("fetch_contents", { url: "https://example.com/q3" });
    expect(digestOf("fetch_contents", { url: "https://example.com/q4" })).not.toBe(base);
    expect(digestOf("fetch_contents", { url: "https://example.com/q3", max_characters: 0 })).not.toBe(base);
    expect(digestOf("summarize_contents", { url: "https://example.com/q3" })).not.toBe(base);
    expect(digestOf("upload_contents", { document: { bytes: Buffer.from("a") } })).not.toBe(digestOf("upload_contents", { document: { bytes: Buffer.from("b") } }));
    // An object that is not one of members alone enters as JSON writes it, so 2 different dates are 2 values.
    expect(digestOf("list_jobs", { after: new Date("2026-12-01T00:00:00Z") })).not.toBe(digestOf("list_jobs", { after: new Date("2026-12-02T00:00:00Z") }));
  });
  it("is the sha-256 of the operation's id, a line feed, and the JSON of that one form", () => {
    const fields = {
      metadata: { team: "risk", project: "alpha" },
      json_schema: { type: "object", properties: { title: { type: "string" }, amount: { type: "number" } } },
      max_characters: null,
      document: { path: "board/minutes.pdf", bytes: Buffer.from("%PDF-1.7 one") },
    };
    const form =
      `upload_contents\n{"document":{"filename":"minutes.pdf","sha256":"${sha("%PDF-1.7 one")}"},` +
      `"json_schema":{"type":"object","properties":{"title":{"type":"string"},"amount":{"type":"number"}}},` +
      `"metadata":{"project":"alpha","team":"risk"}}`;
    expect(digestOf("upload_contents", fields)).toBe(sha(form));
  });
});

describe("holds says whether a key is still kept for a call", () => {
  it("is true from begin until end, and false for another key, another call, and a folder that is not there", () => {
    const journal = openJournal({ directory, newKey: keys("k1", "k2") });
    const { key } = journal.begin(fetchA);
    expect(journal.holds(fetchA, key)).toBe(true);
    expect(journal.holds(fetchA, "another-key")).toBe(false);
    expect(journal.holds(fetchB, key)).toBe(false);
    // Another run of the same command got the response and ended the entry: this run's key is kept no more.
    openJournal({ directory }).end(fetchA);
    expect(journal.holds(fetchA, key)).toBe(false);
    expect(openJournal({ directory: `${directory}/not-there` }).holds(fetchA, key)).toBe(false);
  });
});

describe("begin gives the stored key of the same call, or a new key that is written first", () => {
  it("writes a new key with its time first, and returns it without an earlier time", () => {
    const first = new Date("2026-12-14T08:00:00.000Z");
    expect(openJournal({ directory, now: () => first, newKey: keys("k1") }).begin(fetchA)).toEqual({ key: "k1", kept: true });
    expect(entriesIn()).toEqual({ [digestOf(fetchA.operation, fetchA.fields)]: { key: "k1", time: "2026-12-14T08:00:00.000Z" } });
  });
  it("returns the stored key of the same call, with the time of its first run", () => {
    const first = new Date("2026-12-14T08:00:00.000Z");
    let clock = first;
    const journal = openJournal({ directory, now: () => clock, newKey: keys("k1", "k2") });
    journal.begin(fetchA);
    clock = new Date("2026-12-14T08:02:00.000Z");
    expect(journal.begin(fetchA)).toEqual({ key: "k1", earlier: first, kept: true });
    expect(journal.begin(fetchB)).toEqual({ key: "k2", kept: true });
  });
  it("makes a random UUID as the key when none is asked for, which the API takes as a key", () => {
    const { key } = openJournal({ directory }).begin(fetchA);
    expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(key).toMatch(/^[!-~]{1,255}$/);
    expect(openJournal({ directory }).begin(fetchB).key).not.toBe(key);
  });
});

describe("end removes the call's entry", () => {
  it("removes the entry, so the next begin of that call gets a new key", () => {
    const journal = openJournal({ directory, newKey: keys("k1", "k2", "k3") });
    journal.begin(fetchA);
    journal.begin(fetchB);
    journal.end(fetchA);
    expect(Object.values(entriesIn()).map(entry => entry.key)).toEqual(["k2"]);
    expect(journal.begin(fetchA)).toEqual({ key: "k3", kept: true });
  });
  it("takes a missing entry or a missing file as no fault, and makes nothing", () => {
    expect(() => openJournal({ directory }).end(fetchA)).not.toThrow();
    expect(existsSync(join(root, "state"))).toBe(false);
    const journal = openJournal({ directory, newKey: keys("k1") });
    journal.begin(fetchB);
    const before = statSync(file);
    expect(() => journal.end(fetchA)).not.toThrow();
    expect(statSync(file).ino).toBe(before.ino);
    expect(readdirSync(directory)).toEqual([FILE]);
  });
});

describe("the file holds one digest, one key and one time for each call, and nothing else", () => {
  it("holds no address and no text of a field", () => {
    const call = { operation: "fetch_contents", fields: { url: "https://private.example/board-minutes?ref=7f3a", highlights: ["What did the board decide on the merger?"] } };
    openJournal({ directory }).begin(call);
    const raw = readFileSync(file, "utf8");
    for (const text of ["private.example", "board-minutes", "ref=7f3a", "merger", "What did", "fetch_contents", "highlights", "url"]) expect(raw).not.toContain(text);
    expect(raw).toMatch(/^\{\n {2}"[0-9a-f]{64}": \{\n {4}"key": "[!-~]{1,255}",\n {4}"time": "\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z"\n {2}\}\n\}\n$/);
    const digest = digestOf(call.operation, call.fields);
    expect(Object.keys(entriesIn())).toEqual([digest]);
    expect(Object.keys(entriesIn()[digest]!)).toEqual(["key", "time"]);
  });
});

describe("where no file can be used, the key is new and lives in this run alone", () => {
  it("gives a new key with kept false when the folder cannot be made, and end does nothing", () => {
    writeFileSync(join(root, "a-file"), "");
    const journal = openJournal({ directory: join(root, "a-file", "getclean"), newKey: keys("k1", "k2") });
    expect(journal.begin(fetchA)).toEqual({ key: "k1", kept: false });
    expect(() => journal.end(fetchA)).not.toThrow();
    expect(journal.begin(fetchA)).toEqual({ key: "k2", kept: false });
    expect(readdirSync(root)).toEqual(["a-file"]);
  });
  it("gives a new key with kept false when the file cannot be read, and leaves no lock", () => {
    mkdirSync(file, { recursive: true });
    const journal = openJournal({ directory, newKey: keys("k1") });
    expect(journal.begin(fetchA)).toEqual({ key: "k1", kept: false });
    expect(() => journal.end(fetchA)).not.toThrow();
    expect(readdirSync(directory)).toEqual([FILE]);
  });
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("gives a new key with kept false when the folder cannot be written (not as root, who writes anywhere)", () => {
    openJournal({ directory, newKey: keys("k0") }).begin(fetchB);
    const before = readFileSync(file, "utf8");
    chmodSync(directory, 0o500);
    try {
      const journal = openJournal({ directory, newKey: keys("k1") });
      expect(journal.begin(fetchA)).toEqual({ key: "k1", kept: false });
      expect(() => journal.end(fetchB)).not.toThrow();
      expect(readFileSync(file, "utf8")).toBe(before);
    } finally {
      chmodSync(directory, 0o700);
    }
  });
  it("never throws, also for fields that cannot be written as JSON", () => {
    const journal = openJournal({ directory, newKey: keys("k1") });
    const call = { operation: "fetch_contents", fields: { max_characters: 10n } };
    expect(journal.begin(call)).toEqual({ key: "k1", kept: false });
    expect(() => journal.end(call)).not.toThrow();
  });
});

describe("the folder, the file, and how the file is replaced", () => {
  it.skipIf(process.platform === "win32")("makes the folder with mode 0700 and the file with mode 0600, and leaves the mode of a folder that was there", () => {
    openJournal({ directory }).begin(fetchA);
    expect((statSync(directory).mode & 0o777).toString(8)).toBe("700");
    expect((statSync(file).mode & 0o777).toString(8)).toBe("600");
    const there = join(root, "there");
    mkdirSync(there);
    chmodSync(there, 0o755);
    openJournal({ directory: there }).begin(fetchA);
    expect((statSync(there).mode & 0o777).toString(8)).toBe("755");
    expect((statSync(join(there, FILE)).mode & 0o777).toString(8)).toBe("600");
  });
  it("replaces the file whole, by a new file renamed over it, and leaves nothing beside it", () => {
    const journal = openJournal({ directory });
    journal.begin(fetchA);
    // A second name keeps the first file, so that the old one and the new one stand side by side.
    // The number of a file that is gone can be given to the next new file, so the number alone proves nothing.
    const first = join(root, "the-first-file");
    linkSync(file, first);
    const before = readFileSync(first, "utf8");
    journal.begin(fetchB);
    expect(readFileSync(first, "utf8")).toBe(before);
    expect(readFileSync(file, "utf8")).not.toBe(before);
    expect(statSync(file).ino).not.toBe(statSync(first).ino);
    expect(readdirSync(directory)).toEqual([FILE]);
  });
  it("takes a file that does not parse as empty, and replaces it", () => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(file, '{"cut off": ');
    expect(openJournal({ directory, newKey: keys("k1") }).begin(fetchA)).toEqual({ key: "k1", kept: true });
    expect(entriesIn()).toEqual({ [digestOf(fetchA.operation, fetchA.fields)]: { key: "k1", time: expect.any(String) } });
  });
  it("leaves out an entry that is not one digest, one key and one time", () => {
    const time = new Date().toISOString();
    const good = { key: "k0", time };
    const digestB = digestOf(fetchB.operation, fetchB.fields);
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        [digestB]: good,
        [sha("more")]: { ...good, url: "https://example.com/q3" },
        [sha("key")]: { key: "a key with spaces", time },
        [sha("time")]: { key: "k0", time: "yesterday" },
        "not-a-digest": good,
      }),
    );
    openJournal({ directory, newKey: keys("k1") }).begin(fetchA);
    expect(entriesIn()).toEqual({ [digestB]: good, [digestOf(fetchA.operation, fetchA.fields)]: { key: "k1", time: expect.any(String) } });
  });
});

describe("the lock", () => {
  it("is a file made with exclusive create: begin waits while another process holds it, and goes on when it is gone", async () => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(lock, "");
    const other = spawn(process.execPath, ["-e", `setTimeout(() => require("node:fs").unlinkSync(${JSON.stringify(lock)}), 300)`]);
    const ended = new Promise(done => other.on("close", done));
    const start = performance.now();
    const result = openJournal({ directory, newKey: keys("k1") }).begin(fetchA);
    const waited = performance.now() - start;
    await ended;
    expect(result).toEqual({ key: "k1", kept: true });
    expect(waited).toBeGreaterThan(250);
    expect(waited).toBeLessThan(2000);
    expect(readdirSync(directory)).toEqual([FILE]);
  });
  it("is waited for 2 seconds at most, and then the key is new and lives in this run alone", () => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(lock, "");
    const held = lstatSync(lock, { bigint: true });
    const start = performance.now();
    expect(openJournal({ directory, newKey: keys("k1") }).begin(fetchA)).toEqual({ key: "k1", kept: false });
    const waited = performance.now() - start;
    expect(waited).toBeGreaterThanOrEqual(2000);
    expect(waited).toBeLessThan(2500);
    expect(lstatSync(lock, { bigint: true }).ino).toBe(held.ino);
    expect(readdirSync(directory)).toEqual([LOCK]);
  });
  it("is taken over when it is older than 10 seconds", () => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(lock, "");
    age(lock, 11);
    const start = performance.now();
    expect(openJournal({ directory, newKey: keys("k1") }).begin(fetchA)).toEqual({ key: "k1", kept: true });
    expect(performance.now() - start).toBeLessThan(500);
    expect(readdirSync(directory)).toEqual([FILE]);
  });
  it("is not taken over when it is 7 seconds old, since 2 seconds of waiting do not make it 10", () => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(lock, "");
    age(lock, 7);
    const held = lstatSync(lock, { bigint: true });
    expect(openJournal({ directory, newKey: keys("k1") }).begin(fetchA)).toEqual({ key: "k1", kept: false });
    const now = lstatSync(lock, { bigint: true });
    expect([now.ino, now.mtimeNs]).toEqual([held.ino, held.mtimeNs]);
  });
  it("is taken over also when a process ended in the middle of taking it over", () => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(lock, "");
    age(lock, 11);
    const seen = lstatSync(lock, { bigint: true });
    const claim = `${lock}.${seen.ino}.${seen.mtimeNs}`;
    writeFileSync(claim, "");
    age(claim, 11);
    const start = performance.now();
    expect(openJournal({ directory, newKey: keys("k1") }).begin(fetchA)).toEqual({ key: "k1", kept: true });
    expect(performance.now() - start).toBeLessThan(500);
    expect(readdirSync(directory)).toEqual([FILE]);
  });
  it("is left alone by a process while another process is taking it over", () => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(lock, "");
    age(lock, 11);
    const seen = lstatSync(lock, { bigint: true });
    // The claim of the other process, made a moment ago.
    writeFileSync(`${lock}.${seen.ino}.${seen.mtimeNs}`, "");
    expect(openJournal({ directory, newKey: keys("k1") }).begin(fetchA)).toEqual({ key: "k1", kept: false });
    const now = lstatSync(lock, { bigint: true });
    expect([now.ino, now.mtimeNs]).toEqual([seen.ino, seen.mtimeNs]);
  });
  it("is held for one read and one write, and no longer", () => {
    const journal = openJournal({ directory, newKey: keys("k1", "k2") });
    const steps = (act: () => void) => {
      recorded.root = directory;
      recorded.calls = [];
      recorded.on = true;
      act();
      recorded.on = false;
      return recorded.calls.map(call => call.replace(/\.[0-9a-f]{16}\.tmp/g, ".(another name).tmp"));
    };
    const write = [`writeFileSync ${FILE}.(another name).tmp`, `renameSync ${FILE}.(another name).tmp ${FILE}`];
    // A new call: the lock, one read, one write, and the lock is removed.
    expect(steps(() => journal.begin(fetchA))).toEqual([`openSync ${LOCK}`, `readFileSync ${FILE}`, ...write, `unlinkSync ${LOCK}`]);
    // The same call again: one read and no write.
    expect(steps(() => journal.begin(fetchA))).toEqual([`openSync ${LOCK}`, `readFileSync ${FILE}`, `unlinkSync ${LOCK}`]);
    expect(steps(() => journal.end(fetchA))).toEqual([`openSync ${LOCK}`, `readFileSync ${FILE}`, ...write, `unlinkSync ${LOCK}`]);
    expect(steps(() => journal.end(fetchA))).toEqual([`openSync ${LOCK}`, `readFileSync ${FILE}`, `unlinkSync ${LOCK}`]);
  });
});

// A process that loads the module, says that it is ready, waits for the moment it is given, and then begins the call.
const CHILD = `
const { openJournal } = await import(process.env.JOURNAL_MODULE);
const journal = openJournal({ directory: process.env.JOURNAL_DIR });
const call = JSON.parse(process.env.JOURNAL_CALL);
const moment = await new Promise(done => {
  process.stdin.once("data", data => done(Number(String(data))));
  process.stdout.write("ready\\n");
});
const sleeper = new Int32Array(new SharedArrayBuffer(4));
while (Date.now() < moment - 3) Atomics.wait(sleeper, 0, 0, 1);
while (Date.now() < moment);
const startedAt = performance.timeOrigin + performance.now();
const result = journal.begin(call);
process.stdout.write(JSON.stringify({ ...result, startedAt }) + "\\n");
`;

interface Raced extends Omit<KeptKey, "earlier"> {
  earlier?: string;
  startedAt: number;
}

/** Starts some processes, and once all of them are ready, has each begin the same call at the same moment. */
async function race(count: number, call: { operation: string; fields: Record<string, unknown> }): Promise<Raced[]> {
  const env = { ...process.env, JOURNAL_MODULE: pathToFileURL(join(repository, "src", "journal.ts")).href, JOURNAL_DIR: directory, JOURNAL_CALL: JSON.stringify(call) };
  const runs = Array.from({ length: count }, () => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", CHILD], { cwd: repository, env });
    let out = "";
    let err = "";
    const closed = new Promise<number | null>(done => child.on("close", done));
    // A process that ends before it is ready ends the wait too, so that its error shows at once.
    const ready = new Promise<void>(done => {
      child.stdout.on("data", (data: Buffer) => {
        out += String(data);
        if (out.startsWith("ready\n")) done();
      });
      void closed.then(() => done());
    });
    child.stderr.on("data", (data: Buffer) => (err += String(data)));
    child.stdin.on("error", () => {});
    return { child, ready, closed, out: () => out, err: () => err };
  });
  await Promise.all(runs.map(run => run.ready));
  const moment = Date.now() + 100;
  for (const run of runs) run.child.stdin.end(String(moment));
  const codes = await Promise.all(runs.map(run => run.closed));
  expect(codes, runs.map(run => run.err()).join("\n")).toEqual(runs.map(() => 0));
  return runs.map(run => JSON.parse(run.out().split("\n")[1]!) as Raced);
}

function expectOneKey(results: Raced[], call: { operation: string; fields: Record<string, unknown> }): void {
  const entry = entriesIn()[digestOf(call.operation, call.fields)]!;
  const starts = results.map(result => result.startedAt);
  expect(Math.max(...starts) - Math.min(...starts), "the processes began within this many milliseconds").toBeLessThan(50);
  expect(results.map(result => result.key)).toEqual(results.map(() => entry.key));
  expect(results.every(result => result.kept)).toBe(true);
  expect(results.filter(result => result.earlier === undefined)).toHaveLength(1);
  expect(results.filter(result => result.earlier !== undefined).map(result => result.earlier)).toEqual(results.slice(1).map(() => entry.time));
  expect(Object.keys(entriesIn())).toHaveLength(1);
  expect(readdirSync(directory)).toEqual([FILE]);
}

describe("processes that begin the same call at the same moment get the same key", () => {
  const call = { operation: "fetch_contents", fields: { url: "https://example.com/q3", highlights: ["What drove the margin?"] } };
  it("gives 2 processes the same key", async () => {
    expectOneKey(await race(2, call), call);
  });
  it("gives 8 processes the same key", async () => {
    expectOneKey(await race(8, call), call);
  });
  it("gives 8 processes the same key when a lock was left behind, which one of them takes over", async () => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(lock, "");
    age(lock, 11);
    expectOneKey(await race(8, call), call);
  });
});

describe("an entry lives 24 hours", () => {
  const first = new Date("2026-12-14T08:00:00.000Z");
  const after = (minutes: number) => new Date(first.getTime() + minutes * 60_000);
  it("finds an entry of 23 hours and 59 minutes", () => {
    let clock = first;
    const journal = openJournal({ directory, now: () => clock, newKey: keys("k1") });
    journal.begin(fetchA);
    clock = after(23 * 60 + 59);
    expect(journal.begin(fetchA)).toEqual({ key: "k1", earlier: first, kept: true });
  });
  it("does not find an entry of 24 hours and one minute, and the next begin of any call takes it out of the file", () => {
    let clock = first;
    const journal = openJournal({ directory, now: () => clock, newKey: keys("k1", "k2", "k3") });
    journal.begin(fetchA);
    clock = after(24 * 60 + 1);
    expect(journal.begin(fetchB)).toEqual({ key: "k2", kept: true });
    expect(Object.keys(entriesIn())).toEqual([digestOf(fetchB.operation, fetchB.fields)]);
    expect(journal.begin(fetchA)).toEqual({ key: "k3", kept: true });
  });
});

describe("the folder of the file", () => {
  it("is $XDG_STATE_HOME/getclean, or ~/.local/state/getclean when that variable is not set, empty, or a relative path", () => {
    expect(stateDirectory({ XDG_STATE_HOME: "/var/lib/state" }, "/home/ada")).toBe(join("/var/lib/state", "getclean"));
    expect(stateDirectory({}, "/home/ada")).toBe(join("/home/ada", ".local", "state", "getclean"));
    expect(stateDirectory({ XDG_STATE_HOME: "" }, "/home/ada")).toBe(join("/home/ada", ".local", "state", "getclean"));
    expect(stateDirectory({ XDG_STATE_HOME: "state" }, "/home/ada")).toBe(join("/home/ada", ".local", "state", "getclean"));
  });
});
