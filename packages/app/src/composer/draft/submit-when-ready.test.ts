/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SUBMIT_READY_TIMEOUT_MS, SUBMIT_SETTLE_MS, useSubmitWhenReady } from "./submit-when-ready";

describe("useSubmitWhenReady", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** Records every prompt with the model that was selected when it was submitted. */
  function setup() {
    const sent: string[] = [];
    const view = renderHook(
      ({ loading, model }: { loading: boolean; model: string }) =>
        useSubmitWhenReady<string>({
          mustWait: loading,
          ready: !loading,
          selectionKey: model,
          submit: async (text) => {
            if (loading) throw new Error("Model defaults are still loading");
            sent.push(`${text} on ${model}`);
          },
        }),
      { initialProps: { loading: true, model: "" } },
    );
    return { ...view, sent };
  }
  const settle = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const outcome = (promise: Promise<void>) =>
    promise.then(
      () => "sent",
      (error: Error) => error.message,
    );

  it("sends a prompt once, with the selection that settles after the models load", async () => {
    const { result, rerender, sent } = setup();
    let first!: Promise<string>;
    let second!: Promise<string>;
    act(() => {
      first = outcome(result.current.submitWhenReady("hello"));
      second = outcome(result.current.submitWhenReady("hello"));
    });
    expect(await second).not.toBe("sent");
    expect(result.current.isWaiting).toBe(true);

    rerender({ loading: false, model: "account-default" });
    await settle(SUBMIT_SETTLE_MS - 1);
    rerender({ loading: false, model: "profile-model" });
    await settle(SUBMIT_SETTLE_MS - 1);
    expect(sent).toEqual([]);
    await settle(1);

    expect(await first).toBe("sent");
    await settle(SUBMIT_READY_TIMEOUT_MS);
    expect(sent).toEqual(["hello on profile-model"]);
    expect(result.current.isWaiting).toBe(false);
  });

  it("gives up with the usual reason when the models never load", async () => {
    const { result, sent } = setup();
    let attempt!: Promise<string>;
    act(() => {
      attempt = outcome(result.current.submitWhenReady("hello"));
    });
    await settle(SUBMIT_READY_TIMEOUT_MS);
    expect(await attempt).toBe("Model defaults are still loading");
    expect(sent).toEqual([]);
    expect(result.current.isWaiting).toBe(false);
  });

  it("fails a held prompt when its draft closes, so the text is put back", async () => {
    const { result, rerender, unmount, sent } = setup();
    let attempt!: Promise<string>;
    act(() => {
      attempt = outcome(result.current.submitWhenReady("hello"));
    });
    rerender({ loading: false, model: "profile-model" });
    unmount();
    expect(await attempt).not.toBe("sent");
    await settle(SUBMIT_READY_TIMEOUT_MS);
    expect(sent).toEqual([]);
  });
});
