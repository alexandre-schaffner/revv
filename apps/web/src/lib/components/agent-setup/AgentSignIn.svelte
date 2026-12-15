<script lang="ts">
import type { AcpAgentId, LoginEvent, LoginInteraction, LoginMethod } from "@revv/shared";
import ArrowSquareOut from "phosphor-svelte/lib/ArrowSquareOut";
import Check from "phosphor-svelte/lib/Check";
import Copy from "phosphor-svelte/lib/Copy";
import Spinner from "phosphor-svelte/lib/Spinner";
import Warning from "phosphor-svelte/lib/Warning";
import { onDestroy, onMount } from "svelte";
import {
  cancelSignIn,
  openInBrowser,
  sendSignInInput,
  startSignIn,
  streamSignIn,
} from "$lib/agent-setup/sign-in";
import {
  applyLoginEvent,
  offersDeviceCode,
  SIGN_IN_STARTING,
  type SignInState,
} from "$lib/agent-setup/sign-in-state";
import { thrownMessage } from "$lib/api/wire";
import AgentLoginTerminal from "./AgentLoginTerminal.svelte";

// Signs the user in to an agent inside Revv. The server runs the vendor's own
// CLI and says what the user has to do: finish in the browser (opened once,
// automatically), enter a device code, paste a code back, or, for a CLI with
// no other way, type into a terminal. Themed by the --terminal-* properties
// each host maps onto its own palette.

interface Props {
  agent: AcpAgentId;
  agentLabel: string;
  /** Fired once the agent's own status check confirms the sign-in. */
  onDone: () => void;
  /** Abandon the sign-in (the agent stays installed, just not signed in). */
  onSkip: () => void;
}

let { agent, agentLabel, onDone, onSkip }: Props = $props();

const COPIED_FOR_MS = 1500;

let signIn = $state<SignInState>(SIGN_IN_STARTING);
let chunks = $state<string[]>([]);
let code = $state("");
let codeError = $state<string | null>(null);
let submitting = $state(false);
let copied = $state<"link" | "code" | null>(null);

let jobId: string | null = null;
let abort: AbortController | null = null;
let method: LoginMethod | undefined;
/** The page this attempt opened by itself, so a re-sent frame never opens a second tab. */
let autoOpened = false;
let destroyed = false;
let copiedTimer: ReturnType<typeof setTimeout> | null = null;

const interaction = $derived<LoginInteraction | null>(
  signIn.kind === "waiting" || signIn.kind === "verifying" ? signIn.interaction : null,
);

function onEvent(event: LoginEvent): void {
  if (event.type === "data") {
    chunks = [...chunks, event.chunk];
    return;
  }
  signIn = applyLoginEvent(signIn, event);
  if (signIn.kind === "waiting" && signIn.interaction.kind === "browser" && !autoOpened) {
    autoOpened = true;
    void openInBrowser(signIn.interaction.url);
  }
  if (signIn.kind === "succeeded") onDone();
}

async function begin(next?: LoginMethod): Promise<void> {
  abort?.abort();
  if (jobId) cancelSignIn(jobId);
  jobId = null;
  method = next;
  autoOpened = false;
  chunks = [];
  code = "";
  codeError = null;
  signIn = SIGN_IN_STARTING;
  const ctrl = new AbortController();
  abort = ctrl;
  try {
    const id = await startSignIn(agent, next);
    if (ctrl.signal.aborted || destroyed) {
      cancelSignIn(id);
      return;
    }
    jobId = id;
    await streamSignIn(id, ctrl.signal, onEvent);
    if (!ctrl.signal.aborted && signIn.kind !== "succeeded" && signIn.kind !== "failed") {
      signIn = {
        kind: "failed",
        error: "Lost touch with the sign-in. Start it again.",
        interaction: null,
      };
    }
  } catch (e) {
    if (ctrl.signal.aborted) return;
    signIn = { kind: "failed", error: thrownMessage(e), interaction: null };
  }
}

async function submitCode(): Promise<void> {
  if (!jobId || submitting) return;
  submitting = true;
  codeError = null;
  try {
    const result = await sendSignInInput(jobId, code.trim());
    if (!result.ok) codeError = result.error ?? "The sign-in didn't take that code.";
  } catch (e) {
    codeError = thrownMessage(e);
  } finally {
    submitting = false;
  }
}

function sendKeystrokes(data: string): void {
  if (!jobId) return;
  void sendSignInInput(jobId, data).catch(() => {
    // A dropped keystroke is non-fatal: the user can retype.
  });
}

async function copy(text: string, what: "link" | "code"): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    copied = what;
    if (copiedTimer) clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => {
      copied = null;
    }, COPIED_FOR_MS);
  } catch {
    // Clipboard refused: the text stays on screen to select by hand.
  }
}

onMount(() => {
  void begin();
});

onDestroy(() => {
  destroyed = true;
  abort?.abort();
  if (jobId) cancelSignIn(jobId);
  if (copiedTimer) clearTimeout(copiedTimer);
});
</script>

<div class="sign-in">
	{#if signIn.kind === 'starting'}
		<p class="status">
			<Spinner size={14} class="motion-essential-spin" />
			<span>Starting the {agentLabel} sign-in…</span>
		</p>
	{:else if signIn.kind === 'succeeded'}
		<p class="status">
			<Check size={14} />
			<span>Signed in to {agentLabel}.</span>
		</p>
	{:else if signIn.kind === 'failed'}
		<p class="error" role="alert">
			<Warning size={14} weight="fill" />
			<span>{signIn.error}</span>
		</p>
	{:else if signIn.kind === 'verifying'}
		<p class="status">
			<Spinner size={14} class="motion-essential-spin" />
			<span>Confirming the sign-in…</span>
		</p>
	{/if}

	{#if interaction?.kind === 'browser'}
		{#if signIn.kind === 'waiting'}
			<p class="lede">
				Finish signing in to <em>{agentLabel}</em> in your browser. This updates on its own
				once you're done.
			</p>
			<div class="row">
				<button class="action" onclick={() => openInBrowser(interaction.url)}>
					<ArrowSquareOut size={14} />
					<span>Open the sign-in page</span>
				</button>
				<button class="action" onclick={() => copy(interaction.url, 'link')}>
					{#if copied === 'link'}<Check size={14} />{:else}<Copy size={14} />{/if}
					<span>{copied === 'link' ? 'Copied' : 'Copy link'}</span>
				</button>
			</div>
		{/if}
		{#if interaction.fallback?.kind === 'paste-code'}
			{@const codePage = interaction.fallback.url}
			<div class="fallback">
				<p class="hint">
					Browser didn't come back to Revv?
					<button class="link" onclick={() => openInBrowser(codePage)}>Open the page that shows a code</button>,
					then paste the code here.
				</p>
				<form
					class="code-form"
					onsubmit={(event) => {
						event.preventDefault();
						void submitCode();
					}}
				>
					<input
						class="code-input"
						bind:value={code}
						placeholder="Paste the code"
						autocomplete="off"
						spellcheck="false"
						aria-label="Sign-in code"
						disabled={signIn.kind !== 'waiting'}
					/>
					<button
						class="action"
						type="submit"
						disabled={submitting || code.trim() === '' || signIn.kind !== 'waiting'}
					>
						Submit
					</button>
				</form>
				{#if codeError}
					<p class="field-error">{codeError}</p>
				{/if}
			</div>
		{:else if interaction.fallback?.kind === 'device-code' && signIn.kind === 'waiting'}
			<p class="hint">
				Browser sign-in not working?
				<button class="link" onclick={() => begin('device-code')}>Use a device code instead</button>.
			</p>
		{/if}
	{:else if interaction?.kind === 'device-code'}
		<p class="lede">
			Open the <em>{agentLabel}</em> sign-in page and enter this code. This updates on its own
			once you're done.
		</p>
		<div class="device-code" aria-label="Device code">{interaction.userCode}</div>
		<div class="row">
			<button class="action" onclick={() => copy(interaction.userCode, 'code')}>
				{#if copied === 'code'}<Check size={14} />{:else}<Copy size={14} />{/if}
				<span>{copied === 'code' ? 'Copied' : 'Copy code'}</span>
			</button>
			<button class="action" onclick={() => openInBrowser(interaction.url)}>
				<ArrowSquareOut size={14} />
				<span>Open the sign-in page</span>
			</button>
		</div>
	{:else if interaction?.kind === 'terminal'}
		<p class="lede">Sign in to <em>{agentLabel}</em> in the terminal below.</p>
		<AgentLoginTerminal {chunks} onInput={sendKeystrokes} />
		{#if interaction.url}
			{@const termUrl = interaction.url}
			<div class="row">
				<button class="action" onclick={() => openInBrowser(termUrl)}>
					<ArrowSquareOut size={14} />
					<span>Open the sign-in page</span>
				</button>
			</div>
		{/if}
	{/if}

	<div class="actions">
		{#if signIn.kind === 'failed'}
			{#if offersDeviceCode(signIn)}
				<button class="secondary" onclick={() => begin('device-code')}>Use a device code</button>
			{/if}
			<button class="secondary secondary--strong" onclick={() => begin(method)}>Try again</button>
		{/if}
		<button class="secondary" onclick={onSkip}>Skip for now</button>
	</div>
</div>

<style>
	.sign-in {
		display: flex;
		flex-direction: column;
		gap: 14px;
	}

	.lede {
		font-family: var(--font-serif);
		font-size: var(--text-base);
		line-height: 1.6;
		color: var(--terminal-body);
		margin: 0;
	}

	.lede em {
		font-style: italic;
		color: var(--terminal-accent);
	}

	.status,
	.error {
		display: flex;
		align-items: flex-start;
		gap: 8px;
		margin: 0;
		font-size: var(--text-ui);
		line-height: 1.45;
		color: var(--terminal-muted);
	}

	.status :global(svg),
	.error :global(svg) {
		flex-shrink: 0;
		margin-top: 2px;
	}

	.error {
		color: var(--terminal-danger);
	}

	.row {
		display: flex;
		flex-wrap: wrap;
		gap: 18px;
	}

	.action,
	.secondary {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		background: none;
		border: 0;
		padding: 0;
		color: var(--terminal-muted);
		font-family: var(--font-mono);
		font-size: var(--text-ui);
		letter-spacing: var(--tracking-eyebrow);
		text-transform: uppercase;
		cursor: pointer;
		transition: color var(--duration-snap) var(--ease-out-expo);
	}

	.action:hover:not(:disabled),
	.secondary:hover {
		color: var(--terminal-accent);
	}

	.action:disabled {
		cursor: default;
		opacity: 0.5;
	}

	.secondary {
		padding: 8px 4px;
	}

	.secondary--strong {
		color: var(--terminal-accent);
	}

	.hint {
		margin: 0;
		font-size: var(--text-ui);
		line-height: 1.5;
		color: var(--terminal-muted);
	}

	.link {
		background: none;
		border: 0;
		padding: 0;
		font: inherit;
		color: var(--terminal-accent);
		text-decoration: underline;
		text-underline-offset: 2px;
		cursor: pointer;
	}

	.fallback {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}

	.code-form {
		display: flex;
		align-items: center;
		gap: 14px;
	}

	.code-input {
		flex: 1;
		min-width: 0;
		padding: 6px 10px;
		border: 1px solid var(--terminal-border);
		border-radius: 2px;
		background: var(--terminal-surface);
		color: var(--terminal-fg);
		font-family: var(--font-mono);
		font-size: var(--text-ui);
	}

	.code-input:focus-visible {
		outline: 1px solid var(--terminal-accent);
		outline-offset: 1px;
	}

	.field-error {
		margin: 0;
		font-size: var(--text-ui);
		color: var(--terminal-danger);
	}

	.device-code {
		align-self: flex-start;
		padding: 10px 16px;
		border: 1px solid var(--terminal-border);
		border-radius: 2px;
		background: var(--terminal-surface);
		color: var(--terminal-heading);
		font-family: var(--font-mono);
		font-size: var(--text-lg);
		user-select: all;
	}

	.actions {
		display: flex;
		justify-content: flex-end;
		gap: 14px;
	}
</style>
