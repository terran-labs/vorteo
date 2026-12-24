import AsyncStorage from "@/storage/app-storage";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { z } from "zod";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";

const PersistedThreadFoldSchema = z.object({ opened: z.record(z.string(), z.literal(true)) });

interface FolderThreadFoldState {
  /** Threads opened over the threads under them, by tree entry. Every other one is folded. */
  opened: Readonly<Record<string, true>>;
  /** Starters whose finished threads are shown. Kept for this run of the app only. */
  finishedShown: Readonly<Record<string, true>>;
  /** Groups under a starter shown in full, by the line that stood for the rest. This run only. */
  groupsShown: Readonly<Record<string, true>>;
  /** The owner's choice of which threads an open starter shows; none is all. This run only. */
  filters: Readonly<Record<string, "needYou" | "working">>;
  setFolded: (threadKey: string, folded: boolean) => void;
  unfold: (threadKeys: readonly string[]) => void;
  foldAll: () => void;
  setFinishedShown: (threadKey: string, shown: boolean) => void;
  setGroupShown: (lineKey: string, shown: boolean) => void;
  setFilter: (threadKey: string, filter: "all" | "needYou" | "working") => void;
}

function withKey(
  record: Readonly<Record<string, true>>,
  key: string,
  present: boolean,
): Readonly<Record<string, true>> {
  if ((record[key] === true) === present) return record;
  const next = { ...record };
  if (present) next[key] = true;
  else delete next[key];
  return next;
}

/**
 * Which threads in the folder sidebar are opened over the threads under them. A thread starts
 * folded, so a coordinator's many threads take one row until the owner asks for them. Local to
 * the device, like sidebar focus: a thread is not a folder, so the shared sidebar state has no
 * place for its fold.
 */
export const useFolderThreadFoldStore = create<FolderThreadFoldState>()(
  persist(
    (set) => ({
      opened: {},
      finishedShown: {},
      groupsShown: {},
      filters: {},
      setFolded: (threadKey, folded) =>
        set((state) => {
          const opened = withKey(state.opened, threadKey, !folded);
          return opened === state.opened ? state : { opened };
        }),
      unfold: (threadKeys) =>
        set((state) => {
          if (threadKeys.every((key) => state.opened[key] === true)) return state;
          const opened = { ...state.opened };
          for (const key of threadKeys) opened[key] = true;
          return { opened };
        }),
      foldAll: () =>
        set((state) => (Object.keys(state.opened).length === 0 ? state : { opened: {} })),
      setFinishedShown: (threadKey, shown) =>
        set((state) => {
          const finishedShown = withKey(state.finishedShown, threadKey, shown);
          return finishedShown === state.finishedShown ? state : { finishedShown };
        }),
      setGroupShown: (lineKey, shown) =>
        set((state) => {
          const groupsShown = withKey(state.groupsShown, lineKey, shown);
          return groupsShown === state.groupsShown ? state : { groupsShown };
        }),
      setFilter: (threadKey, filter) =>
        set((state) => {
          if ((state.filters[threadKey] ?? "all") === filter) return state;
          const filters = { ...state.filters };
          if (filter === "all") delete filters[threadKey];
          else filters[threadKey] = filter;
          return { filters };
        }),
    }),
    {
      name: "folder-thread-opened",
      version: 1,
      storage: createValidatedPersistStorage(AsyncStorage, PersistedThreadFoldSchema),
      partialize: (state) => ({ opened: state.opened }),
    },
  ),
);
