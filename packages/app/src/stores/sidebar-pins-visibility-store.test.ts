import { expect, it } from "vitest";
import type { StateStorage } from "zustand/middleware";
import {
  createSidebarPinsVisibilityStore,
  selectPinsVisible,
  SIDEBAR_PINS_VISIBILITY_STORAGE_KEY,
} from "./sidebar-pins-visibility-store";

function createMemoryStorage(initial: Record<string, string> = {}): StateStorage {
  const entries = new Map(Object.entries(initial));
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
});

it("reads a choice saved before Status had its own", async () => {
  const store = createSidebarPinsVisibilityStore(
    createMemoryStorage({
      [SIDEBAR_PINS_VISIBILITY_STORAGE_KEY]: JSON.stringify({
        version: 1,
        state: { pinsVisible: false },
      }),
    }),
  );
  await store.persist.rehydrate();
  expect(selectPinsVisible(store.getState(), "project")).toBe(false);
  expect(selectPinsVisible(store.getState(), "status")).toBe(false);
});
