import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { useState } from "react";
import { Text, View } from "react-native";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_CLIENT_SETTINGS } from "@/hooks/use-settings";
import { APP_SETTINGS_QUERY_KEY } from "@/hooks/use-settings/storage";

const mocks = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastShow: vi.fn(),
  startDictation: vi.fn(),
}));

vi.mock("expo-haptics", () => ({
  impactAsync: vi.fn(async () => {}),
  notificationAsync: vi.fn(async () => {}),
  ImpactFeedbackStyle: { Light: "light", Medium: "medium", Heavy: "heavy" },
  NotificationFeedbackType: { Success: "success", Warning: "warning", Error: "error" },
}));

vi.mock("@/components/dictation-controls", () => ({
  DictationOverlay: () => null,
}));

vi.mock("@/components/realtime-voice-overlay", () => ({
  RealtimeVoiceOverlay: () => null,
}));

vi.mock("@/contexts/toast-context", () => ({
  useToast: () => ({ show: mocks.toastShow, error: mocks.toastError }),
}));

vi.mock("@/hooks/use-dictation", () => ({
  useDictation: () => ({
    status: "idle",
    isRecording: false,
    isProcessing: false,
    volume: 0,
    duration: 0,
    error: null,
    persistence: null,
    saveAudioState: "idle",
    mayBeTruncated: false,
    startRecording: mocks.startDictation,
    cancelRecording: vi.fn(async () => {}),
    acceptRecording: vi.fn(async () => null),
    retryFailedRecording: vi.fn(),
    discardFailedRecording: vi.fn(),
    saveFailedRecording: vi.fn(),
  }),
}));

vi.mock("@/dictation/unsent-recordings-entry", () => ({
  useUnsentRecordingsEntry: () => ({
    composerNotice: null,
    overlayAction: null,
    sheet: null,
  }),
}));

vi.mock("@/vorton-touch", () => ({
  useVortonTouch: () => true,
}));

vi.mock("@/stores/session-store", () => ({
  useSessionStore: (selector: (state: { sessions: Record<string, unknown> }) => unknown) =>
    selector({ sessions: {} }),
}));

import { MessageInput } from "./input";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

const EMPTY_ATTACHMENTS: never[] = [];
const ATTACHMENT_MENU_ITEMS = [{ id: "file", label: "Attach file", onSelect: () => {} }];
const INITIAL_TEXT_REPLACEMENT = { key: "init", text: "", kind: "initial" as const };
const PROFILE_SLOT = (
  <View testID="profile-slot">
    <Text>Antigravity N · High</Text>
  </View>
);

const STOP_SLOT = (
  <View testID="composer-stop-button" accessibilityRole="button">
    <Text>Stop</Text>
  </View>
);
const FAKE_CLIENT = {} as never;

function Harness({
  onSubmit,
  onQueue,
  running = true,
  rewinding = false,
}: {
  running?: boolean;
  rewinding?: boolean;
  onSubmit: (payload: { text: string }) => void;
  onQueue: (payload: { text: string }) => void;
}) {
  const [value, setValue] = useState("");
  return (
    <MessageInput
      value={value}
      onChangeText={setValue}
      onSubmit={onSubmit}
      onQueue={onQueue}
      attachments={EMPTY_ATTACHMENTS}
      cwd="/tmp"
      attachmentMenuItems={ATTACHMENT_MENU_ITEMS}
      client={FAKE_CLIENT}
      isReadyForDictation
      isAgentRunning={running}
      rewinding={rewinding}
      defaultSendBehavior="steer"
      sendShortcut="enter"
      leftContent={PROFILE_SLOT}
      activeActionContent={STOP_SLOT}
      textReplacement={INITIAL_TEXT_REPLACEMENT}
      submitButtonTestID="composer-send-button"
    />
  );
}

afterEach(() => {
  root?.unmount();
  root = null;
  container?.remove();
  container = null;
  mocks.toastError.mockClear();
  mocks.toastShow.mockClear();
  mocks.startDictation.mockClear();
});

describe("mobile composer horizontal bottom row", () => {
  it("places attach, profile, mic, queue, and send along the bottom row and queues/sends text", async () => {
    await page.viewport(390, 844);
    const onSubmit = vi.fn();
    const onQueue = vi.fn();

    const queryClient = new QueryClient();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    flushSync(() => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <Harness onSubmit={onSubmit} onQueue={onQueue} />
        </QueryClientProvider>,
      );
    });

    // No separate vertical dictation overlay rail should render.
    expect(container.querySelector('[data-testid="composer-dictation-slot"]')).toBeNull();

    const attachEl = page.getByTestId("message-input-attach-button").element();
    const profileEl = page.getByTestId("profile-slot").element();
    const micEl = page.getByTestId("message-input-voice-button").element();
    const queueEl = page.getByTestId("mobile-queue-message").element();
    const stopEl = page.getByTestId("composer-stop-button").element();

    expect(attachEl.compareDocumentPosition(profileEl) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(
      0,
    );
    expect(profileEl.compareDocumentPosition(micEl) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(micEl.compareDocumentPosition(queueEl) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(queueEl.compareDocumentPosition(stopEl) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);

    const textarea = container.querySelector("textarea");
    expect(textarea).not.toBeNull();

    await page.elementLocator(textarea!).fill("Queued mobile note");
    const sendEl = page.getByTestId("composer-send-button").element();
    expect(queueEl.compareDocumentPosition(sendEl) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);

    await page.getByTestId("mobile-queue-message").click();
    await expect.poll(() => onQueue.mock.calls.length).toBe(1);
    expect(onQueue.mock.calls[0]?.[0]).toMatchObject({ text: "Queued mobile note" });

    await page.elementLocator(textarea!).fill("Immediate mobile note");
    await page.getByTestId("composer-send-button").click();
    await expect.poll(() => onSubmit.mock.calls.length).toBe(1);
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ text: "Immediate mobile note" });
  });

  it("offers Queue for an idle capsule only once a draft is available", async () => {
    await page.viewport(390, 844);
    const onSubmit = vi.fn();
    const onQueue = vi.fn();
    const queryClient = new QueryClient();
    // The capsule is switched on as a device value, the way a person does it in Appearance.
    queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, {
      ...DEFAULT_CLIENT_SETTINGS,
      composer: "floating",
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    flushSync(() => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <Harness onSubmit={onSubmit} onQueue={onQueue} running={false} />
        </QueryClientProvider>,
      );
    });

    await expect.element(page.getByTestId("profile-slot")).toBeVisible();
    await expect.element(page.getByTestId("mobile-queue-message")).not.toBeInTheDocument();
    await expect.element(page.getByTestId("composer-send-button")).not.toBeInTheDocument();

    await page.getByRole("textbox").fill("Check the stair dimensions");
    await expect.element(page.getByTestId("composer-send-button")).toBeEnabled();
    await page.getByTestId("mobile-queue-message").click();
    expect(onQueue.mock.calls).toEqual([
      [expect.objectContaining({ text: "Check the stair dimensions" })],
    ]);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("leaves only Stop beside a draft while a rewind runs", async () => {
    await page.viewport(390, 844);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    flushSync(() => {
      root!.render(
        <QueryClientProvider client={new QueryClient()}>
          <Harness onSubmit={vi.fn()} onQueue={vi.fn()} rewinding />
        </QueryClientProvider>,
      );
    });

    await page.getByRole("textbox").fill("Check the stair dimensions");
    await expect.element(page.getByTestId("composer-stop-button")).toBeVisible();
    await expect.element(page.getByTestId("mobile-queue-message")).not.toBeInTheDocument();
  });
});
