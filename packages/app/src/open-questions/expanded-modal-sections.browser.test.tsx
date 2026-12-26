import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { AnsweredOptionMediaStrip } from "./answer-media-strip";
import { ExpandedOpenQuestionsWorkspace, type ExpandedQuestionEntry } from "./expanded-modal";

vi.mock("expo-router", () => ({
  usePathname: () => "/",
  useLocalSearchParams: () => ({}),
  useGlobalSearchParams: () => ({}),
  router: { push: vi.fn(), replace: vi.fn(), navigate: vi.fn() },
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), navigate: vi.fn() }),
}));
vi.mock("@/previews/use-previews", () => ({
  usePreviewsActions: () => ({}),
  usePreviewsGallery: () => ({ data: undefined, refetch: vi.fn() }),
  usePreviewsHttpBase: (serverId: string) =>
    serverId === "srv-1" ? "https://preview.example.test" : null,
  usePreviewsSupported: () => true,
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
vi.mock("./card", () => ({
  OpenQuestion: ({ question }: { question: AgentQuestion }) => (
    <div data-testid={`mock-open-question-${question.id}`}>{question.question}</div>
  ),
  AnsweredQuestions: ({
    serverId,
    answered,
    visible,
    onToggle,
  }: {
    serverId?: string;
    answered: readonly AgentQuestion[];
    visible: boolean;
    onToggle: () => void;
  }) => (
    <div>
      <button type="button" data-testid="open-questions-answered-toggle" onClick={onToggle}>
        {`Answered (${answered.length})`}
      </button>
      {visible
        ? answered.map((question) => (
            <div key={question.id} data-testid={`answered-question-${question.id}`}>
              <div>{question.question}</div>
              <AnsweredOptionMediaStrip
                question={question}
                serverId={serverId}
                testIDPrefix={`answered-question-option-media-${question.id}`}
              />
            </div>
          ))
        : null}
    </div>
  ),
  useQuestionAnswer: () => ({ canAnswer: true, answer: vi.fn() }),
  useQuestionDismiss: () => ({ supported: false, canDismiss: false, dismiss: vi.fn() }),
}));

const WAITING_QUESTION: AgentQuestion = {
  id: "q-waiting-1",
  question: "Which header layout should we ship?",
  why: "Need a direction for the header.",
  recommendedDefault: "Compact",
  status: "open",
  askedBy: "agent-1",
  askedAt: "2026-12-25T16:00:00.000Z",
  input: {
    kind: "choice",
    options: [
      { id: "compact", label: "Compact" },
      { id: "tall", label: "Tall" },
    ],
  },
};

const POSTPONED_QUESTION: AgentQuestion = {
  id: "q-postponed-1",
  question: "Should we rename the beta channel?",
  why: "Put off until after the release.",
  recommendedDefault: "Keep current name",
  status: "open",
  postponedAt: "2026-12-25T16:10:00.000Z",
  askedBy: "agent-1",
  askedAt: "2026-12-25T16:05:00.000Z",
  input: {
    kind: "confirm",
  },
};

const ANSWERED_WITH_MEDIA: AgentQuestion = {
  id: "q-answered-1",
  question: "Which Round 6 Christmas card render should we lock?",
  why: "Compare the two final 4K candidates.",
  recommendedDefault: "R6-V4 Gold Logo",
  recommendedOptionIds: ["v4"],
  status: "answered",
  answer: "R6-V4 Gold Logo",
  answerOptionIds: ["v4"],
  askedBy: "agent-1",
  askedAt: "2026-12-25T15:00:00.000Z",
  answeredAt: "2026-12-25T15:30:00.000Z",
  input: {
    kind: "choice",
    options: [
      {
        id: "v3",
        label: "R6-V3 Soft Frost",
        media: [{ id: "media_r6_v3_000001", mimeType: "image/png", caption: "Cool moonlight" }],
      },
      {
        id: "v4",
        label: "R6-V4 Gold Logo",
        media: [{ id: "media_r6_v4_000002", mimeType: "image/png", caption: "Warm gold" }],
      },
    ],
  },
};

const NOOP = () => {};

function makeEntry(question: AgentQuestion): ExpandedQuestionEntry {
  return {
    key: question.id,
    serverId: "srv-1",
    agentId: "agent-1",
    question,
    tasks: [],
    readOnly: false,
    answerState: { canAnswer: true, onAnswer: NOOP },
    dismissState: { supported: false, canDismiss: false, onDismiss: NOOP },
  };
}

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("ExpandedOpenQuestionsWorkspace symmetric Postponed and Answered accordions", () => {
  it("shows Postponed and Answered accordions in both rail and main pane, with original option previews on answered rows", async () => {
    await page.viewport(1280, 900);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <ExpandedOpenQuestionsWorkspace
              serverId="srv-1"
              entries={[makeEntry(WAITING_QUESTION), makeEntry(POSTPONED_QUESTION)]}
              answered={[ANSWERED_WITH_MEDIA]}
              active
            />
          </QueryClientProvider>,
        );
      });

      // Left rail has both Postponed and Answered accordions.
      const railPostponedToggle = container.querySelector(
        '[data-testid="questions-postponed-toggle"]',
      ) as HTMLElement | null;
      const railAnsweredToggle = container.querySelector(
        '[data-testid="questions-answered-rail-toggle"]',
      ) as HTMLElement | null;
      expect(railPostponedToggle).not.toBeNull();
      expect(railAnsweredToggle).not.toBeNull();

      // Primary split region places Postponed (1) above Answered (1).
      const mainPostponedToggle = container.querySelector(
        '[data-testid="open-questions-postponed-main-toggle"]',
      ) as HTMLElement | null;
      const mainAnsweredToggle = container.querySelector(
        '[data-testid="open-questions-answered-toggle"]',
      ) as HTMLElement | null;
      expect(mainPostponedToggle).not.toBeNull();
      expect(mainAnsweredToggle).not.toBeNull();
      expect(mainPostponedToggle!.textContent).toContain("Postponed (1)");
      expect(mainAnsweredToggle!.textContent).toContain("Answered (1)");
      const order = mainPostponedToggle!.compareDocumentPosition(mainAnsweredToggle!);
      expect(Boolean(order & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

      // Both main sections start folded when a waiting question is active.
      expect(
        container.querySelector('[data-testid="open-questions-modal-item-q-postponed-1"]'),
      ).toBeNull();
      expect(container.querySelector('[data-testid="answered-question-q-answered-1"]')).toBeNull();

      // Unfold Postponed in the rail and click its item -> unfolds main Postponed accordion.
      act(() => {
        railPostponedToggle!.click();
      });
      const railPostponedItem = container.querySelector(
        '[data-testid="open-questions-modal-rail-q-postponed-1"]',
      ) as HTMLElement | null;
      expect(railPostponedItem).not.toBeNull();
      act(() => {
        railPostponedItem!.click();
      });
      expect(
        container.querySelector('[data-testid="open-questions-modal-item-q-postponed-1"]'),
      ).not.toBeNull();

      // Unfold Answered in the rail and click its item -> unfolds main Answered accordion with original option previews.
      act(() => {
        railAnsweredToggle!.click();
      });
      const railAnsweredItem = container.querySelector(
        '[data-testid="open-questions-modal-rail-answered-q-answered-1"]',
      ) as HTMLElement | null;
      expect(railAnsweredItem).not.toBeNull();
      act(() => {
        railAnsweredItem!.click();
      });
      expect(
        container.querySelector('[data-testid="answered-question-q-answered-1"]'),
      ).not.toBeNull();
      const optionStrip = container.querySelector(
        '[data-testid="answered-question-option-media-q-answered-1-strip"]',
      );
      expect(optionStrip).not.toBeNull();
      const firstTile = container.querySelector(
        '[data-testid="answered-question-option-media-q-answered-1-item-0"]',
      );
      const secondTile = container.querySelector(
        '[data-testid="answered-question-option-media-q-answered-1-item-1"]',
      );
      expect(firstTile?.textContent).toContain("R6-V3 Soft Frost");
      expect(secondTile?.textContent).toContain("R6-V4 Gold Logo");
    } finally {
      act(() => root.unmount());
    }
  });

  it("unfolds Postponed by default when no waiting questions exist", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <ExpandedOpenQuestionsWorkspace
              serverId="srv-1"
              entries={[makeEntry(POSTPONED_QUESTION)]}
              answered={[ANSWERED_WITH_MEDIA]}
              active
            />
          </QueryClientProvider>,
        );
      });

      expect(
        container.querySelector('[data-testid="open-questions-modal-item-q-postponed-1"]'),
      ).not.toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  it("shows a fallback preview chip when the host preview server is unavailable", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <AnsweredOptionMediaStrip
              question={ANSWERED_WITH_MEDIA}
              serverId="srv-offline"
              testIDPrefix="offline-option-media"
            />
          </QueryClientProvider>,
        );
      });
      const fallback = container.querySelector('[data-testid="offline-option-media-fallback"]');
      expect(fallback).not.toBeNull();
      expect(fallback!.textContent).toContain("2 original previews");
    } finally {
      act(() => root.unmount());
    }
  });

  it("keeps the phone pager at N / N when scrolled into an unfolded Postponed section", async () => {
    await page.viewport(390, 844);
    const secondWaiting: AgentQuestion = {
      ...WAITING_QUESTION,
      id: "q-waiting-2",
      question: "Which sidebar density should be default?",
    };
    const container = document.createElement("div");
    container.style.height = "600px";
    container.style.display = "flex";
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <ExpandedOpenQuestionsWorkspace
              serverId="srv-1"
              entries={[
                makeEntry(WAITING_QUESTION),
                makeEntry(secondWaiting),
                makeEntry(POSTPONED_QUESTION),
              ]}
              answered={[ANSWERED_WITH_MEDIA]}
              active
            />
          </QueryClientProvider>,
        );
      });

      const pager = container.querySelector('[data-testid="open-questions-modal-pager"]');
      expect(pager?.textContent).toContain("1 / 2");

      const mainPostponedToggle = container.querySelector(
        '[data-testid="open-questions-postponed-main-toggle"]',
      ) as HTMLElement | null;
      expect(mainPostponedToggle).not.toBeNull();
      act(() => {
        mainPostponedToggle!.click();
      });

      // Step to question 2, then simulate scrolling past both waiting cards into the Postponed section.
      const nextBtn = container.querySelector(
        '[data-testid="open-questions-modal-pager-next"]',
      ) as HTMLElement | null;
      const list = container.querySelector(
        '[data-testid="open-questions-modal-list"]',
      ) as HTMLElement | null;
      expect(nextBtn).not.toBeNull();
      expect(list).not.toBeNull();

      // Mock card bounding rects so the postponed card sits at the top of the scroll viewport.
      const listRect = list!.getBoundingClientRect();
      const firstCard = container.querySelector(
        '[data-testid="open-questions-modal-item-q-waiting-1"]',
      ) as HTMLElement | null;
      const secondCard = container.querySelector(
        '[data-testid="open-questions-modal-item-q-waiting-2"]',
      ) as HTMLElement | null;
      const postponedCard = container.querySelector(
        '[data-testid="open-questions-modal-item-q-postponed-1"]',
      ) as HTMLElement | null;
      expect(firstCard && secondCard && postponedCard).toBeTruthy();

      vi.spyOn(firstCard!, "getBoundingClientRect").mockReturnValue(
        new DOMRect(0, listRect.top - 500, 360, 200),
      );
      vi.spyOn(secondCard!, "getBoundingClientRect").mockReturnValue(
        new DOMRect(0, listRect.top - 250, 360, 200),
      );
      vi.spyOn(postponedCard!, "getBoundingClientRect").mockReturnValue(
        new DOMRect(0, listRect.top + 8, 360, 200),
      );

      act(() => {
        list!.dispatchEvent(new Event("scroll", { bubbles: true }));
      });

      expect(pager?.textContent).toContain("2 / 2");
      expect(nextBtn?.getAttribute("aria-disabled")).toBe("true");
      const prevBtn = container.querySelector(
        '[data-testid="open-questions-modal-pager-previous"]',
      ) as HTMLElement | null;
      expect(prevBtn?.getAttribute("aria-disabled")).not.toBe("true");
    } finally {
      act(() => root.unmount());
    }
  });

  it("leaves Postponed folded when the focused waiting question is postponed later", async () => {
    await page.viewport(1280, 900);
    const secondWaiting: AgentQuestion = {
      ...WAITING_QUESTION,
      id: "q-waiting-2",
      question: "Which sidebar density should be default?",
    };
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <ExpandedOpenQuestionsWorkspace
              serverId="srv-1"
              entries={[makeEntry(WAITING_QUESTION), makeEntry(secondWaiting)]}
              initialFocusedKey={WAITING_QUESTION.id}
              active
            />
          </QueryClientProvider>,
        );
      });

      const postponedVersion: AgentQuestion = {
        ...WAITING_QUESTION,
        postponedAt: "2026-12-25T17:00:00.000Z",
      };
      act(() => {
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <ExpandedOpenQuestionsWorkspace
              serverId="srv-1"
              entries={[makeEntry(postponedVersion), makeEntry(secondWaiting)]}
              initialFocusedKey={WAITING_QUESTION.id}
              active
            />
          </QueryClientProvider>,
        );
      });

      expect(
        container.querySelector('[data-testid="open-questions-postponed-main-toggle"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-testid="open-questions-modal-item-q-waiting-1"]'),
      ).toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  it("shows No matching questions when search misses on an answered-only thread", async () => {
    await page.viewport(1280, 900);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <ExpandedOpenQuestionsWorkspace
              serverId="srv-1"
              entries={[]}
              answered={[ANSWERED_WITH_MEDIA]}
              filterText="nonexistent-term"
              active
            />
          </QueryClientProvider>,
        );
      });

      const empty = container.querySelector('[data-testid="open-questions-empty"]');
      expect(empty?.textContent).toContain("No matching questions");
    } finally {
      act(() => root.unmount());
    }
  });
});
