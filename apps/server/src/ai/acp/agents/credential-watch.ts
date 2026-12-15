// Watches the files agent CLIs write when the user signs in or out, so a
// sign-in done in a terminal (or the ChatGPT app) shows up in Revv without a
// manual re-check. One non-recursive watch per directory, filtered to the
// credential file names: Codex's home also holds databases that change all
// the time. A directory that doesn't exist yet is picked up by the next
// `sync` (each status read calls it).

import { existsSync, type FSWatcher, watch } from "node:fs";
import { basename, dirname } from "node:path";
import { logError } from "../../../logger";

const DEBOUNCE_MS = 750;

export interface CredentialWatch {
  /** Start watching any directory among `files` that now exists. Idempotent. */
  readonly sync: (files: readonly string[]) => void;
  readonly close: () => void;
}

export function watchCredentialFiles(onChange: () => void): CredentialWatch {
  const watchers = new Map<string, { watcher: FSWatcher; names: Set<string> }>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const changed = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (!closed) onChange();
    }, DEBOUNCE_MS);
  };

  const sync = (files: readonly string[]): void => {
    if (closed) return;
    for (const file of files) {
      const dir = dirname(file);
      const name = basename(file);
      const existing = watchers.get(dir);
      if (existing) {
        existing.names.add(name);
        continue;
      }
      if (!existsSync(dir)) continue;
      try {
        const names = new Set([name]);
        const watcher = watch(dir, { persistent: false }, (_event, filename) => {
          // No filename (some platforms): assume it may be ours.
          if (!filename || names.has(String(filename))) changed();
        });
        watcher.on("error", () => {
          watcher.close();
          watchers.delete(dir);
        });
        watchers.set(dir, { watcher, names });
      } catch (err) {
        logError(
          "agent-auth",
          `can't watch ${dir}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  };

  return {
    sync,
    close: () => {
      closed = true;
      if (timer) clearTimeout(timer);
      for (const { watcher } of watchers.values()) watcher.close();
      watchers.clear();
    },
  };
}
