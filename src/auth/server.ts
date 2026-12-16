// The requests to the sign in server, and how its answers are read.
// Every address comes from the server's metadata (RFC 8414). The one address built here is the metadata's own.
import { REQUEST_SECONDS } from "./config.js";
import { SignInFailure } from "./errors.js";
import type { SignInIO } from "./io.js";

/** The addresses of the metadata that a step of the sign in uses. */
export type Endpoint = "authorization_endpoint" | "token_endpoint" | "device_authorization_endpoint" | "revocation_endpoint";

export interface Answer {
  status: number;
  /** The body read as JSON, or undefined if it is not JSON. */
  body: unknown;
  /** The origin that answered, for the sentences that name the server. */
  address: string;
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A value that a terminal can show as it is: it has no control character, so it cannot redraw the screen. */
export const printable = (text: string): boolean => !/[\u0000-\u001f\u007f-\u009f]/.test(text);

/** An error code written in the only characters that RFC 6749 allows it (4.1.2.1 and 5.2), or undefined. */
export const errorCode = (value: unknown): string | undefined =>
  typeof value === "string" && /^[\x20\x21\x23-\x5b\x5d-\x7e]+$/.test(value) ? value : undefined;

/** An https address without a fragment. RFC 6749 (3.1 and 3.2), RFC 8628 (3.1) and RFC 7009 (2) ask TLS of each address of the sign in. */
export function isHttps(address: string): boolean {
  try {
    return new URL(address).protocol === "https:" && !address.includes("#");
  } catch {
    return false;
  }
}

const codeOf = (error: unknown): unknown => (typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined);

/**
 * Why a request got no answer, as values for the sentence that says so: the name of the command map's own words for a name
 * that was not found, for a refused connection and for an answer that did not come in time, else the system's own words.
 */
export function causeOf(error: unknown, seconds: number): Record<string, string> {
  let cause = error;
  if (cause instanceof Error && cause.name === "TimeoutError") return { reason_sentence: "reason_no_answer_in", seconds: String(seconds) };
  while (cause instanceof Error && cause.cause !== undefined) cause = cause.cause;
  const first = cause instanceof AggregateError ? cause.errors[0] : undefined;
  const code = codeOf(cause) ?? codeOf(first);
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return { reason_sentence: "reason_name_not_found" };
  if (code === "ECONNREFUSED") return { reason_sentence: "reason_refused" };
  const said = [cause, first].find(each => each instanceof Error && each.message !== "");
  if (said instanceof Error) return { reason: said.message };
  return { reason: typeof code === "string" ? code : String(cause) };
}

/**
 * One request to the sign in server: a GET, or a POST of a form (RFC 6749, appendix B).
 * No answer at all stops the sign in. A redirect is not followed, so that no secret is sent on to another address.
 */
export async function ask(io: SignInIO, address: string, form?: Record<string, string>, seconds = REQUEST_SECONDS): Promise<Answer> {
  const origin = new URL(address).origin;
  const init: RequestInit =
    form === undefined
      ? { method: "GET", headers: { accept: "application/json" }, redirect: "manual" }
      : { method: "POST", headers: { accept: "application/json" }, body: new URLSearchParams(form), redirect: "manual" };
  try {
    // A server that takes the connection and never answers would hold the command, and the lock of a renewal, without end.
    const response = await io.fetch(address, { ...init, signal: AbortSignal.timeout(seconds * 1000) });
    const text = await response.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    return { status: response.status, body, address: origin };
  } catch (error) {
    throw new SignInFailure("sign_in_no_answer", { address: origin, ...causeOf(error, seconds) }, 1);
  }
}

/** The error code of an answer in the form of RFC 6749, 5.2. */
export const errorOf = (answer: Answer): string | undefined => (isObject(answer.body) ? errorCode(answer.body["error"]) : undefined);

/**
 * The end of a step whose answer cannot be used. A status of 500 or more is the server's own failure, exit 1:
 * the same command can work later. Any other answer leaves the sign in unfinished, exit 8.
 */
export const unusable = (answer: Answer): SignInFailure =>
  answer.status >= 500
    ? new SignInFailure("sign_in_server_failed", { address: answer.address, status: String(answer.status) }, 1)
    : new SignInFailure("sign_in_failed", { address: answer.address, error: errorOf(answer), status: answer.status === 200 ? undefined : String(answer.status) }, 8);

/** An issuer is an https URL with no query and no fragment. RFC 8414, 2. */
export function checkIssuer(issuer: string): void {
  let url: URL | undefined;
  try {
    url = new URL(issuer);
  } catch {
    url = undefined;
  }
  if (url?.protocol !== "https:" || issuer.includes("?") || issuer.includes("#")) {
    throw new SignInFailure("sign_in_bad_issuer", { issuer: printable(issuer) ? issuer : undefined }, 2);
  }
}

/** The well-known string goes between the host and the issuer's path, and any "/" that ends the path is removed. RFC 8414, 3 and 3.1. */
export function metadataAddress(issuer: string): string {
  const url = new URL(issuer);
  return `${url.origin}/.well-known/oauth-authorization-server${url.pathname.replace(/\/+$/, "")}`;
}

/**
 * Reads the sign in server's metadata, and the addresses that a step needs, each of them https.
 * The metadata is used only if the issuer it names is, letter for letter, the issuer it was read for. RFC 8414, 3.3 and 4.
 */
export async function readMetadata<E extends Endpoint>(io: SignInIO, issuer: string, needs: readonly E[], namesItself = false): Promise<Record<E, string>> {
  checkIssuer(issuer);
  const answer = await ask(io, metadataAddress(issuer));
  const body = answer.body;
  const bad = (named?: unknown) =>
    new SignInFailure(
      "sign_in_bad_metadata",
      {
        address: answer.address,
        issuer: typeof named === "string" && printable(named) ? named : undefined,
        status: answer.status === 200 ? undefined : String(answer.status),
      },
      1,
    );
  if (answer.status !== 200 || !isObject(body)) throw bad();
  if (body["issuer"] !== issuer) throw bad(body["issuer"]);
  // The browser's way trusts an answer only if it names the sign in server that sent it (RFC 9207). A server that does not
  // say that it names itself in its answers would have each of its answers refused, so the sign in stops here.
  if (namesItself && body["authorization_response_iss_parameter_supported"] !== true) throw bad();
  const found = {} as Record<E, string>;
  for (const need of needs) {
    const value = body[need];
    if (typeof value !== "string" || !isHttps(value)) throw bad();
    found[need] = value;
  }
  return found;
}

export interface Tokens {
  accessToken: string;
  refreshToken: string | undefined;
  /** The scope that the answer names, or undefined if it names none. */
  scope: string | undefined;
  /** How long the access token lives. A lifetime that is missing counts as none, so the token is renewed before its first use. */
  seconds: number;
}

/** A token answer of RFC 6749, 5.1 that can be used: a bearer token, since a type that is not understood is not used (7.1), with its access token. */
export function tokensOf(body: unknown): Tokens | undefined {
  if (!isObject(body)) return undefined;
  const { access_token: accessToken, token_type: type, expires_in: expiresIn, refresh_token: refreshToken, scope } = body;
  if (typeof accessToken !== "string" || accessToken === "") return undefined;
  if (typeof type !== "string" || type.toLowerCase() !== "bearer") return undefined;
  if (refreshToken !== undefined && (typeof refreshToken !== "string" || refreshToken === "")) return undefined;
  if (scope !== undefined && typeof scope !== "string") return undefined;
  const seconds = typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 0;
  return { accessToken, refreshToken, scope, seconds };
}
