import AsyncStorage from "@/storage/app-storage";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { z } from "zod";
import { SidebarFolderSchema, SidebarStateSchema } from "@getpaseo/protocol/sidebar-state";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";

const wire = SidebarStateSchema.shape;

export const SidebarFolderStateSchema = z.object({
  sidebarFolders: z.record(z.string(), SidebarFolderSchema),
  itemFolder: z.record(z.string(), z.string()),
  childOrder: z.record(z.string(), z.array(z.string())),
  collapsedFolders: z.record(z.string(), z.boolean()),
  // Absent until the sidebar's daemon sends them, so a cache written before they existed, and
  // one read by an older app, stay valid without a version step. Each uses the wire's own
  // schema, and a record that fails it is dropped alone instead of costing the whole cache.
  folderPlaces: wire.folderPlaces.catch(undefined).optional(),
  folderPlacesByServer: wire.folderPlacesByServer.catch(undefined).optional(),
  startingPlaces: wire.startingPlaces.catch(undefined).optional(),
  folderForward: wire.folderForward.catch(undefined).optional(),
  // The folder sidebar's own tree, beside the scoped folders above.
  treeFolders: wire.treeFolders.catch(undefined).optional(),
  treeOrder: wire.treeOrder.catch(undefined).optional(),
  treeCollapsed: wire.treeCollapsed.catch(undefined).optional(),
  treePinned: wire.treePinned.catch(undefined).optional(),
  treeArchived: wire.treeArchived.catch(undefined).optional(),
  treeSpots: wire.treeSpots.catch(undefined).optional(),
  treeSetup: wire.treeSetup.catch(undefined).optional(),
  sidebarViewMode: wire.sidebarViewMode.catch(undefined).optional(),
  // The Host's record of the structural edits it applied. Shown as the Host sent it; never sent.
  appliedEdits: wire.appliedEdits.catch(undefined).optional(),
});
export type SidebarFolderState = z.infer<typeof SidebarFolderStateSchema>;

export const EMPTY_SIDEBAR_FOLDER_STATE: SidebarFolderState = {
  sidebarFolders: {},
  itemFolder: {},
  childOrder: {},
  collapsedFolders: {},
};

/** Changes go through `commitSidebarPatch`, which keeps the shared rules in one place. */
export const useSidebarFolderStore = create<SidebarFolderState>()(
  persist(() => EMPTY_SIDEBAR_FOLDER_STATE, {
    name: "sidebar-folders",
    storage: createValidatedPersistStorage(AsyncStorage, SidebarFolderStateSchema),
    version: 1,
  }),
);
