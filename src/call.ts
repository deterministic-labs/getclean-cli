// One call of the API through the SDK. Each operation is called in the same way:
// the method is the operation's id in camel case, the ids of the path come first, then one request, then the options.
import { basename } from "node:path";
import type { GetClean } from "getclean";
import { isFile, type FileValue } from "./form.js";
import type { Command } from "./types.js";

/** The SDK's name of an operation's method. */
export const methodName = (operation: string) => operation.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());

export interface CallOptions {
  /** The key of a charged call, the same on each attempt and on a repeat. */
  idempotencyKey?: string;
  traceparent?: string;
  /** For an upload: wait for the job to its end. */
  wait?: boolean;
  /** Ends the call when the command is told to stop. */
  abortSignal?: AbortSignal;
}

/**
 * A file as the SDK takes it: the bytes that were read once, so that what is sent is what was read,
 * under the file's base name where it has one, and as bytes of no stated kind.
 */
const upload = (file: FileValue) => ({ data: file.bytes, ...(file.path !== undefined ? { filename: basename(file.path) } : {}), contentType: "application/octet-stream" });

/** The arguments of the SDK's method for a command and its fields. */
export function methodArguments(command: Command, fields: Record<string, unknown>, options: CallOptions): unknown[] {
  const all = [...command.args, ...command.flags];
  const ids = all.filter(field => field.where === "path").map(field => fields[field.name]);
  const request: Record<string, unknown> = {};
  for (const field of all) {
    if (field.where === "path" || !(field.name in fields)) continue;
    const value = fields[field.name];
    request[field.name] = isFile(value) ? upload(value) : value;
  }
  if (command.keyed && options.idempotencyKey !== undefined) request["Idempotency-Key"] = options.idempotencyKey;
  if (options.wait) request["wait"] = true;
  const requestOptions = {
    ...(options.traceparent !== undefined ? { headers: { traceparent: options.traceparent } } : {}),
    ...(options.abortSignal !== undefined ? { abortSignal: options.abortSignal } : {}),
  };
  // Each method takes one request before its options, also where the request has no member. Only an operation with no field at all takes none.
  return [...ids, ...(all.length > 0 ? [request] : []), requestOptions];
}

/** What a call returned: the response's body, and the headers it came with. */
export interface Returned { body: unknown; headers?: Headers }

/** Calls the operation and returns the response. A list comes back as its first page. */
export async function call(client: GetClean, command: Command, fields: Record<string, unknown>, options: CallOptions = {}): Promise<Returned> {
  const method = (client as unknown as Record<string, (...args: unknown[]) => unknown>)[methodName(command.operation)];
  if (typeof method !== "function") throw new Error(`the SDK has no method for ${command.operation}`);
  const pending = method.apply(client, methodArguments(command, fields, options)) as Promise<unknown> & { withRawResponse?: () => Promise<{ data: unknown; rawResponse?: { headers?: Headers } }> };
  if (typeof pending.withRawResponse === "function") {
    const { data, rawResponse } = await pending.withRawResponse();
    return { body: data, headers: rawResponse?.headers };
  }
  const result = await pending;
  if (result && typeof result === "object" && "response" in result && typeof (result as { hasNextPage?: unknown }).hasNextPage === "function") {
    const page = result as { response: unknown; rawResponse?: { headers?: Headers } };
    return { body: page.response, headers: page.rawResponse?.headers };
  }
  return { body: result };
}
