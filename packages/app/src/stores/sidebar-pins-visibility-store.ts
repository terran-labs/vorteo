import AsyncStorage from "@/storage/app-storage";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import { z } from "zod";
import { create } from "zustand";
import { persist, type StateStorage } from "zustand/middleware";
import type { SidebarListMode } from "./sidebar-view-store";

const SIDEBAR_PINS_VISIBILITY_STORAGE_KEY = "sidebar-pins-visibility";

const PersistedSidebarPinsVisibilitySchema = z.strictObject({
  pinsVisible: z.boolean(),
  statusPinsVisible: z.boolean(),
});

interface SidebarPinsVisibilityPersistedState {
  /** Pinned above the folders, By directory and Recent. */
  pinsVisible: boolean;
  /** Pinned above the status list, which starts without it. */
  statusPinsVisible: boolean;
}

interface SidebarPinsVisibilityState extends SidebarPinsVisibilityPersistedState {
  togglePinsVisible: (groupMode: SidebarListMode) => void;
}

const DEFAULT_VISIBILITY: SidebarPinsVisibilityPersistedState = {
  pinsVisible: true,
  statusPinsVisible: false,
};

export function selectPinsVisible(
  state: SidebarPinsVisibilityPersistedState,
  groupMode: SidebarListMode,
): boolean {
  return groupMode === "status" ? state.statusPinsVisible : state.pinsVisible;
}

export function createSidebarPinsVisibilityStore(backingStorage: StateStorage = AsyncStorage) {
  return create<SidebarPinsVisibilityState>()(
    persist(
      (set) => ({
        ...DEFAULT_VISIBILITY,
        togglePinsVisible: (groupMode) =>
          set((state) =>
            groupMode === "status"
              ? { statusPinsVisible: !state.statusPinsVisible }
              : { pinsVisible: !state.pinsVisible },
          ),
      }),
      {
        name: SIDEBAR_PINS_VISIBILITY_STORAGE_KEY,
        storage: createValidatedPersistStorage(
          backingStorage,
          PersistedSidebarPinsVisibilitySchema,
        ),
        partialize: ({ pinsVisible, statusPinsVisible }) => ({ pinsVisible, statusPinsVisible }),
      },
    ),
  );
}

/** Whether each sidebar view shows Pinned, kept on this device. Hiding Pinned unpins nothing. */
export const useSidebarPinsVisibilityStore = createSidebarPinsVisibilityStore();
