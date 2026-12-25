// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GraphRunDetail, GraphRunNode } from "@getpaseo/protocol/graph-runs";
import type { SavedGraphClient } from "@/graph-flows/model/host-store";
import { FACTORY_ONE_ISSUE } from "@/graph-flows/model/starters";
import { useSessionStore } from "@/stores/session-store";
import { placeInView } from "./model";
import { useRunDiagram } from "./use-run-diagram";

const getGraph = vi.hoisted(() => vi.fn<SavedGraphClient["getGraph"]>());
vi.mock("@/runtime/host-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime/host-runtime")>()),
  getHostRuntimeStore: () => ({ getClient: () => ({ getGraph }) }),
  useHostRuntimeIsConnected: () => true,
}));

afterEach(() => useSessionStore.setState({ sessions: {} }));

describe("the drawing of a run", () => {
  it("is gone once its flow cannot be read again, whatever was read before", async () => {
    useSessionStore.setState({
      sessions: { host: { serverInfo: { features: { savedGraphs: true } } } },
    } as never);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const open = (runId: string) => {
      const run: GraphRunDetail = {
        runId,
        graphId: FACTORY_ONE_ISSUE.id,
        graphVersion: 1,
        state: "working",
        nodes: [{ id: "0", parentId: null, kind: "step", state: "at-work" }],
      };
      return renderHook(() => useRunDiagram("host", run), { wrapper });
    };
    const answer = { requestId: "", graphId: FACTORY_ONE_ISSUE.id, versions: [1], code: null };

    getGraph.mockResolvedValueOnce({ ...answer, graph: FACTORY_ONE_ISSUE, error: null });
    const first = open("first");
    await vi.waitFor(() => expect(first.result.current).not.toBeNull());
    first.unmount();

    getGraph.mockResolvedValueOnce({ ...answer, graph: null, error: "Unreadable" });
    const second = open("second");
    await vi.waitFor(() => expect(second.result.current).toBeNull());
    expect(getGraph).toHaveBeenCalledTimes(2);
  });
});

describe("what a run's drawing opens on", () => {
  const done = (id: string, kind = "step"): GraphRunNode => ({
    id,
    parentId: null,
    kind,
    state: "done",
  });
  const later = [1, 2, 3, 4].map((entry) => done(`0.e:${entry}.0`));

  it.each<[string, GraphRunNode[], string]>([
    [
      "a failed step that waits for You, not a later one that is done",
      [{ ...done("0.e:0.0"), state: "failed", needsInput: true }, ...later],
      "0.e:0.0",
    ],
    [
      "a Repeat that waits for You, not a step at work beside it",
      [
        { ...done("0"), state: "at-work" },
        { id: "1", parentId: null, kind: "repeat", needsInput: true },
        done("1.0"),
      ],
      "1",
    ],
    [
      "the step at work when nothing waits for You",
      [done("0"), { ...done("1"), state: "at-work" }, done("2")],
      "1",
    ],
  ])("is %s", (_name, nodes, place) => {
    expect(placeInView(nodes)).toBe(place);
  });
});
