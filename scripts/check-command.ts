// Runs the installed command as a shell does, and holds what it prints and how it ends to the words it was built from.
// It proves the package as a user gets it: the command starts, both streams are written whole, and the exit code arrives.
// Run after the packed package was installed in an empty folder:
//   pnpm exec tsx scripts/check-command.ts <the path of the installed command>
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { helpNames, helpText } from "../src/help.js";
import { say } from "../src/say.js";
import { deriveAll } from "./derive.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
if (!process.argv[2]) {
  console.error("usage: pnpm exec tsx scripts/check-command.ts <the path of the installed command>");
  process.exit(2);
}
// The path in the form of the system it runs on.
const command = resolve(process.argv[2]);

const { map, commands } = deriveAll();
const version = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
// A home of its own, so that the check finds no sign in and no key of the machine it runs on.
const home = mkdtempSync(join(tmpdir(), "getclean-check-"));
const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GETCLEAN_") && !name.startsWith("XDG_")));
const base = { ...clean, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state") };

interface Ran { status: number | null; stdout: string; stderr: string }
/** On Windows the installed command is a script of the command prompt, which only a shell starts. No argument here has a space. */
const run = (args: string[], env: Record<string, string> = {}): Ran =>
  spawnSync(command, args, { encoding: "utf8", env: { ...base, ...env }, shell: process.platform === "win32" });

let failed = 0;
function hold(what: string, ran: Ran, expected: Partial<Ran>): void {
  const wrong = (Object.keys(expected) as (keyof Ran)[]).filter(name => ran[name] !== expected[name]);
  if (wrong.length === 0) return void console.log(`ok    ${what}`);
  failed += 1;
  console.error(`FAIL  ${what}`);
  for (const name of wrong) console.error(`      ${name}: expected ${JSON.stringify(expected[name])}\n      ${" ".repeat(name.length)}       it was ${JSON.stringify(ran[name])}`);
}

hold("--version names the package's version and the contract's", run(["--version"]), { status: 0, stdout: `getclean-cli ${version} (getclean API ${map.contract_version})\n`, stderr: "" });
for (const name of helpNames(map, commands)) {
  const args = name === "top" ? ["--help"] : name.startsWith("help_") ? ["help", name.slice("help_".length)] : [name, "--help"];
  hold(`getclean ${args.join(" ")} prints its help text, letter for letter`, run(args), { status: 0, stdout: `${helpText(map, commands, name)}\n`, stderr: "" });
}
hold("a flag that is not known ends with 2 and names the nearest", run(["fetch-contents", "https://example.com/q3", "--max-chars", "0"]), {
  status: 2, stdout: "", stderr: `${say(map, "unknown_flag", { command: "fetch-contents", given: "--max-chars", nearest: "--max-characters" })}\n`,
});
hold("a call without a credential ends with 8 and sends nothing", run(["get-limits"]), { status: 8, stdout: "", stderr: `${say(map, "no_credential")}\n` });
// A port that the system just gave out and that was closed again has no listener, so the connection is refused at once.
const port = await new Promise<number>(found => {
  const server = createServer();
  server.listen(0, "127.0.0.1", () => {
    const { port: free } = server.address() as AddressInfo;
    server.close(() => found(free));
  });
});
hold("a call that gets no answer ends with 1 and says from where", run(["get-limits"], { GETCLEAN_API_KEY: "a-key-that-is-never-read", GETCLEAN_BASE_URL: `http://127.0.0.1:${port}` }), {
  status: 1, stdout: "", stderr: `${say(map, "no_answer", { address: `http://127.0.0.1:${port}`, reason: say(map, "reason_refused") })}\n`,
});

if (failed > 0) {
  console.error(`${failed} checks failed.`);
  process.exit(1);
}
