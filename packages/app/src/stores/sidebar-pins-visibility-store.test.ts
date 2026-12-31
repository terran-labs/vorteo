import { expect, it } from "vitest";
import type { StateStorage } from "zustand/middleware";
import {
  createSidebarPinsVisibilityStore,
  selectPinsVisible,
} from "./sidebar-pins-visibility-store";

function createMemoryStorage(): StateStorage {
  const entries = new Map<string, string>();
  return {
    getItem: (name) => entries.get(name) ?? null,
    setItem: (name, value) => {
      entries.set(name, value);
    },
    removeItem: (name) => {
      entries.delete(name);
    },
  };
}

it("starts with Pinned hidden in Status and remembers each view's own choice", async () => {
  const storage = createMemoryStorage();
  const store = createSidebarPinsVisibilityStore(storage);
  await store.persist.rehydrate();
  expect(selectPinsVisible(store.getState(), "project")).toBe(true);
  expect(selectPinsVisible(store.getState(), "status")).toBe(false);

  store.getState().togglePinsVisible("project");
  store.getState().togglePinsVisible("status");

  const restored = createSidebarPinsVisibilityStore(storage);
  await restored.persist.rehydrate();
  expect(selectPinsVisible(restored.getState(), "project")).toBe(false);
  expect(selectPinsVisible(restored.getState(), "status")).toBe(true);
  // Recent shows what the folders show.
  expect(selectPinsVisible(restored.getState(), "recent")).toBe(false);
});
