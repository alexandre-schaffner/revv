// The server calls behind one agent sign-in; its state is `sign-in-state.ts`.

import type { AcpAgentId, LoginEvent, LoginInputResult, LoginMethod } from "@revv/shared";
import { api } from "$lib/api/client";
import { call } from "$lib/api/errors";
import { sseErrorMessage, streamSse } from "$lib/api/sse-stream";

export async function startSignIn(agent: AcpAgentId, method?: LoginMethod): Promise<string> {
  const { jobId } = await call(
    api.api.onboarding.login.post({ agent, ...(method ? { method } : {}) }),
    "Couldn't start the sign-in",
  );
  return jobId;
}

export async function sendSignInInput(jobId: string, data: string): Promise<LoginInputResult> {
  return call(
    api.api.onboarding.login.input.post({ jobId, data }),
    "The sign-in refused the input",
  );
}

/**
 * Stop the server-side sign-in when the panel goes away (skip, agent switch,
 * navigating off), so the vendor CLI doesn't keep running. `keepalive` lets
 * the request outlive the unmount.
 */
export function cancelSignIn(jobId: string): void {
  try {
    void api.api.onboarding.login.cancel
      .post({ jobId }, { fetch: { keepalive: true } })
      .catch(() => {});
  } catch {
    // Best-effort: the server's own deadline stops a straggler.
  }
}

/** Follow a sign-in's frames until `done`; rejects with a message the user can read. */
export async function streamSignIn(
  jobId: string,
  signal: AbortSignal,
  onEvent: (event: LoginEvent) => void,
): Promise<void> {
  try {
    await streamSse<LoginEvent>({
      path: `/api/onboarding/login/stream?jobId=${encodeURIComponent(jobId)}`,
      refused: "The sign-in stream was refused",
      signal,
      onEvent,
    });
  } catch (e) {
    const message = sseErrorMessage(e);
    throw message === null ? e : new Error(message);
  }
}

/** Open a link in the user's browser, through the desktop shell. */
export async function openInBrowser(url: string): Promise<void> {
  try {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url);
  } catch {
    // Best-effort: the link stays on screen to open or copy by hand.
  }
}
