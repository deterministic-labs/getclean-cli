// getclean logout: the end of the sign in at the sign in server, and on this machine.
import { access, mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { logout } from "../../src/auth/index.js";
import { storeOf } from "../../src/auth/store.js";
import { say } from "../../src/say.js";
import { machine, map, storePath, storeSignIn, type Machine } from "./harness.js";
import { StandIn } from "./standin.js";
import { routedFetch } from "./route.js";

let m: Machine;
const others: StandIn[] = [];
afterEach(async () => {
  await m?.end();
  for (const other of others.splice(0)) await other.close();
});

const exists = (path: string) => access(path).then(() => true, () => false);

describe("getclean logout", () => {
  it("says no_sign_in and ends with 0 when nothing is stored, and sends nothing", async () => {
    m = await machine();
    expect(await logout(map, m.io)).toBe(0);
    expect(m.lines).toEqual([say(map, "no_sign_in")]);
    expect(m.standIn.seen).toHaveLength(0);
  });

  it("sends the refresh token to the revocation address with token_type_hint and the client, removes the store, says signed_out and ends with 0", async () => {
    m = await machine();
    const { refresh } = await storeSignIn(m, 900_000);
    expect(await logout(map, m.io)).toBe(0);
    const revocations = m.standIn.at("revoke");
    expect(revocations).toHaveLength(1);
    expect(revocations[0]!.params).toEqual({ token: refresh, token_type_hint: "refresh_token", client_id: "getclean-cli" });
    expect(m.standIn.alive(refresh)).toBe(false);
    expect(await exists(storePath(m))).toBe(false);
    expect(m.lines).toEqual([say(map, "signed_out")]);
  });

  it("removes the store all the same, says signed_out_here and ends with 1 when the sign in server gives no answer", async () => {
    m = await machine();
    await storeSignIn(m, 900_000);
    m.standIn.hangUp.add("revoke");
    expect(await logout(map, m.io)).toBe(1);
    expect(await exists(storePath(m))).toBe(false);
    expect(m.lines).toEqual([say(map, "signed_out_here")]);
  });

  it("removes the store all the same, says which status the sign in server answered with, and ends with 1", async () => {
    m = await machine();
    await storeSignIn(m, 900_000);
    m.standIn.answerWith.set("revoke", { status: 503 });
    expect(await logout(map, m.io)).toBe(1);
    expect(await exists(storePath(m))).toBe(false);
    expect(m.lines).toEqual([say(map, "signed_out_status", { status: "503" })]);
  });

  it("removes also a file that a stopped write of the store left behind, so that no copy of a token stays", async () => {
    m = await machine();
    await storeSignIn(m, 900_000);
    const left = `${dirname(storePath(m))}/.sign-in.0b8e5a1c-0d3f-4c55-9a51-6f2f8c0f7d11.json`;
    const other = `${dirname(storePath(m))}/keys.env`;
    await writeFile(left, '{"refresh_token": "a-token-that-was-left"}', { mode: 0o600 });
    await writeFile(other, "not the command line's", { mode: 0o600 });
    expect(await logout(map, m.io)).toBe(0);
    expect(await exists(left)).toBe(false);
    expect(await exists(other)).toBe(true);
  });

  it("removes the store all the same when the metadata cannot be read, and sends the refresh token nowhere", async () => {
    m = await machine();
    await storeSignIn(m, 900_000);
    m.standIn.metadata = { ...m.standIn.metadata, issuer: `${m.standIn.issuer}x` };
    expect(await logout(map, m.io)).toBe(1);
    expect(m.standIn.at("revoke")).toHaveLength(0);
    expect(await exists(storePath(m))).toBe(false);
    expect(m.lines).toEqual([say(map, "signed_out_here")]);
  });

  it("sends the refresh token to the sign in server that gave it, and to no other", async () => {
    m = await machine();
    const { refresh } = await storeSignIn(m, 900_000);
    const other = await StandIn.start("https://other.example.invalid/realms/labs");
    others.push(other);
    m.standIn.fetch = routedFetch({ [m.standIn.origin]: m.standIn.local, [other.origin]: other.local });
    m.io.env = { GETCLEAN_AUTH_ISSUER: other.issuer };
    expect(await logout(map, m.io)).toBe(0);
    expect(m.standIn.at("revoke")[0]!.params["token"]).toBe(refresh);
    expect(other.seen).toHaveLength(0);
  });

  it("removes a store that cannot be read as a sign in, and says no_sign_in", async () => {
    m = await machine();
    await mkdir(dirname(storePath(m)), { recursive: true });
    await writeFile(storePath(m), "{ not a sign in");
    expect(await logout(map, m.io)).toBe(0);
    expect(await exists(storePath(m))).toBe(false);
    expect(m.lines).toEqual([say(map, "no_sign_in")]);
    expect(await storeOf(m.io).read()).toBeUndefined();
  });
});
