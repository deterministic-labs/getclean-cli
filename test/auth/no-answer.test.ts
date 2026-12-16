// No answer from the sign in server: at each step of getclean login, and at a renewal.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { SignInFailure, login, saidOf, storedSignIn } from "../../src/auth/index.js";
import { ask, causeOf } from "../../src/auth/server.js";
import { say } from "../../src/say.js";
import { approvingBrowser, machine, map, storePath, storeSignIn, type Machine } from "./harness.js";
import { routedFetch } from "./route.js";
import { readFile } from "node:fs/promises";

let m: Machine;
afterEach(async () => {
  await m?.end();
});

/** An address on this machine where nothing listens: a port that the system gave and that was closed again. */
async function closedAddress(): Promise<string> {
  const probe = createServer();
  await new Promise<void>(resolve => probe.listen({ host: "127.0.0.1", port: 0 }, resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

const noAnswer = (address: string, reason: string) => say(map, "sign_in_no_answer", { address, reason });

describe("no answer from the sign in server", () => {
  it("at the metadata: says sign_in_no_answer with the server's origin and the cause, and ends with 1", async () => {
    m = await machine();
    m.standIn.fetch = routedFetch({ [m.standIn.origin]: await closedAddress() });
    expect(await login({ deviceCode: false }, map, m.io)).toBe(1);
    expect(m.lines).toEqual([noAnswer(m.standIn.origin, say(map, "reason_refused"))]);
    expect(m.opened).toHaveLength(0);
  });

  it("at the trade of the code: says sign_in_no_answer and ends with 1", async () => {
    m = await machine();
    m.standIn.hangUp.add("token");
    approvingBrowser(m);
    expect(await login({ deviceCode: false }, map, m.io)).toBe(1);
    expect(m.lines.at(-1)).toBe(noAnswer(m.standIn.origin, "other side closed"));
  });

  it("at the device address: says sign_in_no_answer and ends with 1", async () => {
    m = await machine({ auto: true });
    m.standIn.hangUp.add("device");
    expect(await login({ deviceCode: true }, map, m.io)).toBe(1);
    expect(m.lines).toEqual([noAnswer(m.standIn.origin, "other side closed")]);
  });

  it("at a poll: says sign_in_no_answer and ends with 1", async () => {
    m = await machine({ auto: true });
    m.standIn.hangUp.add("token");
    expect(await login({ deviceCode: true }, map, m.io)).toBe(1);
    expect(m.lines.at(-1)).toBe(noAnswer(m.standIn.origin, "other side closed"));
  });

  it("names a name that was not found, a refused connection and an answer that did not come in time by the command map's own words, and any other cause in the system's own", () => {
    const failed = (cause: Error) => new TypeError("fetch failed", { cause });
    const said = (error: unknown) => saidOf(map, { sentence: "sign_in_no_answer", values: { address: "https://auth.example.invalid", ...causeOf(error, 120) } });
    const no = (reason: string) => noAnswer("https://auth.example.invalid", reason);
    expect(said(failed(Object.assign(new Error("getaddrinfo ENOTFOUND auth.example.invalid"), { code: "ENOTFOUND" })))).toBe(no(say(map, "reason_name_not_found")));
    expect(said(failed(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" })))).toBe(no(say(map, "reason_refused")));
    const refusedTwice = Object.assign(new AggregateError([Object.assign(new Error("connect ECONNREFUSED ::1:443"), { code: "ECONNREFUSED" })], ""), {});
    expect(said(failed(refusedTwice))).toBe(no(say(map, "reason_refused")));
    expect(said(new DOMException("The operation was aborted due to timeout", "TimeoutError"))).toBe(no(say(map, "reason_no_answer_in", { seconds: "120" })));
    expect(said(failed(Object.assign(new Error("unable to verify the first certificate"), { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" })))).toBe(no("unable to verify the first certificate"));
  });

  it("waits for an answer no longer than its bound, and then says that no answer came in that time", async () => {
    m = await machine();
    await storeSignIn(m, 0);
    // The token address takes the request and never answers it.
    let release: () => void = () => undefined;
    m.standIn.holdRefresh = new Promise(resolve => (release = resolve));
    const address = `${m.standIn.origin}${m.standIn.paths.token}`;
    const started = Date.now();
    const error = await ask(m.io, address, { grant_type: "refresh_token", refresh_token: "a-token", client_id: "getclean-cli" }, 0.2).catch((thrown: unknown) => thrown);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(error).toBeInstanceOf(SignInFailure);
    expect(error).toMatchObject({ sentence: "sign_in_no_answer", exit: 1, values: { address: m.standIn.origin, reason_sentence: "reason_no_answer_in", seconds: "0.2" } });
    release();
  });

  it("at a renewal: throws SignInFailure for sign_in_no_answer with exit 1, and keeps the store as it was", async () => {
    m = await machine();
    await storeSignIn(m, 0);
    const before = await readFile(storePath(m), "utf8");
    m.standIn.hangUp.add("token");
    const error = await (await storedSignIn(m.io))!.token().catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(SignInFailure);
    expect(error).toMatchObject({ sentence: "sign_in_no_answer", values: { address: m.standIn.origin, reason: "other side closed" }, exit: 1 });
    expect(await readFile(storePath(m), "utf8")).toBe(before);
  });
});
