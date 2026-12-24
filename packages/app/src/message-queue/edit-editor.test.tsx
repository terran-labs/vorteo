// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueueItem } from "@getpaseo/protocol/message-queue";
import { QueueEditEditor } from "./edit-editor";
import type { QueueEditDraft } from "./edit-draft";

const state = vi.hoisted(() => ({
  refresh: vi.fn(),
  pickImages: vi.fn(),
  report: vi.fn(),
  update: vi.fn(),
  discard: vi.fn(),
  save: vi.fn(),
  keepHeld: vi.fn(() => () => {}),
  listDrafts: vi.fn(),
  saveAttachment: vi.fn(),
  deleteAttachment: vi.fn(),
  encodeBase64: vi.fn(),
  resolvePreviewUrl: vi.fn(),
  releasePreviewUrl: vi.fn(),
}));

vi.mock("react-native", () => ({
  View: ({ children, testID }: { children?: React.ReactNode; testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  ),
  Text: ({
    children,
    accessibilityRole,
  }: {
    children?: React.ReactNode;
    accessibilityRole?: string;
  }) => <span role={accessibilityRole}>{children}</span>,
  Image: ({
    source,
    accessibilityLabel,
  }: {
    source: { uri: string };
    accessibilityLabel?: string;
  }) => <img data-testid="local-edit-thumbnail" src={source.uri} alt={accessibilityLabel ?? ""} />,
}));

vi.mock("react-native-unistyles", () => ({
  StyleSheet: {
    create: (factory: (theme: unknown) => unknown) =>
      factory({
        colors: {
          surface1: "#111",
          surface2: "#222",
          border: "#333",
          borderAccent: "#444",
          foreground: "#fff",
          foregroundMuted: "#999",
          popoverForeground: "#eee",
          destructive: "#f00",
        },
        borderWidth: { 1: 1 },
        borderRadius: { xl: 12, full: 9999 },
        spacing: { 1: 4, 2: 8, 3: 12, 4: 16 },
        fontSize: { sm: 12, base: 14, content: 15 },
        fontWeight: { normal: "400" },
      }),
  },
  withUnistyles: (Component: React.ComponentType<Record<string, unknown>>) => Component,
}));

vi.mock("lucide-react-native", () => ({
  Plus: () => <span data-testid="plus-icon">+</span>,
  X: () => <span data-testid="x-icon">x</span>,
}));

vi.mock("@/constants/platform", () => ({ isWeb: true }));
vi.mock("@/styles/hover", () => ({ hoverStyle: () => ({}) }));
vi.mock("@/styles/theme", () => ({ ICON_SIZE: { xs: 12, sm: 14, md: 16, lg: 20 } }));
vi.mock("@/vorton-touch", () => ({ useVortonTouch: () => false }));
vi.mock("@/hooks/use-action-error", () => ({ useReportActionError: () => state.report }));
vi.mock("@/hooks/use-image-attachment-picker", () => ({
  useImageAttachmentPicker: () => ({ pickImages: state.pickImages }),
}));
vi.mock("@/composer/native-pasted-image", () => ({
  normalizeNativePastedImages: () => [],
}));
vi.mock("@/attachments/service", () => ({
  reduceAttachedImage: async (image: unknown) => image,
}));
vi.mock("@/components/ui/button", () => ({
  Button: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
  }: {
    children?: React.ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) => (
    <button type="button" disabled={disabled} aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("@/components/ui/press-highlight", () => ({
  PressHighlight: React.forwardRef(function PressHighlightMock(
    {
      children,
      onPress,
      disabled,
      accessibilityLabel,
      testID,
    }: {
      children?: React.ReactNode;
      onPress?: () => void;
      disabled?: boolean;
      accessibilityLabel?: string;
      testID?: string;
    },
    ref: React.Ref<HTMLButtonElement>,
  ) {
    return (
      <button
        ref={ref}
        type="button"
        disabled={disabled}
        aria-label={accessibilityLabel}
        data-testid={testID}
        onClick={onPress}
      >
        {children}
      </button>
    );
  }),
}));
vi.mock("@/components/ui/text-input", () => ({
  EditingTextInput: React.forwardRef(function EditingTextInputMock(
    {
      initialValue,
      onChangeText,
      onKeyPress,
      accessibilityLabel,
    }: {
      initialValue?: string;
      onChangeText?: (text: string) => void;
      onKeyPress?: (event: { nativeEvent: KeyboardEvent; preventDefault(): void }) => void;
      accessibilityLabel?: string;
    },
    ref: React.Ref<unknown>,
  ) {
    const elRef = React.useRef<HTMLTextAreaElement | null>(null);
    React.useImperativeHandle(ref, () => ({ getNativeRef: () => elRef.current }));
    const handleChange = React.useCallback(
      (event: React.ChangeEvent<HTMLTextAreaElement>) => onChangeText?.(event.target.value),
      [onChangeText],
    );
    const handleKeyDown = React.useCallback(
      (event: React.KeyboardEvent<HTMLTextAreaElement>) =>
        onKeyPress?.({
          nativeEvent: event.nativeEvent,
          preventDefault: () => event.preventDefault(),
        }),
      [onKeyPress],
    );
    return (
      <textarea
        ref={elRef}
        aria-label={accessibilityLabel}
        defaultValue={initialValue}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
      />
    );
  }),
}));
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children?: React.ReactNode }) => children ?? null,
  TooltipTrigger: ({ children }: { children?: React.ReactNode }) => children ?? null,
  TooltipContent: () => null,
}));
vi.mock("@/components/ui/shortcut", () => ({ Shortcut: () => null }));
vi.mock("@/components/attachment-lightbox", () => ({
  AttachmentLightbox: ({ source }: { source: { uri?: string } | null }) =>
    source?.uri ? <img data-testid="edit-lightbox" src={source.uri} alt="" /> : null,
}));
vi.mock("@/components/attachment-pill", () => ({
  AttachmentFrame: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children?: React.ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) => (
    <button type="button" aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("./attachment-store", () => ({
  queueAttachmentStore: {
    save: state.saveAttachment,
    delete: state.deleteAttachment,
    encodeBase64: state.encodeBase64,
    resolvePreviewUrl: state.resolvePreviewUrl,
    releasePreviewUrl: state.releasePreviewUrl,
  },
}));
vi.mock("./shared-attachments", () => ({
  SharedQueueAttachments: () => null,
}));
vi.mock("./edit-draft-context", () => ({
  useQueueEditDrafts: () => ({ refresh: state.refresh }),
}));
vi.mock("./edit-draft-runtime", () => ({
  queueEditDraftSession: {
    update: state.update,
    discard: state.discard,
    save: state.save,
    keepHeld: state.keepHeld,
  },
  queueEditDraftStorage: {
    list: state.listDrafts,
  },
}));
vi.mock("./edit-media-input", () => ({
  QueueEditMediaInput: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));

const baseItem: QueueItem = {
  id: "queued-1",
  revision: 0,
  text: "Original message",
  attachments: [],
  createdAt: "2026-12-08T00:00:00.000Z",
  delivery: { status: "queued" },
};

const baseDraft: QueueEditDraft = {
  version: 1,
  id: "draft-1",
  serverId: "host",
  agentId: "agent",
  revision: 0,
  original: baseItem,
  text: "Original message",
  attachments: [],
  localAttachments: [],
  submissionId: null,
};

const editedDraft: QueueEditDraft = { ...baseDraft, text: "Edited message" };

const draftWithLocal: QueueEditDraft = {
  ...baseDraft,
  localAttachments: [
    {
      kind: "image",
      metadata: {
        id: "local-1",
        mimeType: "image/png",
        storageType: "web-indexeddb",
        storageKey: "local-1",
        fileName: "preview.png",
        createdAt: 1,
      },
    },
  ],
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  state.update.mockImplementation(async (_prev: QueueEditDraft, next: QueueEditDraft) => next);
  state.discard.mockResolvedValue(undefined);
  state.save.mockResolvedValue(undefined);
  state.refresh.mockResolvedValue(undefined);
  state.pickImages.mockResolvedValue([]);
  state.resolvePreviewUrl.mockResolvedValue("blob:local-thumb");
  state.releasePreviewUrl.mockResolvedValue(undefined);
  state.encodeBase64.mockResolvedValue("YWJj");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("QueueEditEditor", () => {
  it("omits local draft saved status text and places the composer-style Add images button before Cancel and Save", async () => {
    await act(async () => root.render(<QueueEditEditor draft={baseDraft} current={baseItem} />));

    expect(container.textContent).not.toContain("Draft saved on this device");
    expect(container.textContent).not.toContain("Saving draft on this device");

    const buttons = Array.from(container.querySelectorAll("button"));
    const labels = buttons.map((btn) => btn.getAttribute("aria-label") || btn.textContent);
    expect(labels).toEqual(["Add images", "Cancel", "Save"]);

    const addButton = container.querySelector('[data-testid="queue-edit-add-images"]');
    expect(addButton?.getAttribute("aria-label")).toBe("Add images");
    expect(addButton?.querySelector('[data-testid="plus-icon"]')).not.toBeNull();
  });

  it("shows an error alert and retry button when saving the local draft fails", async () => {
    state.update.mockRejectedValueOnce(new Error("IndexedDB quota exceeded"));
    await act(async () => root.render(<QueueEditEditor draft={baseDraft} current={baseItem} />));

    const textarea = container.querySelector("textarea")!;
    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )?.set;
      valueSetter?.call(textarea, "Updated text");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "This draft could not be saved on this device.",
    );
    expect(container.textContent).toContain("Retry saving draft");
  });

  it("saves an edited message on Command or Control with Enter, and not on Enter alone", async () => {
    await act(async () => root.render(<QueueEditEditor draft={editedDraft} current={baseItem} />));
    const textarea = container.querySelector("textarea")!;
    const press = (init: KeyboardEventInit) =>
      act(async () => {
        textarea.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init }));
      });

    await press({ key: "Enter" });
    expect(state.save).not.toHaveBeenCalled();
    await press({ key: "Enter", metaKey: true });
    expect(state.save).toHaveBeenCalledTimes(1);
    await press({ key: "Enter", ctrlKey: true });
    expect(state.save).toHaveBeenCalledTimes(2);
  });

  it("renders newly added local images as clickable thumbnails with lightbox preview", async () => {
    await act(async () =>
      root.render(<QueueEditEditor draft={draftWithLocal} current={baseItem} />),
    );

    const thumb = container.querySelector('[data-testid="local-edit-thumbnail"]');
    expect(thumb?.getAttribute("src")).toBe("blob:local-thumb");
    const openBtn = container.querySelector(
      'button[aria-label="Open preview.png"]',
    ) as HTMLButtonElement;
    await act(async () => openBtn.click());
    expect(container.querySelector('[data-testid="edit-lightbox"]')?.getAttribute("src")).toBe(
      "data:image/png;base64,YWJj",
    );
  });
});
