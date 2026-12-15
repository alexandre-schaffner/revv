// A server launched by launchd or a GUI inherits a sanitized PATH that omits
// where CLIs actually live (nvm, Homebrew on Apple Silicon, npm global
// prefixes, app-managed bin dirs). Every agent probe and spawn therefore runs
// against the user's *login-shell* PATH, merged onto the process PATH, so
// detection matches what the user sees in a terminal. The login-shell lookup
// can take seconds, so it is cached with a short TTL and refreshed in the
// background once stale; only a cold or invalidated cache waits for it.
//
// When no shell answers (a broken profile, a shell that hangs), launchd's own
// PATH stands in, and the directories the agents' official installers and
// Homebrew write to are always appended when they exist, so a CLI installed
// the standard way is found whatever the shell config says.

import { execFile, execFileSync, spawn } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { ACP_AGENTS } from "@revv/shared";

const execFileAsync = promisify(execFile);

/** TTL for the cached login-shell PATH (and the agents' cached auth probes). */
export const HOST_PROBE_TTL_MS = 5 * 60 * 1000;

let cachedPath: { value: string; expiresAt: number } | null = null;

/** Directories an in-app agent install wrote to, searched before the user's PATH. */
const installedBinDirs: string[] = [];

/**
 * Put the directories an agent's official installer writes to on the agent
 * PATH, so the next probe finds the binary before the user's shell config is
 * re-sourced. Drops the cached PATH.
 */
export function addInstalledBinDirs(dirs: readonly string[]): void {
  const added = dirs.filter((dir) => existsSync(dir) && !installedBinDirs.includes(dir));
  installedBinDirs.unshift(...added);
  cachedPath = null;
}

export function invalidateUserPath(): void {
  cachedPath = null;
}

let refreshing: Promise<void> | null = null;

/**
 * The PATH every agent probe and spawn uses (see the module header). A stale
 * value is returned as is while a background refresh replaces it.
 */
export function resolveUserPath(): string {
  if (cachedPath) {
    if (Date.now() >= cachedPath.expiresAt) void refreshUserPath();
    return cachedPath.value;
  }
  return storeUserPath(loginShellPathSync());
}

/** Read the login shell's PATH without blocking; boot calls it so no request pays for it. */
export function refreshUserPath(): Promise<void> {
  refreshing ??= loginShellPathAsync()
    .then((login) => void storeUserPath(login))
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

/**
 * Directories CLIs are installed to by the agents' official installers
 * (`~/.local/bin`, `~/.opencode/bin`, …), Homebrew and bun, that exist on this
 * machine. Appended to every agent PATH, after the user's own.
 */
export function knownCliDirs(home: string = homedir()): string[] {
  const dirs = [
    ...ACP_AGENTS.flatMap((agent) => agent.cli.installBinDirs.map((dir) => join(home, dir))),
    join(home, ".bun", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  return Array.from(new Set(dirs)).filter((dir) => existsSync(dir));
}

function storeUserPath(login: string | null): string {
  const base = process.env.PATH ?? "";
  const value = Array.from(
    new Set(
      [
        ...installedBinDirs,
        ...base.split(":"),
        ...(login?.split(":") ?? []),
        ...knownCliDirs(),
      ].filter(Boolean),
    ),
  ).join(":");
  cachedPath = { value, expiresAt: Date.now() + HOST_PROBE_TTL_MS };
  return value;
}

/**
 * The shells to ask for the login PATH, in order: `$SHELL`, the account's
 * login shell (a server launched by launchd may have no `$SHELL`), then zsh,
 * macOS' default.
 */
function loginShells(): string[] {
  let accountShell: string | undefined;
  try {
    accountShell = userInfo().shell ?? undefined;
  } catch {
    accountShell = undefined;
  }
  return Array.from(
    new Set([process.env.SHELL, accountShell, "/bin/zsh"].filter((s): s is string => !!s)),
  ).filter((shell) => isExecutableFile(shell));
}

/**
 * How to print a login shell's PATH. fish stores `$PATH` as a list, so it
 * needs `string join`; POSIX shells get `printf`. `-lic`: login +
 * interactive, so PATH set in either profile or rc is sourced. argv form: a
 * shell path with spaces or metacharacters must not be re-parsed.
 */
function loginShellArgs(shell: string): string[] {
  const isFish = /(^|\/)fish$/.test(shell);
  return ["-lic", isFish ? "string join : $PATH" : 'printf %s "$PATH"'];
}

const LOGIN_SHELL_TIMEOUT_MS = 4000;
const LAUNCHCTL_TIMEOUT_MS = 2000;

const nonEmpty = (out: string): string | null => (out.trim().length > 0 ? out.trim() : null);

/** launchd's PATH, the fallback when no login shell answers (macOS only). */
function launchctlPathSync(): string | null {
  if (process.platform !== "darwin") return null;
  try {
    return nonEmpty(
      execFileSync("/bin/launchctl", ["getenv", "PATH"], {
        encoding: "utf-8",
        timeout: LAUNCHCTL_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
  } catch {
    return null;
  }
}

function loginShellPathSync(): string | null {
  for (const shell of loginShells()) {
    try {
      const path = nonEmpty(
        execFileSync(shell, loginShellArgs(shell), {
          encoding: "utf-8",
          timeout: LOGIN_SHELL_TIMEOUT_MS,
          stdio: ["ignore", "pipe", "ignore"],
        }),
      );
      if (path) return path;
    } catch {
      // A broken or hanging profile: try the next shell.
    }
  }
  return launchctlPathSync();
}

async function loginShellPathAsync(): Promise<string | null> {
  for (const shell of loginShells()) {
    try {
      const pending = execFileAsync(shell, loginShellArgs(shell), {
        encoding: "utf-8",
        timeout: LOGIN_SHELL_TIMEOUT_MS,
      });
      pending.child.stdin?.end();
      const path = nonEmpty((await pending).stdout);
      if (path) return path;
    } catch {
      // A broken or hanging profile: try the next shell.
    }
  }
  return launchctlPathSync();
}

/** Where `command` would be looked up on `path`, in order. */
function candidatesFor(command: string, path: string): string[] {
  return isAbsolute(command)
    ? [command]
    : path
        .split(delimiter)
        .filter(Boolean)
        .map((dir) => join(dir, command));
}

function isExecutableFile(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK);
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/** Absolute path of `command` on the user's PATH, else null: what `which` answers. */
export function resolveCommandPath(command: string): string | null {
  return candidatesFor(command, resolveUserPath()).find(isExecutableFile) ?? null;
}

export function isCommandOnPath(command: string): boolean {
  return resolveCommandPath(command) !== null;
}

export function executableExists(command: string, path: string): boolean {
  return candidatesFor(command, path).some(isExecutableFile);
}

export function hostEnv(
  inherited: Readonly<Record<string, string | undefined>> = process.env,
  path: string = resolveUserPath(),
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(inherited)) {
    if (value !== undefined) env[key] = value;
  }
  env.PATH = path;
  return env;
}

/**
 * How a short CLI command ended: it exited (with its output), it couldn't be
 * started, or it ran past its deadline. Status probes tell these apart, so a
 * CLI that is missing or slow is never read as "signed out".
 */
export type CommandOutcome =
  | {
      readonly kind: "exited";
      readonly code: number;
      readonly stdout: string;
      readonly stderr: string;
    }
  | { readonly kind: "spawn-failed"; readonly message: string }
  | { readonly kind: "timed-out" };

const MAX_COMMAND_OUTPUT = 256 * 1024;

/** Run `command` to the end with stdin closed, killing it after `timeoutMs`. */
export function runCommand(
  command: string,
  args: readonly string[],
  options: {
    readonly env: Record<string, string>;
    readonly timeoutMs: number;
    readonly cwd?: string;
  },
): Promise<CommandOutcome> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const settle = (outcome: CommandOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const child = spawn(command, [...args], {
      env: options.env,
      cwd: options.cwd ?? homedir(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      settle({ kind: "timed-out" });
    }, options.timeoutMs);
    child.stdout?.setEncoding("utf-8").on("data", (chunk: string) => {
      if (stdout.length < MAX_COMMAND_OUTPUT) stdout += chunk;
    });
    child.stderr?.setEncoding("utf-8").on("data", (chunk: string) => {
      if (stderr.length < MAX_COMMAND_OUTPUT) stderr += chunk;
    });
    child.on("error", (err) => settle({ kind: "spawn-failed", message: err.message }));
    child.on("close", (code, signal) =>
      settle({ kind: "exited", code: code ?? (signal ? 128 : 1), stdout, stderr }),
    );
  });
}

/** Text that a vendor CLI's status command prints when nobody is signed in. */
const SIGNED_OUT_TEXT =
  /not (?:currently )?(?:authenticated|logged in|signed in)|login required|logged out|no (?:active )?(?:session|credentials)/i;

/**
 * A vendor status command's answer: signed in only when it exits 0 without
 * saying otherwise, signed out only when it says so, and unknown for anything
 * else (a crash, a timeout, a CLI that can't start), so the user is never sent
 * to sign in again by a probe that merely failed.
 */
export function classifyStatusOutcome(
  outcome: CommandOutcome,
): "signed-in" | "signed-out" | "unknown" {
  if (outcome.kind !== "exited") return "unknown";
  const text = `${outcome.stdout}\n${outcome.stderr}`;
  if (SIGNED_OUT_TEXT.test(text)) return "signed-out";
  return outcome.code === 0 ? "signed-in" : "unknown";
}
