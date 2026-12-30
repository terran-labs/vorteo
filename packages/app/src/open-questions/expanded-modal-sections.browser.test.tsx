import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import React, { act, useLayoutEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { useInterfaceZoom } from "@/appearance/interface-zoom";
import { AnsweredOptionMediaStrip } from "./answer-media-strip";
import {
  computeExpandedQuestionsSubtitle,
  ExpandedOpenQuestionsModal,
  ExpandedOpenQuestionsWorkspace,
  type ExpandedQuestionEntry,
} from "./expanded-modal";
import { collectGlobalAnsweredQuestions } from "./global-model";
import { useQuestionsReadStore } from "./read-store";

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

      // Left rail shows waiting questions while hiding folded Postponed and Answered sections.
      expect(container.querySelector('[data-testid="open-questions-modal-rail"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="questions-postponed-toggle"]')).toBeNull();
      expect(container.querySelector('[data-testid="questions-answered-rail-toggle"]')).toBeNull();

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

      // Opening Postponed in the main pane reveals it open in the left rail; clicking its rail header folds it again.
      act(() => {
        mainPostponedToggle!.click();
      });
      const railPostponedItem = container.querySelector(
        '[data-testid="open-questions-modal-rail-q-postponed-1"]',
      ) as HTMLElement | null;
      expect(railPostponedItem).not.toBeNull();
      expect(
        container.querySelector('[data-testid="open-questions-modal-item-q-postponed-1"]'),
      ).not.toBeNull();
      const railPostponedToggle = container.querySelector(
        '[data-testid="questions-postponed-toggle"]',
      ) as HTMLElement | null;
      expect(railPostponedToggle).not.toBeNull();
      act(() => {
        railPostponedToggle!.click();
      });
      expect(container.querySelector('[data-testid="questions-postponed-toggle"]')).toBeNull();
      expect(
        container.querySelector('[data-testid="open-questions-modal-item-q-postponed-1"]'),
      ).toBeNull();

      // Opening Answered in the main pane reveals it in the left rail and shows original option previews.
      act(() => {
        mainAnsweredToggle!.click();
      });
      const railAnsweredItem = container.querySelector(
        '[data-testid="open-questions-modal-rail-answered-q-answered-1"]',
      ) as HTMLElement | null;
      expect(railAnsweredItem).not.toBeNull();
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

      const railAnsweredToggle = container.querySelector(
        '[data-testid="questions-answered-rail-toggle"]',
      ) as HTMLElement | null;
      expect(railAnsweredToggle).not.toBeNull();
      act(() => {
        railAnsweredToggle!.click();
      });
      expect(container.querySelector('[data-testid="questions-answered-rail-toggle"]')).toBeNull();
      expect(container.querySelector('[data-testid="answered-question-q-answered-1"]')).toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  it("keeps Postponed collapsed by default even when no waiting questions exist", () => {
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
      ).toBeNull();
      const mainToggle = container.querySelector(
        '[data-testid="open-questions-postponed-main-toggle"]',
      ) as HTMLElement | null;
      expect(mainToggle).not.toBeNull();
      act(() => {
        mainToggle!.click();
      });
      expect(
        container.querySelector('[data-testid="open-questions-modal-item-q-postponed-1"]'),
      ).not.toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  it("hides the left rail and Postponed sidebar section while Postponed is closed on All caught up", () => {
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
              postponedOpen={false}
              active
            />
          </QueryClientProvider>,
        );
      });

      expect(container.querySelector('[data-testid="open-questions-modal-rail"]')).toBeNull();
      expect(container.querySelector('[data-testid="questions-postponed-toggle"]')).toBeNull();

      const mainToggle = container.querySelector(
        '[data-testid="open-questions-postponed-main-toggle"]',
      ) as HTMLElement | null;
      expect(mainToggle).not.toBeNull();
      act(() => {
        mainToggle!.click();
      });

      expect(container.querySelector('[data-testid="open-questions-modal-rail"]')).not.toBeNull();
      expect(
        container.querySelector('[data-testid="open-questions-modal-rail-q-postponed-1"]'),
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

      await vi.waitFor(() => {
        expect(
          container.querySelector('[data-testid="open-questions-modal-pager"]')?.textContent,
        ).toContain("1 / 2");
      });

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

      expect(
        container.querySelector('[data-testid="open-questions-modal-pager"]')?.textContent,
      ).toContain("2 / 2");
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

  it("eliminates the left rail on unfolded foldable and tablet widths below laptop size so all questions scroll in one column", async () => {
    await page.viewport(933, 704);
    const secondWaiting: AgentQuestion = {
      ...WAITING_QUESTION,
      id: "q-waiting-2",
      question: "Which sidebar density should be default?",
    };
    const container = document.createElement("div");
    container.style.width = "933px";
    container.style.height = "700px";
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

      await vi.waitFor(() => {
        expect(container.querySelector('[data-testid="open-questions-modal-rail"]')).toBeNull();
        expect(
          container.querySelector('[data-testid="open-questions-modal-pager"]')?.textContent,
        ).toContain("1 / 2");
      });
      expect(
        container.querySelector('[data-testid="open-questions-modal-item-q-waiting-1"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-testid="open-questions-modal-item-q-waiting-2"]'),
      ).not.toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  it("eliminates the left rail when the workspace container is narrowed beside a sidebar on a wider window", async () => {
    await page.viewport(1280, 900);
    const secondWaiting: AgentQuestion = {
      ...WAITING_QUESTION,
      id: "q-waiting-2",
      question: "Which sidebar density should be default?",
    };
    const container = document.createElement("div");
    container.style.width = "640px";
    container.style.height = "700px";
    container.style.display = "flex";
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <ExpandedOpenQuestionsWorkspace
              serverId="srv-1"
              entries={[makeEntry(WAITING_QUESTION), makeEntry(secondWaiting)]}
              active
            />
          </QueryClientProvider>,
        );
      });

      await vi.waitFor(() => {
        expect(container.querySelector('[data-testid="open-questions-modal-rail"]')).toBeNull();
        expect(
          container.querySelector('[data-testid="open-questions-modal-pager"]')?.textContent,
        ).toContain("1 / 2");
      });
      expect(
        container.querySelector('[data-testid="open-questions-modal-item-q-waiting-1"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-testid="open-questions-modal-item-q-waiting-2"]'),
      ).not.toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  function ZoomScope({ zoom, children }: { zoom: number; children: ReactNode }) {
    const [, setZoom] = useInterfaceZoom();
    useLayoutEffect(() => {
      setZoom(zoom);
      return () => setZoom(100);
    }, [setZoom, zoom]);
    return children;
  }

  it("distinguishes thread-specific modals with the thread name from compact global modals", async () => {
    // 840px raw stays above the 800px phone bottom-sheet stub while 110% zoom (~764px layout)
    // triggers compactHeader (< 800px) so compactTitle ("All questions") is exercised.
    await page.viewport(840, 844);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <ZoomScope zoom={110}>
              <ExpandedOpenQuestionsModal
                visible
                onClose={NOOP}
                serverId="srv-1"
                threadTitle="Mira :: Pico Factory"
                entries={[makeEntry(WAITING_QUESTION)]}
                testID="thread-questions-modal"
              />
            </ZoomScope>
          </QueryClientProvider>,
        );
      });

      await vi.waitFor(() => {
        const threadTitleEl = document.body.querySelector(
          '[data-testid="thread-questions-modal-thread-title"]',
        );
        expect(threadTitleEl?.textContent).toBe("Mira :: Pico Factory");
      });

      const onClose = vi.fn();
      act(() => {
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <ZoomScope zoom={110}>
              <ExpandedOpenQuestionsModal
                visible
                onClose={onClose}
                title="All open questions"
                compactTitle="All questions"
                entries={[makeEntry(WAITING_QUESTION), makeEntry(POSTPONED_QUESTION)]}
                testID="global-questions-modal"
              />
            </ZoomScope>
          </QueryClientProvider>,
        );
      });

      await vi.waitFor(() => {
        expect(
          document.body.querySelector('[data-testid="global-questions-modal-thread-title"]'),
        ).toBeNull();
        expect(document.body.textContent).toContain("All questions");
        expect(
          document.body.querySelector('[data-testid="global-questions-modal-search"]'),
        ).not.toBeNull();
      });

      // Typing filters the list; first Escape clears the filter without closing, second closes.
      const filterInput = document.body.querySelector(
        '[data-testid="global-questions-modal-search"]',
      ) as HTMLInputElement;
      await userEvent.click(filterInput);
      await userEvent.type(filterInput, "beta channel");
      await vi.waitFor(() => {
        expect(
          document.body.querySelector('[data-testid="open-questions-modal-item-q-postponed-1"]'),
        ).not.toBeNull();
        expect(
          document.body.querySelector('[data-testid="open-questions-modal-item-q-waiting-1"]'),
        ).toBeNull();
      });

      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      await vi.waitFor(() => {
        expect(filterInput.value).toBe("");
        expect(
          document.body.querySelector('[data-testid="open-questions-modal-item-q-waiting-1"]'),
        ).not.toBeNull();
      });
      expect(onClose).not.toHaveBeenCalled();

      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
    }
  });

  it("collects global answered questions newest-first and renders Answered collapsed below Postponed in the global modal", async () => {
    await page.viewport(1280, 900);
    const olderAnswered: AgentQuestion = {
      ...ANSWERED_WITH_MEDIA,
      id: "q-answered-older",
      question: "Older answered question?",
      answer: "Older choice",
      answeredAt: "2026-12-24T12:00:00.000Z",
    };
    const newerAnswered: AgentQuestion = {
      ...ANSWERED_WITH_MEDIA,
      id: "q-answered-newer",
      question: "Newer answered question?",
      answer: "Newer choice",
      answeredAt: "2026-12-26T12:00:00.000Z",
    };
    const collected = collectGlobalAnsweredQuestions([
      {
        serverId: "srv-1",
        hostLabel: "M5",
        agents: [
          {
            id: "agent-a",
            title: "Alpha thread",
            workspaceId: "ws-1",
            archivedAt: null,
            questions: [olderAnswered],
            tasks: [],
          },
          {
            id: "agent-b",
            title: "Beta thread",
            workspaceId: "ws-2",
            archivedAt: null,
            questions: [newerAnswered],
            tasks: [],
          },
        ],
        workspaces: new Map(),
        pendingArchive: new Set(),
      },
    ]);
    expect(collected.answered.map((q) => q.id)).toEqual(["q-answered-newer", "q-answered-older"]);
    expect(collected.origins.get("q-answered-newer")).toBe("Beta thread");
    expect(collected.serverIds.get("q-answered-older")).toBe("srv-1");

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <ExpandedOpenQuestionsModal
              visible
              onClose={NOOP}
              title="All open questions"
              compactTitle="All questions"
              entries={[makeEntry(POSTPONED_QUESTION)]}
              answered={collected.answered}
              answeredOrigins={collected.origins}
              answeredServerIds={collected.serverIds}
              postponedOpen={false}
              answeredOpen={false}
              testID="global-answered-modal"
            />
          </QueryClientProvider>,
        );
      });

      const postponedToggle = document.body.querySelector(
        '[data-testid="open-questions-postponed-main-toggle"]',
      ) as HTMLElement | null;
      const answeredToggle = document.body.querySelector(
        '[data-testid="open-questions-answered-toggle"]',
      ) as HTMLElement | null;
      expect(postponedToggle).not.toBeNull();
      expect(answeredToggle).not.toBeNull();
      expect(answeredToggle!.textContent).toContain("Answered (2)");
      expect(
        Boolean(
          postponedToggle!.compareDocumentPosition(answeredToggle!) &
          Node.DOCUMENT_POSITION_FOLLOWING,
        ),
      ).toBe(true);
      // Both Postponed and Answered start collapsed even with zero waiting questions.
      expect(
        document.body.querySelector('[data-testid="answered-question-q-answered-newer"]'),
      ).toBeNull();

      act(() => {
        answeredToggle!.click();
      });
      expect(
        document.body.querySelector('[data-testid="answered-question-q-answered-newer"]'),
      ).not.toBeNull();
      expect(
        document.body.querySelector('[data-testid="answered-question-q-answered-older"]'),
      ).not.toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  it("shows only waiting and postponed counts in landscape and replaces radio filter pills with a single header filter dropdown button", async () => {
    await page.viewport(1280, 900);
    const mediaTimedQuestion: AgentQuestion = {
      ...WAITING_QUESTION,
      id: "q-media-timed",
      question: "Which island finish should we order?",
      defaultAppliesAfter: "2026-12-30T12:00:00.000Z",
      input: {
        kind: "choice",
        options: [
          {
            id: "oak",
            label: "Natural oak",
            media: [{ id: "media_oak_1", mimeType: "image/png", caption: "Oak sample" }],
          },
          { id: "walnut", label: "Smoked walnut" },
        ],
      },
    };
    const confirmQuestion: AgentQuestion = {
      ...WAITING_QUESTION,
      id: "q-confirm-1",
      question: "Approve permit filing?",
      input: { kind: "confirm" },
    };
    const entries = [
      makeEntry(mediaTimedQuestion),
      makeEntry(confirmQuestion),
      makeEntry(POSTPONED_QUESTION),
    ];

    expect(
      computeExpandedQuestionsSubtitle({
        entries,
        answeredCount: 82,
      }),
    ).toBe("2 waiting · 1 postponed");

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <ExpandedOpenQuestionsModal
              visible
              onClose={NOOP}
              title="All open questions"
              compactTitle="All questions"
              entries={entries}
              answered={[ANSWERED_WITH_MEDIA]}
              testID="landscape-header-modal"
            />
          </QueryClientProvider>,
        );
      });

      const trigger = document.body.querySelector(
        '[data-testid="open-questions-modal-filter-trigger"]',
      ) as HTMLElement | null;
      expect(trigger).not.toBeNull();
      // Header shows waiting + postponed only; never preview, timed, or answered counts.
      expect(document.body.textContent).toContain("2 waiting · 1 postponed");
      expect(document.body.textContent).not.toContain("with previews");
      expect(document.body.textContent).not.toContain("timed");
      expect(document.body.textContent).not.toContain("1 answered");
      // No inline radio filter pills rendered in the header or above the list.
      expect(
        document.body.querySelector('[data-testid="open-questions-modal-filter-all"]'),
      ).toBeNull();
      expect(
        document.body.querySelector('[data-testid="open-questions-modal-filter-dot"]'),
      ).toBeNull();

      // Open the single filter dropdown and pick "With media".
      await userEvent.click(trigger!);
      await vi.waitFor(() => {
        expect(
          document.body.querySelector('[data-testid="open-questions-modal-filter-menu"]'),
        ).not.toBeNull();
      });
      const mediaOption = document.body.querySelector(
        '[data-testid="open-questions-modal-filter-media"]',
      ) as HTMLElement | null;
      expect(mediaOption).not.toBeNull();
      await userEvent.click(mediaOption!);

      await vi.waitFor(() => {
        expect(
          document.body.querySelector('[data-testid="open-questions-modal-item-q-media-timed"]'),
        ).not.toBeNull();
        expect(
          document.body.querySelector('[data-testid="open-questions-modal-item-q-confirm-1"]'),
        ).toBeNull();
        expect(
          document.body.querySelector('[data-testid="open-questions-modal-filter-dot"]'),
        ).not.toBeNull();
      });
    } finally {
      act(() => root.unmount());
    }
  });

  it("keeps the header and filter icon button on one single row in portrait/Fold unfolded width with no second filter row", async () => {
    // 840px raw with 110% zoom (~764px layout) matches an unfolded Galaxy Fold portrait header.
    await page.viewport(840, 900);
    const confirmQuestion: AgentQuestion = {
      ...WAITING_QUESTION,
      id: "q-confirm-portrait",
      question: "Approve permit filing?",
      input: { kind: "confirm" },
    };
    const entries = [
      makeEntry(WAITING_QUESTION),
      makeEntry(confirmQuestion),
      makeEntry(POSTPONED_QUESTION),
    ];

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <ZoomScope zoom={110}>
              <ExpandedOpenQuestionsModal
                visible
                onClose={NOOP}
                title="All open questions"
                compactTitle="All questions"
                entries={entries}
                answered={[ANSWERED_WITH_MEDIA]}
                testID="portrait-header-modal"
              />
            </ZoomScope>
          </QueryClientProvider>,
        );
      });

      const trigger = document.body.querySelector(
        '[data-testid="open-questions-modal-filter-trigger"]',
      ) as HTMLElement | null;
      const searchInput = document.body.querySelector(
        '[data-testid="portrait-header-modal-search"]',
      ) as HTMLElement | null;
      expect(trigger).not.toBeNull();
      expect(searchInput).not.toBeNull();
      // Zero inline filter pills in a second row above the questions list.
      expect(
        document.body.querySelector('[data-testid="open-questions-modal-filter-all"]'),
      ).toBeNull();
      // Filter button stays on the same single top row as the search input.
      const triggerRect = trigger!.getBoundingClientRect();
      const searchRect = searchInput!.getBoundingClientRect();
      expect(
        Math.abs(
          triggerRect.top + triggerRect.height / 2 - (searchRect.top + searchRect.height / 2),
        ),
      ).toBeLessThan(12);
    } finally {
      act(() => root.unmount());
    }
  });

  it("renders the intelligent count bubble icon in the modal header and marks waiting questions read on open", async () => {
    await page.viewport(1280, 900);
    useQuestionsReadStore.setState({ entries: {} });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <ExpandedOpenQuestionsModal
              visible
              onClose={NOOP}
              title="All open questions"
              compactTitle="All questions"
              entries={[makeEntry(WAITING_QUESTION), makeEntry(POSTPONED_QUESTION)]}
              testID="bubble-header-modal"
            />
          </QueryClientProvider>,
        );
      });

      const bubbleCount = document.body.querySelector(
        '[data-testid="bubble-header-modal-icon-count"]',
      );
      expect(bubbleCount?.textContent).toBe("1");
      // Opening the modal marks active waiting entries read while leaving postponed entries untouched.
      expect(useQuestionsReadStore.getState().entries["srv-1:agent-1:q-waiting-1"]?.stamp).toBe(
        WAITING_QUESTION.askedAt,
      );
      expect(
        useQuestionsReadStore.getState().entries["srv-1:agent-1:q-postponed-1"],
      ).toBeUndefined();

      // Zero waiting entries switches the modal header icon to the answered checkmark icon.
      act(() => {
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <ExpandedOpenQuestionsModal
              visible
              onClose={NOOP}
              title="All open questions"
              compactTitle="All questions"
              entries={[makeEntry(POSTPONED_QUESTION)]}
              testID="bubble-header-modal"
            />
          </QueryClientProvider>,
        );
      });
      expect(
        document.body.querySelector('[data-testid="bubble-header-modal-icon-count"]'),
      ).toBeNull();
      expect(
        document.body.querySelector('[data-testid="task-card-icon-questionsAnswered"]'),
      ).not.toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });
});
