import {
  SHARE_ROLE_PRESET_CAPABILITIES,
  type Person,
  type ShareGrant,
} from "@getpaseo/protocol/sharing";
import { describe, expect, it } from "vitest";
import type { SessionInboundMessage, SessionOutboundMessage } from "../messages.js";
import {
  PERSON_REQUEST_FAILED,
  PersonSessionGuard,
  accessDeniedReply,
  visibilityRemovals,
} from "./person-session-guard.js";
import { SharingPolicy } from "./policy.js";

const NOW = new Date("2026-12-24T12:00:00.000Z");
const SIGNED_IN = new Date("2026-12-24T10:00:00.000Z");
const EARLIER = "2026-12-24T09:00:00.000Z";
const LATER = "2026-12-24T11:00:00.000Z";
const ANA = "per_0000000000000001";
const BEN = "per_0000000000000002";
const TEAM = "spc_0000000000000001";
const REFUSED = { allowed: false, error: "access_denied" };

/*
 * root
 *  ├── open ── t-open, t-internal   Ana is a viewer here
 *  ├── hidden ── t-hidden           nobody is granted anything
 *  └── TEAM ("Team secret") ── nested ── t-nested
 * Some tests add grants: Ana on nested alone, Ben on TEAM.
 */
const THREADS: Record<string, string> = {
  "t-open": "open",
  "t-internal": "open",
  "t-hidden": "hidden",
  "t-nested": "nested",
};
const SPACE_OF: Record<string, string | null> = { open: null, hidden: null, nested: TEAM };

function viewerAt(personId: string, place: ShareGrant["place"], n: number): ShareGrant {
  return {
    id: `sgr_000000000000000${n}`,
    subject: { kind: "person", id: personId },
    place,
    capabilities: [...SHARE_ROLE_PRESET_CAPABILITIES.viewer],
    preset: null,
    issuerPrincipalId: "owner",
    createdAt: EARLIER,
    expiresAt: null,
  };
}

interface World {
  grants: ShareGrant[];
  person: Person;
}

function world(): World {
  return {
    grants: [viewerAt(ANA, { kind: "workspace", id: "open" }, 1)],
    person: {
      id: ANA,
      displayName: "Ana",
      avatarUrl: null,
      identities: [],
      createdAt: EARLIER,
      disabledAt: null,
      signInsEndedAt: null,
    },
  };
}

function policyOf(state: World): SharingPolicy {
  const persons = [state.person, { ...state.person, id: BEN, displayName: "Ben" }];
  return new SharingPolicy({
    snapshot: {
      spaces: [
        {
          id: TEAM,
          name: "Team secret",
          parentSpaceId: null,
          createdAt: EARLIER,
          updatedAt: EARLIER,
          archivedAt: null,
        },
      ],
      placements: Object.entries(SPACE_OF).map(([workspaceId, spaceId]) => ({
        workspaceId,
        spaceId,
        execution: { mode: "unset" },
        updatedAt: EARLIER,
      })),
      privateMarks: [],
      grants: state.grants,
      groups: [],
      persons,
    },
    workspaceOfThread: (threadId) => THREADS[threadId] ?? null,
    parentOfThing: () => null,
    readySandboxTargets: new Set(),
    now: NOW,
  });
}

function guardOf(state: World, personId: string = ANA): PersonSessionGuard {
  return new PersonSessionGuard({
    personId,
    signedInAt: SIGNED_IN,
    // Rebuilt on every call, as the wiring must: the guard never keeps a policy.
    current: () => ({
      persons: [{ ...state.person, id: personId }],
      policy: policyOf(state),
    }),
  });
}

/** What the installation-wide handlers produce: every thread, with the owner's details. */
const ownerThread = (id: string, extra: object = {}) => ({
  agent: {
    id,
    title: `Thread ${id}`,
    status: "idle",
    workspaceId: THREADS[id],
    provider: "claude-owner-account",
    cwd: "/Users/owner/repo",
    labels: { team: "payroll" },
    futureSecret: "/Users/owner/later",
    ...extra,
  },
  project: { projectKey: "/Users/owner/repo", projectName: "Owner Project" },
  syncSeq: 41,
});

const allThreads = {
  type: "fetch_agents_response",
  payload: {
    requestId: "r1",
    entries: [
      ownerThread("t-open"),
      ownerThread("t-internal", { internal: true }),
      ownerThread("t-hidden"),
      ownerThread("t-nested"),
    ],
    pageInfo: { nextCursor: "cursor-naming-t-hidden", prevCursor: null, hasMore: true },
    sync: { generation: "g1", headSeq: 900, mode: "snapshot", removals: [] },
  },
} as unknown as SessionOutboundMessage;

const allWorkspaces = {
  type: "fetch_workspaces_response",
  payload: {
    requestId: "r1",
    entries: Object.keys(SPACE_OF).map((id) => ({
      id,
      name: `Workspace ${id}`,
      status: "done",
      activityAt: EARLIER,
      projectId: "/Users/owner/repo",
      projectDisplayName: "Owner Project",
      projectRootPath: "/Users/owner/repo",
      gitRuntime: { remoteUrl: "git@example.com:owner/private.git" },
      futureSecret: "/Users/owner/later",
    })),
    emptyProjects: [{ projectId: "/Users/owner/other" }],
    pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
  },
} as unknown as SessionOutboundMessage;

const OWNER_ONLY_TEXT = [
  "/Users/owner",
  "claude-owner-account",
  "payroll",
  "futureSecret",
  "Owner Project",
  "private.git",
  "cursor-naming",
  "Team secret",
  TEAM,
  "t-hidden",
  "t-internal",
];

interface ListedEntry {
  id?: string;
  projectId?: string;
  agent?: { id: string };
}

interface Listed {
  entries: ListedEntry[];
  emptyProjects?: unknown[];
}

const listed = (message: SessionOutboundMessage | null): Listed =>
  (message as unknown as { payload: Listed }).payload;

const idsOf = (message: SessionOutboundMessage | null) =>
  listed(message).entries.map((entry) => entry.agent?.id ?? entry.id);

const fetchAgent = (agentId: string): SessionInboundMessage => ({
  type: "fetch_agent_request",
  requestId: "r1",
  agentId,
});

const streamOf = (agentId: string, event: object) =>
  ({
    type: "agent_stream",
    payload: { agentId, timestamp: LATER, event },
  }) as SessionOutboundMessage;

describe("person session guard", () => {
  it("allows a read at a readable thread and reports the timeline requirement", () => {
    const guard = guardOf(world());
    expect(guard.checkInbound(fetchAgent("t-open"))).toEqual({
      allowed: true,
      passiveTimelineOnly: false,
      personDirectory: false,
    });
    expect(guard.checkInbound({ type: "fetch_agents_request", requestId: "r1" })).toEqual({
      allowed: true,
      passiveTimelineOnly: false,
      personDirectory: true,
    });
    expect(
      guard.checkInbound({
        type: "fetch_agent_timeline_request",
        requestId: "r1",
        agentId: "t-open",
      }),
    ).toEqual({ allowed: true, passiveTimelineOnly: true, personDirectory: false });
  });

  it("gives one refusal for missing, unreadable, forbidden, held and unknown requests", () => {
    const guard = guardOf(world());
    const refused: Array<[string, unknown]> = [
      ["missing thread", fetchAgent("t-nowhere")],
      ["unreadable thread", fetchAgent("t-hidden")],
      ["prefix of a readable thread", fetchAgent("t-op")],
      [
        "owner-only operation",
        { type: "delete_agent_request", requestId: "r1", agentId: "t-open" },
      ],
      [
        "listing narrowed by a hidden field",
        { type: "fetch_agents_request", requestId: "r1", filter: { labels: { team: "payroll" } } },
      ],
      [
        "one unreadable thread in a list",
        {
          type: "agent.timeline.set_subscription.request",
          requestId: "r1",
          agentIds: ["t-open", "t-hidden"],
        },
      ],
      [
        "history reload through the provider",
        {
          type: "fetch_agent_timeline_request",
          requestId: "r1",
          agentId: "t-open",
          retryHistory: true,
        },
      ],
      ["unknown type", { type: "sharing.future.request", requestId: "r1" }],
      ["inherited object key", { type: "constructor", requestId: "r1" }],
    ];
    for (const [name, message] of refused) {
      expect(guard.checkInbound(message as SessionInboundMessage), name).toEqual(REFUSED);
    }
    // The answer on the wire is the same too, apart from echoing the request.
    expect(accessDeniedReply(fetchAgent("t-nowhere"))).toEqual(
      accessDeniedReply(fetchAgent("t-hidden")),
    );
  });

  it("applies a revoked grant to the next message in both directions", () => {
    const state = world();
    const guard = guardOf(state);
    const output = streamOf("t-open", { type: "turn_started", provider: "claude" });
    expect(guard.checkInbound(fetchAgent("t-open")).allowed).toBe(true);
    expect(guard.projectOutbound(output)).not.toBeNull();

    state.grants = [];

    expect(guard.checkInbound(fetchAgent("t-open"))).toEqual(REFUSED);
    expect(guard.projectOutbound(output)).toBeNull();
  });

  it("refuses everything for a disabled person and after sign-ins are ended", () => {
    const pong = {
      type: "pong",
      payload: { requestId: "r1", serverReceivedAt: 1, serverSentAt: 1 },
    } as SessionOutboundMessage;
    const changes: Array<Partial<Person>> = [{ disabledAt: LATER }, { signInsEndedAt: LATER }];
    for (const change of changes) {
      const state = world();
      const guard = guardOf(state);
      expect(guard.checkInbound({ type: "ping", requestId: "r1" }).allowed).toBe(true);
      state.person = { ...state.person, ...change };
      expect(guard.checkInbound({ type: "ping", requestId: "r1" })).toEqual(REFUSED);
      expect(guard.projectOutbound(pong)).toBeNull();
    }
    // Sign-ins ended before this session began do not close it.
    const earlier = world();
    earlier.person = { ...earlier.person, signInsEndedAt: EARLIER };
    expect(guardOf(earlier).checkInbound({ type: "ping", requestId: "r1" }).allowed).toBe(true);
  });

  it("drops an outbound message when any thread it names is unreadable", () => {
    const guard = guardOf(world());
    const subscribed = (agentIds: string[]): SessionOutboundMessage => ({
      type: "agent.timeline.set_subscription.response",
      payload: { requestId: "r1", agentIds },
    });
    expect(guard.projectOutbound(subscribed(["t-open"]))).toEqual(subscribed(["t-open"]));
    expect(guard.projectOutbound(subscribed(["t-open", "t-hidden"]))).toBeNull();
  });

  it("replaces handler errors and drops unbuilt, unknown and owner-only messages", () => {
    const guard = guardOf(world());
    expect(
      guard.projectOutbound({
        type: "rpc_error",
        payload: {
          requestId: "r7",
          requestType: "fetch_agent_request",
          error: "ENOENT: /Users/owner/.paseo/agents/t-open.json",
          code: "handler_error",
        },
      }),
    ).toEqual({
      type: "rpc_error",
      payload: { requestId: "r7", error: PERSON_REQUEST_FAILED, code: PERSON_REQUEST_FAILED },
    });

    const dropped: Array<[string, object]> = [
      ["daemon status", { type: "status", payload: { status: "server_info" } }],
      ["unknown type", { type: "sharing.future.event", payload: { agentId: "t-open" } }],
      ["inherited object key", { type: "constructor", payload: {} }],
      [
        "approval request",
        streamOf("t-open", {
          type: "permission_requested",
          provider: "claude",
          request: { id: "p1", provider: "claude", name: "Bash", kind: "tool" },
        }),
      ],
    ];
    for (const [name, message] of dropped) {
      expect(guard.projectOutbound(message as SessionOutboundMessage), name).toBeNull();
    }
  });

  it("strips approval text from attention events and Host paths from snapshots", () => {
    const guard = guardOf(world());
    const attention = guard.projectOutbound(
      streamOf("t-open", {
        type: "attention_required",
        provider: "claude",
        reason: "permission",
        timestamp: LATER,
        shouldNotify: true,
        notification: { title: "Approve", body: "rm -rf /Users/owner", data: {} },
      }),
    );
    expect(attention).toMatchObject({ payload: { event: { shouldNotify: false } } });
    expect(JSON.stringify(attention)).not.toContain("/Users/owner");

    const fetched = guard.projectOutbound({
      type: "fetch_agent_response",
      payload: {
        requestId: "r1",
        agent: { id: "t-open", cwd: "/Users/owner/repo", title: "Thread" },
        project: { projectKey: "/Users/owner/repo" },
        error: null,
      },
    } as unknown as SessionOutboundMessage);
    expect(fetched).toMatchObject({
      payload: { agent: { id: "t-open", title: "Thread", cwd: "" } },
    });
    expect(JSON.stringify(fetched)).not.toContain("/Users/owner");
  });

  it("rebuilds stream events without provider, usage, session or error details", () => {
    const guard = guardOf(world());
    const completed = guard.projectOutbound({
      type: "agent_stream",
      payload: {
        agentId: "t-open",
        timestamp: LATER,
        seq: 7,
        futureSecret: "/Users/owner/later",
        event: {
          type: "turn_completed",
          provider: "claude-owner-account",
          turnId: "turn-1",
          usage: { inputTokens: 10, totalCostUsd: 4.2 },
        },
      },
    } as unknown as SessionOutboundMessage);
    expect(completed).toEqual({
      type: "agent_stream",
      payload: {
        agentId: "t-open",
        timestamp: LATER,
        seq: 7,
        event: { type: "turn_completed", provider: "shared", turnId: "turn-1" },
      },
    });
    // The wiring asks again about what the guard already projected.
    expect(guard.projectOutbound(completed as SessionOutboundMessage)).toEqual(completed);

    const failed = guard.projectOutbound(
      streamOf("t-open", {
        type: "turn_failed",
        provider: "claude-owner-account",
        error: "spawn /Users/owner/bin/claude ENOENT",
        code: "usage_limit",
        diagnostic: "stderr: /Users/owner/.claude/credentials",
      }),
    );
    expect(failed).toMatchObject({ payload: { event: { error: PERSON_REQUEST_FAILED } } });
    const sent = JSON.stringify(failed);
    for (const text of ["/Users/owner", "claude-owner-account", "usage_limit"]) {
      expect(sent, text).not.toContain(text);
    }

    // Timeline items are rebuilt too: only the shared content leaves.
    const items = [
      { type: "assistant_message", text: "hello", model: "owner-model-9" },
      {
        type: "tool_call",
        callId: "c1",
        name: "Bash",
        status: "failed",
        error: { stderr: "/Users/owner/.claude/credentials" },
        detail: { type: "shell", command: "ls" },
        metadata: { account: "claude-owner-account" },
      },
      {
        type: "todo",
        items: [
          { text: "Ship", completed: false, owner: "owner-thread", metadata: { k: "v-secret" } },
        ],
      },
      { type: "error", message: "limit reached for claude-owner-account" },
      {
        type: "tool_call",
        callId: "c2",
        name: "Setup",
        status: "completed",
        error: null,
        detail: {
          type: "worktree_setup",
          worktreePath: "/Users/owner/wt",
          branchName: "feat/x",
          log: "token v-secret",
          commands: [
            {
              index: 0,
              command: "npm ci",
              cwd: "/Users/owner/wt",
              log: "",
              status: "completed",
              exitCode: 0,
            },
          ],
        },
      },
      {
        type: "tool_call",
        callId: "c3",
        name: "mcp__x",
        status: "completed",
        error: null,
        detail: { type: "unknown", input: { key: "v-secret" }, output: "/Users/owner/out" },
      },
      {
        type: "tool_call",
        callId: "c5",
        name: "mcp__y",
        status: "completed",
        error: null,
        detail: { type: "plain_text", label: "Result", text: "token v-secret" },
      },
      {
        type: "tool_call",
        callId: "c4",
        name: "Task",
        status: "running",
        error: null,
        detail: { type: "sub_agent", description: "look", childSessionId: "owner-thread-session" },
      },
      {
        type: "profile_switch",
        switchId: "s1",
        reason: "quota",
        from: { provider: "claude-owner-account", profileName: "Owner Max" },
        to: { provider: "claude-owner-account-2" },
        carriedContextChars: 10,
      },
      {
        type: "plugin",
        id: "p1",
        pluginId: "owner.plugin",
        kind: "k",
        version: 1,
        data: { s: "v-secret" },
      },
    ];
    for (const item of items) {
      const once = guard.projectOutbound(
        streamOf("t-open", { type: "timeline", provider: "claude-owner-account", item }),
      );
      const text = JSON.stringify(once);
      for (const hidden of [
        "owner-model-9",
        "/Users/owner",
        "claude-owner-account",
        "owner-thread",
        "v-secret",
        "Owner Max",
        "owner.plugin",
        "quota",
      ]) {
        expect(text, `${item.type}: ${hidden}`).not.toContain(hidden);
      }
      expect(guard.projectOutbound(once as SessionOutboundMessage)).toEqual(once);
    }
    const shown = JSON.stringify(
      guard.projectOutbound(
        streamOf("t-open", { type: "timeline", provider: "x", item: items[1] }),
      ),
    );
    expect(shown).toContain('"command":"ls"');

    const started = streamOf("t-open", {
      type: "thread_started",
      provider: "claude-owner-account",
      sessionId: "provider-session-1",
    });
    expect(guard.projectOutbound(started)).toBeNull();
  });

  it("lists a thread shared on its own without naming its workspace", () => {
    const state = world();
    state.grants.push(viewerAt(ANA, { kind: "thread", id: "t-hidden" }, 2));
    const guard = guardOf(state);
    const threads = listed(guard.projectOutbound(allThreads)).entries as Array<{
      agent: { id: string; workspaceId?: string };
      project: { projectName: string; workspaceName: string | null };
    }>;
    expect(threads.map(({ agent }) => [agent.id, agent.workspaceId])).toEqual([
      ["t-open", "open"],
      ["t-hidden", undefined],
    ]);
    // Both sit under the one shared group; nothing else places the lone thread.
    expect(new Set(threads.map(({ project }) => project.projectName)).size).toBe(1);
    expect(JSON.stringify(threads)).not.toContain('"hidden"');
  });
  it("shows two people different lists from one response, without the owner's details", () => {
    const state = world();
    state.grants.push(
      viewerAt(ANA, { kind: "workspace", id: "nested" }, 2),
      viewerAt(BEN, { kind: "space", id: TEAM }, 3),
    );
    const ana = guardOf(state);
    const anaThreads = ana.projectOutbound(allThreads);
    expect(idsOf(anaThreads)).toEqual(["t-open", "t-nested"]);
    expect(idsOf(guardOf(state, BEN).projectOutbound(allThreads))).toEqual(["t-nested"]);
    expect(anaThreads).toMatchObject({
      payload: { pageInfo: { nextCursor: null, hasMore: false } },
    });

    // "nested" sits in a space Ana cannot read. It is listed beside "open", under the
    // same group, with nothing naming the space above it.
    const anaWorkspaces = ana.projectOutbound(allWorkspaces);
    expect(idsOf(anaWorkspaces)).toEqual(["open", "nested"]);
    const groups = listed(anaWorkspaces).entries.map((entry) => entry.projectId);
    expect(new Set(groups).size).toBe(1);
    expect(listed(anaWorkspaces).emptyProjects).toEqual([]);

    const sent = JSON.stringify([anaThreads, anaWorkspaces]);
    for (const text of OWNER_ONLY_TEXT) expect(sent, text).not.toContain(text);
    // The wiring asks again about what the guard already projected.
    expect(ana.projectOutbound(anaThreads as SessionOutboundMessage)).toEqual(anaThreads);
  });

  it("reports what a revocation removed and delivers removals only for what was shown", () => {
    const state = world();
    const guard = guardOf(state);
    guard.projectOutbound(allThreads);
    guard.projectOutbound(allWorkspaces);
    const before = policyOf(state);

    state.grants = [viewerAt(ANA, { kind: "workspace", id: "hidden" }, 4)];
    const after = policyOf(state);

    expect(guard.visibilityDelta(before, after)).toEqual({
      addedThreadIds: [],
      removedThreadIds: ["t-open"],
      addedWorkspaceIds: [],
      removedWorkspaceIds: ["open"],
    });
    const delta = guard.visibilityDelta(before, after, {
      threadIds: Object.keys(THREADS),
      workspaceIds: Object.keys(SPACE_OF),
    });
    expect(delta.addedThreadIds).toEqual(["t-hidden"]);
    expect(delta.addedWorkspaceIds).toEqual(["hidden"]);

    // The wider comparison also names threads this session never listed; their
    // removals are dropped below like any other unseen ID.
    const removals = visibilityRemovals(guard.visibilityDelta(before, after));
    expect(removals.map((message) => guard.projectOutbound(message))).toEqual(removals);
    // Asked twice, and once per open listing, the answer holds until the next change.
    expect(removals.map((message) => guard.projectOutbound(message))).toEqual(removals);

    // The next change of policy has nothing left to announce about what already left.
    state.grants = [];
    const later = policyOf(state);
    expect(guard.visibilityDelta(after, later)).toMatchObject({
      removedThreadIds: [],
      removedWorkspaceIds: [],
    });
    expect(removals.map((message) => guard.projectOutbound(message))).toEqual([null, null]);
    // A removal of a thread this session never saw would confirm that it existed.
    const unseen = {
      type: "agent_update",
      payload: { kind: "remove", agentId: "t-nested" },
    } as SessionOutboundMessage;
    expect(guard.projectOutbound(unseen)).toBeNull();
  });
});
