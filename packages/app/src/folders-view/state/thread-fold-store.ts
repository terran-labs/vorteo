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
  setFolded: (threadKey: string, folded: boolean) => void;
  unfold: (threadKeys: readonly string[]) => void;
  foldAll: () => void;
  setFinishedShown: (threadKey: string, shown: boolean) => void;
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
    }),
    {
      name: "folder-thread-opened",
      version: 1,
      storage: createValidatedPersistStorage(AsyncStorage, PersistedThreadFoldSchema),
      partialize: (state) => ({ opened: state.opened }),
    },
  ),
);
