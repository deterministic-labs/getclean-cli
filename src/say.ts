// The command line's own sentences. The words are the command map's. This file only puts values into their places.
import { line } from "./clean.js";
import type { CommandMap } from "./types.js";

/**
 * One message: each of its sentences whose values are all there, joined by a space. A value can come from anywhere:
 * a typed word, a file's bytes, the system's words, a response. So each is written as one line that cannot act on a
 * terminal, here and not by each caller.
 */
export function say(map: CommandMap, name: string, values: Record<string, string | undefined> = {}): string {
  const parts = map.messages[name];
  if (!parts) throw new Error(`no sentence named ${name}`);
  const said: string[] = [];
  for (const part of parts) {
    let whole = true;
    const filled = part.replaceAll(/\{([a-z_]+)\}/g, (_, key: string) => {
      const value = values[key];
      if (value === undefined) whole = false;
      return value === undefined ? "" : line(value);
    });
    if (whole) said.push(filled);
  }
  return said.join(" ");
}

/** A wrong command line: the sentence for standard error, and exit code 2. */
export class UsageError extends Error {
  readonly exit = 2;
}
