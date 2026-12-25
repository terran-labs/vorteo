import { getWorkspacePanelAttributes } from "@/panels/panel-instance-attributes";
import { useDraftStore } from "@/stores/draft-store";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { useSessionStore } from "@/stores/session-store";
import { hasFinishedTurn } from "@/subagents/archive-finished";
import {
  closeTabInLayout,
  collectAllTabs,
  type WorkspaceLayout,
} from "@/stores/workspace-layout-actions";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import { providerSubagentKey, useProviderSubagentStore } from "@/subagents/provider-store";
import equal from "fast-deep-equal";

interface WorkspaceReference {
  workspaceKey: string;
  workspaceId: string;
  serverId: string;
}

function canClose(workspace: WorkspaceReference, { target, tabId }: WorkspaceTab): boolean {
  if (getWorkspacePanelAttributes(workspace.workspaceKey, tabId).modified) return false;
  if (target.kind === "draft" || target.kind === "new_tab") return false;
  const serverId = target.environment?.serverId ?? workspace.serverId;
  if (target.kind === "provider_subagent") {
    const key = providerSubagentKey(serverId, target.parentAgentId, target.subagentId);
    const status = useProviderSubagentStore.getState().descriptors.get(key)?.status;
    return status === "completed" || status === "failed" || status === "canceled";
  }
  if (target.kind !== "agent") return true;
  return canCloseAgentTab(serverId, target.agentId);
}

export function mustPreserveAgentDraft(serverId: string, agentId: string): boolean {
  if (!useDraftStore.persist.hasHydrated()) return true;
  const state = useDraftStore.getState();
  const key = buildDraftStoreKey({ serverId, agentId });
  if (state.drafts[key]?.lifecycle !== "active") return false;
  const input = state.getDraftInput(key);
  return !input || Boolean(input.text || input.attachments.length);
}

function canCloseAgentTab(serverId: string, agentId: string): boolean {
  const session = useSessionStore.getState().sessions[serverId];
  const agent = session?.agents.get(agentId);
  return Boolean(
    session?.hasHydratedAgents &&
    session.client?.isConnected &&
    agent &&
    hasFinishedTurn(agent) &&
    agent.attentionReason !== "permission" &&
    !agent.pendingPermissions.length &&
    !mustPreserveAgentDraft(serverId, agentId),
  );
}

export function inactiveTabs(workspace: WorkspaceReference) {
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[workspace.workspaceKey];
  return layout ? collectAllTabs(layout.root).filter((tab) => canClose(workspace, tab)) : [];
}

interface OpenTabs {
  layout: WorkspaceLayout;
  hidden: ReadonlySet<string>;
  pinned: ReadonlySet<string>;
}

function setOpenTabs(workspaceKey: string, { layout, hidden, pinned }: OpenTabs): void {
  useWorkspaceLayoutStore.setState((state) => ({
    layoutByWorkspace: { ...state.layoutByWorkspace, [workspaceKey]: layout },
    hiddenAgentIdsByWorkspace: {
      ...state.hiddenAgentIdsByWorkspace,
      [workspaceKey]: new Set(hidden),
    },
    pinnedAgentIdsByWorkspace: {
      ...state.pinnedAgentIdsByWorkspace,
      [workspaceKey]: new Set(pinned),
    },
  }));
}

/**
 * Closes the tabs and leaves what they show running. As when one tab is closed, a closed thread
 * is also unpinned and hidden in the workspace; otherwise a workspace left empty opens it again.
 */
export function closeInactiveTabs(workspace: WorkspaceReference, candidates: WorkspaceTab[]) {
  const { workspaceKey } = workspace;
  const state = useWorkspaceLayoutStore.getState();
  const layout = state.layoutByWorkspace[workspaceKey];
  if (!layout) return;
  const before: OpenTabs = {
    layout,
    hidden: new Set(state.hiddenAgentIdsByWorkspace[workspaceKey]),
    pinned: new Set(state.pinnedAgentIdsByWorkspace[workspaceKey]),
  };
  const hidden = new Set(before.hidden);
  const pinned = new Set(before.pinned);
  const requested = new Map(candidates.map((tab) => [tab.tabId, tab.createdAt]));
  let after = layout;
  for (const tab of inactiveTabs(workspace)) {
    if (requested.get(tab.tabId) !== tab.createdAt) continue;
    const closed = closeTabInLayout({
      layout: after,
      tabId: tab.tabId,
      explorerSidebarPaneId: state.explorerSidebarPaneIdByWorkspace[workspaceKey] ?? null,
    });
    if (!closed) continue;
    after = closed;
    if (tab.target.kind !== "agent") continue;
    hidden.add(tab.target.agentId);
    pinned.delete(tab.target.agentId);
  }
  if (after === layout) return;
  setOpenTabs(workspaceKey, { layout: after, hidden, pinned });
  return () => {
    const current = useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    if (!equal(current, after)) return false;
    setOpenTabs(workspaceKey, before);
    return true;
  };
}
