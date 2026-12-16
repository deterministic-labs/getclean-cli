// The stored sign in that each command uses: when its access token is used, when it is renewed, the lock, and the end of a sign in.
import { spawnSync } from "node:child_process";
import { access, open, readFile, stat, utimes, writeFile, rm } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SignInEnded, storedSignIn } from "../../src/auth/index.js";
import { SignInStopped } from "../../src/auth/errors.js";
import { withLock } from "../../src/auth/lock.js";
import { signInFrom } from "../../src/auth/renew.js";
import { configFolder, lockOf, storeOf, type SecretStore, type StoredSignIn } from "../../src/auth/store.js";
import { machine, settle, storePath, storeSignIn, until, type Machine } from "./harness.js";

let m: Machine;
afterEach(async () => {
  await m?.end();
});

const kept = async (machine: Machine) => JSON.parse(await readFile(storePath(machine), "utf8"));
const exists = (path: string) => access(path).then(() => true, () => false);

describe("when the stored access token is used", () => {
  it("token() gives the stored access token while it lives for more than 60 seconds, and sends nothing", async () => {
    m = await machine();
    const { access } = await storeSignIn(m, 61_000);
    const signIn = (await storedSignIn(m.io))!;
    expect(await signIn.token()).toBe(access);
    expect(m.standIn.seen).toHaveLength(0);
  });

  it("token() renews when the access token lives for 60 seconds or less", async () => {
    m = await machine();
    const { access, refresh } = await storeSignIn(m, 60_000);
    const signIn = (await storedSignIn(m.io))!;
    const renewed = await signIn.token();
    expect(renewed).not.toBe(access);
    expect(m.standIn.refreshes).toBe(1);
    expect(m.standIn.at("token")[0]!.params).toEqual({ grant_type: "refresh_token", refresh_token: refresh, client_id: "getclean-cli" });
    // The new refresh token is kept, and the old one is spent.
    const now = await kept(m);
    expect(now.access_token).toBe(renewed);
    expect(now.refresh_token).not.toBe(refresh);
    expect(m.standIn.alive(now.refresh_token)).toBe(true);
    expect(new Date(now.access_token_ends).getTime()).toBe(m.clock.time + 900_000);
    // The renewed token lives, so the next call sends nothing.
    expect(await signIn.token()).toBe(renewed);
    expect(m.standIn.refreshes).toBe(1);
  });

  it("renew() always renews, even while the access token lives", async () => {
    m = await machine();
    const { access } = await storeSignIn(m, 900_000);
    const signIn = (await storedSignIn(m.io))!;
    const renewed = await signIn.renew();
    expect(renewed).not.toBe(access);
    expect(m.standIn.refreshes).toBe(1);
    expect(await signIn.renew()).not.toBe(renewed);
    expect(m.standIn.refreshes).toBe(2);
  });
});

describe("a renewal under one lock", () => {
  it("uses the token that another command renewed while it waited for the lock, and sends nothing", async () => {
    m = await machine();
    await storeSignIn(m, 0);
    // 3 commands that read the same stored sign in, whose access token has ended.
    const [first, second, third] = [(await storedSignIn(m.io))!, (await storedSignIn(m.io))!, (await storedSignIn(m.io))!];
    const renewed = await first.token();
    const sent = m.standIn.seen.length;
    expect(await second.token()).toBe(renewed);
    expect(await third.renew()).toBe(renewed);
    expect(m.standIn.seen).toHaveLength(sent);
    expect(m.standIn.refreshes).toBe(1);
    expect(m.standIn.alive((await kept(m)).refresh_token)).toBe(true);
    // A command that already holds that token and has it refused by the API renews it once more.
    expect(await second.renew()).not.toBe(renewed);
    expect(m.standIn.refreshes).toBe(2);
  });

  it("is held by a file made with exclusive create beside the store, which is gone after", async () => {
    m = await machine();
    await storeSignIn(m, 0);
    let release: () => void = () => undefined;
    m.standIn.holdRefresh = new Promise(resolve => (release = resolve));
    const lock = join(configFolder(m.io.env, m.home), "sign-in.lock");
    const renewal = (await storedSignIn(m.io))!.token();
    await until(() => m.standIn.refreshes === 1, "the refresh request");
    expect(lockOf(m.io)).toBe(lock);
    expect(await exists(lock)).toBe(true);
    // Exclusive create: no second holder can make the file while it is there.
    await expect(open(lock, "wx")).rejects.toMatchObject({ code: "EEXIST" });
    release();
    await renewal;
    expect(await exists(lock)).toBe(false);
  });

  it("waits while another process holds the lock, and goes on when it is let go", async () => {
    m = await machine();
    await storeSignIn(m, 0);
    const lock = lockOf(m.io);
    await writeFile(lock, "", { flag: "wx", mode: 0o600 });
    let done = false;
    const renewal = (await storedSignIn(m.io))!.token().then(token => {
      done = true;
      return token;
    });
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(done).toBe(false);
    expect(m.standIn.seen).toHaveLength(0);
    await rm(lock);
    await renewal;
    expect(m.standIn.refreshes).toBe(1);
  });

  it("takes a lock that nobody touched for more than 30 seconds as left behind", async () => {
    m = await machine();
    await storeSignIn(m, 0);
    const lock = lockOf(m.io);
    await writeFile(lock, "", { flag: "wx", mode: 0o600 });
    const long = new Date(Date.now() - 31_000);
    await utimes(lock, long, long);
    await (await storedSignIn(m.io))!.token();
    expect(m.standIn.refreshes).toBe(1);
    expect(await exists(lock)).toBe(false);
  });

  /** A lock as a process of this machine makes it: the file names its holder. */
  const heldBy = (pid: number) => JSON.stringify({ pid, host: hostname() });

  it("does not take the lock of a holder that lives, though nobody touched it for longer than 30 seconds: a process that stands still is not gone", async () => {
    m = await machine();
    await storeSignIn(m, 0);
    const lock = lockOf(m.io);
    await writeFile(lock, heldBy(process.pid), { flag: "wx", mode: 0o600 });
    const long = new Date(Date.now() - 31_000);
    await utimes(lock, long, long);
    let done = false;
    const renewal = (await storedSignIn(m.io))!.token().then(token => {
      done = true;
      return token;
    });
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(done).toBe(false);
    expect(m.standIn.seen).toHaveLength(0);
    await rm(lock);
    await renewal;
    expect(m.standIn.refreshes).toBe(1);
  });

  it("takes the lock of a holder that is gone at once, however new the lock is", async () => {
    m = await machine();
    await storeSignIn(m, 0);
    const lock = lockOf(m.io);
    // A process that has ended: its id names no process any more.
    const gone = spawnSync(process.execPath, ["-e", ""]).pid!;
    await writeFile(lock, heldBy(gone), { flag: "wx", mode: 0o600 });
    await (await storedSignIn(m.io))!.token();
    expect(m.standIn.refreshes).toBe(1);
    expect(await exists(lock)).toBe(false);
  }, 3000);

  it("takes the lock of a holder that lives if it did not touch the lock for the whole time that this process watched it", async () => {
    m = await machine();
    await storeSignIn(m, 0);
    const lock = lockOf(m.io);
    await writeFile(lock, heldBy(process.pid), { flag: "wx", mode: 0o600 });
    const first = (await storeOf(m.io).read())!;
    const began = Date.now();
    await signInFrom(m.io, storeOf(m.io), lock, first, { leftBehind: 30_000, touch: 10_000, retry: 5, stopped: 200 }).token();
    expect(Date.now() - began).toBeGreaterThanOrEqual(190);
    expect(m.standIn.refreshes).toBe(1);
  });

  it("sends no spent refresh token if its lock was taken over while it stood still before its request: it reads the store again", async () => {
    m = await machine();
    const { refresh } = await storeSignIn(m, 0);
    const lock = lockOf(m.io);
    const real = m.io.fetch;
    let taken = false;
    // While this command reads the sign in server's metadata, another one takes its lock over, renews, stores and lets go.
    m.io.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const answer = await real(input, init);
      if (!taken) {
        taken = true;
        await rm(lock);
        const stored = (await storeOf(m.io).read())!;
        await storeOf(m.io).write({ ...stored, accessToken: "the-token-of-the-other-command", accessTokenEnds: new Date(m.io.now().getTime() + 900_000) });
      }
      return answer;
    }) as typeof fetch;
    expect(await (await storedSignIn(m.io))!.token()).toBe("the-token-of-the-other-command");
    expect(m.standIn.refreshes).toBe(0);
    expect(m.standIn.alive(refresh)).toBe(true);
  });

  it("keeps the lock of a living holder however long it holds it, since the holder touches it", async () => {
    m = await machine();
    const lock = join(m.home, "probe.lock");
    const times = { leftBehind: 150, touch: 50, retry: 5, stopped: 60_000 };
    const order: string[] = [];
    const holder = withLock(
      lock,
      async () => {
        order.push("first in");
        await new Promise(resolve => setTimeout(resolve, 600));
        order.push("first out");
      },
      times,
    );
    await until(() => order.length === 1, "the first holder");
    await withLock(lock, async () => order.push("second in"), times);
    await holder;
    expect(order).toEqual(["first in", "first out", "second in"]);
  });

  it("writes the new refresh token to the store before it gives the new access token", async () => {
    m = await machine();
    await storeSignIn(m, 0);
    const real = storeOf(m.io);
    const events: string[] = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>(resolve => (release = resolve));
    const store: SecretStore = {
      ...real,
      async write(signIn: StoredSignIn) {
        events.push("write started");
        await held;
        await real.write(signIn);
        events.push(`written ${signIn.refreshToken}`);
      },
    };
    const signIn = signInFrom(m.io, store, lockOf(m.io), (await real.read())!);
    const token = signIn.token().then(value => {
      events.push(`given ${value}`);
      return value;
    });
    await until(() => events.length === 1, "the write");
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(events).toEqual(["write started"]);
    release();
    const given = await token;
    const now = await kept(m);
    expect(events).toEqual(["write started", `written ${now.refresh_token}`, `given ${given}`]);
  });

  it("gives no access token when the new refresh token could not be written", async () => {
    m = await machine();
    await storeSignIn(m, 0);
    const real = storeOf(m.io);
    const store: SecretStore = {
      ...real,
      write: async () => {
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      },
    };
    const signIn = signInFrom(m.io, store, lockOf(m.io), (await real.read())!);
    await expect(signIn.token()).rejects.toMatchObject({ code: "ENOSPC" });
  });
});

describe("a lock that a stopped process left behind", () => {
  it("is not removed by a process while another process is taking it over, so that 2 never hold it at once", async () => {
    m = await machine();
    const lock = join(m.home, "left.lock");
    const times = { leftBehind: 300, touch: 100, retry: 5, stopped: 60_000 };
    await writeFile(lock, "", { flag: "wx", mode: 0o600 });
    const long = new Date(Date.now() - 5_000);
    await utimes(lock, long, long);
    const seen = await stat(lock, { bigint: true });
    // The claim of the other process, made a moment ago: the name of the lock with its identity.
    const claim = `${lock}.${seen.ino}.${seen.mtimeNs}`;
    await writeFile(claim, "", { flag: "wx", mode: 0o600 });
    let entered = false;
    const waiting = withLock(lock, async () => void (entered = true), times);
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(entered).toBe(false);
    expect((await stat(lock, { bigint: true })).ino).toBe(seen.ino);
    // A claim that is itself left behind is removed after the same time, and then the lock is taken over.
    await waiting;
    expect(entered).toBe(true);
    expect(await exists(lock)).toBe(false);
    expect(await exists(claim)).toBe(false);
  });
});

describe("a renewal that the sign in server cannot do", () => {
  it("throws a failure that names the server's own failure, with exit 1, and keeps the store as it was", async () => {
    m = await machine();
    await storeSignIn(m, 0);
    const before = await readFile(storePath(m), "utf8");
    m.standIn.answerWith.set("token", { status: 503 });
    const error = await (await storedSignIn(m.io))!.token().catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ sentence: "sign_in_server_failed", values: { address: m.standIn.origin, status: "503" }, exit: 1 });
    expect(await readFile(storePath(m), "utf8")).toBe(before);
  });
});

describe("the end of a sign in", () => {
  it("removes the store and throws SignInEnded when the server answers invalid_grant", async () => {
    m = await machine();
    const { refresh } = await storeSignIn(m, 0);
    // The human ended it at the server.
    m.standIn.grants.find(grant => grant.refresh === refresh)!.alive = false;
    await expect((await storedSignIn(m.io))!.token()).rejects.toBeInstanceOf(SignInEnded);
    expect(await exists(storePath(m))).toBe(false);
  });

  it("removes the store and throws SignInEnded when a replaced refresh token came back and the server ended the whole sign in", async () => {
    m = await machine();
    const { refresh } = await storeSignIn(m, 0);
    const signIn = (await storedSignIn(m.io))!;
    await signIn.token();
    // Another copy of the old refresh token comes back to the server, as from a stolen copy.
    await m.standIn.fetch(`${m.standIn.origin}${m.standIn.paths.token}`, {
      method: "POST",
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: "getclean-cli" }),
    });
    await expect(signIn.renew()).rejects.toBeInstanceOf(SignInEnded);
    expect(await exists(storePath(m))).toBe(false);
  });

  it("throws SignInEnded and leaves the store alone when, while it waited, another command signed out or signed in for another pair", async () => {
    m = await machine();
    await storeSignIn(m, 0);
    const signIn = (await storedSignIn(m.io))!;
    await storeOf(m.io).remove();
    await expect(signIn.token()).rejects.toBeInstanceOf(SignInEnded);
    await storeOf(m.io).write({
      issuer: m.standIn.issuer,
      api: "http://127.0.0.1:8080/",
      scopes: [],
      refreshToken: "another",
      accessToken: "another",
      accessTokenEnds: new Date(0),
    });
    await expect(signIn.renew()).rejects.toBeInstanceOf(SignInEnded);
    expect((await kept(m)).refresh_token).toBe("another");
    expect(m.standIn.seen).toHaveLength(0);
  });
});


describe("a stop while a renewal is under way", () => {
  it("settled waits for a renewal whose request has gone out, until the new refresh token is stored", async () => {
    m = await machine();
    await storeSignIn(m, 0);
    let release!: () => void;
    m.standIn.holdRefresh = new Promise<void>(resolve => (release = resolve));
    const signIn = (await storedSignIn(m.io))!;
    const pending = signIn.token();
    await until(() => m.standIn.at("token").length === 1, "the refresh request");
    let settled = false;
    const waiting = signIn.settled().then(() => (settled = true));
    await settle();
    expect(settled).toBe(false);
    release();
    await waiting;
    // The token that the server gave is the stored one: the next command can renew with it.
    expect(m.standIn.alive((await kept(m)).refresh_token)).toBe(true);
    await pending;
  });

  it("sends no refresh token if the stop comes after the lock is taken and before the request", async () => {
    m = await machine();
    const { refresh } = await storeSignIn(m, 0);
    const stop = new AbortController();
    m.io.stop = stop.signal;
    const real = m.io.fetch;
    // The stop comes while the sign in server's metadata is read, which is the step before the request.
    m.io.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const answer = await real(input, init);
      stop.abort("SIGINT");
      return answer;
    }) as typeof fetch;
    await expect((await storedSignIn(m.io))!.token()).rejects.toBeInstanceOf(SignInStopped);
    expect(m.standIn.at("token")).toHaveLength(0);
    expect(m.standIn.alive(refresh)).toBe(true);
    expect(await exists(lockOf(m.io))).toBe(false);
  });

  it("settled does not wait for a renewal that has sent nothing, and after a stop that renewal sends nothing", async () => {
    m = await machine();
    await storeSignIn(m, 0);
    const lock = lockOf(m.io);
    await writeFile(lock, JSON.stringify({ pid: process.pid, host: hostname() }), { flag: "wx", mode: 0o600 });
    const stop = new AbortController();
    m.io.stop = stop.signal;
    const signIn = (await storedSignIn(m.io))!;
    const pending = signIn.token();
    pending.catch(() => undefined);
    await settle();
    await signIn.settled();
    stop.abort("SIGINT");
    await rm(lock);
    await expect(pending).rejects.toBeInstanceOf(SignInStopped);
    expect(m.standIn.seen).toHaveLength(0);
  });
});
