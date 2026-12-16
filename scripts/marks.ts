// Derives where each response of the API's contract holds a source's own text, from the contract's own marker `x-third-party`.
// The cleaning reads these marks and keeps no list of its own. Run by itself, this writes them to `src/generated/third-party.json`.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Marks } from "../src/clean.js";
import type { Json, Schema } from "../src/types.js";
import { deref, loadContract } from "./derive.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function marks(contract: Schema, node: Json, path: string[] = []): Marks | undefined {
  if (!node || typeof node !== "object" || Array.isArray(node)) return undefined;
  const reference = typeof node["$ref"] === "string" ? (node["$ref"] as string).split("/").pop()! : undefined;
  if (reference && path.includes(reference)) return undefined;
  const schema = deref(contract, node);
  const below = reference ? [...path, reference] : path;
  if (schema["x-third-party"] === true) return true;
  const out: { [member: string]: Marks } = {};
  for (const [name, member] of Object.entries((schema["properties"] as Schema | undefined) ?? {})) {
    const found = reference === "HiddenText" && name === "text" ? "empty" : marks(contract, member, below);
    if (found !== undefined) out[name] = found;
  }
  if (schema["additionalProperties"] && typeof schema["additionalProperties"] === "object") {
    const found = marks(contract, schema["additionalProperties"] as Json, below);
    if (found !== undefined) out["*"] = found;
  }
  if (schema["items"]) {
    const found = marks(contract, schema["items"] as Json, below);
    if (found !== undefined) out["[]"] = found;
  }
  for (const key of ["oneOf", "anyOf", "allOf"]) {
    for (const variant of (schema[key] as Json[] | undefined) ?? []) {
      const found = marks(contract, variant, below);
      if (found === true || found === "empty") return found;
      if (found) Object.assign(out, found);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The marks of each operation's response, and of a problem. */
export function responseMarks(contract: Schema): Record<string, Marks> {
  const out: Record<string, Marks> = {};
  for (const item of Object.values(contract["paths"] as Schema)) {
    for (const [method, op] of Object.entries(item as Schema)) {
      if (!["get", "post", "delete", "put", "patch"].includes(method)) continue;
      const operation = op as Schema;
      const merged: { [member: string]: Marks } = {};
      for (const [status, response] of Object.entries(operation["responses"] as Schema)) {
        if (!status.startsWith("2")) continue;
        const body = ((deref(contract, response)["content"] as Schema | undefined)?.["application/json"] as Schema | undefined)?.["schema"];
        const found = body ? marks(contract, body as Json) : undefined;
        if (found && found !== true && found !== "empty") Object.assign(merged, found);
      }
      if (Object.keys(merged).length > 0) out[operation["operationId"] as string] = merged;
    }
  }
  const problem = marks(contract, { $ref: "#/components/schemas/Problem" });
  if (problem) out["Problem"] = problem;
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = resolve(root, "src/generated/third-party.json");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(responseMarks(loadContract()), null, 2) + "\n");
}
