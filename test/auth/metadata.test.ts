// The sign in server is found through its metadata alone, and the values that the sign in makes for itself.
import { readdir, readFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_ISSUER } from "../../src/auth/config.js";
import { login } from "../../src/auth/index.js";
import { challengeOf, newState, newVerifier } from "../../src/auth/pkce.js";
import { metadataAddress } from "../../src/auth/server.js";
import { say } from "../../src/say.js";
import { approvingBrowser, machine, map, type Machine } from "./harness.js";

let m: Machine;
afterEach(async () => {
  await m?.end();
});

describe("the metadata", () => {
  it("is read at the address that RFC 8414 gives for the issuer", () => {
    expect(metadataAddress("https://auth.deterministiclabs.ai/realms/labs")).toBe("https://auth.deterministiclabs.ai/.well-known/oauth-authorization-server/realms/labs");
    expect(metadataAddress("https://example.com")).toBe("https://example.com/.well-known/oauth-authorization-server");
    expect(metadataAddress("https://example.com/issuer1/")).toBe("https://example.com/.well-known/oauth-authorization-server/issuer1");
  });

  it("is read first, from the default issuer when GETCLEAN_AUTH_ISSUER is not set", async () => {
    m = await machine({ auto: true, issuer: DEFAULT_ISSUER, env: {} });
    expect(await login({ deviceCode: true }, map, m.io)).toBe(0);
    expect(m.standIn.seen[0]).toMatchObject({ endpoint: "metadata", method: "GET", path: "/.well-known/oauth-authorization-server/realms/labs" });
  });

  it("stops the command when it names an issuer that differs by one letter, and nothing more is sent", async () => {
    m = await machine();
    const other = m.standIn.issuer.replace("labs", "labz");
    m.standIn.metadata = { ...m.standIn.metadata, issuer: other };
    expect(await login({ deviceCode: false }, map, m.io)).toBe(1);
    expect(m.lines).toEqual([say(map, "sign_in_bad_metadata", { address: m.standIn.origin, issuer: other })]);
    expect(m.standIn.seen.map(each => each.endpoint)).toEqual(["metadata"]);
    expect(m.opened).toHaveLength(0);
  });

  it("stops the command when it lacks an address that the way needs, or names one that is not https", async () => {
    m = await machine({ auto: true });
    const { device_authorization_endpoint: _device, ...withoutDevice } = m.standIn.metadata;
    m.standIn.metadata = withoutDevice;
    expect(await login({ deviceCode: true }, map, m.io)).toBe(1);
    m.standIn.metadata = { ...withoutDevice, token_endpoint: `http://${new URL(m.standIn.issuer).host}/token` };
    expect(await login({ deviceCode: false }, map, m.io)).toBe(1);
    expect(m.lines).toEqual([say(map, "sign_in_bad_metadata", { address: m.standIn.origin }), say(map, "sign_in_bad_metadata", { address: m.standIn.origin })]);
    expect(m.standIn.seen.map(each => each.endpoint)).toEqual(["metadata", "metadata"]);
  });

  it("stops the browser's way when the server does not say that it names itself in its answers, and leaves the way with a code open", async () => {
    m = await machine({ auto: true });
    const { authorization_response_iss_parameter_supported: _names, ...silent } = m.standIn.metadata;
    m.standIn.metadata = silent;
    expect(await login({ deviceCode: false }, map, m.io)).toBe(1);
    expect(m.lines).toEqual([say(map, "sign_in_bad_metadata", { address: m.standIn.origin })]);
    expect(m.opened).toHaveLength(0);
    expect(await login({ deviceCode: true }, map, m.io)).toBe(0);
  });

  it("gives every address of the sign in server, wherever the server puts it", async () => {
    m = await machine();
    approvingBrowser(m);
    expect(await login({ deviceCode: false }, map, m.io)).toBe(0);
    // The stand-in's addresses stand at paths of its own, and each was found.
    expect(m.standIn.seen.map(each => `${each.endpoint} ${each.path}`)).toEqual([
      "metadata /.well-known/oauth-authorization-server/realms/labs",
      "authorize /realms/labs/sign/in-here",
      "token /realms/labs/tokens-here",
    ]);
  });

  it("is the only place of an address: the code holds none of the sign in server's addresses", async () => {
    const folder = new URL("../../src/auth/", import.meta.url);
    const texts = await Promise.all((await readdir(folder)).map(name => readFile(new URL(name, folder), "utf8")));
    const addresses = new Set(texts.flatMap(text => [...text.matchAll(/https?:\/\/[^\s"'`]+/g)].map(found => found[0])));
    // The issuer is a name of the contract, and the loopback address is the command line's own. The API's address,
    // the third that the sign in uses, stands once for the whole command line, in src/address.ts.
    expect([...addresses].sort()).toEqual(["http://127.0.0.1:${port.port}/callback", "https://auth.deterministiclabs.ai/realms/labs"]);
    expect(await readFile(new URL("../../src/address.ts", import.meta.url), "utf8")).toContain('export const API = "https://api.getclean.ai";');
    for (const text of texts) expect(text).not.toMatch(/openid-connect|\/protocol\/|\/token\b|\/revoke|\/auth\/device/);
  });
});

describe("the issuer in force", () => {
  it("has to be an https address without a query or a fragment, else the command stops before any request", async () => {
    m = await machine();
    for (const issuer of ["http://auth.example.invalid/realms/labs", "https://auth.example.invalid/realms/labs?x=1", "https://auth.example.invalid/realms/labs#x", "not an address"]) {
      m.io.env = { GETCLEAN_AUTH_ISSUER: issuer };
      expect(await login({ deviceCode: false }, map, m.io)).toBe(2);
      expect(m.lines.at(-1)).toBe(say(map, "sign_in_bad_issuer", { issuer }));
    }
    expect(m.standIn.seen).toHaveLength(0);
  });
});

describe("the values that the sign in makes", () => {
  it("makes the challenge of RFC 7636's own example", () => {
    expect(challengeOf("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("makes a verifier of 43 unreserved characters and a state of 256 bits, new each time", () => {
    const verifiers = new Set(Array.from({ length: 100 }, newVerifier));
    expect(verifiers.size).toBe(100);
    for (const verifier of verifiers) expect(verifier).toMatch(/^[A-Za-z0-9\-._~]{43}$/);
    const state = newState();
    expect(Buffer.from(state, "base64url")).toHaveLength(32);
    expect(newState()).not.toBe(state);
  });
});
