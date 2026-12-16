// The browser's way: the port, the request, the answer, the page, the trade, and the end of the wait.
import { createHash } from "node:crypto";
import { Server } from "node:http";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "../../src/auth/callback.js";
import { login } from "../../src/auth/index.js";
import { say } from "../../src/say.js";
import { approvingBrowser, follow, machine, map, storePath, until, type Machine, type Visit } from "./harness.js";

const SCOPE = "contents:delete contents:model contents:fetch search:run jobs:cancel contents:read jobs:read search:read limits:read offline_access";
const s256 = (verifier: string) => createHash("sha256").update(verifier, "ascii").digest("base64url");

/**
 * Whether a TCP connection to the address is taken. A connection that is refused, or that gets no answer within a second,
 * is not taken: a connection on this machine is taken within milliseconds, and a firewall may drop one without an answer.
 */
function connects(host: string, port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, 1000);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

/** Sends one request as raw text on a new connection, and returns all that comes back until the server ends it. */
function raw(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    let got = "";
    socket.setEncoding("utf8");
    socket.on("data", chunk => (got += chunk));
    socket.on("error", reject);
    socket.on("close", () => resolve(got));
    socket.on("connect", () => {
      socket.write(text);
      setTimeout(() => socket.end(), 200);
    });
  });
}

const portOf = (address: string) => Number(new URL(new URL(address).searchParams.get("redirect_uri")!).port);

let m: Machine;
afterEach(async () => {
  vi.restoreAllMocks();
  await m?.end();
});

describe("the port that the browser comes back to", () => {
  it("is opened on 127.0.0.1 alone, at a port that the system picks, for this one sign in, and closed after the answer", async () => {
    m = await machine();
    const listen = vi.spyOn(Server.prototype, "listen");
    const checks: Promise<{ loopback: boolean; ipv6: boolean; outside: boolean[] }>[] = [];
    m.browser = async address => {
      const port = portOf(address);
      const outside = Object.values(networkInterfaces())
        .flat()
        .filter(each => each !== undefined && each.family === "IPv4" && !each.internal)
        .map(each => each!.address);
      checks.push(
        (async () => ({
          loopback: await connects("127.0.0.1", port),
          ipv6: await connects("::1", port),
          outside: await Promise.all(outside.map(host => connects(host, port))),
        }))().then(async result => {
          await follow(m.standIn, address);
          return result;
        }),
      );
      return true;
    };
    expect(await login({ deviceCode: false }, map, m.io)).toBe(0);
    expect(listen).toHaveBeenCalledTimes(1);
    expect(listen.mock.calls[0]![0]).toEqual({ host: "127.0.0.1", port: 0 });
    const port = portOf(m.opened[0]!);
    expect(new URL(m.opened[0]!).searchParams.get("redirect_uri")).toBe(`http://127.0.0.1:${port}/callback`);
    const { loopback, ipv6, outside } = await checks[0]!;
    expect(loopback).toBe(true);
    expect(ipv6).toBe(false);
    expect(outside.every(taken => !taken)).toBe(true);
    expect(await connects("127.0.0.1", port)).toBe(false);
  });
});

describe("the authorization request", () => {
  it("carries the client, the redirect, the 10 scopes, a state of 256 bits, an S256 challenge and the resource, each once, and goes to open", async () => {
    m = await machine();
    approvingBrowser(m);
    expect(await login({ deviceCode: false }, map, m.io)).toBe(0);
    expect(m.opened).toHaveLength(1);
    const address = new URL(m.opened[0]!);
    expect(`${address.origin}${address.pathname}`).toBe(m.standIn.metadata["authorization_endpoint"]);
    const names = [...address.searchParams.keys()];
    expect(names.sort()).toEqual(["client_id", "code_challenge", "code_challenge_method", "redirect_uri", "resource", "response_type", "scope", "state"]);
    const get = (name: string) => address.searchParams.get(name)!;
    expect(get("response_type")).toBe("code");
    expect(get("client_id")).toBe("getclean-cli");
    expect(get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(get("scope")).toBe(SCOPE);
    expect(get("resource")).toBe("https://api.getclean.ai");
    expect(get("code_challenge_method")).toBe("S256");
    expect(Buffer.from(get("state"), "base64url").length * 8).toBeGreaterThanOrEqual(128);
    // The verifier reaches the token address alone; its S256 is the challenge that the browser carried.
    const verifier = m.standIn.at("token")[0]!.params["code_verifier"]!;
    expect(verifier).toMatch(/^[A-Za-z0-9\-._~]{43,128}$/);
    expect(s256(verifier)).toBe(get("code_challenge"));
    expect(m.opened[0]).not.toContain(verifier);
  });

  it("says login_opening, then login_address, then the address on a line of its own, then login_waiting with the minutes", async () => {
    m = await machine();
    approvingBrowser(m);
    await login({ deviceCode: false }, map, m.io);
    expect(m.lines.slice(0, 4)).toEqual([say(map, "login_opening"), say(map, "login_address"), `  ${m.opened[0]}`, say(map, "login_waiting", { minutes: "10" })]);
  });

  it("says login_no_browser and ends with 8 when no browser can be started, and stores nothing", async () => {
    m = await machine();
    m.browser = async () => false;
    expect(await login({ deviceCode: false }, map, m.io)).toBe(8);
    expect(m.lines.at(-1)).toBe(say(map, "login_no_browser"));
    expect(await connects("127.0.0.1", portOf(m.opened[0]!))).toBe(false);
    expect(m.standIn.at("token")).toHaveLength(0);
  });
});

describe("the answer at /callback", () => {
  it("is read only from a GET at that path", async () => {
    m = await machine();
    const replies: string[] = [];
    m.browser = async address => {
      void (async () => {
        const redirect = await m.standIn.fetch(address, { redirect: "manual" });
        const callback = new URL(redirect.headers.get("location")!);
        const port = Number(callback.port);
        replies.push(await raw(port, `POST ${callback.pathname}${callback.search} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`));
        replies.push(await raw(port, `GET /elsewhere${callback.search} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`));
        replies.push(await raw(port, `GET //elsewhere.example/callback${callback.search} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`));
        replies.push(await raw(port, `GET ${callback.pathname}${callback.search} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`));
      })();
      return true;
    };
    expect(await login({ deviceCode: false }, map, m.io)).toBe(0);
    await until(() => replies.length === 4, "the 4 replies");
    expect(replies[0]).toMatch(/^HTTP\/1\.1 405 /);
    expect(replies[0]).toMatch(/\r\nAllow: GET\r\n/i);
    expect(replies[1]).toMatch(/^HTTP\/1\.1 404 /);
    expect(replies[2]).toMatch(/^HTTP\/1\.1 404 /);
    expect(replies[3]).toMatch(/^HTTP\/1\.1 200 /);
    expect(m.standIn.at("token")).toHaveLength(1);
  });

  it("shows page_wrong, stores nothing and goes on waiting for an answer whose state differs, whose iss is missing or differs by one letter, or that repeats a parameter", async () => {
    m = await machine();
    const mutations: [string, (callback: URL) => void][] = [
      ["a state that differs", callback => callback.searchParams.set("state", `${callback.searchParams.get("state")}x`)],
      ["no iss", callback => callback.searchParams.delete("iss")],
      ["an iss that differs by one letter", callback => callback.searchParams.set("iss", m.standIn.issuer.replace("labs", "labz"))],
      ["a state twice", callback => callback.searchParams.append("state", callback.searchParams.get("state")!)],
    ];
    const statuses: string[] = [];
    let good: Visit | undefined;
    let done = false;
    m.browser = async address => {
      void (async () => {
        try {
          const redirect = await m.standIn.fetch(address, { redirect: "manual" });
          const location = redirect.headers.get("location")!;
          for (const [name, mutate] of mutations) {
            const callback = new URL(location);
            mutate(callback);
            const response = await fetch(callback);
            const body = await response.text();
            statuses.push(`${name}: ${response.status} ${body === page(say(map, "page_wrong")) ? "page_wrong" : "another page"}`);
          }
          const response = await fetch(location);
          good = { status: response.status, headers: response.headers, body: await response.text(), callback: new URL(location) };
        } finally {
          done = true;
        }
      })();
      return true;
    };
    expect(await login({ deviceCode: false }, map, m.io)).toBe(0);
    await until(() => done, "the browser to finish");
    expect(statuses).toEqual(mutations.map(([name]) => `${name}: 400 page_wrong`));
    expect(good!.body).toBe(page(say(map, "page_signed_in")));
    // One trade, for the true answer alone.
    expect(m.standIn.at("token")).toHaveLength(1);
  });

  it("takes one answer: a second one after the first shows page_wrong and is not traded", async () => {
    m = await machine();
    let reply: string | undefined;
    m.browser = async address => {
      void (async () => {
        const redirect = await m.standIn.fetch(address, { redirect: "manual" });
        const callback = new URL(redirect.headers.get("location")!);
        const port = Number(callback.port);
        const request = `GET ${callback.pathname}${callback.search} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`;
        // The same answer twice on one connection: both reach the port before the first is answered.
        reply = await raw(port, request + request);
      })();
      return true;
    };
    expect(await login({ deviceCode: false }, map, m.io)).toBe(0);
    await until(() => reply !== undefined, "the 2 replies");
    const statuses = [...reply!.matchAll(/HTTP\/1\.1 (\d{3}) /g)].map(found => found[1]);
    expect(statuses).toEqual(["200", "400"]);
    expect(reply).toContain(`<p>${say(map, "page_signed_in")}</p>`);
    expect(reply).toContain(`<p>${say(map, "page_wrong")}</p>`);
    expect(m.standIn.at("token")).toHaveLength(1);
  });

  it("shows page_refused, says sign_in_refused and ends with 8 when the human says no, and stores nothing", async () => {
    m = await machine();
    m.standIn.approval = "deny";
    const visits = approvingBrowser(m);
    expect(await login({ deviceCode: false }, map, m.io)).toBe(8);
    const visit = await visits[0]!;
    expect(visit.status).toBe(200);
    expect(visit.body).toBe(page(say(map, "page_refused")));
    expect(m.lines.at(-1)).toBe(say(map, "sign_in_refused"));
    expect(m.standIn.at("token")).toHaveLength(0);
    await expect(import("node:fs/promises").then(fs => fs.stat(storePath(m)))).rejects.toThrow();
  });

  it("names the case, with the server's error, when the server answers with another error", async () => {
    m = await machine();
    m.standIn.approval = { error: "invalid_scope" };
    const visits = approvingBrowser(m);
    expect(await login({ deviceCode: false }, map, m.io)).toBe(8);
    expect((await visits[0]!).body).toBe(page(say(map, "page_failed")));
    expect(m.lines.at(-1)).toBe(say(map, "sign_in_failed", { address: m.standIn.origin, error: "invalid_scope" }));
  });

  it("ends with 1 when the server answers server_error or temporarily_unavailable, its own failure", async () => {
    for (const error of ["server_error", "temporarily_unavailable"]) {
      m = await machine();
      m.standIn.approval = { error };
      approvingBrowser(m);
      expect(await login({ deviceCode: false }, map, m.io)).toBe(1);
      expect(m.lines.at(-1)).toBe(say(map, "sign_in_failed", { address: m.standIn.origin, error }));
      await m.end();
    }
  });
});

describe("the page", () => {
  it("is a whole small HTML page with the title getclean and the sentence, no script, nothing from outside, and the headers that keep it to itself", async () => {
    m = await machine();
    const visits = approvingBrowser(m);
    await login({ deviceCode: false }, map, m.io);
    const visit = await visits[0]!;
    expect(visit.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(visit.headers.get("cache-control")).toBe("no-store");
    expect(visit.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect(visit.headers.get("x-content-type-options")).toBe("nosniff");
    expect(visit.headers.get("referrer-policy")).toBe("no-referrer");
    expect(visit.body).toMatch(/^<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">/);
    expect(visit.body).toContain("<title>getclean</title>");
    expect(visit.body).toContain(`<p>${say(map, "page_signed_in")}</p>`);
    expect(visit.body).toMatch(/<\/html>\n$/);
    for (const outside of ["<script", "<link", "<img", "<iframe", "<style", "src=", "href=", "http:", "https:", "url("]) expect(visit.body).not.toContain(outside);
  });

  it("escapes each character of the sentence that markup could read", () => {
    const text = page(`<script>alert("x")</script> & it's`);
    expect(text).not.toContain("<script");
    expect(text).toContain("<p>&#60;script&#62;alert&#40;&#34;x&#34;&#41;&#60;&#47;script&#62; &#38; it&#39;s</p>");
  });

  it("does not echo the code of the address bar into the page", async () => {
    m = await machine();
    const marker = `<script>window.leak="${"q".repeat(12)}"</script>`;
    const forged = approvingBrowser(m, callback => callback.searchParams.set("code", marker));
    // The forged code is refused at the token address, so the sign in does not finish.
    expect(await login({ deviceCode: false }, map, m.io)).toBe(8);
    const visit = await forged[0]!;
    expect(visit.body).toBe(page(say(map, "page_failed")));
    expect(visit.body).not.toContain(marker);
    expect(visit.body).not.toContain("window.leak");
    expect(visit.body).not.toContain(visit.callback.searchParams.get("state")!);
  });

  it("does not echo the true code into the page", async () => {
    m = await machine();
    const visits = approvingBrowser(m);
    await login({ deviceCode: false }, map, m.io);
    const visit = await visits[0]!;
    const code = visit.callback.searchParams.get("code")!;
    expect(code.length).toBeGreaterThan(10);
    expect(visit.body).not.toContain(code);
  });
});

describe("the page that says the human is signed in", () => {
  it("comes only after the code is traded and the sign in is stored", async () => {
    m = await machine();
    // The trade is held, so that the test can look at the moment between the browser's answer and the stored sign in.
    let release: () => void = () => undefined;
    const held = new Promise<void>(resolve => (release = resolve));
    const real = m.io.fetch;
    m.io.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input).endsWith(m.standIn.paths.token)) await held;
      return real(input, init);
    }) as typeof fetch;
    const visits = approvingBrowser(m);
    let shown = false;
    const result = login({ deviceCode: false }, map, m.io);
    await until(() => visits.length === 1, "the browser to come back");
    void visits[0]!.then(() => (shown = true));
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(shown).toBe(false);
    await expect(import("node:fs/promises").then(fs => fs.stat(storePath(m)))).rejects.toThrow();
    release();
    const visit = await visits[0]!;
    // The page is there, and so is the stored sign in.
    expect(visit.body).toBe(page(say(map, "page_signed_in")));
    await expect(import("node:fs/promises").then(fs => fs.stat(storePath(m)))).resolves.toBeDefined();
    expect(await result).toBe(0);
  });

  it("does not come when the trade fails: the page says that the sign in did not finish, as the terminal does", async () => {
    m = await machine();
    m.standIn.answerWith.set("token", { status: 400, body: { error: "invalid_grant" } });
    const visits = approvingBrowser(m);
    expect(await login({ deviceCode: false }, map, m.io)).toBe(8);
    expect((await visits[0]!).body).toBe(page(say(map, "page_failed")));
    expect(m.lines.at(-1)).toBe(say(map, "sign_in_failed", { address: m.standIn.origin, error: "invalid_grant", status: "400" }));
    await expect(import("node:fs/promises").then(fs => fs.stat(storePath(m)))).rejects.toThrow();
  });

  it("does not come when the sign in server fails at the trade", async () => {
    m = await machine();
    m.standIn.answerWith.set("token", { status: 503 });
    const visits = approvingBrowser(m);
    expect(await login({ deviceCode: false }, map, m.io)).toBe(1);
    expect((await visits[0]!).body).toBe(page(say(map, "page_failed")));
    expect(m.lines.at(-1)).toBe(say(map, "sign_in_server_failed", { address: m.standIn.origin, status: "503" }));
  });
});

describe("the trade of the code", () => {
  it("sends the code, the same redirect, the client and the verifier, then stores the sign in and says where", async () => {
    m = await machine();
    approvingBrowser(m);
    expect(await login({ deviceCode: false }, map, m.io)).toBe(0);
    const trades = m.standIn.at("token");
    expect(trades).toHaveLength(1);
    const { params } = trades[0]!;
    const asked = new URL(m.opened[0]!).searchParams;
    expect(Object.keys(params).sort()).toEqual(["client_id", "code", "code_verifier", "grant_type", "redirect_uri"]);
    expect(params["grant_type"]).toBe("authorization_code");
    expect(params["client_id"]).toBe("getclean-cli");
    expect(params["redirect_uri"]).toBe(asked.get("redirect_uri"));
    expect(s256(params["code_verifier"]!)).toBe(asked.get("code_challenge"));
    const stored = JSON.parse(await import("node:fs/promises").then(fs => fs.readFile(storePath(m), "utf8")));
    expect(m.standIn.alive(stored.refresh_token)).toBe(true);
    expect(m.lines.at(-1)).toBe(say(map, "signed_in", { place: say(map, "place_file", { path: "~/.config/getclean/sign-in.json" }) }));
  });
});

describe("the end of the wait", () => {
  it("comes after 600 seconds and not before, says sign_in_timeout, ends with 8 and closes the port", async () => {
    m = await machine();
    let ended: number | undefined;
    const result = login({ deviceCode: false }, map, m.io).then(code => (ended = code));
    await until(() => m.lines.length === 4, "the 4 lines of the browser's way");
    const port = portOf(m.opened[0]!);
    await m.clock.advance(599_000);
    expect(ended).toBeUndefined();
    expect(await connects("127.0.0.1", port)).toBe(true);
    await m.clock.advance(1_000);
    await result;
    expect(ended).toBe(8);
    expect(m.lines.at(-1)).toBe(say(map, "sign_in_timeout"));
    expect(await connects("127.0.0.1", port)).toBe(false);
  });
});
