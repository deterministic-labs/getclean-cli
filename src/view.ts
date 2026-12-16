// The text view: a response as a reader meets it on standard output. Each label is the response's own member name.
// It has 3 forms. A text is printed as it is. A list is rows under a row of its members' names, apart by a tab.
// One thing is its members, each on a line as `name: value`.
import { cleanMarked, showControls, type Marks } from "./clean.js";
import { say } from "./say.js";
import { entries, flat, members, type Members } from "./status.js";
import type { Command, CommandMap, Json } from "./types.js";

/** The members that each row of a list shows. Each name is the contract's, and a gate holds each to its schema. */
export const ROWS = {
  sections: ["id", "level", "characters", "title"],
  links: ["kind", "external", "url", "text", "section_id", "block_id"],
  highlights: ["id", "query_index", "basis", "section_id", "block_id", "page_number", "row", "column", "text"],
  schema_statuses: ["pointer", "status", "value", "section_id", "block_id", "page_number", "row", "column", "text"],
  contents: ["id", "outcome.kind", "outcome.reason", "fetched_at", "source.url", "source.title"],
  jobs: ["id", "state", "finished", "counts.parsed_count", "counts.failed_count", "counts.remaining_count", "contents_id", "outcome.kind", "outcome.reason"],
  datasources: ["id", "group", "access.kind", "countries", "languages", "identifier_schemes", "issuers", "history", "display_name"],
  results: ["id", "outcome.kind", "outcome.reason"],
  // The problem that skipped an item of a batch: why, who has to act, and whether the same item can work again.
  skipped: ["problem.type", "problem.title", "problem.detail", "problem.who_must_act", "problem.retryable"],
} as const;

/** The members that one thing shows, each on a line. */
export const LINES = {
  // A table's header rows and header columns are numbers from 0, as the contract counts them.
  block: ["id", "kind", "section_id", "page_number", "table.header_rows", "table.header_columns"],
  candidate: ["url", "published_date", "source_profile", "access.kind", "relevance_score", "dropped_reason"],
  job: ["id", "state", "finished", "counts", "contents_id", "outcome"],
  limits: ["balance", "usage", "prices", "caps", "rates", "policy", "current_version"],
  picture: ["url", "digest"],
  change: ["kind", "block_kind"],
  place: ["section_id", "block_id", "page_number"],
  cell: ["row", "column"],
} as const;

/** The forms of text that a response can have. */
export const TEXTS = ["markdown", "html", "doclang"] as const;

const at = (object: Members | undefined, path: string): unknown => path.split(".").reduce<unknown>((value, name) => members(value)?.[name], object);

/** A value in a row or after a name: on one line, and with no tab in it. */
const cell = (value: unknown) => (value === undefined || value === null ? "" : flat(value)).replaceAll("\t", "\\t").replaceAll(/\r?\n/g, "\\n");

/**
 * A list as rows under a row of its members' names. A member that no row has is left out, so that no column stands empty.
 * An empty list is no text.
 */
function rows(list: Members[], paths: readonly string[]): string {
  if (list.length === 0) return "";
  const had = paths.filter(path => list.some(entry => { const value = at(entry, path); return value !== undefined && value !== null; }));
  return [had.join("\t"), ...list.map(entry => had.map(path => cell(at(entry, path))).join("\t"))].join("\n");
}

/** One thing's members, each on a line, the ones it has. `under` is the member that the thing itself stands under. */
function lines(thing: Members, paths: readonly string[], under = ""): string[] {
  return paths.flatMap(path => {
    const value = at(thing, path);
    return value === undefined || value === null ? [] : [`${under}${path}: ${cell(value)}`];
  });
}

/** Each block: a line of its facts, then its text. A table: which of its rows and columns are headers, its caption, then its rows, the cells apart by a tab. */
function blocks(list: Members[]): string {
  return list
    .map(block => {
      const out = [lines(block, LINES.block).join("\t")];
      const table = members(block["table"]);
      if (table) {
        if (typeof table["caption"] === "string") out.push(table["caption"]);
        for (const cells of Array.isArray(table["rows"]) ? table["rows"] : []) out.push((Array.isArray(cells) ? cells : [cells]).map(cell).join("\t"));
      } else if (typeof block["text"] === "string") out.push(block["text"]);
      return out.join("\n");
    })
    .join("\n\n");
}

/** A text with a mark before each of its lines, as a comparison shows the 2 sides. */
const marked = (mark: string, text: unknown) => (typeof text === "string" ? text.split("\n").map(each => `${mark} ${each}`) : []);

interface Part { name: string; text: string }

/** The filled fields: one row for each property, with its value and the words it came from. */
function filled(values: unknown, statuses: Members): string {
  const pointed = (pointer: string) => pointer.split("/").slice(1).reduce<unknown>((value, name) => (Array.isArray(value) ? value[Number(name)] : members(value)?.[name.replaceAll("~1", "/").replaceAll("~0", "~")]), values);
  // Each property's status stands under its pointer, and its value in the values at that pointer.
  const list = Object.entries(statuses).map(([pointer, status]) => ({ ...(members(status) ?? {}), pointer, value: pointed(pointer) }));
  return rows(list, ROWS.schema_statuses);
}

/** The parts of contents, of a section, or of the highlights of contents: each form of text, then each list that came. */
function contentsParts(contents: Members): Part[] {
  const parts: Part[] = [];
  const add = (name: string, text: string) => { if (text !== "") parts.push({ name, text }); };
  for (const form of TEXTS) if (typeof contents[form] === "string") add(form, contents[form] as string);
  add("sections", rows(entries(contents["sections"]), ROWS.sections));
  add("blocks", blocks(entries(contents["blocks"])));
  add("links", rows(entries(contents["links"]), ROWS.links));
  for (const picture of ["screenshot", "raw_html"]) add(picture, lines(members(contents[picture]) ?? {}, LINES.picture).join("\n"));
  add("highlights", rows(entries(contents["highlights"]), ROWS.highlights));
  if (typeof contents["summary"] === "string") add("summary", contents["summary"]);
  const statuses = members(contents["schema_statuses"]);
  if (statuses) add("schema_values", filled(contents["schema_values"], statuses));
  return parts;
}

/** One result of a search: its title, its facts, its first excerpt, and what was fetched of it. */
function candidate(result: Members): string {
  const out = [cell(result["title"] ?? result["url"]), ...lines(result, LINES.candidate)];
  const excerpt = entries(result["excerpts"])[0]?.["text"];
  if (typeof excerpt === "string") out.push(excerpt);
  const contents = members(result["contents"]);
  if (contents) {
    out.push(...lines(contents, ROWS.results, "contents."));
    const highlights = rows(entries(contents["highlights"]), ROWS.highlights);
    if (highlights !== "") out.push(highlights);
  }
  return out.join("\n");
}

function parts(command: Command, response: Members): Part[] {
  const one = (name: string, text: string): Part[] => (text === "" ? [] : [{ name, text }]);
  switch (command.operation) {
    case "search":
    case "get_search":
      return one("candidates", entries(response["candidates"]).map(candidate).join("\n\n"));
    case "search_batch":
    case "fetch_contents_batch": {
      const member = command.operation === "search_batch" ? "search" : "contents";
      const list = entries(response["results"]);
      // Each item's place and label, then what it stored, or the problem that skipped it.
      const table = rows(list, ["index", "label", ...ROWS.results.map(path => `${member}.${path}`), ...ROWS.skipped]);
      return [...one("counts", cell(response["counts"])), ...one("results", table)];
    }
    case "upload_contents": {
      const contents = members(response["contents"]);
      return contents ? contentsParts(contents) : one("job", lines(members(response["job"]) ?? {}, LINES.job).join("\n"));
    }
    case "get_job":
    case "cancel_job":
      return one("job", lines(response, LINES.job).join("\n"));
    case "list_jobs":
      return one("jobs", rows(entries(response["jobs"]), ROWS.jobs));
    case "list_blocks":
      return one("blocks", blocks(entries(response["blocks"])));
    case "list_links":
      return one("links", rows(entries(response["links"]), ROWS.links));
    case "list_contents":
      return one("contents", rows(entries(response["contents"]), ROWS.contents));
    case "list_datasources":
      return one("datasources", rows(entries(response["datasources"]), ROWS.datasources));
    case "get_datasource":
      return one("datasource", lines(response, Object.keys(response).filter(name => name !== "request_id")).join("\n"));
    case "get_limits":
      return one("limits", lines(response, LINES.limits).join("\n"));
    case "compare_contents": {
      const changes = entries(response["changes"]).map(change => {
        const side = members(change["after"]) ?? members(change["before"]) ?? {};
        const out = [[...lines(change, LINES.change), ...lines(side, LINES.place)].join("\t")];
        out.push(...marked("-", members(change["before"])?.["text"]), ...marked("+", members(change["after"])?.["text"]));
        for (const changed of entries(change["cells"])) out.push([...lines(changed, LINES.cell), ...marked("-", changed["before_text"]), ...marked("+", changed["after_text"])].join("\t"));
        return out.join("\n");
      });
      return [...one("changed", cell(response["changed"])), ...one("counts", cell(response["counts"])), ...one("changes", changes.join("\n\n"))];
    }
    default:
      // Contents, a section of them, their highlights, their filled fields or their summary.
      return contentsParts(response);
  }
}

export interface TextView {
  /** What goes to standard output. */
  text: string;
  /** Sentences of the command line about this view, for standard error. */
  notes: string[];
}

/**
 * A response as text. One part is printed alone, so that a page's markdown can be written to a file as it is.
 * More than one part: each begins with its member's name in square brackets on a line of its own.
 *
 * A source's own text is cleaned first, in a copy of the response, at the members that the contract marks as such text:
 * invisible characters and comments in markup are taken out, and the words of a hidden passage are never printed.
 * Then each control character of what is printed is written as its escape.
 */
export function textView(built: { map: CommandMap; marks: Record<string, Marks> }, command: Command, given: Members): TextView {
  const response = structuredClone(given);
  const removed = cleanMarked(response as Json, built.marks[command.operation]);
  const found = parts(command, response);
  const text = found.length === 1 ? found[0]!.text : found.map(part => `[${part.name}]\n${part.text}`).join("\n\n");
  const notes: string[] = [];
  const contents = command.ends === "upload" ? members(response["contents"]) : response;
  if (contents?.["truncated"] === true && typeof contents["id"] === "string") {
    const first = entries(contents["sections"])[0]?.["id"];
    if (typeof first === "string") notes.push(say(built.map, "outline", { contents_id: contents["id"], section_id: first }));
  }
  if (removed > 0) notes.push(say(built.map, "characters_removed"));
  return { text: showControls(text).text, notes };
}
