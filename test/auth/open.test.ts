// The browser of a real machine, with the system's start of a process played by the test. No real browser is started.
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { browserCommand, browserOpener, type System } from "../../src/auth/open.js";

const ADDRESS = "https://auth.deterministiclabs.ai/realms/labs/protocol/openid-connect/auth?client_id=getclean-cli&state=a&scope=a+b";

/** A start of a process that is noted and ends as the test says: with an exit code, or with an error because the command is not there. */
function played(platform: NodeJS.Platform, end: { exit: number } | { error: string } | "runs") {
  const calls: { program: string; args: readonly string[]; options: Record<string, unknown> }[] = [];
  const spawn = ((program: string, args: readonly string[], options: Record<string, unknown>) => {
    calls.push({ program, args, options });
    const child = Object.assign(new EventEmitter(), { unref: () => undefined });
    setImmediate(() => {
      if (end === "runs") return;
      if ("error" in end) child.emit("error", Object.assign(new Error(end.error), { code: end.error }));
      else child.emit("exit", end.exit, null);
    });
    return child;
  }) as unknown as System["spawn"];
  return { system: { platform, spawn }, calls };
}

describe("the browser of a real machine", () => {
  it("is the system's own command, with the address as one argument", () => {
    expect(browserCommand("darwin", {}, ADDRESS)).toEqual(["/usr/bin/open", "-u", ADDRESS]);
    expect(browserCommand("linux", {}, ADDRESS)).toEqual(["xdg-open", ADDRESS]);
    expect(browserCommand("freebsd", {}, ADDRESS)).toEqual(["xdg-open", ADDRESS]);
    expect(browserCommand("win32", { SystemRoot: "C:\\Windows" }, ADDRESS)).toEqual(["C:\\Windows\\System32\\rundll32.exe", "url.dll,FileProtocolHandler", ADDRESS]);
    expect(browserCommand("win32", {}, ADDRESS)).toBeUndefined();
  });

  it("starts it never through a shell, detached, and answers true when it ends well", async () => {
    const { system, calls } = played("darwin", { exit: 0 });
    expect(await browserOpener({}, system)(ADDRESS)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.program).toBe("/usr/bin/open");
    expect(calls[0]!.args).toEqual(["-u", ADDRESS]);
    expect(calls[0]!.options["shell"]).toBeUndefined();
    expect(calls[0]!.options).toMatchObject({ stdio: "ignore", detached: true });
  });

  it("answers false when the command is not there, or ends with a fault", async () => {
    expect(await browserOpener({}, played("linux", { error: "ENOENT" }).system)(ADDRESS)).toBe(false);
    expect(await browserOpener({}, played("linux", { exit: 3 }).system)(ADDRESS)).toBe(false);
    expect(await browserOpener({ SystemRoot: "C:\\Windows" }, played("win32", { exit: 1 }).system)(ADDRESS)).toBe(false);
  });

  it("leaves the answer open while the command runs, so the sign in waits for the browser's answer alone", async () => {
    let answered = false;
    void browserOpener({}, played("linux", "runs").system)(ADDRESS).then(() => (answered = true));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(answered).toBe(false);
  });

  it("opens only an https address at the origin of the sign in server in force, and starts nothing for any other", async () => {
    const { system, calls } = played("darwin", { exit: 0 });
    const open = browserOpener({}, system);
    for (const address of [
      "http://auth.deterministiclabs.ai/realms/labs/protocol/openid-connect/auth",
      "https://auth.deterministiclabs.ai.example.invalid/realms/labs",
      "https://example.invalid/?next=https://auth.deterministiclabs.ai/",
      "file:///etc/passwd",
      "--help",
      "not an address",
    ]) {
      expect(await open(address)).toBe(false);
    }
    expect(calls).toHaveLength(0);
    // Another sign in server in force: its own origin is opened, the default one is not.
    const local = played("darwin", { exit: 0 });
    const env = { GETCLEAN_AUTH_ISSUER: "https://auth.example.invalid:8443/realms/labs" };
    expect(await browserOpener(env, local.system)("https://auth.example.invalid:8443/realms/labs/sign?x=1")).toBe(true);
    expect(await browserOpener(env, local.system)(ADDRESS)).toBe(false);
    expect(local.calls).toHaveLength(1);
  });
});
