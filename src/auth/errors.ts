// What stops a sign in. An error names its sentence in the command map and the values for it. It never carries a secret.
import { say } from "../say.js";
import type { CommandMap } from "../types.js";

/** The stored sign in has ended: the sign in server refused its refresh token, or another command ended it or replaced it. */
export class SignInEnded extends Error {}

/** The command was told to stop before the renewal sent anything. */
export class SignInStopped extends Error {}

/** A step of the sign in that could not be done: the sentence in the command map that says so, the values for that sentence, and the exit code. */
export class SignInFailure extends Error {
  readonly sentence: string;
  readonly values: Record<string, string | undefined>;
  readonly exit: number;

  constructor(sentence: string, values: Record<string, string | undefined>, exit: number) {
    super(sentence);
    this.sentence = sentence;
    this.values = values;
    this.exit = exit;
  }
}

/**
 * A failure as the command line says it. A value named `reason_sentence` names a sentence of the command map
 * that is said in the place of `reason`, with the failure's own values.
 */
export function saidOf(map: CommandMap, failure: { sentence: string; values: Record<string, string | undefined> }): string {
  const named = failure.values["reason_sentence"];
  return say(map, failure.sentence, named === undefined ? failure.values : { ...failure.values, reason: say(map, named, failure.values) });
}
