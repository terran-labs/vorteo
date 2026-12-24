import { useContext, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useShallow } from "zustand/shallow";
import { TaskCardIcon } from "@/agent-stream/task-card-icon";
import { PinnedRows } from "@/folders-view/list/pinned-rows";
import type { TreeFolder } from "@/folders-view/model/tree-wire";
import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import { usePinnedSidebarThreads } from "@/hooks/use-sidebar-thread-pins";
import { useSidebarFolderStore } from "@/sidebar-folders/store";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { GlobalCard } from "./global-card-shell";
import { useOptionalSidebarModel } from "./sidebar-model";
import { SidebarInsetContext } from "./sidebar-separator";

const HEADING_ICON = <TaskCardIcon kind="pin" size={14} calm />;
const EMPTY_WORKSPACE_ENTRIES: ReadonlyMap<string, SidebarWorkspaceEntry> = new Map();

function usePinnedSidebarFolders(): TreeFolder[] {
  const { treeFolders, treePinned, treeArchived } = useSidebarFolderStore(
    useShallow((state) => ({
      treeFolders: state.treeFolders,
      treePinned: state.treePinned,
      treeArchived: state.treeArchived,
    })),
  );
  return useMemo(() => {
    if (!treeFolders || !treePinned) return [];
    const items: TreeFolder[] = [];
    for (const folder of Object.values(treeFolders)) {
      if (treePinned[folder.id] !== true) continue;
      if (treeArchived?.[folder.id]) continue;
      items.push(folder);
    }
    items.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    return items;
  }, [treeArchived, treeFolders, treePinned]);
}

/**
 * Expandable and collapsible Pinned section rendered in the top global block of the sidebar,
 * directly alongside Live previews and Open questions. Its rows are the list's own (`PinnedRows`).
 */
export function GlobalPinnedCard({ onBeforeNavigate }: { onBeforeNavigate?: () => void }) {
  const { t } = useTranslation();
  const sidebarModel = useOptionalSidebarModel();
  const sidebarInset = useContext(SidebarInsetContext);
  const workspaceEntriesByKey = sidebarModel?.workspaceEntriesByKey ?? EMPTY_WORKSPACE_ENTRIES;
  const pinnedThreads = usePinnedSidebarThreads(workspaceEntriesByKey);
  const pinnedFolders = usePinnedSidebarFolders();
  const pinnedWorkspaces = useMemo(() => {
    const pinnedChats = sidebarModel?.pinnedGroups.pinnedChats ?? [];
    if (pinnedChats.length === 0) return [];
    const pinnedThreadWorkspaceKeys = new Set(pinnedThreads.map((thread) => thread.workspaceKey));
    const entries: SidebarWorkspaceEntry[] = [];
    for (const chat of pinnedChats) {
      const entry = workspaceEntriesByKey.get(chat.workspaceKey);
      if (!entry || pinnedThreadWorkspaceKeys.has(entry.workspaceKey)) continue;
      entries.push(entry);
    }
    return entries;
  }, [pinnedThreads, sidebarModel?.pinnedGroups.pinnedChats, workspaceEntriesByKey]);

  const listStyle = useMemo(
    () => [styles.list, inlineUnistylesStyle({ paddingHorizontal: sidebarInset })],
    [sidebarInset],
  );

  const count = pinnedFolders.length + pinnedWorkspaces.length + pinnedThreads.length;
  if (count === 0) return null;

  const title = t("sidebar.pinned.title");
  return (
    <GlobalCard
      kind="globalPinned"
      title={title}
      icon={HEADING_ICON}
      count={count}
      countLabel={`${count} pinned ${count === 1 ? "item" : "items"}`}
      testID="global-pinned-card"
    >
      <View style={listStyle} testID="global-pinned-list">
        <PinnedRows
          folders={pinnedFolders}
          workspaces={pinnedWorkspaces}
          threads={pinnedThreads}
          onBeforeNavigate={onBeforeNavigate}
        />
      </View>
    </GlobalCard>
  );
}

const styles = StyleSheet.create((theme) => ({
  list: {
    paddingVertical: theme.spacing[0.5],
  },
}));
