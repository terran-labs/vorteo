import { describe, expect, it } from "vitest";
import { SERVICE_DENIED_OPERATIONS } from "../authorization/service-restrictions.js";
import type { SessionInboundMessage } from "../messages.js";
import {
  PERSON_ALLOWED_OPERATIONS,
  isPlainPersonMessage,
  personInboundTargets,
  personOperationRule,
  requiredPersonCapability,
  satisfiesPersonConstraints,
} from "./person-operations.js";

type InboundOperation = SessionInboundMessage["type"];
type SendAgentMessage = Extract<SessionInboundMessage, { type: "send_agent_message_request" }>;

const plainMessage: SendAgentMessage = {
  type: "send_agent_message_request",
  requestId: "r1",
  agentId: "agent-1",
  text: "please also update the README",
  activeTurnBehavior: "steer",
};

describe("person operations", () => {
  // Widening what a signed-in person may send is a deliberate edit to this list.
  it("lets a person session send exactly the reviewed operations", () => {
    expect([...PERSON_ALLOWED_OPERATIONS].sort()).toEqual([
      "agent.checklist.get.request",
      "agent.timeline.list_prompts.request",
      "agent.timeline.search.request",
      "agent.timeline.set_subscription.request",
      "fetch_agent_request",
      "fetch_agent_timeline_request",
      "fetch_agents_request",
      "fetch_workspaces_request",
      "ping",
      "session.events.set_subscription.request",
      "subscription.release.request",
    ]);
  });

  it("requires a capability for every allowed operation that is not place-free", () => {
    const placeFree: string[] = [];
    for (const operation of PERSON_ALLOWED_OPERATIONS) {
      const type = operation as InboundOperation;
      if (personOperationRule(type).access === "place_free") placeFree.push(operation);
      else expect(requiredPersonCapability(type), operation).not.toBeNull();
    }
    expect(placeFree.sort()).toEqual(["ping", "subscription.release.request"]);
  });

  it("allows no operation that addresses a path, a terminal or a connected host", () => {
    for (const operation of PERSON_ALLOWED_OPERATIONS) {
      // The service deny list is computed by walking each schema for path fields.
      expect(SERVICE_DENIED_OPERATIONS.has(operation), operation).toBe(false);
      expect(operation).not.toMatch(/terminal/);
      expect(operation.startsWith("hosts.")).toBe(false);
    }
  });

  it("refuses each field that makes a message more than plain steering text", () => {
    expect(isPlainPersonMessage(plainMessage)).toBe(true);
    const forbidden: Array<Partial<SendAgentMessage>> = [
      { activeTurnBehavior: "interrupt" },
      { activeTurnBehavior: undefined },
      { text: "  /rewind" },
      { origin: "schedule" as SendAgentMessage["origin"] },
      { sourceAgentId: "agent-2" },
      { sourceAgentServerId: "server-2" },
      { sessionMode: "bypassPermissions" },
      { images: [{ data: "aGk=", mimeType: "image/png" }] },
      { attachments: [{}] as SendAgentMessage["attachments"] },
    ];
    for (const change of forbidden) {
      expect(isPlainPersonMessage({ ...plainMessage, ...change }), JSON.stringify(change)).toBe(
        false,
      );
    }
  });

  it("finds the targets of an allowed message and none for a held one", () => {
    expect(
      personInboundTargets({ type: "fetch_agent_request", requestId: "r1", agentId: "agent-1" }),
    ).toEqual({ kind: "agent", ids: ["agent-1"] });
    expect(
      personInboundTargets({
        type: "agent.timeline.set_subscription.request",
        requestId: "r1",
        agentIds: ["agent-1", "agent-2", "agent-1"],
      }),
    ).toEqual({ kind: "agent", ids: ["agent-1", "agent-2"] });
    expect(
      personInboundTargets({
        type: "agent.timeline.set_subscription.request",
        requestId: "r1",
        agentIds: [],
      }),
    ).toBeNull();
    // Sending waits for the sandbox, and file listing names a cwd, not a workspace.
    expect(personInboundTargets(plainMessage)).toBeNull();
    expect(
      personInboundTargets({
        type: "file_explorer_request",
        requestId: "r1",
        cwd: "/",
        mode: "list",
      }),
    ).toBeNull();
    expect(personOperationRule("file_explorer_request")).toMatchObject({
      capability: "files.read",
      target: "workspace",
      heldFor: "workspace_id",
    });
    expect(personOperationRule("send_agent_message_request")).toMatchObject({
      capability: "thread.send",
      heldFor: "sandbox",
    });
    expect(personOperationRule("cancel_agent_request")).toMatchObject({
      capability: "thread.stop",
      heldFor: "sandbox",
    });
  });

  it("opens the listings only as whole lists the guard answers, and attention events only", () => {
    const list = { type: "fetch_agents_request", requestId: "r1" } as const;
    expect(personInboundTargets(list)).toEqual({ kind: "filtered" });
    for (const operation of ["fetch_agents_request", "fetch_workspaces_request"]) {
      expect(personOperationRule(operation), operation).toMatchObject({ personDirectory: true });
    }
    expect(satisfiesPersonConstraints(list)).toBe(true);
    const narrowed: Array<Partial<Extract<SessionInboundMessage, { type: typeof list.type }>>> = [
      { filter: { labels: { team: "x" } } },
      { page: { limit: 50, cursor: "forged" } },
      { sync: { afterSeq: 4 } },
      { includeBackground: true },
    ];
    for (const change of narrowed) {
      expect(satisfiesPersonConstraints({ ...list, ...change }), JSON.stringify(change)).toBe(
        false,
      );
    }

    const events = { type: "session.events.set_subscription.request", requestId: "r1" } as const;
    expect(satisfiesPersonConstraints({ ...events, events: ["agent_attention_required"] })).toBe(
      true,
    );
    const refused: Array<Partial<Extract<SessionInboundMessage, { type: typeof events.type }>>> = [
      { events: ["agent_attention_required", "agent_permission_request"] },
      { events: ["agent_attention_required"], notifications: true },
      { events: [] },
    ];
    for (const change of refused) {
      expect(
        satisfiesPersonConstraints({ ...events, events: [], ...change }),
        JSON.stringify(change),
      ).toBe(false);
    }
  });

  it("keeps sharing management from every person", () => {
    expect(personOperationRule("sharing.create_invite.request")).toEqual({
      access: "refused",
      reason: "owner_only",
    });
    expect(PERSON_ALLOWED_OPERATIONS.has("sharing.get_overview.request")).toBe(false);
  });

  it("marks every timeline read as passive only and refuses a history retry", () => {
    const passiveOnly = [...PERSON_ALLOWED_OPERATIONS].filter((operation) => {
      const rule = personOperationRule(operation);
      return rule.access === "at_place" && rule.passiveTimelineOnly;
    });
    expect(passiveOnly.sort()).toEqual([
      "agent.timeline.list_prompts.request",
      "agent.timeline.search.request",
      "fetch_agent_timeline_request",
    ]);
    const fetch = { type: "fetch_agent_timeline_request", requestId: "r1", agentId: "agent-1" };
    expect(satisfiesPersonConstraints({ ...fetch, type: "fetch_agent_timeline_request" })).toBe(
      true,
    );
    expect(
      satisfiesPersonConstraints({
        ...fetch,
        type: "fetch_agent_timeline_request",
        retryHistory: true,
      }),
    ).toBe(false);
  });
});
