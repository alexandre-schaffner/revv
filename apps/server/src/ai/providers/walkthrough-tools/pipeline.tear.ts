// Tear model test of the walkthrough MCP write pipeline (CLAUDE.md invariants
// 3, 4, 5, 12): the agent's tool calls, in any order, possibly in parallel
// and possibly replayed, go through the real handlers into a real migrated
// SQLite database, and the journal must stay a valid A → B → C → D pipeline.
//
//   bunx tear test src/ai/providers/walkthrough-tools/pipeline.tear.ts

import { assert, choice, expect, host, test } from "@anomaly/tear/mbt";
import { RATING_AXES, type WalkthroughStreamEvent } from "@revv/shared";
import { eq } from "drizzle-orm";
import { createDb, type Db } from "../../../db/index";
import { walkthroughs } from "../../../db/schema";
import { orchestratorCompletionBlocker } from "../../../services/walkthrough/completion";
import { applyJudgment } from "../../../services/walkthrough/issue-gate";
import type { IssueCandidate, IssueJudgment } from "../../jev/contracts";
import type { McpToolResult } from "../mcp-tool-gateway";
import {
  completeWalkthroughHandler,
  rateAxisHandler,
  setOverviewHandler,
  setSentimentHandler,
} from "./index";
import {
  addDiffStepHandler,
  addIssueCommentHandler,
  addSemanticStepHandler,
  flagIssueHandler,
} from "./phase-b-handlers";
import {
  addDiffStepSchema,
  addIssueCommentSchema,
  addSemanticStepSchema,
  completeWalkthroughSchema,
  flagIssueSchema,
  rateAxisSchema,
  setOverviewSchema,
  setSentimentSchema,
  type WalkthroughToolContext,
} from "./spec";

const WT = "wt-1";
const PHASES = ["none", "A", "B", "C", "D"] as const;
type Phase = (typeof PHASES)[number];
const rank = (p: string) => PHASES.indexOf(p as Phase);

type Act =
  | { t: "overview" }
  | { t: "chapter"; sidx: number; journey: boolean }
  | { t: "block"; sidx: number; step: number; artifact: boolean }
  | { t: "flag"; title: string; anchored: boolean; sidx: number; step: number }
  | { t: "comment"; pick: number; line: number }
  | { t: "sentiment" }
  | { t: "rate"; axis: string; rationale: string }
  | { t: "complete" }
  | { t: "replay" }
  | { t: "judge"; verdict: "discard" | "relabel" | "keep" }
  | { t: "end"; status: "superseded" | "error" | "complete" };

interface Call {
  readonly tool: string;
  readonly input: unknown;
}

interface App {
  db: Db;
  events: WalkthroughStreamEvent[];
  issueIds: string[];
  lastOk: Call | null;
  /** Judgments flag_issue scheduled that haven't landed, oldest first. */
  pending: { issueId: string; candidate: IssueCandidate }[];
  retracted: Set<string>;
  active: Set<{ overlapped: boolean }>;
  bug: string | undefined;
}

interface Reply {
  readonly act: Act["t"];
  readonly tool: string;
  readonly isError: boolean;
  readonly text: string;
  readonly overlapped: boolean;
  readonly changed: boolean;
  readonly phaseBefore: string;
  readonly phaseAfter: string;
  readonly advancedEvents: number;
  readonly blockerAfter: string | null;
  readonly status: string;
  readonly journalAfter: string;
}

// Every table, minus timestamps, so "nothing was written" can be checked
// without knowing which tables a handler touches.
function journal(db: Db, strip: RegExp = /(_at|At)$/): string {
  const client = db.$client;
  const tables = client
    .query(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '%drizzle%' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as { name: string }[];
  const out: Record<string, unknown[]> = {};
  for (const { name } of tables) {
    const rows = client.query(`SELECT * FROM "${name}"`).all() as Record<string, unknown>[];
    if (rows.length === 0) continue;
    out[name] = rows
      .map((row) => Object.fromEntries(Object.entries(row).filter(([k]) => !strip.test(k))))
      .map((row) => JSON.stringify(row))
      .sort();
  }
  return JSON.stringify(out);
}

function phaseOf(db: Db): string {
  return (
    db
      .select({ p: walkthroughs.lastCompletedPhase })
      .from(walkthroughs)
      .where(eq(walkthroughs.id, WT))
      .get()?.p ?? "?"
  );
}

const tick = () => new Promise<void>((resolve) => queueMicrotask(resolve));

function context(app: App): WalkthroughToolContext {
  return {
    db: app.db,
    walkthroughId: WT,
    emit: (e) => {
      app.events.push(e);
    },
    broadcastThreadEvent: () => {},
    jev: {
      scheduleIssueJudgment: (issueId, candidate) => {
        app.pending.push({ issueId, candidate });
      },
      // The real tracker drains every scheduled judgment; here each lands as
      // a plain relabel-free score.
      awaitIssueJudgments: async () => {
        await tick();
        while (app.pending.length > 0) landJudgment(app, "keep");
      },
      issueRetracted: (id) => app.retracted.has(id),
      // An awaited judgment, so parallel calls interleave the way they do
      // against the real Jev client.
      judgeArtifact: async (html) => {
        await tick();
        await tick();
        return html.includes("bad")
          ? { failed: ["live-state", "variable", "verdict"], reject: true }
          : { failed: [], reject: false };
      },
      scheduleProseCheck: () => {},
      takeProseAdvice: () => null,
    },
  } as WalkthroughToolContext;
}

/** Lands the oldest scheduled judgment through the real journal side (issue-gate.ts). */
function landJudgment(app: App, verdict: "discard" | "relabel" | "keep"): void {
  const next = app.pending.shift();
  if (!next) return;
  const judgment: IssueJudgment = {
    score: verdict === "discard" ? 0.05 : 0.7,
    lowSignal: false,
    discard: verdict === "discard",
    severity: verdict === "relabel" ? "critical" : null,
  };
  applyJudgment(app.db, WT, next.issueId, next.candidate, judgment, {
    emit: (e) => {
      app.events.push(e);
    },
    broadcastThread: () => {},
    markRetracted: (id) => {
      app.retracted.add(id);
    },
  });
}

function statusOf(db: Db): string {
  return (
    db.select({ s: walkthroughs.status }).from(walkthroughs).where(eq(walkthroughs.id, WT)).get()
      ?.s ?? "?"
  );
}

const md = (content: string) => ({ markdown: { content } });

function callFor(app: App, a: Act): Call | null {
  switch (a.t) {
    case "overview":
      return { tool: "set_overview", input: { summary: "What changed and why." } };
    case "chapter":
      return {
        tool: "add_semantic_step",
        input: {
          semantic_step_index: a.sidx,
          title: a.journey ? "How we got here" : `Chapter ${a.sidx}`,
          initial_block: md(`Opening of chapter ${a.sidx}.`),
        },
      };
    case "block":
      return {
        tool: "add_diff_step",
        input: {
          semantic_step_index: a.sidx,
          step_index: a.step,
          ...(a.artifact
            ? { artifact: { html: "<!doctype html><p>bad</p>", annotation: null } }
            : md(`Block ${a.sidx}.${a.step}.`)),
        },
      };
    case "flag":
      return {
        tool: "flag_issue",
        input: {
          severity: "warning",
          title: a.title,
          description: "One-line label.",
          block_refs: [{ semantic_step_index: a.sidx, step_index: a.step }],
          file_path: a.anchored ? "src/a.ts" : null,
          start_line: a.anchored ? 10 : null,
          end_line: a.anchored ? 12 : null,
        },
      };
    case "comment": {
      const id = app.issueIds[a.pick % Math.max(1, app.issueIds.length)] ?? "no-such-issue";
      return {
        tool: "add_issue_comment",
        input: {
          issue_id: id,
          file_path: "src/a.ts",
          start_line: a.line,
          end_line: a.line,
          diff_side: "new",
          body: "Explain.",
        },
      };
    }
    case "sentiment":
      return { tool: "set_sentiment", input: { markdown: "Ship it after the fix." } };
    case "rate":
      return {
        tool: "rate_axis",
        input: {
          axis: a.axis,
          verdict: "pass",
          confidence: "high",
          rationale: a.rationale,
          details: "Checked.",
          citations: [],
          block_refs: [],
        },
      };
    case "complete":
      return { tool: "complete_walkthrough", input: {} };
    case "replay":
      return app.lastOk;
    case "judge":
    case "end":
      return null;
  }
}

const TOOLS: Record<
  string,
  {
    schema: { parse: (v: unknown) => unknown };
    handler: (ctx: WalkthroughToolContext, input: never) => Promise<McpToolResult>;
  }
> = {
  set_overview: { schema: setOverviewSchema, handler: setOverviewHandler },
  add_semantic_step: { schema: addSemanticStepSchema, handler: addSemanticStepHandler },
  add_diff_step: { schema: addDiffStepSchema, handler: addDiffStepHandler },
  flag_issue: { schema: flagIssueSchema, handler: flagIssueHandler },
  add_issue_comment: { schema: addIssueCommentSchema, handler: addIssueCommentHandler },
  set_sentiment: { schema: setSentimentSchema, handler: setSentimentHandler },
  rate_axis: { schema: rateAxisSchema, handler: rateAxisHandler },
  complete_walkthrough: { schema: completeWalkthroughSchema, handler: completeWalkthroughHandler },
};

const pipeline = host<App, Act, Reply, { phase: string; journal: string }>({
  open: (ctx) => {
    const db = createDb(":memory:");
    db.$client.run("PRAGMA foreign_keys = OFF");
    const now = new Date().toISOString();
    db.insert(walkthroughs)
      .values({
        id: WT,
        reviewSessionId: "session-1",
        pullRequestId: "repo-1:1",
        status: "generating",
        lastCompletedPhase: "none",
        mode: ctx.seed % 2n === 0n ? "reviewer" : "author",
        generatedAt: now,
        modelUsed: "test",
        tokenUsage: "{}",
        prHeadSha: "deadbeef",
      })
      .run();
    return {
      db,
      events: [],
      issueIds: [],
      lastOk: null,
      pending: [],
      retracted: new Set(),
      active: new Set(),
      bug: ctx.bug,
    };
  },
  act: (app, a) => runCall(app, a),
  // The agent sends independent tool calls in parallel (rate_axis, flag_issue
  // with add_diff_step, ...): every action of a round starts in the same tick.
  round: (app, actions) => Promise.all(actions.map((a) => runCall(app, a))),
  observe: (app) => ({ phase: phaseOf(app.db), journal: journal(app.db) }),
  close: (app) => {
    app.db.$client.close();
  },
});

async function runCall(app: App, a: Act): Promise<Reply> {
  if (a.t === "judge" || a.t === "end") return runLifecycle(app, a);
  const call = callFor(app, a);
  if (!call) throw new Error("replay with nothing to replay");
  const tool = TOOLS[call.tool];
  if (!tool) throw new Error(`unknown tool ${call.tool}`);
  // A replayed flag_issue re-schedules its judgment and is a no-op once that
  // lands (judgments are cached on content); until then it shows the
  // agent's severity unscored, so those columns are left out of the check.
  const strip =
    a.t === "replay" && call.tool === "flag_issue"
      ? /(_at|At)$|^advisory_score$|^severity$/
      : undefined;
  const before = journal(app.db, strip);
  const phaseBefore = phaseOf(app.db);
  const eventsBefore = app.events.length;
  // Any call running at the same time as this one makes it overlapped:
  // then its before/after journals include the other call's writes.
  // The gate drains the judgments in flight before it validates, so their
  // writes land inside its call.
  const me = {
    overlapped:
      app.active.size > 0 || (call.tool === "complete_walkthrough" && app.pending.length > 0),
  };
  for (const other of app.active) other.overlapped = true;
  app.active.add(me);
  let result: McpToolResult;
  try {
    const input = tool.schema.parse(call.input) as never;
    result = await tool.handler(context(app), input);
    // Planted bug: a rate_axis that advances to D on its first axis.
    if (app.bug === "early-d" && call.tool === "rate_axis" && !result.isError) {
      app.db
        .update(walkthroughs)
        .set({ lastCompletedPhase: "D" })
        .where(eq(walkthroughs.id, WT))
        .run();
    }
  } finally {
    app.active.delete(me);
  }
  const overlapped = me.overlapped;
  const text = result.content.map((c) => c.text).join("");
  if (!result.isError) {
    app.lastOk = call;
    const id = /\(id: ([0-9a-f]{64})\)/.exec(text)?.[1];
    if (id && !app.issueIds.includes(id)) app.issueIds.push(id);
  }
  return {
    act: a.t,
    tool: call.tool,
    isError: result.isError === true,
    text: text.slice(0, 300),
    overlapped,
    changed: journal(app.db, strip) !== before,
    status: statusOf(app.db),
    journalAfter: journal(app.db),
    phaseBefore,
    phaseAfter: phaseOf(app.db),
    advancedEvents: app.events.slice(eventsBefore).filter((e) => e.type === "phase:advanced")
      .length,
    blockerAfter: orchestratorCompletionBlocker(app.db, WT),
  };
}

// What the orchestrator and the background judgments do to the row: a
// judgment landing, and the run ending (a supersede, a Stop, or completion,
// which drains the judgments first, as run.ts does).
async function runLifecycle(app: App, a: Extract<Act, { t: "judge" | "end" }>): Promise<Reply> {
  const phaseBefore = phaseOf(app.db);
  const before = journal(app.db);
  const me = { overlapped: true };
  for (const other of app.active) other.overlapped = true;
  app.active.add(me);
  await tick();
  app.active.delete(me);
  if (a.t === "judge") {
    landJudgment(app, a.verdict);
  } else {
    if (a.status === "complete") while (app.pending.length > 0) landJudgment(app, "keep");
    // settle writes a terminal status only from generating.
    const may =
      statusOf(app.db) === "generating" &&
      (a.status !== "complete" || orchestratorCompletionBlocker(app.db, WT) === null);
    if (may) {
      app.db.update(walkthroughs).set({ status: a.status }).where(eq(walkthroughs.id, WT)).run();
    }
  }
  return {
    act: a.t,
    tool: a.t === "judge" ? `judgment:${a.verdict}` : `orchestrator:${a.status}`,
    isError: false,
    text: "",
    overlapped: true,
    changed: journal(app.db) !== before,
    phaseBefore,
    phaseAfter: phaseOf(app.db),
    advancedEvents: 0,
    blockerAfter: orchestratorCompletionBlocker(app.db, WT),
    status: statusOf(app.db),
    journalAfter: journal(app.db),
  };
}

interface State {
  maxPhase: number;
  replayable: boolean;
  /** The journal when the row stopped generating: nothing may change it after (invariant 7). */
  frozen: string | null;
}

export default test<Act, State, { pipeline: typeof pipeline }>({
  id: "walkthrough-pipeline",
  description:
    "the walkthrough MCP write tools keep the journal a valid A→B→C→D pipeline under any call order, parallel calls and replays",
  maxSteps: 60,
  concurrency: 2,
  bug: "early-d",
  hosts: { pipeline },
  state: () => ({ maxPhase: 0, replayable: false, frozen: null }),
  choices: (w) => [
    choice<Act>({ t: "overview" }, 2),
    choice<Act>({ t: "chapter", sidx: 0, journey: true }, 2),
    choice<Act>({ t: "chapter", sidx: 0, journey: false }),
    choice<Act>({ t: "chapter", sidx: 1, journey: false }, 2),
    choice<Act>({ t: "chapter", sidx: 2, journey: false }),
    choice<Act>({ t: "block", sidx: 0, step: 1, artifact: false }, 2),
    choice<Act>({ t: "block", sidx: 1, step: 1, artifact: false }),
    choice<Act>({ t: "block", sidx: 0, step: 2, artifact: true }),
    choice<Act>({ t: "block", sidx: 3, step: 0, artifact: false }),
    choice<Act>({ t: "flag", title: "Race", anchored: true, sidx: 0, step: 0 }, 2),
    choice<Act>({ t: "flag", title: "Docs", anchored: false, sidx: 0, step: 1 }),
    choice<Act>({ t: "comment", pick: 0, line: 10 }, 2),
    choice<Act>({ t: "comment", pick: 1, line: 11 }),
    choice<Act>({ t: "sentiment" }, 2),
    ...RATING_AXES.map((axis) =>
      choice<Act>({ t: "rate", axis, rationale: "Read the callers." }, 2),
    ),
    choice<Act>({ t: "rate", axis: "tests", rationale: "  " }),
    choice<Act>({ t: "complete" }, 2),
    ...(w.state.replayable ? [choice<Act>({ t: "replay" }, 2)] : []),
    ...(w.apps.pipeline.pending.length > 0
      ? [
          choice<Act>({ t: "judge", verdict: "discard" }, 2),
          choice<Act>({ t: "judge", verdict: "relabel" }),
          choice<Act>({ t: "judge", verdict: "keep" }),
        ]
      : []),
    ...(w.state.frozen === null
      ? [
          choice<Act>({ t: "end", status: "superseded" }),
          choice<Act>({ t: "end", status: "error" }),
          choice<Act>({ t: "end", status: "complete" }, 2),
        ]
      : []),
  ],
  act(w, a) {
    w.hosts.pipeline.send(a);
  },
  reply(w, _sent, raw) {
    const r = raw as Reply;
    if (!r.isError && !r.tool.includes(":")) w.state.replayable = true;
    if (r.status !== "generating" && w.state.frozen === null) w.state.frozen = r.journalAfter;
    w.state.maxPhase = Math.max(w.state.maxPhase, rank(r.phaseAfter));
    if (!r.overlapped)
      assert(rank(r.phaseAfter) >= rank(r.phaseBefore), `${r.tool} moved the phase back`);
    const label = `${r.tool} (${r.act}) -> ${r.isError ? "refused" : "ok"}: ${r.text}`;
    // Invariant 5: a refused call writes nothing.
    if (r.isError && !r.overlapped)
      assert(!r.changed, `refused call wrote to the journal: ${label}`);
    // Invariant 3: a replay is a no-op.
    if (r.act === "replay" && !r.isError && !r.overlapped)
      assert(!r.changed, `replayed call changed the journal: ${label}`);
    // The phase:advanced event goes out exactly when this call moved the phase.
    if (!r.overlapped) {
      expect(r.advancedEvents, `phase:advanced events for ${label}`).toEqual(
        r.phaseBefore === r.phaseAfter ? 0 : 1,
      );
    }
    // Invariant 12: the gate and the orchestrator decide on one journal check.
    if (r.tool === "complete_walkthrough" && !r.isError && !r.overlapped) {
      expect(r.blockerAfter, `orchestrator blocker after the gate passed`).toEqual(null);
    }
  },
  check(w) {
    const snap = w.snapshots.pipeline;
    if (w.state.frozen !== null) {
      expect(JSON.parse(snap.journal), "the journal after the row stopped generating").toEqual(
        JSON.parse(w.state.frozen),
      );
    }
    const phase = rank(snap.phase);
    assert(phase >= 0, `unknown phase ${snap.phase}`);
    assert(phase >= w.state.maxPhase, `phase went backwards to ${snap.phase}`);
    const j = JSON.parse(snap.journal) as Record<string, string[]>;
    const rows = (t: string) => (j[t] ?? []).map((r) => JSON.parse(r) as Record<string, unknown>);
    const wt = rows("walkthroughs")[0] ?? {};
    const chapters = rows("walkthrough_semantic_steps");
    const blocks = rows("walkthrough_blocks").filter((b) => b.phase === "diff_analysis");
    const ratings = rows("walkthrough_ratings");
    const issues = rows("walkthrough_issues");
    const chapterIdx = new Set(chapters.map((c) => c.semantic_step_index));
    for (const b of blocks)
      assert(
        chapterIdx.has(b.semantic_step_index),
        `orphan block in chapter ${b.semantic_step_index}`,
      );
    for (const c of chapters)
      assert(
        blocks.some((b) => b.semantic_step_index === c.semantic_step_index),
        `empty chapter ${c.semantic_step_index}`,
      );
    const blockIds = new Set(blocks.map((b) => b.id));
    for (const i of issues) {
      for (const id of JSON.parse(String(i.block_ids)) as string[])
        assert(blockIds.has(id), `issue ${i.title} cites missing block ${id}`);
    }
    if (phase >= rank("A")) assert(String(wt.summary).length > 0, "phase A without a summary");
    if (phase >= rank("B"))
      assert(chapters.length > 0 && blocks.length > 0, "phase B without a chapter and block");
    if (phase >= rank("C"))
      assert(String(wt.sentiment ?? "").length > 0, "phase C without a sentiment");
    if (phase === rank("D")) {
      const rated = new Set(
        ratings.filter((r) => String(r.rationale).trim().length > 0).map((r) => r.axis),
      );
      const missing = RATING_AXES.filter((a) => !rated.has(a));
      expect(missing, "axes without a rationale at phase D").toEqual([]);
    }
  },
});
