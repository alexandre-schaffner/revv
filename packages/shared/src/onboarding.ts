/**
 * SSE frames while the server runs an agent's official install script. The
 * stream closes after `done`; on failure the message lives in `error`.
 */
export type InstallEvent =
  | { type: "log"; line: string }
  | { type: "done"; success: boolean; error?: string };

/**
 * How a sign-in reaches the user. `browser` opens the vendor's page, which
 * calls back to the CLI on this machine; `device-code` shows a code to enter
 * on the vendor's page, for when that callback can't work.
 */
export type LoginMethod = "browser" | "device-code";

/**
 * A way to finish a `browser` sign-in when its callback doesn't come back:
 * paste the code a vendor page shows, or start over with a device code.
 */
export type LoginFallback = { kind: "paste-code"; url: string } | { kind: "device-code" } | null;

/** What the user has to do right now to finish signing in. */
export type LoginInteraction =
  | { kind: "browser"; url: string; fallback: LoginFallback }
  | { kind: "device-code"; url: string; userCode: string }
  /** The CLI runs in a terminal the user types into; `url` is its sign-in link once printed. */
  | { kind: "terminal"; url: string | null };

/**
 * SSE frames while the server signs the user in to an agent with the agent's
 * own CLI. A flow goes `starting` → `interaction` (what to do, possibly
 * updated) → `verifying` → `done`. `data` is raw output, only for a
 * `terminal` interaction. The stream closes after `done`, whose `success`
 * reflects a fresh auth re-check; on failure the message lives in `error`.
 */
export type LoginEvent =
  | { type: "phase"; phase: "starting" | "verifying" }
  | { type: "interaction"; interaction: LoginInteraction }
  | { type: "data"; chunk: string }
  | { type: "done"; success: boolean; error?: string };

/** Answer to a line of input sent to a sign-in (a pasted code, keystrokes). */
export interface LoginInputResult {
  readonly ok: boolean;
  /** Why the input was refused, for the user. */
  readonly error?: string;
}
