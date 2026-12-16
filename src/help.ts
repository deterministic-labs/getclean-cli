// The help texts. Each word comes from the command map, each flag from the derived commands.
import type { Command, CommandMap, Field } from "./types.js";

/** The command line's own flags of a command, in the order a help text lists them. */
export function ownFlags(command: Command): string[] {
  return [
    "json",
    ...(command.keyed ? ["idempotency_key"] : []),
    "traceparent",
    ...(command.operation === "upload_contents" ? ["wait"] : []),
    ...(command.operation === "delete_contents" ? ["yes"] : []),
    "help",
  ];
}

const OWN_VALUE: Record<string, string> = { idempotency_key: " KEY", traceparent: " VALUE" };
const flagOf = (name: string) => `--${name.replaceAll("_", "-")}`;

/** A command's usage: an argument that the API does not require stands in square brackets. */
export function usage(command: Command): string {
  const args = command.args.map(arg => (arg.required ? `<${arg.name}>` : `[<${arg.name}>]`)).join(" ");
  return `getclean ${command.name} ${args} [flags]`.replace("  ", " ");
}

export function commandHelp(map: CommandMap, command: Command): string {
  const words = map.commands[command.operation]!;
  const text = (field: Field) => {
    const found = words.texts[field.name];
    if (!found) throw new Error(`${command.name}: no text for ${field.name}`);
    return found;
  };
  const lines = [usage(command), "", words.first, ""];
  for (const paragraph of words.more) lines.push(paragraph, "");
  lines.push("Examples:", ...words.examples.map(example => `  ${example}`), "");
  if (command.args.length > 0) {
    lines.push("Arguments:");
    for (const arg of command.args) lines.push(`  <${arg.name}>  ${arg.placeholder}`, `      ${text(arg)}`);
    lines.push("");
  }
  if (command.flags.length > 0) {
    lines.push("Flags:");
    for (const flag of command.flags) lines.push(`  ${flag.flag} ${flag.placeholder}${flag.list ? "   (once for each value)" : ""}`, `      ${text(flag)}`);
    lines.push("");
  }
  lines.push("Flags of the command line:");
  for (const name of ownFlags(command)) lines.push(`  ${flagOf(name)}${OWN_VALUE[name] ?? ""}`, `      ${map.own_flags[name]!}`);
  lines.push("", `Exit codes: ${words.exits}. \`getclean help exit-codes\` lists all.`);
  return lines.join("\n");
}

export function topHelp(map: CommandMap, commands: Command[]): string {
  const byOperation = new Map(commands.map(command => [command.operation, command]));
  const left = (operation: string) => {
    const command = byOperation.get(operation);
    return command ? `${command.name} ${command.args.map(arg => `<${arg.name}>`).join(" ")}`.trim() : operation;
  };
  const line = (operation: string) =>
    byOperation.has(operation) ? map.commands[operation]!.line : operation === "login" ? map.sign_in.login_line : map.sign_in.logout_line;
  const width = 2 + Math.max(...commands.map(command => left(command.operation).length));
  const lines = [map.top.name, map.top.what, "", "Usage: getclean <command> [arguments] [flags]", "", map.top.start, ""];
  for (const group of map.groups) {
    lines.push(group.title);
    for (const operation of group.operations) lines.push(`  ${left(operation).padEnd(width)}${line(operation)}`);
    lines.push("");
  }
  lines.push(...map.top.rules, "", map.top.docs);
  return lines.join("\n");
}

/** The names of all help texts: the first screen, each topic, each command, and the sign in's 2. */
export function helpNames(map: CommandMap, commands: Command[]): string[] {
  return ["top", ...Object.keys(map.topics).map(topic => `help_${topic}`), ...commands.map(command => command.name), "login", "logout"];
}

/** One help text by its name. */
export function helpText(map: CommandMap, commands: Command[], name: string): string {
  if (name === "top") return topHelp(map, commands);
  if (name === "login") return map.sign_in.login;
  if (name === "logout") return map.sign_in.logout;
  if (name.startsWith("help_")) {
    const topic = map.topics[name.slice("help_".length)];
    if (topic !== undefined) return topic;
  }
  const command = commands.find(candidate => candidate.name === name);
  if (!command) throw new Error(`no help text named ${name}`);
  return commandHelp(map, command);
}

/** Every help text by the name of its file among the expected ones. */
export function allHelp(map: CommandMap, commands: Command[]): Map<string, string> {
  return new Map(helpNames(map, commands).map(name => [name, helpText(map, commands, name)]));
}
