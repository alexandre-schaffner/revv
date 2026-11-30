<script lang="ts">
import { fromAction } from "svelte/attachments";
import type { HTMLAttributes } from "svelte/elements";
import { watchRepoImages } from "$lib/conversation/repo-images";
import { isHighlighterReady } from "$lib/markdown/highlighter.svelte";
import { prlensDiagrams } from "$lib/markdown/prlens-diagrams";
import { createFadeRenderer, type MarkdownTrust, renderMarkdownBlocks } from "$lib/markdown/render";
import { prefersReducedMotion } from "$lib/motion";
import { getResolvedTheme } from "$lib/stores/theme.svelte";
import { cn } from "$lib/utils";
import { interceptExternalLinks } from "$lib/utils/open-external";

type Props = Omit<HTMLAttributes<HTMLDivElement>, "children"> & {
  source: string;
  /**
   * Side panels and threads read at the dense size; documents read top to
   * bottom (walkthrough, PR description, sentiment) at the reading tier, and a
   * chapter's standfirst at the lede.
   */
  density?: "regular" | "dense" | "reading" | "lede";
  /**
   * The PR this markdown was written on. Its images linked from the PR's
   * private repository show through the PR's account (repo-images.ts).
   */
  imagesOf?: string | undefined;
} & (
    | {
        trust: Extract<MarkdownTrust, "agent">;
        /** Fade in the characters each new `source` adds, for text still streaming. */
        fade?: boolean;
      }
    | { trust: Extract<MarkdownTrust, "external">; fade?: never }
  );

let {
  source,
  trust,
  density = "regular",
  imagesOf,
  fade = false,
  class: className,
  onclick,
  ...rest
}: Props = $props();

const renderFade = createFadeRenderer();

const blocks = $derived.by(() => {
  // A render before Shiki loads holds plain `<pre>`; re-render once it has.
  void isHighlighterReady();
  return fade && !prefersReducedMotion()
    ? [renderFade(source)]
    : renderMarkdownBlocks(source, trust);
});

function handleClick(event: MouseEvent & { currentTarget: EventTarget & HTMLDivElement }): void {
  interceptExternalLinks(event);
  onclick?.(event);
}
</script>

<!-- Clicks only reroute links, which stay keyboard-reachable on their own. -->
<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div
	{...rest}
	class={cn(
		"prose",
		density === "reading" || density === "lede" ? "prose-reading" : "prose-sm",
		density === "dense" && "prose-dense",
		density === "lede" && "prose-lede",
		className,
	)}
	onclick={handleClick}
	{@attach trust === "agent" ? fromAction(prlensDiagrams, getResolvedTheme) : null}
	{@attach imagesOf ? (node: HTMLElement) => watchRepoImages(node, imagesOf) : null}
>
	{#each blocks as block}{@html block}{/each}
</div>
