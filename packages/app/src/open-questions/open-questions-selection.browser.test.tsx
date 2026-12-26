import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { useSessionStore } from "@/stores/session-store";
import { AnsweredQuestions, OpenQuestion, OpenQuestionsCard } from "./card";
import { useConversationTargetStore } from "./conversation-target";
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
    postponedOpen?: boolean;
    initialFocusedKey?: string | null;
  }) =>
    props.visible ? (
      <div
        data-testid="mock-expanded-questions-modal"
        data-postponed-open={String(Boolean(props.postponedOpen))}
        data-focused-key={props.initialFocusedKey ?? ""}
      />
    ) : null,
}));
vi.mock("@/agent-stream/use-card-disclosure", () => ({
  CardDisclosureLayoutContext: React.createContext(null),
  useCardDisclosure: () => [true, vi.fn()],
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
        "open-question-add-note-q-choice-1-flush",
        "open-question-other-q-choice-1",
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

  it("opens a box under the answer that needs words or gets a note, and sends both together", async () => {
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

      await page.getByRole("button", { name: "Change…" }).click();
      expect(onAnswer).not.toHaveBeenCalled();
      await expect
        .element(page.getByRole("button", { name: "Send Change" }))
        .toHaveAttribute("aria-disabled", "true");
      await page
        .getByRole("textbox", { name: "Note for Change" })
        .fill("Say Done, but keep the key");
      await page.getByRole("button", { name: "Send Change" }).click();
      expect(onAnswer).toHaveBeenLastCalledWith(
        expect.objectContaining({
          questionId: "q-review-3",
          answer: "Change. Note: Say Done, but keep the key",
          optionIds: ["change"],
          note: "Say Done, but keep the key",
          source: "option",
        }),
      );

      // Review H1: tapping the answer itself, the habit the old Add note taught, keeps the words.
      await page.getByRole("button", { name: "Add a note to Keep" }).click();
      await page.getByRole("textbox", { name: "Note for Keep" }).fill("Looks right");
      await page.getByRole("button", { name: "Keep, recommended", exact: true }).click();
      expect(onAnswer).toHaveBeenLastCalledWith(
        expect.objectContaining({ optionIds: ["keep"], note: "Looks right" }),
      );

      // Typed words are never dropped by a tap: tapping another one-tap answer takes them along.
      await page.getByRole("button", { name: "Drop", exact: true }).click();
      expect(onAnswer).toHaveBeenLastCalledWith(
        expect.objectContaining({
          questionId: "q-review-3",
          answer: "Drop. Note: Looks right",
          optionIds: ["drop"],
          note: "Looks right",
          source: "option",
        }),
      );

      // With the box closed, a one-tap answer still sends alone.
      await page.getByRole("button", { name: "Cancel" }).click();
      await page.getByRole("button", { name: "Drop", exact: true }).click();
      expect(onAnswer).toHaveBeenLastCalledWith(
        expect.objectContaining({
          questionId: "q-review-3",
          answer: "Drop",
          optionIds: ["drop"],
          source: "option",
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
      await page.getByTestId("open-question-add-note-q-review-3-drop").click();
      await expect
        .poll(() => document.activeElement?.getAttribute("data-testid"))
        .toBe("open-question-note-q-review-3-drop");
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

      const headingBtn = container.querySelector<HTMLElement>(
        '[data-testid="open-questions-postponed-open"]',
      );
      expect(headingBtn?.textContent).toContain("Postponed (1)");
      // The conversation target stays intact for scrolling, and the modal stays closed.
      expect(useConversationTargetStore.getState().target?.id).toBe(postponed.id);
      expect(container.querySelector('[data-testid="mock-expanded-questions-modal"]')).toBeNull();

      // Opening Postponed (1) manually still opens the modal focused on that postponed question.
      act(() => {
        headingBtn?.click();
      });
      const modal = container.querySelector('[data-testid="mock-expanded-questions-modal"]');
      expect(modal).not.toBeNull();
      expect(modal?.getAttribute("data-postponed-open")).toBe("true");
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

    // Clicking the Questions heading/tile directly opens the modal when all questions are answered.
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
      ).not.toBeNull();
    } finally {
      act(() => rootAnswered.unmount());
      containerAnswered.remove();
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
      expect(inlineModal?.getAttribute("data-postponed-open")).toBe("true");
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
