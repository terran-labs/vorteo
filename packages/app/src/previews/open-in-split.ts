import type { PreviewVersion } from "@getpaseo/protocol/previews";
import { useCallback } from "react";
import { supportsDesktopPaneSplits, useIsCompactFormFactor } from "@/constants/layout";
import { useOptionalPaneContext } from "@/panels/pane-context";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey, type WorkspaceTabTarget } from "@/workspace-tabs/model";
import { openWorkspaceTargetBeside } from "@/workspace-tabs/open-beside";

/**
 * Opens a saved page in the workspace's side pane, splitting to the right when there is none
 * yet. Null where that cannot work: outside a workspace tab, such as the full Questions view,
 * and on layouts without split panes.
 */
export function useOpenPreviewInSplit(
  agentId: string | undefined,
): ((version: PreviewVersion) => void) | null {
  const pane = useOptionalPaneContext();
  const compact = useIsCompactFormFactor();
  const splitPanes = useWorkspaceLayoutStore((state) => state.layoutMode === "split-panes");
  const layoutServerId = pane?.layoutWorkspace?.serverId ?? pane?.serverId;
  const layoutWorkspaceId = pane?.layoutWorkspace?.workspaceId ?? pane?.workspaceId;
  const serverId = pane?.serverId;
  const workspaceId = pane?.workspaceId;
  const tabId = pane?.tabId;
  const available =
    !!agentId &&
    !!pane &&
    pane.host !== "sheet" &&
    !compact &&
    splitPanes &&
    supportsDesktopPaneSplits();

  const open = useCallback(
    (version: PreviewVersion) => {
      if (!agentId || !layoutServerId || !layoutWorkspaceId || !serverId || !workspaceId) return;
      const foreign = serverId !== layoutServerId || workspaceId !== layoutWorkspaceId;
      const target: WorkspaceTabTarget = {
        kind: "artifact_preview",
        agentId,
        versionId: version.id,
        title: version.title,
        ...(foreign ? { environment: { serverId, workspaceId } } : {}),
      };
      openWorkspaceTargetBeside({
        workspaceKey: buildWorkspaceTabPersistenceKey({
          serverId: layoutServerId,
          workspaceId: layoutWorkspaceId,
        }),
        target,
        parentTabId: tabId,
      });
    },
    [agentId, layoutServerId, layoutWorkspaceId, serverId, tabId, workspaceId],
  );
  return available ? open : null;
}
