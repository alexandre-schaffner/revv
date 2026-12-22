import { execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { clampThinkingEffort, type ThinkingEffort } from "@revv/shared";
import { serverEnv } from "../../../config";
import {
  type CommandOutcome,
  HOST_PROBE_TTL_MS,
  hostEnv,
  resolveCommandPath,
  runCommand,
} from "../host";
import { claudeLogin } from "../login/claude";
import { ensureClaudeConfigDir, resolveClaudeConfigDir } from "./claude-config";
import { staticModels } from "./static-models";
import {
  type AgentAdapter,
  type AgentAuthStatus,
  type AgentProcessPurpose,
  firstAuthMethod,
  NOT_SIGNED_IN,
  SIGNED_OUT,
} from "./types";

const execFileAsync = promisify(execFile);

// Revv tier → `CLAUDE_CODE_EFFORT_LEVEL`. Effort controls adaptive reasoning on
// every model Revv offers (`MAX_THINKING_TOKENS` only applies to a fixed
// budget). `ultrathink` is a prompt keyword, not a level, so a stale persisted
// value lands on the deepest real tier.
const CLAUDE_EFFORT_LEVEL: Record<ThinkingEffort, string> = {
  ultra: "max",
  low: "low",
  medium: "medium",
  high: "high",
  "extra-high": "xhigh",
  max: "max",
  ultrathink: "max",
};

function bin(): string | null {
  const pinned = serverEnv.claudeBin;
  return (pinned && existsSync(pinned) ? pinned : null) ?? resolveCommandPath("claude");
}

function apiCredentialsConfigured(): boolean {
  return !!(process.env.ANTHROPIC_API_KEY?.trim() || process.env.ANTHROPIC_AUTH_TOKEN?.trim());
}

type SubscriptionState = "signed-in" | "signed-out" | "unknown";

let subscriptionProbe: { value: SubscriptionState; expiresAt: number } | null = null;

const STATUS_TIMEOUT_MS = 10_000;

/**
 * Claude's own `auth status`, run in the config dir the agent spawns with
 * (the Keychain item is scoped per dir). Credential artifacts alone are not
 * enough: logout can leave files and Keychain records behind while launches
 * fail with "Authentication required".
 */
function subscriptionStatusCommand() {
  const env = claudeProcessEnv(hostEnv(), "status", { subscriptionVerified: false });
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  return { file: bin(), args: ["auth", "status", "--json"], env };
}

/**
 * `claude auth status --json`'s answer. Signed in on a clean exit whose JSON
 * doesn't say otherwise; signed out only when the CLI says so (`loggedIn:
 * false`, or "not logged in" text); anything else (no CLI, a timeout, a crash)
 * is unknown, which never sends the user to sign in again.
 */
export function classifyClaudeStatus(outcome: CommandOutcome): SubscriptionState {
  if (outcome.kind !== "exited") return "unknown";
  const out = outcome.stdout.trim();
  let loggedIn: unknown;
  try {
    loggedIn = out ? (JSON.parse(out) as { loggedIn?: unknown }).loggedIn : undefined;
  } catch {
    loggedIn = undefined;
  }
  if (loggedIn === false) return "signed-out";
  if (outcome.code === 0) return loggedIn === true || out === "" ? "signed-in" : "unknown";
  return /not (?:logged|signed) in|login required|authentication required/i.test(
    `${outcome.stdout}\n${outcome.stderr}`,
  )
    ? "signed-out"
    : "unknown";
}

function recordSubscription(value: SubscriptionState): SubscriptionState {
  subscriptionProbe = { value, expiresAt: Date.now() + HOST_PROBE_TTL_MS };
  return value;
}

async function probeSubscription(): Promise<SubscriptionState> {
  const { file, args, env } = subscriptionStatusCommand();
  if (!file) return recordSubscription("unknown");
  return recordSubscription(
    classifyClaudeStatus(await runCommand(file, args, { env, timeoutMs: STATUS_TIMEOUT_MS })),
  );
}

/**
 * The last probe while it is fresh. `processEnv` and `hasCredentialsWithoutCli`
 * answer synchronously (the spawn env is built synchronously, and "installed"
 * is read by synchronous callers), so a stale or cold cache probes here with
 * `spawnSync`; `authStatus` refreshes the cache without blocking.
 */
function subscriptionVerifiedCached(): boolean {
  if (subscriptionProbe && Date.now() < subscriptionProbe.expiresAt) {
    return subscriptionProbe.value === "signed-in";
  }
  const { file, args, env } = subscriptionStatusCommand();
  if (!file) return recordSubscription("unknown") === "signed-in";
  const result = spawnSync(file, args, {
    encoding: "utf-8",
    timeout: STATUS_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  const outcome: CommandOutcome = result.error
    ? (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT"
      ? { kind: "timed-out" }
      : { kind: "spawn-failed", message: result.error.message }
    : {
        kind: "exited",
        code: result.status ?? 1,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
      };
  return recordSubscription(classifyClaudeStatus(outcome)) === "signed-in";
}

export function forgetClaudeAuthProbe(): void {
  subscriptionProbe = null;
}

/**
 * Best-effort hint that subscription credentials exist, for "sign-in expired"
 * vs "not signed in" wording only. The Keychain probe checks the default
 * service name: an isolated dir's item has an unpublished suffix, so a miss
 * here only makes the wording less precise.
 */
async function subscriptionHint(): Promise<boolean> {
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim()) return true;
  const dir = resolveClaudeConfigDir() ?? join(homedir(), ".claude");
  if (existsSync(join(dir, ".credentials.json"))) return true;
  try {
    // Existence probe only (no `-w`): it doesn't print the secret.
    const pending = execFileAsync(
      "security",
      ["find-generic-password", "-s", "Claude Code-credentials"],
      { timeout: 3000 },
    );
    pending.child.stdin?.end();
    await pending;
    return true;
  } catch {
    return false;
  }
}

async function authStatus(): Promise<AgentAuthStatus> {
  const state = await probeSubscription();
  const apiCredentials = apiCredentialsConfigured();
  if (state === "signed-in") {
    return {
      authed: true,
      verified: true,
      authSource: "subscription",
      authLabel: apiCredentials
        ? "Claude subscription (API key ignored by Revv)"
        : "Claude subscription",
      authWarning: apiCredentials
        ? "ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN is also present. Revv strips it for Claude ACP so the subscription is used."
        : null,
    };
  }
  const hint = await subscriptionHint();
  if (apiCredentials) {
    return {
      authed: true,
      verified: false,
      authSource: "api-key",
      authLabel: "Anthropic API key configured",
      authWarning:
        hint && state === "signed-out"
          ? "Claude Code sign-in is not active. Revv will keep Anthropic API credentials instead of treating the stale Claude session as connected."
          : null,
    };
  }
  if (state === "signed-out") {
    return hint
      ? { ...SIGNED_OUT, authSource: "subscription", authLabel: "Claude sign-in expired" }
      : SIGNED_OUT;
  }
  // Claude couldn't be asked: keep what is on disk usable rather than call it signed out.
  if (!hint) return NOT_SIGNED_IN;
  return {
    authed: true,
    verified: false,
    authSource: "subscription",
    authLabel: "Claude credentials found",
    authWarning: bin()
      ? "Claude Code didn't answer Revv's sign-in check, so this sign-in isn't confirmed. Reviews will still try it."
      : "Revv can't find the Claude Code CLI to confirm this sign-in. Reviews will still try it; install Claude Code to sign in again from Revv.",
  };
}

/**
 * The credentials file `claude auth login` writes in the config dir the agent
 * runs with. `.claude.json` is left out on purpose: Claude Code rewrites it on
 * every session, so watching it would re-probe every agent CLI on each review.
 * A sign-in that only touches it (the macOS keychain) shows up on window focus.
 */
function credentialFiles(): string[] {
  const dir = resolveClaudeConfigDir() ?? join(homedir(), ".claude");
  return [join(dir, ".credentials.json")];
}

/**
 * Claude's ACP adapter runs the Agent SDK, whose CLI exports its own spans.
 * Configure only traces: the local collector accepts OTLP/HTTP JSON and has no
 * logs/metrics endpoints. Explicit settings in `env` always win.
 */
function telemetryEnv(env: Readonly<Record<string, string>>): Record<string, string> {
  if (!(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || env.OTEL_EXPORTER_OTLP_ENDPOINT)) return {};
  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: env.CLAUDE_CODE_ENABLE_TELEMETRY ?? "1",
    CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: env.CLAUDE_CODE_ENHANCED_TELEMETRY_BETA ?? "1",
    OTEL_TRACES_EXPORTER: env.OTEL_TRACES_EXPORTER ?? "otlp",
    OTEL_EXPORTER_OTLP_TRACES_PROTOCOL:
      env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL ?? env.OTEL_EXPORTER_OTLP_PROTOCOL ?? "http/json",
    OTEL_TRACES_EXPORT_INTERVAL: env.OTEL_TRACES_EXPORT_INTERVAL ?? "1000",
    OTEL_SERVICE_NAME: env.OTEL_SERVICE_NAME ?? "revv-agent-claude-code",
  };
}

/**
 * The claude-code environment, with its probes passed in so it stays pure.
 * Every purpose gets the isolated config dir. The ACP subprocess also loses
 * `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN` when the subscription is
 * verified: Claude Code documents that those take precedence over a valid
 * Pro/Max subscription and produce 401s.
 */
export function claudeProcessEnv(
  env: Readonly<Record<string, string>>,
  purpose: AgentProcessPurpose,
  probes: { readonly subscriptionVerified: boolean; readonly configDir?: string | undefined },
): Record<string, string> {
  const next = { ...env };
  if (probes.configDir) next.CLAUDE_CONFIG_DIR = probes.configDir;
  if (purpose !== "acp") return next;
  if (probes.subscriptionVerified) {
    delete next.ANTHROPIC_API_KEY;
    delete next.ANTHROPIC_AUTH_TOKEN;
  }
  return { ...next, ...telemetryEnv(next) };
}

export const claudeCodeAdapter: AgentAdapter = {
  route: ({ model, thinkingEffort }) => {
    const env: Record<string, string> = {};
    if (model) env.ANTHROPIC_MODEL = model;
    // Revv always runs at Claude Code's default 1M context.
    const tier = clampThinkingEffort("claude-code", thinkingEffort, model);
    if (tier) env.CLAUDE_CODE_EFFORT_LEVEL = CLAUDE_EFFORT_LEVEL[tier];
    return { env };
  },
  processEnv: (env, purpose) => {
    const configDir = resolveClaudeConfigDir();
    // Seed the dir before the agent or the login can touch it; a no-op once seeded.
    if (configDir && purpose !== "status") ensureClaudeConfigDir(configDir);
    return claudeProcessEnv(env, purpose, {
      subscriptionVerified: purpose === "acp" && subscriptionVerifiedCached(),
      configDir,
    });
  },
  resolveBin: bin,
  launchNeedsCli: false,
  // `claude-agent-acp` runs on the Agent SDK: a login is usable without the CLI.
  hasCredentialsWithoutCli: () => subscriptionVerifiedCached() || apiCredentialsConfigured(),
  authStatus,
  login: claudeLogin,
  credentialFiles,
  authMethod: firstAuthMethod,
  listModels: async () => staticModels("claude-code"),
};
