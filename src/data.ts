// The data that the command line is made of: its words, its commands and the marks of a source's text as they were derived
// from the contract, and its version.
// They are read as files of the package, a way that every Node since 22.0 has without a warning.
import { createRequire } from "node:module";
import type { Marks } from "./clean.js";
import type { Command, CommandMap } from "./types.js";

const load = createRequire(import.meta.url);

/** Every word that the command line says. */
export const MAP = load("./command-map.json") as CommandMap;
/** The commands with their arguments and flags. */
export const COMMANDS = load("./generated/commands.json") as Command[];
/** Where each operation's response holds a source's own text, as the contract marks it. */
export const MARKS = load("./generated/third-party.json") as Record<string, Marks>;
/** The package's version. */
export const VERSION = (load("../package.json") as { version: string }).version;
