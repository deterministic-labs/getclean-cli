// The gates. They hold the commands to the API's contract, and the help texts to their expected words and to their sizes.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseDocument } from "yaml";
import { deref, deriveAll } from "../scripts/derive.js";
import type { Json, Schema } from "../src/types.js";
import { allHelp } from "../src/help.js";
import { NOTICE_ABOUT } from "../src/status.js";
import { LINES, ROWS, TEXTS } from "../src/view.js";

const { contract, map, ops, commands } = deriveAll();
const help = allHelp(map, commands);
const expected = new URL("./fixtures/help/", import.meta.url);

/** Every schema below a node, with each reference followed once. */
function subtree(node: Json, seen = new Set<Json>()): Schema[] {
  if (!node || typeof node !== "object" || seen.has(node)) return [];
  seen.add(node);
  if (Array.isArray(node)) return node.flatMap(entry => subtree(entry, seen));
  const schema = deref(contract, node);
  return [schema, ...Object.values(schema).flatMap(value => subtree(value, seen))];
}
const NUMBER = /\d[\d,]*(?:\.\d+)?/g;
function numbersOf(schemas: Schema[]): Set<string> {
  const found = new Set<string>();
  for (const schema of schemas) {
    for (const key of ["minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems", "default"]) if (typeof schema[key] === "number") found.add(String(schema[key]));
    for (const text of [schema["description"], schema["pattern"]]) if (typeof text === "string") for (const match of text.matchAll(NUMBER)) found.add(match[0].replaceAll(",", ""));
  }
  return found;
}

describe("the commands are the contract's", () => {
  it("are derived fresh", () => {
    expect(JSON.parse(readFileSync(new URL("../src/generated/commands.json", import.meta.url), "utf8"))).toEqual(commands);
  });
  it("are made for this version of the contract", () => {
    expect((contract["info"] as Schema)["version"]).toBe(map.contract_version);
  });
  it("has one command for each operation, named as the operation", () => {
    expect(commands.map(command => command.operation).sort()).toEqual([...ops.keys()].sort());
    for (const command of commands) expect(command.name).toBe(command.operation.replaceAll("_", "-"));
  });
  for (const command of commands) {
    it(`${command.name}: each field of ${command.operation} is one argument or one flag, under its own name, and has a text`, () => {
      const operation = ops.get(command.operation)!;
      const taken = [...command.args, ...command.flags].map(field => field.name);
      expect(taken.slice().sort()).toEqual(operation.fields.map(field => field.name).sort());
      expect(new Set(taken).size).toBe(taken.length);
      for (const field of [...command.args, ...command.flags]) {
        expect(field.flag).toBe(`--${field.name.replaceAll("_", "-")}`);
        expect(map.commands[command.operation]!.texts[field.name], field.name).toBeTruthy();
      }
    });
    it(`${command.name}: its flags stand in the contract's order, and it is keyed as the contract says`, () => {
      const operation = ops.get(command.operation)!;
      expect(command.flags.map(field => field.name)).toEqual(operation.fields.map(field => field.name).filter(name => !command.args.some(arg => arg.name === name)));
      expect(command.keyed).toBe(operation.keyed);
    });
    it(`${command.name}: each number in a field's text is the contract's, for that field or that operation`, () => {
      const operation = ops.get(command.operation)!;
      const ofOperation = new Set([...operation.description.replaceAll(",", "").matchAll(NUMBER)].map(match => match[0]));
      for (const field of operation.fields) {
        const text = map.commands[command.operation]!.texts[field.name]!;
        const allowed = numbersOf(subtree(field.schema));
        // A number that an example in the same text shows is the example's, not a limit.
        const shown = new Set([...text.matchAll(/`[^`]*`/g)].flatMap(example => [...example[0].matchAll(NUMBER)].map(found => found[0])));
        for (const match of text.replaceAll(/`[^`]*`/g, " ").matchAll(NUMBER)) {
          const number = match[0].replace(/,$/, "").replaceAll(",", "");
          expect(allowed.has(number) || ofOperation.has(number) || shown.has(number), `${field.name}: ${match[0]} in "${text}"`).toBe(true);
        }
      }
    });
  }
});

describe("each number and each name in a help text is the contract's or the command line's", () => {
  const everyFlag = new Set([...commands.flatMap(command => [...command.args, ...command.flags].map(field => field.flag)), "--json", "--idempotency-key", "--traceparent", "--wait", "--yes", "--help", "--version", "--device-code"]);
  const everyCommand = new Set([...commands.map(command => command.name), "login", "logout"]);
  for (const command of commands) {
    const words = map.commands[command.operation]!;
    const sentences = [words.line, words.first, ...words.more];
    it(`${command.name}: each number in its sentences is the contract's, for the operation or one of its fields`, () => {
      const operation = ops.get(command.operation)!;
      const allowed = new Set([...operation.description.replaceAll(",", "").matchAll(NUMBER)].map(match => match[0]));
      for (const field of operation.fields) for (const number of numbersOf(subtree(field.schema))) allowed.add(number);
      for (const number of numbersOf(subtree(operation.answer ?? {}))) allowed.add(number);
      // A command that takes a stored thing by its id can say a fact of that thing: the numbers of the thing's own description.
      const things: Record<string, string> = { contents_id: "Contents", search_id: "Search", job_id: "Job" };
      const schemas = (contract["components"] as Schema)["schemas"] as Schema;
      for (const arg of command.args) if (things[arg.name] !== undefined) for (const number of numbersOf([schemas[things[arg.name]!] as Schema])) allowed.add(number);
      for (const text of sentences) {
        for (const match of text.replaceAll(/`[^`]*`/g, " ").matchAll(NUMBER)) {
          const number = match[0].replace(/,$/, "").replaceAll(",", "");
          expect(allowed.has(number), `${match[0]} in "${text}"`).toBe(true);
        }
      }
    });
    it(`${command.name}: each flag and each command that its help names is one that the command line has`, () => {
      const texts = [...sentences, ...Object.values(words.texts), words.exits];
      for (const text of texts) {
        for (const quoted of text.matchAll(/`([^`]*)`/g)) {
          const tokens = quoted[1]!.split(/\s+/);
          for (const token of tokens) {
            if (/^--[a-z][a-z-]*$/.test(token)) expect(everyFlag.has(token), `${token} in "${text}"`).toBe(true);
          }
          // A word of small letters and hyphens that stands alone, or before a flag, is a command.
          if (/^[a-z]+(-[a-z]+)+$/.test(tokens[0]!) && (tokens.length === 1 || tokens[1]!.startsWith("--"))) expect(everyCommand.has(tokens[0]!), `${tokens[0]!} in "${text}"`).toBe(true);
        }
      }
    });
  }
});

describe("the exit code is read from what the contract returns", () => {
  for (const command of commands) {
    it(`${command.name}: ends by ${command.ends}, as its help says`, () => {
      // A command whose response has no outcome, no tally and no job ends with 0, and its help says 0 and no other code:
      // "0", or "0, whatever ..." where a reader could expect another.
      const says = map.commands[command.operation]!.exits;
      expect(/^0(, whatever [a-z` ]+)?$/.test(says), says).toBe(command.ends === "plain");
      const members = Object.keys((ops.get(command.operation)!.answer?.["properties"] as Schema | undefined) ?? {});
      if (command.ends === "outcome") expect(members).toContain("outcome");
      if (command.ends === "batch") expect(members).toEqual(expect.arrayContaining(["counts", "results"]));
      if (command.ends === "job") expect(members).toEqual(expect.arrayContaining(["state", "finished"]));
      if (command.ends === "upload") expect(members).toEqual(expect.arrayContaining(["contents", "job"]));
    });
  }
});

describe("each label of the text view is a member of the contract", () => {
  const schemas = (contract["components"] as Schema)["schemas"] as Schema;
  /** Whether a path of members, such as `outcome.kind`, stands in a schema. A list is entered at its items. */
  const stands = (schema: string, path: string): boolean => {
    let node = deref(contract, schemas[schema] as Json);
    for (const name of path.split(".")) {
      if (node["type"] === "array" || node["items"]) node = deref(contract, node["items"] as Json);
      const member = (node["properties"] as Schema | undefined)?.[name];
      if (member === undefined) return false;
      node = deref(contract, member);
    }
    return true;
  };
  // The 2 names that are no member: a field's place among the filled fields is the key it stands under, and its value stands in schema_values.
  const filled = ROWS.schema_statuses.filter(name => name !== "pointer" && name !== "value");
  const places: [string, readonly string[], string[]][] = [
    ["the rows of an outline", ROWS.sections, ["Section"]],
    ["the rows of links", ROWS.links, ["Link"]],
    ["the rows of highlights", ROWS.highlights, ["Highlight"]],
    ["the rows of filled fields", filled, ["SchemaStatus"]],
    ["the rows of stored contents", ROWS.contents.map(path => `contents.${path}`), ["ContentsPage"]],
    ["the rows of jobs", ROWS.jobs.map(path => `jobs.${path}`), ["JobPage"]],
    ["the rows of datasources", ROWS.datasources.map(path => `datasources.${path}`), ["DatasourcePage"]],
    ["the rows of a batch of fetches", ["index", "label", ...ROWS.skipped, ...ROWS.results.map(path => `contents.${path}`)].map(path => `results.${path}`), ["ContentsBatch"]],
    ["the rows of a batch of searches", ["index", "label", ...ROWS.skipped, ...ROWS.results.map(path => `search.${path}`)].map(path => `results.${path}`), ["SearchBatch"]],
    ["the lines of a block", [...LINES.block, "text", "table.caption", "table.rows"], ["Block"]],
    ["the lines of a result", [...LINES.candidate, "title", "excerpts.text", ...ROWS.results.map(path => `contents.${path}`), ...ROWS.highlights.map(path => `contents.highlights.${path}`)].map(path => `candidates.${path}`), ["Search"]],
    ["the lines of a job", [...LINES.job, "problem"], ["Job"]],
    ["what a notice is about", ["code", "message", ...NOTICE_ABOUT], ["Notice"]],
    ["the lines of the limits", LINES.limits, ["Limits"]],
    ["the lines of a screenshot and of the served HTML", LINES.picture, ["Screenshot", "RawHtml"]],
    ["the lines of a change", [...LINES.change, ...LINES.place.flatMap(path => [`before.${path}`, `after.${path}`]), "before.text", "after.text", ...LINES.cell.map(path => `cells.${path}`), "cells.before_text", "cells.after_text"].map(path => `changes.${path}`), ["Comparison"]],
    ["the parts of a comparison", ["changed", "counts", "changes"], ["Comparison"]],
    ["the parts of a batch", ["counts", "results"], ["ContentsBatch", "SearchBatch"]],
    ["the parts of contents", [...TEXTS, "sections", "blocks", "links", "screenshot", "raw_html", "highlights", "summary", "schema_values", "schema_statuses", "truncated"], ["Contents"]],
    ["the parts of a section", ["markdown", "html", "doclang", "sections", "blocks", "links"], ["SectionContents"]],
    ["the parts of highlights", ["highlights", "markdown", "html", "blocks"], ["ContentsHighlights"]],
    ["the parts of filled fields", ["schema_values", "schema_statuses"], ["SchemaFill"]],
    ["the part of a summary", ["summary"], ["ContentsSummary"]],
  ];
  for (const [what, paths, among] of places) {
    it(`${what}: each name stands in ${among.join(" and ")}`, () => {
      for (const schema of among) for (const path of paths) expect(stands(schema, path), `${schema}.${path}`).toBe(true);
    });
  }
});

describe("the README says of each command what the first screen of help says", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const rows = new Map([...readme.matchAll(/^\| `([a-z-]+)` \| (.+) \|$/gm)].map(found => [found[1]!, found[2]!]));
  it("has one row for each command, with the command's own line, and no other", () => {
    const expected = new Map<string, string>([...commands.map(command => [command.name, map.commands[command.operation]!.line] as [string, string]), ["login", map.sign_in.login_line], ["logout", map.sign_in.logout_line]]);
    expect([...rows.keys()].sort()).toEqual([...expected.keys()].sort());
    for (const [name, line] of expected) expect(rows.get(name), name).toBe(line);
  });
  it("names no command and no flag that the command line does not have", () => {
    const flags = new Set(commands.flatMap(command => [...command.args, ...command.flags].map(field => field.flag)).concat(["--json", "--help", "--device-code"]));
    for (const found of readme.matchAll(/^getclean ([a-z-]+)(.*)$/gm)) {
      expect([...rows.keys(), "help"], found[0]).toContain(found[1]);
      for (const flag of found[2]!.matchAll(/--[a-z-]+/g)) expect(flags.has(flag[0]), `${flag[0]} in: ${found[0]}`).toBe(true);
    }
  });
});

describe("the workflows", () => {
  const folder = new URL("../.github/workflows/", import.meta.url);
  for (const name of readdirSync(folder)) {
    it(`${name}: is a YAML file that parses, and each of its jobs names a runner and has steps`, () => {
      const document = parseDocument(readFileSync(new URL(name, folder), "utf8"));
      expect(document.errors.map(error => error.message)).toEqual([]);
      const jobs = (document.toJS() as { jobs?: Record<string, { "runs-on"?: unknown; steps?: unknown[] }> }).jobs ?? {};
      expect(Object.keys(jobs).length).toBeGreaterThan(0);
      for (const [id, job] of Object.entries(jobs)) {
        expect(job["runs-on"], `${id}: runs-on`).toBeTruthy();
        expect(Array.isArray(job.steps) && job.steps.length > 0, `${id}: steps`).toBe(true);
      }
    });
  }
});

describe("the help texts are their expected words", () => {
  it("has one help text for each expected one, and no other", () => {
    expect([...help.keys()].sort()).toEqual(readdirSync(expected).map(name => name.replace(/\.txt$/, "")).sort());
  });
  for (const [name, text] of help) {
    it(`${name}: equals its expected text, letter for letter`, () => {
      expect(`${text}\n`).toBe(readFileSync(new URL(`${name}.txt`, expected), "utf8"));
    });
  }
  it("keeps the first screen to 4,000 characters and each help text to 10,000", () => {
    expect(help.get("top")!.length).toBeLessThanOrEqual(4000);
    for (const [name, text] of help) expect(text.length, name).toBeLessThanOrEqual(10000);
  });
});
