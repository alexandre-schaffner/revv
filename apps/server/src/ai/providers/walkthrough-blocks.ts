// Block content for every tool that writes `walkthrough_blocks`: the
// generation pipeline and the post-completion edit path accept the same four
// variants (markdown | code | diff | artifact), check them with the same rules
// (`prepareBlock`), hold an artifact to the craft bar (`artifactRefusal`) and
// write them through `writeBlock` (invariant 4).

import type { WalkthroughBlock } from "@revv/shared";
import { parseHunkHeader } from "@revv/shared";
import { and, eq } from "drizzle-orm";
import type { z } from "zod";
import type { Db } from "../../db";
import { walkthroughBlocks } from "../../db/schema/walkthrough-blocks";
import { blockId, blockOrder } from "../../services/walkthrough/content";
import { type ArtifactJudge, renderArtifactRejection } from "../jev/artifact-quality";
import { prLensDiagramError } from "./prlens-doc";
import type {
  artifactBlockField,
  codeBlockSchema,
  diffBlockSchema,
} from "./walkthrough-content-schema";

/**
 * Max serialized artifact HTML, enforced identically on both write paths. The
 * document is persisted verbatim and later rendered in a sandboxed iframe; the
 * cap keeps a runaway model from writing a multi-megabyte block into SQLite.
 */
export const MAX_ARTIFACT_HTML_BYTES = 256 * 1024;

/** The four mutually-exclusive block-content variants, as the tool schemas decode them. */
export interface BlockVariantInput {
  readonly markdown?: { readonly content: string } | null | undefined;
  readonly code?: z.output<typeof codeBlockSchema> | null | undefined;
  readonly diff?: z.output<typeof diffBlockSchema> | null | undefined;
  readonly artifact?: z.output<typeof artifactBlockField>;
}

type PositionKey = "id" | "order" | "semanticStepIndex" | "stepIndex";
type ContentOf<B> = B extends WalkthroughBlock ? Omit<B, PositionKey> : never;

/** A block's content as it is persisted, without its position. */
export type BlockContent = ContentOf<WalkthroughBlock>;

function presentVariants(input: BlockVariantInput): BlockContent[] {
  const present: BlockContent[] = [];
  if (input.markdown) present.push({ type: "markdown", content: input.markdown.content });
  if (input.code) {
    present.push({
      type: "code",
      filePath: input.code.file_path,
      startLine: input.code.start_line,
      endLine: input.code.end_line,
      language: input.code.language,
      content: input.code.content,
      annotation: input.code.annotation,
    });
  }
  if (input.diff) {
    present.push({
      type: "diff",
      filePath: input.diff.file_path,
      patch: normalizeDiffPatch(input.diff.patch),
      annotation: input.diff.annotation,
    });
  }
  if (input.artifact) {
    present.push({
      type: "artifact",
      html: input.artifact.html,
      annotation: input.artifact.annotation,
    });
  }
  return present;
}

/**
 * The block a tool call describes, or why it is refused: exactly one variant
 * (`countError` otherwise, worded by the tool), non-empty, within size, and
 * its diagrams valid.
 */
export function prepareBlock(
  input: BlockVariantInput,
  countError: string,
): { readonly block: BlockContent } | { readonly error: string } {
  const [block, ...others] = presentVariants(input);
  if (block === undefined || others.length > 0) return { error: countError };
  const contentError = blockContentError(input);
  if (contentError) return { error: contentError };
  return { block };
}

/**
 * Why `block` is refused by the artifact craft bar, or null. Awaited before
 * the write: a block refused after it landed would leave a hole in its
 * chapter's `step_index` sequence.
 */
export async function artifactRefusal(
  judge: ArtifactJudge,
  block: BlockContent,
  chapterTitle: string,
): Promise<string | null> {
  if (block.type !== "artifact") return null;
  const verdict = await judge(block.html, { chapterTitle, annotation: block.annotation });
  return verdict.reject ? renderArtifactRejection(verdict) : null;
}

function emptyBlockError(input: BlockVariantInput): string | null {
  if (input.markdown && input.markdown.content.trim().length === 0) {
    return "Error: markdown block requires non-empty content. Either fill it in or omit the block.";
  }
  if (input.code && input.code.content.trim().length === 0) {
    return "Error: code block requires non-empty content. Use a markdown block if you only want to write prose; an annotation without code reads as commentary about nothing.";
  }
  if (input.diff && input.diff.patch.trim().length === 0) {
    return "Error: diff block requires a non-empty patch. Use a markdown block for prose-only content.";
  }
  if (input.artifact) {
    const html = input.artifact.html.trim();
    if (html.length === 0) {
      return "Error: artifact block requires non-empty html. Use a markdown block for prose-only content.";
    }
    const byteLength = new TextEncoder().encode(input.artifact.html).byteLength;
    if (byteLength > MAX_ARTIFACT_HTML_BYTES) {
      return `Error: artifact html is too large (${byteLength} bytes). Keep artifacts under ${MAX_ARTIFACT_HTML_BYTES} bytes.`;
    }
  }
  return null;
}

/**
 * Every field of a block whose markdown the web app scans for `prlens` fences:
 * prose content, and the annotation beside a code, diff or artifact block.
 */
function diagramBearingFields(input: BlockVariantInput): readonly (readonly [string, string])[] {
  const fields: (readonly [string, string])[] = [];
  if (input.markdown) fields.push(["markdown block content", input.markdown.content]);
  if (input.code?.annotation) fields.push(["code block annotation", input.code.annotation]);
  if (input.diff?.annotation) fields.push(["diff block annotation", input.diff.annotation]);
  if (input.artifact?.annotation) {
    fields.push(["artifact block annotation", input.artifact.annotation]);
  }
  return fields;
}

/**
 * Diagram validation is a hard rejection rather than the warn-and-save the
 * artifact theming lint uses, because the two failures differ in kind. A
 * hardcoded color still renders — wrong in one theme, readable in the other.
 * A rejected graph document renders nothing at all: the reader gets a schema
 * error and a JSON dump in the middle of the prose. Since the block write is
 * an idempotent upsert, erroring costs one retry and leaves nothing behind.
 */
export function blockContentError(input: BlockVariantInput): string | null {
  const empty = emptyBlockError(input);
  if (empty) return empty;

  for (const [label, markdown] of diagramBearingFields(input)) {
    const diagram = prLensDiagramError(markdown, label);
    if (diagram) return diagram;
  }
  return null;
}

const FUNCTIONAL_COLOR_RE = /\b(rgb|rgba|hsl|hsla|hwb|oklch|oklab|lab|lch|color)\s*\(/i;
const HEX_COLOR_VALUE_RE = /[:\s]#[0-9a-fA-F]{3,8}\b/;
const FONT_FAMILY_DECL_RE = /font-family\s*:\s*([^;{}]+)/gi;
const GENERIC_FONT_FAMILIES = new Set([
  "inherit",
  "initial",
  "unset",
  "revert",
  "sans-serif",
  "serif",
  "monospace",
  "system-ui",
  "ui-sans-serif",
  "ui-monospace",
  "cursive",
  "fantasy",
]);

function isGenericFontFamilyList(value: string): boolean {
  const families = value
    .split(",")
    .map((family) => family.trim().toLowerCase())
    .filter((family) => family.length > 0);

  return families.length > 0 && families.every((family) => GENERIC_FONT_FAMILIES.has(family));
}

/**
 * Best-effort theme-safety lint for artifact HTML. Warn-only by design: the
 * write still succeeds, and callers append the returned message to the MCP
 * success result so the agent can self-correct on later blocks.
 */
export function artifactThemingWarning(input: BlockVariantInput): string | null {
  if (!input.artifact) return null;

  const html = input.artifact.html;
  const issues = new Set<string>();

  if (HEX_COLOR_VALUE_RE.test(html)) {
    // Warn-only accepts the residual false positive where an all-hex id selector
    // like `#fad { ... }` appears after whitespace.
    issues.add("hex color literal");
  }
  if (FUNCTIONAL_COLOR_RE.test(html)) {
    issues.add("rgb()/hsl()/oklch() color");
  }

  for (const match of html.matchAll(FONT_FAMILY_DECL_RE)) {
    const value = match[1];
    if (!value) continue;
    if (value.includes("var(--font")) continue;
    if (isGenericFontFamilyList(value)) continue;
    issues.add("literal font-family");
    break;
  }

  if (issues.size === 0) return null;

  return `Warning: this artifact hardcodes styling that won't adapt to light/dark theme (found: ${Array.from(issues).join(", ")}). Style with the injected theme variables instead — var(--color-bg-primary), var(--color-accent), var(--font-sans)/var(--font-mono), var(--radius-card) — so it matches the app and flips with the theme. The block was saved; correct it in this or a later block.`;
}

/**
 * Any markup or code that could give the reader something to click, type in,
 * or toggle. Deliberately broad — a false negative (an interactive artifact we
 * fail to recognise) would produce a wrong warning, which is worse than a
 * missed one, since the check is advisory.
 */
const INTERACTIVE_RE =
  /<(button|input|select|textarea|details|summary)\b|addEventListener\s*\(|\son(click|change|input|keydown|pointerdown)\s*=/i;

/**
 * Warn when an artifact has no way for the reader to drive it. A static
 * artifact is a markdown block that cost a sandboxed iframe: the one thing the
 * block type exists for is the interaction. Warn-only, like the theming lint —
 * the write succeeds and the agent can correct the next block.
 */
export function artifactInteractivityWarning(input: BlockVariantInput): string | null {
  if (!input.artifact) return null;
  if (INTERACTIVE_RE.test(input.artifact.html)) return null;

  return "Warning: this artifact has no interactive control (no button, input, or event listener), so it is a picture the reader cannot drive — which a markdown block does better and cheaper. An artifact needs something to vary (step the trace, toggle the proposed fix, pick the input) plus a live state readout and a verdict. The block was saved; either replace it with markdown or give it a control.";
}

/**
 * The type ceiling an artifact must stay under. The injected baseline sets the
 * root to 13px sans against 16px walkthrough prose, so an artifact only ever
 * sizes *down*; a declaration above the ceiling makes the island shout over the
 * text it annotates. `rem` resolves against the untouched 16px root, not the
 * 13px body, so the thresholds differ per unit.
 */
const FONT_SIZE_DECL_RE = /font-size\s*:\s*([\d.]+)\s*(px|rem|em)/gi;
const FONT_SIZE_CEILING: Record<string, number> = { px: 13, rem: 0.85, em: 1.05 };

/** Height reserved for content that isn't there yet — the dead-space defect. */
const MIN_HEIGHT_DECL_RE = /min-height\s*:\s*([\d.]+)\s*(px|vh|rem|em)/gi;
const FIXED_HEIGHT_DECL_RE = /(?<!min-|max-)height\s*:\s*([\d.]+)\s*px/gi;
/** A `min-height` under this is a hairline, not a reservation (e.g. `min-height: 1px`). */
const MIN_HEIGHT_FLOOR_PX = 24;
/** Below this a fixed height is a control or a bar, not a reserved panel. */
const FIXED_HEIGHT_FLOOR_PX = 80;

/**
 * Warn about the two layout defects that survive every amount of prompting,
 * because they are invisible to an agent that never sees its own render:
 * type as large as the surrounding prose, and empty space reserved for content
 * that has not rendered yet. Warn-only, like the theming lint.
 */
export function artifactLayoutWarning(input: BlockVariantInput): string | null {
  if (!input.artifact) return null;

  const html = input.artifact.html;
  const issues: string[] = [];

  for (const match of html.matchAll(FONT_SIZE_DECL_RE)) {
    const value = Number(match[1]);
    const unit = match[2]?.toLowerCase() ?? "";
    const ceiling = FONT_SIZE_CEILING[unit];
    if (ceiling === undefined || !Number.isFinite(value) || value <= ceiling) continue;
    issues.push(
      `font-size: ${match[1]}${unit} — the artifact must read smaller than the 16px prose around it, so never size above 13px (the injected baseline already sets it; only go down, to 12px for dense rows)`,
    );
    break;
  }

  const reserved = [...html.matchAll(MIN_HEIGHT_DECL_RE)].find((match) => {
    const value = Number(match[1]);
    const unit = match[2]?.toLowerCase();
    if (!Number.isFinite(value)) return false;
    return unit === "px" ? value >= MIN_HEIGHT_FLOOR_PX : value > 0;
  });
  const fixed = [...html.matchAll(FIXED_HEIGHT_DECL_RE)].find(
    (match) => Number(match[1]) >= FIXED_HEIGHT_FLOOR_PX,
  );
  if (reserved || fixed) {
    const decl = reserved ? `min-height: ${reserved[1]}${reserved[2]}` : `height: ${fixed?.[1]}px`;
    issues.push(
      `${decl} — the frame auto-sizes to its content, so reserved height renders as a band of empty space under the last row, which reads as a broken artifact. Drop it and let the layout grow; seed the verdict line with its pending text ("Not run yet — step to see where it lands") instead of holding space for it`,
    );
  }

  if (/<select\b/i.test(html)) {
    issues.push(
      "<select> — a native dropdown drags in unthemeable platform chrome and hides the scenarios that are the point of the artifact. With 2–4 options use a segmented row of small buttons with aria-pressed",
    );
  }

  if (issues.length === 0) return null;

  return `Warning: this artifact has layout defects you cannot see from here (found: ${issues.join("; ")}). The block was saved; correct it in this or a later block.`;
}

export function withArtifactWarnings(okText: string, input: BlockVariantInput): string {
  const warnings = [
    artifactThemingWarning(input),
    artifactInteractivityWarning(input),
    artifactLayoutWarning(input),
  ].filter((warning): warning is string => warning !== null);
  return warnings.length > 0 ? `${okText}\n\n${warnings.join("\n\n")}` : okText;
}

const isHunkHeader = (line: string): boolean => line.startsWith("@@");

const GIT_EXTENDED_HEADER =
  /^(diff --git |index |old mode |new mode |new file mode |deleted file mode |similarity index |rename from |rename to )/;

/** Where a headerless patch's body starts: after its git and `---`/`+++` file headers. */
function preambleEnd(lines: readonly string[]): number {
  let k = 0;
  while (k < lines.length && GIT_EXTENDED_HEADER.test(lines[k] ?? "")) k++;
  if ((lines[k] ?? "").startsWith("--- ") && (lines[k + 1] ?? "").startsWith("+++ ")) k += 2;
  return k;
}

/**
 * Synthesize a hunk header from its body line counts. The true source line
 * numbers are unrecoverable (a diff block carries no anchor), so ranges start
 * at line 1; git's `-0,0` convention marks an empty side so a pure
 * insertion/deletion still parses.
 */
function synthesizeHunkHeader(body: readonly string[]): string {
  let removed = 0;
  let added = 0;
  let context = 0;
  for (const line of body) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("\\")) continue; // "\ No newline at end of file"
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
    else context++;
  }
  const oldCount = removed + context;
  const newCount = added + context;
  const oldStart = oldCount === 0 ? 0 : 1;
  const newStart = newCount === 0 ? 0 : 1;
  return `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;
}

/**
 * Ensure every hunk in a unified-diff patch has a valid `@@ -a,b +c,d @@`
 * header. Models hand-writing a "conceptual" diff routinely emit a bare `@@`
 * (or omit the header entirely); Pierre's `parsePatchFiles` then parses the
 * file but produces zero hunks, so the diff block renders blank. We rewrite
 * only malformed headers — valid patches pass through unchanged (idempotent)
 * and body lines are never modified. Applied on write so stored patches are
 * always renderable.
 */
export function normalizeDiffPatch(patch: string): string {
  const lines = patch.split("\n");
  const firstHunk = lines.findIndex(isHunkHeader);
  // The empty string after a final newline is no line of the hunk.
  const end = lines.at(-1) === "" ? lines.length - 1 : lines.length;

  if (firstHunk === -1) {
    if (patch.trim().length === 0) return patch;
    // The header goes after any file headers: above them, the parser reads
    // `--- a/x` and `+++ b/x` as a removed and an added line.
    const start = preambleEnd(lines);
    return [
      ...lines.slice(0, start),
      synthesizeHunkHeader(lines.slice(start, end)),
      ...lines.slice(start),
    ].join("\n");
  }

  const out: string[] = lines.slice(0, firstHunk);
  let i = firstHunk;
  while (i < lines.length) {
    const header = lines[i] ?? "";
    let j = i + 1;
    while (j < lines.length && !isHunkHeader(lines[j] ?? "")) j++;
    const body = lines.slice(i + 1, j);
    out.push(
      parseHunkHeader(header) ? header : synthesizeHunkHeader(lines.slice(i + 1, Math.min(j, end))),
    );
    out.push(...body);
    i = j;
  }
  return out.join("\n");
}

/**
 * Write the block at `(semanticStepIndex, stepIndex)` — the one block write
 * every tool shares. A replay lands on the same row. An existing row keeps
 * its id: reviews imported before ids were deterministic carry random ones,
 * and their issues and ratings point at those.
 */
export function writeBlock(
  db: Db,
  walkthroughId: string,
  semanticStepIndex: number,
  stepIndex: number,
  content: BlockContent,
): WalkthroughBlock {
  const position = and(
    eq(walkthroughBlocks.walkthroughId, walkthroughId),
    eq(walkthroughBlocks.phase, "diff_analysis"),
    eq(walkthroughBlocks.semanticStepIndex, semanticStepIndex),
    eq(walkthroughBlocks.stepIndex, stepIndex),
  );
  const existing = db
    .select({ id: walkthroughBlocks.id })
    .from(walkthroughBlocks)
    .where(position)
    .get();
  const block: WalkthroughBlock = {
    ...content,
    id: existing?.id ?? blockId(walkthroughId, semanticStepIndex, stepIndex),
    order: blockOrder(semanticStepIndex, stepIndex),
    semanticStepIndex,
    stepIndex,
  };
  const data = JSON.stringify(block);
  db.insert(walkthroughBlocks)
    .values({
      id: block.id,
      walkthroughId,
      phase: "diff_analysis",
      order: block.order,
      semanticStepIndex,
      stepIndex,
      type: block.type,
      data,
      createdAt: new Date().toISOString(),
    })
    .onConflictDoUpdate({
      target: [
        walkthroughBlocks.walkthroughId,
        walkthroughBlocks.phase,
        walkthroughBlocks.semanticStepIndex,
        walkthroughBlocks.stepIndex,
      ],
      set: { type: block.type, data },
    })
    .run();
  return block;
}
