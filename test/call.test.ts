// The call: each operation has its method in the SDK, and a command's fields reach it in the SDK's own order.
import { readFileSync } from "node:fs";
import { GetClean } from "getclean";
import { describe, expect, it } from "vitest";
import { deriveAll } from "../scripts/derive.js";
import { methodArguments, methodName } from "../src/call.js";

const { commands } = deriveAll();
const client = new GetClean({ apiKey: "a key that is never sent" });
const command = (name: string) => commands.find(candidate => candidate.name === name)!;

describe("a command becomes one call of the SDK", () => {
  for (const each of commands) {
    it(`${each.name}: the SDK has the method ${methodName(each.operation)}`, () => {
      expect(typeof (client as unknown as Record<string, unknown>)[methodName(each.operation)]).toBe("function");
    });
  }
  it("puts the ids of the path first, then one request, then the options", () => {
    expect(methodArguments(command("get-section"), { contents_id: "cnt_3Fk9abaUhNX7t2eKkgfd3e", section_id: "s2", max_characters: 8000 }, {})).toEqual(["cnt_3Fk9abaUhNX7t2eKkgfd3e", "s2", { max_characters: 8000 }, {}]);
    expect(methodArguments(command("delete-contents"), { contents_id: "cnt_3Fk9abaUhNX7t2eKkgfd3e" }, {})).toEqual(["cnt_3Fk9abaUhNX7t2eKkgfd3e", {}, {}]);
    expect(methodArguments(command("get-limits"), {}, {})).toEqual([{}]);
  });
  // The SDK's own declarations say what each method takes. A method that gains or loses a parameter fails here.
  const declared = readFileSync(new URL("../node_modules/getclean/dist/esm/Client.d.mts", import.meta.url), "utf8");
  for (const each of commands) {
    it(`${each.name}: the arguments stand where the SDK's ${methodName(each.operation)} declares them`, () => {
      const signature = new RegExp(`^\\s+${methodName(each.operation)}\\(([^)]*)\\)`, "m").exec(declared);
      expect(signature, "the method's declaration").not.toBeNull();
      const parameters = signature![1]!.split(",").map(parameter => parameter.trim().split(/[?:]/)[0]!).filter(Boolean);
      const fields = Object.fromEntries([...each.args, ...each.flags].map(field => [field.name, field.where === "path" ? `id of ${field.name}` : "a value"]));
      const signal = new AbortController().signal;
      const passed = methodArguments(each, fields, { traceparent: "00-4bf9-00f0-01", abortSignal: signal });
      expect(passed.length).toBe(parameters.length);
      const ids = [...each.args, ...each.flags].filter(field => field.where === "path").map(field => field.name);
      expect(parameters).toEqual([...ids, ...(parameters.includes("request") ? ["request"] : []), "requestOptions"]);
      expect(passed.slice(0, ids.length)).toEqual(ids.map(name => `id of ${name}`));
      expect(passed[parameters.indexOf("requestOptions")]).toEqual({ headers: { traceparent: "00-4bf9-00f0-01" }, abortSignal: signal });
      if (parameters.includes("request")) expect(passed[parameters.indexOf("request")]).not.toHaveProperty("abortSignal");
    });
  }
  it("sends the key only on a charged command, and the trace context as a header", () => {
    expect(methodArguments(command("fetch-contents"), { url: "https://example.com/q3" }, { idempotencyKey: "k1", traceparent: "00-4bf9-00f0-01" })).toEqual([
      { url: "https://example.com/q3", "Idempotency-Key": "k1" },
      { headers: { traceparent: "00-4bf9-00f0-01" } },
    ]);
    expect(methodArguments(command("get-contents"), { contents_id: "cnt_3Fk9abaUhNX7t2eKkgfd3e" }, { idempotencyKey: "k1" })).toEqual(["cnt_3Fk9abaUhNX7t2eKkgfd3e", {}, {}]);
  });
  it("sends a file as the bytes that were read, under its base name, and asks the SDK to wait", () => {
    expect(methodArguments(command("upload-contents"), { document: { path: "papers/minutes.pdf", bytes: Buffer.from("%PDF") } }, { wait: true })).toEqual([
      { document: { data: Buffer.from("%PDF"), filename: "minutes.pdf", contentType: "application/octet-stream" }, wait: true },
      {},
    ]);
    expect(methodArguments(command("upload-contents"), { document: { bytes: Buffer.from("%PDF") } }, {})).toEqual([{ document: { data: Buffer.from("%PDF"), contentType: "application/octet-stream" } }, {}]);
  });
});
