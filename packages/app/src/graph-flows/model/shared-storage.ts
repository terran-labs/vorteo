import { isWeb } from "@/constants/platform";
import AsyncStorage from "@/storage/app-storage";
import type { KeyedStorage, Lock } from "./flow-storage";

export const deviceStorage: KeyedStorage = AsyncStorage;

let last: Promise<unknown> = Promise.resolve();

/** One at a time in this tab, for a device or browser without locks between tabs. */
function inTurn<Result>(work: () => Promise<Result>): Promise<Result> {
  const done = last.then(work, work);
  last = done;
  return done;
}

export const deviceLock: Lock = async (name, work) => {
  const locks = isWeb && typeof navigator !== "undefined" ? navigator.locks : undefined;
  return locks ? await locks.request(name, work) : inTurn(work);
};

/** Tells of every change another tab makes to the stored flows of a Host. */
export function watchOtherTabs(serverId: string, changed: () => void): () => void {
  if (!isWeb || typeof window === "undefined") return () => undefined;
  const root = `graph-flows:${serverId}`;
  const heard = ({ key }: StorageEvent) => {
    // A null key means everything was cleared.
    if (key === null || key === root || key.startsWith(`${root}:`)) changed();
  };
  window.addEventListener("storage", heard);
  return () => window.removeEventListener("storage", heard);
}
