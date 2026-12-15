import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { clampThinkingEffort, type ThinkingEffort } from "@revv/shared";
import { serverEnv } from "../../../config";
import { hostEnv, resolveCommandPath } from "../host";
import { codexLogin } from "../login/codex";
import { type CodexAccountProbe, readCodexAccount } from "./codex-app-server";
import { staticModels } from "./static-models";
import { type AgentAdapter, type AgentAuthStatus, NOT_SIGNED_IN, SIGNED_OUT } from "./types";

const CODEX_REASONING_EFFORT: Partial<Record<ThinkingEffort, string>> = {
  ultra: "ultra",
  max: "max",
  "extra-high": "xhigh",
  high: "high",
  medium: "medium",
  low: "low",
};

/**
 * Where macOS desktop apps keep the Codex CLI they bundle, newest layout
 * first: ChatGPT.app moved it from `Resources/codex` to
 * `Resources/codex-cli/bin/codex`.
 */
const DESKTOP_APP_CLI_PATHS = [
  join("Contents", "Resources", "codex-cli", "bin", "codex"),
  join("Contents", "Resources", "codex"),
] as const;

export function desktopCodexCandidates(home: string = homedir()): string[] {
  const apps = ["ChatGPT.app", "Codex.app"];
  const roots = ["/Applications", join(home, "Applications")];
  return roots.flatMap((root) =>
    apps.flatMap((app) => DESKTOP_APP_CLI_PATHS.map((path) => join(root, app, path))),
  );
}

/**
 * The Codex CLI bundled with a macOS desktop app. It shares the app's ChatGPT
 * login, but the app cannot always create its PATH alias (when it lacks
 * permission to write the shell setup), so it is the last fallback.
 */
export function resolveDesktopCodexBin(
  candidates: readonly string[] = desktopCodexCandidates(),
  isExecutable: (path: string) => boolean = (path) => {
    try {
      const stat = statSync(path);
      return stat.isFile() && (stat.mode & 0o111) !== 0;
    } catch {
      return false;
    }
  },
): string | null {
  return candidates.find(isExecutable) ?? null;
}

function bin(): string | null {
  const pinned = serverEnv.codexBin;
  return (
    (pinned && existsSync(pinned) ? pinned : null) ??
    resolveCommandPath("codex") ??
    resolveDesktopCodexBin()
  );
}

/** Codex's home (`$CODEX_HOME`, else `~/.codex`), where the CLI and the desktop app keep `auth.json`. */
function codexHome(): string {
  const fromEnv = process.env.CODEX_HOME?.trim();
  return fromEnv && fromEnv.length > 0 ? fromEnv : join(homedir(), ".codex");
}

function authFile(): string {
  return join(codexHome(), "auth.json");
}

function hasAuthFile(): boolean {
  return existsSync(authFile());
}

const titleCase = (value: string): string => value.charAt(0).toUpperCase() + value.slice(1);

/** What the settings row says about the account Codex reported. */
export function codexAccountLabel(probe: Extract<CodexAccountProbe, { kind: "account" }>): string {
  if (probe.type === "apiKey") return "OpenAI API key";
  if (probe.type !== "chatgpt") return `Codex sign-in (${probe.type})`;
  const plan =
    probe.planType && probe.planType !== "unknown" ? ` ${titleCase(probe.planType)}` : "";
  return `ChatGPT${plan}${probe.email ? ` · ${probe.email}` : ""}`;
}

/**
 * The status for a Codex account probe. Signed out only when Codex itself
 * says so; a probe that failed leaves credentials on disk (or an API key)
 * configured but unverified.
 */
export function codexAuthStatus(
  probe: CodexAccountProbe | null,
  found: { readonly authFile: boolean; readonly apiKey: boolean },
): AgentAuthStatus {
  if (probe?.kind === "account") {
    return {
      authed: true,
      verified: true,
      authSource: probe.type === "apiKey" ? "api-key" : "subscription",
      authLabel: codexAccountLabel(probe),
      authWarning: null,
    };
  }
  if (probe?.kind === "not-required") {
    return {
      authed: true,
      verified: true,
      authSource: "not-required",
      authLabel: "No OpenAI sign-in required",
      authWarning: null,
    };
  }
  if (probe?.kind === "signed-out") {
    if (found.apiKey) {
      return {
        authed: true,
        verified: false,
        authSource: "api-key",
        authLabel: "OpenAI API key configured",
        authWarning: null,
      };
    }
    return found.authFile
      ? { ...SIGNED_OUT, authSource: "local-credentials", authLabel: "Codex sign-in expired" }
      : SIGNED_OUT;
  }
  if (!found.authFile && !found.apiKey) return NOT_SIGNED_IN;
  return {
    authed: true,
    verified: false,
    authSource: found.authFile ? "local-credentials" : "api-key",
    authLabel: found.authFile ? "Codex credentials found" : "OpenAI API key configured",
    authWarning:
      probe === null
        ? "Revv can't find the Codex CLI to confirm this sign-in. Reviews will still use it; install Codex to sign in again from Revv."
        : `Codex didn't answer Revv's sign-in check (${probe.reason}). Reviews will still try these credentials.`,
  };
}

async function authStatus(): Promise<AgentAuthStatus> {
  const path = bin();
  const probe = path ? await readCodexAccount(path, hostEnv()) : null;
  return codexAuthStatus(probe, {
    authFile: hasAuthFile(),
    apiKey: !!process.env.OPENAI_API_KEY?.trim(),
  });
}

export const codexAdapter: AgentAdapter = {
  route: ({ model, thinkingEffort }) => {
    // Clamped: effort and agent are stored independently, so a tier picked on
    // Claude Code outlives a switch here, and Codex rejects one it doesn't know.
    const tier = clampThinkingEffort("codex", thinkingEffort, model);
    const effort = tier ? CODEX_REASONING_EFFORT[tier] : undefined;
    // `@agentclientprotocol/codex-acp` starts Codex's App Server and reads
    // CODEX_CONFIG, rather than forwarding the legacy adapter's `-c` flags.
    if (!model && !effort) return { env: {} };
    return {
      env: {
        CODEX_CONFIG: JSON.stringify({
          ...(model ? { model } : {}),
          ...(effort ? { model_reasoning_effort: effort } : {}),
        }),
      },
    };
  },
  processEnv: (env) => env,
  resolveBin: bin,
  launchNeedsCli: false,
  hasCredentialsWithoutCli: hasAuthFile,
  authStatus,
  login: codexLogin,
  credentialFiles: () => [authFile()],
  // The adapter advertises API-key auth first, but a ChatGPT subscription
  // session is the right default when available: requesting `api-key` makes a
  // signed-in desktop Codex fail before it can inspect that session.
  authMethod: (methods) => methods.find((method) => method.id === "chat-gpt")?.id ?? methods[0]?.id,
  listModels: async () => staticModels("codex"),
};
