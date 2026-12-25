// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import AsyncStorage from "@/storage/app-storage";
import type { SavedGraph } from "../model/engine";
import { flowStoreFor, readFlowDraft } from "../model/flow-store";
import { FACTORY_ONE_ISSUE } from "../model/starters";
import { useFlowEditor } from "./use-flow-editor";

const client = new QueryClient();
function Queries({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

/** The editor on a flow saved once, with a change made just now and not stored yet. */
async function changedFlow(id: string) {
  const saved: SavedGraph = { ...FACTORY_ONE_ISSUE, id, version: 1, name: "Saved" };
  const store = flowStoreFor("host");
  await store.save(saved, null);
  const page = renderHook(() => useFlowEditor("host", { newest: saved, draft: null }, saved), {
    wrapper: Queries,
  });
  act(() => page.result.current.change({ ...saved, name: "Mine" }));
  return { page, saved, store, stored: () => readFlowDraft("host", id) };
}

describe("leaving the page just after a change and a Save", () => {
  it("keeps the change when the Save is refused for a newer version", async () => {
    const { page, saved, store, stored } = await changedFlow("refused");
    await store.save({ ...saved, name: "Theirs" }, 1);
    const save = page.result.current.save();
    expect(await act(() => save)).toEqual({ kind: "newer-version", version: 2 });
    expect(await stored()).toBeNull();
    page.unmount();
    await vi.waitFor(async () =>
      expect(await stored()).toMatchObject({ basedOn: 1, graph: { name: "Mine" } }),
    );
  });

  it("keeps the change when the Save fails", async () => {
    const { page, stored } = await changedFlow("failed");
    vi.spyOn(AsyncStorage, "setItem").mockRejectedValueOnce(new Error("full"));
    await act(() => expect(page.result.current.save()).rejects.toThrow("full"));
    page.unmount();
    await vi.waitFor(async () =>
      expect(await stored()).toMatchObject({ basedOn: 1, graph: { name: "Mine" } }),
    );
  });

  it("keeps what was typed while the Save was still on its way", async () => {
    const { page, saved, store, stored } = await changedFlow("later");
    const write = AsyncStorage.setItem.bind(AsyncStorage);
    let open = () => undefined as void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    vi.spyOn(AsyncStorage, "setItem").mockImplementationOnce(async (key, value) => {
      await gate;
      await write(key, value);
    });
    const save = page.result.current.save();
    act(() => page.result.current.change({ ...saved, name: "Mine, newer" }));
    page.unmount();
    open();
    expect(await save).toMatchObject({ kind: "saved", graph: { version: 2, name: "Mine" } });
    expect(await store.versions("later")).toEqual([1, 2]);
    // A draft of the version just saved, so nothing says that somebody else saved meanwhile.
    expect(await stored()).toMatchObject({ basedOn: 2, graph: { name: "Mine, newer" } });
  });

  it("leaves no draft behind when the Save succeeds after the page is gone", async () => {
    const { page, store, stored } = await changedFlow("saved");
    const save = page.result.current.save();
    page.unmount();
    expect(await save).toMatchObject({ kind: "saved", graph: { version: 2 } });
    expect(await store.versions("saved")).toEqual([1, 2]);
    expect(await stored()).toBeNull();
  });
});
