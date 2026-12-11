// The server picks a blob's Content-Type from this and the web decides which
// diff files open in the image viewer, so both must agree on the extensions.

const IMAGE_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
  // SVG is text, but its diffs are illegible noise, so it renders as an image.
  svg: "image/svg+xml",
};

function extensionOf(path: string): string {
  const slash = path.lastIndexOf("/");
  const base = slash === -1 ? path : path.slice(slash + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function isImagePath(path: string): boolean {
  const ext = extensionOf(path);
  return ext.length > 0 && ext in IMAGE_MIME_BY_EXTENSION;
}

/** `application/octet-stream` for an unknown extension; gate on {@link isImagePath} first. */
export function guessImageContentType(path: string): string {
  const ext = extensionOf(path);
  return IMAGE_MIME_BY_EXTENSION[ext] ?? "application/octet-stream";
}

/** An image file in a repository, named by a link on its GitHub host. */
export interface RepoImageRef {
  readonly owner: string;
  readonly repo: string;
  readonly ref: string;
  readonly path: string;
}

/**
 * The repository image a markdown `<img>` points at, or null when the URL is
 * anything else. Two link shapes name a file's bytes on a GitHub host:
 * `/{owner}/{repo}/raw/{ref}/{path}` and `/{owner}/{repo}/blob/{ref}/{path}?raw=true`.
 * In a private repository both answer only a signed-in browser, so the app
 * fetches them through its own account instead. Only links on `host` (the
 * PR's) and only image files qualify; a ref with a slash in it can't be told
 * from the path, so its first segment is taken as the ref, as a SHA always is.
 */
export function parseRepoImageUrl(url: string, host: string): RepoImageRef | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.host.toLowerCase() !== host.toLowerCase()) {
    return null;
  }
  const segments = parsed.pathname.split("/").slice(1);
  const [owner, repo, kind, ref, ...rest] = segments;
  if (!owner || !repo || !ref || rest.length === 0) return null;
  const raw = parsed.searchParams.get("raw");
  const isFile = kind === "raw" || (kind === "blob" && (raw === "true" || raw === "1"));
  if (!isFile) return null;
  let path: string;
  let decodedRef: string;
  try {
    path = rest.map(decodeURIComponent).join("/");
    // A malformed escape in the ref (`%E0`) is a URL we can't read, not a crash.
    decodedRef = decodeURIComponent(ref);
  } catch {
    return null;
  }
  if (path.split("/").some((part) => part === "" || part === "." || part === "..")) return null;
  if (decodedRef === "." || decodedRef === "..") return null;
  if (!isImagePath(path)) return null;
  return { owner, repo, ref: decodedRef, path };
}
