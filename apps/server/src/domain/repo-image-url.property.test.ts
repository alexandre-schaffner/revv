// Property tests (tear PBT) for the repository-image URLs the image proxy
// route (routes/prs.ts) parses out of PR markdown.

import { describe } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { parseRepoImageUrl } from "@revv/shared";

// Path segments, including percent-escapes that don't decode and ones that
// decode to traversal.
const segment = gen.constantFrom(
  "acme",
  "widgets",
  "raw",
  "blob",
  "main",
  "a1b2c3",
  "docs",
  "img.png",
  "%E0",
  "%2E%2E",
  "..",
  ".",
  "",
  "%2F",
  "x%20y.svg",
);
const url = gen
  .tuple(
    gen.array(segment, { minLength: 0, maxLength: 7 }),
    gen.constantFrom("", "?raw=true", "?raw=1"),
  )
  .map(([segments, query]) => `https://github.com/${segments.join("/")}${query}`);

describe("parseRepoImageUrl", () => {
  // The route turns a thrown error into a 500; a URL it can't read is a 400.
  propTest(
    "answers null rather than throwing, and never names a traversal path",
    property(url, (input) => {
      const image = parseRepoImageUrl(input, "github.com");
      if (image === null) return;
      for (const part of image.path.split("/")) {
        if (part === "" || part === "." || part === "..")
          throw new Error(`unsafe path ${image.path}`);
      }
      if (image.ref === "" || image.ref === "." || image.ref === "..")
        throw new Error(`unsafe ref ${image.ref}`);
    })
      .example(["https://github.com/acme/widgets/raw/%E0/img.png"])
      .example(["https://github.com/acme/widgets/blob/%2E%2E/img.png?raw=true"]),
  );
});
