// One agent sign-in, as the web follows it: the server runs the vendor's CLI
// and streams what the user has to do (`LoginEvent`); `applyLoginEvent`
// folds those frames into the state the sign-in panel renders. The calls that
// drive it live in `sign-in.ts`.

import type { LoginEvent, LoginInteraction } from "@revv/shared";

export type SignInState =
  | { readonly kind: "starting" }
  | { readonly kind: "waiting"; readonly interaction: LoginInteraction }
  /** The CLI has what it needs; `interaction` stays on screen (a terminal keeps its output). */
  | { readonly kind: "verifying"; readonly interaction: LoginInteraction | null }
  | { readonly kind: "succeeded" }
  | {
      readonly kind: "failed";
      readonly error: string;
      /** What the user was doing when it failed, to offer the other method. */
      readonly interaction: LoginInteraction | null;
    };

export const SIGN_IN_STARTING: SignInState = { kind: "starting" };

function interactionOf(state: SignInState): LoginInteraction | null {
  return state.kind === "waiting" || state.kind === "verifying" || state.kind === "failed"
    ? state.interaction
    : null;
}

/** The state after `event`; terminal output (`data`) leaves it unchanged. */
export function applyLoginEvent(state: SignInState, event: LoginEvent): SignInState {
  switch (event.type) {
    case "phase":
      return event.phase === "starting"
        ? SIGN_IN_STARTING
        : { kind: "verifying", interaction: interactionOf(state) };
    case "interaction":
      return state.kind === "verifying"
        ? { kind: "verifying", interaction: event.interaction }
        : { kind: "waiting", interaction: event.interaction };
    case "data":
      return state;
    case "done":
      return event.success
        ? { kind: "succeeded" }
        : {
            kind: "failed",
            error: event.error ?? "The sign-in failed.",
            interaction: interactionOf(state),
          };
  }
}

/** Whether a failed or waiting sign-in can be restarted with a device code. */
export function offersDeviceCode(state: SignInState): boolean {
  const interaction = interactionOf(state);
  return interaction?.kind === "browser" && interaction.fallback?.kind === "device-code";
}
