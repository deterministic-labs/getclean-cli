// The exit codes. One table says what a script does next: nothing, send it again later, mend the input, or go to a human.
export const EXIT = {
  delivered: 0,
  serviceFailed: 1,
  wrongInput: 2,
  sourceFailed: 3,
  refused: 4,
  partial: 5,
  humanNeeded: 6,
  notFinished: 7,
  credential: 8,
  accountOwner: 9,
  // A stop by a signal is 128 and the signal's number: the terminal closed, Ctrl-C, a signal to end.
  hangup: 129,
  interrupted: 130,
  terminated: 143,
} as const;

/** The code of each kind of outcome that a source or a search has. */
export const OUTCOME_EXIT: Record<string, number> = {
  delivered: EXIT.delivered,
  failed: EXIT.sourceFailed,
  refused: EXIT.refused,
  partial: EXIT.partial,
  needs_person: EXIT.humanNeeded,
};

/** The code of each type of problem, by the last part of its address. A scope that is missing has 2 codes: see problemExit. */
export const PROBLEM_EXIT: Record<string, number> = {
  "invalid-request": EXIT.wrongInput,
  "page-token-invalid": EXIT.wrongInput,
  "invalid-field": EXIT.wrongInput,
  "destination-refused": EXIT.wrongInput,
  "model-work-refused": EXIT.wrongInput,
  "cost-exceeds-cap": EXIT.wrongInput,
  "version-withdrawn": EXIT.wrongInput,
  "records-incomparable": EXIT.wrongInput,
  "idempotency-key-reused": EXIT.wrongInput,
  "no-datasource-can-run": EXIT.wrongInput,
  "datasource-unknown": EXIT.wrongInput,
  "datasource-not-searchable": EXIT.wrongInput,
  "domain-set-unknown": EXIT.wrongInput,
  "not-found": EXIT.wrongInput,
  "record-without-content": EXIT.wrongInput,
  "contents-expired": EXIT.wrongInput,
  "search-expired": EXIT.wrongInput,
  "job-expired": EXIT.wrongInput,
  "body-too-large": EXIT.wrongInput,
  "unsupported-media-type": EXIT.wrongInput,
  "about:blank": EXIT.wrongInput,
  unauthorized: EXIT.credential,
  "insufficient-scope": EXIT.accountOwner,
  "policy-limit-exceeded": EXIT.accountOwner,
  "datasource-access-required": EXIT.accountOwner,
  "credit-exhausted": EXIT.accountOwner,
  "run-budget-exhausted": EXIT.accountOwner,
  "key-budget-exhausted": EXIT.accountOwner,
  "idempotency-key-in-flight": EXIT.notFinished,
  "rate-limit-exceeded": EXIT.notFinished,
  "concurrency-limit-exceeded": EXIT.notFinished,
  "legal-block": EXIT.refused,
  "internal-error": EXIT.serviceFailed,
  "gateway-error": EXIT.serviceFailed,
  overloaded: EXIT.serviceFailed,
  "gateway-timeout": EXIT.serviceFailed,
};

/**
 * The code of an outcome's kind. The contract's kinds are a closed set, so a kind that is none of them is no answer of
 * the API as it is known: 1. A name that every object inherits, such as `constructor`, is no kind.
 */
export const outcomeExit = (kind: string): number => (Object.hasOwn(OUTCOME_EXIT, kind) ? OUTCOME_EXIT[kind]! : EXIT.serviceFailed);

/** The name of a problem's type: the last part of its address, or the address itself where it has no parts. */
export const problemName = (type: string) => (type.includes("/") ? type.slice(type.lastIndexOf("/") + 1) : type);

/**
 * The code of a problem. A scope that a sign in lacks is the human's to give again, so it is a matter of the credential.
 * A scope that an API key lacks is the account's owner's. A type that a later contract adds is read by its status code,
 * and so is an answer that has no problem.
 */
export function problemExit(problem: { type?: string; status?: number }, credential: "api_key" | "sign_in", status = problem.status): number {
  const name = problemName(problem.type ?? "");
  if (name === "insufficient-scope" && credential === "sign_in") return EXIT.credential;
  if (Object.hasOwn(PROBLEM_EXIT, name)) return PROBLEM_EXIT[name]!;
  if (status === 401) return EXIT.credential;
  if (status === 403) return EXIT.accountOwner;
  if (status === 429) return EXIT.notFinished;
  if (status === 451) return EXIT.refused;
  // An answer without a problem that is no 4xx is not the caller's to mend: a 5xx, or a 2xx or a 3xx that is not the API's own.
  if (status !== undefined && (status >= 500 || status < 400)) return EXIT.serviceFailed;
  return EXIT.wrongInput;
}

/** The code of a batch, from its tally: every item delivered or partial, none of them, or some. */
export function batchExit(counts: { delivered?: number; partial?: number } & Record<string, number | undefined>): number {
  const good = (counts.delivered ?? 0) + (counts.partial ?? 0);
  const all = Object.values(counts).reduce<number>((sum, count) => sum + (count ?? 0), 0);
  return good === all ? EXIT.delivered : good === 0 ? EXIT.sourceFailed : EXIT.partial;
}

/** The code of a job: not finished, or the code of what it ended with. */
export function jobExit(job: { finished?: boolean; state?: string; outcome?: { kind?: string }; problem?: { type?: string; status?: number } }, credential: "api_key" | "sign_in"): number {
  if (!job.finished) return EXIT.notFinished;
  if (job.outcome?.kind) return outcomeExit(job.outcome.kind);
  if (job.problem) return problemExit(job.problem, credential);
  return EXIT.sourceFailed; // canceled with nothing read
}
