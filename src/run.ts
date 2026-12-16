// One run of the command line, from its words to its exit code.
// What it reaches outside the process comes in as `Outside`, so that each path can be run in a test.
import { createHash } from "node:crypto";
import { validateHeaderValue } from "node:http";
import { GetClean, GetCleanError, GetCleanTimeoutError } from "getclean";
import { API } from "./address.js";
import { parse, readsStdin, resolve, type Own } from "./args.js";
import { call, type Returned } from "./call.js";
import { jsonText, type Marks } from "./clean.js";
import { EXIT, batchExit, jobExit, outcomeExit, problemExit, problemName } from "./exit.js";
import { isFile } from "./form.js";
import { helpText } from "./help.js";
import { say, UsageError } from "./say.js";
import { jobLine, line, members, problemLines, status, subject, written, type Members } from "./status.js";
import type { Command, CommandMap } from "./types.js";
import { textView } from "./view.js";

/** The key of a charged call, kept until the response has arrived, so that the same command run again sends the same key. */
export interface Keys {
  begin(call: { operation: string; fields: Record<string, unknown> }): { key: string; earlier?: Date; kept: boolean };
  end(call: { operation: string; fields: Record<string, unknown> }): void;
  /** Whether this key is still kept for the call: not if another run of the same command got the response and ended it. */
  holds(call: { operation: string; fields: Record<string, unknown> }, key: string): boolean;
}

/** The sign in: both commands, and the stored sign in for the API's address in force. */
export interface SignIn {
  login(deviceCode: boolean): Promise<number>;
  logout(): Promise<number>;
  stored(): Promise<{ token(): Promise<string>; renew(): Promise<string> } | undefined>;
  /** Whether an error says that the sign in has ended. */
  ended(error: unknown): boolean;
  /** If an error is a step of the sign in that could not be done: the sentence that says so, and its exit code. */
  failure(error: unknown): { said: string; exit: number } | undefined;
}

export interface Outside {
  env: Record<string, string | undefined>;
  /** Writes to standard output. It ends when the text is written, or when nobody reads any more. */
  out(text: string): Promise<void>;
  /** Writes one line to standard error. */
  err(text: string): void;
  /** Whether a human sits at the terminal. */
  terminal: boolean;
  /** Asks on the terminal and returns the line that was typed. */
  ask(question: string): Promise<string>;
  /** Reads a file whole. */
  file(path: string): Buffer;
  /** Reads standard input to its end. It is asked for only if a value of the command line names it. */
  stdin(): Promise<Buffer>;
  now(): Date;
  fetch: typeof fetch;
  /** Ends when the process is told to stop. Its reason is the signal's name: SIGINT, SIGTERM or SIGHUP. */
  stop: AbortSignal;
  keys: Keys;
  signIn: SignIn;
}

export interface Built {
  map: CommandMap;
  commands: Command[];
  /** Where each operation's response holds a source's own text. */
  marks: Record<string, Marks>;
  version: string;
}

/** The exit code of a command that was told to stop, by the signal that told it. */
const stopExit = (stop: AbortSignal) => (stop.reason === "SIGTERM" ? EXIT.terminated : stop.reason === "SIGHUP" ? EXIT.hangup : EXIT.interrupted);

/** Says that the command was stopped, to the human who pressed Ctrl-C. Another signal comes from no human at this terminal. */
const sayStopped = (map: CommandMap, outside: Outside) => {
  if (outside.stop.reason === "SIGINT") outside.err(say(map, "stopped"));
};

/** Waits for work, or for the stop if it comes first. */
const STOPPED = Symbol("stopped");
function orStopped<Result>(work: Promise<Result>, stop: AbortSignal): Promise<Result | typeof STOPPED> {
  const stopped = new Promise<typeof STOPPED>(done => {
    if (stop.aborted) done(STOPPED);
    else stop.addEventListener("abort", () => done(STOPPED), { once: true });
  });
  return Promise.race([work, stopped]);
}

/** The sha-256 of bytes in the form of RFC 9530, as the API writes a document's digest: the digest in base64 between 2 colons. */
export const digestOf = (bytes: Buffer) => `sha-256=:${createHash("sha256").update(bytes).digest("base64")}:`;

/** Whether a text is an address of the web: http or https. */
function isHttpAddress(text: string): boolean {
  try {
    return ["http:", "https:"].includes(new URL(text).protocol);
  } catch {
    return false;
  }
}

/**
 * Whether a value can go out as a header. The platform itself is asked: its own class for headers takes the value and
 * trims it as it would be sent, and its own check of a header's characters takes what is left.
 */
function sendable(value: string): boolean {
  try {
    validateHeaderValue("x", new Headers([["x", value]]).get("x") ?? "");
    return true;
  } catch {
    return false;
  }
}

/**
 * A foreign error's own words, for a sentence that a human may paste into a report. An error of the platform can quote
 * a value that it was given. So if its words hold a credential of this run, whole or one of its lines, as it is or as
 * JSON writes it, only the error's kind is said.
 */
function reported(error: unknown, secrets: Iterable<string>): string {
  const words = error instanceof Error ? error.message : String(error);
  const parts = [...secrets].flatMap(secret => [...secret.split(/[\r\n]+/), JSON.stringify(secret).slice(1, -1)]).filter(part => part !== "");
  if (parts.some(part => words.includes(part))) return error instanceof Error ? error.name : "an error";
  return words.replace(/\.$/, "");
}

/** Whether an answer below 400 is the API's own: a JSON object, or no content where the contract has none. */
async function isOwn(response: Response): Promise<boolean> {
  if (response.status === 204) return true;
  if (response.status >= 300 || !(response.headers.get("content-type") ?? "").toLowerCase().includes("json")) return false;
  return members(await response.clone().json().catch(() => undefined)) !== undefined;
}

/** The statuses after which the client under this command tries a call again. */
const RETRIED = [429, 502, 503, 504];

/** Whether an answer says that the first call with the same key still runs, which the client also tries again. */
async function inFlight(response: Response): Promise<boolean> {
  const problem = members(await response.clone().json().catch(() => undefined));
  return problemName(written(problem?.["type"] ?? "")) === "idempotency-key-in-flight";
}

/** Each error under an error, from the outermost in. */
function* causes(error: unknown): Generator<unknown> {
  for (let current = error, depth = 0; current !== undefined && current !== null && depth < 10; depth++) {
    yield current;
    current = (current as { cause?: unknown }).cause;
  }
}

/** The exit code that a response asks for. */
export function responseExit(command: Command, response: Members, credential: "api_key" | "sign_in"): number {
  // A response without an outcome is delivered. One with an outcome ends by its kind.
  const byOutcome = (part: Members | undefined) => {
    const kind = members(part?.["outcome"])?.["kind"];
    return kind === undefined ? EXIT.delivered : outcomeExit(written(kind));
  };
  switch (command.ends) {
    case "outcome":
      return byOutcome(response);
    case "batch":
      return batchExit((members(response["counts"]) ?? {}) as Record<string, number | undefined>);
    case "job":
      return jobExit(response, credential);
    case "upload": {
      const contents = members(response["contents"]);
      const job = members(response["job"]);
      return contents ? byOutcome(contents) : job ? jobExit(job, credential) : EXIT.delivered;
    }
    default:
      return EXIT.delivered;
  }
}

export async function run(argv: string[], built: Built, outside: Outside): Promise<number> {
  const { map, commands, version } = built;
  /** Each credential that this run held, so that none is printed in a foreign error's words. */
  const secrets = new Set<string>();
  try {
    const request = parse(argv, commands, map);
    switch (request.kind) {
      case "help":
        await outside.out(`${helpText(map, commands, request.name)}\n`);
        return EXIT.delivered;
      case "version":
        await outside.out(`getclean-cli ${version} (getclean API ${map.contract_version})\n`);
        return EXIT.delivered;
      case "login":
        return await untilStopped(outside.signIn.login(request.deviceCode), map, outside);
      case "logout":
        return await untilStopped(outside.signIn.logout(), map, outside);
      case "call":
        return await callCommand(request.command, request.values, request.own, built, outside, secrets);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      outside.err(error.message);
      return error.exit;
    }
    const apiKey = outside.env["GETCLEAN_API_KEY"];
    if (apiKey) secrets.add(apiKey);
    outside.err(say(map, "unknown_failure", { message: reported(error, secrets) }));
    return EXIT.serviceFailed;
  }
}

/** Waits for a sign in or a sign out, and ends at once if the process is told to stop. */
async function untilStopped(work: Promise<number>, map: CommandMap, outside: Outside): Promise<number> {
  const result = await orStopped(work, outside.stop);
  if (result !== STOPPED) return result;
  sayStopped(map, outside);
  return stopExit(outside.stop);
}

async function callCommand(command: Command, values: Map<string, string[]>, own: Own, built: Built, outside: Outside, secrets: Set<string>): Promise<number> {
  const { map, version } = built;
  // A value that goes out as a header has to be one that a header can have. Else the command line is wrong, and nothing is sent.
  for (const [flag, value] of [["--idempotency-key", own.idempotencyKey], ["--traceparent", own.traceparent]] as const) {
    if (value !== undefined && !sendable(value)) throw new UsageError(say(map, "bad_header", { flag, given: value }));
  }
  // Standard input can stay open for as long as its writer likes. A stop ends the wait for it at once.
  const input = readsStdin(command, values, map) ? await orStopped(outside.stdin(), outside.stop) : Buffer.alloc(0);
  if (input === STOPPED) {
    sayStopped(map, outside);
    return stopExit(outside.stop);
  }
  const fields = resolve(command, values, map, { file: path => outside.file(path), stdin: () => input });

  // Another address of the API, for a test server. A value that is no address is a wrong setting, and nothing is sent.
  const address = outside.env["GETCLEAN_BASE_URL"] || undefined;
  if (address !== undefined && !isHttpAddress(address)) {
    outside.err(say(map, "bad_base_url", { value: address }));
    return EXIT.wrongInput;
  }

  // The credential: an API key from the environment, else the stored sign in.
  const apiKey = outside.env["GETCLEAN_API_KEY"] || undefined;
  if (apiKey !== undefined) {
    // A key that cannot go out as a header is said before the client meets it, and no part of it is printed.
    if (!sendable(`Bearer ${apiKey}`)) {
      outside.err(say(map, "bad_api_key"));
      return EXIT.credential;
    }
    secrets.add(apiKey);
  }
  const stored = apiKey === undefined ? await outside.signIn.stored() : undefined;
  /** The stored sign in's token, noted as a credential of this run. */
  const noted = (token: string) => {
    secrets.add(token);
    return token;
  };
  if (apiKey === undefined && stored === undefined) {
    outside.err(say(map, "no_credential"));
    return EXIT.credential;
  }
  const credential = apiKey !== undefined ? "api_key" : "sign_in";
  /** The end of a command whose sign in could not give a token: the sentence for it and the exit code, or undefined for any other error. */
  const signInStopped = (error: unknown): number | undefined => {
    for (const each of causes(error)) {
      if (outside.signIn.ended(each)) {
        outside.err(say(map, "sign_in_ended"));
        return EXIT.credential;
      }
      const failure = outside.signIn.failure(each);
      if (failure) {
        outside.err(failure.said);
        return failure.exit;
      }
    }
    return undefined;
  };
  if (stored) {
    try {
      // The first token can need a renewal, which waits for the sign in server. A stop ends the wait at once.
      const first = stored.token();
      first.catch(() => undefined);
      const token = await orStopped(first, outside.stop);
      if (token === STOPPED) {
        sayStopped(map, outside);
        return stopExit(outside.stop);
      }
      noted(token);
    } catch (error) {
      const exit = signInStopped(error);
      if (exit === undefined) throw error;
      return exit;
    }
  }

  // An erasure cannot be undone: a human is asked, and a script has to say --yes.
  if (command.operation === "delete_contents" && !own.yes) {
    if (!outside.terminal) {
      outside.err(say(map, "erase_needs_yes"));
      return EXIT.wrongInput;
    }
    // A stop at the question ends the command, and nothing is erased.
    const answer = await outside.ask(`${say(map, "erase_ask", { contents_id: written(fields["contents_id"]) })} `).catch((error: unknown) => {
      if (!outside.stop.aborted) throw error;
      return "";
    });
    if (outside.stop.aborted) {
      sayStopped(map, outside);
      return stopExit(outside.stop);
    }
    if (!/^y(es)?$/i.test(answer.trim())) return EXIT.delivered;
  }

  // The key of a charged call: the caller's own, or one that is kept until the response has arrived.
  const kept = command.keyed && own.idempotencyKey === undefined ? outside.keys.begin({ operation: command.operation, fields }) : undefined;
  const key = own.idempotencyKey ?? kept?.key;

  const jobPath = new RegExp(`${(built.commands.find(each => each.operation === "get_job")?.path ?? "/v1/jobs/{job_id}").replace(/\{[^}]+\}/g, "[^/:]+")}$`);
  let attemptBegan = outside.now();
  /** The status of an answer below 400 that was not the API's own, if one came. */
  let foreign: number | undefined;
  const client = new GetClean({
    apiKey: stored ? async () => noted(await stored.token()) : apiKey!,
    ...(address !== undefined ? { baseUrl: address } : {}),
    appInfo: { name: "getclean-cli", version },
    // Each request is seen on its way: when it began, and, while an upload waits, each look at its job.
    fetch: async (input, init) => {
      attemptBegan = outside.now();
      // The API redirects nowhere. A redirect is not followed: it would carry the request's body to another address.
      const response = await outside.fetch(input, { ...init, redirect: "manual" });
      if (response.status < 400 && !(await isOwn(response))) foreign ??= response.status;
      // The client under this command waits and tries again after such an answer. So that no wait is silent,
      // each such answer is said as it comes: the fact alone, and what follows says the rest.
      if (RETRIED.includes(response.status) || (response.status === 409 && (await inFlight(response)))) {
        const seconds = response.headers.get("Retry-After");
        outside.err(say(map, "api_waits", { status: String(response.status), seconds: seconds !== null && /^\d+$/.test(seconds) ? seconds : undefined }));
      }
      if (own.wait && response.ok && (init?.method ?? "GET") === "GET" && jobPath.test(new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).pathname)) {
        const job = members(await response.clone().json().catch(() => undefined));
        if (job) outside.err(jobLine(job));
      }
      return response;
    },
  });
  const attempt = () => call(client, command, fields, { idempotencyKey: key, traceparent: own.traceparent, wait: own.wait, abortSignal: outside.stop });

  /** Says that a charged call has no response yet, and how its repeat is charged once. */
  const endedEarly = () => {
    if (!command.keyed) return;
    // The key is kept no more if it could not be written, or if another run of the same command got the response and ended it.
    const stillKept = kept?.kept === true && key !== undefined && outside.keys.holds({ operation: command.operation, fields }, key);
    outside.err(stillKept ? say(map, "ended_early") : say(map, "ended_early_key", { key: key ?? "" }));
  };
  /** Says an answer that is not the API's own. It does not say whether the API took the call, so a charged call's key stays kept. */
  const notOwn = (status: number) => {
    outside.err(say(map, "not_the_api", { address: new URL(address ?? API).origin, status: String(status) }));
    endedEarly();
    return problemExit({}, credential, status);
  };

  let returned: Returned;
  try {
    try {
      returned = await attempt();
    } catch (error) {
      // A sign in whose token the API refuses is renewed once, and the call is sent once more with the same key.
      if (!(stored && error instanceof GetCleanError && error.statusCode === 401)) throw error;
      noted(await stored.renew());
      returned = await attempt();
    }
  } catch (error) {
    if (outside.stop.aborted) {
      sayStopped(map, outside);
      endedEarly();
      return stopExit(outside.stop);
    }
    const stopped = signInStopped(error);
    if (stopped !== undefined) {
      // The call did not go out with a token that the API took, so a charged call has no response.
      endedEarly();
      return stopped;
    }
    if (foreign !== undefined) return notOwn(foreign);
    if (!(error instanceof GetCleanError)) throw error;
    const job = members((error as { job?: unknown }).job);
    if (error.statusCode === undefined && job?.["finished"] === true) {
      // A job that was canceled with nothing read is a response, and it ends as the job does.
      if (kept) outside.keys.end({ operation: command.operation, fields });
      for (const text of status(map, { ...command, ends: "job" }, job).before) outside.err(text);
      return jobExit(job, credential);
    }
    if (error.statusCode === undefined) {
      const origin = new URL(address ?? API).origin;
      const code = [...causes(error)].map(each => (each as { code?: unknown } | null)?.code).find(each => typeof each === "string");
      const deepest = [...causes(error)].filter(each => each instanceof Error).at(-1) as Error | undefined;
      const reason =
        error instanceof GetCleanTimeoutError ? say(map, "reason_no_answer_in", { seconds: String(Math.round((outside.now().getTime() - attemptBegan.getTime()) / 1000)) })
        : code === "ENOTFOUND" || code === "EAI_AGAIN" ? say(map, "reason_name_not_found")
        : code === "ECONNREFUSED" ? say(map, "reason_refused")
        : reported(deepest ?? error, secrets);
      outside.err(say(map, "no_answer", { address: origin, reason }));
      endedEarly();
      return EXIT.serviceFailed;
    }
    const body = members(error.body);
    // A problem is the API's own answer. An answer with any other body is not, whatever its status.
    const problem = body !== undefined && typeof body["type"] === "string" ? body : undefined;
    if (!problem) return notOwn(error.statusCode);
    const name = problemName(written(problem["type"]));
    // A response has arrived, so the key has done its work, unless the first call still runs or the service asks for a later try.
    const final = error.statusCode < 500 && error.statusCode !== 429 && name !== "idempotency-key-in-flight";
    if (kept && final) outside.keys.end({ operation: command.operation, fields });
    const which = error.statusCode === 401 ? say(map, credential === "api_key" ? "credential_key" : "credential_sign_in") : undefined;
    // With --json the problem's JSON is the last thing on standard error, so a sentence of the command line stands before it.
    if (own.json) {
      if (which !== undefined) outside.err(which);
      outside.err(jsonText(problem));
    } else {
      for (const text of problemLines(problem, command)) outside.err(text);
      if (which !== undefined) outside.err(which);
    }
    return problemExit(problem, credential, error.statusCode);
  }

  if (foreign !== undefined) return notOwn(foreign);
  if (kept) outside.keys.end({ operation: command.operation, fields });
  const response = members(returned.body) ?? {};

  if (command.operation === "delete_contents") {
    outside.err(say(map, "erased", { contents_id: written(fields["contents_id"]) }));
    const requestId = returned.headers?.get("X-Request-Id") ?? returned.headers?.get("Request-Id") ?? undefined;
    if (own.json) await outside.out(`${jsonText(requestId !== undefined ? { request_id: requestId } : {})}\n`);
    return EXIT.delivered;
  }

  const said = status(map, command, response, kept?.earlier);
  for (const text of said.before) outside.err(text);
  if (own.json) await outside.out(`${jsonText(returned.body)}\n`);
  else {
    const view = textView(built, command, response);
    if (view.text !== "") await outside.out(view.text.endsWith("\n") ? view.text : `${view.text}\n`);
    for (const text of view.notes) outside.err(text);
  }
  for (const text of said.after) outside.err(text);

  // A file that was read has to be the file that was sent.
  const sent = Object.values(fields).find(isFile);
  const part = subject(command, response);
  const read = members(part["source"])?.["document_digest"];
  if (sent && typeof read === "string" && read !== digestOf(sent.bytes)) {
    outside.err(say(map, "digest", { sent: digestOf(sent.bytes), read, contents_id: written(part["id"]) }));
    return EXIT.serviceFailed;
  }
  return responseExit(command, response, credential);
}
