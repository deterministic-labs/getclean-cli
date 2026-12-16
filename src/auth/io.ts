// What the sign in needs of the machine it runs on. The command line gives the real one; a test gives its own.
export interface SignInIO {
  /** One line for standard error. */
  say(line: string): void;
  /** Starts the system's browser at an address. False if none could be started. */
  open(url: string): Promise<boolean>;
  now(): Date;
  sleep(milliseconds: number): Promise<void>;
  fetch: typeof fetch;
  env: NodeJS.ProcessEnv;
  home: string;
  /** Ends when the command is told to stop. A renewal that has sent nothing then sends nothing. */
  stop?: AbortSignal;
}
