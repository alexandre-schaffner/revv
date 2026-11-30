import { describe, expect, test } from "bun:test";
import { parseRepoImageUrl } from "@revv/shared";

const HOST = "acme.ghe.com";

describe("parseRepoImageUrl", () => {
  test("reads a blob link asked for raw", () => {
    expect(
      parseRepoImageUrl(`https://${HOST}/Acme/mono/blob/41aa8bb/docs/demo.gif?raw=true`, HOST),
    ).toEqual({ owner: "Acme", repo: "mono", ref: "41aa8bb", path: "docs/demo.gif" });
  });

  test("reads a raw link and decodes the path", () => {
    expect(parseRepoImageUrl(`https://${HOST}/Acme/mono/raw/main/a%20b/shot.png`, HOST)).toEqual({
      owner: "Acme",
      repo: "mono",
      ref: "main",
      path: "a b/shot.png",
    });
  });

  test("matches the host case-insensitively", () => {
    expect(parseRepoImageUrl(`https://ACME.ghe.com/a/b/raw/x/i.png`, HOST)).not.toBeNull();
  });

  test.each([
    ["a blob page, not its bytes", `https://${HOST}/a/b/blob/x/i.png`],
    ["another host", "https://github.com/a/b/raw/x/i.png"],
    ["plain http", `http://${HOST}/a/b/raw/x/i.png`],
    ["a file that isn't an image", `https://${HOST}/a/b/raw/x/notes.md`],
    ["an uploaded attachment", `https://${HOST}/user-attachments/assets/1234`],
    ["a path that climbs out", `https://${HOST}/a/b/raw/x/%2E%2E/i.png`],
    ["no path after the ref", `https://${HOST}/a/b/raw/x`],
    ["not a URL", "demo.gif"],
  ])("ignores %s", (_label, url) => {
    expect(parseRepoImageUrl(url, HOST)).toBeNull();
  });
});
