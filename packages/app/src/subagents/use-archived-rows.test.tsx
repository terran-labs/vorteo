/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useProviderSubagentStore } from "./provider-store";
import { useArchivedSubagentRows } from "./use-archived-rows";

type Descriptor = Parameters<
  ReturnType<typeof useProviderSubagentStore.getState>["replaceList"]
>[2][number];

function descriptor(parentAgentId: string, id: string): Descriptor {
  return {
    id,
    parentAgentId,
    provider: "claude",
    title: `Helper ${id}`,
    status: "completed",
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
  } as Descriptor;
}

describe("useArchivedSubagentRows", () => {
  afterEach(() => {
    useProviderSubagentStore.setState({ descriptors: new Map(), hiddenFromTrack: new Set() });
  });

  it("lists archived helpers of the given parents without rendering forever", () => {
    const store = useProviderSubagentStore.getState();
    act(() => {
      store.replaceList("host", "thread-a", [
        descriptor("thread-a", "1"),
        descriptor("thread-a", "2"),
      ]);
      store.replaceList("host", "thread-b", [descriptor("thread-b", "3")]);
      store.hideFromTrack("host", "thread-a", ["1"]);
      store.hideFromTrack("host", "thread-b", ["3"]);
    });
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return useArchivedSubagentRows("host", "thread-a");
    });
    expect(result.current.map((row) => row.id)).toEqual(["1"]);
    expect(renders).toBeLessThan(4);

    // Another thread's helper changing keeps the same rows.
    const before = result.current;
    act(() => store.restoreToTrack("host", "thread-b", ["3"]));
    expect(result.current).toBe(before);

    act(() => store.restoreToTrack("host", "thread-a", ["1"]));
    expect(result.current).toEqual([]);
  });
});
