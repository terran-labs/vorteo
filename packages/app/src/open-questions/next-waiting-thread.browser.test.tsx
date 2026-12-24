// A thread's Open questions card, drawn from seeded stores with no daemon.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { useSessionStore, type Agent } from "@/stores/session-store";

const SERVER = "host";
const { navigateToAgent } = vi.hoisted(() => ({ navigateToAgent: vi.fn() }));

vi.mock("@/utils/navigate-to-agent", () => ({ navigateToAgent }));
vi.mock("expo-router", () => {
  const router = { push: () => undefined, replace: () => undefined, navigate: () => undefined };
  return {
    router,
    useRouter: () => router,
    usePathname: () => "/",
    useSegments: () => [],
    useLocalSearchParams: () => ({}),
    useGlobalSearchParams: () => ({}),
  };
});
vi.mock("@/hooks/use-action-error", () => ({ useReportActionError: () => () => undefined }));
vi.mock("./expanded-modal", () => ({ ExpandedOpenQuestionsModal: () => null }));

import { OpenQuestionsCard } from "./card";

const NOW = new Date(Date.UTC(2026, 11, 1));

function question(id: string, rest: Partial<AgentQuestion> = {}): AgentQuestion {
  return {
    id,
    question: `Question ${id}`,
    why: "The order goes out today.",
    recommendedDefault: "Yes",
    askedAt: NOW.toISOString(),
    askedBy: "agent",
    status: "open",
    ...rest,
  };
}

function thread(id: string, questions: AgentQuestion[]): Agent {
  return {
    serverId: SERVER,
    id,
    workspaceId: "oak",
    parentAgentId: null,
    provider: "codex",
    status: "idle",
    turn: { phase: "idle", cancellationRequestId: null },
    createdAt: NOW,
    updatedAt: NOW,
    lastUserMessageAt: NOW,
    lastActivityAt: NOW,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: false,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: id,
    cwd: "/work/redwood-homes",
    model: null,
    labels: {},
    questions,
  };
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  navigateToAgent.mockReset();
  container = document.createElement("div");
  container.style.width = "640px";
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  act(() => useSessionStore.getState().clearSession(SERVER));
  vi.unstubAllGlobals();
});

function mountCard(threads: Agent[]) {
  const session = useSessionStore.getState();
  session.initializeSession(SERVER, null);
  session.updateSessionServerInfo(SERVER, {
    serverId: SERVER,
    hostname: null,
    version: null,
    features: { agentQuestions: true },
  });
  session.setAgents(SERVER, new Map(threads.map((agent) => [agent.id, agent])));
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <OpenQuestionsCard serverId={SERVER} agentId="kitchen" />
      </QueryClientProvider>,
    ),
  );
}

const answeredMark = () => page.getByTestId("task-card-icon-questionsAnswered");

it("leaves a question another thread still reviews out of the count waiting for the owner", async () => {
  const kitchen = thread("kitchen", [question("own")]);
  // The thread beneath lends the question that waits for the owner, and not the one under review.
  const tiles = {
    ...thread("tiles", [question("beneath"), question("reviewed", { audience: "supervisor" })]),
    parentAgentId: "kitchen",
  };
  mountCard([{ ...kitchen, triageQuestions: [question("under-review")] }, tiles]);
  await expect.element(page.getByTestId("open-questions-count")).toHaveTextContent(/^2$/);

  mountCard([{ ...kitchen, questions: [], triageQuestions: [question("under-review")] }]);
  await expect.element(page.getByTestId("open-questions-count")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("open-questions-toggle")).toBeVisible();
  // Nothing waits for the owner, but not everything is answered either.
  await expect.element(answeredMark()).not.toBeInTheDocument();
});
