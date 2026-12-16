// getclean login and getclean logout.
// The browser's way is the authorization code with PKCE on a loopback port (RFC 8252); the way with a code is the device grant with PKCE (RFC 8628).
import { say } from "../say.js";
import type { CommandMap } from "../types.js";
import { openPort, page, type PageKind } from "./callback.js";
import {
  API,
  BROWSER_WAIT_SECONDS,
  CLIENT_ID,
  DEFAULT_INTERVAL_SECONDS,
  DEVICE_GRANT,
  SCOPES,
  SLOW_DOWN_SECONDS,
  apiOf,
  issuerOf,
} from "./config.js";
import { SignInFailure, saidOf } from "./errors.js";
import type { SignInIO } from "./io.js";
import { withLock } from "./lock.js";
import { challengeOf, newState, newVerifier } from "./pkce.js";
import { ask, errorOf, isHttps, isObject, printable, readMetadata, tokensOf, unusable, type Tokens } from "./server.js";
import { lockOf, storeOf } from "./store.js";

type Ending = "refused" | "timeout" | "no_browser";
type Got = { kind: "tokens"; tokens: Tokens; refreshToken: string } | { kind: Ending };

const ENDING: Record<Ending, string> = { refused: "sign_in_refused", timeout: "sign_in_timeout", no_browser: "login_no_browser" };
const PAGE: Record<PageKind, string> = { signed_in: "page_signed_in", refused: "page_refused", wrong: "page_wrong", failed: "page_failed" };

const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

/** A request to the token address whose answer has to bring tokens. One without a refresh token cannot be kept, since it could not be renewed. */
async function tokensAt(io: SignInIO, address: string, form: Record<string, string>): Promise<Got> {
  const answer = await ask(io, address, form);
  const tokens = answer.status === 200 ? tokensOf(answer.body) : undefined;
  if (tokens?.refreshToken === undefined) throw unusable(answer);
  return { kind: "tokens", tokens, refreshToken: tokens.refreshToken };
}

/** The authorization address with the request's parameters. A query that the address has is kept, and each parameter is there once. RFC 6749, 3.1. */
function authorizationAddress(endpoint: string, request: { redirectUri: string; state: string; challenge: string }): string {
  const url = new URL(endpoint);
  const parameters = {
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: request.redirectUri,
    scope: SCOPES.join(" "),
    state: request.state,
    code_challenge: request.challenge,
    code_challenge_method: "S256",
    resource: API,
  };
  for (const [name, value] of Object.entries(parameters)) url.searchParams.set(name, value);
  return url.href;
}

/** The end of a wait on the sign in's clock. It looks at the clock once a second at most, so that no timer outlives the wait by more than a second. */
function waitFor(io: SignInIO, seconds: number): { over: Promise<{ kind: "timeout" }>; stop(): void } {
  const end = io.now().getTime() + seconds * 1000;
  let stopped = false;
  const over = (async (): Promise<{ kind: "timeout" }> => {
    for (;;) {
      const left = end - io.now().getTime();
      if (left <= 0) return { kind: "timeout" };
      await io.sleep(Math.min(left, 1000));
      if (stopped) return never();
    }
  })();
  return {
    over,
    stop: () => {
      stopped = true;
    },
  };
}

async function inBrowser(map: CommandMap, io: SignInIO, issuer: string, keep: (got: Got & { kind: "tokens" }) => Promise<void>): Promise<Got> {
  const endpoints = await readMetadata(io, issuer, ["authorization_endpoint", "token_endpoint"], true);
  const verifier = newVerifier();
  const state = newState();
  const port = await openPort({ state, issuer }, kind => page(say(map, PAGE[kind])));
  try {
    const redirectUri = `http://127.0.0.1:${port.port}/callback`;
    const address = authorizationAddress(endpoints.authorization_endpoint, { redirectUri, state, challenge: challengeOf(verifier) });
    io.say(say(map, "login_opening"));
    io.say(say(map, "login_address"));
    io.say(`  ${address}`);
    io.say(say(map, "login_waiting", { minutes: String(BROWSER_WAIT_SECONDS / 60) }));
    const wait = waitFor(io, BROWSER_WAIT_SECONDS);
    // A browser that could not be started ends the wait. One that was started leaves it to the answer.
    const started = io.open(address).then(
      opened => (opened ? never<{ kind: "no_browser" }>() : { kind: "no_browser" as const }),
      () => ({ kind: "no_browser" as const }),
    );
    const outcome = await Promise.race([port.answer, started, wait.over]);
    wait.stop();
    if (outcome.kind === "code") {
      // The page in the browser says that the human is signed in only once that is true: the code is traded and the sign in is stored.
      try {
        const got = await tokensAt(io, endpoints.token_endpoint, {
          grant_type: "authorization_code",
          code: outcome.code,
          redirect_uri: redirectUri,
          client_id: CLIENT_ID,
          code_verifier: verifier,
        });
        if (got.kind === "tokens") await keep(got);
        await outcome.show("signed_in");
        return got;
      } catch (error) {
        await outcome.show("failed");
        throw error;
      }
    }
    if (outcome.kind === "failed") {
      // These 2 errors stand for a status of 500 and 503, which a redirect cannot carry (RFC 6749, 4.1.2.1): the server's own failure.
      const serverFailed = outcome.error === "server_error" || outcome.error === "temporarily_unavailable";
      throw new SignInFailure("sign_in_failed", { address: new URL(endpoints.authorization_endpoint).origin, error: outcome.error }, serverFailed ? 1 : 8);
    }
    return outcome;
  } finally {
    await port.close();
  }
}

const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

/** The device authorization answer of RFC 8628, 3.2, when it can be used: an https address and a code that show as they are, and times above 0. */
function codesOf(body: unknown) {
  if (!isObject(body)) return undefined;
  const { device_code: deviceCode, user_code: userCode, verification_uri: verificationUri, expires_in: expiresIn, interval = DEFAULT_INTERVAL_SECONDS } = body;
  if (typeof deviceCode !== "string" || deviceCode === "") return undefined;
  if (typeof userCode !== "string" || userCode === "" || !printable(userCode)) return undefined;
  if (typeof verificationUri !== "string" || !isHttps(verificationUri) || !printable(verificationUri)) return undefined;
  if (!positive(expiresIn) || !positive(interval)) return undefined;
  return { deviceCode, userCode, verificationUri, expiresIn, interval };
}

async function withCode(map: CommandMap, io: SignInIO, issuer: string): Promise<Got> {
  const endpoints = await readMetadata(io, issuer, ["device_authorization_endpoint", "token_endpoint"]);
  const verifier = newVerifier();
  const start = await ask(io, endpoints.device_authorization_endpoint, {
    client_id: CLIENT_ID,
    scope: SCOPES.join(" "),
    resource: API,
    code_challenge: challengeOf(verifier),
    code_challenge_method: "S256",
  });
  const codes = start.status === 200 ? codesOf(start.body) : undefined;
  if (codes === undefined) throw unusable(start);
  // The address and the code apart. The address with the code inside is never shown: the code has to be typed. RFC 8628, 3.3.1 and 5.4.
  io.say(say(map, "device_open"));
  io.say(`  ${codes.verificationUri}`);
  io.say(say(map, "device_code"));
  io.say(`  ${codes.userCode}`);
  io.say(say(map, "device_warn"));
  io.say(say(map, "device_waiting", { minutes: String(Math.ceil(codes.expiresIn / 60)) }));
  const end = io.now().getTime() + codes.expiresIn * 1000;
  let interval = codes.interval;
  for (;;) {
    const left = end - io.now().getTime();
    if (left <= 0) return { kind: "timeout" };
    await io.sleep(Math.min(interval * 1000, left));
    if (io.now().getTime() >= end) return { kind: "timeout" };
    const answer = await ask(io, endpoints.token_endpoint, {
      grant_type: DEVICE_GRANT,
      device_code: codes.deviceCode,
      client_id: CLIENT_ID,
      code_verifier: verifier,
    });
    if (answer.status === 200) {
      const tokens = tokensOf(answer.body);
      if (tokens?.refreshToken === undefined) throw unusable(answer);
      return { kind: "tokens", tokens, refreshToken: tokens.refreshToken };
    }
    // RFC 8628, 3.5: 2 errors go on polling, and any other one stops it.
    const error = errorOf(answer);
    if (error === "authorization_pending") continue;
    if (error === "slow_down") {
      interval += SLOW_DOWN_SECONDS;
      continue;
    }
    if (error === "access_denied") return { kind: "refused" };
    if (error === "expired_token") return { kind: "timeout" };
    throw unusable(answer);
  }
}

/**
 * Signs in, in the browser or with a code, and stores the sign in.
 * Returns the exit code: 0 signed in; 8 not approved, not finished in time, or no browser; 1 the sign in server gave no answer.
 */
export async function login(options: { deviceCode: boolean }, map: CommandMap, io: SignInIO): Promise<number> {
  try {
    const issuer = issuerOf(io.env);
    const store = storeOf(io);
    const keep = ({ tokens, refreshToken }: Got & { kind: "tokens" }) =>
      withLock(lockOf(io), () =>
        store.write({
          issuer,
          api: apiOf(io.env),
          // An answer that names no scope gave the scope that was asked. RFC 6749, 5.1.
          scopes: tokens.scope === undefined ? [...SCOPES] : tokens.scope.split(" ").filter(scope => scope !== ""),
          refreshToken,
          accessToken: tokens.accessToken,
          accessTokenEnds: new Date(io.now().getTime() + tokens.seconds * 1000),
        }),
      );
    const got = options.deviceCode ? await withCode(map, io, issuer) : await inBrowser(map, io, issuer, keep);
    if (got.kind !== "tokens") {
      io.say(say(map, ENDING[got.kind]));
      return 8;
    }
    if (options.deviceCode) await keep(got);
    io.say(say(map, "signed_in", { place: store.place(map) }));
    return 0;
  } catch (error) {
    if (!(error instanceof SignInFailure)) throw error;
    io.say(saidOf(map, error));
    return error.exit;
  }
}

/**
 * Ends the sign in at the sign in server (RFC 7009) and removes it from this machine.
 * Returns 0 when it was ended there or nothing was stored, and 1 when it was removed from this machine alone.
 */
export async function logout(map: CommandMap, io: SignInIO): Promise<number> {
  const store = storeOf(io);
  const nothing = async () => {
    // What cannot be read as a sign in is no sign in, and it is removed too.
    await store.remove();
    io.say(say(map, "no_sign_in"));
    return 0;
  };
  if ((await store.read()) === undefined) return nothing();
  return withLock(lockOf(io), async () => {
    const stored = await store.read();
    if (stored === undefined) return nothing();
    let ended = false;
    /** The status code of an answer that did not end the sign in. */
    let status: number | undefined;
    try {
      // The refresh token goes to the sign in server that gave it, and to no other.
      const { revocation_endpoint: address } = await readMetadata(io, stored.issuer, ["revocation_endpoint"]);
      const answer = await ask(io, address, { token: stored.refreshToken, token_type_hint: "refresh_token", client_id: CLIENT_ID });
      // 200 also for a token that had already ended. RFC 7009, 2.2.
      ended = answer.status === 200;
      if (!ended) status = answer.status;
    } catch (error) {
      if (!(error instanceof SignInFailure)) {
        await store.remove();
        throw error;
      }
    }
    await store.remove();
    // An answer with an error is said as what it is. Only no answer is said as no answer.
    io.say(ended ? say(map, "signed_out") : status !== undefined ? say(map, "signed_out_status", { status: String(status) }) : say(map, "signed_out_here"));
    return ended ? 0 : 1;
  });
}
