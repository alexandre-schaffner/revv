// Claude Code sign-in with the unmodified `claude auth login --claudeai`, as
// T3 Code runs it. `BROWSER` points at a helper that records the page the CLI
// wants opened instead of opening it, so Revv opens it once, itself; that page
// calls back to the CLI on this machine. The CLI also prints a page that shows
// a code instead, kept as the fallback: the code the user pastes goes to the
// CLI's stdin. Success is the CLI's exit code, confirmed by `claude auth
// status` afterwards. Revv never reads or stores the credentials.

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { findVendorSignInUrl, vendorSignInUrl } from "./sign-in-url";
import { type AgentLogin, abortion, LoginFailure } from "./types";

const CLAUDE_SIGN_IN_HOSTS = ["claude.ai", "claude.com", "anthropic.com"] as const;
/** How long a printed link waits for the browser one before it is shown alone. */
const PRINTED_URL_GRACE_MS = 2_500;
const CAPTURE_POLL_MS = 250;
const MAX_CODE_LENGTH = 4_096;

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** A pasted code the CLI can take, or the reason it can't. */
export function claudeCodeProblem(code: string): string | null {
  if (code.length === 0) return "Paste the code the Claude page shows.";
  if (code.length > MAX_CODE_LENGTH || /\s/.test(code)) {
    return "That doesn't look like the code the Claude page shows. Copy it again.";
  }
  return null;
}

async function drainLines(
  stream: ReadableStream<Uint8Array>,
  onText: (text: string) => void,
): Promise<void> {
  const decoder = new TextDecoder();
  for await (const chunk of stream) onText(decoder.decode(chunk, { stream: true }));
}

export const claudeLogin: AgentLogin = {
  methods: ["browser"],
  run: async (session, { bin, env }) => {
    const dir = await mkdtemp(join(tmpdir(), "revv-claude-login-"));
    const captured = join(dir, "url");
    const partial = join(dir, "url.partial");
    const helper = join(dir, "browser");
    let proc: Subprocess<"pipe", "pipe", "pipe"> | null = null;
    let poll: ReturnType<typeof setInterval> | null = null;
    let grace: ReturnType<typeof setTimeout> | null = null;
    const kill = (): void => proc?.kill();
    try {
      await writeFile(
        helper,
        `#!/bin/sh\nprintf '%s\\n' "$1" > ${shellQuote(partial)} && mv ${shellQuote(partial)} ${shellQuote(captured)}\n`,
        { mode: 0o700 },
      );
      try {
        proc = Bun.spawn([bin, "auth", "login", "--claudeai"], {
          cwd: dir,
          env: { ...env, BROWSER: helper },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        });
      } catch (err) {
        throw new LoginFailure(
          `Revv couldn't start Claude Code to sign in (${err instanceof Error ? err.message : String(err)}).`,
        );
      }
      const child = proc;
      session.signal.addEventListener("abort", kill, { once: true });

      let opened: string | undefined;
      let printed: string | undefined;
      let shown = false;
      const show = (): void => {
        const url = opened ?? printed;
        if (!url) return;
        session.interact({
          kind: "browser",
          url,
          fallback: printed ? { kind: "paste-code", url: printed } : null,
        });
        shown = true;
      };

      const onOutput = (text: string): void => {
        if (printed) return;
        printed = findVendorSignInUrl(text, CLAUDE_SIGN_IN_HOSTS);
        if (!printed) return;
        if (opened) show();
        // The CLI prints its fallback link and opens the browser one together;
        // give the browser one a moment before showing the printed one alone.
        else grace ??= setTimeout(show, PRINTED_URL_GRACE_MS);
      };
      void drainLines(child.stdout, onOutput).catch(() => {});
      void drainLines(child.stderr, onOutput).catch(() => {});
      poll = setInterval(() => {
        if (opened) return;
        void readFile(captured, "utf-8")
          .then((text) => {
            const url = vendorSignInUrl(text, CLAUDE_SIGN_IN_HOSTS);
            if (!url || opened) return;
            opened = url;
            if (grace) clearTimeout(grace);
            show();
          })
          .catch(() => {});
      }, CAPTURE_POLL_MS);

      let codeSent = false;
      session.acceptInput((data) => {
        const code = data.trim();
        if (codeSent) return "A code was already sent. Start the sign-in again to retry.";
        const problem = claudeCodeProblem(code);
        if (problem) return problem;
        codeSent = true;
        child.stdin.write(`${code}\n`);
        void child.stdin.flush();
        session.verifying();
        return null;
      });

      const exitCode = await Promise.race([child.exited, abortion(session.signal)]);
      if (exitCode !== 0) {
        throw new LoginFailure(
          shown
            ? "Claude Code couldn't finish signing in. Start again."
            : "Claude Code stopped before it showed a sign-in link. Start again.",
        );
      }
    } finally {
      session.signal.removeEventListener("abort", kill);
      if (poll) clearInterval(poll);
      if (grace) clearTimeout(grace);
      if (proc && proc.exitCode === null) proc.kill();
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  },
};
