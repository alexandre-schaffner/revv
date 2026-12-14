// Property tests (tear PBT) for the stored form of a GitHub host.

import { describe } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { normalizeGithubHost, sameGithubHost } from "@revv/shared";

// Hosts as people type and paste them: schemes, slashes, spaces and case.
const typedHost = gen.stringOf(
  gen.constantFrom(
    "https://",
    "http://",
    "HTTPS://",
    "/",
    " ",
    "ghe",
    ".",
    "example",
    "com",
    "GHE",
    ":8443",
  ),
  { maxLength: 8 },
);

describe("normalizeGithubHost", () => {
  // The stored form is normalized again wherever it is read back
  // (domain/github-host.ts decodes a provider id through it), so a stored
  // host has to be a fixed point or the account stops matching its host.
  propTest(
    "is idempotent",
    property(typedHost, (raw) => {
      const once = normalizeGithubHost(raw);
      if (normalizeGithubHost(once) !== once) {
        throw new Error(`normalize(${JSON.stringify(once)}) !== ${JSON.stringify(once)}`);
      }
    }),
  );

  propTest(
    "names the same server as what was typed",
    property(typedHost, (raw) => {
      if (!sameGithubHost(raw, normalizeGithubHost(raw))) throw new Error("not the same host");
    }),
  );
});
