// One command of the test of processes at once. It says ready, waits for a line on standard input,
// then asks the stored sign in for a token on the real clock and prints the result as one line of JSON.
import { storedSignIn, type SignInIO } from "../../src/auth/index.js";
import { routedFetch } from "./route.js";

const env = process.env;
const io: SignInIO = {
  say: () => undefined,
  open: async () => false,
  now: () => new Date(),
  sleep: milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
  fetch: routedFetch({ [env["GETCLEAN_TEST_ORIGIN"]!]: env["GETCLEAN_TEST_LOCAL"]! }),
  env: { GETCLEAN_AUTH_ISSUER: env["GETCLEAN_TEST_ISSUER"] },
  home: env["GETCLEAN_TEST_HOME"]!,
};

const done = (result: Record<string, string>, code: number) => process.stdout.write(`${JSON.stringify(result)}\n`, () => process.exit(code));

process.stdin.once("data", () => {
  storedSignIn(io)
    .then(signIn => (signIn === undefined ? Promise.reject(new Error("no stored sign in")) : signIn.token()))
    .then(
      token => done({ token }, 0),
      (error: unknown) => done({ error: String(error) }, 1),
    );
});
process.stdout.write("ready\n");
