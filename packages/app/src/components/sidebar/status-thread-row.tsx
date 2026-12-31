import { memo, useCallback, useMemo } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useIsDockedChrome } from "@/appearance/shape";
import { useFolderSidebarRequest } from "@/folders-view/list/folder-requests";
import {
  FolderThreadLine,
  type FolderThreadMenuState,
} from "@/folders-view/list/folder-thread-line";
import {
  FolderThreadContextMenuBody,
  FolderThreadMenu,
} from "@/folders-view/list/folder-thread-menu";
import { MoveThreadButton } from "@/folders-view/list/move-thread-button";
import type { ThreadRef } from "@/folders-view/model/tree-wire";
import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import { useThreadPinState } from "@/hooks/use-sidebar-thread-pins";
import { useThreadFoldersSupported } from "@/sidebar-folders/actions";
import type { WorkspaceThreadRow } from "@/utils/workspace-agent-activity";
import { SidebarWorkspaceShortcutBadge } from "./sidebar-workspace-row-content";
import { useOpenThread } from "./thread-outline";

function openMoveDialog(thread: ThreadRef, title: string): void {
  useFolderSidebarRequest.getState().open({ kind: "move-thread", thread, title });
}

interface StatusThreadRowProps {
  thread: WorkspaceThreadRow;
  /** The workspace the thread runs in. */
  workspace: SidebarWorkspaceEntry;
  indentLevel: number;
  /** Set while the keyboard shortcut numbers show. */
  shortcutNumber: number | null;
  onBeforeNavigate?: () => void;
}

/** A thread under its status heading, drawn and acted on as in the folder list. */
export const StatusThreadRow = memo(function StatusThreadRow({
  thread,
  workspace,
  indentLevel,
  shortcutNumber,
  onBeforeNavigate,
}: StatusThreadRowProps) {
  const { serverId, workspaceId, projectViewKey, projectName } = workspace;
  const threadId = thread.agentId;
  const docked = useIsDockedChrome();
  const open = useOpenThread({ serverId, workspaceId });
  const canMoveToFolder = useThreadFoldersSupported();
  const { isPinned } = useThreadPinState(serverId, threadId);
  const actions = useMemo(
    () => ({
      serverId,
      threadId,
      workspace,
      projectKey: projectViewKey,
      projectName,
      canMoveToFolder,
      onMoveToFolder: openMoveDialog,
    }),
    [canMoveToFolder, projectName, projectViewKey, serverId, threadId, workspace],
  );
  const renderMenu = useCallback(
    (title: string, menu: FolderThreadMenuState) => {
      if (!docked) return <FolderThreadMenu {...actions} title={title} {...menu} />;
      // A docked frame shows no ⋮ on a row; its right click and long press offer the same.
      return canMoveToFolder ? (
        <MoveThreadButton
          serverId={serverId}
          threadId={threadId}
          title={title}
          onMove={openMoveDialog}
        />
      ) : null;
    },
    [actions, canMoveToFolder, docked, serverId, threadId],
  );
  const renderContextMenu = useCallback(
    (title: string) => ({
      width: 260,
      content: <FolderThreadContextMenuBody {...actions} title={title} />,
    }),
    [actions],
  );
  return (
    <View testID={`sidebar-status-thread-${serverId}:${threadId}`}>
      <FolderThreadLine
        serverId={serverId}
        workspaceId={workspaceId}
        open={open}
        row={thread}
        pinned={isPinned}
        indentLevel={indentLevel}
        nested={false}
        placeKey={projectViewKey}
        placeName={projectName}
        workspace={workspace}
        onBeforeNavigate={onBeforeNavigate}
        renderMenu={renderMenu}
        renderContextMenu={renderContextMenu}
      />
      {shortcutNumber === null ? null : (
        <View style={styles.shortcut}>
          <SidebarWorkspaceShortcutBadge number={shortcutNumber} />
        </View>
      )}
    </View>
  );
});

const styles = StyleSheet.create(() => ({
  // The number stands in for the row's last mark while the shortcut key is held.
  shortcut: {
    position: "absolute",
    top: 0,
    bottom: 0,
    right: 0,
    justifyContent: "center",
    pointerEvents: "none",
  },
}));
