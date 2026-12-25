import { describe, expect, test } from "vitest";
import { z } from "zod";
import {
  CreateAgentRequestMessageSchema,
  MutableDaemonConfigSchema,
  MutableDaemonConfigPatchSchema,
  UsageReportEntrySchema,
  AgentSnapshotPayloadSchema,
  AgentTimelineItemPayloadSchema,
  ServerInfoStatusPayloadSchema,
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
  WSHelloMessageSchema,
  WorkspaceSetupSnapshotSchema,
  WorkspaceSetupProgressMessageSchema,
  AgentTimelineEntryPayloadSchema,
  WorkspaceScriptPayloadSchema,
  WorkspaceScriptRestartPreviewRequestSchema,
  ProfileSwitchTimelineItemSchema,
  AgentProfileSwitchRequestMessageSchema,
} from "./messages.js";

test("profile switches retain legacy replies and optional preview results", () => {
  const request = {
    type: "agent.profile.switch.request",
    requestId: "switch",
    agentId: "thread",
    provider: "secondary",
  };
  expect(SessionInboundMessageSchema.parse(request)).toEqual(request);
  const preview = {
    ...request,
    dryRun: true,
    explanation: "Move paused work",
    sourceScope: { provider: "primary", cwd: "/work" },
  };
  expect(SessionInboundMessageSchema.parse(preview)).toEqual(preview);
  const response = {
    type: "agent.profile.switch.response",
    payload: { requestId: "switch", agentId: "thread", accepted: true, error: null },
  };
  expect(SessionOutboundMessageSchema.parse(response)).toEqual(response);
  const modern = {
    ...response,
    payload: {
      ...response.payload,
      result: {
        agentId: "thread",
        outcome: "refused",
        error: "Wait for the current turn",
        refusalCode: "busy",
        preview: { sourceEligible: false, targetChecked: false },
      },
    },
  };
  expect(SessionOutboundMessageSchema.parse(modern)).toEqual(modern);
  const legacy = z.object({
    type: z.literal("agent.profile.switch.response"),
    payload: z.object({
      requestId: z.string(),
      agentId: z.string(),
      accepted: z.boolean(),
      error: z.string().nullable(),
    }),
  });
  expect(legacy.parse(modern)).toEqual(response);
});

test("a send refused for a busy native session stays readable by older clients", () => {
  const refused = {
    type: "send_agent_message_response",
    payload: {
      requestId: "send",
      agentId: "thread",
      accepted: false,
      error: "The ChatGPT desktop app has this conversation open, so Vorteo cannot write to it.",
      refusal: {
        kind: "native_session_busy",
        sessionId: "native-1",
        holder: { kind: "a-holder-added-later" },
        canContinueInCopy: true,
      },
    },
  };
  expect(SessionOutboundMessageSchema.parse(refused)).toEqual(refused);
  // The shape released clients validate: `errorCode` is one literal, so the refusal travels in
  // its own field, which they strip, and they show `error`.
  const released = z.object({
    type: z.literal("send_agent_message_response"),
    payload: z.object({
      requestId: z.string(),
      agentId: z.string(),
      accepted: z.boolean(),
      error: z.string().nullable(),
      errorCode: z.literal("restart_hold").optional(),
    }),
  });
  const { refusal: _refusal, ...legacyPayload } = refused.payload;
  expect(released.parse(refused)).toEqual({ ...refused, payload: legacyPayload });
  const copy = {
    type: "agent.native_session.continue_in_copy.request",
    requestId: "copy",
    agentId: "thread",
    expectedSessionId: "native-1",
  };
  expect(SessionInboundMessageSchema.parse(copy)).toEqual(copy);
  const copied = {
    type: "agent.native_session.continue_in_copy.response",
    payload: { requestId: "copy", agentId: "thread", accepted: true, error: null },
  };
  expect(SessionOutboundMessageSchema.parse(copied)).toEqual(copied);
});

test("terminal listings accept older rows and retain new per-terminal directories", () => {
  const response = {
    type: "list_terminals_response",
    payload: {
      requestId: "terminal-list",
      cwd: "/workspace",
      terminals: [{ id: "terminal", name: "Shell", workspaceId: "workspace" }],
    },
  };
  expect(SessionOutboundMessageSchema.parse(response)).toEqual(response);
  const withDirectory = {
    ...response,
    payload: {
      ...response.payload,
      terminals: [{ ...response.payload.terminals[0], cwd: "/workspace/subdirectory" }],
    },
  };
  expect(SessionOutboundMessageSchema.parse(withDirectory)).toEqual(withDirectory);
});

const LegacySubAgentToolCallSchema = z.object({
  type: z.literal("tool_call"),
  callId: z.string(),
  name: z.string(),
  status: z.enum(["running", "completed", "failed", "canceled"]),
  error: z.unknown().nullable(),
  detail: z.object({
    type: z.literal("sub_agent"),
    subAgentType: z.string().optional(),
    description: z.string().optional(),
    log: z.string(),
    // Copied from v0.1.65-beta.3: actions was required even though the UI ignored it.
    actions: z.array(
      z.object({
        index: z.number().int().positive(),
        toolName: z.string(),
        summary: z.string().optional(),
      }),
    ),
  }),
});

const LegacyAgentCapabilityFlagsSchema = z.object({
  supportsStreaming: z.boolean(),
  supportsSessionPersistence: z.boolean(),
  supportsDynamicModes: z.boolean(),
  supportsMcpServers: z.boolean(),
  supportsReasoningStream: z.boolean(),
  supportsToolInvocations: z.boolean(),
});

const LegacyAgentSnapshotPayloadSchema = AgentSnapshotPayloadSchema.extend({
  capabilities: LegacyAgentCapabilityFlagsSchema,
});

describe("wire schema compatibility", () => {
  test("hello parses with and without the project update capability", () => {
    const legacy = WSHelloMessageSchema.parse({
      type: "hello",
      clientId: "legacy-client",
      clientType: "mobile",
      protocolVersion: 1,
    });
    const capable = WSHelloMessageSchema.parse({
      type: "hello",
      clientId: "capable-client",
      clientType: "mobile",
      protocolVersion: 1,
      capabilities: { project_updates: true },
    });

    expect([legacy, capable]).toEqual([
      {
        type: "hello",
        clientId: "legacy-client",
        clientType: "mobile",
        protocolVersion: 1,
      },
      {
        type: "hello",
        clientId: "capable-client",
        clientType: "mobile",
        protocolVersion: 1,
        capabilities: { project_updates: true },
      },
    ]);
  });

  test("timeline replacement invalidation is opt-in and carries no timeline rows", () => {
    expect(
      WSHelloMessageSchema.parse({
        type: "hello",
        clientId: "capable-client",
        clientType: "mobile",
        protocolVersion: 1,
        capabilities: { timeline_replacement_invalidation: true },
      }).capabilities,
    ).toEqual({ timeline_replacement_invalidation: true });

    expect(
      SessionOutboundMessageSchema.parse({
        type: "agent.timeline.replacement",
        payload: { agentId: "agent-1", epoch: "epoch-2" },
      }),
    ).toEqual({
      type: "agent.timeline.replacement",
      payload: { agentId: "agent-1", epoch: "epoch-2" },
    });
  });

  test("server info strips unknown legacy features while accepting former turn identity", () => {
    const parsed = ServerInfoStatusPayloadSchema.parse({
      status: "server_info",
      serverId: "legacy-server",
      features: {
        workspaceGithubClone: true,
        agentTurnIdentity: true,
      },
    });

    expect(parsed).toEqual({
      status: "server_info",
      serverId: "legacy-server",
      hostname: null,
      version: null,
      features: { agentTurnIdentity: true },
    });
  });

  test("assistant timeline message ids are optional on the wire", () => {
    expect(
      AgentTimelineItemPayloadSchema.parse({
        type: "assistant_message",
        text: "old daemon shape",
      }),
    ).toEqual({
      type: "assistant_message",
      text: "old daemon shape",
    });
    expect(
      AgentTimelineItemPayloadSchema.parse({
        type: "assistant_message",
        text: "new daemon shape",
        messageId: "msg-1",
      }),
    ).toEqual({
      type: "assistant_message",
      text: "new daemon shape",
      messageId: "msg-1",
    });
  });

  test("a reply's reported model is optional and older clients ignore it", () => {
    const modern = {
      type: "assistant_message",
      text: "reply",
      messageId: "msg-1",
      model: "claude-opus-4-7",
    };
    expect(AgentTimelineItemPayloadSchema.parse(modern)).toEqual(modern);
    // An older daemon sends no model; this client still parses the reply unchanged.
    expect(
      AgentTimelineItemPayloadSchema.parse({ type: "assistant_message", text: "reply" }),
    ).toEqual({ type: "assistant_message", text: "reply" });
    // An older client's schema reads the same reply without error.
    const older = z.object({
      type: z.literal("assistant_message"),
      text: z.string(),
      messageId: z.string().optional(),
    });
    expect(older.parse(modern)).toEqual({
      type: "assistant_message",
      text: "reply",
      messageId: "msg-1",
    });
    expect(
      ServerInfoStatusPayloadSchema.parse({
        status: "server_info",
        serverId: "server",
        features: { agentReplyModel: true },
      }).features,
    ).toEqual({ agentReplyModel: true });
  });

  test("task progress fields are optional on the wire", () => {
    expect(
      AgentTimelineItemPayloadSchema.parse({
        type: "todo",
        items: [{ text: "Legacy task", completed: false }],
      }),
    ).toEqual({ type: "todo", items: [{ text: "Legacy task", completed: false }] });
    expect(
      AgentTimelineItemPayloadSchema.parse({
        type: "todo",
        items: [
          {
            id: "task-1",
            text: "Current task",
            activeForm: "Working on current task",
            status: "in_progress",
            completed: false,
          },
        ],
      }),
    ).toEqual({
      type: "todo",
      items: [
        {
          id: "task-1",
          text: "Current task",
          activeForm: "Working on current task",
          status: "in_progress",
          completed: false,
        },
      ],
    });
  });

  test("a preview's origin is optional on the wire", () => {
    const script = {
      scriptName: "web",
      type: "service",
      hostname: "web",
      port: null,
      lifecycle: "stopped",
      health: null,
    };
    expect(
      WorkspaceScriptPayloadSchema.parse({ ...script, preview: { state: "stopped" } }).preview,
    ).toEqual({ state: "stopped" });
    const origin = "https://preview.example.ts.net:32780";
    expect(
      WorkspaceScriptPayloadSchema.parse({ ...script, preview: { state: "stopped", origin } })
        .preview?.origin,
    ).toBe(origin);
  });

  test("a restart outcome's mode is optional, so an older outcome still parses", () => {
    const script = {
      scriptName: "web",
      type: "service",
      hostname: "web",
      port: null,
      lifecycle: "stopped",
      health: null,
    };
    const at = "2026-11-23T12:00:00.000Z";
    const older = { state: "stopped", restart: { status: "failed", error: null, at } };
    expect(WorkspaceScriptPayloadSchema.parse({ ...script, preview: older }).preview).toEqual(
      older,
    );
    const stop = { state: "ready", restart: { status: "failed", error: null, at, mode: "stop" } };
    expect(
      WorkspaceScriptPayloadSchema.parse({ ...script, preview: stop }).preview?.restart?.mode,
    ).toBe("stop");
  });

  test("a preview stop request parses, and a request without a mode still does", () => {
    const base = {
      type: "workspace.script.restart_preview.request",
      workspaceId: "wks_a",
      scriptName: "web",
      requestId: "r1",
    };
    expect(WorkspaceScriptRestartPreviewRequestSchema.parse({ ...base, mode: "stop" }).mode).toBe(
      "stop",
    );
    expect(WorkspaceScriptRestartPreviewRequestSchema.parse(base).mode).toBeUndefined();
  });

  test("workspace script preview state is optional and accepts later values", () => {
    const script = {
      scriptName: "web",
      type: "service",
      hostname: "web",
      port: 3000,
      lifecycle: "stopped",
      health: null,
    };
    expect(WorkspaceScriptPayloadSchema.parse(script).preview).toBeUndefined();
    // A state or reason added later must not fail an older client's validation.
    const preview = { state: "paused", stopReason: "later_reason", restart: null };
    expect(WorkspaceScriptPayloadSchema.parse({ ...script, preview }).preview).toEqual(preview);
  });

  test("checklist progress and checks cross versions in both directions", () => {
    const current = {
      type: "todo",
      items: [
        {
          id: "task-1",
          text: "Current task",
          completed: false,
          progress: 65,
          checks: [{ text: "Schema accepts progress", done: true }],
        },
      ],
    };
    // A new app reads a new daemon's progress.
    expect(AgentTimelineItemPayloadSchema.parse(current)).toEqual(current);
    // An old app, whose item schema predates these fields, still parses and drops them.
    const legacyItem = z.object({
      text: z.string(),
      completed: z.boolean(),
      id: z.string().optional(),
    });
    expect(legacyItem.parse(current.items[0])).toEqual({
      id: "task-1",
      text: "Current task",
      completed: false,
    });
    // A new app reads an old daemon's items, which never carry progress.
    expect(
      AgentTimelineItemPayloadSchema.parse({
        type: "todo",
        items: [{ text: "Legacy task", completed: false }],
      }),
    ).toEqual({ type: "todo", items: [{ text: "Legacy task", completed: false }] });
  });

  test("a sub-agent launch marker still parses against the v0.1.65-beta.3 schema", () => {
    const card = {
      type: "tool_call",
      callId: "call-sub-agent-1",
      name: "Task",
      status: "completed",
      error: null,
      detail: {
        type: "sub_agent",
        subAgentType: "Explore",
        description: "Inspect repository structure",
        childSessionId: "child-session-1",
        log: "",
        actions: [],
      },
    } as const;

    const parsed = LegacySubAgentToolCallSchema.parse(JSON.parse(JSON.stringify(card)));
    expect(parsed.detail).toMatchObject({ log: "", actions: [] });
    const { log: _log, ...withoutLog } = card.detail;
    expect(LegacySubAgentToolCallSchema.safeParse({ ...card, detail: withoutLog }).success).toBe(
      false,
    );
    expect(AgentTimelineItemPayloadSchema.parse({ ...card, detail: withoutLog })).toMatchObject({
      detail: { type: "sub_agent", description: "Inspect repository structure" },
    });
    expect(
      AgentTimelineItemPayloadSchema.parse({
        ...card,
        detail: { ...card.detail, log: "[Read] README.md" },
      }),
    ).toMatchObject({ detail: { log: "[Read] README.md" } });
  });

  test("old clients parse agent snapshots with rewind capabilities", () => {
    const parsed = LegacyAgentSnapshotPayloadSchema.parse({
      id: "agent-1",
      provider: "claude",
      cwd: "/tmp/project",
      model: null,
      thinkingOptionId: null,
      effectiveThinkingOptionId: null,
      createdAt: "2026-05-23T00:00:00.000Z",
      updatedAt: "2026-05-23T00:00:00.000Z",
      lastUserMessageAt: null,
      status: "idle",
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
        supportsRewindConversation: true,
        supportsRewindFiles: true,
        supportsRewindBoth: true,
      },
      currentModeId: null,
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      title: null,
      labels: {},
    });

    expect(parsed.capabilities).toEqual({
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    });
  });

  test("new clients parse agent snapshots without rewind capabilities", () => {
    const parsed = AgentSnapshotPayloadSchema.parse({
      id: "agent-1",
      provider: "claude",
      cwd: "/tmp/project",
      model: null,
      thinkingOptionId: null,
      effectiveThinkingOptionId: null,
      createdAt: "2026-05-23T00:00:00.000Z",
      updatedAt: "2026-05-23T00:00:00.000Z",
      lastUserMessageAt: null,
      status: "idle",
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      },
      currentModeId: null,
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      title: null,
      labels: {},
    });

    expect(parsed.capabilities.supportsRewindConversation).toBe(false);
    expect(parsed.capabilities.supportsRewindFiles).toBe(false);
    expect(parsed.capabilities.supportsRewindBoth).toBe(false);
  });

  const snapshot = {
    id: "agent-1",
    provider: "claude",
    cwd: "/tmp/project",
    model: null,
    createdAt: "2026-12-05T00:00:00.000Z",
    updatedAt: "2026-12-05T00:00:00.000Z",
    lastUserMessageAt: null,
    status: "idle",
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: null,
    labels: {},
  };

  test("sub-thread list facts on an agent snapshot are optional and older clients drop them", () => {
    const facts = {
      stopSeenByParentAt: "2026-12-24T18:00:00.000Z",
      stopHandledByParentAt: "2026-12-24T18:05:00.000Z",
      resultSummary: "The branch is committed and with Builds.",
      quietSince: "2026-12-24T17:40:00.000Z",
    };
    // An older daemon sends none of them.
    const fromOlderDaemon = AgentSnapshotPayloadSchema.parse(snapshot);
    for (const key of Object.keys(facts)) expect(fromOlderDaemon).not.toHaveProperty(key);
    expect(AgentSnapshotPayloadSchema.parse({ ...snapshot, ...facts })).toMatchObject(facts);

    // A client from before the fields reads the rest of the snapshot exactly as it did.
    const olderClient = AgentSnapshotPayloadSchema.omit({
      stopSeenByParentAt: true,
      stopHandledByParentAt: true,
      resultSummary: true,
      quietSince: true,
    });
    expect(olderClient.parse({ ...snapshot, ...facts })).toEqual(olderClient.parse(snapshot));

    const info = { status: "server_info", serverId: "srv_test" };
    const gates = {
      agentStopSeen: true,
      agentResultSummary: true,
      agentQuietSince: true,
      workspaceTerminalFinished: true,
    };
    const older = ServerInfoStatusPayloadSchema.parse(info).features ?? {};
    for (const key of Object.keys(gates)) expect(older).not.toHaveProperty(key);
    expect(
      ServerInfoStatusPayloadSchema.parse({ ...info, features: gates }).features,
    ).toMatchObject(gates);
  });

  test("background work on an agent snapshot is optional and accepts later kinds", () => {
    // An older daemon sends no list at all.
    expect(AgentSnapshotPayloadSchema.parse(snapshot).backgroundWork).toBeUndefined();

    // A newer daemon may report a kind or status this client has never heard of, and may leave
    // out every optional detail. One such row must not fail the whole snapshot.
    const backgroundWork = [
      { id: "b1", kind: "command", status: "running", title: "Dev server", startedAt: "t" },
      { id: "b2", kind: "later-kind", status: "later-status", title: null, startedAt: "t" },
    ];
    expect(
      AgentSnapshotPayloadSchema.parse({ ...snapshot, backgroundWork }).backgroundWork,
    ).toEqual(backgroundWork);

    const info = { status: "server_info", serverId: "srv_test" };
    expect(ServerInfoStatusPayloadSchema.parse(info).features?.agentBackgroundWork).toBeUndefined();
    expect(
      ServerInfoStatusPayloadSchema.parse({ ...info, features: { agentBackgroundWork: true } })
        .features?.agentBackgroundWork,
    ).toBe(true);
  });

  test("notification timeline items parse their level and message", () => {
    expect(
      AgentTimelineItemPayloadSchema.parse({
        type: "notification",
        level: "warning",
        message: "Command blocked by user",
      }),
    ).toEqual({
      type: "notification",
      level: "warning",
      message: "Command blocked by user",
    });
  });
});

test("owner commands add only optional fields and reuse the shell tool call", () => {
  // An older daemon says nothing about owner commands; a newer one adds optional fields.
  const legacy = { status: "server_info", serverId: "srv" };
  expect(ServerInfoStatusPayloadSchema.parse(legacy)).not.toHaveProperty("ownerCommandAccount");
  expect(
    ServerInfoStatusPayloadSchema.parse({
      ...legacy,
      ownerCommandAccount: "sample-operator",
      features: { ownerCommand: true },
    }),
  ).toMatchObject({ ownerCommandAccount: "sample-operator", features: { ownerCommand: true } });
  // The thread entry is the tool call older clients already parse: no new item type.
  const entry = {
    type: "tool_call",
    callId: "paseo-owner-command:1",
    name: "owner_command",
    status: "failed",
    error: { message: "The command exited with code 1" },
    detail: { type: "shell", command: "false", cwd: "/work", output: "", exitCode: 1 },
    metadata: { ownerCommand: true },
  } as const;
  expect(AgentTimelineItemPayloadSchema.parse(entry)).toMatchObject(entry);
  const submissionKey = "53ad9fdb-b04b-47fa-b790-cff6a923327f";
  const run = {
    type: "agent.owner_command.run.request",
    requestId: "r1",
    agentId: "a1",
    command: "echo hi",
  };
  expect(SessionInboundMessageSchema.parse(run)).not.toHaveProperty("submissionKey");
  expect(SessionInboundMessageSchema.parse({ ...run, submissionKey })).toHaveProperty(
    "submissionKey",
    submissionKey,
  );
  expect(
    ServerInfoStatusPayloadSchema.parse({
      ...legacy,
      features: { ownerCommand: true, ownerCommandSubmissionKey: true },
    }).features?.ownerCommandSubmissionKey,
  ).toBe(true);
  // Requests are new messages, so an older daemon rejects them instead of misreading them.
  expect(
    SessionInboundMessageSchema.parse({
      type: "agent.owner_command.run.request",
      requestId: "r1",
      agentId: "a1",
      command: "echo hi",
    }),
  ).toMatchObject({ command: "echo hi" });
  // A command run from a reply says so in an optional field, sent only to a daemon that
  // advertises it; any other value is refused rather than read as something else.
  const fromReply = {
    type: "agent.owner_command.run.request",
    requestId: "r2",
    agentId: "a1",
    command: "echo hi",
    origin: "reply",
  };
  expect(SessionInboundMessageSchema.parse(fromReply)).toMatchObject({ origin: "reply" });
  expect(SessionInboundMessageSchema.safeParse({ ...fromReply, origin: "owner" }).success).toBe(
    false,
  );
  expect(
    ServerInfoStatusPayloadSchema.parse({
      ...legacy,
      features: { ownerCommand: true, ownerCommandOrigin: true },
    }).features,
  ).toMatchObject({ ownerCommandOrigin: true });
  expect(
    SessionOutboundMessageSchema.parse({
      type: "agent.owner_command.run.response",
      payload: { requestId: "r1", agentId: "a1", accepted: false, commandId: null, error: "no" },
    }),
  ).toMatchObject({ payload: { accepted: false } });
});

test("0.8 timeline and setup capabilities remain optional in the hello", () => {
  const hello = { type: "hello", clientId: "compat", clientType: "mobile", protocolVersion: 1 };
  expect(WSHelloMessageSchema.safeParse(hello).success).toBe(true);
  expect(
    WSHelloMessageSchema.parse({
      ...hello,
      capabilities: { plugin_timeline_items: true, workspace_setup_blocked: true },
    }).capabilities,
  ).toEqual({ plugin_timeline_items: true, workspace_setup_blocked: true });
});

test("plugin rows and identity merges require a capable receiver", () => {
  const item = {
    type: "plugin",
    id: "task",
    pluginId: "tasks",
    kind: "tasks",
    version: 1,
    data: { text: "Working" },
  };
  expect(AgentTimelineItemPayloadSchema.parse(item)).toEqual(item);
  const legacyItems = z.object({
    type: z.enum([
      "user_message",
      "assistant_message",
      "reasoning",
      "tool_call",
      "todo",
      "error",
      "notification",
      "compaction",
    ]),
  });
  expect(legacyItems.safeParse(item).success).toBe(false);
  const entry = {
    provider: "codex",
    item,
    timestamp: "2026-09-07T00:00:00.000Z",
    seqStart: 1,
    seqEnd: 2,
    sourceSeqRanges: [{ startSeq: 1, endSeq: 2 }],
    collapsed: ["identity"],
  };
  expect(AgentTimelineEntryPayloadSchema.parse(entry)).toEqual(entry);
  const legacyCollapsed = z.array(z.enum(["assistant_merge", "reasoning_merge", "tool_lifecycle"]));
  expect(legacyCollapsed.safeParse(entry.collapsed).success).toBe(false);
});

test("profile switch markers parse and stay optional in requests and server features", () => {
  const item = {
    type: "profile_switch",
    switchId: "switch",
    reason: "quota",
    from: { provider: "claude", model: "claude-opus-4-7", profileId: "p1", profileName: "Deep" },
    to: { provider: "codex-account-2", model: null },
    carriedContextChars: 1200,
  };
  expect(AgentTimelineItemPayloadSchema.parse(item)).toEqual(item);
  const abandoned = { ...item, carryAbandoned: true };
  expect(AgentTimelineItemPayloadSchema.parse(abandoned)).toEqual(abandoned);
  const counts = {
    userMessages: 2,
    assistantMessages: 2,
    agentMessages: 0,
    toolCalls: 3,
    compactionSummaries: 0,
  };
  const reported = {
    ...item,
    handoff: {
      budgetChars: 50_000,
      usedChars: 1200,
      included: counts,
      omitted: counts,
      shortened: 1,
    },
  };
  expect(AgentTimelineItemPayloadSchema.parse(reported)).toEqual(reported);
  // A reader from before the report drops it and keeps the rest of the marker.
  expect(ProfileSwitchTimelineItemSchema.omit({ handoff: true }).parse(reported)).toEqual(item);
  const request = {
    type: "agent.profile.switch.request",
    agentId: "agent",
    provider: "codex-account-2",
    requestId: "request",
  };
  expect(SessionInboundMessageSchema.parse(request)).toEqual(request);
  const withoutCarry = { ...request, recordedContext: true, expectedSwitchId: "switch-1" };
  expect(SessionInboundMessageSchema.parse(withoutCarry)).toEqual(withoutCarry);
  expect(
    WSHelloMessageSchema.parse({
      type: "hello",
      clientId: "compat",
      clientType: "mobile",
      protocolVersion: 1,
      capabilities: { profile_switch_timeline: true },
    }).capabilities,
  ).toEqual({ profile_switch_timeline: true });
});

test("history lookup fields stay optional in both directions", () => {
  // The owner's answer: a new daemon keeps it; an older daemon's schema drops it.
  const request = {
    type: "agent.profile.switch.request",
    agentId: "agent",
    provider: "claude",
    historyLookups: false,
    requestId: "request",
  };
  expect(SessionInboundMessageSchema.parse(request)).toEqual(request);
  const { historyLookups: _answer, ...older } = request;
  expect(
    AgentProfileSwitchRequestMessageSchema.omit({ historyLookups: true }).parse(request),
  ).toEqual(older);
  // A snapshot from an older daemon has no field; a later scope value does not break a reader.
  const snapshot = {
    id: "agent-1",
    provider: "claude",
    cwd: "/tmp/project",
    model: null,
    thinkingOptionId: null,
    effectiveThinkingOptionId: null,
    createdAt: "2026-05-23T00:00:00.000Z",
    updatedAt: "2026-05-23T00:00:00.000Z",
    lastUserMessageAt: null,
    status: "idle",
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: null,
    labels: {},
  };
  expect(AgentSnapshotPayloadSchema.parse(snapshot).historyLookup).toBeUndefined();
  const later = {
    ...snapshot,
    historyLookup: {
      switchId: "switch",
      scope: "a-later-scope",
      declinedBefore: true,
      crossedVendor: true,
      boundarySwitchId: "earlier-switch",
      withheldReason: "a-later-reason",
    },
  };
  expect(AgentSnapshotPayloadSchema.parse(later).historyLookup).toEqual(later.historyLookup);
  // Turning lookups off is its own request; it carries no value that could ask for on.
  const disable = {
    type: "agent.history_lookup.disable.request",
    agentId: "agent",
    requestId: "request",
  };
  expect(SessionInboundMessageSchema.parse(disable)).toEqual(disable);
  expect(SessionInboundMessageSchema.parse({ ...disable, enabled: true })).toEqual(disable);
  const response = {
    type: "agent.history_lookup.disable.response",
    payload: { requestId: "request", agentId: "agent", accepted: true, error: null },
  };
  expect(SessionOutboundMessageSchema.parse(response)).toEqual(response);
});

test("blocked setup preserves the legacy failed shape and optional provenance", () => {
  const snapshot = {
    status: "blocked",
    error: null,
    detail: {
      type: "worktree_setup",
      worktreePath: "/workspace",
      branchName: "fork",
      log: "",
      commands: [],
    },
    blockedSource: {
      kind: "change_request",
      forge: "github",
      number: 42,
      headRepository: "contributor/project",
    },
  };
  expect(WorkspaceSetupSnapshotSchema.parse(snapshot)).toEqual(snapshot);
  const legacyStatus = z.enum(["running", "completed", "failed"]);
  const legacySnapshot = WorkspaceSetupSnapshotSchema.omit({ blockedSource: true }).extend({
    status: legacyStatus,
  });
  expect(legacySnapshot.safeParse(snapshot).success).toBe(false);
  const failed = { ...snapshot, status: "failed", error: "Update Paseo to review and run setup." };
  expect(legacySnapshot.safeParse(failed).success).toBe(true);
  const progress = {
    type: "workspace_setup_progress",
    payload: { ...failed, workspaceId: "workspace" },
  };
  expect(WorkspaceSetupProgressMessageSchema.parse(progress)).toEqual(progress);
  expect(WorkspaceSetupSnapshotSchema.parse(legacySnapshot.parse(failed))).toEqual(
    legacySnapshot.parse(failed),
  );
});

test("usage login errors are additive and older reports still parse", () => {
  const entry = {
    id: "codex:account",
    account: {},
    fetchedAt: "2026-10-05T00:00:00.000Z",
    sourceId: "codex",
    sourceLabel: "Codex",
    report: { status: "error", error: "Usage API returned 500" },
  };
  const legacy = z.object({
    type: z.literal("usage.list_reports.update"),
    payload: z.object({
      requestId: z.string(),
      report: z.object({
        id: z.string(),
        account: z.object({ label: z.string().optional() }),
        fetchedAt: z.string(),
        sourceId: z.string(),
        sourceLabel: z.string(),
        icon: z.string().optional(),
        report: z.discriminatedUnion("status", [
          z.object({ status: z.literal("available"), windows: z.array(z.unknown()) }),
          z.object({ status: z.literal("unavailable"), problem: z.unknown() }),
          z.object({ status: z.literal("error"), error: z.string() }),
        ]),
      }),
    }),
  });
  const oldMessage = {
    type: "usage.list_reports.update",
    payload: { requestId: "usage", report: entry },
  };
  const newMessage = {
    ...oldMessage,
    payload: {
      ...oldMessage.payload,
      report: {
        ...entry,
        loginErrors: [{ harness: "Codex", report: entry.report }],
      },
    },
  };
  expect(SessionOutboundMessageSchema.parse(oldMessage)).toEqual(oldMessage);
  expect(SessionOutboundMessageSchema.parse(newMessage)).toEqual(newMessage);
  expect(legacy.parse(newMessage)).toEqual(oldMessage);
});

test("usage entries accept older failures and additive successful snapshots", () => {
  const oldEntry = {
    id: "source:account",
    sourceId: "source",
    sourceLabel: "Source",
    account: {},
    fetchedAt: "2026-10-17T10:06:00Z",
    report: { status: "error", error: "Rate limited" },
  };
  expect(UsageReportEntrySchema.parse(oldEntry)).toEqual(oldEntry);
  const retained = {
    ...oldEntry,
    lastSuccessful: {
      fetchedAt: "2026-10-17T10:00:00Z",
      report: { status: "available", windows: [{ id: "weekly", label: "Weekly", usedPct: 42 }] },
    },
  };
  expect(UsageReportEntrySchema.parse(retained)).toEqual(retained);
  const available = {
    ...oldEntry,
    report: retained.lastSuccessful.report,
    successfulAt: "2026-10-17T10:00:15Z",
  };
  expect(UsageReportEntrySchema.parse(available)).toEqual(available);
  expect(
    UsageReportEntrySchema.omit({ lastSuccessful: true, successfulAt: true }).parse(available),
  ).toEqual({ ...oldEntry, report: available.report });
  // An older client's entry shape strips the additive snapshot and still sees the failure.
  expect(UsageReportEntrySchema.omit({ lastSuccessful: true }).parse(retained)).toEqual(oldEntry);
  expect(
    UsageReportEntrySchema.safeParse({
      ...oldEntry,
      lastSuccessful: { fetchedAt: oldEntry.fetchedAt, report: oldEntry.report },
    }).success,
  ).toBe(false);
});

// Frozen setup detail shape from v0.8.0: log is required, command output is optional.
const ReleasedSetupDetailSchema = z.object({
  type: z.literal("worktree_setup"),
  worktreePath: z.string(),
  branchName: z.string(),
  log: z.string(),
  commands: z.array(
    z.object({
      index: z.number().int().positive(),
      command: z.string(),
      cwd: z.string(),
      log: z.string().optional().default(""),
      status: z.enum(["running", "completed", "failed"]),
      exitCode: z.number().nullable(),
      durationMs: z.number().nonnegative().optional(),
    }),
  ),
  truncated: z.boolean().optional(),
});

test("released setup clients parse empty combined logs and retain command output", () => {
  const detail = {
    type: "worktree_setup",
    worktreePath: "/workspace",
    branchName: "feature",
    log: "",
    commands: [
      {
        index: 1,
        command: "echo ready",
        cwd: "/workspace",
        log: "ready\n",
        status: "completed",
        exitCode: 0,
      },
    ],
  };
  const parsed = ReleasedSetupDetailSchema.parse(JSON.parse(JSON.stringify(detail)));
  expect(parsed).toEqual(detail);
  expect(parsed.commands[0]?.log).toBe("ready\n");
  const { log: _log, ...withoutLegacyField } = detail;
  expect(ReleasedSetupDetailSchema.safeParse(withoutLegacyField).success).toBe(false);
  expect(
    WorkspaceSetupSnapshotSchema.parse({
      status: "completed",
      detail: { ...detail, log: "old daemon combined output" },
      error: null,
    }).detail.log,
  ).toBe("old daemon combined output");
});

test("local STT language survives wire reads and patches", () => {
  const patch = {
    features: {
      dictation: { stt: { provider: "local", language: "fr" } },
      voiceMode: { stt: { provider: "local", language: null } },
    },
  };
  expect(MutableDaemonConfigPatchSchema.parse(patch)).toEqual(patch);
});

test("speech config reads remain compatible with clients before features and future providers", () => {
  const oldSchema = MutableDaemonConfigSchema.omit({ features: true, envOverrides: true });
  const oldRead = oldSchema.parse({
    providers: {},
    relay: { enabled: false },
    mcp: { enabled: true, injectIntoAgents: true },
  });
  const read = {
    ...oldRead,
    features: {
      dictation: { enabled: true, stt: { provider: "local", language: "fr" } },
      voiceMode: {
        enabled: false,
        stt: { provider: "future", model: "future-model", region: "eu" },
        tts: { provider: "openai", hasApiKey: false },
      },
    },
    envOverrides: { "features.voiceMode.stt.provider": "PASEO_VOICE_STT_PROVIDER" },
  };
  expect(oldSchema.parse(read)).toEqual(read);
  expect(MutableDaemonConfigSchema.parse(oldRead)).toEqual(oldRead);
  expect(MutableDaemonConfigSchema.parse(read).features?.dictation.stt).toEqual(
    read.features.dictation.stt,
  );
  expect(MutableDaemonConfigSchema.parse(read).features?.voiceMode.stt).toEqual(
    read.features.voiceMode.stt,
  );
  const oldPatchSchema = MutableDaemonConfigPatchSchema.omit({ features: true });
  const oldPatch = oldPatchSchema.parse({ relay: { enabled: true } });
  expect(MutableDaemonConfigPatchSchema.parse(oldPatch)).toEqual(oldPatch);
  expect(
    MutableDaemonConfigPatchSchema.parse({
      features: { voiceMode: { stt: { provider: "future", region: "eu" } } },
    }).features?.voiceMode?.stt,
  ).toEqual({ provider: "future", region: "eu" });
});

test("account quota policy is optional and later shapes stay readable", () => {
  const base = MutableDaemonConfigSchema.parse({
    providers: {},
    mcp: { enabled: true, injectIntoAgents: true },
  });
  expect(base.accountQuotaPolicy).toBeUndefined();
  const current = {
    version: 1,
    ladder: { low: 50, someday: 5 },
    accounts: { "installation-account/a": { pool: false, floors: { someday: 1 } } },
  };
  // A later daemon may store a new version or non-number entries; clients still read the config.
  for (const accountQuotaPolicy of [
    current,
    { version: 2, tiers: [{ name: "normal", keep: "25%" }] },
    { ...current, ladder: { normal: "25" } },
  ]) {
    const read = { ...base, accountQuotaPolicy };
    expect(MutableDaemonConfigSchema.parse(JSON.parse(JSON.stringify(read)))).toEqual(read);
  }
  // An older client without the key still reads the new config.
  const oldSchema = MutableDaemonConfigSchema.omit({ accountQuotaPolicy: true });
  expect(oldSchema.parse({ ...base, accountQuotaPolicy: current })).toMatchObject(base);
  expect(MutableDaemonConfigPatchSchema.parse({ accountQuotaPolicy: current })).toEqual({
    accountQuotaPolicy: current,
  });
  expect(MutableDaemonConfigPatchSchema.parse({ accountQuotaPolicy: null })).toEqual({
    accountQuotaPolicy: null,
  });
});

test("the retired per-daemon account order requests are no longer part of the protocol", () => {
  // The order now comes from Settings; these requests never shipped in a release.
  const set = {
    type: "usage.account_order.set.request",
    requestId: "set",
    order: { version: 1, enabled: true, rows: [], afterLast: "ask" },
    expectedRevision: null,
  };
  expect(SessionInboundMessageSchema.safeParse(set).success).toBe(false);
  const get = { type: "usage.account_order.get.request", requestId: "get" };
  expect(SessionInboundMessageSchema.safeParse(get).success).toBe(false);
  const response = {
    type: "usage.account_order.get.response",
    payload: { requestId: "get", order: null, revision: null, problem: null },
  };
  expect(SessionOutboundMessageSchema.safeParse(response).success).toBe(false);
  // The status read stays.
  const status = { type: "usage.account_order.status.request", requestId: "status" };
  expect(SessionInboundMessageSchema.safeParse(status).success).toBe(true);
});

test("forwarded governance on a create is optional, and an older Dev drops it (#360 C2)", () => {
  const create = {
    type: "create_agent_request",
    requestId: "forwarded",
    config: { provider: "codex", cwd: "/work" },
    labels: { "paseo.parent-agent-id": "host-worker", "paseo.parent-server-id": "srv_host" },
  };
  const forwardedGovernance = {
    supervisorAgentId: "host-coordinator",
    serverId: "srv_host",
    workerProfileId: "shared-profile/worker",
  };
  expect(SessionInboundMessageSchema.parse({ ...create, forwardedGovernance })).toMatchObject({
    forwardedGovernance,
  });
  expect(SessionInboundMessageSchema.parse(create)).not.toHaveProperty("forwardedGovernance");
  // An older receiver's schema strips the field and creates the thread unchanged.
  const older = CreateAgentRequestMessageSchema.omit({ forwardedGovernance: true });
  const parsed = older.parse({ ...create, forwardedGovernance });
  expect(parsed).not.toHaveProperty("forwardedGovernance");
  expect(parsed.labels).toEqual(create.labels);
  // Dev advertises the capability; a Host sends the field only when it is present.
  const info = { status: "server_info", serverId: "srv_dev", features: {} };
  expect(
    ServerInfoStatusPayloadSchema.parse({ ...info, features: { forwardedGovernance: true } })
      .features?.forwardedGovernance,
  ).toBe(true);
  expect(ServerInfoStatusPayloadSchema.parse(info).features?.forwardedGovernance).toBeUndefined();
});

test("heavy-job status reads documents from queues that know more than this schema", () => {
  // A newer queue's document, with a kind, a state, a reason and fields this version does not know.
  const status = {
    version: 1,
    kind: "pool",
    observedAt: 1_796_680_415_658,
    slots: 2,
    jobs: [
      { id: "a", label: "app tests", state: "running", pid: 9, lane: "fast" },
      {
        id: "b",
        label: "server build",
        state: "paused",
        wait: { reason: "cooling", text: "A reason added later.", until: 1_796_680_475_658 },
        attempts: 2,
      },
    ],
  };
  const response = {
    type: "heavy_jobs.get_status.response",
    payload: { requestId: "r1", status, source: "file", error: null, readAt: 1_796_680_416_000 },
  };
  const parsed = SessionOutboundMessageSchema.parse(response);
  expect(parsed).toMatchObject({
    payload: { status: { jobs: [{ id: "a" }, { id: "b", state: "paused" }] } },
  });
  // An environment without a status file answers with no status, which every app accepts.
  expect(
    SessionOutboundMessageSchema.parse({
      ...response,
      payload: { requestId: "r2", status: null, source: "none", error: null },
    }).type,
  ).toBe("heavy_jobs.get_status.response");
  expect(
    SessionInboundMessageSchema.parse({ type: "heavy_jobs.get_status.request", requestId: "r3" }),
  ).toEqual({ type: "heavy_jobs.get_status.request", requestId: "r3" });
  // Older daemons do not advertise the request; the app reads the missing flag as unsupported.
  const info = { status: "server_info", serverId: "srv_host", features: {} };
  expect(ServerInfoStatusPayloadSchema.parse(info).features?.heavyJobStatus).toBeUndefined();
  expect(
    ServerInfoStatusPayloadSchema.parse({ ...info, features: { heavyJobStatus: true } }).features
      ?.heavyJobStatus,
  ).toBe(true);
});
