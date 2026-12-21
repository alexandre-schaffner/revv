// One adapter per registry agent, keyed by `AcpAgentId`: adding an agent to
// `ACP_AGENTS` without an adapter here is a compile error. Everything outside
// `ai/acp/agents/` asks these functions, never an agent id, about per-agent
// behaviour.

import {
  ACP_AGENT_IDS,
  type AcpAgentId,
  type AgentStatus,
  type AgentStatusReport,
} from "@revv/shared";
import { hostEnv, invalidateUserPath } from "../host";
import { claudeCodeAdapter, forgetClaudeAuthProbe } from "./claude-code";
import { codexAdapter } from "./codex";
import { cursorAdapter } from "./cursor";
import { opencodeAdapter } from "./opencode";
import type { AgentAdapter, AgentAuthStatus, AgentModelOption, AgentProcessPurpose } from "./types";

const AGENT_ADAPTERS: Record<AcpAgentId, AgentAdapter> = {
  "claude-code": claudeCodeAdapter,
  opencode: opencodeAdapter,
  codex: codexAdapter,
  cursor: cursorAdapter,
};

export function agentAdapter(id: AcpAgentId): AgentAdapter {
  return AGENT_ADAPTERS[id];
}

export function agentProcessEnv(
  id: AcpAgentId,
  purpose: AgentProcessPurpose,
): Record<string, string> {
  return agentAdapter(id).processEnv(hostEnv(), purpose);
}

/**
 * Onboarding's "installed": the vendor CLI is present, or the adapter has
 * credentials it can use without it. The CLI is what onboarding signs in
 * with, so an agent short of both still needs its install step. The runtime
 * gate is `isAgentLaunchable` (`launch.ts`); for agents whose adapter shells
 * out to the CLI, that gate requires the same binary.
 */
export function isAgentInstalled(id: AcpAgentId): boolean {
  const adapter = agentAdapter(id);
  return adapter.resolveBin() !== null || adapter.hasCredentialsWithoutCli();
}

/** Whether the agent is signed in, in the context its subprocess will run in. */
export async function detectAgentAuth(id: AcpAgentId): Promise<boolean> {
  return (await agentAdapter(id).authStatus()).authed;
}

export function listAgentModels(id: AcpAgentId): Promise<AgentModelOption[]> {
  return agentAdapter(id).listModels();
}

/**
 * How long a status read is reused. Every probe spawns the vendor CLI, and
 * the pickers read status often (each pane, each focus); a sign-in, an
 * install, a credential file changing or an explicit re-check drops it.
 */
const STATUS_TTL_MS = 60_000;

const statusCache = new Map<
  AcpAgentId,
  { readonly value: Promise<AgentAuthStatus>; readonly expiresAt: number }
>();

/** Drop cached PATH and auth probes, after an install or a login changed them. */
export function invalidateAgentProbes(): void {
  invalidateUserPath();
  forgetClaudeAuthProbe();
  statusCache.clear();
}

/** The agent's auth status, shared by concurrent readers and reused for `STATUS_TTL_MS`. */
function cachedAuthStatus(id: AcpAgentId): Promise<AgentAuthStatus> {
  const cached = statusCache.get(id);
  if (cached && Date.now() < cached.expiresAt) return cached.value;
  const value = agentAdapter(id).authStatus();
  statusCache.set(id, { value, expiresAt: Date.now() + STATUS_TTL_MS });
  // A probe that throws isn't cached: the next read asks again.
  value.catch(() => statusCache.delete(id));
  return value;
}

/**
 * The agent's own CLI says nobody is signed in. A failed or missing check is
 * not "signed out": Revv then lets the agent try, as before.
 *
 * Only a fresh probe may refuse a spawn. A reused "signed out" can predate a
 * sign-in done in a terminal that the credential watch can't see (the macOS
 * keychain), so it is asked again first. A signed-in read stays cached.
 */
export async function agentSignedOut(id: AcpAgentId): Promise<boolean> {
  try {
    const cached = statusCache.get(id);
    const reused = cached !== undefined && Date.now() < cached.expiresAt;
    if ((await cachedAuthStatus(id)).signedOut !== true) return false;
    if (!reused) return true;
    statusCache.delete(id);
    return (await cachedAuthStatus(id)).signedOut === true;
  } catch {
    return false;
  }
}

/** Every file an agent CLI writes on sign-in or sign-out, for the credential watch. */
export function agentCredentialFiles(): string[] {
  return ACP_AGENT_IDS.flatMap((id) => [...agentAdapter(id).credentialFiles()]);
}

export async function detectAgentStatus(): Promise<AgentStatusReport> {
  const agents = Object.fromEntries(
    await Promise.all(
      ACP_AGENT_IDS.map(async (id) => {
        const adapter = agentAdapter(id);
        const cliPath = adapter.resolveBin();
        return [
          id,
          {
            installed: isAgentInstalled(id),
            ...(await cachedAuthStatus(id)),
            signIn: adapter.login === null ? "not-required" : cliPath ? "available" : "needs-cli",
            cliPath,
          } satisfies AgentStatus,
        ];
      }),
    ),
  ) as Record<AcpAgentId, AgentStatus>;
  return { agents };
}
