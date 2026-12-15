// Codex sign-in through `codex app-server`'s account API, as the ChatGPT
// desktop app does it: `account/login/start` hands back the page to open (or a
// device code), Codex runs the callback and writes `auth.json`, and
// `account/login/completed` says when it is done. Revv never sees a token.

import {
  type CodexAccountResponse,
  type CodexAppServer,
  openCodexAppServer,
} from "../agents/codex-app-server";
import { vendorSignInUrl } from "./sign-in-url";
import { type AgentLogin, abortion, LoginFailure } from "./types";

const CODEX_SIGN_IN_HOSTS = ["openai.com", "chatgpt.com"] as const;
const MAX_USER_CODE = 256;

type LoginStartResponse =
  | { readonly type: "chatgpt"; readonly authUrl: string; readonly loginId: string }
  | {
      readonly type: "chatgptDeviceCode";
      readonly loginId: string;
      readonly userCode: string;
      readonly verificationUrl: string;
    }
  | { readonly type: string };

interface LoginCompleted {
  readonly loginId?: string | null;
  readonly success: boolean;
  readonly error?: string | null;
}

const PORT_IN_USE = /address already in use|EADDRINUSE|port \d+ .*in use/i;
const DEVICE_CODE_DISABLED =
  /device code login is not enabled|device code request failed with status 40[34]/i;

/** A user-facing failure for an error Codex reported while signing in. */
export function codexLoginFailure(message: string | null | undefined): LoginFailure {
  if (message && DEVICE_CODE_DISABLED.test(message)) {
    return new LoginFailure(
      "ChatGPT refused device-code sign-in for this account. Turn on device-code sign-in for Codex in ChatGPT's security settings, or sign in with the browser.",
    );
  }
  if (message && PORT_IN_USE.test(message)) {
    return new LoginFailure(
      "Another Codex sign-in is holding the port its browser callback needs. Close it, or sign in with a device code instead.",
    );
  }
  return new LoginFailure(
    message
      ? `Codex couldn't finish signing in: ${message}`
      : "Codex couldn't finish signing in. Start again.",
  );
}

function isCompleted(value: unknown): value is LoginCompleted {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { success?: unknown }).success === "boolean"
  );
}

/** Resolves with the first completion for `loginId` (or one that names no login). */
function completionOf(server: CodexAppServer): {
  readonly wait: (loginId: string) => Promise<LoginCompleted>;
  readonly stop: () => void;
} {
  const seen: LoginCompleted[] = [];
  let wake: (() => void) | null = null;
  // Subscribed before the start request: Codex may finish before its answer is read.
  const stop = server.onNotification("account/login/completed", (params) => {
    if (!isCompleted(params)) return;
    seen.push(params);
    wake?.();
  });
  const wait = async (loginId: string): Promise<LoginCompleted> => {
    for (;;) {
      const match = seen.find((c) => !c.loginId || c.loginId === loginId);
      if (match) return match;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  };
  return { wait, stop };
}

export const codexLogin: AgentLogin = {
  methods: ["browser", "device-code"],
  run: async (session, { bin, env }) => {
    let server: CodexAppServer;
    try {
      server = await openCodexAppServer(bin, env);
    } catch (err) {
      throw new LoginFailure(
        `Revv couldn't start Codex to sign in (${err instanceof Error ? err.message : String(err)}).`,
      );
    }
    const completions = completionOf(server);
    const aborted = abortion(session.signal);
    let pendingLogin: string | null = null;
    try {
      const started = await Promise.race([
        server.request<LoginStartResponse>(
          "account/login/start",
          session.method === "device-code" ? { type: "chatgptDeviceCode" } : { type: "chatgpt" },
        ),
        aborted,
      ]).catch((err: unknown) => {
        if (session.signal.aborted) throw err;
        throw codexLoginFailure(err instanceof Error ? err.message : null);
      });

      if (started.type === "chatgpt" && "authUrl" in started) {
        const url = vendorSignInUrl(started.authUrl, CODEX_SIGN_IN_HOSTS);
        if (!url) throw new LoginFailure("Codex returned a sign-in link Revv won't open.");
        pendingLogin = started.loginId;
        session.interact({ kind: "browser", url, fallback: { kind: "device-code" } });
      } else if (started.type === "chatgptDeviceCode" && "userCode" in started) {
        const url = vendorSignInUrl(started.verificationUrl, CODEX_SIGN_IN_HOSTS);
        const userCode = started.userCode.trim();
        if (!url || !userCode || userCode.length > MAX_USER_CODE) {
          throw new LoginFailure("Codex returned a device code Revv can't show.");
        }
        pendingLogin = started.loginId;
        session.interact({ kind: "device-code", url, userCode });
      } else {
        throw new LoginFailure("Codex answered the sign-in with something Revv doesn't know.");
      }

      const completed = await Promise.race([
        completions.wait(pendingLogin),
        server.exited.then(() => {
          throw new LoginFailure("Codex stopped before the sign-in finished. Start again.");
        }),
        aborted,
      ]);
      pendingLogin = null;
      if (!completed.success) throw codexLoginFailure(completed.error);

      session.verifying();
      const read = await server
        .request<CodexAccountResponse>("account/read", { refreshToken: false })
        .catch(() => {
          throw new LoginFailure("Codex couldn't confirm the sign-in. Try again.");
        });
      if (!read.account) {
        throw new LoginFailure("Codex didn't report a signed-in account. Start again.");
      }
    } finally {
      completions.stop();
      if (pendingLogin) {
        // Stop Codex's callback server so the next sign-in can bind its port.
        await server
          .request("account/login/cancel", { loginId: pendingLogin }, 5_000)
          .catch(() => {});
      }
      server.close();
    }
  },
};
