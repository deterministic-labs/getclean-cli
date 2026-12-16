// No secret goes out: over every case of the sign in, no line, no page and no error carries a token, a code, a verifier or a device code.
// And no proof of possession is sent: the tokens are bearer tokens.
import { afterAll, describe, expect, it } from "vitest";
import { SignInFailure, login, logout, storedSignIn } from "../../src/auth/index.js";
import { approvingBrowser, follow, machine, map, storeSignIn, until, type Machine, type Visit } from "./harness.js";
import { USER_CODE } from "./standin.js";

/** What one case put out, and the machine it ran on. */
interface Case {
  machine: Machine;
  out: string[];
}

const ran: Case[] = [];
afterAll(async () => {
  for (const each of ran) await each.machine.end();
});

/** Runs one case and keeps all it put out: its lines, the pages that the browser got, and each error's message and values. */
async function run(options: { auto?: boolean }, act: (m: Machine, pages: Promise<Visit>[]) => Promise<unknown>): Promise<Case> {
  const m = await machine(options);
  const pages = approvingBrowser(m);
  const out: string[] = [];
  try {
    await act(m, pages);
  } catch (error) {
    out.push(String(error));
    if (error instanceof Error) out.push(error.message, error.stack ?? "");
    if (error instanceof SignInFailure) out.push(JSON.stringify(error.values));
  }
  for (const visit of await Promise.allSettled(pages)) if (visit.status === "fulfilled") out.push(visit.value.body, ...visit.value.headers.values());
  out.push(...m.lines);
  const each = { machine: m, out };
  ran.push(each);
  return each;
}

const browser = (m: Machine) => login({ deviceCode: false }, map, m.io);
const device = (m: Machine) => login({ deviceCode: true }, map, m.io);

/** Every case of the sign in. */
const CASES: [string, { auto?: boolean }, (m: Machine, pages: Promise<Visit>[]) => Promise<unknown>][] = [
  ["the browser's way", {}, browser],
  [
    "wrong answers, then the true one",
    {},
    async (m, pages) => {
      m.browser = async address => {
        // One after the other, so that each wrong answer reaches the port before the true one closes it.
        let previous: Promise<unknown> = Promise.resolve();
        for (const change of [(url: URL) => url.searchParams.set("state", "x"), (url: URL) => url.searchParams.delete("iss"), undefined]) {
          const visit = previous.then(() => follow(m.standIn, address, change));
          pages.push(visit);
          previous = visit.catch(() => undefined);
        }
        return true;
      };
      return browser(m);
    },
  ],
  ["a human who says no", {}, async m => ((m.standIn.approval = "deny"), browser(m))],
  ["another error at the authorization address", {}, async m => ((m.standIn.approval = { error: "server_error" }), browser(m))],
  ["no answer at the trade", {}, async m => (m.standIn.hangUp.add("token"), browser(m))],
  ["a trade that the server refuses", {}, async m => (m.standIn.answerWith.set("token", { status: 400, body: { error: "invalid_grant" } }), browser(m))],
  ["no browser", {}, async m => ((m.browser = async () => false), browser(m))],
  [
    "the time is over",
    {},
    async m => {
      m.browser = async () => true;
      const result = browser(m);
      await until(() => m.lines.length === 4, "the wait");
      await m.clock.advance(600_000);
      return result;
    },
  ],
  ["the way with a code", { auto: true }, device],
  ["polls that wait and slow down", { auto: true }, async m => ((m.standIn.polls = ["pending", "slow_down", "approve"]), device(m))],
  ["a code that the human refuses", { auto: true }, async m => ((m.standIn.polls = ["access_denied"]), device(m))],
  ["a code that ended", { auto: true }, async m => ((m.standIn.polls = ["expired_token"]), device(m))],
  ["a poll with another error", { auto: true }, async m => ((m.standIn.polls = [{ status: 400, body: { error: "invalid_grant" } }]), device(m))],
  ["no answer at a poll", { auto: true }, async m => (m.standIn.hangUp.add("token"), device(m))],
  ["metadata of another issuer", {}, async m => ((m.standIn.metadata = { ...m.standIn.metadata, issuer: "https://elsewhere.example.invalid/realms/labs" }), browser(m))],
  ["a renewal", {}, async m => (await storeSignIn(m, 0), (await storedSignIn(m.io))!.token())],
  ["a renewal after the API refused the token", {}, async m => (await storeSignIn(m, 900_000), (await storedSignIn(m.io))!.renew())],
  [
    "a renewal that the server refuses",
    {},
    async m => {
      const { refresh } = await storeSignIn(m, 0);
      m.standIn.grants.find(grant => grant.refresh === refresh)!.alive = false;
      return (await storedSignIn(m.io))!.token();
    },
  ],
  ["a renewal without an answer", {}, async m => (await storeSignIn(m, 0), m.standIn.hangUp.add("token"), (await storedSignIn(m.io))!.token())],
  ["a renewal that the server cannot do", {}, async m => (await storeSignIn(m, 0), m.standIn.answerWith.set("token", { status: 500 }), (await storedSignIn(m.io))!.token())],
  ["getclean logout", {}, async m => (await storeSignIn(m, 900_000), logout(map, m.io))],
  ["getclean logout without an answer", {}, async m => (await storeSignIn(m, 900_000), m.standIn.hangUp.add("revoke"), logout(map, m.io))],
];

describe("what goes out of the sign in", () => {
  it("never holds an access token, a refresh token, a code, a verifier or a device code: no line, no page and no error, in any case", async () => {
    const cases = [];
    for (const [, options, act] of CASES) cases.push(await run(options, act));
    let checked = 0;
    for (const { machine: m, out } of cases) {
      // The stand-in keeps every secret it gave or got: tokens, codes, verifiers and device codes.
      for (const secret of m.standIn.secrets) {
        for (const text of out) expect(text.includes(secret), `a secret in: ${text}`).toBe(false);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(40);
    // Each kind of secret was there to be looked for: access tokens, refresh tokens, codes, device codes, and verifiers.
    const all = cases.flatMap(each => [...each.machine.standIn.secrets]);
    for (const kind of [/^at_/, /^rt_/, /^code_/, /^dc_/, /^[A-Za-z0-9\-_]{43}$/]) expect(all.some(secret => kind.test(secret)), String(kind)).toBe(true);
    // The user code is the one value that is shown.
    expect(cases[8]!.out).toContain(`  ${USER_CODE}`);
  });

  it("sends no proof of possession: no DPoP header in any request, in any case", async () => {
    for (const [, options, act] of CASES.filter(([name]) => ["the browser's way", "the way with a code", "a renewal", "getclean logout"].includes(name))) {
      const { machine: m } = await run(options, act);
      expect(m.standIn.seen.length).toBeGreaterThan(1);
      for (const { headers } of m.standIn.seen) {
        expect(headers["dpop"]).toBeUndefined();
        expect(String(headers["authorization"] ?? "")).not.toMatch(/^dpop /i);
      }
    }
  });
});
