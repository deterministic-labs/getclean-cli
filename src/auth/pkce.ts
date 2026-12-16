// The values of one sign in that are made here: the PKCE verifier and its challenge (RFC 7636), and the state (RFC 8252, 8.9).
import { createHash, randomBytes } from "node:crypto";

/** 32 random bytes in base64url: 43 characters, as RFC 7636, 4.1 recommends. It goes to the token address alone. */
export const newVerifier = (): string => randomBytes(32).toString("base64url");

/** BASE64URL-ENCODE(SHA256(ASCII(code_verifier))), the method S256 of RFC 7636, 4.2. */
export const challengeOf = (verifier: string): string => createHash("sha256").update(verifier, "ascii").digest("base64url");

/** 256 random bits in base64url: more than the 128 that a state needs. */
export const newState = (): string => randomBytes(32).toString("base64url");
