import { afterAll, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoginInteraction } from "@revv/shared";
import { claudeCodeProblem, claudeLogin } from "./claude";
import { codexLogin, codexLoginFailure } from "./codex";
import { findVendorSignInUrl, stripAnsi, vendorSignInUrl } from "./sign-in-url";
import { LoginFailure, type LoginSession } from "./types";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function script(name: string, body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "revv-login-"));
  dirs.push(dir);
  const file = join(dir, name);
  writeFileSync(file, body);
  chmodSync(file, 0o755);
  return file;
}

function session(
  method: LoginSession["method"] = "browser",
  signal: AbortSignal = new AbortController().signal,
) {
  const interactions: LoginInteraction[] = [];
  let input: ((data: string) => string | null) | null = null;
  let verified = false;
  const value: LoginSession = {
    method,
    signal,
    interact: (interaction) => interactions.push(interaction),
    output: () => {},
    acceptInput: (handler) => {
      input = handler;
    },
    verifying: () => {
      verified = true;
    },
  };
  return {
    value,
    interactions,
    send: (data: string) => (input ? input(data) : "no input handler"),
    verified: () => verified,
  };
}

async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}

const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir() };

describe("sign-in links", () => {
  const hosts = ["claude.ai", "anthropic.com"];

  it("accepts only https links on the vendor's hosts", () => {
    expect(vendorSignInUrl("https://claude.ai/oauth?x=1", hosts)).toBe(
      "https://claude.ai/oauth?x=1",
    );
    expect(vendorSignInUrl("https://console.anthropic.com/a", hosts)).toBeDefined();
    expect(vendorSignInUrl("http://claude.ai/oauth", hosts)).toBeUndefined();
    expect(vendorSignInUrl("https://claude.ai.evil.test/oauth", hosts)).toBeUndefined();
    expect(vendorSignInUrl("https://user:pw@claude.ai/", hosts)).toBeUndefined();
  });

  it("finds the link in coloured terminal output", () => {
    const esc = String.fromCharCode(27);
    const out = `${esc}[1mOpen${esc}[0m https://claude.ai/oauth?code=1. then come back`;
    expect(stripAnsi(out)).toBe("Open https://claude.ai/oauth?code=1. then come back");
    expect(findVendorSignInUrl(out, hosts)).toBe("https://claude.ai/oauth?code=1");
    expect(findVendorSignInUrl("see https://example.com/x", hosts)).toBeUndefined();
  });
});

describe("codexLoginFailure", () => {
  it("names the fix for the failures users can act on", () => {
    expect(codexLoginFailure("bind: address already in use").message).toContain("device code");
    expect(codexLoginFailure("device code login is not enabled").message).toContain(
      "security settings",
    );
    expect(codexLoginFailure(null)).toBeInstanceOf(LoginFailure);
  });
});

describe("claudeCodeProblem", () => {
  it("refuses empty or mangled codes", () => {
    expect(claudeCodeProblem("")).not.toBeNull();
    expect(claudeCodeProblem("abc def")).not.toBeNull();
    expect(claudeCodeProblem("abc#def")).toBeNull();
  });
});

// A stand-in for `codex app-server`: just the account calls Revv makes.
const FAKE_CODEX = `#!/usr/bin/env bun
let signedIn = process.env.FAKE_SIGNED_IN === "1";
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
function handle(msg) {
  const { id, method, params } = msg;
  if (method === "initialize") return send({ id, result: { userAgent: "fake" } });
  if (method === "account/read") {
    return send({ id, result: signedIn
      ? { account: { type: "chatgpt", email: "dev@example.com", planType: "plus" }, requiresOpenaiAuth: true }
      : { account: null, requiresOpenaiAuth: true } });
  }
  if (method === "account/login/start") {
    if (params.type === "chatgptDeviceCode") {
      send({ id, result: { type: "chatgptDeviceCode", loginId: "D1", userCode: "ABCD-1234", verificationUrl: "https://auth.openai.com/codex/device" } });
    } else {
      send({ id, result: { type: "chatgpt", loginId: "L1", authUrl: "https://auth.openai.com/oauth/authorize?x=1" } });
    }
    if (process.env.FAKE_COMPLETE !== "never") {
      setTimeout(() => {
        signedIn = process.env.FAKE_COMPLETE !== "fail";
        send({ method: "account/login/completed", params: { loginId: params.type === "chatgpt" ? "L1" : "D1", success: signedIn, error: signedIn ? null : "user declined" } });
      }, 50);
    }
    return;
  }
  if (method === "account/login/cancel") return send({ id, result: { status: "canceled" } });
}
let buffer = "";
for await (const chunk of process.stdin) {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line) handle(JSON.parse(line));
  }
}
`;

describe("codexLogin", () => {
  const bin = script("codex", FAKE_CODEX);

  it("hands the browser page to the user and confirms the account Codex reports", async () => {
    const s = session("browser");
    await codexLogin.run(s.value, { bin, env });
    expect(s.interactions).toEqual([
      {
        kind: "browser",
        url: "https://auth.openai.com/oauth/authorize?x=1",
        fallback: { kind: "device-code" },
      },
    ]);
    expect(s.verified()).toBe(true);
  });

  it("shows a device code when asked for one", async () => {
    const s = session("device-code");
    await codexLogin.run(s.value, { bin, env });
    expect(s.interactions).toEqual([
      { kind: "device-code", url: "https://auth.openai.com/codex/device", userCode: "ABCD-1234" },
    ]);
  });

  it("reports a sign-in Codex says failed", async () => {
    const s = session("browser");
    await expect(
      codexLogin.run(s.value, { bin, env: { ...env, FAKE_COMPLETE: "fail" } }),
    ).rejects.toThrow("user declined");
  });

  it("stops waiting when the user cancels", async () => {
    const ctrl = new AbortController();
    const s = session("browser", ctrl.signal);
    const run = codexLogin.run(s.value, { bin, env: { ...env, FAKE_COMPLETE: "never" } });
    await until(() => s.interactions.length > 0);
    ctrl.abort(new Error("cancelled"));
    await expect(run).rejects.toThrow("cancelled");
  });

  it("explains a Codex that can't start", async () => {
    const s = session("browser");
    await expect(
      codexLogin.run(s.value, { bin: "/nonexistent/codex", env }),
    ).rejects.toBeInstanceOf(LoginFailure);
  });
});

// A stand-in for `claude auth login --claudeai`: asks $BROWSER to open the
// callback page, prints the code page, then waits for the callback (here: a
// delay) or a pasted code on stdin.
const FAKE_CLAUDE = `#!/bin/sh
"$BROWSER" "https://claude.ai/oauth/authorize?redirect=localhost"
echo "Browser didn't open? Use the url below to sign in"
echo "https://claude.ai/oauth/authorize?redirect=code"
if [ "$FAKE_MODE" = "callback" ]; then sleep 0.5; exit 0; fi
read code
[ "$code" = "good-code" ] && exit 0
exit 3
`;

describe("claudeLogin", () => {
  const bin = script("claude", FAKE_CLAUDE);

  it("opens the page the CLI asked a browser for, with the code page as fallback", async () => {
    const s = session();
    await claudeLogin.run(s.value, { bin, env: { ...env, FAKE_MODE: "callback" } });
    expect(s.interactions.at(-1)).toEqual({
      kind: "browser",
      url: "https://claude.ai/oauth/authorize?redirect=localhost",
      fallback: { kind: "paste-code", url: "https://claude.ai/oauth/authorize?redirect=code" },
    });
  });

  it("passes a pasted code to the CLI", async () => {
    const s = session();
    const run = claudeLogin.run(s.value, { bin, env });
    await until(() => s.interactions.length > 0);
    expect(s.send("bad code")).not.toBeNull();
    expect(s.send("good-code")).toBeNull();
    await run;
    expect(s.verified()).toBe(true);
  });

  it("fails when the CLI rejects the code", async () => {
    const s = session();
    const run = claudeLogin.run(s.value, { bin, env });
    await until(() => s.interactions.length > 0);
    s.send("wrong-code");
    await expect(run).rejects.toBeInstanceOf(LoginFailure);
  });
});
