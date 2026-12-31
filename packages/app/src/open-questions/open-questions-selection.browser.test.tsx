import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentQuestion, QuestionAnswerMedia } from "@getpaseo/protocol/agent-questions";
import type { AttachmentMetadata } from "@/attachments/types";
import { AnsweredMediaStrip, DraftAnswerMediaStrip } from "./answer-media-strip";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { useSessionStore } from "@/stores/session-store";
import { AnsweredQuestions, OpenQuestion, OpenQuestionsCard } from "./card";
import { useConversationTargetStore } from "./conversation-target";
import { inlineVisibilityThreadKey, useInlineQuestionVisibilityStore } from "./inline-visibility";
import { collectQuestionGallerySlides, QuestionMediaGalleryModal } from "./media-gallery";
import { MediaOptionGrid } from "./media-option-grid";
import { WHY_NESTED } from "./question-why.fixtures";

vi.mock("expo-router", () => ({
  usePathname: () => "/",
  useLocalSearchParams: () => ({}),
  useGlobalSearchParams: () => ({}),
  router: { push: vi.fn(), replace: vi.fn(), navigate: vi.fn() },
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), navigate: vi.fn() }),
}));
// The card reaches the other hooks through ArtifactLinkProvider, for sub-thread questions.
vi.mock("@/previews/use-previews", () => ({
  usePreviewsActions: () => ({}),
  usePreviewsGallery: () => ({ data: undefined, refetch: vi.fn() }),
  usePreviewsHttpBase: () => null,
  usePreviewsSupported: () => false,
}));
vi.mock("@/hooks/use-action-error", () => ({
  useReportActionError: () => vi.fn(),
}));
vi.mock("@/components/toast-host", () => ({
  ToastViewport: () => null,
  useToastHost: () => ({
    api: { show: () => () => {}, copied: () => {}, error: () => {} },
    toast: null,
    dismiss: () => {},
  }),
}));
vi.mock("./expanded-modal", () => ({
  ExpandedOpenQuestionsModal: (props: {
    visible: boolean;
    threadTitle?: string;
    postponedOpen?: boolean;
    answeredOpen?: boolean;
    initialFocusedKey?: string | null;
  }) =>
    props.visible ? (
      <div
        data-testid="mock-expanded-questions-modal"
        data-thread-title={props.threadTitle ?? ""}
        data-postponed-open={String(Boolean(props.postponedOpen))}
        data-answered-open={String(Boolean(props.answeredOpen))}
        data-focused-key={props.initialFocusedKey ?? ""}
      />
    ) : null,
}));

const PREVIEW_URL = "https://preview.example.com:32799/vehicle-lab.html?vehicle=jet-headlights";

const CHOICE_QUESTION: AgentQuestion = {
  id: "q-choice-1",
  question: "Hexring Mk2 Jet recessed headlights (#380): which design should replace bolt-on pods?",
  why: `All 5 headlight designs are rendered at ${PREVIEW_URL}. Pick one so we can update src/vehicles/.`,
  recommendedDefault: "1. Flush cheek chin bays",
  recommendedOptionIds: ["flush"],
  status: "open",
  askedBy: "agent-1",
  askedAt: "2026-12-06T20:00:00.000Z",
  blocks: ["task-380"],
  input: {
    kind: "choice",
    allowOther: true,
    options: [
      {
        id: "flush",
        label: "1. Flush cheek chin bays",
        description: "Deeply recessed optics tucked cleanly under the cheek chines.",
      },
      {
        id: "boom",
        label: "2. Boom-nose embedded optics",
        description: "Dual projector pods integrated along the leading nose cone.",
      },
    ],
  },
};

const MULTI_QUESTION: AgentQuestion = {
  id: "q-multi-1",
  question: "Which lighting passes should ship in the next beta?",
  why: "Select all passes to include in the shader sweep.",
  recommendedDefault: "Headlights",
  recommendedOptionIds: ["headlights"],
  status: "open",
  askedBy: "agent-1",
  askedAt: "2026-12-06T20:05:00.000Z",
  input: {
    kind: "multi",
    allowOther: false,
    options: [
      {
        id: "headlights",
        label: "Headlights pass",
        description: "Inspect at https://preview.example.com:32799/headlights.html",
      },
    ],
  },
};

const MEDIA_QUESTION: AgentQuestion = {
  id: "q-media-1",
  question: "Which layouts should the notes show?",
  why: "Pick every layout worth a screenshot.",
  recommendedDefault: "Side navigation",
  recommendedOptionIds: ["side"],
  status: "open",
  askedBy: "agent-1",
  askedAt: "2026-12-06T20:00:00.000Z",
  input: {
    kind: "multi",
    options: [
      { id: "side", label: "Side navigation", media: [{ id: "media_side_0000000001" }] },
      { id: "top", label: "Top bar", media: [{ id: "media_top_00000000001" }] },
      { id: "none", label: "None is enough" },
    ],
  },
};

const FRESH_GROW_QUESTION: AgentQuestion = {
  ...CHOICE_QUESTION,
  id: "q-autogrow-fresh",
  blocks: undefined,
};

const DRAFT_PDF_ATTACHMENTS: AttachmentMetadata[] = [
  {
    id: "draft-pdf-1",
    mimeType: "application/pdf",
    fileName: "north-wall-plan.pdf",
    byteSize: 420_000,
    storageType: "web-indexeddb",
    storageKey: "draft-pdf-1",
    createdAt: 0,
  },
];

const ANSWERED_PDF_MEDIA: QuestionAnswerMedia[] = [
  {
    id: "media-pdf-1",
    attachmentId: "upload-pdf-1",
    fileName: "north-wall-plan.pdf",
    mimeType: "application/pdf",
    size: 420_000,
  },
];

const TASKS = [
  {
    id: "task-380",
    source: "vorteo" as const,
    text: "Jet recessed streamlined headlights (#380)",
    completed: false,
  },
];
const NON_SELECTABLE_HOST_STYLE: React.CSSProperties = { userSelect: "none" };
const NOOP = () => {};
const NOOP_DISMISS = async () => {};

function findElementContainingText(root: HTMLElement, needle: string): HTMLElement | null {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    if (node.textContent?.includes(needle) && node.parentElement) {
      return node.parentElement;
    }
    node = walker.nextNode();
  }
  return null;
}

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  window.getSelection()?.removeAllRanges();
  document.body.innerHTML = "";
});

describe("OpenQuestion text selection inside primary content region", () => {
  it("allows selecting question text, rationale URLs, and option descriptions while keeping controls non-selectable", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <div style={NON_SELECTABLE_HOST_STYLE} data-testid="primary-content-host">
              <OpenQuestion
                serverId="srv-1"
                question={CHOICE_QUESTION}
                tasks={TASKS}
                first
                canAnswer
                onAnswer={NOOP}
                canDismiss
                onDismiss={NOOP_DISMISS}
              />
              <OpenQuestion
                serverId="srv-1"
                question={MULTI_QUESTION}
                tasks={TASKS}
                first={false}
                canAnswer
                onAnswer={NOOP}
              />
            </div>
          </QueryClientProvider>,
        );
      });

      const titleEl = findElementContainingText(container, "Hexring Mk2 Jet recessed headlights");
      const whyEl = findElementContainingText(container, PREVIEW_URL);
      const choiceDescEl = findElementContainingText(container, "Deeply recessed optics");
      const multiDescEl = findElementContainingText(container, "headlights.html");
      const metaEl = findElementContainingText(container, "Asked ");

      expect(titleEl).not.toBeNull();
      expect(whyEl).not.toBeNull();
      expect(choiceDescEl).not.toBeNull();
      expect(multiDescEl).not.toBeNull();
      expect(metaEl).not.toBeNull();

      expect(getComputedStyle(titleEl!).userSelect).toBe("text");
      expect(getComputedStyle(whyEl!).userSelect).toBe("text");
      expect(getComputedStyle(choiceDescEl!).userSelect).toBe("text");
      expect(getComputedStyle(multiDescEl!).userSelect).toBe("text");
      expect(getComputedStyle(metaEl!).userSelect).toBe("text");

      // Verify a real browser DOM selection extracts the exact preview URL from the rationale text.
      const textNode = whyEl!.firstChild;
      expect(textNode?.nodeType).toBe(Node.TEXT_NODE);
      const fullText = textNode!.textContent ?? "";
      const start = fullText.indexOf(PREVIEW_URL);
      expect(start).toBeGreaterThanOrEqual(0);
      const range = document.createRange();
      range.setStart(textNode!, start);
      range.setEnd(textNode!, start + PREVIEW_URL.length);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      expect(selection?.toString()).toBe(PREVIEW_URL);

      // Verify interactive controls remain non-selectable for clean clicking/dragging usability.
      const controlIds = [
        "open-question-task-task-380",
        "open-question-option-q-choice-1-flush",
        "open-question-option-q-choice-1-__vorteo_other__",
        "open-question-submit-q-choice-1",
        "open-question-delete-q-choice-1",
        "open-question-option-q-multi-1-headlights",
      ];
      for (const testId of controlIds) {
        const el = container.querySelector(`[data-testid="${testId}"]`) as HTMLElement | null;
        expect(el, testId).not.toBeNull();
        expect(getComputedStyle(el!).userSelect, testId).toBe("none");
      }
    } finally {
      act(() => root.unmount());
    }
  });
});

// 7 December: the owner tapped Change on a review question; it sent at once with no words, and the
// only note box sat under every answer with no tie to the one he meant.
const REVIEW_QUESTION: AgentQuestion = {
  id: "q-review-3",
  question: "3 · One set of six status words, with a key. Keep?",
  why: "Point at any status dot in the sidebar.",
  recommendedDefault: "Keep",
  recommendedOptionIds: ["keep"],
  status: "open",
  askedBy: "agent-1",
  askedAt: "2026-12-07T20:00:00.000Z",
  input: {
    kind: "choice",
    options: [
      { id: "keep", label: "Keep" },
      { id: "change", label: "Change", needsNote: true },
      { id: "drop", label: "Drop" },
    ],
  },
};

const MARKDOWN_QUESTION: AgentQuestion = { ...REVIEW_QUESTION, why: WHY_NESTED };

describe("OpenQuestion answers carry their own words", () => {
  it("renders a structured explanation with its link", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const queryClient = new QueryClient();
    try {
      act(() => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <OpenQuestion
              serverId="srv-1"
              question={MARKDOWN_QUESTION}
              tasks={TASKS}
              first
              canAnswer
              onAnswer={NOOP}
            />
          </QueryClientProvider>,
        );
      });

      await expect
        .element(page.getByText("The install restarts the service once", { exact: true }))
        .toBeVisible();
      await expect.element(page.getByText("rollback test", { exact: true })).toBeVisible();
    } finally {
      act(() => root.unmount());
    }
  });

  it("uses the always-visible note field for needsNote, optional notes, and Other answer as an option", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const onAnswer = vi.fn();
    try {
      act(() => {
        root.render(
          <OpenQuestion
            serverId="srv-1"
            question={REVIEW_QUESTION}
            tasks={TASKS}
            first
            canAnswer
            onAnswer={onAnswer}
          />,
        );
      });

      const noteBox = page.getByTestId("open-question-note-q-review-3");
      const sendBtn = page.getByTestId("open-question-submit-q-review-3");

      // The note field is always present before any click; selecting Change requires words before sending.
      await expect.element(noteBox).toBeVisible();
      await page.getByRole("radio", { name: "Change" }).click();
      expect(onAnswer).not.toHaveBeenCalled();
      await expect.element(sendBtn).toHaveAttribute("aria-disabled", "true");
      await noteBox.fill("Say Done, but keep the key");
      await expect.element(sendBtn).not.toHaveAttribute("aria-disabled", "true");
      await sendBtn.click();
      expect(onAnswer).toHaveBeenLastCalledWith(
        expect.objectContaining({
          questionId: "q-review-3",
          answer: "Change. Note: Say Done, but keep the key",
          optionIds: ["change"],
          note: "Say Done, but keep the key",
          source: "option",
        }),
      );

      // Switching between options preserves typed words and sends them with the chosen option.
      await page.getByRole("radio", { name: "Keep, recommended", exact: true }).click();
      await noteBox.fill("Looks right");
      await sendBtn.click();
      expect(onAnswer).toHaveBeenLastCalledWith(
        expect.objectContaining({ optionIds: ["keep"], note: "Looks right" }),
      );

      await page.getByRole("radio", { name: "Drop", exact: true }).click();
      await sendBtn.click();
      expect(onAnswer).toHaveBeenLastCalledWith(
        expect.objectContaining({
          questionId: "q-review-3",
          answer: "Drop. Note: Looks right",
          optionIds: ["drop"],
          note: "Looks right",
          source: "option",
        }),
      );

      // Clearing the note lets an ordinary choice send alone; Space also picks a focused radio row.
      await noteBox.fill("");
      const keepRadio = container.querySelector<HTMLElement>(
        '[data-testid="open-question-option-q-review-3-keep"]',
      );
      keepRadio?.focus();
      await userEvent.keyboard(" ");
      expect(keepRadio?.getAttribute("aria-checked")).toBe("true");
      await page.getByRole("radio", { name: "Drop", exact: true }).click();
      await sendBtn.click();
      expect(onAnswer).toHaveBeenLastCalledWith(
        expect.objectContaining({
          questionId: "q-review-3",
          answer: "Drop",
          optionIds: ["drop"],
          source: "option",
        }),
      );

      // "Other answer" appears as the extra selectable option and sends a custom text answer.
      await page.getByRole("radio", { name: "Other answer" }).click();
      await expect.element(sendBtn).toHaveAttribute("aria-disabled", "true");
      await noteBox.fill("Use five statuses instead");
      await sendBtn.click();
      expect(onAnswer).toHaveBeenLastCalledWith(
        expect.objectContaining({
          questionId: "q-review-3",
          answer: "Use five statuses instead",
          source: "other",
        }),
      );

      // Long text over 2,000 chars stays valid and untruncated across both normal options and Other answer.
      const longAnswer = "a".repeat(2050);
      await noteBox.fill(longAnswer);
      await expect.element(sendBtn).not.toHaveAttribute("aria-disabled", "true");
      await page.getByRole("radio", { name: "Keep, recommended", exact: true }).click();
      await expect.element(sendBtn).not.toHaveAttribute("aria-disabled", "true");
      expect(container.querySelector('[data-testid="open-question-hint-q-review-3"]')).toBeNull();
      await sendBtn.click();
      expect(onAnswer).toHaveBeenLastCalledWith(
        expect.objectContaining({
          questionId: "q-review-3",
          answer: `Keep. Note: ${longAnswer}`,
          optionIds: ["keep"],
          note: longAnswer,
          source: "option",
        }),
      );
      // Switching back to Other keeps every character and sends the full 2,050-character answer.
      await page.getByRole("radio", { name: "Other answer" }).click();
      await expect.element(sendBtn).not.toHaveAttribute("aria-disabled", "true");
      await sendBtn.click();
      expect(onAnswer).toHaveBeenLastCalledWith(
        expect.objectContaining({
          questionId: "q-review-3",
          answer: longAnswer,
          source: "other",
        }),
      );
    } finally {
      act(() => root.unmount());
    }
  });

  // Review M2: the sidebar and the thread show the same question; only the tapped copy takes the cursor.
  it("puts the cursor in the card whose answer was tapped", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <>
            <OpenQuestion
              serverId="srv-1"
              question={REVIEW_QUESTION}
              tasks={TASKS}
              first
              canAnswer
              onAnswer={NOOP}
            />
            <OpenQuestion
              serverId="srv-1"
              question={REVIEW_QUESTION}
              tasks={TASKS}
              first
              canAnswer
              onAnswer={NOOP}
              testIDPrefix="global-open-question"
            />
          </>,
        );
      });
      await page.getByTestId("open-question-option-q-review-3-change").click();
      await expect
        .poll(() => document.activeElement?.getAttribute("data-testid"))
        .toBe("open-question-note-q-review-3");
    } finally {
      act(() => root.unmount());
    }
  });
  it("selects a picture answer from its tile, and opening the picture does not select it", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const onAnswer = vi.fn();
    try {
      act(() => {
        root.render(
          // The opened picture fills a phone's screen, and that view reads the app's settings.
          <QueryClientProvider client={new QueryClient()}>
            <OpenQuestion
              serverId="srv-1"
              question={MEDIA_QUESTION}
              tasks={TASKS}
              first
              canAnswer
              onAnswer={onAnswer}
            />
          </QueryClientProvider>,
        );
      });
      const topBar = page.getByRole("checkbox", { name: "Top bar" });
      await expect.element(topBar).toHaveAttribute("aria-checked", "false");

      await page.getByRole("button", { name: "View Top bar full size" }).click();
      await expect.element(topBar).toHaveAttribute("aria-checked", "false");

      await topBar.click();
      await expect.element(topBar).toHaveAttribute("aria-checked", "true");
      expect(onAnswer).not.toHaveBeenCalled();

      await page.getByRole("button", { name: "Send selection" }).click();
      expect(onAnswer).toHaveBeenLastCalledWith(
        expect.objectContaining({ questionId: "q-media-1", optionIds: ["side", "top"] }),
      );
    } finally {
      act(() => root.unmount());
    }
  });
});

describe("OpenQuestionsCard postponed deep links and answered option previews", () => {
  afterEach(() => {
    useSessionStore.setState({ sessions: {} });
    useConversationTargetStore.setState({ target: null, highlight: null });
  });

  it("keeps postponed deep links on the conversation without auto-opening the modal", () => {
    const postponed: AgentQuestion = {
      id: "q-postponed-deep",
      question: "Should we rename the beta channel?",
      why: "Put off until after the release.",
      recommendedDefault: "Keep current name",
      status: "open",
      postponedAt: "2026-12-25T16:10:00.000Z",
      askedBy: "agent-1",
      askedAt: "2026-12-25T16:05:00.000Z",
      input: { kind: "confirm" },
    };
    const session = {
      agentDetails: new Map(),
      agents: new Map([
        [
          "agent-1",
          {
            id: "agent-1",
            title: "Postponed thread",
            status: "idle",
            questions: [postponed],
            tasks: [],
          },
        ],
      ]),
      workspaces: new Map(),
      serverInfo: { features: { agentQuestions: true } },
    } as unknown as ReturnType<typeof useSessionStore.getState>["sessions"][string];
    useSessionStore.setState({ sessions: { "srv-1": session } });
    useConversationTargetStore.getState().set({
      serverId: "srv-1",
      agentId: "agent-1",
      kind: "question",
      id: postponed.id,
      seq: 1,
      epoch: "e1",
      requestId: 77,
      expiresAt: Date.now() + 20_000,
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <OpenQuestionsCard serverId="srv-1" agentId="agent-1" />
          </QueryClientProvider>,
        );
      });

      // Full-width collapsed row keeps the right-hand Postponed button (not Expand); conversation target stays intact and modal stays closed.
      expect(container.querySelector('[data-testid="open-questions-expand"]')).toBeNull();
      const postponedHeadingBtn = container.querySelector<HTMLElement>(
        '[data-testid="open-questions-postponed-open"]',
      );
      expect(postponedHeadingBtn?.textContent).toContain("Postponed (1)");
      expect(useConversationTargetStore.getState().target?.id).toBe(postponed.id);
      expect(container.querySelector('[data-testid="mock-expanded-questions-modal"]')).toBeNull();

      // Clicking the Questions card title opens it in place with a folded inline Postponed accordion
      // matching Answered, without opening the modal; clicking that accordion unfolds the postponed
      // question right inside the card.
      const toggleBtnPostponed = container.querySelector<HTMLElement>(
        '[data-testid="open-questions-toggle"]',
      );
      expect(toggleBtnPostponed).not.toBeNull();
      act(() => {
        toggleBtnPostponed?.click();
      });
      expect(container.querySelector('[data-testid="mock-expanded-questions-modal"]')).toBeNull();
      const postponedAccordion = container.querySelector<HTMLElement>(
        '[data-testid="open-questions-postponed-toggle"]',
      );
      expect(postponedAccordion?.textContent).toContain("Postponed (1)");
      expect(postponedAccordion?.getAttribute("aria-expanded")).toBe("false");
      expect(container.querySelector(`[data-testid="open-question-${postponed.id}"]`)).toBeNull();

      act(() => {
        postponedAccordion?.click();
      });
      expect(postponedAccordion?.getAttribute("aria-expanded")).toBe("true");
      expect(
        container.querySelector(`[data-testid="open-question-${postponed.id}"]`),
      ).not.toBeNull();

      // Clicking the right-hand Expand button while the card is open launches the modal focused on that postponed question.
      const expandBtn = container.querySelector<HTMLElement>(
        '[data-testid="open-questions-expand"]',
      );
      expect(expandBtn).not.toBeNull();
      act(() => {
        expandBtn?.click();
      });
      const modal = container.querySelector('[data-testid="mock-expanded-questions-modal"]');
      expect(modal).not.toBeNull();
      expect(modal?.getAttribute("data-postponed-open")).toBe("false");
      expect(modal?.getAttribute("data-focused-key")).toBe(postponed.id);

      // Highlight expiring after 30s must not close the manually opened modal or drop its focus.
      act(() => {
        useConversationTargetStore.getState().clearHighlight(77);
      });
      const modalAfter = container.querySelector('[data-testid="mock-expanded-questions-modal"]');
      expect(modalAfter).not.toBeNull();
      expect(modalAfter?.getAttribute("data-focused-key")).toBe(postponed.id);
    } finally {
      act(() => root.unmount());
    }

    // Full-width collapsed answered row keeps the right-hand Answered button, while clicking the
    // title/tile opens the card in place first and Expand launches the modal.
    const answeredOnly: AgentQuestion = {
      ...postponed,
      id: "q-answered-only",
      status: "answered",
      postponedAt: undefined,
      answer: "Keep current name",
      answeredAt: "2026-12-25T16:15:00.000Z",
    };
    useSessionStore.setState({
      sessions: {
        "srv-1": {
          ...session,
          agents: new Map([
            [
              "agent-1",
              {
                id: "agent-1",
                title: "Answered thread",
                status: "idle",
                questions: [answeredOnly],
                tasks: [],
              },
            ],
          ]),
        } as unknown as ReturnType<typeof useSessionStore.getState>["sessions"][string],
      },
    });
    const containerAnswered = document.createElement("div");
    document.body.appendChild(containerAnswered);
    const rootAnswered = createRoot(containerAnswered);
    try {
      act(() => {
        rootAnswered.render(
          <QueryClientProvider client={new QueryClient()}>
            <OpenQuestionsCard serverId="srv-1" agentId="agent-1" />
          </QueryClientProvider>,
        );
      });
      expect(
        containerAnswered.querySelector('[data-testid="mock-expanded-questions-modal"]'),
      ).toBeNull();
      expect(containerAnswered.querySelector('[data-testid="open-questions-expand"]')).toBeNull();
      expect(
        containerAnswered.querySelector('[data-testid="open-questions-answered-open"]')
          ?.textContent,
      ).toContain("Answered (1)");
      const toggleBtn = containerAnswered.querySelector<HTMLElement>(
        '[data-testid="open-questions-toggle"]',
      );
      expect(toggleBtn).not.toBeNull();
      expect(toggleBtn?.getAttribute("aria-disabled")).not.toBe("true");
      act(() => {
        toggleBtn?.click();
      });
      expect(
        containerAnswered.querySelector('[data-testid="mock-expanded-questions-modal"]'),
      ).toBeNull();
      expect(
        containerAnswered.querySelector(`[data-testid="answered-question-${answeredOnly.id}"]`),
      ).not.toBeNull();
      const expandAnsweredBtn = containerAnswered.querySelector<HTMLElement>(
        '[data-testid="open-questions-expand"]',
      );
      expect(expandAnsweredBtn).not.toBeNull();
      act(() => {
        expandAnsweredBtn?.click();
      });
      const answeredModal = containerAnswered.querySelector(
        '[data-testid="mock-expanded-questions-modal"]',
      );
      expect(answeredModal).not.toBeNull();
      expect(answeredModal?.getAttribute("data-answered-open")).toBe("false");
    } finally {
      act(() => rootAnswered.unmount());
      containerAnswered.remove();
    }

    // When a triage question scrolls into view inline in the bottom dock, the dock stays collapsed
    // instead of popping open answered rows, while clicking the heading still opens it in place.
    const triageQuestion: AgentQuestion = {
      ...postponed,
      id: "q-triage-inline",
      status: "open",
      postponedAt: undefined,
      question: "Triage question visible inline?",
    };
    useSessionStore.setState({
      sessions: {
        "srv-1": {
          ...session,
          agents: new Map([
            [
              "agent-1",
              {
                id: "agent-1",
                title: "Triage + answered thread",
                status: "idle",
                questions: [answeredOnly],
                triageQuestions: [triageQuestion],
                tasks: [],
              },
            ],
          ]),
        } as unknown as ReturnType<typeof useSessionStore.getState>["sessions"][string],
      },
    });
    const inlineKey = inlineVisibilityThreadKey("srv-1", "agent-1");
    useInlineQuestionVisibilityStore.getState().setVisible(inlineKey, triageQuestion.id, true);
    const containerInline = document.createElement("div");
    document.body.appendChild(containerInline);
    const rootInline = createRoot(containerInline);
    try {
      act(() => {
        rootInline.render(
          <QueryClientProvider client={new QueryClient()}>
            <OpenQuestionsCard serverId="srv-1" agentId="agent-1" />
          </QueryClientProvider>,
        );
      });
      // Dock stayed collapsed while the triage question is visible inline.
      expect(
        containerInline.querySelector(`[data-testid="answered-question-${answeredOnly.id}"]`),
      ).toBeNull();
      // Clicking the heading still opens it in place to read answered questions.
      const toggleInlineBtn = containerInline.querySelector<HTMLElement>(
        '[data-testid="open-questions-toggle"]',
      );
      expect(toggleInlineBtn?.getAttribute("aria-disabled")).not.toBe("true");
      act(() => {
        toggleInlineBtn?.click();
      });
      expect(
        containerInline.querySelector(`[data-testid="answered-question-${answeredOnly.id}"]`),
      ).not.toBeNull();
    } finally {
      useInlineQuestionVisibilityStore.setState({ byThread: {} });
      act(() => rootInline.unmount());
      containerInline.remove();
    }
    useSessionStore.setState({ sessions: { "srv-1": session } });

    // Pressing the question's own inline row sets opensFullView and opens the modal directly.
    const container2 = document.createElement("div");
    document.body.appendChild(container2);
    const root2 = createRoot(container2);
    try {
      act(() => {
        root2.render(
          <QueryClientProvider client={new QueryClient()}>
            <OpenQuestionsCard serverId="srv-1" agentId="agent-1" />
          </QueryClientProvider>,
        );
      });
      expect(container2.querySelector('[data-testid="mock-expanded-questions-modal"]')).toBeNull();
      act(() => {
        useConversationTargetStore.getState().set({
          serverId: "srv-1",
          agentId: "agent-1",
          kind: "question",
          id: postponed.id,
          seq: 1,
          epoch: "e1",
          requestId: 78,
          expiresAt: Date.now() + 20_000,
          opensFullView: true,
        });
      });
      const inlineModal = container2.querySelector('[data-testid="mock-expanded-questions-modal"]');
      expect(inlineModal).not.toBeNull();
      expect(inlineModal?.getAttribute("data-postponed-open")).toBe("false");
      expect(inlineModal?.getAttribute("data-focused-key")).toBe(postponed.id);
    } finally {
      act(() => root2.unmount());
      container2.remove();
    }
  });

  it("renders original option preview fallback inside AnsweredQuestions rows", () => {
    const answeredWithMedia: AgentQuestion = {
      ...MEDIA_QUESTION,
      id: "q-media-answered",
      status: "answered",
      answer: "Side navigation",
      answerOptionIds: ["side"],
      answeredAt: "2026-12-25T16:30:00.000Z",
    };
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <AnsweredQuestions
              serverId="srv-1"
              answered={[answeredWithMedia]}
              visible
              onToggle={NOOP}
            />
          </QueryClientProvider>,
        );
      });
      const fallback = container.querySelector(
        '[data-testid="answered-question-option-media-q-media-answered-fallback"]',
      );
      expect(fallback).not.toBeNull();
      expect(fallback!.textContent).toContain("2 original previews");
    } finally {
      act(() => root.unmount());
    }
  });

  it("surfaces a watched sub-thread's bypass safety check in the parent thread's Questions card", () => {
    const safetyRequest = {
      id: "perm-safety-1",
      provider: "claude",
      name: "Bash",
      kind: "tool" as const,
      description:
        "Claude Code's safety check stopped this command because it would remove a dangerous target. Bypass mode does not skip this check.",
      input: { command: "rm -f $B" },
    };
    const parentAgent = {
      id: "parent-1",
      title: "Mira :: Pico Factory",
      workspaceId: "w1",
      archivedAt: null,
      parentAgentId: null,
      status: "idle",
      questions: [],
      triageQuestions: [],
      tasks: [],
      pendingPermissions: [],
    };
    const childAgent = {
      id: "child-1",
      title: "Triage: lost-work red rows",
      workspaceId: "w1",
      archivedAt: null,
      parentAgentId: "parent-1",
      createdByAgentId: "parent-1",
      permissionWatchedByCreator: true,
      status: "idle",
      questions: [],
      triageQuestions: [],
      tasks: [],
      pendingPermissions: [safetyRequest],
    };
    useSessionStore.setState({
      sessions: {
        "srv-1": {
          serverInfo: {
            features: { agentQuestions: true, agentCreatedBy: true },
          },
          agents: new Map<string, unknown>([
            [parentAgent.id, parentAgent],
            [childAgent.id, childAgent],
          ]),
          agentDetails: new Map([[parentAgent.id, parentAgent]]),
          workspaces: new Map(),
        },
      } as never,
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <OpenQuestionsCard serverId="srv-1" agentId="parent-1" />
          </QueryClientProvider>,
        );
      });

      expect(container.querySelector('[data-testid="open-questions-count"]')?.textContent).toBe(
        "1",
      );
      expect(
        container.querySelector('[data-testid="sub-thread-approval-perm-safety-1"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-testid="sub-thread-approval-safety-callout-perm-safety-1"]')
          ?.textContent,
      ).toContain("safety check stopped this command");

      // The upper-right Expand button opens the full modal.
      const expandBtn = container.querySelector<HTMLElement>(
        '[data-testid="open-questions-expand"]',
      );
      expect(expandBtn).not.toBeNull();
      act(() => {
        expandBtn?.click();
      });
      expect(
        container.querySelector('[data-testid="mock-expanded-questions-modal"]'),
      ).not.toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });
});

const MEDIA_TILE_QUESTION: AgentQuestion = {
  id: "q-media-tile",
  question: "Which look should we ship?",
  why: "Compare both options.",
  status: "open",
  askedBy: "agent-1",
  askedAt: "2026-04-12T10:00:00.000Z",
  recommendedDefault: "Calm Horizon",
  recommendedOptionIds: ["calm"],
  input: {
    kind: "choice",
    options: [
      {
        id: "calm",
        label: "Calm Horizon",
        description: "Quiet horizon with warm reflections.",
        media: [{ id: "m-1", mimeType: "image/png", caption: "Horizon preview" }],
      },
      {
        id: "orbital",
        label: "Orbital Alignment",
        description: "Balanced celestial orbits.",
        media: [{ id: "m-2", mimeType: "image/png", caption: "Orbital preview" }],
      },
    ],
  },
};
const MEDIA_TILE_OPTIONS =
  MEDIA_TILE_QUESTION.input?.kind === "choice" ? MEDIA_TILE_QUESTION.input.options : [];
const MEDIA_TILE_RECOMMENDED = new Set(["calm"]);
const MEDIA_TILE_SELECTED = ["calm"];

const MEDIA_CRUMB_QUESTION: AgentQuestion = {
  id: "q-media-crumb",
  question: "Pick a header layout",
  why: "Check breadcrumb close.",
  status: "open",
  askedBy: "agent-1",
  askedAt: "2026-04-12T10:00:00.000Z",
  recommendedDefault: "Option A",
  input: {
    kind: "choice",
    options: [
      {
        id: "a",
        label: "Option A",
        media: [{ id: "m-a", mimeType: "image/png" }],
      },
      {
        id: "b",
        label: "Option B",
        needsNote: true,
        media: [{ id: "m-b", mimeType: "image/png" }],
      },
    ],
  },
};
const MEDIA_CRUMB_SLIDES = collectQuestionGallerySlides(MEDIA_CRUMB_QUESTION);
const EMPTY_OPTION_IDS: string[] = [];

describe("Questions media tiles and gallery breadcrumbs", () => {
  it("opens preview when clicking a media thumbnail and selects when clicking the text block below", async () => {
    const onToggle = vi.fn();
    const onOpenMedia = vi.fn();
    const container = document.createElement("div");
    container.style.width = "820px";
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(
          <MediaOptionGrid
            question={MEDIA_TILE_QUESTION}
            options={MEDIA_TILE_OPTIONS}
            multi={false}
            recommended={MEDIA_TILE_RECOMMENDED}
            selected={MEDIA_TILE_SELECTED}
            disabled={false}
            httpBase="http://127.0.0.1:6767"
            onToggle={onToggle}
            onOpenMedia={onOpenMedia}
            testIDPrefix="test-q"
          />,
        );
      });

      await expect
        .poll(() =>
          container.querySelector('[data-testid="test-q-option-media-q-media-tile-orbital"]'),
        )
        .not.toBeNull();

      // Clicking the preview media tile opens the expanded preview without toggling selection.
      act(() => {
        container
          .querySelector<HTMLElement>('[data-testid="test-q-option-media-q-media-tile-orbital"]')
          ?.click();
      });
      expect(onOpenMedia).toHaveBeenCalledWith("orbital");
      expect(onToggle).not.toHaveBeenCalled();

      // Clicking the lower option area (including its description) selects the option.
      const lower = container.querySelector<HTMLElement>(
        '[data-testid="test-q-option-q-media-tile-orbital"]',
      );
      expect(lower).not.toBeNull();
      expect(lower?.textContent).toContain("Balanced celestial orbits.");
      act(() => {
        lower?.click();
      });
      expect(onToggle).toHaveBeenCalledWith("orbital");
    } finally {
      act(() => root.unmount());
    }
  });

  it("shows 3-layer breadcrumbs with the highlighted preview title, accepts notes, and closes from Questions", async () => {
    await page.viewport(1280, 900);
    const onClose = vi.fn();
    const onChangeNote = vi.fn();
    const onSelectOption = vi.fn();
    const queryClient = new QueryClient();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <QuestionMediaGalleryModal
              question={MEDIA_CRUMB_QUESTION}
              slides={MEDIA_CRUMB_SLIDES}
              initialIndex={0}
              httpBase="http://127.0.0.1:6767"
              canAnswer
              selectedOptionIds={EMPTY_OPTION_IDS}
              note=""
              onChangeNote={onChangeNote}
              onSelectOption={onSelectOption}
              onClose={onClose}
            />
          </QueryClientProvider>,
        );
      });

      await expect
        .poll(() => document.querySelector('[data-testid="question-gallery-breadcrumb-questions"]'))
        .not.toBeNull();
      expect(
        document.querySelector('[data-testid="question-gallery-breadcrumb-question"]'),
      ).not.toBeNull();
      expect(
        document.querySelector('[data-testid="question-gallery-breadcrumb-preview"]')?.textContent,
      ).toContain("Option A");

      await page.getByTestId("question-gallery-note-input").fill("Ship with wider spacing");
      expect(onChangeNote).toHaveBeenLastCalledWith("a", "Ship with wider spacing");

      // Navigating to slide 2 updates the 3rd breadcrumb layer to Option B.
      act(() => {
        document.querySelector<HTMLElement>('[data-testid="question-gallery-next"]')?.click();
      });
      await expect
        .poll(
          () =>
            document.querySelector('[data-testid="question-gallery-breadcrumb-preview"]')
              ?.textContent,
        )
        .toContain("Option B");

      act(() => {
        document
          .querySelector<HTMLElement>('[data-testid="question-gallery-breadcrumb-questions"]')
          ?.click();
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
    }
  });

  it("opens the note box immediately when picking a needsNote media tile and sends gallery notes with the answer", async () => {
    await page.viewport(1280, 900);
    const onAnswer = vi.fn();
    const queryClient = new QueryClient();
    const container = document.createElement("div");
    container.style.width = "820px";
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <OpenQuestion
              serverId="srv-1"
              question={MEDIA_CRUMB_QUESTION}
              tasks={TASKS}
              first
              canAnswer
              onAnswer={onAnswer}
            />
          </QueryClientProvider>,
        );
      });

      await expect
        .poll(() => container.querySelector('[data-testid="open-question-option-q-media-crumb-b"]'))
        .not.toBeNull();

      // Selecting a needsNote media tile focuses the always-visible note box and includes Other answer in the list.
      expect(
        container.querySelector(
          '[data-testid="open-question-option-q-media-crumb-__vorteo_other__"]',
        ),
      ).not.toBeNull();
      act(() => {
        container
          .querySelector<HTMLElement>('[data-testid="open-question-option-q-media-crumb-b"]')
          ?.click();
      });
      await expect
        .poll(() => container.querySelector('[data-testid="open-question-note-q-media-crumb"]'))
        .not.toBeNull();

      // Opening the gallery on Option B requires a note before closing, then sends option + note together.
      act(() => {
        container
          .querySelector<HTMLElement>('[data-testid="open-question-option-media-q-media-crumb-b"]')
          ?.click();
      });
      await expect
        .poll(() => document.querySelector('[data-testid="question-gallery-select-option"]'))
        .not.toBeNull();

      act(() => {
        document
          .querySelector<HTMLElement>('[data-testid="question-gallery-select-option"]')
          ?.click();
      });
      expect(onAnswer).not.toHaveBeenCalled();
      expect(document.querySelector('[data-testid="question-gallery-note-input"]')).not.toBeNull();

      await page.getByTestId("question-gallery-note-input").fill("Tighten the header padding");
      act(() => {
        document
          .querySelector<HTMLElement>('[data-testid="question-gallery-select-option"]')
          ?.click();
      });
      expect(onAnswer).toHaveBeenLastCalledWith(
        expect.objectContaining({
          questionId: "q-media-crumb",
          optionIds: ["b"],
          note: "Tighten the header padding",
        }),
      );
    } finally {
      act(() => root.unmount());
    }
  });

  it("keeps focus while typing character-by-character in the gallery note and syncs picked tile on close", async () => {
    await page.viewport(1280, 900);
    const onAnswer = vi.fn();
    const queryClient = new QueryClient();
    const container = document.createElement("div");
    container.style.width = "820px";
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <OpenQuestion
              serverId="srv-1"
              question={MEDIA_TILE_QUESTION}
              tasks={TASKS}
              first
              canAnswer
              onAnswer={onAnswer}
            />
          </QueryClientProvider>,
        );
      });

      await expect
        .poll(() =>
          container.querySelector('[data-testid="open-question-option-media-q-media-tile-calm"]'),
        )
        .not.toBeNull();

      // Open the already-picked recommended option ("calm") with NO note box open on the card behind.
      act(() => {
        container
          .querySelector<HTMLElement>(
            '[data-testid="open-question-option-media-q-media-tile-calm"]',
          )
          ?.click();
      });
      await expect
        .poll(() => document.querySelector('[data-testid="question-gallery-note-input"]'))
        .not.toBeNull();

      // Real keystrokes must stay inside the gallery input without the background card stealing focus.
      const input = page.getByTestId("question-gallery-note-input");
      await input.click();
      await userEvent.keyboard("Keep warm glow");
      await expect.element(input).toHaveValue("Keep warm glow");

      // Navigate to the non-picked tile ("orbital"), edit the note, and close without sending.
      act(() => {
        document.querySelector<HTMLElement>('[data-testid="question-gallery-next"]')?.click();
      });
      await input.click();
      await userEvent.keyboard(" please");
      act(() => {
        document
          .querySelector<HTMLElement>('[data-testid="question-gallery-breadcrumb-questions"]')
          ?.click();
      });

      // Closing must leave "orbital" picked with the always-visible note box showing the full gallery text.
      await expect
        .poll(() => container.querySelector('[data-testid="open-question-note-q-media-tile"]'))
        .not.toBeNull();
      await expect
        .element(page.getByTestId("open-question-note-q-media-tile"))
        .toHaveValue("Keep warm glow please");
      await expect
        .poll(() =>
          container
            .querySelector('[data-testid="open-question-option-q-media-tile-orbital"]')
            ?.getAttribute("aria-checked"),
        )
        .toBe("true");
    } finally {
      act(() => root.unmount());
    }
  });

  it("auto-expands the multiline notes field as text stacks up and renders non-image answer file chips", async () => {
    await page.viewport(1024, 800);
    const container = document.createElement("div");
    container.style.width = "520px";
    document.body.appendChild(container);
    const root = createRoot(container);
    const onAnswer = vi.fn();

    try {
      act(() => {
        root.render(
          <>
            <OpenQuestion
              serverId="srv-1"
              question={FRESH_GROW_QUESTION}
              tasks={TASKS}
              first
              canAnswer
              onAnswer={onAnswer}
            />
            <DraftAnswerMediaStrip
              attachments={DRAFT_PDF_ATTACHMENTS}
              disabled={false}
              onRemove={NOOP}
              testIDPrefix="test-draft-media"
            />
            <AnsweredMediaStrip
              media={ANSWERED_PDF_MEDIA}
              serverId="srv-1"
              testIDPrefix="test-answered-media"
            />
          </>,
        );
      });

      const noteBox = page.getByTestId("open-question-note-q-autogrow-fresh");
      await expect.element(noteBox).toBeVisible();
      const textarea = container.querySelector<HTMLTextAreaElement>(
        '[data-testid="open-question-note-q-autogrow-fresh"]',
      );
      expect(textarea?.tagName).toBe("TEXTAREA");
      const singleLineHeight = textarea!.getBoundingClientRect().height;
      expect(singleLineHeight).toBeLessThanOrEqual(32);

      const multilineText = Array.from(
        { length: 6 },
        (_, i) => `Line ${i + 1}: keep the wider spacing across all three wall sections.`,
      ).join("\n");
      await noteBox.fill(multilineText);

      await expect
        .poll(() => textarea!.getBoundingClientRect().height)
        .toBeGreaterThan(singleLineHeight + 40);
      const multiLineHeight = textarea!.getBoundingClientRect().height;
      expect(multiLineHeight).toBeLessThanOrEqual(225);

      // Exceeding maxHeight caps the visible height and enables internal scroll.
      const hugeText = Array.from({ length: 30 }, (_, i) => `Paragraph line ${i + 1}`).join("\n");
      await noteBox.fill(hugeText);
      await expect.poll(() => textarea!.style.overflowY).toBe("auto");
      expect(textarea!.getBoundingClientRect().height).toBeLessThanOrEqual(225);

      // Clearing the text shrinks it back to a single line.
      await noteBox.fill("");
      await expect.poll(() => textarea!.getBoundingClientRect().height).toBeLessThanOrEqual(32);

      // Non-image draft and answered attachments render file chips / file-aware copy.
      await expect.element(page.getByText("north-wall-plan.pdf")).toBeVisible();
      await expect.element(page.getByText("1 file attached")).toBeVisible();
    } finally {
      act(() => root.unmount());
    }
  });
});
