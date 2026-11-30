// Images a PR's markdown links from its own repository. In a private
// repository GitHub serves `…/blob/<ref>/x.gif?raw=true` only to a signed-in
// browser, and the webview never is one, so the image rendered as a broken
// icon. The server fetches the bytes as the PR's account
// (`GET /api/prs/:id/repo-image`) and the `<img>` shows them from a blob URL.
// The markdown keeps the original link: only the rendered element changes.

import { parseRepoImageUrl } from "@revv/shared";
import { API_BASE_URL } from "$lib/api/base-url";
import { authHeaders } from "$lib/session/token.svelte";
import { getPrById } from "$lib/stores/prs.svelte";

/** Blob URLs by `prId + link`, shared by every surface; a failure caches as null. */
const loaded = new Map<string, Promise<string | null>>();
const LOADED_LIMIT = 200;

/** The PR's GitHub host, the only one its images are fetched from. */
function prHost(prId: string): string | null {
  const url = getPrById(prId)?.url;
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

async function fetchImage(prId: string, src: string): Promise<string | null> {
  const url = `${API_BASE_URL}/api/prs/${encodeURIComponent(prId)}/repo-image?url=${encodeURIComponent(src)}`;
  try {
    const response = await fetch(url, { headers: authHeaders() });
    if (!response.ok) return null;
    return URL.createObjectURL(await response.blob());
  } catch {
    return null;
  }
}

/**
 * A blob URL showing `src`'s bytes, or null when `src` isn't a repository
 * image on the PR's host or couldn't be fetched (the `<img>` keeps its link).
 */
export function repoImageUrl(prId: string, src: string): Promise<string | null> {
  const host = prHost(prId);
  if (!host || !parseRepoImageUrl(src, host)) return Promise.resolve(null);
  const key = `${prId}\u0000${src}`;
  const cached = loaded.get(key);
  if (cached) return cached;
  if (loaded.size >= LOADED_LIMIT) {
    const [oldestKey, oldest] = loaded.entries().next().value ?? [];
    if (oldestKey !== undefined) loaded.delete(oldestKey);
    void oldest?.then((u) => u && URL.revokeObjectURL(u));
  }
  const pending = fetchImage(prId, src);
  loaded.set(key, pending);
  return pending;
}

/** Marks an `<img>` already pointed at its fetched bytes, with the link it came from. */
const ORIGINAL_SRC = "data-repo-src";

/** Points one `<img>` at its fetched bytes, if it names a repository image. */
export function resolveRepoImage(img: HTMLImageElement, prId: string): void {
  const src = img.getAttribute("src");
  if (!src || img.hasAttribute(ORIGINAL_SRC)) return;
  void repoImageUrl(prId, src).then((blobUrl) => {
    // The element may have been pointed elsewhere while the fetch ran.
    if (!blobUrl || img.getAttribute("src") !== src) return;
    img.setAttribute(ORIGINAL_SRC, src);
    img.src = blobUrl;
  });
}

/**
 * Resolves every repository image under `root`, now and whenever its content
 * re-renders. Not for a ProseMirror document: rewriting `src` there would
 * write the blob URL back into the markdown (the description's image node
 * view resolves its own element). Returns the cleanup.
 */
export function watchRepoImages(root: HTMLElement, prId: string): () => void {
  const resolveAll = (node: ParentNode) => {
    for (const img of node.querySelectorAll("img")) resolveRepoImage(img, prId);
  };
  resolveAll(root);
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const added of record.addedNodes) {
        if (added instanceof HTMLImageElement) resolveRepoImage(added, prId);
        else if (added instanceof Element) resolveAll(added);
      }
    }
  });
  observer.observe(root, { childList: true, subtree: true });
  return () => observer.disconnect();
}
