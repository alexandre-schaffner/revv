// Property tests (tear PBT) for the hunk headers normalizeDiffPatch writes on
// a diff block, checked against the parser the web renders it with.

import { describe } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { parsePatchFiles } from "@pierre/diffs";
import { buildGitPatchHeader } from "@revv/shared";
import { normalizeDiffPatch } from "./walkthrough-blocks";

const bodyLine = gen.constantFrom("+added", "-removed", " context");

// A hand-written hunk the way models send one: no header, a bare `@@`, or a
// header without ranges; with or without file headers; with or without a
// trailing newline.
const draft = gen.record({
  header: gen.constantFrom("none", "@@", "@@ conceptual @@"),
  fileHeaders: gen.bool(),
  body: gen.array(bodyLine, { minLength: 1, maxLength: 6 }),
  trailingNewline: gen.bool(),
});

type Draft = { header: string; fileHeaders: boolean; body: string[]; trailingNewline: boolean };

function patchOf(d: Draft): string {
  const lines = [
    ...(d.fileHeaders ? ["--- a/src/a.ts", "+++ b/src/a.ts"] : []),
    ...(d.header === "none" ? [] : [d.header]),
    ...d.body,
  ];
  return lines.join("\n") + (d.trailingNewline ? "\n" : "");
}

describe("normalizeDiffPatch", () => {
  propTest(
    "gives every hand-written hunk a header whose counts match its body",
    property(draft, (d) => {
      const patch = normalizeDiffPatch(patchOf(d));
      const hunks =
        parsePatchFiles(`${buildGitPatchHeader({ path: "src/a.ts" })}\n${patch}`)[0]?.files[0]
          ?.hunks ?? [];
      const added = d.body.filter((l) => l.startsWith("+")).length;
      const removed = d.body.filter((l) => l.startsWith("-")).length;
      const context = d.body.length - added - removed;
      const got = hunks.map((h) => [h.additionCount, h.deletionCount]);
      const want = [[added + context, removed + context]];
      if (JSON.stringify(got) !== JSON.stringify(want)) {
        throw new Error(
          `hunks ${JSON.stringify(got)}, want ${JSON.stringify(want)} for ${JSON.stringify(patch)}`,
        );
      }
    }),
  );

  propTest(
    "is idempotent",
    property(draft, (d) => {
      const once = normalizeDiffPatch(patchOf(d));
      if (normalizeDiffPatch(once) !== once)
        throw new Error(`not a fixed point: ${JSON.stringify(once)}`);
    }),
  );
});
