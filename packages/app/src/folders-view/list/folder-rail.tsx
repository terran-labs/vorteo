import { useMemo, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { RailRule } from "@/components/sidebar/compact-project-rail";
import {
  SidebarRailThreadsPopover,
  type RailThreadsFolderData,
} from "@/components/sidebar/rail-threads-popover";
import type { FolderRailEntry } from "@/folders-view/model/rail";
import type { FolderTreeNode } from "@/folders-view/model/rows";
import type { FolderSidebarThread } from "@/folders-view/state/folder-view-threads";
import { COMPACT_RAIL_MARGIN } from "@/stores/panel-store/state";
import { FolderPreviewProvider, type FolderRailPreviewData } from "./folder-rail-preview";

interface FolderRailProps {
  header: ReactNode;
  footer: ReactNode;
  /** Top-level folder entries; kept for callers that derive roots from `previewData`. */
  entries: readonly FolderRailEntry[];
  /** Names of the places an entry's icon can show, by place key. */
  placeNames: ReadonlyMap<string, string>;
  /** Expands the sidebar and shows the folder there. */
  onSelectFolder: (folderId: string) => void;
  /** Expands the sidebar to show the full Threads list. */
  onExpand?: () => void;
  /** Full top-level folder and thread tree roots for the Threads popover. */
  roots?: readonly FolderTreeNode<FolderSidebarThread>[];
  /** Live folder tree data for the floating Threads popover. */
  previewData?: FolderRailPreviewData;
}

/**
 * The collapsed sidebar for the folder sidebar: instead of listing individual folder icons,
 * draws a single Threads icon that opens a floating popover with the live Threads tree.
 */
export function FolderRail({
  header,
  footer,
  entries,
  onExpand,
  roots,
  previewData,
}: FolderRailProps) {
  const folderData = useMemo<RailThreadsFolderData | undefined>(() => {
    if (!previewData) return undefined;
    const resolvedRoots: readonly FolderTreeNode<FolderSidebarThread>[] =
      roots ??
      entries.flatMap((entry) => {
        const node = previewData.folders.get(entry.folderId);
        return node ? [node] : [];
      });
    return {
      roots: resolvedRoots,
      rollups: previewData.rollups,
      marks: previewData.marks,
      workspaceEntries: previewData.workspaceEntries,
      placeNames: previewData.placeNames,
    };
  }, [entries, previewData, roots]);

  const rail = (
    <View style={styles.rail} testID="folder-rail">
      {header}
      <RailRule testID="folder-rail-top-rule" />
      <View style={styles.body} testID="folder-rail-scroll">
        {folderData ? (
          <SidebarRailThreadsPopover folderData={folderData} onExpand={onExpand} />
        ) : null}
      </View>
      <RailRule hidden testID="folder-rail-bottom-rule" />
      {footer}
    </View>
  );
  return previewData ? (
    <FolderPreviewProvider {...previewData}>{rail}</FolderPreviewProvider>
  ) : (
    rail
  );
}

// The same frame as the project rail, so the collapsed sidebar does not shift between the two.
const styles = StyleSheet.create({
  rail: {
    flex: 1,
    minHeight: 0,
    alignItems: "center",
    paddingHorizontal: COMPACT_RAIL_MARGIN,
    paddingBottom: COMPACT_RAIL_MARGIN,
    gap: 2,
  },
  body: {
    flex: 1,
    width: "100%",
    alignItems: "center",
    paddingTop: 2,
  },
});
