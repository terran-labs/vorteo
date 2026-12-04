import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { pausedRunnerRequestFile } from "@getpaseo/server/factory-project";
import type { HostedSessionRouting } from "../../session-host/hosted-agent-client.js";
import {
  FactoryManagedCodexBindingSchema,
  type FactoryManagedCodexBinding,
} from "../../session-host/protocol.js";
import type { AgentManager } from "../../agent/agent-manager.js";
import type { AgentStorage } from "../../agent/agent-storage.js";
import { createAppliedSeqStore } from "../../session-host/applied-store.js";
import {
  readFactoryCloseHost,
  readFactoryCloseIntent,
  sessionHostPaths,
} from "../../session-host/host-files.js";
import { HostedAgentSession } from "../../session-host/hosted-agent-session.js";
import type { WorkspaceRegistry } from "../../workspace-registry.js";
import type { FactoryGitHub } from "../project/claims.js";
import {
  ProjectFactoryStateStore,
  projectFactoryStatePath,
  type ClaimState,
  type ProjectState,
} from "../project/state.js";
import { releasePausedLease } from "./issue-comments.js";
import type { LaunchLedger } from "./runners.js";
import type { SecurityLedger } from "./security-runtime.js";
import type { LeanStateStore, PausedRunnerRecovery, RunnerRef } from "./types.js";
import { createLeanStateStore } from "./state.js";
import { isRunnerRepository } from "./runner-workspaces.js";

export async function settleLeanStop(
  stages: readonly ((failed: boolean) => void | Promise<void>)[],
): Promise<void> {
  const errors: unknown[] = [];
  for (const stage of stages) {
    try {
      await stage(errors.length > 0);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "Factory stop failed during cleanup.");
}

interface PauseRecovery {
  recovery?: PausedRunnerRecovery;
  sessions?: HostedSessionRouting;
  projectId: string;
  paseoHome?: string;
  serverId: string;
  environment?: NonNullable<ProjectState["home"]>["environment"];
  readProject(): Promise<ProjectState | undefined>;
  withLifecycleLock?<T>(operation: () => Promise<T>): Promise<T>;
  runner: {
    agentManager: Pick<AgentManager, "hasInFlightRun" | "cancelAgentRun" | "closeAgent"> & {
      getAgent(id: string): {
        workspaceId?: string | null;
        provider: string;
        session?: { isDurablyHosted?(): boolean } | null;
      } | null;
    };
    agentStorage: Pick<AgentStorage, "get">;
  };
  workspaces: Pick<WorkspaceRegistry, "get">;
  state: LeanStateStore;
  github: FactoryGitHub;
  claimMode(repository: string): Promise<"legacy" | "machine" | "unverified">;
  retryMachineClaims?(repository: string): Promise<void>;
  canReleaseLeases(repository: string): Promise<boolean>;
  now(): Date;
}

async function readOperatorRequest(paseoHome: string, requestId: string): Promise<unknown> {
  const uid = process.getuid?.();
  const dir = await lstat(paseoHome);
  if (uid === undefined || dir.uid !== uid || !dir.isDirectory() || dir.mode & 0o077)
    throw new Error("Recovery requires an owner-private Host home.");
  const file = await open(
    join(paseoHome, pausedRunnerRequestFile(requestId)),
    constants.O_NOFOLLOW | constants.O_RDONLY | constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== uid || info.mode & 0o077 || info.size > 65536)
      throw new Error("Invalid local recovery request.");
    return JSON.parse(await file.readFile("utf8"));
  } finally {
    await file.close();
  }
}

function sealedRunner(ledger: LaunchLedger, agentId: string) {
  const runner = ledger.runners[agentId];
  if (
    !runner?.workspaceId ||
    runner.agentId !== agentId ||
    runner.serverId !== null ||
    !runner.account ||
    runner.providerType !== "codex" ||
    !Number.isSafeInteger(runner.attempt) ||
    runner.attempt < 1 ||
    !Number.isFinite(Date.parse(runner.openedAt)) ||
    (runner.closedAt !== null && !Number.isFinite(Date.parse(runner.closedAt)))
  )
    return null;
  return { ...runner, workspaceId: runner.workspaceId, account: runner.account };
}

type RecoveryLedger = LaunchLedger &
  SecurityLedger & {
    mergeIntents?: Record<string, { issue: number }>;
    runtimeClaims?: Record<string, ClaimState>;
    runtimeMerges?: Record<number, { settled?: boolean }>;
    pausedHostReleaseIntents?: Record<number, unknown>;
  };

const closedGitHubIssueSchema = z.object({
  number: z.number().int().positive(),
  state: z.enum(["open", "closed"]),
  pull_request: z.unknown().optional(),
});

function hasPendingLaunch(ledger: RecoveryLedger, agentId: string): boolean {
  return (
    Object.values(ledger.pendingRunnerLaunches ?? {}).some(
      (row) => row.runner.agentId === agentId,
    ) ||
    Object.values(ledger.runtimeSecurityLaunches ?? {}).some(
      (row) => row.binding.runner.agentId === agentId,
    )
  );
}

function runnerBoundary(role: RunnerRef["role"]) {
  return role === "lead" ? "checkout-write" : "no-tool-effects";
}

/** Startup preserves only a managed orphan the native operator can recover later. */
export function createFactoryOrphanRetention(
  paseoHome: string,
  workspaces: Pick<WorkspaceRegistry, "get">,
  installation: { environment: "host" | "container" } | null,
) {
  if (installation?.environment !== "host") return undefined;
  const projects = new ProjectFactoryStateStore(projectFactoryStatePath(paseoHome));
  const state = createLeanStateStore(paseoHome);
  let candidates: Promise<Array<{ projectId: string; ledger: RecoveryLedger }>> | undefined;

  async function readCandidates() {
    const { projects: entries } = await projects.read();
    const native = Object.entries(entries).filter(
      ([projectId, project]) =>
        project.enabled &&
        project.paused &&
        project.cleanupPending &&
        project.mode === "lean" &&
        project.home?.environment === "host" &&
        project.home.projectId === projectId,
    );
    return Promise.all(
      native.map(async ([projectId]) => ({
        projectId,
        ledger: await state.read(projectId),
      })),
    );
  }

  return async (agentId: string, binding: FactoryManagedCodexBinding) => {
    candidates ??= readCandidates();
    const applicable: string[] = [];
    for (const { projectId, ledger } of await candidates) {
      const runner = sealedRunner(ledger, agentId);
      if (
        runner?.closedAt !== null ||
        runner.account !== binding.providerId ||
        runner.accountDefinition !== binding.accountKey ||
        runnerBoundary(runner.role) !== binding.boundary ||
        hasPendingLaunch(ledger, agentId)
      )
        continue;
      const workspace = await workspaces.get(runner.workspaceId);
      if (workspace?.projectId === projectId && !workspace.archivedAt) applicable.push(projectId);
    }
    return applicable.length === 1;
  };
}

async function hostedBinding(
  sessions: HostedSessionRouting,
  runner: NonNullable<ReturnType<typeof sealedRunner>>,
) {
  const placement = {
    providerId: runner.account,
    boundary: runnerBoundary(runner.role),
  };
  const account = await sessions.resolveFactoryManagedCodexAccount?.(placement.providerId);
  const binding = FactoryManagedCodexBindingSchema.parse({
    ...account,
    boundary: placement.boundary,
  });
  if (
    binding.providerId !== placement.providerId ||
    binding.accountKey !== runner.accountDefinition
  )
    throw new Error("The Factory provider binding changed.");
  return binding;
}

async function requireMissingAgent(input: PauseRecovery, workspaceId: string, agentId: string) {
  const workspace = await input.workspaces.get(workspaceId);
  if (
    !workspace ||
    workspace.projectId !== input.projectId ||
    workspace.archivedAt ||
    input.runner.agentManager.getAgent(agentId) ||
    input.runner.agentManager.hasInFlightRun(agentId) ||
    (await input.runner.agentStorage.get(agentId))
  )
    throw new Error("The agent record or workspace differs from the sealed launch.");
}

/** Require durable evidence from the original Host before clearing an absent agent. */
async function resolveHostedOrphan(
  input: PauseRecovery,
  repository: string,
  requirePaused: () => Promise<void>,
) {
  const { recovery, paseoHome, sessions, state, projectId, serverId } = input;
  if (!recovery || !sessions || !paseoHome || input.environment !== "host")
    throw new Error("Missing native Host recovery authority.");
  const { agentId, pauseId, requestId } = recovery;
  const ticket = await readOperatorRequest(paseoHome, requestId);
  const paths = sessionHostPaths(paseoHome);
  const applied = createAppliedSeqStore(paths);
  const hostId = (await applied.read(agentId))?.hostId;
  const verify = async () => {
    await requirePaused();
    const project = await input.readProject();
    const ledger: LaunchLedger & SecurityLedger = await state.read(projectId);
    const runner = sealedRunner(ledger, agentId);
    if (!runner) throw new Error("No sealed local Codex launch matches this agent.");
    if (
      !project?.cleanupPending ||
      project.leanPauseId !== pauseId ||
      project.home?.environment !== "host" ||
      project.home.projectId !== projectId ||
      !isDeepStrictEqual(ticket, { ...recovery, projectId, serverId, repository, runner }) ||
      hasPendingLaunch(ledger, agentId)
    )
      throw new Error(
        "The paused project or sealed runner identity differs from the operator request.",
      );
    await requireMissingAgent(input, runner.workspaceId, agentId);
    if (sessions.adoptions?.has(agentId) || (await applied.read(agentId))?.hostId !== hostId)
      throw new Error("Cannot verify the original session Host.");
    return runner;
  };
  const runner = await verify();
  // A completed ledger close only needs the remaining pause cleanup, including on upgrades.
  if (runner.closedAt !== null) return;
  const binding = await hostedBinding(sessions, runner);
  const scope = { pauseId, sessionId: agentId, binding };
  let expectedHost = hostId;
  let closedBy = await readFactoryCloseHost(paths.directory, scope);
  if (!closedBy) {
    const intentHost = await readFactoryCloseIntent(paths.directory, scope);
    if (intentHost && hostId && intentHost !== hostId)
      throw new Error("The saved close intent does not match the original session Host.");
    const originalHost = intentHost ?? hostId;
    if (!originalHost) throw new Error("No close evidence from the original session Host.");
    expectedHost = originalHost;
    const client = await sessions.connector.connect({ force: true });
    if (!client || client.closed || client.host.id !== originalHost || !client.closeFactoryOrphan)
      throw new Error("The original authenticated session Host cannot record the close.");
    await verify();
    await client.closeFactoryOrphan({ ...scope, hostId: originalHost });
    closedBy = await readFactoryCloseHost(paths.directory, scope);
  }
  if (!closedBy || (expectedHost && closedBy !== expectedHost))
    throw new Error("The close evidence does not match the original session Host.");
  await verify();
  await state.mutate(projectId, (ledger) => {
    const current = ledger.runners[agentId];
    if (!isDeepStrictEqual(current, runner))
      throw new Error("The saved launch changed during close.");
    current.closedAt = input.now().toISOString();
    current.closeReason = `Owner recovery: session Host ${closedBy} confirmed close during pause ${pauseId}.`;
  });
}

function pausedWork(ledger: LaunchLedger & SecurityLedger, installation: string) {
  const issues = new Set(
    Object.values(ledger.leases)
      .filter((lease) => lease.installation === installation && !lease.released)
      .map((lease) => lease.issue),
  );
  const openRunners = Object.values(ledger.runners).filter((runner) => runner.closedAt === null);
  const pendingLaunches = Object.values(ledger.pendingRunnerLaunches ?? {});
  const securityLaunches = Object.values(ledger.runtimeSecurityLaunches ?? {});
  const count = issues.size + openRunners.length + pendingLaunches.length + securityLaunches.length;
  return { issues, openRunners, pendingLaunches, securityLaunches, count };
}

type OpenRunner = LaunchLedger["runners"][string];

interface PinnedClosedIssue {
  issue: number;
  lease: LaunchLedger["leases"][number];
  claim: ClaimState | undefined;
  deadlineKeys: string[];
  pendingEventIds: string[];
}

function hasValidReleasedLeaseAndClaim(
  ledger: RecoveryLedger,
  issue: number,
  installation: string,
): boolean {
  const branch = `factory/issue-${issue}`;
  const lease = ledger.leases[issue];
  if (!lease?.released || lease.installation !== installation || lease.branch !== branch)
    return false;
  const claim = ledger.runtimeClaims?.[issue];
  return claim === undefined || (claim.status === "held" && claim.branch === branch);
}

function hasBlockingIssueState(
  ledger: RecoveryLedger,
  issue: number,
  installation: string,
): boolean {
  if (!hasValidReleasedLeaseAndClaim(ledger, issue, installation)) return true;
  if (ledger.pausedHostReleaseIntents?.[issue]) return true;
  if (Object.values(ledger.mergeIntents ?? {}).some((intent) => intent.issue === issue))
    return true;
  if (ledger.runtimeMerges?.[issue] && !ledger.runtimeMerges[issue].settled) return true;
  return ledger.escalations.some(
    (entry) => entry.answeredAt === null && entry.blocksIssues.includes(issue),
  );
}

function isEligibleLegacyRunnerRecord(
  installation: string,
  ledger: RecoveryLedger,
  runner: OpenRunner,
): boolean {
  if (
    runner.closedAt !== null ||
    runner.serverId !== null ||
    runner.installation !== installation ||
    runner.issue === null ||
    !Number.isSafeInteger(runner.issue) ||
    runner.issue <= 0
  )
    return false;
  return (
    !ledger.hostBuilderAssignments?.[runner.agentId] &&
    !hasBlockingIssueState(ledger, runner.issue, installation)
  );
}

async function isClosedLegacyRunner(
  input: PauseRecovery,
  installation: string,
  ledger: RecoveryLedger,
  runner: OpenRunner,
  hostedApplied: ReturnType<typeof createAppliedSeqStore> | undefined,
): Promise<boolean> {
  if (input.environment === "host" && !hostedApplied) return false;
  if (!isEligibleLegacyRunnerRecord(installation, ledger, runner)) return false;
  const { agentManager, agentStorage } = input.runner;
  if (
    agentManager.getAgent(runner.agentId) ||
    agentManager.hasInFlightRun(runner.agentId) ||
    (hostedApplied && (await hostedApplied.read(runner.agentId)))
  )
    return false;
  const stored = await agentStorage.get(runner.agentId);
  if (
    !stored ||
    stored.lastStatus !== "closed" ||
    stored.provider !== runner.account ||
    stored.factoryRunnerProjectId !== input.projectId
  )
    return false;
  const workspaceId = runner.workspaceId ?? stored.workspaceId;
  if (!workspaceId) return true;
  if (runner.workspaceId && stored.workspaceId !== runner.workspaceId) return false;
  const workspace = await input.workspaces.get(workspaceId);
  return workspace?.projectId === input.projectId;
}

async function isGitHubIssueClosed(
  github: FactoryGitHub,
  repository: string,
  issue: number,
): Promise<boolean> {
  try {
    const response = await github.rest("GET", `repos/${repository}/issues/${issue}`);
    if (response.status !== 200) return false;
    const parsed = closedGitHubIssueSchema.safeParse(response.body);
    return (
      parsed.success &&
      parsed.data.number === issue &&
      parsed.data.state === "closed" &&
      parsed.data.pull_request === undefined
    );
  } catch {
    return false;
  }
}

async function allClosedLegacyRunners(
  input: PauseRecovery,
  installation: string,
  ledger: RecoveryLedger,
  openRunners: readonly OpenRunner[],
  hostedApplied: ReturnType<typeof createAppliedSeqStore> | undefined,
): Promise<boolean> {
  for (const runner of openRunners) {
    if (!(await isClosedLegacyRunner(input, installation, ledger, runner, hostedApplied))) {
      return false;
    }
  }
  return true;
}

function pinClosedIssues(
  ledger: RecoveryLedger,
  closedIssues: readonly number[],
): PinnedClosedIssue[] {
  return closedIssues.map((issue) => {
    const waitPrefix = `runtime-wait:${issue}:`;
    const capacityPrefix = `capacity:${issue}:`;
    return {
      issue,
      lease: structuredClone(ledger.leases[issue]),
      claim: ledger.runtimeClaims?.[issue]
        ? structuredClone(ledger.runtimeClaims[issue])
        : undefined,
      deadlineKeys: Object.keys(ledger.deadlines).filter(
        (key) => key.startsWith(waitPrefix) || key.startsWith(capacityPrefix),
      ),
      pendingEventIds: ledger.pendingEvents
        .filter((entry) => entry.routed.issue === issue)
        .map((entry) => entry.routed.id),
    };
  });
}

function settlePinnedClosedIssues(
  current: RecoveryLedger,
  pinnedIssues: readonly PinnedClosedIssue[],
  closedAt: string,
): void {
  for (const pinned of pinnedIssues) {
    if (
      !isDeepStrictEqual(current.leases[pinned.issue], pinned.lease) ||
      !isDeepStrictEqual(current.runtimeClaims?.[pinned.issue], pinned.claim)
    )
      throw new Error("Factory paused custody changed during closed-issue recovery.");
    if (pinned.claim && current.runtimeClaims) delete current.runtimeClaims[pinned.issue];
    for (const key of pinned.deadlineKeys) delete current.deadlines[key];
    const pinnedEvents = new Set(pinned.pendingEventIds);
    for (const entry of current.pendingEvents) {
      if (entry.routed.issue === pinned.issue && pinnedEvents.has(entry.routed.id)) {
        entry.deliveredAt ??= closedAt;
        current.answeredEvents[entry.routed.id] ??= closedAt;
      }
    }
  }
}

/**
 * After a repository moves from local leases to machine coordination, paused cleanup can still
 * hold legacy local runner records whose agents already closed cleanly and whose issue is closed
 * on GitHub with its lease released. Verify every local and GitHub precondition fail-closed,
 * pin the exact custody records before I/O, and settle only those records without touching
 * remote branches, workspaces, or unrelated sessions.
 */
async function reconcileClosedLegacyPausedWork(
  input: PauseRecovery,
  repository: string,
  installation: string,
  requirePaused: () => Promise<void>,
): Promise<void> {
  const ledger: RecoveryLedger = await input.state.read(input.projectId);
  const { issues, openRunners, pendingLaunches, securityLaunches } = pausedWork(
    ledger,
    installation,
  );
  if (
    issues.size > 0 ||
    pendingLaunches.length > 0 ||
    securityLaunches.length > 0 ||
    openRunners.length === 0
  )
    return;
  const hostedApplied = input.paseoHome
    ? createAppliedSeqStore(sessionHostPaths(input.paseoHome))
    : undefined;
  if (!(await allClosedLegacyRunners(input, installation, ledger, openRunners, hostedApplied)))
    return;
  const closedIssues = [...new Set(openRunners.map((runner) => runner.issue as number))];
  const pinnedIssues = pinClosedIssues(ledger, closedIssues);
  for (const issue of closedIssues) {
    if (!(await isGitHubIssueClosed(input.github, repository, issue))) return;
  }
  const freshLedger: RecoveryLedger = await input.state.read(input.projectId);
  if (
    freshLedger.revision !== ledger.revision ||
    !(await allClosedLegacyRunners(input, installation, freshLedger, openRunners, hostedApplied))
  )
    return;
  const commit = async () => {
    await requirePaused();
    const closedAt = input.now().toISOString();
    await input.state.mutate(
      input.projectId,
      (current: RecoveryLedger) => {
        const work = pausedWork(current, installation);
        if (
          work.issues.size > 0 ||
          work.pendingLaunches.length > 0 ||
          work.securityLaunches.length > 0 ||
          work.openRunners.length !== openRunners.length
        )
          throw new Error("Factory paused custody changed during closed-issue recovery.");
        for (const runner of openRunners) {
          const saved = current.runners[runner.agentId];
          if (
            !isDeepStrictEqual(saved, runner) ||
            current.hostBuilderAssignments?.[runner.agentId] ||
            (runner.issue !== null && hasBlockingIssueState(current, runner.issue, installation))
          )
            throw new Error("Factory paused custody changed during closed-issue recovery.");
          saved.closedAt = closedAt;
          saved.closeReason = `Paused recovery: verified closed local runner for closed issue #${runner.issue}.`;
        }
        settlePinnedClosedIssues(current, pinnedIssues, closedAt);
      },
      freshLedger.revision,
      requirePaused,
    );
  };
  if (input.withLifecycleLock) await input.withLifecycleLock(commit);
  else await commit();
}

async function needsLegacyPause(
  input: PauseRecovery,
  repository: string,
  installation: string,
  requirePaused: () => Promise<void>,
): Promise<boolean> {
  const mode = await input.claimMode(repository);
  if (mode === "unverified")
    throw new Error("Factory could not verify the paused repository's cleanup policy.");
  if (mode === "legacy") return true;
  await input.retryMachineClaims?.(repository);
  await reconcileClosedLegacyPausedWork(input, repository, installation, requirePaused);
  if (pausedWork(await input.state.read(input.projectId), installation).count)
    throw new Error("Factory paused with machine claims or runners still in custody.");
  return false;
}

export async function recoverPausedLean(input: PauseRecovery): Promise<void> {
  const { projectId, serverId, environment, readProject, workspaces, state, github, now } = input;
  const record = await readProject();
  if (
    !record?.enabled ||
    !record.paused ||
    record.mode !== "lean" ||
    (environment && record.home?.environment !== environment)
  ) {
    if (input.recovery) throw new Error("Local recovery requires the original paused project.");
    return;
  }
  const { repository } = record;
  if (!isRunnerRepository(repository))
    throw new Error("Factory pause requires its saved repository.");
  const initialPauseId = record.leanPauseId;
  async function requirePaused() {
    const current = await readProject();
    if (
      !current?.enabled ||
      !current.paused ||
      current.mode !== "lean" ||
      current.repository !== repository ||
      current.home?.environment !== record?.home?.environment ||
      current.leanPauseId !== initialPauseId
    )
      throw new Error("Factory pause authority changed during cleanup.");
  }
  if (input.recovery) await resolveHostedOrphan(input, repository, requirePaused);
  const ledger: LaunchLedger & SecurityLedger = await state.read(projectId);
  const installation = `${serverId}/${projectId}`;
  const { issues, openRunners, pendingLaunches, securityLaunches, count } = pausedWork(
    ledger,
    installation,
  );
  if (count === 0 || !(await needsLegacyPause(input, repository, installation, requirePaused)))
    return;
  const { agentManager, agentStorage } = input.runner;
  const hostedApplied = input.paseoHome && createAppliedSeqStore(sessionHostPaths(input.paseoHome));

  async function requireUnloadedStopped(
    agentId: string,
    stored: Awaited<ReturnType<AgentStorage["get"]>>,
  ): Promise<void> {
    if (
      agentManager.hasInFlightRun(agentId) ||
      (ledger.runners[agentId]?.closedAt === null && stored?.lastStatus !== "closed") ||
      (stored?.persistence && !stored.archivedAt && stored.lastStatus !== "closed") ||
      (hostedApplied && (await hostedApplied.read(agentId)))
    )
      throw new Error("Factory pause cannot confirm the unloaded runner has stopped.");
  }

  async function close(
    runner: Pick<RunnerRef, "agentId" | "serverId" | "account">,
    workspaceId?: string | null,
  ): Promise<void> {
    if (runner.serverId !== null)
      throw new Error("Factory pause cannot confirm a remote runner has stopped.");
    const live = agentManager.getAgent(runner.agentId);
    const stored = await agentStorage.get(runner.agentId);
    if (!live || live.session === null) return requireUnloadedStopped(runner.agentId, stored);
    const workspace = live.workspaceId && (await workspaces.get(live.workspaceId));
    if (
      live.provider !== runner.account ||
      !workspace ||
      workspace.projectId !== projectId ||
      (workspaceId !== undefined && live.workspaceId !== workspaceId) ||
      (stored?.factoryRunnerProjectId && stored.factoryRunnerProjectId !== projectId)
    )
      throw new Error("Factory pause could not verify an active runner's ownership.");
    await requirePaused();
    const hosted =
      live.session instanceof HostedAgentSession || live.session?.isDurablyHosted?.() === true;
    await settleLeanStop([
      async () => {
        if (!agentManager.hasInFlightRun(runner.agentId)) return;
        const result = await agentManager.cancelAgentRun(runner.agentId);
        if (result.status === "refused")
          throw new Error("Factory pause could not interrupt an active runner.");
      },
      async () => {
        await requirePaused();
        // A hosted close while reconnecting can return before the host receives it.
        await agentManager.closeAgent(runner.agentId, hosted ? { onlyIfIdle: true } : undefined);
        if (hosted) {
          await requireUnloadedStopped(runner.agentId, await agentStorage.get(runner.agentId));
        }
      },
    ]);
    if (agentManager.hasInFlightRun(runner.agentId))
      throw new Error("Factory pause could not confirm that its runner stopped.");
  }

  const closings = await Promise.allSettled([
    ...openRunners.map((runner) => close(runner)),
    ...pendingLaunches.map((launch) => close(launch.runner, launch.workspaceId)),
    ...securityLaunches.map((launch) => close(launch.binding.runner, launch.workspaceId)),
  ]);
  const failures = closings.filter((result) => result.status === "rejected");
  if (failures.length)
    throw new AggregateError(
      failures.map((result) => result.reason),
      "Factory pause could not stop every owned runner.",
    );

  if (!issues.size) return;
  if (!(await input.canReleaseLeases(repository)))
    throw new Error("Factory pause lacks verified authority to release its owned leases.");
  for (const issue of issues) {
    await releasePausedLease(github, {
      state,
      projectId,
      repository,
      issue,
      here: installation,
      now: now(),
      operatorRetry: input.recovery !== undefined,
      async requirePaused() {
        if (!(await input.canReleaseLeases(repository)))
          throw new Error("Factory pause lease authority changed.");
        await requirePaused();
      },
    });
  }
}
