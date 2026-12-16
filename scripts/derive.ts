// Derives each command's arguments and flags from the API's contract and the command map.
// Nothing of a flag is written by hand: its name, its place and the way its value is written come from the contract.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import type { Command, CommandMap, Field, Json, Kind, Schema } from "../src/types.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function loadContract(): Schema {
  return parse(readFileSync(resolve(root, "contract/openapi.yaml"), "utf8")) as Schema;
}
export function loadCommandMap(): CommandMap {
  return JSON.parse(readFileSync(resolve(root, "src/command-map.json"), "utf8")) as CommandMap;
}

/** Follows a reference of the contract. Members written beside a reference stay beside it, and the name it led to is kept. */
export function deref(contract: Schema, node: Json): Schema {
  let current = node as Schema;
  for (let depth = 0; depth < 20 && current && typeof current === "object" && typeof current["$ref"] === "string"; depth++) {
    const { $ref, ...beside } = current;
    const parts = ($ref as string).replace(/^#\//, "").split("/");
    let target: Json = contract;
    for (const part of parts) target = (target as Schema)[part] as Json;
    current = { $name: parts[parts.length - 1]!, ...(target as Schema), ...beside };
  }
  return current;
}

export interface ContractField { name: string; where: Field["where"]; required: boolean; schema: Schema }
export interface Operation { id: string; method: string; path: string; fields: ContractField[]; keyed: boolean; description: string; answer?: Schema }

/** The schema of an operation's response where the call went well, if it has a body. */
function answerOf(contract: Schema, operation: Schema): Schema | undefined {
  for (const [status, raw] of Object.entries((operation["responses"] as Schema | undefined) ?? {})) {
    if (!status.startsWith("2")) continue;
    const media = (deref(contract, raw)["content"] as Schema | undefined)?.["application/json"] as Schema | undefined;
    if (media?.["schema"]) return deref(contract, media["schema"]);
  }
  return undefined;
}

/** What a command's exit code is read from, by the members that its response has in the contract. */
export function ends(answer: Schema | undefined): Command["ends"] {
  const members = Object.keys((answer?.["properties"] as Schema | undefined) ?? {});
  const has = (...names: string[]) => names.every(name => members.includes(name));
  if (has("state", "finished")) return "job";
  if (has("outcome")) return "outcome";
  if (has("counts", "results")) return "batch";
  if (has("contents", "job")) return "upload";
  return "plain";
}

/** Each operation with its fields, in the contract's own order: the path and the query first, then the body. */
export function operations(contract: Schema): Map<string, Operation> {
  const found = new Map<string, Operation>();
  for (const [path, item] of Object.entries(contract["paths"] as Schema)) {
    for (const [method, op] of Object.entries(item as Schema)) {
      if (!["get", "post", "delete", "put", "patch"].includes(method)) continue;
      const operation = op as Schema;
      const fields: ContractField[] = [];
      let keyed = false;
      for (const raw of (operation["parameters"] as Json[] | undefined) ?? []) {
        const parameter = deref(contract, raw);
        if (parameter["in"] === "header") { if (parameter["name"] === "Idempotency-Key") keyed = true; continue; }
        fields.push({
          name: parameter["name"] as string, where: parameter["in"] as "path" | "query", required: parameter["required"] === true,
          schema: { ...deref(contract, parameter["schema"] as Json), description: (parameter["description"] as string | undefined) ?? "" },
        });
      }
      const content = ((operation["requestBody"] as Schema | undefined)?.["content"] as Schema | undefined) ?? {};
      for (const [mediaType, media] of Object.entries(content)) {
        const body = deref(contract, (media as Schema)["schema"] as Json);
        const required = (body["required"] as string[] | undefined) ?? [];
        for (const [name, schema] of Object.entries((body["properties"] as Schema | undefined) ?? {})) {
          fields.push({ name, where: mediaType === "multipart/form-data" ? "form" : "body", required: required.includes(name), schema: deref(contract, schema) });
        }
      }
      found.set(operation["operationId"] as string, {
        id: operation["operationId"] as string, method: method.toUpperCase(), path, fields, keyed,
        description: (operation["description"] as string | undefined) ?? "",
        answer: answerOf(contract, operation),
      });
    }
  }
  return found;
}

/** How a field's value is written, from its type in the contract. */
export function written(contract: Schema, field: ContractField, fromFile: string[]): Pick<Field, "kind" | "list" | "placeholder"> {
  const schema = field.schema;
  const type = schema["type"];
  const one = (kind: Kind, placeholder: string, list = false) => ({ kind, list, placeholder });
  if (fromFile.includes(field.name)) return one("text_file", "@FILE");
  if (schema["format"] === "binary") return one("file", "FILE");
  if (type === "boolean") return one("boolean", "true|false");
  if (type === "integer") return one("integer", "INTEGER");
  if (type === "number") return one("number", "NUMBER");
  if (type === "array") {
    const items = deref(contract, schema["items"] as Json);
    if (items["type"] === "object" || items["properties"]) return one("json", "JSON|@FILE");
    if (Array.isArray(items["enum"])) return one("enum", (items["enum"] as string[]).join("|"), true);
    return one("text", "TEXT", true);
  }
  if (schema["$name"] === "Money") return one("money", '"AMOUNT CURRENCY"');
  if (type === "object" || schema["properties"]) {
    // A map of texts to texts is written as key=value. Each other object is JSON.
    const values = schema["additionalProperties"];
    if (!schema["properties"] && values && typeof values === "object" && (deref(contract, values)["type"] === "string")) return one("map", "KEY=VALUE", true);
    return one("json", "JSON|@FILE");
  }
  if (Array.isArray(schema["enum"])) return one("enum", (schema["enum"] as string[]).join("|"));
  return one("text", "TEXT");
}

export const commandName = (operation: string) => operation.replaceAll("_", "-");
export const flagName = (field: string) => `--${field.replaceAll("_", "-")}`;

export function deriveAll(): { contract: Schema; map: CommandMap; ops: Map<string, Operation>; commands: Command[] } {
  const contract = loadContract();
  const map = loadCommandMap();
  const ops = operations(contract);
  const commands: Command[] = [];
  for (const group of map.groups) {
    for (const id of group.operations) {
      const operation = ops.get(id);
      if (!operation) continue; // login and logout are no operations of the API
      const words = map.commands[id];
      if (!words) throw new Error(`the command map has no words for ${id}`);
      const field = (entry: ContractField): Field => ({ name: entry.name, flag: flagName(entry.name), where: entry.where, required: entry.required, ...written(contract, entry, map.from_file) });
      const args = words.args.map(name => {
        const entry = operation.fields.find(candidate => candidate.name === name);
        if (!entry) throw new Error(`${id}: the argument ${name} is no field of the operation`);
        return field(entry);
      });
      commands.push({
        name: commandName(id), operation: id, method: operation.method, path: operation.path, keyed: operation.keyed, ends: ends(operation.answer), args,
        flags: operation.fields.filter(entry => !words.args.includes(entry.name)).map(field),
      });
    }
  }
  return { contract, map, ops, commands };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { commands } = deriveAll();
  const target = resolve(root, "src/generated/commands.json");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(commands, null, 2) + "\n");
  for (const command of commands) console.log(`${command.name.padEnd(22)} ${String(command.args.length)} arguments, ${String(command.flags.length).padStart(2)} flags, ends by ${command.ends}${command.keyed ? ", keyed" : ""}`);
  console.log(`${commands.length} commands`);
}
