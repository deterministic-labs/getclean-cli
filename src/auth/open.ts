// The browser of a real machine: the system's own command for an address, started with the address as one argument and never through a shell.
import { spawn } from "node:child_process";
import { win32 } from "node:path";
import { issuerOf } from "./config.js";

/**
 * The command that opens an address in the system's browser.
 * macOS: open(1), whose -u "Opens URL with whatever application claims the url scheme".
 * Windows: rundll32 with the handler of addresses in url.dll, from the system's own folder, as xdg-open itself starts it on Windows.
 * Any other system: xdg-open, which "opens a file or URL in the user's preferred application".
 */
export function browserCommand(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, address: string): [string, ...string[]] | undefined {
  if (platform === "darwin") return ["/usr/bin/open", "-u", address];
  if (platform === "win32") {
    const root = env["SystemRoot"];
    return root ? [win32.join(root, "System32", "rundll32.exe"), "url.dll,FileProtocolHandler", address] : undefined;
  }
  return ["xdg-open", address];
}

export interface System {
  platform: NodeJS.Platform;
  spawn: typeof spawn;
}

/**
 * The open of SignInIO for a real machine. It opens an https address at the origin of the sign in server in force, and no other.
 * It answers true when the command ended well, and false when it could not be started or ended with a fault.
 * A command that keeps running leaves the answer open: the sign in then waits for the browser's answer alone.
 */
export function browserOpener(env: NodeJS.ProcessEnv, system: System = { platform: process.platform, spawn }): (address: string) => Promise<boolean> {
  let origin: string | undefined;
  try {
    origin = new URL(issuerOf(env)).origin;
  } catch {
    origin = undefined;
  }
  return address => {
    let url: URL;
    try {
      url = new URL(address);
    } catch {
      return Promise.resolve(false);
    }
    if (url.protocol !== "https:" || url.origin !== origin) return Promise.resolve(false);
    const command = browserCommand(system.platform, env, address);
    if (command === undefined) return Promise.resolve(false);
    const [program, ...args] = command;
    return new Promise(resolve => {
      try {
        const child = system.spawn(program, args, { stdio: "ignore", detached: true, windowsHide: true });
        child.once("error", () => resolve(false));
        child.once("exit", code => resolve(code === 0));
        child.unref();
      } catch {
        resolve(false);
      }
    });
  };
}
