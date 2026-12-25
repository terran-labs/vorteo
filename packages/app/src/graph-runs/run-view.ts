import { create } from "zustand";
import { persist } from "zustand/middleware";
import { z } from "zod";
import AsyncStorage from "@/storage/app-storage";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";

const RunViewSchema = z.object({ view: z.enum(["flow", "outline"]) });
export type RunView = z.infer<typeof RunViewSchema>["view"];

interface RunViewState {
  view: RunView;
  show: (view: RunView) => void;
}

/** How this device shows the steps of a run whose flow can be drawn. */
export const useRunViewStore = create<RunViewState>()(
  persist((set) => ({ view: "flow", show: (view) => set({ view }) }), {
    name: "graph-runs-view",
    version: 1,
    storage: createValidatedPersistStorage(AsyncStorage, RunViewSchema),
    partialize: ({ view }) => ({ view }),
  }),
);
