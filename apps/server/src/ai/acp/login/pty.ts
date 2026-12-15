// The fallback sign-in: the vendor's own interactive login command in a
// pseudo-terminal the web renders, for agents whose CLI offers no other way
// (Cursor). Its first sign-in link is lifted out of the output so the UI can
// offer to open it.

import { findVendorSignInUrl } from "./sign-in-url";
import { type AgentLogin, abortion, LoginFailure } from "./types";

const PTY_COLS = 80;
const PTY_ROWS = 24;
const MAX_URL_SCAN = 64_000;

export function ptyLogin(options: {
  readonly args: readonly string[];
  readonly hosts: readonly string[];
}): AgentLogin {
  return {
    methods: ["browser"],
    run: async (session, { bin, env }) => {
      session.interact({ kind: "terminal", url: null });
      const decoder = new TextDecoder();
      let scan = "";
      let url: string | undefined;
      let proc: ReturnType<typeof Bun.spawn>;
      try {
        proc = Bun.spawn([bin, ...options.args], {
          env,
          terminal: {
            cols: PTY_COLS,
            rows: PTY_ROWS,
            data: (_term, bytes) => {
              const chunk = decoder.decode(bytes, { stream: true });
              if (chunk.length === 0) return;
              session.output(chunk);
              if (url) return;
              scan = (scan + chunk).slice(-MAX_URL_SCAN);
              url = findVendorSignInUrl(scan, options.hosts);
              if (url) session.interact({ kind: "terminal", url });
            },
          },
        });
      } catch (err) {
        throw new LoginFailure(
          `Revv couldn't start the sign-in (${err instanceof Error ? err.message : String(err)}).`,
        );
      }
      const kill = (): void => proc.kill();
      session.signal.addEventListener("abort", kill, { once: true });
      session.acceptInput((data) => {
        proc.terminal?.write(data);
        return null;
      });
      try {
        const code = await Promise.race([proc.exited, abortion(session.signal)]);
        if (code !== 0)
          throw new LoginFailure(`The sign-in exited with code ${code}. Start again.`);
      } finally {
        session.signal.removeEventListener("abort", kill);
        if (proc.exitCode === null) proc.kill();
      }
    },
  };
}
