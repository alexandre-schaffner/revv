// A minimal client for `codex app-server`: Codex's own JSON-RPC API over
// stdio (newline-delimited JSON), which the ChatGPT desktop app and the IDE
// extensions drive. Revv uses it only for the account surface: `account/read`
// to tell a signed-in Codex from a signed-out one, and `account/login/*` to
// sign in, so the Codex CLI keeps owning `auth.json`.
//
// Each use spawns a short-lived server and closes it; nothing here is pooled
// or persisted.

import { homedir } from "node:os";

const CLIENT_INFO = { name: "revv", title: "Revv", version: "1" } as const;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const KILL_GRACE_MS = 3_000;
const STDERR_TAIL = 4_000;

/** An error Codex answered a request with, or a request that never got an answer. */
export class CodexAppServerError extends Error {
  override readonly name = "CodexAppServerError";
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface CodexAppServer {
  request<T>(method: string, params: unknown, timeoutMs?: number): Promise<T>;
  /** Calls `handler` with each notification's params; returns the unsubscribe. */
  onNotification(method: string, handler: (params: unknown) => void): () => void;
  /** Settles with the exit code once the server exits. */
  readonly exited: Promise<number>;
  close(): void;
}

async function readLines(
  stream: ReadableStream<Uint8Array>,
  onLine: (line: string) => void,
): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) onLine(line);
      newline = buffer.indexOf("\n");
    }
  }
}

function parseMessage(line: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Start `codex app-server` and complete its `initialize` handshake. Runs in the
 * home directory so no project's `.codex` config applies. Throws when the
 * binary can't start or the handshake fails.
 */
export async function openCodexAppServer(
  bin: string,
  env: Record<string, string>,
  timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<CodexAppServer> {
  const proc = Bun.spawn([bin, "app-server"], {
    cwd: homedir(),
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const pending = new Map<number, PendingRequest>();
  const listeners = new Map<string, Set<(params: unknown) => void>>();
  let nextId = 1;
  let stderr = "";
  let closed = false;

  const failAll = (err: Error): void => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(err);
    }
    pending.clear();
  };

  const send = (message: Record<string, unknown>): void => {
    if (closed) throw new CodexAppServerError("Codex app-server is closed");
    proc.stdin.write(`${JSON.stringify(message)}\n`);
    void proc.stdin.flush();
  };

  const settle = (id: number, message: Record<string, unknown>): void => {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    clearTimeout(request.timer);
    const error = message.error as { message?: unknown } | undefined;
    if (error) {
      request.reject(
        new CodexAppServerError(
          typeof error.message === "string" ? error.message : "Codex returned an error",
        ),
      );
    } else {
      request.resolve(message.result);
    }
  };

  const handleLine = (line: string): void => {
    const message = parseMessage(line);
    if (!message) return;
    const id = message.id;
    const method = typeof message.method === "string" ? message.method : null;
    if (method !== null && (typeof id === "number" || typeof id === "string")) {
      // A request from the server (an approval, an elicitation): the account
      // calls Revv makes never need one, so decline it rather than leave it hanging.
      send({ id, error: { code: -32601, message: `Revv does not handle ${method}` } });
      return;
    }
    if (method !== null) {
      for (const handler of listeners.get(method) ?? []) handler(message.params);
      return;
    }
    if (typeof id === "number") settle(id, message);
  };

  void readLines(proc.stdout, handleLine).catch(() => {});
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of proc.stderr) {
      stderr = (stderr + decoder.decode(chunk, { stream: true })).slice(-STDERR_TAIL);
    }
  })().catch(() => {});

  const exited = proc.exited.then((code) => {
    closed = true;
    const tail = stderr.trim().split("\n").at(-1)?.trim();
    failAll(
      new CodexAppServerError(
        `Codex app-server exited with code ${code}${tail ? `: ${tail}` : ""}`,
      ),
    );
    return code;
  });

  const request = <T>(method: string, params: unknown, ms = timeoutMs): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new CodexAppServerError(`Codex did not answer ${method} in time`));
      }, ms);
      pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      try {
        send({ id, method, ...(params === undefined ? {} : { params }) });
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

  const close = (): void => {
    if (closed) return;
    closed = true;
    failAll(new CodexAppServerError("Codex app-server closed"));
    try {
      proc.stdin.end();
    } catch {
      /* already closed */
    }
    proc.kill();
    const killer = setTimeout(() => proc.kill("SIGKILL"), KILL_GRACE_MS);
    void proc.exited.finally(() => clearTimeout(killer));
  };

  try {
    await request("initialize", {
      clientInfo: CLIENT_INFO,
      capabilities: { experimentalApi: true },
    });
    send({ method: "initialized" });
  } catch (err) {
    close();
    throw err;
  }

  return {
    request,
    onNotification: (method, handler) => {
      const set = listeners.get(method) ?? new Set();
      set.add(handler);
      listeners.set(method, set);
      return () => set.delete(handler);
    },
    exited,
    close,
  };
}

/** `account/read`'s answer, narrowed to what Revv reads. */
export interface CodexAccountResponse {
  readonly account?: {
    readonly type: string;
    readonly email?: string | null;
    readonly planType?: string | null;
  } | null;
  readonly requiresOpenaiAuth: boolean;
}

/** Who Codex is signed in as, from `account/read`. */
export type CodexAccountProbe =
  | {
      readonly kind: "account";
      readonly type: string;
      readonly email: string | null;
      readonly planType: string | null;
    }
  /** Codex needs an OpenAI sign-in and has none. */
  | { readonly kind: "signed-out" }
  /** The configured model provider needs no OpenAI sign-in. */
  | { readonly kind: "not-required" }
  | { readonly kind: "unknown"; readonly reason: string };

export function codexAccountProbe(response: CodexAccountResponse): CodexAccountProbe {
  const account = response.account;
  if (account) {
    return {
      kind: "account",
      type: account.type,
      email: account.email?.trim() || null,
      planType: account.planType?.trim() || null,
    };
  }
  return response.requiresOpenaiAuth ? { kind: "signed-out" } : { kind: "not-required" };
}

/** Ask Codex who it is signed in as. Never throws: a failed probe is `unknown`. */
export async function readCodexAccount(
  bin: string,
  env: Record<string, string>,
  timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<CodexAccountProbe> {
  let server: CodexAppServer | null = null;
  try {
    server = await openCodexAppServer(bin, env, timeoutMs);
    return codexAccountProbe(
      await server.request<CodexAccountResponse>("account/read", { refreshToken: false }),
    );
  } catch (err) {
    return { kind: "unknown", reason: err instanceof Error ? err.message : String(err) };
  } finally {
    server?.close();
  }
}
