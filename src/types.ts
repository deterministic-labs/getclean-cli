// The shapes that the derivation writes and the command line reads.
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Schema = { [key: string]: Json };

/** How a value is written on the command line. */
export type Kind = "text" | "integer" | "number" | "boolean" | "enum" | "json" | "money" | "map" | "file" | "text_file";

export interface Field {
  /** The field's name in the contract. */
  name: string;
  /** The flag: the same name with hyphens. */
  flag: string;
  where: "path" | "query" | "body" | "form";
  required: boolean;
  kind: Kind;
  /** A list is written as the flag once for each value. */
  list: boolean;
  /** What a help text shows in the value's place. */
  placeholder: string;
}

export interface Command {
  /** The operation's id with hyphens. */
  name: string;
  operation: string;
  method: string;
  path: string;
  /** Whether the operation takes a key for a call that is repeated. */
  keyed: boolean;
  /** What the exit code is read from: the outcome of what came back, a batch's tally, a job's state, an upload's contents or job, or nothing. */
  ends: "outcome" | "batch" | "job" | "upload" | "plain";
  args: Field[];
  flags: Field[];
}

export interface CommandWords {
  args: string[];
  line: string;
  first: string;
  more: string[];
  examples: string[];
  exits: string;
  texts: Record<string, string>;
}

export interface CommandMap {
  contract_version: string;
  top: { name: string; what: string; start: string; rules: string[]; docs: string };
  groups: { title: string; operations: string[] }[];
  commands: Record<string, CommandWords>;
  own_flags: Record<string, string>;
  from_file: string[];
  topics: Record<string, string>;
  /** The command line's own sentences: each a list of sentences with places for values in braces. */
  messages: Record<string, string[]>;
  sign_in: { login: string; logout: string; login_line: string; logout_line: string };
}
