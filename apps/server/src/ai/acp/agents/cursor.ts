import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAcpAgent } from "@revv/shared";
import { classifyStatusOutcome, hostEnv, resolveCommandPath, runCommand } from "../host";
import { ptyLogin } from "../login/pty";
import { staticModels } from "./static-models";
import {
  type AgentAdapter,
  type AgentAuthStatus,
  firstAuthMethod,
  NOT_SIGNED_IN,
  SIGNED_OUT,
} from "./types";

/**
 * `cursor-agent login` persists a session token; the file location isn't part
 * of Cursor's public contract, so these are the ones seen across versions
 * (XDG and the legacy `~/.cursor`). Re-verify against a real install if Cursor
 * moves it: a miss only shows "Sign in" for an already-authed Cursor.
 */
function credentialFiles(): string[] {
  const home = homedir();
  return [
    join(home, ".config", "cursor-agent", "credentials.json"),
    join(home, ".config", "cursor-agent", "auth.json"),
    join(home, ".local", "share", "cursor-agent", "credentials.json"),
    join(home, ".local", "share", "cursor-agent", "auth.json"),
    join(home, ".cursor", "credentials.json"),
    join(home, ".cursor", "auth.json"),
  ];
}

function credentialFileExists(): boolean {
  return credentialFiles().some((p) => existsSync(p));
}

const STATUS_TIMEOUT_MS = 10_000;

async function authStatus(): Promise<AgentAuthStatus> {
  const bin = resolveCommandPath("cursor-agent");
  const state = bin
    ? classifyStatusOutcome(
        await runCommand(bin, ["status"], { env: hostEnv(), timeoutMs: STATUS_TIMEOUT_MS }),
      )
    : "unknown";
  if (process.env.CURSOR_API_KEY?.trim()) {
    const verified = state === "signed-in";
    return {
      authed: true,
      verified,
      authSource: "api-key",
      authLabel: verified ? "Cursor API key verified" : "Cursor API key configured",
      authWarning: verified
        ? null
        : "Revv found CURSOR_API_KEY, but Cursor status did not verify it without starting a generation.",
    };
  }
  if (state === "signed-in") {
    return {
      authed: true,
      verified: true,
      authSource: "local-credentials",
      authLabel: "Cursor login",
      authWarning: null,
    };
  }
  const hasCredentials = credentialFileExists();
  if (state === "signed-out") {
    return hasCredentials
      ? { ...SIGNED_OUT, authSource: "local-credentials", authLabel: "Cursor sign-in expired" }
      : SIGNED_OUT;
  }
  // Cursor couldn't be asked: keep what is on disk usable rather than call it signed out.
  return hasCredentials
    ? {
        authed: true,
        verified: false,
        authSource: "local-credentials",
        authLabel: "Cursor credentials found",
        authWarning:
          "Cursor didn't answer Revv's sign-in check, so this sign-in isn't confirmed. Reviews will still try it.",
      }
    : NOT_SIGNED_IN;
}

export const cursorAdapter: AgentAdapter = {
  // `cursor-agent-acp` neither forwards a model flag nor advertises a `model`
  // config option: Cursor runs its own configured model.
  route: () => ({ env: {} }),
  processEnv: (env) => env,
  resolveBin: () => resolveCommandPath("cursor-agent"),
  // `cursor-agent-acp` shells out to `cursor-agent`.
  launchNeedsCli: true,
  hasCredentialsWithoutCli: () => false,
  authStatus,
  login: ptyLogin({
    args: getAcpAgent("cursor").cli.loginArgs ?? ["login"],
    hosts: ["cursor.com", "cursor.sh"],
  }),
  credentialFiles,
  authMethod: firstAuthMethod,
  listModels: async () => staticModels("cursor"),
};
