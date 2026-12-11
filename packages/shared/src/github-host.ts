/** Public GitHub. Every other host is a GitHub Enterprise instance. */
export const DEFAULT_GITHUB_HOST = "github.com";

/** A host as typed (any case, with or without scheme or trailing slash), as stored. */
export function normalizeGithubHost(raw: string): string {
  // To a fixed point: the stored form is normalized again wherever it is read
  // back, so one pass that leaves a scheme or a slash behind
  // (`https://https://x`, `x/ /`) would change it on the next read.
  let host = raw;
  for (;;) {
    const next = withoutTrailingSlashes(host.trim().replace(/^https?:\/\//i, ""))
      .trim()
      .toLowerCase();
    if (next === host) return host;
    host = next;
  }
}

// A loop rather than `/\/+$/`, which backtracks quadratically on a long run
// of slashes that isn't at the end: a host is user input.
function withoutTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return value.slice(0, end);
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
