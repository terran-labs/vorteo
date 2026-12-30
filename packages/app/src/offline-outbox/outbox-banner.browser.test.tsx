import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { OfflineComposerOutboxBanner, OfflineQuestionOutboxBanner } from "./outbox-banner";
import { useOfflineOutboxStore } from "./store";

describe("offline outbox banners", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useOfflineOutboxStore.getState().clearAll();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("shows waiting and failed composer messages with Edit, Retry, and Cancel/Dismiss", async () => {
    const store = useOfflineOutboxStore.getState();
    const pending = store.enqueueComposerMessage({
      id: "msg-pending",
      serverId: "srv-1",
      agentId: "agent-1",
      text: "Waiting while offline",
    });
    const failed = store.enqueueComposerMessage({
      id: "msg-failed",
      serverId: "srv-1",
      agentId: "agent-1",
      text: "Refused draft text",
    });
    store.markFailed(failed.id, "Thread is archived.");

    const onRestoreText = vi.fn();
    const onRetry = vi.fn();
    await act(async () => {
      root.render(
        <OfflineComposerOutboxBanner
          serverId="srv-1"
          agentId="agent-1"
          isOnline
          onRestoreText={onRestoreText}
          onRetry={onRetry}
        />,
      );
    });

    await expect.element(page.getByText("Not sent yet (queued offline)")).toBeVisible();
    await expect.element(page.getByText("Waiting while offline")).toBeVisible();
    await expect.element(page.getByText("Thread is archived.")).toBeVisible();

    await page.getByTestId(`offline-composer-restore-${failed.id}`).click();
    expect(onRestoreText).toHaveBeenCalledWith("Refused draft text");

    await page.getByTestId(`offline-composer-cancel-${pending.id}`).click();
    expect(useOfflineOutboxStore.getState().entries).toHaveLength(0);
  });

  it("shows queued and failed question answers with Cancel and Dismiss controls", async () => {
    const store = useOfflineOutboxStore.getState();
    store.enqueueQuestionAnswer({
      serverId: "srv-1",
      agentId: "agent-1",
      questionId: "q-1",
      questionText: "Ship now?",
      answer: "Yes",
    });
    const failed = store.enqueueQuestionAnswer({
      serverId: "srv-1",
      agentId: "agent-1",
      questionId: "q-2",
      questionText: "Keep logs?",
      answer: "Archive first",
    });
    store.markFailed(failed.id, "This question changed while you were offline.");

    await act(async () => {
      root.render(
        <OfflineQuestionOutboxBanner serverId="srv-1" agentId="agent-1" isOnline={false} />,
      );
    });

    await expect.element(page.getByText("Answer not sent yet (queued offline)")).toBeVisible();
    await expect.element(page.getByText("Ship now?: Yes")).toBeVisible();
    await expect
      .element(page.getByText("This question changed while you were offline."))
      .toBeVisible();

    await page.getByTestId("offline-question-cancel-q-1").click();
    await page.getByTestId("offline-question-cancel-q-2").click();
    expect(useOfflineOutboxStore.getState().entries).toHaveLength(0);
  });
});
