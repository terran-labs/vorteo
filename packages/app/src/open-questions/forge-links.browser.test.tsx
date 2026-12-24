import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";

const mocks = vi.hoisted(() => ({
  openExternalUrl: vi.fn(async () => true),
}));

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
  ExpandedOpenQuestionsModal: () => null,
}));
vi.mock("@/agent-stream/use-card-disclosure", () => ({
  CardDisclosureLayoutContext: React.createContext(null),
  useCardDisclosure: () => [true, vi.fn()],
}));
vi.mock("@/utils/open-external-url", () => ({
  openExternalUrl: mocks.openExternalUrl,
}));

import { OpenQuestion } from "./card";

const EMPTY_TASKS: never[] = [];
const NOOP_ANSWER = () => {};
const TEST_QUESTION: AgentQuestion = {
  id: "q-pr-1",
  question: "Approve factory:ready for #840 or untrusted #820?",
  why:
    "Autonomous intake is paused (25 unstarted ready issues, cap 4). " +
    "#840 fixes preview wrapper duplication in preview-broker-client.mjs with full unit test coverage and zero overlapping PRs. " +
    "#820 adds keyboard navigation for Open Questions cards. " +
    "Still excluded: #819 and fork PR #815.",
  recommendedDefault: "Label none yet",
  recommendedOptionIds: ["none"],
  askedAt: "2026-12-07T12:00:00Z",
  askedBy: "agent-triage",
  status: "open",
  input: {
    kind: "multi",
    options: [
      { id: "none", label: "Label none yet", description: "Keep #840 and #820 deferred." },
      { id: "840", label: "Label #840 ready" },
    ],
  },
};
const TEST_FORGE_CONTEXT = {
  forge: "github",
  remoteUrl: "git@github.com:example-org/vorteo.git",
  pullRequest: {
    number: 856,
    url: "https://github.com/example-org/vorteo/pull/856",
    title: "Link URLs in descriptions",
    state: "OPEN",
    isMerged: false,
    isDraft: false,
  },
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  root?.unmount();
  root = null;
  container?.remove();
  container = null;
  mocks.openExternalUrl.mockClear();
});

describe("OpenQuestion GitHub PR links and formatted description", () => {
  it("renders direct GitHub PR/issue chips, splits dense descriptions into paragraphs, and opens clicked links", async () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    flushSync(() => {
      root!.render(
        <OpenQuestion
          question={TEST_QUESTION}
          tasks={EMPTY_TASKS}
          first
          canAnswer
          pending={false}
          onAnswer={NOOP_ANSWER}
          forgeContext={TEST_FORGE_CONTEXT}
        />,
      );
    });

    // Direct GitHub PR/issue chip row renders the workspace PR plus referenced PR/issues.
    const primaryPrChip = page.getByTestId("open-question-forge-link-pr-856");
    await expect.element(primaryPrChip).toBeVisible();
    await primaryPrChip.click();
    expect(mocks.openExternalUrl).toHaveBeenCalledWith(
      "https://github.com/example-org/vorteo/pull/856",
    );

    const referencedPrChip = page.getByTestId("open-question-forge-link-pr-815");
    await expect.element(referencedPrChip).toBeVisible();
    await referencedPrChip.click();
    expect(mocks.openExternalUrl).toHaveBeenCalledWith(
      "https://github.com/example-org/vorteo/pull/815",
    );

    const issueChip = page.getByTestId("open-question-forge-link-issue-840");
    await expect.element(issueChip).toBeVisible();
    await issueChip.click();
    expect(mocks.openExternalUrl).toHaveBeenCalledWith(
      "https://github.com/example-org/vorteo/issues/840",
    );

    // Dense description splits into multiple readable blocks with inline clickable links.
    const whyContainer = container.querySelector('[data-testid="open-question-why-q-pr-1"]');
    expect(whyContainer).not.toBeNull();
    expect(whyContainer!.children.length).toBe(4);

    const inlineLinks = Array.from(whyContainer!.querySelectorAll("a"));
    expect(inlineLinks.map((anchor) => anchor.getAttribute("href"))).toEqual([
      "https://github.com/example-org/vorteo/issues/840",
      "https://github.com/example-org/vorteo/issues/820",
      "https://github.com/example-org/vorteo/issues/819",
      "https://github.com/example-org/vorteo/pull/815",
    ]);
  });
});
