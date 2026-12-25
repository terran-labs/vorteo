/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collectRetainedAttachmentIds } from "@/attachments/gc-retention";
import type { UserComposerAttachment } from "@/attachments/types";
import { useCreateFlowStore } from "@/stores/create-flow-store";
import { useHeldDraftCreateFlow } from "./held-create-flow";
import { SUBMIT_SETTLE_MS } from "./submit-when-ready";
import { validateAttachmentsForEnvironment } from "./workspace-tab-core";

const file: UserComposerAttachment = {
  kind: "workspace_file",
  path: "src/index.ts",
  selection: { kind: "whole_file" },
};

const image: UserComposerAttachment = {
  kind: "image",
  metadata: {
    id: "held-image",
    mimeType: "image/png",
    storageType: "web-indexeddb",
    storageKey: "held-image",
    createdAt: 1,
  },
};

describe("useHeldDraftCreateFlow", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useCreateFlowStore.setState({ pendingByDraftId: {} });
  });
  afterEach(() => vi.useRealTimers());

  /** Sends while the models load, then switches from the first environment to the second. */
  async function switchEnvironmentWhileHeld(attachments: UserComposerAttachment[]) {
    const started: string[] = [];
    const view = renderHook(
      (props: { environment: string; loading: boolean; attachmentCount: number }) =>
        useHeldDraftCreateFlow({
          draftId: "draft-held",
          getPendingServerId: () => "first",
          mustWait: props.loading,
          ready: !props.loading,
          selectionKey: props.environment,
          workingDir: `/${props.environment}/repo`,
          attachmentCount: props.attachmentCount,
          validateBeforeSubmit: (message) =>
            validateAttachmentsForEnvironment({
              attachments: message.attachments,
              leavesEnvironment: props.environment !== "first",
            }),
          buildDraftAgent: () => ({}),
          createRequest: async ({ cwd }) => {
            started.push(`${props.environment} in ${cwd}`);
            return { agentId: null, result: null };
          },
          onCreateSuccess: () => undefined,
          onCreateError: vi.fn(),
        }),
      {
        initialProps: { environment: "first", loading: true, attachmentCount: attachments.length },
      },
    );
    let outcome!: Promise<string>;
    act(() => {
      outcome = view.result.current
        .submitWhenReady({ text: "hello", attachments, cwd: "/first/repo" })
        .then(
          () => "sent",
          () => "refused",
        );
    });
    // The composer empties its attachments on Send.
    view.rerender({ environment: "first", loading: true, attachmentCount: 0 });
    const keptWhileHeld = [...collectRetainedAttachmentIds()];
    view.rerender({ environment: "second", loading: false, attachmentCount: 0 });
    await act(async () => void (await vi.advanceTimersByTimeAsync(SUBMIT_SETTLE_MS)));
    return { ...view, started, keptWhileHeld, outcome: await outcome };
  }

  it("starts a held message in the folder selected when it is released", async () => {
    const { started, outcome } = await switchEnvironmentWhileHeld([]);
    expect(outcome).toBe("sent");
    expect(started).toEqual(["second in /second/repo"]);
  });

  it("keeps a held message's images from cleanup until it starts", async () => {
    const { keptWhileHeld, outcome } = await switchEnvironmentWhileHeld([image]);
    expect(outcome).toBe("sent");
    expect(keptWhileHeld).toEqual(["held-image"]);
    await act(async () => void (await vi.advanceTimersByTimeAsync(1)));
    expect([...collectRetainedAttachmentIds()]).toEqual([]);
  });

  it("refuses a held file reference that cannot move, and keeps the reason on screen", async () => {
    const { result, rerender, started, outcome } = await switchEnvironmentWhileHeld([file]);
    expect(outcome).toBe("refused");
    expect(started).toEqual([]);
    // The composer puts the attachment back after the refusal.
    rerender({ environment: "second", loading: false, attachmentCount: 1 });
    expect(result.current.formErrorMessage).not.toBe("");
    rerender({ environment: "second", loading: false, attachmentCount: 0 });
    expect(result.current.formErrorMessage).toBe("");
  });
});
