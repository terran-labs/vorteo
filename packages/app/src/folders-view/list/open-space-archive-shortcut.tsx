import { useSidebarModel } from "@/components/sidebar/sidebar-model";
import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import { useKeyboardActionHandler } from "@/hooks/use-keyboard-action-handler";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { useWorkspaceMenuActions } from "@/workspace/use-workspace-menu-actions";

const NO_PIN = () => {};

/**
 * The archive shortcut for the open Space while the sidebar lists threads, in folders or by status.
 * Today's workspace rows hold it otherwise. It archives as the Space folder's
 * menu does, through the row's own `useWorkspaceMenuActions`, so the confirmation is the same.
 */
export function OpenSpaceArchiveShortcut() {
  const selection = useActiveWorkspaceSelection();
  const { allWorkspaceEntriesByKey } = useSidebarModel();
  if (!selection) return null;
  let open: SidebarWorkspaceEntry | undefined;
  for (const entry of allWorkspaceEntriesByKey.values()) {
    if (entry.serverId === selection.serverId && entry.workspaceId === selection.workspaceId) {
      open = entry;
      break;
    }
  }
  return open ? <SpaceArchiveShortcut key={open.workspaceKey} space={open} /> : null;
}

function SpaceArchiveShortcut({ space }: { space: SidebarWorkspaceEntry }) {
  const actions = useWorkspaceMenuActions({
    workspace: space,
    selected: true,
    canPin: false,
    onToggleWorkspacePin: NO_PIN,
  });
  useKeyboardActionHandler({
    handlerId: `folder-sidebar-archive-${space.workspaceKey}`,
    actions: ["workspace.archive"],
    enabled: !actions.isArchiving && !actions.archiveProtected,
    priority: 0,
    handle: () => {
      actions.handleArchive();
      return true;
    },
  });
  return null;
}
