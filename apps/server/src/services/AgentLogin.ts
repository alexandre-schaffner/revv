import {
  type AcpAgentId,
  getAcpAgent,
  type LoginEvent,
  type LoginInputResult,
  type LoginMethod,
} from "@revv/shared";
import { Context, Effect, Layer } from "effect";
import { agentAdapter, agentProcessEnv, invalidateAgentProbes } from "../ai/acp/agents";
import { LoginFailure, type LoginSession } from "../ai/acp/login/types";
import { debug } from "../logger";
import { EventJobRegistry, type Job, type JobSubscription } from "./EventJobRegistry";
import { OnboardingService } from "./Onboarding";

// Signs the user in to an agent with the vendor's own CLI, inside Revv. Each
// agent's adapter supplies the driver (`ai/acp/login/`): Codex through its
// app-server account API, Claude Code through `claude auth login` with the
// browser hand-off captured, and a terminal only where the CLI offers nothing
// else. The driver reports what the user has to do (open a page, enter a
// code); this service turns that into the SSE frames the web renders, bounds
// the flow with a deadline, and confirms the result with the agent's own
// status check. The CLI keeps owning the credentials.
//
// Nothing is persisted: a `kill -9` mid-login just means starting it again,
// and the next status read reflects whatever the CLI wrote to disk.

/** A sign-in the user hasn't finished by then is stopped. */
const LOGIN_TIMEOUT_MS = 5 * 60_000;

/** The reason a sign-in was stopped because the user left it. */
class LoginCancelled extends Error {
  override readonly name = "LoginCancelled";
}

interface LoginMeta {
  readonly method: LoginMethod;
  readonly abort: AbortController;
  /** What the running driver does with input from the UI; null when it takes none. */
  input: ((data: string) => string | null) | null;
}

type LoginJob = Job<LoginEvent, LoginMeta>;

/** The message the user sees for a sign-in that ended without success. */
function failureMessage(err: unknown, signal: AbortSignal): string {
  if (signal.aborted && signal.reason instanceof LoginFailure) return signal.reason.message;
  if (err instanceof LoginFailure) return err.message;
  const detail = err instanceof Error ? err.message : String(err);
  return `The sign-in failed: ${detail}`;
}

export class AgentLoginService extends Context.Service<
  AgentLoginService,
  {
    /**
     * Idempotent per agent and method: a second call returns the running
     * job's id; one for another method replaces it. Agents with no sign-in
     * (opencode) get a job that immediately emits a successful `done`.
     */
    startLogin: (agent: AcpAgentId, method?: LoginMethod) => Effect.Effect<{ jobId: string }>;
    /** Hand the user's input (a pasted code, keystrokes) to the running sign-in. */
    writeInput: (jobId: string, data: string) => Effect.Effect<LoginInputResult>;
    /**
     * Stop the sign-in and retire the job, so an abandoned one (skip, unmount,
     * navigate-away) never leaves the vendor CLI running on the server.
     * Idempotent and safe on unknown/already-finished jobs.
     */
    cancelLogin: (jobId: string) => Effect.Effect<{ ok: boolean }>;
    /**
     * Register a callback that receives every `LoginEvent` for the job: first the
     * full replay buffer (fired synchronously before subscribe returns), then
     * live events. If the job is already terminal the listener fires through the
     * replay and is never registered for live events.
     */
    subscribe: (
      jobId: string,
      onEvent: (event: LoginEvent) => void,
    ) => Effect.Effect<JobSubscription>;
  }
>()("AgentLoginService") {}

export const AgentLoginServiceLive = Layer.effect(
  AgentLoginService,
  Effect.gen(function* () {
    const jobs = new EventJobRegistry<LoginEvent, LoginMeta>("agent-login");
    const onboarding = yield* OnboardingService;

    const runLogin = (job: LoginJob, broadcast: (event: LoginEvent) => void): void => {
      const adapter = agentAdapter(job.agentId);
      const { label } = getAcpAgent(job.agentId);
      const login = adapter.login;
      if (!login) {
        broadcast({ type: "done", success: true });
        return;
      }
      const bin = adapter.resolveBin();
      if (!bin) {
        broadcast({
          type: "done",
          success: false,
          error: `Revv can't find ${label} on this machine, so it can't sign in to it. Install ${label}, then sign in.`,
        });
        return;
      }

      const { abort } = job.meta;
      const timeout = setTimeout(
        () => abort.abort(new LoginFailure("The sign-in timed out. Start it again.")),
        LOGIN_TIMEOUT_MS,
      );
      let verifying = false;
      const session: LoginSession = {
        method: job.meta.method,
        signal: abort.signal,
        interact: (interaction) => broadcast({ type: "interaction", interaction }),
        output: (chunk) => broadcast({ type: "data", chunk }),
        acceptInput: (handler) => {
          job.meta.input = handler;
        },
        verifying: () => {
          if (verifying) return;
          verifying = true;
          broadcast({ type: "phase", phase: "verifying" });
        },
      };

      debug("agent-login", `starting ${job.agentId} sign-in (${job.meta.method})`);
      broadcast({ type: "phase", phase: "starting" });
      void (async () => {
        let error: string | null = null;
        try {
          await login.run(session, { bin, env: agentProcessEnv(job.agentId, "login") });
        } catch (err) {
          error = failureMessage(err, abort.signal);
        } finally {
          clearTimeout(timeout);
          job.meta.input = null;
        }
        // The CLI may have changed the sign-in even when the flow failed.
        invalidateAgentProbes();
        Effect.runFork(onboarding.agentsChanged());
        if (abort.signal.reason instanceof LoginCancelled) return;
        if (error !== null) {
          broadcast({ type: "done", success: false, error });
          return;
        }
        session.verifying();
        const status = await adapter.authStatus();
        broadcast(
          status.authed
            ? { type: "done", success: true }
            : {
                type: "done",
                success: false,
                error: `${label} didn't report a signed-in account. Start the sign-in again.`,
              },
        );
      })();
    };

    /**
     * Stop the job and drop it from the registry. A job still running first
     * sends a failed `done`, so every other subscriber (another window on the
     * same sign-in) closes its stream instead of waiting on a dead job.
     */
    const retire = (job: LoginJob, why: string): void => {
      if (!job.done) jobs.broadcast(job, { type: "done", success: false, error: why });
      job.meta.abort.abort(new LoginCancelled(why));
      jobs.delete(job.jobId);
    };

    return {
      startLogin: (agent, method) =>
        Effect.sync(() => {
          const methods = agentAdapter(agent).login?.methods ?? [];
          const chosen: LoginMethod =
            method && methods.includes(method) ? method : (methods[0] ?? "browser");
          const running = jobs.running(agent);
          if (running && running.meta.method !== chosen) {
            retire(running, "A newer sign-in replaced this one.");
          }
          return jobs.start(
            agent,
            () => ({ method: chosen, abort: new AbortController(), input: null }),
            runLogin,
          );
        }),

      writeInput: (jobId, data) =>
        Effect.sync((): LoginInputResult => {
          const job = jobs.findById(jobId);
          if (!job || job.done || !job.meta.input) {
            return { ok: false, error: "This sign-in isn't waiting for input. Start it again." };
          }
          const problem = job.meta.input(data);
          return problem ? { ok: false, error: problem } : { ok: true };
        }),

      cancelLogin: (jobId) =>
        Effect.sync(() => {
          const job = jobs.findById(jobId);
          if (!job) return { ok: false };
          // Retired so a re-opened sign-in starts fresh rather than rejoining a
          // wedged one; the driver's own cleanup stops the CLI.
          retire(job, "The sign-in was cancelled.");
          return { ok: true };
        }),

      subscribe: (jobId, onEvent) => Effect.sync(() => jobs.subscribe(jobId, onEvent)),
    };
  }),
);
