// A source's own text is cleaned before it is printed as text, where a human or a model reads it.
// Taken out is what changes nothing that a reader of the page sees: invisible characters, and comments in markup.
// What a reader does see is kept, letter for letter.
// Before a terminal prints such a text, each control character in it is written as its escape.
import type { Json } from "./types.js";

export type JsonObject = { [key: string]: Json };

/**
 * Where a response holds a source's own text, as the contract marks it.
 * `true` is a member whose every string is such text. `"empty"` is the text of a hidden passage, which is never passed on.
 * `"[]"` stands for each item of a list and `"*"` for each member of a map.
 */
export type Marks = true | "empty" | { [member: string]: Marks };

/**
 * A member of an object by a name that comes from outside: an argument, a member of a response, a word of a text.
 * Only a member of the object's own counts. A name that every object inherits, such as `constructor`, is no member.
 */
export function own<T>(object: { [name: string]: T } | undefined, name: string): T | undefined {
  return object !== undefined && Object.hasOwn(object, name) ? object[name] : undefined;
}

const IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;

/** Joiners shape letters in several scripts and build emoji. A reader sees their effect. */
const isJoiner = (point: number) => point === 0x200c || point === 0x200d;
/** Controls of direction order what a reader sees. */
const isDirection = (point: number) =>
  point === 0x061c || point === 0x200e || point === 0x200f || (point >= 0x202a && point <= 0x202e) || (point >= 0x2066 && point <= 0x2069);
/** A variation selector picks the form of the letter before it. */
const isVariation = (point: number) => (point >= 0xfe00 && point <= 0xfe0f) || (point >= 0xe0100 && point <= 0xe01ef);
const isTag = (point: number) => point >= 0xe0020 && point <= 0xe007e;
const BLACK_FLAG = 0x1f3f4;
const CANCEL_TAG = 0xe007f;
/** The flags of regions that Unicode lists. Only in them do tags make something that a reader sees. */
const LISTED_FLAG = /^\p{RGI_Emoji_Tag_Sequence}$/v;

export interface Cleaned { text: string; removed: number }

/**
 * Takes out each character that a reader cannot see and that changes nothing a reader sees.
 * What is kept of the invisible ones is kept only where it has its effect: a joiner or a variation selector right after
 * a letter that a reader sees, so that none can follow another without end and carry a hidden text.
 * Controls of direction are kept wherever they stand.
 */
export function removeInvisible(text: string): Cleaned {
  const points = Array.from(text);
  let out = "";
  let removed = 0;
  let last: "none" | "visible" | "variation" | "invisible" = "none";
  for (let index = 0; index < points.length; index++) {
    const character = points[index]!;
    const point = character.codePointAt(0)!;
    if (point === BLACK_FLAG) {
      // A flag of a region is a black flag, then tags, then a tag that ends them.
      let end = index + 1;
      while (end < points.length && isTag(points[end]!.codePointAt(0)!)) end++;
      const whole = points.slice(index, end + 1).join("");
      if (end < points.length && points[end]!.codePointAt(0) === CANCEL_TAG && LISTED_FLAG.test(whole)) {
        out += whole;
        index = end;
        last = "visible";
        continue;
      }
    }
    if (!IGNORABLE.test(character)) {
      out += character;
      last = "visible";
    } else if (isDirection(point)) {
      out += character;
      last = "invisible";
    } else if (isJoiner(point) && (last === "visible" || last === "variation")) {
      out += character;
      last = "invisible";
    } else if (isVariation(point) && last === "visible") {
      out += character;
      last = "variation";
    } else {
      removed += 1;
    }
  }
  return { text: out, removed };
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const BLANK_LINE = /\n[ \t]*\n/g;

/**
 * Takes comments out of a text that has no block of code in it. A span of code is kept, since a reader sees it:
 * a run of backticks, and all up to the next run of the same length in the same paragraph.
 * A comment that has no end is left as it is: to cut from its start to the end of the text could take away words that a reader sees.
 * The text is read once from its start to its end, whatever it holds, so the time grows with its length and no faster.
 */
function stripComments(part: string, count: { removed: number }): string {
  // Each run of backticks, with the next run of its length.
  const runs: { start: number; length: number; closer: number }[] = [];
  for (let at = part.indexOf("`"); at !== -1; ) {
    let after = at + 1;
    while (part.charCodeAt(after) === 96) after++;
    runs.push({ start: at, length: after - at, closer: -1 });
    at = part.indexOf("`", after);
  }
  const lastOfLength = new Map<number, number>();
  for (let index = runs.length - 1; index >= 0; index--) {
    const run = runs[index]!;
    run.closer = lastOfLength.get(run.length) ?? -1;
    lastOfLength.set(run.length, index);
  }
  const paragraphEnds = [...part.matchAll(BLANK_LINE)].map(found => found.index);
  let paragraph = 0;
  let out = "";
  let index = 0;
  let run = 0;
  let comment = part.indexOf("<!--");
  while (index < part.length) {
    while (run < runs.length && runs[run]!.start < index) run++;
    if (comment !== -1 && comment < index) comment = part.indexOf("<!--", index);
    const code = runs[run];
    if (comment !== -1 && (!code || comment < code.start)) {
      const close = part.indexOf("-->", comment + 4);
      // No comment after this one has an end either.
      if (close === -1) comment = -1;
      else {
        out += part.slice(index, comment);
        count.removed += Array.from(part.slice(comment, close + 3)).length;
        index = close + 3;
      }
    } else if (code) {
      while (paragraph < paragraphEnds.length && paragraphEnds[paragraph]! < code.start) paragraph++;
      const closer = code.closer === -1 ? undefined : runs[code.closer];
      const within = closer !== undefined && (paragraph >= paragraphEnds.length || closer.start < paragraphEnds[paragraph]!);
      const until = within ? closer.start + closer.length : code.start + code.length;
      out += part.slice(index, until);
      index = until;
    } else break;
  }
  return out + part.slice(index);
}

/**
 * A line that is a link reference definition by itself: `[label]: destination`, with a title or without. No reader sees it.
 * The carriage return of a line that ends in a carriage return and a line feed belongs to the line's end.
 */
const DEFINITION = /^ {0,3}\[([^\[\]]{1,999})\]:[ \t]*(?:<[^<>]*>|[^\s<]\S*)(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^()]*\)))?[ \t]*\r?$/;
const label = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();

/** How often each label stands in square brackets in a text. Read once from the start to the end. */
function bracketed(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  let open = text.indexOf("[");
  let close = text.indexOf("]");
  while (open !== -1 && close !== -1) {
    if (close < open) {
      close = text.indexOf("]", open + 1);
      continue;
    }
    const next = text.indexOf("[", open + 1);
    if (next !== -1 && next < close) {
      open = next;
      continue;
    }
    if (close - open - 1 <= 999) {
      const name = label(text.slice(open + 1, close));
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    open = next;
    close = text.indexOf("]", close + 1);
  }
  return counts;
}

/**
 * Takes out comments in markup. A comment inside code is text that a reader sees, so it stays.
 * In markdown, a link reference definition that no link uses is a comment too, such as `[//]: # (words)`:
 * it is taken out where it stands after an empty line, which is where it is a definition and not a line of a paragraph.
 * @param markdown whether the text is markdown. In another text, a line of that form is text that a reader sees.
 */
export function removeComments(text: string, markdown = false): Cleaned {
  const hasDefinitions = markdown && text.includes("]:");
  if (!text.includes("<!--") && !hasDefinitions) return { text, removed: 0 };
  const count = { removed: 0 };
  const lines = text.split("\n");
  // A definition is unused if its label stands in brackets nowhere but in definitions of that label.
  const unused = new Set<string>();
  if (hasDefinitions) {
    const defined = new Map<string, number>();
    for (const line of lines) {
      const found = DEFINITION.exec(line);
      if (found) defined.set(label(found[1]!), (defined.get(label(found[1]!)) ?? 0) + 1);
    }
    const stands = defined.size > 0 ? bracketed(text) : new Map<string, number>();
    for (const [name, times] of defined) if ((stands.get(name) ?? 0) <= times) unused.add(name);
  }
  const out: string[] = [];
  let outside: string[] = [];
  let fence: string | undefined;
  /** Whether a definition can stand on the next line: at the start, after an empty line, or after a definition that was taken out. */
  let opens = true;
  const flush = () => {
    if (outside.length > 0) out.push(stripComments(outside.join("\n"), count));
    outside = [];
  };
  for (const line of lines) {
    const marker = FENCE.exec(line)?.[1];
    if (fence !== undefined) {
      out.push(line);
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = undefined;
      opens = false;
    } else if (marker) {
      flush();
      fence = marker;
      out.push(line);
      opens = false;
    } else {
      const found = opens && unused.size > 0 ? DEFINITION.exec(line) : null;
      if (found && unused.has(label(found[1]!))) {
        count.removed += Array.from(line).length;
        continue;
      }
      outside.push(line);
      opens = line.trim() === "";
    }
  }
  flush();
  return { text: out.join("\n"), removed: count.removed };
}

/**
 * Takes out comments, then invisible characters. An invisible character can hide a comment from the first step: it stands
 * inside the comment's opening, and the opening is whole only once the character is gone. And where a comment is taken out,
 * the invisible characters before it and after it come to stand side by side. So if the second step took something out,
 * both steps run once more.
 * @param markdown whether the text is markdown, as the member named `markdown` of a response is.
 */
export function cleanText(text: string, markdown = false): Cleaned {
  const comments = removeComments(text, markdown);
  const invisible = removeInvisible(comments.text);
  const removed = comments.removed + invisible.removed;
  if (invisible.removed === 0) return { text: invisible.text, removed };
  const uncovered = removeComments(invisible.text, markdown);
  if (uncovered.removed === 0) return { text: invisible.text, removed };
  const last = removeInvisible(uncovered.text);
  return { text: last.text, removed: removed + uncovered.removed + last.removed };
}

/** Sets a member of an object's own, whatever its name: also a name that every object inherits. */
function set(object: JsonObject, name: string, value: Json): void {
  Object.defineProperty(object, name, { value, writable: true, enumerable: true, configurable: true });
}

/** Bytes in base64 are never cleaned: their digest is of the bytes as served. */
const NEVER = "data_base64";

/** The API's own name for a member that holds markdown. */
const MARKDOWN = "markdown";

function cleanEvery(value: Json, count: { removed: number }, markdown: boolean): Json {
  if (typeof value === "string") {
    const cleaned = cleanText(value, markdown);
    count.removed += cleaned.removed;
    return cleaned.text;
  }
  if (Array.isArray(value)) return value.map(entry => cleanEvery(entry, count, markdown));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, key === NEVER ? member : cleanEvery(member, count, key === MARKDOWN)]));
  }
  return value;
}

/**
 * Cleans a response in place, at the members that the contract marks as a source's own text.
 * Returns how many characters were taken out. The words of a hidden passage are counted and never passed on.
 */
export function cleanMarked(value: Json, marks: Marks | undefined): number {
  const count = { removed: 0 };
  const walk = (node: Json, at: Marks): void => {
    if (at === true || at === "empty" || !node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      const each = at["[]"];
      if (each === undefined) return;
      for (let index = 0; index < node.length; index++) {
        if (each === true) node[index] = cleanEvery(node[index]!, count, false);
        else walk(node[index]!, each);
      }
      return;
    }
    for (const [key, below] of Object.entries(at)) {
      if (key === "[]") continue;
      const names = key === "*" ? Object.keys(node).filter(name => !Object.hasOwn(at, name)) : Object.hasOwn(node, key) ? [key] : [];
      for (const name of names) {
        const member = own(node, name)!;
        if (below === "empty") {
          if (typeof member === "string" && member !== "") {
            count.removed += Array.from(member).length;
            set(node, name, "");
          }
        } else if (below === true && name !== NEVER) set(node, name, cleanEvery(member, count, name === MARKDOWN));
        else walk(member, below);
      }
    }
  };
  if (marks !== undefined) walk(value, marks);
  return count.removed;
}

/**
 * The control characters that are written as escapes: each from U+0000 to U+001F but a tab, a line feed and a carriage
 * return; delete; each from U+0080 to U+009F; and a carriage return that a line feed does not follow directly. A tab, a
 * line feed, and a carriage return before a line feed keep the text's layout, so they stay.
 */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|\r(?!\n)/gu;
const HEX = "0123456789abcdef";
/** The escape of each code point below U+00A0: a backslash, `u`, and 4 hex digits in lower case. */
const ESCAPES = Array.from({ length: 0xa0 }, (_, point) => `\\u00${HEX[point >> 4]}${HEX[point & 15]}`);

/**
 * Writes each control character as its JSON escape, such as \u001b, so that a source's text cannot move a terminal's
 * cursor, clear its screen or change its colours. JSON reads that escape as the same character.
 */
export function showControls(text: string): { text: string; shown: number } {
  let shown = 0;
  const out = text.replace(CONTROL, control => {
    shown += 1;
    return ESCAPES[control.charCodeAt(0)]!;
  });
  return { text: out, shown };
}


/**
 * One line for a terminal: no character in it acts on the terminal, and it stays one line. A line feed, with a carriage
 * return before it or without, is written as the 2 characters \n, and a carriage return alone as its escape.
 */
export const line = (text: string) => showControls(text.replaceAll(/\r?\n/g, "\n")).text.replaceAll("\n", "\\n");

/** Delete and the controls from U+0080 to U+009F: JSON writes them as themselves, and a terminal acts on them. */
const RAW_IN_JSON = /[\u007f-\u009f]/g;

/**
 * A value as JSON text that a terminal can show. JSON itself writes each character below U+0020 as an escape.
 * Delete and the controls from U+0080 to U+009F it writes as themselves, so they are written as escapes here.
 * They stand in strings alone, so the text reads back as the same value.
 */
export function jsonText(value: unknown): string {
  return (JSON.stringify(value, null, 2) ?? "").replace(RAW_IN_JSON, control => ESCAPES[control.charCodeAt(0)]!);
}
