// Where a sign in is kept, what is kept, and for which pair of sign in server and API address.
import { link, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { login, storedSignIn } from "../../src/auth/index.js";
import { configFolder, fileStore, storeOf, type StoredSignIn } from "../../src/auth/store.js";
import { say } from "../../src/say.js";
import { approvingBrowser, machine, map, storePath, type Machine } from "./harness.js";

let m: Machine | undefined;
const folders: string[] = [];
afterEach(async () => {
  await m?.end();
  m = undefined;
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

const aSignIn = (refreshToken: string): StoredSignIn => ({
  issuer: "https://auth.example.invalid/realms/labs",
  api: "https://api.getclean.ai/",
  scopes: ["contents:read", "offline_access"],
  refreshToken,
  accessToken: `at-${refreshToken}`,
  accessTokenEnds: new Date("2026-12-14T00:00:00.000Z"),
});

describe("the place of the sign in", () => {
  it("is $XDG_CONFIG_HOME/getclean/sign-in.json, by default ~/.config/getclean/sign-in.json, and an empty or a relative value counts as none", () => {
    expect(configFolder({ XDG_CONFIG_HOME: "/x/config" }, "/home/ada")).toBe(join("/x/config", "getclean"));
    expect(configFolder({}, "/home/ada")).toBe(join("/home/ada", ".config", "getclean"));
    expect(configFolder({ XDG_CONFIG_HOME: "" }, "/home/ada")).toBe(join("/home/ada", ".config", "getclean"));
    expect(configFolder({ XDG_CONFIG_HOME: "config" }, "/home/ada")).toBe(join("/home/ada", ".config", "getclean"));
  });

  it("is written there by getclean login, with the folder made with mode 0700 and the file with mode 0600", async () => {
    m = await machine();
    approvingBrowser(m);
    expect(await login({ deviceCode: false }, map, m.io)).toBe(0);
    expect((await stat(join(m.home, ".config"))).mode & 0o777).toBe(0o700);
    expect((await stat(join(m.home, ".config", "getclean"))).mode & 0o777).toBe(0o700);
    expect((await stat(storePath(m))).mode & 0o777).toBe(0o600);
  });

  it("follows XDG_CONFIG_HOME, and says place_file with the path as a human writes it", async () => {
    const config = await mkdtemp(join(tmpdir(), "getclean-config-"));
    folders.push(config);
    m = await machine();
    m.io.env = { ...m.io.env, XDG_CONFIG_HOME: config };
    approvingBrowser(m);
    expect(await login({ deviceCode: false }, map, m.io)).toBe(0);
    const file = join(config, "getclean", "sign-in.json");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(m.lines.at(-1)).toBe(say(map, "signed_in", { place: say(map, "place_file", { path: file }) }));
    expect(storeOf({ ...m.io, env: {} }).place(map)).toBe(say(map, "place_file", { path: "~/.config/getclean/sign-in.json" }));
  });

  it("is replaced whole in one step: a reader never sees a part of it, the file is a new one each time, and nothing else is left", async () => {
    const folder = await mkdtemp(join(tmpdir(), "getclean-store-"));
    folders.push(folder);
    const store = fileStore(join(folder, "getclean"), folder);
    await store.write(aSignIn("first"));
    const file = join(folder, "getclean", "sign-in.json");
    // A second name keeps the first file, so that the old one and the new one stand side by side.
    // The number of a file that is gone can be given to the next new file, so the number alone proves nothing.
    const first = join(folder, "the-first-file");
    await link(file, first);
    let reading = true;
    const reads: (StoredSignIn | undefined)[] = [];
    const reader = (async () => {
      while (reading) reads.push(await store.read());
    })();
    for (let round = 0; round < 100; round++) await store.write(aSignIn(round % 2 === 0 ? "even".repeat(200) : "odd"));
    reading = false;
    await reader;
    expect(reads.length).toBeGreaterThan(0);
    for (const read of reads) expect(read === undefined ? "none" : read.refreshToken).toMatch(/^(first|(even)+|odd)$/);
    expect(JSON.parse(await readFile(first, "utf8")).refresh_token).toBe("first");
    expect((await stat(file)).ino).not.toBe((await stat(first)).ino);
    expect(await readdir(join(folder, "getclean"))).toEqual(["sign-in.json"]);
  });

  it("reads a file that is not a sign in as none", async () => {
    const folder = await mkdtemp(join(tmpdir(), "getclean-store-"));
    folders.push(folder);
    const store = fileStore(folder, folder);
    for (const text of ["", "{", "[]", '{"version": 2}', JSON.stringify({ version: 1, issuer: "x" })]) {
      await writeFile(join(folder, "sign-in.json"), text);
      expect(await store.read()).toBeUndefined();
    }
  });
});

describe("what is kept", () => {
  it("is the issuer, the API's address, the scopes that the token answer named, the refresh token, the access token and when it ends", async () => {
    m = await machine();
    // The server gives one scope less than was asked: the store keeps what the answer named.
    m.standIn.grantedScope = asked => asked.replace("contents:delete ", "");
    approvingBrowser(m);
    const start = m.clock.time;
    expect(await login({ deviceCode: false }, map, m.io)).toBe(0);
    const kept = JSON.parse(await readFile(storePath(m), "utf8"));
    expect(Object.keys(kept).sort()).toEqual(["access_token", "access_token_ends", "api", "issuer", "refresh_token", "scopes", "version"]);
    expect(kept.version).toBe(1);
    expect(kept.issuer).toBe(m.standIn.issuer);
    expect(kept.api).toBe("https://api.getclean.ai/");
    expect(kept.scopes).toEqual(["contents:model", "contents:fetch", "search:run", "jobs:cancel", "contents:read", "jobs:read", "search:read", "limits:read", "offline_access"]);
    expect(m.standIn.alive(kept.refresh_token)).toBe(true);
    expect(m.standIn.secrets.has(kept.access_token)).toBe(true);
    expect(new Date(kept.access_token_ends).getTime()).toBe(start + 900_000);
  });

  it("is the scopes that were asked when the token answer names none", async () => {
    m = await machine();
    m.standIn.grantedScope = () => undefined;
    approvingBrowser(m);
    expect(await login({ deviceCode: false }, map, m.io)).toBe(0);
    const kept = JSON.parse(await readFile(storePath(m), "utf8"));
    expect(kept.scopes).toHaveLength(10);
  });
});

describe("the pair of sign in server and API address", () => {
  it("finds a stored sign in only for the same pair: another GETCLEAN_BASE_URL or another issuer gets none", async () => {
    m = await machine();
    approvingBrowser(m);
    expect(await login({ deviceCode: false }, map, m.io)).toBe(0);
    const issuer = m.standIn.issuer;
    const as = (env: NodeJS.ProcessEnv) => storedSignIn({ ...m!.io, env });
    expect(await as({ GETCLEAN_AUTH_ISSUER: issuer })).toBeDefined();
    expect(await as({ GETCLEAN_AUTH_ISSUER: issuer, GETCLEAN_BASE_URL: "https://api.getclean.ai/" })).toBeDefined();
    expect(await as({ GETCLEAN_AUTH_ISSUER: issuer, GETCLEAN_BASE_URL: "" })).toBeDefined();
    expect(await as({ GETCLEAN_AUTH_ISSUER: issuer, GETCLEAN_BASE_URL: "http://127.0.0.1:8080" })).toBeUndefined();
    expect(await as({ GETCLEAN_AUTH_ISSUER: issuer, GETCLEAN_BASE_URL: "https://staging.example.invalid" })).toBeUndefined();
    expect(await as({ GETCLEAN_AUTH_ISSUER: issuer.replace("labs", "labz") })).toBeUndefined();
    expect(await as({})).toBeUndefined();
  });

  it("keeps the API's address in force at the sign in, and asks for the resource https://api.getclean.ai all the same", async () => {
    m = await machine();
    m.io.env = { ...m.io.env, GETCLEAN_BASE_URL: "http://127.0.0.1:8080" };
    approvingBrowser(m);
    expect(await login({ deviceCode: false }, map, m.io)).toBe(0);
    expect(new URL(m.opened[0]!).searchParams.get("resource")).toBe("https://api.getclean.ai");
    const kept = JSON.parse(await readFile(storePath(m), "utf8"));
    expect(kept.api).toBe("http://127.0.0.1:8080/");
    expect(await storedSignIn(m.io)).toBeDefined();
    expect(await storedSignIn({ ...m.io, env: { GETCLEAN_AUTH_ISSUER: m.standIn.issuer } })).toBeUndefined();
  });
});
