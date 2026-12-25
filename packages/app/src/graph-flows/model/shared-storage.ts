import { isWeb } from "@/constants/platform";
import AsyncStorage from "@/storage/app-storage";
import type { KeyedStorage, Lock } from "./flow-storage";

export const deviceStorage: KeyedStorage = AsyncStorage;

/** One at a time for each name, as a browser's own locks are, but within this tab or app only. */
export function turnsByName(): Lock {
  const last = new Map<string, Promise<unknown>>();
  return (name, work) => {
    const done = (last.get(name) ?? Promise.resolve()).then(work, work);
    last.set(name, done);
    return done;
  };
}

const inTurn = turnsByName();

/**
 * Holds in every tab where the browser has locks, which is on https and on localhost. A page opened
 * over plain http has none, so there two tabs can still write in the same instant. A draft's stamp
 * then catches all but that instant.
 */
export const deviceLock: Lock = async (name, work) => {
  const locks = isWeb && typeof navigator !== "undefined" ? navigator.locks : undefined;
  return locks ? await locks.request(name, work) : inTurn(name, work);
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
