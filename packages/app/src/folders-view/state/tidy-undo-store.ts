import {
  SidebarFolderPlaceSchema,
  SidebarFolderServerPlaceSchema,
  SidebarTreeFolderSchema,
} from "@getpaseo/protocol/sidebar-state";
import { z } from "zod";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { TidyUndo, TidyUndoFolder } from "@/folders-view/model/tidy";
import AsyncStorage from "@/storage/app-storage";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";

const StoredTidyUndoSchema = z.object({
  at: z.string(),
  folders: z.array(
    z.object({
      folder: SidebarTreeFolderSchema,
      thread: z.object({ serverId: z.string(), threadId: z.string() }),
      pinned: z.boolean(),
      collapsed: z.boolean(),
      place: SidebarFolderPlaceSchema.nullable(),
      placesByServer: z.record(z.string(), SidebarFolderServerPlaceSchema).optional(),
      before: z.string().nullable().optional(),
      title: z.object({ previous: z.string().nullable(), tidied: z.string() }).nullable(),
    }),
  ),
});
type StoredTidyUndo = z.infer<typeof StoredTidyUndoSchema>;

const TidyUndoStateSchema = z.object({ last: StoredTidyUndoSchema.nullable() });
type TidyUndoState = z.infer<typeof TidyUndoStateSchema>;

/** The last tidy on this device, so a later Settings row can offer to undo it. */
export const useTidyUndoStore = create<TidyUndoState>()(
  persist((): TidyUndoState => ({ last: null }), {
    name: "folder-tidy-undo",
    storage: createValidatedPersistStorage(AsyncStorage, TidyUndoStateSchema),
    version: 1,
  }),
);

export function keepTidyUndo(undo: TidyUndo | null): void {
  useTidyUndoStore.setState({ last: undo === null || undo.folders.length === 0 ? null : undo });
}

function toUndoFolder(stored: StoredTidyUndo["folders"][number]): TidyUndoFolder {
  return {
    folder: stored.folder,
    thread: stored.thread,
    pinned: stored.pinned,
    collapsed: stored.collapsed,
    place: stored.place,
    placesByServer: stored.placesByServer,
    before: stored.before,
    title: stored.title,
  };
}

export function readLastTidyUndo(): TidyUndo | null {
  const { last } = useTidyUndoStore.getState();
  if (last === null) return null;
  return { at: last.at, folders: last.folders.map(toUndoFolder) };
}
