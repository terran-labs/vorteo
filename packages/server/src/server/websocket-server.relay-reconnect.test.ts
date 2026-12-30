import { createWorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";
import { SessionDelivery } from "./session/owned-subscriptions/index.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { loadSharingConfig } from "./sharing/sharing-config.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server as HTTPServer } from "http";
import type pino from "pino";
import type { AgentManager } from "./agent/agent-manager.js";
import type { AgentStorage } from "./agent/agent-storage.js";
import type { DownloadTokenStore } from "./file-download/token-store.js";
import type { DaemonConfigStore } from "./daemon-config-store.js";
import type { ScheduleService } from "./schedule/service.js";
import type { CheckoutDiffManager } from "./checkout-diff-manager.js";
import type { WorkspaceAutoName } from "./workspace-auto-name.js";
import { asInternals, createStub } from "./test-utils/class-mocks.js";
import { createProviderSnapshotManagerStub } from "./test-utils/session-stubs.js";
import {
  asUint8Array,
  decodeTerminalStreamFrame,
  encodeTerminalStreamFrame,
  TerminalStreamOpcode,
} from "@getpaseo/protocol/terminal-stream-protocol";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import type { AgentGrant } from "@getpaseo/protocol/messages";
import { APPLICATION_SOCKET_LEASE_MS } from "./websocket/physical-socket.js";
import { admitPreviewRestart } from "./preview-broker-restart.js";
import type { SessionCredentialKind } from "./authorization/index.js";

function gateCode(credential: SessionCredentialKind | null) {
  return admitPreviewRestart({
    credential,
    restarter: { inFlight: () => false, atCapacity: () => false },
    brokerAvailable: true,
    workspace: { archivedAt: null },
    hasReservation: true,
    broker: { workspaceId: "wks_a", service: "web" },
    workspaceId: "wks_a",
    scriptName: "web",
    requester: "mock-session-id",
  })?.code;
}

type SocketListener = (...args: unknown[]) => void;

const wsModuleMock = vi.hoisted(() => {
  class MockWebSocketServer {
    static instances: MockWebSocketServer[] = [];
    readonly handlers = new Map<string, (...args: unknown[]) => void>();

    constructor(_options: unknown) {
      MockWebSocketServer.instances.push(this);
    }

    on(event: string, handler: (...args: unknown[]) => void) {
      this.handlers.set(event, handler);
      return this;
    }

    close() {
      // no-op
    }
  }

  return { MockWebSocketServer };
});

const sessionMock = vi.hoisted(() => {
  const instances: MockSession[] = [];

  class MockSession {
    readonly delivery = new SessionDelivery((source, message) => {
      const send = this.args.onMessageToSource as (source: object, message: unknown) => void;
      send(source, message);
    });
    cleanup = vi.fn(async () => {
      await this.delivery.close();
    });
    handleMessage = vi.fn(async () => {});
    handleBinaryFrame = vi.fn((_frame: unknown) => {});
    supports = vi.fn((capability: string) => this.args.clientCapabilities?.[capability] === true);
    supportsForSource = vi.fn(
      (capability: string, _source: object) => this.args.clientCapabilities?.[capability] === true,
    );
    updateClientCapabilities = vi.fn(
      (capabilities: Record<string, unknown> | null, source: object) => {
        this.args.clientCapabilities = capabilities;
        this.delivery.attach(source, capabilities?.owned_subscriptions === true);
      },
    );
    clearAgentTimelineSubscription = vi.fn((source: object) => {
      void this.delivery.detach(source);
    });
    getClientActivity = vi.fn(() => null);
    wantsSourceEvent = (source: object) => !this.delivery.isModern(source);
    getSessionId = vi.fn(() => "mock-session-id");
    getPermissions = vi.fn(() => this.args.permissions as string[]);
    setPermissions = (permissions: string[]) => {
      this.args.permissions = permissions;
    };
    setAgentGrants = (grants: readonly AgentGrant[] | undefined) => {
      this.args.agentGrants = grants;
    };
    setSourceClientType = vi.fn();
    readonly sourceCredentials = new Map<object, string | null>();
    setSourceCredential = (source: object, credential: string | null) => {
      this.sourceCredentials.set(source, credential);
    };
    readonly sourceDirectLocal = new Map<object, boolean>();
    setSourceDirectLocal = (source: object, directLocal: boolean) => {
      this.sourceDirectLocal.set(source, directLocal);
    };
    credentialFor = (source: object | undefined) =>
      (source ? this.sourceCredentials.get(source) : null) ?? null;
    readonly sourceHostLinks = new Map<object, { producerServerId: string | null } | null>();
    setSourceHostLink = (source: object, link: { producerServerId: string | null } | null) => {
      this.sourceHostLinks.set(source, link);
    };
    hostLinkFor = (source: object | undefined) =>
      (source ? this.sourceHostLinks.get(source) : null) ?? null;
    // As the real session decides: only the owner's app, by password, on a direct connection.
    ownerCommandRefusal = (source: object | undefined) =>
      this.args.principalId === "owner" &&
      this.credentialFor(source) === "password" &&
      this.hostLinkFor(source) === null
        ? null
        : { code: "owner_app_only" };
    private routed = false;
    private readonly sourceRouted = new WeakMap<object, boolean>();
    setRouted = (routed: boolean) => {
      this.routed = routed;
    };
    setSourceRouted = (source: object, routed: boolean) => {
      this.sourceRouted.set(source, routed);
    };
    routedFor = (source: object | undefined) =>
      source && this.sourceRouted.has(source)
        ? this.sourceRouted.get(source) === true
        : this.routed;
    canRunHostDeviceLogin = () => false;
    canMutateExecutionNodes = (source: object | undefined) =>
      this.args.principalId === "owner" &&
      this.credentialFor(source) === "password" &&
      this.hostLinkFor(source) === null &&
      !this.routedFor(source);
    // No case here subscribes a browser, so the push offer stays off.
    canManageWebPush = () => false;
    isRouted = () => this.routed;
    setHostSource = (sourceId: string) => {
      this.args.sourceId = sourceId;
    };
    getHostSourceId = () => this.args.sourceId as string;
    allowsInbound = vi.fn(() => true);
    // As the real session answers for a message its guard did not produce.
    personDelivery = vi.fn((_message: unknown): unknown => null);
    personVisibilityChanged = vi.fn();
    allowsPermission = (permission: string) => this.getPermissions().includes(permission);
    publish = vi.fn((message: unknown) => {
      const onMessage = this.args.onMessage as ((message: unknown) => void) | undefined;
      onMessage?.(message);
    });
    publishToSource = (source: object, message: unknown) => {
      const send = this.args.onMessageToSource as (source: object, message: unknown) => void;
      send(source, message);
    };
    resetPeakInflight = vi.fn(() => {});
    getRuntimeMetrics = vi.fn(() => ({
      checkoutDiffTargetCount: 0,
      checkoutDiffSubscriptionCount: 0,
      checkoutDiffWatcherCount: 0,
      checkoutDiffFallbackRefreshTargetCount: 0,
      terminalDirectorySubscriptionCount: 0,
      terminalSubscriptionCount: 0,
      inflightRequests: 0,
      peakInflightRequests: 0,
    }));
    readonly args: Record<string, unknown>;

    constructor(args: Record<string, unknown>) {
      this.args = args;
      instances.push(this);
    }
  }

  return { MockSession, instances };
});

vi.mock("ws", () => ({
  WebSocketServer: wsModuleMock.MockWebSocketServer,
}));

vi.mock("./session.js", () => ({
  Session: sessionMock.MockSession,
}));

vi.mock("./push/index.js", () => ({
  createPushNotifications: () => ({
    renew: () => undefined,
    revoke: () => undefined,
    send: async () => undefined,
  }),
}));

import { z } from "zod";
import { VoiceAssistantWebSocketServer, WS_SHUTDOWN_CLOSE_TIMEOUT_MS } from "./websocket-server";
import { VirtualHostSocket } from "./connected-hosts/index.js";
import { DAEMON_PERMISSIONS, parseServerInfoStatusPayload } from "./messages.js";
import type { SpeechReadinessSnapshot } from "./speech/speech-runtime.js";

interface WebSocketServerInternals {
  attachSocket(ws: unknown, req: unknown): Promise<void>;
}

const TEST_DAEMON_VERSION = "1.2.3-test";

const WireEnvelopeSchema = z.object({
  type: z.string().optional(),
  message: z
    .object({
      type: z.string().optional(),
      payload: z.unknown().optional(),
    })
    .optional(),
});

function parseSentEnvelope(data: unknown): z.infer<typeof WireEnvelopeSchema> {
  if (typeof data !== "string") throw new Error("Expected string frame");
  return WireEnvelopeSchema.parse(JSON.parse(data));
}

function sentEnvelopes(socket: MockSocket): z.infer<typeof WireEnvelopeSchema>[] {
  return socket.sent.filter((data) => typeof data === "string").map(parseSentEnvelope);
}

function sentServerInfoEnvelopes(socket: MockSocket): z.infer<typeof WireEnvelopeSchema>[] {
  return sentEnvelopes(socket).filter(
    (envelope) => parseServerInfoStatusPayload(envelope.message?.payload) !== null,
  );
}

function sentBinaryFrames(socket: MockSocket): Uint8Array[] {
  return socket.sent.map(asUint8Array).filter((frame): frame is Uint8Array => frame !== null);
}

function sentTerminalFrames(
  socket: MockSocket,
): NonNullable<ReturnType<typeof decodeTerminalStreamFrame>>[] {
  return sentBinaryFrames(socket)
    .map(decodeTerminalStreamFrame)
    .filter(
      (frame): frame is NonNullable<ReturnType<typeof decodeTerminalStreamFrame>> => frame !== null,
    );
}

const BinaryFrameSchema = z.object({
  kind: z.literal("terminal"),
  frame: z.object({
    opcode: z.number(),
    slot: z.number(),
    payload: z.instanceof(Uint8Array),
  }),
});

class MockSocket {
  readyState = 1;
  bufferedAmount = 0;
  sent: unknown[] = [];
  private listeners = new Map<string, SocketListener[]>();

  on(event: "message" | "close" | "error", listener: SocketListener): void {
    const handlers = this.listeners.get(event) ?? [];
    handlers.push(listener);
    this.listeners.set(event, handlers);
  }

  once(event: "close" | "error", listener: SocketListener): void {
    const wrapped: SocketListener = (...args) => {
      this.off(event, wrapped);
      listener(...args);
    };
    this.on(event, wrapped);
  }

  send(data: unknown): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.emit("close", code ?? 1000, reason ?? "");
  }

  emit(event: "message" | "close" | "error", ...args: unknown[]): void {
    const handlers = this.listeners.get(event) ?? [];
    for (const handler of handlers.slice()) {
      handler(...args);
    }
  }

  private off(event: "close" | "error", listener: SocketListener): void {
    const handlers = this.listeners.get(event) ?? [];
    this.listeners.set(
      event,
      handlers.filter((handler) => handler !== listener),
    );
  }
}

function createLogger() {
  const logger = {
    child: vi.fn(() => logger),
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  return logger;
}

function createWorkspaceAutoNameStub(): WorkspaceAutoName {
  return createStub<WorkspaceAutoName>({
    titleSuggestions: { isAvailable: () => false },
    scheduleForWorktree: () => {},
    scheduleForDirectory: () => {},
  });
}

function createServer(options?: {
  speechReadiness?: SpeechReadinessSnapshot | null;
  logger?: ReturnType<typeof createLogger>;
  startPaused?: boolean;
  auth?: { password: string; localCredential: () => string | null };
  paseoHome?: string;
}) {
  const speechReadiness = options?.speechReadiness ?? null;
  const daemonConfigStore = {
    hasOriginAdmissionOwner: () => false,
    get: () => ({}),
    onApply: vi.fn(() => () => {}),
    onChange: vi.fn(() => () => {}),
  };
  const logger = options?.logger ?? createLogger();
  return new VoiceAssistantWebSocketServer(
    createStub<HTTPServer>({}),
    createStub<pino.Logger>(logger),
    "srv_test",
    createStub<AgentManager>({
      supportsRestartContinuation: vi.fn(() => false),
      supportsChecklistWakeConditions: vi.fn(() => false),
      subscribe: vi.fn(() => () => {}),
      setAgentAttentionCallback: vi.fn(),
      setQuestionAskedCallback: vi.fn(),
      setOwnerCommandRecords: vi.fn(),
      getAgent: vi.fn(() => null),
      countActiveProviderSubagents: vi.fn(() => 0),
      getMetricsSnapshot: vi.fn(() => ({
        totalAgents: 0,
        idleAgents: 0,
        runningAgents: 0,
        pendingPermissionAgents: 0,
        erroredAgents: 0,
      })),
    }),
    createStub<AgentStorage>({}),
    createStub<DownloadTokenStore>({}),
    options?.paseoHome ?? "/tmp/paseo-test",
    createStub<DaemonConfigStore>(daemonConfigStore),
    null,
    { allowedOrigins: new Set(), startPaused: options?.startPaused },
    createWorkspaceAutoNameStub(),
    createWorkspaceRuntimeStore(),
    options?.auth,
    speechReadiness
      ? {
          resolveStt: () => null,
          resolveSttLanguage: () => "en",
          resolveTts: () => null,
          resolveTurnDetection: () => null,
          resolveDictationStt: () => null,
          resolveDictationSttLanguage: () => "en",
          getReadiness: () => speechReadiness,
          onReadinessChange: vi.fn(() => () => {}),
          start: vi.fn(),
          stop: vi.fn(),
          ready: Promise.resolve(),
        }
      : undefined,
    undefined,
    undefined,
    TEST_DAEMON_VERSION,
    undefined,
    undefined,
    undefined,
    createStub<ScheduleService>({ onChange: vi.fn(() => () => {}) }),
    createStub<CheckoutDiffManager>({
      subscribe: vi.fn(),
      scheduleRefreshForCwd: vi.fn(),
      getMetrics: vi.fn(() => ({
        checkoutDiffTargetCount: 0,
        checkoutDiffSubscriptionCount: 0,
        checkoutDiffWatcherCount: 0,
        checkoutDiffFallbackRefreshTargetCount: 0,
      })),
      dispose: vi.fn(),
    }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    createProviderSnapshotManagerStub().manager,
  );
}

function createReadySpeechReadinessSnapshot(): SpeechReadinessSnapshot {
  return {
    generatedAt: "2026-02-14T00:00:00.000Z",
    requiredLocalModelIds: [],
    missingLocalModelIds: [],
    download: {
      inProgress: false,
      error: null,
    },
    dictation: {
      enabled: true,
      available: true,
      reasonCode: "ready",
      message: "Dictation is ready.",
      retryable: false,
      missingModelIds: [],
    },
    realtimeVoice: {
      enabled: true,
      available: true,
      reasonCode: "ready",
      message: "Realtime voice is ready.",
      retryable: false,
      missingModelIds: [],
    },
    voiceFeature: {
      enabled: true,
      available: true,
      reasonCode: "ready",
      message: "Voice features are ready.",
      retryable: false,
      missingModelIds: [],
    },
  };
}

function createDownloadInProgressSpeechReadinessSnapshot(): SpeechReadinessSnapshot {
  return {
    generatedAt: "2026-02-14T00:00:00.000Z",
    requiredLocalModelIds: ["parakeet-tdt-0.6b-v2-int8"],
    missingLocalModelIds: ["parakeet-tdt-0.6b-v2-int8"],
    download: {
      inProgress: true,
      error: null,
    },
    dictation: {
      enabled: true,
      available: false,
      reasonCode: "stt_unavailable",
      message: "Dictation is unavailable: speech-to-text service is not ready.",
      retryable: false,
      missingModelIds: [],
    },
    realtimeVoice: {
      enabled: true,
      available: false,
      reasonCode: "stt_unavailable",
      message: "Realtime voice is unavailable: speech-to-text service is not ready.",
      retryable: false,
      missingModelIds: [],
    },
    voiceFeature: {
      enabled: true,
      available: false,
      reasonCode: "model_download_in_progress",
      message:
        "Voice features are unavailable while models download in the background (parakeet-tdt-0.6b-v2-int8).",
      retryable: true,
      missingModelIds: ["parakeet-tdt-0.6b-v2-int8"],
    },
  };
}

function createHelloMessage(
  clientId: string,
  options?: { capabilities?: Record<string, boolean> },
) {
  return {
    type: "hello" as const,
    clientId,
    clientType: "cli" as const,
    protocolVersion: 1,
    ...(options?.capabilities ? { capabilities: options.capabilities } : {}),
  };
}

function createDirectRequest() {
  return {
    headers: {
      host: "localhost:6767",
      origin: "http://localhost:6767",
      "user-agent": "vitest",
    },
    socket: {
      remoteAddress: "127.0.0.1",
    },
    url: "/ws",
  };
}

async function attachRelayAndHello(params: {
  server: VoiceAssistantWebSocketServer;
  socket: MockSocket;
  clientId: string;
}) {
  await params.server.attachExternalSocket(params.socket, { transport: "relay" });
  params.socket.emit("message", JSON.stringify(createHelloMessage(params.clientId)));
  await vi.waitFor(() => expect(params.socket.sent.length).toBeGreaterThan(0));
  const envelope = parseSentEnvelope(params.socket.sent[0]);
  expect(envelope.type).toBe("session");
  const serverInfo = parseServerInfoStatusPayload(envelope.message?.payload);
  expect(envelope.message?.type).toBe("status");
  expect(serverInfo).not.toBeNull();
  return serverInfo!;
}

async function attachDirectAndHello(params: {
  server: VoiceAssistantWebSocketServer;
  socket: MockSocket;
  clientId: string;
}) {
  await asInternals<WebSocketServerInternals>(params.server).attachSocket(
    params.socket,
    createDirectRequest(),
  );
  params.socket.emit("message", JSON.stringify(createHelloMessage(params.clientId)));
  await vi.waitFor(() => expect(params.socket.sent.length).toBeGreaterThan(0));
  const envelope = parseSentEnvelope(params.socket.sent[0]);
  expect(envelope.type).toBe("session");
  const serverInfo = parseServerInfoStatusPayload(envelope.message?.payload);
  expect(envelope.message?.type).toBe("status");
  expect(serverInfo).not.toBeNull();
  return serverInfo!;
}

function holdNextSessionMessage(session: (typeof sessionMock.instances)[number]): {
  finish: () => void;
} {
  let finish = () => {};
  session.handleMessage.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  return {
    finish: () => finish(),
  };
}

function holdSessionCleanup(session: (typeof sessionMock.instances)[number]): {
  finish: () => void;
} {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  session.cleanup.mockImplementationOnce(() => pending);
  return { finish };
}

describe("relay external socket reconnect behavior", () => {
  test("closes only a hello socket when post-admission setup throws", async () => {
    const server = createServer();
    class ThrowOnceSocket extends MockSocket {
      private firstClose = true;
      override close(code?: number, reason?: string): void {
        if (this.firstClose) {
          this.firstClose = false;
          throw new Error("socket close failed during hello");
        }
        super.close(code, reason);
      }
    }
    const failed = new ThrowOnceSocket();
    try {
      await server.attachExternalSocket(failed, { transport: "relay" });
      failed.emit("message", JSON.stringify(createHelloMessage("plugin:not-a-plugin")));
      await vi.waitFor(() => expect(failed.readyState).toBe(3));
      const initiallyFailed = new ThrowOnceSocket();
      await server.attachExternalSocket(
        initiallyFailed,
        { transport: "relay" },
        null,
        createHelloMessage("plugin:initially-invalid"),
      );
      await vi.waitFor(() => expect(initiallyFailed.readyState).toBe(3));
      const healthy = new MockSocket();
      await attachRelayAndHello({ server, socket: healthy, clientId: "still-running" });
    } finally {
      await server.close();
    }
  });

  /** A server on its own home, so each case owns its sharing store. */
  function sharingServer() {
    const paseoHome = mkdtempSync(join(tmpdir(), "sharing-socket-"));
    const server = createServer({ paseoHome });
    const dispose = async () => {
      await server.close();
      rmSync(paseoHome, { recursive: true, force: true });
    };
    return { server, dispose };
  }

  /** Invites and admits one person through the server's own store, then connects them. */
  async function connectGuest(server: VoiceAssistantWebSocketServer, subject: string) {
    const { store } = server.sharing;
    await store.setWorkspaceSpace("ws-1", null, "owner");
    const { token } = await store.createInvite(
      {
        place: { kind: "workspace", id: "ws-1" },
        capabilities: ["place.read", "thread.read"],
        preset: null,
        groupId: null,
        emailAllowlist: null,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        maxUses: 1,
      },
      { principalId: "owner", canIssue: () => true },
    );
    const { person } = await store.redeemInvite(token, {
      provider: "google",
      issuer: "https://accounts.google.com",
      subject,
      email: `${subject}@example.com`,
      emailVerified: true,
      displayName: subject,
      avatarUrl: null,
    });
    const socket = await openGuestSocket(server, person.id, subject);
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    return { socket, person, session: sessionMock.instances.at(-1)! };
  }

  /** One more socket for an admitted person, under a client ID of the guest's choosing. */
  async function openGuestSocket(
    server: VoiceAssistantWebSocketServer,
    personId: string,
    clientId: string,
  ) {
    const socket = new MockSocket();
    await server.attachExternalSocket(
      socket,
      { transport: "relay" },
      { principalId: `person:${personId}`, permissions: [], signedInAt: new Date() },
    );
    const capabilities = { owned_subscriptions: true, selective_agent_timeline: true };
    socket.emit("message", JSON.stringify(createHelloMessage(clientId, { capabilities })));
    return socket;
  }

  const pongsOf = (socket: MockSocket) =>
    socket.sent.filter(
      (data) => typeof data === "string" && (JSON.parse(data) as { type?: string }).type === "pong",
    );

  test("a person's socket gets a bare handshake and only what its guard produced", async () => {
    const { server, dispose } = sharingServer();
    try {
      const { socket, session } = await connectGuest(server, "ana");
      expect(JSON.parse(socket.sent[0] as string)).toEqual({
        type: "session",
        message: {
          type: "status",
          payload: {
            status: "server_info",
            protocolVersion: 1,
            serverId: expect.any(String),
            permissions: [],
            features: { ownedSubscriptions: true, binaryChunkingV1: true },
          },
        },
      });

      // A broadcast, a targeted send and a binary frame the guard never produced: none arrive.
      const stream = { type: "agent_stream", payload: { agentId: "t-hidden" } };
      server.broadcast({
        type: "session",
        message: { type: "status", payload: { status: "daemon_config_changed", config: {} } },
      } as never);
      (session.args.onMessageToSource as (source: object, message: unknown) => void)(
        socket,
        stream,
      );
      (session.args.onBinaryMessage as (frame: Uint8Array) => void)(new Uint8Array([1, 2, 3]));
      await Promise.resolve();
      expect(session.personDelivery).toHaveBeenCalledWith(stream);
      expect(socket.sent).toHaveLength(1);
    } finally {
      await dispose();
    }
  });

  test("disabling a person closes their live socket at the change, and no one else's", async () => {
    const { server, dispose } = sharingServer();
    try {
      const ana = await connectGuest(server, "ana");
      const ben = await connectGuest(server, "ben");
      await server.sharing.store.disablePerson(ana.person.id, "owner");
      expect(ana.socket.readyState).toBe(3);
      expect(ben.socket.readyState).toBe(1);
    } finally {
      await dispose();
    }
  });

  test("a flood from one person is dropped and then cut off while another is still served", async () => {
    const { server, dispose } = sharingServer();
    try {
      const ana = await connectGuest(server, "ana");
      const ben = await connectGuest(server, "ben");
      const ping = JSON.stringify({ type: "ping" });
      const flood = (count: number) => {
        for (let sent = 0; sent < count; sent += 1) ana.socket.emit("message", ping);
      };

      // The clock is frozen here, so the burst is all there is: 60 served, the rest dropped.
      flood(110);
      await vi.waitFor(() => expect(pongsOf(ana.socket)).toHaveLength(60));
      expect(ana.socket.readyState).toBe(1);
      // Waiting moved the fake clock, so at most one more burst is served before the drops
      // run long enough to close the socket.
      flood(400);
      expect(ana.socket.readyState).toBe(3);
      expect(pongsOf(ana.socket).length).toBeLessThanOrEqual(120);

      ben.socket.emit("message", ping);
      await vi.waitFor(() => expect(pongsOf(ben.socket)).toHaveLength(1));
    } finally {
      await dispose();
    }
  });

  test("more sockets and client IDs buy a person nothing, and a large frame or a chunk closes the socket", async () => {
    const { server, dispose } = sharingServer();
    try {
      const ana = await connectGuest(server, "ana");
      const sockets = [ana.socket];
      for (let extra = 1; extra < 8; extra += 1) {
        sockets.push(await openGuestSocket(server, ana.person.id, `ana-${extra}`));
      }
      const greeted = () => sockets.filter((socket) => socket.sent.length > 0);
      await vi.waitFor(() => expect(greeted()).toHaveLength(8));
      const ninth = await openGuestSocket(server, ana.person.id, "ana-9");
      expect(ninth.readyState).toBe(3);
      expect(ninth.sent).toHaveLength(0);

      // One budget for all eight: 110 pings spread over them are served like 110 on one.
      const ping = JSON.stringify({ type: "ping" });
      for (let sent = 0; sent < 110; sent += 1) sockets[sent % 8].emit("message", ping);
      const pongs = () => sockets.reduce((total, socket) => total + pongsOf(socket).length, 0);
      await vi.waitFor(() => expect(pongs()).toBeGreaterThanOrEqual(40));
      await Promise.resolve();
      expect(pongs()).toBeLessThanOrEqual(60);

      sockets[1].emit("message", JSON.stringify({ type: "ping", pad: "x".repeat(64 * 1024) }));
      expect(sockets[1].readyState).toBe(3);
      sockets[2].emit("message", Buffer.from([0x31, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
      expect(sockets[2].readyState).toBe(3);
      expect(sockets[3].readyState).toBe(1);
    } finally {
      await dispose();
    }
  });

  test("a person cycling client IDs holds at most eight sessions", async () => {
    const { server, dispose } = sharingServer();
    try {
      const ana = await connectGuest(server, "ana");
      // Each closed socket leaves its session waiting out the reconnect grace.
      ana.socket.close();
      for (let cycled = 1; cycled < 8; cycled += 1) {
        const socket = await openGuestSocket(server, ana.person.id, `cycled-${cycled}`);
        await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
        socket.close();
      }
      const ninth = await openGuestSocket(server, ana.person.id, "cycled-9");
      await vi.waitFor(() => expect(ninth.readyState).toBe(3));
      expect(ninth.sent).toHaveLength(0);
      // Another person is not counted against it.
      const ben = await connectGuest(server, "ben");
      expect(ben.socket.readyState).toBe(1);
    } finally {
      await dispose();
    }
  });

  test("without a usable sharing configuration nothing is built and no sharing flag is advertised", async () => {
    const paseoHome = mkdtempSync(join(tmpdir(), "sharing-off-"));
    const logger = createLogger();
    const server = createServer({ paseoHome, logger });
    try {
      // No file: off, silently. The daemon then builds nothing and advertises nothing.
      expect(await loadSharingConfig(paseoHome, logger)).toBeNull();
      expect(logger.warn).not.toHaveBeenCalled();
      expect(asInternals<{ sharingRuntime: unknown }>(server).sharingRuntime).toBeNull();
      const info = await attachRelayAndHello({ server, socket: new MockSocket(), clientId: "c" });
      expect((info as { features?: Record<string, unknown> }).features?.sharing).toBeUndefined();
      expect(existsSync(join(paseoHome, "sharing", "gateway-link.sock"))).toBe(false);

      // Enabled without a credential hash, then a complete file anyone in the group
      // could rewrite: each is off, with one warning.
      const file = join(paseoHome, "sharing", "config.json");
      // Sharing needs a Unix socket path and file modes, so a Windows Host stays off.
      if (process.platform === "win32") return;
      const complete = {
        enabled: true,
        googleClientId: "client.apps.googleusercontent.com",
        gatewayCredentialHash: "0".repeat(64),
      };
      mkdirSync(join(paseoHome, "sharing"), { recursive: true });
      writeFileSync(file, JSON.stringify({ ...complete, gatewayCredentialHash: undefined }));
      chmodSync(file, 0o600);
      expect(await loadSharingConfig(paseoHome, logger)).toBeNull();
      writeFileSync(file, JSON.stringify(complete));
      chmodSync(file, 0o660);
      expect(await loadSharingConfig(paseoHome, logger)).toBeNull();
      expect(logger.warn).toHaveBeenCalledTimes(2);
      chmodSync(file, 0o600);
      expect(await loadSharingConfig(paseoHome, logger)).toMatchObject({
        linkSocketMode: 0o600,
        publicOrigin: null,
      });
      // The share address is an https origin and nothing else, or sharing stays off.
      writeFileSync(
        file,
        JSON.stringify({ ...complete, publicOrigin: "https://share.example.com" }),
      );
      expect(await loadSharingConfig(paseoHome, logger)).toMatchObject({
        publicOrigin: "https://share.example.com",
      });
      writeFileSync(
        file,
        JSON.stringify({ ...complete, publicOrigin: "https://share.example.com/x" }),
      );
      expect(await loadSharingConfig(paseoHome, logger)).toBeNull();
    } finally {
      await server.close();
      rmSync(paseoHome, { recursive: true, force: true });
    }
  });

  test("does not log malformed pre-admission credential frames", async () => {
    const logger = createLogger();
    const server = createServer({ logger });
    const socket = new MockSocket();
    try {
      await server.attachExternalSocket(socket, { transport: "relay" });
      socket.emit("message", '{"type":"hello","auth":{"kind":"password","password":"log-secret"},');
      await vi.waitFor(() => expect(socket.readyState).toBe(3));
      expect(JSON.stringify(logger.error.mock.calls)).not.toContain("log-secret");
    } finally {
      await server.close();
    }
  });
  test("a weaker credential that reuses the owner app's clientId cannot restart previews", async () => {
    const server = createServer({
      auth: {
        password: "$2b$12$OLxyuuP9uLK30Uzc4wQX0O6liuU/Q1t5P2b0Ebf36mULvpVK3DRZW",
        localCredential: () => "local-token",
      },
    });
    try {
      const app = new MockSocket();
      await server.attachExternalSocket(app, { transport: "relay" });
      app.emit(
        "message",
        JSON.stringify({
          ...createHelloMessage("owner-app"),
          auth: { kind: "password", password: "correct-password" },
        }),
      );
      await vi.waitFor(() => expect(sentServerInfoEnvelopes(app)).toHaveLength(1));
      // The clientId is not secret: owner answers record it as answeredBy.
      const agent = new MockSocket();
      await server.attachExternalSocket(agent, { transport: "relay" });
      agent.emit(
        "message",
        JSON.stringify({
          ...createHelloMessage("owner-app"),
          auth: { kind: "localCredential", token: "local-token" },
        }),
      );
      await vi.waitFor(() => expect(sentServerInfoEnvelopes(agent)).toHaveLength(1));
      expect(sessionMock.instances).toHaveLength(1);
      const session = sessionMock.instances[0];
      expect(gateCode(session.credentialFor(agent) as SessionCredentialKind | null)).toBe(
        "owner_app_only",
      );
      expect(gateCode(session.credentialFor(app) as SessionCredentialKind | null)).toBeUndefined();

      // A capability refresh must keep the command offer on the password socket.
      server.publishSpeechReadiness(createReadySpeechReadinessSnapshot());
      const refreshed = (socket: MockSocket) =>
        parseServerInfoStatusPayload(sentServerInfoEnvelopes(socket)[1]?.message?.payload);
      expect(refreshed(app)?.features?.ownerCommand).toBe(true);
      expect(refreshed(agent)).not.toBeNull();
      expect(refreshed(agent)?.features?.ownerCommand).toBeUndefined();
      expect(refreshed(agent)?.ownerCommandAccount).toBeUndefined();

      const readOnly = new MockSocket();
      await server.attachExternalSocket(readOnly, { transport: "relay" });
      readOnly.emit(
        "message",
        JSON.stringify({
          ...createHelloMessage("owner-app"),
          auth: { kind: "password", password: "correct-password" },
          sessionPermissions: ["daemon.read", "workspace.read"],
        }),
      );
      await vi.waitFor(() => expect(sentServerInfoEnvelopes(readOnly)).toHaveLength(1));
      const info = parseServerInfoStatusPayload(
        sentServerInfoEnvelopes(readOnly)[0].message?.payload,
      );
      expect(info?.features?.ownerCommand).toBeUndefined();
      expect(info?.ownerCommandAccount).toBeUndefined();
      // A restricted hello must not downgrade the app or acquire write on a later resume.
      server.publishSpeechReadiness(createDownloadInProgressSpeechReadinessSnapshot());
      const latest = (socket: MockSocket) =>
        parseServerInfoStatusPayload(sentServerInfoEnvelopes(socket).at(-1)?.message?.payload);
      expect(latest(app)?.features?.ownerCommand).toBe(true);
      const resumed = new MockSocket();
      await server.attachExternalSocket(resumed, { transport: "relay" });
      resumed.emit(
        "message",
        JSON.stringify({
          ...createHelloMessage("owner-app"),
          auth: { kind: "password", password: "correct-password" },
        }),
      );
      await vi.waitFor(() => expect(sentServerInfoEnvelopes(resumed)).toHaveLength(1));
      server.publishSpeechReadiness(createReadySpeechReadinessSnapshot());
      expect(sentServerInfoEnvelopes(readOnly)).toHaveLength(3);
      expect(latest(readOnly)?.permissions).not.toContain("workspace.write");
      expect(latest(readOnly)?.features?.ownerCommand).toBeUndefined();
      expect(latest(readOnly)?.ownerCommandAccount).toBeUndefined();
      expect(latest(resumed)?.features?.ownerCommand).toBe(true);
    } finally {
      await server.close();
    }
  });

  test("an agent socket left on the owner app's session stays refused after the app reconnects", async () => {
    const server = createServer({
      auth: {
        password: "$2b$12$OLxyuuP9uLK30Uzc4wQX0O6liuU/Q1t5P2b0Ebf36mULvpVK3DRZW",
        localCredential: () => "local-token",
      },
    });
    const hello = async (auth: Record<string, string>) => {
      const socket = new MockSocket();
      await server.attachExternalSocket(socket, { transport: "relay" });
      socket.emit("message", JSON.stringify({ ...createHelloMessage("owner-app"), auth }));
      await vi.waitFor(() => expect(sentServerInfoEnvelopes(socket)).toHaveLength(1));
      return socket;
    };
    try {
      await hello({ kind: "password", password: "correct-password" });
      const agent = await hello({ kind: "localCredential", token: "local-token" });
      const owner = await hello({ kind: "password", password: "correct-password" });
      expect(sessionMock.instances).toHaveLength(1);
      const session = sessionMock.instances[0];
      // The agent's socket is still attached; it must keep the kind its own hello proved.
      expect(agent.readyState).not.toBe(3);
      expect(gateCode(session.credentialFor(agent) as SessionCredentialKind | null)).toBe(
        "owner_app_only",
      );
      expect(
        gateCode(session.credentialFor(owner) as SessionCredentialKind | null),
      ).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  test("a host-link socket and an ordinary socket on one session keep their own host-link fact (#360 C2)", async () => {
    const server = createServer();
    const link = (output: unknown[]) =>
      new VirtualHostSocket(
        async (data) => {
          output.push(data);
        },
        () => {},
        () => 0,
        (hello) => hello,
      );
    const helloFrom = async (socket: VirtualHostSocket | MockSocket, sent: () => number) => {
      await asInternals<WebSocketServerInternals>(server).attachSocket(
        socket,
        createDirectRequest(),
      );
      const hello = JSON.stringify({
        ...createHelloMessage("shared-client"),
        routed: true,
        producer: { serverId: "srv_host", sourceId: "mcp" },
      });
      if (socket instanceof VirtualHostSocket) socket.feed(hello);
      else socket.emit("message", hello);
      await vi.waitFor(() => expect(sent()).toBeGreaterThan(0));
    };
    try {
      const firstOutput: unknown[] = [];
      const first = link(firstOutput);
      await helloFrom(first, () => firstOutput.length);
      // An ordinary socket resumes the same session, even claiming `routed` and a producer.
      const ordinary = new MockSocket();
      await helloFrom(ordinary, () => ordinary.sent.length);
      const lastOutput: unknown[] = [];
      const last = link(lastOutput);
      await helloFrom(last, () => lastOutput.length);
      expect(sessionMock.instances).toHaveLength(1);
      const session = sessionMock.instances[0];
      expect(session.hostLinkFor(first)).toEqual({ producerServerId: "srv_host" });
      // The later host-link hello must not lend its fact to the ordinary socket.
      expect(session.hostLinkFor(ordinary)).toBeNull();
      expect(session.hostLinkFor(last)).toEqual({ producerServerId: "srv_host" });
    } finally {
      await server.close();
    }
  });

  test("admits a relay hello password, but rejects a wrong or missing password", async () => {
    const server = createServer({
      auth: {
        password: "$2b$12$OLxyuuP9uLK30Uzc4wQX0O6liuU/Q1t5P2b0Ebf36mULvpVK3DRZW",
        localCredential: () => "local-token",
      },
    });
    try {
      const passwordSocket = new MockSocket();
      await server.attachExternalSocket(passwordSocket, { transport: "relay" });
      passwordSocket.emit(
        "message",
        JSON.stringify({
          ...createHelloMessage("relay-password"),
          auth: { kind: "password", password: "correct-password" },
        }),
      );
      await vi.waitFor(() => expect(sentServerInfoEnvelopes(passwordSocket)).toHaveLength(1));

      const legacySocket = new MockSocket();
      await server.attachExternalSocket(legacySocket, { transport: "relay" });
      legacySocket.emit("message", JSON.stringify(createHelloMessage("relay-legacy")));
      await vi.waitFor(() => expect(legacySocket.readyState).toBe(3));
      expect(sentServerInfoEnvelopes(legacySocket)).toHaveLength(0);

      const wrongSocket = new MockSocket();
      await server.attachExternalSocket(wrongSocket, { transport: "relay" });
      wrongSocket.emit(
        "message",
        JSON.stringify({
          ...createHelloMessage("relay-wrong"),
          auth: { kind: "password", password: "wrong" },
        }),
      );
      await vi.waitFor(() => expect(wrongSocket.readyState).toBe(3));
      expect(wrongSocket.sent).toContain(
        JSON.stringify({
          type: "hello.rejected",
          reason: "incorrect_password",
          accepts: ["password"],
        }),
      );
    } finally {
      await server.close();
    }
  });
  beforeEach(() => {
    sessionMock.instances.length = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("shutdown closes sockets as a server shutdown and drops a peer that never answers", async () => {
    const server = createServer();
    class SilentSocket extends MockSocket {
      closeCalls: Array<[number | undefined, string | undefined]> = [];
      terminate = vi.fn(() => {
        this.readyState = 3;
      });
      override close(code?: number, reason?: string): void {
        this.closeCalls.push([code, reason]);
        this.readyState = 2;
      }
    }
    const answering = new MockSocket();
    const answeringClose = vi.fn();
    answering.on("close", answeringClose);
    const silent = new SilentSocket();
    await attachRelayAndHello({ server, socket: answering, clientId: "cid-answers-close" });
    await attachRelayAndHello({ server, socket: silent, clientId: "cid-ignores-close" });

    let closed = false;
    const closing = server.close().finally(() => {
      closed = true;
    });
    await vi.advanceTimersByTimeAsync(WS_SHUTDOWN_CLOSE_TIMEOUT_MS - 1);
    expect(closed).toBe(false);
    expect(answeringClose).toHaveBeenCalledWith(1001, "Server shutting down");
    expect(silent.closeCalls).toEqual([[1001, "Server shutting down"]]);
    expect(silent.terminate).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await closing;
    expect(silent.terminate).toHaveBeenCalledTimes(1);
  });

  test("keeps the same session when relay reconnects within grace window", async () => {
    const server = createServer();
    const clientId = "cid-relay-reconnect";

    const socket1 = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: socket1,
      clientId,
    });
    expect(sessionMock.instances).toHaveLength(1);
    const session = sessionMock.instances[0];

    socket1.emit("close", 1006, "");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(session.cleanup).not.toHaveBeenCalled();

    const socket2 = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: socket2,
      clientId,
    });
    expect(sessionMock.instances).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(session.cleanup).not.toHaveBeenCalled();

    await server.close();
  });

  test("gives every plugin socket an exclusively owned session and cleans it immediately", async () => {
    const server = createServer();
    const firstSocket = new MockSocket();
    const firstAttachment = await server.attachPluginSocket("exclusive", firstSocket);
    firstSocket.emit("message", JSON.stringify(createHelloMessage("plugin:exclusive")));

    const secondSocket = new MockSocket();
    const secondAttachment = await server.attachPluginSocket("exclusive", secondSocket);
    secondSocket.emit("message", JSON.stringify(createHelloMessage("plugin:exclusive")));

    await vi.waitFor(() => expect(sessionMock.instances).toHaveLength(2));
    expect(sessionMock.instances.map((session) => session.args.principalId)).toEqual([null, null]);
    firstSocket.emit("close", 1000, "plugin stopped");
    await firstAttachment.closed;
    expect(sessionMock.instances[0]?.cleanup).toHaveBeenCalledOnce();
    expect(sessionMock.instances[1]?.cleanup).not.toHaveBeenCalled();

    secondSocket.emit("close", 1000, "plugin stopped");
    await secondAttachment.closed;
    expect(sessionMock.instances[1]?.cleanup).toHaveBeenCalledOnce();
    await server.close();
  });

  test("keeps a plugin socket whose heartbeat stalls past the application lease", async () => {
    const server = createServer();
    const socket = new MockSocket();
    await server.attachPluginSocket("stalled", socket);
    socket.emit("message", JSON.stringify(createHelloMessage("plugin:stalled")));
    await vi.waitFor(() => expect(sentServerInfoEnvelopes(socket)).toHaveLength(1));
    socket.emit("message", JSON.stringify({ type: "ping" }));

    // Event loop starved past the lease: no further ping arrives.
    await vi.advanceTimersByTimeAsync(APPLICATION_SOCKET_LEASE_MS * 2);

    expect(socket.readyState).toBe(1);
    await server.close();
  });

  test("still reaps an ordinary socket whose heartbeat stalls past the application lease", async () => {
    const server = createServer();
    const socket = new MockSocket();
    await attachRelayAndHello({ server, socket, clientId: "cid-stalled" });
    socket.emit("message", JSON.stringify({ type: "ping" }));

    await vi.advanceTimersByTimeAsync(APPLICATION_SOCKET_LEASE_MS * 2);

    expect(socket.readyState).toBe(3);
    await server.close();
  });

  test("rejects ordinary sockets that claim the reserved plugin client id", async () => {
    const server = createServer();
    const socket = new MockSocket();
    await server.attachExternalSocket(socket, { transport: "relay" });
    socket.emit("message", JSON.stringify(createHelloMessage("plugin:not-a-plugin")));

    await vi.waitFor(() => expect(socket.readyState).toBe(3));
    expect(sessionMock.instances).toHaveLength(0);
    await server.close();
  });

  test("passes hello capabilities through to the created session", async () => {
    const server = createServer();
    const socket = new MockSocket();

    await asInternals<WebSocketServerInternals>(server).attachSocket(socket, createDirectRequest());
    socket.emit(
      "message",
      JSON.stringify(
        createHelloMessage("client-capabilities", {
          capabilities: { [CLIENT_CAPS.reasoningMergeEnum]: true },
        }),
      ),
    );
    await vi.waitFor(() => expect(sessionMock.instances).toHaveLength(1));
    const session = sessionMock.instances[0];
    expect(session.args.clientCapabilities).toEqual({
      [CLIENT_CAPS.reasoningMergeEnum]: true,
    });

    await server.close();
  });

  test("rejects sockets attached after shutdown begins", async () => {
    const server = createServer();
    const existingSocket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: existingSocket,
      clientId: "existing-client",
    });

    const heldCleanup = holdSessionCleanup(sessionMock.instances[0]);
    const closePromise = server.close();

    const lateSocket = new MockSocket();
    try {
      await server.attachExternalSocket(lateSocket, { transport: "relay" });
      lateSocket.emit("message", JSON.stringify(createHelloMessage("late-client")));

      expect({
        readyState: lateSocket.readyState,
        sessionCount: sessionMock.instances.length,
      }).toEqual({
        readyState: 3,
        sessionCount: 1,
      });
    } finally {
      heldCleanup.finish();
      await closePromise;
    }
  });

  test("accepts plugin startup sessions while application sessions remain paused", async () => {
    const server = createServer({ startPaused: true });
    const applicationSocket = new MockSocket();
    await server.attachExternalSocket(applicationSocket, { transport: "relay" });
    expect(applicationSocket.readyState).toBe(3);

    const pluginSocket = new MockSocket();
    const attachment = await server.attachPluginSocket("startup", pluginSocket);
    pluginSocket.emit("message", JSON.stringify(createHelloMessage("plugin:startup")));
    await vi.waitFor(() => expect(sessionMock.instances).toHaveLength(1));

    server.beginAcceptingConnections();
    const readySocket = new MockSocket();
    await attachRelayAndHello({ server, socket: readySocket, clientId: "ready-client" });
    expect(sessionMock.instances).toHaveLength(2);

    pluginSocket.emit("close", 1000, "done");
    await attachment.closed;
    await server.close();
  });

  test("closes pending connection when hello timeout elapses", async () => {
    const server = createServer();

    const socket = new MockSocket();
    let closeCode: number | null = null;
    let closeReason = "";
    socket.on("close", (code: unknown, reason: unknown) => {
      closeCode = typeof code === "number" ? code : null;
      closeReason = typeof reason === "string" ? reason : "";
    });

    await asInternals<WebSocketServerInternals>(server).attachSocket(socket, createDirectRequest());
    await vi.advanceTimersByTimeAsync(15_000);

    expect(closeCode).toBe(4001);
    expect(closeReason).toBe("Hello timeout");
    expect(sessionMock.instances).toHaveLength(0);

    await server.close();
  });

  test("returns server_info when clientId reconnects with existing session", async () => {
    const server = createServer();
    const clientId = "cid-resume-flag";

    const firstSocket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: firstSocket,
      clientId,
    });

    firstSocket.emit("close", 1006, "");
    await vi.advanceTimersByTimeAsync(1_000);

    const secondSocket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: secondSocket,
      clientId,
    });

    await server.close();
  });

  test("returns server_info for distinct clientIds", async () => {
    const server = createServer();

    const firstSocket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: firstSocket,
      clientId: "cid-new-1",
    });

    const secondSocket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: secondSocket,
      clientId: "cid-new-2",
    });
    expect(sessionMock.instances).toHaveLength(2);

    await server.close();
  });

  test("isolates resumable sessions by principal while sharing hello bootstrap", async () => {
    const server = createServer();
    const clientId = "shared-client-id";
    const ownerSocket = new MockSocket();
    const hubSocket = new MockSocket();

    const ownerInfo = await attachRelayAndHello({ server, socket: ownerSocket, clientId });
    await server.attachExternalSocket(
      hubSocket,
      { transport: "hub", hubDaemonId: "daemon-1" },
      { principalId: "hub:daemon-1", permissions: ["hub.execute"] },
    );
    hubSocket.emit("message", JSON.stringify(createHelloMessage(clientId)));
    await vi.waitFor(() => expect(hubSocket.sent.length).toBeGreaterThan(0));
    const hubEnvelope = parseSentEnvelope(hubSocket.sent[0]);
    const hubInfo = parseServerInfoStatusPayload(hubEnvelope.message?.payload);

    expect(sessionMock.instances).toHaveLength(2);
    expect(ownerInfo.permissions).toEqual(DAEMON_PERMISSIONS);
    expect(hubInfo?.permissions).toEqual(["hub.execute"]);
    expect(sessionMock.instances.map((session) => session.args.principalId)).toEqual([
      "owner",
      "hub:daemon-1",
    ]);
    await server.close();
  });

  test("rejects session messages before hello", async () => {
    const server = createServer();
    const socket = new MockSocket();
    let closeCode: number | null = null;
    let closeReason = "";
    socket.on("close", (code: unknown, reason: unknown) => {
      closeCode = typeof code === "number" ? code : null;
      closeReason = typeof reason === "string" ? reason : "";
    });

    await server.attachExternalSocket(socket, { transport: "relay" });
    socket.emit(
      "message",
      JSON.stringify({
        type: "session",
        message: {
          type: "ping",
        },
      }),
    );
    expect(closeCode).toBe(4002);
    expect(["Invalid hello", "Session message before hello"]).toContain(closeReason);
    expect(sessionMock.instances).toHaveLength(0);

    await server.close();
  });

  test("logs control RPCs with the socket identity", async () => {
    const logger = createLogger();
    const server = createServer({ logger });
    const socket = new MockSocket();

    await server.attachExternalSocket(socket, {
      transport: "relay",
      relayConnectionId: "relay-conn-1",
    });
    socket.emit("message", JSON.stringify(createHelloMessage("cid-control-log")));
    await vi.waitFor(() => expect(sentServerInfoEnvelopes(socket)).toHaveLength(1));
    socket.emit(
      "message",
      JSON.stringify({
        type: "session",
        message: {
          type: "shutdown_server_request",
          requestId: "shutdown-1",
        },
      }),
    );
    await Promise.resolve();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: expect.stringMatching(/^conn_/),
        transport: "relay",
        relayConnectionId: "relay-conn-1",
        clientId: "cid-control-log",
        sessionId: "mock-session-id",
        requestType: "shutdown_server_request",
        requestId: "shutdown-1",
        reason: "client_shutdown_rpc",
      }),
      "ws_control_rpc_received",
    );

    await server.close();
  });

  test("responds to top-level ping while provider diagnostic is still running", async () => {
    const server = createServer();
    const socket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-ping-during-provider-diagnostic",
    });

    const session = sessionMock.instances[0];
    const providerDiagnostic = holdNextSessionMessage(session);

    const sentBeforeDiagnostic = socket.sent.length;
    socket.emit(
      "message",
      JSON.stringify({
        type: "session",
        message: {
          type: "provider_diagnostic_request",
          provider: "grok",
          requestId: "slow-provider-diagnostic",
        },
      }),
    );
    await vi.waitFor(() => {
      expect(session.handleMessage).toHaveBeenCalledTimes(1);
    });

    socket.emit("message", JSON.stringify({ type: "ping" }));
    await Promise.resolve();

    expect(sentEnvelopes(socket).slice(sentBeforeDiagnostic)).toContainEqual({ type: "pong" });

    providerDiagnostic.finish();
    await Promise.resolve();
    await server.close();
  });

  test("routes later session requests while provider diagnostic is still running", async () => {
    const server = createServer();
    const socket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-session-request-during-provider-diagnostic",
    });

    const session = sessionMock.instances[0];
    const providerDiagnostic = holdNextSessionMessage(session);

    socket.emit(
      "message",
      JSON.stringify({
        type: "session",
        message: {
          type: "provider_diagnostic_request",
          provider: "grok",
          requestId: "slow-provider-diagnostic",
        },
      }),
    );
    await vi.waitFor(() => {
      expect(session.handleMessage).toHaveBeenCalledTimes(1);
    });

    socket.emit(
      "message",
      JSON.stringify({
        type: "session",
        message: {
          type: "ping",
          requestId: "second-session-request",
          clientSentAt: Date.now(),
        },
      }),
    );
    await vi.waitFor(() => {
      expect(session.handleMessage).toHaveBeenCalledTimes(2);
    });

    providerDiagnostic.finish();
    await Promise.resolve();
    await server.close();
  });

  test("sends rpc_error when an async session request fails", async () => {
    const server = createServer();
    const socket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-session-request-failure",
    });

    const session = sessionMock.instances[0];
    session.handleMessage.mockRejectedValueOnce(new Error("handler exploded"));

    const sentBeforeRequest = socket.sent.length;
    socket.emit(
      "message",
      JSON.stringify({
        type: "session",
        message: {
          type: "provider_diagnostic_request",
          provider: "grok",
          requestId: "failing-provider-diagnostic",
        },
      }),
    );

    await vi.waitFor(() => {
      expect(sentEnvelopes(socket).slice(sentBeforeRequest)).toContainEqual({
        type: "session",
        message: {
          type: "rpc_error",
          payload: {
            requestId: "failing-provider-diagnostic",
            requestType: "provider_diagnostic_request",
            error: "Invalid message: handler exploded",
            code: "invalid_message",
          },
        },
      });
    });

    await server.close();
  });

  test("reuses direct session when same clientId reconnects within grace window", async () => {
    const server = createServer();
    const clientId = "cid-direct-reconnect";

    const socket1 = new MockSocket();
    await attachDirectAndHello({
      server,
      socket: socket1,
      clientId,
    });
    expect(sessionMock.instances).toHaveLength(1);
    const session = sessionMock.instances[0];

    socket1.emit("close", 1006, "");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(session.cleanup).not.toHaveBeenCalled();

    const socket2 = new MockSocket();
    await attachDirectAndHello({
      server,
      socket: socket2,
      clientId,
    });
    expect(sessionMock.instances).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(session.cleanup).not.toHaveBeenCalled();

    await server.close();
  });

  test("reuses one session when switching from direct to relay with the same clientId", async () => {
    const server = createServer();
    const clientId = "cid-switch-path";

    const directSocket = new MockSocket();
    await attachDirectAndHello({
      server,
      socket: directSocket,
      clientId,
    });
    expect(sessionMock.instances).toHaveLength(1);
    const session = sessionMock.instances[0];

    const relaySocket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: relaySocket,
      clientId,
    });
    expect(sessionMock.instances).toHaveLength(1);

    const { onMessage } = session.args;
    expect(onMessage).toBeTypeOf("function");
    if (typeof onMessage === "function") {
      onMessage({
        type: "status",
        payload: { status: "ok" },
      });
    }

    expect(directSocket.sent.length).toBeGreaterThan(0);
    expect(relaySocket.sent.length).toBeGreaterThan(0);

    directSocket.emit("close", 1006, "");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(session.cleanup).not.toHaveBeenCalled();

    relaySocket.emit("close", 1006, "");
    await vi.advanceTimersByTimeAsync(90_000);
    expect(session.cleanup).toHaveBeenCalledTimes(1);

    await server.close();
  });

  test("cleans up relay session when reconnect grace expires", async () => {
    const server = createServer();
    const clientId = "cid-relay-grace-expire";

    const socket1 = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: socket1,
      clientId,
    });
    expect(sessionMock.instances).toHaveLength(1);
    const session = sessionMock.instances[0];

    socket1.emit("close", 1006, "");
    await vi.advanceTimersByTimeAsync(90_000);
    expect(session.cleanup).toHaveBeenCalledTimes(1);

    await server.close();
  });

  test("advertises current features in initial server_info", async () => {
    const server = createServer();
    const socket = new MockSocket();

    const serverInfo = await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-stable-project-identity",
    });

    expect(serverInfo.features?.stableProjectIdentity).toBe(true);
    expect(serverInfo.features?.canonicalSubmittedPrompts).toBe(true);
    expect(serverInfo.features?.providersSnapshotCwd).toBe(true);
    expect(serverInfo.features?.hopliteProvider).toBe(false);
    expect(serverInfo.features?.pluginLogs).toBe(true);
    expect(serverInfo.features?.workspaceMarkUnread).toBe(true);
    expect(serverInfo.features?.["terminal-input-mode-replay"]).toBe(true);
    expect(serverInfo.features?.["terminal-size-ownership"]).toBe(true);
    expect(serverInfo.features?.["terminal-grapheme-widths"]).toBe(true);
    expect(serverInfo.features?.agentTurnIdentity).toBeUndefined();
    expect(serverInfo.permissions).toEqual(DAEMON_PERMISSIONS);
    await server.close();
  });

  test("includes voice capabilities in initial server_info when speech readiness exists", async () => {
    const speechReadiness = createReadySpeechReadinessSnapshot();
    const server = createServer({ speechReadiness });

    const socket = new MockSocket();
    const serverInfo = (await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-server-info-capabilities",
    })) as {
      version?: unknown;
      capabilities?: {
        voice?: {
          dictation?: { enabled?: unknown; reason?: unknown };
          voice?: { enabled?: unknown; reason?: unknown };
        };
      };
    };
    expect(serverInfo.version).toBe(TEST_DAEMON_VERSION);
    expect(serverInfo.capabilities?.voice?.dictation?.enabled).toBe(
      speechReadiness.dictation.enabled,
    );
    expect(serverInfo.capabilities?.voice?.dictation?.reason).toBe("");
    expect(serverInfo.capabilities?.voice?.voice?.enabled).toBe(
      speechReadiness.realtimeVoice.enabled,
    );
    expect(serverInfo.capabilities?.voice?.voice?.reason).toBe("");

    await server.close();
  });

  test("broadcasts updated server_info when capabilities change", async () => {
    const server = createServer();

    const socket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-server-info-broadcast",
    });
    expect(sentServerInfoEnvelopes(socket)).toHaveLength(1);

    const speechReadiness = createReadySpeechReadinessSnapshot();
    server.publishSpeechReadiness(speechReadiness);
    expect(sentServerInfoEnvelopes(socket)).toHaveLength(2);

    const secondEnvelope = sentServerInfoEnvelopes(socket)[1];
    const secondPayload = parseServerInfoStatusPayload(secondEnvelope.message?.payload);
    expect(secondPayload?.capabilities?.voice?.dictation.enabled).toBe(true);
    expect(secondPayload?.capabilities?.voice?.voice.enabled).toBe(true);

    // Same readiness should not produce another server_info broadcast.
    server.publishSpeechReadiness(speechReadiness);
    expect(sentServerInfoEnvelopes(socket)).toHaveLength(2);

    await server.close();
  });

  test("includes temporary retry guidance while models are downloading", async () => {
    const server = createServer();
    const socket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-server-info-download-guidance",
    });
    expect(sentServerInfoEnvelopes(socket)).toHaveLength(1);

    server.publishSpeechReadiness(createDownloadInProgressSpeechReadinessSnapshot());
    expect(sentServerInfoEnvelopes(socket)).toHaveLength(2);

    const envelope = sentServerInfoEnvelopes(socket)[1];
    const payload = parseServerInfoStatusPayload(envelope.message?.payload);
    expect(payload?.capabilities?.voice?.dictation.enabled).toBe(true);
    expect(payload?.capabilities?.voice?.voice.enabled).toBe(true);
    expect(payload?.capabilities?.voice?.dictation.reason).toContain("Try again in a few minutes.");
    expect(payload?.capabilities?.voice?.voice.reason).toContain("Try again in a few minutes.");

    await server.close();
  });

  test("routes inbound terminal frames to session.handleBinaryFrame", async () => {
    const server = createServer();

    const socket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-binary-inbound",
    });
    expect(sessionMock.instances).toHaveLength(1);
    const session = sessionMock.instances[0];

    socket.emit(
      "message",
      Buffer.from(
        encodeTerminalStreamFrame({
          opcode: TerminalStreamOpcode.Input,
          slot: 9,
          payload: new TextEncoder().encode("ls\r"),
        }),
      ),
    );
    expect(session.handleBinaryFrame).toHaveBeenCalledTimes(1);
    const { frame } = BinaryFrameSchema.parse(session.handleBinaryFrame.mock.calls[0]?.[0]);
    expect(frame.opcode).toBe(TerminalStreamOpcode.Input);
    expect(frame.slot).toBe(9);
    expect(new TextDecoder().decode(frame.payload)).toBe("ls\r");

    await server.close();
  });

  test("sends status error when async binary frame handling fails", async () => {
    const server = createServer();

    const socket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-binary-inbound-failure",
    });
    expect(sessionMock.instances).toHaveLength(1);
    const session = sessionMock.instances[0];
    session.handleBinaryFrame.mockRejectedValueOnce(new Error("binary exploded"));

    const sentBeforeFrame = socket.sent.length;
    socket.emit(
      "message",
      Buffer.from(
        encodeTerminalStreamFrame({
          opcode: TerminalStreamOpcode.Input,
          slot: 11,
          payload: new TextEncoder().encode("pwd\r"),
        }),
      ),
    );

    await vi.waitFor(() => {
      expect(sentEnvelopes(socket).slice(sentBeforeFrame)).toContainEqual({
        type: "session",
        message: {
          type: "status",
          payload: {
            status: "error",
            message: "Invalid message: binary exploded",
          },
        },
      });
    });

    await server.close();
  });

  test("sends outbound terminal frames from session over websocket", async () => {
    const server = createServer();

    const socket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-binary-outbound",
    });
    expect(sessionMock.instances).toHaveLength(1);
    const session = sessionMock.instances[0];

    const { onBinaryMessage } = session.args;
    expect(onBinaryMessage).toBeTypeOf("function");
    if (typeof onBinaryMessage === "function") {
      onBinaryMessage(new Uint8Array([TerminalStreamOpcode.Output, 12, 0x6f, 0x6b]));
    }

    const terminalFrames = sentTerminalFrames(socket);
    expect(terminalFrames).toHaveLength(1);
    const frame = terminalFrames[0];
    expect(frame.opcode).toBe(TerminalStreamOpcode.Output);
    expect(frame.slot).toBe(12);
    expect(new TextDecoder().decode(frame.payload ?? new Uint8Array())).toBe("ok");

    await server.close();
  });
});
