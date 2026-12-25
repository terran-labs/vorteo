import { create } from "zustand";
import { persist } from "zustand/middleware";
import { z } from "zod";
import AsyncStorage from "@/storage/app-storage";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";

const SeenRunsSchema = z.object({ seen: z.array(z.string()) });
/** Old entries make way, so the list never grows without end. */
const MOST_KEPT = 500;

interface SeenRunsState {
  seen: readonly string[];
  markSeen: (key: string) => void;
}

/**
 * The runs that went wrong and whose drawing was opened on this device. A run cannot be archived
 * yet, so without this one failed run would mark its folder as failed for good.
 */
export const useSeenRunsStore = create<SeenRunsState>()(
  persist(
    (set) => ({
      seen: [],
      markSeen: (key) =>
        set((state) =>
          state.seen.includes(key) ? state : { seen: [...state.seen, key].slice(-MOST_KEPT) },
        ),
    }),
    {
      name: "graph-runs-seen",
      version: 1,
      storage: createValidatedPersistStorage(AsyncStorage, SeenRunsSchema),
      partialize: (state) => ({ seen: [...state.seen] }),
    },
  ),
);
