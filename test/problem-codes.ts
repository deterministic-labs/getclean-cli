// The exit code of each type of problem, read from the contract's own table of problem types and written apart from the
// code's table, so that a wrong code in the code fails a test. The rule is the help's: who has to act decides.
import type { Schema } from "../src/types.js";

/** One row of the contract's table: a type's name, its status codes as text, and who acts. */
export interface ProblemRow { name: string; status: string; acts: string }

export function problemRows(contract: Schema): ProblemRow[] {
  const schemas = (contract["components"] as Schema)["schemas"] as Schema;
  const text = (((schemas["Problem"] as Schema)["properties"] as Schema)["type"] as Schema)["description"] as string;
  const rows = [...text.matchAll(/^\s*\| `([a-z:-]+)` \| ([^|]+) \| ([^|]+) \| [^|]+ \|$/gm)].map(found => ({ name: found[1]!, status: found[2]!.trim(), acts: found[3]!.trim() }));
  if (rows.length < 30) throw new Error(`the contract's table of problem types was not read: ${rows.length} rows`);
  return rows;
}

/**
 * The code that the help's lines give a row, for an API key: 1 if the service has to act. 7 if the caller acts after a
 * wait. 9 if the account's owner acts. 8 for a credential that was rejected, 401. 4 for what is withheld, 451. Else 2.
 */
export function expectedExit(row: ProblemRow): number {
  if (row.acts === "service") return 1;
  if (row.acts.includes("after the wait")) return 7;
  if (row.acts.includes("account owner")) return 9;
  if (row.status === "401") return 8;
  if (row.status === "451") return 4;
  return 2;
}
