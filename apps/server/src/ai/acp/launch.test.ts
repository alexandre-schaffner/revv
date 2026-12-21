import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACP_AGENTS } from "@revv/shared";
import { serverEnv } from "../../config";
import { packageRunnerCooldownArgs, resolveAgentProcess } from "./launch";

function withPathExecutable(command: string, fn: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "revv-acp-launch-"));
  try {
    const bin = join(dir, command);
    writeFileSync(bin, "#!/bin/sh\nexit 0\n");
    chmodSync(bin, 0o755);
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("ACP agent registry", () => {
  it("gives every agent an install path and a catalog holding its default models", () => {
    for (const def of ACP_AGENTS) {
      expect(def.cli.install.length).toBeGreaterThan(0);
      if (def.capabilities.models !== "dynamic") {
        const values = def.capabilities.models.map((model) => model.value);
        expect(values).toContain(def.capabilities.defaultModel);
        expect(values).toContain(def.capabilities.suggestionsModel);
      }
    }
  });
});

describe("adapter supply chain", () => {
  it("pins every package-runner adapter to an exact version", () => {
    for (const def of ACP_AGENTS) {
      if (def.command !== "npx") continue;
      const spec = def.args.find((arg) => !arg.startsWith("-")) ?? "";
      expect(spec).toMatch(/^(@[^/]+\/)?[^@]+@\d+\.\d+\.\d+$/);
    }
  });

  it("holds npx's dependency resolution to versions past the 3-day cooldown", () => {
    const now = Date.parse("2026-12-15T12:00:00Z");
    expect(packageRunnerCooldownArgs("npx", now)).toEqual(["--before=2026-12-12T12:00:00.000Z"]);
    expect(packageRunnerCooldownArgs("bunx", now)).toEqual([]);
    expect(packageRunnerCooldownArgs("opencode", now)).toEqual([]);
  });
});

describe("resolveAgentProcess", () => {
  // A developer's REVV_ACP_COMMAND override bypasses the registry launch.
  const override = serverEnv.acpCommand;
  beforeAll(() => {
    Object.assign(serverEnv, { acpCommand: "" });
  });
  afterAll(() => {
    Object.assign(serverEnv, { acpCommand: override });
  });

  it("keeps npx when the PATH provides it, layering the routed env over the given one", () => {
    withPathExecutable("npx", (path) => {
      const launch = resolveAgentProcess(
        "claude-code",
        { model: "claude-sonnet-5-5" },
        { PATH: path, KEEP_ME: "yes" },
      );
      expect(launch.command).toBe("npx");
      const [before, ...rest] = launch.args;
      expect(before).toMatch(/^--before=\d{4}-\d{2}-\d{2}T/);
      expect(rest).toEqual(["-y", "@agentclientprotocol/claude-agent-acp@0.117.1"]);
      expect(launch.viaPackageRunner).toBe(true);
      // The cooldown stays out of the env the agent's tool shells inherit.
      expect(launch.env).not.toHaveProperty("npm_config_before");
      expect(launch.env).toMatchObject({
        KEEP_ME: "yes",
        ANTHROPIC_MODEL: "claude-sonnet-5-5",
        PATH: path,
      });
    });
  });

  it("falls back from npx to bunx and removes npx's yes flag", () => {
    withPathExecutable("bunx", (path) => {
      const launch = resolveAgentProcess("claude-code", {}, { PATH: path });
      expect(launch.command).toBe("bunx");
      expect(launch.args).toEqual(["@agentclientprotocol/claude-agent-acp@0.117.1"]);
      expect(launch.viaPackageRunner).toBe(true);
    });
  });

  it("falls back from npx to bun x when only bun is available", () => {
    withPathExecutable("bun", (path) => {
      const launch = resolveAgentProcess("codex", { model: "gpt-6-sol" }, { PATH: path });
      expect(launch.command).toBe("bun");
      expect(launch.args).toEqual(["x", "@agentclientprotocol/codex-acp@2.14.0"]);
      expect(launch.viaPackageRunner).toBe(true);
      expect(launch.env.CODEX_CONFIG).toBe(JSON.stringify({ model: "gpt-6-sol" }));
    });
  });

  it("runs an agent with its own binary outside the package runner", () => {
    const launch = resolveAgentProcess(
      "opencode",
      { model: "opencode/big-pickle" },
      { PATH: "/usr/bin" },
    );
    expect(launch.command.endsWith("opencode")).toBe(true);
    expect(launch.args).toEqual(["acp"]);
    expect(launch.viaPackageRunner).toBe(false);
    expect(launch.sessionModel).toBe("opencode/big-pickle");
  });
});
