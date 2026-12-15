import { describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyStatusOutcome, runCommand } from "../host";
import { classifyClaudeStatus } from "./claude-code";
import { codexAccountLabel, codexAuthStatus } from "./codex";
import { codexAccountProbe } from "./codex-app-server";

const exited = (code: number, stdout = "", stderr = "") =>
  ({ kind: "exited", code, stdout, stderr }) as const;

describe("classifyStatusOutcome", () => {
  it("only reads signed out when the CLI says so", () => {
    expect(classifyStatusOutcome(exited(0, "Logged in as dev"))).toBe("signed-in");
    expect(classifyStatusOutcome(exited(1, "Not logged in"))).toBe("signed-out");
    expect(classifyStatusOutcome(exited(0, "", "You are not authenticated"))).toBe("signed-out");
    expect(classifyStatusOutcome(exited(2, "panic: boom"))).toBe("unknown");
    expect(classifyStatusOutcome({ kind: "timed-out" })).toBe("unknown");
    expect(classifyStatusOutcome({ kind: "spawn-failed", message: "ENOENT" })).toBe("unknown");
  });
});

describe("classifyClaudeStatus", () => {
  it("reads claude auth status --json", () => {
    expect(classifyClaudeStatus(exited(0, '{"loggedIn":true}'))).toBe("signed-in");
    expect(classifyClaudeStatus(exited(1, '{"loggedIn":false}'))).toBe("signed-out");
    expect(classifyClaudeStatus(exited(1, "", "Not logged in. Run claude auth login"))).toBe(
      "signed-out",
    );
    expect(classifyClaudeStatus(exited(1, "", "Keychain locked"))).toBe("unknown");
    expect(classifyClaudeStatus({ kind: "timed-out" })).toBe("unknown");
  });
});

describe("codexAuthStatus", () => {
  const none = { authFile: false, apiKey: false };

  it("trusts the account Codex reports", () => {
    const probe = codexAccountProbe({
      account: { type: "chatgpt", email: "dev@example.com", planType: "team" },
      requiresOpenaiAuth: true,
    });
    expect(codexAuthStatus(probe, none)).toMatchObject({
      authed: true,
      verified: true,
      authLabel: "ChatGPT Team · dev@example.com",
    });
  });

  it("calls a Codex that says signed out with an auth file expired", () => {
    const probe = codexAccountProbe({ account: null, requiresOpenaiAuth: true });
    expect(codexAuthStatus(probe, { authFile: true, apiKey: false })).toMatchObject({
      authed: false,
      authLabel: "Codex sign-in expired",
      signedOut: true,
    });
    expect(codexAuthStatus(probe, none)).toMatchObject({
      authed: false,
      authSource: "none",
      signedOut: true,
    });
  });

  it("never calls credentials it couldn't check signed out", () => {
    // The screenshot's case: auth.json present, no Codex CLI found.
    expect(codexAuthStatus(null, { authFile: true, apiKey: false })).toMatchObject({
      authed: true,
      verified: false,
      authLabel: "Codex credentials found",
    });
    expect(
      codexAuthStatus({ kind: "unknown", reason: "timeout" }, { authFile: true, apiKey: false }),
    ).toMatchObject({ authed: true, verified: false });
    expect(codexAuthStatus(null, none)).toMatchObject({ authed: false });
    // Only the CLI's own "signed out" stops a review from starting the agent.
    expect(codexAuthStatus(null, none).signedOut).toBeUndefined();
  });

  it("needs no sign-in for a provider other than OpenAI", () => {
    const probe = codexAccountProbe({ account: null, requiresOpenaiAuth: false });
    expect(codexAuthStatus(probe, none)).toMatchObject({ authed: true, verified: true });
  });

  it("labels API-key and plan-less accounts", () => {
    expect(
      codexAccountLabel({ kind: "account", type: "apiKey", email: null, planType: null }),
    ).toBe("OpenAI API key");
    expect(
      codexAccountLabel({ kind: "account", type: "chatgpt", email: null, planType: "unknown" }),
    ).toBe("ChatGPT");
  });
});

describe("runCommand", () => {
  it("tells a slow command from a missing one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "revv-run-"));
    const slow = join(dir, "slow");
    writeFileSync(slow, "#!/bin/sh\nsleep 5\n");
    chmodSync(slow, 0o755);
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
    expect(await runCommand(slow, [], { env, timeoutMs: 100 })).toEqual({ kind: "timed-out" });
    expect((await runCommand(join(dir, "missing"), [], { env, timeoutMs: 1000 })).kind).toBe(
      "spawn-failed",
    );
    expect(
      await runCommand("/bin/sh", ["-c", "echo hi; exit 3"], { env, timeoutMs: 2000 }),
    ).toEqual({ kind: "exited", code: 3, stdout: "hi\n", stderr: "" });
  });
});
