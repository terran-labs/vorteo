import path from "node:path";
import { randomUUID } from "node:crypto";
import { FactoryQueueSnapshots } from "./queue-cache.js";
import type { Logger } from "pino";
import {
  PROJECT_FACTORY_INSTRUCTION_CONFLICTS,
  PROJECT_FACTORY_RPCS,
  ProjectFactoryRepositorySchema,
  factoryProjectClaim,
  factoryProjectClaimRelease,
  factoryProjectConfigure,
  factoryProjectPickAccount,
  factoryProjectDisable,
  factoryProjectEnable,
  factoryProjectGet,
  factoryProjectQueue,
  factoryProjectInstructionsAcknowledge,
  factoryProjectInstructionsGet,
  factoryProjectInstructionsPropose,
  factoryProjectInstructionsResolve,
  factoryProjectInstructionsSet,
  factoryProjectList,
  factoryProjectPause,
  factoryProjectRetryCleanup,
  factoryProjectPauseAll,
  factoryProjectResumeAll,
  factoryProjectResume,
  factoryProjectSendThread,
  factoryProjectStatusSet,
  type ProjectFactoryInstructions,
  type ProjectFactoryIssueAgents,
  type ProjectFactoryList,
  type ProjectFactoryRoleId,
  type ProjectFactoryState,
  type ProjectFactoryQueue,
  type ProjectFactoryAccountPick,
  type ProjectFactoryClaim,
  type ProjectFactoryClaimRelease,
  PROJECT_FACTORY_ASSIGNED_ROLES,
  PROJECT_FACTORY_STATUS_LINE_MAX,
  projectFactoryClaimBranch,
} from "@getpaseo/server/factory-project";

import type { AgentStorage, StoredAgentRecord } from "../../agent/agent-storage.js";
import type { BoundCreateAgentCommand } from "../../agent/create-agent/create.js";
import { computeNextRunAt } from "../../schedule/cron.js";
import type { ScheduleService } from "../../schedule/service.js";
import { launchAttempts, type Launch } from "../../system-project/launch-selection.js";
import {
  BUILDS_ROLE,
  OPTIMIZER_ROLE,
  SYSTEM_AGENT_LABEL,
  SYSTEM_PROJECT_KIND,
} from "../../system-project/manifest.js";
import { OPTIMIZER_SCHEDULE_NAME } from "../../system-project/optimizer-agent.js";

const SYSTEM_ROLE_FOR_FACTORY_ROLE: Partial<Record<ProjectFactoryRoleId, string>> = {
  "factory-mechanic": OPTIMIZER_ROLE,
  "factory-builds": BUILDS_ROLE,
};
import type {
  PersistedProjectRecord,
  PersistedWorkspaceRecord,
  ProjectRegistry,
  WorkspaceRegistry,
} from "../../workspace-registry.js";
import { generateWorkspaceId } from "../../workspace-registry-model.js";
import { chooseAccount, type FactoryAccounts } from "./account-choice.js";
import type { CharterInput } from "./charters/shared.js";
import {
  assignmentBlock,
  claimIssue,
  ownerOnlyChanges,
  defaultFactoryGitHub,
  installationIdentity,
  readAssignment,
  releaseClaim,
  scanForeignClaims,
  staleClaimsPrompt,
  type FactoryGitHub,
} from "./claims.js";
import {
  charterVersion,
  effectiveInstructions,
  hasDrifted,
  rebase,
  saveRevision,
} from "./instructions.js";
import {
  PROJECT_FACTORY_ROLE_LABEL,
  PROJECT_FACTORY_ROLES,
  projectFactoryInstallationId,
  projectFactoryRole,
  roleLabelValue,
  type ProjectFactoryRole,
} from "./roles.js";
import {
  ProjectFactoryStateDamagedError,
  ProjectFactoryStateStore,
  emptyRoleState,
  projectFactoryStatePath,
  type ClaimState,
  type ProjectState,
  type RoleState,
} from "./state.js";
import {
  computeFingerprint,
  defaultGhRunner,
  shouldWake,
  type GatedRole,
  type GhRunner,
} from "./tick-gate.js";

import { queueDeadline, readIssueQueue } from "./queue.js";
import {
  FACTORY_FOREMAN_UNADOPTED_CODE,
  FACTORY_ISSUE_UNTRUSTED_CODE,
  FACTORY_OWNER_ONLY_CODE,
  FACTORY_OWNER_ONLY_FILE_CODE,
  FactoryRefusal,
} from "./owner-writes.js";
import {
  FactoryTrustError,
  issueBrief,
  issueTrust,
  readIssueFacts,
  readTrustedAccounts,
} from "./trust.js";
import {
  FACTORY_HOME_LABELS,
  type FactoryHomeAnswer,
  type FactoryHomePort,
} from "../../execution-installation/factory-home.js";
import {
  createLeanConversation,
  leanConversationCharter,
  leanConversationTitle,
  readLeanConversation,
  type LeanConversationKind,
} from "../lean/conversation.js";

function markLeanCleanup(project: ProjectState) {
  project.leanPauseId ??= randomUUID();
  project.cleanupPending = true;
}

function pendingCleanup(project?: ProjectState) {
  return project?.cleanupPending && project.leanPauseId
    ? { cleanupPending: { pauseId: project.leanPauseId } }
    : {};
}

const leanRoles = [
  { id: "factory-intake", kind: "lead" },
  { id: "factory-mechanic", kind: "mechanic" },
] as const;

/** How many account picks the state file keeps, newest last. */
const ACCOUNT_PICKS_KEPT = 50;

/** Opens every status line the service writes for a role `.github/factory.json` turns off. */
const ASSIGNMENT_STATUS_PREFIX = "Off here: ";
/** Opens the status line of a role standing down because another environment is the home. */
const HOME_STATUS_PREFIX = `${ASSIGNMENT_STATUS_PREFIX}Factory home is the `;

/** Sent to a paused project's Foreman by pause_all, and its counterpart from resume_all. */
export function drainNotice(id: string): string {
  return `Drain notice ${id}: admit no new Factory work until this project is resumed. Let running workers finish and push, then set your status line to 'Drained ${id}: <n> workers still finishing'.`;
}
export const DRAIN_ENDED = "Drain ended: resume normal intake.";

const GATED_ROLES: ReadonlySet<string> = new Set([
  "factory-intake",
  "factory-triage",
  "factory-builds",
]);

export type PromptOutcome = "sent" | "busy";

export interface ProjectFactoryServiceInput {
  lean?: import("../lean/types.js").LeanModePort;
  /**
   * Serializes turning Lean Factory on for a repository against graph runs holding or taking
   * issue claims on this Host.
   */
  guardLeanTurnOn?: import("../../runs/locks/host-claims.js").HostWorkClaims["guardLeanTurnOn"];
  /** Fresh daemon authority for this active Lean project's primary and execution mode. */
  canOpenLeanConversation?(projectId: string, repository: string): Promise<boolean>;
  paseoHome: string;
  serverId: string;
  projects: Pick<ProjectRegistry, "get">;
  workspaces: Pick<WorkspaceRegistry, "get" | "setProjectFactoryMember"> &
    Partial<Pick<WorkspaceRegistry, "list">>;
  agentStorage: Pick<AgentStorage, "list" | "get">;
  createAgent: BoundCreateAgentCommand;
  /** Creates a role workspace with the given ID in the project, at its root. */
  createWorkspace: (input: {
    workspaceId: string;
    projectId: string;
    cwd: string;
    title: string;
  }) => Promise<PersistedWorkspaceRecord>;
  agents: {
    setLabels(agentId: string, labels: Record<string, string>): Promise<void>;
    setSystemPrompt(agentId: string, systemPrompt: string): Promise<void>;
    /**
     * Sends a prompt as a new turn. A busy agent is left alone and reports "busy", unless
     * `steer` is set, when the prompt joins its running turn.
     */
    sendPrompt(
      agentId: string,
      prompt: string,
      options: { steer: boolean },
    ): Promise<PromptOutcome>;
    /** Moves the agent to another provider or profile through the profile switch path. */
    /**
     * Moves the agent to another provider or profile. The new session starts with
     * `standingInstructions` ahead of the switch's carried context.
     */
    switchLaunch(agentId: string, launch: Launch, standingInstructions: string): Promise<void>;
  };
  /** The primary connection's launch now, or null while none is chosen or it is not usable. */
  defaultLaunch: () => Promise<Launch | null>;
  /** The provider a profile launches with, for a launch configured by profile alone. */
  profileProvider?: (profileId: string) => string | null;
  schedules: Pick<ScheduleService, "list" | "pause" | "resume">;
  /** GitHub reader shared with the tick gate; injectable for queue tests. */
  gh?: GhRunner;
  /** GitHub REST calls for claims and `.github/factory.json`; injectable for tests. */
  github?: FactoryGitHub;
  /** Accounts and their usage, for picking where new Factory agents start. */
  accounts?: FactoryAccounts;
  /** Hash of the GitHub state a gated role reacts to; null wakes the agent. */
  fingerprint?: (role: GatedRole, repository: string) => Promise<string | null>;
  /**
   * The installation coordinator's Factory home decision, so one environment of an installation
   * runs Factory per repository. Null or absent for a daemon outside an installation.
   */
  home?: FactoryHomePort | null;
  onWorkspacesChanged?: (workspaceIds: string[]) => void;
  logger: Logger;
  now?: () => Date;
  timeZone?: string;
}

/** Legacy value retained on the wire until the owner authorizes Host execution. */
function issueAgentsIn(project: Pick<ProjectState, "workers">): ProjectFactoryIssueAgents {
  return project.workers.issueAgents ?? "dev";
}

class ProjectFactoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectFactoryError";
  }
}

/**
 * Per-project Factory: five standing role workspaces, each with one chartered agent and one
 * heartbeat. Enable is idempotent across reruns and restarts: role agents are found by the
 * state file, then by their role label (never for the Foreman), then by adoption, and only then
 * created.
 *
 * Heartbeats are timers this service owns rather than entries in Schedules. The schedule
 * service has no precondition hook or daemon-callback target, and its quota-governed path
 * bypasses its own prompt executor, so it cannot skip an unchanged tick or prepend changed
 * project instructions once. Pause and resume start and stop these timers.
 */
export class ProjectFactoryService {
  private readonly store: ProjectFactoryStateStore;
  private readonly logger: Logger;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** Bumped by pause, disable and stop, so a callback already queued never rearms. */
  private readonly timerGenerations = new Map<string, number>();
  private queue: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private readonly issueQueues: FactoryQueueSnapshots;
  private readonly leanConversation: ReturnType<typeof createLeanConversation>;

  static supports(method: string): boolean {
    return PROJECT_FACTORY_RPCS.some((rpc) => rpc.name === method);
  }

  constructor(private readonly input: ProjectFactoryServiceInput) {
    this.store = new ProjectFactoryStateStore(projectFactoryStatePath(input.paseoHome));
    this.logger = input.logger.child({ module: "project-factory" });
    this.issueQueues = new FactoryQueueSnapshots(
      path.join(input.paseoHome, "factory", "queues"),
      this.logger,
    );
    this.leanConversation = createLeanConversation({
      paseoHome: input.paseoHome,
      canOpen: ({ projectId, repository }) => this.canOpenLeanConversation(projectId, repository),
      defaultLaunch: input.defaultLaunch,
      createAgent: input.createAgent,
      agents: input.agentStorage,
      workspaces: input.workspaces,
      createWorkspace: input.createWorkspace,
    });
  }

  /** Restarts heartbeats and checks for charter drift on every enabled project. */
  async start(): Promise<void> {
    await this.serialize(async () => {
      const file = await this.store.read();
      for (const [projectId, project] of Object.entries(file.projects)) {
        if (project.mode === "lean") {
          const record = await this.input.projects.get(projectId);
          if (record && !record.archivedAt && project.enabled) {
            if (project.paused) {
              await this.finishLeanPause(projectId).catch((error: unknown) => {
                this.logger.warn(
                  { err: error, projectId },
                  "Lean Factory pause recovery is pending",
                );
              });
            } else await this.startLean(record);
          }
          continue;
        }
        await this.reconcileOptimizerReview(projectId, project);
        if (!project.enabled) continue;
        const record = await this.input.projects.get(projectId);
        if (!record || record.archivedAt) continue;
        await this.refreshSystemPrompts(record, project);
        await this.reviewDrift(record);
        if (!project.paused) this.startTimers(projectId);
      }
    });
  }

  /** Called by Lean activation recovery or an authorized on-demand Mechanic event. */
  async ensureLeanConversation(projectId: string, kind: LeanConversationKind) {
    return this.serialize(async () => {
      const record = await this.requireActiveProject(projectId);
      return this.openLeanConversation(record, kind);
    });
  }

  private async canOpenLeanConversation(projectId: string, repository: string): Promise<boolean> {
    const [record, project] = await Promise.all([
      this.input.projects.get(projectId),
      this.readProject(projectId),
    ]);
    if (
      this.stopped ||
      !record ||
      record.archivedAt ||
      !project?.enabled ||
      project.paused ||
      project.mode !== "lean" ||
      project.drain ||
      project.repository !== repository
    )
      return false;
    const local = this.input.home?.environment;
    if (local && project.home?.environment !== local) return false;
    return (await this.input.canOpenLeanConversation?.(projectId, repository)) === true;
  }

  private async openLeanConversation(record: PersistedProjectRecord, kind: LeanConversationKind) {
    const project = await this.readProject(record.projectId);
    if (!project) return null;
    const role = await this.leanConversation.ensure(
      {
        projectId: record.projectId,
        repository: project.repository,
        cwd: record.rootPath,
        name: projectName(record),
      },
      kind,
    );
    if (!role || !(await this.canOpenLeanConversation(record.projectId, project.repository)))
      return null;
    const workspaceId = await this.bindMembership(
      record,
      {
        title: leanConversationTitle(kind),
        membershipRole: "factory",
      },
      role.workspaceId,
    );
    if (workspaceId) this.input.onWorkspacesChanged?.([workspaceId]);
    return role;
  }

  private async startLean(record: PersistedProjectRecord): Promise<void> {
    await this.input.lean?.start(record.projectId);
    try {
      await this.openLeanConversation(record, "lead");
    } catch (error) {
      this.logger.warn(
        { projectId: record.projectId, err: error },
        "Lean Factory Lead conversation is unavailable",
      );
    }
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  async invoke(method: string, rawInput: unknown): Promise<unknown> {
    const shared = this.invokeShared(method, rawInput);
    if (shared) return shared;
    switch (method) {
      case factoryProjectQueue.name:
        return this.getQueue(factoryProjectQueue.input.parse(rawInput).projectId);
      case factoryProjectGet.name:
        return this.get(factoryProjectGet.input.parse(rawInput).projectId);
      case factoryProjectEnable.name:
        return this.enable(factoryProjectEnable.input.parse(rawInput));
      case factoryProjectPause.name:
        return this.setPaused(factoryProjectPause.input.parse(rawInput).projectId, true);
      case factoryProjectRetryCleanup.name: {
        const { projectId, ...recovery } = factoryProjectRetryCleanup.input.parse(rawInput);
        return this.serialize(async () => {
          const project = await this.readProject(projectId);
          if (!project?.cleanupPending || project.leanPauseId !== recovery.pauseId)
            throw new ProjectFactoryError("The requested cleanup is no longer pending.");
          await this.finishLeanPause(projectId, recovery);
          return this.get(projectId);
        });
      }
      case factoryProjectResume.name:
        return this.setPaused(factoryProjectResume.input.parse(rawInput).projectId, false);
      case factoryProjectDisable.name:
        return this.disable(factoryProjectDisable.input.parse(rawInput).projectId);
      case factoryProjectConfigure.name:
        return this.configure(factoryProjectConfigure.input.parse(rawInput));
      case factoryProjectStatusSet.name:
        return this.setStatus(factoryProjectStatusSet.input.parse(rawInput));
      case factoryProjectSendThread.name:
        return this.sendThread(factoryProjectSendThread.input.parse(rawInput));
      case factoryProjectList.name:
        factoryProjectList.input.parse(rawInput);
        return this.list();
      case factoryProjectPauseAll.name:
        return this.pauseAll(factoryProjectPauseAll.input.parse(rawInput).reason);
      case factoryProjectResumeAll.name:
        factoryProjectResumeAll.input.parse(rawInput);
        return this.resumeAll();
      case factoryProjectInstructionsGet.name: {
        const { projectId, role } = factoryProjectInstructionsGet.input.parse(rawInput);
        return this.getInstructions(projectId, role);
      }
      case factoryProjectInstructionsSet.name:
        return this.setInstructions(factoryProjectInstructionsSet.input.parse(rawInput));
      case factoryProjectInstructionsPropose.name:
        return this.proposeInstructions(factoryProjectInstructionsPropose.input.parse(rawInput));
      case factoryProjectInstructionsAcknowledge.name: {
        const { projectId, role } = factoryProjectInstructionsAcknowledge.input.parse(rawInput);
        return this.acknowledgeInstructions(projectId, role);
      }
      case factoryProjectInstructionsResolve.name:
        return this.resolveInstructions(factoryProjectInstructionsResolve.input.parse(rawInput));
      default:
        throw new ProjectFactoryError(`Unknown Factory method: ${method}`);
    }
  }

  /** Methods for sharing a repository's work across installations and accounts. */
  private invokeShared(method: string, rawInput: unknown): Promise<unknown> | null {
    switch (method) {
      case factoryProjectClaim.name:
        return this.claim(factoryProjectClaim.input.parse(rawInput));
      case factoryProjectClaimRelease.name:
        return this.releaseClaim(factoryProjectClaimRelease.input.parse(rawInput));
      case factoryProjectPickAccount.name:
        return this.pickAccount(factoryProjectPickAccount.input.parse(rawInput));
      default:
        return null;
    }
  }

  private async getQueue(projectId: string): Promise<ProjectFactoryQueue> {
    await this.requireProject(projectId);
    const project = await this.readProject(projectId);
    const now = this.now();
    if (!project) return { fetchedAt: now.toISOString(), error: null, issues: [] };
    const workspaceIds = new Set(
      Object.values(project.roles).flatMap((role) => (role?.workspaceId ? [role.workspaceId] : [])),
    );
    const refresh = () =>
      queueDeadline(
        readIssueQueue({
          repository: project.repository,
          ownClaims: new Set(
            Object.entries(project.claims ?? {}).flatMap(([issue, claim]) =>
              claim.status === "held" ? [Number(issue)] : [],
            ),
          ),
          gh: this.input.gh ?? defaultGhRunner,
          trusted: () => readTrustedAccounts(this.github(), project.repository),
          agents: () => this.input.agentStorage.list(),
          workspaceIds,
          now,
        }),
        "Factory queue refresh",
        15_000,
      );
    return this.issueQueues.read({
      projectId,
      repository: project.repository,
      enabled: project.enabled,
      paused: project.paused || Boolean(project.drain),
      now,
      refresh,
    });
  }

  async get(projectId: string): Promise<ProjectFactoryState> {
    const record = await this.requireProject(projectId);
    let project: ProjectState | undefined;
    try {
      project = (await this.store.read()).projects[projectId];
    } catch (error) {
      if (!(error instanceof ProjectFactoryStateDamagedError)) throw error;
      return this.describe(record, undefined, error.message);
    }
    if (record.archivedAt) return this.describe(record, project, "This project is archived.");
    return this.describe(record, project, null);
  }

  async enable(request: {
    mode?: "lean" | "crew";
    approvedPolicy?: { branch: string; commit: string };
    projectId: string;
    repository: string;
    adopt?: Partial<Record<ProjectFactoryRoleId, string>>;
  }): Promise<ProjectFactoryState> {
    const repository = ProjectFactoryRepositorySchema.safeParse(request.repository);
    if (!repository.success)
      throw new ProjectFactoryError("Use a GitHub repository as owner/name, such as acme/app.");
    return this.serialize(async () => {
      const record = await this.requireActiveProject(request.projectId);
      const existing = await this.readProject(request.projectId);
      const mode = request.mode ?? existing?.mode ?? "crew";
      if (existing?.enabled && mode !== (existing.mode ?? "crew"))
        throw new ProjectFactoryError("Disable the Factory before switching its mode.");
      if (mode === "lean") {
        await this.validateLeanEnable(request, existing, repository.data);
      } else {
        await this.validateAdoption(request.projectId, request.adopt ?? {});
        await this.refuseUnadoptedForeman(request.projectId, request.adopt ?? {});
      }
      let previous: ProjectState | undefined;
      const persistEnable = () =>
        this.store.mutate((file) => {
          const other = Object.entries(file.projects).find(
            ([id, project]) =>
              id !== request.projectId &&
              project.enabled &&
              sameRepository(project.repository, repository.data),
          );
          if (other)
            throw new ProjectFactoryError(
              `Project ${other[0]} already runs Factory for ${repository.data} on this installation. Turn it off there first; one installation runs one Factory per repository.`,
            );
          const current = file.projects[request.projectId];
          previous = current ? structuredClone(current) : undefined;
          file.projects[request.projectId] = {
            ...(mode === "lean" ? { mode } : {}),
            repository: repository.data,
            workers: current?.workers ?? {
              plannerProfileId: null,
              planning: true,
              workerProfileId: null,
              reviewerProfileId: null,
            },
            roles: current?.roles ?? {},
            ...(current?.pausedOptimizerScheduleId
              ? { pausedOptimizerScheduleId: current.pausedOptimizerScheduleId }
              : {}),
            // Claims belong to the repository; turning Factory on again for it keeps them, so
            // this installation never mistakes its own claim branches for foreign ones.
            ...(current && sameRepository(current.repository, repository.data)
              ? {
                  ...(current.claims ? { claims: current.claims } : {}),
                  ...(current.foreignClaims ? { foreignClaims: current.foreignClaims } : {}),
                  ...(current.assignment ? { assignment: current.assignment } : {}),
                  ...(current.accountPicks ? { accountPicks: current.accountPicks } : {}),
                }
              : {}),
            enabled: true,
            paused: false,
          };
        });
      if (mode === "lean" && this.input.guardLeanTurnOn) {
        const verdict = await this.input.guardLeanTurnOn(repository.data, persistEnable);
        if (verdict.kind === "refused") throw new ProjectFactoryError(verdict.reason);
      } else {
        await persistEnable();
      }
      await this.claimHome(request.projectId, repository.data, previous);
      if (mode === "lean") {
        await this.startLean(record);
        return this.describe(record, await this.readProject(request.projectId), null);
      }
      const changed: string[] = [];
      for (const role of PROJECT_FACTORY_ROLES) {
        const workspaceId = await this.ensureRole(record, role, request.adopt?.[role.id]);
        if (workspaceId) changed.push(workspaceId);
      }
      if (changed.length > 0) this.input.onWorkspacesChanged?.(changed);
      // A changed repository or other charter input reaches every agent like an instructions edit.
      const configured = await this.requireConfiguredProject(request.projectId);
      await this.refreshSystemPrompts(record, configured);
      await this.pauseOptimizerReview(record);
      await this.reviewDrift(record);
      this.startTimers(request.projectId);
      return this.describe(record, await this.readProject(request.projectId), null);
    });
  }

  private async validateLeanEnable(
    request: Parameters<ProjectFactoryService["enable"]>[0],
    existing: ProjectState | undefined,
    repository: string,
  ): Promise<void> {
    if (request.mode !== "lean")
      throw new FactoryRefusal(
        "Select Lean explicitly in the owner's app to enable this Factory.",
        FACTORY_OWNER_ONLY_CODE,
      );
    if (this.input.home?.environment === "container")
      throw new ProjectFactoryError("Turn on Lean Factory from the installation Host.");
    if (existing?.mode === "lean" && !sameRepository(existing.repository, repository))
      throw new ProjectFactoryError(
        "Use a separate project for a different Lean Factory repository.",
      );
    const lean = this.input.lean;
    if (!lean?.validateRepositoryMode)
      throw new ProjectFactoryError("Lean Factory is unavailable on this daemon.");
    if (request.adopt && Object.keys(request.adopt).length > 0)
      throw new ProjectFactoryError("Lean Factory creates a dedicated Lead conversation.");
    if (lean.validateSetupActivation)
      await lean.validateSetupActivation({ ...request, repository });
    else await lean.validateRepositoryMode(repository);
    if (existing?.enabled && existing.paused) await this.finishLeanPause(request.projectId);
  }

  private setPaused(projectId: string, paused: boolean): Promise<ProjectFactoryState> {
    return this.serialize(async () => {
      const record = await this.requireActiveProject(projectId);
      if (!paused) await this.prepareLeanResume(projectId);
      const configured = await this.mutateProject(projectId, (project) => {
        if (!project.enabled) throw new ProjectFactoryError("Factory is off for this project.");
        project.paused = paused;
        if (paused && project.mode === "lean") markLeanCleanup(project);
        else delete project.leanPauseId;
        // Manual intent takes effect even if cleanup fails or the daemon restarts.
        delete project.drain;
      });
      if (configured.mode === "lean") {
        if (paused) await this.finishLeanPause(projectId);
        else await this.startLean(record);
      } else if (paused) this.stopTimers(projectId);
      else this.startTimers(projectId);
      return this.describe(record, await this.readProject(projectId), null);
    });
  }

  private async prepareLeanResume(projectId: string): Promise<void> {
    const project = await this.readProject(projectId);
    if (!project?.enabled || project.mode !== "lean" || !project.paused) return;
    const lean = this.input.lean;
    if (!lean?.validateRepositoryMode)
      throw new ProjectFactoryError("Lean Factory is unavailable on this daemon.");
    await this.finishLeanPause(projectId);
    await lean.validateRepositoryMode(project.repository);
  }

  private disable(projectId: string): Promise<ProjectFactoryState> {
    return this.serialize(async () => {
      const record = await this.requireProject(projectId);
      this.stopTimers(projectId);
      const project = await this.readProject(projectId);
      if (!project) return this.describe(record, undefined, null);
      if (project.mode === "lean") {
        if (project.paused) await this.finishLeanPause(projectId);
        await this.input.lean?.stop(projectId, "disable");
      }
      const installationId = projectFactoryInstallationId(projectId);
      const changed: string[] = [];
      const roles =
        project.mode === "lean"
          ? await Promise.all(
              leanRoles.map(({ kind }) =>
                readLeanConversation(
                  this.input.paseoHome,
                  projectId,
                  project.repository,
                  kind,
                ).catch((error: unknown) => {
                  this.logger.warn(
                    { err: error, projectId },
                    "Could not read a Lean workspace while disabling Factory",
                  );
                  return null;
                }),
              ),
            )
          : Object.values(project.roles);
      for (const role of roles) {
        if (!role?.workspaceId || !this.input.workspaces.setProjectFactoryMember) continue;
        await this.input.workspaces.setProjectFactoryMember(role.workspaceId, null, installationId);
        changed.push(role.workspaceId);
      }
      if (changed.length > 0) this.input.onWorkspacesChanged?.(changed);
      await this.mutateProject(projectId, (current) => {
        current.enabled = false;
        current.paused = false;
        delete current.leanPauseId;
        delete current.drain;
      });
      await this.reconcileOptimizerReview(projectId, await this.readProject(projectId));
      return this.describe(record, await this.readProject(projectId), null);
    });
  }

  /**
   * Every project the Factory service knows, with its state. A damaged state file refuses
   * rather than reporting no projects, so pause_all can never claim a drain it did not make.
   */
  async list(): Promise<ProjectFactoryList> {
    const file = await this.store.read();
    const projects: ProjectFactoryList["projects"] = [];
    for (const [projectId, project] of Object.entries(file.projects)) {
      const record = await this.input.projects.get(projectId);
      const unavailable = !record || record.archivedAt ? "unavailable" : null;
      projects.push({
        projectId,
        state: unavailable ?? factoryState(project, null),
        repository: project.repository || null,
        paused: project.paused,
        ...pendingCleanup(project),
        drain: project.drain
          ? { id: project.drain.id, reason: project.drain.reason, pausedAt: project.drain.pausedAt }
          : null,
      });
    }
    return { projects };
  }

  /**
   * Read-only admission snapshot. Settle work already queued before reading; any later
   * queued operation invalidates the snapshot synchronously, even before its write starts.
   * Status-only writes bypass the queue but cannot change pause, drain or enabled state.
   */
  async captureWakeAuthority(): Promise<{
    read(projectId: string): "running" | "paused" | "draining" | "unavailable";
  }> {
    const queue = this.queue;
    const current = () => !this.stopped && this.queue === queue;
    const unavailable = { read: () => "unavailable" as const };
    await queue;
    if (!current()) return unavailable;
    try {
      const snapshot = await this.list();
      if (!current()) return unavailable;
      const projects = new Map(snapshot.projects.map((project) => [project.projectId, project]));
      return {
        read: (projectId) => {
          if (!current()) return "unavailable";
          const project = projects.get(projectId);
          if (!project || project.state === "unavailable" || project.state === "off")
            return "unavailable";
          if (project.cleanupPending) return "draining";
          if (project.drain) return "draining";
          if (project.paused) return "paused";
          return project.state === "on" ? "running" : "unavailable";
        },
      };
    } catch {
      return unavailable;
    }
  }

  /**
   * Pauses every project whose Factory is on, before a restart or upgrade, and records which
   * ones it paused. Projects already paused, off or unavailable are left alone, so a rerun
   * records nothing new. Stopping heartbeats does not reach a Foreman already mid-turn, so each
   * paused project's Foreman also gets one drain notice, steered into its turn when busy. A
   * notice that fails is retried by the next pause_all. Each drain gets a new id and clears the
   * Foreman's status line, so an acknowledgment of an earlier drain cannot satisfy this one.
   * Unavailable projects keep their pending notice until they are restored.
   */
  private pauseAll(reason: string): Promise<ProjectFactoryList> {
    return this.serialize(async () => {
      const pausedAt = this.now().toISOString();
      for (const entry of (await this.list()).projects) {
        if (entry.state === "on") {
          const configured = await this.mutateProject(entry.projectId, (project) => {
            project.paused = true;
            if (project.mode === "lean") markLeanCleanup(project);
            project.drain = { id: `drain-${randomUUID()}`, reason, pausedAt };
            const foreman = project.roles["factory-intake"];
            if (foreman) foreman.status = null;
          });
          if (configured.mode === "lean") await this.stopDrainedLean(entry.projectId);
          else this.stopTimers(entry.projectId);
        } else if (entry.state === "paused" && (entry.drain || entry.cleanupPending)) {
          if ((await this.readProject(entry.projectId))?.mode === "lean")
            await this.stopDrainedLean(entry.projectId);
        }
        if (entry.state !== "unavailable") await this.sendDrainNotice(entry.projectId);
      }
      return this.list();
    });
  }

  private async finishLeanPause(
    projectId: string,
    recovery?: import("../lean/types.js").PausedRunnerRecovery,
  ): Promise<void> {
    await this.mutateProject(projectId, (project) => {
      if (!project.paused || !project.enabled || project.mode !== "lean")
        throw new ProjectFactoryError("Lean cleanup requires a paused project.");
      markLeanCleanup(project);
    });
    if (!this.input.lean)
      throw new ProjectFactoryError("Lean Factory is unavailable on this daemon.");
    if (recovery) await this.input.lean.stop(projectId, "pause", recovery);
    else await this.input.lean.stop(projectId, "pause");
    await this.mutateProject(projectId, (project) => {
      delete project.cleanupPending;
    });
  }

  private async stopDrainedLean(projectId: string): Promise<void> {
    try {
      await this.finishLeanPause(projectId);
    } catch (err) {
      this.logger.warn({ err, projectId }, "Lean Factory remains paused with cleanup pending");
    }
  }

  private async sendDrainNotice(projectId: string): Promise<void> {
    const project = await this.readProject(projectId);
    const foreman = project?.roles["factory-intake"]?.agentId;
    if (!project?.drain || project.mode === "lean" || project.drain.noticeSentAt || !foreman)
      return;
    if (!(await this.notifyForeman(projectId, foreman, drainNotice(project.drain.id)))) return;
    await this.mutateProject(projectId, (current) => {
      if (current.drain) current.drain.noticeSentAt = this.now().toISOString();
    });
  }

  /** Steers a Factory prompt into the Foreman's turn. Returns false when it could not be sent. */
  private async notifyForeman(
    projectId: string,
    agentId: string,
    prompt: string,
  ): Promise<boolean> {
    try {
      await this.input.agents.sendPrompt(agentId, prompt, { steer: true });
      return true;
    } catch (error) {
      this.logger.warn({ err: error, projectId }, "Could not send the Foreman a drain prompt");
      return false;
    }
  }

  /** Resumes only the projects pause_all paused; a project paused by hand stays paused. */
  private resumeAll(): Promise<ProjectFactoryList> {
    return this.serialize(async () => {
      for (const entry of (await this.list()).projects) {
        // An unavailable project keeps its drain, so restoring it leaves the record intact.
        if (!entry.drain || entry.state === "unavailable") continue;
        const resume = entry.state === "paused";
        const pausedProject = resume ? await this.readProject(entry.projectId) : undefined;
        if (pausedProject?.mode === "lean" && pausedProject.drain) {
          await this.resumeDrainedLean(entry.projectId, pausedProject.drain);
          continue;
        }
        const drain = await this.mutateProject(entry.projectId, (project) => {
          if (resume) project.paused = false;
          delete project.drain;
        });
        if (resume) this.startTimers(entry.projectId);
        const foreman = drain.mode === "lean" ? null : drain.roles["factory-intake"]?.agentId;
        if (resume && foreman) await this.notifyForeman(entry.projectId, foreman, DRAIN_ENDED);
      }
      return this.list();
    });
  }

  private async resumeDrainedLean(
    projectId: string,
    previousDrain: NonNullable<ProjectState["drain"]>,
  ): Promise<void> {
    try {
      await this.prepareLeanResume(projectId);
    } catch (err) {
      this.logger.warn({ err, projectId }, "Lean Factory could not resume after drain");
      return;
    }
    await this.mutateProject(projectId, (project) => {
      project.paused = false;
      delete project.leanPauseId;
      delete project.drain;
    });
    try {
      await this.startLean(await this.requireActiveProject(projectId));
    } catch (err) {
      await this.mutateProject(projectId, (project) => {
        project.paused = true;
        project.drain = previousDrain;
        markLeanCleanup(project);
      });
      this.logger.warn({ err, projectId }, "Lean Factory start failed; restored its drain");
      await this.stopDrainedLean(projectId);
    }
  }

  private configure(request: {
    mode?: "lean" | "crew";
    projectId: string;
    role?: ProjectFactoryRoleId;
    provider?: string | null;
    profileId?: string | null;
    plannerProfileId?: string | null;
    planning?: boolean;
    workerProfileId?: string | null;
    reviewerProfileId?: string | null;
    issueAgents?: ProjectFactoryIssueAgents;
  }): Promise<ProjectFactoryState> {
    return this.serialize(async () => {
      const record = await this.requireActiveProject(request.projectId);
      if (!request.role && (request.provider !== undefined || request.profileId !== undefined))
        throw new ProjectFactoryError("Name the role whose provider or profile you are setting.");
      const project = await this.mutateProject(request.projectId, (current) => {
        if (request.mode && request.mode !== (current.mode ?? "crew")) {
          if (current.enabled)
            throw new ProjectFactoryError("Disable the Factory before switching its mode.");
          current.mode = request.mode;
        }
        if (request.plannerProfileId !== undefined)
          current.workers.plannerProfileId = request.plannerProfileId;
        if (request.planning !== undefined) current.workers.planning = request.planning;
        if (request.workerProfileId !== undefined)
          current.workers.workerProfileId = request.workerProfileId;
        if (request.reviewerProfileId !== undefined)
          current.workers.reviewerProfileId = request.reviewerProfileId;
        if (request.issueAgents === "dev")
          throw new ProjectFactoryError("Only Host issue agents are supported.");
        if (request.issueAgents === "host") current.workers.issueAgents = "host";
        if (!request.role) return;
        if (current.mode === "lean")
          throw new ProjectFactoryError(
            "Lean Factory conversations use the installation primary connection.",
          );
        const role = (current.roles[request.role] ??= emptyRoleState());
        if (request.provider !== undefined) role.launch.provider = request.provider;
        if (request.profileId !== undefined) role.launch.profileId = request.profileId;
        role.resetLaunch = !role.launch.provider && !role.launch.profileId;
      });
      const outcome = request.role
        ? await this.applyLaunch(record, request.projectId, request.role)
        : "none";
      return { state: await this.describe(record, project, null), outcome };
    }).then(({ state, outcome }) => {
      // Deliver the charter promptly after a switch instead of waiting for the next heartbeat.
      if (outcome === "switched" && request.role)
        void this.tick(request.projectId, request.role).catch((error) =>
          this.logger.warn(
            { err: error, role: request.role },
            "Factory tick after a switch failed",
          ),
        );
      return state;
    });
  }

  private setStatus(request: {
    projectId: string;
    role: ProjectFactoryRoleId;
    line: string;
  }): Promise<ProjectFactoryState> {
    // Cheap by design: one state write, no agent wake, outside the operation queue.
    return (async () => {
      const record = await this.requireProject(request.projectId);
      const project = await this.mutateProject(request.projectId, (current) => {
        if (current.mode === "lean")
          throw new ProjectFactoryError("Lean Factory records status through its runtime.");
        const role = (current.roles[request.role] ??= emptyRoleState());
        role.status = request.line
          ? { line: request.line, updatedAt: this.now().toISOString() }
          : null;
      });
      return this.describe(record, project, null);
    })();
  }

  private sendThread(request: { projectId: string; agentId: string }): Promise<{ queued: true }> {
    return this.serialize(async () => {
      const record = await this.requireActiveProject(request.projectId);
      const project = await this.readProject(request.projectId);
      if (!project?.enabled) throw new ProjectFactoryError("Factory is off for this project.");
      if (project.paused)
        throw new ProjectFactoryError("Factory is paused for this project. Resume it first.");
      const thread = await this.input.agentStorage.get(request.agentId);
      if (!thread) throw new ProjectFactoryError(`Thread ${request.agentId} was not found.`);
      const intake =
        project.mode === "lean"
          ? (await this.openLeanConversation(record, "lead"))?.agentId
          : project.roles["factory-triage"]?.agentId;
      if (!intake)
        throw new ProjectFactoryError(
          project.mode === "lean"
            ? "This project's Lean Factory Lead is unavailable."
            : "This project's Triage agent is not set up yet.",
        );
      const title = thread.title?.trim() || "Untitled";
      await this.input.agents.sendPrompt(
        intake,
        `Turn Vorteo thread ${request.agentId} (title: ${title}) into one Factory task issue for ${project.repository}, following your charter.`,
        { steer: true },
      );
      return { queued: true as const };
    });
  }

  async getInstructions(
    projectId: string,
    roleId: ProjectFactoryRoleId,
  ): Promise<ProjectFactoryInstructions> {
    const record = await this.requireProject(projectId);
    const project = await this.requireConfiguredProject(projectId);
    return this.describeInstructions(record, project, roleId);
  }

  private setInstructions(request: {
    projectId: string;
    role: ProjectFactoryRoleId;
    additions: string;
    expectedRevision: number;
  }): Promise<ProjectFactoryInstructions> {
    return this.changeInstructions(request.projectId, request.role, (role, charter) => {
      assertRevision(role, request.expectedRevision);
      return saveRevision(role.instructions, request.additions, charter, this.now().toISOString());
    });
  }

  private proposeInstructions(request: {
    projectId: string;
    role: ProjectFactoryRoleId;
    text: string;
    rationale: string;
  }): Promise<ProjectFactoryInstructions> {
    return this.changeInstructions(request.projectId, request.role, (role) => ({
      ...role.instructions,
      review: {
        status: "proposed",
        proposal: {
          text: request.text,
          rationale: request.rationale,
          proposedAt: this.now().toISOString(),
        },
      },
    }));
  }

  private acknowledgeInstructions(
    projectId: string,
    roleId: ProjectFactoryRoleId,
  ): Promise<ProjectFactoryInstructions> {
    return this.changeInstructions(projectId, roleId, (role, charter) =>
      rebase(role.instructions, charter),
    );
  }

  private resolveInstructions(request: {
    projectId: string;
    role: ProjectFactoryRoleId;
    accept: boolean;
    expectedRevision: number;
    proposedAt?: string;
  }): Promise<ProjectFactoryInstructions> {
    return this.changeInstructions(request.projectId, request.role, (role, charter) => {
      assertRevision(role, request.expectedRevision);
      const proposal = role.instructions.review.proposal;
      if (!request.accept) return rebase(role.instructions, charter);
      if (role.instructions.review.status !== "proposed" || !proposal)
        throw new ProjectFactoryError(`${PROJECT_FACTORY_INSTRUCTION_CONFLICTS.noProposal}.`);
      if (proposal.proposedAt !== request.proposedAt)
        throw new ProjectFactoryError(
          `${PROJECT_FACTORY_INSTRUCTION_CONFLICTS.proposalReplaced}. Review the new proposal and try again.`,
        );
      return saveRevision(role.instructions, proposal.text, charter, this.now().toISOString());
    });
  }

  private changeInstructions(
    projectId: string,
    roleId: ProjectFactoryRoleId,
    change: (role: RoleState, charterText: string) => RoleState["instructions"],
  ): Promise<ProjectFactoryInstructions> {
    return this.serialize(async () => {
      const record = await this.requireProject(projectId);
      const configured = await this.requireConfiguredProject(projectId);
      if (configured.mode === "lean")
        throw new ProjectFactoryError(
          "Record Lean Factory instructions as owner intent or standing rules.",
        );
      const charter = this.charterText(record, configured, roleId);
      const project = await this.mutateProject(projectId, (current) => {
        const role = (current.roles[roleId] ??= emptyRoleState());
        role.instructions = change(role, charter);
      });
      const agentId = project.roles[roleId]?.agentId;
      const instructions = project.roles[roleId]?.instructions;
      if (agentId && instructions)
        await this.input.agents.setSystemPrompt(
          agentId,
          effectiveInstructions(charter, instructions),
        );
      return this.describeInstructions(record, project, roleId);
    });
  }

  /** One heartbeat for one role: skip, or wake the agent with its tick prompt. */
  async tick(projectId: string, roleId: ProjectFactoryRoleId): Promise<void> {
    await this.serialize(async () => {
      const project = await this.readProject(projectId);
      if (!project?.enabled || project.paused || project.mode === "lean") return;
      const record = await this.input.projects.get(projectId);
      if (!record || record.archivedAt) return;
      if (roleId === "factory-mechanic") await this.reviewDrift(record);
      const roleState = project.roles[roleId];
      const agentId = roleState?.agentId;
      if (!roleState || !agentId) return;
      const agent = await this.wakeableAgent(projectId, roleId, agentId, project);
      if (!agent) return;
      const role = projectFactoryRole(roleId);
      const { effective, hash, undelivered, launchPending } = await this.prepareDelivery(
        record,
        project,
        roleId,
        agent,
      );
      const now = this.now();
      if (!(await this.assignedHere(record, roleId, role.title))) return;
      const stale = await this.scanClaims(record, roleId);
      const current = GATED_ROLES.has(roleId)
        ? await this.readFingerprint(roleId as GatedRole, project.repository)
        : null;
      const decision = shouldWake({
        role: roleId,
        current,
        last: roleState.gate.fingerprint,
        lastWakeAt: roleState.gate.lastWakeAt,
        now,
        pending: undelivered || launchPending || stale.length > 0,
      });
      if (!decision.wake) return;
      const prompt = [
        undelivered ? changedInstructionsPrompt(effective) : null,
        role.tickPrompt,
        stale.length > 0 ? staleClaimsPrompt(projectId, stale) : null,
      ]
        .filter((part) => part !== null)
        .join("\n\n");
      const outcome = await this.input.agents.sendPrompt(agentId, prompt, { steer: false });
      // A busy agent keeps the old gate, so the next tick still sees the change.
      if (outcome === "busy") return;
      await this.mutateProject(projectId, (next) => {
        const state = next.roles[roleId];
        if (!state) return;
        state.gate = { fingerprint: current, lastWakeAt: now.toISOString() };
        state.delivered = { agentId, hash };
        markNotified(next, stale, now);
      });
    });
  }

  /** The role's agent, unless it is archived or another environment is the Factory home. */
  private async wakeableAgent(
    projectId: string,
    roleId: ProjectFactoryRoleId,
    agentId: string,
    project: ProjectState,
  ): Promise<StoredAgentRecord | null> {
    const agent = await this.input.agentStorage.get(agentId);
    if (!agent || agent.archivedAt) return null;
    return (await this.homeHere(projectId, roleId, project)) ? agent : null;
  }

  /**
   * Asks the coordinator to make this environment the repository's Factory home. Enable has
   * already recorded Factory as on, so a concurrent claim from the other environment sees it;
   * a refusal puts the project back as it was and names the home.
   */
  private async claimHome(
    projectId: string,
    repository: string,
    previous: ProjectState | undefined,
  ): Promise<void> {
    const home = this.input.home;
    if (!home) return;
    let answer: FactoryHomeAnswer;
    try {
      answer = await home.ask({ repository, mode: "claim" });
    } catch (error) {
      answer = {
        outcome: "unconfirmed",
        environment: null,
        projectId: null,
        reason: `The Factory home for ${repository} could not be confirmed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (answer.outcome === "home") {
      await this.mutateProject(projectId, (project) => {
        project.home = { environment: home.environment, projectId };
      });
      return;
    }
    await this.store.mutate((file) => {
      if (previous) file.projects[projectId] = previous;
      else delete file.projects[projectId];
    });
    throw new ProjectFactoryError(
      answer.reason ??
        `Factory for ${repository} runs in another environment of this installation.`,
    );
  }

  /**
   * Whether this environment may keep running the project's Factory. Only Dev asks: the Host
   * is the default home. A role standing down says so in its status line. An unanswered check
   * keeps the last recorded decision, which survives restarts: a coordinator restart neither
   * stops a Dev home nor revives a Dev Factory that stood down. The Host never claims while Dev
   * cannot be read, so keeping a Dev home through an outage cannot start a second Factory.
   */
  private async homeHere(
    projectId: string,
    roleId: ProjectFactoryRoleId,
    project: ProjectState,
  ): Promise<boolean> {
    const home = this.input.home;
    if (!home || home.environment === "host") return true;
    const repository = project.repository;
    const lastHere = (project.home?.environment ?? home.environment) === home.environment;
    let answer: FactoryHomeAnswer;
    try {
      answer = await home.ask({ repository, mode: "check" });
    } catch (error) {
      this.logger.warn({ err: error, projectId }, "Factory home check failed");
      return lastHere;
    }
    if (answer.outcome === "unconfirmed") return lastHere;
    const elsewhere = answer.outcome === "elsewhere" && answer.environment !== null;
    const line = elsewhere
      ? `${HOME_STATUS_PREFIX}${FACTORY_HOME_LABELS[answer.environment!]} environment, which runs ${repository}.`.slice(
          0,
          PROJECT_FACTORY_STATUS_LINE_MAX,
        )
      : null;
    await this.mutateProject(projectId, (next) => {
      next.home = elsewhere
        ? { environment: answer.environment!, projectId: answer.projectId }
        : { environment: home.environment, projectId };
      const state = next.roles[roleId];
      if (!state) return;
      if (line && state.status?.line !== line)
        state.status = { line, updatedAt: this.now().toISOString() };
      else if (!line && state.status?.line.startsWith(HOME_STATUS_PREFIX)) state.status = null;
    });
    return !elsewhere;
  }

  private installation(projectId: string): string {
    return installationIdentity(this.input.serverId, projectId);
  }

  private github(): FactoryGitHub {
    return this.input.github ?? defaultFactoryGitHub;
  }

  /**
   * Whether `.github/factory.json` lets this role run here. Triage and Releases read it every
   * tick; the Foreman refreshes it for the Overview. A role turned off says so in its status
   * line, and clears that line once it runs here again.
   */
  private async assignedHere(
    record: PersistedProjectRecord,
    roleId: ProjectFactoryRoleId,
    title: string,
  ): Promise<boolean> {
    const key = (PROJECT_FACTORY_ASSIGNED_ROLES as Partial<Record<string, "triage" | "releases">>)[
      roleId
    ];
    if (!key && roleId !== "factory-intake") return true;
    const project = await this.requireConfiguredProject(record.projectId);
    const assignment = await readAssignment(this.github(), project.repository, this.now());
    const block = key
      ? assignmentBlock(assignment, key, title, this.installation(record.projectId))
      : null;
    await this.mutateProject(record.projectId, (next) => {
      next.assignment = assignment;
      const state = next.roles[roleId];
      if (!key || !state) return;
      const line = block?.slice(0, PROJECT_FACTORY_STATUS_LINE_MAX) ?? null;
      if (line && state.status?.line !== line)
        state.status = { line, updatedAt: this.now().toISOString() };
      else if (!line && state.status?.line.startsWith(ASSIGNMENT_STATUS_PREFIX))
        state.status = null;
    });
    return block === null;
  }

  /**
   * A role's first prompt. A role `.github/factory.json` gives to another installation gets a
   * prompt to wait instead, and its status line says why, so turning Factory on never starts a
   * second Triage or Releases.
   */
  private async firstPrompt(
    record: PersistedProjectRecord,
    role: ProjectFactoryRole,
  ): Promise<string> {
    if (!(role.id in PROJECT_FACTORY_ASSIGNED_ROLES)) return role.firstPrompt;
    if (await this.assignedHere(record, role.id, role.title)) return role.firstPrompt;
    return `Factory was just turned on for this project, but .github/factory.json does not assign ${role.title} to this installation (${this.installation(record.projectId)}). Do nothing now; the Factory service wakes you if that changes.`;
  }

  /**
   * On a Foreman tick, records other installations' claim branches and returns the stale ones
   * to tell it about. Other roles get none.
   */
  private async scanClaims(record: PersistedProjectRecord, roleId: ProjectFactoryRoleId) {
    if (roleId !== "factory-intake") return [];
    const project = await this.requireConfiguredProject(record.projectId);
    try {
      const scan = await scanForeignClaims({
        github: this.github(),
        repository: project.repository,
        installation: this.installation(record.projectId),
        trusted: await readTrustedAccounts(this.github(), project.repository),
        own: project.claims ?? {},
        previous: project.foreignClaims ?? {},
        now: this.now(),
      });
      await this.mutateProject(record.projectId, (next) => {
        next.foreignClaims = scan.foreign;
      });
      return scan.stale;
    } catch (error) {
      this.logger.warn({ err: error, projectId: record.projectId }, "Factory claim scan failed");
      return [];
    }
  }

  private claim(request: {
    projectId: string;
    issue: number;
    keep?: boolean;
  }): Promise<ProjectFactoryClaim> {
    return this.serialize(async () => {
      await this.requireActiveProject(request.projectId);
      const project = await this.requireConfiguredProject(request.projectId);
      if (!project.enabled)
        throw new ProjectFactoryError("Turn on Factory for this project first.");
      if (project.mode !== "lean" && project.workers.issueAgents !== "host")
        throw new ProjectFactoryError(
          "Approve issue agents on this host in Factory settings before claiming issues.",
        );
      // Intake trust comes first, so an issue nobody trusted approved never gets a branch, and
      // the Foreman's next claim on a running issue refuses once an outside edit lands. Any
      // read that fails refuses: unreadable is never trusted.
      const github = this.github();
      const unverified = (error: unknown) => {
        if (!(error instanceof FactoryTrustError)) return error;
        return new FactoryRefusal(
          `Factory could not verify who approved issue #${request.issue}, so it does not work on it. ${error.message}`,
          FACTORY_ISSUE_UNTRUSTED_CODE,
        );
      };
      let claim: ProjectFactoryClaim;
      let brief: string;
      try {
        const trusted = await readTrustedAccounts(github, project.repository);
        const facts = await readIssueFacts(github, project.repository, request.issue);
        const verdict = await issueTrust(facts, trusted);
        if (!verdict.trusted)
          throw new FactoryRefusal(verdict.reason, FACTORY_ISSUE_UNTRUSTED_CODE);
        brief = await issueBrief(facts, trusted);
        claim = await claimIssue({
          ...this.claimContext(request.projectId, project.repository, request.issue),
          trusted,
          keep: request.keep,
        });
      } catch (error) {
        throw unverified(error);
      }
      if (!claim.marker) return claim;
      // Trust lists and role assignment change only through the owner, never a Factory merge.
      const { touched, checkedHeadSha } = await ownerOnlyChanges(
        github,
        project.repository,
        request.issue,
      );
      if (touched.length)
        throw new FactoryRefusal(
          `The pull request for issue #${request.issue} changes ${touched.join(" and ")}, which only the owner may change. Label the issue factory:blocked and ask the owner to review and merge it.`,
          FACTORY_OWNER_ONLY_FILE_CODE,
        );
      return { ...claim, brief, ...(checkedHeadSha ? { checkedHeadSha } : {}) };
    });
  }

  private releaseClaim(request: {
    projectId: string;
    issue: number;
  }): Promise<ProjectFactoryClaimRelease> {
    return this.serialize(async () => {
      await this.requireActiveProject(request.projectId);
      const project = await this.requireConfiguredProject(request.projectId);
      return this.release(request.projectId, project, request.issue);
    });
  }

  private async release(
    projectId: string,
    project: ProjectState,
    issue: number,
  ): Promise<ProjectFactoryClaimRelease> {
    const branch = projectFactoryClaimBranch(issue);
    const released = await releaseClaim({
      ...this.claimContext(projectId, project.repository, issue),
      foreign: project.foreignClaims?.[branch],
    });
    await this.mutateProject(projectId, (next) => {
      if (next.foreignClaims) delete next.foreignClaims[branch];
    });
    return released;
  }

  /** Picks a new agent's account by fresh remaining quota and records the choice. */
  private pickAccount(request: {
    projectId: string;
    stage: ProjectFactoryAccountPick["stage"];
    issue?: number;
    avoid?: string;
    serverId?: string;
  }): Promise<ProjectFactoryAccountPick> {
    return this.serialize(async () => {
      await this.requireActiveProject(request.projectId);
      const project = await this.requireConfiguredProject(request.projectId);
      if (!this.input.accounts)
        throw new ProjectFactoryError("This daemon cannot read account usage.");
      const profileId = project.workers[`${request.stage}ProfileId`] ?? null;
      const now = this.now();
      const destination = request.serverId === this.input.serverId ? undefined : request.serverId;
      const picked = await chooseAccount({
        accounts: this.input.accounts,
        profileId,
        avoid: request.avoid,
        destination,
        nowMs: now.getTime(),
      });
      const pick: ProjectFactoryAccountPick = {
        stage: request.stage,
        profileId,
        ...picked,
        ...(destination ? { serverId: destination } : {}),
        pickedAt: now.toISOString(),
      };
      await this.mutateProject(request.projectId, (next) => {
        const record = {
          stage: pick.stage,
          ...(request.issue ? { issue: request.issue } : {}),
          profileId: pick.profileId,
          provider: pick.provider,
          remainingPct: pick.remainingPct,
          bound: pick.bound,
          ...(destination ? { serverId: destination } : {}),
          pickedAt: pick.pickedAt,
        };
        next.accountPicks = [...(next.accountPicks ?? []), record].slice(-ACCOUNT_PICKS_KEPT);
      });
      return pick;
    });
  }

  private claimContext(projectId: string, repository: string, issue: number) {
    return {
      github: this.github(),
      repository,
      installation: this.installation(projectId),
      issue,
      now: this.now(),
      read: async () => (await this.readProject(projectId))?.claims?.[String(issue)],
      write: async (claim: ClaimState | undefined) => {
        await this.mutateProject(projectId, (next) => {
          const claims = { ...next.claims };
          if (claim) claims[String(issue)] = claim;
          else delete claims[String(issue)];
          next.claims = claims;
        });
      },
    };
  }

  /**
   * Applies a pending launch, then works out what the agent must receive. A switch replaces the
   * session's prompt and clears the delivered marker, so both are read again after it.
   */
  private async prepareDelivery(
    record: PersistedProjectRecord,
    project: ProjectState,
    roleId: ProjectFactoryRoleId,
    agent: StoredAgentRecord,
  ) {
    const launch = await this.applyLaunch(record, record.projectId, roleId);
    const fresh = (await this.readProject(record.projectId)) ?? project;
    const delivered = fresh.roles[roleId]?.delivered;
    const effective = await this.syncSystemPrompt(
      record,
      fresh,
      roleId,
      (await this.input.agentStorage.get(agent.id)) ?? agent,
    );
    const hash = charterVersion(effective);
    return {
      effective,
      hash,
      undelivered: delivered?.agentId !== agent.id || delivered.hash !== hash,
      launchPending: launch === "pending",
    };
  }

  /**
   * The role's effective instructions, recomputed from every charter input and the additions,
   * so a renamed project or a new repository lands too. Updates the stored prompt when it differs.
   */
  private async syncSystemPrompt(
    record: PersistedProjectRecord,
    project: ProjectState,
    roleId: ProjectFactoryRoleId,
    agent: StoredAgentRecord,
  ): Promise<string> {
    const effective = effectiveInstructions(
      this.charterText(record, project, roleId),
      project.roles[roleId]?.instructions ?? emptyRoleState().instructions,
    );
    if (agent.config?.systemPrompt !== effective)
      await this.input.agents.setSystemPrompt(agent.id, effective);
    return effective;
  }

  /** Binds or creates one role. Returns its workspace ID when its membership was set. */
  /**
   * With no Foreman recorded, a live thread wearing the Foreman's label means the state file was
   * lost while that Foreman still runs. Creating another would leave two Foremen with one label,
   * and only the daemon or the owner may name the Foreman (#360, O7), so enable stops before
   * changing anything and asks the owner to adopt that thread from the app or archive it.
   */
  private async refuseUnadoptedForeman(
    projectId: string,
    adopt: Partial<Record<ProjectFactoryRoleId, string>>,
  ): Promise<void> {
    if (adopt["factory-intake"]) return;
    if ((await this.readProject(projectId))?.roles["factory-intake"]?.agentId) return;
    const label = roleLabelValue(projectId, "factory-intake");
    const labelled = (await this.input.agentStorage.list()).find(
      (agent) => agent.labels?.[PROJECT_FACTORY_ROLE_LABEL] === label && !agent.archivedAt,
    );
    if (!labelled) return;
    const title = labelled.title?.trim();
    this.logger.warn(
      { projectId, role: "factory-intake", agentId: labelled.id },
      "Factory refused to create a second Foreman",
    );
    throw new FactoryRefusal(
      `${title ? `The thread "${title}"` : "A thread"} is already labelled as this project's Foreman. Open it and choose Make this thread the Foreman, or archive it, then turn on Factory again.`,
      FACTORY_FOREMAN_UNADOPTED_CODE,
    );
  }

  /**
   * A role's agent recovered by its role label when the state file lost it. Never the Foreman:
   * its role record is what the Factory stage rule trusts (#360, decision O7), so only the
   * daemon's own creation or the owner's adopt may name it. The label is reserved, but that rests
   * on the self-declared client type (#525). A labelled thread passed over is logged so the owner
   * can archive or adopt it.
   */
  private findByRoleLabel(
    agents: StoredAgentRecord[],
    projectId: string,
    roleId: ProjectFactoryRoleId,
    label: string,
  ): StoredAgentRecord | null {
    const labelled =
      agents.find((candidate) => candidate.labels?.[PROJECT_FACTORY_ROLE_LABEL] === label) ?? null;
    if (!labelled || roleId !== "factory-intake") return labelled;
    this.logger.warn(
      { projectId, role: roleId, agentId: labelled.id },
      "Factory did not adopt a thread by its Foreman label",
    );
    return null;
  }

  private async ensureRole(
    record: PersistedProjectRecord,
    role: ProjectFactoryRole,
    adoptId: string | undefined,
  ): Promise<string | null> {
    const projectId = record.projectId;
    const project = await this.requireConfiguredProject(projectId);
    const state = project.roles[role.id] ?? emptyRoleState();
    const label = roleLabelValue(projectId, role.id);
    const charter = this.charterText(record, project, role.id);
    const instructions = effectiveInstructions(charter, state.instructions);

    let agent = state.agentId ? await this.input.agentStorage.get(state.agentId) : null;
    let adoptedNow = false;
    if (!agent) {
      const agents = await this.input.agentStorage.list();
      agent = this.findByRoleLabel(agents, projectId, role.id, label);
      const systemRole = isSystemProject(record)
        ? SYSTEM_ROLE_FOR_FACTORY_ROLE[role.id]
        : undefined;
      const adopted =
        agent ??
        (adoptId ? await this.input.agentStorage.get(adoptId) : null) ??
        (systemRole
          ? (agents.find(
              (candidate) =>
                candidate.labels?.[SYSTEM_AGENT_LABEL] === systemRole && !candidate.archivedAt,
            ) ?? null)
          : null);
      if (adopted && !agent) {
        await this.input.agents.setLabels(adopted.id, { [PROJECT_FACTORY_ROLE_LABEL]: label });
        await this.input.agents.setSystemPrompt(adopted.id, instructions);
        await this.input.agents.sendPrompt(
          adopted.id,
          `${adoptedPrompt(instructions)}\n\n${await this.firstPrompt(record, role)}`,
          { steer: true },
        );
        this.logger.info({ projectId, role: role.id, agentId: adopted.id }, "Adopted Factory role");
        adoptedNow = true;
      }
      agent = adopted;
    }

    let workspaceId = agent?.workspaceId ?? null;
    if (agent && !workspaceId)
      throw new ProjectFactoryError(
        `Agent ${agent.id} has no workspace, so it cannot hold a role.`,
      );
    if (agent) {
      await this.recordRole(projectId, role.id, {
        agentId: agent.id,
        workspaceId,
        ...(adoptedNow
          ? { delivered: { agentId: agent.id, hash: charterVersion(instructions) } }
          : {}),
      });
    } else {
      workspaceId = await this.ensureRoleWorkspace(record, role, state.workspaceId);
      await this.createRoleAgent(record, project, role, workspaceId, {
        systemPrompt: instructions,
        firstPrompt: await this.firstPrompt(record, role),
      });
    }
    return workspaceId ? this.bindMembership(record, role, workspaceId) : null;
  }

  private async ensureRoleWorkspace(
    record: PersistedProjectRecord,
    role: ProjectFactoryRole,
    recorded: string | null,
  ): Promise<string> {
    const existing = recorded ? await this.input.workspaces.get(recorded) : null;
    if (existing && !existing.archivedAt) return existing.workspaceId;
    const systemRole = isSystemProject(record) ? SYSTEM_ROLE_FOR_FACTORY_ROLE[role.id] : undefined;
    if (systemRole && this.input.workspaces.list) {
      const systemWorkspace = (await this.input.workspaces.list()).find(
        (candidate) =>
          candidate.projectId === record.projectId &&
          candidate.systemMembership?.role === systemRole &&
          !candidate.archivedAt,
      );
      if (systemWorkspace) {
        await this.recordRole(record.projectId, role.id, {
          workspaceId: systemWorkspace.workspaceId,
        });
        return systemWorkspace.workspaceId;
      }
    }
    // Recorded before creation, so a crash between the two reuses this ID instead of a second.
    const workspaceId = recorded && !existing ? recorded : generateWorkspaceId();
    await this.recordRole(record.projectId, role.id, { workspaceId });
    await this.input.createWorkspace({
      workspaceId,
      projectId: record.projectId,
      cwd: record.rootPath,
      title: `${projectName(record)} :: ${role.title}`,
    });
    return workspaceId;
  }

  private async createRoleAgent(
    record: PersistedProjectRecord,
    project: ProjectState,
    role: ProjectFactoryRole,
    workspaceId: string,
    prompts: { systemPrompt: string; firstPrompt: string },
  ): Promise<void> {
    const { systemPrompt } = prompts;
    const configured = project.roles[role.id]?.launch;
    const launch: Launch | null = configured?.provider
      ? {
          provider: configured.provider,
          ...(configured.profileId ? { profileId: configured.profileId } : {}),
        }
      : await this.input.defaultLaunch();
    if (!launch)
      throw new ProjectFactoryError(
        // Null covers a primary connection that is not chosen, not available in this
        // environment, signed out or changed during the check, and, before the coordinator
        // supports the primary connection, no usable provider at all.
        "No connection in this environment can start Factory's agents yet. In Settings, Providers, check that the primary connection is chosen, signed in and available here, then turn Factory off and on again.",
      );
    let lastError: unknown = null;
    for (const attempt of launchAttempts(launch)) {
      const created: { id: string | null } = { id: null };
      try {
        await this.input.createAgent({
          kind: "mcp",
          provider: attempt.provider,
          expectedQuotaModel: attempt.expectedQuotaModel,
          ...(attempt.profileId ? { profileId: attempt.profileId } : {}),
          title: role.title,
          cwd: record.rootPath,
          workspaceId,
          config: { systemPrompt },
          labels: { [PROJECT_FACTORY_ROLE_LABEL]: roleLabelValue(record.projectId, role.id) },
          initialPrompt: prompts.firstPrompt,
          promptFailure: "log",
          background: true,
          notifyOnFinish: false,
          // Recorded before the first prompt runs, so no later failure can lead to a second agent.
          onCreated: async ({ agentId }) => {
            created.id = agentId;
            await this.recordRole(record.projectId, role.id, {
              agentId,
              workspaceId,
              delivered: { agentId, hash: charterVersion(systemPrompt) },
              appliedLaunch: {
                provider: attempt.provider,
                profileId: attempt.profileId ?? null,
              },
            });
          },
        });
      } catch (error) {
        if (created.id) return;
        lastError = error;
        this.logger.warn(
          { err: error, role: role.id, provider: attempt.provider, profileId: attempt.profileId },
          "Could not create a Factory role agent with this launch",
        );
        continue;
      }
      if (created.id) {
        this.logger.info(
          { projectId: record.projectId, role: role.id, agentId: created.id },
          "Created Factory role agent",
        );
        return;
      }
    }
    throw new ProjectFactoryError(
      `Could not create the ${role.title} agent: ${lastError instanceof Error ? lastError.message : "unknown error"}`,
    );
  }

  /** Sets membership unless the workspace is a system workspace, which keeps its own. */
  private async bindMembership(
    record: PersistedProjectRecord,
    role: Pick<ProjectFactoryRole, "title" | "membershipRole">,
    workspaceId: string,
  ): Promise<string | null> {
    const workspace = await this.input.workspaces.get(workspaceId);
    if (!workspace || workspace.systemMembership || !this.input.workspaces.setProjectFactoryMember)
      return null;
    if (workspace.projectId !== record.projectId)
      throw new ProjectFactoryError(
        `The ${role.title} workspace belongs to another project, so it cannot hold this role.`,
      );
    const installationId = projectFactoryInstallationId(record.projectId);
    await this.input.workspaces.setProjectFactoryMember(
      workspaceId,
      {
        installationId,
        projectId: record.projectId,
        serverId: this.input.serverId,
        role: role.membershipRole,
      },
      installationId,
    );
    return workspaceId;
  }

  private async validateAdoption(
    projectId: string,
    adopt: Partial<Record<ProjectFactoryRoleId, string>>,
  ): Promise<void> {
    const seen = new Set<string>();
    for (const [roleId, agentId] of Object.entries(adopt)) {
      if (seen.has(agentId))
        throw new ProjectFactoryError(`Agent ${agentId} cannot hold two Factory roles.`);
      seen.add(agentId);
      const agent = await this.input.agentStorage.get(agentId);
      if (!agent || agent.archivedAt)
        throw new ProjectFactoryError(`Agent ${agentId} to adopt was not found.`);
      const workspace = agent.workspaceId
        ? await this.input.workspaces.get(agent.workspaceId)
        : null;
      if (!workspace || workspace.projectId !== projectId)
        throw new ProjectFactoryError(`Agent ${agentId} is not in this project's workspaces.`);
      const bound = agent.labels?.[PROJECT_FACTORY_ROLE_LABEL];
      const wanted = roleLabelValue(projectId, roleId as ProjectFactoryRoleId);
      if (bound && bound !== wanted)
        throw new ProjectFactoryError(
          `Agent ${agentId} is already bound to Factory role ${bound}.`,
        );
    }
  }

  /** Factory's hourly Mechanic replaces the Optimizer's daily review while it is on. */
  private async pauseOptimizerReview(record: PersistedProjectRecord): Promise<void> {
    const project = await this.readProject(record.projectId);
    const mechanic = project?.roles["factory-mechanic"]?.agentId;
    if (!project || !mechanic || project.pausedOptimizerScheduleId) return;
    const review = (await this.input.schedules.list()).find(
      (schedule) =>
        schedule.status === "active" &&
        schedule.name === OPTIMIZER_SCHEDULE_NAME &&
        schedule.target.type === "agent" &&
        schedule.target.agentId === mechanic,
    );
    if (!review) return;
    // Ownership first: a crash or failure after this point is finished by reconciliation.
    await this.mutateProject(record.projectId, (current) => {
      current.pausedOptimizerScheduleId = review.id;
    });
    await this.reconcileOptimizerReview(record.projectId, await this.readProject(record.projectId));
  }

  /**
   * Makes an owned Optimizer review match Factory: paused while Factory is on, resumed and
   * released once it is off. A failed resume keeps the record, so the next start retries.
   */
  private async reconcileOptimizerReview(
    projectId: string,
    project: ProjectState | undefined,
  ): Promise<void> {
    const scheduleId = project?.pausedOptimizerScheduleId;
    if (!project || !scheduleId) return;
    const schedule = (await this.input.schedules.list()).find((item) => item.id === scheduleId);
    try {
      if (project.enabled) {
        if (schedule?.status === "active") await this.input.schedules.pause(scheduleId);
        return;
      }
      if (schedule?.status === "paused") await this.input.schedules.resume(scheduleId);
    } catch (error) {
      this.logger.warn(
        { err: error, projectId, scheduleId },
        "Could not reconcile the Optimizer review heartbeat; retrying on the next start",
      );
      return;
    }
    await this.mutateProject(projectId, (current) => {
      delete current.pausedOptimizerScheduleId;
    });
  }

  /**
   * Flags roles whose project instructions predate the shipped charter, and tells the Mechanic.
   * The notice is recorded only after it is queued, so a failure or a missing Mechanic retries on
   * the next start or Mechanic tick. A crash between queueing and recording can repeat a notice;
   * that rare duplicate is accepted instead of keeping an outbox.
   */
  private async reviewDrift(record: PersistedProjectRecord): Promise<void> {
    const notify: { role: ProjectFactoryRole; version: string }[] = [];
    const project = await this.mutateProject(record.projectId, (current) => {
      for (const role of PROJECT_FACTORY_ROLES) {
        const state = current.roles[role.id];
        if (!state) continue;
        const charter = this.charterText(record, current, role.id);
        if (!hasDrifted(state.instructions, charter)) continue;
        if (state.instructions.review.status === "none")
          state.instructions.review = { status: "needed" };
        const version = charterVersion(charter);
        if (state.instructions.notifiedCharterVersion !== version) notify.push({ role, version });
      }
    });
    const mechanic = project.roles["factory-mechanic"]?.agentId;
    if (!mechanic) return;
    for (const { role, version } of notify) {
      try {
        await this.input.agents.sendPrompt(
          mechanic,
          `The shipped ${role.title} charter changed in this Vorteo update, and this project has its own instructions for that role. The old and new charter texts are available through factory.project.instructions.get (paseo factory project instructions show ${record.projectId} ${role.id}). Review them: acknowledge when nothing conflicts, or propose revised instructions for the owner.`,
          { steer: true },
        );
      } catch (error) {
        this.logger.warn(
          { err: error, role: role.id },
          "Could not tell the Mechanic about charter drift",
        );
        continue;
      }
      await this.mutateProject(record.projectId, (current) => {
        const state = current.roles[role.id];
        if (state) state.instructions.notifiedCharterVersion = version;
      });
    }
  }

  /** Keeps each role agent's stored system prompt on the current shipped charter. */
  private async refreshSystemPrompts(
    record: PersistedProjectRecord,
    project: ProjectState,
  ): Promise<void> {
    for (const role of PROJECT_FACTORY_ROLES) {
      const state = project.roles[role.id];
      if (!state?.agentId) continue;
      const agent = await this.input.agentStorage.get(state.agentId);
      if (!agent || agent.archivedAt) continue;
      const prompt = effectiveInstructions(
        this.charterText(record, project, role.id),
        state.instructions,
      );
      if (agent.config?.systemPrompt !== prompt)
        await this.input.agents.setSystemPrompt(agent.id, prompt);
    }
  }

  /**
   * Applies a configured launch that differs from the agent's last applied one. A launch set by
   * profile alone takes that profile's provider. A cleared launch switches once to the default
   * the Optimizer would use, rather than following every later change of the default.
   * A switch starts the new session with the role's effective instructions and clears the
   * delivered marker, so the next prompt carries them in full as a safety net.
   */
  private async applyLaunch(
    record: PersistedProjectRecord,
    projectId: string,
    roleId: ProjectFactoryRoleId,
  ): Promise<"none" | "pending" | "switched"> {
    const project = await this.readProject(projectId);
    const state = project?.roles[roleId];
    if (!project || !state?.agentId) return "none";
    const target = await this.targetLaunch(state);
    if (!target) return "none";
    const applied = state.appliedLaunch;
    const sameAsApplied =
      applied?.provider === target.provider &&
      (applied.profileId ?? null) === (target.profileId ?? null);
    if (sameAsApplied) {
      if (state.resetLaunch) await this.recordLaunch(projectId, roleId, target);
      return "none";
    }
    const effective = effectiveInstructions(
      this.charterText(record, project, roleId),
      state.instructions,
    );
    try {
      await this.input.agents.switchLaunch(state.agentId, target, effective);
    } catch (error) {
      // A busy thread cannot switch; the next tick tries again.
      this.logger.info({ err: error, projectId, role: roleId }, "Factory role launch is pending");
      return "pending";
    }
    await this.recordLaunch(projectId, roleId, target, { switched: true });
    return "switched";
  }

  private async targetLaunch(state: RoleState): Promise<Launch | null> {
    const { provider, profileId } = state.launch;
    if (profileId) {
      const resolved = provider ?? this.input.profileProvider?.(profileId) ?? null;
      return resolved ? { provider: resolved, profileId } : null;
    }
    if (provider) return { provider };
    return state.resetLaunch ? this.input.defaultLaunch() : null;
  }

  private async recordLaunch(
    projectId: string,
    roleId: ProjectFactoryRoleId,
    launch: Launch,
    options?: { switched: boolean },
  ): Promise<void> {
    await this.mutateProject(projectId, (current) => {
      const role = current.roles[roleId];
      if (!role) return;
      role.appliedLaunch = { provider: launch.provider, profileId: launch.profileId ?? null };
      delete role.resetLaunch;
      if (options?.switched) delete role.delivered;
    });
  }

  private async readFingerprint(role: GatedRole, repository: string): Promise<string | null> {
    const read =
      this.input.fingerprint ??
      ((gated: GatedRole, repo: string) =>
        computeFingerprint(gated, { repository: repo, gh: defaultGhRunner }));
    try {
      return await read(role, repository);
    } catch {
      return null;
    }
  }

  private startTimers(projectId: string): void {
    for (const role of PROJECT_FACTORY_ROLES) this.scheduleTick(projectId, role);
  }

  private stopTimers(projectId: string): void {
    for (const role of PROJECT_FACTORY_ROLES) {
      const key = timerKey(projectId, role.id);
      this.timerGenerations.set(key, (this.timerGenerations.get(key) ?? 0) + 1);
      const timer = this.timers.get(key);
      if (timer) clearTimeout(timer);
      this.timers.delete(key);
    }
  }

  private scheduleTick(projectId: string, role: ProjectFactoryRole): void {
    if (this.stopped) return;
    const key = timerKey(projectId, role.id);
    const existing = this.timers.get(key);
    if (existing) clearTimeout(existing);
    const generation = this.timerGenerations.get(key) ?? 0;
    const now = this.now();
    const next = computeNextRunAt(
      {
        type: "cron",
        expression: role.cron,
        ...(this.timeZone() ? { timezone: this.timeZone() } : {}),
      },
      now,
    );
    const timer = setTimeout(
      () => {
        this.timers.delete(key);
        void this.tick(projectId, role.id)
          .catch((error) =>
            this.logger.warn({ err: error, projectId, role: role.id }, "Factory tick failed"),
          )
          .finally(() => {
            // Paused or turned off since this fired: stay disarmed.
            if ((this.timerGenerations.get(key) ?? 0) !== generation) return;
            if (!this.timers.has(key)) this.scheduleTick(projectId, role);
          });
      },
      Math.max(0, next.getTime() - now.getTime()),
    );
    timer.unref?.();
    this.timers.set(key, timer);
  }

  /** Whether a role heartbeat is armed; exposed for tests. */
  hasTimer(projectId: string, roleId: ProjectFactoryRoleId): boolean {
    return this.timers.has(timerKey(projectId, roleId));
  }

  private async describe(
    record: PersistedProjectRecord,
    project: ProjectState | undefined,
    unavailable: string | null,
  ): Promise<ProjectFactoryState> {
    const state = factoryState(project, unavailable);
    return {
      schemaVersion: 1,
      ...pendingCleanup(project),
      ...(project?.mode ? { mode: project.mode } : {}),
      serverId: this.input.serverId,
      projectId: record.projectId,
      installation: this.installation(record.projectId),
      assignment: project?.assignment ?? null,
      home: this.describeHome(record, project),
      state,
      repository: project?.repository || null,
      reason: unavailable,
      workers: project
        ? { ...project.workers, issueAgents: issueAgentsIn(project) }
        : {
            plannerProfileId: null,
            planning: true,
            workerProfileId: null,
            reviewerProfileId: null,
            issueAgents: "dev",
          },
      drain: project?.drain
        ? { id: project.drain.id, reason: project.drain.reason, pausedAt: project.drain.pausedAt }
        : null,
      roles:
        project?.mode === "lean"
          ? await this.describeLeanRoles(record.projectId, project.repository)
          : PROJECT_FACTORY_ROLES.map((role) => {
              const roleState = project?.roles[role.id] ?? emptyRoleState();
              return {
                role: role.id,
                title: role.title,
                workspaceId: roleState.workspaceId,
                agentId: roleState.agentId,
                heartbeat: project?.enabled ? { cron: role.cron, paused: project.paused } : null,
                launch: roleState.launch,
                status: roleState.status,
                instructions: {
                  revision: roleState.instructions.revision,
                  review: roleState.instructions.review.status,
                },
              };
            }),
    };
  }

  private describeLeanRoles(
    projectId: string,
    repository: string,
  ): Promise<ProjectFactoryState["roles"]> {
    return Promise.all(
      leanRoles.map(async ({ id, kind }) => {
        const saved = await readLeanConversation(this.input.paseoHome, projectId, repository, kind);
        const empty = emptyRoleState();
        return {
          role: id,
          title: leanConversationTitle(kind),
          workspaceId: saved?.workspaceId ?? null,
          agentId: saved?.agentId ?? null,
          heartbeat: null,
          launch: saved?.launch ?? empty.launch,
          status: null,
          instructions: {
            revision: empty.instructions.revision,
            review: empty.instructions.review.status,
          },
        };
      }),
    );
  }

  /** Before the first answer, an enabled project's home is where it was turned on: here. */
  private describeHome(
    record: PersistedProjectRecord,
    project: ProjectState | undefined,
  ): ProjectFactoryState["home"] {
    const local = this.input.home?.environment;
    if (!local || !project?.enabled) return null;
    const home = project.home ?? { environment: local, projectId: record.projectId };
    return { ...home, here: home.environment === local };
  }

  private describeInstructions(
    record: PersistedProjectRecord,
    project: ProjectState,
    roleId: ProjectFactoryRoleId,
  ): ProjectFactoryInstructions {
    const lean = project.mode === "lean" ? leanRoles.find(({ id }) => id === roleId) : undefined;
    if (project.mode === "lean" && !lean)
      throw new ProjectFactoryError("This Factory role belongs to crew mode.");
    const state =
      (lean ? null : project.roles[roleId]?.instructions) ?? emptyRoleState().instructions;
    const shippedCharter = lean
      ? leanConversationCharter(lean.kind, {
          name: projectName(record),
          repository: project.repository,
        })
      : this.charterText(record, project, roleId);
    return {
      role: roleId,
      shippedCharter,
      charterVersion: charterVersion(shippedCharter),
      additions: state.additions,
      revision: state.revision,
      updatedAt: state.updatedAt,
      history: state.history,
      basedOn: state.basedOn,
      review: state.review,
    };
  }

  private charterText(
    record: PersistedProjectRecord,
    project: Pick<ProjectState, "repository" | "workers">,
    roleId: ProjectFactoryRoleId,
  ): string {
    const input: CharterInput = {
      projectName: projectName(record),
      repository: project.repository,
      paseoHome: this.input.paseoHome,
      isSystemProject: isSystemProject(record),
      projectId: record.projectId,
      installation: this.installation(record.projectId),
      issueAgents: issueAgentsIn(project),
    };
    return projectFactoryRole(roleId).charter(input);
  }

  private async recordRole(
    projectId: string,
    roleId: ProjectFactoryRoleId,
    patch: Partial<RoleState>,
  ): Promise<void> {
    await this.mutateProject(projectId, (project) => {
      project.roles[roleId] = { ...(project.roles[roleId] ?? emptyRoleState()), ...patch };
    });
  }

  private async mutateProject(
    projectId: string,
    change: (project: ProjectState) => void,
  ): Promise<ProjectState> {
    return this.store.mutate((file) => {
      const project = file.projects[projectId];
      if (!project) throw new ProjectFactoryError("Turn on Factory for this project first.");
      change(project);
      return structuredClone(project);
    });
  }

  private async readProject(projectId: string): Promise<ProjectState | undefined> {
    return (await this.store.read()).projects[projectId];
  }

  private async requireConfiguredProject(projectId: string): Promise<ProjectState> {
    const project = await this.readProject(projectId);
    if (!project) throw new ProjectFactoryError("Turn on Factory for this project first.");
    return project;
  }

  private async requireProject(projectId: string): Promise<PersistedProjectRecord> {
    const record = await this.input.projects.get(projectId);
    if (!record) throw new ProjectFactoryError(`Unknown project: ${projectId}`);
    return record;
  }

  private async requireActiveProject(projectId: string): Promise<PersistedProjectRecord> {
    const record = await this.requireProject(projectId);
    if (record.archivedAt) throw new ProjectFactoryError("This project is archived.");
    return record;
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private now(): Date {
    return this.input.now?.() ?? new Date();
  }

  private timeZone(): string | undefined {
    return this.input.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  }
}

/** GitHub repository names compare without case. */
function sameRepository(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** Each stale head is told once; a new head on the branch starts its clock again. */
function markNotified(
  project: ProjectState,
  stale: readonly { branch: string; headSha: string }[],
  now: Date,
): void {
  for (const claim of stale) {
    const foreign = project.foreignClaims?.[claim.branch];
    if (foreign?.headSha === claim.headSha) foreign.notifiedAt = now.toISOString();
  }
}

function factoryState(
  project: ProjectState | undefined,
  unavailable: string | null,
): ProjectFactoryState["state"] {
  if (unavailable) return "unavailable";
  if (!project?.enabled) return "off";
  return project.paused ? "paused" : "on";
}

function assertRevision(role: RoleState, expected: number): void {
  if (role.instructions.revision !== expected)
    throw new ProjectFactoryError(
      `${PROJECT_FACTORY_INSTRUCTION_CONFLICTS.revision}; they are now at revision ${role.instructions.revision}. Reload and try again.`,
    );
}

function changedInstructionsPrompt(effective: string): string {
  return `Your standing instructions changed. These replace the earlier ones:\n\n${effective}`;
}

function adoptedPrompt(instructions: string): string {
  return `You now hold a standing Factory role. These are your standing instructions from now on; they replace any earlier ones.\n\n${instructions}`;
}

function projectName(record: PersistedProjectRecord): string {
  return record.customName ?? record.displayName;
}

function isSystemProject(record: PersistedProjectRecord): boolean {
  return record.systemProject?.kind === SYSTEM_PROJECT_KIND;
}

function timerKey(projectId: string, roleId: ProjectFactoryRoleId): string {
  return `${projectId}\u0000${roleId}`;
}
