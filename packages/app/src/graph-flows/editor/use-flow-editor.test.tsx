// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import AsyncStorage from "@/storage/app-storage";
import type { SavedGraph } from "../model/engine";
import { flowStoreFor, readFlowDraft, writeFlowDraft } from "../model/flow-store";
import type { SavedGraphClient } from "../model/host-store";
import { FACTORY_ONE_ISSUE } from "../model/starters";
import { useSessionStore } from "@/stores/session-store";
import { useFlowEditor } from "./use-flow-editor";
import { useSavedVersions } from "./use-newest-version";

const client = new QueryClient();
function Queries({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const HOME = { serverId: "host", keeper: "device" } as const;
function noHost(): never {
  throw new Error("This device keeps the flows.");
}

/** The editor on a flow saved once, with a change made just now and not stored yet. */
async function changedFlow(id: string) {
  const saved: SavedGraph = { ...FACTORY_ONE_ISSUE, id, version: 1, name: "Saved" };
  const store = flowStoreFor(HOME, noHost);
  await store.save(saved, null);
  const page = renderHook(() => useFlowEditor("host", { newest: saved, draft: null }, saved), {
    wrapper: Queries,
  });
  act(() => page.result.current.change({ ...saved, name: "Mine" }));
  return { page, saved, store, stored: () => readFlowDraft(HOME, id) };
}

afterEach(() => vi.restoreAllMocks());

/** Holds the next write to the device back until `open` is called. */
function holdNextWrite() {
  const write = AsyncStorage.setItem.bind(AsyncStorage);
  let open = () => undefined as void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const held = vi.spyOn(AsyncStorage, "setItem").mockImplementationOnce(async (key, value) => {
    await gate;
    await write(key, value);
  });
  return { held, open: () => open() };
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
    const { open } = holdNextWrite();
    const save = page.result.current.save();
    act(() => page.result.current.change({ ...saved, name: "Mine, newer" }));
    page.unmount();
    open();
    expect(await save).toMatchObject({ kind: "saved", graph: { version: 2, name: "Mine" } });
    expect(await store.versions("later")).toEqual([1, 2]);
    // A draft of the version just saved, so nothing says that somebody else saved meanwhile.
    expect(await stored()).toMatchObject({ basedOn: 2, graph: { name: "Mine, newer" } });
  });

  it("keeps an Undo to what was stored before, made while the Save was on its way", async () => {
    const { page, stored } = await changedFlow("undone");
    const { open } = holdNextWrite();
    const save = page.result.current.save();
    act(() => page.result.current.undo());
    page.unmount();
    open();
    expect(await save).toMatchObject({ kind: "saved", graph: { version: 2, name: "Mine" } });
    expect(await stored()).toMatchObject({ basedOn: 2, graph: { name: "Saved" } });
  });

  it("keeps an Undo made while the change before it was being stored", async () => {
    const { page, stored } = await changedFlow("rewritten");
    const { held, open } = holdNextWrite();
    await vi.waitFor(() => expect(held).toHaveBeenCalled());
    act(() => page.result.current.undo());
    page.unmount();
    open();
    // Every write takes a few turns at most. Back at the saved version, no draft is left.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(held).toHaveBeenCalledTimes(1);
    expect(await stored()).toBeNull();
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

describe("a version saved elsewhere while the page is open", () => {
  it.each([
    ["is shown when nothing is unsaved here", "Saved", "Theirs", true],
    ["is taken up when it says what is on screen", "Theirs", "Theirs", true],
    ["leaves other changes alone", "Mine", "Theirs", false],
  ])("%s", async (_name, onScreen, theirs, taken) => {
    const { page, saved } = await changedFlow(`follow-${onScreen}-${taken}`);
    act(() => page.result.current.change({ ...saved, name: onScreen }));
    act(() => page.result.current.follow({ ...saved, version: 2, name: theirs }));
    expect(page.result.current).toMatchObject({
      graph: { name: taken ? theirs : onScreen },
      basedOn: taken ? 2 : 1,
      changed: !taken,
    });
  });
});

/** The page with the versions it knows of, after a Save that a newer version stood in the way of. */
async function refusedPage(id: string) {
  const { saved, store, stored } = await changedFlow(id);
  await store.save({ ...saved, name: "Theirs" }, 1);
  const page = renderHook(
    () => {
      const editor = useFlowEditor("host", { newest: saved, draft: null }, saved);
      return { editor, versions: useSavedVersions("host", editor) };
    },
    { wrapper: Queries },
  );
  act(() => page.result.current.editor.change({ ...saved, name: "Mine" }));
  const read = AsyncStorage.getItem.bind(AsyncStorage);
  let open = () => undefined as void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  await act(async () => {
    await page.result.current.editor.save();
    // Before the page draws again and asks for the version it was told of.
    vi.spyOn(AsyncStorage, "getItem").mockImplementation((key) => gate.then(() => read(key)));
  });
  return { page, stored, open: () => open() };
}

describe("counting changes from a version that is still being read", () => {
  it("waits for it, and never takes the version before it for what is saved", async () => {
    const { page, stored, open } = await refusedPage("slow");
    expect(page.result.current.versions.newer).toMatchObject({ version: 2, loading: true });
    act(() => page.result.current.editor.rebase(2, null));
    act(() => page.result.current.editor.undo());
    expect(page.result.current.editor).toMatchObject({
      graph: { name: "Saved" },
      basedOn: 2,
      changed: true,
    });
    open();
    // Once it is read, the flow is compared with it, and is still another one.
    await vi.waitFor(() =>
      expect(page.result.current.editor.saved).toMatchObject({ version: 2, name: "Theirs" }),
    );
    expect(page.result.current.editor.changed).toBe(true);
    page.unmount();
    await vi.waitFor(async () =>
      expect(await stored()).toMatchObject({ basedOn: 2, graph: { name: "Saved" } }),
    );
  });

  it("does so too with a draft taken from another tab", async () => {
    const { page, saved, store } = await changedFlow("other-tab");
    await store.save({ ...saved, name: "Theirs" }, 1);
    const other = { basedOn: 2, graph: { ...saved, name: "Other tab" } };
    await writeFlowDraft(HOME, "other-tab", other, null);
    await vi.waitFor(() => expect(page.result.current.elsewhere).not.toBeNull());
    act(() => page.result.current.takeOther());
    act(() => page.result.current.undo());
    act(() => page.result.current.undo());
    expect(page.result.current).toMatchObject({
      graph: { name: "Saved" },
      basedOn: 2,
      changed: true,
    });
  });
});

describe("opening a flow after a Save whose answer was lost", () => {
  it.each([
    ["settles the draft, so that it does not come back with a later version", false],
    ["leaves a draft alone that another tab has changed since", true],
  ])("%s", async (_name, changedElsewhere) => {
    const id = `lost-${changedElsewhere}`;
    const home = { serverId: "host", keeper: "host" } as const;
    useSessionStore.setState({
      sessions: { host: { serverInfo: { features: { savedGraphs: true } } } },
    } as never);
    const first: SavedGraph = { ...FACTORY_ONE_ISSUE, id, version: 1, name: "First" };
    const mine: SavedGraph = { ...first, version: 1, name: "Mine" };
    const versions = [first, { ...mine, version: 2 }];
    const getGraph: SavedGraphClient["getGraph"] = async (graphId) => ({
      requestId: "",
      graphId,
      graph: versions.at(-1),
      versions: versions.map(({ version }) => version),
      code: null,
      error: null,
    });
    const store = flowStoreFor(home, () => ({ getGraph }) as SavedGraphClient);
    const lost = await writeFlowDraft(home, id, { basedOn: 1, graph: mine }, null);
    const opened = await store.open(id);
    const page = renderHook(() => useFlowEditor("host", opened, mine), { wrapper: Queries });
    expect(page.result.current).toMatchObject({ basedOn: 2, changed: false });
    if (changedElsewhere && lost.kind === "written") {
      const newer = { basedOn: 1, graph: { ...mine, name: "Mine, newer" } };
      await writeFlowDraft(home, id, newer, lost.stamp);
    }
    page.unmount();
    // Every write takes a few turns at most.
    await new Promise((resolve) => setTimeout(resolve, 50));
    versions.push({ ...first, version: 3, name: "Theirs" });
    expect(await store.open(id)).toMatchObject({
      newest: { version: 3 },
      draft: changedElsewhere ? { graph: { name: "Mine, newer" } } : null,
    });
    useSessionStore.setState({ sessions: {} });
  });
});
