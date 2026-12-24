import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import type { AgentProfilePicker } from "@/agent-profiles/internal/use-agent-profile-picker";
import type { AccountOrderStatus } from "@getpaseo/protocol/account-order";
import type { AgentFeature } from "@getpaseo/protocol/agent-types";
import type { ProviderUsageView } from "@/provider-usage/types";
import { useSessionStore, type Agent } from "@/stores/session-store";
import {
  getAttachedNodesSelection,
  resetAttachedNodesStore,
} from "@/task-environments/attached-nodes-store";
import { UnifiedComposerSelector } from "./unified-composer-selector";

const serverId = "fixture-host";
const agentId = "fixture-thread";
const fixtures = vi.hoisted(() => {
  const usage: { view: ProviderUsageView } = { view: { kind: "loading" } };
  return {
    selectProfile: vi.fn(),
    selectModel: vi.fn(),
    setFeature: vi.fn(),
    setAgentFeature: vi.fn(async () => undefined),
    updateAgent: vi.fn(async () => undefined),
    getAccountOrderStatus: vi.fn<() => Promise<AccountOrderStatus & { requestId: string }>>(),
    openAccountOrder: vi.fn(),
    usage,
    nodes: ["shop", "survey"],
    liveNodeEditing: true,
  };
});

vi.mock("@/agent-profiles/internal/use-agent-profiles", () => ({
  useAgentProfiles: () => ({ profiles: null, accountIndependent: false }),
}));
vi.mock("@/agent-profiles/use-preset-data", () => ({
  usePresetData: () => ({ view: fixtures.usage.view }),
}));
vi.mock("@/hooks/use-daemon-config", () => ({ useDaemonConfig: () => ({ config: null }) }));
vi.mock("@/hooks/use-providers-snapshot", () => ({
  fetchProvidersSnapshot: vi.fn(),
  prefetchProvidersSnapshot: vi.fn(),
  providersSnapshotQueryKey: (host: string) => ["providers", host],
  providersSnapshotQueryRoot: () => ["providers"],
  refreshAndApplyProvidersSnapshot: vi.fn(),
  selectorOpenRefetchDecision: () => "refetch-stale",
  useProvidersSnapshot: () => ({ entries: [] }),
}));
vi.mock("@/hooks/use-action-error", () => ({
  useReportActionError: () => () => {},
  useResetOnReconnect: () => {},
}));
vi.mock("@gorhom/bottom-sheet", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@gorhom/bottom-sheet")>();
  const { useIsInsideBottomSheet } = await import("@/components/ui/bottom-sheet-scope");
  return {
    ...actual,
    BottomSheetScrollView: function SheetScroll({ children }: { children?: React.ReactNode }) {
      if (!useIsInsideBottomSheet()) throw new Error("The scroller requires a sheet");
      return children;
    },
  };
});
// Keep the Host fixture synchronous so the runtime and snapshot imports can resolve.
vi.mock("@/runtime/host-runtime", () => {
  const client = {
    listNodes: async () =>
      fixtures.nodes.map((nodeId) => ({
        nodeId,
        label: nodeId,
        status: "online",
        features: {},
      })),
    supportsExecutionNodesLiveAttach: () => fixtures.liveNodeEditing,
    supportsWorkerNodeSharing: () => true,
    canMutateExecutionNodesLive: () => fixtures.liveNodeEditing,
    executionNodesLiveAttachReason: () => null,
    updateAgent: fixtures.updateAgent,
    setAgentFeature: fixtures.setAgentFeature,
    getAccountOrderStatus: fixtures.getAccountOrderStatus,
  };
  return {
    getHostRuntimeStore: () => undefined,
    getHostRuntimeConnectionStatusSince: () => null,
    hasConfiguredLocalDaemonOverride: () => false,
    isHostRuntimeConnected: () => true,
    isHostRuntimeDirectoryLoading: () => false,
    useHostConfirmation: () => undefined,
    useHostMutations: () => undefined,
    useHostRegistryLoaded: () => true,
    useHostRegistryStatus: () => "ready",
    useHostRuntimeAgentDirectoryStatus: () => "ready",
    useHostRuntimeClient: () => client,
    useHostRuntimeConnectionStatus: () => "online",
    useHostRuntimeConnectionStatuses: (ids: readonly string[]) =>
      new Map(ids.map((id) => [id, "online"])),
    useHostRuntimeIsConnected: () => true,
    useHostRuntimeIsDirectoryLoading: () => false,
    useHostRuntimeLastError: () => null,
    useHostRuntimeSnapshot: () => null,
    useHosts: () => [],
  };
});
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

const picker: AgentProfilePicker = {
  projectPath: null,
  rows: [
    {
      id: "planner",
      provider: "claude",
      modelId: "model-large",
      name: "Planner",
      summary: "",
      icon: "",
      color: "",
    },
  ],
  applyProfile: fixtures.selectProfile,
};

let mount: HTMLDivElement | undefined;
let root: Root | undefined;
const initialSessions = useSessionStore.getState().sessions;

afterEach(async () => {
  await act(async () => root?.unmount());
  mount?.remove();
  useSessionStore.setState({ sessions: initialSessions });
  resetAttachedNodesStore(serverId);
  fixtures.liveNodeEditing = true;
  fixtures.usage.view = { kind: "loading" };
  vi.clearAllMocks();
});

async function renderChooser({
  accountOrderStatus = false,
  thread = "running",
  features,
  nodePolicy = { independent: false, shareWithWorkers: false },
  sharesByDefault = false,
}: {
  accountOrderStatus?: boolean;
  thread?: "running" | "loading";
  features?: AgentFeature[];
  /** Null is a thread whose owner never chose. */
  nodePolicy?: Agent["nodePolicy"] | null;
  sharesByDefault?: boolean;
} = {}) {
  await page.viewport(1280, 800);
  const agent = {
    id: agentId,
    status: "running",
    attachedNodeIds: ["shop"],
    mismatchedNodeIds: ["shop"],
    ...(nodePolicy ? { nodePolicy } : {}),
    ...(features ? { features } : {}),
  } as Agent;
  useSessionStore.setState({
    sessions: {
      ...initialSessions,
      [serverId]: {
        agents: thread === "loading" ? new Map() : new Map([[agentId, agent]]),
        agentDetails: new Map(),
        serverInfo: {
          features: {
            agentProfileNodeAccess: true,
            accountOrderStatus,
            workerNodeSharingDefault: sharesByDefault,
          },
        },
      } as (typeof initialSessions)[string],
    },
  });
  mount = document.createElement("div");
  mount.style.width = "420px";
  document.body.appendChild(mount);
  const componentRoot = createRoot(mount);
  root = componentRoot;
  await act(async () =>
    componentRoot.render(
      <QueryClientProvider client={new QueryClient()}>
        <UnifiedComposerSelector
          serverId={serverId}
          activeAgentId={agentId}
          existingConversation
          profiles={picker}
          selectedProfileId="planner"
          currentProvider="claude"
          modelOptions={[{ id: "model-small", label: "Model Small" }]}
          onSelectModel={fixtures.selectModel}
          features={features}
          onSetFeature={fixtures.setFeature}
          onOpenAccountOrder={fixtures.openAccountOrder}
          isCompactLayout
        />
      </QueryClientProvider>,
    ),
  );
}

test("shows profile limits and opens account order from the chooser", async () => {
  const fetchedAt = new Date().toISOString();
  const providerIds = ["claude", "claude-second"];
  fixtures.usage.view = {
    kind: "ready",
    isRefreshing: false,
    payload: {
      requestId: "usage",
      fetchedAt,
      providers: providerIds.map((providerId) => ({
        providerId,
        displayName: providerId,
        status: "available",
        planLabel: "Max",
        fetchedAt,
        windows: [
          { id: "five_hour", label: "Session", remainingPct: 12 },
          { id: "weekly", label: "Weekly", remainingPct: 82 },
        ],
      })),
    },
  };
  fixtures.getAccountOrderStatus.mockResolvedValue({
    requestId: "order",
    enabled: true,
    model: "model-large",
    now: "claude",
    next: "claude-second",
    rows: providerIds.map((providerId) => ({
      providerId,
      account: providerId,
      movable: true,
      eligible: true,
      reason: "room",
      remainingPct: 12,
      resetsAt: null,
      threads: 0,
      heldOff: 0,
    })),
  });
  await renderChooser({ accountOrderStatus: true });
  expect(fixtures.getAccountOrderStatus).not.toHaveBeenCalled();

  await page.getByTestId("agent-preset-selector").click();
  await expect.element(page.getByTestId("profile-route-burst")).toBeVisible();
  await expect.element(page.getByTestId("profile-route-weekly")).toBeVisible();
  await expect.element(page.getByTestId("profile-route-next")).toBeVisible();
  await page.getByTestId("unified-tab-manual").click();
  await expect.element(page.getByTestId("unified-profile-route-strip")).not.toBeInTheDocument();
  await page.getByTestId("unified-tab-profiles").click();
  await page.getByTestId("profile-route-order-link").click();
  expect(fixtures.openAccountOrder).toHaveBeenCalledWith("claude");
  await expect.element(page.getByTestId("unified-profile-route-strip")).not.toBeInTheDocument();
});

test("selects a profile or a Manual model from a narrow desktop pane", async () => {
  await renderChooser();
  await page.getByTestId("agent-preset-selector").click();
  await page.getByTestId("unified-profile-row-planner").click();
  expect(fixtures.selectProfile).toHaveBeenCalledWith("planner", undefined);

  await page.getByTestId("agent-preset-selector").click();
  await page.getByTestId("unified-tab-manual").click();
  await page.getByTestId("unified-manual-model-trigger").click();
  await page.getByTestId("unified-manual-model-option-model-small").click();
  expect(fixtures.selectModel).toHaveBeenCalledWith("model-small");
});

test("shows Nodes in a left-hand column beside Profiles and Manual on the right", async () => {
  await renderChooser();
  await page.getByTestId("agent-preset-selector").click();

  const nodesColumn = page.getByTestId("unified-nodes-column");
  const mainColumn = page.getByTestId("unified-main-column");
  await expect.element(nodesColumn).toBeVisible();
  await expect.element(mainColumn).toBeVisible();
  await expect.element(page.getByTestId("unified-execution-nodes-heading")).toBeVisible();
  await expect.element(page.getByTestId("preset-node-survey")).toBeVisible();
  await expect.element(page.getByTestId("unified-composer-tabs")).toBeVisible();

  const nodesRect = nodesColumn.element().getBoundingClientRect();
  const mainRect = mainColumn.element().getBoundingClientRect();
  expect(nodesRect.right).toBeLessThanOrEqual(mainRect.left + 1);
});

test("shows Browser access controls in the right column and toggles per thread without duplicating Chrome in Manual", async () => {
  await renderChooser({
    features: [
      { id: "chrome", label: "Chrome", type: "toggle", value: false },
      { id: "fast_mode", label: "Fast mode", type: "toggle", value: false },
    ],
  });
  await page.getByTestId("agent-preset-selector").click();

  await expect.element(page.getByTestId("preset-browser-access-card")).toBeVisible();
  await page.getByTestId("unified-tab-manual").click();
  await expect.element(page.getByTestId("preset-browser-access-card")).toBeVisible();
  await expect.element(page.getByTestId("unified-manual-feature-toggle-fast_mode")).toBeVisible();
  await expect
    .element(page.getByTestId("unified-manual-feature-toggle-chrome"))
    .not.toBeInTheDocument();

  await page.getByTestId("preset-browser-access").click();
  await page.getByRole("button", { name: /^On\b/ }).click();
  expect(fixtures.setAgentFeature).toHaveBeenCalledExactlyOnceWith(agentId, "chrome", true);
  expect(fixtures.setFeature).not.toHaveBeenCalled();
  await expect.element(page.getByTestId("unified-composer-popover")).toBeVisible();
});

test("keeps active-thread Nodes read-only when live editing is unavailable", async () => {
  fixtures.liveNodeEditing = false;
  await renderChooser();
  await page.getByTestId("agent-preset-selector").click();
  const node = page.getByTestId("preset-node-survey").getByRole("button");
  await expect.element(node).toHaveAttribute("aria-disabled", "true");
  expect(fixtures.updateAgent).not.toHaveBeenCalled();
});

test("re-pins the current Node without applying an unrelated pending change", async () => {
  await renderChooser();
  await page.getByTestId("agent-preset-selector").click();
  await page.getByTestId("preset-node-survey").click();
  expect(fixtures.updateAgent).not.toHaveBeenCalled();
  await page.getByTestId("preset-node-repin-shop").click();
  expect(fixtures.updateAgent).toHaveBeenNthCalledWith(1, agentId, {
    repinNodeIds: ["shop"],
  });

  await page.getByTestId("unified-execution-nodes-apply").click();
  expect(fixtures.updateAgent).toHaveBeenNthCalledWith(2, agentId, {
    attachedNodeIds: ["shop", "survey"],
    primaryNodeId: null,
    hostExcluded: false,
    nodePolicy: { independent: false, shareWithWorkers: false },
  });
});

test("applies Home off with the thread's current Nodes", async () => {
  await renderChooser();
  await page.getByTestId("agent-preset-selector").click();
  await page.getByTestId(`preset-environment-${serverId}`).click();
  expect(fixtures.updateAgent).not.toHaveBeenCalled();

  await page.getByTestId("unified-execution-nodes-apply").click();
  expect(fixtures.updateAgent).toHaveBeenCalledExactlyOnceWith(agentId, {
    attachedNodeIds: ["shop"],
    primaryNodeId: "shop",
    hostExcluded: true,
    nodePolicy: { independent: false, shareWithWorkers: false },
  });
});

test.each([true, false])(
  "stores a sharing choice only once the owner makes one (Host default %s)",
  async (sharesByDefault) => {
    await renderChooser({ nodePolicy: null, sharesByDefault });
    await page.getByTestId("agent-preset-selector").click();
    const sharing = page.getByRole("switch", { name: "Share Nodes with workers" });
    if (sharesByDefault) await expect.element(sharing).toBeChecked();
    else await expect.element(sharing).not.toBeChecked();

    await page.getByTestId("preset-node-survey").click();
    await page.getByTestId("unified-execution-nodes-apply").click();
    const nodes = { attachedNodeIds: ["shop", "survey"], primaryNodeId: null, hostExcluded: false };
    expect(fixtures.updateAgent).toHaveBeenLastCalledWith(agentId, nodes);

    await sharing.click();
    await page.getByTestId("unified-execution-nodes-apply").click();
    expect(fixtures.updateAgent).toHaveBeenLastCalledWith(
      agentId,
      expect.objectContaining({
        nodePolicy: { independent: false, shareWithWorkers: !sharesByDefault },
      }),
    );
  },
);

test.each(["running", "loading"] as const)(
  "leaves draft Nodes alone when the thread is %s",
  async (thread) => {
    resetAttachedNodesStore(serverId);
    await renderChooser({ thread });
    await page.getByTestId("agent-preset-selector").click();
    await expect.element(page.getByTestId("preset-node-survey")).toBeVisible();

    expect(getAttachedNodesSelection(serverId).attachedNodeIds).toEqual([]);
  },
);
