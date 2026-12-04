import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AgentManager } from "../../agent/agent-manager.js";
import { AgentStorage, type StoredAgentRecord } from "../../agent/agent-storage.js";
import { InMemoryAgentTimelineStore } from "../../agent/agent-timeline-store.js";
import type {
  AgentTimelineRow,
  AgentTimelineStore,
} from "../../agent/agent-timeline-store-types.js";
import type { WorkspaceRecord } from "../../workspace-registry.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { createAppliedSeqStore } from "../../session-host/applied-store.js";
import { sessionHostPaths } from "../../session-host/host-files.js";
import {
  ProjectFactoryStateStore,
  projectFactoryStatePath,
  type ClaimState,
} from "../project/state.js";
import { createOperationRuntime, type OperationRuntimeInput } from "./operation-runtime.js";
import { recoverPausedLean } from "./pause.js";
import { createLocalRunnerRuntime } from "./runner-adapters.js";
import { createLeanStateStore } from "./state.js";
import type { LeanLedger, LeanStateStore, RunnerRef, RunnerStatus } from "./types.js";

const now = () => new Date("2026-12-04T02:55:00.000Z");

type ExtendedLedger = LeanLedger & {
  runtimeClaims?: Record<string, ClaimState>;
  runtimeMerges?: Record<number, { settled?: boolean }>;
  pausedHostReleaseIntents?: Record<number, { pauseId: string }>;
};

async function createClosedLegacyFixture(home: string) {
  const projectId = "prj_mira";
  const serverId = "srv_m2";
  const installation = `${serverId}/${projectId}`;
  const repository = "terran-labs/mira";
  const state = createLeanStateStore(home);
  const builderId = "1e721701-6996-5652-8eaf-e532e3ecffcf";
  const leadId = "87621aa4-5e0a-52cd-813b-a85c09ccef91";
  const builderWorkspaceId = "wks_builder_157";
  const leadWorkspaceId = "wks_lead_157";

  await state.mutate(projectId, (ledger: ExtendedLedger) => {
    ledger.leases[157] = {
      issue: 157,
      branch: "factory/issue-157",
      installation,
      protocol: 1,
      expiresAt: "2026-12-03T22:03:41.006Z",
      renewedAt: "2026-12-03T20:03:43Z",
      seenUnchangedSince: "2026-12-03T20:03:44.586Z",
      released: true,
    };
    // Unrelated foreign lease on issue #204 (e.g. VortLab M5) must stay untouched.
    ledger.leases[204] = {
      issue: 204,
      branch: "factory/issue-204",
      installation: "srv_m5/prj_m5",
      protocol: 1,
      expiresAt: "2026-12-04T04:48:03.000Z",
      renewedAt: "2026-12-04T02:48:03.000Z",
      seenUnchangedSince: "2026-12-04T02:48:03.000Z",
      released: false,
    };
    ledger.runtimeClaims = {
      "157": {
        status: "held",
        branch: "factory/issue-157",
        attemptId: "ef5d93b9-967a-4987-9ddf-58138fdcbaa8",
        baseSha: "944fcff1ce426019e26f9c13a2f395491fff391e",
        startedAt: "2026-12-02T22:39:34.154Z",
        claimedAt: "2026-12-02T22:39:34.154Z",
        archivesAtClaim: [],
      },
      "204": {
        status: "held",
        branch: "factory/issue-204",
        attemptId: "foreign-204",
        baseSha: "1111111111111111111111111111111111111111",
        startedAt: "2026-12-03T20:00:00.000Z",
        claimedAt: "2026-12-03T20:00:00.000Z",
        archivesAtClaim: [],
      },
    };
    ledger.runners[builderId] = {
      agentId: builderId,
      serverId: null,
      role: "lead",
      account: "codex-account-1",
      accountDefinition: "account/codex-1",
      providerType: "codex",
      installation,
      openedAt: "2026-12-03T03:18:25.060Z",
      attempt: 1,
      issue: 157,
      closedAt: null,
      closeReason: null,
      workspaceId: builderWorkspaceId,
    };
    ledger.runners[leadId] = {
      agentId: leadId,
      serverId: null,
      role: "foreman-op",
      account: "claude-account-1",
      accountDefinition: "managed/claude-1",
      providerType: "claude",
      installation,
      openedAt: "2026-12-03T06:23:04.010Z",
      attempt: 1,
      issue: 157,
      closedAt: null,
      closeReason: null,
      workspaceId: leadWorkspaceId,
    };
    ledger.deadlines["runtime-wait:157:parked:abc"] = {
      since: "2026-12-03T11:29:41.613Z",
      deadline: "2026-12-03T12:59:48.742Z",
      firedAt: null,
      breaches: 1,
    };
    ledger.deadlines["runtime-wait:204:building:def"] = {
      since: "2026-12-04T02:00:00.000Z",
      deadline: "2026-12-04T05:00:00.000Z",
      firedAt: null,
      breaches: 0,
    };
    ledger.pendingEvents.push(
      {
        routed: {
          id: "evt-157-building",
          at: "2026-12-03T06:22:21.380Z",
          class: "judgment",
          issue: 157,
          event: {
            kind: "stall",
            issue: 157,
            stage: "building",
            waitingSince: "2026-12-03T03:21:26.693Z",
            deadline: "2026-12-03T06:21:50.332Z",
          },
        },
        queuedAt: "2026-12-03T06:22:21.380Z",
        deliveredAt: "2026-12-03T06:23:04.054Z",
      },
      {
        routed: {
          id: "evt-157-parked",
          at: "2026-12-03T07:07:14.671Z",
          class: "judgment",
          issue: 157,
          event: {
            kind: "stall",
            issue: 157,
            stage: "parked",
            waitingSince: "2026-12-03T06:53:36.767Z",
            deadline: "2026-12-03T07:06:40.453Z",
          },
        },
        queuedAt: "2026-12-03T07:07:14.671Z",
        deliveredAt: null,
      },
      {
        routed: {
          id: "evt-204-unrelated",
          at: "2026-12-04T02:10:00.000Z",
          class: "judgment",
          issue: 204,
          event: {
            kind: "stall",
            issue: 204,
            stage: "building",
            waitingSince: "2026-12-04T02:00:00.000Z",
            deadline: "2026-12-04T02:10:00.000Z",
          },
        },
        queuedAt: "2026-12-04T02:10:00.000Z",
        deliveredAt: null,
      },
    );
  });

  const storedAgents = new Map<string, StoredAgentRecord>([
    [
      builderId,
      {
        id: builderId,
        provider: "codex-account-1",
        cwd: "/tmp/builder-157",
        workspaceId: builderWorkspaceId,
        factoryRunnerProjectId: projectId,
        createdAt: "2026-12-03T03:18:25.060Z",
        updatedAt: "2026-12-03T17:40:00.000Z",
        labels: {},
        lastStatus: "closed",
      },
    ],
    [
      leadId,
      {
        id: leadId,
        provider: "claude-account-1",
        cwd: "/tmp/lead-157",
        workspaceId: leadWorkspaceId,
        factoryRunnerProjectId: projectId,
        createdAt: "2026-12-03T06:23:04.010Z",
        updatedAt: "2026-12-03T17:40:00.000Z",
        labels: {},
        lastStatus: "closed",
      },
    ],
  ]);

  const workspaces = new Map<string, WorkspaceRecord>([
    [
      builderWorkspaceId,
      {
        workspaceId: builderWorkspaceId,
        projectId,
        title: "Builder #157",
        createdAt: "2026-12-03T03:18:25.060Z",
        updatedAt: "2026-12-03T03:18:25.060Z",
        archivedAt: null,
      } as WorkspaceRecord,
    ],
    [
      leadWorkspaceId,
      {
        workspaceId: leadWorkspaceId,
        projectId,
        title: "Lead #157",
        createdAt: "2026-12-03T06:23:04.010Z",
        updatedAt: "2026-12-03T06:23:04.010Z",
        archivedAt: null,
      } as WorkspaceRecord,
    ],
  ]);

  let paused = true;
  let leanPauseId: string | undefined = "pause-157";

  return {
    projectId,
    serverId,
    repository,
    state,
    builderId,
    leadId,
    storedAgents,
    workspaces,
    setPaused(next: boolean, nextPauseId?: string) {
      paused = next;
      leanPauseId = nextPauseId;
    },
    readProject: async () => ({
      mode: "lean" as const,
      repository,
      enabled: true,
      paused,
      cleanupPending: true,
      leanPauseId,
      roles: {},
      workers: {
        planning: true,
        plannerProfileId: null,
        workerProfileId: null,
        reviewerProfileId: null,
      },
      home: { environment: "host" as const, projectId },
    }),
  };
}

describe("paused recovery for closed legacy local runners after machine transition", () => {
  it("settles closed Builder and foreman-op ledger records, stale claim, deadlines, and pending events on a 200 closed GitHub response, stays idempotent on repeat, and preserves foreign custody", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "lean-closed-legacy-"));
    try {
      const fx = await createClosedLegacyFixture(home);
      const rest = vi.fn(async (method: string, route: string) => {
        if (method === "GET" && route === "repos/terran-labs/mira/issues/157") {
          return { status: 200, body: { number: 157, state: "closed" } };
        }
        throw new Error(`Unexpected GitHub call: ${method} ${route}`);
      });

      const runRecovery = () =>
        recoverPausedLean({
          projectId: fx.projectId,
          paseoHome: home,
          serverId: fx.serverId,
          environment: "host",
          readProject: fx.readProject,
          state: fx.state,
          now,
          workspaces: { get: async (id) => fx.workspaces.get(id) ?? null },
          runner: {
            agentStorage: { get: async (id) => fx.storedAgents.get(id) ?? null },
            agentManager: {
              getAgent: () => null,
              hasInFlightRun: () => false,
              cancelAgentRun: vi.fn(),
              closeAgent: vi.fn(),
            },
          },
          github: { rest },
          claimMode: async () => "machine",
          retryMachineClaims: vi.fn(async () => {}),
          canReleaseLeases: vi.fn(async () => false),
        });

      await runRecovery();
      // Repeated cleanup call after settlement is idempotent and makes no further GitHub calls.
      await runRecovery();

      expect(rest).toHaveBeenCalledTimes(1);
      expect(rest).toHaveBeenCalledWith("GET", "repos/terran-labs/mira/issues/157");
      const saved: ExtendedLedger = await fx.state.read(fx.projectId);
      expect(saved.runners[fx.builderId].closedAt).toBe(now().toISOString());
      expect(saved.runners[fx.leadId].closedAt).toBe(now().toISOString());
      expect(saved.runtimeClaims?.["157"]).toBeUndefined();
      expect(saved.deadlines["runtime-wait:157:parked:abc"]).toBeUndefined();
      expect(saved.answeredEvents["evt-157-building"]).toBe(now().toISOString());
      expect(saved.answeredEvents["evt-157-parked"]).toBe(now().toISOString());
      expect(saved.leases[157].released).toBe(true);
      // Foreign lease, unrelated claim, unrelated deadline, and unrelated pending event are preserved.
      expect(saved.leases[204].released).toBe(false);
      expect(saved.runtimeClaims?.["204"]?.attemptId).toBe("foreign-204");
      expect(saved.deadlines["runtime-wait:204:building:def"]).toBeDefined();
      expect(saved.answeredEvents["evt-204-unrelated"]).toBeUndefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("refuses fail-closed on non-200 GitHub status or open issue, and recovers on a later clean retry", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "lean-closed-legacy-open-"));
    try {
      const fx = await createClosedLegacyFixture(home);
      const rest = vi
        .fn()
        .mockResolvedValueOnce({ status: 500, body: { number: 157, state: "closed" } })
        .mockResolvedValueOnce({ status: 200, body: { number: 157, state: "open" } })
        .mockResolvedValueOnce({ status: 200, body: { number: 157, state: "closed" } });

      const runRecovery = () =>
        recoverPausedLean({
          projectId: fx.projectId,
          paseoHome: home,
          serverId: fx.serverId,
          environment: "host",
          readProject: fx.readProject,
          state: fx.state,
          now,
          workspaces: { get: async (id) => fx.workspaces.get(id) ?? null },
          runner: {
            agentStorage: { get: async (id) => fx.storedAgents.get(id) ?? null },
            agentManager: {
              getAgent: () => null,
              hasInFlightRun: () => false,
              cancelAgentRun: vi.fn(),
              closeAgent: vi.fn(),
            },
          },
          github: { rest },
          claimMode: async () => "machine",
          retryMachineClaims: vi.fn(async () => {}),
          canReleaseLeases: vi.fn(async () => false),
        });

      await expect(runRecovery()).rejects.toThrow("machine claims or runners still in custody");
      await expect(runRecovery()).rejects.toThrow("machine claims or runners still in custody");
      const unchanged: ExtendedLedger = await fx.state.read(fx.projectId);
      expect(unchanged.runners[fx.builderId].closedAt).toBeNull();
      expect(unchanged.runtimeClaims?.["157"]?.status).toBe("held");

      // Interrupted/failed pass leaves state intact for a subsequent valid retry.
      await expect(runRecovery()).resolves.toBeUndefined();
      const settled: ExtendedLedger = await fx.state.read(fx.projectId);
      expect(settled.runners[fx.builderId].closedAt).toBe(now().toISOString());
      expect(settled.runtimeClaims?.["157"]).toBeUndefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("refuses fail-closed on conflict claims, missing released lease, replaced claim during GitHub I/O, and resume during the second storage read", async () => {
    // 1. Disputed conflict claim must never be erased.
    const home1 = await mkdtemp(path.join(os.tmpdir(), "lean-closed-legacy-conflict-"));
    try {
      const fx = await createClosedLegacyFixture(home1);
      await fx.state.mutate(fx.projectId, (ledger: ExtendedLedger) => {
        ledger.runtimeClaims!["157"].status = "conflict";
      });
      const rest = vi.fn(async () => ({ status: 200, body: { number: 157, state: "closed" } }));
      await expect(
        recoverPausedLean({
          projectId: fx.projectId,
          paseoHome: home1,
          serverId: fx.serverId,
          environment: "host",
          readProject: fx.readProject,
          state: fx.state,
          now,
          workspaces: { get: async (id) => fx.workspaces.get(id) ?? null },
          runner: {
            agentStorage: { get: async (id) => fx.storedAgents.get(id) ?? null },
            agentManager: {
              getAgent: () => null,
              hasInFlightRun: () => false,
              cancelAgentRun: vi.fn(),
              closeAgent: vi.fn(),
            },
          },
          github: { rest },
          claimMode: async () => "machine",
          retryMachineClaims: vi.fn(async () => {}),
          canReleaseLeases: vi.fn(async () => false),
        }),
      ).rejects.toThrow("machine claims or runners still in custody");
      expect(rest).not.toHaveBeenCalled();
      expect(
        ((await fx.state.read(fx.projectId)) as ExtendedLedger).runtimeClaims?.["157"]?.status,
      ).toBe("conflict");
    } finally {
      await rm(home1, { recursive: true, force: true });
    }

    // 2. Claim replaced and new event queued during GitHub I/O aborts without modifying new state.
    const home2 = await mkdtemp(path.join(os.tmpdir(), "lean-closed-legacy-race-"));
    try {
      const fx = await createClosedLegacyFixture(home2);
      const replaceClaimAndQueueEvent = (ledger: ExtendedLedger) => {
        ledger.runtimeClaims!["157"] = {
          ...ledger.runtimeClaims!["157"],
          attemptId: "replacement-attempt",
        };
        ledger.pendingEvents.push({
          routed: {
            id: "evt-157-new-during-io",
            at: "2026-12-04T02:55:00.000Z",
            class: "judgment",
            issue: 157,
            event: {
              kind: "stall",
              issue: 157,
              stage: "building",
              waitingSince: "2026-12-04T02:54:00.000Z",
              deadline: "2026-12-04T02:55:00.000Z",
            },
          },
          queuedAt: "2026-12-04T02:55:00.000Z",
          deliveredAt: null,
        });
      };
      const rest = vi.fn(async () => {
        await fx.state.mutate(fx.projectId, replaceClaimAndQueueEvent);
        return { status: 200, body: { number: 157, state: "closed" } };
      });
      await expect(
        recoverPausedLean({
          projectId: fx.projectId,
          paseoHome: home2,
          serverId: fx.serverId,
          environment: "host",
          readProject: fx.readProject,
          state: fx.state,
          now,
          workspaces: { get: async (id) => fx.workspaces.get(id) ?? null },
          runner: {
            agentStorage: { get: async (id) => fx.storedAgents.get(id) ?? null },
            agentManager: {
              getAgent: () => null,
              hasInFlightRun: () => false,
              cancelAgentRun: vi.fn(),
              closeAgent: vi.fn(),
            },
          },
          github: { rest },
          claimMode: async () => "machine",
          retryMachineClaims: vi.fn(async () => {}),
          canReleaseLeases: vi.fn(async () => false),
        }),
      ).rejects.toThrow("machine claims or runners still in custody");
      const saved: ExtendedLedger = await fx.state.read(fx.projectId);
      expect(saved.runtimeClaims?.["157"]?.attemptId).toBe("replacement-attempt");
      expect(saved.answeredEvents["evt-157-new-during-io"]).toBeUndefined();
      expect(saved.runners[fx.builderId].closedAt).toBeNull();
    } finally {
      await rm(home2, { recursive: true, force: true });
    }

    // 3. Owner resumes Factory during the second round of agentStorage reads -> aborts without mutating.
    const home3 = await mkdtemp(path.join(os.tmpdir(), "lean-closed-legacy-resume-"));
    try {
      const fx = await createClosedLegacyFixture(home3);
      let storageReads = 0;
      const rest = vi.fn(async () => ({ status: 200, body: { number: 157, state: "closed" } }));
      await expect(
        recoverPausedLean({
          projectId: fx.projectId,
          paseoHome: home3,
          serverId: fx.serverId,
          environment: "host",
          readProject: fx.readProject,
          state: fx.state,
          now,
          workspaces: { get: async (id) => fx.workspaces.get(id) ?? null },
          runner: {
            agentStorage: {
              get: async (id) => {
                storageReads++;
                // First pass reads both runners (reads 1 & 2); resume happens during the second pass (read 3).
                if (storageReads === 3) fx.setPaused(false, undefined);
                return fx.storedAgents.get(id) ?? null;
              },
            },
            agentManager: {
              getAgent: () => null,
              hasInFlightRun: () => false,
              cancelAgentRun: vi.fn(),
              closeAgent: vi.fn(),
            },
          },
          github: { rest },
          claimMode: async () => "machine",
          retryMachineClaims: vi.fn(async () => {}),
          canReleaseLeases: vi.fn(async () => false),
        }),
      ).rejects.toThrow("Factory pause authority changed during cleanup.");
      const saved: ExtendedLedger = await fx.state.read(fx.projectId);
      expect(saved.runners[fx.builderId].closedAt).toBeNull();
      expect(saved.runtimeClaims?.["157"]?.status).toBe("held");
      expect(saved.answeredEvents["evt-157-building"]).toBeUndefined();
    } finally {
      await rm(home3, { recursive: true, force: true });
    }

    // 4. Owner resumes Factory AFTER the final outer pause check while state.mutate is queued -> beforeCommit aborts.
    const home4 = await mkdtemp(path.join(os.tmpdir(), "lean-closed-legacy-queued-resume-"));
    try {
      const fx = await createClosedLegacyFixture(home4);
      const rest = vi.fn(async () => ({ status: 200, body: { number: 157, state: "closed" } }));
      const queuedState: LeanStateStore = {
        read: (id) => fx.state.read(id),
        mutate: async (id, change, expectedRevision, beforeCommit) => {
          // Simulate resume arriving after outer requirePaused() passed while mutate is waiting in the write queue.
          fx.setPaused(false, undefined);
          return fx.state.mutate(id, change, expectedRevision, beforeCommit);
        },
      };
      await expect(
        recoverPausedLean({
          projectId: fx.projectId,
          paseoHome: home4,
          serverId: fx.serverId,
          environment: "host",
          readProject: fx.readProject,
          state: queuedState,
          now,
          workspaces: { get: async (id) => fx.workspaces.get(id) ?? null },
          runner: {
            agentStorage: { get: async (id) => fx.storedAgents.get(id) ?? null },
            agentManager: {
              getAgent: () => null,
              hasInFlightRun: () => false,
              cancelAgentRun: vi.fn(),
              closeAgent: vi.fn(),
            },
          },
          github: { rest },
          claimMode: async () => "machine",
          retryMachineClaims: vi.fn(async () => {}),
          canReleaseLeases: vi.fn(async () => false),
        }),
      ).rejects.toThrow("Factory pause authority changed during cleanup.");
      const saved: ExtendedLedger = await fx.state.read(fx.projectId);
      expect(saved.runners[fx.builderId].closedAt).toBeNull();
      expect(saved.runtimeClaims?.["157"]?.status).toBe("held");
      expect(saved.answeredEvents["evt-157-building"]).toBeUndefined();
    } finally {
      await rm(home4, { recursive: true, force: true });
    }

    // 5. Shared ProjectFactoryStateStore lifecycle lock serializes cleanup through ledger rename against concurrent resume.
    const home5 = await mkdtemp(path.join(os.tmpdir(), "lean-closed-legacy-lock-"));
    try {
      const fx = await createClosedLegacyFixture(home5);
      const stateFile = projectFactoryStatePath(home5);
      const serviceStore = new ProjectFactoryStateStore(stateFile);
      const bootstrapStore = new ProjectFactoryStateStore(stateFile);
      await serviceStore.mutate((file) => {
        file.projects[fx.projectId] = {
          mode: "lean",
          repository: fx.repository,
          enabled: true,
          paused: true,
          cleanupPending: true,
          leanPauseId: "de5051b9-31c8-4eb1-b5e8-237a6465a817",
          roles: {},
          workers: {
            planning: true,
            plannerProfileId: null,
            workerProfileId: null,
            reviewerProfileId: null,
          },
          home: { environment: "host", projectId: fx.projectId },
        };
      });

      const order: string[] = [];
      let resumePromise: Promise<void> | null = null;
      const runConcurrentResume = async () => {
        await serviceStore.mutate((file) => {
          file.projects[fx.projectId].paused = false;
          delete file.projects[fx.projectId].leanPauseId;
        });
        order.push("resume-committed");
      };
      const delay = () =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, 25);
        });
      const slowRenameState: LeanStateStore = {
        read: (id) => fx.state.read(id),
        mutate: (id, change, expectedRevision, beforeCommit) =>
          fx.state.mutate(id, change, expectedRevision, async () => {
            if (beforeCommit) await beforeCommit();
            // Immediately after beforeCommit returns and BEFORE ledger atomic write/rename completes,
            // trigger a concurrent resume on the separate ProjectFactoryStateStore instance.
            order.push("beforeCommit-passed");
            resumePromise = runConcurrentResume();
            await delay();
            order.push("ledger-committing");
          }),
      };

      const rest = vi.fn(async () => ({ status: 200, body: { number: 157, state: "closed" } }));
      await recoverPausedLean({
        projectId: fx.projectId,
        paseoHome: home5,
        serverId: fx.serverId,
        environment: "host",
        readProject: async () => (await bootstrapStore.read()).projects[fx.projectId],
        withLifecycleLock: (operation) => bootstrapStore.withLock(operation),
        state: slowRenameState,
        now,
        workspaces: { get: async (id) => fx.workspaces.get(id) ?? null },
        runner: {
          agentStorage: { get: async (id) => fx.storedAgents.get(id) ?? null },
          agentManager: {
            getAgent: () => null,
            hasInFlightRun: () => false,
            cancelAgentRun: vi.fn(),
            closeAgent: vi.fn(),
          },
        },
        github: { rest },
        claimMode: async () => "machine",
        retryMachineClaims: vi.fn(async () => {}),
        canReleaseLeases: vi.fn(async () => false),
      });
      order.push("cleanup-finished");
      await resumePromise;

      expect(order).toEqual([
        "beforeCommit-passed",
        "ledger-committing",
        "cleanup-finished",
        "resume-committed",
      ]);
      expect((await fx.state.read(fx.projectId)).runners[fx.builderId].closedAt).toBe(
        now().toISOString(),
      );
      expect((await serviceStore.read()).projects[fx.projectId].paused).toBe(false);
    } finally {
      await rm(home5, { recursive: true, force: true });
    }
  });

  it("refuses fail-closed when a runner still has a session-host applied sequence, missing lease, or machine hostBuilderAssignment", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "lean-closed-legacy-hosted-"));
    try {
      const fx = await createClosedLegacyFixture(home);
      const applied = createAppliedSeqStore(sessionHostPaths(home));
      await applied.write(fx.builderId, { hostId: "host-1", lastAppliedSeq: 42 });
      const rest = vi.fn(async () => ({ status: 200, body: { number: 157, state: "closed" } }));

      await expect(
        recoverPausedLean({
          projectId: fx.projectId,
          paseoHome: home,
          serverId: fx.serverId,
          environment: "host",
          readProject: fx.readProject,
          state: fx.state,
          now,
          workspaces: { get: async (id) => fx.workspaces.get(id) ?? null },
          runner: {
            agentStorage: { get: async (id) => fx.storedAgents.get(id) ?? null },
            agentManager: {
              getAgent: () => null,
              hasInFlightRun: () => false,
              cancelAgentRun: vi.fn(),
              closeAgent: vi.fn(),
            },
          },
          github: { rest },
          claimMode: async () => "machine",
          retryMachineClaims: vi.fn(async () => {}),
          canReleaseLeases: vi.fn(async () => false),
        }),
      ).rejects.toThrow("machine claims or runners still in custody");
      expect(rest).not.toHaveBeenCalled();

      const home2 = await mkdtemp(path.join(os.tmpdir(), "lean-closed-legacy-machine-"));
      try {
        const fx2 = await createClosedLegacyFixture(home2);
        await fx2.state.mutate(fx2.projectId, (ledger) => {
          delete ledger.leases[157];
        });
        await expect(
          recoverPausedLean({
            projectId: fx2.projectId,
            paseoHome: home2,
            serverId: fx2.serverId,
            environment: "host",
            readProject: fx2.readProject,
            state: fx2.state,
            now,
            workspaces: { get: async (id) => fx2.workspaces.get(id) ?? null },
            runner: {
              agentStorage: { get: async (id) => fx2.storedAgents.get(id) ?? null },
              agentManager: {
                getAgent: () => null,
                hasInFlightRun: () => false,
                cancelAgentRun: vi.fn(),
                closeAgent: vi.fn(),
              },
            },
            github: { rest },
            claimMode: async () => "machine",
            retryMachineClaims: vi.fn(async () => {}),
            canReleaseLeases: vi.fn(async () => false),
          }),
        ).rejects.toThrow("machine claims or runners still in custody");
      } finally {
        await rm(home2, { recursive: true, force: true });
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

function createLeadFixture(paseoHome: string) {
  const projectId = "fixture";
  const state = createLeanStateStore(paseoHome);
  const briefs: string[] = [];
  const applyDecision = vi.fn<OperationRuntimeInput["actions"]["applyDecision"]>(async () => {});
  const prompt = vi.fn<OperationRuntimeInput["runners"]["prompt"]>(async () => "sent");
  const lastReply = vi.fn<OperationRuntimeInput["runners"]["lastReply"]>(async () => null);
  const statusListeners = new Set<(runner: RunnerRef, status: RunnerStatus) => void>();
  let receiptTurnId: string | null = null;
  const input: OperationRuntimeInput = {
    paseoHome,
    projectId,
    state,
    now,
    status: async () => ({
      projectId,
      mode: "lean",
      installation: "host/fixture",
      revision: 0,
      lanes: [],
      issues: [],
      escalations: [],
      alerts: [],
    }),
    holdsIntake: async () => true,
    ownerThread: async () => "conversational-lead",
    candidate: async () => null,
    questions: { readQuestions: async () => [], mutateQuestions: vi.fn(async () => []) },
    actions: {
      applyDecision,
      describeWait: async () => ({ issue: 157, stage: "building" }),
      retryWait: vi.fn(async () => {}),
      postSendBack: async () => {},
      sendBackToBuilder: async () => {},
    },
    runners: {
      async open({ issue, role, brief, privateAcceptance }) {
        briefs.push(brief);
        const runner = {
          agentId: `session-${briefs.length}`,
          role,
          ...(privateAcceptance && { privateAcceptance }),
          issue,
          serverId: null,
          account: null,
          accountDefinition: null,
          providerType: null,
          openedAt: now().toISOString(),
          attempt: 1,
          closedAt: null,
          closeReason: null,
        };
        await state.mutate(projectId, (ledger) => {
          ledger.runners[runner.agentId] = runner;
        });
        return runner;
      },
      prompt,
      close: vi.fn(async (runner) => {
        await state.mutate(projectId, (ledger) => {
          ledger.runners[runner.agentId].closedAt = now().toISOString();
        });
        return { closed: true as const };
      }),
      reattach: async () => ({ attached: [], gone: [] }),
      lastReply,
      async lastReplyReceipt(runner) {
        const text = await lastReply(runner);
        if (!text) return null;
        return { text, id: receiptTurnId ?? "" };
      },
      onStatus(listener) {
        statusListeners.add(listener);
        return () => statusListeners.delete(listener);
      },
    },
  };
  return {
    state,
    briefs,
    applyDecision,
    prompt,
    lastReply,
    setReceiptTurnId(id: string | null) {
      receiptTurnId = id;
    },
    emitStatus(runner: RunnerRef, status: RunnerStatus) {
      for (const listener of statusListeners) listener(runner, status);
    },
    open: () => createOperationRuntime(input),
  };
}

describe("operational Factory Lead reply parsing and bounded invalid-reply recovery", () => {
  it("accepts a prose preamble followed by a single trailing fenced JSON decision", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "lean-lead-fenced-"));
    try {
      const fx = createLeadFixture(home);
      const operations = fx.open();
      const event = await operations.router.route({
        kind: "stall",
        issue: 157,
        stage: "building",
        waitingSince: "2026-12-03T03:21:26.693Z",
        deadline: "2026-12-03T06:21:50.332Z",
      });
      await operations.reconcile();
      const runner = (await fx.state.read("fixture")).runners["session-1"];
      expect(fx.briefs[0]).toContain("You have no tools in this session");
      expect(fx.briefs[0]).toContain('kind "replan" (issue, reason)');

      fx.setReceiptTurnId("turn-1");
      fx.lastReply.mockResolvedValueOnce(
        [
          "The builder has stalled for three hours without pushing.",
          "",
          "```json",
          JSON.stringify({
            method: "decide",
            input: {
              decision: { kind: "replan", issue: 157, reason: "Restart with a narrower plan." },
            },
          }),
          "```",
        ].join("\n"),
      );

      await operations.onRunnerIdle(runner);
      expect(fx.applyDecision).toHaveBeenCalledOnce();
      expect((await fx.state.read("fixture")).answeredEvents[event.id]).toBe(now().toISOString());
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("rejects inline conflicting decisions and two decisions inside one fence, prompts on schema-invalid replies, and accepts a corrected turn", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "lean-lead-retry-"));
    try {
      const fx = createLeadFixture(home);
      const operations = fx.open();
      const event = await operations.router.route({
        kind: "stall",
        issue: 157,
        stage: "building",
        waitingSince: "2026-12-03T03:21:26.693Z",
        deadline: "2026-12-03T06:21:50.332Z",
      });
      await operations.reconcile();
      const runner = (await fx.state.read("fixture")).runners["session-1"];

      // 1. Inline first decision on prose line + standalone trailing second decision -> rejected as ambiguous.
      const inlineConflict = [
        `Avoid ${JSON.stringify({
          method: "decide",
          input: { decision: { kind: "block", issue: 157, reason: "First inline" } },
        })}`,
        JSON.stringify({
          method: "decide",
          input: { decision: { kind: "replan", issue: 157, reason: "Second trailing" } },
        }),
      ].join("\n");
      fx.setReceiptTurnId("turn-1");
      fx.lastReply.mockResolvedValue(inlineConflict);
      await operations.onRunnerIdle(runner);
      await operations.onRunnerIdle(runner);
      expect(fx.prompt).toHaveBeenCalledTimes(1);
      expect(fx.applyDecision).not.toHaveBeenCalled();

      // 2. Two conflicting decisions inside a single fenced block -> rejected as ambiguous.
      const doubleInOneFence = [
        "```json",
        JSON.stringify({
          method: "decide",
          input: { decision: { kind: "block", issue: 157, reason: "First" } },
        }),
        JSON.stringify({
          method: "decide",
          input: { decision: { kind: "replan", issue: 157, reason: "Second" } },
        }),
        "```",
      ].join("\n");
      fx.setReceiptTurnId("turn-2");
      fx.lastReply.mockResolvedValue(doubleInOneFence);
      await operations.onRunnerIdle(runner);
      await operations.onRunnerIdle(runner);
      expect(fx.prompt).toHaveBeenCalledTimes(2);
      expect(fx.applyDecision).not.toHaveBeenCalled();

      // 3. Corrected standalone trailing JSON object on turn 3 -> succeeds cleanly.
      fx.setReceiptTurnId("turn-3");
      fx.lastReply.mockResolvedValue(
        `Decision ready.\n${JSON.stringify({
          method: "decide",
          input: { decision: { kind: "replan", issue: 157, reason: "Corrected shape." } },
        })}`,
      );
      await operations.onRunnerIdle(runner);
      expect(fx.applyDecision).toHaveBeenCalledOnce();
      expect((await fx.state.read("fixture")).answeredEvents[event.id]).toBe(now().toISOString());
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("counts identical invalid replies on new turns toward exhaustion without stranding the session, while ignoring repeated idle ticks for the same turn", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "lean-lead-identical-turns-"));
    try {
      const fx = createLeadFixture(home);
      const operations = fx.open();
      await operations.router.route({
        kind: "stall",
        issue: 157,
        stage: "building",
        waitingSince: "2026-12-03T03:21:26.693Z",
        deadline: "2026-12-03T06:21:50.332Z",
      });
      await operations.reconcile();
      const runner = (await fx.state.read("fixture")).runners["session-1"];

      // Same invalid text returned on three separate completed turns (schema-invalid decision string).
      const identicalBadReply = JSON.stringify({
        method: "decide",
        input: { decision: "replan", issue: 157, reason: "Wrong shape" },
      });
      fx.lastReply.mockResolvedValue(identicalBadReply);

      // Turn 1: sends retry 1; repeated idle for Turn 1 is ignored.
      fx.setReceiptTurnId("turn-1");
      await operations.onRunnerIdle(runner);
      await operations.onRunnerIdle(runner);
      expect(fx.prompt).toHaveBeenCalledTimes(1);

      // Turn 2 (identical text, new turn id): sends retry 2; repeated idle for Turn 2 is ignored.
      fx.setReceiptTurnId("turn-2");
      await operations.onRunnerIdle(runner);
      await operations.onRunnerIdle(runner);
      expect(fx.prompt).toHaveBeenCalledTimes(2);

      // Turn 3 (identical text, new turn id): retries exhausted -> throws once, then skips duplicate idle ticks.
      fx.setReceiptTurnId("turn-3");
      await expect(operations.onRunnerIdle(runner)).rejects.toThrow(
        "Factory Lead returned an invalid decision schema.",
      );
      await expect(operations.onRunnerIdle(runner)).resolves.toBeUndefined();
      expect(fx.prompt).toHaveBeenCalledTimes(2);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("fails closed within bounded scan work on brace-heavy adversarial input", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "lean-lead-dos-"));
    try {
      const fx = createLeadFixture(home);
      fx.prompt.mockResolvedValue("gone");
      const operations = fx.open();
      await operations.router.route({
        kind: "stall",
        issue: 157,
        stage: "building",
        waitingSince: "2026-12-03T03:21:26.693Z",
        deadline: "2026-12-03T06:21:50.332Z",
      });
      await operations.reconcile();
      const runner = (await fx.state.read("fixture")).runners["session-1"];

      const adversarial = `${"{".repeat(40_000)}\n${JSON.stringify({
        method: "decide",
        input: { decision: { kind: "replan", issue: 157, reason: "Hidden behind braces" } },
      })}`;
      fx.setReceiptTurnId("turn-dos");
      fx.lastReply.mockResolvedValue(adversarial);

      const started = Date.now();
      await expect(operations.onRunnerIdle(runner)).rejects.toThrow(
        "Factory Lead returned an invalid decision. Expected one JSON object.",
      );
      expect(Date.now() - started).toBeLessThan(1000);
      expect(fx.applyDecision).not.toHaveBeenCalled();

      // An unterminated opening JSON fence ending right at the object's `}` must never dispatch.
      const unclosedSingleFence = [
        "```json",
        JSON.stringify({
          method: "decide",
          input: { decision: { kind: "replan", issue: 157, reason: "Unterminated fence" } },
        }),
      ].join("\n");
      fx.setReceiptTurnId("turn-unclosed-fence");
      fx.lastReply.mockResolvedValue(unclosedSingleFence);
      await expect(operations.onRunnerIdle(runner)).rejects.toThrow(
        "Factory Lead returned an invalid decision. Expected one JSON object.",
      );
      expect(fx.applyDecision).not.toHaveBeenCalled();

      // A four-space-indented backtick line is code content, not a closing fence; the decision at EOF stays inside the unterminated fence.
      const indentedApparentCloser = [
        "```json",
        "    ```",
        JSON.stringify({
          method: "decide",
          input: { decision: { kind: "replan", issue: 157, reason: "Four-space apparent closer" } },
        }),
      ].join("\n");
      fx.setReceiptTurnId("turn-indented-closer");
      fx.lastReply.mockResolvedValue(indentedApparentCloser);
      await expect(operations.onRunnerIdle(runner)).rejects.toThrow(
        "Factory Lead returned an invalid decision. Expected one JSON object.",
      );
      expect(fx.applyDecision).not.toHaveBeenCalled();

      // A closing fence followed by non-ASCII whitespace (U+00A0) is not a valid CommonMark closer; both mid-reply and trailing forms must fail closed.
      const nbspApparentCloser = [
        "```json",
        "```\u00A0",
        JSON.stringify({
          method: "decide",
          input: { decision: { kind: "replan", issue: 157, reason: "NBSP apparent closer" } },
        }),
      ].join("\n");
      fx.setReceiptTurnId("turn-nbsp-closer");
      fx.lastReply.mockResolvedValue(nbspApparentCloser);
      await expect(operations.onRunnerIdle(runner)).rejects.toThrow(
        "Factory Lead returned an invalid decision. Expected one JSON object.",
      );
      expect(fx.applyDecision).not.toHaveBeenCalled();

      const nbspTrailingCloser = [
        "```json",
        JSON.stringify({
          method: "decide",
          input: { decision: { kind: "replan", issue: 157, reason: "NBSP trailing closer" } },
        }),
        "```\u00A0",
      ].join("\n");
      fx.setReceiptTurnId("turn-nbsp-trailing-closer");
      fx.lastReply.mockResolvedValue(nbspTrailingCloser);
      await expect(operations.onRunnerIdle(runner)).rejects.toThrow(
        "Factory Lead returned an invalid decision. Expected one JSON object.",
      );
      expect(fx.applyDecision).not.toHaveBeenCalled();

      // Fence-heavy malformed input (many openers, ending right at `}` with no closing fence) also fails closed without quadratic backtracking.
      const fenceHeavy = `${"```json\n".repeat(10_000)}${JSON.stringify({
        method: "decide",
        input: { decision: { kind: "replan", issue: 157, reason: "Unclosed fence" } },
      })}`;
      fx.setReceiptTurnId("turn-fence-dos");
      fx.lastReply.mockResolvedValue(fenceHeavy);
      const fenceStarted = Date.now();
      await expect(operations.onRunnerIdle(runner)).rejects.toThrow(
        "Factory Lead returned an invalid decision. Expected one JSON object.",
      );
      expect(Date.now() - fenceStarted).toBeLessThan(1000);
      expect(fx.applyDecision).not.toHaveBeenCalled();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("joins only contiguous nonoverlapping same-turn rows in AgentManager.getLastAssistantMessageReceipt even if durable store overlaps or advances", async () => {
    const agentId = "87621aa4-5e0a-52cd-813b-a85c09ccef91";
    const liveStore = new InMemoryAgentTimelineStore();
    liveStore.initialize(agentId, {
      rows: [
        {
          seq: 2,
          timestamp: now().toISOString(),
          turnId: "t1",
          item: { type: "assistant_message", text: "part2" },
        },
        {
          seq: 3,
          timestamp: now().toISOString(),
          turnId: "t1",
          item: { type: "assistant_message", text: "part3" },
        },
      ],
    });
    const durableRows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: now().toISOString(),
        turnId: "t1",
        item: { type: "assistant_message", text: "part1" },
      },
      // Overlapping rows (seq 2, 3) plus a newer turn (seq 4, turnId t2) committed concurrently during the durable read.
      {
        seq: 2,
        timestamp: now().toISOString(),
        turnId: "t1",
        item: { type: "assistant_message", text: "part2" },
      },
      {
        seq: 3,
        timestamp: now().toISOString(),
        turnId: "t1",
        item: { type: "assistant_message", text: "part3" },
      },
      {
        seq: 4,
        timestamp: now().toISOString(),
        turnId: "t2",
        item: { type: "assistant_message", text: "newer-turn" },
      },
    ];
    const durableStore = {
      getCommittedRows: vi.fn(async () => durableRows),
      getLastAssistantMessage: vi.fn(async () => "newer-turn"),
      getLastItem: vi.fn(async () => durableRows.at(-1)?.item ?? null),
    } as unknown as AgentTimelineStore;

    const manager = new AgentManager({
      clients: {},
      timelineStore: liveStore,
      durableTimelineStore: durableStore,
      logger: createTestLogger(),
    });
    try {
      const receipt = await manager.getLastAssistantMessageReceipt(agentId);
      expect(receipt).toEqual({ text: "part1part2part3", id: "timeline:3:t1" });
    } finally {
      await manager.flush();
    }
  });

  it("reads production lastReplyReceipt from a single snapshot without pairing old text with a newer turn ID, including private acceptance replies", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "lean-adapter-receipt-"));
    try {
      const storage = new AgentStorage(path.join(home, "agents"), createTestLogger());
      const projectId = "prj_mira";
      const workspaceId = "wks_lead_157";
      const normalId = "87621aa4-5e0a-52cd-813b-a85c09ccef91";
      const acceptanceId = "11111111-2222-4333-8444-555555555555";
      const baseRecord = {
        cwd: home,
        workspaceId,
        provider: "claude-account-1",
        factoryRunnerProjectId: projectId,
        config: {
          provider: "claude-account-1",
          cwd: home,
          toolAccess: "none" as const,
          modeId: "default",
        },
        createdAt: now().toISOString(),
        updatedAt: now().toISOString(),
        labels: {},
        lastStatus: "idle" as const,
      };
      await storage.upsert({ ...baseRecord, id: normalId });
      await storage.upsert({ ...baseRecord, id: acceptanceId });
      await storage.recordFactoryRunnerProject(normalId, projectId);
      await storage.recordFactoryRunnerProject(acceptanceId, projectId, undefined, true);

      let currentTurn = 1;
      const getLastAssistantMessageReceipt = vi.fn(async () => {
        const snapshot = { text: "old invalid reply", id: `timeline:2:turn-${currentTurn}` };
        // Simulate a new turn starting right after the atomic snapshot was captured.
        currentTurn = 2;
        return snapshot;
      });
      const readFactoryAcceptanceReplyReceipt = vi.fn(async (agentId: string) => {
        const rec = await storage.get(agentId);
        if (!rec?.factoryAcceptanceReply) return null;
        return {
          text: rec.factoryAcceptanceReply,
          id: `acceptance:${rec.factoryAcceptanceReplySeq ?? 0}`,
        };
      });

      const state = createLeanStateStore(home);
      const normalRunner: RunnerRef = {
        agentId: normalId,
        role: "foreman-op",
        serverId: null,
        account: "claude-account-1",
        accountDefinition: "managed/claude-1",
        providerType: "claude",
        openedAt: now().toISOString(),
        attempt: 1,
      };
      const accRunner: RunnerRef = {
        ...normalRunner,
        agentId: acceptanceId,
        privateAcceptance: true,
      };
      await state.mutate(projectId, (ledger) => {
        ledger.runners[normalId] = {
          ...normalRunner,
          issue: 157,
          closedAt: null,
          closeReason: null,
          workspaceId,
        };
        ledger.runners[acceptanceId] = {
          ...accRunner,
          issue: 157,
          closedAt: null,
          closeReason: null,
          workspaceId,
        };
      });

      const runtime = createLocalRunnerRuntime({
        projectId,
        repository: "terran-labs/mira",
        installation: `srv_m2/${projectId}`,
        state,
        now,
        listProviderAccounts: () => [],
        readSettings: () => ({}),
        readProfiles: () => [],
        resolveWorkspace: async () => ({ workspaceId, cwd: home }),
        workspaces: {
          get: async () =>
            ({
              workspaceId,
              projectId,
              archivedAt: null,
            }) as WorkspaceRecord,
        },
        agentStorage: storage,
        createAgent: vi.fn() as never,
        logger: createTestLogger(),
        agentManager: {
          getAgent: () => null,
          getLastAssistantMessageReceipt,
          readFactoryAcceptanceReplyReceipt,
        } as never,
      });

      const receipt1 = await runtime.runners.lastReplyReceipt!(normalRunner);
      expect(receipt1).toEqual({ text: "old invalid reply", id: "timeline:2:turn-1" });

      // Private acceptance storage increments factoryAcceptanceReplySeq even on identical reply text.
      await storage.recordFactoryAcceptanceReply(acceptanceId, "same invalid text");
      const acc1 = await runtime.runners.lastReplyReceipt!(accRunner);
      expect(acc1).toEqual({ text: "same invalid text", id: "acceptance:1" });
      await storage.recordFactoryAcceptanceReply(acceptanceId, "same invalid text");
      const acc2 = await runtime.runners.lastReplyReceipt!(accRunner);
      expect(acc2).toEqual({ text: "same invalid text", id: "acceptance:2" });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
