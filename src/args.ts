// Reads a command line into a command and its values, by these rules:
// a field of the API is a flag with a value, a list is the flag once for each value, an argument can also be given as its flag,
// the command line's own switches take no value, and "--" ends the flags.
import { oneForm, type FileValue } from "./form.js";
import { usage } from "./help.js";
import { say, UsageError } from "./say.js";
import type { Command, CommandMap, Field } from "./types.js";

export interface Own {
  json: boolean;
  wait: boolean;
  yes: boolean;
  idempotencyKey?: string;
  traceparent?: string;
}

export type Request =
  | { kind: "help"; name: string }
  | { kind: "version" }
  | { kind: "login"; deviceCode: boolean }
  | { kind: "logout" }
  | { kind: "call"; command: Command; values: Map<string, string[]>; own: Own };

const hyphens = (name: string) => name.replaceAll("_", "-");

/** The number of single edits between 2 words. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length]!;
}

/**
 * The known word nearest to what was typed, if one is near. If known words begin with the typed word and a hyphen,
 * the nearest is the one that the others only lengthen, as `fetch-contents` for `fetch`, and none if they differ, as
 * for `get`. Else it is the word that shares the longest beginning with it, of 4 letters or more, or else the one
 * that differs by at most 3 edits.
 */
export function nearest(given: string, known: string[]): string | undefined {
  const bare = given.replace(/^--/, "");
  const lengthen = known.filter(word => word.replace(/^--/, "").startsWith(`${bare}-`));
  if (lengthen.length > 0) {
    const shortest = lengthen.reduce((a, b) => (b.length < a.length ? b : a));
    return lengthen.every(word => word.startsWith(shortest)) ? shortest : undefined;
  }
  let best: { word: string; shared: number; edits: number } | undefined;
  for (const word of known) {
    const candidate = word.replace(/^--/, "");
    let shared = 0;
    while (shared < bare.length && shared < candidate.length && bare[shared] === candidate[shared]) shared++;
    const edits = distance(bare, candidate);
    const near = shared >= 4 ? shared : 0;
    const bestNear = best && best.shared >= 4 ? best.shared : 0;
    if (!best || near > bestNear || (near === bestNear && edits < best.edits)) best = { word, shared, edits };
  }
  return best && (best.shared >= 4 || best.edits <= 3) ? best.word : undefined;
}

export function parse(argv: string[], commands: Command[], map: CommandMap): Request {
  const end = argv.indexOf("--");
  const beforeEnd = end === -1 ? argv : argv.slice(0, end);
  const first = argv[0];
  const names = [...commands.map(command => command.name), "login", "logout", "help"];
  if (first === undefined) return { kind: "help", name: "top" };
  if (first === "--version") return { kind: "version" };
  const asked = hyphens(first);
  if (beforeEnd.includes("--help") || beforeEnd.includes("-h")) {
    return { kind: "help", name: names.includes(asked) && asked !== "help" ? asked : "top" };
  }
  if (asked === "help") {
    const topic = argv[1] === undefined ? "top" : hyphens(argv[1]);
    if (topic === "top" || commands.some(command => command.name === topic) || topic === "login" || topic === "logout") return { kind: "help", name: topic };
    if (topic === "help") return { kind: "help", name: "top" };
    if (topic in map.topics) return { kind: "help", name: `help_${topic}` };
    throw new UsageError(say(map, "unknown_command", { given: argv[1], nearest: nearest(topic, [...names, ...Object.keys(map.topics)]) }));
  }
  if (asked === "login" || asked === "logout") {
    let deviceCode = false;
    // Neither takes an argument: a word that is no flag is one too many.
    const words = argv.slice(1).filter(token => !token.startsWith("-"));
    if (words.length > 0) {
      const given = words.length === 1 ? say(map, "given_one") : say(map, "given_many", { count: String(words.length) });
      throw new UsageError(say(map, "too_many_arguments", { command: asked, takes: say(map, "takes_none"), given }));
    }
    for (const token of argv.slice(1)) {
      if (asked === "login" && hyphens(token) === "--device-code") deviceCode = true;
      else throw new UsageError(say(map, "unknown_flag", { command: asked, given: token, nearest: asked === "login" ? nearest(token, ["--device-code"]) : undefined }));
    }
    return asked === "login" ? { kind: "login", deviceCode } : { kind: "logout" };
  }
  const command = commands.find(candidate => candidate.name === asked);
  if (!command) throw new UsageError(say(map, "unknown_command", { given: first, nearest: nearest(asked, names) }));

  const switches = ["--json", ...(command.operation === "upload_contents" ? ["--wait"] : []), ...(command.operation === "delete_contents" ? ["--yes"] : [])];
  const ownValued = [...(command.keyed ? ["--idempotency-key"] : []), "--traceparent"];
  const fields = new Map<string, Field>([...command.args, ...command.flags].map(field => [field.flag, field]));
  const known = [...fields.keys(), ...switches, ...ownValued, "--help"];
  const own: Own = { json: false, wait: false, yes: false };
  const values = new Map<string, string[]>();
  const positionals: string[] = [];

  const rest = argv.slice(1);
  for (let index = 0; index < rest.length; index++) {
    const token = rest[index]!;
    if (token === "--") { positionals.push(...rest.slice(index + 1)); break; }
    if (!token.startsWith("-") || token === "-") { positionals.push(token); continue; }
    const equals = token.indexOf("=");
    const name = hyphens(equals === -1 ? token : token.slice(0, equals));
    const inline = equals === -1 ? undefined : token.slice(equals + 1);
    if (switches.includes(name)) {
      // A switch is on by its name alone.
      if (inline !== undefined) throw new UsageError(say(map, "switch_value", { flag: name }));
      if (name === "--json") own.json = true;
      if (name === "--wait") own.wait = true;
      if (name === "--yes") own.yes = true;
      continue;
    }
    const field = fields.get(name);
    if (!field && !ownValued.includes(name)) {
      throw new UsageError(say(map, "unknown_flag", { command: command.name, given: equals === -1 ? token : token.slice(0, equals), nearest: nearest(name, known) }));
    }
    // A flag's value is the next word. A word that starts with "--" is the next flag: such a value is written with "=".
    let value = inline;
    if (value === undefined) {
      const next = rest[index + 1];
      if (next === undefined || next.startsWith("--")) throw new UsageError(say(map, "no_value", { flag: name }));
      value = next;
      index++;
    }
    if (name === "--idempotency-key") own.idempotencyKey = value;
    else if (name === "--traceparent") own.traceparent = value;
    else if (field!.list) values.set(field!.name, [...(values.get(field!.name) ?? []), value]);
    else values.set(field!.name, [value]);
  }

  const open = command.args.filter(arg => !values.has(arg.name));
  if (positionals.length > open.length) {
    const takes = command.args.length === 0 ? say(map, "takes_none") : command.args.length === 1 ? say(map, "takes_one") : say(map, "takes_many", { count: String(command.args.length) });
    const count = positionals.length + (command.args.length - open.length);
    const given = count === 1 ? say(map, "given_one") : say(map, "given_many", { count: String(count) });
    throw new UsageError(say(map, "too_many_arguments", { command: command.name, takes, given }));
  }
  positionals.forEach((value, index) => values.set(open[index]!.name, [value]));
  for (const arg of command.args) {
    if (arg.required && !values.has(arg.name)) {
      throw new UsageError(say(map, "missing_argument", { command: command.name, argument: `<${arg.name}>`, usage: usage(command) }));
    }
  }
  return { kind: "call", command, values, own };
}

/** What reads a file and standard input for a value. A test gives its own. */
export interface Reader {
  file(path: string): Buffer;
  stdin(): Buffer;
}

/** The values of a field that are read: each one of a list, and the last one of any other field. */
const read = (field: Field, typed: string[]) => (field.kind !== "map" && !field.list ? typed.slice(-1) : typed);

/** How a sentence names a field of a command: an argument in words, a flag as it is typed. */
const nameOf = (command: Command, field: Field, map: CommandMap) => (command.args.includes(field) ? say(map, "the_argument", { name: field.name }) : field.flag);

/**
 * Whether a value asks for standard input: `-` for a file, `@-` for JSON or for a text that comes from a file.
 * Standard input can be read once. If 2 values ask for it, the command line is wrong, and that is said before any of it is read.
 */
export function readsStdin(command: Command, values: Map<string, string[]>, map: CommandMap): boolean {
  const asking = [...command.args, ...command.flags].flatMap(field =>
    read(field, values.get(field.name) ?? [])
      .filter(text => (field.kind === "file" ? text === "-" : (field.kind === "json" || field.kind === "text_file") && text === "@-"))
      .map(() => nameOf(command, field, map)),
  );
  if (asking.length > 1) throw new UsageError(say(map, "stdin_twice", { first: asking[0], second: asking[1] }));
  return asking.length === 1;
}

/**
 * Turns the typed values into the request's fields, each by the way its kind is written.
 * A value is sent as it is typed: only its form is read here, and the API checks the rest.
 */
export function resolve(command: Command, values: Map<string, string[]>, map: CommandMap, reader: Reader): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let stdinUser: string | undefined;
  /** A field as the help writes it: an argument between angle brackets, a flag as it is typed. */
  const written = (field: Field) => (command.args.includes(field) ? `<${field.name}>` : field.flag);
  const fromStdin = (field: Field): Buffer => {
    if (stdinUser !== undefined) throw new UsageError(say(map, "stdin_twice", { first: stdinUser, second: nameOf(command, field, map) }));
    stdinUser = nameOf(command, field, map);
    return reader.stdin();
  };
  const fromFile = (path: string): Buffer => {
    try { return reader.file(path); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const reason =
        code === "ENOENT" ? say(map, "reason_no_file")
        : code === "EACCES" || code === "EPERM" ? say(map, "reason_no_permission")
        : code === "EISDIR" ? say(map, "reason_is_folder")
        : (error as Error).message;
      throw new UsageError(say(map, "bad_file", { path, reason }));
    }
  };
  /** The file that a value names after its @. A value that is the @ alone names none. */
  const fromNamed = (field: Field, text: string): Buffer => {
    if (text === "@") throw new UsageError(say(map, "no_path", { flag: written(field) }));
    return fromFile(text.slice(1));
  };
  const one = (field: Field, text: string): unknown => {
    switch (field.kind) {
      case "integer":
      case "number":
        if (!/^-?\d+(\.\d+)?$/.test(text)) return text;
        // A number that this machine cannot hold as it was typed goes out as text, so that the API refuses it and names it:
        // a whole number past the exact ones, and one with more digits than can be read.
        return Number.isFinite(Number(text)) && (text.includes(".") || Number.isSafeInteger(Number(text))) ? Number(text) : text;
      case "boolean":
        return text === "true" ? true : text === "false" ? false : text;
      case "json": {
        const source = text === "@-" ? fromStdin(field).toString("utf8") : text.startsWith("@") ? fromNamed(field, text).toString("utf8") : text;
        // A JSON Schema is sent as it was typed. Any other JSON value is brought into the one form of a call.
        try { return field.name === "json_schema" ? JSON.parse(source) : oneForm(JSON.parse(source)); } catch (error) {
          throw new UsageError(say(map, "bad_json", { flag: written(field), reason: (error as Error).message.replace(/\.$/, "") }));
        }
      }
      case "money": {
        const found = /^(\S+)\s+(\S+)$/.exec(text.trim());
        if (!found) throw new UsageError(say(map, "bad_money", { flag: field.flag, given: text }));
        return { amount: found[1], currency: found[2] };
      }
      case "file":
        // A path of no letters names no file: the argument is missing.
        if (text === "") throw new UsageError(say(map, "missing_argument", { command: command.name, argument: written(field), usage: usage(command) }));
        return text === "-" ? ({ bytes: fromStdin(field) } satisfies FileValue) : ({ path: text, bytes: fromFile(text) } satisfies FileValue);
      case "text_file":
        return text === "@-" ? fromStdin(field).toString("utf8") : text.startsWith("@") ? fromNamed(field, text).toString("utf8") : text;
      default:
        return text;
    }
  };
  for (const field of [...command.args, ...command.flags]) {
    const typed = values.get(field.name);
    if (!typed) continue;
    if (field.kind === "map") {
      // A label can have any name, also one that every object has, such as __proto__: so the pairs inherit nothing.
      const pairs = Object.create(null) as Record<string, string>;
      for (const text of typed) {
        const at = text.indexOf("=");
        if (at === -1) throw new UsageError(say(map, "bad_map", { flag: field.flag, given: text }));
        pairs[text.slice(0, at)] = text.slice(at + 1);
      }
      out[field.name] = oneForm(pairs);
    } else if (field.list) {
      out[field.name] = typed.length === 1 && typed[0] === "" ? [] : typed.map(text => one(field, text));
    } else {
      out[field.name] = one(field, typed[typed.length - 1]!);
    }
    // A value that is null is a field left out, as the API reads it.
    if (out[field.name] === null) delete out[field.name];
  }
  return out;
}
