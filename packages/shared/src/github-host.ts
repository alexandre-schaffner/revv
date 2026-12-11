/** Public GitHub. Every other host is a GitHub Enterprise instance. */
export const DEFAULT_GITHUB_HOST = "github.com";

/** A host as typed (any case, with or without scheme or trailing slash), as stored. */
export function normalizeGithubHost(raw: string): string {
  // To a fixed point: the stored form is normalized again wherever it is read
  // back, so one pass that leaves a scheme or a slash behind
  // (`https://https://x`, `x/ /`) would change it on the next read.
  let host = raw;
  for (;;) {
    const next = host
      .trim()
      .replace(/^https?:\/\//i, "")
      .replace(/\/+$/, "")
      .trim()
      .toLowerCase();
    if (next === host) return host;
    host = next;
  }
}

/** Whether two hosts, however typed, name the same server. */
export function sameGithubHost(a: string, b: string): boolean {
  return normalizeGithubHost(a) === normalizeGithubHost(b);
}

export function isPublicGitHub(host: string): boolean {
  return sameGithubHost(host, DEFAULT_GITHUB_HOST);
}

export function githubHostLabel(host: string): string {
  return isPublicGitHub(host) ? "GitHub" : host;
}
