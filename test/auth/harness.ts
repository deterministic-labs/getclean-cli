// What the tests of the sign in share: the command map, a clock that the test moves, a machine of its own with a stand-in sign in server,
// and the browser that the test plays. No test waits for the sign in's time to pass, and none starts a real browser.
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiOf } from "../../src/auth/config.js";
import type { SignInIO } from "../../src/auth/index.js";
import { storeOf } from "../../src/auth/store.js";
import type { CommandMap } from "../../src/types.js";
import { StandIn } from "./standin.js";

const real = JSON.parse(readFileSync(new URL("../../src/command-map.json", import.meta.url), "utf8")) as CommandMap;
export const map: CommandMap = real;

/** Lets every callback that is due run. */
export async function settle(rounds = 3): Promise<void> {
  for (let round = 0; round < rounds; round++) await new Promise(resolve => setImmediate(resolve));
}

/** Waits until the condition holds, for 10 seconds of real time at most. */
export async function until(condition: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`waited in vain for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}

/**
 * The sign in's clock in a test. With auto, each sleep moves the clock at once. Without it, a sleep waits until the test moves the clock.
 */
export class Clock {
  time: number;
  readonly auto: boolean;
  private sleepers: { due: number; wake: () => void }[] = [];

  constructor(auto: boolean, start = Date.now()) {
    this.auto = auto;
    this.time = start;
  }

  now = (): Date => new Date(this.time);

  sleep = (milliseconds: number): Promise<void> => {
    if (this.auto) {
      this.time += milliseconds;
      return new Promise(resolve => setImmediate(resolve));
    }
    return new Promise(resolve => this.sleepers.push({ due: this.time + milliseconds, wake: resolve }));
  };

  /** Moves the clock, waking each sleep in the order it is due and letting what it starts run. */
  async advance(milliseconds: number): Promise<void> {
    const target = this.time + milliseconds;
    for (;;) {
      await settle();
      const due = this.sleepers.filter(sleeper => sleeper.due <= target).sort((a, b) => a.due - b.due)[0];
      if (due === undefined) break;
      this.sleepers.splice(this.sleepers.indexOf(due), 1);
      this.time = due.due;
      due.wake();
    }
    this.time = target;
    await settle();
  }
}

export interface Machine {
  standIn: StandIn;
  clock: Clock;
  home: string;
  /** Every line said on standard error. */
  lines: string[];
  /** Every address given to open. */
  opened: string[];
  /** What open does. By default it answers that a browser was started, and does nothing more. */
  browser: (address: string) => Promise<boolean>;
  io: SignInIO;
  end(): Promise<void>;
}

/** A machine of the test's own: a stand-in sign in server, a home folder in the system's temporary folder, and the test's clock. */
export async function machine(options: { auto?: boolean; issuer?: string; env?: NodeJS.ProcessEnv } = {}): Promise<Machine> {
  const standIn = await StandIn.start(options.issuer);
  const home = await mkdtemp(join(tmpdir(), "getclean-sign-in-"));
  const clock = new Clock(options.auto ?? false);
  standIn.clock = () => clock.time;
  const lines: string[] = [];
  const opened: string[] = [];
  const env = options.env ?? { GETCLEAN_AUTH_ISSUER: standIn.issuer };
  const machine: Machine = {
    standIn,
    clock,
    home,
    lines,
    opened,
    browser: async () => true,
    io: {
      say: line => lines.push(line),
      open: address => {
        opened.push(address);
        return machine.browser(address);
      },
      now: clock.now,
      sleep: clock.sleep,
      fetch: (...args) => standIn.fetch(...args),
      env,
      home,
    },
    async end() {
      await standIn.close();
      await rm(home, { recursive: true, force: true });
    },
  };
  return machine;
}

export interface Visit {
  status: number;
  headers: Headers;
  body: string;
  callback: URL;
}

/**
 * Plays the browser: asks the stand-in's authorization address, takes the redirect it answers with,
 * changes it where the test says so, and requests it at the command line's port.
 */
export async function follow(standIn: StandIn, address: string, change?: (callback: URL) => void): Promise<Visit> {
  const redirect = await standIn.fetch(address, { redirect: "manual" });
  const location = redirect.headers.get("location");
  if (redirect.status !== 302 || location === null) throw new Error(`the authorization address answered ${redirect.status}`);
  const callback = new URL(location);
  change?.(callback);
  const response = await fetch(callback);
  return { status: response.status, headers: response.headers, body: await response.text(), callback };
}

/** The browser that a human uses: it follows the address and approves. Each visit is kept, so the test can read its page. */
export function approvingBrowser(m: Machine, change?: (callback: URL) => void): Promise<Visit>[] {
  const visits: Promise<Visit>[] = [];
  m.browser = async address => {
    visits.push(follow(m.standIn, address, change));
    return true;
  };
  return visits;
}

/** Stores a sign in that the stand-in knows, whose access token ends after the given milliseconds on the test's clock. */
export async function storeSignIn(m: Machine, endsIn: number): Promise<{ access: string; refresh: string }> {
  const tokens = m.standIn.grant();
  await storeOf(m.io).write({
    issuer: m.standIn.issuer,
    api: apiOf(m.io.env),
    scopes: ["contents:read", "offline_access"],
    refreshToken: tokens.refresh,
    accessToken: tokens.access,
    accessTokenEnds: new Date(m.clock.time + endsIn),
  });
  return tokens;
}

/** The path of the stored sign in of a machine whose XDG_CONFIG_HOME is not set. */
export const storePath = (m: Machine): string => join(m.home, ".config", "getclean", "sign-in.json");
