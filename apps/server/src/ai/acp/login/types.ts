import type { LoginInteraction, LoginMethod } from "@revv/shared";

/**
 * One sign-in in progress, as a driver sees it. The service that owns the job
 * (`services/AgentLogin.ts`) turns these calls into the SSE frames the web
 * renders, so a driver never deals with transport.
 */
export interface LoginSession {
  readonly method: LoginMethod;
  /** Aborted when the user cancels, the sign-in times out, or a new one replaces it. */
  readonly signal: AbortSignal;
  /** Tell the user what to do next; a later call replaces the earlier one. */
  readonly interact: (interaction: LoginInteraction) => void;
  /** Raw terminal output, for a driver that runs its CLI in a PTY. */
  readonly output: (chunk: string) => void;
  /**
   * Handle what the user sends (a pasted code, keystrokes). The handler
   * answers an error for the user, or null when it took the input.
   */
  readonly acceptInput: (handler: (data: string) => string | null) => void;
  /** The CLI has what it needs and is finishing (it got a code, the browser called back). */
  readonly verifying: () => void;
}

/** The vendor CLI a driver signs in with, in the environment the agent runs in. */
export interface LoginTarget {
  readonly bin: string;
  readonly env: Record<string, string>;
}

/**
 * How Revv signs the user in to one agent: always the vendor's own CLI, which
 * keeps owning the credentials; Revv never reads or stores them.
 */
export interface AgentLogin {
  /** The methods offered, the first being the default. */
  readonly methods: readonly LoginMethod[];
  /**
   * Resolves once the CLI says the sign-in finished; rejects with a
   * `LoginFailure` whose message is written for the user.
   */
  readonly run: (session: LoginSession, target: LoginTarget) => Promise<void>;
}

/** A sign-in that failed, with a message written for the user. */
export class LoginFailure extends Error {
  override readonly name = "LoginFailure";
}

/** Rejects with `signal`'s reason once it aborts. */
export function abortion(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const fail = (): void => reject(signal.reason ?? new Error("aborted"));
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
}
