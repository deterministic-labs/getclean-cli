// The command as a process, against a stand-in for the API on this machine: what only a real process shows.
// A signal that stops it, a key that outlives it in a file, a reader that goes away, and standard input.
import { spawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deref, deriveAll } from "../scripts/derive.js";
import { say } from "../src/say.js";
import type { Json, Schema } from "../src/types.js";

const { contract, map } = deriveAll();
const repository = fileURLToPath(new URL("..", import.meta.url));
const entry = join(repository, "src", "bin.ts");

/** An example of a response in the contract by its name. */
function example(name: string): Record<string, Json> {
  for (const item of Object.values(contract["paths"] as Schema)) {
    for (const operation of Object.values(item as Schema)) {
      for (const response of Object.values(((operation as Schema)["responses"] as Schema | undefined) ?? {})) {
        for (const media of Object.values((deref(contract, response)["content"] as Schema | undefined) ?? {})) {
          const found = ((media as Schema)["examples"] as Schema | undefined)?.[name] as Schema | undefined;
          if (found) return structuredClone(found["value"]) as Record<string, Json>;
        }
      }
    }
  }
  throw new Error(`the contract has no example of a response named ${name}`);
}

interface Seen { method: string; path: string; key: string | undefined; body: Buffer }
type Answer = "never" | { status: number; body: unknown };

let server: Server;
let address: string;
let home: string;
let seen: Seen[];
/** What the stand-in answers to the next calls, in order. The limits are always answered. */
let answers: Answer[];
let arrived: () => void;

beforeEach(async () => {
  seen = [];
  answers = [];
  arrived = () => undefined;
  home = mkdtempSync(join(tmpdir(), "getclean-process-"));
  server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const path = (request.url ?? "").split("?")[0]!;
      const json = (status: number, body: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };
      if (request.method === "GET" && path === "/v1/limits") return json(200, example("get_limits.limits"));
      seen.push({ method: request.method ?? "", path, key: request.headers["idempotency-key"] as string | undefined, body: Buffer.concat(chunks) });
      const answer = answers.shift() ?? { status: 500, body: { title: "the test gave no answer for this call" } };
      arrived();
      if (answer !== "never") json(answer.status, answer.body);
    });
  });
  await new Promise<void>(listening => server.listen(0, "127.0.0.1", listening));
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise(closed => server.close(closed));
  rmSync(home, { recursive: true, force: true });
});

interface Ran { code: number | null; signal: NodeJS.Signals | null; out: string; err: string }

/** Starts the command with a home of its own, so that it finds no sign in and no key of this machine. */
function start(args: string[], options: { stdin?: Buffer } = {}) {
  const kept = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GETCLEAN_") && !name.startsWith("XDG_")));
  const child = spawn(process.execPath, ["--import", "tsx", entry, ...args], {
    cwd: repository,
    env: { ...kept, HOME: home, USERPROFILE: home, XDG_STATE_HOME: join(home, "state"), XDG_CONFIG_HOME: join(home, "config"), GETCLEAN_API_KEY: "a-key-of-the-test", GETCLEAN_BASE_URL: address },
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (data: Buffer) => (out += data.toString()));
  child.stderr.on("data", (data: Buffer) => (err += data.toString()));
  child.stdin.on("error", () => undefined);
  child.stdin.end(options.stdin);
  const ended = new Promise<Ran>(done => child.on("close", (code, signal) => done({ code, signal, out, err })));
  return { child, ended };
}

const FETCH = ["fetch-contents", "https://example.com/q3", "--formats", "markdown"];
const lines = (text: string) => text.split("\n").filter(line => line !== "");

describe.skipIf(process.platform === "win32")("a charged command that is stopped", () => {
  it("ends with 130 at Ctrl-C, sends the same key when it is run again, and a new key once its response has arrived", async () => {
    answers = ["never"];
    const reached = new Promise<void>(done => (arrived = done));
    const first = start(FETCH);
    await reached;
    first.child.kill("SIGINT");
    const stopped = await first.ended;
    expect(stopped.code).toBe(130);
    expect(stopped.out).toBe("");
    expect(lines(stopped.err)).toEqual([say(map, "stopped"), say(map, "ended_early")]);

    const delivered = example("fetch_contents.delivered");
    answers = [{ status: 201, body: { ...delivered, highlights: undefined, summary: undefined, cost: { ...(delivered["cost"] as object), replayed: true } } }];
    const again = await start(FETCH).ended;
    expect(again.code).toBe(0);
    expect(again.out).toBe(`${delivered["markdown"] as string}\n`);
    expect(again.err).toMatch(new RegExp(say(map, "replayed", { time: "TIME" }).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace("TIME", "\\d\\d:\\d\\d UTC")));

    answers = [{ status: 201, body: delivered }];
    const third = await start(FETCH).ended;
    expect(third.code).toBe(0);
    expect(third.err).not.toContain("which ended before its response arrived");

    const keys = seen.map(call => call.key);
    expect(keys.every(key => typeof key === "string" && key.length > 0)).toBe(true);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });
  it("ends with 143 at a signal to end, and keeps the key too", async () => {
    answers = ["never"];
    const reached = new Promise<void>(done => (arrived = done));
    const first = start(FETCH);
    await reached;
    first.child.kill("SIGTERM");
    const stopped = await first.ended;
    expect(stopped.code).toBe(143);
    expect(lines(stopped.err)).toEqual([say(map, "ended_early")]);
    answers = [{ status: 201, body: example("fetch_contents.delivered") }];
    await start(FETCH).ended;
    expect(seen[1]!.key).toBe(seen[0]!.key);
  });
});

/** Runs the command with both of its streams into one file, as a terminal or `2>&1` joins them, and returns what the file has. */
async function joined(args: string[]): Promise<{ code: number | null; text: string }> {
  const kept = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GETCLEAN_") && !name.startsWith("XDG_")));
  const file = join(home, "both-streams.txt");
  const both = openSync(file, "w");
  try {
    const child = spawn(process.execPath, ["--import", "tsx", entry, ...args], {
      cwd: repository,
      stdio: ["ignore", both, both],
      env: { ...kept, HOME: home, USERPROFILE: home, XDG_STATE_HOME: join(home, "state"), XDG_CONFIG_HOME: join(home, "config"), GETCLEAN_API_KEY: "a-key-of-the-test", GETCLEAN_BASE_URL: address },
    });
    const code = await new Promise<number | null>(done => child.on("close", done));
    return { code, text: readFileSync(file, "utf8") };
  } finally {
    closeSync(both);
  }
}

describe("the order of the 2 streams where they are read as one", () => {
  it("has what was said before the output before it, and the cost after it", async () => {
    const delivered = example("fetch_contents.delivered");
    answers = [{ status: 201, body: { ...delivered, highlights: undefined, summary: undefined, notices: [{ code: "sections_cut", message: "Levels below 3 were left out." }] } }];
    const ran = await joined(FETCH);
    expect(ran.code).toBe(0);
    expect(lines(ran.text)).toEqual([
      "cnt_3Fk9abaUhNX7t2eKkgfd3e delivered whole",
      "notice sections_cut: Levels below 3 were left out.",
      ...lines(delivered["markdown"] as string),
      "cost.actual: 0.0090 USD",
      "expires_at: 2026-11-06T08:40:12Z",
    ]);
  });
});

describe("the streams of the process", () => {
  it("writes a large response whole into a pipe, and ends with the response's code", async () => {
    const markdown = "Revenue rose 12%.\n".repeat(120_000);
    answers = [{ status: 201, body: { ...example("fetch_contents.delivered"), markdown, highlights: undefined, summary: undefined } }];
    const ran = await start(FETCH).ended;
    expect(ran.code).toBe(0);
    // The text ends in a line feed of its own, so none is added.
    expect(ran.out.length).toBe(markdown.length);
    expect(ran.out === markdown).toBe(true);
  });
  it("ends without a fault when its reader goes away before the output is read", async () => {
    const markdown = "Revenue rose 12%.\n".repeat(120_000);
    answers = [{ status: 201, body: { ...example("fetch_contents.delivered"), markdown, highlights: undefined, summary: undefined } }];
    const running = start(FETCH);
    running.child.stdout.once("data", () => running.child.stdout.destroy());
    const ran = await running.ended;
    expect(ran.signal).toBeNull();
    expect(ran.code).toBe(0);
    expect(ran.err).not.toMatch(/EPIPE|Error|at /);
    expect(lines(ran.err)[0]).toBe("cnt_3Fk9abaUhNX7t2eKkgfd3e delivered whole");
  });
  it("reads a file from standard input at -", async () => {
    const bytes = Buffer.from("%PDF-1.7 the minutes of a meeting");
    answers = [{ status: 202, body: example("upload_contents.job") }];
    const ran = await start(["upload-contents", "-"], { stdin: bytes }).ended;
    expect(ran.code).toBe(7);
    expect(seen[0]!.path).toBe("/v1/contents:upload");
    expect(seen[0]!.body.includes(bytes)).toBe(true);
  });
});
