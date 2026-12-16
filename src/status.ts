// What happened, as lines for standard error. Each line is a member of the response under its own name,
// or one of the command line's own sentences from the command map. Cost never comes first.
import { line } from "./clean.js";
import { say } from "./say.js";
import type { Command, CommandMap } from "./types.js";

export type Members = Record<string, unknown>;

export const members = (value: unknown): Members | undefined => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Members) : undefined);
export const entries = (value: unknown): Members[] => (Array.isArray(value) ? value.flatMap(entry => { const object = members(entry); return object ? [object] : []; }) : []);

/** A value on a line of its own kind: a text as it is, money as an amount and a currency, a list with commas, each other value as JSON. */
export function written(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every(entry => typeof entry !== "object" || entry === null)) return value.map(written).join(", ");
  const object = members(value);
  if (object && typeof object["amount"] === "string" && typeof object["currency"] === "string" && Object.keys(object).length === 2) return `${object["amount"]} ${object["currency"]}`;
  return JSON.stringify(value) ?? "";
}

/** An object's members as `name value` pairs on one line, the members of an object inside it under `name.member`. */
export function flat(value: unknown, under = ""): string {
  const object = members(value);
  if (!object || (typeof object["amount"] === "string" && typeof object["currency"] === "string")) return written(value);
  return Object.entries(object)
    .filter(([, member]) => member !== null && member !== undefined)
    .map(([name, member]) => {
      const inner = members(member);
      const isMoney = inner && typeof inner["amount"] === "string" && typeof inner["currency"] === "string";
      // A list among pairs is written as JSON, so that its commas are not taken for the pairs' own.
      return inner && !isMoney ? flat(member, `${under}${name}.`) : `${under}${name} ${Array.isArray(member) ? JSON.stringify(member) : written(member)}`;
    })
    .filter(text => text !== "")
    .join(", ");
}

export { line };

/** The part of a response that names what was made or read: an upload's contents if it has them, else its job, else the response. */
export function subject(command: Command, response: Members): Members {
  if (command.ends !== "upload") return response;
  return members(response["contents"]) ?? members(response["job"]) ?? response;
}

/** Whether a part of a response is a job, by the members that only a job has. */
export const isJob = (part: Members) => typeof part["finished"] === "boolean" && typeof part["state"] === "string";

/** The job that a response still waits for, if it has one. */
export function openJob(command: Command, response: Members): Members | undefined {
  const job = command.ends === "job" ? response : command.ends === "upload" && !members(response["contents"]) ? members(response["job"]) : undefined;
  return job && job["finished"] === false ? job : undefined;
}

/** A job as one line: its id, its state and each of its counts. */
export function jobLine(job: Members): string {
  const counts = Object.entries(members(job["counts"]) ?? {}).map(([name, count]) => `${name} ${written(count)}`);
  return line([written(job["id"]), written(job["state"]), ...counts].join(" "));
}

/**
 * What a notice is about, before its message: the place in the request that it names, or else the field as its flag,
 * and the datasource of a search.
 */
export const NOTICE_ABOUT = ["pointer", "field", "datasource_id"] as const;

function about(notice: Members): string {
  const place = typeof notice["pointer"] === "string" ? notice["pointer"] : typeof notice["field"] === "string" ? `--${notice["field"].replaceAll("_", "-")}` : undefined;
  return [place, notice["datasource_id"]].flatMap(part => (typeof part === "string" && part !== "" ? [` ${part}`] : [])).join("");
}

export interface Status {
  /** The lines before the output: what was made or read, and what to know before reading it. */
  before: string[];
  /** The lines after the output: what remains, the next step, and last the cost. */
  after: string[];
}

export function status(map: CommandMap, command: Command, response: Members, earlier?: Date): Status {
  const before: string[] = [];
  const after: string[] = [];
  const part = subject(command, response);
  const outcome = members(part["outcome"]);
  const cost = members((command.ends === "upload" ? members(response["job"]) ?? part : response)["cost"]);

  if (isJob(part)) {
    before.push(line(`${written(part["id"])} ${written(part["state"])}`));
    // A job that failed before anything was read says why in its problem.
    const why = members(part["problem"]);
    if (why) before.push(...problemLines(why, command));
  }
  else if (typeof part["id"] === "string" && outcome) before.push(line(`${part["id"]} ${written(outcome["kind"])} ${written(outcome["reason"])}`));
  else if (typeof part["contents_id"] === "string") before.push(line(part["contents_id"]));

  if (earlier && cost?.["replayed"] === true) {
    before.push(say(map, "replayed", { time: `${earlier.toISOString().slice(11, 16)} UTC` }));
  }
  if (typeof outcome?.["message"] === "string") before.push(line(outcome["message"]));
  for (const notice of entries(part["notices"])) before.push(line(`notice ${written(notice["code"])}${about(notice)}: ${written(notice["message"])}`));
  for (const gap of entries(part["coverage_gaps"])) before.push(line(`coverage_gap ${written(gap["target_kind"])} ${written(gap["target"])}: ${written(gap["reason"])}`));
  const hidden = entries(part["hidden_text"]).length;
  if (hidden > 0) before.push(`hidden_text: ${hidden}`);

  if (typeof part["next_page_token"] === "string") after.push(line(`next_page_token: ${part["next_page_token"]}`), say(map, "more_pages"));
  const job = openJob(command, response);
  if (job) after.push(say(map, "job_running", { job_id: written(job["id"]) }));
  if (command.keyed && cost) {
    if (cost["actual"] !== undefined) after.push(line(`cost.actual: ${written(cost["actual"])}`));
    if (cost["replayed"] === true) after.push("cost.replayed: true");
    if (typeof part["expires_at"] === "string") after.push(line(`expires_at: ${part["expires_at"]}`));
  }
  return { before, after };
}

/** The members of a problem that say only what the exit code and its other members already say. */
const NOT_A_LINE = new Set(["type", "title", "status", "detail", "instance", "retryable", "violations"]);

/** The headers that a flag of the command line sets. */
const HEADER_FLAGS = ["idempotency-key", "traceparent"];

/**
 * Where a violation is, in the words of the command line. A fault in the body is named by what was typed for it: the
 * flag or the argument of the body's member, then the place inside that value, as `--contents /top` or `<items> /0/url`.
 * A fault in a header is named by the flag that sets the header, or by the header's own name where no flag does.
 */
function whereOf(violation: Members, command?: Command): string {
  const typed = (name: string) => (command?.args.some(arg => arg.name === name) ? `<${name}>` : `--${name.replaceAll("_", "-")}`);
  const field = typeof violation["field"] === "string" ? violation["field"] : undefined;
  const pointer = typeof violation["pointer"] === "string" ? violation["pointer"] : undefined;
  if (violation["place"] === "header" && field !== undefined) return HEADER_FLAGS.includes(field.toLowerCase()) ? `--${field.toLowerCase()}` : field;
  if (violation["place"] === "body" && pointer?.startsWith("/")) {
    const [top = "", ...inside] = pointer.slice(1).split("/");
    const head = typed(top.replaceAll("~1", "/").replaceAll("~0", "~"));
    return inside.length > 0 ? `${head} /${inside.join("/")}` : head;
  }
  // In a form the pointer leads into the part that the field names, and a parameter has none.
  if (field !== undefined) return pointer !== undefined ? `${typed(field)} ${pointer}` : typed(field);
  return written(pointer ?? violation["place"] ?? "");
}

/**
 * A problem as lines: its title and its detail, then each violation with the flag or the argument that was typed for
 * it and the valid values, then each other member that the problem has, under its own name.
 */
export function problemLines(problem: Members, command?: Command): string[] {
  const lines = [line([problem["title"], problem["detail"]].filter(text => typeof text === "string" && text !== "").join(": "))];
  for (const violation of entries(problem["violations"])) {
    const where = whereOf(violation, command);
    const rest = Object.entries(violation).filter(([name]) => !["field", "pointer", "place", "kind", "message"].includes(name)).map(([name, value]) => `${name}: ${flat(value)}`);
    lines.push(line([`${where}: ${written(violation["message"] ?? violation["kind"] ?? "")}`, ...rest].join(" ")));
  }
  for (const [name, value] of Object.entries(problem)) {
    if (!NOT_A_LINE.has(name) && value !== undefined && value !== null) lines.push(line(`${name}: ${flat(value)}`));
  }
  return lines.filter(text => text !== "");
}
