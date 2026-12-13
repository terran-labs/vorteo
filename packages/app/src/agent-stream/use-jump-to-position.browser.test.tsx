import React, { act, useImperativeHandle, forwardRef, type Ref } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { StreamItem } from "@/types/stream";
import type { StreamViewportHandle } from "./strategy";
import {
  openConversationTarget,
  useConversationTarget,
  useConversationTargetStore,
} from "@/open-questions/conversation-target";
import { useApprovalJump } from "./use-approval-jump";
import { useJumpToPosition, type JumpOutcome, type JumpTarget } from "./use-jump-to-position";

const fetchAgentTimeline = vi.fn();
vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({ fetchAgentTimeline }),
}));

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => fetchAgentTimeline.mockReset());

const item = (id: string, seq: number, epoch = "e1") =>
  ({ id, timelineCursor: { epoch, seq } }) as unknown as StreamItem;

// What the jump did, recorded by the harness below.
const scrolled: string[] = [];
const outcomes: JumpOutcome[] = [];
// Only scrollToMessage is used by the jump.
const viewportRef = {
  current: {
    scrollToBottom: () => scrolled.push("end"),
    scrollToMessage: (id: string) => scrolled.push(id),
  } as unknown as StreamViewportHandle,
};
interface HarnessHandle {
  jump: (target: JumpTarget) => void;
  cancelApprovalJump: () => void;
}

const jumpRef = React.createRef<HarnessHandle>();
function recordLanding(id: string) {
  scrolled.push(id);
}
function recordOutcome(outcome: JumpOutcome) {
  outcomes.push(outcome);
}
const TAIL = [item("live", 100), item("live-2", 110)];

interface HarnessProps {
  head: StreamItem[];
}

const Harness = forwardRef(function Harness(props: HarnessProps, ref: Ref<HarnessHandle>) {
  const cancelApprovalJump = useApprovalJump({
    target: useConversationTarget("host", "lead"),
    active: true,
    detached: true,
    lastPermission: undefined,
    viewportRef,
    onLanded: recordLanding,
    onError: () => undefined,
  });
  const { jump } = useJumpToPosition({
    agentId: "lead",
    serverId: "host",
    timelineEpoch: "e1",
    tail: TAIL,
    head: props.head,
    viewportRef,
    onOutcome: recordOutcome,
    onError: () => undefined,
  });
  useImperativeHandle(ref, () => ({ jump, cancelApprovalJump }), [jump, cancelApprovalJump]);
  return null;
});

// #660 review: older history ends at 30 and the live tail starts at 100, so a question asked at
// 42 sits in an unloaded gap. The jump must fetch, wait for the fetched items however slowly they
// render, never match another epoch, and stop when the reader scrolls first.
test("a jump into unloaded history fetches, waits for the render and lands once", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const olderHead = [item("old", 20), item("older-end", 30)];
  const render = (head: StreamItem[]) =>
    act(() => root.render(<Harness ref={jumpRef} head={head} />));

  try {
    let resolveFetch: (page: unknown) => void = () => undefined;
    fetchAgentTimeline.mockReturnValueOnce(new Promise((resolve) => (resolveFetch = resolve)));
    render(olderHead);
    act(() => jumpRef.current!.jump({ epoch: "e1", seq: 42 }));
    expect(fetchAgentTimeline).toHaveBeenCalledTimes(1);
    expect(scrolled).toEqual([]);

    // The fetched window covers 42, but its items render well after the old 2 s grace.
    await act(async () => resolveFetch({ epoch: "e1", entries: [{ seqStart: 35 }] }));
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(outcomes).toEqual([]);
    render([...olderHead, item("asked", 41), item("next", 45)]);
    expect(scrolled).toEqual(["asked"]);
    expect(outcomes).toEqual(["scrolled"]);

    // A position from an earlier epoch never matches an item of this one.
    act(() => jumpRef.current!.jump({ epoch: "e0", seq: 41 }));
    expect(outcomes).toEqual(["scrolled", "missing"]);
    expect(fetchAgentTimeline).toHaveBeenCalledTimes(1);

    // The reader scrolls while older history loads: the jump is cancelled and does not land.
    let resolveSecond: (page: unknown) => void = () => undefined;
    fetchAgentTimeline.mockReturnValueOnce(new Promise((resolve) => (resolveSecond = resolve)));
    act(() => jumpRef.current!.jump({ epoch: "e1", seq: 15 }));
    act(() => {
      window.dispatchEvent(new WheelEvent("wheel", { deltaY: -40 }));
    });
    await act(async () => resolveSecond({ epoch: "e1", entries: [{ seqStart: 5 }] }));
    render([item("early", 14), item("early-next", 16), ...olderHead]);
    expect(scrolled).toEqual(["asked"]);
    expect(outcomes).toEqual(["scrolled", "missing", "cancelled"]);
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

test("a late approval tail cannot replace the question the reader opened next", async () => {
  const root = createRoot(document.createElement("div"));
  const apply = vi.fn();
  const thread = { serverId: "host", agentId: "lead" };
  let release = () => {};
  fetchAgentTimeline.mockImplementationOnce(
    async (_server, _agent, _request, current = () => true) => {
      await new Promise<void>((done) => {
        release = done;
      });
      if (current()) apply();
    },
  );
  scrolled.length = 0;
  try {
    act(() => {
      openConversationTarget(
        { ...thread, kind: "permission", id: "approval", epoch: null, seq: null },
        () => undefined,
      );
      root.render(<Harness ref={jumpRef} head={[]} />);
    });
    expect(fetchAgentTimeline).toHaveBeenCalledTimes(1);
    act(() => {
      openConversationTarget(
        { ...thread, kind: "question", id: "question", epoch: "e1", seq: 100 },
        () => jumpRef.current!.jump({ epoch: "e1", seq: 100 }),
      );
    });
    expect(scrolled).toEqual(["live"]);
    await act(async () => release());
    expect(apply).not.toHaveBeenCalled();
    expect(scrolled).toEqual(["live"]);
  } finally {
    act(() => root.unmount());
    useConversationTargetStore.setState({ target: null, highlight: null });
    scrolled.length = 0;
    outcomes.length = 0;
  }
});

test("a transcript drag invalidates an in-flight approval tail", async () => {
  const root = createRoot(document.createElement("div"));
  const apply = vi.fn();
  let release = () => {};
  fetchAgentTimeline.mockImplementationOnce(
    async (_server, _agent, _request, current = () => true) => {
      await new Promise<void>((done) => {
        release = done;
      });
      if (current()) apply();
    },
  );

  try {
    act(() => {
      openConversationTarget(
        {
          serverId: "host",
          agentId: "lead",
          kind: "permission",
          id: "approval",
          epoch: null,
          seq: null,
        },
        () => undefined,
      );
      root.render(<Harness ref={jumpRef} head={[]} />);
    });
    expect(fetchAgentTimeline).toHaveBeenCalledTimes(1);
    act(() => jumpRef.current!.cancelApprovalJump());
    await act(async () => release());
    expect(apply).not.toHaveBeenCalled();
    expect(scrolled).toEqual([]);
  } finally {
    act(() => root.unmount());
    useConversationTargetStore.setState({ target: null, highlight: null });
  }
});
