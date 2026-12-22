import { ACP_AGENT_IDS, type InstallEvent, type LoginEvent } from "@revv/shared";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { Elysia, t } from "elysia";
import { invalidateAgentProbes } from "../ai/acp/agents";
import { user } from "../db/schema";
import { ValidationError } from "../domain/errors";
import { dbTry } from "../effects/db-try";
import type { AppServices } from "../runtime";
import { AgentLoginService } from "../services/AgentLogin";
import { DbService } from "../services/Db";
import { OnboardingService } from "../services/Onboarding";
import { runRoute, withAuth } from "./middleware";
import { literalUnion } from "./schemas";
import { openSse, runStream } from "./sse";

const agentBody = t.Object({ agent: literalUnion(ACP_AGENT_IDS) });
const jobIdField = t.String({ minLength: 1 });

/**
 * Stream a job's events: the owning service replays what the job logged so
 * far, then forwards live events until the terminal `done`. Shared by the
 * install and login streams.
 */
function streamJobEvents<E extends { type: string }>(
  jobId: string | undefined,
  subscribe: (
    jobId: string,
    send: (event: E) => void,
  ) => Effect.Effect<{ found: boolean; unsubscribe: () => void }, never, AppServices>,
  notFoundEvent: E,
): Promise<Response> {
  return runStream(
    Effect.gen(function* () {
      if (!jobId) return yield* new ValidationError({ message: "Missing jobId" });
      const { response, channel } = openSse<E>();
      const send = (event: E): void => {
        channel.send(event);
        if (event.type === "done") channel.done();
      };
      const sub = yield* subscribe(jobId, send);
      if (sub.found) channel.onClose(sub.unsubscribe);
      else send(notFoundEvent);
      return response;
    }),
  );
}

/**
 * - `/complete` and `/reset` flip the `onboardedAt` column the SvelteKit
 *   `OnboardingGate` reads.
 * - `/agent-status` / `/install` / `/login` are the agent step: detect which
 *   CLI agents are set up, run the selected agent's official installer, and
 *   drive its interactive login — each streaming progress over SSE so the
 *   user never leaves the onboarding wizard.
 */
export const onboardingRoutes = new Elysia({ prefix: "/api/onboarding" })
  .use(withAuth)
  .post("/complete", (ctx) =>
    runRoute(
      Effect.flatMap(DbService, ({ db }) =>
        dbTry("complete onboarding", () => {
          const userId = ctx.userId;
          const current = db
            .select({ onboardedAt: user.onboardedAt })
            .from(user)
            .where(eq(user.id, userId))
            .get()?.onboardedAt;
          if (current) return { onboardedAt: current.toISOString() };

          const now = new Date();
          db.update(user)
            .set({ onboardedAt: now, updatedAt: now })
            .where(eq(user.id, userId))
            .run();
          return { onboardedAt: now.toISOString() };
        }),
      ),
    ),
  )
  /**
   * Clear the user's `onboardedAt` so the gate re-shows the flow on next
   * render. Used by the "Replay onboarding" affordance in settings —
   * auth and tracked repos are intentionally untouched. The frontend
   * pairs this with a sessionStorage flag that forces the flow to start
   * from the welcome step rather than honoring its usual resume logic.
   */
  .post("/reset", (ctx) =>
    runRoute(
      Effect.flatMap(DbService, ({ db }) =>
        dbTry("reset onboarding", () =>
          db
            .update(user)
            .set({ onboardedAt: null, updatedAt: new Date() })
            .where(eq(user.id, ctx.userId))
            .run(),
        ),
      ).pipe(Effect.as({ onboardedAt: null })),
    ),
  )
  /**
   * Single detection snapshot the agent-selection step consumes: per agent,
   * whether it is installed and how it is signed in. Drives the picker's
   * installed/needs-sign-in tags and the adaptive Install / Sign-in / Continue CTA.
   */
  .get("/agent-status", async (ctx) => {
    if (ctx.query?.refresh === "1") invalidateAgentProbes();
    return runRoute(Effect.flatMap(OnboardingService, (s) => s.detectAgentStatus()));
  })
  /**
   * Kick off (or join) the install job for the selected registry agent.
   * Idempotent per agent — concurrent requests for the same agent get the
   * same `jobId`. Body: `{ agent: AcpAgentId }`.
   */
  .post(
    "/install",
    (ctx) => runRoute(Effect.flatMap(OnboardingService, (s) => s.startInstall(ctx.body.agent))),
    { body: agentBody },
  )
  .get("/install/stream", (ctx) =>
    streamJobEvents<InstallEvent>(
      ctx.query?.jobId,
      (jobId, send) => Effect.flatMap(OnboardingService, (s) => s.subscribe(jobId, send)),
      { type: "done", success: false, error: "Unknown install job" },
    ),
  )
  /**
   * Kick off (or join) the sign-in for an agent, run by its own CLI; what the
   * user has to do streams back over SSE. Idempotent per agent and method.
   * Body: `{ agent: AcpAgentId, method?: "browser" | "device-code" }`.
   */
  .post(
    "/login",
    (ctx) =>
      runRoute(
        Effect.flatMap(AgentLoginService, (s) => s.startLogin(ctx.body.agent, ctx.body.method)),
      ),
    {
      body: t.Object({
        agent: literalUnion(ACP_AGENT_IDS),
        method: t.Optional(literalUnion(["browser", "device-code"] as const)),
      }),
    },
  )
  /**
   * Hand the user's input to the running sign-in: a pasted code, or
   * keystrokes for a terminal sign-in. Body: `{ jobId, data }`.
   */
  .post(
    "/login/input",
    (ctx) =>
      runRoute(
        Effect.flatMap(AgentLoginService, (s) => s.writeInput(ctx.body.jobId, ctx.body.data)),
      ),
    { body: t.Object({ jobId: jobIdField, data: t.String() }) },
  )
  /**
   * Stop a sign-in the user abandons (skip / unmount / navigate-away), so the
   * vendor CLI it started never orphans on the server. Idempotent. Body: `{ jobId }`.
   */
  .post(
    "/login/cancel",
    (ctx) => runRoute(Effect.flatMap(AgentLoginService, (s) => s.cancelLogin(ctx.body.jobId))),
    { body: t.Object({ jobId: jobIdField }) },
  )
  .get("/login/stream", (ctx) =>
    streamJobEvents<LoginEvent>(
      ctx.query?.jobId,
      (jobId, send) => Effect.flatMap(AgentLoginService, (s) => s.subscribe(jobId, send)),
      { type: "done", success: false, error: "Unknown login job" },
    ),
  );
