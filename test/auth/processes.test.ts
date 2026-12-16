// Several commands at once, each its own Node process, each asking for a token of one sign in whose access token has ended.
// The sign in server replaces the refresh token at each use and ends the whole sign in when a replaced one comes back,
// so exactly one of them may renew, and the others must use what it renewed.
import { spawn, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { machine, storePath, storeSignIn, until, type Machine } from "./harness.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CHILD = fileURLToPath(new URL("./renew-child.ts", import.meta.url));

let m: Machine;
afterEach(async () => {
  await m?.end();
});

async function atOnce(count: number) {
  m = await machine();
  const { refresh } = await storeSignIn(m, 0);
  const env = {
    ...process.env,
    GETCLEAN_TEST_ORIGIN: m.standIn.origin,
    GETCLEAN_TEST_LOCAL: m.standIn.local,
    GETCLEAN_TEST_ISSUER: m.standIn.issuer,
    GETCLEAN_TEST_HOME: m.home,
  };
  const children: ChildProcess[] = [];
  const outputs: string[] = [];
  const ends: Promise<number | null>[] = [];
  for (let index = 0; index < count; index++) {
    const child = spawn(process.execPath, ["--import", "tsx", CHILD], { cwd: ROOT, env, stdio: ["pipe", "pipe", "inherit"] });
    outputs.push("");
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => (outputs[index] += chunk));
    ends.push(new Promise(resolve => child.once("exit", code => resolve(code))));
    children.push(child);
  }
  await until(() => outputs.every(output => output.startsWith("ready\n")), "every process to be ready");
  for (const child of children) child.stdin!.write("go\n");
  const codes = await Promise.all(ends);
  const results = outputs.map(output => JSON.parse(output.slice("ready\n".length)) as { token?: string; error?: string });
  return { refresh, codes, results };
}

async function expectOneRenewal(count: number) {
  const { refresh, codes, results } = await atOnce(count);
  expect(results.filter(result => result.error !== undefined)).toEqual([]);
  expect(codes).toEqual(Array(count).fill(0));
  // Exactly one refresh request reached the server.
  expect(m.standIn.refreshes).toBe(1);
  expect(m.standIn.at("token")).toHaveLength(1);
  // Each process got the one access token that the renewal gave, and it lives for 900 seconds.
  const kept = JSON.parse(await readFile(storePath(m), "utf8"));
  expect(new Set(results.map(result => result.token))).toEqual(new Set([kept.access_token]));
  expect(m.standIn.secrets.has(kept.access_token)).toBe(true);
  expect(new Date(kept.access_token_ends).getTime() - Date.now()).toBeGreaterThan(800_000);
  // The sign in lives on: the old refresh token was spent once, and the new one is the server's current one.
  const grant = m.standIn.grants.find(each => each.refresh === kept.refresh_token)!;
  expect(grant.alive).toBe(true);
  expect(grant.spent).toEqual([refresh]);
}

describe("commands at once, each its own process", () => {
  it("2 processes: one refresh request reaches the server, each gets a living token, and the sign in lives on", async () => {
    await expectOneRenewal(2);
  });

  it("8 processes: one refresh request reaches the server, each gets a living token, and the sign in lives on", async () => {
    await expectOneRenewal(8);
  });
});
