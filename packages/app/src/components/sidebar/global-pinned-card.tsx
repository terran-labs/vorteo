import { memo, useContext, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { shallow, useShallow } from "zustand/shallow";
import { TaskCardIcon } from "@/agent-stream/task-card-icon";
import type { StatusBadgeVariant } from "@/components/ui/status-badge";
import { PinnedRows } from "@/folders-view/list/pinned-rows";
import { useFoldersOutsideFilter } from "@/folders-view/state/folder-sidebar-provider";
import { treeFolderIdForSpace, type TreeFolder } from "@/folders-view/model/tree-wire";
import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import { usePinnedSidebarThreads, type PinnedSidebarThread } from "@/hooks/use-sidebar-thread-pins";
import { useSidebarFolderStore } from "@/sidebar-folders/store";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { GlobalCard, useIsGlobalSectionExpanded } from "./global-card-shell";
import { foldersBesideWorkspaces } from "./pinned-groups";
import { PinnedGroups } from "./pinned-rows";
import { useOptionalSidebarModel } from "./sidebar-model";
import { SidebarInsetContext, SidebarSectionRule } from "./sidebar-separator";

const HEADING_ICON = <TaskCardIcon kind="pin" sidebar />;
const EMPTY_WORKSPACE_ENTRIES: ReadonlyMap<string, SidebarWorkspaceEntry> = new Map();

function usePinnedSidebarFolders(): TreeFolder[] {
  const { treeFolders, treePinned, treeArchived } = useSidebarFolderStore(
    useShallow((state) => ({
      treeFolders: state.treeFolders,
      treePinned: state.treePinned,
      treeArchived: state.treeArchived,
    })),
  );
  const outsideFilter = useFoldersOutsideFilter();
  return useMemo(() => {
    if (!treeFolders || !treePinned) return [];
    const items: TreeFolder[] = [];
    for (const folder of Object.values(treeFolders)) {
      if (treePinned[folder.id] !== true) continue;
      if (treeArchived?.[folder.id] || outsideFilter.has(folder.id)) continue;
      items.push(folder);
    }
    items.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    return items;
  }, [outsideFilter, treeArchived, treeFolders, treePinned]);
}

export interface GlobalPinnedItems {
  folders: readonly TreeFolder[];
  workspaces: readonly SidebarWorkspaceEntry[];
  threads: readonly PinnedSidebarThread[];
  count: number;
  state: StatusBadgeVariant | null;
}

function summarizePinnedState(
  threads: readonly PinnedSidebarThread[],
  workspaces: readonly SidebarWorkspaceEntry[],
): StatusBadgeVariant | null {
  let hasWarning = false;
  let hasRunning = false;
  for (const thread of threads) {
    if (thread.state === "failed") return "error";
    if (
      thread.openQuestions > 0 ||
      thread.state === "needs_input" ||
      thread.state === "attention" ||
      thread.state === "stalled"
    ) {
      hasWarning = true;
    } else if (thread.state === "running") {
      hasRunning = true;
    }
  }
  for (const workspace of workspaces) {
    if (workspace.statusBucket === "failed") return "error";
    if (workspace.statusBucket === "needs_input" || workspace.statusBucket === "attention") {
      hasWarning = true;
    } else if (workspace.statusBucket === "running") {
      hasRunning = true;
    }
  }
  if (hasWarning) return "warning";
  if (hasRunning) return "success";
  return null;
}

/** Shared projection of pinned folders, workspaces, and threads for the card and collapsed rail. */
export function useGlobalPinnedItems(aboveList?: boolean): GlobalPinnedItems {
  const sidebarModel = useOptionalSidebarModel();
  const workspaceEntriesByKey = sidebarModel?.workspaceEntriesByKey ?? EMPTY_WORKSPACE_ENTRIES;
  const pinnedThreads = usePinnedSidebarThreads(workspaceEntriesByKey);
  const pinnedFolders = usePinnedSidebarFolders();
  const pinnedChats = sidebarModel?.pinnedGroups.pinnedChats;
  return useMemo(() => {
    const entries = (pinnedChats ?? []).flatMap(
      (chat) => workspaceEntriesByKey.get(chat.workspaceKey) ?? [],
    );
    const beside = foldersBesideWorkspaces(pinnedFolders, entries);
    const listedWorkspaces = aboveList
      ? entries
      : (() => {
          // A flat list leaves out a workspace that a pinned thread of it speaks for, unless the
          // workspace also speaks for its own pinned folder.
          const withPinnedThread = new Set(pinnedThreads.map((thread) => thread.workspaceKey));
          const folderIds = new Set(pinnedFolders.map((folder) => folder.id));
          return entries.filter(
            ({ serverId, workspaceId, workspaceKey }) =>
              !withPinnedThread.has(workspaceKey) ||
              folderIds.has(treeFolderIdForSpace(serverId, workspaceId)),
          );
        })();
    const count = beside.length + listedWorkspaces.length + pinnedThreads.length;
    return {
      folders: beside,
      workspaces: listedWorkspaces,
      threads: pinnedThreads,
      count,
      state: count > 0 ? summarizePinnedState(pinnedThreads, listedWorkspaces) : null,
    };
  }, [aboveList, pinnedChats, pinnedFolders, pinnedThreads, workspaceEntriesByKey]);
}

/**
 * Expandable and collapsible Pinned section: in the top global block of a floating sidebar,
 * alongside Live previews and Open questions, where its rows are the list's own (`PinnedRows`), or
 * above the folder list in a docked one, where the pins stand under their places (`PinnedGroups`)
 * and a rule parts them from the folders.
 */
export function GlobalPinnedCard({
  onBeforeNavigate,
  aboveList,
}: {
  onBeforeNavigate?: () => void;
  /** Stands above a docked frame's list, instead of with the global cards. */
  aboveList?: boolean;
}) {
  const { folders, workspaces, threads } = useGlobalPinnedItems(aboveList);
  return (
    <PinnedCard
      threads={threads}
      folders={folders}
      workspaces={workspaces}
      onBeforeNavigate={onBeforeNavigate}
      aboveList={aboveList}
    />
  );
}

interface PinnedCardProps {
  threads: readonly PinnedSidebarThread[];
  folders: readonly TreeFolder[];
  workspaces: readonly SidebarWorkspaceEntry[];
  onBeforeNavigate?: () => void;
  aboveList?: boolean;
}

/** The sidebar's model changes with every thread; the card redraws only when a pin does. */
function samePins(left: PinnedCardProps, right: PinnedCardProps): boolean {
  return (
    left.threads === right.threads &&
    shallow(left.folders, right.folders) &&
    shallow(left.workspaces, right.workspaces) &&
    left.onBeforeNavigate === right.onBeforeNavigate &&
    left.aboveList === right.aboveList
  );
}

const PinnedCard = memo(function PinnedCard({
  threads,
  folders,
  workspaces,
  onBeforeNavigate,
  aboveList,
}: PinnedCardProps) {
  const { t } = useTranslation();
  const sidebarInset = useContext(SidebarInsetContext);
  const previewsExpanded = useIsGlobalSectionExpanded("globalPreviews");
  const listStyle = useMemo(
    () => [styles.list, inlineUnistylesStyle({ paddingHorizontal: sidebarInset })],
    [sidebarInset],
  );

  const count = folders.length + workspaces.length + threads.length;
  if (count === 0) return null;

  const title = t("sidebar.pinned.title");
  const Rows = aboveList ? PinnedGroups : PinnedRows;
  return (
    <>
      <GlobalCard
        kind="globalPinned"
        title={title}
        icon={HEADING_ICON}
        count={count}
        countLabel={`${count} pinned ${count === 1 ? "item" : "items"}`}
        hideCount
        gridStackable={!aboveList && !previewsExpanded}
        testID="global-pinned-card"
      >
        <View style={listStyle} testID="global-pinned-list">
          <Rows
            folders={folders}
            workspaces={workspaces}
            threads={threads}
            onBeforeNavigate={onBeforeNavigate}
          />
        </View>
      </GlobalCard>
      {aboveList ? <SidebarSectionRule testID="global-pinned-end-rule" /> : null}
    </>
  );
}, samePins);

const styles = StyleSheet.create((theme) => ({
  list: {
    paddingVertical: theme.spacing[0.5],
  },
}));
