// Each command against the mock of the API: every flag, every example of the contract, the text view of each example,
// and what the command line adds to a call.
// The mock answers from the contract's own examples and refuses what the contract's schemas refuse.
// A pass here shows that the command line and the contract fit. It shows nothing about the service.
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { deriveAll } from "../scripts/derive.js";
import { MARKS, VERSION } from "../src/data.js";
import { expectedExit as problemCode, problemRows } from "./problem-codes.js";
import { run } from "../src/run.js";
import { say } from "../src/say.js";
import type { Json, Schema } from "../src/types.js";

const MOCK = process.env["GETCLEAN_MOCK_URL"] ?? "http://127.0.0.1:8787";
/** The mock checks the form of the credential and nothing else, so any key passes. */
const API_KEY = "gc_mock_test_key";
const { contract, map, commands } = deriveAll();
const built = { map, commands, marks: MARKS, version: VERSION };

// The contract, read by this file on its own, so that a fault of the derivation cannot hide behind it.

const isObject = (value: unknown): value is Schema => typeof value === "object" && value !== null && !Array.isArray(value);

/** A node of the contract with its references followed. Members written beside a reference stay. */
function follow(node: Json | undefined): Schema {
  let current = node;
  for (let depth = 0; depth < 20 && isObject(current) && typeof current["$ref"] === "string"; depth++) {
    const { $ref, ...beside } = current;
    const target = String($ref).replace(/^#\//, "").split("/").reduce<Json | undefined>((at, part) => (isObject(at) ? at[part] : undefined), contract);
    current = { ...(isObject(target) ? target : {}), ...beside };
  }
  return isObject(current) ? current : {};
}

/** The members that a schema declares. */
const membersOf = (schema: Schema): Schema => {
  const properties = follow(schema)["properties"];
  return isObject(properties) ? properties : {};
};

/** A field of an operation, where the contract puts it: in the path, in the query, in the JSON body or in the multipart form. */
interface Field {
  name: string;
  place: "path" | "query" | "body" | "form";
  required: boolean;
  schema: Schema;
  /** The parameter's own example, where the contract gives one beside the schema. */
  example?: Json;
  /** The media type that the form's encoding names for the part. */
  partType?: string;
}

/** A response that the contract declares, with its example. The mock picks it by `name`. */
interface Example {
  name: string;
  status: number;
  value: Json;
  schema: Schema;
}

interface Operation {
  id: string;
  method: string;
  path: string;
  fields: Field[];
  /** Whether the operation takes an Idempotency-Key: the calls that can be charged. */
  charged: boolean;
  examples: Example[];
  /** The responses without a body, each as the mock keys it: the operation's id and the status. */
  bodiless: string[];
}

function operationsOf(): Operation[] {
  const found: Operation[] = [];
  for (const [path, item] of Object.entries(follow(contract["paths"]))) {
    for (const [method, raw] of Object.entries(follow(item))) {
      if (!["get", "put", "post", "patch", "delete"].includes(method)) continue;
      const operation = follow(raw);
      const id = String(operation["operationId"]);
      const fields: Field[] = [];
      let charged = false;
      for (const each of (operation["parameters"] as Json[] | undefined) ?? []) {
        const parameter = follow(each);
        if (parameter["in"] === "header") {
          charged ||= parameter["name"] === "Idempotency-Key";
          continue;
        }
        fields.push({
          name: String(parameter["name"]),
          place: parameter["in"] === "path" ? "path" : "query",
          required: parameter["required"] === true,
          schema: follow(parameter["schema"]),
          ...(parameter["example"] !== undefined ? { example: parameter["example"] } : {}),
        });
      }
      for (const [media, content] of Object.entries(follow(follow(operation["requestBody"])["content"]))) {
        const body = follow(follow(content)["schema"]);
        const required = (body["required"] as string[] | undefined) ?? [];
        const encoding = follow(follow(content)["encoding"]);
        for (const [name, schema] of Object.entries(membersOf(body))) {
          const partType = follow(encoding[name])["contentType"];
          fields.push({
            name,
            place: media === "multipart/form-data" ? "form" : "body",
            required: required.includes(name),
            schema: follow(schema),
            ...(typeof partType === "string" ? { partType } : {}),
          });
        }
      }
      const examples: Example[] = [];
      const bodiless: string[] = [];
      for (const [status, response] of Object.entries(follow(operation["responses"]))) {
        const contents = follow(follow(response)["content"]);
        if (Object.keys(contents).length === 0 && status.startsWith("2")) bodiless.push(`${id}.${status}`);
        for (const content of Object.values(contents)) {
          for (const [name, example] of Object.entries(follow(follow(content)["examples"]))) {
            examples.push({ name, status: Number(status), value: follow(example)["value"] ?? null, schema: follow(follow(content)["schema"]) });
          }
        }
      }
      found.push({ id, method: method.toUpperCase(), path, fields, charged, examples, bodiless });
    }
  }
  return found;
}

const OPERATIONS = operationsOf();
/** The command of an operation: the operation's id with hyphens. */
const commandName = (operation: Operation) => operation.id.replaceAll("_", "-");
/** The flag of a field: the field's name with hyphens. */
const flagName = (field: Field) => `--${field.name.replaceAll("_", "-")}`;
/** The last part of a problem's type, such as `contents-expired`. */
const typeName = (type: string) => type.slice(type.lastIndexOf("/") + 1);
/** The mock keys an example as `<operation_id>.<label>`, the name the contract gives it, so it serves an example only under the operation that its name begins with. */
const ownerOf = (example: Example) => (example.name.includes(".") ? example.name.slice(0, example.name.indexOf(".")) : "");

// A valid value for each field, made from the field's own schema in the contract.

/** The bytes of the document that an upload sends. */
const DOCUMENT = { path: "papers/minutes.pdf", bytes: Buffer.from("%PDF-1.7 the minutes of a meeting, a test document of this file") };

/** Values that only a pattern of the contract describes, each with the place in the contract that it rests on. */
const BY_PATTERN: Record<string, { value: Json; source: string }> = {
  "list_blocks.start_block_id": {
    value: "b7",
    source: "the example of an item of block_ids in list_blocks, a block's id under the same pattern ^b[0-9]+$",
  },
  "list_blocks.block_ids[1]": {
    value: "b9",
    source: "a second block's id under the pattern ^b[0-9]+$ of an item of block_ids in list_blocks",
  },
};

/**
 * A valid value by the schema, in this order: the field's own example, the schema's example, its default, the first
 * value of its enum, an entry of BY_PATTERN, and else a value by its type and its bounds: a list as one value of its
 * items, a number as its minimum, an object as its required members and as many more as it must have, a text of its
 * least length, and a boolean as false, the value that is the easiest to lose on the way.
 */
function valid(schema: Schema, where: string, own?: Json): Json {
  if (own !== undefined) return own;
  if (schema["example"] !== undefined) return schema["example"];
  const examples = schema["examples"];
  if (Array.isArray(examples) && examples.length > 0) return examples[0]!;
  if (schema["default"] !== undefined) return schema["default"];
  const choices = schema["enum"];
  if (Array.isArray(choices) && choices.length > 0) return choices[0]!;
  const listed = BY_PATTERN[where];
  if (listed) return listed.value;
  switch (schema["type"]) {
    case "array": {
      if (typeof schema["minItems"] === "number" && schema["minItems"] > 1) throw new Error(`${where}: a list of more than one value needs an entry in BY_PATTERN`);
      return [valid(follow(schema["items"]), `${where}[]`)];
    }
    case "integer":
    case "number":
      if (typeof schema["minimum"] === "number") return schema["minimum"];
      throw new Error(`${where}: a number without a minimum needs an entry in BY_PATTERN`);
    case "boolean":
      return false;
    case "object": {
      const declared = membersOf(schema);
      const value: Schema = {};
      for (const name of (schema["required"] as string[] | undefined) ?? []) value[name] = valid(follow(declared[name]), `${where}.${name}`);
      const least = typeof schema["minProperties"] === "number" ? schema["minProperties"] : 0;
      const keyLength = Math.max(Number(follow(schema["propertyNames"])["minLength"] ?? 1), 1);
      for (let index = 0; Object.keys(value).length < least; index++) {
        const key = String.fromCharCode(97 + index).repeat(keyLength);
        value[key] = valid(follow(schema["additionalProperties"]), `${where}.${key}`);
      }
      return value;
    }
    default: {
      if (schema["format"] === "binary") return DOCUMENT.path;
      if (schema["pattern"] !== undefined || schema["format"] !== undefined) throw new Error(`${where}: only a pattern or a format says what is valid, so BY_PATTERN needs its value`);
      return "a".repeat(Math.max(Number(schema["minLength"] ?? 1), 1));
    }
  }
}

/**
 * A second value for a list of texts or numbers, where the list can have 2: another value of its items' enum, or another
 * example of its items. So a list that is cut to its first value, or joined into one value, shows on the wire.
 */
function second(schema: Schema, first: Json[], where: string): Json | undefined {
  if (first.length !== 1 || (typeof schema["maxItems"] === "number" && schema["maxItems"] < 2)) return undefined;
  const listed = BY_PATTERN[`${where}[1]`];
  if (listed) return listed.value;
  const items = follow(schema["items"]);
  if (["object", "array"].includes(String(items["type"]))) return undefined;
  const others = [...((items["enum"] as Json[] | undefined) ?? []), ...((items["examples"] as Json[] | undefined) ?? [])].filter(each => each !== first[0]);
  if (others.length > 0) return others[0];
  // A free text with no pattern of its own takes any other text of its least length.
  if (items["type"] === "string" && items["pattern"] === undefined && items["format"] === undefined && typeof first[0] === "string") return `${first[0]}b`.slice(-Math.max(Number(items["maxLength"] ?? first[0].length + 1), 1));
  return undefined;
}

function valueOf(operation: Operation, field: Field): Json {
  const value = valid(field.schema, `${operation.id}.${field.name}`, field.example);
  if (field.schema["type"] !== "array" || !Array.isArray(value)) return value;
  const more = second(field.schema, value, `${operation.id}.${field.name}`);
  return more === undefined || more === value[0] ? value : [...value, more];
}

// A value as it is typed, as `getclean help flags` says it.

const isMoney = (schema: Schema) => schema["type"] === "object" && Object.keys(membersOf(schema)).sort().join() === "amount,currency";
const isLabels = (schema: Schema) => schema["type"] === "object" && schema["properties"] === undefined && follow(schema["additionalProperties"])["type"] === "string";
const isListOfTexts = (schema: Schema) => schema["type"] === "array" && !["object", "array"].includes(String(follow(schema["items"])["type"]));

/** The words that follow a flag, once for each, or that stand for an argument. A file is read through the test's own reader. */
function typed(field: Field, value: Json, files: Map<string, Buffer>): string[] {
  const schema = field.schema;
  if (schema["format"] === "binary") return [String(value)];
  if (map.from_file.includes(field.name)) {
    const path = `${field.name}.txt`;
    files.set(path, Buffer.from(String(value)));
    return [`@${path}`];
  }
  if (isMoney(schema) && isObject(value)) return [`${String(value["amount"])} ${String(value["currency"])}`];
  if (isLabels(schema) && isObject(value)) return Object.entries(value).map(([key, text]) => `${key}=${String(text)}`);
  if (isListOfTexts(schema) && Array.isArray(value)) return value.map(each => String(each));
  if (isObject(value) || Array.isArray(value)) return [JSON.stringify(value)];
  return [String(value)];
}

/**
 * The command line's own switches. An erasure without a terminal needs --yes. An upload's --wait
 * asks the client to follow the job, and is given only where a test proves that it never reaches the API.
 */
const YES: Record<string, string[]> = { delete_contents: ["--yes"] };
const YES_AND_WAIT: Record<string, string[]> = { ...YES, upload_contents: ["--wait"] };

/** A command line that gives each named field its value: the arguments in their order, then each flag. */
function commandLine(operation: Operation, values: Map<string, Json>, switches = YES) {
  const files = new Map<string, Buffer>([[DOCUMENT.path, DOCUMENT.bytes]]);
  const args = map.commands[operation.id]?.args ?? [];
  const argv = [commandName(operation)];
  for (const name of args) {
    const field = operation.fields.find(each => each.name === name);
    if (!field) throw new Error(`${operation.id}: the argument ${name} is no field of the contract`);
    argv.push(...typed(field, values.get(name) ?? valueOf(operation, field), files));
  }
  for (const field of operation.fields) {
    if (args.includes(field.name) || !values.has(field.name)) continue;
    for (const word of typed(field, values.get(field.name)!, files)) argv.push(flagName(field), word);
  }
  return { argv: [...argv, ...(switches[operation.id] ?? [])], files };
}

/** Every field with a value. */
const everyField = (operation: Operation) => new Map(operation.fields.map(field => [field.name, valueOf(operation, field)]));
/** The fields that a call cannot go without: the arguments, and each field that the contract requires. */
const leastFields = (operation: Operation) => new Map(operation.fields.filter(field => field.required || (map.commands[operation.id]?.args ?? []).includes(field.name)).map(field => [field.name, valueOf(operation, field)]));

// One run of the command against the mock.

/** A request that the command sent for its own operation, and what the mock answered. */
interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: Buffer;
  status: number;
  answer: Headers;
}

interface Ran {
  exit: number;
  out: string;
  err: string[];
  calls: Call[];
  argv: string[];
  /** How often the command asked for a kept key. */
  keysAsked: number;
}

/** The statuses after which the client under the command tries a call again, and the problem type that it also retries. */
const RETRIED_STATUSES = [429, 502, 503, 504];
const RETRIED_TYPE = "idempotency-key-in-flight";

async function retried(answer: Response): Promise<boolean> {
  if (RETRIED_STATUSES.includes(answer.status)) return true;
  if (answer.status < 400) return false;
  const problem: unknown = await answer.clone().json().catch(() => undefined);
  return isObject(problem) && typeof problem["type"] === "string" && typeName(problem["type"]) === RETRIED_TYPE;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Runs one command against the mock. Each request goes to the mock as the command sent it, and each request of the
 * command's own operation is kept. `example` names the mock's example for that request. The client's reading of the
 * limits before a charged call goes to the mock too, without the name of an example, and is not kept.
 */
async function getclean(operation: Operation, argv: string[], options: { example?: string; files?: Map<string, Buffer>; key?: string } = {}): Promise<Ran> {
  const own = new RegExp(`^${operation.path.split(/\{[^}]+\}/).map(escape).join("[^/]+")}$`);
  const calls: Call[] = [];
  const seam: typeof fetch = async (input, init) => {
    const request = new Request(input as RequestInfo | URL, init);
    const url = new URL(request.url);
    const body = request.method === "GET" || request.method === "HEAD" ? Buffer.alloc(0) : Buffer.from(await request.clone().arrayBuffer());
    const mine = request.method === operation.method && own.test(url.pathname);
    const headers = new Headers(request.headers);
    if (mine && options.example !== undefined) headers.set("Mock-Example", options.example);
    const answer = await fetch(request.url, { method: request.method, headers, signal: request.signal, ...(body.length > 0 ? { body: new Uint8Array(body) } : {}) });
    if (mine) calls.push({ method: request.method, url, headers: request.headers, body, status: answer.status, answer: answer.headers });
    // The client under the command tries a call again after 429, 502, 503, 504 and a problem of the type
    // idempotency-key-in-flight, 5 attempts with a wait between them, and returns the answer at once if Retry-After asks
    // for more than 30 seconds. Such an answer is passed on with Retry-After: 31 and its body as the mock gave it, so that
    // no test waits through the retries: the retries are the client's own to prove.
    if (!(await retried(answer))) return answer;
    const passed = new Headers(answer.headers);
    passed.set("Retry-After", "31");
    return new Response(await answer.arrayBuffer(), { status: answer.status, statusText: answer.statusText, headers: passed });
  };
  const files = options.files ?? new Map<string, Buffer>();
  const out: string[] = [];
  const err: string[] = [];
  let keysAsked = 0;
  const exit = await run(argv, built, {
    env: { GETCLEAN_API_KEY: API_KEY, GETCLEAN_BASE_URL: MOCK },
    out: async text => void out.push(text),
    err: text => void err.push(text),
    terminal: false,
    ask: async () => "",
    file: path => {
      const bytes = files.get(path);
      if (!bytes) throw Object.assign(new Error("no such file"), { code: "ENOENT" });
      return bytes;
    },
    stdin: async () => {
      throw new Error("no test here reads standard input");
    },
    now: () => new Date(),
    fetch: seam,
    stop: new AbortController().signal,
    keys: { begin: () => ((keysAsked += 1), { key: options.key ?? "kept-key-of-this-call", kept: true }), end: () => undefined, holds: () => true },
    signIn: { login: async () => 0, logout: async () => 0, stored: async () => undefined, ended: () => false, failure: () => undefined },
  });
  return { exit, out: out.join(""), err, calls, argv, keysAsked };
}

/** A run's command line as a shell takes it: a word with a space or a sign that the shell reads goes in single quotes. */
const shown = (ran: Ran) => ["getclean", ...ran.argv].map(word => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`)).join(" ");

/** The one request of the command's own operation. */
function onlyCall(ran: Ran): Call {
  expect(ran.calls.length, `the requests of the command's operation, for: ${shown(ran)}`).toBe(1);
  return ran.calls[0]!;
}

/** Each line of standard error that is a problem written as JSON. */
const problemsIn = (err: string[]) =>
  err.filter(text => {
    try {
      const value: unknown = JSON.parse(text);
      return isObject(value) && typeof value["type"] === "string";
    } catch {
      return false;
    }
  });

// What a response ends with, as the help's table of exit codes has it.

/** The digest of bytes in the form of RFC 9530, as the contract writes a document's `document_digest`. */
const digest = (bytes: Buffer) => `sha-256=:${createHash("sha256").update(bytes).digest("base64")}:`;

/** The code of each kind of outcome, from the table of `getclean help exit-codes`. */
const OUTCOME_CODE: Record<string, number> = { delivered: 0, failed: 3, refused: 4, partial: 5, needs_person: 6 };
/** The code of each type of problem, read from the contract's own table and not from the code's. */
const PROBLEM_CODE: Record<string, number | undefined> = Object.fromEntries(problemRows(contract).map(row => [row.name, problemCode(row)]));

/**
 * The exit code of a response that went well, from the table of `getclean help exit-codes` and the line of exit codes
 * in each command's help, written here apart from the command line's own code. `sent` is the file that the command uploaded.
 */
function expectedExit(value: Json, sent?: Buffer): number | undefined {
  if (!isObject(value)) return 0;
  const job = (part: Schema): number | undefined => {
    // A job that still runs is not finished. A finished job ends as what it read, or as its problem, or as a job canceled with nothing read.
    if (part["finished"] !== true) return 7;
    const outcome = follow(part["outcome"]);
    if (typeof outcome["kind"] === "string") return OUTCOME_CODE[outcome["kind"]];
    const problem = follow(part["problem"]);
    if (typeof problem["type"] === "string") return PROBLEM_CODE[typeName(problem["type"])];
    return 3;
  };
  if (typeof value["state"] === "string" && typeof value["finished"] === "boolean") return job(value);
  // An upload: the code of the contents it returned, or of its job. A file that was read has to be the file that was sent, or the command fails with 1.
  if (isObject(value["contents"]) || isObject(value["job"])) {
    if (!isObject(value["contents"])) return job(follow(value["job"]));
    const read = follow(value["contents"]["source"])["document_digest"];
    if (sent && typeof read === "string" && read !== digest(sent)) return 1;
    return OUTCOME_CODE[String(follow(value["contents"]["outcome"])["kind"])];
  }
  if (isObject(value["outcome"])) return OUTCOME_CODE[String(value["outcome"]["kind"])];
  // A batch, by its tally: 0 if every item was delivered or partial, 3 if none was, 5 else.
  if (isObject(value["counts"]) && Array.isArray(value["results"])) {
    const counts = Object.values(value["counts"]).map(Number);
    const good = Number(value["counts"]["delivered"] ?? 0) + Number(value["counts"]["partial"] ?? 0);
    const all = counts.reduce((sum, count) => sum + count, 0);
    return good === all ? 0 : good === 0 ? 3 : 5;
  }
  // A response that has no outcome: a list, a section, a comparison, the limits.
  return 0;
}

const texts = (value: Json) => (Array.isArray(value) ? value : [value]).map(each => String(each));

/** Holds a request to the values that were typed: each field under its own name, with its value and its type, where the contract puts it, and nothing else. */
async function expectSent(operation: Operation, values: Map<string, Json>, files: Map<string, Buffer>, call: Call) {
  const at = (place: Field["place"]) => operation.fields.filter(field => field.place === place);
  const names = (place: Field["place"]) => at(place).map(field => field.name).sort();

  expect(call.url.pathname, "the path with its ids").toBe(operation.path.replace(/\{([^}]+)\}/g, (_, name: string) => encodeURIComponent(String(values.get(name)))));

  // The query: each value as text, a list as the key once for each value.
  for (const field of at("query")) expect(call.url.searchParams.getAll(field.name), `the query's ${field.name}`).toEqual(texts(values.get(field.name)!));
  expect([...new Set(call.url.searchParams.keys())].sort(), "the query's keys").toEqual(names("query"));

  if (at("body").length > 0) {
    // The JSON body: each value with its own JSON type.
    const body: unknown = JSON.parse(call.body.toString("utf8"));
    expect(isObject(body), "the body is a JSON object").toBe(true);
    for (const field of at("body")) expect((body as Schema)[field.name], `the body's ${field.name}`).toStrictEqual(values.get(field.name));
    expect(Object.keys(body as Schema).sort(), "the body's members").toEqual(names("body"));
  } else if (at("form").length > 0) {
    // The multipart form: a file as its bytes, a JSON value as one part, a list as one part for each value, any other value as its text.
    const form = await new Response(new Uint8Array(call.body), { headers: { "content-type": call.headers.get("content-type") ?? "" } }).formData();
    for (const field of at("form")) {
      const parts = form.getAll(field.name);
      const value = values.get(field.name)!;
      if (field.schema["format"] === "binary") {
        expect(parts.length, `the parts named ${field.name}`).toBe(1);
        const file = parts[0] as File;
        expect(file.name, "the file's name").toBe(basename(String(value)));
        expect(file.type, "the file's media type").toBe(field.partType);
        expect(Buffer.from(await file.arrayBuffer()), "the file's bytes").toEqual(files.get(String(value)));
      } else if (isObject(value)) {
        expect(parts.length, `the parts named ${field.name}`).toBe(1);
        expect(JSON.parse(String(parts[0])), `the form's ${field.name}`).toStrictEqual(value);
      } else expect(parts, `the form's ${field.name}`).toEqual(texts(value));
    }
    expect([...new Set(form.keys())].sort(), "the form's parts").toEqual(names("form"));
  } else expect(call.body.length, "the body of a call that has no field in its body").toBe(0);
}

describe("A. every flag reaches the API as the contract has it", () => {
  it("gives a list 2 values wherever it can have 2, in the query, the body and the form", () => {
    const lists = OPERATIONS.flatMap(operation => operation.fields.filter(field => field.schema["type"] === "array" && isListOfTexts(field.schema)).map(field => ({ where: `${operation.id}.${field.name}`, place: field.place, count: (valueOf(operation, field) as Json[]).length })));
    const withOne = lists.filter(list => list.count < 2).map(list => list.where);
    process.stdout.write(`Lists of texts in part A: ${lists.length}, with 2 values: ${lists.length - withOne.length}, with one: ${withOne.join(", ") || "none"}.\n`);
    for (const place of ["query", "body", "form"] as const) expect(lists.filter(list => list.place === place && list.count === 2).length, `lists with 2 values in the ${place}`).toBeGreaterThan(0);
  });
  for (const operation of OPERATIONS) {
    it(`${commandName(operation)}: each argument and each flag reaches the API under its own name, with its value and its type, where the contract puts it, and the mock accepts the call`, async () => {
      const values = everyField(operation);
      const { argv, files } = commandLine(operation, values, YES_AND_WAIT);
      const ran = await getclean(operation, [...argv, "--json"], { files });
      const call = onlyCall(ran);
      await expectSent(operation, values, files, call);
      expect(call.status, `the mock's answer to: ${shown(ran)}`).toBeLessThan(300);
      expect(ran.exit, ran.err.join("\n")).not.toBe(2);
      expect(problemsIn(ran.err)).toEqual([]);
    });
  }
});

describe("B. each example of the contract ends with its exit code", () => {
  // The contract declares one example under several operations, such as the rate limit's. The mock serves an example
  // only under the operation that its name begins with, so each example is run once, there.
  it("runs each example of the contract, under the operation that its name begins with", () => {
    const names = new Set(OPERATIONS.flatMap(operation => operation.examples.map(example => example.name)));
    const run = new Set(OPERATIONS.flatMap(operation => operation.examples.filter(example => ownerOf(example) === operation.id).map(example => example.name)));
    expect([...names].filter(name => !run.has(name))).toEqual([]);
    expect(run.size).toBeGreaterThan(30);
  });
  for (const operation of OPERATIONS) {
    const name = commandName(operation);
    for (const example of operation.examples) {
      if (ownerOf(example) !== operation.id) continue;
      if (example.status < 400) {
        const sent = operation.fields.some(field => field.schema["format"] === "binary") ? DOCUMENT.bytes : undefined;
        const code = expectedExit(example.value, sent);
        const contents = isObject(example.value) ? follow(example.value["contents"]) : {};
        const read = follow(contents["source"])["document_digest"];
        // The mock answers with the example's digest, which is not the digest of the test's bytes: the command's check has to say so.
        const otherFile = sent !== undefined && typeof read === "string" && read !== digest(sent);
        it(`${name}, ${example.name}: prints the whole response on standard output, ${otherFile ? "says that the file read is not the file sent, " : ""}and ends with ${String(code)}`, async () => {
          const { argv, files } = commandLine(operation, leastFields(operation));
          const ran = await getclean(operation, [...argv, "--json"], { example: example.name, files });
          expect(JSON.parse(ran.out)).toStrictEqual(example.value);
          expect(ran.exit, ran.err.join("\n")).toBe(code);
          if (otherFile) expect(ran.err).toContain(say(map, "digest", { sent: digest(sent), read, contents_id: String(contents["id"]) }));
        });
      } else {
        const type = String(follow(example.value)["type"]);
        const code = PROBLEM_CODE[typeName(type)];
        it(`${name}, ${example.name}: prints the problem on standard error and nothing on standard output, and ends with ${String(code)}`, async () => {
          const { argv, files } = commandLine(operation, leastFields(operation));
          const ran = await getclean(operation, [...argv, "--json"], { example: example.name, files });
          expect(ran.out).toBe("");
          // An answer after which the client tries again is said first, with the wait that it asks for: here the seam's 31 seconds.
          const waits = RETRIED_STATUSES.includes(example.status) || typeName(type) === RETRIED_TYPE;
          if (waits) expect(ran.err[0]).toBe(say(map, "api_waits", { status: String(example.status), seconds: "31" }));
          expect(JSON.parse(ran.err.slice(waits ? 1 : 0).join("\n"))).toStrictEqual(example.value);
          expect(ran.exit).toBe(code);
        });
      }
    }
    for (const key of operation.bodiless) {
      it(`${name}, ${key}, the response without a body: prints the request's id alone with --json, and ends with 0`, async () => {
        const { argv, files } = commandLine(operation, leastFields(operation));
        const ran = await getclean(operation, [...argv, "--json"], { example: key, files });
        const call = onlyCall(ran);
        expect(JSON.parse(ran.out)).toStrictEqual({ request_id: call.answer.get("Request-Id") });
        expect(ran.exit).toBe(0);
      });
    }
  }
});

describe("C. the text view of each example", () => {
  const GATE = 30_000;
  const failure = (map.messages["unknown_failure"]?.[0] ?? "").split("{")[0]!;
  let largest = { size: -1, what: "" };
  // Written straight to standard output: a runner can keep the console output of a test that passed to itself.
  afterAll(() => {
    process.stdout.write(`The largest text view: ${largest.what}, ${largest.size} characters, against the gate of ${GATE}.\n`);
  });
  for (const operation of OPERATIONS) {
    const name = commandName(operation);
    for (const example of operation.examples) {
      if (example.status >= 400 || ownerOf(example) !== operation.id) continue;
      it(`${name}, ${example.name}: the text view prints, stays within ${GATE} characters, has no control character, and names each part by a member of the response`, async () => {
        const { argv, files } = commandLine(operation, leastFields(operation));
        const ran = await getclean(operation, argv, { example: example.name, files });
        expect(ran.err.filter(text => text.startsWith(failure)), "a fault of the command line itself").toEqual([]);
        expect(ran.out.length).toBeLessThanOrEqual(GATE);
        // A tab, a line feed, and a carriage return before a line feed are the only control characters that may stand.
        const controls = [...ran.out.matchAll(/\p{Cc}/gu)].filter(found => !["\t", "\n"].includes(found[0]) && !(found[0] === "\r" && ran.out[found.index + 1] === "\n"));
        expect(controls.map(found => `U+${found[0].charCodeAt(0).toString(16).padStart(4, "0")} at ${found.index}`)).toEqual([]);
        // An upload prints the parts of the contents that it returned, as a fetch prints its own.
        const members = new Set([
          ...Object.keys(membersOf(example.schema)),
          ...(isObject(example.value) && isObject(example.value["contents"]) ? Object.keys(membersOf(follow(membersOf(example.schema)["contents"]))) : []),
        ]);
        const labels = ran.out.split("\n").flatMap(line => /^\[([^[\]]+)\]$/.exec(line)?.[1] ?? []);
        expect(labels.filter(label => !members.has(label)), "a part named by no member of the response").toEqual([]);
        if (ran.out.length > largest.size) largest = { size: ran.out.length, what: `${shown(ran)}, answered by ${example.name}` };
      });
    }
  }
});

describe("D. what the command line adds to a call", () => {
  for (const operation of OPERATIONS) {
    const name = commandName(operation);
    if (operation.charged) {
      it(`${name}: sends the key that was kept for the call as its Idempotency-Key, the API key as a bearer token, and getclean-cli with its version as its name`, async () => {
        const key = `kept-key-of-${operation.id}`;
        const { argv, files } = commandLine(operation, leastFields(operation));
        const ran = await getclean(operation, argv, { files, key });
        const headers = onlyCall(ran).headers;
        expect(ran.keysAsked).toBe(1);
        expect(headers.get("Idempotency-Key")).toBe(key);
        expect(headers.get("Authorization")).toBe(`Bearer ${API_KEY}`);
        expect(headers.get("User-Agent")).toMatch(new RegExp(`(^| )getclean-cli/${escape(VERSION)}( |$)`));
      });
    } else {
      // The client under the command gives every POST a key of its own, also the 2 that the contract declares none for:
      // a job's cancel and a comparison. That key is the client's. The command line keeps none for a call that is not charged.
      const clientsOwn = operation.method === "POST";
      it(`${name}: keeps no key for the call, since it is not charged${clientsOwn ? ", and sends only the key that the client gives every POST" : ", and sends no Idempotency-Key"}`, async () => {
        const key = `kept-key-of-${operation.id}`;
        const { argv, files } = commandLine(operation, leastFields(operation));
        const ran = await getclean(operation, argv, { files, key });
        const sent = onlyCall(ran).headers.get("Idempotency-Key");
        expect(ran.keysAsked).toBe(0);
        if (clientsOwn) expect(sent).not.toBe(key);
        else expect(sent).toBeNull();
      });
    }
  }
});
