#!/usr/bin/env node
// The command `getclean`: one run of the command line, with the streams, the files, the clock, the network and the signals
// of this process.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";
import { COMMANDS, MAP, MARKS, VERSION } from "./data.js";
import { openJournal, stateDirectory } from "./journal.js";
import { run, type SignIn } from "./run.js";

/**
 * A writer of a stream of this process. A write ends when the text is written, or when nobody reads any more,
 * as in `getclean search ... | head`: then the rest is not written, and that is no fault.
 */
function writer(stream: NodeJS.WriteStream): (text: string) => Promise<void> {
  let gone = false;
  stream.on("error", error => {
    if ((error as NodeJS.ErrnoException).code !== "EPIPE") throw error;
    gone = true;
  });
  return text =>
    new Promise(done => {
      if (gone) done();
      else stream.write(text, () => done());
    });
}
const out = writer(process.stdout);
const err = writer(process.stderr);
/**
 * What goes to the 2 streams leaves in the order it was said, through one chain. So a line of standard error that was
 * said before the output is written before it, also where both streams are read as one, as on a terminal.
 */
let said = Promise.resolve();
const sayLine = (text: string) => void (said = said.then(() => err(`${text}\n`)));
const sayOut = (text: string) => (said = said.then(() => out(text)));

// The first signal asks the command to stop, and it ends by its own way. A second one ends the process at once.
// A terminal that is closed stops the command as a signal to end does.
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, () => stop.abort(signal));

// The sign in is loaded only by a command that uses it: a command with an API key never does.
type Auth = typeof import("./auth/index.js");
let auth: Auth | undefined;
const loadAuth = async (): Promise<Auth> => (auth ??= await import("./auth/index.js"));
const signInIO = (loaded: Auth) => ({
  say: sayLine,
  open: loaded.browserOpener(process.env),
  now: () => new Date(),
  sleep: (milliseconds: number) => new Promise<void>(done => setTimeout(done, milliseconds)),
  fetch,
  env: process.env,
  home: homedir(),
  stop: stop.signal,
});
/** The stored sign in of this run, if the command used one. */
let storedSignIn: { settled(): Promise<void> } | undefined;
const signIn: SignIn = {
  login: async deviceCode => {
    const loaded = await loadAuth();
    return loaded.login({ deviceCode }, MAP, signInIO(loaded));
  },
  logout: async () => {
    const loaded = await loadAuth();
    return loaded.logout(MAP, signInIO(loaded));
  },
  stored: async () => {
    const loaded = await loadAuth();
    return (storedSignIn = await loaded.storedSignIn(signInIO(loaded)));
  },
  // An error of the sign in can only come once the sign in was loaded.
  ended: error => auth !== undefined && error instanceof auth.SignInEnded,
  failure: error => (auth !== undefined && error instanceof auth.SignInFailure ? { said: auth.saidOf(MAP, error), exit: error.exit } : undefined),
};

const exit = await run(
  process.argv.slice(2),
  { map: MAP, commands: COMMANDS, marks: MARKS, version: VERSION },
  {
    env: process.env,
    out: sayOut,
    err: sayLine,
    terminal: Boolean(process.stdin.isTTY && process.stderr.isTTY),
    ask: async question => {
      const lines = createInterface({ input: process.stdin, output: process.stderr });
      // At a question, Ctrl-C goes to the reader of the line first: it is passed on as the stop that it is.
      lines.once("SIGINT", () => stop.abort("SIGINT"));
      try {
        return await lines.question(question, { signal: stop.signal });
      } finally {
        lines.close();
      }
    },
    file: path => readFileSync(path),
    stdin: async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Uint8Array));
      return Buffer.concat(chunks);
    },
    now: () => new Date(),
    fetch,
    stop: stop.signal,
    keys: openJournal({ directory: stateDirectory(process.env, homedir()) }),
    signIn,
  },
);

// The exit code is set, and the process ends by itself once both streams are written: a write to a pipe is not done
// when it returns, so an exit at once could cut the output short. Only a command that was told to stop is ended here,
// after its last line is out, since a sign in that waits for the browser would hold the process open.
process.exitCode = exit;
await said;
if (stop.signal.aborted) {
  // A renewal whose request has gone out is let finish, so that the refresh token that the server gave is stored.
  // A second signal ends the process at once.
  await storedSignIn?.settled();
  process.stdout.write("", () => process.exit(exit));
}
