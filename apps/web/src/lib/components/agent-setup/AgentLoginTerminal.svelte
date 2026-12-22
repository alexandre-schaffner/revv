<script lang="ts">
import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import { onDestroy, onMount } from "svelte";
import { prefersReducedMotion } from "$lib/motion";
import { getResolvedTheme } from "$lib/stores/theme.svelte";
import { cssTokens, openXterm, xtermTheme } from "$lib/utils/xterm";
// The stylesheet is needed for layout; the JS is imported in onMount so it
// never runs during SSR / prerender.
import "@xterm/xterm/css/xterm.css";

// The terminal a CLI-only sign-in (Cursor) runs in, inside `AgentSignIn`.
// Themed by the --terminal-* properties each host maps onto its own palette.

interface Props {
  /** Everything the sign-in CLI printed so far, in order. */
  chunks: readonly string[];
  /** Keystrokes for the CLI. */
  onInput: (data: string) => void;
}

let { chunks, onInput }: Props = $props();

let container: HTMLDivElement;
let term = $state<Terminal | null>(null);
let fit: FitAddon | null = null;
let written = 0;

function onResize(): void {
  try {
    fit?.fit();
  } catch {
    // fit() can throw if the container has zero size mid-transition.
  }
}

function terminalTheme(el: HTMLElement) {
  const token = cssTokens(el);
  return xtermTheme({
    foreground: token("--terminal-fg", "#2a2825"),
    muted: token("--terminal-muted", "#9a958c"),
    dim: token("--terminal-dim", "#c4bfb6"),
    accent: token("--terminal-accent", "#6b5d3e"),
    danger: token("--terminal-danger", "#b5494b"),
    heading: token("--terminal-heading", "#1a1816"),
    cursor: token("--terminal-accent", "#6b5d3e"),
    cursorAccent: token("--terminal-bg", "#faf9f6"),
    selection: token("--terminal-selection", "rgba(107, 93, 62, 0.18)"),
  });
}

onMount(async () => {
  const opened = await openXterm(container, {
    convertEol: false,
    cursorBlink: !prefersReducedMotion(),
    fontSize: 12,
    theme: terminalTheme(container),
  });
  fit = opened.fit;
  opened.term.onData((d) => onInput(d));
  window.addEventListener("resize", onResize);
  term = opened.term;
  onResize();
});

// Write only what arrived since the last run: `chunks` only ever grows.
$effect(() => {
  const all = chunks;
  if (!term) return;
  for (; written < all.length; written++) term.write(all[written] ?? "");
});

// xterm resolves the tokens to literal colors at construction and never
// re-reads them, and the onboarding shell carries its own theme toggle, so
// reapply on every resolved-theme change.
$effect(() => {
  const resolved = getResolvedTheme();
  if (!term) return;
  void resolved;
  term.options.theme = terminalTheme(container);
});

onDestroy(() => {
  window.removeEventListener("resize", onResize);
  term?.dispose();
  term = null;
  fit = null;
});
</script>

<div class="terminal-frame">
	<div class="terminal" bind:this={container}></div>
</div>

<style>
	.terminal-frame {
		padding: 12px;
		border: 1px solid var(--terminal-border);
		border-radius: 2px;
		background: var(--terminal-surface);
		height: 240px;
		overflow: hidden;
	}

	.terminal {
		width: 100%;
		height: 100%;
		/* xterm 6's scrollbar paints a black inset shadow once scrolled. */
		--vscode-scrollbar-shadow: transparent;
	}
</style>
