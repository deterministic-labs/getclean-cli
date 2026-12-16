// The port that the browser comes back to: on 127.0.0.1 alone, at a port that the system picks, open for this one sign in
// and closed once the answer is in (RFC 8252, 7.3 and 8.3). It shows the command line's own small page.
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { errorCode } from "./server.js";

/**
 * What the browser came back with. An answer with a code has not got its page yet: the page says that the human is
 * signed in, and that is true only once the code is traded and the sign in is stored. `show` sends the page then.
 */
export type BrowserAnswer =
  | { kind: "code"; code: string; show(kind: "signed_in" | "failed"): Promise<void> }
  | { kind: "refused" }
  | { kind: "failed"; error: string | undefined };

export type PageKind = "signed_in" | "refused" | "wrong" | "failed";

export interface Port {
  /** The port that the system picked. */
  port: number;
  /** The first answer that belongs to this sign in. */
  answer: Promise<BrowserAnswer>;
  /** Closes the port and every connection to it. */
  close(): Promise<void>;
}

/** Every answer of the port: the page is not kept, runs nothing, loads nothing, is read as HTML alone, and names no address to the next page. */
const HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

/** Each character that is not a letter, a digit, a space, a comma or a period, as a character reference, so that no character can be read as markup. */
const escaped = (text: string): string => [...text].map(character => (/[A-Za-z0-9 ,.]/.test(character) ? character : `&#${character.codePointAt(0)};`)).join("");

/** A whole small page: the title getclean and one sentence, with no script and nothing loaded from outside. */
export function page(sentence: string): string {
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="color-scheme" content="light dark">',
    "<title>getclean</title>",
    "</head>",
    "<body>",
    `<p>${escaped(sentence)}</p>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

/** Sends an answer, and ends when it is written. */
function send(response: ServerResponse, status: number, body?: string, extra: Record<string, string> = {}): Promise<void> {
  return new Promise(written => {
    response.writeHead(status, { ...HEADERS, ...(body === undefined ? {} : { "Content-Type": "text/html; charset=utf-8" }), ...extra });
    response.end(body, () => written());
  });
}

/**
 * Opens the port and waits there for the answer of this sign in: a GET at /callback with the state that was sent and the issuer's name.
 * Any other answer gets the page "wrong", and the port goes on waiting. pageOf gives the page of each kind.
 */
export async function openPort(expected: { state: string; issuer: string }, pageOf: (kind: PageKind) => string): Promise<Port> {
  let taken = false;
  let settle: (answer: BrowserAnswer) => void = () => undefined;
  const answer = new Promise<BrowserAnswer>(resolve => {
    settle = resolve;
  });
  const show = (response: ServerResponse, status: number, kind: PageKind): Promise<void> => {
    let body: string;
    try {
      body = pageOf(kind);
    } catch {
      return send(response, 500);
    }
    return send(response, status, body);
  };

  const server = createServer((request, response) => {
    // The path of the request as it came, letter for letter, and its query.
    const target = request.url ?? "";
    const mark = target.indexOf("?");
    if ((mark === -1 ? target : target.slice(0, mark)) !== "/callback") return void send(response, 404);
    if (request.method !== "GET") return void send(response, 405, undefined, { Allow: "GET" });
    const query = new URLSearchParams(mark === -1 ? "" : target.slice(mark + 1));
    const one = (name: string) => {
      const all = query.getAll(name);
      return all.length > 1 ? null : all[0];
    };
    const state = one("state");
    const iss = one("iss");
    const code = one("code");
    const error = one("error");
    // An answer is taken once. It has to carry this sign in's state and name the issuer that was asked (RFC 9207, 2.4),
    // and no parameter of it may come twice (RFC 6749, 3.1).
    if (taken || state !== expected.state || iss !== expected.issuer || code === null || error === null) return void show(response, 400, "wrong");
    taken = true;
    // Closed once the answer is in. A connection that is open still gets its answer.
    server.close();
    if (error === undefined && code) return settle({ kind: "code", code, show: kind => show(response, 200, kind) });
    const got: BrowserAnswer = error === "access_denied" ? { kind: "refused" } : { kind: "failed", error: errorCode(error) };
    void show(response, 200, got.kind);
    settle(got);
  });

  const closed = new Promise<void>(resolve => server.once("close", () => resolve()));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, () => {
      server.off("error", reject);
      resolve();
    });
  });

  return {
    port: (server.address() as AddressInfo).port,
    answer,
    async close() {
      if (server.listening) server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
