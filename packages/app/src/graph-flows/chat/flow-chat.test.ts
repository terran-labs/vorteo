import { describe, expect, it } from "vitest";
import { STARTER_FLOWS } from "@/graph-flows/model/starters";
import { latestFlowSource, readProposal } from "./proposal";
import { isOwnersThread, type ThreadFacts } from "./thread-check";

const own: ThreadFacts = { id: "remembered", workspaceId: "wks", archivedAt: null, labels: {} };

describe("a flow's chat reopens only the thread the owner's app started", () => {
  it("reopens the remembered thread", () => {
    expect(isOwnersThread(own, "remembered")).toBe(true);
  });

  it.each<[string, ThreadFacts | null]>([
    [
      "another thread that carries the flow's label",
      { ...own, id: "other", labels: { "vorteo.flow-chat": "flow" } },
    ],
    ["a thread an agent created", { ...own, createdByAgentId: "agent" }],
    [
      "a thread with a parent on another Host",
      { ...own, labels: { "paseo.parent-agent-id": "agent", "paseo.parent-server-id": "srv" } },
    ],
    ["an archived thread", { ...own, archivedAt: "2026-12-24T00:00:00.000Z" }],
    ["a thread that is gone", null],
  ])("does not reopen %s", (_name, thread) => {
    expect(isOwnersThread(thread, "remembered")).toBe(false);
  });
});

describe("a proposal is read from untrusted text", () => {
  const flow = STARTER_FLOWS[0]!;
  const nested = (levels: number) =>
    `${'{"kind":"repeat","tryLimit":3,"items":['.repeat(levels)}${"]}".repeat(levels)}`;

  it.each<[string, string, "flow" | "unreadable"]>([
    ["a real flow", JSON.stringify(flow), "flow"],
    [
      "a flow of over 200,000 characters",
      JSON.stringify({ ...flow, name: "a".repeat(200_000) }),
      "unreadable",
    ],
    ["1,500 Repeats inside each other", `{"format":1,"items":[${nested(1500)}]}`, "unreadable"],
  ])("reads %s without throwing", (_name, json, kind) => {
    const text = `Here is my change.\n\n<!-- flow ${json} -->`;
    const source = latestFlowSource([
      { kind: "assistant_message", id: "reply", text, timestamp: new Date(0) },
    ]);
    expect(source && readProposal(source, flow.id)?.kind).toBe(kind);
  });
});
