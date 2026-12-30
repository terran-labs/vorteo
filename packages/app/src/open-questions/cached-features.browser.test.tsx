import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { useThreadApprovals, useThreadQuestions } from "./global-card";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";

const SERVER_ID = "srv_cached_q";
const DAY = new Date("2026-12-28T22:00:00.000Z");

vi.mock("expo-router", () => {
  const navigation = { push: vi.fn(), replace: vi.fn(), back: vi.fn(), navigate: vi.fn() };
  return {
    router: navigation,
    useRouter: () => navigation,
    usePathname: () => "/",
    useLocalSearchParams: () => ({}),
    useGlobalSearchParams: () => ({}),
    useFocusEffect: () => {},
    useRootNavigationState: () => ({ key: "root" }),
    useNavigationContainerRef: () => ({ current: null }),
    Redirect: () => null,
    Stack: Object.assign(() => null, { Screen: () => null }),
    ExpoRoot: () => null,
  };
});

vi.mock("@/runtime/host-runtime", () => {
  const hosts = [{ serverId: "srv_cached_q", label: "M2 Host", connections: [] }];
  const store = {
    getHosts: () => hosts,
    getRetiredServerIds: () => [],
    subscribe: () => () => undefined,
    subscribeAll: () => () => undefined,
    subscribeHostList: () => () => undefined,
    getSnapshot: () => ({ connectionStatus: "connecting" }),
  };
  return {
    getHostRuntimeStore: () => store,
    getHostRuntimeConnectionStatusSince: () => null,
    hasConfiguredLocalDaemonOverride: () => false,
    isHostRuntimeConnected: () => false,
    isHostRuntimeDirectoryLoading: () => true,
    useHostConfirmation: () => undefined,
    useHostMutations: () => undefined,
    useHostRegistryLoaded: () => true,
    useHostRegistryStatus: () => "ready",
    useHostRuntimeAgentDirectoryStatus: () => "initial_loading",
    useHostRuntimeClient: () => undefined,
    useHostRuntimeConnectionStatus: () => "connecting",
    useHostRuntimeConnectionStatuses: () => new Map(),
    useHostRuntimeIsConnected: () => false,
    useHostRuntimeIsDirectoryLoading: () => true,
    useHostRuntimeLastError: () => null,
    useHostRuntimeSnapshot: () => null,
    useHosts: () => hosts,
  };
});

function makeWorkspace(): WorkspaceDescriptor {
  return {
    id: "ws_1",
    projectId: "prj_1",
    projectDisplayName: "Vorteo",
    projectRootPath: "/work/vorteo",
    workspaceDirectory: "/work/vorteo",
    workspaceKind: "directory",
    projectKind: "directory",
    name: "Vorteo",
    createdAt: DAY,
    lastUserMessageAt: null,
    status: "needs_input",
    statusEnteredAt: DAY,
    archivingAt: null,
    diffStat: null,
    scripts: [],
  };
}

function makeAgent(): Agent {
  return {
    serverId: SERVER_ID,
    id: "agent_q1",
    workspaceId: "ws_1",
    parentAgentId: null,
    createdByAgentId: null,
    provider: "claude",
    status: "idle",
    turn: { phase: "idle", cancellationRequestId: null },
    createdAt: DAY,
    updatedAt: DAY,
    lastUserMessageAt: DAY,
    lastActivityAt: DAY,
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
    pendingPermissions: [
      {
        id: "perm_1",
        provider: "claude",
        name: "run_command",
        kind: "tool",
        title: "Run tests",
        description: "Run test suite",
        input: { command: "npm test" },
      },
    ],
    questions: [
      {
        id: "q_cached_1",
        question: "Ship M1 and M2 together?",
        why: "Verifies cached questions paint before WS hello.",
        askedBy: "agent_q1",
        input: { kind: "confirm" },
        recommendedDefault: "Yes",
        status: "open",
        askedAt: DAY.toISOString(),
      },
    ],
    persistence: null,
    title: "Sub-1s Mobile Resume",
    cwd: "/work/vorteo",
    model: null,
    labels: {},
  };
}

function Harness() {
  const questions = useThreadQuestions();
  const approvals = useThreadApprovals();
  return (
    <div>
      <div data-testid="cached-question-count">{questions.length}</div>
      <div data-testid="cached-question-text">{questions[0]?.questions[0]?.question ?? ""}</div>
      <div data-testid="cached-approval-count">{approvals.length}</div>
      <div data-testid="cached-approval-title">{approvals[0]?.request.title ?? ""}</div>
    </div>
  );
}

let mount: HTMLDivElement | undefined;
let root: Root | undefined;
const initialSessions = useSessionStore.getState().sessions;

afterEach(async () => {
  await act(async () => root?.unmount());
  mount?.remove();
  useSessionStore.setState({ sessions: initialSessions });
  vi.clearAllMocks();
});

test("renders cached open questions and approvals before WS hello populates serverInfo", async () => {
  const store = useSessionStore.getState();
  store.initializeSession(SERVER_ID, null);
  store.setWorkspaces(SERVER_ID, new Map([["ws_1", makeWorkspace()]]));
  store.setAgents(SERVER_ID, new Map([["agent_q1", makeAgent()]]));
  // Live serverInfo is still null (WS hello not yet received), only cachedServerFeatures is set.
  store.setCachedServerFeatures(SERVER_ID, {
    agentQuestions: true,
    agentCreatedBy: true,
  });

  expect(useSessionStore.getState().sessions[SERVER_ID]?.serverInfo).toBeNull();

  mount = document.createElement("div");
  document.body.appendChild(mount);
  const componentRoot = createRoot(mount);
  root = componentRoot;

  await act(async () =>
    componentRoot.render(
      <QueryClientProvider client={new QueryClient()}>
        <Harness />
      </QueryClientProvider>,
    ),
  );

  await expect.element(page.getByTestId("cached-question-count")).toHaveTextContent("1");
  await expect
    .element(page.getByTestId("cached-question-text"))
    .toHaveTextContent("Ship M1 and M2 together?");
  await expect.element(page.getByTestId("cached-approval-count")).toHaveTextContent("1");
  await expect.element(page.getByTestId("cached-approval-title")).toHaveTextContent("Run tests");
});
