import { describe, expect, it } from "bun:test";
import type { LoginInteraction } from "@revv/shared";
import {
  applyLoginEvent,
  offersDeviceCode,
  SIGN_IN_STARTING,
  type SignInState,
} from "./sign-in-state";

const browser: LoginInteraction = {
  kind: "browser",
  url: "https://auth.openai.com/oauth/authorize",
  fallback: { kind: "device-code" },
};

describe("applyLoginEvent", () => {
  it("walks a sign-in from starting to succeeded", () => {
    let state: SignInState = SIGN_IN_STARTING;
    state = applyLoginEvent(state, { type: "interaction", interaction: browser });
    expect(state).toEqual({ kind: "waiting", interaction: browser });
    state = applyLoginEvent(state, { type: "phase", phase: "verifying" });
    expect(state).toEqual({ kind: "verifying", interaction: browser });
    state = applyLoginEvent(state, { type: "done", success: true });
    expect(state).toEqual({ kind: "succeeded" });
  });

  it("keeps what the user was doing when the sign-in fails", () => {
    const waiting: SignInState = { kind: "waiting", interaction: browser };
    const failed = applyLoginEvent(waiting, { type: "done", success: false, error: "port busy" });
    expect(failed).toEqual({ kind: "failed", error: "port busy", interaction: browser });
    expect(offersDeviceCode(failed)).toBe(true);
  });

  it("ignores terminal output", () => {
    const waiting: SignInState = { kind: "waiting", interaction: { kind: "terminal", url: null } };
    expect(applyLoginEvent(waiting, { type: "data", chunk: "hello" })).toBe(waiting);
  });

  it("offers a device code only after a browser sign-in that has one", () => {
    expect(offersDeviceCode(SIGN_IN_STARTING)).toBe(false);
    expect(
      offersDeviceCode({
        kind: "waiting",
        interaction: { ...browser, fallback: { kind: "paste-code", url: "https://claude.ai/x" } },
      }),
    ).toBe(false);
  });
});
