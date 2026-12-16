// The parser: each rule of how a command line is read, and each sentence for a wrong one.
import { describe, expect, it } from "vitest";
import { deriveAll } from "../scripts/derive.js";
import { nearest, parse, readsStdin, resolve, type Reader, type Request } from "../src/args.js";
import { say, UsageError } from "../src/say.js";

const { map, commands } = deriveAll();
const files: Record<string, string> = { "schema.json": '{"type": "object", "properties": {"a": {"type": "string"}}}', "old.md": "# Old\n", "minutes.pdf": "%PDF" };
const reader: Reader = {
  file: path => {
    if (!(path in files)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return Buffer.from(files[path]!);
  },
  stdin: () => Buffer.from('[{"url": "https://a.example/report"}]'),
};
const call = (...argv: string[]) => {
  const request = parse(argv, commands, map) as Extract<Request, { kind: "call" }>;
  expect(request.kind).toBe("call");
  return { request, fields: resolve(request.command, request.values, map, reader) };
};
const wrong = (...argv: string[]) => {
  try {
    const request = parse(argv, commands, map);
    if (request.kind === "call") resolve(request.command, request.values, map, reader);
  } catch (error) {
    expect(error).toBeInstanceOf(UsageError);
    expect((error as UsageError).exit).toBe(2);
    return (error as Error).message;
  }
  throw new Error(`no error for: ${argv.join(" ")}`);
};

describe("a command line is read by the design's rules", () => {
  it("takes a field as a flag under its own name, with hyphens or underscores, with a space or an equals sign", () => {
    expect(call("fetch-contents", "https://example.com/q3", "--max-characters", "0").fields).toEqual({ url: "https://example.com/q3", max_characters: 0 });
    expect(call("fetch_contents", "https://example.com/q3", "--max_characters=0").fields).toEqual({ url: "https://example.com/q3", max_characters: 0 });
  });
  it("takes an argument also as its flag", () => {
    expect(call("get-section", "--contents-id", "cnt_3Fk9abaUhNX7t2eKkgfd3e", "--section-id", "s2").fields).toEqual({ contents_id: "cnt_3Fk9abaUhNX7t2eKkgfd3e", section_id: "s2" });
  });
  it("takes a list as the flag once for each value, never cut at a comma, and an empty list as one empty value", () => {
    expect(call("fetch-contents", "https://example.com/q3", "--highlights", "Revenue rose 12%, year on year", "--highlights", "what drove the margin").fields["highlights"]).toEqual(["Revenue rose 12%, year on year", "what drove the margin"]);
    expect(call("fetch-contents", "https://example.com/q3", "--formats", "").fields["formats"]).toEqual([]);
  });
  it("takes true and false as a field's value, and sends another word as it is typed", () => {
    expect(call("fetch-contents", "https://example.com/q3", "--summary", "true").fields["summary"]).toBe(true);
    expect(call("list-links", "cnt_3Fk9abaUhNX7t2eKkgfd3e", "--external", "false").fields["external"]).toBe(false);
    expect(call("fetch-contents", "https://example.com/q3", "--summary", "yes", "--max-characters", "many").fields).toMatchObject({ summary: "yes", max_characters: "many" });
  });
  it("takes JSON as text, from a file and from standard input", () => {
    expect(call("search", "EU AI Act article 50", "--contents", '{"top": 2}').fields["contents"]).toEqual({ top: 2 });
    expect(call("fill-schema", "cnt_3Fk9abaUhNX7t2eKkgfd3e", "--json-schema", "@schema.json").fields["json_schema"]).toEqual(JSON.parse(files["schema.json"]!));
    expect(call("fetch-contents-batch", "@-").fields["items"]).toEqual([{ url: "https://a.example/report" }]);
  });
  it("takes money as an amount and a currency, and labels as key=value cut at the first equals sign", () => {
    expect(call("fetch-contents", "https://example.com/q3", "--max-cost", "0.50 USD").fields["max_cost"]).toEqual({ amount: "0.50", currency: "USD" });
    expect(call("fetch-contents", "https://example.com/q3", "--metadata", "project=alpha", "--metadata", "note=a=b").fields["metadata"]).toEqual({ project: "alpha", note: "a=b" });
  });
  it("takes a file as a path, and the older text of a comparison from a file", () => {
    expect(call("upload-contents", "minutes.pdf").fields["document"]).toEqual({ path: "minutes.pdf", bytes: Buffer.from("%PDF") });
    expect(call("compare-contents", "cnt_9ZzQ1w8EkR5tYu2IoP6aSd", "--baseline-markdown", "@old.md").fields["baseline_markdown"]).toBe("# Old\n");
  });
  it("ends the flags at two hyphens, so that a query can start with one", () => {
    expect(call("search", "--max-candidates", "3", "--", "-car jaguar").fields).toEqual({ max_candidates: 3, query: "-car jaguar" });
  });
  it("sends the last value of a flag that is given twice, and each value of a list", () => {
    const { fields } = call("fetch-contents", "https://example.com/q3", "--max-characters", "1000", "--formats", "markdown", "--max-characters", "8000", "--formats", "links");
    expect(fields).toEqual({ url: "https://example.com/q3", max_characters: 8000, formats: ["markdown", "links"] });
  });
  it("knows the command line's own flags, and a key only on a charged command", () => {
    const { request } = call("fetch-contents", "https://example.com/q3", "--json", "--idempotency-key", "order-7:fetch-q3", "--traceparent", "00-4bf9-00f0-01");
    expect(request.own).toEqual({ json: true, wait: false, yes: false, idempotencyKey: "order-7:fetch-q3", traceparent: "00-4bf9-00f0-01" });
    expect(wrong("get-contents", "cnt_3Fk9abaUhNX7t2eKkgfd3e", "--idempotency-key", "k")).toContain("get-contents has no flag --idempotency-key.");
    expect(call("upload-contents", "minutes.pdf", "--wait").request.own.wait).toBe(true);
    expect(call("delete-contents", "cnt_3Fk9abaUhNX7t2eKkgfd3e", "--yes").request.own.yes).toBe(true);
  });
  it("gives help for nothing, for --help and -h anywhere before --, and for each topic", () => {
    expect(parse([], commands, map)).toEqual({ kind: "help", name: "top" });
    const words = ["fetch-contents", "https://example.com/q3", "--max-characters", "0"];
    for (const flag of ["--help", "-h"]) {
      for (let place = 1; place <= words.length; place++) {
        expect(parse([...words.slice(0, place), flag, ...words.slice(place)], commands, map), `${flag} at ${place}`).toEqual({ kind: "help", name: "fetch-contents" });
      }
      expect(parse([flag], commands, map)).toEqual({ kind: "help", name: "top" });
    }
    // After --, a word is a value: here the query of a search.
    expect(call("search", "--", "--help").fields).toEqual({ query: "--help" });
    expect(call("search", "--", "-h").fields).toEqual({ query: "-h" });
    for (const topic of Object.keys(map.topics)) expect(parse(["help", topic], commands, map)).toEqual({ kind: "help", name: `help_${topic}` });
    expect(Object.keys(map.topics).sort()).toEqual(["environment", "exit-codes", "flags"]);
    expect(parse(["help", "search"], commands, map)).toEqual({ kind: "help", name: "search" });
    expect(parse(["login", "--device-code"], commands, map)).toEqual({ kind: "login", deviceCode: true });
    expect(parse(["logout"], commands, map)).toEqual({ kind: "logout" });
  });
});

describe("a wrong command line gets the design's sentence and exit code 2", () => {
  it("names the nearest command and the nearest flag", () => {
    expect(wrong("fetch")).toBe("getclean has no command fetch. The nearest is fetch-contents. getclean --help lists the commands.");
    expect(wrong("zzzzzzzz")).toBe("getclean has no command zzzzzzzz. getclean --help lists the commands.");
    expect(wrong("fetch-contents", "https://example.com/q3", "--max-chars", "0")).toBe("fetch-contents has no flag --max-chars. The nearest is --max-characters. getclean fetch-contents --help lists its flags.");
    expect(nearest("--formts", ["--formats", "--scope"])).toBe("--formats");
  });
  it("says what is missing and what is too much", () => {
    expect(wrong("fetch-contents", "https://example.com/q3", "--max-characters")).toBe("--max-characters needs a value.");
    expect(wrong("fetch-contents", "https://example.com/q3", "--max-characters", "--json")).toBe("--max-characters needs a value.");
    expect(wrong("fetch-contents")).toBe("fetch-contents needs <url>: getclean fetch-contents <url> [flags]");
    expect(wrong("fetch-contents", "https://example.com/q3", "extra")).toBe("fetch-contents takes one argument, and 2 were given. A value with spaces needs quotes.");
    expect(wrong("list-jobs", "extra")).toBe("list-jobs takes no argument, and one was given. A value with spaces needs quotes.");
  });
  it("says how a value is written", () => {
    expect(wrong("search", "q", "--contents", "{top: 2}")).toMatch(/^--contents is not valid JSON: .+\. Write the JSON as text, or @FILE to read it from a file\.$/);
    expect(wrong("fetch-contents", "https://example.com/q3", "--max-cost", "0.5")).toBe('--max-cost is an amount and a currency, such as "0.50 USD". It was "0.5".');
    expect(wrong("fetch-contents", "https://example.com/q3", "--metadata", "alpha")).toBe('--metadata is written as key=value. It was "alpha".');
    expect(wrong("upload-contents", "nothing.pdf")).toBe("The file nothing.pdf cannot be read: no such file.");
    expect(wrong("upload-contents", "-", "--json-schema", "@-")).toBe("Standard input can be read once, and 2 values ask for it: the document and --json-schema.");
  });
});

describe("a value is sent as it was typed, also where a machine would change it", () => {
  it("sends a whole number that cannot be held exactly, and a number of more digits than can be read, as the text that was typed", () => {
    const long = `1${"0".repeat(400)}`;
    const { fields } = call("fetch-contents", "https://example.com/q3", "--max-characters", long, "--wait-seconds", "9007199254740993");
    expect(fields).toMatchObject({ max_characters: long, wait_seconds: "9007199254740993" });
    expect(JSON.stringify(fields)).not.toContain("null");
    expect(call("fetch-contents", "https://example.com/q3", "--max-characters", "9007199254740991", "--wait-seconds", "12.5").fields).toMatchObject({ max_characters: 9007199254740991, wait_seconds: 12.5 });
  });
  it("keeps a label whatever its name is, also a name that every object has", () => {
    const { fields } = call("fetch-contents", "https://example.com/q3", "--metadata", "__proto__=alpha", "--metadata", "team=risk");
    expect(JSON.stringify(fields["metadata"])).toBe('{"__proto__":"alpha","team":"risk"}');
    expect(JSON.stringify(call("fetch-contents", "https://example.com/q3", "--metadata", "constructor=x").fields["metadata"])).toBe('{"constructor":"x"}');
  });
});

describe("what a wrong command line is told, case by case", () => {
  const names = [...commands.map(command => command.name), "login", "logout", "help"];
  it("says that standard input is asked for twice before any of it is read", () => {
    const request = parse(["upload-contents", "-", "--json-schema", "@-"], commands, map) as Extract<Request, { kind: "call" }>;
    expect(() => readsStdin(request.command, request.values, map)).toThrow(say(map, "stdin_twice", { first: say(map, "the_argument", { name: "document" }), second: "--json-schema" }));
    const once = parse(["upload-contents", "-"], commands, map) as Extract<Request, { kind: "call" }>;
    expect(readsStdin(once.command, once.values, map)).toBe(true);
  });
  it("names an argument whose JSON is wrong as the help writes it", () => {
    expect(wrong("search-batch", "{bad")).toMatch(/^<items> is not valid JSON: /);
    expect(wrong("fetch-contents", "https://example.com/q3", "--json-schema", "{bad")).toMatch(/^--json-schema is not valid JSON: /);
  });
  it("says that a switch takes no value", () => {
    expect(wrong("fetch-contents", "https://example.com/q3", "--json=true")).toBe(say(map, "switch_value", { flag: "--json" }));
    expect(wrong("delete-contents", "cnt_3Fk9abaUhNX7t2eKkgfd3e", "--yes=true")).toBe(say(map, "switch_value", { flag: "--yes" }));
    expect(wrong("upload-contents", "minutes.pdf", "--wait=true")).toBe(say(map, "switch_value", { flag: "--wait" }));
  });
  it("gives the first screen for the word help after help", () => {
    expect(parse(["help", "help"], commands, map)).toEqual({ kind: "help", name: "top" });
  });
  it("says that a path is missing where none was typed, and that a folder is a folder", () => {
    expect(wrong("fetch-contents", "https://example.com/q3", "--json-schema", "@")).toBe(say(map, "no_path", { flag: "--json-schema" }));
    expect(wrong("upload-contents", "")).toBe(say(map, "missing_argument", { command: "upload-contents", argument: "<document>", usage: "getclean upload-contents [<document>] [flags]" }));
    const folder: Reader = { file: () => { throw Object.assign(new Error("EISDIR: illegal operation on a directory, read"), { code: "EISDIR" }); }, stdin: () => Buffer.from("") };
    const request = parse(["upload-contents", "/tmp"], commands, map) as Extract<Request, { kind: "call" }>;
    expect(() => resolve(request.command, request.values, map, folder)).toThrow(say(map, "bad_file", { path: "/tmp", reason: say(map, "reason_is_folder") }));
  });
  it("counts a word after login or logout as an argument, which neither takes", () => {
    expect(wrong("login", "extra")).toBe(say(map, "too_many_arguments", { command: "login", takes: say(map, "takes_none"), given: say(map, "given_one") }));
    expect(wrong("logout", "now", "please")).toBe(say(map, "too_many_arguments", { command: "logout", takes: say(map, "takes_none"), given: say(map, "given_many", { count: "2" }) }));
    expect(wrong("logout", "--device-code")).toBe(say(map, "unknown_flag", { command: "logout", given: "--device-code" }));
  });
  it("names as nearest the one command that begins with the word typed, and none where several do", () => {
    expect(nearest("fetch", names)).toBe("fetch-contents");
    expect(nearest("upload", names)).toBe("upload-contents");
    expect(nearest("get", names)).toBeUndefined();
    expect(nearest("list", names)).toBeUndefined();
    expect(wrong("get")).toBe(say(map, "unknown_command", { given: "get" }));
    expect(nearest("--max-chars", ["--max-characters", "--max-cost"])).toBe("--max-characters");
    expect(nearest("--max", ["--max-characters", "--max-cost"])).toBeUndefined();
  });
});
