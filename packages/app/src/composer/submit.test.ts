import { describe, expect, it, vi } from "vitest";
import { queuedNoticeRemainingMs, sendNotice, submitAgentInput } from "./submit";

function createDeferredPromise<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return {
    promise,
    resolve,
    reject,
  };
}

describe("submitAgentInput", () => {
  it.each([false, true])(
    "blocks audio confirmation and force-send without a configuration (force=%s)",
    async (forceSend) => {
      const submitMessage = vi.fn();
      const queueMessage = vi.fn();
      const clearDraft = vi.fn();
      const setUserInput = vi.fn();
      const result = await submitAgentInput({
        message: "Dictated request",
        attachments: [],
        canSubmit: false,
        allowEmptySubmit: true,
        forceSend,
        isAgentRunning: false,
        submitMessage,
        queueMessage,
        clearDraft,
        setUserInput,
        setAttachments: vi.fn(),
        setSendError: vi.fn(),
        reportConnectionError: vi.fn(),
        setIsProcessing: vi.fn(),
      });
      expect(result).toBe("noop");
      expect(submitMessage).not.toHaveBeenCalled();
      expect(queueMessage).not.toHaveBeenCalled();
      expect(clearDraft).not.toHaveBeenCalled();
      expect(setUserInput).not.toHaveBeenCalled();
    },
  );

  it("clears the composer before an in-flight submit resolves", async () => {
    const deferred = createDeferredPromise<void>();
    const queueMessage = vi.fn();
    const submitMessage = vi.fn(async () => {
      await deferred.promise;
    });
    const clearDraft = vi.fn();
    const setUserInput = vi.fn();
    const setAttachments = vi.fn();
    const setSendError = vi.fn();
    const setIsProcessing = vi.fn();

    const submitPromise = submitAgentInput({
      message: "  hello world  ",
      attachments: [],
      isAgentRunning: false,
      canSubmit: true,
      queueMessage,
      submitMessage,
      clearDraft,
      setUserInput,
      setAttachments,
      setSendError,
      reportConnectionError: vi.fn(),
      setIsProcessing,
    });

    expect(queueMessage).not.toHaveBeenCalled();
    expect(submitMessage).toHaveBeenCalledWith({
      message: "hello world",
      attachments: [],
    });
    expect(setUserInput).toHaveBeenCalledWith("");
    expect(setAttachments).toHaveBeenCalledWith([]);
    expect(setSendError).toHaveBeenCalledWith(null);
    expect(setIsProcessing).toHaveBeenCalledWith(true);
    expect(clearDraft).not.toHaveBeenCalled();

    deferred.resolve();

    await expect(submitPromise).resolves.toBe("submitted");
    expect(clearDraft).toHaveBeenCalledWith("sent");
  });

  it.each([undefined, "deferred"] as const)(
    "preserves the composer until the destination is chosen (%s)",
    async (decision) => {
      const deferred = createDeferredPromise<void>();
      const attachments = [{ id: "img-1" }];
      const queueMessage = vi.fn();
      const submitMessage = vi.fn(async () => {
        await deferred.promise;
        return decision;
      });
      const clearDraft = vi.fn();
      const setUserInput = vi.fn();
      const setAttachments = vi.fn();
      const setSendError = vi.fn();
      const setIsProcessing = vi.fn();

      const submitPromise = submitAgentInput({
        message: "  keep me  ",
        attachments,
        submitBehavior: "preserve-and-lock",
        isAgentRunning: false,
        canSubmit: true,
        queueMessage,
        submitMessage,
        clearDraft,
        setUserInput,
        setAttachments,
        setSendError,
        reportConnectionError: vi.fn(),
        setIsProcessing,
      });

      expect(queueMessage).not.toHaveBeenCalled();
      expect(submitMessage).toHaveBeenCalledWith({
        message: "keep me",
        attachments,
      });
      expect(setUserInput).not.toHaveBeenCalled();
      expect(setAttachments).not.toHaveBeenCalled();
      expect(setSendError).toHaveBeenCalledWith(null);
      expect(setIsProcessing).toHaveBeenCalledWith(true);
      expect(clearDraft).not.toHaveBeenCalled();

      deferred.resolve();

      if (decision === "deferred") {
        await expect(submitPromise).resolves.toBe("noop");
        expect(clearDraft).not.toHaveBeenCalled();
        expect(setAttachments).not.toHaveBeenCalled();
      } else {
        await expect(submitPromise).resolves.toBe("submitted");
        expect(clearDraft).toHaveBeenCalledWith("sent");
      }
    },
  );

  it("queues while the agent is running and clears the composer after the queue accepts it", async () => {
    const queueMessage = vi.fn();
    const submitMessage = vi.fn();
    const clearDraft = vi.fn();
    const setUserInput = vi.fn();
    const setAttachments = vi.fn();
    const setSendError = vi.fn();
    const setIsProcessing = vi.fn();

    await expect(
      submitAgentInput({
        message: "  queued message  ",
        attachments: [{ id: "img-1" }],
        isAgentRunning: true,
        canSubmit: true,
        queueMessage,
        submitMessage,
        clearDraft,
        setUserInput,
        setAttachments,
        setSendError,
        reportConnectionError: vi.fn(),
        setIsProcessing,
      }),
    ).resolves.toBe("queued");

    expect(queueMessage).toHaveBeenCalledWith({
      message: "queued message",
      attachments: [{ id: "img-1" }],
    });
    expect(submitMessage).not.toHaveBeenCalled();
    expect(setUserInput).toHaveBeenCalledWith("");
    expect(setAttachments).toHaveBeenCalledWith([]);
    expect(setSendError).toHaveBeenCalledWith(null);
    expect(setIsProcessing).toHaveBeenNthCalledWith(1, true);
    expect(setIsProcessing).toHaveBeenNthCalledWith(2, false);
    expect(clearDraft).not.toHaveBeenCalled();
  });

  it("restores the composer when submit fails", async () => {
    const submitError = new Error("No host selected");
    const queueMessage = vi.fn();
    const submitMessage = vi.fn(async () => {
      throw submitError;
    });
    const clearDraft = vi.fn();
    const setUserInput = vi.fn();
    const setAttachments = vi.fn();
    const setSendError = vi.fn();
    const setIsProcessing = vi.fn();
    const onSubmitError = vi.fn();
    const attachments = [{ id: "img-1" }];

    await expect(
      submitAgentInput({
        message: "  hello world  ",
        attachments,
        isAgentRunning: false,
        canSubmit: true,
        queueMessage,
        submitMessage,
        clearDraft,
        setUserInput,
        setAttachments,
        setSendError,
        reportConnectionError: vi.fn(),
        setIsProcessing,
        onSubmitError,
      }),
    ).resolves.toBe("failed");

    expect(onSubmitError).toHaveBeenCalledWith(submitError);
    expect(setUserInput).toHaveBeenNthCalledWith(1, "");
    expect(setUserInput).toHaveBeenNthCalledWith(2, "hello world");
    expect(setAttachments).toHaveBeenNthCalledWith(1, []);
    expect(setAttachments).toHaveBeenNthCalledWith(2, attachments);
    expect(setSendError).toHaveBeenNthCalledWith(1, null);
    expect(setSendError).toHaveBeenNthCalledWith(2, "No host selected");
    expect(setIsProcessing).toHaveBeenNthCalledWith(1, true);
    expect(setIsProcessing).toHaveBeenNthCalledWith(2, false);
    expect(clearDraft).not.toHaveBeenCalled();
  });

  it("restores a steered active-turn draft and toasts an ambiguous connection drop", async () => {
    const error = new Error("Connection lost while sending.", {
      cause: new Error("Transport closed (code 1006)"),
    });
    const reportConnectionError = vi.fn();
    const setUserInput = vi.fn();
    const setAttachments = vi.fn();
    const setSendError = vi.fn();
    const setIsProcessing = vi.fn();

    await expect(
      submitAgentInput({
        message: "  steer this turn  ",
        attachments: [{ id: "img-1" }],
        forceSend: true,
        isAgentRunning: true,
        canSubmit: true,
        queueMessage: vi.fn(),
        submitMessage: async () => {
          throw error;
        },
        clearDraft: vi.fn(),
        setUserInput,
        setAttachments,
        setSendError,
        reportConnectionError,
        setIsProcessing,
      }),
    ).resolves.toBe("failed");

    expect(setUserInput).toHaveBeenNthCalledWith(1, "");
    expect(setUserInput).toHaveBeenNthCalledWith(2, "steer this turn");
    expect(setAttachments).toHaveBeenNthCalledWith(1, []);
    expect(setAttachments).toHaveBeenNthCalledWith(2, [{ id: "img-1" }]);
    expect(setSendError).not.toHaveBeenCalledWith(expect.any(String));
    expect(reportConnectionError).toHaveBeenCalledWith(error);
  });

  it("keeps a draft typed while a failed send was in flight", async () => {
    const composer = { text: "", attachments: [] as string[] };
    const deferred = createDeferredPromise<void>();
    const result = submitAgentInput({
      message: "first message",
      attachments: ["sent.png"],
      forceSend: true,
      isAgentRunning: true,
      canSubmit: true,
      queueMessage: vi.fn(),
      submitMessage: () => deferred.promise,
      clearDraft: vi.fn(),
      setUserInput: (text) => {
        composer.text = text;
      },
      setAttachments: (next) => {
        composer.attachments = next;
      },
      getUserInput: () => composer.text,
      getAttachments: () => composer.attachments,
      setSendError: vi.fn(),
      reportConnectionError: vi.fn(),
      setIsProcessing: vi.fn(),
    });
    composer.text = "second thought";
    composer.attachments = ["draft.png"];
    deferred.reject(new Error("The provider returned an invalid steerActiveTurn result."));

    await expect(result).resolves.toBe("failed");
    expect(composer).toEqual({
      text: "first message\n\nsecond thought",
      attachments: ["sent.png", "draft.png"],
    });
  });

  it("submits when empty submit is explicitly allowed", async () => {
    const queueMessage = vi.fn();
    const submitMessage = vi.fn(async () => {});
    const clearDraft = vi.fn();
    const setUserInput = vi.fn();
    const setAttachments = vi.fn();
    const setSendError = vi.fn();
    const setIsProcessing = vi.fn();

    await expect(
      submitAgentInput({
        message: "   ",
        attachments: [],
        allowEmptySubmit: true,
        isAgentRunning: false,
        canSubmit: true,
        queueMessage,
        submitMessage,
        clearDraft,
        setUserInput,
        setAttachments,
        setSendError,
        reportConnectionError: vi.fn(),
        setIsProcessing,
      }),
    ).resolves.toBe("submitted");

    expect(queueMessage).not.toHaveBeenCalled();
    expect(submitMessage).toHaveBeenCalledWith({
      message: "",
      attachments: [],
    });
    expect(clearDraft).toHaveBeenCalledWith("sent");
  });
});

it("tells queued, held and failed sends apart (#720)", () => {
  const hold =
    "A restart is waiting for current turns to finish. New work is held until restart or cancellation.";
  expect(sendNotice({ result: "queued", error: null, holdActive: true })).toBe("queued");
  expect(sendNotice({ result: "failed", error: hold, holdActive: true })).toBe("held");
  // The hold text without a tracked hold, or another error during a hold, is a plain failure.
  expect(sendNotice({ result: "failed", error: hold, holdActive: false })).toBe("failed");
  expect(sendNotice({ result: "failed", error: "Message too large", holdActive: true })).toBe(
    "failed",
  );
  expect(sendNotice({ result: "submitted", error: null, holdActive: true })).toBeNull();
  // A later failure is a failure, never the earlier queued confirmation, and an old queued
  // confirmation cannot show again once its time is up, even after a remount.
  expect(sendNotice({ result: "queued", error: "Message too large", holdActive: false })).toBe(
    "failed",
  );
  expect(queuedNoticeRemainingMs(1_000, 1_000)).toBe(6_000);
  expect(queuedNoticeRemainingMs(1_000, 8_000)).toBe(0);
  expect(queuedNoticeRemainingMs(null, 1_000)).toBe(0);
  // Read against a clock from long before the queueing, it still never exceeds the display time.
  expect(queuedNoticeRemainingMs(600_000, 0)).toBe(6_000);
});
