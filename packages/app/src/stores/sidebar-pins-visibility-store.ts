import AsyncStorage from "@/storage/app-storage";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import { z } from "zod";
import { create } from "zustand";
import { persist, type StateStorage } from "zustand/middleware";
import type { SidebarGroupMode } from "./sidebar-view-store";

export const SIDEBAR_PINS_VISIBILITY_STORAGE_KEY = "sidebar-pins-visibility";
const SIDEBAR_PINS_VISIBILITY_STORE_VERSION = 1;

const PersistedSidebarPinsVisibilitySchema = z.strictObject({
  pinsVisible: z.boolean().optional(),
  statusPinsVisible: z.boolean().optional(),
});

interface SidebarPinsVisibilityPersistedState {
  /** Pinned above the folders (and By directory). */
  pinsVisible: boolean;
  /** Pinned above the status list, which starts without it. */
  statusPinsVisible: boolean;
}

interface SidebarPinsVisibilityState extends SidebarPinsVisibilityPersistedState {
  togglePinsVisible: (groupMode: SidebarGroupMode) => void;
}

const DEFAULT_VISIBILITY: SidebarPinsVisibilityPersistedState = {
  pinsVisible: true,
  statusPinsVisible: false,
};

export function selectPinsVisible(
  state: SidebarPinsVisibilityPersistedState,
  groupMode: SidebarGroupMode,
): boolean {
  return groupMode === "status" ? state.statusPinsVisible : state.pinsVisible;
}

function readPinsVisibility(persistedState: unknown): SidebarPinsVisibilityPersistedState {
  const result = PersistedSidebarPinsVisibilitySchema.safeParse(persistedState);
  return { ...DEFAULT_VISIBILITY, ...result.data };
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
        version: SIDEBAR_PINS_VISIBILITY_STORE_VERSION,
        storage: createValidatedPersistStorage(
          backingStorage,
          PersistedSidebarPinsVisibilitySchema,
        ),
        partialize: ({ pinsVisible, statusPinsVisible }) => ({ pinsVisible, statusPinsVisible }),
        migrate: readPinsVisibility,
      },
    ),
  );
}

/** Whether each sidebar view shows Pinned, kept on this device. Hiding Pinned unpins nothing. */
export const useSidebarPinsVisibilityStore = createSidebarPinsVisibilityStore();
