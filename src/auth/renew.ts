// The stored sign in that each command uses: its access token while it lives, renewed under one lock when it has to be.
// The sign in server replaces the refresh token at each use and ends the whole sign in if a replaced one comes back (RFC 9700, 4.14.2),
// so 2 commands at once must never both send the same refresh token.
import { CLIENT_ID, MARGIN_SECONDS, apiOf, issuerOf } from "./config.js";
import { SignInEnded, SignInStopped } from "./errors.js";
import type { SignInIO } from "./io.js";
import { LOCK_TIMES, withLock, type LockTimes } from "./lock.js";
import { ask, errorOf, readMetadata, tokensOf, unusable } from "./server.js";
import { lockOf, storeOf, type SecretStore, type StoredSignIn } from "./store.js";

export interface SignIn {
  /** The access token: the stored one while it lives for more than 60 seconds, else a renewed one. */
  token(): Promise<string>;
  /** A renewed access token, for a command whose token the API refused. */
  renew(): Promise<string>;
  /**
   * Ends when no renewal of this sign in has a request under way. A renewal whose request has gone out has to store what
   * the server gives: the server has replaced the refresh token, and the one in the store is spent.
   */
  settled(): Promise<void>;
}

/** The lock was taken over by another process while this one stood still. */
class LostLock extends Error {}

/** A sign in, from what was read of its store. The lock is a file beside the store. */
export function signInFrom(io: SignInIO, store: SecretStore, lock: string, first: StoredSignIn, times: LockTimes = LOCK_TIMES): SignIn {
  let known = first;
  const lives = (signIn: StoredSignIn) => signIn.accessTokenEnds.getTime() - io.now().getTime() > MARGIN_SECONDS * 1000;

  /** The request of a renewal that has gone out, until its answer is stored or it has failed. */
  let sending: Promise<void> | undefined;

  const underLock = (always: boolean) =>
    withLock(
      lock,
      async held => {
        // Read again inside the lock: another command may have renewed while this one waited for it.
        const current = await store.read();
        if (current === undefined || current.issuer !== known.issuer || current.api !== known.api) throw new SignInEnded("sign_in_ended");
        if (lives(current) && (!always || current.refreshToken !== known.refreshToken)) {
          // Its token is used, and nothing is sent.
          known = current;
          return current.accessToken;
        }
        const { token_endpoint: address } = await readMetadata(io, current.issuer, ["token_endpoint"]);
        // This process can have stood still since it took the lock, and another can have taken the lock over and renewed.
        // Then the refresh token that was read is spent. It is not sent, and the store is read again under a new lock.
        if (!(await held())) throw new LostLock();
        // A command that was told to stop sends nothing more.
        if (io.stop?.aborted) throw new SignInStopped("stopped");
        const exchange = async (): Promise<string> => {
          const answer = await ask(io, address, { grant_type: "refresh_token", refresh_token: current.refreshToken, client_id: CLIENT_ID });
          if (errorOf(answer) === "invalid_grant") {
            await store.remove();
            throw new SignInEnded("sign_in_ended");
          }
          const tokens = answer.status === 200 ? tokensOf(answer.body) : undefined;
          if (tokens === undefined) throw unusable(answer);
          const next: StoredSignIn = {
            ...current,
            // A server that sends no new refresh token keeps the one it had. RFC 6749, 6.
            refreshToken: tokens.refreshToken ?? current.refreshToken,
            accessToken: tokens.accessToken,
            accessTokenEnds: new Date(io.now().getTime() + tokens.seconds * 1000),
            scopes: tokens.scope === undefined ? current.scopes : tokens.scope.split(" ").filter(scope => scope !== ""),
          };
          // The new refresh token is kept before the new access token is used: the old one is spent. It is written also
          // if the lock was lost in the meantime: a process that took the lock over and has not sent yet then reads the
          // new token, and the sign in lives. If that process has sent the spent one, the sign in is ended either way.
          await store.write(next);
          known = next;
          return next.accessToken;
        };
        const going = exchange();
        sending = going.then(() => undefined, () => undefined);
        try {
          return await going;
        } finally {
          sending = undefined;
        }
      },
      times,
      io.stop,
    );

  const renewal = async (always: boolean): Promise<string> => {
    for (;;) {
      try {
        return await underLock(always);
      } catch (error) {
        if (!(error instanceof LostLock)) throw error;
      }
    }
  };

  return {
    token: async () => (lives(known) ? known.accessToken : renewal(false)),
    renew: () => renewal(true),
    settled: () => sending ?? Promise.resolve(),
  };
}

/** The stored sign in for the pair of issuer and API address in force, or undefined if none is stored for it. */
export async function storedSignIn(io: SignInIO): Promise<SignIn | undefined> {
  const store = storeOf(io);
  const found = await store.read();
  if (found === undefined || found.issuer !== issuerOf(io.env) || found.api !== apiOf(io.env)) return undefined;
  return signInFrom(io, store, lockOf(io), found);
}
