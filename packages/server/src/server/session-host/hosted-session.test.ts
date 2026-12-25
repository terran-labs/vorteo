import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, expect, test } from "vitest";
import type {
  AgentClient,
  AgentLaunchContext,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
} from "../agent/agent-sdk-types.js";
import {
  CONTROLLED_SESSION_CAPABILITIES,
  ControlledSession,
} from "../test-utils/controlled-provider-session.js";
import { createAppliedSeqStore } from "./applied-store.js";
import { planHostedStartup } from "./boot-attach.js";
import { createSessionHostConnector, type SessionHostConnector } from "./connector.js";
import { HostedSessionSnapshotSchema } from "./session-contract.js";
import {
  BACKGROUND_WORK_LIMITS,
  boundBackgroundWork,
  clipBackgroundWorkText,
} from "../agent/background-work.js";
import { StaleProviderSessionError } from "../agent/stale-provider-session-error.js";
import { createHostedAgentClient, type HostedAdoption } from "./hosted-agent-client.js";
import { HostedAgentSession, HostedSessionUnavailableError } from "./hosted-agent-session.js";
import { rotateSessionHostToken, sessionHostPaths } from "./host-files.js";
import { startSessionHost, type SessionHost, type SessionHostLimits } from "./host.js";
import { connectSessionHost, SessionHostFrameTooLargeError } from "./client.js";
import { MAX_FRAME_BYTES } from "./protocol.js";
import { createProviderSessionFactory } from "./provider-sessions.js";
import { durableSessionsSettingsPath, readDurableSessionsSettings } from "./settings.js";

const logger = pino({ level: "silent" });
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

/** Stands in for the local Claude client; it records sessions the worker ran itself. */
function localClient() {
  const local: ControlledSession[] = [];
  const client: AgentClient = {
    provider: "claude",
    capabilities: CONTROLLED_SESSION_CAPABILITIES,
    async createSession(config) {
      const session = new ControlledSession(config);
      local.push(session);
      return session;
    },
    async resumeSession(_handle, overrides) {
      const session = new ControlledSession({ provider: "claude", cwd: "/", ...overrides });
      local.push(session);
      return session;
    },
    async fetchCatalog() {
      return { models: [], modes: [] };
    },
    async isAvailable() {
      return true;
    },
  };
  return { client, local };
}

interface HostedFixture {
  home: string;
  host: SessionHost;
  hosted: ControlledSession[];
  connector: SessionHostConnector;
  client: AgentClient;
  local: ControlledSession[];
  launchSeen: (AgentLaunchContext | undefined)[];
  setEnabled(enabled: boolean): void;
  /** Agents whose hosted session ended with its host. */
  lost: string[];
  /** The next n connection attempts return null, as when the host is slow to answer. */
  failConnects(count: number): void;
  pretendKilled(count: number): void;
  pretendRestarting(count: number, options?: { lockHeld?: boolean }): void;
  socketPath: string;
  token: string;
}

async function hostedFixture(
  input: {
    history?: AgentStreamEvent[];
    limits?: Partial<SessionHostLimits>;
    privateAcceptance?: true;
  } = {},
): Promise<HostedFixture> {
  const home = mkdtempSync(join(tmpdir(), "hosted-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const paths = sessionHostPaths(home);
  const token = await rotateSessionHostToken(paths);
  const hosted: ControlledSession[] = [];
  const launchSeen: (AgentLaunchContext | undefined)[] = [];
  const host = await startSessionHost({
    socketPath: paths.socketPath,
    token,
    mcpToken: "test-mcp-token",
    limits: input.limits,
    factoryManagedCodex: input.privateAcceptance,
    factoryPrivateAcceptance: input.privateAcceptance,
    openSession: createProviderSessionFactory({
      logger,
      createClient: () => ({
        provider: "claude",
        capabilities: CONTROLLED_SESSION_CAPABILITIES,
        async createSession(config, launchContext) {
          launchSeen.push(launchContext);
          const session = new ControlledSession(config);
          hosted.push(session);
          return session;
        },
        async resumeSession(handle, overrides, launchContext) {
          launchSeen.push(launchContext);
          const session = new ControlledSession({ provider: "claude", cwd: "/", ...overrides }, [
            ...(input.history ?? []),
          ]);
          hosted.push(session);
          return session;
        },
        async fetchCatalog() {
          return { models: [], modes: [] };
        },
        async isAvailable() {
          return true;
        },
      }),
    }),
  });
  cleanups.push(() => host.close());
  const real = createSessionHostConnector({ paths, logger, retryAfterMs: 0 });
  cleanups.push(() => real.close());
  let failing = 0;
  /** While set, failed connects look like a killed host: socket and lock left behind, holder dead. */
  let killed = false;
  /** While set, failed connects look like a tracked restart: nothing left behind but the marker. */
  let restarting = false;
  /** With restarting, the new host already holds the lock but does not listen yet. */
  let lockHeld = false;
  const connector: SessionHostConnector = {
    async connect(options) {
      if (failing > 0) {
        failing -= 1;
        return null;
      }
      return real.connect(options);
    },
    current: () => real.current(),
    present: async () => {
      if (failing > 0 && killed) return true;
      if (failing > 0 && restarting) return false;
      return real.present();
    },
    hostState: async () => {
      if (failing > 0 && restarting && lockHeld) return "alive";
      if (failing > 0 && (killed || restarting)) return "gone";
      return real.hostState();
    },
    restarting: async () => restarting && failing > 0,
    knownMcpTokens: () => real.knownMcpTokens(),
    close: () => real.close(),
  };
  const { client: inner, local } = localClient();
  const lost: string[] = [];
  let enabled = true;
  const client = createHostedAgentClient({
    inner,
    runtimeSettings: { env: { CLAUDE_CONFIG_DIR: "/accounts/one" } },
    routing: {
      connector,
      isEnabled: () => enabled,
      logger,
      reattach: { windowMs: 1_500, returnWindowMs: 600, initialDelayMs: 20, maxDelayMs: 200 },
      onSessionLost: (agentId) => lost.push(agentId),
    },
  });
  return {
    home,
    lost,
    socketPath: paths.socketPath,
    token,
    failConnects(count) {
      failing = count;
    },
    /** The next count connects fail the way they do while launchd restarts a killed host. */
    pretendKilled(count) {
      failing = count;
      killed = true;
    },
    /** The next count connects fail the way they do during a tracked restart: marker only. */
    pretendRestarting(count, options = {}) {
      failing = count;
      restarting = true;
      lockHeld = options.lockHeld === true;
    },
    host,
    hosted,
    connector,
    client,
    local,
    launchSeen,
    setEnabled(value) {
      enabled = value;
    },
  };
}

const config: AgentSessionConfig = { provider: "claude", cwd: "/work", model: "claude-haiku" };

function collect(session: AgentSession): AgentStreamEvent[] {
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => events.push(event));
  return events;
}

test("an eligible Claude session runs in the host and mirrors the provider's state", async () => {
  const fixture = await hostedFixture();
  const session = await fixture.client.createSession(config, {
    agentId: "agent-1",
    env: { PASEO_AGENT_ID: "agent-1" },
  });
  expect(session).toBeInstanceOf(HostedAgentSession);
  expect(fixture.local).toEqual([]);
  expect(fixture.launchSeen).toEqual([{ agentId: "agent-1", env: { PASEO_AGENT_ID: "agent-1" } }]);
  const provider = fixture.hosted[0]!;
  const events = collect(session);

  expect(await session.startTurn("long task")).toEqual({ turnId: "turn-1" });
  await expect
    .poll(() => events.map((event) => event.type))
    .toEqual(["thread_started", "turn_started"]);
  expect(session.id).toBe("claude-session-1");
  expect(session.describePersistence()).toMatchObject({ sessionId: "claude-session-1" });
  expect(events[1]).toMatchObject({ type: "turn_started", turnId: "turn-1" });

  const answer = provider.requestPermission("perm-1");
  await expect.poll(() => events.at(-1)?.type).toBe("permission_requested");
  // The worker read during the event already sees the request, as it would in process.
  expect(session.getPendingPermissions().map((request) => request.id)).toEqual(["perm-1"]);
  await session.respondToPermission("perm-1", { behavior: "allow" });
  expect(await answer).toEqual({ behavior: "allow" });
  expect(session.getPendingPermissions()).toEqual([]);

  await session.setMode("plan");
  expect(await session.getCurrentMode()).toBe("plan");
  await session.setFeature?.("fast_mode", true);
  expect(session.features).toEqual([
    { type: "toggle", id: "fast_mode", label: "Fast", value: true },
  ]);

  provider.text("done");
  provider.complete();
  await expect.poll(() => events.at(-1)?.type).toBe("turn_completed");
  expect(provider.calls).toEqual(["startTurn:long task"]);
});

test("sessions the host should not run stay in the worker", async () => {
  const fixture = await hostedFixture();
  // Command discovery opens a throwaway session without an agent.
  await fixture.client.createSession(config);
  await fixture.client.createSession(config, { agentId: "agent-2" }, { persistSession: false });
  await fixture.client.createSession({ ...config, internal: true }, { agentId: "agent-3" });
  await fixture.client.resumeSession(
    { provider: "claude", sessionId: "s", metadata: { cwd: "/work" } },
    undefined,
    { agentId: "agent-4" },
    { purpose: "history" },
  );
  fixture.setEnabled(false);
  await fixture.client.createSession(config, { agentId: "agent-5" });
  expect(fixture.hosted).toEqual([]);
  expect(fixture.local).toHaveLength(5);
});

test("an unavailable host leaves the session in the worker", async () => {
  const fixture = await hostedFixture();
  await fixture.host.close();
  const session = await fixture.client.createSession(config, { agentId: "agent-1" });
  expect(session).not.toBeInstanceOf(HostedAgentSession);
  expect(fixture.local).toHaveLength(1);
});

test("a host that was killed rather than stopped is waited for, and the session opens in it", async () => {
  const fixture = await hostedFixture();
  // Three refusals with the socket still there: launchd is restarting the host.
  fixture.pretendKilled(3);
  const started = Date.now();
  const session = await fixture.client.createSession(config, { agentId: "agent-1" });
  expect(session).toBeInstanceOf(HostedAgentSession);
  expect(fixture.local).toEqual([]);
  expect(Date.now() - started).toBeGreaterThanOrEqual(60);
});

test("a host stopped for a tracked restart leaves no socket, but its marker is waited for", async () => {
  const fixture = await hostedFixture();
  fixture.pretendRestarting(3);
  const session = await fixture.client.createSession(config, { agentId: "agent-1" });
  expect(session).toBeInstanceOf(HostedAgentSession);
  expect(fixture.local).toEqual([]);
});

test("a marked restart whose new host holds the lock but is not listening yet is still waited for", async () => {
  const fixture = await hostedFixture();
  // Without the marker a live lock holder gets a single attempt; the marker keeps the wait going.
  fixture.pretendRestarting(4, { lockHeld: true });
  const session = await fixture.client.createSession(config, { agentId: "agent-1" });
  expect(session).toBeInstanceOf(HostedAgentSession);
  expect(fixture.local).toEqual([]);
});

test("a killed host that does not return within the window leaves the session in the worker", async () => {
  const fixture = await hostedFixture();
  fixture.pretendKilled(Number.POSITIVE_INFINITY);
  const started = Date.now();
  const session = await fixture.client.createSession(config, { agentId: "agent-1" });
  expect(session).not.toBeInstanceOf(HostedAgentSession);
  expect(fixture.local).toHaveLength(1);
  const waited = Date.now() - started;
  expect(waited).toBeGreaterThanOrEqual(400);
  expect(waited).toBeLessThan(1_500);
});

test("opening a session the host still runs takes it over instead of starting another", async () => {
  const fixture = await hostedFixture();
  const first = await fixture.client.createSession(config, { agentId: "agent-1" });
  // A second worker, as after a restart, on its own connection to the same host.
  const otherConnector = createSessionHostConnector({
    paths: sessionHostPaths(fixture.home),
    logger,
    retryAfterMs: 0,
  });
  cleanups.push(() => otherConnector.close());
  const otherWorker = createHostedAgentClient({
    inner: localClient().client,
    routing: { connector: otherConnector, isEnabled: () => true, logger },
  });
  const second = await otherWorker.createSession(config, { agentId: "agent-1" });
  expect(second).toBeInstanceOf(HostedAgentSession);
  expect(fixture.hosted).toHaveLength(1);
  expect(fixture.local).toEqual([]);
  await expect.poll(() => (first as HostedAgentSession).hostedStatus).toBe("fenced");
  expect((second as HostedAgentSession).isDurablyHosted()).toBe(true);
});

test("a dropped connection reattaches and the turn keeps going without a failure", async () => {
  const fixture = await hostedFixture();
  const session = await fixture.client.createSession(config, { agentId: "agent-1" });
  const provider = fixture.hosted[0]!;
  const events = collect(session);
  await session.startTurn("long task");
  provider.text("before");
  await expect.poll(() => events.length).toBe(3);

  fixture.connector.current()?.close();
  provider.text("while reconnecting");
  provider.text("after");
  await expect.poll(() => events.length).toBe(5);
  provider.complete();
  await expect.poll(() => events.at(-1)?.type).toBe("turn_completed");
  expect(events.map((event) => event.type)).not.toContain("turn_failed");
  expect(
    events.flatMap((event) =>
      event.type === "timeline" && event.item.type === "assistant_message" ? [event.item.text] : [],
    ),
  ).toEqual(["before", "while reconnecting", "after"]);
});

test("a pooled Claude client takes over existing sessions but refuses new ones on an older host", async () => {
  const fixture = await hostedFixture();
  const connector = createSessionHostConnector({
    paths: sessionHostPaths(fixture.home),
    logger,
    retryAfterMs: 0,
  });
  cleanups.push(() => connector.close());
  const { client, local } = localClient();
  const pooled = createHostedAgentClient({
    inner: client,
    runtimeSettings: { memoryPool: "team" },
    routing: { connector, isEnabled: () => true, logger },
  });
  await expect(pooled.createSession(config, { agentId: "new" })).rejects.toMatchObject({
    code: "version",
  });
  await expect(
    pooled.resumeSession(
      { provider: "claude", sessionId: "saved", metadata: { cwd: config.cwd } },
      config,
      { agentId: "new" },
    ),
  ).rejects.toMatchObject({ code: "version" });
  expect(fixture.hosted).toHaveLength(0);
  const first = await fixture.client.createSession(config, { agentId: "existing" });
  const existing = await pooled.createSession(config, { agentId: "existing" });
  expect(existing).toBeInstanceOf(HostedAgentSession);
  expect(fixture.hosted).toHaveLength(1);
  expect(local).toHaveLength(0);
  await expect.poll(() => (first as HostedAgentSession).hostedStatus).toBe("fenced");
});

test("a lossy reattach repairs a background work report that expired from replay", async () => {
  const fixture = await hostedFixture({ limits: { maxRetainedEvents: 2 } });
  const session = await fixture.client.createSession(config, { agentId: "repair-background" });
  const provider = fixture.hosted[0]!;
  const events = collect(session);
  const running = {
    id: "watch",
    kind: "monitor",
    status: "running",
    title: "Watch the build",
    detail: clipBackgroundWorkText("x".repeat(5_000), BACKGROUND_WORK_LIMITS.detail),
    startedAt: "2026-12-12T08:00:00.000Z",
  };
  const completed = { ...running, status: "completed", endedAt: "2026-12-12T08:01:00.000Z" };
  provider.emit({ type: "background_work", provider: "claude", items: [running] });
  await expect
    .poll(() => events.at(-1))
    .toMatchObject({
      type: "background_work",
      items: [running],
    });

  const normalDetail = boundBackgroundWork([running])[0]?.detail;
  fixture.failConnects(1);
  fixture.connector.current()?.close();
  Object.assign(provider, { getBackgroundWork: () => [completed] });
  provider.emit({ type: "background_work", provider: "claude", items: [completed] });
  for (const text of ["first suffix", "second suffix", "last suffix"]) provider.text(text);

  await expect
    .poll(() =>
      events.some((event) => event.type === "timeline" && event.item.type === "notification"),
    )
    .toBe(true);
  await expect
    .poll(() => events.findLast((event) => event.type === "background_work"))
    .toMatchObject({
      type: "background_work",
      items: [{ id: completed.id, status: "completed" }],
    });
  const repaired = events.findLast((event) => event.type === "background_work");
  expect(boundBackgroundWork(repaired?.items ?? [])[0]?.detail).toBe(normalDetail);
});

test("private open and resume require a capable Host before sending content", async () => {
  const older = await hostedFixture();
  const capable = await hostedFixture({ privateAcceptance: true });
  const privateConfig: AgentSessionConfig = { ...config, toolAccess: "none" };
  const context = { agentId: "private", requirePrivateAcceptance: true } as const;
  const handle = {
    provider: "claude",
    sessionId: "saved-private",
    metadata: {
      cwd: `/fixture/factory/lean/runner-workspaces/${"a".repeat(64)}/acceptance-private-1-${"b".repeat(40)}`,
    },
  };
  const refusal = { code: "version" };
  await expect(older.client.createSession(privateConfig, context)).rejects.toMatchObject(refusal);
  // Saved private provenance survives a resume override that moves the cwd.
  await expect(
    older.client.resumeSession(handle, privateConfig, { agentId: "private-resume" }),
  ).rejects.toMatchObject(refusal);
  expect(await older.connector.current()?.list()).toEqual([]);
  expect(older.local).toHaveLength(0);
  expect(older.hosted).toHaveLength(0);

  // The ordinary durability setting cannot send private work to the in-process provider.
  capable.setEnabled(false);
  const opened = await capable.client.createSession(privateConfig, context);
  expect(opened).toBeInstanceOf(HostedAgentSession);
  const direct = await connectSessionHost({ socketPath: capable.socketPath, token: capable.token });
  cleanups.push(() => direct.close());
  const attachContext = { ...context, agentId: "attach-private" };
  await direct.open({
    sessionId: attachContext.agentId,
    provider: "claude",
    config: { kind: "create", agentId: attachContext.agentId, config: privateConfig },
    requirePrivateAcceptance: true,
  });
  const attached = await capable.client.createSession(privateConfig, attachContext);
  expect(attached).toBeInstanceOf(HostedAgentSession);
  expect(capable.hosted).toHaveLength(2);
  const resumed = await capable.client.resumeSession(handle, privateConfig, {
    agentId: "private-resume",
  });
  expect(resumed).toBeInstanceOf(HostedAgentSession);
  expect(capable.hosted).toHaveLength(3);
  expect(capable.local).toHaveLength(0);
  expect(capable.launchSeen.every((launch) => !launch?.requirePrivateAcceptance)).toBe(true);
});

test("automatic private reattach leaves an older replacement Host untouched", async () => {
  const fixture = await hostedFixture({ privateAcceptance: true });
  const context = { agentId: "private", requirePrivateAcceptance: true } as const;
  const session = await fixture.client.createSession(config, context);
  const events = collect(session);
  await session.startTurn("private turn");
  await expect.poll(() => events.length).toBe(2);
  const first = fixture.connector.current();
  expect(first?.factoryPrivateAcceptance).toBe(true);
  // First show reattachment can recover against a second authenticated capable connection.
  first?.close();
  fixture.hosted[0]!.text("while disconnected");
  await expect.poll(() => events.at(-1)).toMatchObject({ item: { text: "while disconnected" } });
  expect(fixture.connector.current()).not.toBe(first);

  // Hold off the reattacher long enough to seed the same key on the replacement Host.
  fixture.failConnects(3);
  await fixture.host.close();
  const replacementProvider = localClient();
  const replacement = await startSessionHost({
    socketPath: fixture.socketPath,
    token: fixture.token,
    mcpToken: "older-mcp",
    factoryManagedCodex: true,
    openSession: createProviderSessionFactory({
      logger,
      createClient: () => replacementProvider.client,
    }),
  });
  cleanups.push(() => replacement.close());
  const observer = await connectSessionHost({
    socketPath: fixture.socketPath,
    token: fixture.token,
  });
  cleanups.push(() => observer.close());
  const sentinel = await observer.open({
    sessionId: context.agentId,
    provider: "claude",
    config: { kind: "create", agentId: context.agentId, config },
  });
  await expect.poll(() => fixture.connector.current()?.host.id).toBe(observer.host.id);
  expect(fixture.connector.current()?.factoryPrivateAcceptance).toBeUndefined();
  await expect.poll(() => events.at(-1)?.type, { timeout: 5000 }).toBe("turn_canceled");
  // An attach frame would have fenced this channel.
  await expect(
    sentinel.call({ method: "startTurn", prompt: "ordinary sentinel" }),
  ).resolves.toEqual({
    turnId: "turn-1",
  });
  expect(fixture.lost).toEqual([]);
  expect(fixture.local).toHaveLength(0);
});

test("startup refuses to attach an unrecorded private orphan identified by Factory", async () => {
  const fixture = await hostedFixture();
  const direct = await connectSessionHost({ socketPath: fixture.socketPath, token: fixture.token });
  cleanups.push(() => direct.close());
  const sessionId = "private-orphan";
  const sentinel = await direct.open({
    sessionId,
    provider: "claude",
    config: { kind: "create", agentId: sessionId, config },
  });
  const plan = await planHostedStartup({
    routing: {
      connector: fixture.connector,
      isEnabled: () => false,
      logger,
      applied: createAppliedSeqStore(sessionHostPaths(fixture.home)),
      adoptions: new Map(),
    },
    logger,
    agents: { get: async () => null },
    isPrivateAcceptance: (agentId) => agentId === sessionId,
  });
  expect(plan.closed).toEqual([]);
  expect(plan.adopted).toEqual([]);
  // Neither attaching nor closing the orphan can displace its current channel.
  await expect(sentinel.call({ method: "startTurn", prompt: "fixture sentinel" })).resolves.toEqual(
    {
      turnId: "turn-1",
    },
  );
});

test.each([false, true])(
  "startup private attachment requires negotiated proof (%s)",
  async (privileged) => {
    const fixture = await hostedFixture({ privateAcceptance: privileged ? true : undefined });
    const direct = await connectSessionHost({
      socketPath: fixture.socketPath,
      token: fixture.token,
    });
    cleanups.push(() => direct.close());
    const sessionId = "private-startup";
    const sentinel = await direct.open({
      sessionId,
      provider: "claude",
      config: { kind: "create", agentId: sessionId, config },
    });
    await sentinel.call({ method: "startTurn", prompt: "fixture turn" });
    const adoptions = new Map<string, HostedAdoption>();
    const routing = {
      connector: fixture.connector,
      isEnabled: () => true,
      logger,
      applied: createAppliedSeqStore(sessionHostPaths(fixture.home)),
      adoptions,
    };
    const plan = await planHostedStartup({
      routing,
      logger,
      agents: { get: async () => ({ provider: "claude", factoryPrivateAcceptance: true }) },
    });
    expect(plan.adopted).toEqual(privileged ? [sessionId] : []);
    if (!privileged) {
      await expect(sentinel.call({ method: "close" })).resolves.toBeNull();
      expect(adoptions.size).toBe(0);
      return;
    }
    expect(adoptions.get(sessionId)?.privateAcceptanceConnection).toBe(fixture.connector.current());
    const { client: inner, local } = localClient();
    const client = createHostedAgentClient({ inner, routing });
    await expect(
      client.resumeSession({ provider: "claude", sessionId: "persisted" }, config, {
        agentId: sessionId,
        requirePrivateAcceptance: true,
      }),
    ).resolves.toBeInstanceOf(HostedAgentSession);
    expect(adoptions.size).toBe(0);
    expect(fixture.hosted).toHaveLength(1);
    expect(local).toHaveLength(0);
  },
);

test("losing the host cancels the turn once, hands off to the fallback and goes stale", async () => {
  const fixture = await hostedFixture();
  const session = await fixture.client.createSession(config, { agentId: "agent-1" });
  const events = collect(session);
  await session.startTurn("long task");
  await expect.poll(() => events.length).toBe(2);
  await fixture.host.close();
  // The worker keeps trying for its reattach window before it gives the turn up.
  await expect
    .poll(() => events.at(-1), { timeout: 5_000 })
    .toMatchObject({ type: "turn_canceled", turnId: "turn-1" });
  expect(events.filter((event) => event.type === "turn_canceled")).toHaveLength(1);
  expect(events.map((event) => event.type)).not.toContain("turn_failed");
  expect(fixture.lost).toEqual(["agent-1"]);
  // A stale session makes the prompt path reopen the agent on a fresh session.
  await expect(session.startTurn("again")).rejects.toBeInstanceOf(StaleProviderSessionError);
  expect(session.isDurablyHosted?.()).toBe(false);
  await session.interrupt();
  await session.close();
});

test("a resumed session pages its saved history once", async () => {
  const history: AgentStreamEvent[] = Array.from({ length: 30 }, (_, index) => ({
    type: "timeline",
    provider: "claude",
    item: { type: "assistant_message", text: `${index}:${"h".repeat(200 * 1024)}` },
  }));
  const fixture = await hostedFixture({ history });
  const session = await fixture.client.resumeSession(
    { provider: "claude", sessionId: "claude-session-1", metadata: { cwd: "/work" } },
    { model: "claude-haiku" },
    { agentId: "agent-1" },
  );
  const seen: string[] = [];
  for await (const event of session.streamHistory())
    if (event.type === "timeline" && event.item.type === "assistant_message")
      seen.push(event.item.text.split(":")[0]!);
  expect(seen).toEqual(history.map((_, index) => String(index)));
  const again: AgentStreamEvent[] = [];
  for await (const event of session.streamHistory()) again.push(event);
  expect(again).toEqual([]);
});

test("usage plugins get a worker-built environment and closed sessions report none", async () => {
  const fixture = await hostedFixture();
  const session = await fixture.client.createSession(config, {
    agentId: "agent-1",
    env: { PASEO_AGENT_ID: "agent-1" },
  });
  const usage = session.usageSession?.();
  expect(usage).toMatchObject({ provider: "claude", model: "claude-haiku" });
  expect(usage?.env.CLAUDE_CONFIG_DIR).toBe("/accounts/one");
  expect(usage?.env.PASEO_AGENT_ID).toBe("agent-1");
  // Surfaces that need trusted in-process callbacks are absent rather than half-supported.
  expect(session.goals).toBeUndefined();
  expect(session.setQuotaAdmissionGuard).toBeUndefined();
  // Claude handles no commands out of band, so the hosted proxy recognises none for it.
  expect(session.tryHandleOutOfBand?.("/compact")).toBeNull();
  await session.close();
  expect(session.usageSession?.()).toBeNull();
  expect(fixture.hosted[0]!.closed).toBe(true);
});

test("the durable sessions setting is off unless its file enables it", () => {
  const home = mkdtempSync(join(tmpdir(), "settings-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  expect(readDurableSessionsSettings(home)).toEqual({ enabled: false });
  writeFileSync(durableSessionsSettingsPath(home), '{"enabled": true}');
  expect(readDurableSessionsSettings(home)).toEqual({ enabled: true });
  writeFileSync(durableSessionsSettingsPath(home), '{"enabled": "yes"}');
  expect(readDurableSessionsSettings(home)).toMatchObject({ enabled: false });
  writeFileSync(durableSessionsSettingsPath(home), "{not json");
  expect(readDurableSessionsSettings(home)).toMatchObject({ enabled: false });
});

test("a reconnect that fails at first keeps trying and the turn still completes", async () => {
  const fixture = await hostedFixture();
  const session = await fixture.client.createSession(config, { agentId: "agent-1" });
  const provider = fixture.hosted[0]!;
  const events = collect(session);
  await session.startTurn("long task");
  provider.text("before");
  await expect.poll(() => events.length).toBe(3);

  // The host is slow to answer twice, as under heavy load, then accepts the reattach.
  fixture.failConnects(2);
  fixture.connector.current()?.close();
  provider.text("during the outage");
  provider.complete();
  await expect.poll(() => events.at(-1)?.type).toBe("turn_completed");
  expect(events.map((event) => event.type)).not.toContain("turn_failed");
  expect(
    events.flatMap((event) =>
      event.type === "timeline" && event.item.type === "assistant_message" ? [event.item.text] : [],
    ),
  ).toEqual(["before", "during the outage"]);
});

test("a fenced session settles its turn without touching the provider", async () => {
  const fixture = await hostedFixture();
  const session = await fixture.client.createSession(config, { agentId: "agent-1" });
  const provider = fixture.hosted[0]!;
  const events = collect(session);
  await session.startTurn("long task");
  await expect.poll(() => events.length).toBe(2);

  const newer = await connectSessionHost({ socketPath: fixture.socketPath, token: fixture.token });
  cleanups.push(() => newer.close());
  await newer.attach({ sessionId: "agent-1", afterSeq: null });
  await expect
    .poll(() => events.at(-1))
    .toMatchObject({
      type: "turn_canceled",
      reason: "Another worker took over this session.",
      turnId: "turn-1",
    });
  await expect(session.startTurn("again")).rejects.toBeInstanceOf(HostedSessionUnavailableError);
  expect(provider.calls).toEqual(["startTurn:long task"]);
});

test("events the host could not deliver produce one notice per attachment", async () => {
  const fixture = await hostedFixture({ limits: { maxFrameBytes: 16 * 1024 } });
  const session = await fixture.client.createSession(config, { agentId: "agent-1" });
  const provider = fixture.hosted[0]!;
  const events = collect(session);
  await session.startTurn("long task");
  provider.text("x".repeat(32 * 1024));
  provider.text("y".repeat(32 * 1024));
  provider.text("after");
  await expect.poll(() => events.at(-1)).toMatchObject({ item: { text: "after" } });
  const notices = events.filter(
    (event) => event.type === "timeline" && event.item.type === "notification",
  );
  expect(notices).toHaveLength(1);
});

test("a hosted provider calls the agent tool endpoint with the host's token", async () => {
  const fixture = await hostedFixture();
  await fixture.client.createSession(
    {
      ...config,
      mcpServers: {
        paseo: {
          type: "http",
          url: "http://127.0.0.1:7777/mcp/agents?callerAgentId=agent-1",
          headers: { Authorization: "Bearer worker-run-token" },
        },
      },
    },
    { agentId: "agent-1" },
  );
  expect(fixture.hosted[0]!.config.mcpServers?.paseo).toMatchObject({
    headers: { Authorization: "Bearer test-mcp-token" },
  });
});

test("an old host without conditional close capability keeps its session until explicit close", async () => {
  const fixture = await hostedFixture();
  await fixture.client.createSession(config, { agentId: "legacy-idle" });
  const connection = await connectSessionHost({
    socketPath: fixture.socketPath,
    token: fixture.token,
  });
  cleanups.push(() => connection.close());
  const channel = await connection.attach({ sessionId: "legacy-idle", afterSeq: null });
  const snapshot = HostedSessionSnapshotSchema.parse(channel.attach.snapshot);
  delete snapshot.capabilities?.conditionalIdleClose;
  const session = new HostedAgentSession({
    provider: "claude",
    capabilities: CONTROLLED_SESSION_CAPABILITIES,
    channel: { ...channel, attach: { ...channel.attach, snapshot } },
    reconnect: async () => null,
    usage: { env: {} },
    logger,
  });
  await expect(session.closeIfIdle()).rejects.toThrow("does not support");
  expect(session.isDurablyHosted()).toBe(true);
  expect(fixture.hosted[0]!.closed).toBe(false);
  expect((await connection.list()).map((entry) => entry.sessionId)).toEqual(["legacy-idle"]);
  await session.close();
  expect(fixture.hosted[0]!.closed).toBe(true);
});

test("the provider's context breakdown crosses the host, and an old host reports none", async () => {
  const fixture = await hostedFixture();
  const session = await fixture.client.createSession(config, { agentId: "breakdown" });
  const breakdown = {
    totalTokens: 40_000,
    maxTokens: 1_000_000,
    categories: [{ name: "Messages", tokens: 30_000, kind: "used" }],
    groups: [{ id: "skills", items: [{ name: "docs", detail: "plugin", tokens: 500 }] }],
    observedAt: "2026-11-02T00:00:00.000Z",
  };
  const provider: AgentSession = fixture.hosted[0]!;
  provider.getContextBreakdown = async () => breakdown;
  expect(await session.getContextBreakdown?.()).toEqual(breakdown);

  const connection = await connectSessionHost({
    socketPath: fixture.socketPath,
    token: fixture.token,
  });
  cleanups.push(() => connection.close());
  const channel = await connection.attach({ sessionId: "breakdown", afterSeq: null });
  const snapshot = HostedSessionSnapshotSchema.parse(channel.attach.snapshot);
  delete snapshot.capabilities?.contextBreakdown;
  const legacy = new HostedAgentSession({
    provider: "claude",
    capabilities: CONTROLLED_SESSION_CAPABILITIES,
    channel: { ...channel, attach: { ...channel.attach, snapshot } },
    reconnect: async () => null,
    usage: { env: {} },
    logger,
  });
  expect(await legacy.getContextBreakdown()).toBeNull();
});

// An old host drops the connection on an unknown method, so the check is offered only when the
// host advertises it; idle cleanup then keeps its baseline checks.
test("the provider's background work check crosses the host, and an old host offers none", async () => {
  const fixture = await hostedFixture();
  const session = await fixture.client.createSession(config, { agentId: "watcher" });
  const provider = fixture.hosted[0]!;
  // Providers answer false before their first turn (Claude before init, Codex without a thread).
  // A process that never ran a turn has no background work, so loaded sessions stay releasable.
  provider.canStopRuntime = async () => false;
  expect(await session.canStopRuntime?.()).toBe(true);
  await session.startTurn("start a watcher");
  provider.complete();
  await expect.poll(() => session.canStopRuntime?.()).toBe(false);
  provider.canStopRuntime = async () => true;
  expect(await session.canStopRuntime?.()).toBe(true);

  // The host's idle close shares the gate, so a session only loaded for reading is released.
  const loaded = await fixture.client.createSession(config, { agentId: "loaded" });
  fixture.hosted[1]!.canStopRuntime = async () => false;
  await loaded.closeIfIdle?.();
  expect(fixture.hosted[1]!.closed).toBe(true);

  const connection = await connectSessionHost({
    socketPath: fixture.socketPath,
    token: fixture.token,
  });
  cleanups.push(() => connection.close());
  const channel = await connection.attach({ sessionId: "watcher", afterSeq: null });
  const snapshot = HostedSessionSnapshotSchema.parse(channel.attach.snapshot);
  delete snapshot.capabilities?.runtimeStopCheck;
  const legacy = new HostedAgentSession({
    provider: "claude",
    capabilities: CONTROLLED_SESSION_CAPABILITIES,
    channel: { ...channel, attach: { ...channel.attach, snapshot } },
    reconnect: async () => null,
    usage: { env: {} },
    logger,
  });
  expect(legacy.canStopRuntime).toBeUndefined();
});

// Like the background work check: an old host drops the connection on an unknown method.
test("changed skills cross the host, and a host or provider without the call is never sent it", async () => {
  const fixture = await hostedFixture();
  const session = await fixture.client.createSession(config, { agentId: "skills" });
  expect(session.refreshSkills).toBeUndefined();
  const provider: AgentSession = fixture.hosted[0]!;
  const given: unknown[] = [];
  provider.refreshSkills = async (selection) => {
    given.push(selection);
  };
  // The host advertises the call with its next state, which any call publishes.
  await session.getRuntimeInfo();
  await expect.poll(() => session.refreshSkills).toBeDefined();
  const selection = { capturedAt: "later", provider: "claude", skills: [] };
  await session.refreshSkills?.(selection);
  await session.refreshSkills?.(null);
  expect(given).toEqual([selection, null]);

  const connection = await connectSessionHost({
    socketPath: fixture.socketPath,
    token: fixture.token,
  });
  cleanups.push(() => connection.close());
  const channel = await connection.attach({ sessionId: "skills", afterSeq: null });
  const snapshot = HostedSessionSnapshotSchema.parse(channel.attach.snapshot);
  expect(snapshot.capabilities?.skillRefresh).toBe(true);
  delete snapshot.capabilities?.skillRefresh;
  const legacy = new HostedAgentSession({
    provider: "claude",
    capabilities: CONTROLLED_SESSION_CAPABILITIES,
    channel: { ...channel, attach: { ...channel.attach, snapshot } },
    reattach: async () => null,
    usage: { env: {} },
    logger,
  });
  expect(legacy.refreshSkills).toBeUndefined();
});

// The running session outlives its worker, and only the worker knows whether the owner still wants
// the check off: a crash, a rollback or a mode change in between must not leave it off.
test("a hosted session drops the delete check mark at every attach, until its worker gives it again", async () => {
  const fixture = await hostedFixture();
  const session = await fixture.client.createSession(config, { agentId: "deletes" });
  const provider: AgentSession = fixture.hosted[0]!;
  const given: unknown[] = [];
  provider.setDeleteCheckOff = async (mark) => void given.push(mark);
  await session.getRuntimeInfo();
  await expect.poll(() => session.setDeleteCheckOff).toBeDefined();
  const mark = { threadId: "deletes", at: "2026-12-24T00:00:00.000Z" };
  await session.setDeleteCheckOff!(mark);
  expect(given.splice(0)).toEqual([mark]);

  // The same worker after a lost connection gives it again.
  fixture.connector.current()?.close();
  await expect.poll(() => given).toEqual([null, mark]);
  // Once it has ended, it does not come back that way.
  await session.setDeleteCheckOff!(null);
  given.length = 0;
  fixture.connector.current()?.close();
  await expect.poll(() => given).toEqual([null]);
  await session.getRuntimeInfo();
  expect(given).toEqual([null]);

  // It ends while the connection returns: the restored one never arrives after that.
  await session.setDeleteCheckOff!(mark);
  given.length = 0;
  const ended = new Promise<void>((resolve) => {
    const stop = session.subscribe(() => {
      stop();
      queueMicrotask(() => void session.setDeleteCheckOff!(null).then(resolve));
    });
  });
  fixture.connector.current()?.close();
  fixture.hosted[0]!.text("while reconnecting");
  await ended;
  await session.getRuntimeInfo();
  expect(given.at(-1)).toBeNull();

  // Another worker, which may be older and never mention it.
  await session.setDeleteCheckOff!(mark);
  given.length = 0;
  const other = await connectSessionHost({ socketPath: fixture.socketPath, token: fixture.token });
  cleanups.push(() => other.close());
  await other.attach({ sessionId: "deletes", afterSeq: null });
  expect(given).toEqual([null]);
});

test("a steer result crosses the host, and an accepted steer is never reported as failed", async () => {
  const fixture = await hostedFixture();
  const session = await fixture.client.createSession(config, { agentId: "steer" });
  const provider: AgentSession = fixture.hosted[0]!;
  const steer = { expectedTurnId: "turn-1" };

  // Claude names the steered message; the strict contract once rejected the extra field after
  // the provider had already delivered the message, so clients resent it.
  provider.steerActiveTurn = async () => ({ status: "accepted", providerMessageId: "msg-1" });
  expect(await session.steerActiveTurn?.("more", steer)).toEqual({
    status: "accepted",
    providerMessageId: "msg-1",
  });

  provider.steerActiveTurn = async () => ({ status: "unavailable" });
  expect(await session.steerActiveTurn?.("more", steer)).toEqual({ status: "unavailable" });

  // A malformed acceptance still went to the provider, so it must not invite a resend.
  provider.steerActiveTurn = async () =>
    ({ status: "accepted", providerMessageId: 7 }) as unknown as { status: "accepted" };
  expect(await session.steerActiveTurn?.("more", steer)).toEqual({ status: "accepted" });

  provider.steerActiveTurn = async () =>
    ({ status: "maybe" }) as unknown as { status: "unavailable" };
  await expect(session.steerActiveTurn?.("more", steer)).rejects.toThrow(
    "The provider returned an invalid steerActiveTurn result.",
  );

  // The manager asks first, so an oversized steer never falls back to replacing the turn.
  const oversized = "x".repeat(MAX_FRAME_BYTES);
  expect(() => session.assertPromptFits?.("more")).not.toThrow();
  expect(() => session.assertPromptFits?.(oversized)).toThrow(SessionHostFrameTooLargeError);
});
