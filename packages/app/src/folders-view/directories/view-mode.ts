import type { SidebarStatePatch } from "@getpaseo/protocol/sidebar-state";
import { commitSidebarPatch } from "@/sidebar-state/local";
import { useSidebarSyncStatus } from "@/sidebar-state/use-sidebar-sync";

export type SidebarViewMode = "folders" | "directory" | "recent";

export function readSidebarViewMode(value: string | undefined): SidebarViewMode {
  return value === "directory" || value === "recent" ? value : "folders";
}

interface ViewModePorts {
  /** The sidebar's Host files threads and has sent its state, so it can store the mode. */
  supported: () => boolean;
  commit: (patch: SidebarStatePatch) => void;
}

const livePorts: ViewModePorts = {
  supported() {
    const status = useSidebarSyncStatus.getState();
    return status.threadFoldersSupported && status.hostSnapshotApplied;
  },
  commit: (patch) => commitSidebarPatch(patch),
};

/**
 * Stores the folder sidebar's view. False when nothing is written: a Host that does not file
 * threads cannot store the mode, and the queued write would wait there for good.
 */
export function setSidebarViewMode(
  mode: SidebarViewMode,
  ports: ViewModePorts = livePorts,
): boolean {
  if (!ports.supported()) return false;
  ports.commit({ sidebarViewMode: mode });
  return true;
}
