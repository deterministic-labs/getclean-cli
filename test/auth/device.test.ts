// The way with a code: the request, the lines, the polls, and how the wait ends.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { login } from "../../src/auth/index.js";
import { say } from "../../src/say.js";
import { machine, map, storePath, type Machine } from "./harness.js";
import { DEVICE_GRANT, USER_CODE } from "./standin.js";

const SCOPE = "contents:delete contents:model contents:fetch search:run jobs:cancel contents:read jobs:read search:read limits:read offline_access";
const s256 = (verifier: string) => createHash("sha256").update(verifier, "ascii").digest("base64url");

let m: Machine;
afterEach(async () => {
  await m?.end();
});

/** The times of each poll, in seconds after the device authorization request. */
function pollTimes(machine: Machine): number[] {
  const start = machine.standIn.at("device")[0]!.at!;
  return machine.standIn.at("token").map(poll => (poll.at! - start) / 1000);
}

describe("the way with a code", () => {
  it("asks the device address with the client, the 10 scopes, the resource and an S256 challenge", async () => {
    m = await machine({ auto: true });
    expect(await login({ deviceCode: true }, map, m.io)).toBe(0);
    const { params } = m.standIn.at("device")[0]!;
    expect(Object.keys(params).sort()).toEqual(["client_id", "code_challenge", "code_challenge_method", "resource", "scope"]);
    expect(params["client_id"]).toBe("getclean-cli");
    expect(params["scope"]).toBe(SCOPE);
    expect(params["resource"]).toBe("https://api.getclean.ai");
    expect(params["code_challenge_method"]).toBe("S256");
    const verifier = m.standIn.at("token")[0]!.params["code_verifier"]!;
    expect(s256(verifier)).toBe(params["code_challenge"]);
  });

  it("says the address and the code apart, in order, with the minutes of expires_in, and never the address with the code inside", async () => {
    m = await machine({ auto: true });
    await login({ deviceCode: true }, map, m.io);
    expect(m.lines.slice(0, 6)).toEqual([
      say(map, "device_open"),
      `  ${m.standIn.issuer}/device`,
      say(map, "device_code"),
      `  ${USER_CODE}`,
      say(map, "device_warn"),
      say(map, "device_waiting", { minutes: "10" }),
    ]);
    for (const line of m.lines) expect(line).not.toContain("user_code=");
    expect(m.opened).toHaveLength(0);
  });

  it("polls the token address first after the interval, with the device grant, the device code, the client and the verifier", async () => {
    m = await machine({ auto: true });
    m.standIn.polls = ["pending", "approve"];
    await login({ deviceCode: true }, map, m.io);
    expect(pollTimes(m)).toEqual([5, 10]);
    for (const { params } of m.standIn.at("token")) {
      expect(Object.keys(params).sort()).toEqual(["client_id", "code_verifier", "device_code", "grant_type"]);
      expect(params["grant_type"]).toBe(DEVICE_GRANT);
      expect(params["client_id"]).toBe("getclean-cli");
    }
  });

  it("goes on at authorization_pending, and adds 5 seconds to the interval for good at slow_down", async () => {
    m = await machine({ auto: true });
    m.standIn.polls = ["pending", "slow_down", "pending", "slow_down", "pending", "approve"];
    expect(await login({ deviceCode: true }, map, m.io)).toBe(0);
    expect(pollTimes(m)).toEqual([5, 10, 20, 30, 45, 60]);
  });

  it("waits 5 seconds between polls when the server names no interval", async () => {
    m = await machine({ auto: true });
    m.standIn.deviceTimes = { expires_in: 600 };
    m.standIn.polls = ["pending", "approve"];
    expect(await login({ deviceCode: true }, map, m.io)).toBe(0);
    expect(pollTimes(m)).toEqual([5, 10]);
  });

  it("says sign_in_refused and ends with 8 at access_denied", async () => {
    m = await machine({ auto: true });
    m.standIn.polls = ["pending", "access_denied"];
    expect(await login({ deviceCode: true }, map, m.io)).toBe(8);
    expect(m.lines.at(-1)).toBe(say(map, "sign_in_refused"));
    await expect(readFile(storePath(m))).rejects.toThrow();
  });

  it("says sign_in_timeout and ends with 8 at expired_token", async () => {
    m = await machine({ auto: true });
    m.standIn.polls = ["pending", "expired_token"];
    expect(await login({ deviceCode: true }, map, m.io)).toBe(8);
    expect(m.lines.at(-1)).toBe(say(map, "sign_in_timeout"));
  });

  it("says sign_in_timeout and ends with 8 when expires_in is over, and polls no more after it", async () => {
    m = await machine({ auto: true });
    m.standIn.deviceTimes = { expires_in: 22, interval: 5 };
    m.standIn.polls = ["pending"];
    expect(await login({ deviceCode: true }, map, m.io)).toBe(8);
    expect(m.lines.at(-1)).toBe(say(map, "sign_in_timeout"));
    expect(pollTimes(m)).toEqual([5, 10, 15, 20]);
  });

  it("stops at any other error of a poll, and names the case", async () => {
    m = await machine({ auto: true });
    m.standIn.polls = ["pending", { status: 400, body: { error: "invalid_client" } }, "approve"];
    expect(await login({ deviceCode: true }, map, m.io)).toBe(8);
    expect(m.standIn.at("token")).toHaveLength(2);
    expect(m.lines.at(-1)).toBe(say(map, "sign_in_failed", { address: m.standIn.origin, error: "invalid_client", status: "400" }));
  });

  it("stores the sign in and says where when the human approves", async () => {
    m = await machine({ auto: true });
    expect(await login({ deviceCode: true }, map, m.io)).toBe(0);
    const stored = JSON.parse(await readFile(storePath(m), "utf8"));
    expect(m.standIn.alive(stored.refresh_token)).toBe(true);
    expect(m.lines.at(-1)).toBe(say(map, "signed_in", { place: say(map, "place_file", { path: "~/.config/getclean/sign-in.json" }) }));
  });
});
