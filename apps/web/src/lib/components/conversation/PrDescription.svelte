<script lang="ts">
import { Editor } from "@tiptap/core";
import { Placeholder } from "@tiptap/extensions";
import CaretDown from "phosphor-svelte/lib/CaretDown";
import { onDestroy, onMount, untrack } from "svelte";
import { Button } from "$lib/components/ui/button/index.js";
import { repoImageUrl, watchRepoImages } from "$lib/conversation/repo-images";
import { renderMarkdownBlocks } from "$lib/markdown/render";
import { interceptExternalLinks, openExternal } from "$lib/utils/open-external";
import {
  DescriptionCodec,
  DescriptionImage,
  type DescriptionSource,
  descriptionExtensions,
  RawBlock,
} from "./description-doc";

// The PR description, editable where it's read: click into the text and
// type. It saves when the editor loses focus (Esc or ⌘↵ also finish), and
// only the blocks that changed are rewritten (see description-doc.ts). A
// failed save keeps the draft on screen until it lands or is discarded.

interface Props {
  /** The PR the description belongs to; its images are fetched as its account. */
  prId: string;
  body: string;
  /** Absent when the viewer can't edit the description. */
  onsave?: ((body: string) => Promise<boolean>) | undefined;
}

let { prId, body, onsave }: Props = $props();

type SaveState = "idle" | "saving" | "failed";

const editable = $derived(!!onsave);

let element = $state<HTMLDivElement | null>(null);
let editor: Editor | null = null;
let source: DescriptionSource | null = null;
/** The markdown the editor was loaded from or last saved. */
let baseline = "";
let focused = $state(false);
let saveState = $state<SaveState>("idle");

// A long description folds to its opening screen so the activity under it
// stays in reach; the fold opens on demand and whenever the text is edited.
const FOLD_ABOVE_PX = 640;
let tall = $state(false);
let expanded = $state(false);
const folded = $derived(tall && !expanded && !focused);

// The verbatim blocks render through the same sanitizer as every other
// GitHub markdown surface, and stay out of the editable text.
const RawBlockView = RawBlock.extend({
  addNodeView() {
    return ({ node }) => {
      const dom = document.createElement("div");
      dom.className = "raw-block";
      dom.contentEditable = "false";
      dom.innerHTML = renderMarkdownBlocks(String(node.attrs.raw ?? ""), "external").join("");
      // An HTML comment renders nothing; it rides along unseen.
      if (!dom.textContent?.trim() && !dom.querySelector("img, video, svg")) {
        dom.classList.add("raw-block--empty");
      }
      dom.addEventListener("click", interceptExternalLinks);
      // The block's DOM is ours alone (`ignoreMutation`), so its images can
      // point at fetched bytes without the markdown noticing.
      const stopWatching = watchRepoImages(dom, prId);
      return {
        dom,
        destroy: stopWatching,
        // `<details>` toggles and link clicks are the block's own business.
        stopEvent: (event) => event.type === "click" || event.type === "mousedown",
        ignoreMutation: () => true,
      };
    };
  },
});

// An image shows its fetched bytes (repo-images.ts) from an element the
// editor doesn't read back, so the node keeps the link GitHub has.
const ImageView = DescriptionImage.extend({
  addNodeView() {
    return ({ node }) => {
      const img = document.createElement("img");
      let current = node;
      const label = () => {
        img.alt = String(current.attrs.alt ?? "");
        if (current.attrs.title) img.title = String(current.attrs.title);
        else img.removeAttribute("title");
      };
      // No request for a private link that can only fail: the element waits
      // for the fetched bytes, and takes the link itself when there are none.
      const load = () => {
        const src = String(current.attrs.src ?? "");
        img.removeAttribute("src");
        void repoImageUrl(prId, src).then((blobUrl) => {
          if (String(current.attrs.src ?? "") === src) img.src = blobUrl ?? src;
        });
      };
      label();
      load();
      return {
        dom: img,
        update: (next) => {
          if (next.type !== current.type) return false;
          const moved = next.attrs.src !== current.attrs.src;
          current = next;
          label();
          if (moved) load();
          return true;
        },
        ignoreMutation: () => true,
      };
    };
  },
});

const extensions = descriptionExtensions(RawBlockView, ImageView);
const codec = new DescriptionCodec(extensions);

function current(): string | null {
  if (!editor || !source) return null;
  return codec.serialize(editor.getJSON(), source);
}

function load(markdown: string): void {
  if (!editor) return;
  const parsed = codec.parse(markdown);
  source = parsed.source;
  baseline = markdown;
  saveState = "idle";
  editor.commands.setContent(parsed.doc, { emitUpdate: false });
}

async function save(): Promise<void> {
  if (!onsave || saveState === "saving") return;
  const next = current();
  if (next === null || next === baseline) {
    if (saveState === "failed") saveState = "idle";
    return;
  }
  saveState = "saving";
  const landed = await onsave(next);
  if (!landed) {
    saveState = "failed";
    return;
  }
  baseline = next;
  saveState = "idle";
  // Changed while the save was in flight: typing lands on the next blur, a
  // task box ticked from outside the text lands now.
  if (!focused) void save();
}

function discard(): void {
  load(body);
}

onMount(() => {
  if (!element) return;
  const parsed = codec.parse(body);
  source = parsed.source;
  baseline = body;
  editor = new Editor({
    element,
    extensions: [
      ...extensions,
      Placeholder.configure({
        placeholder: () => (editable ? "Add a description" : "No description provided."),
        showOnlyWhenEditable: false,
      }),
    ],
    content: parsed.doc,
    editable,
    editorProps: {
      attributes: {
        class: "markdown-body prose prose-reading description-doc",
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": "Pull request description",
      },
      // Links open in the browser, as they do in every read-only view.
      handleClick(_view, _pos, event) {
        const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
        if (!(anchor instanceof HTMLAnchorElement)) return false;
        event.preventDefault();
        void openExternal(anchor.href);
        return true;
      },
      handleKeyDown(view, event) {
        const finish =
          event.key === "Escape" || (event.key === "Enter" && (event.metaKey || event.ctrlKey));
        if (!finish) return false;
        event.preventDefault();
        event.stopPropagation();
        view.dom.blur();
        return true;
      },
    },
    onFocus: () => {
      focused = true;
    },
    onBlur: () => {
      focused = false;
      void save();
    },
    // A task box ticked without focusing the text still has to land.
    onUpdate: ({ editor: e }) => {
      if (!e.isFocused) void save();
    },
  });
});

// Declared after onMount so the editor's root exists to be observed: the
// wrapper itself stops resizing once folded, the document inside doesn't.
$effect(() => {
  const el = element;
  if (!el) return;
  const observer = new ResizeObserver(() => {
    tall = el.scrollHeight > FOLD_ABOVE_PX;
  });
  observer.observe(el.firstElementChild ?? el);
  return () => observer.disconnect();
});

// No save on teardown: by then the page may already be showing another PR,
// and blur has saved whatever was typed before focus left.
onDestroy(() => {
  editor?.destroy();
  editor = null;
});

$effect(() => {
  const next = editable;
  untrack(() => editor?.setEditable(next, false));
});

// A newer description from GitHub replaces what's shown, unless the viewer
// is mid-edit or holding an unsaved draft.
$effect(() => {
  const next = body;
  untrack(() => {
    if (!editor || focused || saveState !== "idle" || next === baseline) return;
    if (current() !== baseline) return;
    load(next);
  });
});
</script>

<section class="description" aria-label="Description">
	<!-- Floats in the gap above the text, so focusing doesn't shift it. -->
	<div class="description-status" role="status">
		{#if saveState === 'saving'}
			<span class="description-note">Saving</span>
		{:else if saveState === 'failed'}
			<span class="description-note description-note--failed">Not saved</span>
			<Button variant="ghost" size="xs" onclick={() => void save()}>Retry</Button>
			<Button variant="ghost" size="xs" onclick={discard}>Discard</Button>
		{:else if focused}
			<span class="description-note">Saves when you click away</span>
		{/if}
	</div>

	<div
		class="description-body"
		class:description-body--editable={editable}
		class:description-body--folded={folded}
		bind:this={element}
	></div>
	{#if tall && !focused}
		<button
			type="button"
			class="description-fold"
			aria-expanded={expanded}
			onclick={() => (expanded = !expanded)}
		>
			<CaretDown size={12} weight="bold" class={expanded ? 'fold-caret fold-caret--open' : 'fold-caret'} />
			{expanded ? 'Fold the description' : 'Read the full description'}
		</button>
	{/if}
</section>

<style>
	.description {
		position: relative;
		min-width: 0;
		padding-top: 12px;
	}

	.description-status {
		position: absolute;
		top: -14px;
		right: 0;
		display: flex;
		align-items: center;
		gap: 2px;
		height: 24px;
	}

	.description-note {
		padding-right: 4px;
		font-size: var(--text-ui);
		color: var(--color-text-muted);
	}

	.description-note--failed {
		color: var(--color-danger);
	}

	/* Folded: the opening screen, fading out where it's cut. */
	.description-body--folded {
		max-height: 440px;
		overflow: hidden;
		mask-image: linear-gradient(to bottom, #000 calc(100% - 120px), transparent);
	}

	.description-fold {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		margin-top: 8px;
		padding: 4px 10px 4px 8px;
		border: 1px solid var(--color-border);
		border-radius: 999px;
		background: var(--color-bg-primary);
		font: inherit;
		font-size: var(--text-ui);
		letter-spacing: var(--text-ui--letter-spacing);
		font-weight: 500;
		color: var(--color-text-secondary);
		cursor: pointer;
	}

	.description-fold:hover {
		border-color: var(--color-text-muted);
		color: var(--color-text-primary);
	}

	.description-fold :global(.fold-caret) {
		transition: rotate var(--duration-quick) var(--ease-out-expo);
	}

	.description-fold :global(.fold-caret--open) {
		rotate: 180deg;
	}

	.description-body :global(.description-doc) {
		max-width: none;
		min-height: 1.5em;
		overflow-wrap: anywhere;
		outline: none;
	}

	.description-body--editable :global(.description-doc) {
		cursor: text;
		caret-color: var(--color-accent);
	}

	.description-body :global(.is-editor-empty:first-child::before) {
		content: attr(data-placeholder);
		float: left;
		height: 0;
		pointer-events: none;
		font-style: italic;
		color: var(--color-text-muted);
	}

	/* ProseMirror wraps every list item's text in a paragraph; marked's
	   tight lists don't, and the read-only views render those. */
	.description-body :global(li > p) {
		margin-top: 0;
		margin-bottom: 0;
	}

	.description-body :global(.ProseMirror-selectednode) {
		outline: 2px solid var(--color-accent);
		outline-offset: 2px;
		border-radius: 4px;
	}

	.description-body :global(.raw-block--empty) {
		display: none;
	}

	.description-body :global(.tableWrapper) {
		overflow-x: auto;
	}

	.description-body :global(ul[data-type='taskList']) {
		padding-left: 0;
		list-style: none;
	}

	.description-body :global(ul[data-type='taskList'] li) {
		display: flex;
		align-items: baseline;
		gap: 8px;
		padding-left: 0;
	}

	.description-body :global(ul[data-type='taskList'] li::before) {
		content: none;
	}

	.description-body :global(ul[data-type='taskList'] li > label) {
		flex-shrink: 0;
		user-select: none;
	}

	.description-body :global(ul[data-type='taskList'] li > div) {
		flex: 1;
		min-width: 0;
	}

	.description-body :global(ul[data-type='taskList'] li > div > p) {
		margin: 0;
	}
</style>
