// A stand-in for the sign in server, on 127.0.0.1 inside the test's own process. It plays a sign in server as the standards of OAuth describe one:
// the metadata; an authorization address that answers with the redirect a browser follows; a token address that checks PKCE (S256),
// gives access tokens of 900 seconds, replaces the refresh token at each use and ends the whole sign in when a replaced one comes back;
// the device addresses; and the revocation address. It keeps every secret that it gives or gets, so a test can look for them where none may be.
// Its addresses stand at paths of its own, so the command line can find them through the metadata alone.
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { routedFetch } from "./route.js";

export const CLIENT = "getclean-cli";
export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
export const USER_CODE = "WDJB-MJHT";

export interface Grant {
  refresh: string;
  spent: string[];
  alive: boolean;
  scope: string;
  resource: string | undefined;
}

/** One answer of a poll of the way with a code. */
export type Poll = "pending" | "slow_down" | "access_denied" | "expired_token" | "approve" | { status: number; body?: unknown };

export interface Seen {
  endpoint: string;
  method: string;
  path: string;
  query: string;
  params: Record<string, string>;
  headers: IncomingHttpHeaders;
  /** The test's clock when it came. */
  at: number | undefined;
}

const secret = (prefix: string) => `${prefix}${randomBytes(18).toString("base64url")}`;
const s256 = (verifier: string) => createHash("sha256").update(verifier, "ascii").digest("base64url");

function json(response: ServerResponse, status: number, body?: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(body === undefined ? "" : JSON.stringify(body));
}

function bodyOf(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = "";
    request.setEncoding("utf8");
    request.on("data", chunk => (text += chunk));
    request.on("end", () => resolve(text));
    request.on("error", reject);
  });
}

export class StandIn {
  readonly issuer: string;
  readonly origin: string;
  readonly paths: Record<"metadata" | "authorize" | "token" | "device" | "revoke", string>;
  readonly seen: Seen[] = [];
  readonly secrets = new Set<string>();
  readonly grants: Grant[] = [];
  /** The refresh requests that reached the server. */
  refreshes = 0;
  /** What the human does at the authorization address. */
  approval: "approve" | "deny" | { error: string } = "approve";
  /** The answers of the polls, in order. The last one stays. */
  polls: Poll[] = ["approve"];
  /** The times of the device authorization answer, in seconds. */
  deviceTimes: { expires_in: number; interval?: number } = { expires_in: 600, interval: 5 };
  /** The scope that a token answer names, from the scope that was asked. */
  grantedScope: (asked: string) => string | undefined = asked => asked;
  /** Addresses that hang up without an answer. */
  readonly hangUp = new Set<string>();
  /** Addresses that answer with a status and a body of the test's choice. */
  readonly answerWith = new Map<string, { status: number; body?: unknown }>();
  /** The token address waits for this before it answers a refresh. */
  holdRefresh: Promise<void> | undefined;
  /** The test's clock, to note when each request came. */
  clock: (() => number) | undefined;
  metadata: Record<string, unknown>;
  local = "";
  fetch: typeof fetch = fetch;
  private readonly server: Server;
  private readonly codes = new Map<string, { challenge: string; redirect: string; scope: string; resource: string | undefined; used: boolean }>();
  private readonly devices = new Map<string, { challenge: string; scope: string; resource: string | undefined }>();
  private pollCount = 0;

  private constructor(issuer: string) {
    this.issuer = issuer;
    const url = new URL(issuer);
    this.origin = url.origin;
    const path = url.pathname.replace(/\/+$/, "");
    this.paths = {
      metadata: `/.well-known/oauth-authorization-server${path}`,
      authorize: `${path}/sign/in-here`,
      token: `${path}/tokens-here`,
      device: `${path}/device-start`,
      revoke: `${path}/end-here`,
    };
    this.metadata = {
      issuer,
      authorization_endpoint: `${this.origin}${this.paths.authorize}`,
      token_endpoint: `${this.origin}${this.paths.token}`,
      device_authorization_endpoint: `${this.origin}${this.paths.device}`,
      revocation_endpoint: `${this.origin}${this.paths.revoke}`,
      authorization_response_iss_parameter_supported: true,
      code_challenge_methods_supported: ["S256"],
    };
    this.server = createServer((request, response) => {
      this.handle(request, response).catch(() => response.destroy());
    });
  }

  static async start(issuer = "https://auth.example.invalid/realms/labs"): Promise<StandIn> {
    const standIn = new StandIn(issuer);
    await new Promise<void>(resolve => standIn.server.listen({ host: "127.0.0.1", port: 0 }, resolve));
    standIn.local = `http://127.0.0.1:${(standIn.server.address() as AddressInfo).port}`;
    standIn.fetch = routedFetch({ [standIn.origin]: standIn.local });
    return standIn;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }

  /** The requests that came to one address. */
  at(endpoint: string): Seen[] {
    return this.seen.filter(each => each.endpoint === endpoint);
  }

  /** Whether the sign in whose refresh token this is still lives. */
  alive(refreshToken: string): boolean {
    return this.grants.find(grant => grant.refresh === refreshToken)?.alive === true;
  }

  /** A sign in that the stand-in knows, as if a login had made it. */
  grant(scope = "contents:read offline_access"): { access: string; refresh: string } {
    const access = secret("at_");
    const refresh = secret("rt_");
    this.secrets.add(access);
    this.secrets.add(refresh);
    this.grants.push({ refresh, spent: [], alive: true, scope, resource: "https://api.getclean.ai" });
    return { access, refresh };
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const text = await bodyOf(request);
    const params = Object.fromEntries(request.method === "POST" ? new URLSearchParams(text) : url.searchParams);
    const endpoint = Object.entries(this.paths).find(([, path]) => path === url.pathname)?.[0] ?? "unknown";
    this.seen.push({ endpoint, method: request.method ?? "", path: url.pathname, query: url.search, params, headers: request.headers, at: this.clock?.() });
    for (const name of ["code", "code_verifier", "refresh_token", "device_code", "token"]) {
      const value = params[name];
      if (value) this.secrets.add(value);
    }
    if (this.hangUp.has(endpoint)) {
      request.socket.destroy();
      return;
    }
    const fixed = this.answerWith.get(endpoint);
    if (fixed) return json(response, fixed.status, fixed.body);
    if (endpoint === "metadata" && request.method === "GET") return json(response, 200, this.metadata);
    if (endpoint === "authorize" && request.method === "GET") return this.authorize(params, response);
    if (endpoint === "token" && request.method === "POST") return this.token(params, response);
    if (endpoint === "device" && request.method === "POST") return this.deviceStart(params, response);
    if (endpoint === "revoke" && request.method === "POST") return this.revoke(params, response);
    return json(response, 404, {});
  }

  private authorize(params: Record<string, string>, response: ServerResponse): void {
    const redirect = params["redirect_uri"] ?? "";
    // A redirect that is not the command line's loopback address is never followed. RFC 6749, 4.1.2.1.
    if (!/^http:\/\/(127\.0\.0\.1|\[::1\]):\d+\/callback$/.test(redirect) || params["client_id"] !== CLIENT) return json(response, 400, { error: "invalid_request" });
    const back = new URL(redirect);
    const answer = (values: Record<string, string>) => {
      for (const [name, value] of Object.entries({ ...values, state: params["state"] ?? "", iss: this.issuer })) back.searchParams.set(name, value);
      response.writeHead(302, { Location: back.href });
      response.end();
    };
    if (params["response_type"] !== "code" || params["code_challenge_method"] !== "S256" || !params["code_challenge"] || !params["state"]) {
      return answer({ error: "invalid_request" });
    }
    if (this.approval === "deny") return answer({ error: "access_denied" });
    if (typeof this.approval === "object") return answer({ error: this.approval.error });
    const code = secret("code_");
    this.secrets.add(code);
    this.codes.set(code, { challenge: params["code_challenge"], redirect, scope: params["scope"] ?? "", resource: params["resource"], used: false });
    return answer({ code });
  }

  private issue(response: ServerResponse, scope: string, resource: string | undefined, grant?: Grant): void {
    const access = secret("at_");
    const refresh = secret("rt_");
    this.secrets.add(access);
    this.secrets.add(refresh);
    if (grant) {
      grant.spent.push(grant.refresh);
      grant.refresh = refresh;
    } else {
      this.grants.push({ refresh, spent: [], alive: true, scope, resource });
    }
    const named = this.grantedScope(scope);
    return json(response, 200, { access_token: access, token_type: "Bearer", expires_in: 900, refresh_token: refresh, ...(named === undefined ? {} : { scope: named }) });
  }

  private async token(params: Record<string, string>, response: ServerResponse): Promise<void> {
    if (params["client_id"] !== CLIENT) return json(response, 401, { error: "invalid_client" });
    if (params["grant_type"] === "authorization_code") {
      const record = this.codes.get(params["code"] ?? "");
      const verifier = params["code_verifier"];
      if (!record || record.used || record.redirect !== params["redirect_uri"] || !verifier || s256(verifier) !== record.challenge) {
        return json(response, 400, { error: "invalid_grant" });
      }
      record.used = true;
      return this.issue(response, record.scope, record.resource);
    }
    if (params["grant_type"] === "refresh_token") {
      const token = params["refresh_token"] ?? "";
      this.refreshes++;
      if (this.holdRefresh) await this.holdRefresh;
      const current = this.grants.find(grant => grant.refresh === token);
      if (current?.alive) return this.issue(response, current.scope, current.resource, current);
      // A refresh token that was replaced came back: the whole sign in ends.
      const replayed = this.grants.find(grant => grant.spent.includes(token));
      if (replayed) replayed.alive = false;
      return json(response, 400, { error: "invalid_grant" });
    }
    if (params["grant_type"] === DEVICE_GRANT) {
      const device = this.devices.get(params["device_code"] ?? "");
      if (!device) return json(response, 400, { error: "invalid_grant" });
      const step = this.polls[Math.min(this.pollCount++, this.polls.length - 1)]!;
      if (step === "approve") {
        const verifier = params["code_verifier"];
        if (!verifier || s256(verifier) !== device.challenge) return json(response, 400, { error: "invalid_grant" });
        return this.issue(response, device.scope, device.resource);
      }
      if (typeof step === "object") return json(response, step.status, step.body);
      return json(response, 400, { error: step === "pending" ? "authorization_pending" : step });
    }
    return json(response, 400, { error: "unsupported_grant_type" });
  }

  private deviceStart(params: Record<string, string>, response: ServerResponse): void {
    if (params["client_id"] !== CLIENT || !params["code_challenge"] || params["code_challenge_method"] !== "S256") return json(response, 400, { error: "invalid_request" });
    const deviceCode = secret("dc_");
    this.secrets.add(deviceCode);
    this.devices.set(deviceCode, { challenge: params["code_challenge"], scope: params["scope"] ?? "", resource: params["resource"] });
    const verification = `${this.issuer}/device`;
    return json(response, 200, {
      device_code: deviceCode,
      user_code: USER_CODE,
      verification_uri: verification,
      verification_uri_complete: `${verification}?user_code=${USER_CODE}`,
      ...this.deviceTimes,
    });
  }

  private revoke(params: Record<string, string>, response: ServerResponse): void {
    const grant = this.grants.find(each => each.refresh === params["token"]);
    if (grant) grant.alive = false;
    response.writeHead(200, { "Cache-Control": "no-store" });
    response.end();
  }
}
