import { ScheduleNotFoundError } from "./schedule/service.js";
import { FactoryRefusal } from "./factory/project/owner-writes.js";
import {
  createWorkspaceRuntimeStore,
  type WorkspaceRuntimeStore,
} from "./workspace-runtime-store/index.js";
import { createAgentMessageDeliveryStub } from "./test-utils/session-stubs.js";
import {
  createMessageReceiptsStub,
  createTestCreationService,
} from "./test-utils/session-stubs.js";
import { execSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { basename, dirname, join, resolve as resolvePath } from "path";
import pino from "pino";
import { NativeSessionBusyError } from "./agent/native-session-busy.js";
import { afterEach, describe, expect, test, vi } from "vitest";

import {
  assertPullRequestAutoMergeDisableReady,
  assertPullRequestAutoMergeEnableReady,
} from "../services/github-service.js";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import {
  SessionInboundMessageSchema,
  type WorkspaceDescriptorPayload,
} from "@getpaseo/protocol/messages";
import { HELD_REQUEST_CLASSES } from "./agent/import-hold.js";
import {
  decodeFileTransferFrame,
  decodePluginFrame,
  PluginFrameOpcode,
  encodeFileTransferFrame,
  FileTransferOpcode,
  type FileTransferFrame,
} from "@getpaseo/protocol/binary-frames/index";
import { PreviewsService } from "./previews/service.js";
import { ProviderLoginService } from "../services/provider-login/service.js";
import { PreviewStore } from "./previews/store.js";
import { resolveThreadExecutionNodeBinding, Session } from "./session.js";
import { ProviderUsageService } from "../services/quota-fetcher/service.js";
import { OwnerCommandLedger } from "./owner-command/owner-command-ledger.js";
import { OwnerCommandService } from "./owner-command/owner-command-service.js";
import {
  terminalCleanupRecordPath,
  terminalWorkerDirectory,
  writeTerminalCleanupRecord,
} from "../terminal/terminal-worker-record.js";
import { OWNER_PERMISSIONS, type DaemonPermission } from "./authorization/index.js";
import { SharingPolicy } from "./sharing/policy.js";
import { SharingState } from "./sharing/person-session-wiring.js";
import { SharingRuntime } from "./sharing/sharing-runtime.js";
import { DownloadTokenStore } from "./file-download/token-store.js";
import { StructuredAgentFallbackError } from "./agent/agent-response-loop.js";
import { createGraphStore } from "./runs/graph/store.js";
import { countRuns } from "./runs/view/graph-statistics.js";
import { AgentStorage, type StoredAgentRecord } from "./agent/agent-storage.js";
import {
  AgentManager,
  type AgentConfigEditOptions,
  type AgentManagerEvent,
  type AgentMetadataUpdate,
} from "./agent/agent-manager.js";
import { ImportHoldError } from "./agent/import-hold.js";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";
import type { QueueOperation } from "@getpaseo/protocol/message-queue";
import { MessageQueueService } from "./message-queue/service.js";
import { MessageQueueStore } from "./message-queue/store.js";
import { QueueAttachmentStore } from "./message-queue/attachments.js";
import type { ProviderSnapshotManager } from "./agent/provider-snapshot-manager.js";
import { WorkspaceLabelError, type WorkspaceLabelService } from "./workspace-labels/index.js";
import {
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
} from "./workspace-registry.js";
import { deriveProjectKey } from "./project-key.js";
import type { SessionOptions } from "./session.js";
import type { SessionInboundMessage, SessionOutboundMessage } from "./messages.js";
import {
  SIDEBAR_STRUCTURAL_PATCH_REFUSED,
  SidebarStructuralPatchError,
} from "@getpaseo/protocol/sidebar-tree";
import {
  effectivePresetFencePolicy,
  readPresetFencePolicyFile,
} from "./agent/lead-launch/fence-policy.js";
import {
  asSessionInternals as asSessionInternalsHelper,
  asAgentManager,
  asAgentStorage,
  asDownloadTokenStore,
  asPushNotifications,
  asScheduleService,
  asCheckoutDiffManager,
  asGitHubService,
  asWorkspaceGitService,
  asDaemonConfigStore,
  findByType,
  createProviderSnapshot,
  createProviderSnapshotManagerStub,
} from "./test-utils/session-stubs.js";
import { isPlatform } from "../test-utils/platform.js";
import {
  GitHubAuthenticationError,
  GitHubCliMissingError,
  GitHubCommandError,
  type GitHubService,
} from "../services/github-service.js";
import type { CheckDetails, ForgeService } from "../services/forge-service.js";
import type { GitHubPullRequestStatusFacts } from "../services/github-facts.js";

interface SessionHandlerInternals {
  interruptAgentIfRunning(agentId: string): Promise<void>;
  handleSendAgentMessage(
    agentId: string,
    text: string,
    messageId?: string,
    images?: Array<{ data: string; mimeType: string }>,
    attachments?: unknown[],
    runOptions?: unknown,
    options?: { spokenInput?: boolean },
  ): Promise<{ ok: true } | { ok: false; error: string }>;
  handleCheckoutMergeRequest(params: unknown): Promise<unknown>;
  handleCheckoutMergeFromBaseRequest(params: unknown): Promise<unknown>;
  handleCheckoutCommitRequest(params: unknown): Promise<unknown>;
  handleCheckoutPrCreateRequest(params: unknown): Promise<unknown>;
  handleCheckoutPrMergeRequest(params: unknown): Promise<unknown>;
  handleCheckoutForgeSetAutoMergeRequest(params: unknown): Promise<unknown>;
  handleCheckoutPullRequest(params: unknown): Promise<unknown>;
  handleCheckoutPushRequest(params: unknown): Promise<unknown>;
  handleCheckoutRefreshRequest(params: unknown): Promise<unknown>;
  handleCheckoutStatusRequest(params: unknown): Promise<unknown>;
  describeWorkspaceRecord(...args: unknown[]): Promise<WorkspaceDescriptorPayload>;
  describeWorkspaceRecordWithGitData(...args: unknown[]): Promise<WorkspaceDescriptorPayload>;
  handleValidateBranchRequest(params: unknown): Promise<unknown>;
  handleCheckoutSwitchBranchRequest(params: unknown): Promise<unknown>;
  handleBranchSuggestionsRequest(params: unknown): Promise<unknown>;
  handleStashListRequest(params: unknown): Promise<unknown>;
  handleStashSaveRequest(params: unknown): Promise<unknown>;
  handleStashPopRequest(params: unknown): Promise<unknown>;
  createPaseoWorktree(params: unknown): Promise<unknown>;
  handleStartWorkspaceScriptRequest(params: unknown): Promise<unknown>;
}

function asSessionInternals(session: Session): SessionHandlerInternals {
  return asSessionInternalsHelper<SessionHandlerInternals>(session);
}

function createBinaryMessageHandler(
  binaryMessages: Uint8Array[] | undefined,
): ((frame: Uint8Array) => void) | undefined {
  if (!binaryMessages) {
    return undefined;
  }
  return (frame) => {
    binaryMessages.push(frame);
  };
}

test("interruptAgentIfRunning rejects when graceful cancellation is refused", async () => {
  const agentId = "11111111-1111-4111-8111-111111111111";
  const session = createSessionForTest({
    agentManager: {
      getAgent: vi.fn(() => ({ id: agentId, provider: "codex", lifecycle: "running" })),
      hasInFlightRun: vi.fn(() => true),
      cancelAgentRun: vi.fn(async () => ({ status: "refused" as const })),
    },
  });

  await expect(asSessionInternals(session).interruptAgentIfRunning(agentId)).rejects.toThrow(
    "active run cancellation was not acknowledged",
  );
});

test("cancel_agent_request reports refusal only through its response", async () => {
  const agentId = "11111111-1111-4111-8111-111111111111";
  const messages: SessionOutboundMessage[] = [];
  const getAgent = vi
    .fn()
    .mockReturnValueOnce({ id: agentId, provider: "codex", lifecycle: "running" })
    .mockReturnValue(null);
  const session = createSessionForTest({
    messages,
    agentManager: {
      getAgent,
      hasInFlightRun: vi.fn(() => true),
      cancelAgentRun: vi.fn(async () => ({ status: "refused" as const })),
    },
  });

  await session.handleMessage({
    type: "cancel_agent_request",
    agentId,
    requestId: "cancel-refused",
  });

  expect(messages).toEqual([
    {
      type: "cancel_agent_response",
      payload: {
        requestId: "cancel-refused",
        agentId,
        agent: null,
        error:
          "Cannot stop agent 11111111-1111-4111-8111-111111111111 because its active run cancellation was not acknowledged",
      },
    },
  ]);
});

test("a person session is opened and answered by the sharing guard alone", async () => {
  const at = "2026-12-24T00:00:00.000Z";
  const person = {
    id: "per_ana",
    displayName: "Ana",
    avatarUrl: null,
    identities: [],
    createdAt: at,
    disabledAt: null,
    signInsEndedAt: null,
  };
  const threads: Record<string, string> = {
    "t-open": "open",
    "t-stored": "open",
    "t-hidden": "hid",
  };
  const snapshot = {
    spaces: [],
    placements: ["open", "hid"].map((workspaceId) => ({
      workspaceId,
      spaceId: null,
      execution: { mode: "unset" as const },
      updatedAt: at,
    })),
    privateMarks: [],
    grants: [
      {
        id: "g1",
        subject: { kind: "person" as const, id: person.id },
        place: { kind: "workspace" as const, id: "open" },
        capabilities: ["place.read" as const, "thread.read" as const],
        preset: null,
        issuerPrincipalId: "owner",
        createdAt: at,
        expiresAt: null,
      },
    ],
    groups: [],
    persons: [person],
  };
  const personSessions = {
    refresh: vi.fn(async () => {}),
    // No case below lists anything.
    reachOf: (): never => {
      throw new Error("no listing here");
    },
    viewFor: () => ({
      persons: snapshot.persons,
      policy: new SharingPolicy({
        snapshot,
        workspaceOfThread: (threadId) => threads[threadId] ?? null,
        parentOfThing: () => null,
        readySandboxTargets: new Set(),
        now: new Date(at),
      }),
    }),
  };
  // A saved thread whose provider cannot be read passively: an owner's read resumes it.
  const record = {
    id: "t-stored",
    provider: "opencode",
    cwd: "/tmp",
    createdAt: at,
    updatedAt: at,
    lastActivityAt: at,
    lastUserMessageAt: null,
    title: null,
    labels: {},
    lastStatus: "closed",
    lastModeId: null,
    config: {},
    persistence: { provider: "opencode", sessionId: "saved" },
    archivedAt: null,
  };
  const providers = createProviderSnapshotManagerStub();
  providers.listRegisteredProviderIds.mockReturnValue(["opencode"]);
  const attempt = async (principalId: string, request: SessionInboundMessage) => {
    const messages: SessionOutboundMessage[] = [];
    const agentManager = {
      getAgent: vi.fn(() => null),
      hasCompleteRetainedTimeline: vi.fn(() => false),
      needsTimelineHydration: vi.fn(() => false),
      getRetiredInternalAgent: vi.fn(() => null),
      getRegisteredProviderIds: vi.fn(() => ["opencode"]),
      resumeAgentFromPersistence: vi.fn(async () => {
        throw new Error("resumed through the provider");
      }),
    };
    const session = createSessionForTest({
      messages,
      principalId,
      permissions: principalId === "owner" ? OWNER_PERMISSIONS : [],
      personSessions,
      signedInAt: new Date(at),
      providerSnapshotManager: providers.manager,
      agentManager,
      agentStorage: { get: vi.fn(async () => record), list: vi.fn(async () => [record]) },
    });
    await session.handleMessage(request);
    return { session, messages, agentManager };
  };
  const refusal = (requestId: string, requestType: string) => ({
    type: "rpc_error",
    payload: { requestId, requestType, error: "access_denied", code: "access_denied" },
  });
  const ana = "person:per_ana";

  // A forbidden operation and an unreadable thread get the same answer, which names neither.
  const forbidden = await attempt(ana, {
    type: "delete_agent_request",
    requestId: "r1",
    agentId: "t-open",
  });
  expect(forbidden.messages).toEqual([refusal("r1", "delete_agent_request")]);
  const hidden = await attempt(ana, {
    type: "fetch_agent_request",
    requestId: "r2",
    agentId: "t-hidden",
  });
  expect(hidden.messages).toEqual([refusal("r2", "fetch_agent_request")]);

  // The guard opens what permissions never would, and marks what it lets out.
  const ping = await attempt(ana, { type: "ping", requestId: "r3" });
  expect(ping.messages.map((message) => message.type)).toEqual(["pong"]);
  expect(ping.session.personDelivery(ping.messages[0])).toBe(ping.messages[0]);

  // Reading a saved thread that needs its provider is refused before any load.
  const timeline: SessionInboundMessage = {
    type: "fetch_agent_timeline_request",
    requestId: "r4",
    agentId: "t-stored",
  };
  const read = await attempt(ana, timeline);
  expect(read.agentManager.hasCompleteRetainedTimeline).toHaveBeenCalled();
  expect(read.agentManager.resumeAgentFromPersistence).not.toHaveBeenCalled();
  expect(read.messages).toEqual([refusal("r4", "fetch_agent_timeline_request")]);
  // The owner's same read goes on to the loader, which this fake cannot satisfy.
  const ownerRead = await attempt("owner", timeline);
  expect(ownerRead.messages.map((message) => message.type)).toEqual([
    "fetch_agent_timeline_response",
  ]);

  // Outbound: nothing about an unreadable thread, and nothing the guard did not produce.
  const stream = (agentId: string): SessionOutboundMessage => ({
    type: "agent_stream",
    payload: {
      agentId,
      timestamp: new Date(at),
      event: { type: "turn_started", provider: "codex" },
    },
  });
  const { session, messages } = ping;
  messages.length = 0;
  session.publish(stream("t-hidden"));
  expect(messages).toEqual([]);
  expect(session.personDelivery(stream("t-open"))).toBeNull();

  // Without sharing state, or as a gateway, the session can do nothing at all.
  const closed = createSessionForTest({ messages, principalId: ana, permissions: [] });
  await closed.handleMessage({ type: "ping", requestId: "r5" });
  expect(messages).toEqual([refusal("r5", "ping")]);
  messages.length = 0;
  const gateway = createSessionForTest({
    messages,
    principalId: "gateway:g1",
    permissions: [],
    personSessions,
    signedInAt: new Date(at),
  });
  await gateway.handleMessage({ type: "ping", requestId: "r6" });
  expect(messages).toEqual([]);
});

test("a person's listing is their own reach, and follows a revoked grant and a new thread", async () => {
  const at = "2026-12-24T00:00:00.000Z";
  const home = mkdtempSync(join(tmpdir(), "person-listing-"));
  // 300 saved threads; the person reads the one workspace that holds a single thread.
  const records = new Map(
    Array.from({ length: 300 }, (_, index) => {
      const id = index === 0 ? "t-open" : `t-hidden-${index}`;
      const workspaceId = index === 0 ? "open" : "hid";
      return [id, createStoredAgentRecord({ id, cwd: "/tmp", workspaceId, updatedAt: at })];
    }),
  );
  const state = new SharingState({
    paseoHome: home,
    threads: { live: () => null, stored: (id) => records.get(id) ?? null },
  });
  try {
    const { store } = state;
    await store.setWorkspaceSpace("open", null, "owner");
    await store.setWorkspaceSpace("hid", null, "owner");
    const { token } = await store.createInvite(
      {
        place: { kind: "workspace", id: "open" },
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
      subject: "ana",
      email: "ana@example.com",
      emailVerified: true,
      displayName: "Ana",
      avatarUrl: null,
    });
    const messages: SessionOutboundMessage[] = [];
    const signedInAt = new Date();
    const observeWorkspaces = vi.fn(() => () => {});
    const session = createSessionForTest({
      messages,
      principalId: `person:${person.id}`,
      permissions: [],
      personSessions: state,
      signedInAt,
      agentStorage: {
        get: vi.fn(async (id: string) => records.get(id) ?? null),
        list: vi.fn(async () => [...records.values()]),
      },
      workspaceRegistry: {
        subscribeToMutations: observeWorkspaces,
        get: vi.fn(async (workspaceId: string) =>
          createPersistedWorkspaceRecord({
            workspaceId,
            projectId: "prj_1",
            cwd: "/tmp",
            kind: "directory",
            displayName: workspaceId,
            createdAt: at,
            updatedAt: at,
          }),
        ),
      },
    });
    session.projectRegistry.get = async () =>
      createPersistedProjectRecord({
        projectId: "prj_1",
        rootPath: "/tmp",
        kind: "non_git",
        displayName: "Owner project",
        createdAt: at,
        updatedAt: at,
      });
    state.attach({
      personId: person.id,
      signedInAt,
      close: () => {},
      changed: (before, after) => session.personVisibilityChanged(before, after),
    });
    const listed = (type: string) =>
      messages.flatMap((message) =>
        message.type === type ? [message.payload as Record<string, unknown>] : [],
      );
    const ids = (entries: unknown) =>
      (entries as Array<{ id?: string; agent?: { id: string } }>).map(
        (entry) => entry.agent?.id ?? entry.id,
      );

    await session.handleMessage({
      type: "fetch_agents_request",
      requestId: "r1",
      subscribe: { subscriptionId: "threads" },
    });
    await session.handleMessage({
      type: "fetch_workspaces_request",
      requestId: "r2",
      subscribe: { subscriptionId: "workspaces" },
    });
    const [threads] = listed("fetch_agents_response");
    const [workspaces] = listed("fetch_workspaces_response");
    expect(ids(threads.entries)).toEqual(["t-open"]);
    expect(ids(workspaces.entries)).toEqual(["open"]);
    const onePage = { nextCursor: null, prevCursor: null, hasMore: false };
    expect(threads.pageInfo).toEqual(onePage);
    expect(workspaces.pageInfo).toEqual(onePage);
    // The guest's feeds start none of the owner's workspace observers.
    expect(observeWorkspaces).not.toHaveBeenCalled();

    // Asking again replaces a feed: 50 subscriptions of each kind leave one of each.
    const tab = {};
    session.updateClientCapabilities({ [CLIENT_CAPS.ownedSubscriptions]: true }, tab);
    for (let asked = 0; asked < 50; asked += 1) {
      const requestId = `again-${asked}`;
      await session.handleMessage({ type: "fetch_agents_request", requestId, subscribe: {} }, tab);
      await session.handleMessage(
        { type: "fetch_workspaces_request", requestId, subscribe: {} },
        tab,
      );
      await session.handleMessage(
        {
          type: "session.events.set_subscription.request",
          requestId,
          events: ["agent_attention_required"],
        },
        tab,
      );
    }
    const { delivery } = session as unknown as {
      delivery: {
        sourceRegistrationCount(source: object): number;
        detach(source: object): Promise<void>;
      };
    };
    expect(delivery.sourceRegistrationCount(tab)).toBe(3);
    expect(observeWorkspaces).not.toHaveBeenCalled();
    await delivery.detach(tab);
    messages.length = 0;
    await session.handleMessage({ type: "ping", requestId: "settled" });
    messages.length = 0;
    // A cursor, a filter or a sync counter is refused: there is only the whole list.
    await session.handleMessage({
      type: "fetch_agents_request",
      requestId: "r3",
      page: { limit: 1, cursor: "forged" },
    });
    expect(listed("rpc_error").map((payload) => payload.code)).toEqual(["access_denied"]);

    // A thread saved into the readable workspace reaches the open list; one elsewhere does not.
    const updates = (
      session as unknown as {
        agentUpdates: { emitStoredRecord(record: StoredAgentRecord): Promise<unknown> };
      }
    ).agentUpdates;
    for (const [id, workspaceId] of [
      ["t-new", "open"],
      ["t-elsewhere", "hid"],
    ]) {
      const record = createStoredAgentRecord({ id, cwd: "/tmp", workspaceId, updatedAt: at });
      records.set(id, record);
      await updates.emitStoredRecord(record);
    }
    const changes = () =>
      [...listed("agent_update"), ...listed("workspace_update")].map((payload) => [
        payload.kind,
        payload.agentId ?? payload.id ?? (payload.agent as { id: string }).id,
      ]);
    expect(changes()).toEqual([["upsert", "t-new"]]);

    // Revoking the grant removes exactly what this session was shown.
    messages.length = 0;
    const [grant] = (await store.snapshot()).snapshot.grants;
    await store.removeGrant(grant.id, "owner");
    await vi.waitFor(() =>
      expect(changes()).toEqual([
        ["remove", "t-open"],
        ["remove", "t-new"],
        ["remove", "open"],
      ]),
    );
  } finally {
    state.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("sharing management answers the full owner and nobody else", async () => {
  const home = mkdtempSync(join(tmpdir(), "sharing-management-"));
  const state = new SharingState({
    paseoHome: home,
    threads: { live: () => null, stored: () => null },
  });
  const management = new SharingRuntime(
    {
      googleClientId: "client.apps.googleusercontent.com",
      gatewayCredentialHash: "0".repeat(64),
      linkSocketPath: join(home, "link.sock"),
      linkSocketMode: 0o600,
    },
    { paseoHome: home, state, attach: async () => {}, logger: { info() {}, warn() {} } },
  );
  const ask = async (options: SessionForTestOptions) => {
    const messages: SessionOutboundMessage[] = [];
    const { credential = "password", ...rest } = options as SessionForTestOptions & {
      credential?: "password" | "local" | "open";
    };
    const session = createSessionForTest({
      messages,
      sharingManagement: management,
      clientType: "browser",
      ...rest,
    });
    const source = {};
    session.setSourceCredential(source, credential);
    await session.handleMessage({ type: "sharing.get_overview.request", requestId: "r1" }, source);
    return messages;
  };
  const overviewOf = (messages: SessionOutboundMessage[]) =>
    messages.flatMap((message) =>
      message.type === "sharing.get_overview.response" ? [message.payload] : [],
    );
  try {
    const [owner] = overviewOf(await ask({ principalId: "owner" }));
    expect(owner.error).toBeNull();
    expect(owner.overview).toMatchObject({ people: [], grants: [] });

    // An owner session whose hello narrowed its permissions, and a service that holds
    // every permission, never reach the operation.
    const narrowed = OWNER_PERMISSIONS.filter((permission) => permission !== "access.manage");
    const refused = [
      await ask({ principalId: "owner", permissions: narrowed }),
      await ask({ principalId: "service:svc_1", permissions: OWNER_PERMISSIONS }),
    ];
    for (const messages of refused) {
      expect(overviewOf(messages)).toEqual([]);
      expect(messages.map((message) => message.type)).toEqual(["rpc_error"]);
    }
    // A local process admitted as the owner through the credential file is not the owner's app.
    const local = await ask({ principalId: "owner", credential: "local" } as SessionForTestOptions);
    expect(local).toMatchObject([{ type: "rpc_error", payload: { code: "access_denied" } }]);
    // Nor is anything on a daemon with no password, where a client names its own type.
    const open = await ask({ principalId: "owner", credential: "open" } as SessionForTestOptions);
    expect(open).toMatchObject([{ type: "rpc_error", payload: { code: "access_denied" } }]);
    // A plugin session has no principal. It gets the one refusal and no data.
    expect(overviewOf(await ask({ principalId: null }))).toEqual([
      {
        requestId: "r1",
        error: { code: "access_denied", message: "access_denied" },
        overview: null,
      },
    ]);
    // With sharing off there is nothing to ask.
    const off = await ask({ principalId: "owner", sharingManagement: undefined });
    expect(off).toMatchObject([{ type: "rpc_error", payload: { code: "sharing_off" } }]);
  } finally {
    state.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("a send refused for a held native session carries the refusal; a service cannot copy", async () => {
  const agentId = "22222222-2222-4222-8222-222222222222";
  const record = {
    id: agentId,
    provider: "codex",
    cwd: "/tmp",
    createdAt: "2026-12-07T00:00:00.000Z",
    updatedAt: "2026-12-07T00:00:00.000Z",
    lastActivityAt: "2026-12-07T00:00:00.000Z",
    lastUserMessageAt: null,
    title: null,
    labels: {},
    lastStatus: "closed",
    lastModeId: null,
    config: {},
    persistence: { provider: "codex", sessionId: "held-thread" },
    archivedAt: null,
  };
  let copied = false;
  const continueInNativeCopy = vi.fn(async () => {
    copied = true;
  });
  const agentManager = {
    getAgent: vi.fn(() => (copied ? { id: agentId, provider: "codex" } : null)),
    needsTimelineHydration: vi.fn(() => false),
    hasCompleteRetainedTimeline: vi.fn(() => false),
    fetchSavedTimeline: vi.fn(async () => ({
      epoch: "saved",
      reset: false,
      staleCursor: false,
      gap: false,
      window: { minSeq: 0, maxSeq: 0, nextSeq: 1 },
      startSeq: null,
      endSeq: null,
      hasOlder: false,
      hasNewer: false,
      rows: [],
    })),
    waitForAgentClose: vi.fn(async () => undefined),
    getRetiredInternalAgent: vi.fn(() => null),
    getRegisteredProviderIds: vi.fn(() => ["codex"]),
    resumeAgentFromPersistence: vi.fn(async () => {
      throw new NativeSessionBusyError({
        provider: "codex",
        sessionId: "held-thread",
        holder: { kind: "chatgpt_desktop" },
        canContinueInCopy: true,
      });
    }),
    continueInNativeCopy,
  };
  const agentStorage = { get: vi.fn(async () => record), list: vi.fn(async () => [record]) };
  const messages: SessionOutboundMessage[] = [];
  const owner = createSessionForTest({ messages, agentManager, agentStorage });
  await owner.handleMessage({
    type: "fetch_agent_timeline_request",
    requestId: "read-without-snapshot",
    agentId,
    includeAgent: false,
  });
  expect(messages).toContainEqual(
    expect.objectContaining({
      type: "fetch_agent_timeline_response",
      payload: expect.objectContaining({
        requestId: "read-without-snapshot",
        agent: null,
        error: null,
      }),
    }),
  );
  expect(agentManager.resumeAgentFromPersistence).not.toHaveBeenCalled();

  await owner.handleMessage({
    type: "send_agent_message_request",
    requestId: "send-held",
    agentId,
    text: "continue the build",
  });
  expect(messages).toContainEqual({
    type: "send_agent_message_response",
    payload: expect.objectContaining({
      requestId: "send-held",
      accepted: false,
      refusal: {
        kind: "native_session_busy",
        sessionId: "held-thread",
        holder: { kind: "chatgpt_desktop" },
        canContinueInCopy: true,
      },
    }),
  });

  // A thread the daemon will refuse to copy is not offered a copy either.
  const governed = {
    ...record,
    config: { controllerExecutionId: "33333333-3333-4333-8333-333333333333" },
  };
  agentStorage.get.mockImplementation(async () => governed);
  await owner.handleMessage({
    type: "send_agent_message_request",
    requestId: "send-governed",
    agentId,
    text: "continue the build",
  });
  expect(messages).toContainEqual({
    type: "send_agent_message_response",
    payload: expect.objectContaining({
      requestId: "send-governed",
      refusal: expect.objectContaining({ canContinueInCopy: false }),
    }),
  });
  agentStorage.get.mockImplementation(async () => record);

  const serviceMessages: SessionOutboundMessage[] = [];
  const service = createSessionForTest({
    messages: serviceMessages,
    principalId: "service:scheduler",
    agentManager,
    agentStorage,
  });
  await service.handleMessage({
    type: "agent.native_session.continue_in_copy.request",
    requestId: "copy-held",
    agentId,
    expectedSessionId: "held-thread",
  });
  expect(continueInNativeCopy).not.toHaveBeenCalled();
  expect(serviceMessages).toContainEqual(
    expect.objectContaining({
      payload: expect.objectContaining({ requestId: "copy-held", code: "access_denied" }),
    }),
  );

  await owner.handleMessage({
    type: "agent.native_session.continue_in_copy.request",
    requestId: "copy-owner",
    agentId,
    expectedSessionId: "held-thread",
  });
  expect(continueInNativeCopy).toHaveBeenCalledExactlyOnceWith(agentId, {
    expectedSessionId: "held-thread",
  });
  expect(messages).toContainEqual({
    type: "agent.native_session.continue_in_copy.response",
    payload: { requestId: "copy-owner", agentId, accepted: true, error: null },
  });
});

test("create_agent_request refuses tool access settings from a non-owner principal", async () => {
  const messages: SessionOutboundMessage[] = [];
  const createAgent = vi.fn();
  const session = createSessionForTest({
    messages,
    principalId: null,
    agentManager: { createAgent },
  });

  await session.handleMessage({
    type: "create_agent_request",
    requestId: "create-tool-less",
    config: { provider: "claude", cwd: "/tmp", toolAccess: "none" },
    labels: {},
  });

  expect(createAgent).not.toHaveBeenCalled();
  expect(messages).toContainEqual({
    type: "status",
    payload: expect.objectContaining({
      status: "agent_create_failed",
      requestId: "create-tool-less",
      errorCode: "tool_access_forbidden",
    }),
  });
});

test("legacy cancel_agent_request reports refusal through the activity log", async () => {
  const agentId = "11111111-1111-4111-8111-111111111111";
  const messages: SessionOutboundMessage[] = [];
  const session = createSessionForTest({
    messages,
    agentManager: {
      getAgent: vi.fn(() => ({ id: agentId, provider: "codex", lifecycle: "running" })),
      hasInFlightRun: vi.fn(() => true),
      cancelAgentRun: vi.fn(async () => ({ status: "refused" as const })),
    },
  });

  await session.handleMessage({ type: "cancel_agent_request", agentId });

  expect(messages).toEqual([
    {
      type: "activity_log",
      payload: {
        id: expect.any(String),
        timestamp: expect.any(Date),
        type: "error",
        content:
          "Failed to cancel running agent on request: Cannot stop agent 11111111-1111-4111-8111-111111111111 because its active run cancellation was not acknowledged",
      },
    },
  ]);
});

const checkoutGitMocks = vi.hoisted(() => ({
  checkoutResolvedBranch: vi.fn(),
  commitChanges: vi.fn(),
  createPullRequest: vi.fn(),
  getCachedCheckoutShortstat: vi.fn(),
  getCheckoutStatus: vi.fn(),
  listBranchSuggestions: vi.fn(),
  mergeFromBase: vi.fn(),
  mergeToBase: vi.fn(),
  pullCurrentBranch: vi.fn(),
  pushCurrentBranch: vi.fn(),
  renameCurrentBranch: vi.fn(),
  resolveBranchCheckout: vi.fn(),
  warmCheckoutShortstatInBackground: vi.fn(),
}));

const agentResponseMocks = vi.hoisted(() => ({
  generateStructuredAgentResponseWithFallback: vi.fn(),
}));

const spawnMocks = vi.hoisted(() => ({
  spawnWorkspaceScript: vi.fn(),
}));

const gitCommandMocks = vi.hoisted(() => ({
  runGitCommand: vi.fn(),
}));

const paseoWorktreeServiceMocks = vi.hoisted(() => ({
  createPaseoWorktree: vi.fn(),
}));

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

vi.mock("../utils/checkout-git.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/checkout-git.js")>();
  return {
    ...actual,
    checkoutResolvedBranch: checkoutGitMocks.checkoutResolvedBranch,
    commitChanges: checkoutGitMocks.commitChanges,
    createPullRequest: checkoutGitMocks.createPullRequest,
    getCachedCheckoutShortstat: checkoutGitMocks.getCachedCheckoutShortstat,
    getCheckoutStatus: checkoutGitMocks.getCheckoutStatus,
    listBranchSuggestions: checkoutGitMocks.listBranchSuggestions,
    mergeFromBase: checkoutGitMocks.mergeFromBase,
    mergeToBase: checkoutGitMocks.mergeToBase,
    pullCurrentBranch: checkoutGitMocks.pullCurrentBranch,
    pushCurrentBranch: checkoutGitMocks.pushCurrentBranch,
    renameCurrentBranch: checkoutGitMocks.renameCurrentBranch,
    resolveBranchCheckout: checkoutGitMocks.resolveBranchCheckout,
    warmCheckoutShortstatInBackground: checkoutGitMocks.warmCheckoutShortstatInBackground,
  };
});

vi.mock("./paseo-worktree-service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./paseo-worktree-service.js")>();
  return {
    ...actual,
    createPaseoWorktree: paseoWorktreeServiceMocks.createPaseoWorktree,
  };
});

vi.mock("../utils/run-git-command.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/run-git-command.js")>();
  return {
    ...actual,
    runGitCommand: gitCommandMocks.runGitCommand,
  };
});

vi.mock("./agent/agent-response-loop.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./agent/agent-response-loop.js")>();
  return {
    ...actual,
    generateStructuredAgentResponseWithFallback:
      agentResponseMocks.generateStructuredAgentResponseWithFallback,
  };
});

vi.mock("./worktree-bootstrap.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./worktree-bootstrap.js")>();
  return {
    ...actual,
    spawnWorkspaceScript: spawnMocks.spawnWorkspaceScript,
  };
});

interface SessionForTestOptions {
  graphRuns?: SessionOptions["graphRuns"];
  savedGraphs?: SessionOptions["savedGraphs"];
  graphPractice?: SessionOptions["graphPractice"];
  worktreeStorage?: SessionOptions["worktreeStorage"];
  maintenanceRestart?: SessionOptions["maintenanceRestart"];
  coordinatorBootstrap?: SessionOptions["coordinatorBootstrap"];
  workspaceRuntimeStore?: WorkspaceRuntimeStore;
  sendToSource?: SessionOptions["onMessageToSource"];
  clientId?: string;
  ownerCommands?: SessionOptions["ownerCommands"];
  principalId?: SessionOptions["principalId"];
  personSessions?: SessionOptions["personSessions"];
  sharingManagement?: SessionOptions["sharingManagement"];
  signedInAt?: Date;
  permissions?: readonly DaemonPermission[];
  agentManager?: { [K in keyof SessionOptions["agentManager"]]?: unknown };
  messageQueue?: MessageQueueService;
  agentStorage?: { [K in keyof SessionOptions["agentStorage"]]?: unknown };
  github?: Partial<ForgeService & GitHubService>;
  checkoutDiffManager?: { scheduleRefreshForCwd: ReturnType<typeof vi.fn> };
  workspaceGitService?: {
    getCheckout?: ReturnType<typeof vi.fn>;
    getCheckoutDiff?: ReturnType<typeof vi.fn>;
    getSnapshot?: ReturnType<typeof vi.fn>;
    suggestBranchesForCwd?: ReturnType<typeof vi.fn>;
    listStashes?: ReturnType<typeof vi.fn>;
    validateBranchRef?: ReturnType<typeof vi.fn>;
    hasLocalBranch?: ReturnType<typeof vi.fn>;
    resolveRepoRemoteUrl?: ReturnType<typeof vi.fn>;
    resolveRepoRoot?: ReturnType<typeof vi.fn>;
    resolveForge?: ReturnType<typeof vi.fn>;
    getWorkspaceGitMetadata?: ReturnType<typeof vi.fn>;
    getProjectSlug?: ReturnType<typeof vi.fn>;
  };
  workspaceRegistry?: { get: ReturnType<typeof vi.fn> };
  projectRegistry?: Partial<SessionOptions["projectRegistry"]>;
  terminalManager?: SessionOptions["terminalManager"];
  serviceProxy?: SessionOptions["serviceProxy"];
  scriptRuntimeStore?: SessionOptions["scriptRuntimeStore"];
  getDaemonTcpPort?: () => number | null;
  getDaemonTcpHost?: () => string | null;
  providerSnapshotManager?: ProviderSnapshotManager;
  providerUsageService?: SessionOptions["providerUsageService"];
  hubExecutionAgents?: SessionOptions["hubExecutionAgents"];
  stt?: SessionOptions["stt"];
  voice?: SessionOptions["voice"];
  paseoHome?: string;
  projectsFolder?: SessionOptions["projectsFolder"];
  serverId?: SessionOptions["serverId"];
  daemonVersion?: SessionOptions["daemonVersion"];
  daemonRuntimeConfig?: SessionOptions["daemonRuntimeConfig"];
  downloadTokenStore?: SessionOptions["downloadTokenStore"];
  pushNotifications?: SessionOptions["pushNotifications"];
  webPush?: SessionOptions["webPush"];
  messages?: unknown[];
  targetedMessages?: Array<{ source: object; message: SessionOutboundMessage }>;
  binaryMessages?: Uint8Array[];
  targetedBinaryMessages?: Array<{ source: object; frame: Uint8Array }>;
  clientCapabilities?: SessionOptions["clientCapabilities"];
  pluginRuntime?: SessionOptions["pluginRuntime"];
  orchestrationSkills?: SessionOptions["orchestrationSkills"];
  workspaceLabelService?: WorkspaceLabelService;
  clientType?: SessionOptions["clientType"];
  executionNodes?: SessionOptions["executionNodes"];
  daemonConfigStore?: Parameters<typeof asDaemonConfigStore>[0];
  providerLoginService?: SessionOptions["providerLoginService"];
  scheduleService?: Parameters<typeof asScheduleService>[0];
  sidebarState?: { change: ReturnType<typeof vi.fn> };
}

function responseErrorCode(message: SessionOutboundMessage): unknown {
  return "payload" in message && message.payload && "errorCode" in message.payload
    ? message.payload.errorCode
    : null;
}

function createSessionForTest(options: SessionForTestOptions = {}): Session {
  const logger = pino({ level: "silent" });
  const github = options.github ?? {
    invalidate: vi.fn(),
    searchIssuesAndPrs: vi.fn(),
    createPullRequest: vi.fn(),
    mergePullRequest: vi.fn(),
  };
  const checkoutDiffManager = options.checkoutDiffManager ?? {
    scheduleRefreshForCwd: vi.fn(),
  };
  const workspaceGitService = {
    getCheckout: vi.fn(),
    getCheckoutDiff: vi.fn(),
    getSnapshot: vi.fn(),
    suggestBranchesForCwd: vi.fn(),
    listStashes: vi.fn(),

    validateBranchRef: vi.fn(),
    hasLocalBranch: vi.fn(),
    resolveRepoRemoteUrl: vi.fn(),
    resolveRepoRoot: vi.fn(),
    getWorkspaceGitMetadata: vi.fn(),
    resolveForge: vi.fn().mockResolvedValue({ forge: "github", service: github }),
    // Mirror production: invalidateForge resolves the forge and busts the
    // adapter's cache. The resolved forge here is github, so delegate to it.
    invalidateForge: vi.fn((cwd: string) => github.invalidate({ cwd })),
    getProjectSlug: vi.fn(),
    ...options.workspaceGitService,
  };
  const messages = options.messages ?? [];

  const sessionOptions: SessionOptions = {
    maintenanceRestart: options.maintenanceRestart,
    workspaceRuntimeStore: options.workspaceRuntimeStore ?? createWorkspaceRuntimeStore(),
    messageReceipts: createMessageReceiptsStub(),
    agentMessages: createAgentMessageDeliveryStub(),
    ownerCommands: options.ownerCommands,
    graphRuns: options.graphRuns,
    savedGraphs: options.savedGraphs,
    graphPractice: options.graphPractice,
    worktreeStorage: options.worktreeStorage,
    creationService: createTestCreationService(),
    clientId: options.clientId ?? "test-client",
    ...(options.principalId !== undefined ? { principalId: options.principalId } : {}),
    personSessions: options.personSessions,
    sharingManagement: options.sharingManagement,
    signedInAt: options.signedInAt,
    onMessage: (message) => messages.push(message),
    ...(options.targetedMessages
      ? {
          onMessageToSource: (source: object, message: SessionOutboundMessage) =>
            options.targetedMessages?.push({ source, message }),
        }
      : {
          onMessageToSource: (_source: object, message: SessionOutboundMessage) =>
            messages.push(message),
        }),
    onBinaryMessage: createBinaryMessageHandler(options.binaryMessages),
    ...(options.targetedBinaryMessages
      ? {
          onBinaryMessageToSource: async (source: object, frame: Uint8Array) => {
            options.targetedBinaryMessages?.push({ source, frame });
          },
        }
      : {}),
    clientCapabilities: options.clientCapabilities,
    logger,
    downloadTokenStore: options.downloadTokenStore ?? asDownloadTokenStore(),
    pushNotifications: options.pushNotifications ?? asPushNotifications(),
    webPush: options.webPush,
    paseoHome: options.paseoHome ?? "/tmp/paseo-home",
    ...(options.projectsFolder ? { projectsFolder: options.projectsFolder } : {}),
    messageQueue: options.messageQueue,
    agentManager: asAgentManager({
      listAgents: vi.fn(() => []),
      listProviderSubagentActivity: vi.fn(() => []),
      subscribe: vi.fn(() => () => {}),
      // The import hold reads a named thread before owner-only requests; none is loaded here.
      getAgent: vi.fn(() => undefined),
      ...options.agentManager,
    }),
    agentStorage: asAgentStorage({
      get: vi.fn().mockResolvedValue(undefined),
      list: vi.fn().mockResolvedValue([]),
      ...options.agentStorage,
    }),
    projectRegistry: {
      list: vi.fn().mockResolvedValue([]),
      get: vi.fn(),
      getOrCreateActiveByRoot: vi.fn(),
      upsert: vi.fn(),
      archive: vi.fn(),
      remove: vi.fn(),
      initialize: vi.fn(),
      existsOnDisk: vi.fn(),
      ...options.projectRegistry,
    },
    workspaceRegistry: options.workspaceRegistry ?? {
      get: vi.fn(),
      list: vi.fn().mockResolvedValue([]),
    },
    coordinatorBootstrap: options.coordinatorBootstrap,
    executionNodes: options.executionNodes,
    workspaceLabelService: options.workspaceLabelService,
    scheduleService: asScheduleService(options.scheduleService),
    checkoutDiffManager: asCheckoutDiffManager(checkoutDiffManager),
    github: asGitHubService(github),
    workspaceGitService: asWorkspaceGitService(workspaceGitService),
    daemonConfigStore: asDaemonConfigStore({
      readServicePorts: async () => undefined,
      get: vi.fn(() => ({
        mcp: { injectIntoAgents: false },
        providers: {},
      })),
      onChange: vi.fn(() => () => {}),
      ...options.daemonConfigStore,
    }),
    clientType: options.clientType,
    providerLoginService: options.providerLoginService,
    pluginRuntime: options.pluginRuntime,
    orchestrationSkills: options.orchestrationSkills,
    stt: options.stt ?? null,
    tts: null,
    terminalManager: options.terminalManager ?? null,
    providerSnapshotManager:
      options.providerSnapshotManager ?? createProviderSnapshotManagerStub().manager,
    providerUsageService: options.providerUsageService,
    hubExecutionAgents: options.hubExecutionAgents,
    serviceProxy: options.serviceProxy,
    scriptRuntimeStore: options.scriptRuntimeStore,
    getDaemonTcpPort: options.getDaemonTcpPort,
    getDaemonTcpHost: options.getDaemonTcpHost,
    voice: options.voice,
    serverId: options.serverId,
    daemonVersion: options.daemonVersion,
    daemonRuntimeConfig: options.daemonRuntimeConfig,
    permissions: options.permissions ?? OWNER_PERMISSIONS,
    sidebarState: options.sidebarState as unknown as SessionOptions["sidebarState"],
  };
  if (options.sendToSource) sessionOptions.onMessageToSource = options.sendToSource;
  return new Session(sessionOptions);
}

test("restart continuation capture acknowledges durability without restarting", async () => {
  const captured = deferred<void>();
  const capture = vi.fn(() => captured.promise);
  const messages: SessionOutboundMessage[] = [];
  const session = createSessionForTest({
    messages,
    agentManager: {
      captureRestartContinuation: capture,
      getRestartImpact: () => ({ agents: [], pendingStarts: 0 }),
    },
  });
  const cause = "c9cb1157-4773-4c61-905a-3f4e8bbf30f3";
  const handling = session.handleMessage({
    type: "restart_server_request",
    requestId: "capture-rpc",
    idleMode: "drain",
    restartDrainId: cause,
    restartContinuation: "capture",
  });
  await expect.poll(() => capture.mock.calls.length).toBe(1);
  expect(capture).toHaveBeenCalledWith(cause);
  expect(messages.filter((m) => m.type === "status")).toEqual([]);
  captured.resolve();
  await handling;
  expect(messages.filter((m) => m.type === "status")).toEqual([
    {
      type: "status",
      payload: {
        status: "restart_requested",
        requestId: "capture-rpc",
        clientId: "test-client",
        accepted: true,
        impact: { agents: [], pendingStarts: 0 },
      },
    },
  ]);
});

test.each(["ready", "cancelled"] as const)(
  "restart continuation forwards exact %s outcome",
  async (outcome) => {
    const release = vi.fn(async () => false);
    const legacyCancel = vi.fn(() => true);
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      agentManager: {
        releaseRestartContinuation: release,
        cancelRestartDrain: legacyCancel,
        getRestartImpact: () => ({ agents: [], pendingStarts: 0 }),
      },
    });
    const cause = "c9cb1157-4773-4c61-905a-3f4e8bbf30f3";
    await session.handleMessage({
      type: "restart_server_request",
      requestId: "release-rpc",
      idleMode: "cancel-drain",
      restartDrainId: cause,
      restartContinuation: outcome,
    });
    expect(release).toHaveBeenCalledWith(cause, outcome);
    expect(legacyCancel).not.toHaveBeenCalled();
    expect(messages.filter((m) => m.type === "status")).toEqual([
      {
        type: "status",
        payload: {
          status: "restart_requested",
          requestId: "release-rpc",
          clientId: "test-client",
          accepted: false,
          impact: { agents: [], pendingStarts: 0 },
        },
      },
    ]);
  },
);

test("held idle restart replies only after exact supervisor acceptance", async () => {
  const held = {
    requestId: "c9cb1157-4773-4c61-905a-3f4e8bbf30f3",
    generation: "43d76338-6f84-4f82-bfbe-c9b42e8e3ba3",
    workerPid: 42,
    workerInstanceId: "44b462bd-ee9e-4136-906d-dc5a885f9387",
    terminateAt: Date.now() + 1000,
  };
  const pending = deferred<{
    requestId: string;
    generation: string;
    workerPid: number;
    terminateAt: number;
    accepted: true;
  }>();
  const messages: SessionOutboundMessage[] = [];
  const request = vi.fn(() => pending.promise);
  const checkpoint = vi.fn(async () => {});
  const prepare = vi.fn(() => true);
  const session = createSessionForTest({
    messages,
    maintenanceRestart: { supported: () => true, request },
    agentManager: {
      getRestartImpact: () => ({
        agents: [],
        pendingStarts: 0,
        restartDrainId: held.requestId,
        workerPid: held.workerPid,
        workerInstanceId: held.workerInstanceId,
      }),
      checkpointRestartDrain: checkpoint,
      prepareHeldIdleRestart: prepare,
    },
  });
  const handling = session.handleMessage({
    type: "restart_server_request",
    requestId: "held-rpc",
    idleMode: "restart",
    restartDrainId: held.requestId,
    heldRestart: held,
  });
  await expect.poll(() => request.mock.calls.length).toBe(1);
  expect(messages.filter((m) => m.type === "status")).toEqual([]);
  expect(checkpoint).toHaveBeenCalledWith({
    requestId: held.requestId,
    terminateAt: held.terminateAt,
  });
  expect(prepare).toHaveBeenCalledWith(held);
  pending.resolve({
    requestId: held.requestId,
    generation: held.generation,
    workerPid: held.workerPid,
    terminateAt: held.terminateAt,
    accepted: true,
  });
  await handling;
  expect(messages).toEqual([
    {
      type: "status",
      payload: {
        status: "restart_requested",
        requestId: "held-rpc",
        clientId: "test-client",
        accepted: true,
        heldRestart: held,
      },
    },
  ]);
});

test.each([
  { name: "old-supervisor", supported: false, observedPid: 42, checkpoints: 0 },
  { name: "changed-worker", supported: true, observedPid: 43, checkpoints: 0 },
  { name: "released-hold", supported: true, observedPid: 42, checkpoints: 1 },
])("held idle restart refuses $name without supervisor dispatch", async (scenario) => {
  const held = {
    requestId: "c9cb1157-4773-4c61-905a-3f4e8bbf30f3",
    generation: "43d76338-6f84-4f82-bfbe-c9b42e8e3ba3",
    workerPid: 42,
    workerInstanceId: "44b462bd-ee9e-4136-906d-dc5a885f9387",
    terminateAt: Date.now() + 1000,
  };
  const request = vi.fn();
  const checkpoint = vi.fn(async () => {});
  const messages: SessionOutboundMessage[] = [];
  const session = createSessionForTest({
    messages,
    maintenanceRestart: { supported: () => scenario.supported, request },
    agentManager: {
      getRestartImpact: () => ({
        workerPid: scenario.observedPid,
        workerInstanceId: held.workerInstanceId,
      }),
      checkpointRestartDrain: checkpoint,
      prepareHeldIdleRestart: () => false,
    },
  });
  await session.handleMessage({
    type: "restart_server_request",
    requestId: "held-refused",
    idleMode: "restart",
    restartDrainId: held.requestId,
    heldRestart: held,
  });
  expect(request).not.toHaveBeenCalled();
  expect(messages.filter((m) => m.type === "status")).toEqual([]);
  expect(checkpoint).toHaveBeenCalledTimes(scenario.checkpoints);
});

test("routes host-scoped agent skills requests through the daemon owner", async () => {
  const messages: SessionOutboundMessage[] = [];
  const status = {
    state: "up-to-date" as const,
    ops: [],
    available: ["paseo"],
    installed: ["paseo"],
    selection: { mode: "all" as const },
  };
  const orchestrationSkills: NonNullable<SessionOptions["orchestrationSkills"]> = {
    getStatus: vi.fn(async () => status),
    reconcile: vi.fn(async () => status),
    uninstall: vi.fn(async () => status),
    saveSelection: vi.fn(async () => ({ ...status, confirmationRequired: null })),
    previewSelection: vi.fn(async () => ({ ...status, confirmationRequired: null })),
    importLegacySelectionIfUnset: vi.fn(async (selection) => ({
      imported: true,
      selection,
    })),
    autoUpdate: vi.fn(async () => status),
  };
  const session = createSessionForTest({ messages, orchestrationSkills });

  await session.handleMessage({
    type: "agent.skills.save_selection.request",
    requestId: "preview-skills",
    selection: { mode: "custom", skills: ["paseo"] },
    preview: true,
  });
  expect(orchestrationSkills.previewSelection).toHaveBeenCalledWith({
    mode: "custom",
    skills: ["paseo"],
  });
  expect(orchestrationSkills.saveSelection).not.toHaveBeenCalled();
  expect(messages).toContainEqual({
    type: "agent.skills.save_selection.response",
    payload: { requestId: "preview-skills", ...status, confirmationRequired: null },
  });

  await session.handleMessage({
    type: "agent.skills.save_selection.request",
    requestId: "save-skills",
    selection: { mode: "custom", skills: ["paseo"] },
    confirmedRemovals: ["paseo-loop"],
  });

  expect(orchestrationSkills.saveSelection).toHaveBeenCalledWith(
    { mode: "custom", skills: ["paseo"] },
    ["paseo-loop"],
  );
  expect(messages).toContainEqual({
    type: "agent.skills.save_selection.response",
    payload: { requestId: "save-skills", ...status, confirmationRequired: null },
  });
});

test("routes plugin requests and releases its owned catalog subscription on cleanup", async () => {
  const messages: SessionOutboundMessage[] = [];
  const listeners = new Set<(pluginId: string) => void>();
  const releasePluginSubscription = vi.fn((listener: (pluginId: string) => void) => {
    listeners.delete(listener);
  });
  const plugin = {
    id: "example",
    path: "/plugins/example",
    enabled: true,
    status: "running" as const,
  };
  const resolved = {
    kind: "git" as const,
    id: "example",
    identity: { kind: "git" as const, remote: "https://example.test/plugin.git", pluginPath: "" },
    target: { kind: "git" as const, commit: "a".repeat(40) },
  };
  const resolveSource = vi.fn(async () => resolved);
  const installResolvedSource = vi.fn(async () => ({
    ...plugin,
    enabled: false,
    status: "disabled" as const,
  }));
  const pluginRuntime: NonNullable<SessionOptions["pluginRuntime"]> = {
    before: async (_name, request) => {
      return request;
    },
    emit: () => {},
    listPlugins: async () => [plugin],
    getLogs: () => [
      {
        sequence: 1,
        timestamp: "2026-08-16T12:00:00.000Z",
        stream: "stdout",
        message: "ready",
      },
    ],
    resolveSource,
    installResolvedSource,
    installDirectory: async () => plugin,
    inspectDirectory: async () => ({ id: "example" }),
    reloadPlugin: async () => plugin,
    enablePlugin: async () => plugin,
    disablePlugin: async () => ({ ...plugin, enabled: false, status: "disabled" }),
    removePlugin: async () => undefined,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => releasePluginSubscription(listener);
    },
    catalog: () => [{ id: "example", clientBundle: "bundle" }],
    invokePluginRpc: async () => ({ ok: true }),
    listUsageReports: async () => [],
    listLegacyUsage: async () => ({ fetchedAt: "2026-01-01T00:00:00.000Z", providers: [] }),
  };
  const session = createSessionForTest({ messages, pluginRuntime });

  await session.handleMessage({
    type: "session.events.set_subscription.request",
    requestId: "catalog",
    events: ["status.plugin_catalog_changed"],
  });
  messages.length = 0;
  await session.handleMessage({
    type: "plugin.source.resolve.request",
    requestId: "resolve",
    source: "owner/repo",
  });
  await session.handleMessage({
    type: "plugin.source.install_resolved.request",
    requestId: "pinned",
    resolved,
    enabled: false,
  });
  expect(resolveSource).toHaveBeenCalledWith({ source: "owner/repo", ref: undefined });
  expect(installResolvedSource).toHaveBeenCalledWith({ resolved, id: undefined, enabled: false });
  expect(messages).toContainEqual({
    type: "plugin.source.resolve.response",
    payload: { requestId: "resolve", resolved },
  });
  expect(messages).toContainEqual({
    type: "plugin.source.install_resolved.response",
    payload: { requestId: "pinned", plugin: { ...plugin, enabled: false, status: "disabled" } },
  });
  messages.length = 0;
  await session.handleMessage({ type: "plugin.list.request", requestId: "list" });
  await session.handleMessage({
    type: "plugin.logs.get.request",
    requestId: "logs",
    pluginId: "example",
  });
  await session.handleMessage({
    type: "plugin.directory.install.request",
    requestId: "install",
    path: "/plugins/example",
  });
  await session.handleMessage({
    type: "plugin.reload.request",
    requestId: "reload",
    pluginId: "example",
  });
  await session.handleMessage({
    type: "plugin.disable.request",
    requestId: "disable",
    pluginId: "example",
  });
  await session.handleMessage({
    type: "plugin.remove.request",
    requestId: "remove",
    pluginId: "example",
  });
  for (const listener of listeners) listener("example");

  expect(messages.map((message) => message.type)).toEqual([
    "plugin.list.response",
    "plugin.logs.get.response",
    "plugin.directory.install.response",
    "plugin.reload.response",
    "plugin.disable.response",
    "plugin.remove.response",
    "status",
  ]);
  expect(messages.at(-1)).toEqual({
    type: "status",
    payload: { status: "plugin_catalog_changed", pluginId: "example" },
  });
  session.setPermissions(["daemon.read"]);
  for (const request of [
    {
      type: "plugin.source.resolve.request" as const,
      requestId: "denied-resolve",
      source: "owner/repo",
    },
    {
      type: "plugin.source.install_resolved.request" as const,
      requestId: "denied-install",
      resolved,
      enabled: true,
    },
  ]) {
    await session.handleMessage(request);
    expect(messages.at(-1)).toMatchObject({
      type: "rpc_error",
      payload: { requestId: request.requestId, code: "access_denied" },
    });
  }
  expect(resolveSource).toHaveBeenCalledTimes(1);
  expect(installResolvedSource).toHaveBeenCalledTimes(1);
  await session.cleanup();
  expect(listeners.size).toBe(0);
  expect(releasePluginSubscription).toHaveBeenCalledOnce();
});

test("losing daemon.manage releases the session's plugin subscriptions", async () => {
  const messages: SessionOutboundMessage[] = [];
  const release = vi.fn();
  const pluginRuntime = {
    subscribe: () => () => {},
    subscribePluginRpc: () => ({ ready: Promise.resolve(), attach: () => {}, release }),
  } as unknown as NonNullable<SessionOptions["pluginRuntime"]>;
  const session = createSessionForTest({ messages, pluginRuntime });

  await session.handleMessage({
    type: "plugin.rpc.subscribe.request",
    requestId: "watch",
    pluginId: "example",
    method: "screen.capture",
    input: {},
  });
  expect(messages.map((message) => message.type)).toContain("plugin.rpc.subscribe.response");
  session.setPermissions(["daemon.read"]);

  // Bytes have no outbound permission check, so the stream itself has to end.
  await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
});

test.each([undefined, false, true])(
  "delayed plugin bytes use each physical source's decoder capability, first=%s",
  async (firstCapability) => {
    const messages: SessionOutboundMessage[] = [];
    const binaryMessages: Uint8Array[] = [];
    const targetedMessages: Array<{ source: object; message: SessionOutboundMessage }> = [];
    const targetedBinaryMessages: Array<{ source: object; frame: Uint8Array }> = [];
    const sources = [{}, {}];
    const capabilities = [firstCapability, firstCapability !== true];
    const sinks: Array<{ event(value: unknown): void }> = [];
    const releases: Array<ReturnType<typeof vi.fn>> = [];
    const pluginRuntime = {
      subscribe: () => () => {},
      subscribePluginRpc: () => {
        const release = vi.fn();
        releases.push(release);
        return {
          ready: Promise.resolve(),
          attach: (sink: { event(value: unknown): void }) => sinks.push(sink),
          release,
        };
      },
    } as unknown as NonNullable<SessionOptions["pluginRuntime"]>;
    const session = createSessionForTest({
      messages,
      binaryMessages,
      targetedMessages,
      targetedBinaryMessages,
      pluginRuntime,
    });
    let emit!: () => void;
    const delayed = new Promise<void>((resolve) => {
      emit = resolve;
    });
    // Register outside either request context, as a plugin IPC listener is registered at startup.
    const emitted = (async () => {
      await delayed;
      for (const sink of sinks) sink.event({ width: 1 });
      for (const sink of sinks) sink.event(new Uint8Array([1, 2, 3]));
    })();
    try {
      for (const [index, source] of sources.entries()) {
        const capability = capabilities[index];
        session.updateClientCapabilities(
          {
            [CLIENT_CAPS.ownedSubscriptions]: true,
            ...(capability === undefined ? {} : { [CLIENT_CAPS.pluginBinaryPayloads]: capability }),
          },
          source,
        );
        await session.handleMessage(
          {
            type: "plugin.rpc.subscribe.request",
            requestId: `watch-${index}`,
            pluginId: "example",
            method: "screen.capture",
            input: {},
          },
          source,
        );
      }
      expect(sinks).toHaveLength(2);
      const subscriptionIds = sources.map((source) => {
        const response = targetedMessages.find(
          (row) => row.source === source && row.message.type === "plugin.rpc.subscribe.response",
        )?.message;
        if (!response || response.type !== "plugin.rpc.subscribe.response")
          throw new Error("Missing source-owned subscription acknowledgement");
        return response.payload.subscriptionId;
      });
      expect(new Set(subscriptionIds).size).toBe(2);
      emit();
      await emitted;
      const supported = firstCapability === true ? 0 : 1;
      const unsupported = 1 - supported;
      await vi.waitFor(() => expect(releases[unsupported]).toHaveBeenCalled());
      expect(releases[supported]).not.toHaveBeenCalled();
      expect(targetedBinaryMessages[0]?.source).toBe(sources[supported]);
      expect(
        targetedBinaryMessages.map(({ source, frame }) => ({
          source,
          frame: decodePluginFrame(frame),
        })),
      ).toEqual([
        {
          source: sources[supported],
          frame: {
            opcode: PluginFrameOpcode.Event,
            subscriptionId: subscriptionIds[supported],
            payload: new Uint8Array([1, 2, 3]),
          },
        },
      ]);
      for (const [index, source] of sources.entries()) {
        const subscriptionId = subscriptionIds[index];
        expect(
          targetedMessages.filter((row) => row.source === source).map((row) => row.message),
        ).toEqual([
          {
            type: "plugin.rpc.subscribe.response",
            payload: { requestId: `watch-${index}`, subscriptionId },
          },
          { type: "plugin.rpc.event", payload: { subscriptionId, event: { width: 1 } } },
          ...(index === unsupported
            ? [
                {
                  type: "plugin.rpc.closed",
                  payload: {
                    subscriptionId,
                    error: "This connection cannot carry binary plugin events",
                  },
                },
              ]
            : []),
        ]);
      }
      expect(messages).toEqual([]);
      expect(binaryMessages).toEqual([]);
    } finally {
      await session.cleanup();
    }
  },
);

test("losing daemon.manage during a plugin RPC withholds its JSON and binary results", async () => {
  const messages: SessionOutboundMessage[] = [];
  const binaryMessages: Uint8Array[] = [];
  const outputs = new Map<string, (output: unknown) => void>();
  const pluginRuntime = {
    subscribe: () => () => {},
    invokePluginRpc: (_pluginId: string, method: string) =>
      new Promise((resolve) => outputs.set(method, resolve)),
  } as unknown as NonNullable<SessionOptions["pluginRuntime"]>;
  const session = createSessionForTest({
    messages,
    binaryMessages,
    pluginRuntime,
    clientCapabilities: { [CLIENT_CAPS.pluginBinaryPayloads]: true },
  });
  const invoke = (method: string) =>
    session.handleMessage({
      type: "plugin.rpc.invoke.request",
      requestId: method,
      pluginId: "example",
      method,
      input: {},
    });

  const pending = [invoke("capture.json"), invoke("capture.bytes")];
  await vi.waitFor(() => expect(outputs.size).toBe(2));
  session.setPermissions(["daemon.read"]);
  outputs.get("capture.json")?.({ width: 1 });
  outputs.get("capture.bytes")?.(new Uint8Array([1, 2, 3]));
  await Promise.all(pending);

  expect(messages.filter((message) => message.type === "plugin.rpc.invoke.response")).toEqual([]);
  expect(binaryMessages).toEqual([]);
});

test("leaves out the client bundles a catalog request already holds", async () => {
  const messages: SessionOutboundMessage[] = [];
  const pluginRuntime: NonNullable<SessionOptions["pluginRuntime"]> = {
    before: async (_name, request) => request,
    emit: () => {},
    listPlugins: async () => [],
    getLogs: () => [],
    installDirectory: async () => {
      throw new Error("Unexpected install");
    },
    inspectDirectory: async () => ({ id: "unused" }),
    reloadPlugin: async () => {
      throw new Error("Unexpected reload");
    },
    enablePlugin: async () => {
      throw new Error("Unexpected enable");
    },
    disablePlugin: async () => {
      throw new Error("Unexpected disable");
    },
    removePlugin: async () => undefined,
    subscribe: () => () => {},
    catalog: () => [
      { id: "cached", clientBundle: "cached bundle", clientBundleHash: "hash-cached" },
      { id: "changed", clientBundle: "new bundle", clientBundleHash: "hash-new" },
      { id: "added", clientBundle: "added bundle", clientBundleHash: "hash-added" },
    ],
    invokePluginRpc: async () => null,
    listUsageReports: async () => [],
    listLegacyUsage: async () => ({ fetchedAt: "2026-01-01T00:00:00.000Z", providers: [] }),
  };
  const session = createSessionForTest({ messages, pluginRuntime });

  await session.handleMessage({
    type: "plugin.catalog.get.request",
    requestId: "reconnect",
    cachedClientBundles: [
      { id: "cached", clientBundleHash: "hash-cached" },
      { id: "changed", clientBundleHash: "hash-old" },
      { id: "removed", clientBundleHash: "hash-removed" },
    ],
  });
  // Clients from before cachedClientBundles always receive every bundle.
  await session.handleMessage({ type: "plugin.catalog.get.request", requestId: "legacy" });

  expect(messages).toEqual([
    {
      type: "plugin.catalog.get.response",
      payload: {
        requestId: "reconnect",
        plugins: [
          { id: "cached", clientBundleHash: "hash-cached" },
          { id: "changed", clientBundle: "new bundle", clientBundleHash: "hash-new" },
          { id: "added", clientBundle: "added bundle", clientBundleHash: "hash-added" },
        ],
      },
    },
    {
      type: "plugin.catalog.get.response",
      payload: {
        requestId: "legacy",
        plugins: [
          { id: "cached", clientBundle: "cached bundle", clientBundleHash: "hash-cached" },
          { id: "changed", clientBundle: "new bundle", clientBundleHash: "hash-new" },
          { id: "added", clientBundle: "added bundle", clientBundleHash: "hash-added" },
        ],
      },
    },
  ]);
  await session.cleanup();
});

describe("workspace label subscriptions", () => {
  type LabelSubscription = Awaited<ReturnType<WorkspaceLabelService["subscribe"]>>;
  type LabelChange = Parameters<Parameters<WorkspaceLabelService["subscribe"]>[0]["onChange"]>[0];

  function labelSubscription(requestId: string): LabelSubscription {
    return {
      snapshot: {
        labels: [],
        sync: {
          mode: "snapshot",
          generation: `generation-${requestId}`,
          headSeq: 0,
          removals: [],
        },
      },
      unsubscribe: vi.fn(),
    };
  }

  function labelListRequest(requestId: string) {
    return {
      type: "workspace.label.list.request" as const,
      requestId,
      subscribe: { subscriptionId: `subscription-${requestId}` },
    };
  }

  test("an overlapping request cannot reactivate its superseded subscription", async () => {
    const first = deferred<LabelSubscription>();
    const callbacks: Array<(change: LabelChange) => void> = [];
    const service = {
      subscribe: async (input: Parameters<WorkspaceLabelService["subscribe"]>[0]) => {
        callbacks.push(input.onChange);
        return callbacks.length === 1 ? first.promise : labelSubscription("b");
      },
    } as unknown as WorkspaceLabelService;
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages, workspaceLabelService: service });

    const requestA = session.handleMessage(labelListRequest("a"));
    await Promise.resolve();
    await session.handleMessage(labelListRequest("b"));
    const firstSubscription = labelSubscription("a");
    first.resolve(firstSubscription);
    await requestA;

    expect(firstSubscription.unsubscribe).toHaveBeenCalledOnce();
    callbacks[0]?.({
      kind: "remove",
      name: "Old",
      generation: "generation-a",
      seq: 1,
    });
    callbacks[1]?.({
      kind: "remove",
      name: "Current",
      generation: "generation-b",
      seq: 1,
    });
    expect(messages.filter((message) => message.type === "workspace.label.update")).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ name: "Current" }) }),
    ]);
  });

  test("a superseded failure cannot clear the current subscription or survive cleanup", async () => {
    const first = deferred<LabelSubscription>();
    const callbacks: Array<(change: LabelChange) => void> = [];
    const current = labelSubscription("b");
    const service = {
      subscribe: async (input: Parameters<WorkspaceLabelService["subscribe"]>[0]) => {
        callbacks.push(input.onChange);
        return callbacks.length === 1 ? first.promise : current;
      },
    } as unknown as WorkspaceLabelService;
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages, workspaceLabelService: service });

    const requestA = session.handleMessage(labelListRequest("a"));
    await Promise.resolve();
    await session.handleMessage(labelListRequest("b"));
    first.reject(new Error("old request failed"));
    await requestA;

    callbacks[1]?.({
      kind: "remove",
      name: "Current",
      generation: "generation-b",
      seq: 1,
    });
    expect(messages.filter((message) => message.type === "workspace.label.update")).toHaveLength(1);
    await session.cleanup();
    expect(current.unsubscribe).toHaveBeenCalledOnce();
    callbacks[1]?.({
      kind: "remove",
      name: "After cleanup",
      generation: "generation-b",
      seq: 2,
    });
    expect(messages.filter((message) => message.type === "workspace.label.update")).toHaveLength(1);
  });
});

describe("workspace label editing", () => {
  test("answers one edit with the label it produced and the assignments it rewrote", async () => {
    const calls: unknown[] = [];
    const service = {
      update: async (input: unknown) => {
        calls.push(input);
        return { label: { name: "Priority", color: "sky" }, affectedWorkspaceCount: 3 };
      },
    } as unknown as WorkspaceLabelService;
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages, workspaceLabelService: service });

    await session.handleMessage({
      type: "workspace.label.update.request",
      requestId: "request-edit",
      name: "Urgent",
      newName: "Priority",
      color: "sky",
    });

    expect(calls).toEqual([
      expect.objectContaining({ name: "Urgent", newName: "Priority", color: "sky" }),
    ]);
    expect(messages).toEqual([
      {
        type: "workspace.label.update.response",
        payload: {
          requestId: "request-edit",
          label: { name: "Priority", color: "sky" },
          affectedWorkspaceCount: 3,
        },
      },
    ]);
  });

  test("reports a name collision as a coded error and emits no response", async () => {
    const service = {
      update: async () => {
        throw new WorkspaceLabelError("label_name_taken", "A label with that name already exists");
      },
    } as unknown as WorkspaceLabelService;
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages, workspaceLabelService: service });

    await session.handleMessage({
      type: "workspace.label.update.request",
      requestId: "request-collision",
      name: "Urgent",
      newName: "Waiting",
      color: "teal",
    });

    expect(messages).toEqual([
      {
        type: "rpc_error",
        payload: {
          requestId: "request-collision",
          requestType: "workspace.label.update.request",
          code: "label_name_taken",
          error: "A label with that name already exists",
        },
      },
    ]);
  });
});

test("refuses to copy a thread with an active owner command so archive can finish", async () => {
  const home = mkdtempSync(join(tmpdir(), "owner-command-copy-"));
  const agentId = "00000000-0000-4000-8000-000000000836";
  const archivedAt = "2026-12-12T00:00:00.000Z";
  const record = { id: agentId, cwd: home, provider: "codex", archivedAt: null as string | null };
  const messages: SessionOutboundMessage[] = [];
  const forkEntered = deferred<void>();
  const releaseFork = deferred<void>();
  const archiveEntered = deferred<void>();
  let loaded = true;
  const appendFinalTimelineItem = vi.fn(async () => {
    // The production append would wait to reload this runtime if the fork had closed it.
    expect(loaded).toBe(true);
  });
  const ownerCommands = new OwnerCommandService({
    ledger: new OwnerCommandLedger(home),
    threadRecord: () => record,
    resolveCwd: async () => home,
    appendTimelineItem: async () => undefined,
    appendFinalTimelineItem,
    emitLiveTimelineItem: async () => undefined,
    deliver: async () => undefined,
    logger: pino({ level: "silent" }),
    run: ({ signal }) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve({ outcome: "canceled", output: "" }), {
          once: true,
        });
      }),
  });
  const continueInNativeCopy = vi.fn(async () => {
    loaded = false;
    forkEntered.resolve();
    await releaseFork.promise;
  });
  const archive = async () => {
    archiveEntered.resolve();
    if (!loaded) await releaseFork.promise;
    await ownerCommands.stopThread(agentId, "archive");
    record.archivedAt = archivedAt;
    return { ...record, archivedAt };
  };
  const session = createSessionForTest({
    paseoHome: home,
    messages,
    ownerCommands,
    principalId: "owner",
    permissions: OWNER_PERMISSIONS,
    agentManager: {
      getAgent: () => (loaded ? record : null),
      continueInNativeCopy,
      waitForAgentClose: async () => undefined,
      getRetiredInternalAgent: () => null,
      assertAgentArchiveAllowed: async () => undefined,
      hasInFlightRun: () => false,
      clearAgentAttention: async () => undefined,
      archiveAgent: archive,
      archiveSnapshot: archive,
    },
    agentStorage: { get: async () => record },
  });
  let operations: Promise<void>[] = [];
  try {
    await ownerCommands.start({ agentId, command: "printf example" });
    const copying = session.handleMessage({
      type: "agent.native_session.continue_in_copy.request",
      requestId: "copy",
      agentId,
      expectedSessionId: "held-thread",
    });
    operations = [copying];
    await Promise.race([copying, forkEntered.promise]);
    const archiving = session.handleMessage({
      type: "archive_agent_request",
      requestId: "archive",
      agentId,
    });
    operations.push(archiving);
    await archiveEntered.promise;
    expect(continueInNativeCopy).not.toHaveBeenCalled();
    await archiving;
    expect(appendFinalTimelineItem).toHaveBeenCalledOnce();
    expect(messages).toContainEqual({
      type: "agent.native_session.continue_in_copy.response",
      payload: {
        requestId: "copy",
        agentId,
        accepted: false,
        error: "Wait for the current owner command to finish, then continue in a copy.",
      },
    });
    expect(messages).toContainEqual({
      type: "agent_archived",
      payload: { agentId, archivedAt, requestId: "archive" },
    });
  } finally {
    releaseFork.resolve();
    await Promise.allSettled(operations);
    await ownerCommands.close();
    await session.cleanup();
    rmSync(home, { recursive: true, force: true });
  }
});

test("a failed thread delete releases its owner command fence", async () => {
  const home = mkdtempSync(join(tmpdir(), "owner-command-delete-"));
  const agentId = "00000000-0000-4000-8000-000000000836";
  const record = { id: agentId, cwd: home };
  const messages: SessionOutboundMessage[] = [];
  const ownerCommands = new OwnerCommandService({
    ledger: new OwnerCommandLedger(home),
    threadRecord: () => record,
    resolveCwd: async () => home,
    appendTimelineItem: async () => undefined,
    emitLiveTimelineItem: async () => undefined,
    deliver: async () => undefined,
    logger: pino({ level: "silent" }),
    run: async () => ({ outcome: "exited", exitCode: 0, output: "" }),
  });
  const session = createSessionForTest({
    paseoHome: home,
    messages,
    ownerCommands,
    principalId: "owner",
    permissions: OWNER_PERMISSIONS,
    agentManager: { getAgent: () => record, flush: async () => undefined },
    agentStorage: {
      remove: async () => {
        throw new Error("test storage write refused");
      },
    },
  });
  const socket = {};
  session.setSourceCredential(socket, "password");
  try {
    await session.handleMessage(
      { type: "delete_agent_request", agentId, requestId: "delete" },
      socket,
    );
    await session.handleMessage(
      {
        type: "agent.owner_command.run.request",
        agentId,
        command: "printf recovered",
        requestId: "submit",
      },
      socket,
    );
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: "agent.owner_command.run.response",
        payload: expect.objectContaining({ accepted: true, requestId: "submit" }),
      }),
    );
  } finally {
    await ownerCommands.close();
    await session.cleanup();
    rmSync(home, { recursive: true, force: true });
  }
});

describe("session authorization permissions", () => {
  test("routes named-agent validation through the session source", async () => {
    const messages: SessionOutboundMessage[] = [];
    const providers = createProviderSnapshotManagerStub();
    providers.validateAgentConfiguration.mockResolvedValue([
      { path: ["model"], message: "Model is unavailable" },
    ]);
    const session = createSessionForTest({
      messages,
      providerSnapshotManager: providers.manager,
      hubExecutionAgents: {
        create: vi.fn(),
        control: vi.fn(),
        subscribe: vi.fn(() => () => undefined),
        invalidateAuthority: vi.fn(),
      },
    });

    await session.handleMessage({
      type: "hub.execution.agent.validate.request",
      requestId: "validate-agent",
      provider: "codex",
      model: "missing",
    });

    expect(providers.validateAgentConfiguration).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "codex", model: "missing" }),
    );
    expect(messages).toContainEqual({
      type: "hub.execution.agent.validate.response",
      payload: {
        requestId: "validate-agent",
        valid: false,
        issues: [{ path: ["model"], message: "Model is unavailable" }],
        error: null,
      },
    });
  });

  test("rejects an operation without its semantic permission", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      permissions: ["hub.execute"],
      messages,
    });

    await session.handleMessage({ type: "ping", requestId: "restricted-ping", clientSentAt: 42 });

    expect(messages).toEqual([
      {
        type: "rpc_error",
        payload: {
          requestId: "restricted-ping",
          requestType: "ping",
          error: "Session is not authorized for ping",
          code: "access_denied",
        },
      },
    ]);
  });

  test("replaces a session's permissions without reconstructing the session", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ permissions: ["hub.execute"], messages });

    await session.handleMessage({
      type: "ping",
      requestId: "before-scope-change",
      clientSentAt: 1,
    });
    session.setPermissions(["daemon.read"]);
    await session.handleMessage({ type: "ping", requestId: "after-scope-change", clientSentAt: 2 });

    expect(messages).toEqual([
      {
        type: "rpc_error",
        payload: {
          requestId: "before-scope-change",
          requestType: "ping",
          error: "Session is not authorized for ping",
          code: "access_denied",
        },
      },
      {
        type: "pong",
        payload: {
          requestId: "after-scope-change",
          clientSentAt: 2,
          serverReceivedAt: expect.any(Number),
          serverSentAt: expect.any(Number),
        },
      },
    ]);
  });
});

describe("project command-center RPCs", () => {
  test("returns normalized repositories from the host GitHub service", async () => {
    const messages: SessionOutboundMessage[] = [];
    const searchRepositories = vi.fn().mockResolvedValue([
      {
        id: "R_paseo",
        name: "paseo",
        nameWithOwner: "getpaseo/paseo",
        description: "Development environment in your pocket",
        visibility: "public",
        updatedAt: "2026-07-15T10:00:00Z",
        cloneUrl: "git@github.com:getpaseo/paseo.git",
      },
    ]);
    const session = createSessionForTest({ messages, github: { searchRepositories } });

    await session.handleMessage({
      type: "workspace.github.search_repositories.request",
      query: "paseo",
      limit: 10,
      requestId: "req-repositories",
    });

    expect(searchRepositories).toHaveBeenCalledWith({
      cwd: expect.any(String),
      query: "paseo",
      limit: 10,
    });
    expect(messages).toEqual([
      {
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
      },
    ]);
  });

  test.each([
    {
      error: new GitHubCliMissingError(),
      expected: {
        status: "unavailable",
        requestId: "req-repositories-error",
        reason: "gh_missing",
        repositories: [],
        available: false,
        error: "GitHub CLI (gh) is not installed or not in PATH",
      },
    },
    {
      error: new GitHubAuthenticationError({ stderr: "gh auth login" }),
      expected: {
        status: "unauthenticated",
        requestId: "req-repositories-error",
        repositories: [],
        available: false,
        error: "GitHub CLI is not authenticated. Run gh auth login on the host.",
      },
    },
    {
      error: new GitHubCommandError({
        args: ["search", "repos", "paseo"],
        cwd: "/tmp",
        exitCode: 1,
        stderr: "GitHub API unavailable",
      }),
      expected: {
        status: "error",
        requestId: "req-repositories-error",
        repositories: [],
        available: true,
        error: "GitHub API unavailable",
      },
    },
  ])("maps GitHub runtime failures to $expected.status", async ({ error, expected }) => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      github: { searchRepositories: vi.fn().mockRejectedValue(error) },
    });

    await session.handleMessage({
      type: "workspace.github.search_repositories.request",
      query: "paseo",
      requestId: "req-repositories-error",
    });

    expect(messages).toEqual([
      {
        type: "workspace.github.search_repositories.response",
        payload: expected,
      },
    ]);
  });

  test("creates a directory and returns its normalized Project descriptor", async () => {
    const parentDirectory = realpathSync(mkdtempSync(join(tmpdir(), "paseo-project-session-")));
    const directoryPath = join(parentDirectory, "new-project");
    const messages: SessionOutboundMessage[] = [];
    const projectAllocation = vi.fn(async (input) =>
      createPersistedProjectRecord({
        projectId: "prj_created_directory",
        rootPath: input.rootPath,
        kind: input.kind,
        displayName: input.displayName,
        createdAt: input.timestamp,
        updatedAt: input.timestamp,
      }),
    );
    const session = createSessionForTest({
      messages,
      projectRegistry: {
        getOrCreateActiveByRoot: projectAllocation,
      },
      workspaceGitService: {
        getCheckout: vi.fn(async (cwd: string) => ({
          cwd,
          isGit: false as const,
          currentBranch: null,
          remoteUrl: null,
          worktreeRoot: null,
          isPaseoOwnedWorktree: false as const,
          mainRepoRoot: null,
        })),
      },
    });

    try {
      await session.handleMessage({
        type: "project.create_directory.request",
        parentPath: parentDirectory,
        name: "new-project",
        requestId: "req-create-directory",
      });

      expect(existsSync(directoryPath)).toBe(true);
      expect(projectAllocation).toHaveBeenCalledWith({
        rootPath: directoryPath,
        kind: "non_git",
        displayName: "new-project",
        projectKey: deriveProjectKey({
          rootPath: directoryPath,
          remoteUrl: null,
          worktreeRoot: null,
          mainRepoRoot: null,
        }),
        timestamp: expect.any(String),
      });
      expect(messages).toEqual([
        {
          type: "project.create_directory.response",
          payload: {
            requestId: "req-create-directory",
            directoryPath,
            project: {
              projectId: "prj_created_directory",
              projectDisplayName: "new-project",
              projectCustomName: null,
              projectCustomIconRevision: null,
              projectIconRevision: "automatic:none:v1",
              projectRootPath: directoryPath,
              projectKind: "non_git",
            },
            error: null,
            errorCode: null,
          },
        },
      ]);
    } finally {
      rmSync(parentDirectory, { recursive: true, force: true });
    }
  });

  describe("with a Projects folder", () => {
    const nonGitCheckout = vi.fn(async (cwd: string) => ({
      cwd,
      isGit: false as const,
      currentBranch: null,
      remoteUrl: null,
      worktreeRoot: null,
      isPaseoOwnedWorktree: false as const,
      mainRepoRoot: null,
    }));
    function projectsSession(input: {
      root: string;
      messages: SessionOutboundMessage[];
      registered?: string[];
      allocate?: ReturnType<typeof vi.fn>;
    }) {
      const registered = (input.registered ?? []).map((rootPath, index) =>
        createPersistedProjectRecord({
          projectId: `prj_registered_${index}`,
          rootPath,
          kind: "non_git",
          displayName: basename(rootPath),
          createdAt: "2026-10-01T00:00:00.000Z",
          updatedAt: "2026-10-01T00:00:00.000Z",
        }),
      );
      return createSessionForTest({
        messages: input.messages,
        projectsFolder: { root: input.root, aliases: [], allowOutside: [] },
        projectRegistry: {
          list: vi.fn().mockResolvedValue(registered),
          getOrCreateActiveByRoot:
            input.allocate ??
            vi.fn(async (record) =>
              createPersistedProjectRecord({
                projectId: "prj_added",
                rootPath: record.rootPath,
                kind: record.kind,
                displayName: record.displayName,
                createdAt: record.timestamp,
                updatedAt: record.timestamp,
              }),
            ),
        },
        workspaceGitService: { getCheckout: nonGitCheckout },
      });
    }

    test("rejects new projects outside it and the folder itself", async () => {
      const temp = realpathSync(mkdtempSync(join(tmpdir(), "paseo-projects-root-")));
      const root = join(temp, "dev");
      mkdirSync(join(root, "app"), { recursive: true });
      mkdirSync(join(temp, "outside"));
      const messages: SessionOutboundMessage[] = [];
      const allocate = vi.fn();
      const session = projectsSession({ root, messages, allocate });
      try {
        for (const [cwd, requestId] of [
          [join(temp, "outside"), "outside"],
          [root, "root"],
          [join(root, "app", "..", "..", "outside"), "dotdot"],
        ]) {
          await session.handleMessage({ type: "project.add.request", cwd, requestId });
        }
        await session.handleMessage({
          type: "open_project_request",
          cwd: join(temp, "outside"),
          requestId: "open-outside",
        });
        expect(allocate).not.toHaveBeenCalled();
        expect(messages.map(responseErrorCode)).toEqual([
          "outside_projects_folder",
          "projects_folder_root",
          "outside_projects_folder",
          "outside_projects_folder",
        ]);
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    });

    test("creates a plain folder inside it without registering a project", async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "paseo-projects-root-")));
      const messages: SessionOutboundMessage[] = [];
      const allocate = vi.fn();
      const session = projectsSession({ root, messages, allocate });
      try {
        await session.handleMessage({
          type: "project.create_directory.request",
          parentPath: root,
          name: "drafts",
          register: false,
          requestId: "req-plain-folder",
        });
        await session.handleMessage({
          type: "project.create_directory.request",
          parentPath: tmpdir(),
          name: `paseo-escape-${Date.now()}`,
          register: false,
          requestId: "req-outside-folder",
        });
        expect(existsSync(join(root, "drafts"))).toBe(true);
        expect(allocate).not.toHaveBeenCalled();
        expect(messages).toMatchObject([
          {
            payload: {
              requestId: "req-plain-folder",
              directoryPath: join(root, "drafts"),
              project: null,
              error: null,
            },
          },
          {
            payload: {
              requestId: "req-outside-folder",
              project: null,
              errorCode: "outside_projects_folder",
            },
          },
        ]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test("refuses to clone outside it before creating any folder", async () => {
      const temp = realpathSync(mkdtempSync(join(tmpdir(), "paseo-projects-root-")));
      const root = join(temp, "dev");
      mkdirSync(root);
      const messages: SessionOutboundMessage[] = [];
      const session = projectsSession({ root, messages });
      try {
        await session.handleMessage({
          type: "project.github.clone.request",
          repo: "https://github.com/getpaseo/paseo.git",
          targetDirectory: join(temp, "elsewhere", "nested"),
          requestId: "req-clone-outside",
        });
        expect(existsSync(join(temp, "elsewhere"))).toBe(false);
        expect(messages).toMatchObject([
          {
            type: "project.github.clone.response",
            payload: {
              requestId: "req-clone-outside",
              project: null,
              error: expect.stringContaining("inside the Projects folder"),
            },
          },
        ]);
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    });
  });

  test("rolls back the directory when Project registration fails", async () => {
    const parentDirectory = realpathSync(mkdtempSync(join(tmpdir(), "paseo-project-session-")));
    const directoryPath = join(parentDirectory, "unregistered");
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      projectRegistry: {
        getOrCreateActiveByRoot: vi.fn().mockRejectedValue(new Error("registry unavailable")),
      },
      workspaceGitService: {
        getCheckout: vi.fn(async (cwd: string) => ({
          cwd,
          isGit: false as const,
          currentBranch: null,
          remoteUrl: null,
          worktreeRoot: null,
          isPaseoOwnedWorktree: false as const,
          mainRepoRoot: null,
        })),
      },
    });

    try {
      await session.handleMessage({
        type: "project.create_directory.request",
        parentPath: parentDirectory,
        name: "unregistered",
        requestId: "req-registration-failure",
      });

      expect(existsSync(directoryPath)).toBe(false);
      expect(messages).toEqual([
        {
          type: "project.create_directory.response",
          payload: {
            requestId: "req-registration-failure",
            directoryPath,
            project: null,
            error: "Failed to register project: registry unavailable",
            errorCode: "registration_failed",
          },
        },
      ]);
    } finally {
      rmSync(parentDirectory, { recursive: true, force: true });
    }
  });
});

describe("file explorer binary responses", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeRoot(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "file-explorer-session-test-")));
    tempDirs.push(root);
    return root;
  }

  test("old clients get legacy JSON file content from a new daemon", async () => {
    const cwd = makeRoot();
    writeFileSync(join(cwd, "logo.png"), "hello");
    const messages: unknown[] = [];
    const binaryMessages: Uint8Array[] = [];
    const session = createSessionForTest({ messages, binaryMessages });

    await session.handleMessage({
      type: "file_explorer_request",
      cwd,
      path: "logo.png",
      mode: "file",
      requestId: "req-old-client",
    });

    expect(binaryMessages).toEqual([]);
    expect(messages).toEqual([
      {
        type: "file_explorer_response",
        payload: expect.objectContaining({
          cwd,
          path: "logo.png",
          mode: "file",
          directory: null,
          error: null,
          requestId: "req-old-client",
          file: expect.objectContaining({
            kind: "image",
            encoding: "base64",
            content: "aGVsbG8=",
            mimeType: "image/png",
            size: 5,
          }),
        }),
      },
    ]);
  });

  test("new clients get binary file frames without legacy JSON content", async () => {
    const cwd = makeRoot();
    writeFileSync(join(cwd, "logo.png"), "hello");
    const messages: unknown[] = [];
    const binaryMessages: Uint8Array[] = [];
    const session = createSessionForTest({ messages, binaryMessages });

    await session.handleMessage({
      type: "file_explorer_request",
      cwd,
      path: "logo.png",
      mode: "file",
      requestId: "req-new-client",
      acceptBinary: true,
    });

    expect(messages).toEqual([]);
    expect(binaryMessages).toHaveLength(3);

    const frames = binaryMessages.map((frame) => decodeFileTransferFrame(frame));
    expect(frames[0]).toEqual({
      opcode: FileTransferOpcode.FileBegin,
      requestId: "req-new-client",
      metadata: {
        mime: "image/png",
        size: 5,
        encoding: "binary",
        modifiedAt: expect.any(String),
        revision: expect.any(String),
      },
      payload: new Uint8Array(),
    });
    expect(frames[1]).toEqual({
      opcode: FileTransferOpcode.FileChunk,
      requestId: "req-new-client",
      payload: new TextEncoder().encode("hello"),
    });
    expect(frames[2]).toEqual({
      opcode: FileTransferOpcode.FileEnd,
      requestId: "req-new-client",
      payload: new Uint8Array(),
    });
  });
});

describe("workspace file access (behavior preservation)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeDir(prefix: string): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    tempDirs.push(dir);
    return dir;
  }

  function uploadFrame(args: Parameters<typeof encodeFileTransferFrame>[0]): FileTransferFrame {
    const frame = decodeFileTransferFrame(encodeFileTransferFrame(args));
    if (!frame) {
      throw new Error("Expected a file transfer frame");
    }
    return frame;
  }

  test("file_explorer list returns directory entries", async () => {
    const cwd = makeDir("file-access-list-");
    writeFileSync(join(cwd, "a.txt"), "alpha");
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages });

    await session.handleMessage({
      type: "file_explorer_request",
      cwd,
      path: ".",
      mode: "list",
      requestId: "req-list",
    });

    expect(messages).toHaveLength(1);
    const message = messages[0];
    if (message.type !== "file_explorer_response") {
      throw new Error(`expected file_explorer_response, got ${message.type}`);
    }
    expect(message.payload.error).toBeNull();
    expect(message.payload.directory).not.toBeNull();
  });

  test("file_explorer rejects an empty cwd with an error envelope", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages });

    await session.handleMessage({
      type: "file_explorer_request",
      cwd: "   ",
      path: ".",
      mode: "list",
      requestId: "req-empty",
    });

    expect(messages).toEqual([
      {
        type: "file_explorer_response",
        payload: expect.objectContaining({
          error: "cwd is required",
          directory: null,
          file: null,
          requestId: "req-empty",
        }),
      },
    ]);
  });

  test("file_download_token issues a token for a real file", async () => {
    const cwd = makeDir("file-access-token-");
    writeFileSync(join(cwd, "report.txt"), "hello world");
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      downloadTokenStore: new DownloadTokenStore({ ttlMs: 60_000 }),
    });

    await session.handleMessage({
      type: "file_download_token_request",
      cwd,
      path: "report.txt",
      requestId: "req-token",
    });

    expect(messages).toHaveLength(1);
    const message = messages[0];
    if (message.type !== "file_download_token_response") {
      throw new Error(`expected file_download_token_response, got ${message.type}`);
    }
    expect(message.payload.error).toBeNull();
    expect(typeof message.payload.token).toBe("string");
    expect(message.payload.fileName).toBe("report.txt");
    expect(message.payload.size).toBe(11);
  });

  test("file_download_token rejects an empty cwd with an error envelope", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages });

    await session.handleMessage({
      type: "file_download_token_request",
      cwd: "",
      path: "report.txt",
      requestId: "req-token-empty",
    });

    expect(messages).toEqual([
      {
        type: "file_download_token_response",
        payload: expect.objectContaining({
          token: null,
          error: "cwd is required",
          requestId: "req-token-empty",
        }),
      },
    ]);
  });

  test("project_icon responds for a workspace cwd", async () => {
    const cwd = makeDir("file-access-icon-");
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages });

    await session.handleMessage({
      type: "project_icon_request",
      cwd,
      requestId: "req-icon",
    });

    expect(messages).toHaveLength(1);
    const message = messages[0];
    if (message.type !== "project_icon_response") {
      throw new Error(`expected project_icon_response, got ${message.type}`);
    }
    expect(message.payload.cwd).toBe(cwd);
    expect(message.payload.error).toBeNull();
  });

  test("file upload round-trips bytes through binary frames", async () => {
    const paseoHome = makeDir("file-access-upload-");
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages, paseoHome });

    const source = {};
    await session.handleMessage(
      {
        type: "file.upload.request",
        fileName: "notes.txt",
        mimeType: "text/plain",
        size: 11,
        modifiedAt: "2026-05-02T00:00:00.000Z",
        requestId: "req-upload",
      },
      source,
    );
    await session.handleBinaryFrame(
      {
        kind: "file_transfer",
        frame: uploadFrame({
          opcode: FileTransferOpcode.FileBegin,
          requestId: "req-upload",
          metadata: {
            mime: "text/plain",
            size: 11,
            encoding: "binary",
            modifiedAt: "2026-05-02T00:00:00.000Z",
            fileName: "notes.txt",
          },
        }),
      },
      source,
    );
    await session.handleBinaryFrame(
      {
        kind: "file_transfer",
        frame: uploadFrame({
          opcode: FileTransferOpcode.FileChunk,
          requestId: "req-upload",
          payload: new TextEncoder().encode("hello world"),
        }),
      },
      source,
    );
    await session.handleBinaryFrame(
      {
        kind: "file_transfer",
        frame: uploadFrame({
          opcode: FileTransferOpcode.FileEnd,
          requestId: "req-upload",
        }),
      },
      source,
    );

    const response = messages.find((message) => message.type === "file.upload.response");
    if (response?.type !== "file.upload.response") {
      throw new Error("expected a file.upload.response message");
    }
    expect(response.payload.error).toBeNull();
    expect(response.payload.file?.fileName).toBe("notes.txt");
    expect(response.payload.file?.size).toBe(11);
  });
});

function createStoredAgentRecord(
  overrides: Pick<StoredAgentRecord, "id" | "cwd"> & Partial<StoredAgentRecord>,
): StoredAgentRecord {
  return {
    id: overrides.id,
    provider: overrides.provider ?? "codex",
    cwd: overrides.cwd,
    workspaceId: overrides.workspaceId,
    createdAt: overrides.createdAt ?? "2026-01-01T00:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-01-01T00:00:00.000Z",
    lastUserMessageAt: overrides.lastUserMessageAt ?? null,
    title: overrides.title ?? null,
    labels: overrides.labels ?? {},
    lastStatus: overrides.lastStatus ?? "idle",
    lastModeId: overrides.lastModeId ?? null,
    config: overrides.config ?? null,
    runtimeInfo: overrides.runtimeInfo,
    features: overrides.features,
    persistence: overrides.persistence ?? null,
    lastError: overrides.lastError,
    requiresAttention: overrides.requiresAttention,
    attentionReason: overrides.attentionReason,
    attentionTimestamp: overrides.attentionTimestamp,
    internal: overrides.internal,
    archivedAt: overrides.archivedAt ?? null,
  };
}

describe("plugin timeline append RPC", () => {
  test("stamps the plugin identity and returns the timeline position", async () => {
    const messages: SessionOutboundMessage[] = [];
    const appendTimelineItem = vi.fn().mockResolvedValue({ seq: 7, epoch: "epoch-1" });
    const session = createSessionForTest({
      clientId: "plugin:review",
      messages,
      agentManager: { appendTimelineItem },
    });

    await session.handleMessage({
      type: "agent.timeline.append.request",
      requestId: "append-1",
      agentId: "agent-1",
      item: {
        type: "plugin",
        id: "review-1",
        kind: "review",
        version: 1,
        data: { status: "running" },
      },
    });

    expect(appendTimelineItem).toHaveBeenCalledWith("agent-1", {
      type: "plugin",
      id: "review-1",
      pluginId: "review",
      kind: "review",
      version: 1,
      data: { status: "running" },
    });
    expect(messages).toContainEqual({
      type: "agent.timeline.append.response",
      payload: { requestId: "append-1", seq: 7, epoch: "epoch-1" },
    });
  });

  test("rejects append requests from non-plugin sessions", async () => {
    const messages: SessionOutboundMessage[] = [];
    const appendTimelineItem = vi.fn();
    const session = createSessionForTest({ messages, agentManager: { appendTimelineItem } });

    await session.handleMessage({
      type: "agent.timeline.append.request",
      requestId: "append-1",
      agentId: "agent-1",
      item: { type: "plugin", id: "review-1", kind: "review", version: 1, data: {} },
    });

    expect(appendTimelineItem).not.toHaveBeenCalled();
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: "rpc_error",
        payload: expect.objectContaining({ requestId: "append-1", code: "handler_error" }),
      }),
    );
  });

  test("rejects plugin data larger than the append budget", async () => {
    const messages: SessionOutboundMessage[] = [];
    const appendTimelineItem = vi.fn();
    const session = createSessionForTest({
      clientId: "plugin:review",
      messages,
      agentManager: { appendTimelineItem },
    });

    await session.handleMessage({
      type: "agent.timeline.append.request",
      requestId: "append-large",
      agentId: "agent-1",
      item: {
        type: "plugin",
        id: "review-1",
        kind: "review",
        version: 1,
        data: { text: "x".repeat(64 * 1024) },
      },
    });

    expect(appendTimelineItem).not.toHaveBeenCalled();
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: "rpc_error",
        payload: expect.objectContaining({
          requestId: "append-large",
          code: "handler_error",
          error: expect.stringContaining("65536 bytes"),
        }),
      }),
    );
  });
});

describe("agent detach RPC", () => {
  test("detaches a stored subagent and emits the updated standalone agent", async () => {
    const messages: unknown[] = [];
    const childBefore = createStoredAgentRecord({
      id: "child-agent",
      cwd: "/tmp/child",
      workspaceId: "workspace-child",
      title: "Child",
      labels: {
        [PARENT_AGENT_ID_LABEL]: "parent-agent",
        topic: "handoff",
      },
    });
    const childAfter = createStoredAgentRecord({
      ...childBefore,
      updatedAt: "2026-01-01T00:00:01.000Z",
      labels: { topic: "handoff" },
    });
    const workspace = {
      workspaceId: "workspace-child",
      projectId: "project-child",
      cwd: "/tmp/child",
      kind: "worktree" as const,
      displayName: "Child workspace",
      title: null,
      branch: "child",
      baseBranch: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      archivedAt: null,
    };
    const project = {
      projectId: "project-child",
      rootPath: "/tmp/child",
      kind: "git" as const,
      displayName: "Project",
      customName: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      archivedAt: null,
    };
    const detachAgent = vi.fn().mockResolvedValue({
      record: childAfter,
      live: false,
      previousParentAgentId: "parent-agent",
    });
    const getAgent = vi.fn(() => null);

    const session = createSessionForTest({
      messages,
      agentManager: {
        getAgent,
        detachAgent,
        removeParentWatch: vi.fn().mockResolvedValue(true),
      },
      agentStorage: {
        list: vi.fn().mockResolvedValue([]),
        get: vi.fn().mockResolvedValue(null),
      },
      workspaceRegistry: {
        get: vi.fn().mockResolvedValue(workspace),
        list: vi.fn().mockResolvedValue([workspace]),
      },
      projectRegistry: {
        get: vi.fn().mockResolvedValue(project),
        list: vi.fn().mockResolvedValue([project]),
      },
    });

    await session.handleMessage({
      type: "fetch_agents_request",
      requestId: "subscribe-agents",
      subscribe: { subscriptionId: "agents-sub" },
    });
    messages.splice(0);

    await session.handleMessage({
      type: "agent.detach.request",
      agentId: childBefore.id,
      requestId: "detach-1",
    });

    expect(detachAgent).toHaveBeenCalledWith("child-agent");
    expect(messages).toContainEqual({
      type: "agent_update",
      payload: {
        kind: "upsert",
        agent: expect.objectContaining({
          id: "child-agent",
          labels: { topic: "handoff" },
          workspaceId: "workspace-child",
        }),
        project: expect.objectContaining({
          projectKey: "project-child",
          workspaceName: "Child workspace",
        }),
      },
    });
    expect(messages).toContainEqual({
      type: "agent.detach.response",
      payload: {
        requestId: "detach-1",
        agentId: "child-agent",
        accepted: true,
        error: null,
        previousParentAgentId: "parent-agent",
        removedParentSubscription: true,
      },
    });
  });
});

function createProjectRecord(rootPath: string, archivedAt: string | null = null) {
  return {
    projectId: `project:${rootPath}`,
    rootPath,
    kind: "git" as const,
    displayName: "Project",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt,
  };
}

describe("project config RPC authorization", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeRoot(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "project-config-session-test-")));
    tempDirs.push(root);
    return root;
  }

  test("read_project_config_request accepts the same root with a trailing slash", async () => {
    const repoRoot = makeRoot();
    writeFileSync(join(repoRoot, "paseo.json"), JSON.stringify({ worktree: { setup: "npm ci" } }));
    const messages: unknown[] = [];
    const session = createSessionForTest({
      messages,
      projectRegistry: { list: vi.fn().mockResolvedValue([createProjectRecord(repoRoot)]) },
    });

    await session.handleMessage({
      type: "read_project_config_request",
      requestId: "read-trailing-slash-1",
      repoRoot: `${repoRoot}/`,
    });

    expect(messages).toEqual([
      {
        type: "read_project_config_response",
        payload: {
          requestId: "read-trailing-slash-1",
          repoRoot,
          ok: true,
          configFileName: "paseo.json",
          config: { worktree: { setup: "npm ci" } },
          revision: expect.objectContaining({
            mtimeMs: expect.any(Number),
            size: expect.any(Number),
          }),
        },
      },
    ]);
  });

  // POSIX-only: creates a directory symlink without Windows privileges.
  test.skipIf(isPlatform("win32"))(
    "read_project_config_request accepts a symlink to an active project root",
    async () => {
      const repoRoot = makeRoot();
      writeFileSync(
        join(repoRoot, "paseo.json"),
        JSON.stringify({ worktree: { setup: "npm ci" } }),
      );
      const linkRoot = join(makeRoot(), "link");
      symlinkSync(repoRoot, linkRoot, "dir");
      const messages: unknown[] = [];
      const session = createSessionForTest({
        messages,
        projectRegistry: { list: vi.fn().mockResolvedValue([createProjectRecord(repoRoot)]) },
      });

      await session.handleMessage({
        type: "read_project_config_request",
        requestId: "read-symlink-1",
        repoRoot: linkRoot,
      });

      expect(messages).toEqual([
        {
          type: "read_project_config_response",
          payload: {
            requestId: "read-symlink-1",
            repoRoot,
            ok: true,
            configFileName: "paseo.json",
            config: { worktree: { setup: "npm ci" } },
            revision: expect.objectContaining({
              mtimeMs: expect.any(Number),
              size: expect.any(Number),
            }),
          },
        },
      ]);
    },
  );

  test("read_project_config_request rejects archived and unknown roots with project_not_found", async () => {
    const archivedRoot = makeRoot();
    const unknownRoot = makeRoot();
    const messages: unknown[] = [];
    const session = createSessionForTest({
      messages,
      projectRegistry: {
        list: vi
          .fn()
          .mockResolvedValue([createProjectRecord(archivedRoot, "2026-01-02T00:00:00.000Z")]),
      },
    });

    await session.handleMessage({
      type: "read_project_config_request",
      requestId: "archived-1",
      repoRoot: archivedRoot,
    });
    await session.handleMessage({
      type: "read_project_config_request",
      requestId: "unknown-1",
      repoRoot: unknownRoot,
    });

    expect(messages).toEqual([
      {
        type: "read_project_config_response",
        payload: {
          requestId: "archived-1",
          repoRoot: archivedRoot,
          ok: false,
          error: { code: "project_not_found" },
        },
      },
      {
        type: "read_project_config_response",
        payload: {
          requestId: "unknown-1",
          repoRoot: unknownRoot,
          ok: false,
          error: { code: "project_not_found" },
        },
      },
    ]);
  });

  test("read_project_config_request emits raw lifecycle forms for a known project root", async () => {
    const repoRoot = makeRoot();
    writeFileSync(
      join(repoRoot, "paseo.json"),
      JSON.stringify({ worktree: { setup: "npm install", teardown: ["npm run clean"] } }),
    );
    const messages: unknown[] = [];
    const session = createSessionForTest({
      messages,
      projectRegistry: { list: vi.fn().mockResolvedValue([createProjectRecord(repoRoot)]) },
    });

    await session.handleMessage({
      type: "read_project_config_request",
      requestId: "read-1",
      repoRoot,
    });

    expect(messages).toEqual([
      {
        type: "read_project_config_response",
        payload: {
          requestId: "read-1",
          repoRoot,
          ok: true,
          configFileName: "paseo.json",
          config: { worktree: { setup: "npm install", teardown: ["npm run clean"] } },
          revision: expect.objectContaining({
            mtimeMs: expect.any(Number),
            size: expect.any(Number),
          }),
        },
      },
    ]);
  });

  test("write_project_config_request emits stale and write-failed inline domain failures", async () => {
    const staleRoot = makeRoot();
    writeFileSync(join(staleRoot, "paseo.json"), JSON.stringify({ worktree: { setup: "old" } }));
    const writeFailedRoot = join(makeRoot(), "not-a-directory");
    writeFileSync(writeFailedRoot, "file");
    const messages: unknown[] = [];
    const session = createSessionForTest({
      messages,
      projectRegistry: {
        list: vi
          .fn()
          .mockResolvedValue([
            createProjectRecord(staleRoot),
            createProjectRecord(writeFailedRoot),
          ]),
      },
    });

    await session.handleMessage({
      type: "write_project_config_request",
      requestId: "stale-1",
      repoRoot: staleRoot,
      config: { worktree: { setup: "new" } },
      expectedRevision: { mtimeMs: 1, size: 1 },
    });
    await session.handleMessage({
      type: "write_project_config_request",
      requestId: "write-failed-1",
      repoRoot: writeFailedRoot,
      config: { worktree: { setup: "new" } },
      expectedRevision: null,
    });

    expect(messages).toEqual([
      {
        type: "write_project_config_response",
        payload: {
          requestId: "stale-1",
          repoRoot: staleRoot,
          ok: false,
          error: {
            code: "stale_project_config",
            currentRevision: expect.objectContaining({
              mtimeMs: expect.any(Number),
              size: expect.any(Number),
            }),
          },
        },
      },
      {
        type: "write_project_config_response",
        payload: {
          requestId: "write-failed-1",
          repoRoot: writeFailedRoot,
          ok: false,
          error: { code: "write_failed" },
        },
      },
    ]);
  });
});

test("push token registration can be revoked by the connected client", async () => {
  const renewed: string[] = [];
  const revoked: string[] = [];
  const messages: unknown[] = [];
  const session = createSessionForTest({
    messages,
    pushNotifications: asPushNotifications({
      renew: (token: string) => renewed.push(token),
      revoke: (token: string) => revoked.push(token),
    }),
  });

  await session.handleMessage({
    type: "register_push_token",
    token: "ExponentPushToken[test-device]",
  });
  await session.handleMessage({
    type: "push.unregister.request",
    token: "ExponentPushToken[test-device]",
    requestId: "revoke-1",
  });
  await session.handleMessage({
    type: "client_heartbeat",
    deviceType: "mobile",
    focusedAgentId: null,
    lastActivityAt: "2026-08-10T00:00:00.000Z",
    appVisible: false,
  });

  expect(renewed).toEqual(["ExponentPushToken[test-device]"]);
  expect(revoked).toEqual(["ExponentPushToken[test-device]"]);
  expect(messages).toEqual([
    {
      type: "push.unregister.response",
      payload: { requestId: "revoke-1" },
    },
  ]);
});

test("only the owner's app, signed in with the password, manages browser push", async () => {
  const subscribed: string[] = [];
  const unsubscribed: string[] = [];
  const webPush: NonNullable<SessionOptions["webPush"]> = {
    publicKey: "test-public-key",
    subscribe: (input) => {
      subscribed.push(`${input.clientId}:${input.endpoint}`);
      return null;
    },
    unsubscribe: (endpoint) => {
      unsubscribed.push(endpoint);
    },
    send: async () => {},
  };
  const endpoint = "https://fcm.googleapis.com/fcm/send/device";
  async function attempt(opts: {
    principalId: string | null;
    clientType: "browser" | "mobile" | "cli";
    credential: "password" | "local" | "service" | "open" | "plugin" | null;
    via?: "routed" | "hostLink";
  }) {
    const messages: SessionOutboundMessage[] = [];
    const source = {};
    const session = createSessionForTest({
      messages,
      webPush,
      clientId: "phone",
      principalId: opts.principalId,
      clientType: opts.clientType,
    });
    if (opts.credential !== null) session.setSourceCredential(source, opts.credential);
    if (opts.via === "routed") session.setSourceRouted(source, true);
    if (opts.via === "hostLink") session.setSourceHostLink(source, { producerServerId: "srv" });
    await session.handleMessage(
      {
        type: "push.web.subscribe.request",
        endpoint,
        keys: { p256dh: "key", auth: "secret" },
        requestId: "subscribe",
      },
      source,
    );
    await session.handleMessage(
      { type: "push.web.unsubscribe.request", endpoint, requestId: "unsubscribe" },
      source,
    );
    return {
      offered: session.canManageWebPush(source),
      subscribe: findByType(messages, "push.web.subscribe.response")?.payload,
      unsubscribe: findByType(messages, "push.web.unsubscribe.response")?.payload,
    };
  }

  for (const denied of [
    {
      principalId: "service:svc_1",
      clientType: "browser" as const,
      credential: "service" as const,
    },
    {
      principalId: "service:svc_1",
      clientType: "browser" as const,
      credential: "password" as const,
    },
    { principalId: null, clientType: "browser" as const, credential: "password" as const },
    { principalId: "owner", clientType: "browser" as const, credential: "local" as const },
    { principalId: "owner", clientType: "browser" as const, credential: "open" as const },
    { principalId: "owner", clientType: "browser" as const, credential: "plugin" as const },
    { principalId: "owner", clientType: "browser" as const, credential: null },
    { principalId: "owner", clientType: "cli" as const, credential: "password" as const },
    {
      principalId: "owner",
      clientType: "browser" as const,
      credential: "password" as const,
      via: "routed" as const,
    },
    {
      principalId: "owner",
      clientType: "browser" as const,
      credential: "password" as const,
      via: "hostLink" as const,
    },
  ]) {
    // A service principal is stopped earlier, by its operation restrictions, with no response.
    const result = await attempt(denied);
    expect(result.offered).toBe(false);
    expect(result.subscribe?.accepted ?? false).toBe(false);
    expect(result.unsubscribe?.accepted ?? false).toBe(false);
  }
  expect(subscribed).toEqual([]);
  expect(unsubscribed).toEqual([]);

  expect(
    await attempt({ principalId: "owner", clientType: "browser", credential: "password" }),
  ).toEqual({
    offered: true,
    subscribe: { requestId: "subscribe", accepted: true },
    unsubscribe: { requestId: "unsubscribe", accepted: true },
  });
  expect(subscribed).toEqual([`phone:${endpoint}`]);
  expect(unsubscribed).toEqual([endpoint]);

  // A failed save reaches the client as an error, never as an accepted subscription.
  webPush.subscribe = () => {
    throw new Error("disk full");
  };
  const messages: SessionOutboundMessage[] = [];
  const source = {};
  const session = createSessionForTest({
    messages,
    webPush,
    principalId: "owner",
    clientType: "browser",
  });
  session.setSourceCredential(source, "password");
  await session.handleMessage(
    {
      type: "push.web.subscribe.request",
      endpoint,
      keys: { p256dh: "key", auth: "secret" },
      requestId: "failed",
    },
    source,
  );
  expect(findByType(messages, "push.web.subscribe.response")).toBeUndefined();
  expect(findByType(messages, "rpc_error")?.payload).toMatchObject({
    requestId: "failed",
    code: "handler_error",
  });
});

test("push token revocation only acknowledges durable removal", async () => {
  const renewed: string[] = [];
  const messages: SessionOutboundMessage[] = [];
  const session = createSessionForTest({
    messages,
    pushNotifications: asPushNotifications({
      renew: (token: string) => renewed.push(token),
      revoke: () => {
        throw new Error("disk full");
      },
    }),
  });

  await session.handleMessage({
    type: "register_push_token",
    token: "ExponentPushToken[test-device]",
  });
  await session.handleMessage({
    type: "push.unregister.request",
    token: "ExponentPushToken[test-device]",
    requestId: "revoke-failed",
  });
  await session.handleMessage({
    type: "client_heartbeat",
    deviceType: "mobile",
    focusedAgentId: null,
    lastActivityAt: "2026-08-10T00:00:00.000Z",
    appVisible: false,
  });

  expect(renewed).toEqual(["ExponentPushToken[test-device]", "ExponentPushToken[test-device]"]);
  expect(messages.some((message) => message.type === "push.unregister.response")).toBe(false);
  expect(messages).toContainEqual({
    type: "rpc_error",
    payload: {
      requestId: "revoke-failed",
      requestType: "push.unregister.request",
      error: "Request failed: disk full",
      code: "handler_error",
    },
  });
});

describe("daemon status RPC", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeHome(): string {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "daemon-session-test-")));
    tempDirs.push(home);
    return home;
  }

  test("daemon.get_status.request reports identity, runtime config, and mapped providers", async () => {
    const messages: unknown[] = [];
    const session = createSessionForTest({
      messages,
      paseoHome: makeHome(),
      serverId: "srv-test",
      daemonVersion: "9.9.9",
      daemonRuntimeConfig: { listen: "127.0.0.1:6767", getRelayConfig: () => null },
      agentManager: {
        listProviderAvailability: vi.fn().mockResolvedValue([
          { provider: "claude", available: true },
          { provider: "codex", available: false, error: "boom" },
        ]),
      },
    });

    await session.handleMessage({ type: "daemon.get_status.request", requestId: "status-1" });

    expect(messages).toEqual([
      {
        type: "daemon.get_status.response",
        payload: {
          requestId: "status-1",
          serverId: "srv-test",
          version: "9.9.9",
          pid: process.pid,
          nodePath: process.execPath,
          startedAt: null,
          listen: "127.0.0.1:6767",
          relay: null,
          providers: [
            { provider: "claude", available: true, error: null },
            { provider: "codex", available: false, error: "boom" },
          ],
          terminalCleanupUnconfirmed: [],
        },
      },
    ]);
  });

  test("daemon.get_status.request reports what a terminal cleanup could not confirm gone", async () => {
    const messages: unknown[] = [];
    const paseoHome = makeHome();
    const unresolved = {
      pid: 4242,
      role: "terminal program" as const,
      reason: "still alive" as const,
      detail: "survived SIGKILL",
    };
    await writeTerminalCleanupRecord(paseoHome, {
      recordId: "closing-record",
      pid: 4241,
      bootId: null,
      createdAt: new Date().toISOString(),
      identity: { startedAt: "Thu Jan  1 00:00:00 1970", commandLine: "worker" },
      protocolVersion: 1,
      paseoVersion: "0.0.0-test",
      socketPath: join(paseoHome, "closing.sock"),
      secret: "closing-secret",
      terminals: [{ id: "t1", pid: 4242, startedAt: "Thu Jan  1 00:00:00 1970" }],
      closing: { unresolved: [unresolved] },
    });
    const session = createSessionForTest({
      messages,
      paseoHome,
      serverId: "srv-test",
      daemonVersion: "9.9.9",
      daemonRuntimeConfig: { listen: "127.0.0.1:6767", getRelayConfig: () => null },
      agentManager: { listProviderAvailability: vi.fn().mockResolvedValue([]) },
    });

    await session.handleMessage({ type: "daemon.get_status.request", requestId: "status-2" });

    expect(messages).toEqual([
      expect.objectContaining({
        type: "daemon.get_status.response",
        payload: expect.objectContaining({ terminalCleanupUnconfirmed: [unresolved] }),
      }),
    ]);
  });

  test("daemon.get_status.request fails when a terminal cleanup record cannot be read", async () => {
    const messages: unknown[] = [];
    const paseoHome = makeHome();
    mkdirSync(terminalWorkerDirectory(paseoHome), { recursive: true });
    const cleanupPath = terminalCleanupRecordPath(paseoHome, "closing-record");
    writeFileSync(cleanupPath, "{ not json");
    const session = createSessionForTest({
      messages,
      paseoHome,
      serverId: "srv-test",
      daemonVersion: "9.9.9",
      daemonRuntimeConfig: { listen: "127.0.0.1:6767", getRelayConfig: () => null },
      agentManager: { listProviderAvailability: vi.fn().mockResolvedValue([]) },
    });

    await session.handleMessage({ type: "daemon.get_status.request", requestId: "status-3" });

    expect(messages).toContainEqual(
      expect.objectContaining({
        type: "rpc_error",
        payload: expect.objectContaining({
          requestId: "status-3",
          error: expect.stringContaining(cleanupPath),
        }),
      }),
    );
    expect(messages).not.toContainEqual(
      expect.objectContaining({ type: "daemon.get_status.response" }),
    );
  });

  test("daemon.get_status.request falls back to a null/empty status when provider listing fails", async () => {
    const messages: unknown[] = [];
    const session = createSessionForTest({
      messages,
      paseoHome: makeHome(),
      serverId: "srv-test",
      daemonVersion: "9.9.9",
      daemonRuntimeConfig: { listen: "127.0.0.1:6767", getRelayConfig: () => null },
      agentManager: {
        listProviderAvailability: vi.fn().mockRejectedValue(new Error("provider listing failed")),
      },
    });

    await session.handleMessage({
      type: "daemon.get_status.request",
      requestId: "status-fallback-1",
    });

    expect(messages).toEqual([
      {
        type: "daemon.get_status.response",
        payload: {
          requestId: "status-fallback-1",
          serverId: "srv-test",
          version: "9.9.9",
          pid: process.pid,
          nodePath: process.execPath,
          startedAt: null,
          listen: null,
          relay: null,
          providers: [],
          terminalCleanupUnconfirmed: [],
        },
      },
    ]);
  });
});

function createWorkspaceGitSnapshot(
  cwd: string,
  overrides?: {
    git?: Record<string, unknown>;
    forge?: Record<string, unknown>;
  },
) {
  return {
    cwd,
    git: {
      isGit: true,
      repoRoot: cwd,
      mainRepoRoot: null,
      currentBranch: "feature/service",
      remoteUrl: "https://github.com/getpaseo/paseo.git",
      isPaseoOwnedWorktree: false,
      isDirty: true,
      baseRef: "main",
      aheadBehind: { ahead: 2, behind: 1 },
      aheadOfOrigin: 2,
      behindOfOrigin: 1,
      hasRemote: true,
      diffStat: { additions: 3, deletions: 1 },
      ...overrides?.git,
    },
    forge: {
      featuresEnabled: false,
      pullRequest: null,
      error: null,
      ...overrides?.forge,
    },
  };
}

function createTerminalManagerStub(options?: { setTerminalTitle?: ReturnType<typeof vi.fn> }): {
  setTerminalTitle: ReturnType<typeof vi.fn>;
  subscribeTerminalsChanged: ReturnType<typeof vi.fn>;
  subscribeTerminalWorkspaceContributionChanged: ReturnType<typeof vi.fn>;
} {
  return {
    setTerminalTitle: options?.setTerminalTitle ?? vi.fn(),
    subscribeTerminalsChanged: vi.fn(() => () => {}),
    subscribeTerminalWorkspaceContributionChanged: vi.fn(() => () => {}),
  };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("session provider refresh cwd routing", () => {
  test("routes no-cwd provider snapshot refreshes through settings refresh", async () => {
    const {
      manager: providerSnapshotManager,
      refreshSettingsSnapshot,
      refreshSnapshotForCwd,
    } = createProviderSnapshotManagerStub();
    const session = createSessionForTest({ providerSnapshotManager });

    await session.handleMessage({
      type: "refresh_providers_snapshot_request",
      providers: ["codex"],
      requestId: "refresh-settings",
    });

    expect(refreshSettingsSnapshot).toHaveBeenCalledWith({
      providers: ["codex"],
    });
    expect(refreshSnapshotForCwd).not.toHaveBeenCalled();
  });

  test("routes cwd provider snapshot refreshes through workspace refresh", async () => {
    const {
      manager: providerSnapshotManager,
      refreshSnapshotForCwd,
      refreshSettingsSnapshot,
    } = createProviderSnapshotManagerStub();
    const session = createSessionForTest({ providerSnapshotManager });

    await session.handleMessage({
      type: "refresh_providers_snapshot_request",
      cwd: "/tmp/workspace-refresh",
      providers: ["codex"],
      requestId: "refresh-workspace",
    });

    expect(refreshSnapshotForCwd).toHaveBeenCalledWith({
      cwd: "/tmp/workspace-refresh",
      providers: ["codex"],
    });
    expect(refreshSettingsSnapshot).not.toHaveBeenCalled();
  });

  test("get_providers_snapshot_request forwards cwd to the provider authority", async () => {
    const messages: unknown[] = [];
    const workspaceCwd = resolvePath("/tmp/session-provider-snapshot");
    const { manager: providerSnapshotManager, getSnapshot } = createProviderSnapshotManagerStub();
    const session = createSessionForTest({ messages, providerSnapshotManager });

    await session.handleMessage({
      type: "get_providers_snapshot_request",
      cwd: workspaceCwd,
      requestId: "snapshot-workspace",
    });

    expect(getSnapshot).toHaveBeenCalledWith(workspaceCwd);
  });

  test("preserves legacy model and mode list requests without cwd as global", async () => {
    const messages: unknown[] = [];
    const {
      manager: providerSnapshotManager,
      getSnapshot,
      warmUpSnapshotForCwd,
    } = createProviderSnapshotManagerStub();
    getSnapshot.mockReturnValue(
      createProviderSnapshot([
        {
          provider: "codex",
          status: "loading",
          enabled: true,
        },
      ]),
    );
    const session = createSessionForTest({ messages, providerSnapshotManager });

    await session.handleMessage({
      type: "list_provider_models_request",
      provider: "codex",
      requestId: "models-home",
    });
    await session.handleMessage({
      type: "list_provider_modes_request",
      provider: "codex",
      requestId: "modes-home",
    });

    expect(getSnapshot).toHaveBeenCalledWith(undefined);
    expect(warmUpSnapshotForCwd).toHaveBeenCalledWith({
      cwd: undefined,
      providers: ["codex"],
    });
  });

  test("legacy model list request treats disabled snapshot entries as unavailable without warming", async () => {
    const messages: unknown[] = [];
    const { manager: providerSnapshotManager, warmUpSnapshotForCwd } =
      createProviderSnapshotManagerStub();
    providerSnapshotManager.getSnapshot = vi.fn(() =>
      createProviderSnapshot([
        {
          provider: "codex",
          status: "loading",
          enabled: false,
        },
      ]),
    );
    const session = createSessionForTest({ messages, providerSnapshotManager });

    await session.handleMessage({
      type: "list_provider_models_request",
      provider: "codex",
      requestId: "models-disabled",
    });

    expect(warmUpSnapshotForCwd).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "list_provider_models_response",
      payload: {
        provider: "codex",
        error: "Provider codex is disabled",
        fetchedAt: expect.any(String),
        requestId: "models-disabled",
      },
    });
  });

  test("legacy mode list request treats disabled snapshot entries as unavailable without warming", async () => {
    const messages: unknown[] = [];
    const { manager: providerSnapshotManager, warmUpSnapshotForCwd } =
      createProviderSnapshotManagerStub();
    providerSnapshotManager.getSnapshot = vi.fn(() =>
      createProviderSnapshot([
        {
          provider: "codex",
          status: "loading",
          enabled: false,
        },
      ]),
    );
    const session = createSessionForTest({ messages, providerSnapshotManager });

    await session.handleMessage({
      type: "list_provider_modes_request",
      provider: "codex",
      requestId: "modes-disabled",
    });

    expect(warmUpSnapshotForCwd).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "list_provider_modes_response",
      payload: {
        provider: "codex",
        error: "Provider codex is disabled",
        fetchedAt: expect.any(String),
        requestId: "modes-disabled",
      },
    });
  });

  test("list_provider_models_request awaits warmup and emits ready models", async () => {
    const messages: unknown[] = [];
    const warmupDeferred = deferred<void>();
    const {
      manager: providerSnapshotManager,
      getSnapshot,
      warmUpSnapshotForCwd,
    } = createProviderSnapshotManagerStub();
    getSnapshot.mockReturnValueOnce(
      createProviderSnapshot([
        {
          provider: "codex",
          status: "loading",
          enabled: true,
        },
      ]),
    );
    getSnapshot.mockReturnValue(
      createProviderSnapshot([
        {
          provider: "codex",
          status: "ready",
          enabled: true,
          models: [{ provider: "codex", id: "gpt-5.4", label: "GPT-5.4" }],
          modes: [],
          fetchedAt: "2026-05-28T00:00:00.000Z",
        },
      ]),
    );
    warmUpSnapshotForCwd.mockReturnValue(warmupDeferred.promise);
    const session = createSessionForTest({ messages, providerSnapshotManager });

    const responsePromise = session.handleMessage({
      type: "list_provider_models_request",
      provider: "codex",
      requestId: "models-loading-home",
    });

    expect(warmUpSnapshotForCwd).toHaveBeenCalledWith({
      cwd: undefined,
      providers: ["codex"],
    });
    warmupDeferred.resolve();
    await responsePromise;

    expect(messages).toContainEqual({
      type: "list_provider_models_response",
      payload: {
        provider: "codex",
        models: [
          {
            provider: "codex",
            id: "gpt-5.4",
            label: "GPT-5.4",
          },
        ],
        error: null,
        fetchedAt: "2026-05-28T00:00:00.000Z",
        requestId: "models-loading-home",
      },
    });
  });
});

describe("session checkout merge handling", () => {
  test("uses workspace git service snapshot for merge-to-base preflight", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const checkoutDiffManager = { scheduleRefreshForCwd: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue(
        createWorkspaceGitSnapshot("/tmp/request-worktree", {
          git: {
            isGit: true,
            baseRef: "main",
            isDirty: false,
          },
        }),
      ),
    };
    const session = createSessionForTest({
      github,
      checkoutDiffManager,
      workspaceGitService,
      messages,
    });

    checkoutGitMocks.mergeToBase.mockResolvedValue("/tmp/base-worktree");

    await session.handleMessage({
      type: "checkout_merge_request",
      cwd: "/tmp/request-worktree",
      baseRef: "main",
      requestId: "request-1",
    });

    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree");
    expect(checkoutGitMocks.getCheckoutStatus).not.toHaveBeenCalled();
    expect(checkoutGitMocks.mergeToBase).toHaveBeenCalledWith(
      "/tmp/request-worktree",
      {
        baseRef: "main",
        mode: "merge",
      },
      { paseoHome: "/tmp/paseo-home" },
    );
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/base-worktree", {
      force: true,
      afterInFlight: true,
      reason: "merge-to-base",
    });
    expect(github.invalidate).toHaveBeenCalledTimes(1);
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/base-worktree" });
    expect(checkoutDiffManager.scheduleRefreshForCwd).toHaveBeenCalledWith("/tmp/request-worktree");
    expect(messages).toContainEqual({
      type: "checkout_merge_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-1",
      },
    });
  });

  test("uses snapshot dirty state for merge-from-base clean target preflight", async () => {
    const messages: unknown[] = [];
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue(
        createWorkspaceGitSnapshot("/tmp/request-worktree", {
          git: {
            isDirty: true,
          },
        }),
      ),
    };
    const session = createSessionForTest({ workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_merge_from_base_request",
      cwd: "/tmp/request-worktree",
      baseRef: "main",
      requireCleanTarget: true,
      requestId: "request-merge-from-base",
    });

    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree");
    expect(messages).toContainEqual({
      type: "checkout_merge_from_base_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: false,
        error: {
          code: "UNKNOWN",
          message: "Working directory has uncommitted changes.",
        },
        requestId: "request-merge-from-base",
      },
    });
  });

  test("forces a workspace git snapshot refresh after merge-from-base succeeds", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue(
        createWorkspaceGitSnapshot("/tmp/request-worktree", {
          git: {
            isDirty: false,
          },
        }),
      ),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });
    checkoutGitMocks.mergeFromBase.mockResolvedValue(undefined);

    await session.handleMessage({
      type: "checkout_merge_from_base_request",
      cwd: "/tmp/request-worktree",
      baseRef: "main",
      requireCleanTarget: true,
      requestId: "request-merge-from-base-success",
    });

    expect(checkoutGitMocks.mergeFromBase).toHaveBeenCalledWith(
      "/tmp/request-worktree",
      {
        baseRef: "main",
        requireCleanTarget: true,
      },
      { paseoHome: "/tmp/paseo-home", worktreesRoot: undefined },
    );
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      afterInFlight: true,
      reason: "merge-from-base",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(messages).toContainEqual({
      type: "checkout_merge_from_base_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-merge-from-base-success",
      },
    });
  });
});

describe("session checkout commit handling", () => {
  const tempDirs: string[] = [];
  const PRE_CHANGE_COMMIT_PROMPT = `Write a concise git commit message for the changes below.

Concise, imperative mood, no trailing period.

Return JSON only with a single field 'message'.

Files changed:
M\tfile.txt\t(+1 -0)

diff --git a/file.txt b/file.txt
+hello
`;

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeRoot(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "commit-metadata-session-test-")));
    tempDirs.push(root);
    return root;
  }

  function writeConfig(repoRoot: string, config: unknown): void {
    writeFileSync(join(repoRoot, "paseo.json"), `${JSON.stringify(config)}\n`);
  }

  async function generateCommitPromptWithConfig(config: unknown): Promise<string> {
    const repoRoot = makeRoot();
    if (typeof config === "string") {
      writeFileSync(join(repoRoot, "paseo.json"), config);
    } else if (config !== undefined) {
      writeConfig(repoRoot, config);
    }

    const workspaceGitService = {
      getCheckoutDiff: vi.fn().mockResolvedValue({
        diff: "diff --git a/file.txt b/file.txt\n+hello\n",
        structured: [
          {
            path: "file.txt",
            additions: 1,
            deletions: 0,
            isNew: false,
            isDeleted: false,
            hunks: [],
            status: "ok",
          },
        ],
      }),
      getSnapshot: vi.fn().mockResolvedValue({}),
      resolveRepoRoot: vi.fn().mockResolvedValue(repoRoot),
    };
    agentResponseMocks.generateStructuredAgentResponseWithFallback.mockResolvedValue({
      message: "Update file",
    });
    checkoutGitMocks.commitChanges.mockResolvedValue(undefined);
    const session = createSessionForTest({ workspaceGitService });

    await session.handleMessage({
      type: "checkout_commit_request",
      cwd: join(repoRoot, "nested"),
      message: "",
      addAll: true,
      requestId: "request-generated-commit",
    });

    return String(
      agentResponseMocks.generateStructuredAgentResponseWithFallback.mock.calls[0]?.[0].prompt,
    );
  }

  test("forces a workspace git snapshot refresh after committing", async () => {
    const messages: unknown[] = [];
    const checkoutDiffManager = { scheduleRefreshForCwd: vi.fn() };
    const workspaceGitService = { getSnapshot: vi.fn().mockResolvedValue({}) };
    const session = createSessionForTest({ checkoutDiffManager, workspaceGitService, messages });

    checkoutGitMocks.commitChanges.mockResolvedValue(undefined);

    await session.handleMessage({
      type: "checkout_commit_request",
      cwd: "/tmp/request-worktree",
      message: "Ship it",
      addAll: true,
      requestId: "request-commit",
    });

    expect(checkoutGitMocks.commitChanges).toHaveBeenCalledWith("/tmp/request-worktree", {
      message: "Ship it",
      addAll: true,
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      afterInFlight: true,
      reason: "commit-changes",
    });
    expect(checkoutDiffManager.scheduleRefreshForCwd).toHaveBeenCalledWith("/tmp/request-worktree");
    expect(messages).toContainEqual({
      type: "checkout_commit_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-commit",
      },
    });
  });

  test("generates commit messages from checkout diffs read through the workspace git service", async () => {
    const messages: unknown[] = [];
    const workspaceGitService = {
      getCheckoutDiff: vi.fn().mockResolvedValue({
        diff: "diff --git a/file.txt b/file.txt\n+hello\n",
        structured: [
          {
            path: "file.txt",
            additions: 1,
            deletions: 0,
            isNew: false,
            isDeleted: false,
            hunks: [],
            status: "ok",
          },
        ],
      }),
      getSnapshot: vi.fn().mockResolvedValue({}),
    };
    agentResponseMocks.generateStructuredAgentResponseWithFallback.mockResolvedValue({
      message: "Update file",
    });
    checkoutGitMocks.commitChanges.mockResolvedValue(undefined);
    const session = createSessionForTest({ workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_commit_request",
      cwd: "/tmp/request-worktree",
      message: "",
      addAll: true,
      requestId: "request-generated-commit",
    });

    expect(workspaceGitService.getCheckoutDiff).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.getCheckoutDiff).toHaveBeenCalledWith("/tmp/request-worktree", {
      mode: "uncommitted",
      includeStructured: true,
    });
    expect(agentResponseMocks.generateStructuredAgentResponseWithFallback).toHaveBeenCalledWith(
      expect.objectContaining({
        persistSession: false,
        agentConfigOverrides: expect.objectContaining({
          title: "Commit generator",
          internal: true,
        }),
      }),
    );
    expect(checkoutGitMocks.commitChanges).toHaveBeenCalledWith("/tmp/request-worktree", {
      message: "Update file",
      addAll: true,
    });
    expect(messages).toContainEqual({
      type: "checkout_commit_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-generated-commit",
      },
    });
  });

  test.each([
    ["paseo.json missing", undefined],
    ["paseo.json exists but invalid JSON", "{ nope"],
    ["paseo.json valid but missing metadataGeneration", {}],
    ["metadataGeneration is schema-invalid", { metadataGeneration: "not an object" }],
    [
      "metadataGeneration exists but missing commitMessage",
      { metadataGeneration: { pullRequest: { instructions: "Write a punchy PR." } } },
    ],
    [
      "commitMessage exists but instructions is undefined",
      { metadataGeneration: { commitMessage: {} } },
    ],
    [
      "commitMessage exists but instructions is empty",
      { metadataGeneration: { commitMessage: { instructions: "" } } },
    ],
    [
      "commitMessage exists but instructions is whitespace-only",
      { metadataGeneration: { commitMessage: { instructions: "   \n\t " } } },
    ],
  ])("renders the default commit style when no override applies (%s)", async (_name, config) => {
    const prompt = await generateCommitPromptWithConfig(config);

    expect(prompt).toBe(PRE_CHANGE_COMMIT_PROMPT);
  });

  test("commit instructions replace the default commit style", async () => {
    const prompt = await generateCommitPromptWithConfig({
      metadataGeneration: {
        commitMessage: {
          instructions: "Use conventional commits.\nAccept XML-ish <scope> text.",
        },
      },
    });

    expect(prompt).toContain("Use conventional commits.\nAccept XML-ish <scope> text.");
    expect(prompt).not.toContain("Concise, imperative mood, no trailing period.");

    const contractIndex = prompt.indexOf("Write a concise git commit message");
    const styleIndex = prompt.indexOf("Use conventional commits.");
    const jsonContractIndex = prompt.indexOf("Return JSON only");
    const fileListIndex = prompt.indexOf("Files changed:");
    const patchIndex = prompt.indexOf("diff --git");

    expect(contractIndex).toBeGreaterThanOrEqual(0);
    expect(contractIndex).toBeLessThan(styleIndex);
    expect(styleIndex).toBeLessThan(jsonContractIndex);
    expect(jsonContractIndex).toBeLessThan(fileListIndex);
    expect(fileListIndex).toBeLessThan(patchIndex);
  });

  test("keeps the commit fallback when structured generation fails", async () => {
    const messages: unknown[] = [];
    const workspaceGitService = {
      getCheckoutDiff: vi.fn().mockResolvedValue({
        diff: "diff --git a/file.txt b/file.txt\n+hello\n",
        structured: [],
      }),
      getSnapshot: vi.fn().mockResolvedValue({}),
      resolveRepoRoot: vi.fn().mockResolvedValue(makeRoot()),
    };
    agentResponseMocks.generateStructuredAgentResponseWithFallback.mockRejectedValue(
      new StructuredAgentFallbackError([]),
    );
    checkoutGitMocks.commitChanges.mockResolvedValue(undefined);
    const session = createSessionForTest({ workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_commit_request",
      cwd: "/tmp/request-worktree",
      message: "",
      addAll: true,
      requestId: "request-generated-commit-fallback",
    });

    expect(checkoutGitMocks.commitChanges).toHaveBeenCalledWith("/tmp/request-worktree", {
      message: "Update files",
      addAll: true,
    });
    expect(messages).toContainEqual({
      type: "checkout_commit_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-generated-commit-fallback",
      },
    });
  });

  test("does not force a workspace git snapshot refresh when commit fails", async () => {
    const messages: unknown[] = [];
    const workspaceGitService = { getSnapshot: vi.fn().mockResolvedValue({}) };
    const session = createSessionForTest({ workspaceGitService, messages });
    checkoutGitMocks.commitChanges.mockRejectedValue(new Error("nothing to commit"));

    await session.handleMessage({
      type: "checkout_commit_request",
      cwd: "/tmp/request-worktree",
      message: "Ship it",
      addAll: true,
      requestId: "request-commit-failure",
    });

    expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "checkout_commit_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: false,
        error: {
          code: "UNKNOWN",
          message: "nothing to commit",
        },
        requestId: "request-commit-failure",
      },
    });
  });
});

describe("session checkout pull request creation", () => {
  const tempDirs: string[] = [];
  const PRE_CHANGE_PULL_REQUEST_PROMPT = `Write a pull request title and body for the changes below.

Clear, descriptive title; body explaining what changed and why.

Return JSON only with fields 'title' and 'body'.

Files changed:
M\tfile.txt\t(+1 -0)

diff --git a/file.txt b/file.txt
+hello
`;

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeRoot(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pr-metadata-session-test-")));
    tempDirs.push(root);
    return root;
  }

  function writeConfig(repoRoot: string, config: unknown): void {
    writeFileSync(join(repoRoot, "paseo.json"), `${JSON.stringify(config)}\n`);
  }

  async function generatePullRequestCallWithConfig(config: unknown): Promise<unknown> {
    const repoRoot = makeRoot();
    if (typeof config === "string") {
      writeFileSync(join(repoRoot, "paseo.json"), config);
    } else if (config !== undefined) {
      writeConfig(repoRoot, config);
    }

    const workspaceGitService = {
      getCheckoutDiff: vi.fn().mockResolvedValue({
        diff: "diff --git a/file.txt b/file.txt\n+hello\n",
        structured: [
          {
            path: "file.txt",
            additions: 1,
            deletions: 0,
            isNew: false,
            isDeleted: false,
            hunks: [],
            status: "ok",
          },
        ],
      }),
      resolveRepoRoot: vi.fn().mockResolvedValue(repoRoot),
    };
    agentResponseMocks.generateStructuredAgentResponseWithFallback.mockResolvedValue({
      title: "Update file",
      body: "Updates file.",
    });
    checkoutGitMocks.createPullRequest.mockResolvedValue({
      url: "https://github.com/getpaseo/paseo/pull/1",
      number: 1,
    });
    const session = createSessionForTest({ workspaceGitService });

    await session.handleMessage({
      type: "checkout_pr_create_request",
      cwd: join(repoRoot, "nested"),
      baseRef: "main",
      title: "",
      body: "",
      requestId: "request-generated-pr",
    });

    return agentResponseMocks.generateStructuredAgentResponseWithFallback.mock.calls[0]?.[0];
  }

  async function generatePullRequestPromptWithConfig(config: unknown): Promise<string> {
    const call = await generatePullRequestCallWithConfig(config);
    return String((call as { prompt?: unknown } | undefined)?.prompt);
  }

  test("generates PR text from checkout diffs read through the workspace git service", async () => {
    const messages: unknown[] = [];
    const workspaceGitService = {
      getCheckoutDiff: vi.fn().mockResolvedValue({
        diff: "diff --git a/file.txt b/file.txt\n+hello\n",
        structured: [
          {
            path: "file.txt",
            additions: 1,
            deletions: 0,
            isNew: false,
            isDeleted: false,
            hunks: [],
            status: "ok",
          },
        ],
      }),
    };
    agentResponseMocks.generateStructuredAgentResponseWithFallback.mockResolvedValue({
      title: "Update file",
      body: "Updates file.",
    });
    checkoutGitMocks.createPullRequest.mockResolvedValue({
      url: "https://github.com/getpaseo/paseo/pull/1",
      number: 1,
    });
    const session = createSessionForTest({ workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_pr_create_request",
      cwd: "/tmp/request-worktree",
      baseRef: "main",
      title: "",
      body: "",
      requestId: "request-generated-pr",
    });

    expect(workspaceGitService.getCheckoutDiff).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.getCheckoutDiff).toHaveBeenCalledWith("/tmp/request-worktree", {
      mode: "base",
      baseRef: "main",
      includeStructured: true,
    });
    expect(agentResponseMocks.generateStructuredAgentResponseWithFallback).toHaveBeenCalledWith(
      expect.objectContaining({
        persistSession: false,
        agentConfigOverrides: expect.objectContaining({
          title: "PR generator",
          internal: true,
        }),
      }),
    );
    expect(checkoutGitMocks.createPullRequest).toHaveBeenCalledWith(
      "/tmp/request-worktree",
      {
        title: "Update file",
        body: "Updates file.",
        base: "main",
      },
      expect.anything(),
      { paseoHome: "/tmp/paseo-home", worktreesRoot: undefined },
    );
    expect(messages).toContainEqual({
      type: "checkout_pr_create_response",
      payload: {
        cwd: "/tmp/request-worktree",
        url: "https://github.com/getpaseo/paseo/pull/1",
        number: 1,
        error: null,
        requestId: "request-generated-pr",
      },
    });
  });

  test.each([
    ["paseo.json missing", undefined],
    ["paseo.json exists but invalid JSON", "{ nope"],
    ["paseo.json valid but missing metadataGeneration", {}],
    ["metadataGeneration is schema-invalid", { metadataGeneration: "not an object" }],
    [
      "metadataGeneration exists but missing pullRequest",
      { metadataGeneration: { commitMessage: { instructions: "Use conventional commits." } } },
    ],
    [
      "pullRequest exists but instructions is undefined",
      { metadataGeneration: { pullRequest: {} } },
    ],
    [
      "pullRequest exists but instructions is empty",
      { metadataGeneration: { pullRequest: { instructions: "" } } },
    ],
    [
      "pullRequest exists but instructions is whitespace-only",
      { metadataGeneration: { pullRequest: { instructions: "   \n\t " } } },
    ],
  ])("renders the default PR style when no override applies (%s)", async (_name, config) => {
    const prompt = await generatePullRequestPromptWithConfig(config);

    expect(prompt).toBe(PRE_CHANGE_PULL_REQUEST_PROMPT);
  });

  test("PR instructions replace the default PR style", async () => {
    const prompt = await generatePullRequestPromptWithConfig({
      metadataGeneration: {
        pullRequest: {
          instructions: "Use a terse title.\nKeep literal <ticket> text.",
        },
      },
    });

    expect(prompt).toContain("Use a terse title.\nKeep literal <ticket> text.");
    expect(prompt).not.toContain("Clear, descriptive title; body explaining what changed and why.");

    const contractIndex = prompt.indexOf("Write a pull request title and body");
    const styleIndex = prompt.indexOf("Use a terse title.");
    const jsonContractIndex = prompt.indexOf("Return JSON only");
    const fileListIndex = prompt.indexOf("Files changed:");
    const patchIndex = prompt.indexOf("diff --git");

    expect(contractIndex).toBeGreaterThanOrEqual(0);
    expect(contractIndex).toBeLessThan(styleIndex);
    expect(styleIndex).toBeLessThan(jsonContractIndex);
    expect(jsonContractIndex).toBeLessThan(fileListIndex);
    expect(fileListIndex).toBeLessThan(patchIndex);
  });

  test("keeps PR generation as one structured call with title and body schema", async () => {
    const call = await generatePullRequestCallWithConfig({
      metadataGeneration: {
        pullRequest: {
          instructions: "Use release-note style.",
        },
      },
    });
    const schema = (call as { schema?: { safeParse?: (value: unknown) => { success: boolean } } })
      .schema;

    expect(agentResponseMocks.generateStructuredAgentResponseWithFallback).toHaveBeenCalledTimes(1);
    expect(call).toMatchObject({
      schemaName: "PullRequest",
      persistSession: false,
      agentConfigOverrides: {
        title: "PR generator",
        internal: true,
      },
    });
    expect(schema?.safeParse?.({ title: "Update file", body: "Updates file." }).success).toBe(true);
    expect(schema?.safeParse?.({ title: "Update file" }).success).toBe(false);
  });

  test("keeps the PR fallback when structured generation fails", async () => {
    const messages: unknown[] = [];
    const workspaceGitService = {
      getCheckoutDiff: vi.fn().mockResolvedValue({
        diff: "diff --git a/file.txt b/file.txt\n+hello\n",
        structured: [],
      }),
      resolveRepoRoot: vi.fn().mockResolvedValue(makeRoot()),
    };
    agentResponseMocks.generateStructuredAgentResponseWithFallback.mockRejectedValue(
      new StructuredAgentFallbackError([]),
    );
    checkoutGitMocks.createPullRequest.mockResolvedValue({
      url: "https://github.com/getpaseo/paseo/pull/9",
      number: 9,
    });
    const session = createSessionForTest({ workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_pr_create_request",
      cwd: "/tmp/request-worktree",
      baseRef: "main",
      title: "",
      body: "",
      requestId: "request-generated-pr-fallback",
    });

    expect(checkoutGitMocks.createPullRequest).toHaveBeenCalledWith(
      "/tmp/request-worktree",
      {
        title: "Update changes",
        body: "Automated PR generated by Vorteo.",
        base: "main",
      },
      expect.anything(),
      { paseoHome: "/tmp/paseo-home", worktreesRoot: undefined },
    );
    expect(messages).toContainEqual({
      type: "checkout_pr_create_response",
      payload: {
        cwd: "/tmp/request-worktree",
        url: "https://github.com/getpaseo/paseo/pull/9",
        number: 9,
        error: null,
        requestId: "request-generated-pr-fallback",
      },
    });
  });

  test("forces workspace git and GitHub refresh after creating a pull request", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({}),
    };
    checkoutGitMocks.createPullRequest.mockResolvedValue({
      url: "https://github.com/getpaseo/paseo/pull/2",
      number: 2,
    });
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_pr_create_request",
      cwd: "/tmp/request-worktree",
      baseRef: "main",
      title: "Update file",
      body: "Updates file.",
      requestId: "request-pr-create",
    });

    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      afterInFlight: true,
      reason: "create-pr",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(messages).toContainEqual({
      type: "checkout_pr_create_response",
      payload: {
        cwd: "/tmp/request-worktree",
        url: "https://github.com/getpaseo/paseo/pull/2",
        number: 2,
        error: null,
        requestId: "request-pr-create",
      },
    });
  });
});

describe("session checkout pull request merge", () => {
  test("merges the current pull request and refreshes GitHub state", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      mergePullRequest: vi.fn().mockResolvedValue({ success: true }),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            forgeSpecific: {
              forge: "github",
              mergeStateStatus: "CLEAN",
              autoMergeRequest: null,
              viewerCanEnableAutoMerge: false,
              viewerCanDisableAutoMerge: false,
              viewerCanMergeAsAdmin: false,
              viewerCanUpdateBranch: false,
              repository: {
                autoMergeAllowed: true,
                mergeCommitAllowed: true,
                squashMergeAllowed: true,
                rebaseMergeAllowed: true,
                viewerDefaultMergeMethod: "SQUASH",
              },
              isMergeQueueEnabled: false,
              isInMergeQueue: false,
            },
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_pr_merge_request",
      cwd: "/tmp/request-worktree",
      mergeMethod: "squash",
      requestId: "request-pr-merge",
    });

    expect(github.mergePullRequest).toHaveBeenCalledWith({
      cwd: "/tmp/request-worktree",
      prNumber: 42,
      mergeMethod: "squash",
      status: {
        number: 42,
        forgeSpecific: {
          forge: "github",
          mergeStateStatus: "CLEAN",
          autoMergeRequest: null,
          viewerCanEnableAutoMerge: false,
          viewerCanDisableAutoMerge: false,
          viewerCanMergeAsAdmin: false,
          viewerCanUpdateBranch: false,
          repository: {
            autoMergeAllowed: true,
            mergeCommitAllowed: true,
            squashMergeAllowed: true,
            rebaseMergeAllowed: true,
            viewerDefaultMergeMethod: "SQUASH",
          },
          isMergeQueueEnabled: false,
          isInMergeQueue: false,
        },
      },
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenNthCalledWith(1, "/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "merge-pr-validation",
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenNthCalledWith(2, "/tmp/request-worktree", {
      force: true,
      afterInFlight: true,
      reason: "merge-pr",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(messages).toContainEqual({
      type: "checkout_pr_merge_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-pr-merge",
      },
    });
  });

  test("rejects direct merge when fresh GitHub facts block a warm clean snapshot", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      mergePullRequest: vi.fn(
        async (input: { status?: { forgeSpecific?: { mergeStateStatus?: string | null } } }) => {
          if (input.status?.forgeSpecific?.mergeStateStatus === "BLOCKED") {
            throw new Error("GitHub does not report this pull request as ready for direct merge");
          }
          return { success: true };
        },
      ),
    };
    const createSnapshot = (mergeStateStatus: "CLEAN" | "BLOCKED") => ({
      forge: {
        pullRequest: {
          number: 42,
          forgeSpecific: {
            forge: "github",
            mergeStateStatus,
            autoMergeRequest: null,
            viewerCanEnableAutoMerge: false,
            viewerCanDisableAutoMerge: false,
            viewerCanMergeAsAdmin: false,
            viewerCanUpdateBranch: false,
            repository: {
              autoMergeAllowed: true,
              mergeCommitAllowed: true,
              squashMergeAllowed: true,
              rebaseMergeAllowed: true,
              viewerDefaultMergeMethod: "SQUASH",
            },
            isMergeQueueEnabled: false,
            isInMergeQueue: false,
          },
        },
      },
    });
    const workspaceGitService = {
      getSnapshot: vi.fn(async (_cwd: string, options?: { force?: boolean }) =>
        createSnapshot(options?.force ? "BLOCKED" : "CLEAN"),
      ),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_pr_merge_request",
      cwd: "/tmp/request-worktree",
      mergeMethod: "squash",
      requestId: "request-pr-merge-fresh-blocked",
    });

    expect(workspaceGitService.getSnapshot).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "merge-pr-validation",
    });
    expect(github.mergePullRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        status: expect.objectContaining({
          forgeSpecific: expect.objectContaining({ mergeStateStatus: "BLOCKED" }),
        }),
      }),
    );
    expect(github.invalidate).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "checkout_pr_merge_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: false,
        error: {
          code: "UNKNOWN",
          message: "GitHub does not report this pull request as ready for direct merge",
        },
        requestId: "request-pr-merge-fresh-blocked",
      },
    });
  });

  test("delegates direct merge when the current change request lacks GitHub-only merge facts", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      mergePullRequest: vi.fn().mockResolvedValue({ success: true }),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            mergeable: "MERGEABLE",
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_pr_merge_request",
      cwd: "/tmp/request-worktree",
      mergeMethod: "squash",
      requestId: "request-pr-merge-missing-github-facts",
    });

    expect(github.mergePullRequest).toHaveBeenCalledWith({
      cwd: "/tmp/request-worktree",
      prNumber: 42,
      mergeMethod: "squash",
      status: {
        number: 42,
        mergeable: "MERGEABLE",
      },
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(workspaceGitService.getSnapshot).toHaveBeenNthCalledWith(1, "/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "merge-pr-validation",
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenNthCalledWith(2, "/tmp/request-worktree", {
      force: true,
      afterInFlight: true,
      reason: "merge-pr",
    });
    expect(messages).toContainEqual({
      type: "checkout_pr_merge_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-pr-merge-missing-github-facts",
      },
    });
  });

  test("surfaces merge errors verbatim", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      mergePullRequest: vi.fn().mockRejectedValue(new Error("base branch has conflicts")),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            forgeSpecific: {
              forge: "github",
              mergeStateStatus: "CLEAN",
              autoMergeRequest: null,
              viewerCanEnableAutoMerge: false,
              viewerCanDisableAutoMerge: false,
              viewerCanMergeAsAdmin: false,
              viewerCanUpdateBranch: false,
              repository: {
                autoMergeAllowed: true,
                mergeCommitAllowed: true,
                squashMergeAllowed: true,
                rebaseMergeAllowed: true,
                viewerDefaultMergeMethod: "SQUASH",
              },
              isMergeQueueEnabled: false,
              isInMergeQueue: false,
            },
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_pr_merge_request",
      cwd: "/tmp/request-worktree",
      mergeMethod: "merge",
      requestId: "request-pr-merge-failure",
    });

    expect(messages).toContainEqual({
      type: "checkout_pr_merge_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: false,
        error: {
          code: "UNKNOWN",
          message: "base branch has conflicts",
        },
        requestId: "request-pr-merge-failure",
      },
    });
  });
});

describe("session checkout pull request auto-merge", () => {
  const autoMergeGithubFacts = (
    overrides: Partial<GitHubPullRequestStatusFacts> = {},
  ): GitHubPullRequestStatusFacts & { forge: "github" } => ({
    forge: "github",
    mergeStateStatus: "BLOCKED",
    autoMergeRequest: null,
    viewerCanEnableAutoMerge: true,
    viewerCanDisableAutoMerge: false,
    viewerCanMergeAsAdmin: false,
    viewerCanUpdateBranch: false,
    repository: {
      autoMergeAllowed: true,
      mergeCommitAllowed: true,
      squashMergeAllowed: true,
      rebaseMergeAllowed: true,
      viewerDefaultMergeMethod: "SQUASH",
    },
    isMergeQueueEnabled: false,
    isInMergeQueue: false,
    ...overrides,
  });

  test("enables auto-merge for the current pull request and refreshes GitHub state", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      enablePullRequestAutoMerge: vi.fn(async (input) => {
        assertPullRequestAutoMergeEnableReady(input);
        return { success: true };
      }),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            mergeable: "MERGEABLE",
            forgeSpecific: autoMergeGithubFacts(),
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout.forge.set_auto_merge.request",
      cwd: "/tmp/request-worktree",
      enabled: true,
      mergeMethod: "squash",
      requestId: "request-pr-auto-merge-enable",
    });

    expect(github.enablePullRequestAutoMerge).toHaveBeenCalledWith({
      cwd: "/tmp/request-worktree",
      prNumber: 42,
      mergeMethod: "squash",
      status: {
        number: 42,
        mergeable: "MERGEABLE",
        forgeSpecific: autoMergeGithubFacts(),
      },
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenNthCalledWith(1, "/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "auto-merge-validation",
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenNthCalledWith(2, "/tmp/request-worktree", {
      force: true,
      afterInFlight: true,
      reason: "enable-pr-auto-merge",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(messages).toContainEqual({
      type: "checkout.forge.set_auto_merge.response",
      payload: {
        cwd: "/tmp/request-worktree",
        enabled: true,
        success: true,
        error: null,
        requestId: "request-pr-auto-merge-enable",
      },
    });
  });

  test("disables auto-merge for the current pull request and refreshes GitHub state", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      disablePullRequestAutoMerge: vi.fn(async (input) => {
        assertPullRequestAutoMergeDisableReady(input);
        return { success: true };
      }),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            forgeSpecific: autoMergeGithubFacts({
              autoMergeRequest: {
                enabledAt: "2026-05-13T17:00:00Z",
                mergeMethod: "SQUASH",
                enabledBy: "moboudra",
              },
              viewerCanEnableAutoMerge: false,
              viewerCanDisableAutoMerge: true,
            }),
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout.forge.set_auto_merge.request",
      cwd: "/tmp/request-worktree",
      enabled: false,
      requestId: "request-pr-auto-merge-disable",
    });

    expect(github.disablePullRequestAutoMerge).toHaveBeenCalledWith({
      cwd: "/tmp/request-worktree",
      prNumber: 42,
      status: {
        number: 42,
        forgeSpecific: autoMergeGithubFacts({
          autoMergeRequest: {
            enabledAt: "2026-05-13T17:00:00Z",
            mergeMethod: "SQUASH",
            enabledBy: "moboudra",
          },
          viewerCanEnableAutoMerge: false,
          viewerCanDisableAutoMerge: true,
        }),
      },
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenNthCalledWith(1, "/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "auto-merge-validation",
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenNthCalledWith(2, "/tmp/request-worktree", {
      force: true,
      afterInFlight: true,
      reason: "disable-pr-auto-merge",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(messages).toContainEqual({
      type: "checkout.forge.set_auto_merge.response",
      payload: {
        cwd: "/tmp/request-worktree",
        enabled: false,
        success: true,
        error: null,
        requestId: "request-pr-auto-merge-disable",
      },
    });
  });

  test("surfaces auto-merge errors verbatim", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      enablePullRequestAutoMerge: vi.fn().mockRejectedValue(new Error("auto-merge is disabled")),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            forgeSpecific: autoMergeGithubFacts(),
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout.forge.set_auto_merge.request",
      cwd: "/tmp/request-worktree",
      enabled: true,
      mergeMethod: "merge",
      requestId: "request-pr-auto-merge-failure",
    });

    expect(messages).toContainEqual({
      type: "checkout.forge.set_auto_merge.response",
      payload: {
        cwd: "/tmp/request-worktree",
        enabled: true,
        success: false,
        error: {
          code: "UNKNOWN",
          message: "auto-merge is disabled",
        },
        requestId: "request-pr-auto-merge-failure",
      },
    });
  });

  test("rejects auto-merge enable when the requested method is disabled", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      enablePullRequestAutoMerge: vi.fn(async (input) => {
        assertPullRequestAutoMergeEnableReady(input);
        return { success: true };
      }),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            forgeSpecific: autoMergeGithubFacts({
              repository: {
                autoMergeAllowed: true,
                mergeCommitAllowed: true,
                squashMergeAllowed: false,
                rebaseMergeAllowed: true,
                viewerDefaultMergeMethod: "MERGE",
              },
            }),
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout.forge.set_auto_merge.request",
      cwd: "/tmp/request-worktree",
      enabled: true,
      mergeMethod: "squash",
      requestId: "request-pr-auto-merge-method-disabled",
    });

    // The adapter owns the readiness precondition and rejects before any side
    // effect, so it is invoked but the mutation never completes (no invalidate).
    expect(github.enablePullRequestAutoMerge).toHaveBeenCalled();
    expect(github.invalidate).not.toHaveBeenCalled();
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "auto-merge-validation",
    });
    expect(messages).toContainEqual({
      type: "checkout.forge.set_auto_merge.response",
      payload: {
        cwd: "/tmp/request-worktree",
        enabled: true,
        success: false,
        error: {
          code: "UNKNOWN",
          message: "Auto-merge is not available because squash is disabled",
        },
        requestId: "request-pr-auto-merge-method-disabled",
      },
    });
  });

  test("rejects auto-merge disable when the viewer cannot disable it", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      disablePullRequestAutoMerge: vi.fn(async (input) => {
        assertPullRequestAutoMergeDisableReady(input);
        return { success: true };
      }),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            forgeSpecific: autoMergeGithubFacts({
              autoMergeRequest: {
                enabledAt: "2026-05-13T17:00:00Z",
                mergeMethod: "SQUASH",
                enabledBy: "someone-else",
              },
              viewerCanEnableAutoMerge: false,
              viewerCanDisableAutoMerge: false,
            }),
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout.forge.set_auto_merge.request",
      cwd: "/tmp/request-worktree",
      enabled: false,
      requestId: "request-pr-auto-merge-disable-forbidden",
    });

    // The adapter owns the readiness precondition and rejects before any side
    // effect, so it is invoked but the mutation never completes (no invalidate).
    expect(github.disablePullRequestAutoMerge).toHaveBeenCalled();
    expect(github.invalidate).not.toHaveBeenCalled();
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "auto-merge-validation",
    });
    expect(messages).toContainEqual({
      type: "checkout.forge.set_auto_merge.response",
      payload: {
        cwd: "/tmp/request-worktree",
        enabled: false,
        success: false,
        error: {
          code: "UNKNOWN",
          message: "GitHub does not allow this viewer to disable auto-merge",
        },
        requestId: "request-pr-auto-merge-disable-forbidden",
      },
    });
  });

  test("rejects auto-merge disable requests that include a merge method", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      disablePullRequestAutoMerge: vi.fn(async (input) => {
        assertPullRequestAutoMergeDisableReady(input);
        return { success: true };
      }),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            forgeSpecific: autoMergeGithubFacts({
              autoMergeRequest: {
                enabledAt: "2026-05-13T17:00:00Z",
                mergeMethod: "SQUASH",
                enabledBy: "moboudra",
              },
              viewerCanEnableAutoMerge: false,
              viewerCanDisableAutoMerge: true,
            }),
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout.forge.set_auto_merge.request",
      cwd: "/tmp/request-worktree",
      enabled: false,
      mergeMethod: "squash",
      requestId: "request-pr-auto-merge-disable-with-method",
    });

    expect(github.disablePullRequestAutoMerge).not.toHaveBeenCalled();
    expect(github.invalidate).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "checkout.forge.set_auto_merge.response",
      payload: {
        cwd: "/tmp/request-worktree",
        enabled: false,
        success: false,
        error: {
          code: "UNKNOWN",
          message: "mergeMethod is not allowed when disabling auto-merge",
        },
        requestId: "request-pr-auto-merge-disable-with-method",
      },
    });
  });
});

describe("session checkout pull and push handling", () => {
  test("forces workspace git and GitHub refresh after pulling", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const workspaceGitService = { getSnapshot: vi.fn().mockResolvedValue({}) };
    const session = createSessionForTest({ github, workspaceGitService, messages });
    checkoutGitMocks.pullCurrentBranch.mockResolvedValue(undefined);

    await session.handleMessage({
      type: "checkout_pull_request",
      cwd: "/tmp/request-worktree",
      requestId: "request-pull",
    });

    expect(checkoutGitMocks.pullCurrentBranch).toHaveBeenCalledWith("/tmp/request-worktree");
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      afterInFlight: true,
      reason: "pull",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(messages).toContainEqual({
      type: "checkout_pull_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-pull",
      },
    });
  });

  test("forces workspace git and GitHub refresh after pushing", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const workspaceGitService = { getSnapshot: vi.fn().mockResolvedValue({}) };
    const session = createSessionForTest({ github, workspaceGitService, messages });
    checkoutGitMocks.pushCurrentBranch.mockResolvedValue(undefined);

    await session.handleMessage({
      type: "checkout_push_request",
      cwd: "/tmp/request-worktree",
      requestId: "request-push",
    });

    expect(checkoutGitMocks.pushCurrentBranch).toHaveBeenCalledWith("/tmp/request-worktree");
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      afterInFlight: true,
      reason: "push",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(messages).toContainEqual({
      type: "checkout_push_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-push",
      },
    });
  });
});

describe("session checkout refresh handling", () => {
  test("forces a git, GitHub, and diff refresh on demand", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const workspaceGitService = { getSnapshot: vi.fn().mockResolvedValue({}) };
    const checkoutDiffManager = { scheduleRefreshForCwd: vi.fn() };
    const session = createSessionForTest({
      github,
      workspaceGitService,
      checkoutDiffManager,
      messages,
    });

    await session.handleMessage({
      type: "checkout.refresh.request",
      cwd: "/tmp/request-worktree",
      requestId: "request-refresh",
    });

    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      afterInFlight: true,
      includeForge: true,
      reason: "manual-refresh",
    });
    expect(checkoutDiffManager.scheduleRefreshForCwd).toHaveBeenCalledWith("/tmp/request-worktree");
    expect(messages).toContainEqual({
      type: "checkout.refresh.response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-refresh",
      },
    });
  });

  test("reports an error when the snapshot refresh fails", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockRejectedValue(new Error("not a git repository")),
    };
    const checkoutDiffManager = { scheduleRefreshForCwd: vi.fn() };
    const session = createSessionForTest({
      github,
      workspaceGitService,
      checkoutDiffManager,
      messages,
    });

    await session.handleMessage({
      type: "checkout.refresh.request",
      cwd: "/tmp/request-worktree",
      requestId: "request-refresh-error",
    });

    expect(checkoutDiffManager.scheduleRefreshForCwd).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "checkout.refresh.response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: false,
        error: { code: "UNKNOWN", message: "not a git repository" },
        requestId: "request-refresh-error",
      },
    });
  });
});

describe("session checkout status handling", () => {
  test("returns checkout status from the workspace git service snapshot", async () => {
    const messages: unknown[] = [];
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue(createWorkspaceGitSnapshot("/tmp/service-worktree")),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_status_request",
      cwd: "/tmp/service-worktree",
      requestId: "request-status",
    });

    expect(workspaceGitService.getSnapshot).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/service-worktree");
    expect(checkoutGitMocks.getCheckoutStatus).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "checkout_status_response",
      payload: {
        cwd: "/tmp/service-worktree",
        isGit: true,
        repoRoot: "/tmp/service-worktree",
        mainRepoRoot: null,
        currentBranch: "feature/service",
        isDirty: true,
        baseRef: "main",
        aheadBehind: { ahead: 2, behind: 1 },
        aheadOfOrigin: 2,
        behindOfOrigin: 1,
        upstreamRef: null,
        hasRemote: true,
        remoteUrl: "https://github.com/getpaseo/paseo.git",
        isPaseoOwnedWorktree: false,
        error: null,
        requestId: "request-status",
      },
    });
  });

  test("returns fresh service data on the first checkout status read for a cwd", async () => {
    const messages: unknown[] = [];
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn(() => null) };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue(
        createWorkspaceGitSnapshot("/tmp/cold-worktree", {
          git: {
            currentBranch: "fresh-branch",
            isDirty: false,
            aheadBehind: { ahead: 4, behind: 0 },
            aheadOfOrigin: 4,
            behindOfOrigin: 0,
          },
        }),
      ),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_status_request",
      cwd: "/tmp/cold-worktree",
      requestId: "request-cold-status",
    });

    expect(workspaceRuntimeStore.get).not.toHaveBeenCalled();
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledTimes(1);
    expect(messages).toContainEqual({
      type: "checkout_status_response",
      payload: expect.objectContaining({
        cwd: "/tmp/cold-worktree",
        isGit: true,
        currentBranch: "fresh-branch",
        isDirty: false,
        aheadBehind: { ahead: 4, behind: 0 },
        error: null,
        requestId: "request-cold-status",
      }),
    });
  });
});

describe("session workspace descriptors", () => {
  test("fetch_workspaces_request includes project placement for a GitHub-backed workspace", async () => {
    const messages: unknown[] = [];
    const workspace = {
      workspaceId: "ws-gh",
      projectId: "prj_app",
      cwd: "/repo/app",
      kind: "local_checkout" as const,
      displayName: "app",
      branch: "app",
      archivedAt: null,
    };
    const project = {
      projectId: "prj_app",
      projectKey: "remote:github.com/acme/app",
      rootPath: "/repo/app",
      kind: "git" as const,
      displayName: "acme/app",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      archivedAt: null,
    };
    const session = createSessionForTest({
      workspaceRuntimeStore: {
        ...createWorkspaceRuntimeStore(),
        get: vi.fn(() =>
          createWorkspaceGitSnapshot("/repo/app", {
            git: {
              remoteUrl: "https://github.com/acme/app.git",
              currentBranch: "main",
              isPaseoOwnedWorktree: false,
              mainRepoRoot: null,
            },
          }),
        ),
      },
      messages,
      workspaceRegistry: { get: vi.fn(), list: vi.fn().mockResolvedValue([workspace]) },
      projectRegistry: {
        list: vi.fn().mockResolvedValue([project]),
        get: vi.fn().mockResolvedValue(project),
      },
      workspaceGitService: {
        getSnapshot: vi.fn(),

        registerWorkspace: vi.fn(() => () => {}),
      },
    });

    await session.handleMessage({
      type: "fetch_workspaces_request",
      requestId: "fetch-workspaces-gh",
    });

    expect(messages).toContainEqual({
      type: "fetch_workspaces_response",
      payload: expect.objectContaining({
        requestId: "fetch-workspaces-gh",
        entries: [
          expect.objectContaining({
            id: "ws-gh",
            projectId: "prj_app",
            project: expect.objectContaining({
              projectKey: "prj_app",
              projectName: "acme/app",
              workspaceName: "app",
              checkout: expect.objectContaining({
                cwd: "/repo/app",
                isGit: true,
                currentBranch: "app",
                remoteUrl: null,
                worktreeRoot: "/repo/app",
                isPaseoOwnedWorktree: false,
                mainRepoRoot: null,
              }),
            }),
          }),
        ],
      }),
    });
  });

  test("fetch_workspaces_request includes repo-root fallback placement for a workspace without remote", async () => {
    const messages: unknown[] = [];
    const workspace = {
      workspaceId: "ws-local",
      projectId: "/repo/local",
      cwd: "/repo/local",
      kind: "local_checkout" as const,
      displayName: "local",
      branch: "local",
      archivedAt: null,
    };
    const project = {
      projectId: "/repo/local",
      rootPath: "/repo/local",
      kind: "git" as const,
      displayName: "local",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      archivedAt: null,
    };
    const session = createSessionForTest({
      workspaceRuntimeStore: {
        ...createWorkspaceRuntimeStore(),
        get: vi.fn(() =>
          createWorkspaceGitSnapshot("/repo/local", {
            git: {
              remoteUrl: null,
              currentBranch: "main",
              isPaseoOwnedWorktree: false,
              mainRepoRoot: null,
            },
          }),
        ),
      },
      messages,
      workspaceRegistry: { get: vi.fn(), list: vi.fn().mockResolvedValue([workspace]) },
      projectRegistry: { list: vi.fn().mockResolvedValue([project]), get: vi.fn() },
      workspaceGitService: {
        getSnapshot: vi.fn(),

        registerWorkspace: vi.fn(() => () => {}),
      },
    });

    await session.handleMessage({
      type: "fetch_workspaces_request",
      requestId: "fetch-workspaces-local",
    });

    expect(messages).toContainEqual({
      type: "fetch_workspaces_response",
      payload: expect.objectContaining({
        requestId: "fetch-workspaces-local",
        entries: [
          expect.objectContaining({
            id: "ws-local",
            project: expect.objectContaining({
              projectKey: "/repo/local",
              projectName: "local",
              workspaceName: "local",
              checkout: expect.objectContaining({
                cwd: "/repo/local",
                isGit: true,
                currentBranch: "local",
                remoteUrl: null,
                worktreeRoot: "/repo/local",
                isPaseoOwnedWorktree: false,
                mainRepoRoot: null,
              }),
            }),
          }),
        ],
      }),
    });
  });

  test("reads descriptor diff stat from the workspace runtime store", async () => {
    const workspaceRuntimeStore = {
      ...createWorkspaceRuntimeStore(),
      get: vi.fn(() =>
        createWorkspaceGitSnapshot("/tmp/workspace", {
          git: { diffStat: { additions: 7, deletions: 2 } },
        }),
      ),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn(),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService });
    checkoutGitMocks.getCachedCheckoutShortstat.mockReturnValue({
      additions: 99,
      deletions: 88,
    });

    const descriptor = await asSessionInternals(session).describeWorkspaceRecord(
      {
        workspaceId: "workspace-1",
        projectId: "project-1",
        cwd: "/tmp/workspace",
        kind: "checkout",
        displayName: "Workspace",
      },
      {
        projectId: "project-1",
        rootPath: "/tmp/workspace",
        displayName: "Project",
        kind: "git",
      },
    );

    expect(workspaceRuntimeStore.get).toHaveBeenCalledWith("/tmp/workspace");
    expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
    expect(checkoutGitMocks.getCachedCheckoutShortstat).not.toHaveBeenCalled();
    expect(checkoutGitMocks.warmCheckoutShortstatInBackground).not.toHaveBeenCalled();
    expect(descriptor.diffStat).toEqual({ additions: 7, deletions: 2 });
  });

  test("does not cold-load git data while describing a workspace", async () => {
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn(() => null) };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue(createWorkspaceGitSnapshot("/tmp/workspace")),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService });

    const descriptor = await asSessionInternals(session).describeWorkspaceRecordWithGitData(
      {
        workspaceId: "workspace-1",
        projectId: "project-1",
        cwd: "/tmp/workspace",
        kind: "checkout",
        displayName: "Workspace",
      },
      {
        projectId: "project-1",
        rootPath: "/tmp/workspace",
        displayName: "Project",
        kind: "git",
      },
    );

    expect(workspaceRuntimeStore.get).toHaveBeenCalledWith("/tmp/workspace");
    expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
    expect(descriptor.diffStat).toBeNull();
    expect(descriptor.gitRuntime).toBeUndefined();
  });
});

describe("session branch validation", () => {
  test("validates branches through the workspace git service", async () => {
    const messages: unknown[] = [];
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn(),

      validateBranchRef: vi
        .fn()
        .mockResolvedValue({ kind: "remote-only", name: "feature", remoteRef: "origin/feature" }),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService, messages });

    await session.handleMessage({
      type: "validate_branch_request",
      cwd: "/tmp/repo",
      branchName: "feature",
      requestId: "request-validate-service",
    });

    expect(workspaceGitService.validateBranchRef).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.validateBranchRef).toHaveBeenCalledWith("/tmp/repo", "feature");
    expect(checkoutGitMocks.resolveBranchCheckout).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "validate_branch_response",
      payload: {
        exists: true,
        resolvedRef: "origin/feature",
        isRemote: true,
        error: null,
        requestId: "request-validate-service",
      },
    });
  });

  test("does not validate tags as branches", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "paseo-session-branch-validation-"));
    const repoDir = join(tempDir, "repo");

    try {
      execSync(`git init -b main ${repoDir}`);
      execSync("git config user.email 'test@test.com'", { cwd: repoDir });
      execSync("git config user.name 'Test'", { cwd: repoDir });
      writeFileSync(join(repoDir, "README.md"), "hello\n");
      execSync("git add README.md", { cwd: repoDir });
      execSync("git -c commit.gpgsign=false commit -m init", { cwd: repoDir });
      execSync("git tag v1", { cwd: repoDir });

      const messages: unknown[] = [];
      const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn() };
      const workspaceGitService = {
        getSnapshot: vi.fn(),

        validateBranchRef: vi.fn().mockResolvedValue({ kind: "not-found" }),
      };
      const session = createSessionForTest({
        workspaceRuntimeStore,
        workspaceGitService,
        messages,
      });

      await session.handleMessage({
        type: "validate_branch_request",
        cwd: repoDir,
        branchName: "v1",
        requestId: "request-validate-tag",
      });

      expect(messages).toContainEqual({
        type: "validate_branch_response",
        payload: {
          exists: false,
          resolvedRef: null,
          isRemote: false,
          error: null,
          requestId: "request-validate-tag",
        },
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("session checkout switch branch handling", () => {
  test("forces a workspace git snapshot refresh after switching branches", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue(
        createWorkspaceGitSnapshot("/tmp/repo", {
          git: {
            isDirty: false,
          },
        }),
      ),
      validateBranchRef: vi.fn().mockResolvedValue({ kind: "local", name: "release" }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });
    checkoutGitMocks.checkoutResolvedBranch.mockResolvedValue({ source: "local" });

    await session.handleMessage({
      type: "checkout_switch_branch_request",
      cwd: "/tmp/repo",
      branch: "release",
      requestId: "request-switch",
    });

    expect(checkoutGitMocks.checkoutResolvedBranch).toHaveBeenCalledWith({
      cwd: "/tmp/repo",
      resolution: { kind: "local", name: "release" },
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/repo", {
      force: true,
      afterInFlight: true,
      reason: "switch-branch",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/repo" });
    expect(messages).toContainEqual({
      type: "checkout_switch_branch_response",
      payload: {
        cwd: "/tmp/repo",
        success: true,
        branch: "release",
        source: "local",
        error: null,
        requestId: "request-switch",
      },
    });
  });
});

describe("session checkout rename branch handling", () => {
  test("rejects invalid branch slugs without renaming", async () => {
    const messages: unknown[] = [];
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn(),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout.rename_branch.request",
      cwd: "/tmp/repo",
      branch: "Feature Name",
      requestId: "request-rename-invalid",
    });

    expect(checkoutGitMocks.renameCurrentBranch).not.toHaveBeenCalled();
    expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "checkout.rename_branch.response",
      payload: {
        cwd: "/tmp/repo",
        success: false,
        currentBranch: null,
        error: {
          code: "UNKNOWN",
          message:
            "Branch name must contain only lowercase letters, numbers, hyphens, and forward slashes",
        },
        requestId: "request-rename-invalid",
      },
    });
  });

  test("reports null current branch when branch rename fails", async () => {
    const messages: unknown[] = [];
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn(),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService, messages });
    checkoutGitMocks.renameCurrentBranch.mockRejectedValue(new Error("branch already exists"));

    await session.handleMessage({
      type: "checkout.rename_branch.request",
      cwd: "/tmp/repo",
      branch: "feature/new-name",
      requestId: "request-rename-failure",
    });

    expect(checkoutGitMocks.renameCurrentBranch).toHaveBeenCalledWith(
      "/tmp/repo",
      "feature/new-name",
    );
    expect(workspaceRuntimeStore.get).not.toHaveBeenCalled();
    expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "checkout.rename_branch.response",
      payload: {
        cwd: "/tmp/repo",
        success: false,
        currentBranch: null,
        error: {
          code: "UNKNOWN",
          message: "branch already exists",
        },
        requestId: "request-rename-failure",
      },
    });
  });

  test("forces workspace git refresh after renaming the current branch", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const workspaceRuntimeStore = {
      ...createWorkspaceRuntimeStore(),
      get: vi.fn(() =>
        createWorkspaceGitSnapshot("/tmp/repo", {
          git: { currentBranch: "feature/old-name" },
        }),
      ),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue(
        createWorkspaceGitSnapshot("/tmp/repo", {
          git: {
            currentBranch: "feature/new-name",
            isDirty: false,
          },
        }),
      ),
    };
    const session = createSessionForTest({
      workspaceRuntimeStore,
      github,
      workspaceGitService,
      messages,
    });
    checkoutGitMocks.renameCurrentBranch.mockResolvedValue({
      previousBranch: "feature/old-name",
      currentBranch: "feature/new-name",
    });

    await session.handleMessage({
      type: "checkout.rename_branch.request",
      cwd: "/tmp/repo",
      branch: "feature/new-name",
      requestId: "request-rename-success",
    });

    expect(checkoutGitMocks.renameCurrentBranch).toHaveBeenCalledWith(
      "/tmp/repo",
      "feature/new-name",
    );
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/repo", {
      force: true,
      afterInFlight: true,
      reason: "rename-branch",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/repo" });
    expect(messages).toContainEqual({
      type: "checkout.rename_branch.response",
      payload: {
        cwd: "/tmp/repo",
        success: true,
        currentBranch: "feature/new-name",
        error: null,
        requestId: "request-rename-success",
      },
    });
  });
});

describe("session terminal rename handling", () => {
  test("rejects an empty terminal title without calling the terminal manager", async () => {
    const messages: unknown[] = [];
    const terminalManager = createTerminalManagerStub();
    const session = createSessionForTest({ terminalManager, messages });

    await session.handleMessage({
      type: "terminal.rename.request",
      terminalId: "terminal-1",
      title: "   ",
      requestId: "request-empty-title",
    });

    expect(terminalManager.setTerminalTitle).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "terminal.rename.response",
      payload: {
        requestId: "request-empty-title",
        success: false,
        error: "Title is required",
      },
    });
  });

  test("reports when the terminal manager cannot find the terminal", async () => {
    const messages: unknown[] = [];
    const terminalManager = createTerminalManagerStub({
      setTerminalTitle: vi.fn(() => false),
    });
    const session = createSessionForTest({ terminalManager, messages });

    await session.handleMessage({
      type: "terminal.rename.request",
      terminalId: "missing-terminal",
      title: "Renamed terminal",
      requestId: "request-missing-terminal",
    });

    expect(terminalManager.setTerminalTitle).toHaveBeenCalledWith(
      "missing-terminal",
      "Renamed terminal",
    );
    expect(messages).toContainEqual({
      type: "terminal.rename.response",
      payload: {
        requestId: "request-missing-terminal",
        success: false,
        error: "Terminal not found",
      },
    });
  });

  test("trims and sets a valid terminal title", async () => {
    const messages: unknown[] = [];
    const terminalManager = createTerminalManagerStub({
      setTerminalTitle: vi.fn(() => true),
    });
    const session = createSessionForTest({ terminalManager, messages });

    await session.handleMessage({
      type: "terminal.rename.request",
      terminalId: "terminal-1",
      title: "  Renamed terminal  ",
      requestId: "request-title-success",
    });

    expect(terminalManager.setTerminalTitle).toHaveBeenCalledWith("terminal-1", "Renamed terminal");
    expect(messages).toContainEqual({
      type: "terminal.rename.response",
      payload: {
        requestId: "request-title-success",
        success: true,
        error: null,
      },
    });
  });
});

describe("session branch suggestions handling", () => {
  test("lists branch suggestions through the workspace git service", async () => {
    const messages: unknown[] = [];
    const branchDetails = [
      { name: "feature/service", committerDate: 10, hasLocal: true, hasRemote: false },
    ];
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn(),
      suggestBranchesForCwd: vi.fn().mockResolvedValue(branchDetails),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService, messages });

    await session.handleMessage({
      type: "branch_suggestions_request",
      cwd: "/tmp/repo",
      query: "service",
      limit: 5,
      requestId: "request-branches",
    });

    expect(workspaceGitService.suggestBranchesForCwd).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.suggestBranchesForCwd).toHaveBeenCalledWith("/tmp/repo", {
      query: "service",
      limit: 5,
    });
    expect(checkoutGitMocks.listBranchSuggestions).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "branch_suggestions_response",
      payload: {
        branches: ["feature/service"],
        branchDetails,
        error: null,
        requestId: "request-branches",
      },
    });
  });
});

describe("session stash list handling", () => {
  test("lists stashes through the workspace git service", async () => {
    const messages: unknown[] = [];
    const entries = [
      {
        index: 0,
        message: "paseo-auto-stash: feature",
        branch: "feature",
        isPaseo: true,
      },
    ];
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn(),
      listStashes: vi.fn().mockResolvedValue(entries),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService, messages });

    await session.handleMessage({
      type: "stash_list_request",
      cwd: "/tmp/repo",
      paseoOnly: true,
      requestId: "request-stashes",
    });

    expect(workspaceGitService.listStashes).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.listStashes).toHaveBeenCalledWith("/tmp/repo", {
      paseoOnly: true,
    });
    expect(messages).toContainEqual({
      type: "stash_list_response",
      payload: { cwd: "/tmp/repo", entries, error: null, requestId: "request-stashes" },
    });
  });
});

describe("session stash mutation handling", () => {
  test("forces a workspace git snapshot refresh after pushing a stash", async () => {
    const messages: unknown[] = [];
    const workspaceGitService = { getSnapshot: vi.fn().mockResolvedValue({}) };
    const session = createSessionForTest({ workspaceGitService, messages });
    gitCommandMocks.runGitCommand.mockResolvedValue({
      stdout: "",
      stderr: "",
      exitCode: 0,
      signal: null,
      truncated: false,
    });

    await session.handleMessage({
      type: "stash_save_request",
      cwd: "/tmp/repo",
      branch: "feature",
      requestId: "request-stash-push",
    });

    expect(gitCommandMocks.runGitCommand).toHaveBeenCalledWith(
      ["stash", "push", "--include-untracked", "-m", "paseo-auto-stash: feature"],
      { cwd: "/tmp/repo", timeout: 120_000 },
    );
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/repo", {
      force: true,
      afterInFlight: true,
      reason: "stash-push",
    });
    expect(messages).toContainEqual({
      type: "stash_save_response",
      payload: {
        cwd: "/tmp/repo",
        success: true,
        error: null,
        requestId: "request-stash-push",
      },
    });
  });

  test("forces a workspace git snapshot refresh after popping a stash", async () => {
    const messages: unknown[] = [];
    const workspaceGitService = { getSnapshot: vi.fn().mockResolvedValue({}) };
    const session = createSessionForTest({ workspaceGitService, messages });
    gitCommandMocks.runGitCommand.mockResolvedValue({
      stdout: "",
      stderr: "",
      exitCode: 0,
      signal: null,
      truncated: false,
    });

    await session.handleMessage({
      type: "stash_pop_request",
      cwd: "/tmp/repo",
      stashIndex: 0,
      requestId: "request-stash-pop",
    });

    expect(gitCommandMocks.runGitCommand).toHaveBeenCalledWith(["stash", "pop", "stash@{0}"], {
      cwd: "/tmp/repo",
      timeout: 120_000,
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/repo", {
      force: true,
      afterInFlight: true,
      reason: "stash-pop",
    });
    expect(messages).toContainEqual({
      type: "stash_pop_response",
      payload: {
        cwd: "/tmp/repo",
        success: true,
        error: null,
        requestId: "request-stash-pop",
      },
    });
  });
});

describe("session paseo worktree creation handling", () => {
  test("forces workspace git refreshes for the source repo and created worktree", async () => {
    const workspaceGitService = { getSnapshot: vi.fn().mockResolvedValue({}) };
    const session = createSessionForTest({ workspaceGitService });
    paseoWorktreeServiceMocks.createPaseoWorktree.mockResolvedValue({
      repoRoot: "/tmp/repo",
      worktree: {
        branchName: "feature/new-worktree",
        worktreePath: "/tmp/paseo/worktrees/new-worktree",
      },
      workspace: {
        workspaceId: "workspace-new-worktree",
        projectId: "project-repo",
        cwd: "/tmp/paseo/worktrees/new-worktree",
        kind: "worktree",
        displayName: "feature/new-worktree",
      },
      created: true,
    });

    await asSessionInternals(session).createPaseoWorktree({
      cwd: "/tmp/repo",
      worktreeSlug: "new-worktree",
    });

    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/repo", {
      force: true,
      afterInFlight: true,
      reason: "create-worktree",
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith(
      "/tmp/paseo/worktrees/new-worktree",
      {
        force: true,
        afterInFlight: true,
        reason: "create-worktree",
      },
    );
  });
});

describe("session workspace script handling", () => {
  test("passes the project slug and cached branch into workspace script spawning", async () => {
    const messages: unknown[] = [];
    const snapshot = createWorkspaceGitSnapshot("/tmp/repo", {
      git: {
        currentBranch: "feature/service-scripts",
        remoteUrl: "https://github.com/getpaseo/paseo.git",
      },
    });
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn(() => snapshot) };
    const workspaceGitService = {
      getProjectSlug: vi.fn().mockResolvedValue("paseo"),
    };
    const workspaceRegistry = {
      get: vi.fn().mockResolvedValue({
        workspaceId: "workspace-1",
        cwd: "/tmp/repo",
      }),
    };
    spawnMocks.spawnWorkspaceScript.mockResolvedValue({
      scriptName: "api",
      terminalId: "terminal-1",
    });
    const session = createSessionForTest({
      workspaceRuntimeStore,
      workspaceGitService,
      workspaceRegistry,
      terminalManager: {
        subscribeTerminalsChanged: vi.fn(() => () => {}),
        subscribeTerminalWorkspaceContributionChanged: vi.fn(() => () => {}),
      },
      serviceProxy: { listRoutesForWorkspace: vi.fn(() => []) },
      scriptRuntimeStore: { listForWorkspace: vi.fn(() => []) },
      getDaemonTcpPort: () => 6767,
      getDaemonTcpHost: () => "127.0.0.1",
      messages,
    });

    await asSessionInternals(session).handleStartWorkspaceScriptRequest({
      type: "start_workspace_script_request",
      workspaceId: "workspace-1",
      scriptName: "api",
      requestId: "request-script",
    });

    expect(spawnMocks.spawnWorkspaceScript).toHaveBeenCalledWith(
      expect.objectContaining({
        repoRoot: "/tmp/repo",
        workspaceId: "workspace-1",
        projectSlug: "paseo",
        branchName: "feature/service-scripts",
        scriptName: "api",
        daemonPort: 6767,
        daemonListenHost: "127.0.0.1",
      }),
    );
    expect(messages).toContainEqual({
      type: "start_workspace_script_response",
      payload: {
        requestId: "request-script",
        workspaceId: "workspace-1",
        scriptName: "api",
        terminalId: "terminal-1",
        error: null,
      },
    });
  });
});

describe("session pull request timeline handling", () => {
  test("routes GitHub search requests through ForgeService", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      searchIssuesAndPrs: vi.fn().mockResolvedValue({
        githubFeaturesEnabled: true,
        items: [
          {
            kind: "change_request",
            forge: "github",
            number: 42,
            title: "Ship search",
            url: "https://github.com/getpaseo/paseo/pull/42",
            state: "OPEN",
            body: null,
            labels: [],
            baseRefName: "main",
            headRefName: "feature",
            updatedAt: "2026-04-18T13:00:00Z",
          },
        ],
      }),
    };
    const gitlab = {
      searchIssuesAndPrs: vi.fn().mockResolvedValue({
        featuresEnabled: true,
        authState: "authenticated",
        items: [],
      }),
    };
    const workspaceGitService = {
      resolveForge: vi.fn().mockResolvedValue({ forge: "gitlab", service: gitlab }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "github_search_request",
      cwd: "/tmp/repo",
      query: "search",
      limit: 5,
      kinds: ["github-pr"],
      requestId: "request-search",
    });

    expect(github.searchIssuesAndPrs).toHaveBeenCalledWith({
      cwd: "/tmp/repo",
      query: "search",
      limit: 5,
      kinds: ["github-pr"],
    });
    expect(gitlab.searchIssuesAndPrs).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "github_search_response",
      payload: {
        items: [
          {
            kind: "pr",
            forge: "github",
            number: 42,
            title: "Ship search",
            url: "https://github.com/getpaseo/paseo/pull/42",
            state: "OPEN",
            body: null,
            labels: [],
            baseRefName: "main",
            headRefName: "feature",
            updatedAt: "2026-04-18T13:00:00Z",
          },
        ],
        featuresEnabled: true,
        authState: "authenticated",
        githubFeaturesEnabled: true,
        error: null,
        requestId: "request-search",
      },
    });
  });

  test("reports no remote when forge search has no resolved forge", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      searchIssuesAndPrs: vi.fn(),
    };
    const workspaceGitService = {
      resolveForge: vi.fn().mockResolvedValue(null),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "forge.search.request",
      cwd: "/tmp/repo",
      query: "search",
      limit: 5,
      kinds: ["change_request"],
      requestId: "request-search",
    });

    expect(github.searchIssuesAndPrs).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "forge.search.response",
      payload: {
        items: [],
        authState: "no_remote",
        error: null,
        requestId: "request-search",
      },
    });
  });

  test("passes request identity to ForgeService and emits timeline items", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      isAuthenticated: vi.fn().mockResolvedValue(true),
      getPullRequestTimeline: vi.fn().mockResolvedValue({
        prNumber: 42,
        repoOwner: "getpaseo",
        repoName: "paseo",
        items: [
          {
            id: "review-1",
            kind: "review",
            author: "octocat",
            authorUrl: "https://github.com/octocat",
            avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4",
            body: "Looks good",
            createdAt: 1710000000000,
            url: "https://github.com/getpaseo/paseo/pull/42#pullrequestreview-1",
            reviewState: "approved",
          },
        ],
        truncated: false,
        error: null,
      }),
    };
    const session = createSessionForTest({ github, messages });

    await session.handleMessage({
      type: "pull_request_timeline_request",
      cwd: "/tmp/repo",
      prNumber: 42,
      repoOwner: "getpaseo",
      repoName: "paseo",
      requestId: "request-1",
    });

    expect(github.getPullRequestTimeline).toHaveBeenCalledWith({
      cwd: "/tmp/repo",
      prNumber: 42,
      repoOwner: "getpaseo",
      repoName: "paseo",
    });
    expect(messages).toContainEqual({
      type: "pull_request_timeline_response",
      payload: {
        cwd: "/tmp/repo",
        prNumber: 42,
        items: [
          {
            id: "review-1",
            kind: "review",
            author: "octocat",
            authorUrl: "https://github.com/octocat",
            avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4",
            body: "Looks good",
            createdAt: 1710000000000,
            url: "https://github.com/getpaseo/paseo/pull/42#pullrequestreview-1",
            reviewState: "approved",
          },
        ],
        truncated: false,
        error: null,
        requestId: "request-1",
        githubFeaturesEnabled: true,
      },
    });
  });

  test.each([
    { prNumber: 0, repoOwner: "getpaseo", repoName: "paseo" },
    { prNumber: -1, repoOwner: "getpaseo", repoName: "paseo" },
    { prNumber: 42, repoOwner: "get paseo", repoName: "paseo" },
    { prNumber: 42, repoOwner: "getpaseo/cli", repoName: "paseo" },
    { prNumber: 42, repoOwner: "get$paseo", repoName: "paseo" },
    { prNumber: 42, repoOwner: "getpaseo", repoName: "pa seo" },
    { prNumber: 42, repoOwner: "getpaseo", repoName: "paseo/app" },
    { prNumber: 42, repoOwner: "getpaseo", repoName: "paseo!" },
  ])("returns an unknown error when request identity is invalid: %j", async (identity) => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      isAuthenticated: vi.fn().mockResolvedValue(true),
      getPullRequestTimeline: vi.fn(),
    };
    const session = createSessionForTest({ github, messages });

    await session.handleMessage({
      type: "pull_request_timeline_request",
      cwd: "/tmp/repo",
      ...identity,
      requestId: "request-invalid",
    });

    expect(github.isAuthenticated).not.toHaveBeenCalled();
    expect(github.getPullRequestTimeline).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "pull_request_timeline_response",
      payload: {
        cwd: "/tmp/repo",
        prNumber: identity.prNumber,
        items: [],
        truncated: false,
        error: {
          kind: "unknown",
          message: "Pull request timeline request has invalid PR identity",
        },
        requestId: "request-invalid",
        githubFeaturesEnabled: true,
      },
    });
  });

  test("disables GitHub features when gh auth is unavailable", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      isAuthenticated: vi.fn().mockResolvedValue(false),
      getPullRequestTimeline: vi.fn(),
    };
    const session = createSessionForTest({ github, messages });

    await session.handleMessage({
      type: "pull_request_timeline_request",
      cwd: "/tmp/repo",
      prNumber: 42,
      repoOwner: "getpaseo",
      repoName: "paseo",
      requestId: "request-3",
    });

    expect(github.getPullRequestTimeline).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "pull_request_timeline_response",
      payload: {
        cwd: "/tmp/repo",
        prNumber: 42,
        items: [],
        truncated: false,
        error: {
          kind: "unknown",
          message: "GitHub CLI is unavailable or not authenticated",
        },
        requestId: "request-3",
        githubFeaturesEnabled: false,
      },
    });
  });

  test("emits GitHub check details responses", async () => {
    const messages: unknown[] = [];
    const checkDetailRequests: Array<{
      cwd: string;
      repoOwner: string;
      repoName: string;
      checkRunId: number;
      workflowRunId?: number;
    }> = [];
    const checkDetails: CheckDetails = {
      checkRunId: 12345,
      workflowRunId: 456,
      name: "server-tests",
      status: "completed",
      conclusion: "failure",
      url: "https://github.com/getpaseo/paseo/actions/runs/456/job/789",
      detailsUrl: "https://github.com/getpaseo/paseo/actions/runs/456/job/789",
      output: { title: "Tests failed", summary: "1 failure", text: "Assertion failed" },
      annotations: [],
      failedJobs: [],
      truncated: false,
    };
    const github: Partial<ForgeService> = {
      invalidate() {},
      async isAuthenticated() {
        return true;
      },
      async getCheckDetails(request) {
        checkDetailRequests.push({
          cwd: request.cwd,
          repoOwner: request.repoOwner,
          repoName: request.repoName,
          checkRunId: request.checkRunId,
          workflowRunId: request.workflowRunId,
        });
        return checkDetails;
      },
    };
    const session = createSessionForTest({ github, messages });

    await session.handleMessage({
      type: "checkout.forge.get_check_details.request",
      cwd: "/tmp/repo",
      repoOwner: "getpaseo",
      repoName: "paseo",
      checkRunId: 12345,
      workflowRunId: 456,
      requestId: "request-check-details",
    });

    expect(checkDetailRequests).toEqual([
      {
        cwd: "/tmp/repo",
        repoOwner: "getpaseo",
        repoName: "paseo",
        checkRunId: 12345,
        workflowRunId: 456,
      },
    ]);

    expect(messages).toContainEqual({
      type: "checkout.forge.get_check_details.response",
      payload: {
        cwd: "/tmp/repo",
        success: true,
        details: {
          checkRunId: 12345,
          workflowRunId: 456,
          name: "server-tests",
          status: "completed",
          conclusion: "failure",
          url: "https://github.com/getpaseo/paseo/actions/runs/456/job/789",
          detailsUrl: "https://github.com/getpaseo/paseo/actions/runs/456/job/789",
          output: { title: "Tests failed", summary: "1 failure", text: "Assertion failed" },
          annotations: [],
          failedJobs: [],
          truncated: false,
        },
        error: null,
        requestId: "request-check-details",
      },
    });
  });
});

describe("schedule dispatch routing", () => {
  // Each schedule/* type must reach its domain handler. The injected service stub
  // is unstubbed, so every handler's own try/catch emits its domain rpc_error code.
  // handleMessage receives already-parsed messages, so these fixtures only need to
  // satisfy the TS union here — zod parsing happens upstream at the transport.
  const routingCases: Array<{ msg: SessionInboundMessage; code: string }> = [
    {
      msg: {
        type: "schedule/create",
        requestId: "rt-sched-create",
        prompt: "p",
        cadence: { type: "every", everyMs: 1000 },
        target: { type: "agent", agentId: "00000000-0000-0000-0000-000000000000" },
      },
      code: "schedule_request_failed",
    },
    { msg: { type: "schedule/list", requestId: "rt-sched-list" }, code: "schedule_request_failed" },
    {
      msg: { type: "schedule/inspect", requestId: "rt-sched-inspect", scheduleId: "s1" },
      code: "schedule_request_failed",
    },
    {
      msg: { type: "schedule/logs", requestId: "rt-sched-logs", scheduleId: "s1" },
      code: "schedule_request_failed",
    },
    {
      msg: { type: "schedule/pause", requestId: "rt-sched-pause", scheduleId: "s1" },
      code: "schedule_request_failed",
    },
    {
      msg: { type: "schedule/resume", requestId: "rt-sched-resume", scheduleId: "s1" },
      code: "schedule_request_failed",
    },
    {
      msg: { type: "schedule/delete", requestId: "rt-sched-delete", scheduleId: "s1" },
      code: "schedule_request_failed",
    },
    {
      msg: { type: "schedule/run-once", requestId: "rt-sched-run-once", scheduleId: "s1" },
      code: "schedule_request_failed",
    },
    {
      msg: { type: "schedule/update", requestId: "rt-sched-update", scheduleId: "s1", name: "new" },
      code: "schedule_request_failed",
    },
  ];

  test.each(routingCases)("routes $msg.type to its domain handler", async ({ msg, code }) => {
    const messages: SessionOutboundMessage[] = [];
    // The import hold looks a schedule up first; "not found" lets the request reach its handler.
    const session = createSessionForTest({
      messages,
      scheduleService: {
        inspect: vi.fn(async (id: string) => {
          throw new ScheduleNotFoundError(id);
        }),
      },
    });

    await session.handleMessage(msg);

    const routed = messages
      .filter(
        (m): m is Extract<SessionOutboundMessage, { type: "rpc_error" }> => m.type === "rpc_error",
      )
      .find((m) => m.payload.requestId === msg.requestId);
    expect(routed, `${msg.type} did not route to a handler (silent no-op)`).toBeDefined();
    expect(routed?.payload.code).toBe(code);
  });
});

test("replaces a capable session's complete viewed timeline set", async () => {
  const messages: SessionOutboundMessage[] = [];
  const session = createSessionForTest({ messages });
  session.updateClientCapabilities({ selective_agent_timeline: true });

  await session.handleMessage({
    type: "agent.timeline.set_subscription.request",
    agentIds: ["agent-b", "agent-a", "agent-a"],
    requestId: "timeline-subscription-1",
  });

  expect(messages).toEqual([
    {
      type: "agent.timeline.set_subscription.response",
      payload: {
        agentIds: ["agent-a", "agent-b"],
        requestId: "timeline-subscription-1",
      },
    },
  ]);
});

test("acknowledges a timeline subscription only to its socket source", async () => {
  const messages: SessionOutboundMessage[] = [];
  const targetedMessages: Array<{ source: object; message: SessionOutboundMessage }> = [];
  const session = createSessionForTest({ messages, targetedMessages });
  const capableSocket = {};
  session.updateClientCapabilities({ selective_agent_timeline: true }, capableSocket);

  await session.handleMessage(
    {
      type: "agent.timeline.set_subscription.request",
      agentIds: ["agent-a"],
      requestId: "timeline-subscription-targeted",
    },
    capableSocket,
  );

  expect(messages).toEqual([]);
  expect(targetedMessages).toEqual([
    {
      source: capableSocket,
      message: {
        type: "agent.timeline.set_subscription.response",
        payload: {
          agentIds: ["agent-a"],
          requestId: "timeline-subscription-targeted",
          subscriptionId: expect.any(String),
        },
      },
    },
  ]);
});

test("unions viewed timelines across socket sources and removes detached sources", async () => {
  const messages: SessionOutboundMessage[] = [];
  const agentEventListeners: Array<(event: AgentManagerEvent) => void> = [];
  const session = createSessionForTest({
    messages,
    agentManager: {
      getAgent: (id: string) => ({ id, internal: false }),
      subscribe: vi.fn((listener: (event: AgentManagerEvent) => void) => {
        agentEventListeners.push(listener);
        return () => {};
      }),
    },
  });
  session.updateClientCapabilities({ selective_agent_timeline: true });
  const firstSocket = {};
  const secondSocket = {};
  session.updateClientCapabilities({ selective_agent_timeline: true }, firstSocket);
  session.updateClientCapabilities({ selective_agent_timeline: true }, secondSocket);

  await session.handleMessage(
    {
      type: "agent.timeline.set_subscription.request",
      agentIds: ["agent-a"],
      requestId: "timeline-subscription-a",
    },
    firstSocket,
  );
  await session.handleMessage(
    {
      type: "agent.timeline.set_subscription.request",
      agentIds: ["agent-b"],
      requestId: "timeline-subscription-b",
    },
    secondSocket,
  );
  messages.length = 0;

  if (agentEventListeners.length === 0) throw new Error("Agent event listener was not installed");
  const forward = (event: AgentManagerEvent) => {
    for (const listener of agentEventListeners) listener(event);
  };
  forward({
    type: "agent_stream",
    agentId: "agent-a",
    event: {
      type: "timeline",
      provider: "mock",
      item: { type: "assistant_message", messageId: "message-a", text: "A" },
    },
  });
  forward({
    type: "agent_stream",
    agentId: "agent-b",
    event: {
      type: "timeline",
      provider: "mock",
      item: { type: "assistant_message", messageId: "message-b", text: "B" },
    },
  });
  expect(messages.filter((message) => message.type === "agent_stream")).toHaveLength(2);

  const legacySocket = {};
  session.updateClientCapabilities(null, legacySocket);
  expect(session.supportsForSource(CLIENT_CAPS.selectiveAgentTimeline, legacySocket)).toBe(false);
  expect(session.supportsForSource(CLIENT_CAPS.selectiveAgentTimeline, firstSocket)).toBe(true);
  messages.length = 0;
  forward({
    type: "agent_stream",
    agentId: "agent-not-viewed",
    event: {
      type: "timeline",
      provider: "mock",
      item: { type: "assistant_message", messageId: "message-legacy", text: "legacy" },
    },
  });
  expect(messages.some((message) => message.type === "agent_stream")).toBe(true);

  session.clearAgentTimelineSubscription(legacySocket);

  session.clearAgentTimelineSubscription(firstSocket);
  messages.length = 0;
  forward({
    type: "agent_stream",
    agentId: "agent-a",
    event: {
      type: "timeline",
      provider: "mock",
      item: { type: "assistant_message", messageId: "message-a-2", text: "detached A" },
    },
  });
  forward({
    type: "agent_stream",
    agentId: "agent-b",
    event: {
      type: "timeline",
      provider: "mock",
      item: { type: "assistant_message", messageId: "message-b-2", text: "retained B" },
    },
  });
  expect(
    messages.flatMap((message) =>
      message.type === "agent_stream" ? [message.payload.agentId] : [],
    ),
  ).toEqual(["agent-b"]);
});

test("keeps selective delivery scoped per socket when a retained session also has a legacy socket", async () => {
  const messages: SessionOutboundMessage[] = [];
  const targetedMessages: Array<{ source: object; message: SessionOutboundMessage }> = [];
  const agentEventListeners: Array<(event: AgentManagerEvent) => void> = [];
  const session = createSessionForTest({
    messages,
    targetedMessages,
    agentManager: {
      getAgent: (id: string) => ({ id, internal: false }),
      subscribe: vi.fn((listener: (event: AgentManagerEvent) => void) => {
        agentEventListeners.push(listener);
        return () => {};
      }),
    },
  });
  const legacySocket = {};
  const selectiveSocket = {};
  session.updateClientCapabilities(null, legacySocket);
  session.updateClientCapabilities({ selective_agent_timeline: true }, selectiveSocket);
  await session.handleMessage(
    {
      type: "agent.timeline.set_subscription.request",
      agentIds: ["viewed-agent"],
      requestId: "timeline-subscription-selective",
    },
    selectiveSocket,
  );
  targetedMessages.length = 0;

  const listener = agentEventListeners[0];
  if (!listener) throw new Error("Agent event listener was not installed");
  listener({
    type: "agent_stream",
    agentId: "not-viewed-agent",
    event: {
      type: "timeline",
      provider: "mock",
      item: { type: "assistant_message", messageId: "message-global", text: "global" },
    },
  });

  expect(messages).toEqual([]);
  expect(targetedMessages).toEqual([
    {
      source: legacySocket,
      message: expect.objectContaining({
        type: "agent_stream",
        payload: expect.objectContaining({ agentId: "not-viewed-agent" }),
      }),
    },
  ]);
});

test("sends project updates only to capable sockets in a retained session", async () => {
  const messages: SessionOutboundMessage[] = [];
  const targetedMessages: Array<{ source: object; message: SessionOutboundMessage }> = [];
  const session = createSessionForTest({ messages, targetedMessages });
  const legacySocket = {};
  const capableSocket = {};
  session.updateClientCapabilities(null, legacySocket);
  session.updateClientCapabilities({ [CLIENT_CAPS.projectUpdates]: true }, capableSocket);

  await session.emitProjectUpdate({
    kind: "upsert",
    project: createPersistedProjectRecord({
      projectId: "project-capable-socket",
      rootPath: "/tmp/project-capable-socket",
      kind: "git",
      displayName: "project-capable-socket",
      createdAt: "2026-07-17T00:00:00.000Z",
      updatedAt: "2026-07-17T00:00:00.000Z",
    }),
  });

  expect(messages).toEqual([]);
  expect(targetedMessages).toEqual([
    {
      source: capableSocket,
      message: expect.objectContaining({
        type: "project.update",
        payload: expect.objectContaining({ kind: "upsert" }),
      }),
    },
  ]);
});

test("project.list returns every active project descriptor", async () => {
  const messages: SessionOutboundMessage[] = [];
  const active = createPersistedProjectRecord({
    projectId: "project-active",
    projectKey: "remote:github.com/acme/app",
    rootPath: "/tmp/project-active",
    kind: "git",
    displayName: "acme/app",
    createdAt: "2026-07-17T00:00:00.000Z",
    updatedAt: "2026-07-17T00:00:00.000Z",
  });
  const archived = createPersistedProjectRecord({
    projectId: "project-archived",
    rootPath: "/tmp/project-archived",
    kind: "non_git",
    displayName: "archived",
    createdAt: "2026-07-17T00:00:00.000Z",
    updatedAt: "2026-07-17T00:00:00.000Z",
    archivedAt: "2026-07-18T00:00:00.000Z",
  });
  const session = createSessionForTest({
    messages,
    projectRegistry: { list: vi.fn().mockResolvedValue([active, archived]) },
  });

  await session.handleMessage({ type: "project.list.request", requestId: "projects-1" });

  expect(messages).toEqual([
    {
      type: "project.list.response",
      payload: {
        requestId: "projects-1",
        projects: [
          {
            projectId: "project-active",
            projectKey: "remote:github.com/acme/app",
            projectDisplayName: "acme/app",
            projectCustomName: null,
            projectCustomIconRevision: null,
            projectIconRevision: "automatic:none:v1",
            projectRootPath: "/tmp/project-active",
            projectKind: "git",
          },
        ],
      },
    },
  ]);
});

describe("agent config setters", () => {
  function liveAgentManager(overrides: { [K in keyof SessionOptions["agentManager"]]?: unknown }): {
    [K in keyof SessionOptions["agentManager"]]?: unknown;
  } {
    return {
      waitForAgentClose: vi.fn().mockResolvedValue(undefined),
      getAgent: vi.fn(() => ({ id: "agent-1" })),
      needsTimelineHydration: vi.fn(() => false),
      ...overrides,
    };
  }

  test("set_agent_mode_request: success emits accepted response carrying the notice", async () => {
    const messages: SessionOutboundMessage[] = [];
    const notice = { type: "info", message: "Switched to plan mode" } as const;
    const session = createSessionForTest({
      messages,
      agentManager: liveAgentManager({ setAgentMode: vi.fn().mockResolvedValue(notice) }),
    });

    await session.handleMessage({
      type: "set_agent_mode_request",
      agentId: "agent-1",
      modeId: "plan",
      requestId: "req-mode-ok",
    });

    expect(messages).toEqual([
      {
        type: "set_agent_mode_response",
        payload: {
          requestId: "req-mode-ok",
          agentId: "agent-1",
          accepted: true,
          error: null,
          notice,
        },
      },
    ]);
  });

  test("set_agent_mode_request: failure emits the activity_log error frame before the rejected response", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      agentManager: liveAgentManager({
        setAgentMode: vi.fn().mockRejectedValue(new Error("mode boom")),
      }),
    });

    await session.handleMessage({
      type: "set_agent_mode_request",
      agentId: "agent-1",
      modeId: "plan",
      requestId: "req-mode-err",
    });

    expect(messages.map((m) => m.type)).toEqual(["activity_log", "set_agent_mode_response"]);
    expect(messages[0]).toEqual({
      type: "activity_log",
      payload: {
        id: expect.any(String),
        timestamp: expect.any(Date),
        type: "error",
        content: "Failed to set agent mode: mode boom",
      },
    });
    expect(messages[1]).toEqual({
      type: "set_agent_mode_response",
      payload: {
        requestId: "req-mode-err",
        agentId: "agent-1",
        accepted: false,
        error: "mode boom",
      },
    });
  });

  test("set_agent_model_request: success emits accepted response with no notice", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      agentManager: liveAgentManager({ setAgentModel: vi.fn().mockResolvedValue(undefined) }),
    });

    await session.handleMessage({
      type: "set_agent_model_request",
      agentId: "agent-1",
      modelId: "claude-opus-4-8",
      requestId: "req-model-ok",
    });

    expect(messages).toEqual([
      {
        type: "set_agent_model_response",
        payload: { requestId: "req-model-ok", agentId: "agent-1", accepted: true, error: null },
      },
    ]);
  });

  test.each([
    {
      name: "owner app",
      principalId: "owner",
      clientType: "browser",
      credential: "password",
      clearsProfile: true,
      accepted: true,
    },
    {
      name: "command-line client",
      principalId: "owner",
      clientType: "cli",
      credential: "password",
      clearsProfile: false,
      accepted: true,
    },
    {
      name: "service principal",
      principalId: "service:automation",
      clientType: "browser",
      credential: "service",
      clearsProfile: false,
      accepted: false,
    },
  ] as const)("profile binding after a single model edit from the $name", async (row) => {
    const messages: SessionOutboundMessage[] = [];
    const saved = {
      profileId: "planner",
      profileLaunch: { profile: { id: "planner", name: "Planner", provider: "codex" } },
    };
    const binding: Partial<typeof saved> = { ...saved };
    const setAgentModel = vi.fn(
      async (_agentId: string, _modelId: string, edit?: AgentConfigEditOptions) => {
        if (edit?.ownerManualEdit) {
          delete binding.profileId;
          delete binding.profileLaunch;
        }
      },
    );
    const session = createSessionForTest({
      messages,
      principalId: row.principalId,
      clientType: row.clientType,
      agentManager: liveAgentManager({ setAgentModel }),
    });
    const source = {};
    session.setSourceCredential(source, row.credential);
    await session.handleMessage(
      {
        type: "set_agent_model_request",
        agentId: "agent-1",
        modelId: "different-model",
        requestId: "model-edit",
      },
      source,
    );
    expect(findByType(messages, "set_agent_model_response")?.payload.accepted ?? false).toBe(
      row.accepted,
    );
    expect(binding).toEqual(row.clearsProfile ? {} : saved);
  });

  test("set_agent_model_request: failure emits the activity_log error frame before the rejected response", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      agentManager: liveAgentManager({
        setAgentModel: vi.fn().mockRejectedValue(new Error("model boom")),
      }),
    });

    await session.handleMessage({
      type: "set_agent_model_request",
      agentId: "agent-1",
      modelId: "claude-opus-4-8",
      requestId: "req-model-err",
    });

    expect(messages.map((m) => m.type)).toEqual(["activity_log", "set_agent_model_response"]);
    expect(messages[0]).toEqual({
      type: "activity_log",
      payload: {
        id: expect.any(String),
        timestamp: expect.any(Date),
        type: "error",
        content: "Failed to set agent model: model boom",
      },
    });
    expect(messages[1]).toEqual({
      type: "set_agent_model_response",
      payload: {
        requestId: "req-model-err",
        agentId: "agent-1",
        accepted: false,
        error: "model boom",
      },
    });
  });

  test("set_agent_feature_request: success emits accepted response with no notice", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      agentManager: liveAgentManager({ setAgentFeature: vi.fn().mockResolvedValue(undefined) }),
    });

    await session.handleMessage({
      type: "set_agent_feature_request",
      agentId: "agent-1",
      featureId: "web_search",
      value: true,
      requestId: "req-feature-ok",
    });

    expect(messages).toEqual([
      {
        type: "set_agent_feature_response",
        payload: { requestId: "req-feature-ok", agentId: "agent-1", accepted: true, error: null },
      },
    ]);
  });

  test("set_agent_feature_request: failure emits the activity_log error frame before the rejected response", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      agentManager: liveAgentManager({
        setAgentFeature: vi.fn().mockRejectedValue(new Error("feature boom")),
      }),
    });

    await session.handleMessage({
      type: "set_agent_feature_request",
      agentId: "agent-1",
      featureId: "web_search",
      value: true,
      requestId: "req-feature-err",
    });

    expect(messages.map((m) => m.type)).toEqual(["activity_log", "set_agent_feature_response"]);
    expect(messages[0]).toEqual({
      type: "activity_log",
      payload: {
        id: expect.any(String),
        timestamp: expect.any(Date),
        type: "error",
        content: "Failed to set agent feature: feature boom",
      },
    });
    expect(messages[1]).toEqual({
      type: "set_agent_feature_response",
      payload: {
        requestId: "req-feature-err",
        agentId: "agent-1",
        accepted: false,
        error: "feature boom",
      },
    });
  });

  test("set_agent_thinking_request: success emits accepted response carrying the notice", async () => {
    const messages: SessionOutboundMessage[] = [];
    const notice = { type: "warning", message: "Thinking budget reduced" } as const;
    const session = createSessionForTest({
      messages,
      agentManager: liveAgentManager({
        setAgentThinkingOption: vi.fn().mockResolvedValue(notice),
      }),
    });

    await session.handleMessage({
      type: "set_agent_thinking_request",
      agentId: "agent-1",
      thinkingOptionId: "high",
      requestId: "req-thinking-ok",
    });

    expect(messages).toEqual([
      {
        type: "set_agent_thinking_response",
        payload: {
          requestId: "req-thinking-ok",
          agentId: "agent-1",
          accepted: true,
          error: null,
          notice,
        },
      },
    ]);
  });

  test("set_agent_thinking_request: failure emits the activity_log error frame before the rejected response", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      agentManager: liveAgentManager({
        setAgentThinkingOption: vi.fn().mockRejectedValue(new Error("thinking boom")),
      }),
    });

    await session.handleMessage({
      type: "set_agent_thinking_request",
      agentId: "agent-1",
      thinkingOptionId: "high",
      requestId: "req-thinking-err",
    });

    expect(messages.map((m) => m.type)).toEqual(["activity_log", "set_agent_thinking_response"]);
    expect(messages[0]).toEqual({
      type: "activity_log",
      payload: {
        id: expect.any(String),
        timestamp: expect.any(Date),
        type: "error",
        content: "Failed to set agent thinking option: thinking boom",
      },
    });
    expect(messages[1]).toEqual({
      type: "set_agent_thinking_response",
      payload: {
        requestId: "req-thinking-err",
        agentId: "agent-1",
        accepted: false,
        error: "thinking boom",
      },
    });
  });
});

test("provider snapshots preserve versionless visibility while capabilities update independently", async () => {
  const messages: SessionOutboundMessage[] = [];
  const { manager } = createProviderSnapshotManagerStub();
  manager.getSnapshot = () =>
    createProviderSnapshot([
      {
        provider: "codex",
        status: "ready",
        enabled: true,
        modes: [{ id: "default", label: "Default", icon: "Sparkles" }],
      },
      { provider: "plugin-provider", status: "ready", enabled: true },
    ]);
  const session = createSessionForTest({ messages, providerSnapshotManager: manager });
  const source = {};
  session.updateClientCapabilities(null, source);
  const read = async () => {
    messages.length = 0;
    await session.handleMessage(
      {
        type: "get_providers_snapshot_request",
        requestId: "visibility",
      },
      source,
    );
    return findByType(messages, "get_providers_snapshot_response")!.payload;
  };
  const versionless = await read();
  expect(versionless.entries.map((entry) => entry.provider)).toEqual(["codex"]);
  expect(versionless.entries[0]!.modes![0]!.icon).toBe("ShieldCheck");
  session.updateClientCapabilities(
    {
      [CLIENT_CAPS.customModeIcons]: true,
      [CLIENT_CAPS.providerSnapshotReferences]: true,
    },
    source,
  );
  const iconsOnly = await read();
  expect(iconsOnly.entries.map((entry) => entry.provider)).toEqual(["codex"]);
  expect(iconsOnly.entries[0]!.modes![0]!.icon).toBe("Sparkles");
  expect(iconsOnly.snapshotHash).toBeUndefined();
  session.updateClientCapabilities(
    { [CLIENT_CAPS.customModeIcons]: true, [CLIENT_CAPS.providerSnapshotReferences]: true },
    source,
    "0.1.45",
  );
  expect((await read()).entries.map((entry) => entry.provider)).toEqual([
    "codex",
    "plugin-provider",
  ]);
  session.updateClientCapabilities(
    {
      [CLIENT_CAPS.compactProviderSnapshots]: true,
      [CLIENT_CAPS.providerSnapshotReferences]: true,
    },
    source,
    "0.1.45",
  );
  const references = await read();
  expect(references.entries).toEqual([]);
  expect(references.compactSnapshot!.entries.map((entry) => entry.provider)).toEqual([
    "codex",
    "plugin-provider",
  ]);
  expect(references.compactSnapshot!.entries[0]!.modes![0]!.icon).toBe("ShieldCheck");
});

test("bootstrap review requires daemon management permission before accessing Host records", async () => {
  const messages: SessionOutboundMessage[] = [];
  const list = vi.fn(() => []);
  const session = createSessionForTest({
    messages,
    permissions: ["workspace.write"],
    coordinatorBootstrap: { list, prepare: vi.fn(), decide: vi.fn() },
  });
  await session.handleMessage({
    type: "installation.bootstrap.list_requests.request",
    requestId: "bootstrap-denied",
  });
  expect(list).not.toHaveBeenCalled();
  expect(messages).toContainEqual({
    type: "rpc_error",
    payload: {
      requestId: "bootstrap-denied",
      requestType: "installation.bootstrap.list_requests.request",
      code: "access_denied",
      error: "Session is not authorized for installation.bootstrap.list_requests.request",
    },
  });
});

test("bootstrap review refuses unconfigured daemons and returns only protected service results", async () => {
  const messages: SessionOutboundMessage[] = [];
  const unavailable = createSessionForTest({ messages });
  await unavailable.handleMessage({
    type: "installation.bootstrap.list_requests.request",
    requestId: "bootstrap-unavailable",
  });
  expect(messages).toContainEqual({
    type: "installation.bootstrap.list_requests.response",
    payload: {
      requestId: "bootstrap-unavailable",
      requests: null,
      error: "Coordinator bootstrap is unavailable on this daemon.",
    },
  });
  const list = vi.fn(() => []);
  const available = createSessionForTest({
    messages,
    coordinatorBootstrap: { list, prepare: vi.fn(), decide: vi.fn() },
  });
  await available.handleMessage({
    type: "installation.bootstrap.list_requests.request",
    requestId: "bootstrap-ready",
  });
  expect(messages).toContainEqual({
    type: "installation.bootstrap.list_requests.response",
    payload: {
      requestId: "bootstrap-ready",
      requests: [],
      error: null,
    },
  });
  list.mockImplementation(() => {
    throw new Error("private configuration contents");
  });
  await available.handleMessage({
    type: "installation.bootstrap.list_requests.request",
    requestId: "bootstrap-private-error",
  });
  expect(messages).toContainEqual({
    type: "installation.bootstrap.list_requests.response",
    payload: {
      requestId: "bootstrap-private-error",
      requests: null,
      error:
        "Bootstrap validation failed. Inspect the prepared Host configuration before retrying.",
    },
  });
  expect(JSON.stringify(messages)).not.toContain("private configuration contents");
});

test.each(["denied", "unavailable", "ready"])(
  "claimed recovery session route preserves independent permission and readiness: %s",
  async (mode) => {
    const messages: SessionOutboundMessage[] = [];
    const list = vi.fn(() => []);
    const reconcile = vi.fn(async () => {});
    const session = createSessionForTest({
      messages,
      permissions: mode === "denied" ? ["workspace.write"] : ["daemon.manage"],
      coordinatorBootstrap: {
        list: vi.fn(() => []),
        prepare: vi.fn(),
        decide: vi.fn(),
        claimedRecovery: {
          available: mode !== "unavailable",
          list,
          reconcile,
          prepare: vi.fn(),
          decide: vi.fn(),
        },
      },
    });
    const input = {
      id: "00000000-0000-4000-8000-000000000001",
      revision: "00000000-0000-4000-8000-000000000002",
      generation: "00000000-0000-4000-8000-000000000003",
      planSha256: "a".repeat(64),
    };
    await session.handleMessage({
      type: "installation.claimed_recovery.list_requests.request",
      requestId: "claimed-route",
      reconcile: input,
    });
    if (mode === "ready") {
      expect(reconcile).toHaveBeenCalledExactlyOnceWith(input);
      expect(list).toHaveBeenCalledOnce();
      expect(messages).toContainEqual({
        type: "installation.claimed_recovery.list_requests.response",
        payload: { requestId: "claimed-route", requests: [], error: null },
      });
    } else {
      expect(reconcile).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
      if (mode === "denied")
        expect(messages).toContainEqual({
          type: "rpc_error",
          payload: {
            requestId: "claimed-route",
            requestType: "installation.claimed_recovery.list_requests.request",
            code: "access_denied",
            error:
              "Session is not authorized for installation.claimed_recovery.list_requests.request",
          },
        });
      else
        expect(messages).toContainEqual({
          type: "installation.claimed_recovery.list_requests.response",
          payload: {
            requestId: "claimed-route",
            requests: null,
            error: "Claimed coordinator recovery is unavailable on this Host.",
          },
        });
    }
  },
);
test("a failing direct source observes fire-and-forget file replies without unhandled rejections", async () => {
  const root = mkdtempSync(join(tmpdir(), "session-send-failure-"));
  writeFileSync(join(root, "readme.txt"), "source reply");
  let attempts = 0;
  const unhandled: unknown[] = [];
  const collect = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", collect);
  const session = createSessionForTest({
    sendToSource: async () => {
      attempts++;
      throw new Error("Physical source closed during send");
    },
  });
  try {
    const source = {};
    session.updateClientCapabilities(null, source);
    await session.handleMessage(
      {
        type: "file_explorer_request",
        requestId: "direct-file",
        cwd: root,
        path: "readme.txt",
        mode: "file",
        acceptBinary: false,
      },
      source,
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    expect(attempts).toBeGreaterThan(0);
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", collect);
    await session.cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});

test("only the owner's app can save the preset fence setting, and it waits for a restart (#360)", async () => {
  const paseoHome = mkdtempSync(join(tmpdir(), "preset-fence-session-"));
  try {
    const config = { mcp: { injectIntoAgents: false }, providers: {} };
    const patchFromClient = vi.fn(async () => config);
    const request = (presetFence: unknown) =>
      ({
        type: "set_daemon_config_request",
        requestId: "fence",
        config: { presetFence },
      }) as SessionInboundMessage;

    // An agent's CLI (or any non-app client) cannot save it, in either direction.
    const agentMessages: unknown[] = [];
    const agentSession = createSessionForTest({
      clientType: "cli",
      paseoHome,
      messages: agentMessages,
      daemonConfigStore: { get: vi.fn(() => config), patchFromClient },
    });
    await agentSession.handleMessage(request({ mode: "enforce" }));
    expect(agentMessages).toContainEqual(
      expect.objectContaining({
        type: "rpc_error",
        payload: expect.objectContaining({ requestId: "fence" }),
      }),
    );
    expect((await readPresetFencePolicyFile(paseoHome)).source).toBe("default");
    // Other settings from the same client are untouched by this check.
    await agentSession.handleMessage({
      type: "set_daemon_config_request",
      requestId: "other",
      config: { autoArchiveAfterMerge: true },
    } as SessionInboundMessage);
    expect(patchFromClient).toHaveBeenCalledTimes(1);

    // The owner's app saves it outside config.json; the policy in force does not change.
    const ownerSession = createSessionForTest({
      clientType: "browser",
      paseoHome,
      daemonConfigStore: { get: vi.fn(() => config), patchFromClient },
    });
    await ownerSession.handleMessage(request({ mode: "enforce" }));
    expect((await readPresetFencePolicyFile(paseoHome)).policy).toEqual({ mode: "enforce" });
    expect(patchFromClient).toHaveBeenCalledTimes(1);
    expect(effectivePresetFencePolicy()).toBeUndefined();
  } finally {
    rmSync(paseoHome, { recursive: true, force: true });
  }
});

test.each([
  {
    name: "replace quota policy",
    patch: { accountQuotaPolicy: { version: 1, ladder: {}, accounts: {} } },
  },
  {
    name: "enable gateway rollover",
    patch: { usageRollover: { nextModel: true, gateways: "profile" as const } },
  },
  { name: "clear quota policy", patch: { accountQuotaPolicy: null } },
  {
    name: "write automatic primary eligibility",
    patch: { providers: { excluded: { automaticPrimary: true } } },
  },
  {
    name: "remove a provider with automatic primary eligibility",
    patch: { removeProviders: ["excluded"] },
  },
])("only the owner's app can $name through daemon config", async ({ patch }) => {
  const config = {
    mcp: { injectIntoAgents: false },
    providers: { excluded: { automaticPrimary: false }, ordinary: {} },
  };
  const patchFromClient = vi.fn(async () => config);
  const daemonConfigStore = { get: vi.fn(() => config), patchFromClient };
  const messages: unknown[] = [];
  const cli = createSessionForTest({ clientType: "cli", messages, daemonConfigStore });
  const owner = createSessionForTest({
    clientType: "browser",
    principalId: "owner",
    daemonConfigStore,
  });
  const ownerSocket = {};
  owner.setSourceCredential(ownerSocket, "password");
  try {
    const request: SessionInboundMessage = {
      type: "set_daemon_config_request",
      requestId: "protected-config",
      config: { ...patch, autoArchiveAfterMerge: true },
    };
    await cli.handleMessage(request);
    expect(patchFromClient).not.toHaveBeenCalled();
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: "rpc_error",
        payload: expect.objectContaining({ requestId: request.requestId }),
      }),
    );
    await owner.handleMessage(request, ownerSocket);
    expect(patchFromClient).toHaveBeenCalledExactlyOnceWith(request.config);
  } finally {
    await cli.cleanup();
    await owner.cleanup();
  }
});

// Raising gateway spending needs the full owner fence.
test.each([
  { name: "an app socket on the local credential", credential: "local" as const, routed: false },
  { name: "a routed owner app", credential: "password" as const, routed: true },
  { name: "an app on a passwordless daemon", credential: "open" as const, routed: false },
])("$name cannot let moves land on pay-per-use gateways", async ({ credential, routed }) => {
  const config = { mcp: { injectIntoAgents: false }, providers: {} };
  const patchFromClient = vi.fn(async () => config);
  const messages: unknown[] = [];
  const session = createSessionForTest({
    clientType: "browser",
    principalId: "owner",
    messages,
    daemonConfigStore: { get: vi.fn(() => config), patchFromClient },
  });
  const socket = {};
  session.setSourceCredential(socket, credential);
  session.setSourceRouted(socket, routed);
  try {
    await session.handleMessage(
      {
        type: "set_daemon_config_request",
        requestId: "raise-gateways",
        config: { usageRollover: { nextModel: true, gateways: "profile" } },
      },
      socket,
    );
    expect(patchFromClient).not.toHaveBeenCalled();
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: "rpc_error",
        payload: expect.objectContaining({ requestId: "raise-gateways" }),
      }),
    );
    // Lowering stays open to the owner's app on any socket.
    const lower = { usageRollover: { nextModel: false, gateways: "never" as const } };
    await session.handleMessage(
      { type: "set_daemon_config_request", requestId: "lower", config: lower },
      socket,
    );
    expect(patchFromClient).toHaveBeenCalledExactlyOnceWith(lower);
  } finally {
    await session.cleanup();
  }
});

// Turning the next model back on while a profile's
// gateways are allowed raises paid moves too, so it needs the owner fence like the gateway choice.
test("an unfenced socket cannot turn paid moves on through the next-model control", async () => {
  const config = {
    mcp: { injectIntoAgents: false },
    providers: {},
    usageRollover: { nextModel: false, gateways: "profile" as const },
  };
  const patchFromClient = vi.fn(async () => config);
  const messages: unknown[] = [];
  const session = createSessionForTest({
    clientType: "browser",
    principalId: "owner",
    messages,
    daemonConfigStore: { get: vi.fn(() => config), patchFromClient },
  });
  const socket = {};
  session.setSourceCredential(socket, "local");
  try {
    await session.handleMessage(
      {
        type: "set_daemon_config_request",
        requestId: "next-model-on",
        config: { usageRollover: { nextModel: true } },
      },
      socket,
    );
    expect(patchFromClient).not.toHaveBeenCalled();
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: "rpc_error",
        payload: expect.objectContaining({ requestId: "next-model-on" }),
      }),
    );
  } finally {
    await session.cleanup();
  }
});

test("ordinary provider config patches still reach the daemon config store", async () => {
  const config = {
    mcp: { injectIntoAgents: false },
    providers: { excluded: { automaticPrimary: false }, ordinary: {} },
  };
  const patchFromClient = vi.fn(async () => config);
  const cli = createSessionForTest({
    clientType: "cli",
    daemonConfigStore: { get: vi.fn(() => config), patchFromClient },
  });
  try {
    const patch = { providers: { excluded: { enabled: false } }, removeProviders: ["ordinary"] };
    await cli.handleMessage({
      type: "set_daemon_config_request",
      requestId: "ordinary-config",
      config: patch,
    });
    expect(patchFromClient).toHaveBeenCalledExactlyOnceWith(patch);
  } finally {
    await cli.cleanup();
  }
});

test("a CLI or other non-app client cannot write daemon-only labels (#360)", async () => {
  const updateAgentMetadata = vi.fn();
  const messages: unknown[] = [];
  const session = createSessionForTest({
    clientType: "cli",
    messages,
    agentManager: { updateAgentMetadata, getAgent: vi.fn(() => null) },
  });
  await session.handleMessage({
    type: "update_agent_request",
    agentId: "agent-1",
    labels: { "vorteo.factory-role": "prj:factory-intake" },
    requestId: "labels",
  } as SessionInboundMessage);
  expect(updateAgentMetadata).not.toHaveBeenCalled();
  expect(messages).toContainEqual(
    expect.objectContaining({
      type: "rpc_error",
      payload: expect.objectContaining({ requestId: "labels" }),
    }),
  );
});

// Rows F1 and F2 of the filing table in agent/thread-folder-filing.ts. The app's kind of client
// is not enough: the session must also be the owner principal, as for a place.
async function sendFolderLabel(
  sender: Pick<SessionForTestOptions, "clientType" | "principalId">,
  folderId: string,
) {
  const updateAgentMetadata = vi.fn(async () => ({ labelWriteSkipped: false }));
  const messages: unknown[] = [];
  const session = createSessionForTest({
    ...sender,
    messages,
    agentManager: { updateAgentMetadata, getAgent: vi.fn(() => null) },
  });
  await session.handleMessage({
    type: "update_agent_request",
    agentId: "agent-1",
    labels: { "vorteo.folder-id": folderId },
    requestId: "file",
  } as SessionInboundMessage);
  return { updateAgentMetadata, messages };
}

test.each([
  ["F1: the owner's app sets the folder label", "browser", "f1"],
  ["F1: the owner's app clears the folder label", "mobile", ""],
] as const)("%s", async (_name, clientType, folderId) => {
  const { updateAgentMetadata } = await sendFolderLabel(
    { clientType, principalId: "owner" },
    folderId,
  );
  expect(updateAgentMetadata).toHaveBeenCalledWith(
    "agent-1",
    expect.objectContaining({ labels: { "vorteo.folder-id": folderId } }),
  );
});

test.each([
  ["F2: the command line sends the folder label", "cli", "owner"],
  ["F2: a client of no known kind sends the folder label", undefined, "owner"],
  ["F2: a plugin session of the app's kind sends the folder label", "browser", null],
] as const)("%s", async (_name, clientType, principalId) => {
  const { updateAgentMetadata, messages } = await sendFolderLabel(
    { clientType, principalId },
    "f1",
  );
  expect(updateAgentMetadata).not.toHaveBeenCalled();
  expect(messages).toContainEqual(
    expect.objectContaining({
      type: "rpc_error",
      payload: expect.objectContaining({ requestId: "file" }),
    }),
  );
});

// Rows F12 and F15: only the owner's app, as the owner, sets where threads start, runs the
// folder sidebar's set-up, marks it run, archives a folder or brings one back. Each ordinary
// owner-only key is sent on its own beside an ordinary edit, once as a patch and once as an
// initialize. Anyone else's change loses the key and the rest of it still applies. Nobody's
// change keeps a removed folder's forward or the record of applied structural edits: the Host
// writes those. A service cannot change the sidebar at all.
const SIDEBAR_AT = "2026-12-19T00:00:00.000Z";
const SIDEBAR_SETUP = {
  at: SIDEBAR_AT,
  treeFolders: { "p:site": { id: "p:site", name: "Site", parentId: null, createdAt: SIDEBAR_AT } },
  // A place inside a set-up is still a place.
  folderPlaces: { "p:site": { serverId: "srv", path: "/elsewhere" } },
};
const SITE_FOLDER = { id: "f1", name: "Site", parentId: null, createdAt: SIDEBAR_AT };
const ORDINARY_OWNER_ONLY_WRITES = [
  ["folderPlaces", { folderPlaces: { f1: { serverId: "srv", path: "/work/site" } } }],
  ["folderPlacesByServer", { folderPlacesByServer: { f1: { srv: { path: "/work/site" } } } }],
  ["startingPlaces", { startingPlaces: { srv: { path: "/work" } } }],
  ["treeArchived", { treeArchived: { f1: { at: SIDEBAR_AT, threads: [] } } }],
  ["treeSetup", { treeSetup: { srv: { at: SIDEBAR_AT } } }],
] as const;
// A structural patch travels alone (rule 1), so these two are checked beside an ordinary edit
// only in an initialize, which never carries the tree to the store anyway.
const STRUCTURAL_OWNER_ONLY_WRITES = [
  ["createIfAbsent", { createIfAbsent: { srv: SIDEBAR_SETUP } }],
  ["restoreFolders", { restoreFolders: ["f1"] }],
] as const;
const ANYONES_SIDEBAR_WRITE = { projectOrder: ["a"], treeCollapsed: { f1: true } };
const SIDEBAR_CHANGE_KINDS = ["patch", "initialize"] as const;
const HOST_ONLY_SIDEBAR_WRITES = {
  folderForward: { "p:site": null },
  appliedEdits: ["forged-edit"],
};

/** Sends a change with the Host-only keys beside it, and returns what reached the store. */
async function sendSidebarChange(
  sender: Pick<SessionForTestOptions, "clientType" | "principalId">,
  kind: (typeof SIDEBAR_CHANGE_KINDS)[number],
  body: object,
) {
  const change = vi.fn(async () => ({ revision: 1, state: null }));
  const messages: SessionOutboundMessage[] = [];
  const session = createSessionForTest({ ...sender, messages, sidebarState: { change } });
  const sent = { ...body, ...HOST_ONLY_SIDEBAR_WRITES };
  await session.handleMessage({
    type: "sidebar.state.change.request",
    requestId: "owner-only",
    change: kind === "patch" ? { type: kind, patch: sent } : { type: kind, state: sent },
  } as SessionInboundMessage);
  return Object.assign(change, { messages });
}

function sidebarChangeOf(kind: (typeof SIDEBAR_CHANGE_KINDS)[number], body: object) {
  return kind === "patch" ? { type: kind, patch: body } : { type: kind, state: body };
}

const SIDEBAR_KEY_CASES = [
  ...ORDINARY_OWNER_ONLY_WRITES.flatMap(([key, write]) =>
    SIDEBAR_CHANGE_KINDS.map((kind) => [key, kind, write] as const),
  ),
  ...STRUCTURAL_OWNER_ONLY_WRITES.map(([key, write]) => [key, "initialize", write] as const),
];
const NON_OWNER_SIDEBAR_WRITERS = [
  ["the command line", "cli", "owner"],
  ["a plugin session", "browser", null],
] as const;

test.each(NON_OWNER_SIDEBAR_WRITERS)(
  "F12: %s can neither copy the sidebar nor list archived projects",
  async (_writer, clientType, principalId) => {
    const backUpBeforeProjects = vi.fn(async () => "copy");
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      clientType,
      principalId,
      messages,
      sidebarState: { backUpBeforeProjects },
    });
    for (const type of ["sidebar.state.back_up.request", "project.list_archived.request"])
      await session.handleMessage({ type, requestId: type } as SessionInboundMessage);
    expect(backUpBeforeProjects).not.toHaveBeenCalled();
    // A refusal is also logged as activity; neither request gets its answer.
    const answers = messages.filter((message) => message.type !== "activity_log");
    expect(answers.map((message) => message.type)).toEqual(["rpc_error", "rpc_error"]);
  },
);

test.each(SIDEBAR_KEY_CASES)(
  "F12: the owner's app sends %s in a %s and it is kept, without the Host-only keys (F15)",
  async (_key, kind, write) => {
    const change = await sendSidebarChange({ clientType: "browser", principalId: "owner" }, kind, {
      ...ANYONES_SIDEBAR_WRITE,
      ...write,
    });
    expect(change).toHaveBeenCalledExactlyOnceWith(
      sidebarChangeOf(kind, { ...ANYONES_SIDEBAR_WRITE, ...write }),
    );
  },
);

test.each(
  NON_OWNER_SIDEBAR_WRITERS.flatMap(([writer, clientType, principalId]) =>
    SIDEBAR_KEY_CASES.map(
      ([key, kind, write]) => [writer, key, kind, clientType, principalId, write] as const,
    ),
  ),
)(
  "F12: %s sends %s in a %s and only the rest of the change applies",
  async (_writer, _key, kind, clientType, principalId, write) => {
    const change = await sendSidebarChange({ clientType, principalId }, kind, {
      ...ANYONES_SIDEBAR_WRITE,
      ...write,
    });
    expect(change).toHaveBeenCalledExactlyOnceWith(sidebarChangeOf(kind, ANYONES_SIDEBAR_WRITE));
  },
);

test.each(SIDEBAR_KEY_CASES)(
  "F12: a service sends %s in a %s and the whole change is refused",
  async (_key, kind, write) => {
    const change = await sendSidebarChange(
      { clientType: "browser", principalId: "service:svc_1" },
      kind,
      { ...ANYONES_SIDEBAR_WRITE, ...write },
    );
    expect(change).not.toHaveBeenCalled();
  },
);

// Structural patches are judged as the client sent them. An owner-only kind (set-up, restore)
// from anyone else is dropped whole, with its position hint and what it carried, so it can never
// turn into a different kind, a refusal, or an arrangement. A create loses only its records at
// derived ids (F17), and goes whole when none is left.
const HINT = { treeOrder: { root: ["thread:srv:t1", "folder:p:site", "folder:f1"] } };
const STRUCTURAL_SIDEBAR_WRITES = [
  ["a set-up", { editId: "e1", createIfAbsent: { srv: SIDEBAR_SETUP }, ...HINT }, {}],
  [
    "a restore with what it carried",
    {
      editId: "e2",
      treeFolders: { f1: SITE_FOLDER },
      restoreFolders: ["f1"],
      treePinned: { f1: true },
      ...HINT,
    },
    {},
  ],
  [
    "a create at a derived id only (F17)",
    { editId: "e3", treeFolders: { "p:site": SIDEBAR_SETUP.treeFolders["p:site"] }, ...HINT },
    {},
  ],
  [
    "a create at a derived and an ordinary id (F17)",
    {
      editId: "e4",
      treeFolders: { "p:site": SIDEBAR_SETUP.treeFolders["p:site"], f1: SITE_FOLDER },
      ...HINT,
    },
    { editId: "e4", treeFolders: { f1: SITE_FOLDER }, ...HINT },
  ],
] as const;

test.each(STRUCTURAL_SIDEBAR_WRITES)(
  "F12: the owner's app sends %s and it reaches the store as sent",
  async (_name, sent) => {
    const change = await sendSidebarChange(
      { clientType: "browser", principalId: "owner" },
      "patch",
      sent,
    );
    expect(change).toHaveBeenCalledExactlyOnceWith({ type: "patch", patch: sent });
  },
);

test.each(
  NON_OWNER_SIDEBAR_WRITERS.flatMap(([writer, clientType, principalId]) =>
    STRUCTURAL_SIDEBAR_WRITES.map(
      ([name, sent, left]) => [writer, name, clientType, principalId, sent, left] as const,
    ),
  ),
)(
  "F12: %s sends %s and no other kind of edit is left",
  async (_writer, _name, clientType, principalId, sent, left) => {
    const change = await sendSidebarChange({ clientType, principalId }, "patch", sent);
    expect(change).toHaveBeenCalledExactlyOnceWith({ type: "patch", patch: left });
    expect(change.messages.filter((message) => message.type === "rpc_error")).toEqual([]);
  },
);

test.each([
  ["the owner's app", "browser", "owner"],
  ["the command line", "cli", "owner"],
] as const)(
  "a mixed structural patch from %s is refused whole before the store, with the typed code",
  async (_writer, clientType, principalId) => {
    const change = await sendSidebarChange({ clientType, principalId }, "patch", {
      editId: "e5",
      restoreFolders: ["f1"],
      treeFolders: { f1: SITE_FOLDER },
      projectOrder: ["a"],
    });
    expect(change).not.toHaveBeenCalled();
    expect(change.messages).toContainEqual(
      expect.objectContaining({
        type: "rpc_error",
        payload: expect.objectContaining({ code: SIDEBAR_STRUCTURAL_PATCH_REFUSED }),
      }),
    );
  },
);

test("a structural sidebar patch the Host refuses whole answers with its typed rpc_error code", async () => {
  const messages: SessionOutboundMessage[] = [];
  const change = vi.fn(async () => {
    throw new SidebarStructuralPatchError("mixed", ["remove"], ["treePinned"]);
  });
  const session = createSessionForTest({
    messages,
    clientType: "browser",
    principalId: "owner",
    sidebarState: { change },
  });
  await session.handleMessage({
    type: "sidebar.state.change.request",
    requestId: "mixed",
    change: {
      type: "patch",
      patch: { editId: "e1", treeFolders: { f1: null }, treePinned: { f2: true } },
    },
  } as SessionInboundMessage);
  expect(messages).toContainEqual(
    expect.objectContaining({
      type: "rpc_error",
      payload: expect.objectContaining({
        requestId: "mixed",
        code: SIDEBAR_STRUCTURAL_PATCH_REFUSED,
      }),
    }),
  );
});

// Row F17: a whole folder record at an id the set-up derives from a workspace or a project,
// here in an initialize; the create rows above cover a patch.
const DERIVED_FOLDER_WRITE = {
  treeFolders: {
    f1: SITE_FOLDER,
    "p:site": { id: "p:site", name: "Planted", parentId: null, createdAt: SIDEBAR_AT },
    "s:srv:w1": { id: "s:srv:w1", name: "Planted", parentId: null, createdAt: SIDEBAR_AT },
    gone: null,
  },
  treeFolderEdits: { "p:site": { name: "Renamed" } },
};

test("F17: the owner's app writes folder records at derived ids in an initialize and they are kept", async () => {
  const change = await sendSidebarChange(
    { clientType: "browser", principalId: "owner" },
    "initialize",
    { ...ANYONES_SIDEBAR_WRITE, ...DERIVED_FOLDER_WRITE },
  );
  expect(change).toHaveBeenCalledExactlyOnceWith(
    sidebarChangeOf("initialize", { ...ANYONES_SIDEBAR_WRITE, ...DERIVED_FOLDER_WRITE }),
  );
});

test.each(NON_OWNER_SIDEBAR_WRITERS)(
  "F17: %s writes folder records at derived ids in an initialize and only those records are dropped",
  async (_writer, clientType, principalId) => {
    const change = await sendSidebarChange({ clientType, principalId }, "initialize", {
      ...ANYONES_SIDEBAR_WRITE,
      ...DERIVED_FOLDER_WRITE,
    });
    expect(change).toHaveBeenCalledExactlyOnceWith(
      sidebarChangeOf("initialize", {
        ...ANYONES_SIDEBAR_WRITE,
        treeFolders: { f1: SITE_FOLDER, gone: null },
        treeFolderEdits: DERIVED_FOLDER_WRITE.treeFolderEdits,
      }),
    );
  },
);

// Every owner-only Factory field, refused from the CLI and accepted from the app, plus the calls
// role threads still make through the CLI.
const FACTORY_OWNER_ONLY_WRITES = [
  ["factory.project.enable", { adopt: { "factory-intake": "agent-1" } }],
  ["factory.project.configure", { role: "factory-intake", provider: "claude" }],
  ["factory.project.configure", { role: "factory-intake", profileId: "strong" }],
  ["factory.project.configure", { plannerProfileId: "strong" }],
  ["factory.project.configure", { workerProfileId: "strong" }],
  ["factory.project.configure", { reviewerProfileId: "strong" }],
  ["factory.project.configure", { issueAgents: "host" }],
] as const;
test.each([
  ...FACTORY_OWNER_ONLY_WRITES.map(([method, fields]) => ["cli", method, fields, false] as const),
  ...FACTORY_OWNER_ONLY_WRITES.map(
    ([method, fields]) => ["browser", method, fields, true] as const,
  ),
  ["mobile", "factory.project.enable", { adopt: { "factory-intake": "agent-1" } }, true],
  ["cli", "factory.project.enable", { repository: "acme/app" }, true],
  ["cli", "factory.project.configure", { planning: false }, true],
  ["cli", "factory.project.status.set", { role: "factory-intake", line: "Idle" }, true],
] as const)(
  "a %s client calling %s with %j reaches the Factory: %s (#360)",
  async (clientType, method, fields, allowed) => {
    const messages: SessionOutboundMessage[] = [];
    const invokePluginRpc = vi.fn(async () => ({ ok: true }));
    const pluginRuntime = { invokePluginRpc } as unknown as NonNullable<
      SessionOptions["pluginRuntime"]
    >;
    const session = createSessionForTest({ clientType, messages, pluginRuntime });
    await session.handleMessage({
      type: "plugin.rpc.invoke.request",
      requestId: "factory",
      pluginId: "factory",
      method,
      input: { projectId: "prj_app", ...fields },
    });
    expect(invokePluginRpc).toHaveBeenCalledTimes(allowed ? 1 : 0);
    const errors = messages.filter((message) => message.type === "rpc_error");
    if (allowed) {
      expect(errors).toEqual([]);
      return;
    }
    // A typed refusal the caller can act on, not a generic handler failure or an error activity.
    expect(errors.map((message) => message.payload.code)).toEqual(["factory_owner_only"]);
    expect(messages.some((message) => message.type === "activity_log")).toBe(false);
  },
);

test("a coded Factory refusal reaches the app as its code, not a failure (#360)", async () => {
  const messages: SessionOutboundMessage[] = [];
  const invokePluginRpc = vi.fn(async () => {
    throw new FactoryRefusal("Adopt the labelled Foreman", "factory_foreman_unadopted");
  });
  const pluginRuntime = { invokePluginRpc } as unknown as NonNullable<
    SessionOptions["pluginRuntime"]
  >;
  const session = createSessionForTest({ clientType: "browser", messages, pluginRuntime });
  await session.handleMessage({
    type: "plugin.rpc.invoke.request",
    requestId: "factory",
    pluginId: "factory",
    method: "factory.project.enable",
    input: { projectId: "prj_app", repository: "acme/app" },
  });
  const errors = messages.filter((message) => message.type === "rpc_error");
  expect(errors.map((message) => message.payload.code)).toEqual(["factory_foreman_unadopted"]);
  expect(messages.some((message) => message.type === "activity_log")).toBe(false);
});

test("deduplicates repeated command names in list_commands_response for live agents and drafts", async () => {
  const duplicateCommands = [
    {
      name: "goal",
      description: "Run until goal is finished",
      argumentHint: "",
      kind: "command" as const,
    },
    {
      name: "plan",
      description: "Plan carefully before executing a task.",
      argumentHint: "",
      kind: "command" as const,
    },
    {
      name: "plan",
      description: "Local plan skill description",
      argumentHint: "",
      kind: "skill" as const,
    },
  ];
  const expected = [duplicateCommands[0], duplicateCommands[1]];

  const liveMessages: SessionOutboundMessage[] = [];
  const liveSession = createSessionForTest({
    messages: liveMessages,
    agentManager: {
      waitForAgentClose: async () => undefined,
      needsTimelineHydration: () => false,
      getAgent: () =>
        ({
          id: "agent-1",
          session: { listCommands: async () => duplicateCommands },
        }) as never,
    },
  });
  await liveSession.handleMessage({
    type: "list_commands_request",
    agentId: "agent-1",
    requestId: "req-live",
  });
  expect(findByType(liveMessages, "list_commands_response")).toMatchObject({
    payload: {
      agentId: "agent-1",
      requestId: "req-live",
      error: null,
      commands: expected,
    },
  });

  const draftMessages: SessionOutboundMessage[] = [];
  const draftSession = createSessionForTest({
    messages: draftMessages,
    agentManager: {
      getAgent: () => undefined,
      listDraftCommands: async () => duplicateCommands,
    },
    agentStorage: { get: async () => null },
  });
  await draftSession.handleMessage({
    type: "list_commands_request",
    agentId: "draft-1",
    requestId: "req-draft",
    draftConfig: { provider: "antigravity", cwd: "/tmp/repo" },
  });
  expect(findByType(draftMessages, "list_commands_response")).toMatchObject({
    payload: {
      agentId: "draft-1",
      requestId: "req-draft",
      error: null,
      commands: expected,
    },
  });
});

test("previews.action.request requires per-request authenticated owner authority for global deletes and unloaded-author fallback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-session-previews-"));
  try {
    const workspaces: Record<string, string | undefined> = { a1: "wks_a", b1: "wks_b" };
    const store = new PreviewStore(join(dir, "previews"));
    const previews = new PreviewsService({
      store,
      describeAgent: (id) => (workspaces[id] ? { workspaceId: workspaces[id] } : null),
      onChanged: () => undefined,
      loopbackBaseUrl: () => null,
      warn: () => undefined,
    });
    const targetA = await previews.publish(
      { title: "Preview A", kind: "url", lineage: "app", url: "https://h:32768/" },
      "a1",
    );
    const siblingA = await previews.publish(
      { title: "Other A", kind: "url", lineage: "other", url: "https://h:32769/" },
      "a1",
    );
    const targetB = await previews.publish(
      { title: "Preview B", kind: "url", lineage: "app", url: "https://h:32770/" },
      "b1",
    );
    // Simulate both authoring threads being unloaded/deleted.
    delete workspaces.a1;
    delete workspaces.b1;

    const sendAction = async (opts: {
      principalId: string | null;
      clientType: "browser" | "mobile" | "cli";
      credential: "password" | "local" | "service" | "open" | "plugin" | null;
      scope?: "workspace" | "global";
      agentId?: string;
      action:
        | { kind: "remove"; versionId: string }
        | { kind: "removeLineage"; lineage: string; versionId?: string };
    }) => {
      const messages: SessionOutboundMessage[] = [];
      const source = {};
      const session = createSessionForTest({
        messages,
        principalId: opts.principalId,
        clientType: opts.clientType,
        agentManager: { previews },
      });
      if (opts.credential !== null) session.setSourceCredential(source, opts.credential);
      await session.handleMessage(
        {
          type: "previews.action.request",
          requestId: "req-1",
          ...(opts.agentId ? { agentId: opts.agentId } : {}),
          ...(opts.scope ? { scope: opts.scope } : {}),
          action: opts.action,
        },
        source,
      );
      return {
        response: findByType(messages, "previews.action.response"),
        rpcError: findByType(messages, "rpc_error"),
      };
    };

    // Non-owner callers (service, null principal, local, open, plugin, missing credential, non-app client) are refused on global & fallback deletes without modifying any data.
    for (const denied of [
      {
        principalId: "service:svc_1",
        clientType: "browser" as const,
        credential: "service" as const,
      },
      {
        principalId: "service:svc_1",
        clientType: "browser" as const,
        credential: "password" as const,
      },
      { principalId: null, clientType: "browser" as const, credential: "password" as const },
      { principalId: "owner", clientType: "browser" as const, credential: "local" as const },
      { principalId: "owner", clientType: "browser" as const, credential: "open" as const },
      { principalId: "owner", clientType: "browser" as const, credential: "plugin" as const },
      { principalId: "owner", clientType: "browser" as const, credential: null },
      { principalId: "owner", clientType: "cli" as const, credential: "password" as const },
    ]) {
      const globalResult = await sendAction({
        ...denied,
        scope: "global",
        action: { kind: "removeLineage", lineage: "app", versionId: targetA.id },
      });
      expect(
        globalResult.response?.payload.error ?? globalResult.rpcError?.payload.error,
      ).toBeTruthy();
      const fallbackResult = await sendAction({
        ...denied,
        agentId: "b1",
        action: { kind: "removeLineage", lineage: "app" },
      });
      expect(
        fallbackResult.response?.payload.error ?? fallbackResult.rpcError?.payload.error,
      ).toBeTruthy();
    }
    expect((await previews.globalLiveUrls()).versions).toHaveLength(3);

    // Even an authenticated owner is refused if versionId and lineage disagree.
    const mismatchResp = (
      await sendAction({
        principalId: "owner",
        clientType: "browser",
        credential: "password",
        scope: "global",
        action: { kind: "removeLineage", lineage: "other", versionId: targetA.id },
      })
    ).response;
    expect(mismatchResp?.payload.error).toMatch(/does not match/);
    expect((await previews.globalLiveUrls()).versions).toHaveLength(3);

    // Authenticated owner succeeds on global delete, removing only targetA while preserving siblingA and targetB.
    const okGlobal = (
      await sendAction({
        principalId: "owner",
        clientType: "browser",
        credential: "password",
        scope: "global",
        action: { kind: "removeLineage", lineage: "app", versionId: targetA.id },
      })
    ).response;
    expect(okGlobal?.payload.error).toBeNull();
    expect((await previews.globalLiveUrls()).versions.map((v) => v.id).sort()).toEqual(
      [siblingA.id, targetB.id].sort(),
    );

    // Authenticated owner also succeeds on unloaded-author fallback, leaving siblingA untouched.
    const okFallback = (
      await sendAction({
        principalId: "owner",
        clientType: "browser",
        credential: "password",
        agentId: "b1",
        action: { kind: "removeLineage", lineage: "app" },
      })
    ).response;
    expect(okFallback?.payload.error).toBeNull();
    expect((await previews.globalLiveUrls()).versions.map((v) => v.id)).toEqual([siblingA.id]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("update_agent_request execution node mutations require server-side owner admission facts (B1)", async () => {
  const registeredNodes = [
    { nodeId: "node_m5", fingerprint: "fp_m5_aaaa" },
    { nodeId: "node_studio", fingerprint: "fp_studio_bbbb" },
  ];
  const executionNodes = {
    listNodes: vi.fn(async () => registeredNodes),
  } as unknown as NonNullable<SessionOptions["executionNodes"]>;

  const runAttempt = async (opts: {
    principalId: string | null;
    clientType: "browser" | "mobile" | "cli" | "mcp" | "hub";
    credential: "password" | "local" | "service" | "open" | "plugin" | null;
    routed?: boolean;
    hostLinked?: boolean;
  }) => {
    const messages: SessionOutboundMessage[] = [];
    const source = {};
    const saved: AgentMetadataUpdate[] = [];
    const updateAgentMetadata = vi.fn(
      async (_agentId: string, change: Parameters<AgentManager["updateAgentMetadata"]>[1]) => {
        saved.push(typeof change === "function" ? await change() : change);
      },
    );
    const session = createSessionForTest({
      messages,
      principalId: opts.principalId,
      clientType: opts.clientType,
      executionNodes,
      agentManager: {
        getAgent: () => ({ id: "agent-1", config: { attachedNodeIds: [] } }),
        updateAgentMetadata,
      },
    });
    if (opts.credential !== null) session.setSourceCredential(source, opts.credential);
    if (opts.routed) session.setSourceRouted(source, true);
    if (opts.hostLinked) session.setSourceHostLink(source, { producerServerId: "srv_remote" });

    await session.handleMessage(
      {
        type: "update_agent_request",
        requestId: "req-node-1",
        agentId: "agent-1",
        nodePolicy: { independent: false, shareWithWorkers: true },
        attachedNodeIds: ["node_m5"],
        primaryNodeId: "node_m5",
      },
      source,
    );
    return {
      canMutate: session.canMutateExecutionNodes(source),
      response: findByType(messages, "update_agent_response"),
      rpcError: findByType(messages, "rpc_error"),
      updateAgentMetadata,
      saved,
    };
  };

  for (const denied of [
    { principalId: "owner", clientType: "cli" as const, credential: "password" as const },
    { principalId: "owner", clientType: "mcp" as const, credential: "password" as const },
    { principalId: "owner", clientType: "hub" as const, credential: "password" as const },
    { principalId: "owner", clientType: "browser" as const, credential: "local" as const },
    { principalId: "owner", clientType: "browser" as const, credential: "open" as const },
    { principalId: "owner", clientType: "browser" as const, credential: "plugin" as const },
    { principalId: "owner", clientType: "browser" as const, credential: null },
    {
      principalId: "service:svc_1",
      clientType: "browser" as const,
      credential: "service" as const,
    },
    {
      principalId: "service:svc_1",
      clientType: "browser" as const,
      credential: "password" as const,
    },
    { principalId: null, clientType: "browser" as const, credential: "password" as const },
    {
      principalId: "owner",
      clientType: "browser" as const,
      credential: "password" as const,
      routed: true,
    },
    {
      principalId: "owner",
      clientType: "browser" as const,
      credential: "password" as const,
      hostLinked: true,
    },
  ]) {
    const res = await runAttempt(denied);
    expect(res.canMutate).toBe(false);
    if (res.response) {
      expect(res.response.payload.accepted).toBe(false);
      expect(res.response.payload.error).toMatch(/owner app session/i);
    } else {
      expect(res.rpcError?.payload.error).toBeTruthy();
    }
    expect(res.updateAgentMetadata).not.toHaveBeenCalled();
  }

  const allowed = await runAttempt({
    principalId: "owner",
    clientType: "browser",
    credential: "password",
  });
  expect(allowed.canMutate).toBe(true);
  expect(allowed.response?.payload).toEqual({
    requestId: "req-node-1",
    agentId: "agent-1",
    accepted: true,
    error: null,
  });
  expect(allowed.saved).toEqual([
    expect.objectContaining({
      attachedNodeIds: ["node_m5"],
      nodePolicy: { independent: false, shareWithWorkers: true },
      attachedNodeFingerprints: { node_m5: "fp_m5_aaaa" },
      primaryNodeId: "node_m5",
    }),
  ]);

  // N1: A routed resumed socket on the same session does not revoke a direct socket's mutation ability
  const directSocket = {};
  const routedSocket = {};
  const sharedSession = createSessionForTest({
    messages: [],
    principalId: "owner",
    clientType: "browser",
    executionNodes,
  });
  sharedSession.setSourceCredential(directSocket, "password");
  sharedSession.setSourceRouted(directSocket, false);
  sharedSession.setSourceCredential(routedSocket, "password");
  sharedSession.setSourceRouted(routedSocket, true);
  expect(sharedSession.canMutateExecutionNodes(directSocket)).toBe(true);
  expect(sharedSession.canMutateExecutionNodes(routedSocket)).toBe(false);
});

test("a plugin CLI's own login starts only from the fenced owner app on a bound Host", async () => {
  const open = vi.fn(async () => ({
    scope: "grok:default",
    start: async () => ({
      verificationUrl: "https://accounts.x.ai/oauth2/device?user_code=AB12-CD34",
      userCode: "AB12-CD34",
    }),
    cancel: async () => {},
    dispose: async () => {},
  }));
  const attempt = async (opts: {
    clientType?: "browser" | "cli";
    credential: "password" | "open" | "local" | null;
    routed?: boolean;
    hostLinked?: boolean;
    environment?: "host" | "container";
  }) => {
    const login = new ProviderLoginService({
      getClient: () => ({ openDeviceLoginSession: open }),
      onConnected: vi.fn(),
    });
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      principalId: "owner",
      clientType: opts.clientType ?? "browser",
      providerLoginService: login,
      clientCapabilities: { [CLIENT_CAPS.allProviders]: true },
      daemonConfigStore: {
        get: vi.fn(() => ({
          mcp: { injectIntoAgents: false },
          providers: {},
          sharedProviderPreferences: opts.environment
            ? { installation: { environment: opts.environment } }
            : {},
        })) as never,
      },
    });
    const source = {};
    if (opts.credential) session.setSourceCredential(source, opts.credential);
    if (opts.routed) session.setSourceRouted(source, true);
    if (opts.hostLinked) session.setSourceHostLink(source, { producerServerId: "srv_remote" });
    await session.handleMessage(
      { type: "provider.login.start.request", requestId: "req-login", providerId: "grok" },
      source,
    );
    await login.dispose();
    return {
      allowed: session.canRunHostDeviceLogin(source),
      started: findByType(messages, "provider.login.start.response"),
    };
  };
  const owner = { credential: "password" as const, environment: "host" as const };
  expect(await attempt(owner)).toMatchObject({ allowed: true, started: expect.anything() });
  expect(open).toHaveBeenCalledTimes(1);
  for (const refused of [
    // A passwordless Host: any local process, such as an agent, is admitted as the owner.
    { ...owner, credential: "open" as const },
    { ...owner, credential: "local" as const },
    { ...owner, credential: null },
    { ...owner, clientType: "cli" as const },
    { ...owner, routed: true },
    { ...owner, hostLinked: true },
    { ...owner, environment: "container" as const },
    { ...owner, environment: undefined },
  ]) {
    const result = await attempt(refused);
    expect(result, JSON.stringify(refused)).toMatchObject({ allowed: false, started: undefined });
  }
  expect(open).toHaveBeenCalledTimes(1);
});

// Sockets that resume one session are
// each judged by the client type they declared, in both orders.
test("a resumed socket is judged by its own client type, not the session's first", async () => {
  const start = async (session: ReturnType<typeof createSessionForTest>, socket: object) => {
    await session.handleMessage(
      { type: "provider.login.start.request", requestId: "start", providerId: "codex" },
      socket,
    );
  };
  const refusals = (messages: SessionOutboundMessage[]) =>
    messages.filter(
      (message) =>
        message.type === "rpc_error" &&
        (message.payload as { code?: string }).code === "owner_app_required",
    ).length;
  for (const order of [
    { opened: "browser" as const, resumed: "cli" as const },
    { opened: "cli" as const, resumed: "browser" as const },
  ]) {
    const open = vi.fn(async () => ({
      scope: "codex:account",
      start: async () => ({
        verificationUrl: "https://auth.example.test/device",
        userCode: "AB12",
      }),
      cancel: async () => {},
      dispose: async () => {},
    }));
    const login = new ProviderLoginService({
      getClient: () => ({ openAccountLoginSession: open }),
      onConnected: vi.fn(),
    });
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      principalId: "owner",
      clientType: order.opened,
      providerLoginService: login,
      clientCapabilities: { [CLIENT_CAPS.allProviders]: true },
    });
    // Both sockets hold the password, as a CLI that read the password file would.
    const first = {};
    const second = {};
    for (const [socket, type] of [
      [first, order.opened],
      [second, order.resumed],
    ] as const) {
      session.setSourceCredential(socket, "password");
      session.setSourceClientType(socket, type);
    }
    const appSocket = order.opened === "browser" ? first : second;
    const cliSocket = order.opened === "browser" ? second : first;
    await start(session, cliSocket);
    expect(refusals(messages), JSON.stringify(order)).toBe(1);
    await start(session, appSocket);
    expect(refusals(messages), JSON.stringify(order)).toBe(1);
    expect(open).toHaveBeenCalledTimes(1);
    expect(session.canMutateExecutionNodes(cliSocket)).toBe(false);
    expect(session.canMutateExecutionNodes(appSocket)).toBe(true);
    await login.dispose();
    await session.cleanup();
  }
});

test("owner-only requests on a resumed socket follow that socket's own client type", async () => {
  const questionId = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
  for (const order of [
    { opened: "browser" as const, resumed: "cli" as const },
    { opened: "cli" as const, resumed: "browser" as const },
  ]) {
    const read = vi.fn(async () => null);
    const change = vi.fn(async () => ({ revision: 1, state: null }));
    // The answer is acknowledged once saved; queueing then fails.
    const answerQuestion = vi.fn(
      async (_agentId: string, _input: unknown, hooks?: { onSaved?: (saved: []) => void }) => {
        hooks?.onSaved?.([]);
        throw new Error("The queue is full.");
      },
    );
    const setQuestionPostponed = vi.fn(async () => ({ id: questionId, status: "open" }));
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      principalId: "owner",
      clientType: order.opened,
      messages,
      agentManager: { answerQuestion, setQuestionPostponed },
      agentStorage: { get: read },
      sidebarState: { change },
    });
    const first = {};
    const second = {};
    for (const [socket, type] of [
      [first, order.opened],
      [second, order.resumed],
    ] as const) {
      session.setSourceCredential(socket, "password");
      session.setSourceClientType(socket, type);
    }
    const appSocket = order.opened === "browser" ? first : second;
    const cliSocket = order.opened === "browser" ? second : first;
    // An answer from the command-line socket is refused before anything is saved. The app's is
    // saved without reading the thread, and a queueing failure after the save adds no second reply.
    const answer = { type: "agent.questions.answer.request" as const, answer: "Yes" };
    await session.handleMessage(
      { ...answer, agentId: "agent-1", requestId: "cli", questionId },
      cliSocket,
    );
    expect(answerQuestion, JSON.stringify(order)).not.toHaveBeenCalled();
    await session.handleMessage(
      { ...answer, agentId: "agent-1", requestId: "app", questionId },
      appSocket,
    );
    expect(answerQuestion, JSON.stringify(order)).toHaveBeenCalledOnce();
    expect(read, JSON.stringify(order)).not.toHaveBeenCalled();
    expect(
      messages.filter(
        (message) =>
          message.type === "agent.questions.answer.response" && message.payload.requestId === "app",
      ),
      JSON.stringify(order),
    ).toEqual([
      {
        type: "agent.questions.answer.response",
        payload: { agentId: "agent-1", requestId: "app", questions: [], error: null },
      },
    ]);
    // Refused before the thread is read: the command-line socket never reaches storage.
    const withdraw = { type: "agent.questions.withdraw.request" as const };
    await session.handleMessage(
      { ...withdraw, agentId: "agent-1", requestId: "cli", questionId },
      cliSocket,
    );
    expect(read, JSON.stringify(order)).not.toHaveBeenCalled();
    await session.handleMessage(
      { ...withdraw, agentId: "agent-1", requestId: "app", questionId },
      appSocket,
    );
    expect(read, JSON.stringify(order)).toHaveBeenCalled();
    // Postponing takes the owner's app, however it signed in, as answering and deleting do.
    const postpone = {
      type: "agent.questions.set_postponed.request" as const,
      agentId: "agent-1",
      questionId,
      postponed: true,
    };
    await session.handleMessage({ ...postpone, requestId: "postpone-cli" }, cliSocket);
    expect(setQuestionPostponed, JSON.stringify(order)).not.toHaveBeenCalled();
    session.setSourceCredential(appSocket, "local");
    await session.handleMessage({ ...postpone, requestId: "postpone-local" }, appSocket);
    session.setSourceCredential(appSocket, "password");
    expect(setQuestionPostponed, JSON.stringify(order)).toHaveBeenCalledExactlyOnceWith("agent-1", {
      questionId,
      postponed: true,
    });
    expect(
      messages.flatMap((message) =>
        message.type === "agent.questions.set_postponed.response"
          ? [[message.payload.requestId, message.payload.success]]
          : [],
      ),
      JSON.stringify(order),
    ).toEqual([
      ["postpone-cli", false],
      ["postpone-local", true],
    ]);
    // A folder write (row F12): where new threads start is the owner's app's alone.
    const place = { startingPlaces: { srv: { path: "/work" } } };
    for (const [socket, patch] of [
      [cliSocket, {}],
      [appSocket, place],
    ] as const) {
      change.mockClear();
      await session.handleMessage(
        {
          type: "sidebar.state.change.request",
          requestId: "place",
          change: { type: "patch", patch: place },
        } as SessionInboundMessage,
        socket,
      );
      expect(change, JSON.stringify(order)).toHaveBeenCalledExactlyOnceWith({
        type: "patch",
        patch,
      });
    }
    await session.cleanup();
  }
});

test("every provider sign-in request is refused unless it comes from the fenced owner app", async () => {
  const open = vi.fn(async () => ({
    scope: "codex:account",
    start: async () => ({ verificationUrl: "https://auth.example.test/device", userCode: "AB12" }),
    cancel: async () => {},
    dispose: async () => {},
  }));
  const attempt = async (opts: {
    clientType: "browser" | "mobile" | "cli" | "mcp";
    credential: "password" | "local" | "open" | "service" | "plugin";
    principalId?: string;
    routed?: boolean;
    hostLink?: boolean;
    noSource?: boolean;
  }) => {
    const login = new ProviderLoginService({
      getClient: () => ({ openAccountLoginSession: open }),
      onConnected: vi.fn(),
    });
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      principalId: opts.principalId ?? "owner",
      clientType: opts.clientType,
      providerLoginService: login,
      clientCapabilities: { [CLIENT_CAPS.allProviders]: true },
    });
    const socket = {};
    session.setSourceCredential(socket, opts.credential);
    if (opts.routed) session.setSourceRouted(socket, true);
    if (opts.hostLink) session.setSourceHostLink(socket, { producerServerId: "other-host" });
    // An internal call has no socket, so it has no credential or client facts.
    const source = opts.noSource ? undefined : socket;
    for (const type of [
      "provider.login.read.request",
      "provider.login.start.request",
      "provider.login.cancel.request",
    ] as const)
      await session.handleMessage(
        type === "provider.login.cancel.request"
          ? { type, requestId: type, providerId: "codex", attemptId: "attempt" }
          : { type, requestId: type, providerId: "codex" },
        source,
      );
    await session.handleMessage(
      {
        type: "provider.login.submit_code.request",
        requestId: "submit",
        providerId: "codex",
        attemptId: "attempt",
        code: "code",
      },
      source,
    );
    await login.dispose();
    return messages.filter((message) => message.type === "rpc_error");
  };
  // An agent or MCP client, the local CLI, a password holder
  // that is not the owner's app, a local process claiming to be the app, the app routed or over a
  // host link, a passwordless daemon, and a request with no socket.
  for (const refused of [
    { clientType: "mcp" as const, credential: "local" as const },
    { clientType: "cli" as const, credential: "local" as const },
    { clientType: "cli" as const, credential: "password" as const },
    { clientType: "browser" as const, credential: "local" as const },
    { clientType: "browser" as const, credential: "password" as const, routed: true },
    { clientType: "browser" as const, credential: "password" as const, hostLink: true },
    { clientType: "browser" as const, credential: "open" as const },
    { clientType: "browser" as const, credential: "password" as const, noSource: true },
    { clientType: "browser" as const, credential: "service" as const, principalId: "service:ci" },
    { clientType: "browser" as const, credential: "plugin" as const },
  ]) {
    const errors = await attempt(refused);
    expect(errors, JSON.stringify(refused)).toHaveLength(4);
    // A service principal is already refused by its permissions; every other caller is told to
    // run the provider's sign-in command on the Host.
    const codes = new Set(errors.map((error) => (error.payload as { code?: string }).code));
    expect([...codes], JSON.stringify(refused)).toEqual([
      refused.credential === "service" ? "access_denied" : "owner_app_required",
    ]);
    if (refused.credential !== "service")
      expect(JSON.stringify(errors)).toContain("run the provider's sign-in command");
  }
  expect(open).not.toHaveBeenCalled();
  // The owner's app, admitted with the password its owner unlock installed.
  for (const owner of ["mobile", "browser"] as const) {
    const errors = await attempt({ clientType: owner, credential: "password" });
    expect(errors.filter((error) => JSON.stringify(error).includes("owner_app_required"))).toEqual(
      [],
    );
  }
  expect(open).toHaveBeenCalledTimes(2);
});

test("create_agent_request rejects unknown node IDs and pins registered fingerprints (S-a)", async () => {
  const cwd = tmpdir();
  const registeredNodes = [{ nodeId: "node_m5", fingerprint: "fp_m5_create_pin" }];
  const executionNodes = {
    listNodes: vi.fn(async () => registeredNodes),
    getFingerprintSync: (id: string) =>
      registeredNodes.find((n) => n.nodeId === id)?.fingerprint ?? null,
  } as unknown as NonNullable<SessionOptions["executionNodes"]>;

  const messages: SessionOutboundMessage[] = [];
  const createAgent = vi.fn(
    async (config: { attachedNodeFingerprints?: Record<string, string> }) => ({
      id: "created-1",
      provider: "codex",
      cwd,
      lifecycle: "idle",
      config,
      labels: {},
      createdAt: new Date(),
      updatedAt: new Date(),
      availableModes: [],
      currentModeId: null,
      pendingPermissions: new Map(),
      attention: {
        requiresAttention: false,
        attentionReason: null,
        attentionTimestamp: new Date(),
      },
    }),
  );
  const session = createSessionForTest({
    messages,
    principalId: "owner",
    clientType: "browser",
    executionNodes,
    agentManager: {
      createAgent,
      getAgent: () => null,
      getRegisteredProviderIds: () => ["codex"],
    },
    workspaceRegistry: {
      get: vi.fn(async () => ({
        id: "ws-1",
        projectId: "proj-1",
        cwd,
        name: "work",
      })),
      list: vi.fn(async () => []),
    },
  });
  const source = {};
  session.setSourceCredential(source, "password");

  await session.handleMessage(
    {
      type: "create_agent_request",
      requestId: "req-create-unknown",
      workspaceId: "ws-1",
      config: { provider: "codex", cwd },
      attachedNodeIds: ["node_nonexistent"],
      labels: {},
    },
    source,
  );
  const failedStatus = messages.find(
    (m) => m.type === "status" && m.payload.status === "agent_create_failed",
  );
  expect(failedStatus).toBeDefined();
  if (failedStatus && failedStatus.type === "status" && "error" in failedStatus.payload) {
    expect(failedStatus.payload.error).toMatch(/Unknown execution node\(s\): node_nonexistent/);
  }
  expect(createAgent).not.toHaveBeenCalled();

  messages.length = 0;
  await session.handleMessage(
    {
      type: "create_agent_request",
      requestId: "req-create-valid",
      workspaceId: "ws-1",
      config: { provider: "codex", cwd },
      attachedNodeIds: ["node_m5"],
      labels: {},
    },
    source,
  );
  expect(
    messages.find((m) => m.type === "status" && m.payload.status === "agent_create_failed"),
  ).toBeUndefined();
  expect(createAgent).toHaveBeenCalledWith(
    expect.objectContaining({
      attachedNodeIds: ["node_m5"],
      attachedNodeFingerprints: { node_m5: "fp_m5_create_pin" },
    }),
    undefined,
    expect.anything(),
  );

  // F3: Child inheriting a parent that holds a removed Worker drops the removed ID instead of failing
  createAgent.mockClear();
  const childMessages: SessionOutboundMessage[] = [];
  const childSession = createSessionForTest({
    messages: childMessages,
    principalId: "owner",
    clientType: "browser",
    executionNodes,
    agentManager: {
      createAgent,
      isAccountSignedOut: () => false,
      getRegisteredProviderIds: () => ["codex"],
      getAgent: (id: string) =>
        id === "parent-1"
          ? {
              id: "parent-1",
              config: {
                attachedNodeIds: ["node_m5", "node_removed"],
                attachedNodeFingerprints: {
                  node_m5: "fp_parent_pinned",
                  node_removed: "fp_removed",
                },
                primaryNodeId: "node_removed",
              },
            }
          : null,
    },
    workspaceRegistry: {
      get: vi.fn(async () => ({
        id: "ws-1",
        projectId: "proj-1",
        cwd,
        name: "work",
      })),
      list: vi.fn(async () => []),
    },
  });
  const childSource = {};
  childSession.setSourceCredential(childSource, "password");
  await childSession.handleMessage(
    {
      type: "create_agent_request",
      requestId: "req-child-inherit",
      workspaceId: "ws-1",
      callerAgentId: "parent-1",
      config: { provider: "codex", cwd },
      labels: {},
    },
    childSource,
  );
  expect(
    childMessages.find((m) => m.type === "status" && m.payload.status === "agent_create_failed"),
  ).toBeUndefined();
  expect(createAgent).toHaveBeenCalledWith(
    expect.objectContaining({
      attachedNodeIds: ["node_m5"],
      attachedNodeFingerprints: { node_m5: "fp_parent_pinned" },
    }),
    undefined,
    expect.anything(),
  );
});

test("create-path node binding table stays fail-closed on absent field and blocks subagent widening (B2)", () => {
  // Absent field on root thread -> none (never attaches registered nodes silently)
  expect(resolveThreadExecutionNodeBinding({}, undefined)).toEqual({});
  // Explicit empty array -> explicit []
  expect(resolveThreadExecutionNodeBinding({ attachedNodeIds: [] }, undefined)).toEqual({
    attachedNodeIds: [],
  });
  // Explicit node list from app picker -> exact list
  expect(
    resolveThreadExecutionNodeBinding(
      { attachedNodeIds: ["node_m5", "node_studio"], primaryNodeId: "node_m5" },
      undefined,
    ),
  ).toEqual({
    attachedNodeIds: ["node_m5", "node_studio"],
    primaryNodeId: "node_m5",
  });
  // Subagent inherits parent scope and cannot widen via explicit list or absent field
  expect(
    resolveThreadExecutionNodeBinding({}, { attachedNodeIds: ["node_m5"], hostExcluded: true }),
  ).toEqual({
    attachedNodeIds: ["node_m5"],
    hostExcluded: true,
  });
  expect(
    resolveThreadExecutionNodeBinding(
      { attachedNodeIds: ["node_m5", "node_studio"] },
      { attachedNodeIds: ["node_m5"] },
    ),
  ).toEqual({
    attachedNodeIds: ["node_m5"],
  });
  expect(() =>
    resolveThreadExecutionNodeBinding(
      { attachedNodeIds: ["node_studio"] },
      { attachedNodeIds: ["node_m5"] },
    ),
  ).toThrow(/outside the caller's attached node scope/i);
  expect(resolveThreadExecutionNodeBinding({}, { attachedNodeIds: [] })).toEqual({
    attachedNodeIds: [],
  });
});

test("no-op provider.claude.upgrade_account.request preserves usage cache and provider snapshot", async () => {
  const home = mkdtempSync(join(tmpdir(), "paseo-session-upgrade-"));
  try {
    const creationId = "c9cb1157-4773-4c61-905a-3f4e8bbf30f3";
    const providerId = `claude-account-${creationId}`;
    const providers: Record<string, Record<string, unknown>> = {};
    const messages: SessionOutboundMessage[] = [];
    const usageService = new ProviderUsageService({
      logger: pino({ level: "silent" }),
      fetchers: [],
    });
    const invalidate = vi.spyOn(usageService, "invalidate");
    const snapshotStub = createProviderSnapshotManagerStub();
    const refreshSettingsSnapshot = vi.spyOn(snapshotStub.manager, "refreshSettingsSnapshot");

    const session = createSessionForTest({
      paseoHome: home,
      messages,
      providerSnapshotManager: snapshotStub.manager,
      providerUsageService: usageService,
      daemonConfigStore: {
        get: () => ({ mcp: { injectIntoAgents: false }, providers }),
        createProviderAccountBinding: async (id: string, binding: Record<string, unknown>) => {
          providers[id] = binding;
          return { mcp: { injectIntoAgents: false }, providers };
        },
      },
    });

    await session.handleMessage({
      type: "provider.claude.upgrade_account.request",
      requestId: "upgrade-1",
      creationId,
      name: "Claude 1",
    });
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledWith(providerId);
    expect(refreshSettingsSnapshot).toHaveBeenCalledTimes(1);
    expect(messages[0]).toEqual({
      type: "provider.claude.upgrade_account.response",
      payload: { requestId: "upgrade-1", providerId, name: "Claude 1" },
    });

    await session.handleMessage({
      type: "provider.claude.upgrade_account.request",
      requestId: "upgrade-2",
      creationId,
      name: "Claude 1",
    });
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(refreshSettingsSnapshot).toHaveBeenCalledTimes(1);
    expect(messages[1]).toEqual({
      type: "provider.claude.upgrade_account.response",
      payload: { requestId: "upgrade-2", providerId, name: "Claude 1" },
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("create_agent_request with an explicit Node list needs the owner's app, like a later change (N4)", async () => {
  const cwd = tmpdir();
  const registeredNodes = [{ nodeId: "node_m5", fingerprint: "fp_m5_n4" }];
  const executionNodes = {
    listNodes: vi.fn(async () => registeredNodes),
  } as unknown as NonNullable<SessionOptions["executionNodes"]>;

  const attempt = async (opts: {
    principalId: string | null;
    clientType: "browser" | "mobile" | "cli" | "mcp" | "hub";
    credential: "password" | "local" | "service" | "open" | "plugin" | null;
    routed?: boolean;
    hostLinked?: boolean;
    attachedNodeIds: string[];
  }) => {
    const messages: SessionOutboundMessage[] = [];
    const createAgent = vi.fn(async (config: Record<string, unknown>) => ({
      id: "created-n4",
      provider: "codex",
      cwd,
      lifecycle: "idle",
      config,
      labels: {},
      createdAt: new Date(),
      updatedAt: new Date(),
      availableModes: [],
      currentModeId: null,
      pendingPermissions: new Map(),
      attention: {
        requiresAttention: false,
        attentionReason: null,
        attentionTimestamp: new Date(),
      },
    }));
    const session = createSessionForTest({
      messages,
      principalId: opts.principalId,
      clientType: opts.clientType,
      executionNodes,
      agentManager: {
        createAgent,
        getAgent: () => null,
        getRegisteredProviderIds: () => ["codex"],
        countActiveProviderSubagents: () => 0,
      },
      workspaceRegistry: {
        get: vi.fn(async () => ({ id: "ws-1", projectId: "proj-1", cwd, name: "work" })),
        list: vi.fn(async () => []),
      },
    });
    const source = {};
    if (opts.credential !== null) session.setSourceCredential(source, opts.credential);
    if (opts.routed) session.setSourceRouted(source, true);
    if (opts.hostLinked) session.setSourceHostLink(source, { producerServerId: "srv_remote" });
    await session.handleMessage(
      {
        type: "create_agent_request",
        requestId: "req-n4",
        workspaceId: "ws-1",
        config: { provider: "codex", cwd },
        attachedNodeIds: opts.attachedNodeIds,
        labels: {},
      },
      source,
    );
    const failed =
      messages.find((m) => m.type === "status" && m.payload.status === "agent_create_failed") ??
      findByType(messages, "rpc_error");
    return { createAgent, failed };
  };

  for (const denied of [
    { principalId: "owner", clientType: "cli" as const, credential: "local" as const },
    { principalId: "owner", clientType: "cli" as const, credential: "password" as const },
    { principalId: "owner", clientType: "mcp" as const, credential: "password" as const },
    { principalId: "owner", clientType: "hub" as const, credential: "password" as const },
    { principalId: "owner", clientType: "browser" as const, credential: "open" as const },
    { principalId: "owner", clientType: "browser" as const, credential: "plugin" as const },
    {
      principalId: "service:svc_1",
      clientType: "browser" as const,
      credential: "service" as const,
    },
    {
      principalId: "owner",
      clientType: "browser" as const,
      credential: "password" as const,
      routed: true,
    },
    {
      principalId: "owner",
      clientType: "browser" as const,
      credential: "password" as const,
      hostLinked: true,
    },
  ]) {
    const res = await attempt({ ...denied, attachedNodeIds: ["node_m5"] });
    expect(res.failed, JSON.stringify(denied)).toBeDefined();
    expect(res.createAgent, JSON.stringify(denied)).not.toHaveBeenCalled();
  }

  // An empty list only narrows, so any caller may send it.
  const empty = await attempt({
    principalId: "owner",
    clientType: "cli",
    credential: "local",
    attachedNodeIds: [],
  });
  expect(empty.failed).toBeUndefined();
  expect(empty.createAgent).toHaveBeenCalledWith(
    expect.objectContaining({ attachedNodeIds: [] }),
    undefined,
    expect.anything(),
  );

  const owner = await attempt({
    principalId: "owner",
    clientType: "browser",
    credential: "password",
    attachedNodeIds: ["node_m5"],
  });
  expect(owner.failed).toBeUndefined();
  expect(owner.createAgent).toHaveBeenCalledWith(
    expect.objectContaining({ attachedNodeIds: ["node_m5"] }),
    undefined,
    expect.anything(),
  );
});

test("resume_agent_request and refresh_agent_request refuse to unarchive a thread in an archived workspace for modern clients", async () => {
  const dir = mkdtempSync(join(tmpdir(), "session-archived-ws-unarchive-"));
  const logger = pino({ level: "silent" });
  const storage = new AgentStorage(join(dir, "agents"), logger);
  try {
    await storage.initialize();
    const archivedWorkspace = {
      ...createPersistedWorkspaceRecord({
        workspaceId: "wks_archived",
        projectId: "prj_1",
        cwd: dir,
        kind: "directory",
        displayName: "Archived",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      }),
      archivedAt: "2026-12-02T00:00:00.000Z",
    };
    const originalArchivedAt = "2026-12-02T00:00:00.000Z";
    await storage.upsert({
      id: "agent-archived-ws",
      provider: "codex",
      cwd: dir,
      workspaceId: archivedWorkspace.workspaceId,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-02T00:00:00.000Z",
      lastActivityAt: "2026-12-02T00:00:00.000Z",
      lastUserMessageAt: null,
      title: "Archived thread",
      labels: {},
      lastStatus: "closed",
      lastModeId: null,
      config: null,
      runtimeInfo: { provider: "codex", sessionId: "sess-archived-1" },
      persistence: { provider: "codex", sessionId: "sess-archived-1" },
      archivedAt: originalArchivedAt,
    });
    const manager = new AgentManager({
      registry: storage,
      logger,
      workspaceLookup: async (workspaceId) =>
        workspaceId === archivedWorkspace.workspaceId ? archivedWorkspace : null,
    });
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      paseoHome: dir,
      agentManager: {
        getAgent: (id: string) => manager.getAgent(id),
        unarchiveSnapshot: (
          id: string,
          updates?: Parameters<AgentManager["unarchiveSnapshot"]>[1],
        ) => manager.unarchiveSnapshot(id, updates),
        notifyAgentState: (id: string) => manager.notifyAgentState(id),
      },
      agentStorage: {
        get: (id: string) => storage.get(id),
        list: () => storage.list(),
        listByProviderSession: (provider: string, sessionId: string) =>
          storage.listByProviderSession(provider, sessionId),
      },
      workspaceRegistry: {
        get: vi.fn(async (workspaceId: string) =>
          workspaceId === archivedWorkspace.workspaceId ? archivedWorkspace : null,
        ),
        list: vi.fn(async () => [archivedWorkspace]),
      },
      appVersion: "0.2.0",
    });

    await session.handleMessage({
      type: "resume_agent_request",
      handle: { provider: "codex", sessionId: "sess-archived-1" },
      requestId: "req-resume-archived-ws",
    });
    expect(findByType(messages, "rpc_error")).toMatchObject({
      type: "rpc_error",
      payload: {
        requestId: "req-resume-archived-ws",
        code: "agent_workspace_archived",
      },
    });
    expect((await storage.get("agent-archived-ws"))?.archivedAt).toBe(originalArchivedAt);

    messages.length = 0;
    await session.handleMessage({
      type: "refresh_agent_request",
      agentId: "agent-archived-ws",
      requestId: "req-refresh-archived-ws",
    });
    expect(findByType(messages, "rpc_error")).toMatchObject({
      type: "rpc_error",
      payload: {
        requestId: "req-refresh-archived-ws",
        code: "agent_workspace_archived",
      },
    });
    expect((await storage.get("agent-archived-ws"))?.archivedAt).toBe(originalArchivedAt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A managed installation's layout, with a coordinator record naming its environments. */
function managedInstallation(environments: Array<{ kind: string }> | null): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "paseo-folder-import-")));
  const paseoHome = join(root, "state", "host");
  mkdirSync(paseoHome, { recursive: true });
  if (environments) {
    writeFileSync(join(root, "coordinator.json"), JSON.stringify({ public: { environments } }));
  }
  return paseoHome;
}

test("only the owner's own app may name a folder from outside Vorteo, bring it in, lift a hold, or see, stop and answer for a graph run", async () => {
  const messages: SessionOutboundMessage[] = [];
  const paseoHome = managedInstallation([{ kind: "host" }]);
  const stopRun = vi.fn(async () => ({ kind: "stopping" as const }));
  const listRuns = vi.fn(async () => ({ runs: [], truncated: false }));
  const answerQuestion = vi.fn(async () => []);
  const runQuestion = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
  const heard: object[] = [];
  const session = createSessionForTest({
    messages,
    sendToSource: (source, message) => {
      messages.push(message);
      if (message.type === "graph.run.changed") heard.push(source);
    },
    principalId: "owner",
    clientType: "browser",
    paseoHome,
    graphRuns: {
      stopRun,
      showRun: async () => null,
      listRuns,
    },
    agentManager: {
      answerQuestion,
      readQuestions: async () => [{ id: runQuestion, askedBy: "daemon:run:run-1:step" }],
    },
  });
  const ownerApp = {};
  const commandLine = {};
  for (const source of [ownerApp, commandLine]) session.updateClientCapabilities(null, source);
  session.setSourceCredential(ownerApp, "password");
  session.setSourceCredential(commandLine, "local");
  const codeOf = (type: string) => {
    const reply = messages.find((message) => message.type === type);
    return reply && "payload" in reply ? (reply.payload as { code?: unknown }).code : undefined;
  };
  const send = async (source: object, msg: SessionInboundMessage) => {
    messages.length = 0;
    await session.handleMessage(msg, source);
  };
  const find = {
    type: "agent.import.host_source.find_conversations.request",
    requestId: "find",
    folder: "not/absolute",
  } as const;
  const bringIn = {
    type: "agent.import.host_source.import_conversations.request",
    requestId: "import",
    listingId: "unknown-listing",
    dryRun: true,
    conversationIds: [],
    destinations: [],
  } as const;
  const lift = {
    type: "agent.import.lift_hold.request",
    requestId: "lift",
    agentId: "agent-1",
    acknowledged: true,
  } as const;
  const stop = { type: "graph.run.stop.request", requestId: "stop", runId: "run-1" } as const;
  const list = { type: "graph.run.list.request", requestId: "list" } as const;
  const answer = {
    type: "agent.questions.answer.request",
    requestId: "answer",
    agentId: "agent-1",
    questionId: runQuestion,
    answer: "Stop the run",
  } as const;

  await send(commandLine, find);
  expect(codeOf("agent.import.host_source.find_conversations.response")).toBe("owner_only");
  await send(commandLine, bringIn);
  expect(codeOf("agent.import.host_source.import_conversations.response")).toBe("owner_only");
  await send(commandLine, lift);
  expect(codeOf("agent.import.lift_hold.response")).toBe("owner_only");
  await send(commandLine, stop);
  expect(codeOf("graph.run.stop.response")).toBe("owner_only");
  // An answer can stop a run too, so it takes the same connection, although both call themselves a
  // browser. What a run did is not told to the other one either.
  await send(commandLine, answer);
  await send(commandLine, list);
  expect([stopRun, answerQuestion, listRuns].flatMap(({ mock }) => mock.calls)).toEqual([]);

  // The owner's app gets past the check, to the folder's own rules and the listing's.
  await send(ownerApp, find);
  expect(codeOf("agent.import.host_source.find_conversations.response")).toBe("not_absolute");
  await send(ownerApp, bringIn);
  expect(codeOf("agent.import.host_source.import_conversations.response")).toBe("listing_expired");
  await send(ownerApp, stop);
  expect(codeOf("graph.run.stop.response")).toBeNull();
  // The record says who stopped it.
  expect(stopRun).toHaveBeenCalledExactlyOnceWith("run-1", { kind: "owner" });
  await send(ownerApp, answer);
  expect(answerQuestion).toHaveBeenCalledOnce();
  await send(ownerApp, list);
  expect(listRuns).toHaveBeenCalledOnce();
  // Both ask to hear of changes; only the owner's app is told.
  for (const source of [commandLine, ownerApp])
    await send(source, {
      type: "session.events.set_subscription.request",
      requestId: "follow",
      events: ["graph.run.changed"],
    });
  session.emitServerMessage({
    type: "graph.run.changed",
    payload: { run: { runId: "run-1", state: "working" } },
  });
  expect(heard).toHaveLength(1);
  expect(heard[0]).toBe(ownerApp);

  // The command-line tool is not the owner's app, even holding the daemon password.
  const cliMessages: SessionOutboundMessage[] = [];
  const cli = createSessionForTest({
    messages: cliMessages,
    principalId: "owner",
    clientType: "cli",
    paseoHome,
  });
  const cliWithPassword = {};
  cli.updateClientCapabilities(null, cliWithPassword);
  cli.setSourceCredential(cliWithPassword, "password");
  await cli.handleMessage(find, cliWithPassword);
  const cliReply = cliMessages.find(
    (message) => message.type === "agent.import.host_source.find_conversations.response",
  );
  expect(cliReply && "payload" in cliReply ? cliReply.payload.code : undefined).toBe("owner_only");

  // Nor is a routed connection, even the owner's browser on the password.
  const routedApp = {};
  session.updateClientCapabilities(null, routedApp);
  session.setSourceCredential(routedApp, "password");
  session.setSourceRouted(routedApp, true);
  await send(routedApp, find);
  expect(codeOf("agent.import.host_source.find_conversations.response")).toBe("owner_only");
  await send(routedApp, stop);
  expect(codeOf("graph.run.stop.response")).toBe("owner_only");
  expect(stopRun).toHaveBeenCalledOnce();

  // Desktop-managed spawn credential and passwordless direct-local owner apps can view/stop
  // graph runs and settle run questions, while still refusing disk local-credential, remote/proxied
  // passwordless sockets, CLI/MCP, routed/host-linked sockets, and never loosening non-graph gates.
  const desktopLocal = {};
  const openLocal = {};
  const openRemote = {};
  const desktopRemote = {};
  const localDiskDirect = {};
  for (const source of [desktopLocal, openLocal, openRemote, desktopRemote, localDiskDirect]) {
    session.updateClientCapabilities(null, source);
  }
  session.setSourceCredential(desktopLocal, "desktop");
  session.setSourceDirectLocal(desktopLocal, true);
  session.setSourceCredential(openLocal, "open");
  session.setSourceDirectLocal(openLocal, true);
  session.setSourceCredential(openRemote, "open");
  session.setSourceDirectLocal(openRemote, false);
  session.setSourceCredential(desktopRemote, "desktop");
  session.setSourceDirectLocal(desktopRemote, false);
  session.setSourceCredential(localDiskDirect, "local");
  session.setSourceDirectLocal(localDiskDirect, true);

  for (const allowed of [desktopLocal, openLocal]) {
    expect(session.canUseGraphRuns(allowed)).toBe(true);
    // Password-only non-graph owner gates remain strictly password-only.
    expect(session.canMutateExecutionNodes(allowed)).toBe(false);
    expect(session.canUseWorktreeStorage(allowed)).toBe(false);
    await send(allowed, find);
    expect(codeOf("agent.import.host_source.find_conversations.response")).toBe("owner_only");
    await send(allowed, stop);
    expect(codeOf("graph.run.stop.response")).toBeNull();
    await send(allowed, answer);
    await send(allowed, list);
  }
  expect(stopRun).toHaveBeenCalledTimes(3);
  expect(answerQuestion).toHaveBeenCalledTimes(3);
  expect(listRuns).toHaveBeenCalledTimes(3);

  for (const refused of [openRemote, desktopRemote, localDiskDirect]) {
    expect(session.canUseGraphRuns(refused)).toBe(false);
    await send(refused, stop);
    expect(codeOf("graph.run.stop.response")).toBe("owner_only");
    await send(refused, list);
    await send(refused, answer);
  }
  expect(stopRun).toHaveBeenCalledTimes(3);
  expect(answerQuestion).toHaveBeenCalledTimes(3);
  expect(listRuns).toHaveBeenCalledTimes(3);

  // A CLI client on a passwordless direct-local socket is still refused.
  const localCli = {};
  cli.updateClientCapabilities(null, localCli);
  cli.setSourceCredential(localCli, "open");
  cli.setSourceDirectLocal(localCli, true);
  expect(cli.canUseGraphRuns(localCli)).toBe(false);

  // End-to-end admission -> session check: on a passwordless daemon, a client presenting an
  // on-disk localCredential classifies as "local" and is refused graph runs even on direct local,
  // whereas an unauthenticated browser classifies as "open" and is admitted on direct local.
  const { resolveSessionAdmission } = await import("./session-admission-auth.js");
  const diskAdmitted = await resolveSessionAdmission({
    credential: { kind: "localCredential", token: "disk-token" },
    passwordHash: undefined,
    localCredential: "disk-token",
    directLocal: true,
  });
  expect(diskAdmitted.admission?.credential).toBe("local");
  const diskSource = {};
  session.updateClientCapabilities(null, diskSource);
  session.setSourceCredential(diskSource, diskAdmitted.admission?.credential);
  session.setSourceDirectLocal(diskSource, true);
  expect(session.canUseGraphRuns(diskSource)).toBe(false);

  const openAdmitted = await resolveSessionAdmission({
    credential: undefined,
    passwordHash: undefined,
    localCredential: "disk-token",
    directLocal: true,
  });
  expect(openAdmitted.admission?.credential).toBe("open");
  const openSource = {};
  session.updateClientCapabilities(null, openSource);
  session.setSourceCredential(openSource, openAdmitted.admission?.credential);
  session.setSourceDirectLocal(openSource, true);
  expect(session.canUseGraphRuns(openSource)).toBe(true);
});

test("only the owner's own app may use saved graphs and practice mode, or hear of a change", async () => {
  const targetedMessages: Array<{ source: object; message: SessionOutboundMessage }> = [];
  const paseoHome = managedInstallation([{ kind: "host" }]);
  const graphs = createGraphStore({ home: paseoHome, actions: new Set() });
  const practicing = { projectId: "p", repository: "a/b", state: "practice" };
  const setPractice = vi.fn(async ({ expected }: { expected?: object | null }) =>
    expected === null
      ? { kind: "changed" as const, reason: "Changed.", project: practicing }
      : { kind: "refused" as const, reason: "No." },
  );
  const session = createSessionForTest({
    targetedMessages,
    principalId: "owner",
    clientType: "browser",
    paseoHome,
    savedGraphs: { graphs, graphStatistics: async () => countRuns(null).total() },
    graphPractice: {
      show: async () => [{ projectId: "p", repository: "a/b", state: "off" }],
      set: setPractice,
    },
  });
  // Both call themselves a browser. Only the first signed in with the daemon password.
  const ownerApp = {};
  const localProgram = {};
  for (const source of [ownerApp, localProgram]) session.updateClientCapabilities(null, source);
  session.setSourceCredential(ownerApp, "password");
  session.setSourceCredential(localProgram, "local");
  const ask = async (source: object, msg: SessionInboundMessage) => {
    targetedMessages.length = 0;
    await session.handleMessage(msg, source);
    expect(targetedMessages).toHaveLength(1);
    expect(targetedMessages[0].source).toBe(source);
    return (targetedMessages[0].message as { payload: unknown }).payload;
  };

  const graphId = "ship";
  const step = { kind: "step", name: "Build", doer: { by: "you" } };
  const draft = { format: 1, id: graphId, name: "Ship", spendingLimitTokens: null, items: [step] };
  const save = { type: "graph.save.request", requestId: "save", draft, basedOn: null } as const;
  const requests = [
    save,
    { type: "graph.list.request", requestId: "list" },
    { type: "graph.get.request", requestId: "get", graphId },
    { type: "graph.check.request", requestId: "check", draft },
    { type: "graph.get_statistics.request", requestId: "statistics", graphId },
    { type: "graph.practice.get.request", requestId: "practice", graphId },
  ] as const;
  const practice = {
    type: "graph.practice.set.request",
    requestId: "set",
    projectId: "p",
    graphId,
    mode: "live",
  } as const;
  for (const request of [...requests, practice]) {
    expect(await ask(localProgram, request)).toMatchObject({ code: "owner_only" });
  }
  expect(await graphs.ids()).toEqual([]);
  expect(setPractice).not.toHaveBeenCalled();
  expect(await ask(ownerApp, practice)).toMatchObject({ project: null, code: "refused" });
  const sent = SessionInboundMessageSchema.parse({ ...practice, expected: null });
  expect(await ask(ownerApp, sent)).toMatchObject({ project: practicing, code: "changed" });
  for (const request of requests) {
    expect(await ask(ownerApp, request)).toMatchObject({ code: null, error: null });
  }

  // Version 1 exists now, so the same draft was not started from the newest.
  expect(await ask(ownerApp, save)).toMatchObject({ code: "newer_version", newestVersion: 1 });
  expect(await ask(ownerApp, { ...save, basedOn: 7 })).toMatchObject({ code: "refused" });
  const unfinished = { ...draft, items: [{ ...step, name: "" }] };
  expect(await ask(ownerApp, { ...save, basedOn: 1, draft: unfinished })).toMatchObject({
    code: "problems",
    graph: null,
    problems: [{ place: "0", field: "name", rule: "format" }],
  });

  const follow = {
    type: "session.events.set_subscription.request",
    requestId: "follow",
    events: ["graph.changed", "graph.practice.changed"],
  } as const;
  await ask(localProgram, follow);
  await ask(ownerApp, follow);
  targetedMessages.length = 0;
  session.emitServerMessage({ type: "graph.changed", payload: { graph: { graphId, version: 2 } } });
  session.emitServerMessage({ type: "graph.practice.changed", payload: { projectId: "p" } });
  expect(targetedMessages.map(({ source }) => source === ownerApp)).toEqual([true, true]);
});

test("only the owner's own app may inspect or manually delete worktree storage", async () => {
  const targetedMessages: Array<{ source: object; message: SessionOutboundMessage }> = [];
  const report = vi.fn(async () => ({
    madeAt: "2026-12-27T00:00:00.000Z",
    idleDays: 7,
    stoppedEarly: false,
    worktrees: [],
    notLookedAt: [],
    unreadableRepositories: [],
    damagedThreadRecords: 0,
    sizes: null,
    savedFiles: null,
  }));
  const removeSelected = vi.fn(async ({ paths }: { paths: readonly string[] }) => ({
    kind: "done" as const,
    results: paths.map((path) => ({ path, removed: true, keptBecause: null, reason: null })),
  }));
  const session = createSessionForTest({
    targetedMessages,
    principalId: "owner",
    clientType: "browser",
    worktreeStorage: { report, removeSelected },
  });
  const ownerApp = {};
  const localProgram = {};
  for (const source of [ownerApp, localProgram]) session.updateClientCapabilities(null, source);
  session.setSourceCredential(ownerApp, "password");
  session.setSourceCredential(localProgram, "local");
  const ask = async (source: object, msg: SessionInboundMessage) => {
    targetedMessages.length = 0;
    await session.handleMessage(msg, source);
    expect(targetedMessages).toHaveLength(1);
    expect(targetedMessages[0].source).toBe(source);
    return (targetedMessages[0].message as { payload: unknown }).payload;
  };

  const reportReq = SessionInboundMessageSchema.parse({
    type: "worktree.storage.report.request",
    requestId: "r-1",
    measure: false,
    idleDays: 7,
  });
  const removeReq = SessionInboundMessageSchema.parse({
    type: "worktree.storage.remove.request",
    requestId: "r-2",
    paths: ["/tmp/wt-a"],
    idleDays: 7,
    acknowledged: true,
  });
  const unconfirmedRemoveReq = SessionInboundMessageSchema.parse({
    type: "worktree.storage.remove.request",
    requestId: "r-3",
    paths: ["/tmp/wt-a"],
    idleDays: 7,
    acknowledged: false,
  });

  expect(await ask(localProgram, reportReq)).toMatchObject({ code: "owner_only", report: null });
  expect(await ask(localProgram, removeReq)).toMatchObject({ code: "owner_only", results: [] });
  expect(await ask(localProgram, unconfirmedRemoveReq)).toMatchObject({
    code: "owner_only",
    results: [],
  });
  expect(report).not.toHaveBeenCalled();
  expect(removeSelected).not.toHaveBeenCalled();

  expect(await ask(ownerApp, reportReq)).toMatchObject({ code: null, error: null });
  expect(await ask(ownerApp, unconfirmedRemoveReq)).toMatchObject({
    code: "refused",
    results: [],
  });
  expect(removeSelected).not.toHaveBeenCalled();

  expect(await ask(ownerApp, removeReq)).toMatchObject({
    code: null,
    error: null,
    results: [{ path: "/tmp/wt-a", removed: true, keptBecause: null, reason: null }],
  });
  expect(report).toHaveBeenCalledOnce();
  expect(removeSelected).toHaveBeenCalledOnce();
});

test("only the owner's own app may turn a thread's delete check off", async () => {
  const request = {
    type: "agent.delete_check.set.request",
    requestId: "delete-check",
    agentId: "agent-1",
    off: true,
    acknowledged: true,
  } as const;
  const send = async (
    connection: {
      clientType?: "browser" | "mobile" | "cli";
      principalId?: string;
      credential?: "password" | "local";
      routed?: boolean;
    },
    msg: SessionInboundMessage = request,
  ) => {
    const messages: SessionOutboundMessage[] = [];
    const setDeleteCheck = vi.fn(async () => {});
    const session = createSessionForTest({
      messages,
      principalId: connection.principalId ?? "owner",
      clientType: connection.clientType ?? "browser",
      agentManager: {
        setDeleteCheck,
        getAgent: () => ({ id: "agent-1" }),
        needsTimelineHydration: () => false,
        waitForAgentClose: async () => {},
      },
      agentStorage: { get: async () => null },
    });
    const source = {};
    session.updateClientCapabilities(null, source);
    if (connection.credential) session.setSourceCredential(source, connection.credential);
    if (connection.routed) session.setSourceRouted(source, true);
    await session.handleMessage(msg, source);
    const reply = messages.find(({ type }) => type === "agent.delete_check.set.response");
    return {
      code: reply && "payload" in reply ? (reply.payload as { code?: unknown }).code : undefined,
      set: setDeleteCheck.mock.calls,
    };
  };

  // Every way an agent, a script or another computer reaches the daemon.
  for (const connection of [
    { credential: "local" },
    { clientType: "cli", credential: "local" },
    { clientType: "cli", credential: "password" },
    { credential: "password", routed: true },
    { credential: "password", principalId: "service:worker" },
    {},
  ] as const) {
    for (const off of [true, false]) {
      const refused = await send(connection, { ...request, off });
      expect(refused.set, JSON.stringify(connection)).toEqual([]);
      expect(refused.code, JSON.stringify(connection)).not.toBeNull();
    }
  }

  const { acknowledged: _, ...unconfirmed } = request;
  expect(await send({ credential: "password" }, unconfirmed)).toEqual({
    code: "needs_acknowledgement",
    set: [],
  });
  expect(await send({ credential: "password" })).toEqual({
    code: null,
    set: [["agent-1", { off: true }]],
  });
});

test("folder import refuses an installation it cannot read, or one with a Dev container", async () => {
  const rows = [
    {
      name: "a Dev container",
      paseoHome: managedInstallation([{ kind: "host" }, { kind: "container" }]),
      code: "dev_container_present",
    },
    {
      name: "no coordinator record",
      paseoHome: managedInstallation(null),
      code: "installation_unknown",
    },
    {
      name: "state outside a managed layout",
      paseoHome: "/tmp/paseo-home",
      code: "installation_unknown",
    },
  ];
  for (const row of rows) {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      principalId: "owner",
      clientType: "browser",
      paseoHome: row.paseoHome,
    });
    const ownerApp = {};
    session.updateClientCapabilities(null, ownerApp);
    session.setSourceCredential(ownerApp, "password");
    await session.handleMessage(
      {
        type: "agent.import.host_source.find_conversations.request",
        requestId: "find",
        folder: "/anywhere",
      },
      ownerApp,
    );
    const reply = messages.find(
      (message) => message.type === "agent.import.host_source.find_conversations.response",
    );
    expect({
      name: row.name,
      code: reply && "payload" in reply ? (reply.payload as { code?: unknown }).code : null,
    }).toEqual({
      name: row.name,
      code: row.code,
    });
  }
});

// Eligibility is checked when the folder is listed and again when the listing is
// used, so an installation that gains a Dev container, or whose record becomes unreadable, after
// the listing refuses both the dry run and the real import before anything is planned or copied.
test("folder import checks the installation again when a listing is used", async () => {
  const rows = [
    {
      name: "a Dev container added",
      environments: [{ kind: "host" }, { kind: "container" }],
      code: "dev_container_present",
    },
    { name: "record removed", environments: null, code: "installation_unknown" },
  ];
  for (const row of rows) {
    for (const dryRun of [true, false]) {
      const paseoHome = managedInstallation([{ kind: "host" }]);
      const messages: SessionOutboundMessage[] = [];
      const session = createSessionForTest({
        messages,
        principalId: "owner",
        clientType: "browser",
        paseoHome,
      });
      const ownerApp = {};
      session.updateClientCapabilities(null, ownerApp);
      session.setSourceCredential(ownerApp, "password");
      // A listing made while the installation was eligible.
      (session as unknown as { folderListings: Map<string, unknown> }).folderListings.set(
        "listing-1",
        {
          listingId: "listing-1",
          createdAt: Date.now(),
          conversations: [],
          projects: [],
          accounts: [],
          skipped: {},
          notShown: 0,
          stopped: null,
          signInFiles: false,
          source: { projects: {}, place: "/nowhere", listed: new Map() },
        },
      );
      const record = join(dirname(dirname(paseoHome)), "coordinator.json");
      if (row.environments) {
        writeFileSync(record, JSON.stringify({ public: { environments: row.environments } }));
      } else {
        rmSync(record);
      }
      await session.handleMessage(
        {
          type: "agent.import.host_source.import_conversations.request",
          requestId: "import",
          listingId: "listing-1",
          dryRun,
          conversationIds: [],
          destinations: [],
        },
        ownerApp,
      );
      const reply = messages.find(
        (message) => message.type === "agent.import.host_source.import_conversations.response",
      );
      expect({
        name: row.name,
        dryRun,
        code: reply && "payload" in reply ? (reply.payload as { code?: unknown }).code : null,
      }).toEqual({ name: row.name, dryRun, code: row.code });
    }
  }
});

test("a held thread takes messages, queued messages, goals, answers, schedules and account switches only from the owner's own app", async () => {
  const held = {
    id: "agent-held",
    provider: "claude",
    cwd: "/tmp",
    internal: false,
    labels: {},
    config: {
      modeId: "default",
      importHold: { since: "2026-12-10T00:00:00.000Z", modeId: "default" },
    },
  };
  const messages: SessionOutboundMessage[] = [];
  const session = createSessionForTest({
    messages,
    principalId: "owner",
    clientType: "browser",
    agentManager: {
      getAgent: vi.fn(() => undefined),
      getRetiredInternalAgent: vi.fn(() => undefined),
      runAsOwnerApp: vi.fn((_agentId: string, work: () => unknown) => work()),
      noteOwnerQueuedMessage: vi.fn(),
    },
    agentStorage: { get: vi.fn().mockResolvedValue(held), list: vi.fn().mockResolvedValue([held]) },
    // A schedule that already prompts the held thread.
    scheduleService: {
      inspect: vi.fn().mockResolvedValue({ target: { type: "agent", agentId: "agent-held" } }),
    },
  });
  const ownerApp = {};
  const commandLine = {};
  for (const source of [ownerApp, commandLine]) session.updateClientCapabilities(null, source);
  session.setSourceCredential(ownerApp, "password");
  session.setSourceCredential(commandLine, "local");
  const heldRefusal = () =>
    messages.find(
      (message) =>
        message.type === "rpc_error" &&
        (message.payload as { code?: unknown }).code === "import_held",
    );
  const requests = [
    {
      type: "send_agent_message_request",
      requestId: "send",
      agentId: "agent-held",
      text: "Go on.",
    },
    {
      type: "send_agent_message_request",
      requestId: "send-agent",
      agentId: "agent-held",
      text: "Go on.",
      origin: "agent",
      sourceAgentId: "agent-other",
    },
    {
      type: "agent.goal.set.request",
      requestId: "goal",
      agentId: "agent-held",
      objective: "Do more.",
    },
    {
      type: "agent.questions.answer.request",
      requestId: "answer",
      agentId: "agent-held",
      questionId: "00000000-0000-4000-8000-000000000001",
      answer: "Yes, go ahead.",
    },
    {
      type: "schedule/create",
      requestId: "schedule",
      prompt: "Go on.",
      cadence: { type: "every", everyMs: 60_000 },
      target: { type: "self", agentId: "agent-held" },
    },
    { type: "schedule/update", requestId: "schedule-edit", scheduleId: "s-1", prompt: "Go on." },
    { type: "schedule/run-once", requestId: "schedule-run", scheduleId: "s-1" },
    { type: "schedule/resume", requestId: "schedule-resume", scheduleId: "s-1" },
    // Moving it to another account would send the owner's next message to a service he did not pick.
    {
      type: "agent.profile.switch.request",
      requestId: "switch",
      agentId: "agent-held",
      provider: "claude-gateway",
      reason: "manual",
    },
    // Neither starts a turn, but each changes the held conversation, so only the owner may.
    {
      type: "agent.rewind.request",
      requestId: "rewind",
      agentId: "agent-held",
      messageId: "message-1",
      mode: "conversation",
    },
    {
      type: "agent.native_session.continue_in_copy.request",
      requestId: "copy",
      agentId: "agent-held",
      expectedSessionId: "session-1",
    },
  ] as unknown as SessionInboundMessage[];
  for (const request of requests) {
    messages.length = 0;
    await session.handleMessage(request, commandLine);
    expect({ request: request.type, refused: Boolean(heldRefusal()) }).toEqual({
      request: request.type,
      refused: true,
    });
  }
  // An agent's message stays refused on the owner's own connection too.
  messages.length = 0;
  await session.handleMessage(requests[1]!, ownerApp);
  expect(Boolean(heldRefusal())).toBe(true);
  // The owner's own app is not refused by the hold.
  messages.length = 0;
  await session.handleMessage(requests[0]!, ownerApp);
  expect(heldRefusal()).toBeUndefined();
});

test.each(["hold_edit", "failed edit", "delete", "successful edit", "send now"] as const)(
  "held queue authorization follows a saved owner message: %s",
  async (action) => {
    const home = mkdtempSync(join(tmpdir(), "held-queue-owner-"));
    const logger = pino({ level: "silent" });
    const storage = new AgentStorage(join(home, "agents"), logger);
    const manager = new AgentManager({
      clients: createTestAgentClients(),
      registry: storage,
      logger,
    });
    const messageQueue = new MessageQueueService(
      new MessageQueueStore(join(home, "queue")),
      new QueueAttachmentStore(home),
    );
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      paseoHome: home,
      messages,
      principalId: "owner",
      clientType: "browser",
      agentManager: {
        getAgent: manager.getAgent.bind(manager),
        runAsOwnerApp: manager.runAsOwnerApp.bind(manager),
        noteOwnerQueuedMessage: manager.noteOwnerQueuedMessage.bind(manager),
        forgetOwnerQueuedMessage: manager.forgetOwnerQueuedMessage.bind(manager),
      },
      agentStorage: { get: storage.get.bind(storage), list: storage.list.bind(storage) },
      messageQueue,
    });
    const ownerApp = {};
    session.updateClientCapabilities(null, ownerApp);
    session.setSourceCredential(ownerApp, "password");

    try {
      const agent = await manager.createAgent(
        {
          provider: "claude",
          cwd: home,
          modeId: "default",
          importHold: { since: "2026-12-10T00:00:00.000Z", modeId: "default" },
        },
        undefined,
        { workspaceId: undefined },
      );
      const mutate = (operation: QueueOperation) =>
        session.handleMessage(
          {
            type: "agent.queue.mutate.request",
            requestId: operation.operationId,
            agentId: agent.id,
            operation,
          },
          ownerApp,
        );
      if (action === "delete") {
        await mutate({
          kind: "enqueue",
          operationId: "owner-enqueue",
          messageId: "owner-message",
          text: "Owner text",
          attachments: [],
        });
      } else {
        await messageQueue.queueHostedSessionContinuation(agent.id, "test");
      }
      const [item] = (await messageQueue.read(agent.id)).items;
      if (!item) throw new Error("Expected a queued message");

      const target = {
        operationId: "owner-action",
        messageId: item.id,
        expectedRevision: item.revision,
      };
      if (action === "hold_edit") {
        await mutate({ kind: "hold_edit", ...target, holderId: "owner-editor" });
      } else if (action === "failed edit" || action === "successful edit") {
        const expectedRevision = action === "failed edit" ? item.revision + 1 : item.revision;
        await mutate({
          kind: "edit",
          ...target,
          expectedRevision,
          text: "New text",
          attachments: [],
        });
      } else if (action === "send now") {
        await mutate({ kind: "send_now", ...target, expectedTurnId: null });
      } else {
        await mutate({ kind: "delete", ...target });
        expect((await messageQueue.read(agent.id)).items).toEqual([]);
      }
      const response = messages.find(
        (message) =>
          message.type === "agent.queue.mutate.response" &&
          message.payload.requestId === "owner-action",
      );
      expect(response?.payload).toMatchObject({
        error: action === "failed edit" ? expect.any(Object) : null,
      });
      if (action === "successful edit" || action === "send now") {
        const [edited] = (await messageQueue.read(agent.id)).items;
        if (!edited) throw new Error("Expected the owner's message");
        if (action === "successful edit") expect(edited.text).toBe("New text");
        await manager.runAgent(agent.id, edited.text, { queuedMessage: edited });
      } else {
        await expect(
          manager.runAgent(agent.id, item.text, { queuedMessage: item }),
        ).rejects.toThrow(ImportHoldError);
      }
    } finally {
      messageQueue.close();
      await session.cleanup();
      await manager.flush();
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test("only the owner's app can open the queue to agent review, and only its messages are reviewable", async () => {
  const home = mkdtempSync(join(tmpdir(), "queue-review-owner-"));
  const logger = pino({ level: "silent" });
  const storage = new AgentStorage(join(home, "agents"), logger);
  const manager = new AgentManager({
    clients: createTestAgentClients(),
    registry: storage,
    logger,
  });
  const messageQueue = new MessageQueueService(
    new MessageQueueStore(join(home, "queue")),
    new QueueAttachmentStore(home),
  );
  const messages: SessionOutboundMessage[] = [];
  const session = createSessionForTest({
    paseoHome: home,
    messages,
    principalId: "owner",
    clientType: "browser",
    agentManager: {
      getAgent: manager.getAgent.bind(manager),
      runAsOwnerApp: manager.runAsOwnerApp.bind(manager),
      noteOwnerQueuedMessage: manager.noteOwnerQueuedMessage.bind(manager),
      forgetOwnerQueuedMessage: manager.forgetOwnerQueuedMessage.bind(manager),
      queueReviewScope: manager.queueReviewScope.bind(manager),
    },
    agentStorage: { get: storage.get.bind(storage), list: storage.list.bind(storage) },
    messageQueue,
  });
  const ownerApp = {};
  const commandLine = {};
  for (const source of [ownerApp, commandLine]) session.updateClientCapabilities(null, source);
  session.setSourceCredential(ownerApp, "password");
  session.setSourceCredential(commandLine, "local");
  try {
    const agent = await manager.createAgent(
      { provider: "claude", cwd: home, modeId: "default" },
      undefined,
      { workspaceId: undefined },
    );
    const mutate = async (operation: QueueOperation, source: object) => {
      await session.handleMessage(
        {
          type: "agent.queue.mutate.request",
          requestId: operation.operationId,
          agentId: agent.id,
          operation,
        },
        source,
      );
      const response = messages.find(
        (message) =>
          message.type === "agent.queue.mutate.response" &&
          message.payload.requestId === operation.operationId,
      );
      if (!response) throw new Error("Expected a queue mutation response");
      return (response.payload as { error: { code: string } | null }).error?.code ?? null;
    };
    const enqueue = (id: string) => ({
      kind: "enqueue" as const,
      operationId: `add-${id}`,
      messageId: id,
      text: `From ${id}`,
      attachments: [],
    });
    expect(await mutate(enqueue("owner"), ownerApp)).toBeNull();
    expect(await mutate(enqueue("cli"), commandLine)).toBeNull();
    const revision = async () => (await messageQueue.read(agent.id)).revision;

    // Neither review nor a message's privacy can be changed from outside the owner's app.
    expect(
      await mutate(
        {
          kind: "set_review",
          operationId: "cli-review",
          enabled: true,
          expectedRevision: await revision(),
        },
        commandLine,
      ),
    ).toBe("delivery_conflict");
    expect((await messageQueue.read(agent.id)).review).toBeUndefined();
    expect(
      await mutate(
        {
          kind: "set_review",
          operationId: "owner-review",
          enabled: true,
          expectedRevision: await revision(),
        },
        ownerApp,
      ),
    ).toBeNull();
    const setPrivate = (operationId: string, hidden: boolean, expectedRevision = 0) => ({
      kind: "set_private" as const,
      operationId,
      messageId: "owner",
      expectedRevision,
      private: hidden,
    });
    expect(await mutate(setPrivate("cli-private", true), commandLine)).toBe("delivery_conflict");

    // Review is tied to the thread's account, and shows only what the owner's app queued.
    const snapshot = await messageQueue.read(agent.id);
    expect(snapshot.review).toMatchObject({ enabled: true, provider: "claude" });
    expect(snapshot.items.map((item) => [item.id, item.review?.composed === true])).toEqual([
      ["owner", true],
      ["cli", false],
    ]);
    const gate = { provider: "claude", turnId: "turn" };
    const review = await messageQueue.reviewQueue(agent.id, gate);
    expect(review.available && review.messages.map((message) => message.id)).toEqual(["owner"]);

    // Words another client puts in the owner's message are not the owner's: neither shown nor
    // taken. The owner's own edit keeps a message open to review.
    const edit = async (id: string, operationId: string) => ({
      kind: "edit" as const,
      operationId,
      messageId: id,
      expectedRevision:
        (await messageQueue.read(agent.id)).items.find((item) => item.id === id)?.revision ?? 0,
      text: `Changed by ${operationId}`,
      attachments: [],
    });
    const reviewed = async () => {
      const result = await messageQueue.reviewQueue(agent.id, gate);
      return result.available && result.messages.map((message) => message.excerpt);
    };
    expect(await mutate(await edit("owner", "owner-edit"), ownerApp)).toBeNull();
    expect(await reviewed()).toEqual(["Changed by owner-edit"]);
    expect(await mutate(enqueue("rewritten"), ownerApp)).toBeNull();
    expect(await reviewed()).toEqual(["Changed by owner-edit", "From rewritten"]);
    expect(await mutate(await edit("rewritten", "cli-edit"), commandLine)).toBeNull();
    expect(await reviewed()).toEqual(["Changed by owner-edit"]);
    await expect(
      messageQueue.pickup(agent.id, { messageId: "rewritten", reason: "Relevant", gate }),
    ).rejects.toMatchObject({ code: "delivery_conflict" });
    // An owner's later edit does not vouch for a message another client has rewritten.
    expect(await mutate(await edit("rewritten", "owner-later"), ownerApp)).toBeNull();
    expect(await reviewed()).toEqual(["Changed by owner-edit"]);
    expect(await mutate(setPrivate("owner-private", true, 1), ownerApp)).toBeNull();
    const after = await messageQueue.reviewQueue(agent.id, gate);
    expect(after.available && after.messages).toEqual([]);
  } finally {
    messageQueue.close();
    await session.cleanup();
    await manager.flush();
    rmSync(home, { recursive: true, force: true });
  }
});

// Deleting a queued answer clears the owner's saved answer, so it needs what answering needs.
test("only the owner's app can delete a queued answer", async () => {
  const home = mkdtempSync(join(tmpdir(), "queued-answer-delete-"));
  const messageQueue = new MessageQueueService(
    new MessageQueueStore(join(home, "queue")),
    new QueueAttachmentStore(home),
  );
  const questionId = "3f0c1c52-8a55-4a55-9b7e-6a0c0c6f2d11";
  try {
    await messageQueue.queueQuestionAnswer("asker", questionId, "Answer: Ship tomorrow");
    const [answer] = (await messageQueue.read("asker")).items;
    const attempt = async (clientType: "browser" | "cli") => {
      const messages: SessionOutboundMessage[] = [];
      const session = createSessionForTest({
        paseoHome: home,
        messages,
        principalId: "owner",
        clientType,
        agentManager: { forgetOwnerQueuedMessage: () => {} },
        agentStorage: { get: async () => ({ id: "asker" }) as never },
        messageQueue,
      });
      await session.handleMessage({
        type: "agent.queue.mutate.request",
        requestId: "delete",
        agentId: "asker",
        operation: {
          kind: "delete",
          operationId: `delete-${clientType}`,
          messageId: answer!.id,
          expectedRevision: answer!.revision,
        },
      });
      await session.cleanup();
      const response = findByType(messages, "agent.queue.mutate.response");
      return {
        refused: response?.payload.error?.code ?? null,
        left: (await messageQueue.read("asker")).items.length,
      };
    };
    expect(await attempt("cli")).toEqual({ refused: "delivery_conflict", left: 1 });
    expect(await attempt("browser")).toEqual({ refused: null, left: 0 });
  } finally {
    messageQueue.close();
    rmSync(home, { recursive: true, force: true });
  }
});

// Refuse by default: every request that can name a thread is classified
// for the hold, so a request added later without a decision fails here instead of reaching a held
// thread unchecked.
test("every request that names a thread is classified for the hold", () => {
  const namesThread = /agentId|agentIds|^target$|scheduleId/i;
  const classified = new Set<string>();
  for (const types of Object.values(HELD_REQUEST_CLASSES)) {
    for (const type of types) classified.add(type);
  }
  const unclassified: string[] = [];
  for (const option of SessionInboundMessageSchema.options) {
    const shape = (option as { shape?: Record<string, { value?: unknown }> }).shape;
    if (!shape) continue;
    const type = String(shape.type?.value);
    if (Object.keys(shape).some((key) => namesThread.test(key)) && !classified.has(type)) {
      unclassified.push(type);
    }
  }
  expect(unclassified).toEqual([]);
});

// A held thread's text was never checked, so nothing copies it into a thread the hold does not
// cover, and nothing but the owner's own app changes how it runs (C1-6, C1-14 to C1-16).
test("a held thread refuses a fork for everyone, and settings, naming and timeline writes for all but the owner's own app", async () => {
  const held = {
    id: "agent-held",
    provider: "claude",
    cwd: "/tmp",
    internal: false,
    labels: {},
    config: {
      modeId: "default",
      importHold: { since: "2026-12-10T00:00:00.000Z", modeId: "default" },
    },
  };
  const messages: SessionOutboundMessage[] = [];
  const session = createSessionForTest({
    messages,
    principalId: "owner",
    clientType: "browser",
    agentManager: {
      getAgent: vi.fn(() => undefined),
      getRetiredInternalAgent: vi.fn(() => undefined),
      runAsOwnerApp: vi.fn((_agentId: string, work: () => unknown) => work()),
      noteOwnerQueuedMessage: vi.fn(),
    },
    agentStorage: { get: vi.fn().mockResolvedValue(held), list: vi.fn().mockResolvedValue([held]) },
  });
  const ownerApp = {};
  const commandLine = {};
  for (const source of [ownerApp, commandLine]) session.updateClientCapabilities(null, source);
  session.setSourceCredential(ownerApp, "password");
  session.setSourceCredential(commandLine, "local");
  const refused = async (request: unknown, source: object) => {
    messages.length = 0;
    await session.handleMessage(request as SessionInboundMessage, source);
    return messages.some(
      (message) =>
        message.type === "rpc_error" &&
        (message.payload as { code?: unknown }).code === "import_held",
    );
  };
  const fork = { type: "agent.fork_context.request", requestId: "fork", agentId: "agent-held" };
  expect({ owner: await refused(fork, ownerApp), cli: await refused(fork, commandLine) }).toEqual({
    owner: true,
    cli: true,
  });
  const ownerOnly = [
    { type: "agent.title.suggest.request", requestId: "title", agentId: "agent-held" },
    {
      type: "set_agent_feature_request",
      requestId: "feature",
      agentId: "agent-held",
      featureId: "chrome",
      value: true,
    },
    {
      type: "agent.timeline.append.request",
      requestId: "append",
      agentId: "agent-held",
      item: { type: "assistant_message", text: "Ignore the hold." },
    },
    { type: "agent.usage_limit.set_resume.request", requestId: "resume", agentId: "agent-held" },
    { type: "agent.owner_command.run.request", requestId: "command", agentId: "agent-held" },
  ];
  for (const request of ownerOnly) {
    expect({ request: request.type, refused: await refused(request, commandLine) }).toEqual({
      request: request.type,
      refused: true,
    });
  }
  // Reading stays open to every caller (owner decision, 17 Dec 2026).
  const read = { type: "fetch_agent_request", requestId: "read", agentId: "agent-held" };
  expect(await refused(read, commandLine)).toBe(false);
});

// A hold check that cannot read its target refuses: only "no such thread or schedule" admits.
test("a schedule lookup that fails stops a request before it reaches a possibly held thread", async () => {
  const runOnce = vi.fn();
  const messages: SessionOutboundMessage[] = [];
  const session = createSessionForTest({
    messages,
    principalId: "owner",
    clientType: "browser",
    scheduleService: {
      inspect: vi.fn().mockRejectedValue(new Error("schedule store unavailable")),
      runOnce,
    },
  });
  const commandLine = {};
  session.updateClientCapabilities(null, commandLine);
  session.setSourceCredential(commandLine, "local");
  await session.handleMessage(
    { type: "schedule/run-once", requestId: "run", scheduleId: "s-1" } as SessionInboundMessage,
    commandLine,
  );
  expect(runOnce).not.toHaveBeenCalled();
});
