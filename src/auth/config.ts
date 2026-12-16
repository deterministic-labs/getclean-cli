// The fixed names of the sign in, and the values of the environment that choose another sign in server or another API.
import { API } from "../address.js";

/** getclean's sign in server, when GETCLEAN_AUTH_ISSUER names no other. */
export const DEFAULT_ISSUER = "https://auth.deterministiclabs.ai/realms/labs";

/** The API's address when GETCLEAN_BASE_URL names no other. It is also the resource that every sign in asks for, so that a token names the API alone. */
export { API };

/** The command line's client at the sign in server: public, with no secret. */
export const CLIENT_ID = "getclean-cli";

/** What getclean login asks to be allowed: the API's nine scopes, and offline_access, so that the sign in outlives the browser's session. */
export const SCOPES = [
  "contents:delete",
  "contents:model",
  "contents:fetch",
  "search:run",
  "jobs:cancel",
  "contents:read",
  "jobs:read",
  "search:read",
  "limits:read",
  "offline_access",
] as const;

/** How long one request to the sign in server waits for its answer, in seconds. */
export const REQUEST_SECONDS = 120;

/** How long the browser's way waits for the answer: as long as a code lives at the sign in server. */
export const BROWSER_WAIT_SECONDS = 600;

/** A stored access token is used while it lives for more than this. Else it is renewed first. */
export const MARGIN_SECONDS = 60;

/** The grant type of the way with a code. RFC 8628, 3.4. */
export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

/** The wait between 2 polls when the server names none. RFC 8628, 3.2. */
export const DEFAULT_INTERVAL_SECONDS = 5;

/** What slow_down adds to the wait, for that poll and every later one. RFC 8628, 3.5. */
export const SLOW_DOWN_SECONDS = 5;

/** The sign in server in force. An empty value is no value. */
export const issuerOf = (env: NodeJS.ProcessEnv): string => env["GETCLEAN_AUTH_ISSUER"] || DEFAULT_ISSUER;

/**
 * The API's address in force, in the one written form that a URL has, so that an address with and without
 * the "/" of an empty path is one address. An empty value is no value.
 */
export function apiOf(env: NodeJS.ProcessEnv): string {
  const given = env["GETCLEAN_BASE_URL"] || API;
  try {
    return new URL(given).href;
  } catch {
    return given;
  }
}
