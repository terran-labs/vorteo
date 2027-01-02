import { REVIEWED_CONFIGURATION_SETTING_NAMES } from "@getpaseo/protocol/coordinator-configuration-settings";

import { readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import ts from "typescript";

import { afterEach, describe, expect, expectTypeOf, test, vi } from "vitest";

import { z } from "zod";

import {
  DaemonClient,
  DaemonConnectionError,
  DictationStreamError,
  supportsUsageReports,
  type DaemonClientTrace,
  type CreateAgentRequestOptions,
  type DaemonTransport,
  type Logger,
  type PluginClientBundle,
  type PluginClientBundleStore,
  isRequestOutcomeUnknown,
} from "./daemon-client";

import { CoordinatorBootstrapPreparationSchema } from "@getpaseo/protocol/coordinator-bootstrap";

import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";

import { ChunkedTransport } from "@getpaseo/protocol/chunked-transport";

import { BROWSER_AUTOMATION_COMMAND_NAMES } from "@getpaseo/protocol/browser-automation/rpc-schemas";

import {
  decodeFileTransferFrame,
  encodeFileTransferFrame,
  FileTransferOpcode,
} from "@getpaseo/protocol/binary-frames/index";

import {
  encodeTerminalSnapshotPayload,
  encodeTerminalStreamFrame,
  TerminalStreamOpcode,
} from "@getpaseo/protocol/terminal-stream-protocol";

expectTypeOf<"getGitDiff" extends keyof DaemonClient ? true : false>().toEqualTypeOf<false>();

expectTypeOf<
  "getHighlightedDiff" extends keyof DaemonClient ? true : false
>().toEqualTypeOf<false>();

expectTypeOf<
  "exploreFileSystem" extends keyof DaemonClient ? true : false
>().toEqualTypeOf<false>();

function createMockLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

interface TraceRecord {
  phase: "begin" | "end";
  name?: string;
  args?: Record<string, string>;
}

function createTraceRecorder(): { trace: DaemonClientTrace; records: TraceRecord[] } {
  const records: TraceRecord[] = [];
  return {
    trace: {
      isEnabled: () => true,
      beginSection: (name, args) => records.push({ phase: "begin", name, args }),
      endSection: () => records.push({ phase: "end" }),
    },
    records,
  };
}

function createMockTransport() {
  const sent: Array<string | Uint8Array | ArrayBuffer> = [];

  let onMessage: (data: unknown) => void = () => {};
  let onOpen: () => void = () => {};
  let onClose: (_event?: unknown) => void = () => {};
  let onError: (_event?: unknown) => void = () => {};
  let serverInfoOrdinal = 1;

  const transport: DaemonTransport = {
    send: (data) => {
      sent.push(data);
      if (typeof data !== "string") {
        return;
      }
      const frame = JSON.parse(data) as { type?: string };
      if (frame.type === "ping") {
        onMessage(JSON.stringify({ type: "pong" }));
      }
    },
    close: () => {},
    onMessage: (handler) => {
      onMessage = (data) => handler(data, typeof data !== "string");
      return () => {};
    },
    onOpen: (handler) => {
      onOpen = handler;
      return () => {};
    },
    onClose: (handler) => {
      onClose = handler;
      return () => {};
    },
    onError: (handler) => {
      onError = handler;
      return () => {};
    },
  };

  return {
    transport,
    sent,
    triggerOpen: (options?: { preserveSent?: boolean; features?: Record<string, boolean> }) => {
      onOpen();
      if (!options?.preserveSent) {
        // Ignore HELLO handshake payloads in assertions.
        sent.length = 0;
      }
      onMessage(
        JSON.stringify({
          type: "session",
          message: {
            type: "status",
            payload: {
              status: "server_info",
              serverId: `srv_test_${serverInfoOrdinal++}`,
              hostname: null,
              version: null,
              features: options?.features ?? { ownedSubscriptions: true },
            },
          },
        }),
      );
    },
    triggerClose: (event?: unknown) => onClose(event),
    triggerError: (event?: unknown) => onError(event),
    triggerMessage: (data: unknown) => onMessage(data),
  };
}

function wrapSessionMessage(message: unknown): string {
  return JSON.stringify({
    type: "session",
    message,
  });
}

function assertStr(data: string | Uint8Array | ArrayBuffer | undefined): string {
  if (typeof data !== "string") throw new Error("Expected string frame");
  return data;
}

function assertUint8Array(data: string | Uint8Array | ArrayBuffer | undefined): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  throw new Error("Expected binary frame");
}

function parseSentFrame(
  data: string | Uint8Array | ArrayBuffer | undefined,
): Record<string, unknown> {
  return z
    .object({
      type: z.literal("session"),
      message: z.record(z.string(), z.unknown()),
    })
    .parse(JSON.parse(assertStr(data))).message;
}

function respondToScheduleRequest(
  mock: ReturnType<typeof createMockTransport>,
  request: Record<string, unknown>,
): void {
  const responseType =
    request.type === "schedule/create" ? "schedule/create/response" : "schedule/update/response";

  mock.triggerMessage(
    wrapSessionMessage({
      type: responseType,
      payload: {
        requestId: request.requestId,
        schedule: null,
        error: null,
      },
    }),
  );
}

const clients: DaemonClient[] = [];

afterEach(async () => {
  await Promise.all(clients.map((client) => client.close()));
  clients.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("guarded worker archive sends the parent and returns the daemon's refusal reason", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "guarded-archive-test",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen({ features: { guardedWorkerArchive: true } });
  await connecting;

  const parent = { serverId: "srv_test_1", agentId: "parent" };
  const archiving = client.archiveFinishedWorker("worker", parent);
  await expect.poll(() => mock.sent.length).toBe(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toMatchObject({
    type: "archive_agent_request",
    agentId: "worker",
    ifFinishedWorkerOf: parent,
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "rpc_error",
      payload: {
        requestId: request.requestId,
        requestType: "archive_agent_request",
        code: "archive_worker_failed",
        error: "Not archived: this worker failed.",
      },
    }),
  );
  await expect(archiving).resolves.toEqual({
    refused: "failed",
    message: "Not archived: this worker failed.",
  });
});

test("traces WebSocket frames, message types, and JSON parse duration", async () => {
  const mock = createMockTransport();
  const recorder = createTraceRecorder();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "trace_unit_test",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
    trace: recorder.trace,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen({ preserveSent: true });
  await connectPromise;

  const response = client.fetchAgents({ requestId: "diagnostic-request", scope: "active" });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "fetch_agents_response",
      payload: {
        requestId: "diagnostic-request",
        entries: [],
        pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
      },
    }),
  );
  await response;
  const spans = recorder.records.filter((record) => record.phase === "begin");
  expect(spans).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: "paseo.ws.frame.inbound",
        args: {
          kind: "text",
          size: expect.any(String),
          sizeUnit: "utf16-code-units",
          connectionAttempt: "1",
        },
      }),
      expect.objectContaining({ name: "paseo.ws.json.parse" }),
      expect.objectContaining({ name: "paseo.ws.validate" }),
      expect.objectContaining({
        name: "paseo.ws.message.outbound",
        args: {
          envelopeType: "session",
          messageType: "fetch_agents_request",
          requestId: "diagnostic-request",
          connectionAttempt: "1",
        },
      }),
      expect.objectContaining({
        name: "paseo.ws.message.inbound",
        args: {
          envelopeType: "session",
          messageType: "fetch_agents_response",
          requestId: "diagnostic-request",
          connectionAttempt: "1",
        },
      }),
      expect.objectContaining({
        name: "paseo.ws.dispatch",
        args: {
          messageType: "fetch_agents_response",
          requestId: "diagnostic-request",
          connectionAttempt: "1",
        },
      }),
    ]),
  );
  const stack: string[] = [];
  const parentage: [string, string | undefined][] = [];
  for (const record of recorder.records) {
    if (record.phase === "begin") {
      parentage.push([record.name, stack.at(-1)]);
      stack.push(record.name);
    } else {
      expect(stack.length).toBeGreaterThan(0);
      stack.pop();
    }
  }
  expect(stack).toEqual([]);
  expect(parentage).toContainEqual(["paseo.ws.frame.outbound", "paseo.ws.message.outbound"]);
  expect(parentage).toContainEqual(["paseo.ws.dispatch", "paseo.ws.frame.inbound"]);
  expect(JSON.stringify(recorder.records)).not.toContain("trace_unit_test");
});

test("does not infer browser automation capabilities from Electron runtime", async () => {
  vi.stubGlobal("navigator", {
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Paseo/0.1.89 Chrome/146 Electron/41.2.0 Safari/537.36",
  });
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "electron_unit_test",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen({ preserveSent: true });
  await connectPromise;

  const hello = z
    .object({
      type: z.literal("hello"),
      capabilities: z.record(z.string(), z.unknown()),
    })
    .parse(JSON.parse(assertStr(mock.sent[0])));
  expect(hello.capabilities[CLIENT_CAPS.browserHost]).toBeUndefined();
  expect(hello.capabilities[CLIENT_CAPS.selectiveAgentTimeline]).toBe(true);
});

test("advertises consumer-provided browser automation capabilities", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "browser_capability_unit_test",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
    capabilities: {
      [CLIENT_CAPS.browserHost]: {
        supportedCommands: [...BROWSER_AUTOMATION_COMMAND_NAMES],
        hostKind: "desktop app",
      },
    },
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen({ preserveSent: true });
  await connectPromise;

  const hello = z
    .object({
      type: z.literal("hello"),
      capabilities: z.record(z.string(), z.unknown()),
    })
    .parse(JSON.parse(assertStr(mock.sent[0])));
  expect(hello.capabilities[CLIENT_CAPS.browserHost]).toEqual({
    supportedCommands: [...BROWSER_AUTOMATION_COMMAND_NAMES],
    hostKind: "desktop app",
  });
});

test.each([
  { receipts: false, structured: false },
  { receipts: true, structured: false },
  { receipts: false, structured: true },
  { receipts: true, structured: true },
])(
  "legacy creation preserves the original payload with receipts=$receipts, structured=$structured",
  async ({ receipts, structured }) => {
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "receipt-gate",
      transportFactory: () => transport.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const connecting = client.connect();
    transport.triggerOpen({ features: { agentRequestReceipts: receipts } });
    await connecting;
    const input: CreateAgentRequestOptions = {
      config: {
        provider: "codex",
        cwd: "/project",
        title: "Explicit title",
        model: "gpt-5",
        modeId: "full-access",
      },
      workspaceId: "workspace",
      callerAgentId: "parent",
      origin: "agent",
      env: { CREATION_CONTEXT: "preserved" },
      labels: { source: "test" },
      idempotencyKey: "creation",
      clientMessageId: "first-message",
      initialPrompt: "Start this agent",
      images: [{ data: "aGVsbG8=", mimeType: "image/png" }],
      attachments: [
        {
          type: "github_pr",
          mimeType: "application/github-pr",
          number: 123,
          title: "Review this PR",
          url: "https://github.com/getpaseo/paseo/pull/123",
        },
      ],
      ...(structured ? { outputSchema: { type: "object" } } : {}),
    };
    const created = client.createAgent(input);
    void created.catch(() => {});
    const duplicate = client.createAgent(input);
    void duplicate.catch(() => {});
    expect(transport.sent).toHaveLength(1);
    const request = parseSentFrame(transport.sent[0]);
    expect(request).toMatchObject({
      type: "create_agent_request",
      config: input.config,
      workspaceId: input.workspaceId,
      callerAgentId: input.callerAgentId,
      origin: input.origin,
      env: input.env,
      labels: input.labels,
      clientMessageId: input.clientMessageId,
      initialPrompt: input.initialPrompt,
      images: input.images,
      attachments: input.attachments,
      ...(structured ? { outputSchema: input.outputSchema } : {}),
    });
    expect(request).not.toHaveProperty("idempotencyKey");
    transport.triggerMessage(
      wrapSessionMessage({
        type: "status",
        payload: {
          status: "agent_create_failed",
          requestId: request.requestId,
          error: "Provider failed",
        },
      }),
    );
    await expect(created).rejects.toThrow("Provider failed");
    await expect(duplicate).rejects.toThrow("Provider failed");
  },
);

test("keeps aggregate dashboard metrics working when a host has no scoped capability", async () => {
  const transport = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "legacy-dashboard",
    transportFactory: () => transport.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  transport.triggerOpen({ features: { dashboardMetrics: true } });
  await connecting;

  await expect(
    client.getDashboardScopedMetrics({ scope: { kind: "workspace", id: "workspace" } }),
  ).rejects.toThrow(/does not support scoped dashboard metrics/);
  expect(transport.sent).toEqual([]);
  const aggregate = client.getDashboardMetrics();
  const request = parseSentFrame(transport.sent[0]);
  expect(request).toMatchObject({ type: "dashboard.get_metrics.request" });
  transport.triggerMessage(
    wrapSessionMessage({
      type: "dashboard.get_metrics.response",
      payload: { requestId: request.requestId, samples: [], error: null },
    }),
  );
  await expect(aggregate).resolves.toMatchObject({ samples: [], error: null });
});

test.each([{ git: { createWorktree: true } }, { worktreeName: "legacy-worktree" }])(
  "legacy agent creation preserves placement %j",
  async (placement) => {
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "legacy-placement",
      transportFactory: () => transport.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const connecting = client.connect();
    transport.triggerOpen({ features: {} });
    await connecting;
    const created = client.createAgent({ provider: "codex", cwd: "/project", ...placement });
    const rejected = expect(created).rejects.toThrow("Provider failed after placement");
    const request = parseSentFrame(transport.sent[0]);
    expect(request).toMatchObject({ type: "create_agent_request", ...placement });
    transport.triggerMessage(
      wrapSessionMessage({
        type: "status",
        payload: {
          status: "agent_create_failed",
          requestId: request.requestId,
          error: "Provider failed after placement",
        },
      }),
    );
    await rejected;
  },
);

test.each([false, true])(
  "legacy workspace creation preserves availability with receipt support=%s",
  async (receipts) => {
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "legacy-workspace",
      transportFactory: () => transport.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const connecting = client.connect();
    transport.triggerOpen({ features: { workspaceRequestReceipts: receipts } });
    await connecting;
    const input = {
      source: { kind: "directory" as const, path: "/project" },
      idempotencyKey: "workspace",
    };
    const created = client.createWorkspace(input);
    void created.catch(() => {});
    const duplicate = client.createWorkspace(input);
    void duplicate.catch(() => {});
    expect(transport.sent).toHaveLength(1);
    const request = parseSentFrame(transport.sent[0]);
    expect(request).toMatchObject({ type: "workspace.create.request", source: input.source });
    expect(request.idempotencyKey).toBe(receipts ? input.idempotencyKey : undefined);
    transport.triggerMessage(
      wrapSessionMessage({
        type: "workspace.create.response",
        payload: {
          requestId: request.requestId,
          workspace: null,
          error: "Directory unavailable",
          setupTerminalId: null,
        },
      }),
    );
    await expect(created).resolves.toMatchObject({ error: "Directory unavailable" });
    await expect(duplicate).resolves.toMatchObject({ error: "Directory unavailable" });
  },
);

test.each(["agent", "workspace"] as const)(
  "a lost legacy %s response is not automatically replayed on reconnect",
  async (kind) => {
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "legacy-disconnect",
      transportFactory: () => transport.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const connecting = client.connect();
    transport.triggerOpen({ features: {} });
    await connecting;
    const creation =
      kind === "agent"
        ? client.createAgent({
            provider: "codex",
            cwd: "/project",
            initialPrompt: "Start once",
            idempotencyKey: "intent",
          })
        : client.createWorkspace({
            source: { kind: "directory", path: "/project" },
            idempotencyKey: "intent",
          });
    void creation.catch(() => {});
    expect(transport.sent).toHaveLength(1);
    transport.triggerClose({ code: 1006, reason: "Connection lost after dispatch" });
    await expect(creation).rejects.toThrow();
    const reconnecting = client.connect();
    transport.triggerOpen({ features: {} });
    await reconnecting;
    expect(transport.sent).toEqual([]);
  },
);

test.each(["agent", "workspace"] as const)(
  "an older Host without tool access support refuses a %s create without tools before sending",
  async (kind) => {
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "older-host-tool-access",
      transportFactory: () => transport.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const connecting = client.connect();
    transport.triggerOpen({ features: {} });
    await connecting;
    const agent = { provider: "codex", cwd: "/project", toolAccess: "none" as const };
    const creation =
      kind === "agent"
        ? client.createAgent({ ...agent, initialPrompt: "Chat only" })
        : client.createWorkspace({ source: { kind: "directory", path: "/project" }, agent });
    // An older Host would drop toolAccess and start the agent with every tool.
    await expect(creation).rejects.toThrow("Update the Paseo host to create agents without tools.");
    expect(transport.sent).toEqual([]);
  },
);

test("connection errors preserve legacy outcome flags and upstream context", () => {
  expect(
    isRequestOutcomeUnknown(
      new DaemonConnectionError("Lost reply", "DAEMON_CONNECTION_LOST", true),
    ),
  ).toBe(true);
  expect(
    isRequestOutcomeUnknown(new DaemonConnectionError("Not sent", "DAEMON_CONNECTION_LOST", false)),
  ).toBe(false);
  const cause = new Error("Transport closed");
  const error = new DaemonConnectionError("Lost reply", "DAEMON_CONNECTION_LOST", {
    serverId: "server-1",
    outcome: "unknown",
    cause,
  });
  expect(isRequestOutcomeUnknown(error)).toBe(true);
  expect(error.serverId).toBe("server-1");
  expect(error.cause).toBe(cause);
});

test("closing a client with a submitted owner command preserves the unknown outcome", async () => {
  const transport = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "owner-command-transport-replaced",
    transportFactory: () => transport.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  transport.triggerOpen({ features: { ownerCommand: true, ownerCommandSubmissionKey: true } });
  await connecting;
  const request = client
    .runOwnerCommand("sample", "printf sample", "in-flight")
    .catch((error: unknown) => error);
  expect(parseSentFrame(transport.sent[0])).toMatchObject({ requestId: "in-flight" });
  await client.close();
  expect(isRequestOutcomeUnknown(await request)).toBe(true);
});

test("a message whose reply is lost to a dropped connection has an unknown outcome", async () => {
  const transport = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "send-outcome-unknown",
    transportFactory: () => transport.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  transport.triggerOpen({ features: {} });
  await connecting;

  const sending = client.sendAgentMessage("agent-1", "hello", { messageId: "client-message" });
  const outcome = sending.then(
    () => null,
    (error: unknown) => error,
  );
  expect(transport.sent).toHaveLength(1);
  transport.triggerClose({ code: 1006, reason: "Liveness check timed out (15000ms)" });

  expect(isRequestOutcomeUnknown(await outcome)).toBe(true);
});

test("a message that never left the client is not an unknown outcome", async () => {
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "send-never-left",
    transportFactory: () => createMockTransport().transport,
    reconnect: { enabled: false },
  });
  clients.push(client);

  const error = await client.sendAgentMessage("agent-1", "hello").catch((e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  expect(isRequestOutcomeUnknown(error)).toBe(false);
});

test("Hub management requires daemon support before dispatching requests", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "hub_feature_gate_unit_test",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen();
  await connecting;

  await expect(client.getHubStatus()).rejects.toThrow(
    "Update the host to use Hub relationship management.",
  );
  expect(mock.sent).toEqual([]);
});

test("timeline observation consumes broadcasts from a host without selective delivery", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "timeline_legacy",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen({ features: {} });
  await connecting;
  const observation = client.observeTimeline(["agent"]);
  await expect(observation.ready).resolves.toMatchObject({ agentIds: ["agent"] });
  const updates: unknown[] = [];
  observation.subscribe({ snapshot: () => {}, update: (message) => updates.push(message) });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "agent_stream",
      payload: {
        agentId: "agent",
        timestamp: "2026-09-11T00:00:00Z",
        event: { type: "turn_completed", provider: "codex" },
      },
    }),
  );
  expect(updates).toEqual([expect.objectContaining({ type: "agent_stream" })]);
  await observation.release();
  expect(mock.sent).toEqual([]);
});

test("normalizes legacy and dedicated agent attention notifications", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "attention_normalization",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connect = client.connect();
  mock.triggerOpen();
  await connect;
  const notifications: unknown[] = [];
  client.onAgentAttentionRequired((notification) => notifications.push(notification));
  const payload = {
    agentId: "agent-a",
    reason: "finished",
    timestamp: "2026-07-12T00:00:00.000Z",
    shouldNotify: true,
  } as const;

  mock.triggerMessage(
    wrapSessionMessage({
      type: "agent_stream",
      payload: {
        agentId: payload.agentId,
        timestamp: payload.timestamp,
        event: { type: "attention_required", provider: "codex", ...payload },
      },
    }),
  );
  mock.triggerMessage(wrapSessionMessage({ type: "agent_attention_required", payload }));

  expect(notifications).toEqual([payload, payload]);
});

const noopLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

type PongMode = { kind: "answer"; delayMs: number } | { kind: "silent" };

class FakeDaemon {
  private onMessage: (data: unknown) => void = () => {};
  private onOpen: () => void = () => {};
  private onClose: (event?: unknown) => void = () => {};
  private onError: (event?: unknown) => void = () => {};
  private pongMode: PongMode = { kind: "answer", delayMs: 0 };
  private withheldPongs = 0;
  private pingsSentAt: number[] = [];
  private closeEvents: Array<{ code?: number; reason?: string }> = [];

  readonly transport: DaemonTransport = {
    send: (data) => {
      if (typeof data !== "string") {
        return;
      }
      const frame = JSON.parse(data) as {
        type?: string;
        message?: { type?: string; requestId: string; clientSentAt: number };
      };
      const sessionPing =
        frame.type === "session" && frame.message?.type === "ping" ? frame.message : null;
      if (frame.type !== "ping" && !sessionPing) {
        return;
      }
      this.pingsSentAt.push(performance.now());
      if (this.withheldPongs > 0) {
        this.withheldPongs -= 1;
        return;
      }
      if (this.pongMode.kind === "silent") {
        return;
      }
      const pong = sessionPing
        ? wrapSessionMessage({
            type: "pong",
            payload: { ...sessionPing, serverReceivedAt: Date.now(), serverSentAt: Date.now() },
          })
        : JSON.stringify({ type: "pong" });
      if (this.pongMode.delayMs === 0) {
        this.onMessage(pong);
        return;
      }
      setTimeout(() => {
        this.onMessage(pong);
      }, this.pongMode.delayMs);
    },
    close: (code?: number, reason?: string) => {
      this.closeEvents.push({ code, reason });
    },
    onMessage: (handler) => {
      this.onMessage = (data) => handler(data, typeof data !== "string");
      return () => {};
    },
    onOpen: (handler) => {
      this.onOpen = handler;
      return () => {};
    },
    onClose: (handler) => {
      this.onClose = handler;
      return () => {};
    },
    onError: (handler) => {
      this.onError = handler;
      return () => {};
    },
  };

  openConnection(): void {
    this.onOpen();
    this.onMessage(
      JSON.stringify({
        type: "session",
        message: {
          type: "status",
          payload: {
            status: "server_info",
            serverId: "srv_heartbeat_test",
            hostname: null,
            version: null,
          },
        },
      }),
    );
  }

  daemonAnswersPingsAfter(delay: "fast" | `${number}s`): void {
    this.pongMode = {
      kind: "answer",
      delayMs: delay === "fast" ? 0 : Number.parseFloat(delay) * 1000,
    };
  }

  daemonGoesSilent(): void {
    this.pongMode = { kind: "silent" };
  }

  daemonWithholdsNextPongThenAnswersFast(): void {
    this.withheldPongs += 1;
    this.daemonAnswersPingsAfter("fast");
  }

  daemonClosesWith(reason: string): void {
    this.onClose({ reason });
  }

  daemonSendsFrame(): void {
    this.onMessage(
      wrapSessionMessage({
        type: "pong",
        payload: { requestId: "unrelated", clientSentAt: 0, serverReceivedAt: 0, serverSentAt: 0 },
      }),
    );
  }

  triggerError(event?: unknown): void {
    this.onError(event);
  }

  pingTimestamps(): string[] {
    return this.pingsSentAt.map((timestamp) => `${timestamp / 1000}s`);
  }

  teardownCount(): number {
    return this.closeEvents.filter((event) => event.reason === "Liveness check timed out").length;
  }

  closesFromClient(): Array<{ code?: number; reason?: string }> {
    return this.closeEvents;
  }
}

class DaemonClientSession {
  private readonly daemon = new FakeDaemon();
  private readonly client: DaemonClient;

  constructor() {
    this.client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_heartbeat_test",
      logger: noopLogger,
      reconnect: { enabled: false },
      transportFactory: () => this.daemon.transport,
    });
    clients.push(this.client);
  }

  async connect(): Promise<void> {
    const connection = this.client.connect();
    this.daemon.openConnection();
    await connection;
  }

  async advance(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
  }

  daemonAnswersPingsAfter(delay: "fast" | `${number}s`): void {
    this.daemon.daemonAnswersPingsAfter(delay);
  }

  daemonGoesSilent(): void {
    this.daemon.daemonGoesSilent();
  }

  daemonWithholdsNextPongThenAnswersFast(): void {
    this.daemon.daemonWithholdsNextPongThenAnswersFast();
  }

  daemonClosesWith(reason: string): void {
    this.daemon.daemonClosesWith(reason);
  }

  pingTimestamps(): string[] {
    return this.daemon.pingTimestamps();
  }

  state(): ReturnType<DaemonClient["getConnectionState"]> {
    return this.client.getConnectionState();
  }

  lastError(): string | null {
    return this.client.lastError;
  }

  teardownCount(): number {
    return this.daemon.teardownCount();
  }

  closesFromClient(): Array<{ code?: number; reason?: string }> {
    return this.daemon.closesFromClient();
  }

  lastLivenessRttMs(): number | null {
    return this.client.getLastLivenessRttMs();
  }

  measureLatency(input: { timeoutMs: number }): Promise<number> {
    return this.client.measureLatency(input);
  }
}

function useHeartbeatClock(): void {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"],
  });
}

test("dedupes in-flight checkout status requests per agentId", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const p1 = client.getCheckoutStatus("/tmp/project");
  const p2 = client.getCheckoutStatus("/tmp/project");

  expect(mock.sent).toHaveLength(1);

  const request = parseSentFrame(mock.sent[0]);

  const response = {
    type: "session",
    message: {
      type: "checkout_status_response",
      payload: {
        cwd: "/tmp/project",
        error: null,
        requestId: request.requestId,
        isGit: false,
        isPaseoOwnedWorktree: false,
        repoRoot: null,
        currentBranch: null,
        isDirty: null,
        baseRef: null,
        aheadBehind: null,
        aheadOfOrigin: null,
        behindOfOrigin: null,
        hasRemote: false,
        remoteUrl: null,
      },
    },
  };

  mock.triggerMessage(JSON.stringify(response));
  const [r1, r2] = await Promise.all([p1, p2]);
  expect(r1).toMatchObject({
    cwd: "/tmp/project",
    requestId: request.requestId,
    isGit: false,
  });
  expect(r2).toMatchObject({
    cwd: "/tmp/project",
    requestId: request.requestId,
    isGit: false,
  });

  // After completion, a new call should issue a new request.
  const p3 = client.getCheckoutStatus("/tmp/project");
  expect(mock.sent).toHaveLength(2);

  const request2 = parseSentFrame(mock.sent[1]);

  mock.triggerMessage(
    JSON.stringify({
      ...response,
      message: {
        ...response.message,
        payload: { ...response.message.payload, requestId: request2.requestId },
      },
    }),
  );

  await expect(p3).resolves.toMatchObject({
    cwd: "/tmp/project",
    requestId: request2.requestId,
    isGit: false,
  });
});

test("passes password as HTTP bearer header and WebSocket subprotocol", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();
  const transportFactory = vi.fn(() => mock.transport);

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    password: "shared-secret",
    logger,
    reconnect: { enabled: false },
    transportFactory,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  expect(transportFactory).toHaveBeenCalledWith({
    url: "ws://test",
    headers: { Authorization: "Bearer shared-secret" },
    protocols: ["paseo.bearer.shared-secret"],
  });
});

test("keeps relay upgrade credentials out of the socket request", async () => {
  const mock = createMockTransport();
  const requests: Array<{ url: string; headers?: Record<string, string>; protocols?: string[] }> =
    [];
  const client = new DaemonClient({
    url: "ws://relay.test/ws?role=client&serverId=srv_test&v=2",
    clientId: "clsk_relay_auth_test",
    password: "shared-secret",
    authHeader: "Bearer shared-secret",
    e2ee: { enabled: true, daemonPublicKeyB64: "daemon-public-key" },
    reconnect: { enabled: false },
    transportFactory: (request) => {
      requests.push(request);
      return mock.transport;
    },
  });
  clients.push(client);
  const connecting = client.connect();
  void connecting.catch(() => {});
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]).toEqual({ url: "ws://relay.test/ws?role=client&serverId=srv_test&v=2" });
  await client.close();
  await expect(connecting).rejects.toThrow("Daemon client closed");
});

test("keeps relay upgrade credentials out of the socket request without E2EE", async () => {
  const mock = createMockTransport();
  const requests: Array<{ url: string; headers?: Record<string, string>; protocols?: string[] }> =
    [];
  const client = new DaemonClient({
    url: "ws://relay.test/ws?role=client&serverId=srv_test&v=2",
    clientId: "clsk_relay_header_test",
    authHeader: "Bearer synthetic-review-token",
    reconnect: { enabled: false },
    transportFactory: (request) => {
      requests.push(request);
      return mock.transport;
    },
  });
  clients.push(client);
  const connecting = client.connect();
  void connecting.catch(() => {});
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]).toEqual({ url: "ws://relay.test/ws?role=client&serverId=srv_test&v=2" });
  await client.close();
  await expect(connecting).rejects.toThrow("Daemon client closed");
});

test("refuses relay password auth without an encrypted hello", async () => {
  const requests: unknown[] = [];
  const client = new DaemonClient({
    url: "ws://relay.test/ws?role=client&serverId=srv_test&v=2",
    clientId: "clsk_unencrypted_relay_test",
    password: "shared-secret",
    connectTimeoutMs: 50,
    reconnect: { enabled: false },
    transportFactory: (request) => {
      requests.push(request);
      return createMockTransport().transport;
    },
  });
  clients.push(client);
  await expect(client.connect()).rejects.toThrow("Relay credentials require E2EE");
  expect(requests).toEqual([]);
});

test("stops reconnecting after a password rejection on an established connection", async () => {
  const socket = createMockTransport();
  let attempts = 0;
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_reconnect_auth_test",
    password: "old-secret",
    reconnect: { enabled: true, baseDelayMs: 1, maxDelayMs: 1 },
    transportFactory: () => {
      attempts += 1;
      return socket.transport;
    },
  });
  clients.push(client);
  const connected = client.connect();
  socket.triggerOpen();
  await connected;
  socket.triggerMessage(JSON.stringify({ type: "hello.rejected", reason: "incorrect_password" }));
  socket.triggerClose({ code: 4003, reason: "Incorrect password" });
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(client.authFailureReason).toBe("incorrect_password");
  expect(attempts).toBe(1);
});

test("sends a password containing spaces in hello without an invalid WebSocket subprotocol", async () => {
  const mock = createMockTransport();
  const transportFactory = vi.fn(() => mock.transport);
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    password: "two words",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory,
  });
  clients.push(client);
  const connected = client.connect();
  mock.triggerOpen({ preserveSent: true });
  await connected;
  expect(transportFactory).toHaveBeenCalledWith({
    url: "ws://test",
    headers: {},
  });
  expect(JSON.parse(assertStr(mock.sent[0]))).toMatchObject({
    type: "hello",
    auth: { kind: "password", password: "two words" },
  });
});

test("uses a local credential over a saved password when the desktop bridge provides one", async () => {
  const mock = createMockTransport();
  const transportFactory = vi.fn(() => mock.transport);
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "desktop-managed",
    password: "stale-password",
    localCredential: async () => "current-local-token",
    reconnect: { enabled: false },
    transportFactory,
  });
  clients.push(client);
  const connected = client.connect();
  await vi.waitFor(() => expect(transportFactory).toHaveBeenCalled());
  mock.triggerOpen({ preserveSent: true });
  await connected;
  expect(transportFactory).toHaveBeenCalledWith({ url: "ws://test", headers: {} });
  expect(JSON.parse(assertStr(mock.sent[0]))).toMatchObject({
    type: "hello",
    auth: { kind: "localCredential", token: "current-local-token" },
  });
});

test("prefers desktopCredential over localCredential and saved password when provided", async () => {
  const mock = createMockTransport();
  const transportFactory = vi.fn(() => mock.transport);
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "desktop-owned",
    password: "stale-password",
    desktopCredential: async () => "desktop-spawn-token",
    localCredential: async () => "disk-local-token",
    reconnect: { enabled: false },
    transportFactory,
  });
  clients.push(client);
  const connected = client.connect();
  await vi.waitFor(() => expect(transportFactory).toHaveBeenCalled());
  mock.triggerOpen({ preserveSent: true });
  await connected;
  expect(transportFactory).toHaveBeenCalledWith({ url: "ws://test", headers: {} });
  expect(JSON.parse(assertStr(mock.sent[0]))).toMatchObject({
    type: "hello",
    auth: { kind: "desktopCredential", token: "desktop-spawn-token" },
  });
});

test("uses the saved host password when the desktop bridge has no credential for the target", async () => {
  const mock = createMockTransport();
  const transportFactory = vi.fn(() => mock.transport);
  const localCredential = vi.fn(async () => undefined);
  const client = new DaemonClient({
    url: "ws://remote-host",
    clientId: "remote-saved-host",
    password: "saved-password",
    localCredential,
    reconnect: { enabled: false },
    transportFactory,
  });
  clients.push(client);
  const connected = client.connect();
  await vi.waitFor(() => expect(transportFactory).toHaveBeenCalled());
  mock.triggerOpen({ preserveSent: true });
  await connected;
  expect(localCredential).toHaveBeenCalledOnce();
  expect(JSON.parse(assertStr(mock.sent[0]))).toMatchObject({
    type: "hello",
    auth: { kind: "password", password: "saved-password" },
  });
});

test("advertises client capabilities in hello", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
    capabilities: {
      browser_host: {
        supportedCommands: ["list_tabs"],
        hostKind: "desktop app",
      },
    },
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen({ preserveSent: true });
  await connectPromise;

  expect(mock.sent).toHaveLength(1);
  expect(JSON.parse(assertStr(mock.sent[0]))).toEqual({
    type: "hello",
    clientId: "clsk_unit_test",
    clientType: "cli",
    protocolVersion: 1,
    capabilities: {
      all_providers: true,
      selective_agent_timeline: true,
      timeline_replacement_invalidation: true,
      provider_snapshot_references: true,
      explicit_event_subscriptions: true,
      owned_subscriptions: true,
      binary_chunking_v1: true,
      compact_provider_snapshots: true,
      conversation_import_keep_alive: true,
      custom_mode_icons: true,
      project_updates: true,
      provider_subagents: true,
      projected_subagent_timeline: true,
      reasoning_merge_enum: true,
      terminal_reflowable_snapshot: true,
      terminal_chunked_replay: true,
      timeline_notifications: true,
      plugin_timeline_items: true,
      profile_switch_timeline: true,
      profile_switch_stop_turn: true,
      checklist_review_status: true,
      checklist_blocked_status: true,
      plugin_binary_payloads: true,
      workspace_setup_blocked: true,
      workspace_setup_observation: true,
      waiting_question_answers: true,
      preview_models: true,
      hello_rejection: true,
      browser_host: {
        supportedCommands: ["list_tabs"],
        hostKind: "desktop app",
      },
    },
  });
});

test("allows callers to disable default client capabilities", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_capability_override_test",
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
    capabilities: {
      [CLIENT_CAPS.projectUpdates]: false,
    },
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen({ preserveSent: true });
  await connectPromise;

  const hello = z
    .object({
      type: z.literal("hello"),
      capabilities: z.record(z.string(), z.unknown()),
    })
    .parse(JSON.parse(assertStr(mock.sent[0])));
  expect(hello.capabilities[CLIENT_CAPS.projectUpdates]).toBe(false);
});

test("sends new-agent run options when creating schedules", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const createPromise = client.scheduleCreate({
    requestId: "request-1",
    prompt: "Run the task",
    cadence: { type: "cron", expression: "* * * * *" },
    target: {
      type: "new-agent",
      config: {
        provider: "claude",
        cwd: "/tmp/project",
        thinkingOptionId: "think-hard",
        archiveOnFinish: false,
        isolation: "worktree",
      },
    },
  });

  const request = parseSentFrame(mock.sent[0]);
  expect(request).toEqual({
    type: "schedule/create",
    requestId: "request-1",
    prompt: "Run the task",
    cadence: { type: "cron", expression: "* * * * *" },
    target: {
      type: "new-agent",
      config: {
        provider: "claude",
        cwd: "/tmp/project",
        thinkingOptionId: "think-hard",
        archiveOnFinish: false,
        isolation: "worktree",
      },
    },
  });

  respondToScheduleRequest(mock, request);
  await expect(createPromise).resolves.toEqual({
    requestId: "request-1",
    schedule: null,
    error: null,
  });
});

test("sends new-agent run options when updating schedules", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const updatePromise = client.scheduleUpdate({
    id: "schedule-1",
    requestId: "request-1",
    newAgentConfig: {
      thinkingOptionId: "think-hard",
      archiveOnFinish: false,
      isolation: "worktree",
    },
  });

  const request = parseSentFrame(mock.sent[0]);
  expect(request).toEqual({
    type: "schedule/update",
    requestId: "request-1",
    scheduleId: "schedule-1",
    newAgentConfig: {
      thinkingOptionId: "think-hard",
      archiveOnFinish: false,
      isolation: "worktree",
    },
  });

  respondToScheduleRequest(mock, request);
  await expect(updatePromise).resolves.toEqual({
    requestId: "request-1",
    schedule: null,
    error: null,
  });
});

test("sends typed browser automation execute responses", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  client.sendBrowserAutomationExecuteResponse({
    type: "browser.automation.execute.response",
    payload: {
      requestId: "req-1",
      ok: true,
      result: { command: "list_tabs", tabs: [] },
    },
  });

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "browser.automation.execute.response",
    payload: {
      requestId: "req-1",
      ok: true,
      result: { command: "list_tabs", tabs: [] },
    },
  });
});

test("does not reconnect after close when ensureConnected is called", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;
  expect(client.getConnectionState().status).toBe("connected");

  await client.close();
  expect(client.getConnectionState().status).toBe("disposed");

  client.ensureConnected();
  expect(client.getConnectionState().status).toBe("disposed");
});

test("ensureConnected reconnects immediately without leaving the scheduled retry armed", async () => {
  useHeartbeatClock();
  try {
    const first = createMockTransport();
    const second = createMockTransport();
    const third = createMockTransport();
    const transports = [first, second, third];
    let transportIndex = 0;
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_immediate_reconnect",
      reconnect: { enabled: true, baseDelayMs: 1_500, maxDelayMs: 1_500 },
      transportFactory: () => {
        const transport = transports[transportIndex];
        if (!transport) throw new Error("unexpected extra reconnect");
        transportIndex += 1;
        return transport.transport;
      },
    });
    clients.push(client);

    const initialConnect = client.connect();
    first.triggerOpen();
    await initialConnect;
    first.triggerClose({ code: 1001, reason: "app resumed" });
    expect(client.getConnectionState().status).toBe("disconnected");

    client.ensureConnected();
    expect(client.getConnectionState().status).toBe("connecting");
    expect(transportIndex).toBe(2);

    second.triggerOpen();
    expect(client.getConnectionState().status).toBe("connected");
    await vi.advanceTimersByTimeAsync(1_500);

    expect(client.getConnectionState().status).toBe("connected");
    expect(transportIndex).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

test("connect during a scheduled retry reconnects immediately without leaving the retry armed", async () => {
  useHeartbeatClock();
  try {
    const first = createMockTransport();
    const second = createMockTransport();
    const third = createMockTransport();
    const transports = [first, second, third];
    let transportIndex = 0;
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_explicit_reconnect",
      reconnect: { enabled: true, baseDelayMs: 1_500, maxDelayMs: 1_500 },
      transportFactory: () => {
        const transport = transports[transportIndex];
        if (!transport) throw new Error("unexpected extra reconnect");
        transportIndex += 1;
        return transport.transport;
      },
    });
    clients.push(client);

    const initialConnect = client.connect();
    first.triggerOpen();
    await initialConnect;
    first.triggerClose({ code: 1001, reason: "daemon restarted" });
    expect(client.getConnectionState().status).toBe("disconnected");

    const reconnect = client.connect();
    expect(client.getConnectionState().status).toBe("connecting");
    expect(transportIndex).toBe(2);

    second.triggerOpen();
    await reconnect;
    expect(client.getConnectionState().status).toBe("connected");
    await vi.advanceTimersByTimeAsync(1_500);

    expect(client.getConnectionState().status).toBe("connected");
    expect(transportIndex).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

test("polls quickly after the daemon announces a shutdown, then backs off normally again", async () => {
  useHeartbeatClock();
  try {
    const transports: Array<ReturnType<typeof createMockTransport>> = [];
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_restart_reconnect",
      reconnect: { enabled: true, baseDelayMs: 1_500, maxDelayMs: 30_000 },
      transportFactory: () => {
        const transport = createMockTransport();
        transports.push(transport);
        return transport.transport;
      },
    });
    clients.push(client);

    const initialConnect = client.connect();
    transports[0]!.triggerOpen();
    await initialConnect;

    transports[0]!.triggerClose({ code: 1001, reason: "Server shutting down" });
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await vi.advanceTimersByTimeAsync(499);
      expect(transports).toHaveLength(attempt);
      await vi.advanceTimersByTimeAsync(1);
      expect(transports).toHaveLength(attempt + 1);
      // The replacement is not listening yet; the proxy refuses the upgrade.
      transports[attempt]!.triggerClose({ code: 1006, reason: "" });
    }
    await vi.advanceTimersByTimeAsync(500);
    transports[4]!.triggerOpen();
    expect(client.getConnectionState().status).toBe("connected");

    // An ordinary network drop keeps the exponential backoff.
    transports[4]!.triggerClose({ code: 1006, reason: "" });
    await vi.advanceTimersByTimeAsync(1_499);
    expect(transports).toHaveLength(5);
    await vi.advanceTimersByTimeAsync(1);
    expect(transports).toHaveLength(6);
  } finally {
    vi.useRealTimers();
  }
});

test("a daemon that keeps refusing after its shutdown is polled quickly for one minute only", async () => {
  useHeartbeatClock();
  try {
    const transports: Array<ReturnType<typeof createMockTransport>> = [];
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_restart_window",
      reconnect: { enabled: true, baseDelayMs: 1_500, maxDelayMs: 30_000 },
      transportFactory: () => {
        const transport = createMockTransport();
        transports.push(transport);
        // A daemon that is still starting answers every attempt with the same shutdown close.
        queueMicrotask(() =>
          transport.triggerClose({ code: 1001, reason: "Server shutting down" }),
        );
        return transport.transport;
      },
    });
    clients.push(client);

    void client.connect().catch(() => undefined);
    await vi.advanceTimersByTimeAsync(60_000);
    const attemptsInWindow = transports.length;
    expect(attemptsInWindow).toBe(121);

    await vi.advanceTimersByTimeAsync(1_499);
    expect(transports).toHaveLength(attemptsInWindow);
    await vi.advanceTimersByTimeAsync(1);
    expect(transports).toHaveLength(attemptsInWindow + 1);
  } finally {
    vi.useRealTimers();
  }
});

test("disabling reconnect cancels a pending retry until explicitly resumed", async () => {
  useHeartbeatClock();
  try {
    const first = createMockTransport();
    const second = createMockTransport();
    const transports = [first, second];
    let transportIndex = 0;
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_paused_reconnect",
      reconnect: { enabled: true, baseDelayMs: 1_500, maxDelayMs: 1_500 },
      transportFactory: () => {
        const transport = transports[transportIndex];
        if (!transport) throw new Error("unexpected extra reconnect");
        transportIndex += 1;
        return transport.transport;
      },
    });
    clients.push(client);

    const initialConnect = client.connect();
    first.triggerOpen();
    await initialConnect;
    first.triggerClose({ code: 1001, reason: "app backgrounded" });

    client.setReconnectEnabled(false);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(client.getConnectionState().status).toBe("disconnected");
    expect(transportIndex).toBe(1);

    client.setReconnectEnabled(true);
    client.ensureConnected();
    expect(client.getConnectionState().status).toBe("connecting");
    expect(transportIndex).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

test("keeps the transport connected when a session RPC ping times out", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;
  expect(client.getConnectionState().status).toBe("connected");

  await expect(client.ping({ timeoutMs: 1 })).rejects.toThrow("Timeout waiting for message");

  expect(client.getConnectionState().status).toBe("connected");
});

test("waits for the daemon to acknowledge push token revocation", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_push_revocation",
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connectPromise = client.connect();
  mock.triggerOpen({ features: { pushTokenRevocation: true } });
  await connectPromise;

  const revocation = client.unregisterPushToken("ExponentPushToken[test-device]");
  const request = parseSentFrame(mock.sent.at(-1));
  expect(request).toMatchObject({
    type: "push.unregister.request",
    token: "ExponentPushToken[test-device]",
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "push.unregister.response",
      payload: { requestId: request.requestId },
    }),
  );

  await revocation;
});

test("browser push requests go only to a host that offers them to this connection", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_web_push",
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connectPromise = client.connect();
  mock.triggerOpen({ features: {} });
  await connectPromise;
  const sentBefore = mock.sent.length;
  const subscription = {
    endpoint: "https://fcm.googleapis.com/fcm/send/device",
    keys: { p256dh: "key", auth: "secret" },
  };

  // An older daemon's strict schema would reject the unknown request type.
  expect(client.webPushPublicKey()).toBeNull();
  await expect(client.subscribeWebPush(subscription)).rejects.toThrow(/does not offer/);
  await expect(client.unsubscribeWebPush(subscription.endpoint)).rejects.toThrow(/does not offer/);
  expect(mock.sent).toHaveLength(sentBefore);
});

test("bounds the wait for push token revocation", async () => {
  useHeartbeatClock();
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_push_revocation_timeout",
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connectPromise = client.connect();
  mock.triggerOpen({ features: { pushTokenRevocation: true } });
  await connectPromise;

  const revocation = client.unregisterPushToken("ExponentPushToken[test-device]");
  const rejection = expect(revocation).rejects.toThrow("Timeout waiting for message (2000ms)");
  await vi.advanceTimersByTimeAsync(1_999);
  expect(client.getConnectionState().status).toBe("connected");

  await vi.advanceTimersByTimeAsync(1);
  await rejection;
  expect(client.getConnectionState().status).toBe("connected");
});

test("defaults session RPC waiters to sixty seconds", async () => {
  useHeartbeatClock();
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.fetchAgent({
    agentId: "agent-1",
    requestId: "req-agent-1",
  });
  let settled = false;
  void responsePromise.then(
    () => {
      settled = true;
      return undefined;
    },
    () => {
      settled = true;
      return undefined;
    },
  );

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "fetch_agent_request",
    requestId: "req-agent-1",
    agentId: "agent-1",
  });

  await vi.advanceTimersByTimeAsync(59_999);
  expect(settled).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  await expect(responsePromise).rejects.toThrow("Timeout waiting for message (60000ms)");
});

test("honors explicit fetchAgent timeout below the session RPC default", async () => {
  useHeartbeatClock();
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.fetchAgent({
    agentId: "agent-1",
    requestId: "req-agent-1",
    timeout: 5_000,
  });
  let settled = false;
  void responsePromise.then(
    () => {
      settled = true;
      return undefined;
    },
    () => {
      settled = true;
      return undefined;
    },
  );

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "fetch_agent_request",
    requestId: "req-agent-1",
    agentId: "agent-1",
  });

  await vi.advanceTimersByTimeAsync(4_999);
  expect(settled).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  await expect(responsePromise).rejects.toThrow("Timeout waiting for message (5000ms)");
});

test("preserves legacy fetchAgent id overload", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.fetchAgent("agent-1", "req-agent-legacy");

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "fetch_agent_request",
    requestId: "req-agent-legacy",
    agentId: "agent-1",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "fetch_agent_response",
      payload: {
        requestId: "req-agent-legacy",
        agent: null,
        project: null,
        error: "legacy fetch sentinel",
      },
    }),
  );

  await expect(responsePromise).rejects.toThrow("legacy fetch sentinel");
});

test.each([undefined, false, true])(
  "loads history with whole-turn and retry support advertised as %s",
  async (wholeTurnTimeline) => {
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "history-compatibility",
      reconnect: { enabled: false },
      transportFactory: () => transport.transport,
    });
    clients.push(client);
    const connected = client.connect();
    transport.triggerOpen({
      features:
        wholeTurnTimeline === undefined
          ? {}
          : { wholeTurnTimeline, agentTimelineHistoryRetry: wholeTurnTimeline },
    });
    await connected;

    const requests = [
      { direction: "tail" as const },
      { direction: "before" as const, cursor: { epoch: "epoch-1", seq: 50 } },
      { direction: "after" as const, cursor: { epoch: "epoch-1", seq: 50 } },
      { direction: "before" as const, cursor: { epoch: "epoch-1", seq: 80 }, mergeWindow: true },
    ];
    for (const [index, request] of requests.entries()) {
      const requestId = `history-${index}`;
      const result = client.fetchAgentTimeline("agent-1", {
        ...request,
        requestId,
        wholeTurns: true,
        retryHistory: index === 0,
        limit: 40,
        projection: "projected",
      });
      // Attach immediately so the old rejection is captured by the regression.
      const completed = expect(result).resolves.toMatchObject({ requestId, entries: [] });
      expect(parseSentFrame(transport.sent.at(-1))).toEqual({
        type: "fetch_agent_timeline_request",
        agentId: "agent-1",
        requestId,
        ...request,
        limit: 40,
        projection: "projected",
        ...(wholeTurnTimeline === true ? { wholeTurns: true } : {}),
        ...(wholeTurnTimeline === true && index === 0 ? { retryHistory: true } : {}),
      });
      transport.triggerMessage(
        wrapSessionMessage({
          type: "fetch_agent_timeline_response",
          payload: {
            requestId,
            agentId: "agent-1",
            agent: null,
            direction: request.direction,
            projection: "projected",
            epoch: "epoch-1",
            reset: false,
            staleCursor: false,
            gap: false,
            window: { minSeq: 0, maxSeq: 0, nextSeq: 1 },
            startCursor: null,
            endCursor: null,
            hasOlder: false,
            hasNewer: false,
            entries: [],
            error: null,
          },
        }),
      );
      await completed;
    }
  },
);

test("honors explicit fetchAgentTimeline timeout below the session RPC default", async () => {
  useHeartbeatClock();
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.fetchAgentTimeline("agent-1", {
    requestId: "req-timeline-1",
    direction: "tail",
    limit: 0,
    projection: "projected",
    timeout: 2_000,
  });
  let settled = false;
  void responsePromise.then(
    () => {
      settled = true;
      return undefined;
    },
    () => {
      settled = true;
      return undefined;
    },
  );

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "fetch_agent_timeline_request",
    requestId: "req-timeline-1",
    agentId: "agent-1",
    direction: "tail",
    limit: 0,
    projection: "projected",
  });

  await vi.advanceTimersByTimeAsync(1_999);
  expect(settled).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  await expect(responsePromise).rejects.toThrow("Timeout waiting for message (2000ms)");
});

test("lists the full agent prompt index", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.listAgentTimelinePrompts("agent-1", {
    requestId: "req-prompts-1",
  });

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "agent.timeline.list_prompts.request",
    requestId: "req-prompts-1",
    agentId: "agent-1",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "agent.timeline.list_prompts.response",
      payload: {
        requestId: "req-prompts-1",
        agentId: "agent-1",
        epoch: "epoch-1",
        prompts: [{ seq: 1, timestamp: "2026-01-01T00:00:00.000Z", preview: "First prompt" }],
        error: null,
      },
    }),
  );

  await expect(responsePromise).resolves.toMatchObject({
    epoch: "epoch-1",
    prompts: [{ seq: 1, preview: "First prompt" }],
  });
});

test("honors explicit fetchAgents timeout below the session RPC default", async () => {
  useHeartbeatClock();
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.fetchAgents({
    requestId: "req-agents-1",
    scope: "active",
    timeout: 1_200,
  });
  let settled = false;
  void responsePromise.then(
    () => {
      settled = true;
      return undefined;
    },
    () => {
      settled = true;
      return undefined;
    },
  );

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "fetch_agents_request",
    requestId: "req-agents-1",
    scope: "active",
  });

  await vi.advanceTimersByTimeAsync(1_199);
  expect(settled).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  await expect(responsePromise).rejects.toThrow("Timeout waiting for message (1200ms)");
});

test("honors explicit shutdownServer timeout below the session RPC default", async () => {
  useHeartbeatClock();
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.shutdownServer({
    requestId: "req-shutdown-1",
    timeout: 1_500,
  });
  let settled = false;
  void responsePromise.then(
    () => {
      settled = true;
      return undefined;
    },
    () => {
      settled = true;
      return undefined;
    },
  );

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "shutdown_server_request",
    requestId: "req-shutdown-1",
  });

  await vi.advanceTimersByTimeAsync(1_499);
  expect(settled).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  await expect(responsePromise).rejects.toThrow("Timeout waiting for message (1500ms)");
});

test("honors explicit getDaemonStatus timeout below the session RPC default", async () => {
  useHeartbeatClock();
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen({ features: { daemonStatusRpc: true } });
  await connectPromise;

  const responsePromise = client.getDaemonStatus({
    requestId: "req-daemon-status-1",
    timeout: 1_500,
  });
  let settled = false;
  void responsePromise.then(
    () => {
      settled = true;
      return undefined;
    },
    () => {
      settled = true;
      return undefined;
    },
  );

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "daemon.get_status.request",
    requestId: "req-daemon-status-1",
  });

  await vi.advanceTimersByTimeAsync(1_499);
  expect(settled).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  await expect(responsePromise).rejects.toThrow("Timeout waiting for message (1500ms)");
});

test("honors explicit getDaemonPairingOffer timeout below the session RPC default", async () => {
  useHeartbeatClock();
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.getDaemonPairingOffer({
    requestId: "req-pairing-offer-1",
    timeout: 1_500,
  });
  let settled = false;
  void responsePromise.then(
    () => {
      settled = true;
      return undefined;
    },
    () => {
      settled = true;
      return undefined;
    },
  );

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "daemon.get_pairing_offer.request",
    requestId: "req-pairing-offer-1",
  });

  await vi.advanceTimersByTimeAsync(1_499);
  expect(settled).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  await expect(responsePromise).rejects.toThrow("Timeout waiting for message (1500ms)");
});

test("gates config reload on the daemon capability", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  await expect(client.reloadDaemonConfig("reload-old-host")).rejects.toThrow(
    "Update the host to reload daemon configuration.",
  );
  expect(mock.sent).toEqual([]);
});

async function originClient(capability = true) {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "origin_test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connected = client.connect();
  mock.triggerOpen({ features: { guardedOriginAdmission: capability } });
  await connected;
  const serverId = client.getLastServerInfoMessage()?.serverId;
  if (!serverId) throw new Error("Expected serving identity");
  return { mock, client, serverId };
}

test("origin admission gates old hosts and wrong serving identities before transmission", async () => {
  const old = await originClient(false);
  await expect(
    old.client.admitOrigin({
      expectedServerId: old.serverId,
      origin: "https://preview.example",
      expectedPersistedOrigins: [],
      expectedActiveOrigins: [],
    }),
  ).rejects.toThrow("Update the host");
  expect(old.mock.sent).toEqual([]);
  const current = await originClient();
  await expect(
    current.client.admitOrigin({
      expectedServerId: "srv_other",
      origin: "https://preview.example",
      expectedPersistedOrigins: [],
      expectedActiveOrigins: [],
    }),
  ).rejects.toThrow("expected serving identity");
  expect(current.mock.sent).toEqual([]);
});

test("origin inspection sends one nonqueued host-bound observation request", async () => {
  const { client, mock, serverId } = await originClient();
  const response = client.inspectOriginAdmission({
    expectedServerId: serverId,
    requestId: "inspect-origin",
  });
  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "daemon.config.get_origin_admission.request",
    requestId: "inspect-origin",
    expectedServerId: serverId,
  });
  const payload = {
    requestId: "inspect-origin",
    serverId,
    observedAt: "2026-10-09T00:00:00Z",
    state: "ready",
    reason: null,
    persistedOrigins: ["https://disk.example"],
    activeOrigins: ["https://active.example"],
  };
  mock.triggerMessage(
    wrapSessionMessage({ type: "daemon.config.get_origin_admission.response", payload }),
  );
  await expect(response).resolves.toEqual(payload);
});

test("origin admission captures input and verifies separate addition flags and lists", async () => {
  const { client, mock, serverId } = await originClient();
  const input = {
    requestId: "admit-origin",
    expectedServerId: serverId,
    origin: "https://preview.example",
    expectedPersistedOrigins: [],
    expectedActiveOrigins: ["https://preview.example"],
  };
  const response = client.admitOrigin(input);
  input.expectedServerId = "srv_unverified";
  input.expectedActiveOrigins.push("https://unshown.example");
  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "daemon.config.admit_origin.request",
    requestId: "admit-origin",
    expectedServerId: serverId,
    origin: "https://preview.example",
    expectedPersistedOrigins: [],
    expectedActiveOrigins: ["https://preview.example"],
  });
  const payload = {
    requestId: "admit-origin",
    serverId,
    observedAt: "2026-10-09T00:00:00Z",
    state: "applied",
    origin: "https://preview.example",
    addedToPersisted: true,
    addedToActive: false,
    persistedOrigins: ["https://preview.example"],
    activeOrigins: ["https://preview.example"],
  };
  mock.triggerMessage(wrapSessionMessage({ type: "daemon.config.admit_origin.response", payload }));
  await expect(response).resolves.toEqual(payload);
  expect(mock.sent).toHaveLength(1);
});

test("origin admission rejects contradictory successful postconditions without replay", async () => {
  const { client, mock, serverId } = await originClient();
  const response = client.admitOrigin({
    requestId: "bad-result",
    expectedServerId: serverId,
    origin: "https://preview.example",
    expectedPersistedOrigins: [],
    expectedActiveOrigins: [],
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "daemon.config.admit_origin.response",
      payload: {
        requestId: "bad-result",
        serverId,
        observedAt: "2026-10-09T00:00:00Z",
        state: "applied",
        origin: "https://preview.example",
        addedToPersisted: false,
        addedToActive: true,
        persistedOrigins: ["https://preview.example"],
        activeOrigins: ["https://preview.example"],
      },
    }),
  );
  await expect(response).rejects.toThrow("Reconcile without replay");
  expect(mock.sent).toHaveLength(1);
});

test("origin admission retains uncertain native outcome without a second request", async () => {
  const { client, mock, serverId } = await originClient();
  const response = client.admitOrigin({
    requestId: "uncertain-result",
    expectedServerId: serverId,
    origin: "https://preview.example",
    expectedPersistedOrigins: [],
    expectedActiveOrigins: [],
  });
  const payload = {
    requestId: "uncertain-result",
    serverId,
    observedAt: "2026-10-09T00:00:00Z",
    state: "uncertain",
    code: "uncertain",
    writeAttempted: true,
    reason: "Read-only reconciliation required",
  };
  mock.triggerMessage(wrapSessionMessage({ type: "daemon.config.admit_origin.response", payload }));
  await expect(response).resolves.toEqual(payload);
  expect(mock.sent).toHaveLength(1);
});

test("origin admission disconnect rejects rather than retaining a queued mutation", async () => {
  const { client, mock, serverId } = await originClient();
  const response = client.admitOrigin({
    requestId: "lost-origin",
    expectedServerId: serverId,
    origin: "https://preview.example",
    expectedPersistedOrigins: [],
    expectedActiveOrigins: [],
  });
  const rejection = expect(response).rejects.toThrow();
  mock.triggerClose({ code: 1006, reason: "lost" });
  await rejection;
  const reconnect = client.connect();
  mock.triggerOpen({ preserveSent: true, features: { guardedOriginAdmission: true } });
  await reconnect;
  const frames = mock.sent.map((data) =>
    z
      .object({
        type: z.string(),
        message: z.object({ type: z.string() }).optional(),
      })
      .parse(JSON.parse(assertStr(data))),
  );
  const mutations = frames.filter(
    (frame) =>
      frame.type === "session" && frame.message?.type === "daemon.config.admit_origin.request",
  );
  expect(mutations).toHaveLength(1);
});

test("sends and parses daemon config reload", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connectPromise = client.connect();
  mock.triggerOpen({ features: { daemonConfigReload: true } });
  await connectPromise;

  const response = client.reloadDaemonConfig("reload-new-host");
  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "daemon.config.reload.request",
    requestId: "reload-new-host",
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "daemon.config.reload.response",
      payload: {
        requestId: "reload-new-host",
        appliedPaths: ["daemon.browserTools.enabled"],
        restartRequiredPaths: ["daemon.listen"],
        overrideControlledPaths: [],
      },
    }),
  );

  await expect(response).resolves.toEqual({
    requestId: "reload-new-host",
    appliedPaths: ["daemon.browserTools.enabled"],
    restartRequiredPaths: ["daemon.listen"],
    overrideControlledPaths: [],
  });
});

test("gets a structured plugin log snapshot", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connectPromise = client.connect();
  mock.triggerOpen({ features: { pluginLogs: true } });
  await connectPromise;

  const response = client.getPluginLogs("example");
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toMatchObject({ type: "plugin.logs.get.request", pluginId: "example" });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "plugin.logs.get.response",
      payload: {
        requestId: request.requestId,
        pluginId: "example",
        entries: [
          {
            sequence: 3,
            timestamp: "2026-08-16T12:00:00.000Z",
            stream: "stdout",
            message: "ready",
          },
        ],
      },
    }),
  );

  await expect(response).resolves.toEqual([
    {
      sequence: 3,
      timestamp: "2026-08-16T12:00:00.000Z",
      stream: "stdout",
      message: "ready",
    },
  ]);
});

describe("plugin catalog", () => {
  async function connectedClient(createStore?: (serverId: string) => PluginClientBundleStore) {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger: createMockLogger(),
      createPluginClientBundleStore: createStore,
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connectPromise = client.connect();
    mock.triggerOpen({ features: { plugins: true } });
    await connectPromise;
    return { client, mock };
  }

  async function fetchCatalog(
    harness: Awaited<ReturnType<typeof connectedClient>>,
    respond: (request: Record<string, unknown>) => Array<Record<string, unknown>>,
  ) {
    const before = harness.mock.sent.length;
    const response = harness.client.getPluginCatalog();
    await vi.waitFor(() => expect(harness.mock.sent.length).toBeGreaterThan(before));
    const request = parseSentFrame(harness.mock.sent.at(-1));
    harness.mock.triggerMessage(
      wrapSessionMessage({
        type: "plugin.catalog.get.response",
        payload: { requestId: request.requestId, plugins: respond(request) },
      }),
    );
    return { request, plugins: await response };
  }

  test("reuses retained client bundles the daemon leaves out", async () => {
    const harness = await connectedClient();
    const first = await fetchCatalog(harness, () => [
      { id: "kept", clientBundle: "kept bundle", clientBundleHash: "hash-kept" },
      { id: "changed", clientBundle: "old bundle", clientBundleHash: "hash-old" },
    ]);
    expect(first.request).not.toHaveProperty("cachedClientBundles");

    const second = await fetchCatalog(harness, () => [
      { id: "kept", clientBundleHash: "hash-kept" },
      { id: "changed", clientBundle: "new bundle", clientBundleHash: "hash-new" },
    ]);

    expect(second.request.cachedClientBundles).toEqual([
      { id: "kept", clientBundleHash: "hash-kept" },
      { id: "changed", clientBundleHash: "hash-old" },
    ]);
    expect(second.plugins).toEqual([
      { id: "kept", clientBundle: "kept bundle", clientBundleHash: "hash-kept" },
      { id: "changed", clientBundle: "new bundle", clientBundleHash: "hash-new" },
    ]);
    const third = await fetchCatalog(harness, () => []);
    expect(third.request.cachedClientBundles).toEqual([
      { id: "kept", clientBundleHash: "hash-kept" },
      { id: "changed", clientBundleHash: "hash-new" },
    ]);
    const fourth = await fetchCatalog(harness, () => []);
    expect(fourth.request).not.toHaveProperty("cachedClientBundles");
  });

  test("keeps fetching every bundle from a daemon that sends no bundle hashes", async () => {
    const harness = await connectedClient();
    const legacyCatalog = () => [{ id: "legacy", clientBundle: "legacy bundle" }];
    await fetchCatalog(harness, legacyCatalog);

    const second = await fetchCatalog(harness, legacyCatalog);

    expect(second.request).not.toHaveProperty("cachedClientBundles");
    expect(second.plugins).toEqual([{ id: "legacy", clientBundle: "legacy bundle" }]);
  });

  test("a fresh client advertises persisted bundles on its first fetch and expands omitted code", async () => {
    let persisted: PluginClientBundle[] = [];
    let loads = 0;
    const store: PluginClientBundleStore = {
      async load() {
        loads++;
        return persisted;
      },
      async replace(bundles) {
        persisted = bundles;
      },
    };
    const createdFor: string[] = [];
    const createStore = (serverId: string) => {
      createdFor.push(serverId);
      return store;
    };
    const bundle = { id: "kept", clientBundleHash: "hash-kept", clientBundle: "stored code" };
    const warm = await connectedClient(createStore);
    await fetchCatalog(warm, () => [bundle]);
    const cold = await connectedClient(createStore);
    const first = await fetchCatalog(cold, () => [{ id: "kept", clientBundleHash: "hash-kept" }]);
    expect(first.request.cachedClientBundles).toEqual([
      { id: "kept", clientBundleHash: "hash-kept" },
    ]);
    expect(first.plugins).toEqual([bundle]);
    expect(loads).toBe(2);
    await fetchCatalog(cold, () => []);
    expect(loads).toBe(2);
    expect(createdFor).toEqual([
      warm.client.getLastServerInfoMessage()!.serverId,
      cold.client.getLastServerInfoMessage()!.serverId,
    ]);
    expect(persisted).toEqual([]);
  });

  test.each(["missing", "unreadable"])(
    "a %s persistent cache requests full bundles",
    async (state) => {
      const store: PluginClientBundleStore = {
        async load() {
          if (state === "unreadable") throw new Error("Storage unavailable");
          return [];
        },
        async replace() {},
      };
      const bundle = { id: "full", clientBundleHash: "hash-full", clientBundle: "full code" };
      const result = await fetchCatalog(await connectedClient(() => store), () => [bundle]);
      expect(result.request).not.toHaveProperty("cachedClientBundles");
      expect(result.plugins).toEqual([bundle]);
    },
  );

  test("failed cache writes never fail plugin loading", async () => {
    const store: PluginClientBundleStore = {
      async load() {
        return [];
      },
      async replace() {
        throw new Error("Disk full");
      },
    };
    const bundle = { id: "full", clientBundleHash: "hash-full", clientBundle: "full code" };
    expect(
      (await fetchCatalog(await connectedClient(() => store), () => [bundle])).plugins,
    ).toEqual([bundle]);
  });

  test.each([false, true])(
    "usable catalogs do not wait for storage; latest write survives a failed first write: %s",
    async (failFirstWrite) => {
      const writes: PluginClientBundle[][] = [];
      let finishWrite = () => {};
      const blockedWrite = new Promise<void>((resolve) => {
        finishWrite = resolve;
      });
      const store: PluginClientBundleStore = {
        async load() {
          return [];
        },
        async replace(bundles) {
          writes.push(bundles);
          if (writes.length === 1) {
            await blockedWrite;
            if (failFirstWrite) throw new Error("Disk full");
          }
        },
      };
      const harness = await connectedClient(() => store);
      const first = { id: "plugin", clientBundle: "old", clientBundleHash: "hash-old" };
      const changed = { id: "plugin", clientBundle: "new", clientBundleHash: "hash-new" };
      try {
        expect((await fetchCatalog(harness, () => [first])).plugins).toEqual([first]);
        await vi.waitFor(() => expect(writes).toEqual([[first]]));
        expect((await fetchCatalog(harness, () => [changed])).plugins).toEqual([changed]);
        expect((await fetchCatalog(harness, () => [])).plugins).toEqual([]);
        expect(writes).toEqual([[first]]);
        finishWrite();
        await vi.waitFor(() => expect(writes).toEqual([[first], []]));
      } finally {
        finishWrite();
      }
    },
  );
});

test("keeps a plugin reload pending past the session RPC deadline", async () => {
  useHeartbeatClock();
  try {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);

    const connectPromise = client.connect();
    mock.triggerOpen();
    await connectPromise;

    const reload = client.reloadPlugin("example");
    let settled: "pending" | "resolved" | "rejected" = "pending";
    void reload.then(
      () => {
        settled = "resolved";
        return null;
      },
      () => {
        settled = "rejected";
        return null;
      },
    );

    const request = parseSentFrame(mock.sent[0]);
    expect(request).toEqual({
      type: "plugin.reload.request",
      requestId: expect.any(String),
      pluginId: "example",
    });

    // A daemon that reloads for almost two minutes is still reloading, not a failed request.
    await vi.advanceTimersByTimeAsync(114_034);
    expect(settled).toBe("pending");

    // Another plugin's reload finishing early must not settle this request.
    mock.triggerMessage(
      wrapSessionMessage({
        type: "plugin.reload.response",
        payload: {
          requestId: "req-other-plugin",
          plugin: { id: "other", path: "/plugins/other", enabled: true, status: "running" },
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe("pending");

    mock.triggerMessage(
      wrapSessionMessage({
        type: "plugin.reload.response",
        payload: {
          requestId: request.requestId,
          plugin: { id: "example", path: "/plugins/example", enabled: true, status: "running" },
        },
      }),
    );

    await expect(reload).resolves.toEqual({
      id: "example",
      path: "/plugins/example",
      enabled: true,
      status: "running",
    });
  } finally {
    vi.useRealTimers();
  }
});

test("keeps enable and disable inside the session RPC deadline", async () => {
  useHeartbeatClock();
  try {
    for (const action of ["enable", "disable"] as const) {
      const mock = createMockTransport();
      const client = new DaemonClient({
        url: "ws://test",
        clientId: "clsk_unit_test",
        logger: createMockLogger(),
        reconnect: { enabled: false },
        transportFactory: () => mock.transport,
      });
      clients.push(client);

      const connectPromise = client.connect();
      mock.triggerOpen();
      await connectPromise;

      const pending =
        action === "enable" ? client.enablePlugin("example") : client.disablePlugin("example");
      let settled = false;
      void pending.then(
        () => {
          settled = true;
          return null;
        },
        () => {
          settled = true;
          return null;
        },
      );

      expect(parseSentFrame(mock.sent[0])).toEqual({
        type: `plugin.${action}.request`,
        requestId: expect.any(String),
        pluginId: "example",
      });

      await vi.advanceTimersByTimeAsync(59_999);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).rejects.toThrow("Timeout waiting for message (60000ms)");
    }
  } finally {
    vi.useRealTimers();
  }
});

test("reports a plugin reload failure that arrives after the session RPC deadline", async () => {
  useHeartbeatClock();
  try {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);

    const connectPromise = client.connect();
    mock.triggerOpen();
    await connectPromise;

    const reload = client.reloadPlugin("example");
    const request = parseSentFrame(mock.sent[0]);

    await vi.advanceTimersByTimeAsync(114_034);
    mock.triggerMessage(
      wrapSessionMessage({
        type: "rpc_error",
        payload: {
          requestId: request.requestId,
          requestType: "plugin.reload.request",
          error: "Request failed: Plugin failed to start: example",
          code: "handler_error",
        },
      }),
    );

    await expect(reload).rejects.toThrow(
      "Request failed: Plugin failed to start: example requestType=plugin.reload.request code=handler_error",
    );
  } finally {
    vi.useRealTimers();
  }
});

test("rejects a pending plugin reload when the connection closes", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const reload = client.reloadPlugin("example");
  expect(parseSentFrame(mock.sent[0])).toMatchObject({ type: "plugin.reload.request" });

  mock.triggerClose({ code: 1006, reason: "network lost" });

  await expect(reload).rejects.toThrow(/network lost|disconnected|closed/i);

  // Reconnecting must not resend the lost reload: only the caller decides to reload again.
  const reconnecting = client.connect();
  mock.triggerOpen();
  await reconnecting;
  expect(mock.sent).toEqual([]);
});

test("keeps waitForAgentUpsert initial fetch inside the requested deadline", async () => {
  useHeartbeatClock();
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const waitPromise = client.waitForAgentUpsert("agent-1", () => false, 5_000);
  let settled = false;
  void waitPromise.then(
    () => {
      settled = true;
      return undefined;
    },
    () => {
      settled = true;
      return undefined;
    },
  );

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "fetch_agent_request",
    requestId: expect.any(String),
    agentId: "agent-1",
  });

  await vi.advanceTimersByTimeAsync(4_999);
  expect(settled).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  await expect(waitPromise).rejects.toThrow("Timed out waiting for agent agent-1");
});

test("keeps default connect timeout shorter than session RPC waiters", async () => {
  useHeartbeatClock();
  try {
    const logger = createMockLogger();
    const mock = createMockTransport();

    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger,
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);

    let settled = false;
    const pendingConnect = client.connect().then(
      () => {
        settled = true;
        return { ok: true as const };
      },
      (error) => {
        settled = true;
        return { ok: false as const, error };
      },
    );

    await vi.advanceTimersByTimeAsync(14_999);
    expect(settled).toBe(false);
    expect(client.getConnectionState().status).toBe("connecting");

    await vi.advanceTimersByTimeAsync(1);
    const result = await pendingConnect;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBeInstanceOf(Error);
      if (result.error instanceof Error) {
        expect(result.error.message).toContain("Connection timed out");
      }
    }
    expect(client.getConnectionState().status).toBe("disconnected");
  } finally {
    vi.useRealTimers();
  }
});

test("foreground verification replaces a silently broken socket without waiting for heartbeats", async () => {
  useHeartbeatClock();
  const first = new FakeDaemon();
  const second = new FakeDaemon();
  first.daemonGoesSilent();
  let attempts = 0;
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "foreground-recovery",
    logger: noopLogger,
    transportFactory: () => (++attempts === 1 ? first : second).transport,
  });
  clients.push(client);
  const connection = client.connect();
  first.openConnection();
  await connection;

  client.ensureConnected({ verify: true });
  await vi.advanceTimersByTimeAsync(3_000);
  expect(attempts).toBe(2);
  second.openConnection();
  expect(client.getConnectionState()).toEqual({ status: "connected" });
});

test("foreground verification preserves a healthy socket and deduplicates simultaneous checks", async () => {
  useHeartbeatClock();
  const daemon = new FakeDaemon();
  daemon.daemonAnswersPingsAfter("0.1s");
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "healthy-resume",
    logger: noopLogger,
    transportFactory: () => daemon.transport,
  });
  clients.push(client);
  const connection = client.connect();
  daemon.openConnection();
  await connection;
  client.ensureConnected({ verify: true });
  client.ensureConnected({ verify: true });
  await vi.advanceTimersByTimeAsync(3_000);
  expect(client.getConnectionState()).toEqual({ status: "connected" });
  expect(daemon.pingTimestamps()).toEqual(["0s"]);
  expect(daemon.closesFromClient()).toEqual([]);
});

test("foreground verification keeps a socket that delivers frames while its pong is late", async () => {
  useHeartbeatClock();
  const daemon = new FakeDaemon();
  daemon.daemonGoesSilent();
  let attempts = 0;
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "busy-resume",
    logger: noopLogger,
    transportFactory: () => {
      attempts += 1;
      return daemon.transport;
    },
  });
  clients.push(client);
  const connection = client.connect();
  daemon.openConnection();
  await connection;

  client.ensureConnected({ verify: true });
  await vi.advanceTimersByTimeAsync(1_000);
  daemon.daemonSendsFrame();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(client.getConnectionState()).toEqual({ status: "connected" });
  expect(attempts).toBe(1);
  expect(daemon.closesFromClient()).toEqual([]);

  // The check was inconclusive, so the next one runs, and a silent socket is still replaced.
  client.ensureConnected({ verify: true });
  await vi.advanceTimersByTimeAsync(3_000);
  expect(attempts).toBe(2);
  expect(daemon.closesFromClient()).toEqual([
    { code: 1001, reason: "Connection verification failed" },
  ]);
});

test("an obsolete foreground probe cannot close a replacement connection", async () => {
  useHeartbeatClock();
  const first = new FakeDaemon();
  const second = new FakeDaemon();
  first.daemonGoesSilent();
  let attempts = 0;
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "resume-race",
    logger: noopLogger,
    transportFactory: () => (++attempts === 1 ? first : second).transport,
  });
  clients.push(client);
  const connection = client.connect();
  first.openConnection();
  await connection;
  client.ensureConnected({ verify: true });
  first.daemonClosesWith("network changed");
  client.ensureConnected();
  second.openConnection();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(attempts).toBe(2);
  expect(client.getConnectionState()).toEqual({ status: "connected" });
  expect(second.closesFromClient()).toEqual([]);
});

test("foreground verification drops a zombie socket in 750ms and reconnects with zero backoff", async () => {
  useHeartbeatClock();
  const first = new FakeDaemon();
  const second = new FakeDaemon();
  first.daemonGoesSilent();
  let attempts = 0;
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "fast-foreground-verify",
    logger: noopLogger,
    transportFactory: () => (++attempts === 1 ? first : second).transport,
  });
  clients.push(client);
  const connection = client.connect();
  first.openConnection();
  await connection;

  client.ensureConnected({ verify: true, foreground: true });
  await vi.advanceTimersByTimeAsync(750);
  expect(attempts).toBe(2);
  expect(first.closesFromClient()).toEqual([
    { code: 1001, reason: "Connection verification failed" },
  ]);
  second.openConnection();
  expect(client.getConnectionState()).toEqual({ status: "connected" });
});

test("foreground reconnect aborts a stale or pre-background connecting socket instead of waiting 15s", async () => {
  useHeartbeatClock();
  const first = new FakeDaemon();
  const second = new FakeDaemon();
  let attempts = 0;
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "stale-connecting-abort",
    logger: noopLogger,
    transportFactory: () => (++attempts === 1 ? first : second).transport,
  });
  clients.push(client);
  const connection = client.connect();
  expect(client.getConnectionState().status).toBe("connecting");
  expect(attempts).toBe(1);

  // A brand-new non-backgrounded handshake (<1000ms) is not thrashed by focus/online bursts.
  await vi.advanceTimersByTimeAsync(400);
  client.ensureConnected({ verify: true, foreground: true });
  expect(attempts).toBe(1);

  // Marking backgrounded (or crossing the 1000ms stale threshold) aborts immediately on foreground.
  client.notifyBackgrounded();
  client.ensureConnected({ verify: true, foreground: true });
  expect(attempts).toBe(2);
  expect(first.closesFromClient()).toEqual([{ code: 1001, reason: "Foreground reconnect" }]);
  second.openConnection();
  await connection;
  expect(client.getConnectionState()).toEqual({ status: "connected" });
});

test("foreground reconnect clears backoff delay when disconnected", async () => {
  useHeartbeatClock();
  const first = new FakeDaemon();
  const second = new FakeDaemon();
  let attempts = 0;
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "foreground-reset-backoff",
    logger: noopLogger,
    transportFactory: () => (++attempts === 1 ? first : second).transport,
  });
  clients.push(client);
  const connection = client.connect();
  first.openConnection();
  await connection;

  first.daemonClosesWith("doze drop");
  expect(client.getConnectionState().status).toBe("disconnected");
  expect(attempts).toBe(1);

  // Foreground wake dials immediately without waiting for the 1500ms base backoff.
  client.ensureConnected({ verify: true, foreground: true });
  expect(attempts).toBe(2);
  second.openConnection();
  expect(client.getConnectionState()).toEqual({ status: "connected" });
});

test("stays online through ten minutes of pongs that arrive five seconds late", async () => {
  useHeartbeatClock();
  const session = new DaemonClientSession();
  session.daemonAnswersPingsAfter("5.5s");

  await session.connect();
  await session.advance(10 * 60 * 1000);

  expect(session.state()).toEqual({ status: "connected" });
  expect(session.teardownCount()).toBe(0);
  expect(session.lastError()).toBeNull();
  expect(session.pingTimestamps().length).toBeGreaterThan(0);
  expect(session.lastLivenessRttMs()).toBe(5500);
});

test("tears down and reports a liveness timeout after the daemon goes silent for two cycles", async () => {
  useHeartbeatClock();
  const session = new DaemonClientSession();
  session.daemonGoesSilent();

  await session.connect();
  await session.advance(51_000);

  expect(session.state()).toEqual({
    status: "disconnected",
    reason: "Liveness check timed out (15000ms)",
  });
  expect(session.teardownCount()).toBe(1);
});

test("survives a single missed pong when answers resume", async () => {
  useHeartbeatClock();
  const session = new DaemonClientSession();
  session.daemonWithholdsNextPongThenAnswersFast();

  await session.connect();
  await session.advance(40_000);

  expect(session.state()).toEqual({ status: "connected" });
  expect(session.teardownCount()).toBe(0);
});

test("keeps the connection proven online from heartbeats alone when no other traffic flows", async () => {
  useHeartbeatClock();
  const session = new DaemonClientSession();
  session.daemonAnswersPingsAfter("fast");

  await session.connect();
  await session.advance(35_000);

  expect(session.state()).toEqual({ status: "connected" });
  expect(session.pingTimestamps()).toEqual(["10s", "20s", "30s"]);
});

test("starts pinging one interval after connecting and holds the cadence", async () => {
  useHeartbeatClock();
  const session = new DaemonClientSession();
  session.daemonAnswersPingsAfter("fast");

  await session.connect();
  await session.advance(9_999);
  expect(session.pingTimestamps()).toEqual([]);

  await session.advance(20_001);
  expect(session.pingTimestamps()).toEqual(["10s", "20s", "30s"]);
});

test("stops pinging once the connection is gone", async () => {
  useHeartbeatClock();
  const session = new DaemonClientSession();
  session.daemonAnswersPingsAfter("fast");

  await session.connect();
  await session.advance(10_000);
  session.daemonClosesWith("daemon shutting down");
  await session.advance(30_000);

  expect(session.pingTimestamps()).toEqual(["10s"]);
});

test("sends only one ping while a slow pong is still outstanding", async () => {
  useHeartbeatClock();
  const session = new DaemonClientSession();
  session.daemonAnswersPingsAfter("15.1s");

  await session.connect();
  await session.advance(20_000);

  expect(session.pingTimestamps()).toEqual(["10s"]);
});

test("reports the round-trip time of the last successful heartbeat", async () => {
  useHeartbeatClock();
  const session = new DaemonClientSession();
  session.daemonAnswersPingsAfter("2.3s");

  await session.connect();
  await session.advance(12_300);

  expect(session.lastLivenessRttMs()).toBe(2300);
});

test("treats a pong just under the timeout as alive and just over as a miss", async () => {
  useHeartbeatClock();
  const alive = new DaemonClientSession();
  alive.daemonAnswersPingsAfter("14.9s");

  await alive.connect();
  await alive.advance(24_900);

  expect(alive.state()).toEqual({ status: "connected" });

  const missed = new DaemonClientSession();
  missed.daemonAnswersPingsAfter("15.1s");

  await missed.connect();
  await missed.advance(25_000);

  expect(missed.state()).toEqual({ status: "connected" });
  expect(missed.lastLivenessRttMs()).toBeNull();
});

test("goes red with the daemon's reason when the connection is closed", async () => {
  useHeartbeatClock();
  const session = new DaemonClientSession();

  await session.connect();
  session.daemonClosesWith("Control unresponsive");

  expect(session.state()).toEqual({
    status: "disconnected",
    reason: "Control unresponsive",
  });
  expect(session.lastError()).toBe("Control unresponsive");
  expect(session.closesFromClient()).toEqual([]);
});

test("two candidate latency timeouts do not tear down the live connection", async () => {
  useHeartbeatClock();
  const session = new DaemonClientSession();
  session.daemonGoesSilent();

  await session.connect();
  const firstMeasurement = session.measureLatency({ timeoutMs: 1000 });
  const firstMeasurementError = firstMeasurement.then(
    () => null,
    (error) => error,
  );
  await session.advance(1000);

  await expect(firstMeasurementError).resolves.toEqual(
    expect.objectContaining({
      message: "Latency measurement timed out (1000ms)",
    }),
  );

  const secondMeasurement = session.measureLatency({ timeoutMs: 1000 });
  const secondMeasurementError = secondMeasurement.then(
    () => null,
    (error) => error,
  );
  await session.advance(1000);

  await expect(secondMeasurementError).resolves.toEqual(
    expect.objectContaining({
      message: "Latency measurement timed out (1000ms)",
    }),
  );
  expect(session.state()).toEqual({ status: "connected" });
  expect(session.teardownCount()).toBe(0);
  expect(session.pingTimestamps()).toEqual(["0s", "1s"]);
});

test("a candidate measurement that times out under a heartbeat tick does not count toward teardown", async () => {
  useHeartbeatClock();
  const session = new DaemonClientSession();
  session.daemonGoesSilent();

  await session.connect();

  // A candidate measurement is still in flight when the +10s heartbeat tick lands,
  // so the heartbeat shares the in-flight ping. Let the measurement time out.
  await session.advance(9_000);
  const measurement = session.measureLatency({ timeoutMs: 5_000 });
  const measurementError = measurement.then(
    () => null,
    (error) => error,
  );
  await session.advance(5_500);
  await expect(measurementError).resolves.toEqual(
    expect.objectContaining({ message: "Latency measurement timed out (5000ms)" }),
  );

  // The measurement timeout must not have been recorded as a liveness failure: a
  // single genuine heartbeat miss after it must still leave the connection up.
  await session.advance(25_000);

  expect(session.state()).toEqual({ status: "connected" });
  expect(session.teardownCount()).toBe(0);
});

test("file context action RPCs correlate success and error responses", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_context_actions",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const createPromise = client.createFileEntry({
    cwd: "/tmp/project",
    parentPath: "src",
    name: "new.ts",
    kind: "file",
  });
  const createRequest = parseSentFrame(mock.sent.at(-1));
  expect(createRequest).toEqual({
    type: "fs.entry.create.request",
    cwd: "/tmp/project",
    parentPath: "src",
    name: "new.ts",
    kind: "file",
    requestId: expect.any(String),
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "fs.entry.create.response",
      payload: {
        cwd: "/tmp/project",
        parentPath: "src",
        path: "src/new.ts",
        success: true,
        error: null,
        requestId: createRequest.requestId,
      },
    }),
  );
  await expect(createPromise).resolves.toMatchObject({
    path: "src/new.ts",
    success: true,
    error: null,
  });

  const renamePromise = client.renameFileEntry({
    cwd: "/tmp/project",
    path: "src/new.ts",
    name: "existing.ts",
  });
  const renameRequest = parseSentFrame(mock.sent.at(-1));
  expect(renameRequest).toMatchObject({
    type: "fs.entry.rename.request",
    cwd: "/tmp/project",
    path: "src/new.ts",
    name: "existing.ts",
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "fs.entry.rename.response",
      payload: {
        cwd: "/tmp/project",
        path: "src/new.ts",
        renamedPath: null,
        success: false,
        error: '"existing.ts" already exists',
        requestId: renameRequest.requestId,
      },
    }),
  );
  await expect(renamePromise).resolves.toMatchObject({
    renamedPath: null,
    success: false,
    error: '"existing.ts" already exists',
  });

  const duplicatePromise = client.duplicateFileEntry({
    cwd: "/tmp/project",
    path: "src/new.ts",
  });
  const duplicateRequest = parseSentFrame(mock.sent.at(-1));
  expect(duplicateRequest).toMatchObject({
    type: "fs.entry.duplicate.request",
    cwd: "/tmp/project",
    path: "src/new.ts",
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "fs.entry.duplicate.response",
      payload: {
        cwd: "/tmp/project",
        path: "src/new.ts",
        duplicatedPath: "src/new copy.ts",
        success: true,
        error: null,
        requestId: duplicateRequest.requestId,
      },
    }),
  );
  await expect(duplicatePromise).resolves.toMatchObject({
    duplicatedPath: "src/new copy.ts",
    success: true,
    error: null,
  });

  const deletePromise = client.deleteFileEntry({ cwd: "/tmp/project", path: "src/new.ts" });
  const deleteRequest = parseSentFrame(mock.sent.at(-1));
  expect(deleteRequest).toMatchObject({
    type: "fs.entry.delete.request",
    cwd: "/tmp/project",
    path: "src/new.ts",
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "fs.entry.delete.response",
      payload: {
        cwd: "/tmp/project",
        path: "src/new.ts",
        success: true,
        error: null,
        requestId: deleteRequest.requestId,
      },
    }),
  );
  await expect(deletePromise).resolves.toMatchObject({ success: true, error: null });

  const discardPromise = client.checkoutDiscardChanges("/tmp/project", { paths: ["src"] });
  const discardRequest = parseSentFrame(mock.sent.at(-1));
  expect(discardRequest).toMatchObject({
    type: "checkout.discard_changes.request",
    cwd: "/tmp/project",
    paths: ["src"],
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "checkout.discard_changes.response",
      payload: {
        cwd: "/tmp/project",
        success: false,
        error: { code: "NOT_GIT_REPO", message: "Not a git repository" },
        requestId: discardRequest.requestId,
      },
    }),
  );
  await expect(discardPromise).resolves.toMatchObject({
    success: false,
    error: { code: "NOT_GIT_REPO", message: "Not a git repository" },
  });
});

test("sends plugin source identifiers unchanged for daemon-host resolution", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_plugin_source",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen({ features: { pluginSourceInstallation: true } });
  await connectPromise;

  const installPromise = client.installPluginSource({
    source: "owner/repository:plugins/review",
  });
  const request = parseSentFrame(mock.sent.at(-1));
  expect(request).toEqual({
    type: "plugin.source.install.request",
    requestId: expect.any(String),
    source: "owner/repository:plugins/review",
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "plugin.source.install.response",
      payload: {
        requestId: request.requestId,
        plugin: {
          id: "review",
          path: "/plugins/review",
          enabled: true,
          status: "running",
        },
      },
    }),
  );

  await expect(installPromise).resolves.toMatchObject({ id: "review", status: "running" });
});

test.each([false, true])(
  "pinned plugin calls require capability and retain the resolved recipe (%s)",
  async (supported) => {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "pinned-plugin",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({ features: { pluginPinnedInstallation: supported } });
    await connecting;
    const resolved = {
      kind: "git" as const,
      id: "review",
      identity: {
        kind: "git" as const,
        remote: "https://example.test/plugin.git",
        pluginPath: "plugins/review",
      },
      target: { kind: "git" as const, commit: "a".repeat(40) },
    };
    if (!supported) {
      const sent = mock.sent.length;
      await expect(client.resolvePluginSource({ source: "owner/repo" })).rejects.toThrow(
        "Update the daemon",
      );
      await expect(
        client.installResolvedPluginSource({ resolved, enabled: false }),
      ).rejects.toThrow("Update the daemon");
      expect(mock.sent.length).toBe(sent);
      return;
    }
    const resolving = client.resolvePluginSource({ source: "owner/repo", ref: "stable" });
    const resolveRequest = parseSentFrame(mock.sent.at(-1));
    expect(resolveRequest).toMatchObject({
      type: "plugin.source.resolve.request",
      source: "owner/repo",
      ref: "stable",
    });
    mock.triggerMessage(
      wrapSessionMessage({
        type: "plugin.source.resolve.response",
        payload: { requestId: resolveRequest.requestId, resolved },
      }),
    );
    await expect(resolving).resolves.toEqual(resolved);
    const installing = client.installResolvedPluginSource({
      resolved,
      id: "review-shared",
      enabled: false,
    });
    const installRequest = parseSentFrame(mock.sent.at(-1));
    expect(installRequest).toMatchObject({
      type: "plugin.source.install_resolved.request",
      resolved,
      id: "review-shared",
      enabled: false,
    });
    mock.triggerMessage(
      wrapSessionMessage({
        type: "plugin.source.install_resolved.response",
        payload: {
          requestId: installRequest.requestId,
          plugin: {
            id: "review-shared",
            path: "/plugins/review",
            enabled: false,
            status: "disabled",
          },
        },
      }),
    );
    await expect(installing).resolves.toMatchObject({ id: "review-shared", status: "disabled" });
  },
);

test("a connection loss rejects an in-flight file context action", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_context_disconnect",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const pending = client.deleteFileEntry({ cwd: "/tmp/project", path: "src/file.ts" });
  mock.triggerClose({ code: 1006, reason: "network lost" });

  await expect(pending).rejects.toThrow(/network lost|disconnected|closed/i);
});

test("listDirectory sends a list file explorer request and returns directory entries", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.listDirectory("/tmp/project", "src", "req-list");

  expect(JSON.parse(assertStr(mock.sent[0]))).toEqual({
    type: "session",
    message: {
      type: "file_explorer_request",
      cwd: "/tmp/project",
      path: "src",
      mode: "list",
      requestId: "req-list",
    },
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "file_explorer_response",
      payload: {
        cwd: "/tmp/project",
        path: "src",
        mode: "list",
        directory: {
          path: "src",
          entries: [
            {
              name: "index.ts",
              path: "src/index.ts",
              kind: "file",
              size: 12,
              modifiedAt: "2026-05-02T00:00:00.000Z",
            },
          ],
        },
        file: null,
        error: null,
        requestId: "req-list",
      },
    }),
  );

  await expect(responsePromise).resolves.toEqual({
    path: "src",
    entries: [
      {
        name: "index.ts",
        path: "src/index.ts",
        kind: "file",
        size: 12,
        modifiedAt: "2026-05-02T00:00:00.000Z",
      },
    ],
  });
});

test("readFile hides legacy base64 behind bytes", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.readFile("/tmp/project", "logo.png", "req-file");

  expect(JSON.parse(assertStr(mock.sent[0]))).toEqual({
    type: "session",
    message: {
      type: "file_explorer_request",
      cwd: "/tmp/project",
      path: "logo.png",
      mode: "file",
      acceptBinary: true,
      requestId: "req-file",
    },
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "file_explorer_response",
      payload: {
        cwd: "/tmp/project",
        path: "logo.png",
        mode: "file",
        directory: null,
        file: {
          path: "logo.png",
          kind: "image",
          encoding: "base64",
          content: "aGVsbG8=",
          mimeType: "image/png",
          size: 5,
          modifiedAt: "2026-05-02T00:00:00.000Z",
        },
        error: null,
        requestId: "req-file",
      },
    }),
  );

  const result = await responsePromise;
  expect(result).toMatchObject({
    mime: "image/png",
    size: 5,
    path: "logo.png",
    kind: "image",
    modifiedAt: "2026-05-02T00:00:00.000Z",
  });
  expect(new TextDecoder().decode(result.bytes)).toBe("hello");
});

test("readFile resolves from binary file frames when the daemon supports them", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.readFile("/tmp/project", "logo.png", "req-binary");

  expect(JSON.parse(assertStr(mock.sent[0]))).toEqual({
    type: "session",
    message: {
      type: "file_explorer_request",
      cwd: "/tmp/project",
      path: "logo.png",
      mode: "file",
      acceptBinary: true,
      requestId: "req-binary",
    },
  });

  mock.triggerMessage(
    encodeFileTransferFrame({
      opcode: FileTransferOpcode.FileBegin,
      requestId: "req-binary",
      metadata: {
        mime: "image/png",
        size: 5,
        encoding: "binary",
        modifiedAt: "2026-05-02T00:00:00.000Z",
      },
    }),
  );
  mock.triggerMessage(
    encodeFileTransferFrame({
      opcode: FileTransferOpcode.FileChunk,
      requestId: "req-binary",
      payload: new TextEncoder().encode("hello"),
    }),
  );
  mock.triggerMessage(
    encodeFileTransferFrame({
      opcode: FileTransferOpcode.FileEnd,
      requestId: "req-binary",
    }),
  );

  const result = await responsePromise;
  expect(result).toMatchObject({
    mime: "image/png",
    size: 5,
    path: "logo.png",
    kind: "image",
    modifiedAt: "2026-05-02T00:00:00.000Z",
  });
  expect(new TextDecoder().decode(result.bytes)).toBe("hello");
});

test("readFile drops an old daemon's over-budget binary chunks and reports the refusal", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_file_budget_compat",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.readFile("/tmp/project", "large.txt", "req-budget", 10);
  expect(JSON.parse(assertStr(mock.sent[0]))).toEqual({
    type: "session",
    message: {
      type: "file_explorer_request",
      cwd: "/tmp/project",
      path: "large.txt",
      mode: "file",
      acceptBinary: true,
      maxBytes: 10,
      requestId: "req-budget",
    },
  });

  mock.triggerMessage(
    encodeFileTransferFrame({
      opcode: FileTransferOpcode.FileBegin,
      requestId: "req-budget",
      metadata: {
        mime: "text/plain",
        size: 100,
        encoding: "utf-8",
        modifiedAt: "2026-05-02T00:00:00.000Z",
      },
    }),
  );
  mock.triggerMessage(
    encodeFileTransferFrame({
      opcode: FileTransferOpcode.FileChunk,
      requestId: "req-budget",
      payload: new Uint8Array(100),
    }),
  );
  mock.triggerMessage(
    encodeFileTransferFrame({ opcode: FileTransferOpcode.FileEnd, requestId: "req-budget" }),
  );

  await expect(responsePromise).rejects.toThrow("File is too large to display");
});

async function connectFileClient(clientId: string) {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId,
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;
  return { mock, client };
}

function sendBinaryFile(
  mock: ReturnType<typeof createMockTransport>,
  requestId: string,
  announcedSize: number,
  chunks: string[],
) {
  mock.triggerMessage(
    encodeFileTransferFrame({
      opcode: FileTransferOpcode.FileBegin,
      requestId,
      metadata: {
        mime: "application/octet-stream",
        size: announcedSize,
        encoding: "binary",
        modifiedAt: "2026-05-02T00:00:00.000Z",
      },
    }),
  );
  for (const chunk of chunks) {
    mock.triggerMessage(
      encodeFileTransferFrame({
        opcode: FileTransferOpcode.FileChunk,
        requestId,
        payload: new TextEncoder().encode(chunk),
      }),
    );
  }
}

test("readFile with timeout 0 outlives the default request timeout", async () => {
  useHeartbeatClock();
  const { mock, client } = await connectFileClient("clsk_file_no_timeout");

  const responsePromise = client.readFile("/tmp/project", "slow.bin", "req-slow", undefined, 0);
  await vi.advanceTimersByTimeAsync(60_001);

  sendBinaryFile(mock, "req-slow", 5, ["hello"]);
  mock.triggerMessage(
    encodeFileTransferFrame({ opcode: FileTransferOpcode.FileEnd, requestId: "req-slow" }),
  );

  const result = await responsePromise;
  expect(result.size).toBe(5);
  expect(new TextDecoder().decode(result.bytes)).toBe("hello");
});

test("readFile rejects a binary transfer that ends before the announced size", async () => {
  const { mock, client } = await connectFileClient("clsk_file_short");

  const responsePromise = client.readFile("/tmp/project", "short.bin", "req-short");
  sendBinaryFile(mock, "req-short", 10, ["hello"]);
  mock.triggerMessage(
    encodeFileTransferFrame({ opcode: FileTransferOpcode.FileEnd, requestId: "req-short" }),
  );

  await expect(responsePromise).rejects.toThrow(
    "File transfer incomplete: expected 10 bytes, received 5.",
  );
});

test("readFile rejects a binary transfer that exceeds the announced size", async () => {
  const { mock, client } = await connectFileClient("clsk_file_long");

  const responsePromise = client.readFile("/tmp/project", "long.bin", "req-long");
  const settled = responsePromise.then(
    () => null,
    (error: unknown) => error,
  );
  sendBinaryFile(mock, "req-long", 4, ["hello!"]);

  expect(() =>
    mock.triggerMessage(
      encodeFileTransferFrame({ opcode: FileTransferOpcode.FileEnd, requestId: "req-long" }),
    ),
  ).not.toThrow();
  expect(await settled).toMatchObject({
    message: "File transfer incomplete: expected 4 bytes, received 6.",
  });
});

test("streamFile delivers binary chunks incrementally without sending a maxBytes cap", async () => {
  const { mock, client } = await connectFileClient("clsk_file_stream");
  const received: string[] = [];
  const progress: Array<[number, number]> = [];
  const began: Array<{ mime: string; size: number }> = [];

  const streamPromise = client.streamFile("/tmp/project", "yeti-nye.mp4", {
    requestId: "req-stream",
    timeout: 0,
    onBegin: (meta) => began.push({ mime: meta.mime, size: meta.size }),
    onChunk: (chunk, receivedBytes, totalBytes) => {
      received.push(new TextDecoder().decode(chunk));
      progress.push([receivedBytes, totalBytes]);
    },
  });

  const sent = JSON.parse(assertStr(mock.sent[0])) as {
    message: { type: string; acceptBinary?: boolean; maxBytes?: number };
  };
  expect(sent.message.type).toBe("file_explorer_request");
  expect(sent.message.acceptBinary).toBe(true);
  expect(sent.message.maxBytes).toBeUndefined();

  sendBinaryFile(mock, "req-stream", 11, ["hello ", "world"]);
  mock.triggerMessage(
    encodeFileTransferFrame({ opcode: FileTransferOpcode.FileEnd, requestId: "req-stream" }),
  );

  const result = await streamPromise;
  expect(began).toEqual([{ mime: "application/octet-stream", size: 11 }]);
  expect(received).toEqual(["hello ", "world"]);
  expect(progress).toEqual([
    [6, 11],
    [11, 11],
  ]);
  expect(result).toMatchObject({ size: 11, path: "yeti-nye.mp4" });
});

test("streamFile aborts in flight via AbortSignal and drops subsequent chunks", async () => {
  const { mock, client } = await connectFileClient("clsk_file_stream_abort");
  const controller = new AbortController();
  const chunks: Uint8Array[] = [];

  const streamPromise = client.streamFile("/tmp/project", "large.mp4", {
    requestId: "req-stream-abort",
    signal: controller.signal,
    onChunk: (chunk) => {
      chunks.push(chunk);
      controller.abort();
    },
  });

  sendBinaryFile(mock, "req-stream-abort", 10, ["12345", "67890"]);
  mock.triggerMessage(
    encodeFileTransferFrame({ opcode: FileTransferOpcode.FileEnd, requestId: "req-stream-abort" }),
  );

  await expect(streamPromise).rejects.toMatchObject({ name: "AbortError" });
  expect(chunks).toHaveLength(1);
  // Daemon did not advertise fileTransferCancel, so no FileCancel frame is sent.
  expect(mock.sent.filter((entry) => entry instanceof Uint8Array)).toHaveLength(0);
});

test("streamFile sends binary FileCancel to the Host on abort when fileTransferCancel is advertised", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_file_stream_server_cancel",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen({ features: { ownedSubscriptions: true, fileTransferCancel: true } });
  await connectPromise;

  const controller = new AbortController();
  const streamPromise = client.streamFile("/tmp/project", "large.mp4", {
    requestId: "req-stream-server-cancel",
    signal: controller.signal,
    onChunk: () => {
      controller.abort();
    },
  });

  sendBinaryFile(mock, "req-stream-server-cancel", 10, ["12345"]);
  await expect(streamPromise).rejects.toMatchObject({ name: "AbortError" });

  const binarySent = mock.sent.filter((entry): entry is Uint8Array => entry instanceof Uint8Array);
  expect(binarySent).toHaveLength(1);
  expect(decodeFileTransferFrame(binarySent[0]!)).toEqual({
    opcode: FileTransferOpcode.FileCancel,
    requestId: "req-stream-server-cancel",
    payload: new Uint8Array(),
  });
});

test("streamFile rejects incomplete binary transfers", async () => {
  const { mock, client } = await connectFileClient("clsk_file_stream_short");

  const streamPromise = client.streamFile("/tmp/project", "short.mp4", {
    requestId: "req-stream-short",
    onChunk: () => undefined,
  });

  sendBinaryFile(mock, "req-stream-short", 20, ["partial"]);
  mock.triggerMessage(
    encodeFileTransferFrame({ opcode: FileTransferOpcode.FileEnd, requestId: "req-stream-short" }),
  );

  await expect(streamPromise).rejects.toThrow(
    "File transfer incomplete: expected 20 bytes, received 7.",
  );
});

test("uploadFile sends metadata request and file bytes as binary chunks", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.uploadFile({
    fileName: "notes.txt",
    mimeType: "text/plain",
    bytes: new TextEncoder().encode("hello world"),
    modifiedAt: "2026-05-02T00:00:00.000Z",
    requestId: "req-upload",
    chunkSize: 5,
  });

  // Other tasks must run before a multi-chunk upload has queued all its bytes.
  await new Promise((resolve) => setTimeout(resolve, 0));
  const framesDuringUpload = mock.sent.slice(1).map(assertUint8Array).map(decodeFileTransferFrame);
  expect(framesDuringUpload.some((frame) => frame.opcode === FileTransferOpcode.FileEnd)).toBe(
    false,
  );
  await vi.waitFor(() => {
    const frames = mock.sent.slice(1).map(assertUint8Array).map(decodeFileTransferFrame);
    expect(frames.at(-1)?.opcode).toBe(FileTransferOpcode.FileEnd);
  });

  expect(JSON.parse(assertStr(mock.sent[0]))).toEqual({
    type: "session",
    message: {
      type: "file.upload.request",
      fileName: "notes.txt",
      mimeType: "text/plain",
      size: 11,
      modifiedAt: "2026-05-02T00:00:00.000Z",
      requestId: "req-upload",
    },
  });
  expect(mock.sent.slice(1).map(assertUint8Array).map(decodeFileTransferFrame)).toEqual([
    {
      opcode: FileTransferOpcode.FileBegin,
      requestId: "req-upload",
      metadata: {
        mime: "text/plain",
        size: 11,
        encoding: "binary",
        modifiedAt: "2026-05-02T00:00:00.000Z",
        fileName: "notes.txt",
      },
      payload: new Uint8Array(),
    },
    {
      opcode: FileTransferOpcode.FileChunk,
      requestId: "req-upload",
      payload: new TextEncoder().encode("hello"),
    },
    {
      opcode: FileTransferOpcode.FileChunk,
      requestId: "req-upload",
      payload: new TextEncoder().encode(" worl"),
    },
    {
      opcode: FileTransferOpcode.FileChunk,
      requestId: "req-upload",
      payload: new TextEncoder().encode("d"),
    },
    {
      opcode: FileTransferOpcode.FileEnd,
      requestId: "req-upload",
      payload: new Uint8Array(),
    },
  ]);

  mock.triggerMessage(
    wrapSessionMessage({
      type: "file.upload.response",
      payload: {
        requestId: "req-upload",
        file: {
          type: "uploaded_file",
          id: "upload_req-upload",
          fileName: "notes.txt",
          mimeType: "text/plain",
          size: 11,
          path: "/tmp/paseo-uploads/upload_req-upload/notes.txt",
        },
        error: null,
      },
    }),
  );

  await expect(responsePromise).resolves.toEqual({
    requestId: "req-upload",
    file: {
      type: "uploaded_file",
      id: "upload_req-upload",
      fileName: "notes.txt",
      mimeType: "text/plain",
      size: 11,
      path: "/tmp/paseo-uploads/upload_req-upload/notes.txt",
    },
    error: null,
  });
});

test("normalizes workspace_setup_progress into a workspace-scoped daemon event", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const events: Array<Parameters<Parameters<typeof client.subscribe>[0]>[0]> = [];
  client.subscribe((event) => {
    events.push(event);
  });

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  mock.triggerMessage(
    wrapSessionMessage({
      type: "workspace_setup_progress",
      payload: {
        workspaceId: "ws-feature-a",
        status: "running",
        detail: {
          type: "worktree_setup",
          worktreePath: "/tmp/project/.paseo/worktrees/feature-a",
          branchName: "feature-a",
          log: "phase-one\n",
          commands: [
            {
              index: 1,
              command: "npm install",
              cwd: "/tmp/project/.paseo/worktrees/feature-a",
              log: "phase-one\n",
              status: "running",
              exitCode: null,
            },
          ],
        },
        error: null,
      },
    }),
  );

  expect(events).toContainEqual({
    type: "workspace_setup_progress",
    workspaceId: "ws-feature-a",
    payload: {
      workspaceId: "ws-feature-a",
      status: "running",
      detail: {
        type: "worktree_setup",
        worktreePath: "/tmp/project/.paseo/worktrees/feature-a",
        branchName: "feature-a",
        log: "phase-one\n",
        commands: [
          {
            index: 1,
            command: "npm install",
            cwd: "/tmp/project/.paseo/worktrees/feature-a",
            log: "phase-one\n",
            status: "running",
            exitCode: null,
          },
        ],
      },
      error: null,
    },
  });
});

test("sends create_agent_request with workspace and caller identity", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen({ features: { agentRequestReceipts: true } });
  await connectPromise;

  const createPromise = client.createAgent({
    idempotencyKey: "one-creation",
    provider: "codex",
    cwd: "/tmp/project/.paseo/worktrees/feature-a",
    workspaceId: "ws-feature-a",
    callerAgentId: "parent-agent",
    title: "Compat agent",
    modeId: "default",
  });

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toEqual(
    expect.objectContaining({
      type: "create_agent_request",
      idempotencyKey: "one-creation",
      workspaceId: "ws-feature-a",
      callerAgentId: "parent-agent",
    }),
  );

  mock.triggerMessage(
    wrapSessionMessage({
      type: "status",
      payload: {
        status: "agent_create_failed",
        requestId: request.requestId,
        error: "compat test sentinel",
      },
    }),
  );

  await expect(createPromise).rejects.toThrow("compat test sentinel");
});

test("sends reuseDirectoryRecord on create only when the host files threads", async () => {
  async function sentRequest(features: Record<string, boolean>) {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connectPromise = client.connect();
    mock.triggerOpen({ features });
    await connectPromise;
    const createPromise = client.createAgent({
      provider: "codex",
      cwd: "/tmp/project",
      labels: { "vorteo.folder-id": "kitchen" },
      reuseDirectoryRecord: true,
    });
    const request = parseSentFrame(mock.sent[0]);
    mock.triggerMessage(
      wrapSessionMessage({
        type: "status",
        payload: {
          status: "agent_create_failed",
          requestId: request.requestId,
          error: "test sentinel",
        },
      }),
    );
    await expect(createPromise).rejects.toThrow("test sentinel");
    return request;
  }

  const filing = await sentRequest({ threadFolders: true });
  expect(filing).toEqual(expect.objectContaining({ reuseDirectoryRecord: true }));
  expect(filing.config).not.toHaveProperty("reuseDirectoryRecord");
  const older = await sentRequest({});
  expect(older).not.toHaveProperty("reuseDirectoryRecord");
});

test("sends internal in create_agent_request when the host advertises internal agents", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen({ features: { backgroundWorkspaces: true } });
  await connectPromise;

  const createPromise = client.createAgent({
    provider: "codex",
    cwd: "/tmp/project",
    background: true,
  });

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toEqual(
    expect.objectContaining({
      type: "create_agent_request",
      config: { provider: "codex", cwd: "/tmp/project" },
      background: true,
    }),
  );

  mock.triggerMessage(
    wrapSessionMessage({
      type: "status",
      payload: {
        status: "agent_create_failed",
        requestId: request.requestId,
        error: "internal agent sentinel",
      },
    }),
  );

  await expect(createPromise).rejects.toThrow("internal agent sentinel");
});

test("rejects an internal create before sending when the host predates internal agents", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen({ features: {} });
  await connectPromise;

  await expect(
    client.createAgent({ provider: "codex", cwd: "/tmp/project", background: true }),
  ).rejects.toThrow("Update the host to use background workspaces.");
  expect(mock.sent).toHaveLength(0);
});

test("sends internal workspace creation and internal listings only to hosts that support them", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  // workspaceMultiplicity keeps the fetch on the real workspace directory RPC.
  mock.triggerOpen({
    features: { workspaceMultiplicity: true, backgroundWorkspaces: true },
  });
  await connectPromise;

  void client
    .createWorkspace({ source: { kind: "directory", path: "/tmp/project" }, background: true })
    .catch(() => undefined);
  void client.fetchWorkspaces({ filter: { includeBackground: true } }).catch(() => undefined);
  void client.fetchAgents({ filter: { includeBackground: true } }).catch(() => undefined);

  expect(mock.sent.map((frame) => parseSentFrame(frame))).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: "workspace.create.request", background: true }),
      expect.objectContaining({
        type: "fetch_workspaces_request",
        filter: { includeBackground: true },
      }),
      expect.objectContaining({
        type: "fetch_agents_request",
        filter: { includeBackground: true },
      }),
    ]),
  );
});

test("rejects internal workspace creation and internal listings before sending on older hosts", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen({ features: {} });
  await connectPromise;

  await expect(
    client.createWorkspace({
      source: { kind: "directory", path: "/tmp/project" },
      background: true,
    }),
  ).rejects.toThrow("Update the host to use background workspaces.");
  await expect(client.fetchWorkspaces({ filter: { includeBackground: true } })).rejects.toThrow(
    "Update the host to use background workspaces.",
  );
  expect(mock.sent).toHaveLength(0);

  // Agent listings gate on the older internalAgents feature.
  const olderMock = createMockTransport();
  const olderClient = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => olderMock.transport,
  });
  clients.push(olderClient);
  const olderConnect = olderClient.connect();
  olderMock.triggerOpen({ features: {} });
  await olderConnect;
  await expect(olderClient.fetchAgents({ filter: { includeBackground: true } })).rejects.toThrow(
    "Update the host to use background workspaces.",
  );
  expect(olderMock.sent).toHaveLength(0);
});

test("sends structured attachments with create_agent_request", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const createPromise = client.createAgent({
    provider: "codex",
    cwd: "/tmp/project",
    initialPrompt: "Review this PR",
    attachments: [
      {
        type: "github_pr",
        mimeType: "application/github-pr",
        number: 123,
        title: "Fix race in worktree setup",
        url: "https://github.com/getpaseo/paseo/pull/123",
        baseRefName: "main",
        headRefName: "fix/worktree-race",
      },
    ],
  });

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request.attachments).toEqual([
    {
      type: "github_pr",
      mimeType: "application/github-pr",
      number: 123,
      title: "Fix race in worktree setup",
      url: "https://github.com/getpaseo/paseo/pull/123",
      baseRefName: "main",
      headRefName: "fix/worktree-race",
    },
  ]);

  mock.triggerMessage(
    wrapSessionMessage({
      type: "status",
      payload: {
        status: "agent_create_failed",
        requestId: request.requestId,
        error: "attachment test sentinel",
      },
    }),
  );

  await expect(createPromise).rejects.toThrow("attachment test sentinel");
});

test("sends structured first-agent context attachments with create_paseo_worktree_request", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const createPromise = client.createPaseoWorktree({
    cwd: "/tmp/project",
    worktreeSlug: "review-pr-123",
    firstAgentContext: {
      attachments: [
        {
          type: "github_pr",
          mimeType: "application/github-pr",
          number: 123,
          title: "Fix race in worktree setup",
          url: "https://github.com/getpaseo/paseo/pull/123",
        },
      ],
    },
  });

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  const firstAgentContext = z
    .object({ attachments: z.array(z.unknown()) })
    .parse(request.firstAgentContext);
  expect(firstAgentContext.attachments).toEqual([
    {
      type: "github_pr",
      mimeType: "application/github-pr",
      number: 123,
      title: "Fix race in worktree setup",
      url: "https://github.com/getpaseo/paseo/pull/123",
    },
  ]);

  mock.triggerMessage(
    wrapSessionMessage({
      type: "create_paseo_worktree_response",
      payload: {
        requestId: request.requestId,
        workspace: null,
        error: "worktree attachment sentinel",
        setupTerminalId: null,
      },
    }),
  );

  await expect(createPromise).resolves.toEqual({
    requestId: request.requestId,
    workspace: null,
    error: "worktree attachment sentinel",
    setupTerminalId: null,
  });
});

test("sends project.add.request without creating a workspace", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const addPromise = client.addProject("/tmp/project", "req-add-project");

  expect(mock.sent).toHaveLength(1);
  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "project.add.request",
    requestId: "req-add-project",
    cwd: "/tmp/project",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "project.add.response",
      payload: {
        requestId: "req-add-project",
        project: {
          projectId: "/tmp/project",
          projectDisplayName: "project",
          projectCustomName: null,
          projectRootPath: "/tmp/project",
          projectKind: "git",
        },
        error: null,
      },
    }),
  );

  await expect(addPromise).resolves.toEqual({
    requestId: "req-add-project",
    project: {
      projectId: "/tmp/project",
      projectDisplayName: "project",
      projectCustomName: null,
      projectRootPath: "/tmp/project",
      projectKind: "git",
    },
    error: null,
  });
});

test("marks a workspace unread through the dotted RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const markPromise = client.markWorkspaceUnread("workspace-1", "req-mark-unread");
  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "workspace.mark_unread.request",
    workspaceId: "workspace-1",
    requestId: "req-mark-unread",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "workspace.mark_unread.response",
      payload: {
        requestId: "req-mark-unread",
        workspaceId: "workspace-1",
        markedAgentId: "agent-1",
        success: true,
        error: null,
      },
    }),
  );

  await expect(markPromise).resolves.toBeUndefined();
});

test("searches GitHub repositories through the dotted RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const searchPromise = client.searchGithubRepositories(
    { query: "paseo", limit: 10 },
    "req-repositories",
  );
  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "workspace.github.search_repositories.request",
    query: "paseo",
    limit: 10,
    requestId: "req-repositories",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "workspace.github.search_repositories.response",
      payload: {
        status: "success",
        requestId: "req-repositories",
        repositories: [
          {
            id: "R_paseo",
            name: "paseo",
            nameWithOwner: "getpaseo/paseo",
            description: "Development environment in your pocket",
            visibility: "public",
            updatedAt: "2026-07-15T10:00:00Z",
            cloneUrl: "git@github.com:getpaseo/paseo.git",
          },
        ],
        available: true,
        error: null,
      },
    }),
  );

  await expect(searchPromise).resolves.toEqual({
    status: "success",
    requestId: "req-repositories",
    repositories: [
      {
        id: "R_paseo",
        name: "paseo",
        nameWithOwner: "getpaseo/paseo",
        description: "Development environment in your pocket",
        visibility: "public",
        updatedAt: "2026-07-15T10:00:00Z",
        cloneUrl: "git@github.com:getpaseo/paseo.git",
      },
    ],
    available: true,
    error: null,
  });
});

test("creates and registers a project directory through the dotted RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const createPromise = client.createProjectDirectory(
    { parentPath: "/tmp/projects", name: "new-project" },
    "req-create-project-directory",
  );
  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "project.create_directory.request",
    parentPath: "/tmp/projects",
    name: "new-project",
    requestId: "req-create-project-directory",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "project.create_directory.response",
      payload: {
        requestId: "req-create-project-directory",
        directoryPath: "/tmp/projects/new-project",
        project: {
          projectId: "directory:/tmp/projects/new-project",
          projectDisplayName: "new-project",
          projectCustomName: null,
          projectRootPath: "/tmp/projects/new-project",
          projectKind: "non_git",
        },
        error: null,
        errorCode: null,
      },
    }),
  );

  await expect(createPromise).resolves.toEqual({
    requestId: "req-create-project-directory",
    directoryPath: "/tmp/projects/new-project",
    project: {
      projectId: "directory:/tmp/projects/new-project",
      projectDisplayName: "new-project",
      projectCustomName: null,
      projectRootPath: "/tmp/projects/new-project",
      projectKind: "non_git",
    },
    error: null,
    errorCode: null,
  });
});

test("sends first-agent prompt context with workspace.create.request", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const createPromise = client.createWorkspace(
    {
      source: {
        kind: "directory",
        path: "/tmp/project",
        projectId: "local:/tmp/project",
      },
      firstAgentContext: {
        prompt: "Fix login bug",
        attachments: [],
      },
    },
    "req-local-title",
  );

  expect(mock.sent).toHaveLength(1);
  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "workspace.create.request",
    requestId: "req-local-title",
    source: {
      kind: "directory",
      path: "/tmp/project",
      projectId: "local:/tmp/project",
    },
    firstAgentContext: {
      prompt: "Fix login bug",
      attachments: [],
    },
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "workspace.create.response",
      payload: {
        requestId: "req-local-title",
        workspace: null,
        error: "local title sentinel",
        setupTerminalId: null,
      },
    }),
  );

  await expect(createPromise).resolves.toEqual({
    requestId: "req-local-title",
    workspace: null,
    error: "local title sentinel",
    setupTerminalId: null,
  });
});

test("sends project.remove.request", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const removePromise = client.removeProject("remote:github.com/acme/app", "req-remove-project");

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "project.remove.request",
    requestId: "req-remove-project",
    projectId: "remote:github.com/acme/app",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "project.remove.response",
      payload: {
        requestId: "req-remove-project",
        projectId: "remote:github.com/acme/app",
        accepted: true,
        removedWorkspaceIds: ["ws-main"],
        error: null,
      },
    }),
  );

  await expect(removePromise).resolves.toEqual({ removedWorkspaceIds: ["ws-main"] });
});

test("sends worktree base-ref fields in create_paseo_worktree_request", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const createPromise = client.createPaseoWorktree(
    {
      cwd: "/tmp/project",
      projectId: "remote:github.com/acme/project",
      worktreeSlug: "review-pr-123",
      refName: "feature/worktree-base-ref",
      action: "checkout",
      githubPrNumber: 123,
    },
    "req-worktree-ref",
  );

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toEqual({
    type: "create_paseo_worktree_request",
    cwd: "/tmp/project",
    projectId: "remote:github.com/acme/project",
    worktreeSlug: "review-pr-123",
    refName: "feature/worktree-base-ref",
    action: "checkout",
    githubPrNumber: 123,
    requestId: "req-worktree-ref",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "create_paseo_worktree_response",
      payload: {
        requestId: request.requestId,
        workspace: null,
        error: "worktree ref fields sentinel",
        setupTerminalId: null,
      },
    }),
  );

  await expect(createPromise).resolves.toEqual({
    requestId: request.requestId,
    workspace: null,
    error: "worktree ref fields sentinel",
    setupTerminalId: null,
  });
});

test("omitting create_paseo_worktree_request worktree base-ref fields preserves legacy wire shape", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const createPromise = client.createPaseoWorktree(
    {
      cwd: "/tmp/project",
      worktreeSlug: "feature-a",
    },
    "req-worktree-legacy",
  );

  expect(assertStr(mock.sent[0])).toBe(
    JSON.stringify({
      type: "session",
      message: {
        type: "create_paseo_worktree_request",
        cwd: "/tmp/project",
        worktreeSlug: "feature-a",
        requestId: "req-worktree-legacy",
      },
    }),
  );

  mock.triggerMessage(
    wrapSessionMessage({
      type: "create_paseo_worktree_response",
      payload: {
        requestId: "req-worktree-legacy",
        workspace: null,
        error: "legacy worktree shape sentinel",
        setupTerminalId: null,
      },
    }),
  );

  await expect(createPromise).resolves.toEqual({
    requestId: "req-worktree-legacy",
    workspace: null,
    error: "legacy worktree shape sentinel",
    setupTerminalId: null,
  });
});

test("sends explicit shutdown_server_request via shutdownServer", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  expect(typeof client.shutdownServer).toBe("function");
  const promise = client.shutdownServer({ requestId: "req-shutdown-1" });

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toEqual({
    type: "shutdown_server_request",
    requestId: "req-shutdown-1",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "status",
      payload: {
        status: "shutdown_requested",
        clientId: "clsk_unit_test",
        requestId: "req-shutdown-1",
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    status: "shutdown_requested",
    clientId: "clsk_unit_test",
    requestId: "req-shutdown-1",
  });
});

async function connectGatewayClient(features: Record<string, boolean>) {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "gateway-binding",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen({ features });
  await connecting;
  return { client, mock };
}

const gatewayBindingInput = {
  creationId: "2988c6d5-726c-4868-b2b0-dba5c350878b",
  name: "Test gateway",
  address: "http://gateway.example.test",
  plainHttp: true,
};

test("does not send model gateway binding requests to older hosts", async () => {
  const { client, mock } = await connectGatewayClient({});
  await expect(client.createGatewayAccount(gatewayBindingInput)).rejects.toThrow("Update the host");
  expect(mock.sent).toEqual([]);
});

test("sends a key-free gateway binding request and reads its correlated response", async () => {
  const { client, mock } = await connectGatewayClient({ gatewayAccountCreation: true });
  const pending = client.createGatewayAccount(gatewayBindingInput);
  const sent = parseSentFrame(mock.sent[0]);
  expect(sent).toEqual({
    type: "provider.gateway.create_account.request",
    requestId: expect.any(String),
    ...gatewayBindingInput,
  });
  const payload = {
    requestId: sent.requestId,
    providerId: `gateway-account-${gatewayBindingInput.creationId}`,
    name: "Canonical name",
  };
  mock.triggerMessage(
    wrapSessionMessage({ type: "provider.gateway.create_account.response", payload }),
  );
  await expect(pending).resolves.toEqual(payload);
});

test("idle restart refuses an older daemon before sending any restart command", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "idle-restart-test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen();
  await connecting;
  await expect(client.restartServer(undefined, undefined, { idleMode: "restart" })).rejects.toThrow(
    "Update this daemon",
  );
  expect(mock.sent).toHaveLength(0);
});

test("held idle restart requires exact acknowledgement and captures its inputs", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "held-test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen({ features: { heldIdleRestart: true, idleRestart: true } });
  await connecting;
  const held = {
    requestId: "c9cb1157-4773-4c61-905a-3f4e8bbf30f3",
    generation: "43d76338-6f84-4f82-bfbe-c9b42e8e3ba3",
    workerPid: 42,
    workerInstanceId: "44b462bd-ee9e-4136-906d-dc5a885f9387",
    terminateAt: Date.now() + 1000,
  };
  const expected = { ...held };
  const result = client.restartServer(undefined, "held-rpc", {
    idleMode: "restart",
    restartDrainId: held.requestId,
    heldRestart: held,
  });
  held.generation = "033d712b-90f8-4d76-a925-8596afab26be";
  expect(parseSentFrame(mock.sent[0])).toMatchObject({ heldRestart: expected });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "status",
      payload: {
        status: "restart_requested",
        clientId: "held-test",
        requestId: "held-rpc",
        accepted: true,
        heldRestart: expected,
      },
    }),
  );
  await expect(result).resolves.toMatchObject({ accepted: true, heldRestart: expected });
});

test("held idle restart does not accept a legacy acknowledgement as dispatch proof", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "held-test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen({ features: { heldIdleRestart: true, idleRestart: true } });
  await connecting;
  const held = {
    requestId: "c9cb1157-4773-4c61-905a-3f4e8bbf30f3",
    generation: "43d76338-6f84-4f82-bfbe-c9b42e8e3ba3",
    workerPid: 42,
    workerInstanceId: "44b462bd-ee9e-4136-906d-dc5a885f9387",
    terminateAt: Date.now() + 1000,
  };
  const result = client.restartServer(undefined, "held-rpc", {
    idleMode: "restart",
    restartDrainId: held.requestId,
    heldRestart: held,
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "status",
      payload: {
        status: "restart_requested",
        clientId: "held-test",
        requestId: "held-rpc",
        accepted: true,
      },
    }),
  );
  await expect(result).rejects.toThrow("observe without replay");
  expect(mock.sent).toHaveLength(1);
});

test("held idle restart rejects old supervisor capability before sending", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "held-test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen({ features: { idleRestart: true } });
  await connecting;
  const held = {
    requestId: "c9cb1157-4773-4c61-905a-3f4e8bbf30f3",
    generation: "43d76338-6f84-4f82-bfbe-c9b42e8e3ba3",
    workerPid: 42,
    workerInstanceId: "44b462bd-ee9e-4136-906d-dc5a885f9387",
    terminateAt: Date.now() + 1000,
  };
  await expect(
    client.restartServer(undefined, "held-rpc", {
      idleMode: "restart",
      restartDrainId: held.requestId,
      heldRestart: held,
    }),
  ).rejects.toThrow("running supervisor");
  expect(mock.sent).toHaveLength(0);
});

test("restart continuation refuses old daemons before sending a control command", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "continuation-test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen({ features: { idleRestart: true, gracefulRestart: true } });
  await connecting;
  await expect(
    client.restartServer(undefined, "capture-rpc", {
      idleMode: "drain",
      restartDrainId: "c9cb1157-4773-4c61-905a-3f4e8bbf30f3",
      restartContinuation: "capture",
    }),
  ).rejects.toThrow("preserve tasks");
  expect(mock.sent).toHaveLength(0);
});

test.each(["capture", "ready", "cancelled"] as const)(
  "restart continuation transmits %s without replay",
  async (phase) => {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "continuation-test",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({
      features: { idleRestart: true, gracefulRestart: true, restartContinuation: true },
    });
    await connecting;
    const cause = "c9cb1157-4773-4c61-905a-3f4e8bbf30f3";
    const idleMode = phase === "capture" ? "drain" : "cancel-drain";
    const result = client.restartServer(undefined, "continuation-rpc", {
      idleMode,
      restartDrainId: cause,
      restartContinuation: phase,
    });
    expect(parseSentFrame(mock.sent[0])).toEqual({
      type: "restart_server_request",
      requestId: "continuation-rpc",
      idleMode,
      restartDrainId: cause,
      restartContinuation: phase,
    });
    mock.triggerMessage(
      wrapSessionMessage({
        type: "status",
        payload: {
          status: "restart_requested",
          clientId: "continuation-test",
          requestId: "continuation-rpc",
          accepted: false,
        },
      }),
    );
    await expect(result).resolves.toMatchObject({ accepted: false });
    expect(mock.sent).toHaveLength(1);
  },
);

test("restartServer remains restart-only and sends restart_server_request", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.restartServer("settings_update", "req-restart-1");

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toEqual({
    type: "restart_server_request",
    reason: "settings_update",
    requestId: "req-restart-1",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "status",
      payload: {
        status: "restart_requested",
        clientId: "clsk_unit_test",
        reason: "settings_update",
        requestId: "req-restart-1",
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    status: "restart_requested",
    clientId: "clsk_unit_test",
    reason: "settings_update",
    requestId: "req-restart-1",
  });
});

test("transitions out of connecting when connect timeout elapses", async () => {
  useHeartbeatClock();
  try {
    const logger = createMockLogger();
    const mock = createMockTransport();

    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger,
      reconnect: { enabled: false },
      connectTimeoutMs: 100,
      transportFactory: () => mock.transport,
    });
    clients.push(client);

    const pendingConnect = client.connect().then(
      () => ({ ok: true as const }),
      (error) => ({ ok: false as const, error }),
    );
    expect(client.getConnectionState().status).toBe("connecting");

    await vi.advanceTimersByTimeAsync(120);
    const result = await pendingConnect;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBeInstanceOf(Error);
      if (result.error instanceof Error) {
        expect(result.error.message).toContain("Connection timed out");
      }
    }
    expect(client.getConnectionState().status).toBe("disconnected");
  } finally {
    vi.useRealTimers();
  }
});

test("reconnects after relay close with replaced-by-new-connection reason", async () => {
  useHeartbeatClock();
  try {
    const logger = createMockLogger();
    const first = createMockTransport();
    const second = createMockTransport();
    const transports = [first, second];
    let transportIndex = 0;

    const client = new DaemonClient({
      url: "ws://relay.test/ws?role=client&serverId=srv_test&v=2",
      clientId: "clsk_test",
      logger,
      reconnect: {
        enabled: true,
        baseDelayMs: 5,
        maxDelayMs: 5,
      },
      transportFactory: () => {
        const next = transports[Math.min(transportIndex, transports.length - 1)];
        transportIndex += 1;
        return next.transport;
      },
    });
    clients.push(client);

    const connectPromise = client.connect();
    first.triggerOpen();
    await connectPromise;
    expect(client.getConnectionState().status).toBe("connected");

    first.triggerClose({ code: 1008, reason: "Replaced by new connection" });
    expect(client.getConnectionState().status).toBe("disconnected");

    await vi.advanceTimersByTimeAsync(10);
    expect(client.getConnectionState().status).toBe("connecting");

    second.triggerOpen();
    expect(client.getConnectionState().status).toBe("connected");
  } finally {
    vi.useRealTimers();
  }
});

test("stops reconnecting after the transport closes for an endpoint security failure", async () => {
  const close = { code: 4002, reason: "legacy security below required minimum" };
  const error = "Endpoint security handshake failed: legacy security below required minimum";
  useHeartbeatClock();
  try {
    let attempts = 0;
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://relay.test/ws?role=client&serverId=srv_test&v=2",
      clientId: "clsk_security_close_test",
      e2ee: { enabled: true, daemonPublicKeyB64: "daemon-public-key" },
      reconnect: { enabled: true, baseDelayMs: 1, maxDelayMs: 1 },
      transportFactory: () => {
        attempts += 1;
        return mock.transport;
      },
    });
    clients.push(client);

    const connecting = client.connect();
    void connecting.catch(() => {});
    await vi.waitFor(() => expect(attempts).toBe(1));
    mock.triggerClose(close);

    await expect(connecting).rejects.toThrow(error);
    await vi.advanceTimersByTimeAsync(50);
    expect(attempts).toBe(1);
    expect(client.getConnectionState().status).toBe("disconnected");
    expect(client.lastError).toContain(error);
  } finally {
    vi.useRealTimers();
  }
});

test("requires non-empty clientId", () => {
  expect(() => {
    const _client = new DaemonClient({
      url: "ws://relay.test/ws?role=client&serverId=srv_test&v=2",
      clientId: "",
      reconnect: { enabled: false },
    });
    void _client;
  }).toThrow("Daemon client requires a non-empty clientId");
});

test("requires non-empty clientId for direct connections", () => {
  expect(() => {
    const _client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "   ",
      reconnect: { enabled: false },
    });
    void _client;
  }).toThrow("Daemon client requires a non-empty clientId");
});

test("logs configured runtime generation in connection transition events", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    runtimeGeneration: 7,
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const transitionPayloads = logger.debug.mock.calls.filter(
    ([, message]) => message === "DaemonClientTransition",
  );
  expect(transitionPayloads.length).toBeGreaterThan(0);
  for (const [payload] of transitionPayloads) {
    expect(
      z.object({ generation: z.number().nullable().optional() }).parse(payload).generation,
    ).toBe(7);
  }
});

test("subscribes to checkout diff updates via RPC handshake", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const subscription = client.observeCheckoutDiff("/tmp/project", { mode: "uncommitted" });
  const promise = subscription.ready;
  await vi.waitFor(() => expect(mock.sent).toHaveLength(1));

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request.type).toBe("subscribe_checkout_diff_request");
  expect(request.subscriptionId).toBeUndefined();
  expect(request.cwd).toBe("/tmp/project");
  expect(request.compare).toEqual({ mode: "uncommitted" });

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "subscribe_checkout_diff_response",
        payload: {
          subscriptionId: "checkout-sub-1",
          cwd: "/tmp/project",
          files: [],
          error: null,
          requestId: request.requestId,
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    subscriptionId: "checkout-sub-1",
    cwd: "/tmp/project",
    files: [],
    error: null,
    requestId: request.requestId,
  });
});

test("getCheckoutDiff reads a snapshot without creating a subscription", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.getCheckoutDiff("/tmp/project", { mode: "base", baseRef: "main" });

  expect(mock.sent).toHaveLength(1);
  const subscribeRequest = parseSentFrame(mock.sent[0]);
  expect(subscribeRequest.type).toBe("checkout.diff.get.request");
  expect(subscribeRequest.cwd).toBe("/tmp/project");
  expect(subscribeRequest.compare).toEqual({
    mode: "base",
    baseRef: "main",
  });

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "checkout.diff.get.response",
        payload: {
          cwd: "/tmp/project",
          files: [],
          error: null,
          requestId: subscribeRequest.requestId,
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    cwd: "/tmp/project",
    files: [],
    error: null,
    requestId: subscribeRequest.requestId,
  });

  expect(mock.sent).toHaveLength(1);
});

test("requests branch suggestions via RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.getBranchSuggestions(
    { cwd: "/tmp/project", query: "mai", limit: 5 },
    "req-branches",
  );

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request.type).toBe("branch_suggestions_request");
  expect(request.cwd).toBe("/tmp/project");
  expect(request.query).toBe("mai");
  expect(request.limit).toBe(5);
  expect(request.requestId).toBe("req-branches");

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "branch_suggestions_response",
        payload: {
          branches: ["main"],
          error: null,
          requestId: "req-branches",
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    branches: ["main"],
    error: null,
    requestId: "req-branches",
  });
});

test("reads project config via correlated RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.readProjectConfig("/repo/app", "read-project-config-1");

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toEqual({
    type: "read_project_config_request",
    requestId: "read-project-config-1",
    repoRoot: "/repo/app",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "read_project_config_response",
      payload: {
        requestId: "read-project-config-1",
        repoRoot: "/repo/app",
        ok: true,
        config: { worktree: { setup: "npm install" } },
        revision: { mtimeMs: 10, size: 20 },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    requestId: "read-project-config-1",
    repoRoot: "/repo/app",
    ok: true,
    config: { worktree: { setup: "npm install" } },
    revision: { mtimeMs: 10, size: 20 },
  });
});

test("writes project config via correlated RPC and returns inline failures", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.writeProjectConfig({
    requestId: "write-project-config-1",
    repoRoot: "/repo/app",
    config: { worktree: { setup: ["npm install"] } },
    expectedRevision: { mtimeMs: 10, size: 20 },
  });

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toEqual({
    type: "write_project_config_request",
    requestId: "write-project-config-1",
    repoRoot: "/repo/app",
    config: { worktree: { setup: ["npm install"] } },
    expectedRevision: { mtimeMs: 10, size: 20 },
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "write_project_config_response",
      payload: {
        requestId: "write-project-config-1",
        repoRoot: "/repo/app",
        ok: false,
        error: {
          code: "stale_project_config",
          currentRevision: { mtimeMs: 11, size: 21 },
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    requestId: "write-project-config-1",
    repoRoot: "/repo/app",
    ok: false,
    error: {
      code: "stale_project_config",
      currentRevision: { mtimeMs: 11, size: 21 },
    },
  });
});

test("requests directory suggestions via RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.getDirectorySuggestions(
    {
      query: "proj",
      limit: 10,
      cwd: "/tmp/project",
      includeFiles: true,
      includeDirectories: true,
      matchMode: "suffix",
    },
    "req-directories",
  );

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request.type).toBe("directory_suggestions_request");
  expect(request.query).toBe("proj");
  expect(request.cwd).toBe("/tmp/project");
  expect(request.includeFiles).toBe(true);
  expect(request.includeDirectories).toBe(true);
  expect(request.matchMode).toBe("suffix");
  expect(request.limit).toBe(10);
  expect(request.requestId).toBe("req-directories");

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "directory_suggestions_response",
        payload: {
          directories: ["/Users/test/projects/paseo"],
          entries: [{ path: "README.md", kind: "file" }],
          error: null,
          requestId: "req-directories",
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    directories: ["/Users/test/projects/paseo"],
    entries: [{ path: "README.md", kind: "file" }],
    error: null,
    requestId: "req-directories",
  });
});

test("requests checkout merge from base via RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.checkoutMergeFromBase(
    "/tmp/project",
    { baseRef: "main", requireCleanTarget: true },
    "req-merge-from-base",
  );

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request.type).toBe("checkout_merge_from_base_request");
  expect(request.cwd).toBe("/tmp/project");
  expect(request.baseRef).toBe("main");
  expect(request.requireCleanTarget).toBe(true);
  expect(request.requestId).toBe("req-merge-from-base");

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "checkout_merge_from_base_response",
        payload: {
          cwd: "/tmp/project",
          requestId: "req-merge-from-base",
          success: true,
          error: null,
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    cwd: "/tmp/project",
    requestId: "req-merge-from-base",
    success: true,
    error: null,
  });
});

test("requests GitHub auto-merge enable via namespaced RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.checkoutGithubSetAutoMerge(
    "/tmp/project",
    { enabled: true, method: "squash" },
    "req-enable-auto-merge",
  );

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request.type).toBe("checkout.github.set_auto_merge.request");
  expect(request.cwd).toBe("/tmp/project");
  expect(request.enabled).toBe(true);
  expect(request.mergeMethod).toBe("squash");
  expect(request.requestId).toBe("req-enable-auto-merge");

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "checkout.github.set_auto_merge.response",
        payload: {
          cwd: "/tmp/project",
          enabled: true,
          requestId: "req-enable-auto-merge",
          success: true,
          error: null,
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    cwd: "/tmp/project",
    enabled: true,
    requestId: "req-enable-auto-merge",
    success: true,
    error: null,
  });
});

test("requests GitHub auto-merge disable via namespaced RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.checkoutGithubSetAutoMerge(
    "/tmp/project",
    { enabled: false },
    "req-disable-auto-merge",
  );

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request.type).toBe("checkout.github.set_auto_merge.request");
  expect(request.cwd).toBe("/tmp/project");
  expect(request.enabled).toBe(false);
  expect(request.mergeMethod).toBeUndefined();
  expect(request.requestId).toBe("req-disable-auto-merge");

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "checkout.github.set_auto_merge.response",
        payload: {
          cwd: "/tmp/project",
          enabled: false,
          requestId: "req-disable-auto-merge",
          success: true,
          error: null,
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    cwd: "/tmp/project",
    enabled: false,
    requestId: "req-disable-auto-merge",
    success: true,
    error: null,
  });
});

test("requests GitHub check details via namespaced RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.checkoutGithubGetCheckDetails(
    {
      cwd: "/tmp/project",
      repoOwner: "getpaseo",
      repoName: "paseo",
      checkRunId: 12345,
      workflowRunId: 456,
    },
    "req-check-details",
  );

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toMatchObject({
    type: "checkout.github.get_check_details.request",
    cwd: "/tmp/project",
    repoOwner: "getpaseo",
    repoName: "paseo",
    checkRunId: 12345,
    workflowRunId: 456,
    requestId: "req-check-details",
  });

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "checkout.github.get_check_details.response",
        payload: {
          cwd: "/tmp/project",
          requestId: "req-check-details",
          success: true,
          details: {
            checkRunId: 12345,
            workflowRunId: 456,
            name: "server-tests",
            status: "completed",
            conclusion: "failure",
            annotations: [],
            failedJobs: [],
            truncated: false,
          },
          error: null,
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    cwd: "/tmp/project",
    requestId: "req-check-details",
    success: true,
    details: {
      checkRunId: 12345,
      workflowRunId: 456,
      name: "server-tests",
      status: "completed",
      conclusion: "failure",
      annotations: [],
      failedJobs: [],
      truncated: false,
    },
    error: null,
  });
});

test("requests checkout pull via RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.checkoutPull("/tmp/project", "req-pull");

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request.type).toBe("checkout_pull_request");
  expect(request.cwd).toBe("/tmp/project");
  expect(request.requestId).toBe("req-pull");

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "checkout_pull_response",
        payload: {
          cwd: "/tmp/project",
          requestId: "req-pull",
          success: true,
          error: null,
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    cwd: "/tmp/project",
    requestId: "req-pull",
    success: true,
    error: null,
  });
});

test("renames a branch via RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.renameBranch({
    cwd: "/tmp/project",
    branch: "feature/new-name",
    requestId: "req-rename-branch",
  });

  expect(mock.sent).toHaveLength(1);
  const request = JSON.parse(assertStr(mock.sent[0])) as {
    type: "session";
    message: {
      type: "checkout.rename_branch.request";
      cwd: string;
      branch: string;
      requestId: string;
    };
  };
  expect(request.message.type).toBe("checkout.rename_branch.request");
  expect(request.message.cwd).toBe("/tmp/project");
  expect(request.message.branch).toBe("feature/new-name");
  expect(request.message.requestId).toBe("req-rename-branch");

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "checkout.rename_branch.response",
        payload: {
          requestId: "req-rename-branch",
          success: true,
          cwd: "/tmp/project",
          currentBranch: "feature/new-name",
          error: null,
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    requestId: "req-rename-branch",
    success: true,
    cwd: "/tmp/project",
    currentBranch: "feature/new-name",
    error: null,
  });
});

test("returns renameBranch business failures", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.renameBranch({
    cwd: "/tmp/project",
    branch: "already-exists",
    requestId: "req-rename-branch-fail",
  });

  expect(mock.sent).toHaveLength(1);

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "checkout.rename_branch.response",
        payload: {
          requestId: "req-rename-branch-fail",
          success: false,
          cwd: "/tmp/project",
          currentBranch: null,
          error: { code: "NOT_ALLOWED", message: "Branch already exists" },
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    requestId: "req-rename-branch-fail",
    success: false,
    cwd: "/tmp/project",
    currentBranch: null,
    error: { code: "NOT_ALLOWED", message: "Branch already exists" },
  });
});

test("resubscribes checkout diff streams after reconnect", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const observation = client.observeCheckoutDiff("/tmp/project", { mode: "base", baseRef: "main" });
  await vi.waitFor(() => expect(mock.sent).toHaveLength(1));
  const first = parseSentFrame(mock.sent[0]);
  mock.triggerMessage(
    wrapSessionMessage({
      type: "subscribe_checkout_diff_response",
      payload: {
        requestId: first.requestId,
        subscriptionId: "server-first",
        cwd: "/tmp/project",
        files: [],
        error: null,
      },
    }),
  );
  await observation.ready;
  mock.triggerClose();
  const reconnect = client.connect();
  mock.triggerOpen();
  await reconnect;
  await vi.waitFor(() => expect(mock.sent).toHaveLength(1));
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toMatchObject({
    type: "subscribe_checkout_diff_request",
    cwd: "/tmp/project",
    compare: { mode: "base", baseRef: "main" },
  });
  expect(request.subscriptionId).toBeUndefined();
  expect(request.requestId).not.toBe(first.requestId);
  mock.triggerMessage(
    wrapSessionMessage({
      type: "subscribe_checkout_diff_response",
      payload: {
        requestId: request.requestId,
        subscriptionId: "server-second",
        cwd: "/tmp/project",
        files: [],
        error: null,
      },
    }),
  );
  await vi.waitFor(() => expect(observation.subscriptionId).toBe("server-second"));
});

test("fetches agents via RPC with filters, sort, and pagination", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.fetchAgents({
    filter: { labels: { surface: "workspace" } },
    sort: [
      { key: "status_priority", direction: "asc" },
      { key: "created_at", direction: "desc" },
    ],
    page: { limit: 25, cursor: "cursor-1" },
    subscribe: {},
  });

  await vi.waitFor(() => expect(mock.sent).toHaveLength(1));
  const request = parseSentFrame(mock.sent[0]);
  expect(request.type).toBe("fetch_agents_request");
  expect(request.sort).toEqual([
    { key: "status_priority", direction: "asc" },
    { key: "created_at", direction: "desc" },
  ]);
  expect(request.page).toEqual({ limit: 25, cursor: "cursor-1" });
  expect(request.subscribe).toEqual({});

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "fetch_agents_response",
        payload: {
          requestId: request.requestId,
          subscriptionId: "sub-1",
          entries: [],
          pageInfo: {
            nextCursor: null,
            prevCursor: "cursor-1",
            hasMore: false,
          },
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    requestId: request.requestId,
    subscriptionId: "sub-1",
    subscription: expect.objectContaining({
      subscriptionId: "sub-1",
      release: expect.any(Function),
    }),
    entries: [],
    pageInfo: {
      nextCursor: null,
      prevCursor: "cursor-1",
      hasMore: false,
    },
  });
});

test("detaches an agent through the namespaced detach RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.detachAgent("child-agent");

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toMatchObject({
    type: "agent.detach.request",
    agentId: "child-agent",
  });
  expect(typeof request.requestId).toBe("string");

  mock.triggerMessage(
    wrapSessionMessage({
      type: "agent.detach.response",
      payload: {
        requestId: request.requestId,
        agentId: "child-agent",
        accepted: true,
        error: null,
      },
    }),
  );

  await expect(promise).resolves.toBeUndefined();
});

test("moves a thread with the namespaced request and reports a refusal", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.moveAgent("thread-1", "wks_destination");

  const request = parseSentFrame(mock.sent[0]);
  expect(request).toMatchObject({
    type: "agent.move.request",
    agentId: "thread-1",
    workspaceId: "wks_destination",
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "agent.move.response",
      payload: {
        requestId: request.requestId,
        agentId: "thread-1",
        accepted: false,
        error: "That workspace uses another folder.",
        refusal: "different-folder",
      },
    }),
  );

  await expect(promise).rejects.toThrow("That workspace uses another folder.");
});

test("sends active-scoped fetch_agents_request", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.fetchAgents({
    scope: "active",
    page: { limit: 50 },
  });

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toMatchObject({
    type: "fetch_agents_request",
    scope: "active",
  });

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "fetch_agents_response",
        payload: {
          requestId: request.requestId,
          entries: [],
          pageInfo: {
            nextCursor: null,
            prevCursor: null,
            hasMore: false,
          },
        },
      },
    }),
  );

  await expect(promise).resolves.toMatchObject({
    requestId: request.requestId,
    entries: [],
  });
});

test("fetches paginated agent history separately from active agents", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.fetchAgentHistory({
    page: { limit: 25, cursor: "cursor-1" },
    sort: [{ key: "updated_at", direction: "desc" }],
  });

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request.type).toBe("fetch_agent_history_request");
  expect(request.page).toEqual({ limit: 25, cursor: "cursor-1" });

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "fetch_agent_history_response",
        payload: {
          requestId: request.requestId,
          entries: [],
          pageInfo: {
            nextCursor: null,
            prevCursor: "cursor-1",
            hasMore: false,
          },
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    requestId: request.requestId,
    entries: [],
    pageInfo: {
      nextCursor: null,
      prevCursor: "cursor-1",
      hasMore: false,
    },
  });
});

test("fetches scoped recent provider sessions", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.fetchRecentProviderSessions({
    cwd: "/tmp/repo",
    providers: ["my-claude"],
    since: "2026-04-30T00:00:00.000Z",
    limit: 25,
    query: "invoice",
  });

  expect(mock.sent).toHaveLength(1);
  const request = JSON.parse(String(mock.sent[0])) as {
    type: "session";
    message: {
      type: "fetch_recent_provider_sessions_request";
      requestId: string;
      cwd?: string;
      providers?: string[];
      since?: string;
      limit?: number;
      query?: string;
    };
  };
  expect(request.message).toMatchObject({
    type: "fetch_recent_provider_sessions_request",
    cwd: "/tmp/repo",
    providers: ["my-claude"],
    since: "2026-04-30T00:00:00.000Z",
    limit: 25,
    query: "invoice",
  });

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "fetch_recent_provider_sessions_response",
        payload: {
          requestId: request.message.requestId,
          entries: [
            {
              providerId: "codex",
              providerLabel: "Codex",
              providerHandleId: "thread-1",
              cwd: "/tmp/repo",
              title: "Import me",
              firstPromptPreview: "first prompt",
              lastPromptPreview: "last prompt",
              lastActivityAt: "2026-04-30T12:34:56.000Z",
            },
          ],
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    requestId: request.message.requestId,
    entries: [
      {
        providerId: "codex",
        providerLabel: "Codex",
        providerHandleId: "thread-1",
        cwd: "/tmp/repo",
        title: "Import me",
        firstPromptPreview: "first prompt",
        lastPromptPreview: "last prompt",
        lastActivityAt: "2026-04-30T12:34:56.000Z",
      },
    ],
  });
});

test("imports an agent by provider handle id", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.importAgent({
    providerId: "custom-codex",
    providerHandleId: "thread-1",
    cwd: "/tmp/repo",
  });

  expect(mock.sent).toHaveLength(1);
  const request = JSON.parse(String(mock.sent[0])) as {
    type: "session";
    message: {
      type: "import_agent_request";
      requestId: string;
      providerId?: string;
      providerHandleId?: string;
      sessionId?: string;
      cwd?: string;
    };
  };
  expect(request.message).toMatchObject({
    type: "import_agent_request",
    providerId: "custom-codex",
    providerHandleId: "thread-1",
    cwd: "/tmp/repo",
  });
  expect(request.message).not.toHaveProperty("sessionId");

  mock.triggerMessage(
    wrapSessionMessage({
      type: "status",
      payload: {
        status: "agent_resumed",
        requestId: request.message.requestId,
        agentId: "agent-1",
        timelineSize: 0,
        agent: {
          id: "agent-1",
          provider: "custom-codex",
          cwd: "/tmp/repo",
          model: null,
          features: [],
          thinkingOptionId: null,
          effectiveThinkingOptionId: null,
          createdAt: "2026-04-30T00:00:00.000Z",
          updatedAt: "2026-04-30T00:00:00.000Z",
          lastUserMessageAt: null,
          status: "idle",
          capabilities: {
            supportsStreaming: false,
            supportsSessionPersistence: false,
            supportsDynamicModes: false,
            supportsMcpServers: false,
            supportsReasoningStream: false,
            supportsToolInvocations: false,
          },
          currentModeId: null,
          availableModes: [],
          pendingPermissions: [],
          persistence: {
            provider: "custom-codex",
            sessionId: "thread-1",
            nativeHandle: "thread-1",
          },
          title: null,
          labels: {},
          requiresAttention: false,
          attentionReason: null,
        },
      },
    }),
  );

  await expect(promise).resolves.toMatchObject({
    id: "agent-1",
    provider: "custom-codex",
  });
});

test("uses server-provided dictation finish timeout budget", async () => {
  useHeartbeatClock();
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const finishPromise = client.finishDictationStream("dict-1", 0);
  const finishError = finishPromise.then(
    () => null,
    (error) => error,
  );

  expect(mock.sent).toHaveLength(1);
  mock.triggerMessage(
    wrapSessionMessage({
      type: "dictation_stream_finish_accepted",
      payload: {
        dictationId: "dict-1",
        timeoutMs: 100,
      },
    }),
  );

  await vi.advanceTimersByTimeAsync(5_101);
  const error = await finishError;
  expect(error).toBeInstanceOf(Error);
  if (error instanceof Error) {
    expect(error.message).toContain("Timeout waiting for dictation finalization (5100ms)");
  }

  vi.useRealTimers();
});

test("extends the dictation finish deadline while the daemon reports progress", async () => {
  useHeartbeatClock();
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const accepted = () =>
    mock.triggerMessage(
      wrapSessionMessage({
        type: "dictation_stream_finish_accepted",
        payload: { dictationId: "dict-long", timeoutMs: 1000 },
      }),
    );
  const finishPromise = client.finishDictationStream("dict-long", 0);
  accepted();
  // Each repeat arrives before the previous 6 second deadline would have expired.
  for (let elapsed = 0; elapsed < 60_000; elapsed += 4000) {
    await vi.advanceTimersByTimeAsync(4000);
    accepted();
  }
  mock.triggerMessage(
    wrapSessionMessage({
      type: "dictation_stream_final",
      payload: { dictationId: "dict-long", text: "done" },
    }),
  );
  await expect(finishPromise).resolves.toEqual({ dictationId: "dict-long", text: "done" });
  vi.useRealTimers();
});

test("resolves dictation finish when final arrives after finish accepted", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const finishPromise = client.finishDictationStream("dict-2", 1);
  expect(mock.sent).toHaveLength(1);

  mock.triggerMessage(
    wrapSessionMessage({
      type: "dictation_stream_finish_accepted",
      payload: {
        dictationId: "dict-2",
        timeoutMs: 1000,
      },
    }),
  );
  mock.triggerMessage(
    wrapSessionMessage({
      type: "dictation_stream_final",
      payload: {
        dictationId: "dict-2",
        text: "hello",
      },
    }),
  );

  await expect(finishPromise).resolves.toEqual({
    dictationId: "dict-2",
    text: "hello",
  });
});

test.each([
  {
    name: "the daemon's typed error arrives before the client's own timer",
    fail: (mock: ReturnType<typeof createMockTransport>) =>
      mock.triggerMessage(
        wrapSessionMessage({
          type: "dictation_stream_error",
          payload: {
            dictationId: "dict-typed",
            error: "Speech service did not start in time",
            retryable: true,
            reasonCode: "speech_start_timeout",
          },
        }),
      ),
    elapseMs: 25_000,
    reasonCode: "speech_start_timeout",
  },
  {
    name: "the daemon announces its shutdown",
    fail: (mock: ReturnType<typeof createMockTransport>) =>
      mock.triggerClose({ code: 1001, reason: "Server shutting down" }),
    elapseMs: 1_000,
    reasonCode: "host_restarting",
  },
])("dictation start reports a typed reason when $name", async ({ fail, elapseMs, reasonCode }) => {
  useHeartbeatClock();
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const outcome = client.startDictationStream("dict-typed", "pcm").then(
    () => null,
    (error: unknown) => error,
  );
  await vi.advanceTimersByTimeAsync(elapseMs);
  fail(mock);
  const error = await outcome;
  expect(error).toBeInstanceOf(DictationStreamError);
  expect((error as DictationStreamError).reasonCode).toBe(reasonCode);
  vi.useRealTimers();
});

test("cancels waiters when send fails (no leaked timeouts)", async () => {
  useHeartbeatClock();
  const logger = createMockLogger();
  const mock = createMockTransport();
  let sendCount = 0;

  const transportFactory = () => ({
    ...mock.transport,
    send: () => {
      sendCount += 1;
      if (sendCount > 1) {
        throw new Error("boom");
      }
    },
  });

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.getCheckoutStatus("/tmp/project");
  await expect(promise).rejects.toThrow("boom");

  // Ensure we didn't leave a waiter behind that will reject later.
  const internal = client as unknown as { waiters: Set<unknown> };
  expect(internal.waiters.size).toBe(0);

  await vi.advanceTimersByTimeAsync(0);
  vi.useRealTimers();
});

test("lists available providers via RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.listAvailableProviders();
  expect(mock.sent).toHaveLength(1);

  const request = parseSentFrame(mock.sent[0]);
  expect(request.type).toBe("list_available_providers_request");

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "list_available_providers_response",
        payload: {
          providers: [
            { provider: "claude", available: true, error: null },
            { provider: "codex", available: false, error: "Missing binary" },
          ],
          error: null,
          fetchedAt: "2026-02-12T00:00:00.000Z",
          requestId: request.requestId,
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    providers: [
      { provider: "claude", available: true, error: null },
      { provider: "codex", available: false, error: "Missing binary" },
    ],
    error: null,
    fetchedAt: "2026-02-12T00:00:00.000Z",
    requestId: request.requestId,
  });
});

test("requests provider snapshots conditionally and expands the compact response", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_provider_snapshot_test",
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.getProvidersSnapshot({ cwd: "/repo", ifNoneMatch: "previous-hash" });
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toMatchObject({
    type: "get_providers_snapshot_request",
    cwd: "/repo",
    ifNoneMatch: "previous-hash",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "get_providers_snapshot_response",
      payload: {
        entries: [],
        compactSnapshot: {
          entries: [
            {
              provider: "pi",
              status: "ready",
              enabled: true,
              models: [
                { id: "model-a", label: "Model A", thinkingSet: 0 },
                { id: "model-b", label: "Model B", thinkingSet: 0 },
              ],
            },
          ],
          thinkingSets: [
            {
              options: [{ id: "high", label: "High", isDefault: true }],
              defaultOptionId: "high",
            },
          ],
        },
        snapshotHash: "next-hash",
        generatedAt: "2026-08-04T00:00:00.000Z",
        requestId: request.requestId,
      },
    }),
  );

  const response = await promise;
  expect(response.entries[0]?.models).toEqual([
    {
      provider: "pi",
      id: "model-a",
      label: "Model A",
      thinkingOptions: [{ id: "high", label: "High", isDefault: true }],
      defaultThinkingOptionId: "high",
    },
    {
      provider: "pi",
      id: "model-b",
      label: "Model B",
      thinkingOptions: [{ id: "high", label: "High", isDefault: true }],
      defaultThinkingOptionId: "high",
    },
  ]);
  expect(response.entries[0]?.models?.[0]?.thinkingOptions).toBe(
    response.entries[0]?.models?.[1]?.thinkingOptions,
  );
});

test("lists commands with draft config via RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.listCommands({
    agentId: "__new_agent__",
    draftConfig: {
      provider: "codex",
      cwd: "/tmp/project",
      modeId: "bypassPermissions",
      model: "gpt-5",
      thinkingOptionId: "off",
    },
  });
  expect(mock.sent).toHaveLength(1);

  const request = parseSentFrame(mock.sent[0]);
  expect(request.type).toBe("list_commands_request");
  expect(request.agentId).toBe("__new_agent__");
  expect(request.draftConfig).toEqual({
    provider: "codex",
    cwd: "/tmp/project",
    modeId: "bypassPermissions",
    model: "gpt-5",
    thinkingOptionId: "off",
  });

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "list_commands_response",
        payload: {
          agentId: "__new_agent__",
          commands: [{ name: "help", description: "Show help", argumentHint: "" }],
          error: null,
          requestId: request.requestId,
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    agentId: "__new_agent__",
    commands: [{ name: "help", description: "Show help", argumentHint: "" }],
    error: null,
    requestId: request.requestId,
  });
});

test("lists commands with explicit requestId via RPC", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.listCommands({
    agentId: "agent-1",
    requestId: "req-commands",
  });
  expect(mock.sent).toHaveLength(1);

  const request = parseSentFrame(mock.sent[0]);
  expect(request.type).toBe("list_commands_request");
  expect(request.agentId).toBe("agent-1");
  expect(request.requestId).toBe("req-commands");
  expect(request.draftConfig).toBeUndefined();

  mock.triggerMessage(
    JSON.stringify({
      type: "session",
      message: {
        type: "list_commands_response",
        payload: {
          agentId: "agent-1",
          commands: [],
          error: null,
          requestId: "req-commands",
        },
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    agentId: "agent-1",
    commands: [],
    error: null,
    requestId: "req-commands",
  });
});

test("preserves legacy listCommands id overload", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.listCommands("agent-1", "req-commands-legacy");

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "list_commands_request",
    requestId: "req-commands-legacy",
    agentId: "agent-1",
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "list_commands_response",
      payload: {
        agentId: "agent-1",
        commands: [],
        error: null,
        requestId: "req-commands-legacy",
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    agentId: "agent-1",
    commands: [],
    error: null,
    requestId: "req-commands-legacy",
  });
});

test("preserves legacy listCommands options overload", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const promise = client.listCommands("__new_agent__", {
    requestId: "req-commands-draft-legacy",
    draftConfig: {
      provider: "codex",
      cwd: "/tmp/project",
      modeId: "bypassPermissions",
      model: "gpt-5",
      thinkingOptionId: "off",
    },
  });

  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "list_commands_request",
    requestId: "req-commands-draft-legacy",
    agentId: "__new_agent__",
    draftConfig: {
      provider: "codex",
      cwd: "/tmp/project",
      modeId: "bypassPermissions",
      model: "gpt-5",
      thinkingOptionId: "off",
    },
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "list_commands_response",
      payload: {
        agentId: "__new_agent__",
        commands: [{ name: "help", description: "Show help", argumentHint: "" }],
        error: null,
        requestId: "req-commands-draft-legacy",
      },
    }),
  );

  await expect(promise).resolves.toEqual({
    agentId: "__new_agent__",
    commands: [{ name: "help", description: "Show help", argumentHint: "" }],
    error: null,
    requestId: "req-commands-draft-legacy",
  });
});

test("emits output events for the active terminal stream", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const seen: string[] = [];
  const unsubscribe = client.onTerminalStreamEvent((event) => {
    if (event.type !== "output") {
      return;
    }
    seen.push(new TextDecoder().decode(event.data));
  });

  const subscribePromise = client.subscribeTerminal("term-1", { requestId: "sub-1" });
  await vi.waitFor(() =>
    expect(parseSentFrame(mock.sent.at(-1)).type).toBe("subscribe_terminal_request"),
  );
  mock.triggerMessage(
    wrapSessionMessage({
      type: "subscribe_terminal_response",
      payload: {
        subscriptionId: "server-" + String(parseSentFrame(mock.sent.at(-1)).requestId),
        terminalId: "term-1",
        slot: 11,
        error: null,
        requestId: "sub-1",
      },
    }),
  );
  await subscribePromise;

  mock.triggerMessage(
    encodeTerminalStreamFrame({
      opcode: TerminalStreamOpcode.Output,
      slot: 11,
      payload: new TextEncoder().encode("hello"),
    }),
  );

  expect(seen).toEqual(["hello"]);
  expect(mock.sent).toHaveLength(1);
  unsubscribe();
});

test.each([5, 500, 10000])(
  "preserves explicit %s history demand on an old ANSI host and normalizes restore",
  async (history) => {
    const logger = createMockLogger();
    const mock = createMockTransport();

    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger,
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);

    const connectPromise = client.connect();
    mock.triggerOpen();
    await connectPromise;

    const events: unknown[] = [];
    const replayEvents: unknown[] = [];
    client.onTerminalStreamEvent((event) => {
      if (event.type === "replay") replayEvents.push(event.replay);
      events.push(event);
    });

    const subscribePromise = client.subscribeTerminal("term-1", {
      requestId: "sub-2",
      restore: { mode: "visible-snapshot", scrollbackLines: history },
    });
    await vi.waitFor(() =>
      expect(parseSentFrame(mock.sent.at(-1)).type).toBe("subscribe_terminal_request"),
    );
    expect(parseSentFrame(mock.sent.at(-1)).restore).toEqual({
      mode: "visible-snapshot",
      scrollbackLines: history,
    });
    mock.triggerMessage(
      wrapSessionMessage({
        type: "subscribe_terminal_response",
        payload: {
          subscriptionId: "server-" + String(parseSentFrame(mock.sent.at(-1)).requestId),
          terminalId: "term-1",
          slot: 12,
          error: null,
          requestId: "sub-2",
        },
      }),
    );
    await subscribePromise;

    const state = {
      rows: 1,
      cols: 5,
      grid: [[{ char: "h" }, { char: "e" }, { char: "l" }, { char: "l" }, { char: "o" }]],
      scrollback: [],
      cursor: { row: 0, col: 5 },
    };
    mock.triggerMessage(
      encodeTerminalStreamFrame({
        opcode: TerminalStreamOpcode.Snapshot,
        slot: 12,
        payload: encodeTerminalSnapshotPayload(state),
      }),
    );

    expect(events).toEqual([]);
    const data = new TextEncoder().encode("\x1b[31mold ANSI host界🙂");
    mock.triggerMessage(
      encodeTerminalStreamFrame({ opcode: TerminalStreamOpcode.Restore, slot: 12, payload: data }),
    );
    expect(replayEvents).toEqual([{ type: "begin" }, { type: "data", data }, { type: "end" }]);
  },
);

test("sends explicit terminal input and resize commands", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const subscribePromise = client.subscribeTerminal("term-1", { requestId: "sub-3" });
  await vi.waitFor(() =>
    expect(parseSentFrame(mock.sent.at(-1)).type).toBe("subscribe_terminal_request"),
  );
  mock.triggerMessage(
    wrapSessionMessage({
      type: "subscribe_terminal_response",
      payload: {
        subscriptionId: "server-" + String(parseSentFrame(mock.sent.at(-1)).requestId),
        terminalId: "term-1",
        slot: 13,
        error: null,
        requestId: "sub-3",
      },
    }),
  );
  await subscribePromise;
  mock.sent.length = 0;

  client.sendTerminalInput("term-1", {
    type: "input",
    data: "echo hello\r",
  });
  client.sendTerminalInput("term-1", {
    type: "resize",
    rows: 24,
    cols: 80,
    intent: "update",
  });

  expect(mock.sent.map(parseSentFrame)).toEqual([
    {
      type: "terminal_input",
      terminalId: "term-1",
      message: { type: "input", data: "echo hello\r" },
    },
    {
      type: "terminal_input",
      terminalId: "term-1",
      message: { type: "resize", rows: 24, cols: 80, intent: "update" },
    },
  ]);
});

test("routes concurrent terminal stream frames by slot", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const seen: string[] = [];
  client.onTerminalStreamEvent((event) => {
    if (event.type !== "output") {
      return;
    }
    seen.push(`${event.terminalId}:${new TextDecoder().decode(event.data)}`);
  });

  const subscribeFirstPromise = client.subscribeTerminal("term-1", { requestId: "sub-multi-1" });
  await vi.waitFor(() =>
    expect(parseSentFrame(mock.sent.at(-1)).type).toBe("subscribe_terminal_request"),
  );
  mock.triggerMessage(
    wrapSessionMessage({
      type: "subscribe_terminal_response",
      payload: {
        subscriptionId: "server-" + String(parseSentFrame(mock.sent.at(-1)).requestId),
        terminalId: "term-1",
        slot: 21,
        error: null,
        requestId: "sub-multi-1",
      },
    }),
  );
  await subscribeFirstPromise;

  const subscribeSecondPromise = client.subscribeTerminal("term-2", { requestId: "sub-multi-2" });
  await vi.waitFor(() =>
    expect(parseSentFrame(mock.sent.at(-1)).type).toBe("subscribe_terminal_request"),
  );
  mock.triggerMessage(
    wrapSessionMessage({
      type: "subscribe_terminal_response",
      payload: {
        subscriptionId: "server-" + String(parseSentFrame(mock.sent.at(-1)).requestId),
        terminalId: "term-2",
        slot: 22,
        error: null,
        requestId: "sub-multi-2",
      },
    }),
  );
  await subscribeSecondPromise;
  mock.sent.length = 0;

  mock.triggerMessage(
    encodeTerminalStreamFrame({
      opcode: TerminalStreamOpcode.Output,
      slot: 22,
      payload: new TextEncoder().encode("beta"),
    }),
  );
  mock.triggerMessage(
    encodeTerminalStreamFrame({
      opcode: TerminalStreamOpcode.Output,
      slot: 21,
      payload: new TextEncoder().encode("alpha"),
    }),
  );

  client.sendTerminalInput("term-2", {
    type: "input",
    data: "echo beta\r",
  });
  client.sendTerminalInput("term-1", {
    type: "resize",
    rows: 10,
    cols: 20,
  });

  expect(seen).toEqual(["term-2:beta", "term-1:alpha"]);
  expect(mock.sent.map(parseSentFrame)).toEqual([
    {
      type: "terminal_input",
      terminalId: "term-2",
      message: { type: "input", data: "echo beta\r" },
    },
    {
      type: "terminal_input",
      terminalId: "term-1",
      message: { type: "resize", rows: 10, cols: 20 },
    },
  ]);
});

test("ignores terminal stream frames after terminal_stream_exit", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const seen: string[] = [];
  const unsubscribe = client.onTerminalStreamEvent((event) => {
    if (event.type !== "output") {
      return;
    }
    seen.push(new TextDecoder().decode(event.data));
  });

  const subscribePromise = client.subscribeTerminal("term-1", { requestId: "sub-4" });
  await vi.waitFor(() =>
    expect(parseSentFrame(mock.sent.at(-1)).type).toBe("subscribe_terminal_request"),
  );
  mock.triggerMessage(
    wrapSessionMessage({
      type: "subscribe_terminal_response",
      payload: {
        subscriptionId: "server-" + String(parseSentFrame(mock.sent.at(-1)).requestId),
        terminalId: "term-1",
        slot: 14,
        error: null,
        requestId: "sub-4",
      },
    }),
  );
  await subscribePromise;

  mock.triggerMessage(
    encodeTerminalStreamFrame({
      opcode: TerminalStreamOpcode.Output,
      slot: 14,
      payload: new TextEncoder().encode("before-exit"),
    }),
  );
  expect(seen).toEqual(["before-exit"]);

  mock.triggerMessage(
    wrapSessionMessage({
      type: "terminal_stream_exit",
      payload: {
        subscriptionId: "server-sub-4",
        terminalId: "term-1",
      },
    }),
  );

  mock.triggerMessage(
    encodeTerminalStreamFrame({
      opcode: TerminalStreamOpcode.Output,
      slot: 14,
      payload: new TextEncoder().encode("after-exit"),
    }),
  );

  expect(seen).toEqual(["before-exit"]);
  await vi.waitFor(() =>
    expect(parseSentFrame(mock.sent.at(-1)).type).toBe("subscription.release.request"),
  );
  const release = parseSentFrame(mock.sent.at(-1));
  mock.triggerMessage(
    wrapSessionMessage({
      type: "subscription.release.response",
      payload: {
        requestId: release.requestId,
        subscriptionId: "server-sub-4",
        released: true,
      },
    }),
  );
  await Promise.resolve();
  unsubscribe();
});

test("parses canonical agent_stream tool_call payloads without crashing", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const received: unknown[] = [];
  const unsubscribe = client.on("agent_stream", (msg) => {
    received.push(msg);
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "agent_stream",
      payload: {
        agentId: "agent_cli",
        timestamp: "2026-02-08T20:20:00.000Z",
        event: {
          type: "timeline",
          provider: "codex",
          item: {
            type: "tool_call",
            callId: "call_cli_stream",
            name: "shell",
            status: "running",
            detail: {
              type: "shell",
              command: "pwd",
            },
            error: null,
          },
        },
      },
    }),
  );

  unsubscribe();

  expect(received).toHaveLength(1);
  expect(received[0]).toMatchObject({
    payload: {
      event: {
        item: {
          status: "running",
          error: null,
          detail: { type: "shell" },
        },
      },
    },
  });
  expect(logger.warn).not.toHaveBeenCalled();
});

test("drops legacy agent_stream tool_call payloads and logs validation warning", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const received: unknown[] = [];
  const unsubscribe = client.on("agent_stream", (msg) => {
    received.push(msg);
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "agent_stream",
      payload: {
        agentId: "agent_cli",
        timestamp: "2026-02-08T20:20:00.000Z",
        event: {
          type: "timeline",
          provider: "codex",
          item: {
            type: "tool_call",
            callId: "call_cli_stream_legacy",
            name: "shell",
            status: "inProgress",
            detail: {
              type: "unknown",
              input: { command: "pwd" },
              output: null,
            },
          },
        },
      },
    }),
  );

  unsubscribe();

  expect(received).toHaveLength(0);
  expect(logger.warn).toHaveBeenCalled();
});

test.each([false, true])(
  "parses canonical timeline responses with chunking=%s",
  async (chunked) => {
    const logger = createMockLogger();
    const mock = createMockTransport();

    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger,
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);

    const connectPromise = client.connect();
    mock.triggerOpen({ features: { ownedSubscriptions: true, binaryChunkingV1: chunked } });
    await connectPromise;

    const received: unknown[] = [];
    const unsubscribe = client.on("fetch_agent_timeline_response", (msg) => {
      received.push(msg);
    });

    const command = chunked ? "x".repeat(50 * 1024 * 1024) : "pwd";
    const sender = new ChunkedTransport({
      frameBytes: 24 * 1024 * 1024,
      send: (frame) => mock.triggerMessage(frame),
      deliver: () => {},
    });
    sender.enabled = chunked;
    await sender.send(
      wrapSessionMessage({
        type: "fetch_agent_timeline_response",
        payload: {
          requestId: "req-1",
          agentId: "agent_cli",
          agent: null,
          direction: "tail",
          projection: "projected",
          epoch: "epoch-1",
          reset: false,
          staleCursor: false,
          gap: false,
          window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
          startCursor: { epoch: "epoch-1", seq: 1 },
          endCursor: { epoch: "epoch-1", seq: 1 },
          hasOlder: false,
          hasNewer: false,
          entries: [
            {
              timestamp: "2026-02-08T20:20:00.000Z",
              provider: "codex",
              seqStart: 1,
              seqEnd: 1,
              sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
              collapsed: [],
              item: {
                type: "tool_call",
                callId: "call_cli_snapshot",
                name: "shell",
                status: "running",
                detail: {
                  type: "shell",
                  command,
                },
                error: null,
              },
            },
          ],
          error: null,
        },
      }),
    );

    unsubscribe();

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      payload: {
        entries: [
          {
            item: {
              type: "tool_call",
              status: "running",
              error: null,
              detail: { type: "shell", command },
            },
          },
        ],
      },
    });
    expect(logger.warn).not.toHaveBeenCalled();
  },
);

test("rejects and logs a correlated response that violates the protocol schema", async () => {
  const mock = createMockTransport();
  const warnings: string[] = [];
  const logger: Logger = {
    ...noopLogger,
    warn: (_fields, message) => warnings.push(message ?? ""),
  };

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const response = client.fetchAgentTimeline("agent_cli", {
    requestId: "req-invalid",
    timeout: 1,
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "fetch_agent_timeline_response",
      payload: {
        requestId: "req-invalid",
        agentId: "agent_cli",
        agent: null,
        direction: "tail",
        projection: "projected",
        epoch: "epoch-1",
        reset: false,
        staleCursor: false,
        gap: false,
        window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
        startCursor: { epoch: "epoch-1", seq: 1 },
        endCursor: { epoch: "epoch-1", seq: 1 },
        hasOlder: false,
        hasNewer: false,
        entries: [
          {
            timestamp: "2026-02-08T20:20:00.000Z",
            provider: "codex",
            seqStart: 1,
            seqEnd: 1,
            sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
            collapsed: [],
            item: {
              type: "tool_call",
              callId: "call_cli_invalid",
              name: "shell",
              status: "inProgress",
              detail: {
                type: "unknown",
                input: { command: "pwd" },
                output: null,
              },
            },
          },
        ],
        error: null,
      },
    }),
  );

  await expect(response).rejects.toMatchObject({
    requestId: "req-invalid",
    message: expect.stringMatching(/validation/i),
  });
  expect(warnings).toEqual(["Message validation failed"]);
});

test("does not reject a request for an invalid correlated progress event", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger: noopLogger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const response = client.updateDaemon("req-update");

  mock.triggerMessage(
    wrapSessionMessage({
      type: "daemon.update.progress",
      payload: {
        requestId: "req-update",
        phase: "verifying",
      },
    }),
  );
  mock.triggerMessage(
    wrapSessionMessage({
      type: "daemon.update.response",
      payload: {
        requestId: "req-update",
        success: true,
        error: null,
        previousVersion: "0.1.106",
        newVersion: "0.1.107",
      },
    }),
  );

  await expect(response).resolves.toMatchObject({
    requestId: "req-update",
    success: true,
  });
});

test("sends subscribe/unsubscribe terminals messages", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const observation = client.observeTerminals({ cwd: "/tmp/project" });
  await vi.waitFor(() => expect(mock.sent).toHaveLength(1));
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toMatchObject({ type: "subscribe_terminals_request", cwd: "/tmp/project" });
  expect(request.subscriptionId).toBeUndefined();
  mock.triggerMessage(
    wrapSessionMessage({
      type: "terminals_changed",
      payload: {
        requestId: request.requestId,
        subscriptionId: "server-terminals",
        cwd: "/tmp/project",
        terminals: [],
      },
    }),
  );
  await observation.ready;
  const release = observation.release();
  await vi.waitFor(() => expect(mock.sent).toHaveLength(2));
  const requestRelease = parseSentFrame(mock.sent[1]);
  expect(requestRelease).toMatchObject({
    type: "subscription.release.request",
    subscriptionId: "server-terminals",
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "subscription.release.response",
      payload: {
        requestId: requestRelease.requestId,
        subscriptionId: "server-terminals",
        released: true,
      },
    }),
  );
  await release;
});

test("dispatches terminals_changed events to typed listeners", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const received: Array<{ cwd: string; names: string[] }> = [];
  const unsubscribe = client.on("terminals_changed", (message) => {
    received.push({
      cwd: message.payload.cwd,
      names: message.payload.terminals.map((terminal) => terminal.name),
    });
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "terminals_changed",
      payload: {
        cwd: "/tmp/project",
        terminals: [
          {
            id: "term-1",
            name: "Dev Server",
          },
        ],
      },
    }),
  );

  unsubscribe();

  expect(received).toEqual([
    {
      cwd: "/tmp/project",
      names: ["Dev Server"],
    },
  ]);
});

test("sends provider.usage.list.request and resolves provider.usage.list.response", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const usagePromise = client.listProviderUsage({ requestId: "usage-1" });

  expect(JSON.parse(assertStr(mock.sent[0]))).toEqual({
    type: "session",
    message: {
      type: "provider.usage.list.request",
      requestId: "usage-1",
    },
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "provider.usage.list.response",
      payload: {
        requestId: "usage-1",
        fetchedAt: "2026-06-19T00:00:00.000Z",
        providers: [
          {
            providerId: "glm",
            displayName: "GLM coding plan",
            status: "available",
            planLabel: "GLM coding plan",
            windows: [
              {
                id: "biweekly",
                label: "Biweekly",
                usedPct: 23,
                remainingPct: 77,
              },
            ],
          },
        ],
      },
    }),
  );

  await expect(usagePromise).resolves.toEqual({
    requestId: "usage-1",
    fetchedAt: "2026-06-19T00:00:00.000Z",
    providers: [
      {
        providerId: "glm",
        displayName: "GLM coding plan",
        status: "available",
        planLabel: "GLM coding plan",
        windows: [
          {
            id: "biweekly",
            label: "Biweekly",
            usedPct: 23,
            remainingPct: 77,
          },
        ],
      },
    ],
  });
});

test.each(["read", "prepare", "confirm"] as const)(
  "correlates provider reset %s without resending the action",
  async (operation) => {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "reset-test",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connected = client.connect();
    mock.triggerOpen();
    await connected;
    let pending: Promise<unknown>;
    switch (operation) {
      case "read":
        pending = client.readProviderReset("second");
        break;
      case "prepare":
        pending = client.prepareProviderReset("second", "account-second", "credit-selected");
        break;
      case "confirm":
        pending = client.confirmProviderReset(
          "second",
          "account-second",
          "00000000-0000-4000-8000-000000000001",
        );
        break;
    }
    const sent = JSON.parse(assertStr(mock.sent[0]));
    expect(sent.message.type).toBe(`provider.reset.${operation}.request`);
    expect(sent.message.providerId).toBe("second");
    if (operation !== "read") expect(sent.message.accountId).toBe("account-second");
    if (operation === "prepare") expect(sent.message.creditId).toBe("credit-selected");
    if (operation === "confirm")
      expect(sent.message.operationId).toBe("00000000-0000-4000-8000-000000000001");
    const view = {
      providerId: "second",
      fetchedAt: "2026-09-09T00:00:00Z",
      snapshot: {
        status: "available",
        accountId: "account-second",
        accountLabel: null,
        availableCount: 2,
        credits: null,
      },
      canRedeem: true,
      operation: null,
    };
    mock.triggerMessage(
      wrapSessionMessage({
        type: `provider.reset.${operation}.response`,
        payload: { requestId: sent.message.requestId, view, outcome: "reset", refreshError: null },
      }),
    );
    await expect(pending).resolves.toMatchObject({ view });
    expect(mock.sent).toHaveLength(1);
  },
);

test("sends close_items_request and resolves close_items_response", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const responsePromise = client.closeItems(
    {
      agentIds: ["agent-1"],
      terminalIds: ["term-1"],
    },
    "req-close-items",
  );

  expect(JSON.parse(assertStr(mock.sent[0]))).toEqual({
    type: "session",
    message: {
      type: "close_items_request",
      agentIds: ["agent-1"],
      terminalIds: ["term-1"],
      requestId: "req-close-items",
    },
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "close_items_response",
      payload: {
        agents: [{ agentId: "agent-1", archivedAt: "2026-04-01T00:00:00.000Z" }],
        terminals: [{ terminalId: "term-1", success: true }],
        requestId: "req-close-items",
      },
    }),
  );

  await expect(responsePromise).resolves.toEqual({
    agents: [{ agentId: "agent-1", archivedAt: "2026-04-01T00:00:00.000Z" }],
    terminals: [{ terminalId: "term-1", success: true }],
    requestId: "req-close-items",
  });
});

test("waitForFinish with timeout=0 omits timeoutMs and has no client deadline", async () => {
  useHeartbeatClock();
  try {
    const logger = createMockLogger();
    const mock = createMockTransport();

    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger,
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);

    const connectPromise = client.connect();
    mock.triggerOpen();
    await connectPromise;

    const waitPromise = client.waitForFinish("agent-wait-zero-timeout", 0);

    expect(mock.sent).toHaveLength(1);
    const request = parseSentFrame(mock.sent[0]);
    expect(request.type).toBe("wait_for_finish_request");
    expect(request.agentId).toBe("agent-wait-zero-timeout");
    expect(request).not.toHaveProperty("timeoutMs");

    let settled: "pending" | "resolved" | "rejected" = "pending";
    void waitPromise.then(
      () => {
        settled = "resolved";
        return null;
      },
      () => {
        settled = "rejected";
        return null;
      },
    );

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(settled).toBe("pending");

    mock.triggerMessage(
      wrapSessionMessage({
        type: "wait_for_finish_response",
        payload: {
          requestId: request.requestId,
          status: "idle",
          final: null,
          error: null,
          lastMessage: null,
        },
      }),
    );

    await expect(waitPromise).resolves.toEqual({
      status: "idle",
      final: null,
      error: null,
      lastMessage: null,
    });
  } finally {
    vi.useRealTimers();
  }
});

test("wire snapshot callers own expansion and receive hash references unchanged", async () => {
  const transport = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "wire-catalog",
    providerSnapshots: "wire",
    reconnect: { enabled: false },
    transportFactory: () => transport.transport,
  });
  clients.push(client);
  const connected = client.connect();
  transport.triggerOpen({ preserveSent: true });
  await connected;
  expect(JSON.parse(assertStr(transport.sent[0])).capabilities.provider_snapshot_references).toBe(
    true,
  );
  const received: unknown[] = [];
  client.on("providers_snapshot_update", (message) => received.push(message.payload));
  const payload = {
    entries: [],
    snapshotHash: "content",
    fetchedAt: { codex: "2026-09-06T12:00:00.000Z" },
    generatedAt: "2026-09-06T12:00:00.000Z",
  };
  transport.triggerMessage(wrapSessionMessage({ type: "providers_snapshot_update", payload }));
  expect(received).toEqual([payload]);
  const request = client.getProvidersSnapshot();
  const sent = parseSentFrame(transport.sent.at(-1)!);
  const body = {
    ...payload,
    compactSnapshot: {
      entries: [
        {
          provider: "codex",
          enabled: true,
          status: "ready",
          models: [{ id: "astra", label: "Astra" }],
        },
      ],
      thinkingSets: [],
    },
    requestId: sent.requestId,
  };
  transport.triggerMessage(
    wrapSessionMessage({ type: "get_providers_snapshot_response", payload: body }),
  );
  expect(await request).toEqual(body);
});

test("creation lifecycle sends the keyed agent and initial prompt as one intent", async () => {
  const transport = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "creation-contract",
    transportFactory: () => transport.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connected = client.connect();
  transport.triggerOpen({ features: { creationLifecycle: true, agentRequestReceipts: true } });
  await connected;
  const creation = client.createAgent({
    idempotencyKey: "draft-one",
    provider: "codex",
    cwd: "/project",
    workspaceId: "wks_0123456789abcdef",
    initialPrompt: "Start once",
    clientMessageId: "first-message",
  });
  void creation.catch(() => undefined);
  const request = parseSentFrame(transport.sent[0]);
  expect(request).toMatchObject({
    type: "agent.create.request",
    idempotencyKey: "draft-one",
    initialPrompt: "Start once",
    clientMessageId: "first-message",
  });
  transport.triggerMessage(
    wrapSessionMessage({
      type: "agent.create.response",
      payload: { requestId: request.requestId, agent: null, error: "provider unavailable" },
    }),
  );
  await expect(creation).rejects.toThrow("provider unavailable");
  expect(transport.sent).toHaveLength(1);
});

test("creation lifecycle acknowledgement reaches the observer before the final response", async () => {
  const transport = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "creation-progress",
    transportFactory: () => transport.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connected = client.connect();
  transport.triggerOpen({ features: { creationLifecycle: true } });
  await connected;
  const phases: string[] = [];
  const creation = client.createAgent({
    provider: "codex",
    cwd: "/project",
    idempotencyKey: "observe-one",
    onEvent: (snapshot) => phases.push(snapshot.phase),
  });
  void creation.catch(() => undefined);
  const request = parseSentFrame(transport.sent[0]);
  transport.triggerMessage(
    wrapSessionMessage({
      type: "agent.create.update",
      payload: {
        kind: "agent",
        idempotencyKey: "observe-one",
        revision: 0,
        phase: "accepted",
        workspaceId: null,
        agentId: "00000000-0000-4000-8000-000000000001",
        error: null,
      },
    }),
  );
  expect(phases).toEqual(["accepted"]);
  transport.triggerMessage(
    wrapSessionMessage({
      type: "agent.create.response",
      payload: {
        requestId: request.requestId,
        agent: null,
        error: "provider unavailable",
        creation: {
          kind: "agent",
          idempotencyKey: "observe-one",
          revision: 1,
          phase: "failed",
          workspaceId: null,
          agentId: "00000000-0000-4000-8000-000000000001",
          error: "provider unavailable",
          errorCode: "provider_unavailable",
        },
      },
    }),
  );
  // The failure code survives so a relaying caller can classify the daemon's cause.
  await expect(creation).rejects.toMatchObject({
    message: "provider unavailable",
    code: "provider_unavailable",
  });
});

test("creation reconnect observation uses connection-owned subscriptions and releases on completion", async () => {
  const transport = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "creation-reconnect",
    transportFactory: () => transport.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const features = { creationLifecycle: true, ownedSubscriptions: true };
  const connect = client.connect();
  transport.triggerOpen({ features });
  await connect;
  const phases: string[] = [];
  const creation = client.createWorkspace({
    idempotencyKey: "reconnect-one",
    source: { kind: "directory", path: "/project" },
    onEvent: (snapshot) => phases.push(snapshot.phase),
  });
  void creation.catch(() => undefined);
  const snapshot = {
    kind: "workspace",
    idempotencyKey: "reconnect-one",
    phase: "accepted",
    revision: 0,
    workspaceId: "wks_0123456789abcdef",
    agentId: null,
    error: null,
  };
  for (const subscriptionId of ["first-connection", "second-connection"]) {
    transport.triggerClose();
    const reconnected = client.connect();
    transport.triggerOpen({ features });
    await reconnected;
    await expect.poll(() => transport.sent.length).toBe(1);
    const request = parseSentFrame(transport.sent[0]);
    expect(request).toMatchObject({
      type: "creation.subscribe.request",
      idempotencyKey: "reconnect-one",
    });
    transport.triggerMessage(
      wrapSessionMessage({
        type: "creation.subscribe.response",
        payload: {
          requestId: request.requestId,
          subscriptionId,
          snapshot,
          error: null,
        },
      }),
    );
  }
  transport.triggerMessage(
    wrapSessionMessage({
      type: "workspace.create.update",
      payload: {
        ...snapshot,
        subscriptionId: "second-connection",
        revision: 1,
        phase: "failed",
        error: "Provisioning failed",
      },
    }),
  );
  expect(await creation).toMatchObject({ error: "Provisioning failed" });
  await expect.poll(() => transport.sent.length).toBe(2);
  const release = parseSentFrame(transport.sent.at(-1));
  expect(release).toMatchObject({
    type: "subscription.release.request",
    subscriptionId: "second-connection",
  });
  transport.triggerMessage(
    wrapSessionMessage({
      type: "subscription.release.response",
      payload: {
        requestId: release.requestId,
        subscriptionId: "second-connection",
      },
    }),
  );
  expect(phases).toEqual(["accepted", "failed"]);
});

test.each([
  { profileId: "planner", nodeAccess: undefined, replayed: true },
  { profileId: "chat-only", nodeAccess: { mode: "none" }, replayed: false },
])(
  "checks profile Node access after reconnecting to an older Host ($profileId)",
  async ({ profileId, nodeAccess, replayed }) => {
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "profile-reconnect",
      transportFactory: () => transport.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const features = { creationLifecycle: true, ownedSubscriptions: true };
    const connect = client.connect();
    transport.triggerOpen({ features: { ...features, agentProfileNodeAccess: true } });
    await connect;

    const intent = {
      provider: "codex",
      cwd: "/project",
      profileId,
      idempotencyKey: "reconnect-profile",
    };
    const creation = client.createAgent(intent);
    let refusal: unknown;
    const settled = creation.catch((error: unknown) => {
      refusal = error;
    });
    const expectedRequest = {
      type: "agent.create.request",
      idempotencyKey: intent.idempotencyKey,
      config: { profileId },
    };
    expect(parseSentFrame(transport.sent[0])).toMatchObject(expectedRequest);

    transport.triggerClose();
    const reconnect = client.connect();
    transport.triggerOpen({ features });
    await reconnect;
    const subscription = parseSentFrame(transport.sent[0]);
    expect(subscription).toMatchObject({
      type: "creation.subscribe.request",
      idempotencyKey: intent.idempotencyKey,
    });
    transport.triggerMessage(
      wrapSessionMessage({
        type: "creation.subscribe.response",
        payload: {
          requestId: subscription.requestId,
          subscriptionId: "creation-recovery",
          snapshot: null,
          error: null,
        },
      }),
    );
    await expect
      .poll(() => refusal ?? parseSentFrame(transport.sent.at(-1)))
      .toMatchObject({
        type: "get_daemon_config_request",
      });
    const configRequest = parseSentFrame(transport.sent.at(-1));
    transport.triggerMessage(
      wrapSessionMessage({
        type: "get_daemon_config_response",
        payload: {
          requestId: configRequest.requestId,
          config: {
            mcp: { injectIntoAgents: false },
            agentProfiles: [{ id: profileId, provider: "codex", name: profileId, nodeAccess }],
          },
        },
      }),
    );

    await expect.poll(() => transport.sent.length).toBe(3);
    const followup = parseSentFrame(transport.sent[2]);
    if (followup.type === "agent.create.request") {
      transport.triggerMessage(
        wrapSessionMessage({
          type: "agent.create.response",
          payload: { requestId: followup.requestId, agent: null, error: "Provider unavailable" },
        }),
      );
    }
    await settled;
    const release = parseSentFrame(transport.sent.at(-1));
    expect(release).toMatchObject({
      type: "subscription.release.request",
      subscriptionId: "creation-recovery",
    });
    transport.triggerMessage(
      wrapSessionMessage({
        type: "subscription.release.response",
        payload: { requestId: release.requestId, subscriptionId: "creation-recovery" },
      }),
    );
    const createRequests = transport.sent
      .map(parseSentFrame)
      .filter((request) => request.type === "agent.create.request");
    expect(createRequests).toMatchObject(replayed ? [expectedRequest] : []);
  },
);

test("uploadFile started while connecting waits for the connection and uploads", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "upload-while-connecting",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    suppressSendErrors: true,
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connection = client.connect();
  expect(client.getConnectionState().status).toBe("connecting");

  const upload = client.uploadFile({
    fileName: "notes.txt",
    mimeType: "text/plain",
    bytes: new TextEncoder().encode("hello world"),
    modifiedAt: "2026-05-02T00:00:00.000Z",
    requestId: "req-upload-connecting",
    chunkSize: 5,
  });
  void upload.catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 0));
  mock.triggerOpen();
  await connection;

  await vi.waitFor(() => {
    const frames = mock.sent
      .filter((frame) => typeof frame !== "string")
      .map(assertUint8Array)
      .map(decodeFileTransferFrame);
    expect(frames.map((frame) => frame.opcode)).toEqual([
      FileTransferOpcode.FileBegin,
      FileTransferOpcode.FileChunk,
      FileTransferOpcode.FileChunk,
      FileTransferOpcode.FileChunk,
      FileTransferOpcode.FileEnd,
    ]);
  });
  const requestIndex = mock.sent.findIndex(
    (frame) =>
      typeof frame === "string" && parseSentFrame(frame).requestId === "req-upload-connecting",
  );
  expect(parseSentFrame(mock.sent[requestIndex])).toMatchObject({ type: "file.upload.request" });
  expect(requestIndex).toBeLessThan(mock.sent.findIndex((frame) => typeof frame !== "string"));

  const file = {
    type: "uploaded_file" as const,
    id: "upload_req-upload-connecting",
    fileName: "notes.txt",
    mimeType: "text/plain",
    size: 11,
    path: "/tmp/paseo-uploads/upload_req-upload-connecting/notes.txt",
  };
  mock.triggerMessage(
    wrapSessionMessage({
      type: "file.upload.response",
      payload: { requestId: "req-upload-connecting", file, error: null },
    }),
  );
  await expect(upload).resolves.toEqual({ requestId: "req-upload-connecting", file, error: null });
});

test("uploadFile stops sending chunks when the connection closes between sends", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "upload-interrupted",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connection = client.connect();
  mock.triggerOpen();
  await connection;
  const upload = client.uploadFile({
    fileName: "test.bin",
    mimeType: "application/octet-stream",
    bytes: new Uint8Array(1024 * 1024),
  });
  const rejection = expect(upload).rejects.toThrow();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const beforeClose = mock.sent.length;
  mock.triggerClose();
  await rejection;
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(mock.sent).toHaveLength(beforeClose);
  expect(
    mock.sent
      .filter((frame) => typeof frame !== "string")
      .map(assertUint8Array)
      .map(decodeFileTransferFrame)
      .some((frame) => frame.opcode === FileTransferOpcode.FileEnd),
  ).toBe(false);
});

test("rejects source installation on an older host before sending a request", async () => {
  const transport = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "source-gate",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => transport.transport,
  });
  clients.push(client);
  const connecting = client.connect();
  transport.triggerOpen({ features: { pluginGitManagement: true } });
  await connecting;
  const sentBefore = transport.sent.length;
  await expect(client.installPluginSource({ source: "npm:review" })).rejects.toThrow(
    "Update the host",
  );
  expect(transport.sent.length).toBe(sentBefore);
});

test("reviewed plugin updates gate before requests and preserve exact proposal data", async () => {
  for (const supported of [false, true]) {
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "reviewed-updates",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => transport.transport,
    });
    clients.push(client);
    const connecting = client.connect();
    transport.triggerOpen({
      features: {
        pluginGitManagement: true,
        pluginSourceInstallation: true,
        pluginSourceUpdates: supported,
      },
    });
    await connecting;
    const proposal = {
      id: "review",
      expected: {
        identity: { kind: "npm" as const, packageName: "review", pluginPath: "." },
        installationRoot: "/plugins/review/version-root",
        revision: "1.0.0",
      },
      target: {
        kind: "npm" as const,
        version: "1.1.0",
        resolved: "https://registry.npmjs.org/review/-/review-1.1.0.tgz",
        integrity: "sha512-test",
      },
    };
    if (!supported) {
      const sent = transport.sent.length;
      await expect(client.previewPluginUpdates()).rejects.toThrow("Update the host");
      await expect(client.applyPluginUpdates([proposal])).rejects.toThrow("Update the host");
      expect(transport.sent.length).toBe(sent);
      continue;
    }
    const checking = client.previewPluginUpdates({ pluginId: "review" });
    const check = parseSentFrame(transport.sent.at(-1));
    expect(check).toMatchObject({
      type: "plugin.source.update.preview.request",
      pluginId: "review",
    });
    const preview = { id: "review", outcome: "update", links: [], proposal };
    transport.triggerMessage(
      wrapSessionMessage({
        type: "plugin.source.update.preview.response",
        payload: { requestId: check.requestId, plugins: [preview] },
      }),
    );
    await expect(checking).resolves.toEqual([preview]);
    const applying = client.applyPluginUpdates([proposal]);
    const apply = parseSentFrame(transport.sent.at(-1));
    expect(apply).toEqual({
      type: "plugin.source.update.apply.request",
      requestId: expect.any(String),
      proposals: [proposal],
    });
    transport.triggerMessage(
      wrapSessionMessage({
        type: "plugin.source.update.apply.response",
        payload: {
          requestId: apply.requestId,
          plugins: [{ id: "review", outcome: "error", error: "changed since review" }],
        },
      }),
    );
    await expect(applying).resolves.toEqual([
      { id: "review", outcome: "error", error: "changed since review" },
    ]);
  }
});

test("quota observation rejects older hosts before sending an unsupported request", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "quota-test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connected = client.connect();
  mock.triggerOpen();
  await connected;
  await expect(client.readProviderQuotaObservation("secondary")).rejects.toThrow("Update the host");
  expect(mock.sent).toEqual([]);
});

test("quota observation correlates an account-scoped request on a capable host", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "quota-test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connected = client.connect();
  mock.triggerOpen({ features: { providerQuotaObservation: true } });
  await connected;
  const pending = client.readProviderQuotaObservation("secondary");
  const sent = JSON.parse(assertStr(mock.sent[0])).message;
  expect(sent).toMatchObject({
    type: "provider.quota.get_observation.request",
    providerId: "secondary",
  });
  const payload = {
    requestId: sent.requestId,
    providerId: "secondary",
    observation: { status: "unavailable", reason: "unsupported" },
  };
  mock.triggerMessage(
    wrapSessionMessage({ type: "provider.quota.get_observation.response", payload }),
  );
  await expect(pending).resolves.toEqual(payload);
});

test("schedule revision protection rejects unsupported hosts before sending", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "revision-test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connected = client.connect();
  mock.triggerOpen();
  await connected;
  await expect(
    client.scheduleUpdate({ id: "schedule", expectedConfigurationRevision: null, name: "edited" }),
  ).rejects.toThrow("Update the host");
  expect(mock.sent).toEqual([]);
});

test("schedule revision protection transmits the exact revision on supported hosts", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "revision-test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connected = client.connect();
  mock.triggerOpen({ features: { scheduleConfigurationRevision: true } });
  await connected;
  const pending = client.scheduleUpdate({
    id: "schedule",
    expectedConfigurationRevision: "saved-revision",
    name: "edited",
  });
  const sent = JSON.parse(assertStr(mock.sent[0])).message;
  expect(sent).toMatchObject({
    type: "schedule/update",
    expectedConfigurationRevision: "saved-revision",
  });
  const payload = {
    requestId: sent.requestId,
    schedule: null,
    error: "Schedule configuration changed",
  };
  mock.triggerMessage(wrapSessionMessage({ type: "schedule/update/response", payload }));
  await expect(pending).resolves.toEqual(payload);
});

test.each([
  { provider: "secondary", dryRun: true },
  { provider: "secondary", sourceScope: { provider: "primary", cwd: "/work" } },
])(
  "profile switch dry runs never reach a host without safe switch capability (%j)",
  async (target) => {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "profile-switch-dry-run-test",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connected = client.connect();
    mock.triggerOpen({ features: { agentProfileSwitch: true } });
    await connected;
    const outcome = client.switchAgentProfile("thread", target).catch((error: unknown) => error);
    expect(mock.sent).toEqual([]);
    expect(await outcome).toEqual(
      expect.objectContaining({ message: expect.stringContaining("Update the host") }),
    );
  },
);

test("routed profile switches require the Host routing capability", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "profile-switch-route",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connected = client.connect();
  mock.triggerOpen({ features: { agentProfileSwitch: true } });
  await connected;
  const pending = client.switchAgentProfile("thread", {
    provider: "codex",
    profileId: "planner",
    routeProfile: true,
  });
  void pending.catch(() => {});
  expect(mock.sent).toEqual([]);
  await expect(pending).rejects.toBeInstanceOf(Error);
});

test("a capable Host receives both profile-routing fields on a switch", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "profile-switch-route-send",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connected = client.connect();
  mock.triggerOpen({ features: { agentProfileSwitch: true, agentProfileSwitchRoute: true } });
  await connected;

  const target = {
    provider: "codex",
    profileId: "planner",
    routeProfile: true,
    accountChosenByOwner: true,
  } as const;
  const pending = client.switchAgentProfile("thread", target);
  const { message } = JSON.parse(assertStr(mock.sent[0]));
  expect(message).toMatchObject({
    type: "agent.profile.switch.request",
    agentId: "thread",
    ...target,
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "agent.profile.switch.response",
      payload: { requestId: message.requestId, agentId: "thread", accepted: true, error: null },
    }),
  );
  await expect(pending).resolves.toBeUndefined();
});

test.each(["legacy", "preview", "refused", "legacy-refused"] as const)(
  "profile switch replies retain optional results (%s)",
  async (kind) => {
    const modern = kind === "preview" || kind === "refused";
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "profile-switch-results",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connected = client.connect();
    mock.triggerOpen({ features: { agentProfileSwitch: true, agentProfileSwitchPreview: modern } });
    await connected;
    const target = modern
      ? { provider: "secondary", dryRun: true, explanation: "Move paused work" }
      : { provider: "secondary" };
    const pending = client.switchAgentProfile("thread", target);
    const sent = JSON.parse(assertStr(mock.sent[0]));
    expect(sent.message).toEqual({
      type: "agent.profile.switch.request",
      agentId: "thread",
      ...target,
      requestId: expect.any(String),
    });
    // A dry run comes back refused: it checks the source thread only, never the target account.
    const results = {
      legacy: undefined,
      preview: {
        agentId: "thread",
        outcome: "refused",
        error: "The target account was not checked",
        preview: { sourceEligible: true, targetChecked: false },
      },
      refused: {
        agentId: "thread",
        outcome: "refused",
        provider: "secondary",
        modeId: "bypassPermissions",
        status: "idle",
        error: "Target cannot preserve thinking settings",
        refusalCode: "incompatible-target",
      },
    };
    const result = kind === "legacy-refused" ? results.refused : results[kind];
    mock.triggerMessage(
      wrapSessionMessage({
        type: "agent.profile.switch.response",
        payload: {
          requestId: sent.message.requestId,
          agentId: "thread",
          accepted: result === undefined,
          error: result?.error ?? null,
          ...(result ? { result } : {}),
        },
      }),
    );
    if (kind === "legacy-refused") {
      await expect(pending).rejects.toThrow("Target cannot preserve thinking settings");
    } else {
      expect(await pending).toEqual(result);
    }
  },
);

const scheduleQuotaPolicy = {
  version: 1 as const,
  account: { issuer: "test", accountId: "account" },
  requiredWindows: [{ bucketId: "coding", windowId: "weekly", durationMinutes: 10080 }],
  launchFloorPercent: 30,
  freezeFloorPercent: 25,
  maxObservationAgeSeconds: 120,
  consumptionLimits: [],
  recovery: "automatic_after_reconciliation" as const,
};

test("schedule quota policies never reach a policy-unaware host", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "quota-schedule-test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connected = client.connect();
  mock.triggerOpen();
  await connected;
  await expect(
    client.scheduleCreate({
      prompt: "Protected work",
      cadence: { type: "cron", expression: "0 * * * *" },
      target: {
        type: "new-agent",
        config: { provider: "secondary", cwd: "/tmp/work", quotaPolicy: scheduleQuotaPolicy },
      },
    }),
  ).rejects.toThrow("Update the host");
  for (const quotaPolicy of [scheduleQuotaPolicy, null]) {
    await expect(
      client.scheduleUpdate({ id: "schedule", newAgentConfig: { quotaPolicy } }),
    ).rejects.toThrow("Update the host");
  }
  expect(mock.sent).toEqual([]);
});

test("a schedule's saved profile never reaches a Host without schedule profiles, even after a reconnect", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "schedule-profile-test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const profiled = {
    prompt: "Planned work",
    cadence: { type: "cron" as const, expression: "0 * * * *" },
    target: {
      type: "new-agent" as const,
      config: { provider: "claude", cwd: "/tmp/work", profileId: "shared-profile/claude/planner" },
    },
  };
  let connected = client.connect();
  mock.triggerOpen({ features: { scheduleProfileId: true } });
  await connected;
  const first = client.scheduleCreate(profiled).then(
    () => "created",
    () => "refused",
  );
  expect(JSON.parse(assertStr(mock.sent[0])).message.target.config.profileId).toBe(
    "shared-profile/claude/planner",
  );
  // The connection drops before an answer: the request fails and is never sent again.
  mock.triggerClose();
  expect(await first).toBe("refused");
  connected = client.connect();
  // While reconnecting, the next Host's capabilities are unknown.
  await expect(client.scheduleCreate(profiled)).rejects.toThrow("Update the host");
  mock.triggerOpen();
  await connected;
  await expect(client.scheduleCreate(profiled)).rejects.toThrow("Update the host");
  expect(mock.sent).toEqual([]);
});

test("estimated hourly policies cannot be silently stripped by older quota-aware hosts", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "estimated-quota-test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connected = client.connect();
  mock.triggerOpen({ features: { scheduleQuotaPolicy: true } });
  await connected;
  const quotaPolicy = {
    ...scheduleQuotaPolicy,
    estimatedHourly: { bucketId: "coding", windowId: "weekly", maxConsumedPoints: 10 },
  };
  await expect(
    client.scheduleCreate({
      prompt: "Protected work",
      cadence: { type: "cron", expression: "0 * * * *" },
      target: {
        type: "new-agent",
        config: { provider: "secondary", cwd: "/tmp/work", quotaPolicy },
      },
    }),
  ).rejects.toThrow("estimated hourly quota");
  await expect(
    client.scheduleUpdate({ id: "schedule", newAgentConfig: { quotaPolicy } }),
  ).rejects.toThrow("estimated hourly quota");
  expect(mock.sent).toEqual([]);
});

test.each([false, true])(
  "prepaid schedule authorization requires capability (supported: %s)",
  async (supported) => {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "prepaid-quota-test",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connected = client.connect();
    mock.triggerOpen({
      features: { scheduleQuotaPolicy: true, prepaidQuotaAuthorization: supported },
    });
    await connected;
    const quotaPolicy = {
      ...scheduleQuotaPolicy,
      prepaidAuthorization: {
        bucketId: "coding",
        windowId: "weekly",
        startsAt: "2026-09-14T08:00:00Z",
        expiresAt: "2026-09-15T00:00:00Z",
      },
    };
    const create = () =>
      client.scheduleCreate({
        prompt: "Prepaid work",
        cadence: { type: "cron", expression: "0 * * * *" },
        target: {
          type: "new-agent",
          config: { provider: "secondary", cwd: "/tmp/work", quotaPolicy },
        },
      });
    const update = () => client.scheduleUpdate({ id: "schedule", newAgentConfig: { quotaPolicy } });
    if (!supported) {
      await expect(create()).rejects.toThrow("prepaid quota authorization");
      await expect(update()).rejects.toThrow("prepaid quota authorization");
      expect(mock.sent).toEqual([]);
      return;
    }
    const creating = create();
    const created = JSON.parse(assertStr(mock.sent[0])).message;
    expect(created.target.config.quotaPolicy.prepaidAuthorization).toEqual(
      quotaPolicy.prepaidAuthorization,
    );
    mock.triggerMessage(
      wrapSessionMessage({
        type: "schedule/create/response",
        payload: {
          requestId: created.requestId,
          schedule: null,
          error: "synthetic refusal",
        },
      }),
    );
    await creating;
    const updating = update();
    const updated = JSON.parse(assertStr(mock.sent[1])).message;
    expect(updated.newAgentConfig.quotaPolicy.prepaidAuthorization).toEqual(
      quotaPolicy.prepaidAuthorization,
    );
    mock.triggerMessage(
      wrapSessionMessage({
        type: "schedule/update/response",
        payload: {
          requestId: updated.requestId,
          schedule: null,
          error: "synthetic refusal",
        },
      }),
    );
    await updating;
  },
);

test("schedule quota policies are preserved on a policy-aware host", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "quota-schedule-test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connected = client.connect();
  mock.triggerOpen({ features: { scheduleQuotaPolicy: true } });
  await connected;
  const pendingCreate = client.scheduleCreate({
    prompt: "Protected work",
    cadence: { type: "cron", expression: "0 * * * *" },
    target: {
      type: "new-agent",
      config: { provider: "secondary", cwd: "/tmp/work", quotaPolicy: scheduleQuotaPolicy },
    },
    runOnCreate: false,
  });
  const created = JSON.parse(assertStr(mock.sent[0])).message;
  expect(created.target.config.quotaPolicy).toEqual(scheduleQuotaPolicy);
  expect(created.runOnCreate).toBe(false);
  mock.triggerMessage(
    wrapSessionMessage({
      type: "schedule/create/response",
      payload: { requestId: created.requestId, schedule: null, error: "synthetic refusal" },
    }),
  );
  await pendingCreate;
  const pendingUpdate = client.scheduleUpdate({
    id: "schedule",
    newAgentConfig: { quotaPolicy: scheduleQuotaPolicy },
  });
  const updated = JSON.parse(assertStr(mock.sent[1])).message;
  expect(updated.newAgentConfig.quotaPolicy).toEqual(scheduleQuotaPolicy);
  mock.triggerMessage(
    wrapSessionMessage({
      type: "schedule/update/response",
      payload: { requestId: updated.requestId, schedule: null, error: "synthetic refusal" },
    }),
  );
  await pendingUpdate;
});

test.each([false, true])(
  "shared preferences require capability before any creation or config request (modern: %s)",
  async (modern) => {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "shared-preferences-test",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({ features: { creationLifecycle: modern } });
    await connecting;
    const config = { provider: "mock", cwd: "/tmp", profileId: "shared-workflow/mock/review" };
    await expect(client.createAgent({ config })).rejects.toThrow("Update the host");
    await expect(
      client.createWorkspace({ source: { kind: "directory", path: "/tmp" }, agent: { config } }),
    ).rejects.toThrow("Update the host");
    await expect(
      client.patchDaemonConfig({
        sharedProviderPreferences: {
          version: 1,
          revision: 1,
          providers: {},
          legacyProfiles: {},
        },
        expectedProviderPreferencesRevision: 1,
      }),
    ).rejects.toThrow("Update the host");
    await expect(
      client.patchDaemonConfig({
        installationResourceBindings: { terminalProfiles: [], metadataProviders: [] },
        expectedInstallationResourceRevision: "stale",
      }),
    ).rejects.toThrow("Update this environment before applying shared resource exclusions.");
    await expect(client.previewAgentSkillsSelection({ mode: "all" })).rejects.toThrow(
      "Update the daemon",
    );
    expect(mock.sent).toEqual([]);
  },
);

test.each([
  {
    status: "available",
    report: {
      status: "available",
      windows: [],
      balances: undefined,
      details: undefined,
      planLabel: undefined,
    },
  },
  { status: "error", report: { status: "error", error: "" } },
  {
    status: "unavailable",
    report: { status: "unavailable", problem: { kind: "no_quota", detail: "" } },
  },
] as const)(
  "maps released-host $status usage and filters report IDs",
  async ({ status, report }) => {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connected = client.connect();
    mock.triggerOpen({ features: { providerUsageList: true } });
    await connected;
    const result = client.listUsageReports({
      requestId: "legacy-usage",
      reportIds: ["claude"],
      forceRefresh: true,
    });
    expect(parseSentFrame(mock.sent[0])).toEqual({
      type: "provider.usage.list.request",
      requestId: "legacy-usage",
    });
    const provider = {
      providerId: "claude",
      displayName: "Claude",
      status,
      windows: [],
      planLabel: null,
      fetchedAt: null,
      error: null,
    };
    mock.triggerMessage(
      wrapSessionMessage({
        type: "provider.usage.list.response",
        payload: {
          requestId: "legacy-usage",
          fetchedAt: "2026-09-30T00:00:00.000Z",
          providers: [provider, { ...provider, providerId: "codex" }],
        },
      }),
    );
    expect(await result).toStrictEqual({
      requestId: "legacy-usage",
      reports: [
        {
          id: "claude",
          sourceId: "claude",
          sourceLabel: "Claude",
          icon: readFileSync(
            new URL("../../../plugins/claude-usage-source/icon.svg", import.meta.url),
            "utf8",
          ),
          account: {},
          fetchedAt: "2026-09-30T00:00:00.000Z",
          report,
        },
      ],
    });
  },
);

test.each([
  [undefined, false],
  [{}, false],
  [{ usageSources: false, providerUsageList: false }, false],
  [{ usageSources: true }, true],
  [{ providerUsageList: true }, true],
  [{ usageSources: true, providerUsageList: true }, true],
] as const)("usage support for features %j is %s", (features, expected) => {
  expect(supportsUsageReports(features)).toBe(expected);
});

test("uses modern usage RPC when both capabilities are advertised", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connected = client.connect();
  mock.triggerOpen({ features: { usageSources: true, providerUsageList: true } });
  await connected;
  const updates: unknown[] = [];
  const result = client.listUsageReports(
    {
      requestId: "modern-usage",
      reportIds: ["claude:work"],
      forceRefresh: true,
    },
    (report) => updates.push(report),
  );
  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "usage.list_reports.request",
    requestId: "modern-usage",
    reportIds: ["claude:work"],
    forceRefresh: true,
  });
  const payload = {
    requestId: "modern-usage",
    reports: [
      {
        id: "claude:work",
        sourceId: "claude",
        sourceLabel: "Claude",
        account: { label: "Work" },
        fetchedAt: "2026-09-30T00:00:00.000Z",
        report: { status: "available", windows: [] },
      },
    ],
  };
  const report = payload.reports[0];
  mock.triggerMessage(
    wrapSessionMessage({
      type: "usage.list_reports.update",
      payload: { requestId: "foreign", report },
    }),
  );
  expect(updates).toEqual([]);
  mock.triggerMessage(
    wrapSessionMessage({
      type: "usage.list_reports.update",
      payload: { requestId: payload.requestId, report },
    }),
  );
  expect(updates).toEqual([report]);
  mock.triggerMessage(
    wrapSessionMessage({
      type: "usage.list_reports.response",
      payload: { requestId: payload.requestId, error: null },
    }),
  );
  mock.triggerMessage(
    wrapSessionMessage({
      type: "usage.list_reports.update",
      payload: { requestId: payload.requestId, report },
    }),
  );
  expect(await result).toStrictEqual(payload);
  expect(updates).toEqual([report]);
});

test("rejects usage requests when the host has neither capability", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connected = client.connect();
  mock.triggerOpen({ features: {} });
  await connected;
  await expect(client.listUsageReports()).rejects.toThrow("Update the host to see usage.");
  expect(mock.sent).toEqual([]);
});

test("usage request timeout detaches its update listener", async () => {
  vi.useFakeTimers();
  try {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connected = client.connect();
    mock.triggerOpen({ features: { usageSources: true } });
    await connected;
    const updates: unknown[] = [];
    const result = client.listUsageReports({ requestId: "timeout-usage" }, (report) =>
      updates.push(report),
    );
    const rejected = expect(result).rejects.toThrow("Timeout waiting for message (60000ms)");
    await vi.advanceTimersByTimeAsync(60_001);
    await rejected;
    mock.triggerMessage(
      wrapSessionMessage({
        type: "usage.list_reports.update",
        payload: {
          requestId: "timeout-usage",
          report: {
            id: "source:late",
            account: {},
            sourceId: "source",
            sourceLabel: "Source",
            fetchedAt: "2026-01-01T00:00:00.000Z",
            report: { status: "available", windows: [] },
          },
        },
      }),
    );
    expect(updates).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test.each([false, true])(
  "agent provenance requires host support=%s while human sends remain compatible",
  async (supported) => {
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "provenance",
      transportFactory: () => transport.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const connecting = client.connect();
    transport.triggerOpen({ features: { agentMessageProvenance: supported } });
    await connecting;
    if (!supported) {
      await expect(
        client.sendAgentMessage("recipient", "review", { sourceAgentId: "server::sender" }),
      ).rejects.toThrow("Update the Paseo host");
      expect(transport.sent).toHaveLength(0);
    }
    const send = client.sendAgentMessage("recipient", "review", {
      messageId: "delivery",
      ...(supported ? { sourceAgentId: "server::sender" } : {}),
    });
    const request = parseSentFrame(transport.sent[0]);
    expect(request).toMatchObject({
      type: "send_agent_message_request",
      text: "review",
      messageId: "delivery",
    });
    expect(request.sourceAgentId).toBe(supported ? "server::sender" : undefined);
    transport.triggerMessage(
      wrapSessionMessage({
        type: "send_agent_message_response",
        payload: {
          requestId: request.requestId,
          agentId: "recipient",
          accepted: true,
          error: null,
        },
      }),
    );
    await send;
  },
);

test("measures an outbound message in UTF-8 bytes against the daemon's message limit", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "message_limit_unit_test",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;
  const mib = 1024 * 1024;

  // "é" is one UTF-16 unit but two UTF-8 bytes, so this text is ~98 MiB on the wire.
  void client.sendMessage("agent-1", "é".repeat(49 * mib)).catch(() => undefined);
  expect(mock.sent).toHaveLength(1);

  // ~60M characters is under the 100 MiB limit; ~120 MiB of UTF-8 is over it.
  await expect(client.sendMessage("agent-1", "é".repeat(60 * mib))).rejects.toThrow(
    "Message is too large to send (120.0 MiB). The limit is 100.0 MiB",
  );
  expect(mock.sent).toHaveLength(1);
  expect(client.getConnectionState().status).toBe("connected");
});

test("sends worktree target and autoArchive in create_agent_request", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const createPromise = client.createAgent({
    provider: "codex",
    cwd: "/tmp/project",
    worktree: {
      mode: "branch-off",
      newBranch: "agent-lifecycle-dispatch",
      base: "main",
    },
    autoArchive: true,
  });

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toEqual(
    expect.objectContaining({
      type: "create_agent_request",
      worktree: {
        mode: "branch-off",
        newBranch: "agent-lifecycle-dispatch",
        base: "main",
      },
      autoArchive: true,
    }),
  );

  mock.triggerMessage(
    wrapSessionMessage({
      type: "status",
      payload: {
        status: "agent_create_failed",
        requestId: request.requestId,
        error: "worktree auto archive sentinel",
      },
    }),
  );

  await expect(createPromise).rejects.toThrow("worktree auto archive sentinel");
});

test("ordinary lifecycle queues new calls, distinguishes submitted outcomes, and never resends lost requests", async () => {
  const transports = [createMockTransport(), createMockTransport(), createMockTransport()];
  let attempt = 0;
  const client = new DaemonClient({
    url: "ws://transport",
    clientId: "ordinary-lifecycle",
    reconnect: { enabled: false },
    transportFactory: () => transports[attempt++]!.transport,
  });
  clients.push(client);
  const first = transports[0]!;
  const connecting = client.connect();
  const initial = client.getDaemonConfig("initial").catch((error: unknown) => error);
  expect(first.sent).toEqual([]);
  first.triggerOpen();
  await connecting;
  expect(parseSentFrame(first.sent[0]).requestId).toBe("initial");
  first.triggerMessage(
    wrapSessionMessage({
      type: "rpc_error",
      payload: { requestId: "initial", error: "Denied", code: "access_denied" },
    }),
  );
  expect(await initial).toMatchObject({ code: "access_denied", serverId: "srv_test_1" });
  const submitted = client
    .patchDaemonConfig({ pluginsEnabled: false }, "submitted")
    .catch((error: unknown) => error);
  first.triggerClose({ code: 1001, reason: "physical loss" });
  const unknown = await submitted;
  expect(unknown).toBeInstanceOf(DaemonConnectionError);
  expect(unknown).toMatchObject({
    code: "DAEMON_CONNECTION_LOST",
    outcome: "unknown",
    serverId: "srv_test_1",
  });

  expect(() => client.ensureConnected()).not.toThrow();
  const second = transports[1]!;
  const neverSent = client
    .patchDaemonConfig({ pluginsEnabled: true }, "never-sent")
    .catch((error: unknown) => error);
  expect(second.sent).toEqual([]);
  second.triggerClose({ code: 1001, reason: "handshake lost" });
  const unavailable = await neverSent;
  expect(unavailable).toBeInstanceOf(DaemonConnectionError);
  expect(unavailable).toMatchObject({ code: "DAEMON_CONNECTION_LOST", serverId: "srv_test_1" });
  expect((unavailable as DaemonConnectionError).outcome).toBeUndefined();

  client.ensureConnected();
  const third = transports[2]!;
  const recovery = client.getDaemonConfig("recovery").catch((error: unknown) => error);
  expect(third.sent).toEqual([]);
  third.triggerOpen();
  expect(third.sent.map(parseSentFrame).map((frame) => frame.requestId)).toEqual(["recovery"]);
  third.triggerMessage(
    wrapSessionMessage({
      type: "rpc_error",
      payload: { requestId: "recovery", error: "Denied", code: "access_denied" },
    }),
  );
  expect(await recovery).toMatchObject({ code: "access_denied" });
});

test.each([false, true])(
  "synchronous send rejection leaves no unknown outcome after close (close during handoff: %s)",
  async (closeDuringSend) => {
    const first = createMockTransport();
    const second = createMockTransport();
    const rejected = Object.assign(new Error("Transport rejected this send"), {
      code: "resource_limit",
    });
    const originalSend = first.transport.send;
    first.transport.send = (data) => {
      if (typeof data === "string" && data.includes("set_daemon_config_request")) {
        if (closeDuringSend) first.triggerClose({ code: 1001, reason: "closed during send" });
        throw rejected;
      }
      originalSend(data);
    };
    let attempt = 0;
    const client = new DaemonClient({
      url: "ws://transport",
      clientId: "rejected-send",
      reconnect: { enabled: false },
      transportFactory: () => [first, second][attempt++]!.transport,
    });
    clients.push(client);
    const connected = client.connect();
    first.triggerOpen();
    await connected;
    await expect(client.patchDaemonConfig({ pluginsEnabled: false }, "rejected")).rejects.toBe(
      rejected,
    );
    first.triggerClose({ code: 1001, reason: "lost connection" });
    client.ensureConnected();
    const queued = client.getDaemonConfig("not-submitted").catch((error: unknown) => error);
    second.triggerClose({ code: 1001, reason: "lost handshake" });
    const failure = (await queued) as DaemonConnectionError;
    expect(failure).toBeInstanceOf(DaemonConnectionError);
    expect(failure.outcome).toBeUndefined();
    expect((rejected as Error & { outcome?: string }).outcome).toBeUndefined();
  },
);

test("synchronous send on a closing WebSocket rejects with DaemonConnectionError", async () => {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const ws = {
    readyState: 1,
    send: vi.fn(),
    close: vi.fn(),
    addEventListener: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(handler);
      listeners.set(event, set);
    }),
    removeEventListener: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      listeners.get(event)?.delete(handler);
    }),
  };
  const client = new DaemonClient({
    url: "ws://closing",
    clientId: "closing-send",
    reconnect: { enabled: false },
    webSocketFactory: () => ws,
  });
  clients.push(client);
  const connected = client.connect();
  for (const listener of listeners.get("open") ?? []) listener();
  for (const listener of listeners.get("message") ?? []) {
    listener({
      data: wrapSessionMessage({
        type: "status",
        payload: {
          status: "server_info",
          serverId: "srv_test",
          hostname: null,
          version: null,
          features: { daemonStatusRpc: true },
        },
      }),
    });
  }
  await connected;

  // Worker starts closing the socket before the WebSocket close event fires.
  ws.readyState = 2;
  const error = await client.getDaemonStatus().catch((err: unknown) => err);
  expect(error).toBeInstanceOf(DaemonConnectionError);
  expect((error as DaemonConnectionError).code).toBe("DAEMON_CONNECTION_LOST");
  expect((error as DaemonConnectionError).outcome).toBeUndefined();
  expect((error as DaemonConnectionError).cause).toBeInstanceOf(Error);
  expect(((error as DaemonConnectionError).cause as Error).message).toBe(
    "WebSocket not open (readyState=2)",
  );
});

test("initial acquisition preserves structured transport failures and ordinary offline errors retain their cause", async () => {
  const transport = createMockTransport();
  const failure = Object.assign(new Error("Destination identity changed"), {
    code: "server_id_mismatch",
    serverId: "srv_expected",
  });
  const client = new DaemonClient({
    url: "ws://transport",
    clientId: "structured-acquisition",
    reconnect: { enabled: false },
    transportFactory: () => transport.transport,
  });
  clients.push(client);
  const connecting = client.connect();
  const rejected = expect(connecting).rejects.toBe(failure);
  transport.triggerError(failure);
  await rejected;
  await expect(client.getDaemonConfig()).rejects.toMatchObject({
    code: "DAEMON_CONNECTION_LOST",
    cause: failure,
  });
});

// ---------------------------------------------------------------------------
// Relay endpoint security through the real secure channel
// ---------------------------------------------------------------------------

import {
  createDaemonChannel,
  exportPublicKey,
  generateKeyPair,
  openDaemonSecureChannel,
  type SecureChannel,
  type Transport as RelayWire,
} from "@getpaseo/relay/e2ee";

/**
 * An in-memory socket pair: the client side is a DaemonTransport, the daemon
 * side is the relay Transport the daemon's secure channel runs over. Frames
 * are delivered asynchronously like a real socket, and a close from either
 * side reaches the other with its code, as the browser WebSocket does.
 */
function createRelayLink(options?: { toDaemon?: (text: string) => string }) {
  const clientOpen = new Set<() => void>();
  const clientClose = new Set<(event?: unknown) => void>();
  const clientError = new Set<(event?: unknown) => void>();
  const clientMessage = new Set<(data: unknown, isBinary: boolean) => void>();
  let closed = false;
  const wire: RelayWire = {
    send: (data) => {
      if (closed) throw new Error("socket closed");
      const isBinary = typeof data !== "string";
      setTimeout(() => {
        for (const handler of clientMessage) handler(data, isBinary);
      }, 0);
    },
    close: (code = 1005, reason = "") => shutdown(code, reason),
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  const shutdown = (code: number, reason: string) => {
    if (closed) return;
    closed = true;
    setTimeout(() => {
      wire.onclose?.(code, reason);
      for (const handler of clientClose) handler({ code, reason });
    }, 0);
  };
  const transport: DaemonTransport = {
    send: (data) => {
      if (closed) throw new Error("socket closed");
      if (typeof data === "string") {
        const text = options?.toDaemon ? options.toDaemon(data) : data;
        setTimeout(() => wire.onmessage?.({ data: text, isBinary: false }), 0);
        return;
      }
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
      const copy = bytes.slice().buffer as ArrayBuffer;
      setTimeout(() => wire.onmessage?.({ data: copy, isBinary: true }), 0);
    },
    close: (code = 1005, reason = "") => shutdown(code, reason),
    onOpen: (handler) => {
      clientOpen.add(handler);
      return () => clientOpen.delete(handler);
    },
    onClose: (handler) => {
      clientClose.add(handler);
      return () => clientClose.delete(handler);
    },
    onError: (handler) => {
      clientError.add(handler);
      return () => clientError.delete(handler);
    },
    onMessage: (handler) => {
      clientMessage.add(handler);
      return () => clientMessage.delete(handler);
    },
  };
  return {
    transport,
    wire,
    open: () => {
      for (const handler of clientOpen) handler();
    },
    isClosed: () => closed,
  };
}

function serverInfoFrame(features: Record<string, boolean>): string {
  return wrapSessionMessage({
    type: "status",
    payload: {
      status: "server_info",
      serverId: "srv_test",
      hostname: null,
      version: null,
      features,
    },
  });
}

/** Opens the daemon side of a link and answers the application hello with the daemon's feature flags. */
function serveProtectedDaemon(
  link: ReturnType<typeof createRelayLink>,
  keys: ReturnType<typeof generateKeyPair>,
  features: Record<string, boolean>,
  received: unknown[] = [],
): void {
  let channel: SecureChannel | null = null;
  const pendingAnswers: string[] = [];
  const opened = openDaemonSecureChannel(link.wire, {
    daemonKeyPair: keys,
    events: {
      onmessage: (data) => {
        received.push(data);
        if (typeof data !== "string") return;
        const frame = JSON.parse(data) as { type?: string };
        if (frame.type !== "hello") return;
        const answer = serverInfoFrame(features);
        if (channel) void channel.send(answer);
        else pendingAnswers.push(answer);
      },
    },
  });
  void (async () => {
    try {
      channel = await opened;
      for (const answer of pendingAnswers.splice(0)) void channel.send(answer);
    } catch {
      // the test asserts on the client side
    }
  })();
}

test("connects in legacy mode to a daemon that only speaks the legacy construction", async () => {
  const keys = generateKeyPair();
  const modes: string[] = [];
  const client = new DaemonClient({
    url: "ws://relay.test/ws?role=client&serverId=srv_test&v=2",
    clientId: "clsk_security_legacy_daemon",
    e2ee: {
      enabled: true,
      daemonPublicKeyB64: exportPublicKey(keys.publicKey),
      onSecurityMode: (mode) => modes.push(mode),
    },
    reconnect: { enabled: false },
    transportFactory: () => {
      const link = createRelayLink();
      const opened = createDaemonChannel(link.wire, keys, {
        onmessage: (data) => {
          if (typeof data !== "string") return;
          if ((JSON.parse(data) as { type?: string }).type !== "hello") return;
          void opened.then((ch) => ch.send(serverInfoFrame({ ownedSubscriptions: true })));
        },
      });
      void opened.catch(() => {});
      setTimeout(() => link.open(), 0);
      return link.transport;
    },
  });
  clients.push(client);

  await client.connect();
  expect(client.getConnectionState().status).toBe("connected");
  expect(modes).toEqual(["legacy"]);
});

test("refuses legacy endpoint security on reconnect once the daemon negotiated protected", async () => {
  const keys = generateKeyPair();
  const modes: string[] = [];
  const links: ReturnType<typeof createRelayLink>[] = [];
  const legacyReceived: unknown[] = [];
  const client = new DaemonClient({
    url: "ws://relay.test/ws?role=client&serverId=srv_test&v=2",
    clientId: "clsk_security_latch",
    e2ee: {
      enabled: true,
      daemonPublicKeyB64: exportPublicKey(keys.publicKey),
      onSecurityMode: (mode) => modes.push(mode),
    },
    reconnect: { enabled: true, baseDelayMs: 1, maxDelayMs: 1 },
    transportFactory: () => {
      const link = createRelayLink();
      links.push(link);
      if (links.length === 1) {
        serveProtectedDaemon(link, keys, { relayProtectedSecurity: true });
      } else {
        // A daemon that only speaks the legacy construction (older release).
        void createDaemonChannel(link.wire, keys, {
          onmessage: (data) => legacyReceived.push(data),
        }).catch(() => {});
      }
      setTimeout(() => link.open(), 0);
      return link.transport;
    },
  });
  clients.push(client);

  await client.connect();
  expect(client.getConnectionState().status).toBe("connected");
  expect(modes).toEqual(["protected"]);

  // The relay drops the session; the client reconnects to a legacy-only daemon.
  links[0].wire.close(1012, "Server disconnected");
  await vi.waitFor(() => expect(links).toHaveLength(2));
  await vi.waitFor(() => expect(links[1].isClosed()).toBe(true));
  await vi.waitFor(() => expect(client.getConnectionState().status).toBe("disconnected"));
  await new Promise((resolve) => setTimeout(resolve, 20));

  expect(links).toHaveLength(2);
  expect(modes).toEqual(["protected"]);
  expect(legacyReceived).toEqual([]);
  expect(client.lastError).toContain(
    "Endpoint security handshake failed: daemon offered only legacy endpoint security",
  );
});

test("closes before admission when a protected-capable daemon is reached in legacy mode", async () => {
  const keys = generateKeyPair();
  const daemonReceived: unknown[] = [];
  let attempts = 0;
  const client = new DaemonClient({
    url: "ws://relay.test/ws?role=client&serverId=srv_test&v=2",
    clientId: "clsk_security_downgrade",
    e2ee: { enabled: true, daemonPublicKeyB64: exportPublicKey(keys.publicKey) },
    reconnect: { enabled: true, baseDelayMs: 1, maxDelayMs: 1 },
    transportFactory: () => {
      attempts += 1;
      // A relay in the middle strips the protected offer from the client hello.
      const link = createRelayLink({
        toDaemon: (text) => {
          if (!text.startsWith("{")) return text;
          const parsed = JSON.parse(text) as Record<string, unknown>;
          if (parsed.type !== "e2ee_hello") return text;
          const { protected: _dropped, ...legacyHello } = parsed;
          return JSON.stringify(legacyHello);
        },
      });
      serveProtectedDaemon(link, keys, { relayProtectedSecurity: true }, daemonReceived);
      setTimeout(() => link.open(), 0);
      return link.transport;
    },
  });
  clients.push(client);

  const connecting = client.connect();
  void connecting.catch(() => {});
  const queued = client.ping({ timeoutMs: 10_000 });
  void queued.catch(() => {});

  await expect(connecting).rejects.toThrow(
    "Endpoint security handshake failed: daemon requires protected endpoint security",
  );
  await expect(queued).rejects.toThrow();
  await new Promise((resolve) => setTimeout(resolve, 20));

  expect(attempts).toBe(1);
  expect(client.getConnectionState().status).toBe("disconnected");
  // Only the application hello reached the daemon; the queued command never did.
  expect(daemonReceived).toHaveLength(1);
  expect(JSON.parse(daemonReceived[0] as string)).toMatchObject({ type: "hello" });
});

test.each([
  { chunked: false, transportChunked: false },
  { chunked: true, transportChunked: false },
  { chunked: false, transportChunked: true },
  { chunked: true, transportChunked: true },
])(
  "default terminal observation requests ANSI replay (replay=$chunked, transport=$transportChunked)",
  async ({ chunked, transportChunked }) => {
    const transport = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_unit_test",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => transport.transport,
    });
    clients.push(client);
    const connecting = client.connect();
    transport.triggerOpen({
      preserveSent: true,
      features: {
        ownedSubscriptions: true,
        "terminal-restore-modes": true,
        binaryChunkingV1: transportChunked,
      },
    });
    await connecting;
    const hello = JSON.parse(transport.sent[0] as string);
    expect(hello.capabilities[CLIENT_CAPS.terminalChunkedReplay]).toBe(true);
    expect(hello.capabilities[CLIENT_CAPS.binaryChunkingV1]).toBe(true);
    const wire: Uint8Array[] = [];
    const sender = new ChunkedTransport({
      frameBytes: 17,
      send: (frame) => {
        if (typeof frame === "string") throw new Error("Expected binary terminal frame");
        wire.push(frame);
        transport.triggerMessage(frame);
      },
      deliver: () => {},
    });
    sender.enabled = transportChunked;
    const events: import("./terminal-stream-router").TerminalStreamEvent[] = [];
    const observation = client.observeTerminal("default-terminal", (event) => events.push(event));
    await vi.waitFor(() =>
      expect(parseSentFrame(transport.sent.at(-1)).type).toBe("subscribe_terminal_request"),
    );
    const request = parseSentFrame(transport.sent.at(-1));
    expect(request.restore).toEqual({ mode: "full-snapshot" });
    transport.triggerMessage(
      wrapSessionMessage({
        type: "subscribe_terminal_response",
        payload: {
          terminalId: "default-terminal",
          requestId: request.requestId,
          subscriptionId: "default-subscription",
          slot: 2,
          error: null,
        },
      }),
    );
    await observation.ready;
    const data = new TextEncoder().encode("\x1b[31mretained 界🙂\x1b[0m");
    const metadata = { rows: 24, cols: 80, retainedHistoryLines: 1000 };
    if (chunked) {
      await sender.send(
        encodeTerminalStreamFrame({
          opcode: TerminalStreamOpcode.ReplayBegin,
          slot: 2,
          payload: JSON.stringify(metadata),
        }),
      );
      await sender.send(
        encodeTerminalStreamFrame({
          opcode: TerminalStreamOpcode.ReplayData,
          slot: 2,
          payload: data,
        }),
      );
      await sender.send(
        encodeTerminalStreamFrame({ opcode: TerminalStreamOpcode.ReplayEnd, slot: 2 }),
      );
    } else {
      // An ANSI-era host selects its existing Restore path for this explicit request.
      await sender.send(
        encodeTerminalStreamFrame({ opcode: TerminalStreamOpcode.Restore, slot: 2, payload: data }),
      );
    }
    if (transportChunked) {
      expect(wire.length).toBeGreaterThan(chunked ? 3 : 1);
      expect(wire.some((frame) => frame[0] === 0x31)).toBe(true);
      expect(wire.every((frame) => frame.length <= 17)).toBe(true);
    } else {
      expect(wire.map((frame) => frame[0])).toEqual(chunked ? [6, 7, 8] : [5]);
    }
    expect(events).toEqual([
      {
        terminalId: "default-terminal",
        subscriptionId: "default-subscription",
        type: "replay",
        replay: chunked ? { type: "begin", ...metadata } : { type: "begin" },
      },
      {
        terminalId: "default-terminal",
        subscriptionId: "default-subscription",
        type: "replay",
        replay: { type: "data", data },
      },
      {
        terminalId: "default-terminal",
        subscriptionId: "default-subscription",
        type: "replay",
        replay: { type: "end" },
      },
    ]);
    const live = new TextEncoder().encode("live after replay 界🙂");
    await sender.send(
      encodeTerminalStreamFrame({ opcode: TerminalStreamOpcode.Output, slot: 2, payload: live }),
    );
    expect(events.at(-1)).toEqual({
      terminalId: "default-terminal",
      subscriptionId: "default-subscription",
      type: "output",
      data: live,
    });
  },
);

test("uses the frame budget selected by an asynchronously opened transport", async () => {
  const mock = createMockTransport();
  mock.transport.maxFrameBytes = 1024;
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "dynamic-budget",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  mock.transport.maxFrameBytes = 16;
  mock.triggerOpen({ features: { binaryChunkingV1: true } });
  await connecting;
  client.sendHostFrame("route", new Uint8Array(100));
  await vi.waitFor(() => expect(mock.sent.length).toBeGreaterThan(1));
  expect(mock.sent.every((frame) => typeof frame !== "string" && frame.byteLength <= 16)).toBe(
    true,
  );
});

test.each([false, true])("routed sends wait for origin drain (binary=%s)", async (binary) => {
  const mock = createMockTransport();
  let drain!: () => void;
  let blocked = false;
  const send = mock.transport.send;
  mock.transport.send = (frame) => {
    send(frame);
    if (blocked)
      return new Promise<void>((resolve) => {
        drain = resolve;
      });
  };
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "routed-drain",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen({ features: { binaryChunkingV1: true } });
  await connecting;
  blocked = true;
  let finished = false;
  const write = Promise.resolve(
    client.sendHostFrame("route", binary ? new Uint8Array([1]) : "hello"),
  ).then(() => {
    finished = true;
    return undefined;
  });
  await Promise.resolve();
  expect(finished).toBe(false);
  drain();
  await write;
  expect(finished).toBe(true);
});

test("a queued admission failure rejects its RPC without closing the client", async () => {
  const mock = createMockTransport();
  const send = mock.transport.send;
  let block = false;
  let drain!: () => void;
  mock.transport.send = (frame) => {
    if (!block) return send(frame);
    if (typeof frame !== "string")
      return new Promise<void>((resolve) => {
        drain = resolve;
      });
    throw new Error("capacity");
  };
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "queued-admission",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen();
  await connecting;
  block = true;
  const first = client.sendHostFrame("route", new Uint8Array([1]));
  const ping = client.ping({ timeoutMs: 1000 });
  void ping.catch(() => {});
  drain();
  await first;
  await expect(ping).rejects.toThrow("capacity");
  expect(client.isConnected).toBe(true);
});

test("RPC deadlines remain active while a preceding frame waits for drain", async () => {
  const mock = createMockTransport();
  const send = mock.transport.send;
  let blocked = false;
  let drain!: () => void;
  mock.transport.send = (frame) => {
    if (!blocked) return send(frame);
    if (typeof frame !== "string")
      return new Promise<void>((resolve) => {
        drain = resolve;
      });
  };
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "drain-deadline",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen();
  await connecting;
  blocked = true;
  const first = client.sendHostFrame("route", new Uint8Array([1]));
  try {
    await expect(client.ping({ timeoutMs: 20 })).rejects.toThrow("Timeout waiting for message");
    expect(client.isConnected).toBe(true);
  } finally {
    drain();
    await first;
  }
});

test.each([false, true])(
  "event listener errors do not close the transport (chunked=%s)",
  async (chunked) => {
    const mock = createMockTransport();
    const closed = vi.fn();
    mock.transport.close = closed;
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "listener-error",
      transportFactory: () => mock.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({ features: { binaryChunkingV1: chunked } });
    await connecting;
    const unsubscribe = client.subscribe(() => {
      throw new Error("listener failed");
    });
    const text = wrapSessionMessage({
      type: "agent_deleted",
      payload: { agentId: "agent-test", requestId: "listener-test" },
    });
    const payload = new TextEncoder().encode(text);
    const frame = chunked ? new Uint8Array([0x31, 1, 0, 3, ...payload]) : text;
    expect(() => mock.triggerMessage(frame)).toThrow("listener failed");
    expect(closed).not.toHaveBeenCalled();
    unsubscribe();
    const events: string[] = [];
    client.subscribe((event) => {
      events.push(event.type);
    });
    mock.triggerMessage(frame);
    expect(events).toEqual(["agent_deleted"]);
    await client.sendHostFrame("route", "still connected");
    expect(client.isConnected).toBe(true);
  },
);

test("malformed chunk metadata still closes the client transport", async () => {
  const mock = createMockTransport();
  const closed = vi.fn();
  mock.transport.close = closed;
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "malformed-chunk",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen({ features: { binaryChunkingV1: true } });
  await connecting;
  mock.triggerMessage(new Uint8Array([0x31, 2, 0, 3, 65]));
  expect(closed).toHaveBeenCalledWith(4003, "Invalid chunked transport");
});

test.each([FileTransferOpcode.FileBegin, FileTransferOpcode.FileChunk, FileTransferOpcode.FileEnd])(
  "upload stops at a queued pre-write rejection (opcode=%s)",
  async (opcode) => {
    const mock = createMockTransport();
    const send = mock.transport.send;
    let drain!: () => void;
    let blocked = false;
    const attempts: number[] = [];
    mock.transport.send = (frame) => {
      if (typeof frame !== "string") {
        const decoded = decodeFileTransferFrame(assertUint8Array(frame));
        if (decoded) {
          attempts.push(decoded.opcode);
          if (decoded.opcode === opcode) throw new Error("upload capacity");
        } else if (blocked)
          return new Promise<void>((resolve) => {
            drain = resolve;
          });
      }
      return send(frame);
    };
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "upload-admission",
      transportFactory: () => mock.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen();
    await connecting;
    blocked = true;
    const first = client.sendHostFrame("route", new Uint8Array([1]));
    const upload = client.uploadFile({
      fileName: "file.bin",
      mimeType: "application/octet-stream",
      bytes: new Uint8Array([1, 2]),
      chunkSize: 1,
    });
    let rejected: unknown;
    void upload.catch((error) => {
      rejected = error;
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    drain();
    await first;
    await vi.waitFor(() => expect(rejected).toMatchObject({ message: "upload capacity" }), {
      timeout: 500,
    });
    expect(attempts.at(-1)).toBe(opcode);
    expect(client.isConnected).toBe(true);
  },
);

test.each(["latency", "dictation start", "dictation finish"])(
  "queued control send rejection reaches its caller (%s)",
  async (operation) => {
    const mock = createMockTransport();
    const send = mock.transport.send;
    let blocked = false;
    let drain!: () => void;
    mock.transport.send = (frame) => {
      if (!blocked) return send(frame);
      if (typeof frame !== "string")
        return new Promise<void>((resolve) => {
          drain = resolve;
        });
      throw new Error("control capacity");
    };
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "control-admission",
      transportFactory: () => mock.transport,
      reconnect: { enabled: false },
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen();
    await connecting;
    blocked = true;
    const first = client.sendHostFrame("route", new Uint8Array([1]));
    let result: Promise<unknown>;
    if (operation === "latency") result = client.measureLatency({ timeoutMs: 1000 });
    else if (operation === "dictation start")
      result = client.startDictationStream("dictation", "pcm");
    else result = client.finishDictationStream("dictation", 0);
    const rejected = expect(result).rejects.toThrow("control capacity");
    drain();
    await first;
    await rejected;
    expect(client.isConnected).toBe(true);
  },
);

test("routed channels inherit an origin without drain support", async () => {
  const { createHostChannelTransport } = await import("./hosts/index.js");
  const mock = createMockTransport();
  mock.transport.supportsDrain = false;
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "unpaced-route",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen();
  await connecting;
  const route = createHostChannelTransport(
    client,
    "srv_destination",
    "scope",
    "route",
  )({ url: "ws://route" });
  expect(route.supportsDrain).toBe(false);
  route.close();
});

test("skill selection preview sends a read-only request and returns the proposed removal list", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "skill-preview",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen({ features: { skillSelectionPreview: true } });
  await connecting;
  const selection = { mode: "custom", skills: [] } as const;
  const pending = client.previewAgentSkillsSelection({ mode: "custom", skills: [] });
  const request = z
    .object({
      message: z.object({
        type: z.literal("agent.skills.save_selection.request"),
        requestId: z.string(),
        preview: z.literal(true),
      }),
    })
    .parse(JSON.parse(assertStr(mock.sent[0])));
  expect(mock.sent).toHaveLength(1);
  const result = {
    state: "drift",
    available: ["paseo"],
    installed: ["paseo"],
    ops: [{ kind: "delete", name: "paseo" }],
    selection,
    confirmationRequired: { removals: ["paseo"] },
  };
  mock.triggerMessage(
    wrapSessionMessage({
      type: "agent.skills.save_selection.response",
      payload: { requestId: request.message.requestId, ...result },
    }),
  );
  await expect(pending).resolves.toEqual({ requestId: request.message.requestId, ...result });
});

test.each([false, true])(
  "directory bindings require capability and retain their expected path (%s)",
  async (supported) => {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "directory-binding",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({ features: { pluginDirectoryBindings: supported } });
    await connecting;
    const input = { id: "local", path: "/new/path", expectedPath: "/old/path", enabled: false };
    if (!supported) {
      const sent = mock.sent.length;
      await expect(client.bindDirectoryPlugin(input)).rejects.toThrow("Update the daemon");
      expect(mock.sent.length).toBe(sent);
      return;
    }
    const saving = client.bindDirectoryPlugin(input);
    const request = parseSentFrame(mock.sent.at(-1));
    expect(request).toEqual({
      type: "plugin.directory.install.request",
      requestId: expect.any(String),
      id: input.id,
      path: input.path,
      binding: { expectedPath: input.expectedPath, enabled: false },
    });
    mock.triggerMessage(
      wrapSessionMessage({
        type: "plugin.directory.install.response",
        payload: {
          requestId: request.requestId,
          plugin: { id: input.id, path: input.path, enabled: false, status: "disabled" },
        },
      }),
    );
    await expect(saving).resolves.toMatchObject({ id: input.id, path: input.path, enabled: false });
  },
);

test("skill package transfers refuse older environments before sending a request", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "skill-transfer",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen({ features: { skillLibrary: true } });
  await connecting;
  const sent = mock.sent.length;
  await expect(client.readSkillLibrary({ kind: "package", id: "personal" })).rejects.toThrow(
    "Update this environment",
  );
  await expect(
    client.changeSkillLibrary({
      kind: "preview_import",
      package: {
        name: "personal",
        sha256: "a".repeat(64),
        source: null,
        files: [{ path: "SKILL.md", content: "", executable: false }],
      },
    }),
  ).rejects.toThrow("Update this environment");
  expect(mock.sent.length).toBe(sent);
});

test("canonical profile launches require account-independent profile support", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "canonical-profile-test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen({ features: { sharedProviderPreferences: true } });
  await connecting;
  const config = { provider: "mock", cwd: "/tmp", profileId: "shared-profile/mock/review" };
  await expect(client.createAgent({ config })).rejects.toThrow("account-independent profiles");
  await expect(
    client.createWorkspace({ source: { kind: "directory", path: "/tmp" }, agent: { config } }),
  ).rejects.toThrow("account-independent profiles");
  expect(mock.sent).toEqual([]);
});

test("bootstrap review stays unavailable on older daemons without sending requests", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "bootstrap-client",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen({ features: {} });
  await connecting;
  await expect(client.listCoordinatorBootstrapRequests()).rejects.toThrow("unavailable");
  await expect(
    client.decideCoordinatorBootstrap(
      {
        id: "00000000-0000-4000-8000-000000000001",
        revision: "00000000-0000-4000-8000-000000000002",
        planSha256: "a".repeat(64),
        decision: "approve",
      },
      "fixture-password",
    ),
  ).rejects.toThrow("unavailable");
  expect(mock.sent).toEqual([]);
});

test.each([false, true])(
  "bootstrap review negotiates configuration support (%s) without replay or proof logging",
  async (supported) => {
    const mock = createMockTransport();
    const logger = createMockLogger();
    const trace = createTraceRecorder();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "bootstrap-client",
      logger,
      trace: trace.trace,
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({
      features: {
        coordinatorBootstrapReview: true,
        ...(supported
          ? {
              coordinatorBootstrapFactoryAdoption: true,
              coordinatorBootstrapCompatibleRecovery: true,
              coordinatorBootstrapPreviewMonitor: true,
            }
          : {}),
      },
    });
    await connecting;
    const listing = client.listCoordinatorBootstrapRequests();
    const listed = parseSentFrame(mock.sent[0]);
    expect(listed.factoryRuntimeAdoption).toBe(supported ? true : undefined);
    expect(listed.compatibleRecovery).toBe(supported ? true : undefined);
    expect(listed.previewMonitor).toBe(supported ? true : undefined);
    mock.triggerMessage(
      wrapSessionMessage({
        type: "installation.bootstrap.list_requests.response",
        payload: { requestId: listed.requestId, requests: [], error: null },
      }),
    );
    await expect(listing).resolves.toEqual([]);
    const preparing = client.prepareCoordinatorBootstrap(bootstrapMonitorPreparation());
    const prepared = parseSentFrame(mock.sent[1]);
    expect(prepared.previewMonitor).toBe(supported ? true : undefined);
    mock.triggerMessage(
      wrapSessionMessage({
        type: "installation.bootstrap.prepare.response",
        payload: { requestId: prepared.requestId, requests: [], error: null },
      }),
    );
    await expect(preparing).resolves.toEqual([]);
    const input = {
      id: "00000000-0000-4000-8000-000000000001",
      revision: "00000000-0000-4000-8000-000000000002",
      planSha256: "a".repeat(64),
      decision: "approve" as const,
    };
    const decision = client.decideCoordinatorBootstrap(input, "fixture-owner-proof");
    const sent = parseSentFrame(mock.sent[2]);
    expect(sent).toEqual({
      type: "installation.bootstrap.decide.request",
      requestId: expect.any(String),
      input,
      ownerPassword: "fixture-owner-proof",
      ...(supported
        ? { factoryRuntimeAdoption: true, compatibleRecovery: true, previewMonitor: true }
        : {}),
    });
    const rejected = expect(decision).rejects.toThrow();
    mock.triggerClose({ code: 1006 });
    await rejected;
    const reconnected = client.connect();
    mock.triggerOpen({
      features: {
        coordinatorBootstrapReview: true,
        ...(supported
          ? {
              coordinatorBootstrapFactoryAdoption: true,
              coordinatorBootstrapCompatibleRecovery: true,
              coordinatorBootstrapPreviewMonitor: true,
            }
          : {}),
      },
    });
    await reconnected;
    expect(mock.sent).toEqual([]);
    expect(
      JSON.stringify([
        logger.debug.mock.calls,
        logger.info.mock.calls,
        logger.warn.mock.calls,
        logger.error.mock.calls,
        trace.records,
      ]),
    ).not.toContain("fixture-owner-proof");
  },
);

test("blocked checklist writes never reach an older daemon", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "blocked-checklist-test",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connected = client.connect();
  mock.triggerOpen({ features: { agentChecklistMutations: true } });
  await connected;
  await expect(
    client.mutateAgentChecklist("agent", { operation: "update", id: "task", status: "blocked" }),
  ).rejects.toThrow("Update the daemon before using blocked");
  await expect(
    client.mutateAgentChecklist("agent", {
      operation: "delete",
      id: "task",
      expectedTask: { id: "task", text: "Waiting", status: "blocked", completed: false },
    }),
  ).rejects.toThrow("Update the daemon before using blocked");
  expect(mock.sent).toEqual([]);
  const wakeCondition = { kind: "deadline", at: "2026-11-18T20:00:00Z" } as const;
  for (const condition of [wakeCondition, null]) {
    await expect(
      client.mutateAgentChecklist("agent", {
        operation: "create",
        text: "Wait",
        wakeCondition: condition,
      }),
    ).rejects.toThrow("Update the daemon before using checklist wake conditions");
    await expect(
      client.mutateAgentChecklist("agent", {
        operation: "update",
        id: "task",
        wakeCondition: condition,
      }),
    ).rejects.toThrow("Update the daemon before using checklist wake conditions");
  }
  for (const operation of ["update", "delete"] as const) {
    await expect(
      client.mutateAgentChecklist("agent", {
        operation,
        id: "task",
        expectedTask: { text: "Wait", completed: false, wakeCondition },
      }),
    ).rejects.toThrow("Update the daemon before using checklist wake conditions");
  }
  expect(mock.sent).toEqual([]);
  const ordinary = client.mutateAgentChecklist("agent", {
    operation: "update",
    id: "task",
    text: "Rename",
  });
  const request = parseSentFrame(mock.sent[0]);
  expect(request).toMatchObject({
    type: "agent.checklist.mutate.request",
    mutation: {
      operation: "update",
      id: "task",
      text: "Rename",
    },
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "agent.checklist.mutate.response",
      payload: {
        requestId: request.requestId,
        agentId: "agent",
        tasks: [],
        error: null,
      },
    }),
  );
  await expect(ordinary).resolves.toEqual([]);
  mock.triggerOpen({ features: { agentChecklistMutations: true, checklistWakeConditions: true } });
  const supported = client.mutateAgentChecklist("agent", {
    operation: "update",
    id: "task",
    wakeCondition,
  });
  const supportedRequest = parseSentFrame(mock.sent[0]);
  expect(supportedRequest).toMatchObject({ mutation: { wakeCondition } });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "agent.checklist.mutate.response",
      payload: {
        requestId: supportedRequest.requestId,
        agentId: "agent",
        tasks: [],
        error: null,
      },
    }),
  );
  await expect(supported).resolves.toEqual([]);
});

test("guarded workspace recovery sends nothing without capability or matching host", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://localhost:6767/ws",
    clientId: "guarded-recovery",
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connection = client.connect();
  mock.triggerOpen({ features: { workspaceRecovery: true } });
  await connection;
  const guard = {
    action: "unarchive" as const,
    serverId: "srv_test_1",
    projectId: "project",
    cwd: "/cwd",
    kind: "directory" as const,
    archivedAt: "archived",
    updatedAt: "updated",
    recordHash: "a".repeat(64),
  };
  await expect(client.restoreWorkspace("workspace", "request", guard)).rejects.toThrow(
    "Update the host",
  );
  expect(mock.sent).toHaveLength(0);
  const legacy = client.restoreWorkspace("workspace", "legacy-old-host");
  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "workspace.recovery.restore.request",
    workspaceId: "workspace",
    requestId: "legacy-old-host",
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "workspace.recovery.restore.response",
      payload: {
        requestId: "legacy-old-host",
        workspaceId: "workspace",
        accepted: true,
        error: null,
      },
    }),
  );
  await legacy;
  mock.triggerOpen({ features: { workspaceRecoveryGuard: true } });
  await expect(client.restoreWorkspace("workspace", "request", guard)).rejects.toThrow(
    "host identity changed",
  );
  expect(mock.sent).toHaveLength(0);
});

test("guarded workspace recovery transmits exact guard while legacy requests remain unchanged", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://localhost:6767/ws",
    clientId: "guarded-recovery-supported",
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connection = client.connect();
  mock.triggerOpen({ features: { workspaceRecoveryGuard: true } });
  await connection;
  const guard = {
    action: "unarchive" as const,
    serverId: "srv_test_1",
    projectId: "project",
    cwd: "/cwd",
    kind: "directory" as const,
    archivedAt: "archived",
    updatedAt: "updated",
    recordHash: "a".repeat(64),
  };
  const guarded = client.restoreWorkspace("workspace", "guarded", guard);
  expect(parseSentFrame(mock.sent[0])).toEqual({
    type: "workspace.recovery.restore.request",
    workspaceId: "workspace",
    requestId: "guarded",
    guard,
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "workspace.recovery.restore.response",
      payload: { requestId: "guarded", workspaceId: "workspace", accepted: true, error: null },
    }),
  );
  await guarded;
  const legacy = client.restoreWorkspace("workspace", "legacy");
  expect(parseSentFrame(mock.sent[1])).toEqual({
    type: "workspace.recovery.restore.request",
    workspaceId: "workspace",
    requestId: "legacy",
  });
  mock.triggerMessage(
    wrapSessionMessage({
      type: "workspace.recovery.restore.response",
      payload: { requestId: "legacy", workspaceId: "workspace", accepted: true, error: null },
    }),
  );
  await legacy;
});

test("rejects project-bound workspace creation before sending to an older daemon", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "workspace-membership",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connected = client.connect();
  mock.triggerOpen({ features: { workspaceProjectMembership: true, creationLifecycle: true } });
  await connected;
  await expect(
    client.createWorkspace({
      source: { kind: "directory", path: "/host/repo" },
      projectMembership: { key: "intended", name: "Intended" },
    }),
  ).rejects.toThrow("Update this environment");
  expect(mock.sent).toEqual([]);
});

function bootstrapMonitorPreparation(change?: "enable" | "remove") {
  const file = { path: "/protected/file", sha256: "a".repeat(64) };
  const release = {
    sourceCommit: "b".repeat(40),
    directory: "/protected/release",
    artifactSha256: "c".repeat(64),
    node: file,
    entrypoint: file,
    configuration: file,
    launcher: file,
  };
  const monitor = {
    docker: "/protected/docker",
    socket: "/protected/docker.sock",
    containerId: "d".repeat(64),
    home: "/home/paseo",
    worker: file,
    recovery: { node: file, journal: file, queue: file },
  };
  return CoordinatorBootstrapPreparationSchema.parse({
    id: "00000000-0000-4000-8000-000000000001",
    reason: "Prepare monitor configuration",
    plan: {
      version: 1,
      operation: "coordinator-bootstrap",
      installationId: "00000000-0000-4000-8000-000000000002",
      service: "gui/501/local.vorteo.fixture.installation",
      expectedProcess: {
        pid: 123,
        bootId: "boot",
        startIdentity: "start",
        argumentsSha256: "e".repeat(64),
      },
      previous: release,
      candidate: release,
      state: {
        directory: "/protected/state",
        restartJournal: "/protected/state/restarts.json",
        ownerSessions: "/protected/state/owners.json",
      },
      hostRequestsAfter: null,
      ...(change ? { previewMonitorConfiguration: change === "remove" ? null : monitor } : {}),
    },
  });
}

test.each(["enable", "remove"] as const)(
  "bootstrap monitor %s preparation refuses an older Host before transmission",
  async (change) => {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "bootstrap-monitor",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({ features: { coordinatorBootstrapReview: true } });
    await connecting;
    await expect(
      client.prepareCoordinatorBootstrap(bootstrapMonitorPreparation(change)),
    ).rejects.toThrow("Update the Host");
    expect(mock.sent).toEqual([]);
  },
);

test.each(["enable", "remove"] as const)(
  "bootstrap monitor %s preparation sends reviewed change with advertised opt-in",
  async (change) => {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "bootstrap-monitor",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({
      features: { coordinatorBootstrapReview: true, coordinatorBootstrapPreviewMonitor: true },
    });
    await connecting;
    const input = bootstrapMonitorPreparation(change);
    const preparing = client.prepareCoordinatorBootstrap(input);
    const sent = parseSentFrame(mock.sent[0]);
    expect(sent).toEqual({
      type: "installation.bootstrap.prepare.request",
      requestId: expect.any(String),
      previewMonitor: true,
      input,
    });
    mock.triggerMessage(
      wrapSessionMessage({
        type: "installation.bootstrap.prepare.response",
        payload: { requestId: sent.requestId, requests: [], error: null },
      }),
    );
    await expect(preparing).resolves.toEqual([]);
  },
);

test.each([null, "Prepared artifact changed"])(
  "bootstrap preparation retains a delayed response with an explicit timeout: %s",
  async (responseError) => {
    useHeartbeatClock();
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "bootstrap-long-preparation",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({
      features: { coordinatorBootstrapReview: true, coordinatorBootstrapPreviewMonitor: true },
    });
    await connecting;
    const input = bootstrapMonitorPreparation();
    const preparing = client.prepareCoordinatorBootstrap(input, { timeout: 60 * 60_000 });
    let settled = false;
    void preparing.then(
      () => {
        settled = true;
        return undefined;
      },
      () => {
        settled = true;
        return undefined;
      },
    );
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    expect(settled).toBe(false);
    const sessionFrames = () =>
      mock.sent
        .filter((data) => JSON.parse(assertStr(data)).type === "session")
        .map(parseSentFrame);
    const frames = sessionFrames().filter(
      (frame) => frame.type === "installation.bootstrap.prepare.request",
    );
    expect(frames).toHaveLength(1);
    expect(frames[0].input).toEqual(input);
    expect(frames[0].previewMonitor).toBe(true);
    mock.triggerMessage(
      wrapSessionMessage({
        type: "installation.bootstrap.prepare.response",
        payload: {
          requestId: frames[0].requestId,
          requests: responseError ? null : [],
          error: responseError,
        },
      }),
    );
    if (responseError) await expect(preparing).rejects.toThrow(responseError);
    else await expect(preparing).resolves.toEqual([]);
    expect(
      sessionFrames().some((frame) => frame.type === "installation.bootstrap.decide.request"),
    ).toBe(false);
  },
);

test("a tracked rewind waits beyond the session RPC deadline", async () => {
  useHeartbeatClock();
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "rewind",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen({ features: { rewindProgress: true } });
  await connecting;
  const result = client.rewindAgent("thread", "target", "files").catch((error) => error);
  await vi.advanceTimersByTimeAsync(61_000);
  const frame = mock.sent
    .filter((data) => JSON.parse(assertStr(data)).type === "session")
    .map(parseSentFrame)
    .find((sent) => sent.type === "agent.rewind.request");
  if (!frame) throw new Error("Missing rewind");
  mock.triggerMessage(
    wrapSessionMessage({
      type: "agent.rewind.response",
      payload: { requestId: frame.requestId, agentId: "thread", ok: true, error: null },
    }),
  );
  expect(await result).toMatchObject({ ok: true });
});

test.each([null, "Approved artifact changed"])(
  "bootstrap approval retains a delayed response without resending: %s",
  async (responseError) => {
    useHeartbeatClock();
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "bootstrap-long-approval",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({
      features: { coordinatorBootstrapReview: true, coordinatorBootstrapPreviewMonitor: true },
    });
    await connecting;
    const input = {
      id: bootstrapMonitorPreparation().id,
      revision: "00000000-0000-4000-8000-000000000003",
      planSha256: "f".repeat(64),
      decision: "approve" as const,
    };
    const preparing = client.decideCoordinatorBootstrap(input, "fixture-owner-password");
    let settled = false;
    void preparing.then(
      () => {
        settled = true;
        return undefined;
      },
      () => {
        settled = true;
        return undefined;
      },
    );
    await vi.advanceTimersByTimeAsync(35 * 60_000);
    expect(settled).toBe(false);
    const sessionFrames = () =>
      mock.sent
        .filter((data) => JSON.parse(assertStr(data)).type === "session")
        .map(parseSentFrame);
    const frames = sessionFrames().filter(
      (frame) => frame.type === "installation.bootstrap.decide.request",
    );
    expect(frames).toHaveLength(1);
    expect(frames[0].input).toEqual(input);
    expect(frames[0].previewMonitor).toBe(true);
    expect(frames[0].ownerPassword).toBe("fixture-owner-password");
    mock.triggerMessage(
      wrapSessionMessage({
        type: "installation.bootstrap.decide.response",
        payload: {
          requestId: frames[0].requestId,
          requests: responseError ? null : [],
          error: responseError,
        },
      }),
    );
    if (responseError) await expect(preparing).rejects.toThrow(responseError);
    else await expect(preparing).resolves.toEqual([]);
    expect(
      sessionFrames().filter((frame) => frame.type === "installation.bootstrap.decide.request"),
    ).toHaveLength(1);
  },
);

test("listed configuration changes need a Host that negotiates settings by name", async () => {
  for (const negotiates of [false, true]) {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "configuration-changes",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connected = client.connect();
    mock.triggerOpen({
      features: {
        coordinatorBootstrapReview: true,
        ...(negotiates ? { coordinatorBootstrapConfigurationChanges: true } : {}),
      },
    });
    await connected;
    const input = bootstrapMonitorPreparation();
    input.plan.configurationChanges = [{ setting: "claudeHostRefresh", value: true }];
    if (!negotiates) {
      await expect(client.prepareCoordinatorBootstrap(input)).rejects.toThrow(
        "Update the Host before preparing this configuration change",
      );
      expect(mock.sent).toEqual([]);
      continue;
    }
    const listing = client.listCoordinatorBootstrapRequests();
    const [frame] = mock.sent.map(parseSentFrame);
    // The client names every registered setting, because the app describes them all.
    expect(frame.configurationSettings).toEqual(REVIEWED_CONFIGURATION_SETTING_NAMES);
    mock.triggerMessage(
      wrapSessionMessage({
        type: "installation.bootstrap.list_requests.response",
        payload: { requestId: frame.requestId, requests: [], error: null },
      }),
    );
    await expect(listing).resolves.toEqual([]);
  }
});

test("source tooling preparation refuses an older Host before sending", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "source-tooling",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connected = client.connect();
  mock.triggerOpen({ features: { coordinatorBootstrapReview: true } });
  await connected;
  const input = bootstrapMonitorPreparation();
  input.plan.sourceUpdateTooling = true;
  await expect(client.prepareCoordinatorBootstrap(input)).rejects.toThrow(
    "Update the Host before preparing source update tooling",
  );
  expect(mock.sent).toEqual([]);
});

test("source tooling advertised opt-in is sent for list, exact preparation and decision", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "source-tooling",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connected = client.connect();
  mock.triggerOpen({
    features: { coordinatorBootstrapReview: true, coordinatorBootstrapSourceUpdateTooling: true },
  });
  await connected;
  const input = bootstrapMonitorPreparation();
  input.plan.sourceUpdateTooling = true;
  const listing = client.listCoordinatorBootstrapRequests();
  const preparing = client.prepareCoordinatorBootstrap(input);
  const decision = {
    id: input.id,
    revision: "00000000-0000-4000-8000-000000000003",
    planSha256: "f".repeat(64),
    decision: "cancel" as const,
  };
  const deciding = client.decideCoordinatorBootstrap(decision, "fixture-owner-password");
  const frames = mock.sent.map(parseSentFrame);
  expect(frames).toEqual([
    {
      type: "installation.bootstrap.list_requests.request",
      requestId: expect.any(String),
      sourceUpdateTooling: true,
    },
    {
      type: "installation.bootstrap.prepare.request",
      requestId: expect.any(String),
      sourceUpdateTooling: true,
      input,
    },
    {
      type: "installation.bootstrap.decide.request",
      requestId: expect.any(String),
      sourceUpdateTooling: true,
      input: decision,
      ownerPassword: "fixture-owner-password",
    },
  ]);
  for (const frame of frames)
    mock.triggerMessage(
      wrapSessionMessage({
        type: frame.type.replace(".request", ".response"),
        payload: { requestId: frame.requestId, requests: [], error: null },
      }),
    );
  await expect(Promise.all([listing, preparing, deciding])).resolves.toEqual([[], [], []]);
});

test.each([false, true])(
  "preclaim recovery has its own capability and never replays owner proof (%s)",
  async (supported) => {
    const mock = createMockTransport();
    const logger = createMockLogger();
    const trace = createTraceRecorder();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "recovery-client",
      logger,
      trace: trace.trace,
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({
      features: {
        coordinatorBootstrapReview: true,
        coordinatorBootstrapPreclaimRecovery: supported,
      },
    });
    await connecting;
    const input = {
      id: "00000000-0000-4000-8000-000000000001",
      revision: "00000000-0000-4000-8000-000000000002",
      planSha256: "a".repeat(64),
      decision: "approve" as const,
    };
    if (!supported) {
      await expect(client.listPreclaimRecoveryRequests()).rejects.toThrow("unavailable");
      await expect(client.decidePreclaimRecovery(input, "recovery-owner-proof")).rejects.toThrow(
        "unavailable",
      );
      expect(mock.sent).toEqual([]);
      return;
    }
    const listing = client.listPreclaimRecoveryRequests();
    const listed = parseSentFrame(mock.sent[0]);
    mock.triggerMessage(
      wrapSessionMessage({
        type: "installation.bootstrap_recovery.list_requests.response",
        payload: { requestId: listed.requestId, requests: [], error: null },
      }),
    );
    await expect(listing).resolves.toEqual([]);
    const deciding = client.decidePreclaimRecovery(input, "recovery-owner-proof");
    expect(parseSentFrame(mock.sent[1])).toEqual({
      type: "installation.bootstrap_recovery.decide.request",
      requestId: expect.any(String),
      input,
      ownerPassword: "recovery-owner-proof",
      preclaimRecovery: true,
    });
    const rejected = expect(deciding).rejects.toThrow();
    mock.triggerClose({ code: 1006 });
    await rejected;
    const reconnecting = client.connect();
    mock.triggerOpen({ features: { coordinatorBootstrapPreclaimRecovery: true } });
    await reconnecting;
    expect(mock.sent).toEqual([]);
    expect(
      JSON.stringify([
        logger.debug.mock.calls,
        logger.info.mock.calls,
        logger.warn.mock.calls,
        logger.error.mock.calls,
        trace.records,
      ]),
    ).not.toContain("recovery-owner-proof");
  },
);

test.each([false, true])(
  "retained recovery observation requires its capability (%s)",
  async (supported) => {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "observer-client",
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({
      features: {
        coordinatorBootstrapPreclaimRecovery: true,
        coordinatorBootstrapPreclaimObservation: supported,
      },
    });
    await connecting;
    const input = {
      id: "00000000-0000-4000-8000-000000000001",
      revision: "00000000-0000-4000-8000-000000000002",
      generation: "00000000-0000-4000-8000-000000000003",
      planSha256: "a".repeat(64),
    };
    const result = client.reconcilePreclaimRecovery(input);
    if (!supported) {
      await expect(result).rejects.toThrow("Update the Host");
      expect(mock.sent).toEqual([]);
      return;
    }
    const frame = parseSentFrame(mock.sent[0]);
    expect(frame).toEqual({
      type: "installation.bootstrap_recovery.list_requests.request",
      requestId: expect.any(String),
      reconcile: input,
    });
    const rejected = expect(result).rejects.toThrow();
    mock.triggerClose({ code: 1006 });
    await rejected;
    const reconnecting = client.connect();
    mock.triggerOpen({
      features: {
        coordinatorBootstrapPreclaimRecovery: true,
        coordinatorBootstrapPreclaimObservation: true,
      },
    });
    await reconnecting;
    expect(mock.sent).toEqual([]);
  },
);

test.each([false, true])(
  "claimed recovery has its own capability and never replays owner proof (%s)",
  async (supported) => {
    const mock = createMockTransport();
    const logger = createMockLogger();
    const trace = createTraceRecorder();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "recovery-client",
      logger,
      trace: trace.trace,
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({
      features: {
        coordinatorBootstrapReview: true,
        coordinatorBootstrapClaimedRecovery: supported,
      },
    });
    await connecting;
    const input = {
      id: "00000000-0000-4000-8000-000000000001",
      revision: "00000000-0000-4000-8000-000000000002",
      planSha256: "a".repeat(64),
      decision: "approve" as const,
    };
    if (!supported) {
      await expect(client.listClaimedRecoveryRequests()).rejects.toThrow("unavailable");
      await expect(client.decideClaimedRecovery(input, "recovery-owner-proof")).rejects.toThrow(
        "unavailable",
      );
      expect(mock.sent).toEqual([]);
      return;
    }
    const listing = client.listClaimedRecoveryRequests();
    const listed = parseSentFrame(mock.sent[0]);
    mock.triggerMessage(
      wrapSessionMessage({
        type: "installation.claimed_recovery.list_requests.response",
        payload: { requestId: listed.requestId, requests: [], error: null },
      }),
    );
    await expect(listing).resolves.toEqual([]);
    const deciding = client.decideClaimedRecovery(input, "recovery-owner-proof");
    expect(parseSentFrame(mock.sent[1])).toEqual({
      type: "installation.claimed_recovery.decide.request",
      requestId: expect.any(String),
      input,
      ownerPassword: "recovery-owner-proof",
      claimedRecovery: true,
    });
    const rejected = expect(deciding).rejects.toThrow();
    mock.triggerClose({ code: 1006 });
    await rejected;
    const reconnecting = client.connect();
    mock.triggerOpen({ features: { coordinatorBootstrapClaimedRecovery: true } });
    await reconnecting;
    expect(mock.sent).toEqual([]);
    expect(
      JSON.stringify([
        logger.debug.mock.calls,
        logger.info.mock.calls,
        logger.warn.mock.calls,
        logger.error.mock.calls,
        trace.records,
      ]),
    ).not.toContain("recovery-owner-proof");
  },
);

test.each([false, true])(
  "retained claimed recovery observation requires its capability (%s)",
  async (supported) => {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "observer-client",
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({
      features: {
        coordinatorBootstrapClaimedRecovery: true,
        coordinatorBootstrapClaimedObservation: supported,
      },
    });
    await connecting;
    const input = {
      id: "00000000-0000-4000-8000-000000000001",
      revision: "00000000-0000-4000-8000-000000000002",
      generation: "00000000-0000-4000-8000-000000000003",
      planSha256: "a".repeat(64),
    };
    const result = client.reconcileClaimedRecovery(input);
    if (!supported) {
      await expect(result).rejects.toThrow("Update the Host");
      expect(mock.sent).toEqual([]);
      return;
    }
    const frame = parseSentFrame(mock.sent[0]);
    expect(frame).toEqual({
      type: "installation.claimed_recovery.list_requests.request",
      requestId: expect.any(String),
      reconcile: input,
    });
    const rejected = expect(result).rejects.toThrow();
    mock.triggerClose({ code: 1006 });
    await rejected;
    const reconnecting = client.connect();
    mock.triggerOpen({
      features: {
        coordinatorBootstrapClaimedRecovery: true,
        coordinatorBootstrapClaimedObservation: true,
      },
    });
    await reconnecting;
    expect(mock.sent).toEqual([]);
  },
);

test("retained owner cancellation review acknowledgment follows the Host capability", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "cancellation-client",
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen({
    features: {
      coordinatorBootstrapPreclaimRecovery: true,
      coordinatorBootstrapPreclaimOwnerCancellation: true,
    },
  });
  await connecting;
  const listing = client.listPreclaimRecoveryRequests();
  const frame = parseSentFrame(mock.sent[0]);
  expect(frame.ownerCanceledOriginal).toBe(true);
  mock.triggerMessage(
    wrapSessionMessage({
      type: "installation.bootstrap_recovery.list_requests.response",
      payload: { requestId: frame.requestId, requests: [], error: null },
    }),
  );
  await listing;
  const deciding = client.decidePreclaimRecovery(
    {
      id: "00000000-0000-4000-8000-000000000001",
      revision: "00000000-0000-4000-8000-000000000002",
      planSha256: "a".repeat(64),
      decision: "approve",
    },
    "fixture-proof",
  );
  expect(parseSentFrame(mock.sent[1]).ownerCanceledOriginal).toBe(true);
  const rejected = expect(deciding).rejects.toThrow();
  mock.triggerClose({ code: 1006 });
  await rejected;
});

test("startup recovery preparation refuses an older Host before sending", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "startup-recovery",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connected = client.connect();
  mock.triggerOpen({ features: { coordinatorBootstrapReview: true } });
  await connected;
  const input = bootstrapMonitorPreparation();
  input.plan.bootRecovery = {
    requestId: input.id,
    service: `gui/501/local.vorteo.fixture.installation-recovery-${input.id}`,
    launcher: input.plan.candidate.launcher,
    installedLauncher: "/protected/startup.plist",
    setup: input.plan.candidate.configuration,
    ownerLauncher: input.plan.candidate.entrypoint,
    node: input.plan.candidate.node,
    entrypoint: input.plan.candidate.entrypoint,
  };
  await expect(client.prepareCoordinatorBootstrap(input)).rejects.toThrow(
    "Update the Host before preparing startup recovery",
  );
  expect(mock.sent).toEqual([]);
});

test("startup recovery advertised opt-in is sent for list, exact preparation and decision", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "startup-recovery",
    logger: createMockLogger(),
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);
  const connected = client.connect();
  mock.triggerOpen({
    features: { coordinatorBootstrapReview: true, coordinatorBootstrapBootRecovery: true },
  });
  await connected;
  const input = bootstrapMonitorPreparation();
  input.plan.bootRecovery = {
    requestId: input.id,
    service: `gui/501/local.vorteo.fixture.installation-recovery-${input.id}`,
    launcher: input.plan.candidate.launcher,
    installedLauncher: "/protected/startup.plist",
    setup: input.plan.candidate.configuration,
    ownerLauncher: input.plan.candidate.entrypoint,
    node: input.plan.candidate.node,
    entrypoint: input.plan.candidate.entrypoint,
  };
  const listing = client.listCoordinatorBootstrapRequests();
  const preparing = client.prepareCoordinatorBootstrap(input);
  const decision = {
    id: input.id,
    revision: "00000000-0000-4000-8000-000000000003",
    planSha256: "f".repeat(64),
    decision: "cancel" as const,
  };
  const deciding = client.decideCoordinatorBootstrap(decision, "fixture-owner-password");
  const frames = mock.sent.map(parseSentFrame);
  expect(frames).toEqual([
    {
      type: "installation.bootstrap.list_requests.request",
      requestId: expect.any(String),
      bootRecovery: true,
    },
    {
      type: "installation.bootstrap.prepare.request",
      requestId: expect.any(String),
      bootRecovery: true,
      input,
    },
    {
      type: "installation.bootstrap.decide.request",
      requestId: expect.any(String),
      bootRecovery: true,
      input: decision,
      ownerPassword: "fixture-owner-password",
    },
  ]);
  for (const frame of frames)
    mock.triggerMessage(
      wrapSessionMessage({
        type: frame.type.replace(".request", ".response"),
        payload: { requestId: frame.requestId, requests: [], error: null },
      }),
    );
  await expect(Promise.all([listing, preparing, deciding])).resolves.toEqual([[], [], []]);
});

test.each([false, true])(
  "automatic coordinator reconciliation gates transport support: %s",
  async (supported) => {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "automatic-coordinator",
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({
      features: {
        coordinatorBootstrapReview: true,
        coordinatorBootstrapAutomaticReconciliation: supported,
      },
    });
    await connecting;
    const id = "b780bf40-76dd-4a15-82ad-e105e23cbb03";
    const result = client.reconcileAutomaticCoordinatorBootstrap(id);
    if (!supported) {
      await expect(result).rejects.toThrow("Update the Host");
      expect(mock.sent).toEqual([]);
      return;
    }
    const sent = parseSentFrame(mock.sent[0]);
    expect(sent).toMatchObject({ type: "installation.bootstrap.reconcile_automatic.request", id });
    expect(sent).not.toHaveProperty("ownerPassword");
    expect(sent).not.toHaveProperty("credentialBinding");
    mock.triggerMessage(
      wrapSessionMessage({
        type: "installation.bootstrap.reconcile_automatic.response",
        payload: { requestId: sent.requestId, requests: [], error: null },
      }),
    );
    await expect(result).resolves.toEqual([]);
    expect(mock.sent).toHaveLength(1);
  },
);

test.each([false, true])(
  "coordinator status projection is negotiated with the Host: %s",
  async (supported) => {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "coordinator-status",
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({
      features: {
        coordinatorBootstrapReview: true,
        coordinatorBootstrapAutomaticStatus: supported,
      },
    });
    await connecting;
    const listing = client.listCoordinatorBootstrapRequests();
    const sent = parseSentFrame(mock.sent[0]);
    expect(sent.automaticStatus).toBe(supported ? true : undefined);
    mock.triggerMessage(
      wrapSessionMessage({
        type: "installation.bootstrap.list_requests.response",
        payload: { requestId: sent.requestId, requests: [], error: null },
      }),
    );
    await expect(listing).resolves.toEqual([]);
  },
);

test.each([false, true])(
  "authenticated coordinator submission requires its Host capability: %s",
  async (supported) => {
    const mock = createMockTransport();
    const logger = createMockLogger();
    const trace = createTraceRecorder();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "scoped-coordinator",
      logger,
      trace: trace.trace,
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({
      features: {
        coordinatorBootstrapReview: true,
        coordinatorBootstrapAuthenticatedSubmission: supported,
      },
    });
    await connecting;
    const submissionProof = {
      policyActivatedAt: "2026-10-15T00:00:00Z",
      signature: "a".repeat(64),
    };
    const result = client.prepareCoordinatorBootstrap(bootstrapMonitorPreparation(), {
      submissionProof,
    });
    if (!supported) {
      await expect(result).rejects.toThrow("Update the Host");
      expect(mock.sent).toEqual([]);
      return;
    }
    const sent = parseSentFrame(mock.sent[0]);
    expect(sent).toMatchObject({ type: "installation.bootstrap.prepare.request", submissionProof });
    mock.triggerMessage(
      wrapSessionMessage({
        type: "installation.bootstrap.prepare.response",
        payload: { requestId: sent.requestId, requests: [], error: null },
      }),
    );
    await expect(result).resolves.toEqual([]);
    expect(
      JSON.stringify([
        logger.debug.mock.calls,
        logger.info.mock.calls,
        logger.warn.mock.calls,
        logger.error.mock.calls,
      ]),
    ).not.toContain(submissionProof.signature);
    expect(JSON.stringify(trace.records)).not.toContain(submissionProof.signature);
  },
);

test.each([false, true])(
  "retained startup recovery review flags require advertised support (%s)",
  async (supported) => {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "retained-startup",
      logger: createMockLogger(),
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connected = client.connect();
    mock.triggerOpen({
      features: {
        coordinatorBootstrapPreclaimRecovery: true,
        coordinatorBootstrapClaimedRecovery: true,
        coordinatorBootstrapRecoveryBootPlan: supported,
      },
    });
    await connected;
    const input = {
      id: "00000000-0000-4000-8000-000000000001",
      revision: "00000000-0000-4000-8000-000000000002",
      planSha256: "a".repeat(64),
      decision: "cancel" as const,
    };
    const calls = [
      client.listPreclaimRecoveryRequests(),
      client.listClaimedRecoveryRequests(),
      client.decidePreclaimRecovery(input, "fixture-proof"),
      client.decideClaimedRecovery(input, "fixture-proof"),
    ];
    const frames = mock.sent.map(parseSentFrame);
    expect(frames).toHaveLength(4);
    for (const frame of frames) {
      expect(frame.recoveryBootPlan).toBe(supported ? true : undefined);
      mock.triggerMessage(
        wrapSessionMessage({
          type: frame.type.replace(".request", ".response"),
          payload: { requestId: frame.requestId, requests: [], error: null },
        }),
      );
    }
    await expect(Promise.all(calls)).resolves.toEqual([[], [], [], []]);
  },
);

test("sends worktree base-ref fields in create_agent_request git options", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const createPromise = client.createAgent({
    provider: "codex",
    cwd: "/tmp/project",
    requestId: "req-agent-ref",
    git: {
      createWorktree: true,
      worktreeSlug: "review-pr-123",
      refName: "feature/worktree-base-ref",
      action: "checkout",
      githubPrNumber: 123,
    },
  });

  expect(mock.sent).toHaveLength(1);
  const request = parseSentFrame(mock.sent[0]);
  expect(request.git).toEqual({
    createWorktree: true,
    worktreeSlug: "review-pr-123",
    refName: "feature/worktree-base-ref",
    action: "checkout",
    githubPrNumber: 123,
  });

  mock.triggerMessage(
    wrapSessionMessage({
      type: "status",
      payload: {
        status: "agent_create_failed",
        requestId: request.requestId,
        error: "git ref fields sentinel",
      },
    }),
  );

  await expect(createPromise).rejects.toThrow("git ref fields sentinel");
});

test("omitting create_agent_request worktree base-ref fields preserves legacy wire shape", async () => {
  const logger = createMockLogger();
  const mock = createMockTransport();

  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_unit_test",
    logger,
    reconnect: { enabled: false },
    transportFactory: () => mock.transport,
  });
  clients.push(client);

  const connectPromise = client.connect();
  mock.triggerOpen();
  await connectPromise;

  const createPromise = client.createAgent({
    provider: "codex",
    cwd: "/tmp/project",
    requestId: "req-agent-legacy",
    git: {
      createWorktree: true,
      worktreeSlug: "feature-a",
    },
  });

  expect(assertStr(mock.sent[0])).toBe(
    JSON.stringify({
      type: "session",
      message: {
        type: "create_agent_request",
        config: {
          provider: "codex",
          cwd: "/tmp/project",
        },
        git: {
          createWorktree: true,
          worktreeSlug: "feature-a",
        },
        labels: {},
        requestId: "req-agent-legacy",
      },
    }),
  );

  mock.triggerMessage(
    wrapSessionMessage({
      type: "status",
      payload: {
        status: "agent_create_failed",
        requestId: "req-agent-legacy",
        error: "legacy git shape sentinel",
      },
    }),
  );

  await expect(createPromise).rejects.toThrow("legacy git shape sentinel");
});

test("a batch import stays open while results or keep-alives arrive, asks the host to stop, and gives up only after a quiet spell", async () => {
  useHeartbeatClock();
  try {
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_conversation_import",
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);
    const connecting = client.connect();
    mock.triggerOpen({
      features: {
        ownedSubscriptions: true,
        conversationImport: true,
        conversationImportCancel: true,
      },
    });
    await connecting;

    const stop = new AbortController();
    const delivered: string[] = [];
    const run = client.importConversations(
      { conversations: [{ providerId: "claude", providerHandleId: "a" }] },
      { stopSignal: stop.signal, onItem: (item) => delivered.push(String(item?.providerHandleId)) },
    );
    let settled = false;
    const outcome = run.then(
      () => {
        settled = true;
        return null;
      },
      (error: unknown) => {
        settled = true;
        return error;
      },
    );
    // Heartbeat pings share the wire; only session messages matter here.
    const sentMessages = () =>
      mock.sent
        .filter(
          (frame) =>
            typeof frame === "string" &&
            (JSON.parse(frame) as { type?: string }).type === "session",
        )
        .map((frame) => parseSentFrame(frame));
    const request = sentMessages().find(
      (message) => message.type === "agent.import.import_conversations.request",
    );
    const requestId = String(request?.requestId);

    // A result every ten minutes keeps a run open well past the old one-hour limit.
    for (let reported = 1; reported <= 9; reported += 1) {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      mock.triggerMessage(
        wrapSessionMessage({
          type: "agent.import.import_conversations.update",
          payload: {
            requestId,
            item: {
              providerId: "claude",
              providerHandleId: `done-${reported}`,
              programId: "claude",
              title: null,
              outcome: "imported",
            },
            completed: reported,
            total: 20,
          },
        }),
      );
    }

    expect(delivered).toHaveLength(9);

    // A long conversation sends no result for half an hour, only keep-alives without an item.
    for (let beat = 1; beat <= 3; beat += 1) {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      mock.triggerMessage(
        wrapSessionMessage({
          type: "agent.import.import_conversations.update",
          payload: { requestId, completed: 9, total: 20 },
        }),
      );
    }
    expect(settled).toBe(false);
    expect(delivered).toHaveLength(9);

    stop.abort();
    expect(sentMessages()).toContainEqual(
      expect.objectContaining({
        type: "agent.import.cancel_conversations.request",
        importRequestId: requestId,
      }),
    );

    // Then fifteen quiet minutes: the client stops waiting, and says the outcome is open.
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(await outcome).toMatchObject({ code: "DAEMON_REQUEST_TIMEOUT" });
  } finally {
    vi.useRealTimers();
  }
});

test("a reply's command is refused, not sent as typed, by a daemon that cannot record its origin", async () => {
  const mock = createMockTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "owner_command_origin_unit_test",
    transportFactory: () => mock.transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  const connectPromise = client.connect();
  mock.triggerOpen({ features: { ownerCommand: true } });
  await connectPromise;

  const refused = await client.runOwnerCommand("agent-1", "git status", "reply-run", undefined, {
    origin: "reply",
  });
  expect(refused).toMatchObject({ accepted: false, refusalCode: "origin_unsupported" });
  const runRequests = () =>
    mock.sent
      .filter((frame): frame is string => typeof frame === "string")
      .map((frame) => JSON.parse(frame) as { message?: { type?: string; origin?: string } })
      .filter((frame) => frame.message?.type === "agent.owner_command.run.request");
  expect(runRequests()).toEqual([]);

  // A typed "!" command still goes to the same daemon, with no origin.
  // Left unanswered; the client rejects it when the test closes the connection.
  client.runOwnerCommand("agent-1", "git status", "typed-run").catch(() => undefined);
  expect(runRequests()).toEqual([
    expect.objectContaining({
      message: expect.not.objectContaining({ origin: expect.anything() }),
    }),
  ]);
});

test("compiled WebSocket validation and daemon client load without Zod or message schemas", () => {
  const graph = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { registerHooks } from "node:module";
    const forbidden = new Set();
    registerHooks({
      load(url, context, next) {
        if (url.includes("/node_modules/zod/") || url.endsWith("/protocol/dist/messages.js")) {
          forbidden.add(url);
        }
        return next(url, context);
      },
    });
    await import("@getpaseo/protocol/validation/ws-outbound");
    await import("@getpaseo/client/internal/daemon-client");
    console.log(JSON.stringify([...forbidden]));
  `,
    ],
    { cwd: new URL("../", import.meta.url), encoding: "utf8" },
  );
  expect(JSON.parse(graph)).toEqual([]);
});

test("production app imports message schemas only for types", () => {
  const root = new URL("../../app/src/", import.meta.url);
  const imports = [];
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/.test(file) || file.includes(".test.")) continue;
    const source = readFileSync(new URL(file, root), "utf8");
    if (!source.includes("@getpaseo/protocol/messages")) continue;
    const { outputText } = ts.transpileModule(source, {
      fileName: file,
      compilerOptions: {
        removeComments: true,
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.ESNext,
        jsx: ts.JsxEmit.Preserve,
      },
    });
    if (outputText.includes("@getpaseo/protocol/messages")) imports.push(file);
  }
  expect(imports).toEqual([]);
});
