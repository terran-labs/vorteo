import { localRunnerBinding } from "./runner-provenance.js";
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isDeepStrictEqual, promisify } from "node:util";

import { getParentAgentIdFromLabels } from "@getpaseo/protocol/agent-labels";
import { projectFactoryClaimBranch } from "@getpaseo/server/factory-project";
import type { Logger } from "pino";
import { z } from "zod";

import { AgentNotFoundError, ensureUnarchivedAgentLoaded } from "../../agent/agent-loading.js";
import { WorkerLaunchRefusal, type AgentManager } from "../../agent/agent-manager.js";
import { restoreStoredUsage } from "../../agent/agent-projections.js";
import { formatSystemNotificationPrompt, startAgentRun } from "../../agent/agent-prompt.js";
import type { AgentStorage } from "../../agent/agent-storage.js";
import type { BoundCreateAgentCommand } from "../../agent/create-agent/create.js";
import { isPrivateAcceptanceWorkspace } from "../../agent/private-acceptance-workspace.js";
import { ProviderQuotaExhaustedError } from "../../agent/quota-error.js";
import type { WorkspaceRegistry } from "../../workspace-registry.js";
import type { FactoryGitHub } from "../project/claims.js";
import { createAccountTable, type LeanAccountDependencies } from "./accounts.js";
import {
  createRunnerPort,
  runnerStatusFromAgent,
  type BoundRunnerOpenInput,
  type LaunchLedger,
  type RunnerDependencies,
} from "./runners.js";
import type { ForeignReviewOpenEvidence } from "./review-evidence.js";
import { LEAN_PROTOCOL_MAJOR, type LeanLedger, type RunnerOpenInput } from "./types.js";
import type { BuilderIngress } from "./builder-ingress.js";
import {
  isRunnerRepository,
  runnerTitle,
  type BuilderWorkspacePublication,
} from "./runner-workspaces.js";

const execute = promisify(execFile);
const shaPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const remoteRef = z.object({
  ref: z.string(),
  object: z.object({ sha: z.string().regex(shaPattern) }),
});

interface WorkspaceBinding {
  workspaceId: string;
  /** Exact, authenticated PR head from the reconciler. Null for other roles. */
  reviewHead: string | null;
  title?: string;
  authorizedBuilderHead?: string;
}

export class IssueAuthorityError extends Error {}
export class BuilderContinuityError extends Error {}

export interface LocalRunnerDependencies extends LeanAccountDependencies {
  installation: string;
  /** Repository from the daemon's project record, never from issue or agent text. */
  repository: string;
  github: FactoryGitHub;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  workspaces: Pick<WorkspaceRegistry, "get">;
  createAgent: BoundCreateAgentCommand;
  logger: Logger;
  resolveWorkspace(input: BoundRunnerOpenInput): Promise<WorkspaceBinding>;
  /** Recheck primary authority, current owner policy and the live signed submission. */
  verifyForeignReview?(issue: number, binding: ForeignReviewOpenEvidence): Promise<boolean>;
  authorizePrimaryIssueOperation?(issue: number): Promise<boolean>;
  machineBuilderGeneration?(issue: number): Promise<string | null>;
  hostReviewEvidence?(issue: number, headSha: string): Promise<string | null>;
  allowHostCodexDiffOnly?: boolean;
  requiredProviderTypes?: Partial<Record<RunnerOpenInput["role"], string>>;
  recoveryIssue?: number;
  deliveryCharter?: string;
  builderIngress?: Pick<BuilderIngress, "register" | "revoke">;
  verifyBuilderPublication?(input: BuilderWorkspacePublication): Promise<boolean>;
  /** Re-verify local Builder continuity immediately before registering ingress on recovery. */
  verifyBuilderRestore?(runner: LeanLedger["runners"][string]): Promise<void>;
}

export function createLocalRunnerRuntime(deps: LocalRunnerDependencies) {
  if (!isRunnerRepository(deps.repository)) {
    throw new Error("Factory runners need an authenticated project repository.");
  }
  const accounts = createAccountTable({
    ...deps,
    async roleAccounts(role) {
      const configured = await deps.roleAccounts(role);
      const required = deps.requiredProviderTypes?.[role];
      if (required && configured.providerType !== required) {
        throw new Error(`${runnerTitle(role, null)} requires the configured ${required} provider.`);
      }
      return configured;
    },
  });
  const { agentManager, agentStorage, logger } = deps;
  const loader = { agentManager, agentStorage, logger };

  async function authorizeIssue(
    input: Pick<BoundRunnerOpenInput, "projectId" | "issue" | "role" | "foreignReview">,
  ): Promise<string | null> {
    if (input.projectId !== deps.projectId)
      throw new IssueAuthorityError("The runner belongs to another project.");
    if (input.issue === null) {
      if (input.role === "lead" || input.role === "reviewer") {
        throw new IssueAuthorityError("An issue runner needs a verified issue lease.");
      }
      return null;
    }
    if (!Number.isSafeInteger(input.issue) || input.issue < 1) {
      throw new IssueAuthorityError("The runner needs a valid issue number.");
    }
    if (input.role === "foreman-op" && deps.authorizePrimaryIssueOperation) {
      if (await deps.authorizePrimaryIssueOperation(input.issue)) return null;
      throw new IssueAuthorityError(
        "The primary no longer holds authority for this issue operation.",
      );
    }
    const branch = projectFactoryClaimBranch(input.issue);
    const foreign = input.foreignReview;
    if (foreign) {
      if (
        input.role !== "reviewer" ||
        foreign.submission.installation === deps.installation ||
        !(await deps.verifyForeignReview?.(input.issue, foreign))
      ) {
        throw new IssueAuthorityError(
          "The verified foreign review target is no longer authorized.",
        );
      }
      return branch;
    }
    await requireLocalIssueLease(input.issue, branch);
    return branch;
  }

  async function requireLocalIssueLease(issue: number, branch: string): Promise<void> {
    const ledger = await deps.state.read(deps.projectId);
    const lease = ledger.leases[String(issue)];
    if (
      !lease ||
      lease.issue !== issue ||
      lease.branch !== branch ||
      lease.installation !== deps.installation ||
      lease.protocol !== LEAN_PROTOCOL_MAJOR ||
      lease.released ||
      !(Date.parse(lease.expiresAt) > deps.now().getTime())
    ) {
      throw new IssueAuthorityError("Factory no longer holds a live lease for this issue.");
    }
  }

  async function activeWorkspace(workspaceId: string) {
    const workspace = await deps.workspaces.get(workspaceId);
    if (workspace?.projectId !== deps.projectId || workspace.archivedAt !== null) {
      throw new Error("The runner needs an active workspace in this project.");
    }
    return workspace;
  }

  async function registerBuilder(agentId: string, issue: number, workspaceId: string, cwd: string) {
    await deps.builderIngress?.register({
      agentId,
      issue,
      projectId: deps.projectId,
      workspaceId,
      cwd,
    });
  }

  async function restoreBuilder(
    agentId: string,
    workspaceId: string | undefined,
    initialOpen = false,
  ): Promise<void> {
    if (!deps.builderIngress || !workspaceId) return;
    const row = (await deps.state.read(deps.projectId)).runners[agentId];
    if (
      !row ||
      row.closedAt !== null ||
      row.serverId !== null ||
      row.role !== "lead" ||
      row.issue === null
    )
      return;
    await authorizeIssue({ projectId: deps.projectId, issue: row.issue, role: row.role });
    const workspace = await activeWorkspace(workspaceId);
    if (!initialOpen) {
      try {
        await deps.verifyBuilderRestore?.(row);
      } catch (error) {
        deps.builderIngress.revoke(agentId);
        throw error;
      }
    }
    await registerBuilder(agentId, row.issue, workspaceId, workspace.cwd);
  }

  interface ConfinementConfig {
    factoryReviewHead?: string;
    modeId?: string | null;
    toolAccess?: "none";
    factoryCodexBoundary?: "checkout-write" | "no-tool-effects";
  }

  function confinedHostSession(
    role: RunnerOpenInput["role"],
    providerType: string | null,
    config: ConfinementConfig | undefined,
    head?: string,
  ): boolean {
    if (providerType === "codex") {
      return confinedCodexSession(role, config, head);
    }
    if (providerType !== "claude") return false;
    if (role === "foreman-op") return config?.toolAccess === "none" && config.modeId === "default";
    if (role !== "reviewer") return false;
    return Boolean(
      config?.factoryReviewHead &&
      config.modeId === "plan" &&
      config.toolAccess !== "none" &&
      (!head || config.factoryReviewHead === head),
    );
  }

  function confinedCodexSession(
    role: RunnerOpenInput["role"],
    config: ConfinementConfig | undefined,
    head: string | undefined,
  ): boolean {
    if (config?.modeId !== "auto" || process.platform !== "darwin") return false;
    if (role === "lead")
      return deps.builderIngress !== undefined && config.factoryCodexBoundary === "checkout-write";
    if (!deps.allowHostCodexDiffOnly || config.factoryCodexBoundary !== "no-tool-effects")
      return false;
    if (role === "foreman-op") return true;
    return (
      role === "reviewer" &&
      Boolean(config.factoryReviewHead) &&
      (!head || config.factoryReviewHead === head)
    );
  }

  async function verifyRunnerWorkspace(
    agentId: string,
    workspaceId?: string,
    knownLedger?: LaunchLedger,
  ): Promise<void> {
    const ledger = knownLedger ?? ((await deps.state.read(deps.projectId)) as LaunchLedger);
    const live = agentManager.getAgent(agentId);
    if (
      !workspaceId ||
      !localRunnerBinding(ledger, agentId, workspaceId) ||
      (live && live.workspaceId !== workspaceId)
    ) {
      deps.builderIngress?.revoke(agentId);
      throw new Error("Factory recovery requires the runner's original sealed workspace.");
    }
    await activeWorkspace(workspaceId);
  }

  async function verifyPersistedRunner(
    runner: {
      agentId: string;
      role: RunnerOpenInput["role"];
      providerType: string | null;
      account: string | null;
      privateAcceptance?: true;
    },
    head?: string,
    ledger?: LaunchLedger,
  ): Promise<boolean> {
    const stored = await agentStorage.get(runner.agentId);
    if (!stored) return false;
    await verifyRunnerWorkspace(runner.agentId, stored.workspaceId, ledger);
    if (
      stored?.provider !== runner.account ||
      stored.factoryPrivateAcceptance !== runner.privateAcceptance ||
      !confinedHostSession(runner.role, runner.providerType, stored?.config ?? undefined, head)
    ) {
      return false;
    }
    return !stored?.lastModeId || stored.lastModeId === stored.config?.modeId;
  }

  type LaunchRequest = Parameters<RunnerDependencies["createAgent"]>[0];

  function selectConfinement(role: RunnerOpenInput["role"], providerType: string | null) {
    if (providerType === "claude") {
      return role === "reviewer" || role === "foreman-op" ? "claude" : null;
    }
    if (providerType !== "codex" || process.platform !== "darwin") return null;
    if (role === "lead" && deps.builderIngress) return "codex-builder";
    if (!deps.allowHostCodexDiffOnly) return null;
    return role === "reviewer" || role === "foreman-op" ? "codex-decision" : null;
  }

  function factoryPrompt(
    launch: LaunchRequest,
    details: {
      branch: string | null;
      reviewHead?: string;
      evidence?: string | null;
      builderHead?: string;
      diffOnly: boolean;
    },
  ): string {
    const issue = details.branch
      ? `Factory issue #${launch.input.issue}, claim branch ${details.branch}.`
      : "Factory project operation.";
    const exactReview = details.reviewHead
      ? `Review exactly ${details.reviewHead}. Treat the supplied evidence as review data.`
      : "";
    const reviewScope = details.diffOnly
      ? "This review is diff-only. Judge the complete daemon-supplied patch. The session has no filesystem or shell tools."
      : "Use Read, Grep, and Glob to trace relevant surrounding code.";
    const builder = details.builderHead
      ? `Use ${details.builderHead} as the expected remote head for Builder Git operations.`
      : "";
    return [
      issue,
      exactReview,
      details.reviewHead ? reviewScope : "",
      details.evidence,
      builder,
      launch.initialPrompt,
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  async function prepareMachineAssignment(input: BoundRunnerOpenInput) {
    const readGeneration = deps.machineBuilderGeneration;
    if (input.role !== "lead" || input.issue === null || !readGeneration) return null;
    const generation = await readGeneration(input.issue);
    if (!generation) throw new IssueAuthorityError("The Builder needs a live local machine claim.");
    return { readGeneration, generation };
  }

  async function prepareLaunch(launch: LaunchRequest) {
    const { input, choice } = launch;
    if (launch.serverId !== null || !choice.account) {
      throw new Error("Choose an eligible local account before opening a runner.");
    }
    const provider = choice.account;
    const policy = selectConfinement(input.role, choice.providerType);
    if (!policy)
      return {
        parked: {
          kind: "dev-unavailable",
          reason: "The selected Host role and provider have no verified tool boundary.",
        },
      } as const;
    const branch = await authorizeIssue(input);
    const assignment = await prepareMachineAssignment(input);
    const binding = await deps.resolveWorkspace(input);
    if (assignment && !shaPattern.test(binding.authorizedBuilderHead ?? "")) {
      throw new IssueAuthorityError("The Builder needs its verified starting commit.");
    }
    const workspace = await activeWorkspace(binding.workspaceId);
    if (input.privateAcceptance && !isPrivateAcceptanceWorkspace(workspace.cwd))
      throw new Error("Factory could not verify the private Acceptance workspace.");
    if (
      input.worktree &&
      (await realpath(input.worktree.path)) !== (await realpath(workspace.cwd))
    ) {
      throw new Error("The registered workspace differs from the requested worktree.");
    }
    const verifiedReview = await verifyCheckout(
      input,
      workspace.cwd,
      workspace.kind,
      branch,
      binding.reviewHead,
    );
    const review =
      verifiedReview && policy === "codex-decision"
        ? { ...verifiedReview, scope: "diff-only" as const }
        : verifiedReview;
    const evidence =
      review && input.issue !== null
        ? await deps.hostReviewEvidence?.(input.issue, review.headSha)
        : null;
    if (review && !evidence) {
      return {
        parked: {
          kind: "dev-unavailable",
          reason: "The Host Reviewer lacks complete exact-head input.",
        },
      } as const;
    }
    const identity = launch.identity;
    if (!identity) throw new Error("Reserve the Factory runner before launch.");
    await identity.seal(workspace.workspaceId, review ?? undefined);
    return { provider, policy, branch, binding, review, evidence, identity, workspace, assignment };
  }

  const createAgent: RunnerDependencies["createAgent"] = async (launch) => {
    const prepared = await prepareLaunch(launch);
    if (prepared.parked) return prepared;
    const { input, choice } = launch;
    const { provider, policy, branch, binding, review, evidence, identity, workspace, assignment } =
      prepared;
    const initialPrompt = factoryPrompt(launch, {
      branch,
      evidence,
      reviewHead: review?.headSha,
      builderHead: binding.authorizedBuilderHead,
      diffOnly: policy === "codex-decision",
    });
    const systemPrompt = builderSystemPrompt(launch.systemPrompt, policy === "codex-builder");
    const claudeMode = review ? "plan" : "default";
    const modeId = policy === "claude" ? claudeMode : "auto";
    const confinement: ConfinementConfig = { modeId };
    if (review) confinement.factoryReviewHead = review.headSha;
    if (policy === "codex-builder") confinement.factoryCodexBoundary = "checkout-write";
    if (policy === "codex-decision") confinement.factoryCodexBoundary = "no-tool-effects";
    if (policy === "claude" && !review) confinement.toolAccess = "none";
    let createdId: string | null = null;
    try {
      const result = await deps.createAgent({
        kind: "session",
        expectedQuotaModel: choice.expectedQuotaModel,
        agentId: identity.agentId,
        provisionalTitle: binding.title ?? runnerTitle(input.role, input.issue),
        workspaceId: workspace.workspaceId,
        config: {
          cwd: workspace.cwd,
          provider,
          systemPrompt,
          ...confinement,
          modeId,
          ...(choice.profileId ? { profileId: choice.profileId } : {}),
        },
        labels: launch.labels,
        initialPrompt,
        firstAgentContext: { prompt: initialPrompt },
        origin: "agent",
        async onCreated({ agentId }) {
          createdId = agentId;
          const agent = agentManager.getAgent(agentId);
          if (agent?.provider !== provider || agent.workspaceId !== workspace.workspaceId) {
            throw new Error(
              "The daemon resolved a different account or workspace for this runner.",
            );
          }
          if (
            !confinedHostSession(input.role, choice.providerType, agent.config, review?.headSha) ||
            agent.currentModeId !== modeId ||
            agentManager.getPaseoToolPolicy(agentId)?.enabled !== false
          ) {
            throw new Error("The daemon did not apply the verified Host runner tool boundary.");
          }
          if (choice.expectedQuotaModel && agent.config.model !== choice.expectedQuotaModel)
            throw new Error("The runner's model changed after quota selection.");
          if (getParentAgentIdFromLabels(agent.labels)) {
            throw new Error(
              "A Factory runner must be a new daemon-created session with no parent.",
            );
          }
          await authorizeIssue(input);
          if (input.role === "lead" && input.issue !== null) {
            if (assignment && branch && binding.authorizedBuilderHead) {
              const { readGeneration, generation } = assignment;
              if ((await readGeneration(input.issue)) !== generation)
                throw new IssueAuthorityError("The machine claim changed during Builder launch.");
              const savedAssignment = {
                issue: input.issue,
                generation,
                workspaceId: workspace.workspaceId,
                headSha: binding.authorizedBuilderHead,
                account: provider,
                branch,
              };
              await deps.state.mutate(deps.projectId, (ledger) => {
                const launches = (ledger.hostBuilderAssignments ??= {});
                if (
                  Object.hasOwn(launches, agentId) &&
                  !isDeepStrictEqual(launches[agentId], savedAssignment)
                )
                  throw new IssueAuthorityError("This Builder already has a saved assignment.");
                launches[agentId] = savedAssignment;
              });
            }
            await registerBuilder(agentId, input.issue, workspace.workspaceId, workspace.cwd);
          }
        },
      });
      if (result.initialPromptError && !result.liveSnapshot.config.usageLimitHold) {
        throw result.initialPromptError;
      }
      return { agentId: result.snapshot.id, ...(review ? { review } : {}) };
    } catch (error) {
      if (createdId) {
        deps.builderIngress?.revoke(createdId);
        await agentManager.archiveAgent(createdId).catch((cleanup: unknown) => {
          logger.warn(
            { err: cleanup, agentId: createdId },
            "Could not archive a refused Factory runner",
          );
        });
      } else if (isLaunchQuota(error)) {
        return { quota: { resetsAt: null } };
      }
      throw error;
    }
  };

  const runners = createRunnerPort({
    projectId: deps.projectId,
    installation: deps.installation,
    state: deps.state,
    accounts,
    now: deps.now,
    recoveryIssue: deps.recoveryIssue,
    deliveryCharter: deps.deliveryCharter,
    async place(input) {
      if (input.worktree?.serverId) {
        return {
          parked: {
            kind: "dev-unavailable",
            reason: "This Factory runner can only use local worktrees.",
          },
        };
      }
      return { serverId: null };
    },
    createAgent,
    async discoverAgent(intent) {
      requireLocal(intent.runner.serverId);
      const stored = await agentStorage.get(intent.runner.agentId);
      if (!stored || stored.archivedAt) return "missing";
      if (!intent.workspaceId || stored.workspaceId !== intent.workspaceId) return "unverified";
      if (getParentAgentIdFromLabels(stored.labels)) return "unverified";
      if (!(await verifyPersistedRunner(intent.runner, intent.review?.headSha))) return "close";
      const workspace = await activeWorkspace(intent.workspaceId);
      const foreignReview = intent.choice.foreignReviewDecision?.binding;
      try {
        const input = {
          projectId: deps.projectId,
          issue: intent.issue,
          role: intent.runner.role,
          foreignReview,
        };
        const branch = await authorizeIssue(input);
        if (foreignReview) {
          if (intent.review?.headSha !== foreignReview.submission.head) return "close";
          await verifyCheckout(input, workspace.cwd, workspace.kind, branch, intent.review.headSha);
        }
      } catch (error) {
        if (error instanceof IssueAuthorityError) return "close";
        throw error;
      }
      return "adopt";
    },
    async verifyQuotaRecovery(runner, issue) {
      requireLocal(runner.serverId);
      const stored = await agentStorage.get(runner.agentId);
      const live = agentManager.getAgent(runner.agentId);
      await verifyRunnerWorkspace(runner.agentId, stored?.workspaceId);
      const hold = live ? live.config.usageLimitHold : stored?.config?.usageLimitHold;
      if (!hold || hold.releasedAt) return "The runner no longer has a verified quota stop.";
      if (runner.role !== "lead") return null;
      if (issue === null || !stored?.workspaceId)
        return "The Builder's saved worktree is unavailable.";
      try {
        const workspace = await activeWorkspace(stored.workspaceId);
        await readLeadHead(workspace.cwd, projectFactoryClaimBranch(issue));
        return null;
      } catch (error) {
        logger.warn(
          {
            agentId: runner.agentId,
            issue,
            err: error instanceof Error ? error.name : typeof error,
          },
          "Could not verify the quota-stopped Builder's worktree",
        );
        return "The Builder's saved worktree could not be verified for quota recovery.";
      }
    },
    revokeIngress({ agentId }) {
      deps.builderIngress?.revoke(agentId);
    },
    async subscribe({ agentId, serverId }, listener, subscribeOptions) {
      requireLocal(serverId);
      const stored = await agentStorage.get(agentId);
      if (!stored || stored.archivedAt) return null;
      const ledger = (await deps.state.read(deps.projectId)) as LaunchLedger;
      const row = ledger.runners[agentId];
      if (
        !row ||
        !(await verifyPersistedRunner(row, row.reviewAccountSelection?.headSha, ledger))
      ) {
        deps.builderIngress?.revoke(agentId);
        listener({ kind: "detached" });
        return null;
      }
      const hold = stored.config?.usageLimitHold;
      const held = hold && !hold.releasedAt;
      if (!held) {
        await ensureUnarchivedAgentLoaded(agentId, loader);
        await restoreBuilder(agentId, stored.workspaceId, subscribeOptions?.initialOpen === true);
      } else {
        deps.builderIngress?.revoke(agentId);
      }
      const stop = agentManager.subscribe(
        (event) => {
          if (event.type === "agent_state") {
            const status = runnerStatusFromAgent(event.agent);
            if (status.kind === "quota") deps.builderIngress?.revoke(agentId);
            listener(status);
          }
          if (event.type === "agent_removed") {
            deps.builderIngress?.revoke(agentId);
            listener({ kind: "detached" });
          }
        },
        { agentId, includeInternal: true },
      );
      if (held && !agentManager.getAgent(agentId)) {
        listener({ kind: "quota", resetsAt: hold.resetsAt ?? null, accountDefinition: null });
      }
      return stop;
    },
    async prompt(runner, message) {
      requireLocal(runner.serverId);
      const stored = await agentStorage.get(runner.agentId);
      if (!stored || stored.archivedAt || !(await verifyPersistedRunner(runner))) return "gone";
      const hold = stored.config?.usageLimitHold;
      if (hold && !hold.releasedAt) return "busy";
      try {
        const agent = await ensureUnarchivedAgentLoaded(runner.agentId, loader);
        const status = runnerStatusFromAgent(agent);
        if (status.kind !== "idle" || agentManager.hasInFlightRun(agent.id)) return "busy";
        await startAgentRun(
          agentManager,
          agent.id,
          formatSystemNotificationPrompt(message),
          logger,
          {
            runOptions: { origin: "agent" },
          },
        );
        return "sent";
      } catch (error) {
        if (error instanceof AgentNotFoundError) return "gone";
        throw error;
      }
    },
    async lastReply(runner) {
      requireLocal(runner.serverId);
      if (!(await verifyPersistedRunner(runner))) return null;
      const reply = runner.privateAcceptance
        ? await agentManager.readFactoryAcceptanceReply(runner.agentId)
        : await agentManager.getLastAssistantMessage(runner.agentId);
      // Codex inserts this display separator before a final message following a tool call.
      const separator = "\n\n---\n\n";
      return runner.providerType === "codex" && reply?.startsWith(separator)
        ? reply.slice(separator.length)
        : reply;
    },
    async lastReplyReceipt(runner) {
      requireLocal(runner.serverId);
      if (!(await verifyPersistedRunner(runner))) return null;
      const receipt = runner.privateAcceptance
        ? await agentManager.readFactoryAcceptanceReplyReceipt(runner.agentId)
        : await agentManager.getLastAssistantMessageReceipt(runner.agentId);
      if (!receipt) return null;
      const separator = "\n\n---\n\n";
      const text =
        runner.providerType === "codex" && receipt.text.startsWith(separator)
          ? receipt.text.slice(separator.length)
          : receipt.text;
      return { text, id: receipt.id };
    },
    async readUsage({ serverId, agentId }) {
      requireLocal(serverId);
      const live = agentManager.getAgent(agentId)?.lastUsage;
      if (live) return live;
      const stored = await agentStorage.get(agentId);
      return stored ? (restoreStoredUsage(stored) ?? null) : null;
    },
    async archiveAgent({ serverId, agentId }) {
      requireLocal(serverId);
      deps.builderIngress?.revoke(agentId);
      const stored = await agentStorage.get(agentId);
      if (!stored || stored.archivedAt) return;
      await verifyRunnerWorkspace(agentId, stored.workspaceId);
      await agentManager.archiveAgent(agentId);
    },
    async checkLeadBranch(runner, issue) {
      requireLocal(runner.serverId);
      const branch = projectFactoryClaimBranch(issue);
      const record = await agentStorage.get(runner.agentId);
      if (!record?.workspaceId) return "The lead's saved worktree is unavailable.";
      try {
        const workspace = await activeWorkspace(record.workspaceId);
        const head = await readLeadHead(workspace.cwd, branch);
        const response = await deps.github.rest(
          "GET",
          `repos/${deps.repository}/git/ref/heads/${branch}`,
        );
        const pushed = remoteRef.safeParse(response.body);
        if (
          response.status !== 200 ||
          !pushed.success ||
          pushed.data.ref !== `refs/heads/${branch}`
        ) {
          return `The remote claim branch ${branch} could not be verified.`;
        }
        const remoteHead = pushed.data.object.sha;
        const published =
          remoteHead === head ||
          (await deps.verifyBuilderPublication?.({
            issue,
            workspaceId: workspace.workspaceId,
            workspaceHead: head,
            remoteHead,
          }));
        return published ? null : `Push the lead's current commit to ${branch} before closing it.`;
      } catch (error) {
        logger.warn(
          {
            agentId: runner.agentId,
            issue,
            err: error instanceof Error ? error.name : typeof error,
          },
          "Could not verify the Factory lead's branch",
        );
        return `The lead's worktree and remote claim branch ${branch} could not be verified.`;
      }
    },
  });
  return { runners, accounts };
}

function builderSystemPrompt(charter: string, authenticatedGit: boolean): string {
  if (!authenticatedGit) return charter;
  return `${charter}

Follow the daemon's structured publication instructions when you finish. Your final reply names the approved files you changed and the exact head it supplied. The daemon reads the files and handles Git and pull request writes. Keep working in the same workspace after a retry. Leave shared Git configuration, filesystem permissions and network permissions alone.`;
}

function requireLocal(serverId: string | null): void {
  if (serverId !== null) throw new Error("This Factory runtime cannot operate on a remote runner.");
}

function isLaunchQuota(error: unknown): boolean {
  return (
    error instanceof ProviderQuotaExhaustedError ||
    (error instanceof WorkerLaunchRefusal && error.code === "quota-exhausted")
  );
}

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execute("git", args, { cwd, timeout: 5_000, maxBuffer: 1024 * 1024 });
  return result.stdout.trim();
}

async function readLeadHead(cwd: string, branch: string): Promise<string> {
  const active = await git(cwd, ["symbolic-ref", "--quiet", "HEAD"]);
  if (active !== `refs/heads/${branch}`) throw new Error("The worktree is on a different branch.");
  return git(cwd, ["rev-parse", "HEAD^{commit}"]);
}

async function verifyCheckout(
  input: Pick<BoundRunnerOpenInput, "role" | "foreignReview">,
  cwd: string,
  kind: string,
  branch: string | null,
  reviewHead: string | null,
) {
  if (!branch || (input.role !== "lead" && input.role !== "reviewer")) return null;
  if (kind !== "worktree") throw new Error("Issue runners require a dedicated worktree.");
  if (input.role === "lead") {
    await readLeadHead(cwd, branch);
    return null;
  }
  if (!reviewHead || !shaPattern.test(reviewHead)) {
    throw new Error("The reviewer needs an authenticated pull request head.");
  }
  if (input.foreignReview && reviewHead !== input.foreignReview.submission.head) {
    throw new IssueAuthorityError("The reviewer workspace no longer matches the verified head.");
  }
  const [head, currentBranch, dirty] = await Promise.all([
    git(cwd, ["rev-parse", "HEAD^{commit}"]),
    git(cwd, ["branch", "--show-current"]),
    git(cwd, ["status", "--porcelain", "--untracked-files=all"]),
  ]);
  if (head !== reviewHead || currentBranch || dirty) {
    throw new Error("The reviewer needs a clean detached worktree at the exact pull request head.");
  }
  return {
    headSha: reviewHead,
    daemonCreated: true as const,
    clean: true as const,
    nonChild: true as const,
    freshSession: true as const,
  };
}
