// Where a sign in is kept on this machine. Today that is a file that only its owner can read. storeOf is the one place where a store is chosen.
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, type FileHandle } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { say } from "../say.js";
import type { CommandMap } from "../types.js";
import type { SignInIO } from "./io.js";
import { isObject } from "./server.js";

export interface StoredSignIn {
  /** The sign in server that gave the tokens. The refresh token is sent to it alone. */
  issuer: string;
  /** The API's address. The access token is sent to it alone. */
  api: string;
  /** The scopes that the token answer named. */
  scopes: string[];
  refreshToken: string;
  accessToken: string;
  /** When the access token ends. */
  accessTokenEnds: Date;
}

export interface SecretStore {
  /** Where the sign in is kept, in the words that the sentence signed_in takes. */
  place(map: CommandMap): string;
  /** The stored sign in, or undefined if none is stored or what is stored cannot be read as one. */
  read(): Promise<StoredSignIn | undefined>;
  /** Replaces what is stored, whole. */
  write(signIn: StoredSignIn): Promise<void>;
  /** Removes what is stored. That nothing is stored is no fault. */
  remove(): Promise<void>;
}

/**
 * getclean's folder of settings: $XDG_CONFIG_HOME/getclean, by default ~/.config/getclean.
 * By the XDG Base Directory Specification, an empty value and a relative path count as no value.
 */
export function configFolder(env: NodeJS.ProcessEnv, home: string): string {
  const base = env["XDG_CONFIG_HOME"];
  return join(base && isAbsolute(base) ? base : join(home, ".config"), "getclean");
}

/** The lock of a renewal: a file beside the store. */
export const lockOf = (io: SignInIO): string => join(configFolder(io.env, io.home), "sign-in.lock");

/** The store in force. This is the one place where a store is chosen. */
export const storeOf = (io: SignInIO): SecretStore => fileStore(configFolder(io.env, io.home), io.home);

/** The path as a human writes it, with the home folder as ~, on a system whose paths use "/". */
const shown = (file: string, home: string): string => (home !== "" && file.startsWith(`${home}/`) ? `~/${file.slice(home.length + 1)}` : file);

const VERSION = 1;

const fileText = (signIn: StoredSignIn): string =>
  `${JSON.stringify(
    {
      version: VERSION,
      issuer: signIn.issuer,
      api: signIn.api,
      scopes: signIn.scopes,
      refresh_token: signIn.refreshToken,
      access_token: signIn.accessToken,
      access_token_ends: signIn.accessTokenEnds.toISOString(),
    },
    null,
    2,
  )}\n`;

function fromFileText(text: string): StoredSignIn | undefined {
  let record: unknown;
  try {
    record = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(record) || record["version"] !== VERSION) return undefined;
  const { issuer, api, scopes, refresh_token: refreshToken, access_token: accessToken, access_token_ends: ends } = record;
  if (typeof issuer !== "string" || typeof api !== "string" || typeof refreshToken !== "string" || typeof accessToken !== "string") return undefined;
  if (!Array.isArray(scopes) || !scopes.every(scope => typeof scope === "string") || typeof ends !== "string") return undefined;
  const accessTokenEnds = new Date(ends);
  if (Number.isNaN(accessTokenEnds.getTime())) return undefined;
  return { issuer, api, scopes, refreshToken, accessToken, accessTokenEnds };
}

/** Makes the rename itself last through a crash of the machine. Where a system does not let a folder be synced, the file's own sync stands alone. */
async function syncFolder(folder: string): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(folder, "r");
    await handle.sync();
  } catch {
    // The file itself was synced before the rename.
  } finally {
    await handle?.close();
  }
}

/** The sign in as the file sign-in.json: mode 0600, in a folder made with mode 0700, and replaced whole in one step by a rename. */
export function fileStore(folder: string, home: string): SecretStore {
  const file = join(folder, "sign-in.json");
  return {
    place: map => say(map, "place_file", { path: shown(file, home) }),
    async read() {
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
      return fromFileText(text);
    },
    async write(signIn) {
      // A folder that is made gets mode 0700. One that exists keeps its mode, as the XDG specification asks: the file's own mode keeps it to its owner.
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const temporary = join(folder, `.sign-in.${randomUUID()}.json`);
      try {
        const handle = await open(temporary, "wx", 0o600);
        try {
          await handle.writeFile(fileText(signIn));
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(temporary, file);
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
      await syncFolder(folder);
    },
    async remove() {
      await rm(file, { force: true });
      // A write that was stopped can have left its temporary file, which holds the same tokens. No copy stays.
      for (const name of await readdir(folder).catch(() => [] as string[])) {
        if (/^\.sign-in\.[0-9a-f-]+\.json$/.test(name)) await rm(join(folder, name), { force: true });
      }
    },
  };
}
