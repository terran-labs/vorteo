import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { parentAddressLabels } from "@getpaseo/protocol/agent-labels";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildWorkspaceTabSnapshot,
  deriveWorkspaceAgentVisibility,
  type WorkspaceAgentVisibility,
} from "@/workspace-tabs/agent-visibility";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { selectSubagentsForParent } from "@/subagents/select";
import { closeInactiveTabs, inactiveTabs } from "@/screens/workspace/inactive-tabs";
import { useDraftStore } from "@/stores/draft-store";
import { findPaneById, findPaneContainingTab } from "./workspace-layout-actions";
import { useWorkspaceLayoutStore } from "./workspace-layout-store";
import { useSessionStore, type Agent } from "./session-store";
import { normalizeAgentSnapshot, projectAgentSnapshot } from "@/utils/agent-snapshots";

vi.mock("@react-native-async-storage/async-storage", () => {
  const storage = new Map<string, string>();
  return {
    default: {
      getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
      setItem: vi.fn(async (key: string, value: string) => {
        storage.set(key, value);
      }),
      removeItem: vi.fn(async (key: string) => {
        storage.delete(key);
      }),
    },
  };
});

const SERVER_ID = "server-1";
const WORKSPACE_ID = "ws-main";
const WORKSPACE_DIRECTORY = "/repo/worktree";

const AGENT_TIMESTAMP = new Date("2026-04-21T10:00:00.000Z");

const AGENT_DEFAULTS: Agent = {
  serverId: SERVER_ID,
  id: "agent",
  provider: "codex",
  status: "idle",
  turn: { phase: "idle", cancellationRequestId: null },
  createdAt: AGENT_TIMESTAMP,
  updatedAt: AGENT_TIMESTAMP,
  lastUserMessageAt: null,
  lastActivityAt: AGENT_TIMESTAMP,
  capabilities: {
    supportsStreaming: true,
    supportsSessionPersistence: true,
    supportsDynamicModes: true,
    supportsMcpServers: true,
    supportsReasoningStream: true,
    supportsToolInvocations: true,
  },
  currentModeId: null,
  availableModes: [],
  pendingPermissions: [],
  persistence: null,
  runtimeInfo: undefined,
  lastUsage: undefined,
  lastError: null,
  title: "Agent",
  cwd: WORKSPACE_DIRECTORY,
  workspaceId: WORKSPACE_ID,
  model: null,
  features: undefined,
  thinkingOptionId: undefined,
  requiresAttention: false,
  attentionReason: null,
  attentionTimestamp: null,
  archivedAt: null,
  parentAgentId: null,
  labels: {},
  projectPlacement: null,
};

function makeAgent(input: Partial<Agent> & Pick<Agent, "id">): Agent {
  const agent = { ...AGENT_DEFAULTS, ...input };
  return {
    ...normalizeAgentSnapshot(projectAgentSnapshot(agent), SERVER_ID),
    projectPlacement: agent.projectPlacement,
  };
}

function initializeAgents(agents: Agent[]): void {
  useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
  useSessionStore
    .getState()
    .setAgents(SERVER_ID, new Map(agents.map((agent) => [agent.id, agent])));
}

function appendAgent(agent: Agent): void {
  useSessionStore.getState().setAgents(SERVER_ID, (agents) => {
    const nextAgents = new Map(agents);
    nextAgents.set(agent.id, agent);
    return nextAgents;
  });
}

function deriveVisibilityFromSession(): WorkspaceAgentVisibility {
  const sessionAgents = useSessionStore.getState().sessions[SERVER_ID]?.agents ?? new Map();
  return deriveWorkspaceAgentVisibility({
    sessionAgents,
    workspaceId: WORKSPACE_ID,
  });
}

function reconcileWorkspaceTabs(workspaceKey: string, visibility: WorkspaceAgentVisibility): void {
  useWorkspaceLayoutStore.getState().reconcileTabs(
    workspaceKey,
    buildWorkspaceTabSnapshot({
      agentVisibility: visibility,
      agentsHydrated: true,
      terminalsHydrated: true,
      knownTerminalIds: [],
      standaloneTerminalIds: [],
      hasActivePendingTerminalCreate: false,
      hasActivePendingDraftCreate: false,
    }),
  );
}

function getWorkspaceAgentTabIds(workspaceKey: string): string[] {
  return useWorkspaceLayoutStore
    .getState()
    .getWorkspaceTabs(workspaceKey)
    .filter((tab) => tab.target.kind === "agent")
    .map((tab) => tab.tabId);
}

afterEach(() => {
  useSessionStore.getState().clearSession(SERVER_ID);
  useWorkspaceLayoutStore.setState({
    layoutByWorkspace: {},
    splitSizesByWorkspace: {},
    pinnedAgentIdsByWorkspace: {},
    hiddenAgentIdsByWorkspace: {},
  });
});

describe("workspace subagents integration", () => {
  it("lists a child when its parent arrives, opening nothing beside the thread already shown", () => {
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
    });
    expect(workspaceKey).toBeTruthy();

    const child = makeAgent({
      id: "child-agent",
      labels: parentAddressLabels({ serverId: SERVER_ID, agentId: "parent-agent" }),
      title: "Child agent",
    });
    const parent = makeAgent({
      id: "parent-agent",
      title: "Parent agent",
    });

    initializeAgents([child]);

    reconcileWorkspaceTabs(workspaceKey!, deriveVisibilityFromSession());

    // With no parent known, the child is the workspace's only thread, so the workspace shows it.
    expect(getWorkspaceAgentTabIds(workspaceKey!)).toEqual(["agent_child-agent"]);

    appendAgent(parent);

    reconcileWorkspaceTabs(workspaceKey!, deriveVisibilityFromSession());

    // The workspace is no longer empty, so the parent's arrival opens nothing more.
    expect(getWorkspaceAgentTabIds(workspaceKey!)).toEqual(["agent_child-agent"]);
    expect(
      selectSubagentsForParent(
        useSessionStore.getState(),
        {
          serverId: SERVER_ID,
          parentAgentId: "parent-agent",
        },
        new Set(),
      ).map((row) => row.id),
    ).toEqual(["child-agent"]);
  });

  it("removes a detached child from the parent section without opening a tab for it", () => {
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
    });
    expect(workspaceKey).toBeTruthy();

    const parent = makeAgent({
      id: "parent-agent",
      title: "Parent agent",
    });
    const child = makeAgent({
      id: "child-agent",
      labels: parentAddressLabels({ serverId: SERVER_ID, agentId: "parent-agent" }),
      title: "Child agent",
    });

    initializeAgents([parent, child]);
    reconcileWorkspaceTabs(workspaceKey!, deriveVisibilityFromSession());

    // The empty workspace shows its parent thread; the child stays in the card.
    expect(getWorkspaceAgentTabIds(workspaceKey!)).toEqual(["agent_parent-agent"]);
    expect(
      selectSubagentsForParent(
        useSessionStore.getState(),
        {
          serverId: SERVER_ID,
          parentAgentId: "parent-agent",
        },
        new Set(),
      ).map((row) => row.id),
    ).toEqual(["child-agent"]);

    appendAgent(makeAgent({ ...child, labels: {} }));
    reconcileWorkspaceTabs(workspaceKey!, deriveVisibilityFromSession());

    expect(getWorkspaceAgentTabIds(workspaceKey!)).toEqual(["agent_parent-agent"]);
    expect(
      selectSubagentsForParent(
        useSessionStore.getState(),
        {
          serverId: SERVER_ID,
          parentAgentId: "parent-agent",
        },
        new Set(),
      ),
    ).toEqual([]);
  });

  it("retains a cross-workspace child in the parent section, and shows it in its own workspace", () => {
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
    });
    expect(workspaceKey).toBeTruthy();

    const parent = makeAgent({
      id: "parent-agent",
      workspaceId: "ws-parent",
      title: "Parent agent",
    });
    const child = makeAgent({
      id: "child-agent",
      labels: parentAddressLabels({ serverId: SERVER_ID, agentId: parent.id }),
      title: "Cross-workspace child",
    });

    reconcileWorkspaceTabs(workspaceKey!, {
      activeAgentIds: new Set(),
      autoOpenAgentIds: new Set(),
    });
    const initialLayout = useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey!];
    const initialPane = findPaneById(initialLayout.root, initialLayout.focusedPaneId);
    const initialTab = useWorkspaceLayoutStore
      .getState()
      .getWorkspaceTabs(workspaceKey!)
      .find((tab) => tab.tabId === initialPane?.focusedTabId);
    expect(initialTab?.target).toEqual({ kind: "new_tab" });

    initializeAgents([parent, child]);
    reconcileWorkspaceTabs(workspaceKey!, deriveVisibilityFromSession());

    // The child runs in this workspace while it is grouped under its parent's. A workspace that
    // another thread created must not read as empty: its thread opens in place of the launcher.
    expect(getWorkspaceAgentTabIds(workspaceKey!)).toEqual(["agent_child-agent"]);
    const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey!];
    expect(findPaneById(layout.root, layout.focusedPaneId)?.focusedTabId).toBe("agent_child-agent");
    expect(
      selectSubagentsForParent(
        useSessionStore.getState(),
        {
          serverId: SERVER_ID,
          parentAgentId: parent.id,
        },
        new Set(),
      ).map((row) => row.id),
    ).toEqual([child.id]);
  });

  it("opens a subagent in Explorer when Explorer is preferred", () => {
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
    });
    expect(workspaceKey).toBeTruthy();

    const parent = makeAgent({
      id: "parent-agent",
      title: "Parent agent",
    });
    const child = makeAgent({
      id: "child-agent",
      labels: parentAddressLabels({ serverId: SERVER_ID, agentId: parent.id }),
      title: "Child agent",
    });

    initializeAgents([parent, child]);
    reconcileWorkspaceTabs(workspaceKey!, deriveVisibilityFromSession());

    const store = useWorkspaceLayoutStore.getState();
    const paneId = store.showExplorerSidebar(workspaceKey!) as string;
    const tabId = store.openTab({
      workspaceKey: workspaceKey!,
      target: { kind: "agent", agentId: child.id },
      intent: "reveal",
      parentTabId: `agent_${parent.id}`,
      placement: { mode: "prefer", paneId },
    });

    const state = useWorkspaceLayoutStore.getState();
    const layout = state.layoutByWorkspace[workspaceKey!];
    const explorerSidebarPaneId = state.explorerSidebarPaneIdByWorkspace[workspaceKey!];

    expect(explorerSidebarPaneId).toBeTruthy();
    expect(findPaneContainingTab(layout.root, tabId!)?.id).toBe(explorerSidebarPaneId);
    expect(findPaneById(layout.root, explorerSidebarPaneId!)?.hidden).toBeUndefined();
    expect(layout.focusedPaneId).toBe("main");
  });

  it("opens a provider subagent in Explorer when Explorer is preferred", () => {
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
    });
    expect(workspaceKey).toBeTruthy();

    const store = useWorkspaceLayoutStore.getState();
    const paneId = store.showExplorerSidebar(workspaceKey!) as string;
    const tabId = store.openTab({
      workspaceKey: workspaceKey!,
      target: { kind: "provider_subagent", parentAgentId: "parent-agent", subagentId: "task-1" },
      intent: "reveal",
      parentTabId: "agent_parent-agent",
      placement: { mode: "prefer", paneId },
    });

    const state = useWorkspaceLayoutStore.getState();
    const layout = state.layoutByWorkspace[workspaceKey!];
    const explorerSidebarPaneId = state.explorerSidebarPaneIdByWorkspace[workspaceKey!];

    expect(explorerSidebarPaneId).toBeTruthy();
    expect(findPaneContainingTab(layout.root, tabId!)?.id).toBe(explorerSidebarPaneId);
    expect(findPaneById(layout.root, explorerSidebarPaneId!)?.hidden).toBeUndefined();
    expect(layout.focusedPaneId).toBe("main");
  });

  it("keeps the workspace's only thread closed after closing inactive tabs, until undone", async () => {
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
    })!;
    // Tabs close only on a connected host, once unsent drafts are known.
    await useDraftStore.persist.rehydrate();
    const connected = { isConnected: true } as unknown as DaemonClient;
    useSessionStore.getState().initializeSession(SERVER_ID, connected);
    appendAgent(makeAgent({ id: "only-agent" }));
    useSessionStore.getState().setHasHydratedAgents(SERVER_ID, true);
    const reconcile = () => reconcileWorkspaceTabs(workspaceKey, deriveVisibilityFromSession());
    reconcile();
    expect(getWorkspaceAgentTabIds(workspaceKey)).toEqual(["agent_only-agent"]);

    const workspace = { workspaceKey, serverId: SERVER_ID, workspaceId: WORKSPACE_ID };
    const undo = closeInactiveTabs(workspace, inactiveTabs(workspace));
    reconcile();
    expect(getWorkspaceAgentTabIds(workspaceKey)).toEqual([]);

    expect(undo?.()).toBe(true);
    reconcile();
    expect(getWorkspaceAgentTabIds(workspaceKey)).toEqual(["agent_only-agent"]);
  });
});
