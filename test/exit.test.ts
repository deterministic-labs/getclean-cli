// The exit codes, held to the contract: each type of problem and each kind of outcome has one code.
import { describe, expect, it } from "vitest";
import { deriveAll } from "../scripts/derive.js";
import { batchExit, EXIT, jobExit, OUTCOME_EXIT, PROBLEM_EXIT, problemExit, problemName } from "../src/exit.js";
import type { Schema } from "../src/types.js";
import { expectedExit, problemRows } from "./problem-codes.js";

const { contract } = deriveAll();
const schemas = (contract["components"] as Schema)["schemas"] as Schema;
const types = ((((schemas["Problem"] as Schema)["properties"] as Schema)["type"] as Schema)["examples"] as string[]).map(problemName);
const kinds = (((schemas["Outcome"] as Schema)["properties"] as Schema)["kind"] as Schema)["enum"] as string[];

describe("each thing the contract can answer has one exit code", () => {
  it("has a code for each type of problem that the contract lists, and lists no other", () => {
    expect(types.length).toBeGreaterThan(30);
    expect(Object.keys(PROBLEM_EXIT).sort()).toEqual([...new Set(types)].sort());
  });
  it("gives each type of problem the code that the contract's own table asks for: who has to act decides", () => {
    const rows = problemRows(contract);
    expect(rows.map(row => row.name).sort()).toEqual([...new Set(types)].sort());
    for (const row of rows) {
      const status = Number(/\d{3}/.exec(row.status)![0]);
      expect(problemExit({ type: `https://api.getclean.ai/problems/${row.name}`, status }, "api_key"), row.name).toBe(expectedExit(row));
    }
  });
  it("gives each kind of outcome its code: delivered 0, failed 3, refused 4, partial 5, a human is needed 6", () => {
    expect(OUTCOME_EXIT).toEqual({ delivered: 0, failed: 3, refused: 4, partial: 5, needs_person: 6 });
  });
  it("has a code for each kind of outcome, and no other", () => {
    expect(Object.keys(OUTCOME_EXIT).sort()).toEqual([...kinds].sort());
  });
  it("gives a missing scope to the human for a sign in, and to the account's owner for an API key", () => {
    const problem = { type: "https://api.getclean.ai/problems/insufficient-scope", status: 403 };
    expect(problemExit(problem, "sign_in")).toBe(EXIT.credential);
    expect(problemExit(problem, "api_key")).toBe(EXIT.accountOwner);
  });
  it("reads a type that a later contract adds by its status code", () => {
    expect(problemExit({ type: "https://api.getclean.ai/problems/something-new", status: 503 }, "api_key")).toBe(EXIT.serviceFailed);
    expect(problemExit({ type: "https://api.getclean.ai/problems/something-new", status: 422 }, "api_key")).toBe(EXIT.wrongInput);
  });
  it("reads a batch by its tally and a job by what it ended with", () => {
    expect(batchExit({ delivered: 2, partial: 1, failed: 0, refused: 0, needs_person: 0, skipped: 0 })).toBe(EXIT.delivered);
    expect(batchExit({ delivered: 2, partial: 0, failed: 0, refused: 0, needs_person: 0, skipped: 1 })).toBe(EXIT.partial);
    expect(batchExit({ delivered: 0, partial: 0, failed: 1, refused: 0, needs_person: 0, skipped: 2 })).toBe(EXIT.sourceFailed);
    expect(jobExit({ finished: false, state: "running" }, "api_key")).toBe(EXIT.notFinished);
    expect(jobExit({ finished: true, state: "completed", outcome: { kind: "partial" } }, "api_key")).toBe(EXIT.partial);
    expect(jobExit({ finished: true, state: "canceled" }, "api_key")).toBe(EXIT.sourceFailed);
    expect(jobExit({ finished: true, state: "failed", problem: { type: "https://api.getclean.ai/problems/internal-error" } }, "api_key")).toBe(EXIT.serviceFailed);
  });
});
