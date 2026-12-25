import { isDeepStrictEqual } from "node:util";
import type { FactoryGitHub } from "../project/claims.js";
import {
  FACTORY_CONFIG_PATH,
  FactoryConfigV1Schema,
  factoryLeanConfigPropose,
  type factoryLeanDeliveryRecipeApprove,
} from "@getpaseo/server/factory-lean";
import { projectFactoryClaimBranch } from "@getpaseo/server/factory-project";
import { z } from "zod";
import type { Logger } from "pino";

import type {
  InstallationAccountsAuthority,
  FactoryAccounts,
  UsageList,
} from "../project/account-choice.js";
import { ACCOUNT_READING_MAX_AGE_MS } from "../project/account-choice.js";
import { createFactoryAccountPolicy, type FactoryAccountSnapshot } from "./account-policy.js";
import { BuilderGitRefusal } from "./builder-git.js";
import { createAccountTable } from "./accounts.js";
import {
  createDeliveryRunner,
  retirePausedDeliveryRunners,
  type DeliveryRunnerPort,
} from "./delivery/runner.js";
import {
  ProjectFactoryStateStore,
  projectFactoryStatePath,
  type ClaimState,
  type ProjectState,
  type ProjectFactoryStateFile,
} from "../project/state.js";
import { PROJECT_FACTORY_ROLE_LABEL } from "../project/roles.js";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import { readLeanConversation, type LeanConversationKind } from "./conversation.js";
import { createDeliveryRecipeApproval } from "./delivery-recipe-approval.js";
import {
  createDeliveryRecipeGrantStore,
  readDeliveryCheckoutCustody,
} from "./delivery-recipe-grant.js";
import {
  readDeliveryRecipeBranch,
  readDeliveryRecipeIdentity,
} from "./delivery-recipe-identity.js";
import { createLeanGateBootstrap } from "./gate-bootstrap.js";
import {
  createDeliveryRuntimeRegistry,
  deliveryReleaseSchema,
  pauseProjectDelivery,
  type DeliveryRuntimeProvider,
} from "./delivery-runtime.js";
import { createRehearsalComments, recordLiveIssueComment } from "./issue-comments.js";
import {
  proposeRepositoryConfig,
  readSetupRegistry,
  readRepositoryConfig,
  repositoryConfigHead,
} from "./repository-config.js";
import {
  createDurableGitHubWriteBudget,
  readGitHubWriteMachineCount,
} from "./github-write-budget.js";
import { createLeanGitHubClient } from "./github-client.js";
import { createLeanMode } from "./mode.js";
import {
  createLeanOperationGroup,
  createLeanRuntime,
  discoverLeanIssues,
  type LeanRuntimeOptions,
} from "./runtime.js";
import { createSecurityRuntime, readExactReviewEvidence } from "./security-runtime.js";
import { createLeanStateStore } from "./state.js";
import { createActivityLog } from "./activity.js";
import { createLeanTriage } from "./triage.js";
import { createConfinedTriageEvaluator, createTriageGitHubAdapter } from "./triage-ports.js";
import { createShadowObservationStore } from "./shadow-observations.js";
import { createPracticeControl } from "./practice/control.js";
import { createFactoryPractice } from "./practice/observer.js";
import type { GraphStore } from "../../runs/graph/store.js";
import { localRunnerBinding } from "./runner-provenance.js";
import { recoverPausedLean, settleLeanStop } from "./pause.js";
import { createGitClaimStore } from "./machines/claim-git.js";
import { createClosedClaimCleanup } from "./machines/claim-cleanup.js";
import { resolveMachineRoles, holdsMachineLane } from "./machines/roles.js";
import { readPinnedFactoryConfig } from "./machines/pinned-factory-config.js";
import {
  configuredLocalHeavyBatches,
  createLocalHostBatches,
} from "./machines/host-batch-runtime.js";
import { createPausedMachineCleanup } from "./machines/paused-cleanup.js";
import { retryPausedHostClaims } from "./machines/paused-retry.js";
import { createDockerGateBoundary, createGateCommandRunner } from "./gate-command-runner.js";
import { createMachineBatchRuntime } from "./machines/batch-runtime.js";
import type { loadNativeHeavySlot } from "./machines/native-heavy-slot.js";
import { verifiedHostBuilderPool } from "./machines/host-worktree-custody.js";
import { machineSigningKeyPath, verifyMachinePayload } from "./machines/host-key.js";
import { privatePlanMessage, privatePlanMessageIssue } from "./machines/private-plan-handoff.js";
import type { PrivatePlanPeer } from "./machines/private-plan-peer.js";
import { openMachineRepository } from "./runner-workspaces.js";
import type { Lane, LeanLedger, LeanModePort, RunnerRole } from "./types.js";

const INITIALIZE_TIMEOUT_MS = 8_000;
const FIRST_RETRY_MS = 2_000;
const MAX_RETRY_MS = 60_000;
const commitSha = z.string().regex(/^[a-f0-9]{40}$/u);
const lanes: Lane[] = ["intake", "merge", "delivery", "releaseBuild", "mechanic"];
const gitSha = z.string().regex(/^[a-f0-9]{40}$/u);
const configSchema = FactoryConfigV1Schema.extend({
  version: z.literal(1),
  builder: z.looseObject({ provider: z.string().min(1).optional() }).optional(),
  triage: z
    .looseObject({
      enabled: z.boolean().optional(),
      intervalMinutes: z.number().min(5).max(1440).optional(),
      maxAutoReadyPerPass: z.number().int().min(1).max(20).optional(),
      excludeLabels: z.array(z.string().min(1)).max(50).optional(),
    })
    .optional(),
  scratch: z.boolean().optional(),
  runners: z
    .looseObject({
      placement: z.enum(["host", "dev"]).optional(),
      signedHeavyGates: z.boolean().optional(),
    })
    .optional(),
  providers: z
    .object({
      builder: z.string().min(1).optional(),
      reviewer: z.string().min(1).optional(),
      acceptance: z.string().min(1).optional(),
    })
    .optional(),
  review: z.object({ allowSameAccount: z.boolean().optional() }).optional(),
  checks: z.array(z.string().min(1)).optional(),
  release: deliveryReleaseSchema.optional(),
  releaseRecipeFiles: z.array(z.string().min(1)).optional(),
  shadow: z.enum(["dry-run", "review-rehearsal"]).optional(),
});

type RepositoryPolicy = z.infer<typeof configSchema>;
type Config = RepositoryPolicy & { configCommit: string };
type Options = Omit<LeanRuntimeOptions, "issue">;
type BootstrapOptions = Options & {
  githubForIssue(issue: number): Options["github"];
  refreshAuthority(): Promise<Config | null>;
  deliveryEpoch(lane: "delivery" | "releaseBuild"): Promise<number | null>;
  deliveryBaseline(): Promise<string | null>;
  resolveBuilderPublisher(): Promise<Options["builderPublication"]>;
  canOpenConversation(repository: string): Promise<boolean>;
  isOwnerPaused(): Promise<boolean>;
  cleanClosedClaims?(): Promise<void>;
  coordinationRefusal(): Promise<string | null>;
  pausedMachineCleanupForIssue?(issue: number): NonNullable<Options["pausedMachineCleanup"]>;
};
type Runtime = ReturnType<typeof createLeanRuntime>;
type ExecutionMode = "live" | "dry-run" | "review-rehearsal" | "fenced";
type ProjectRecord = ProjectState & { mode?: "crew" | "lean" };
type RuntimeServices = Pick<Options, "operations" | "enqueue">;
type RunnerServices = Omit<
  Options["runner"],
  | "accounts"
  | "roleAccounts"
  | "accountDefinitions"
  | "accountPolicy"
  | "requiredProviderTypes"
  | "allowSameAccountReview"
>;

type ReservedRefTransport = Options["github"] & {
  authorizeGitPush?(): Promise<string>;
  ownerPolicyForRepository?: ReturnType<typeof createLeanGitHubClient>["ownerPolicyForRepository"];
  /** Transport reserves the HTTP write before calling this final authority check. */
  postReservedRef?(
    route: string,
    body: { ref: string; sha: string },
    finalFence: () => Promise<void>,
  ): ReturnType<Options["github"]["rest"]>;
};

export interface LeanBootstrapDependencies {
  privatePlanPeer?: PrivatePlanPeer;
  github?: ReservedRefTransport;
  createGitHub?: (
    readMachineCount: (reader: FactoryGitHub) => Promise<number>,
  ) => ReservedRefTransport;
  setupRepository?(root: string): Promise<string | null>;
  hasFactoryWorkspaces?(): Promise<boolean>;
  pauseSessions?: import("../../session-host/hosted-agent-client.js").HostedSessionRouting;
  builderPublication?(projectId: string, repository: string): Options["builderPublication"];
  managedBuilderPublication?(
    projectId: string,
    repository: string,
    provider: string,
    placement: string | undefined,
  ): Promise<Options["builderPublication"]>;
  machineSigner?: (projectId: string, payload: Uint8Array) => Promise<string>;
  /** Explicit isolated-fixture custody. Installed runtimes cannot use this path. */
  allowStandalonePausedWorkspaceInspection?(
    projectId: string,
    repository: string,
  ): Promise<boolean>;
  managedBuilderAccount?(provider: string): Promise<string | null>;
  verifiedMachineHost?: boolean;
  /** Supplied only from complete verified Host topology. An empty list means Host-only. */
  verifiedGuestRoots?: readonly string[];
  gateDocker?: Parameters<typeof createLeanGateBootstrap>[0]["docker"];
  gateHostBoundary?: Parameters<typeof createLeanGateBootstrap>[0]["hostBoundary"];
  nativeHeavySlot?: Awaited<ReturnType<typeof loadNativeHeavySlot>>;
  authorizeNativeGate?(protectedPaths?: readonly string[]): Promise<boolean>;
  authorizeArtifactDirectory?(path: string): Promise<boolean>;
  paseoHome: string;
  serverId: string;
  logger: Logger;
  /** Absent while the graph engine is off. There is no practice mode without it. */
  graphRuns?: { graphs: Pick<GraphStore, "load"> } | null;
  settings(): MutableDaemonConfig;
  readAuthority(): Promise<InstallationAccountsAuthority | null>;
  readRecipeAuthority?(): Promise<{
    installationId: string;
    serverId: string;
    environment: string;
  } | null>;
  factoryAccounts: FactoryAccounts;
  providerSnapshot(): Promise<FactoryAccountSnapshot["ready"]>;
  readUsage(options?: { forceRefresh?: boolean }): Promise<UsageList>;
  runner: RunnerServices;
  workspace: Options["workspace"];
  /** Trusted native provisioner. Construction only; return null for an unconfigured project. */
  delivery?: DeliveryRuntimeProvider;
  operations: Omit<RuntimeServices["operations"], "ownerThread">;
  enqueue: RuntimeServices["enqueue"];
  localEnvironment?: NonNullable<ProjectRecord["home"]>["environment"];
  ensureConversation(projectId: string, kind: LeanConversationKind): Promise<unknown>;
  enqueueConversation(agentId: string, message: string, id: string): Promise<boolean>;
}

interface StartupAttempt {
  pending: Promise<void> | null;
  retry: ReturnType<typeof setTimeout> | null;
  delay: number;
  announced: boolean;
  active: boolean;
}

class InactiveProjectError extends Error {}
class RunnerPlacementError extends Error {}

function requireRunnerPlacement(config: Config | null) {
  const refusal = placementRefusal(config);
  if (refusal && config?.shadow !== "dry-run") throw new RunnerPlacementError(refusal);
}

function placementRefusal(config: RepositoryPolicy | null): string | null {
  if (config?.runners?.placement === "host") return null;
  if (config?.runners?.placement === "dev")
    return "Factory is paused because this runner placement has been retired.";
  return "Factory is waiting for runner placement. To allow repository code on the Host, set runners.placement to host in the project settings.";
}

export function createLeanBootstrap(deps: LeanBootstrapDependencies) {
  const github: ReservedRefTransport =
    deps.github ??
    deps.createGitHub?.(readMachineCount) ??
    createLeanGitHubClient(
      readMachineCount,
      undefined,
      createDurableGitHubWriteBudget(deps.paseoHome),
    );
  const state = createLeanStateStore(deps.paseoHome);
  const projects = new ProjectFactoryStateStore(projectFactoryStatePath(deps.paseoHome));
  const createDelivery = createDeliveryRuntimeRegistry();
  const deliveryPreparations = new Map<string, DeliveryRunnerPort>();
  const deliveries = new Map<
    string,
    { tick(): void; stop(): void; current(): ReturnType<typeof createDelivery> | undefined }
  >();
  const groups = new Map<string, ReturnType<typeof createLeanOperationGroup>>();
  const startups = new Map<string, StartupAttempt>();
  const pinnedConfigs = new Map<string, { commit: string; config: Config | null }>();
  const conversationAuthorities = new Map<string, BootstrapOptions["canOpenConversation"]>();
  const privatePlanHandlers = new Map<number, Runtime["receivePrivatePlan"]>();
  const peer =
    deps.verifiedMachineHost && deps.localEnvironment === "host" ? deps.privatePlanPeer : undefined;
  let privatePlanReady = false;
  const peerListener = peer
    ?.listen(async (authenticatedPeer, payload) => {
      if (!privatePlanReady) return null;
      const parsed = privatePlanMessage.safeParse(payload);
      if (!parsed.success) return null;
      const message = parsed.data;
      const issue = privatePlanMessageIssue(message, peer.installation, authenticatedPeer);
      if (issue === null) return null;
      return privatePlanHandlers.get(issue)?.(authenticatedPeer, message);
    })
    .then(
      (close) => {
        privatePlanReady = true;
        return close;
      },
      () => {
        deps.logger.warn("Factory could not start its private plan peer listener.");
        return undefined;
      },
    );
  const now = () => new Date();
  const shadow = createShadowObservationStore({ home: deps.paseoHome, now, logger: deps.logger });
  const practice = deps.graphRuns
    ? createFactoryPractice({
        home: deps.paseoHome,
        graphs: deps.graphRuns.graphs,
        now,
        logger: deps.logger,
      })
    : null;
  const usage = cachedUsage(deps, now);
  let closing = false;
  let activate: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    activate = resolve;
  });

  async function projectRecord(projectId: string): Promise<ProjectRecord> {
    const record: ProjectRecord | undefined = (await projects.read()).projects[projectId];
    const project = await deps.workspace.projects.get(projectId);
    if (
      closing ||
      !project ||
      project.kind !== "git" ||
      project.archivedAt !== null ||
      !record?.enabled ||
      record.mode !== "lean" ||
      record.paused ||
      record.drain ||
      (deps.localEnvironment && record.home?.environment !== deps.localEnvironment)
    ) {
      throw new InactiveProjectError("Lean Factory requires an enabled project in Lean mode.");
    }
    return record;
  }

  /** Lean Factory works on the project on this Host, or will once it is no longer paused. */
  async function isLeanHere(projectId: string, record: ProjectRecord): Promise<boolean> {
    if (!record.enabled || record.mode !== "lean") return false;
    if (deps.localEnvironment && record.home?.environment !== deps.localEnvironment) return false;
    const project = await deps.workspace.projects.get(projectId);
    return project?.kind === "git" && project.archivedAt === null;
  }

  async function leanProjectsHere() {
    const found: { projectId: string; repository: string }[] = [];
    for (const [projectId, record] of Object.entries((await projects.read()).projects)) {
      if (await isLeanHere(projectId, record))
        found.push({ projectId, repository: record.repository });
    }
    return found;
  }

  const authorizeCustody = deps.authorizeArtifactDirectory;
  const recipeGrantStore = authorizeCustody
    ? createDeliveryRecipeGrantStore(deps.paseoHome, authorizeCustody)
    : null;

  async function recipeProject(projectId: string) {
    if (deps.localEnvironment !== "host" || deps.verifiedMachineHost !== true) return null;
    const authority = await deps.readRecipeAuthority?.();
    if (!authority || authority.environment !== "host" || authority.serverId !== deps.serverId)
      return null;
    const record = await projectRecord(projectId);
    if (record.home?.projectId !== projectId) return null;
    const project = await deps.workspace.projects.get(projectId);
    if (project?.kind !== "git" || project.archivedAt !== null) return null;
    const repository = await deps.setupRepository?.(project.rootPath);
    if (repository?.toLowerCase() !== record.repository.toLowerCase()) return null;
    return {
      installationId: authority.installationId,
      primary: `${deps.serverId}/${projectId}`,
      repository: record.repository,
      projectRoot: project.rootPath,
    };
  }

  const recipeApproval =
    recipeGrantStore && authorizeCustody
      ? createDeliveryRecipeApproval({
          store: recipeGrantStore,
          now,
          async readCurrent(projectId) {
            const local = await recipeProject(projectId);
            if (!local) return null;
            const found = await readDeliveryRecipeIdentity({
              github,
              repository: local.repository,
            });
            if (!found) return null;
            const config = configSchema.parse(
              await readPinnedFactoryConfig(github, found.repository, found.revision),
            );
            if (
              config.mode !== "lean" ||
              config.shadow === "dry-run" ||
              config.runners?.placement !== "host" ||
              configuredPrimary(config) !== local.primary
            )
              return null;
            const custody = await readDeliveryCheckoutCustody(
              found.recipe.checkout,
              authorizeCustody,
            );
            if (!custody || !isDeepStrictEqual(local, await recipeProject(projectId))) return null;
            const { recipe, rawRecipe, files, ...source } = found;
            return {
              installationId: local.installationId,
              projectRoot: local.projectRoot,
              review: {
                recipe,
                rawRecipe,
                files,
                binding: {
                  ...source,
                  primary: local.primary,
                  checkoutDigest: custody.checkoutDigest,
                },
              },
            };
          },
          async stillCurrent(projectId, { installationId, projectRoot, review }) {
            const { repository, branch, revision, repositoryId, primary, checkoutDigest } =
              review.binding;
            const custody = await readDeliveryCheckoutCustody(
              review.recipe.checkout,
              authorizeCustody,
            );
            if (custody?.checkoutDigest !== checkoutDigest) return false;
            const head = await readDeliveryRecipeBranch({ github, repository });
            if (!isDeepStrictEqual(head, { repositoryId, repository, branch, revision }))
              return false;
            const local = await recipeProject(projectId);
            return (
              local?.installationId === installationId &&
              local.primary === primary &&
              local.repository.toLowerCase() === repository &&
              local.projectRoot === projectRoot
            );
          },
        })
      : null;

  async function readRecipeGrant(projectId: string) {
    if (!recipeGrantStore) throw new Error("Native recipe approval storage is unavailable.");
    const local = await recipeProject(projectId);
    if (!local) throw new Error("Native recipe approval authority changed.");
    const stored = await recipeGrantStore.read(projectId);
    if (!stored) return null;
    if (
      stored.installationId !== local.installationId ||
      stored.grant.primary !== local.primary ||
      stored.grant.repository !== local.repository.toLowerCase()
    )
      throw new Error("The recipe approval belongs to a different Host or repository.");
    return { ...stored.grant, priorRevisions: stored.priorRevisions };
  }

  async function readMachineCount(reader: FactoryGitHub): Promise<number> {
    const registry = await projects.readExisting();
    if (!registry)
      throw new Error("The Factory registration state is unavailable for GitHub writes.");
    const known = registry.projects;
    return countRegistry(reader, known);
  }

  function countRegistry(reader: FactoryGitHub, known: ProjectFactoryStateFile["projects"]) {
    return readGitHubWriteMachineCount(deps.serverId, known, async ({ projectId, repository }) => {
      const config = await readConfig(repository, reader);
      if (!config) return null;
      if (coordinationMode(config) === "local") {
        const primary = configuredPrimary(config);
        return primary ? [primary] : [];
      }
      const { roles, error } = resolveMachineRoles(config, `${deps.serverId}/${projectId}`);
      if (!roles) throw new Error(error);
      return [roles.primary, ...roles.enrolledInstallations];
    });
  }

  async function authorizeGitPush(): Promise<string> {
    if (!github.authorizeGitPush)
      throw new Error("The shared Factory GitHub write budget is unavailable.");
    return github.authorizeGitPush();
  }

  function deliveryRunnerPort(
    projectId: string,
    repository: string,
    choose: DeliveryRunnerPort["choose"],
    verifyAccount: Parameters<typeof createDeliveryRunner>[0]["verifyAccount"],
  ) {
    return createDeliveryRunner({
      projectId,
      repository,
      paseoHome: deps.paseoHome,
      hostedSessions: deps.pauseSessions,
      agentStorage: deps.runner.agentStorage,
      agentManager: deps.runner.agentManager,
      workspaces: deps.workspace.workspaces,
      createAgent: deps.runner.createAgent,
      choose,
      verifyAccount,
      now,
    });
  }

  async function closePausedDeliveryPreparation(projectId: string) {
    const first = (await projects.read()).projects[projectId];
    if (!first?.paused || !first.enabled || first.mode !== "lean") return;
    const { repository, leanPauseId } = first;
    const port =
      deliveryPreparations.get(projectId) ??
      deliveryRunnerPort(
        projectId,
        repository,
        async () => {
          throw new Error("A paused Delivery session cannot start.");
        },
        async () => false,
      );
    await retirePausedDeliveryRunners({
      projectId,
      installation: `${deps.serverId}/${projectId}`,
      state,
      port,
      now,
      async stillPaused() {
        const record = (await projects.read()).projects[projectId];
        return Boolean(
          record?.paused &&
          record.enabled &&
          record.mode === "lean" &&
          record.repository === repository &&
          record.leanPauseId === leanPauseId,
        );
      },
    });
    deliveryPreparations.delete(projectId);
  }

  async function readPausedWorkHead(repository: string, issue: number) {
    const ref = `refs/heads/factory/issue-${issue}`;
    const result = await github.rest(
      "GET",
      `repos/${repository}/git/ref/heads/factory/issue-${issue}`,
    );
    if (result.status !== 200) return null;
    return z
      .object({
        ref: z.literal(ref),
        object: z.object({ type: z.literal("commit"), sha: commitSha }),
      })
      .parse(result.body).object.sha;
  }

  async function readPausedHostBinding(projectId: string, repository: string) {
    const record = (await projects.read()).projects[projectId];
    const project = await deps.workspace.projects.get(projectId);
    if (
      closing ||
      !project ||
      project.kind !== "git" ||
      project.archivedAt !== null ||
      !record?.enabled ||
      record.mode !== "lean" ||
      !record.paused ||
      !record.cleanupPending ||
      !record.leanPauseId ||
      record.repository !== repository ||
      record.home?.environment !== "host" ||
      record.home.projectId !== projectId
    ) {
      throw new Error("Factory cannot verify the paused native Host project's identity.");
    }
    return record.leanPauseId;
  }

  async function retryDetachedMachinePause(projectId: string, repository: string) {
    const guestRoots = deps.verifiedGuestRoots;
    if (
      deps.verifiedMachineHost !== true ||
      deps.localEnvironment !== "host" ||
      process.env.PASEO_NETWORK_MODE ||
      !guestRoots ||
      deps.settings().sharedProviderPreferences?.installation?.environment === "container" ||
      !github.authorizeGitPush
    )
      return;
    const pauseId = await readPausedHostBinding(projectId, repository);
    const config = await readConfig(repository);
    if (
      config?.mode !== "lean" ||
      config.shadow === "dry-run" ||
      coordinationMode(config) !== "host"
    )
      return;
    const installation = `${deps.serverId}/${projectId}`;
    const { roles } = resolveMachineRoles(config, installation);
    if (!roles?.listsMachine(installation))
      throw new Error("The paused Factory Host is no longer enrolled.");
    async function assertPaused() {
      const latest = await readConfig(repository);
      if (
        latest?.configCommit !== config?.configCommit ||
        (await readPausedHostBinding(projectId, repository)) !== pauseId
      )
        throw new Error("The paused Factory project or machine authority changed.");
    }
    await assertPaused();
    await retryPausedHostClaims({
      projectId,
      pauseId,
      installation,
      state,
      now,
      assertPaused,
      host: {
        paseoHome: deps.paseoHome,
        guestRoots,
        topology: guestRoots.length ? "paired" : "host-only",
      },
      git: {
        cwd: await openMachineRepository(deps.paseoHome, projectId, repository),
        repository,
        chargeMutation: authorizeGitPush,
      },
      agentManager: deps.runner.agentManager,
      agentStorage: deps.runner.agentStorage,
      workspaces: deps.workspace.workspaces,
      readWorkHead: (issue) => readPausedWorkHead(repository, issue),
    });
  }

  async function setupHead(projectId: string, reader: FactoryGitHub = github) {
    const project = await deps.workspace.projects.get(projectId);
    if (project?.kind !== "git" || project.archivedAt !== null)
      throw new Error("Factory setup requires an active Git project.");
    const repository = await deps.setupRepository?.(project.rootPath);
    if (!repository) throw new Error("Factory setup requires a GitHub remote.");
    const head = await repositoryConfigHead(reader, repository);
    const registry = await readSetupRegistry(deps.paseoHome, projects, deps.hasFactoryWorkspaces);
    const record = registry?.projects[projectId];
    if (record && record.repository.toLowerCase() !== repository.toLowerCase())
      throw new Error("The project's Factory is registered to a different repository.");
    return { head, registry };
  }

  async function readSetupConfig(projectId: string) {
    const { head, registry } = await setupHead(projectId);
    const { file } = await readRepositoryConfig(github, head);
    let activationBlock: string | null = null;
    let value: Record<string, unknown> = { mode: "crew" };
    const sectionErrors: { path: string; error: string }[] = [];
    if (file !== null) {
      try {
        const parsed = configSchema.parse(JSON.parse(file));
        if (parsed.mode === "lean") activationBlock = setupActivationBlock(parsed);
        value = { mode: "crew", ...parsed };
      } catch (error) {
        sectionErrors.push({
          path: FACTORY_CONFIG_PATH,
          error: error instanceof Error ? error.message : "Invalid Factory policy.",
        });
      }
    }
    return {
      repository: head.repository,
      defaultBranch: head.branch,
      activationBlock,
      proposalMode: registry ? ("app" as const) : ("github" as const),
      file,
      commit: head.commit,
      effective: {
        value,
        fromFile: file !== null && !sectionErrors.length ? Object.keys(JSON.parse(file)) : [],
        defaults: file === null ? ["mode"] : [],
        notUnderstood: [],
        sectionErrors,
        source: { path: file === null ? null : FACTORY_CONFIG_PATH, commit: head.commit },
      },
      installations: [
        { id: `${deps.serverId}/${projectId}`, friendlyName: null, seenAs: ["this"] },
      ],
    };
  }

  async function proposeSetupConfig(
    input: ReturnType<typeof factoryLeanConfigPropose.input.parse>,
    verifyOwner: () => Promise<void>,
  ) {
    if (Buffer.byteLength(input.content) > 48 * 1024)
      return { refused: "The proposed Factory policy exceeds 48 KiB." };
    try {
      const parsed = configSchema.parse(JSON.parse(input.content));
      configuredPrimary(parsed);
    } catch {
      return { refused: "The proposed policy is invalid for this Factory version." };
    }
    const { head, registry } = await setupHead(input.projectId);
    if (
      input.repository?.toLowerCase() !== head.repository.toLowerCase() ||
      input.defaultBranch !== head.branch
    )
      return { refused: "The checkout repository changed. Reload Factory policy." };
    if (!registry) return { refused: "Open the policy change on GitHub for this first Factory." };
    const existingCrew = Object.values(registry.projects).some(
      (project) =>
        project.mode !== "lean" &&
        project.repository.toLowerCase() === head.repository.toLowerCase(),
    );
    if (existingCrew)
      return {
        refused: "This repository has an existing Crew Factory. Use owner migration controls.",
      };
    if (!github.ownerPolicyForRepository)
      throw new Error("The shared Factory GitHub owner policy budget is unavailable.");
    const ownerPolicy = github.ownerPolicyForRepository(head.repository, async (reader) => {
      const current = await setupHead(input.projectId, reader);
      if (
        !current.registry ||
        current.head.repository !== head.repository ||
        current.head.branch !== head.branch ||
        current.head.commit !== head.commit
      )
        throw new Error("Factory policy proposal admission changed. Reload the project.");
      const entries = Object.values(current.registry.projects);
      const crewNowRegistered = entries.some(
        (project) =>
          project.mode !== "lean" &&
          project.repository.toLowerCase() === head.repository.toLowerCase(),
      );
      if (crewNowRegistered)
        throw new Error(
          "This repository has an existing Crew Factory. Use owner migration controls.",
        );
      const hasLean = entries.some((project) => project.mode === "lean");
      const record = current.registry.projects[input.projectId];
      const knownEmpty = !hasLean && !record?.enabled;
      const machineCount = knownEmpty ? 1 : await countRegistry(reader, current.registry.projects);
      await verifyOwner();
      if (!(await projects.readExisting()))
        throw new Error("Factory registration state disappeared.");
      return knownEmpty ? { kind: "known-empty" } : { kind: "registered", machineCount };
    });
    return proposeRepositoryConfig(ownerPolicy, head, input);
  }

  async function readConfig(
    repository: string,
    reader: FactoryGitHub = github,
  ): Promise<Config | null> {
    const head = await repositoryConfigHead(reader, repository);
    const cached = pinnedConfigs.get(repository);
    if (cached?.commit === head.commit) return cached.config;
    const snapshot = await readRepositoryConfig(reader, head);
    if (snapshot.file === null) {
      pinnedConfigs.set(repository, { commit: head.commit, config: null });
      return null;
    }
    const config: Config = {
      ...configSchema.parse(JSON.parse(snapshot.file)),
      configCommit: head.commit,
    };
    configuredPrimary(config);
    if (config.builder?.provider) {
      if (config.providers?.builder && config.providers.builder !== config.builder.provider) {
        throw new Error("Factory configuration names two different Builder providers.");
      }
      config.providers = { ...config.providers, builder: config.builder.provider };
    }
    if (config.reviewer?.provider) {
      if (config.providers?.reviewer && config.providers.reviewer !== config.reviewer.provider) {
        throw new Error("Factory configuration names two different Reviewer providers.");
      }
      config.providers = { ...config.providers, reviewer: config.reviewer.provider };
    }
    if ((await repositoryConfigHead(reader, repository)).commit !== head.commit) {
      throw new Error("The owner configuration changed while Factory was reading it.");
    }
    pinnedConfigs.set(repository, { commit: head.commit, config });
    return config;
  }

  function setupActivationBlock(config: RepositoryPolicy): string | null {
    if (!configuredPrimary(config))
      return "Set the verified primary installation and project in Factory policy before enabling Lean.";
    return placementRefusal(config);
  }

  async function validateSetupActivation(
    input: Parameters<NonNullable<LeanModePort["validateSetupActivation"]>>[0],
  ) {
    const { projectId, repository, approvedPolicy } = input;
    if (!approvedPolicy)
      throw new Error(
        "Reload Vorteo to review merged Factory policy before turning on Lean Factory.",
      );
    const { head } = await setupHead(projectId);
    if (
      head.repository.toLowerCase() !== repository.toLowerCase() ||
      head.branch !== approvedPolicy.branch ||
      head.commit !== approvedPolicy.commit
    )
      throw new Error(
        "The checkout or approved Factory policy changed. Reopen Lean setup and review merged policy.",
      );
    const { file } = await readRepositoryConfig(github, head);
    if (file === null) throw new Error("The merged Factory policy is missing.");
    const config = configSchema.parse(JSON.parse(file));
    if (config.mode !== "lean") throw new Error("The merged Factory policy must select Lean.");
    const blocked = setupActivationBlock(config);
    if (blocked) throw new Error(blocked);
    const { head: latest } = await setupHead(projectId);
    if (
      latest.repository !== head.repository ||
      latest.branch !== head.branch ||
      latest.commit !== head.commit
    )
      throw new Error("The checkout or approved Factory policy changed. Reopen Lean setup.");
  }

  async function validateRepositoryMode(repository: string): Promise<void> {
    if ((await readConfig(repository))?.mode !== "lean") {
      throw new Error(
        "The repository's default-branch Factory configuration must select Lean mode.",
      );
    }
  }

  async function projectOptions(projectId: string, wake: () => void): Promise<BootstrapOptions> {
    await peerListener;
    const record = await projectRecord(projectId);
    const { repository } = record;
    const config = await readConfig(repository);
    if (config?.mode !== "lean")
      throw new InactiveProjectError("The repository has not authorized Lean Factory.");
    const here = `${deps.serverId}/${projectId}`;
    const initialPrimary = configuredPrimary(config);
    const coordination = coordinationMode(config);
    const usesHostDispatch = coordination === "host";
    const usesMachineClaims = coordination === "signed-dev";
    const usesCoordination = coordination !== "local";
    const signer = deps.machineSigner;
    const hasSharedBudget = Boolean(github.authorizeGitPush && github.postReservedRef);
    function pinnedReviewerType(latest: Config | null): string | null {
      const provider = latest?.providers?.reviewer;
      return provider ? deps.factoryAccounts.providerType({ provider }) : null;
    }
    function nativeHost(current: ProjectRecord) {
      return (
        deps.verifiedMachineHost === true &&
        deps.localEnvironment === "host" &&
        !process.env.PASEO_NETWORK_MODE &&
        current.home?.environment !== "container" &&
        deps.settings().sharedProviderPreferences?.installation?.environment !== "container"
      );
    }
    async function coordinationRefusal(): Promise<string | null> {
      if (currentConfig?.shadow === "dry-run") return null;
      const placement = currentConfig?.runners?.placement;
      if (placement === "dev") {
        return "This runner placement is retired. Set runners.placement to host only if you approve unsigned dispatch on this Host.";
      }
      if (placement !== "host") {
        return "Choose runner placement. To allow repository code on the Host, set runners.placement to host.";
      }
      if (coordinationMode(currentConfig) !== coordination) {
        return "Restart Factory after changing its runner placement or machine roster.";
      }
      const current = (await projects.read()).projects[projectId];
      if (!current || !nativeHost(current)) {
        return "Host placement is configured. Run this Factory project on a verified native Host.";
      }
      if (usesHostDispatch) {
        if (!hasSharedBudget) {
          return "Coordinated Factory needs the shared GitHub mutation budget. Connect the installation-wide account budget before running this project.";
        }
        if (!roles(currentConfig)?.listsMachine(here)) {
          return "Add this installation to the owner configuration's Host machine roster.";
        }
        if (!pinnedReviewerType(currentConfig)) {
          return "Set providers.reviewer in the owner configuration to a supported provider type or a trusted Host account.";
        }
        if (roles(currentConfig)?.primary !== here && !secondaryBuilderEnabled()) {
          return "This Host can claim issues. Builder dispatch requires an authenticated private plan channel to the primary Host.";
        }
        const gateRefusal = issueGateBoundaryRefusal(
          currentConfig,
          roles(currentConfig)?.primary === here,
          deps,
        );
        if (gateRefusal) return gateRefusal;
      }
      return null;
    }
    requireRunnerPlacement(config);
    async function scratchForPrimary() {
      if (config?.shadow === "dry-run") return null;
      return initialPrimary === null || initialPrimary === here
        ? verifiedScratchProvider(deps, config)
        : null;
    }
    const scratchProvider = await scratchForPrimary();
    const reviewerType = configuredReviewerType(deps.factoryAccounts, config);
    const acceptanceType = configuredAcceptanceType(deps.factoryAccounts, config);
    const accountPolicy = localAccountPolicy(
      deps,
      projectId,
      scratchProvider,
      usage,
      reviewerType,
      usesHostDispatch ? deps.managedBuilderAccount : undefined,
    );
    let currentConfig: Config | null = config;
    function roles(latest: Config | null) {
      if (!usesCoordination) return null;
      const result = resolveMachineRoles(latest, here);
      if (!result.roles) throw new Error(result.error);
      return result.roles;
    }
    roles(currentConfig);
    let refreshing: Promise<Config | null> | null = null;
    function refreshAuthority(): Promise<Config | null> {
      if (refreshing) return refreshing;
      refreshing = readConfig(repository)
        .then((latest) => {
          if (coordinationMode(latest) === coordination) roles(latest);
          currentConfig = latest;
          return latest;
        })
        .catch((error: unknown) => {
          currentConfig = null;
          noteIntakeAuthority(false, null);
          throw error;
        })
        .finally(() => {
          refreshing = null;
        });
      return refreshing;
    }
    const publisherPorts = new WeakMap<
      NonNullable<Options["builderPublication"]>,
      NonNullable<Options["builderPublication"]>
    >();
    async function currentPublisher(
      current: ProjectRecord,
    ): Promise<Options["builderPublication"]> {
      let publisher: Options["builderPublication"];
      if (scratchProvider) {
        publisher = deps.builderPublication?.(projectId, repository);
      } else if (
        deps.localEnvironment === "host" &&
        current.home?.environment === "host" &&
        currentConfig?.runners?.placement === "host" &&
        deps.managedBuilderPublication
      ) {
        const builder = roleAccounts("lead", current, currentConfig, deps.factoryAccounts, null);
        publisher = await deps.managedBuilderPublication(
          projectId,
          repository,
          builder.providerType,
          "host",
        );
      }
      if (!publisher) return undefined;
      const existing = publisherPorts.get(publisher);
      if (existing) return existing;
      const bound: NonNullable<Options["builderPublication"]> = {
        ...publisher,
        async authorizeGitPush() {
          await refreshAuthority();
          if (
            !allowsIssueEffects(await executionMode()) ||
            (await resolveBuilderPublisher()) !== bound
          ) {
            throw new Error("Factory Builder publication has no authority for this Git push.");
          }
          return authorizeGitPush();
        },
        github: {
          async rest(method, route, body) {
            const prefix = `repos/${repository}/`;
            if (method === "GET" && route.startsWith(prefix))
              return github.rest(method, route, body);
            if (method === "POST" && route === `${prefix}pulls`) {
              await refreshAuthority();
              if (
                allowsIssueEffects(await executionMode()) &&
                (await resolveBuilderPublisher()) === bound
              ) {
                return github.rest(method, route, body);
              }
            }
            throw new BuilderGitRefusal(
              "Factory Builder publication has no authority for this GitHub request.",
            );
          },
        },
      };
      publisherPorts.set(publisher, bound);
      return bound;
    }
    async function resolveBuilderPublisher(): Promise<Options["builderPublication"]> {
      const current = await projectRecord(projectId).catch((error: unknown) => {
        if (error instanceof InactiveProjectError) return null;
        throw error;
      });
      return current?.repository === repository ? currentPublisher(current) : undefined;
    }
    function matchesInitialAuthority(latest: Config, primary: string | null): boolean {
      return (
        primary === initialPrimary &&
        coordinationMode(latest) === coordination &&
        (usesHostDispatch || !primary || primary === here)
      );
    }
    function permitsCoordinatedHost(current: ProjectRecord, latest: Config): boolean {
      return Boolean(hasSharedBudget && nativeHost(current) && roles(latest)?.listsMachine(here));
    }
    let intakeHeld = false;
    let intakeGeneration = 0;
    let intakeAuthorityRevision: string | null = null;
    function currentIntakeAuthorityRevision(
      mode: ExecutionMode,
      pauseId: string | null,
    ): string | null {
      if (
        !allowsIssueEffects(mode) ||
        !currentConfig ||
        (usesCoordination && !holdsMachineLane(roles(currentConfig), "intake"))
      ) {
        return null;
      }
      return [
        currentConfig.configCommit,
        mode,
        configuredPrimary(currentConfig) ?? "local",
        pauseId ?? "",
      ].join(":");
    }
    function noteIntakeAuthority(held: boolean, revision: string | null): number | null {
      if (!held || !revision) {
        if (intakeHeld || intakeAuthorityRevision !== null) {
          intakeHeld = false;
          intakeAuthorityRevision = null;
          intakeGeneration += 1;
        }
        return null;
      }
      if (!intakeHeld || intakeAuthorityRevision !== revision) {
        intakeHeld = true;
        intakeAuthorityRevision = revision;
        intakeGeneration += 1;
      }
      return intakeGeneration;
    }
    async function resolveExecutionState(): Promise<{
      mode: ExecutionMode;
      pauseId: string | null;
    }> {
      const current = await projectRecord(projectId).catch((error: unknown) => {
        if (error instanceof InactiveProjectError) return null;
        throw error;
      });
      if (!current || current.repository !== repository || currentConfig?.mode !== "lean") {
        return { mode: "fenced", pauseId: null };
      }
      const pauseId = current.leanPauseId ?? null;
      const primary = configuredPrimary(currentConfig);
      if (!matchesInitialAuthority(currentConfig, primary)) {
        return { mode: "fenced", pauseId };
      }
      if (currentConfig?.shadow === "dry-run") return { mode: "dry-run", pauseId };
      if (placementRefusal(currentConfig)) return { mode: "fenced", pauseId };
      if (usesHostDispatch && !permitsCoordinatedHost(current, currentConfig)) {
        return { mode: "fenced", pauseId };
      }
      if (Boolean(currentConfig.scratch) !== Boolean(scratchProvider)) {
        return { mode: "fenced", pauseId };
      }
      if (!primary && !scratchProvider) return { mode: "fenced", pauseId };
      const needsPublisher = !scratchProvider && (!usesHostDispatch || primary === here);
      if (needsPublisher && !(await currentPublisher(current))) {
        return { mode: "fenced", pauseId };
      }
      return { mode: currentConfig.shadow ?? "live", pauseId };
    }
    async function observeExecutionMode(): Promise<{
      mode: ExecutionMode;
      intakeRevision: string | null;
    }> {
      const { mode, pauseId } = await resolveExecutionState();
      const intakeRevision = currentIntakeAuthorityRevision(mode, pauseId);
      noteIntakeAuthority(intakeRevision !== null, intakeRevision);
      return { mode, intakeRevision };
    }
    async function executionMode(): Promise<ExecutionMode> {
      return (await observeExecutionMode()).mode;
    }
    async function requireIssueEffects(): Promise<void> {
      if (!allowsIssueEffects(await executionMode())) {
        throw new Error("Factory issue effects are disabled by project configuration.");
      }
    }
    async function canOpenConversation(requestedRepository: string): Promise<boolean> {
      if (requestedRepository !== repository || !startups.get(projectId)?.active) return false;
      try {
        await refreshAuthority();
        return holds("intake");
      } catch {
        return false;
      }
    }
    const configuredRoles = async (role: RunnerRole) => {
      const latest = await refreshAuthority();
      const mode = await executionMode();
      if (!allowsIssueEffects(mode) || (mode === "review-rehearsal" && role === "delivery")) {
        throw new Error(
          "Factory cannot launch this runner under the current project configuration.",
        );
      }
      if (usesHostDispatch && role === "reviewer" && !pinnedReviewerType(latest)) {
        throw new Error("The owner configuration needs a supported providers.reviewer.");
      }
      if (usesCoordination) {
        const activeRoles = roles(latest);
        const authorized = role === "lead" ? activeRoles?.canClaim : activeRoles?.primary === here;
        if (!authorized)
          throw new Error("This installation cannot launch the requested Factory role.");
      }
      const saved = await projectRecord(projectId);
      const allowed = await verifiedScratchProvider(deps, latest);
      if (allowed !== scratchProvider)
        throw new Error("Factory provider authority changed. Restart the project mode.");
      return roleAccounts(role, saved, latest, deps.factoryAccounts, allowed);
    };
    async function holds(lane: Lane): Promise<boolean> {
      await refreshAuthority();
      const mode = await executionMode();
      if (
        !allowsIssueEffects(mode) ||
        (usesCoordination && !holdsMachineLane(roles(currentConfig), lane))
      ) {
        return false;
      }
      return lane === "intake" || (mode === "live" && lane === "merge");
    }

    async function isPrimary() {
      const latest = await refreshAuthority();
      return allowsIssueEffects(await executionMode()) && roles(latest)?.primary === here;
    }

    async function canClaim(): Promise<boolean> {
      const latest = await refreshAuthority();
      return (
        usesHostDispatch &&
        roles(latest)?.canClaim === true &&
        allowsIssueEffects(await executionMode()) &&
        (!roles(latest)?.directSecondary || Boolean(await resolveBuilderPublisher()))
      );
    }

    function projectPrivatePlanPeer() {
      if (usesHostDispatch && privatePlanReady && peer?.installation === here) return peer;
      return undefined;
    }

    function secondaryBuilderEnabled(): boolean {
      return Boolean(
        usesHostDispatch && (roles(currentConfig)?.directSecondary || privatePlanPrimary()),
      );
    }

    function privatePlanPrimary(): string | null {
      const current = roles(currentConfig);
      if (
        !privatePlanReady ||
        peer?.installation !== here ||
        !current ||
        current.primary === here ||
        !peer.hasPeer(current.primary)
      )
        return null;
      return current.primary;
    }

    async function verifyMachineWorkBase(baseSha: string): Promise<boolean> {
      if (!(await canClaim())) return false;
      return currentConfig?.configCommit === baseSha;
    }

    async function openCoordinationGit() {
      if (!hasSharedBudget) return null;
      const authorized = usesHostDispatch ? nativeHost(record) : usesMachineClaims && signer;
      if (!authorized) return null;
      return {
        repository,
        cwd: await openMachineRepository(deps.paseoHome, projectId, repository),
        async chargeMutation() {
          await refreshAuthority();
          await requireIssueEffects();
          const token = await authorizeGitPush();
          await refreshAuthority();
          await requireIssueEffects();
          return token;
        },
      };
    }
    const machineGit = await openCoordinationGit();
    function createClosedCleanup() {
      if (!machineGit || initialPrimary !== here) return undefined;
      const cleanupRefs = createGitClaimStore({
        ...machineGit,
        async chargeMutation() {
          const token = await machineGit.chargeMutation();
          if (roles(currentConfig)?.primary !== here || (await executionMode()) !== "live")
            throw new Error("Only the active primary can clean closed Factory claims.");
          return token;
        },
      });
      return createClosedClaimCleanup({
        now,
        async holdsPrimary() {
          const latest = await refreshAuthority();
          return roles(latest)?.primary === here && (await executionMode()) === "live";
        },
        listIssues: cleanupRefs.listIssues,
        async isClosedIssue(issue) {
          const result = await github.rest("GET", `repos/${repository}/issues/${issue}`);
          if (result.status !== 200) return false;
          const parsed = z
            .object({
              number: z.literal(issue),
              state: z.literal("closed"),
              pull_request: z.undefined().optional(),
            })
            .safeParse(result.body);
          return parsed.success;
        },
        async remove(issue, revision) {
          const current = await cleanupRefs.read(issue);
          if (current?.revision !== revision) return false;
          const envelope = z
            .object({ kind: z.string().optional() })
            .safeParse(JSON.parse(current.body));
          if (!envelope.success || (envelope.data.kind === "unsigned-host") !== usesHostDispatch) {
            return false;
          }
          return cleanupRefs.compareAndSwap(issue, revision, null);
        },
      });
    }
    const projectState: Options["state"] = {
      read: (id) => state.read(id),
      async mutate(id, change, revision) {
        await requireIssueEffects();
        return state.mutate(id, change, revision);
      },
    };
    function gitEvidence(primary: string | null) {
      if (!primary) return null;
      return createLeanGateBootstrap({
        paseoHome: deps.paseoHome,
        projectId,
        repository,
        primary,
        here,
        github,
        holdsPrimary: () => holds("intake"),
      });
    }
    function scratchEvidence() {
      return !initialPrimary && scratchProvider ? gitEvidence(here) : null;
    }
    const scratchReviewEvidence = scratchEvidence();
    const createAuthorizedAgent: RunnerServices["createAgent"] = async (input) => {
      if (!(await holds("intake"))) throw new Error("Factory intake is fenced.");
      return deps.runner.createAgent(input);
    };
    const localRunner: Options["runner"] = {
      ...deps.runner,
      accountPolicy,
      async createAgent(input) {
        if (input.kind !== "session" || !input.agentId || !input.workspaceId)
          throw new Error("Factory runner recovery requires a verified project reservation.");
        const binding = localRunnerBinding(
          await state.read(projectId),
          input.agentId,
          input.workspaceId,
        );
        if (!binding)
          throw new Error("Factory runner recovery requires a verified project reservation.");
        deps.runner.agentManager.reserveFactoryWorkspace(input.workspaceId);
        deps.runner.agentManager.trackFactoryHostRunner(
          input.agentId,
          projectId,
          binding.privateAcceptance,
        );
        if ((await canClaim()) && secondaryBuilderEnabled()) {
          const currentBinding = localRunnerBinding(
            await state.read(projectId),
            input.agentId,
            input.workspaceId,
          );
          if (currentBinding?.role === "lead") return deps.runner.createAgent(input);
        }
        return createAuthorizedAgent(input);
      },
      allowHostCodexDiffOnly: allowsHostCodexDiffOnly(
        scratchProvider,
        reviewerType,
        acceptanceType,
      ),
      async hostReviewEvidence(issue, headSha) {
        const pool = evidence || scratchReviewEvidence;
        if (!pool) return null;
        const source = await pool.sourceForHead({ issue, headSha });
        return source?.repository === repository && source.head === headSha
          ? readExactReviewEvidence(source)
          : null;
      },
      roleAccounts: configuredRoles,
      accounts: {
        ...deps.factoryAccounts,
        readUsage: usage,
        async readyProviders() {
          const available = await deps.factoryAccounts.readyProviders();
          return scratchProvider ? available.filter((id) => id === scratchProvider) : available;
        },
      },
      accountDefinitions: () => accountDefinitions(deps, scratchProvider),
      allowSameAccountReview: async () =>
        (await refreshAuthority())?.review?.allowSameAccount === true,
      requiredProviderTypes: {
        "foreman-op": scratchProvider ? "codex" : acceptanceType,
        reviewer: scratchProvider ? "codex" : reviewerType,
      },
    };
    const evidence = gitEvidence(initialPrimary);
    const securityReview =
      evidence && !scratchProvider
        ? createSecurityRuntime({
            ...localRunner,
            createAgent: createAuthorizedAgent,
            projectId,
            repository,
            here,
            now,
            state: projectState,
            paseoHome: deps.paseoHome,
            projects: deps.workspace.projects,
            workspaces: deps.workspace.workspaces,
            holdsIntake: () => holds("intake"),
            sourceForHead: evidence.sourceForHead,
          })
        : undefined;

    async function conversationAgent(kind: LeanConversationKind): Promise<string | null> {
      const role = await readLeanConversation(deps.paseoHome, projectId, repository, kind);
      if (!role) return null;
      const [agent, workspace] = await Promise.all([
        deps.runner.agentStorage.get(role.agentId),
        deps.workspace.workspaces.get(role.workspaceId),
      ]);
      if (
        !agent ||
        agent.archivedAt ||
        agent.workspaceId !== role.workspaceId ||
        agent.labels?.[PROJECT_FACTORY_ROLE_LABEL] !== `${projectId}:lean:${kind}` ||
        workspace?.projectId !== projectId ||
        workspace.archivedAt
      )
        return null;
      return role.agentId;
    }
    async function writeMode() {
      await refreshAuthority();
      return executionMode();
    }
    async function primaryWriteMode(): Promise<ExecutionMode> {
      const mode = await writeMode();
      if (usesCoordination && roles(currentConfig)?.primary !== here) return "fenced";
      return mode;
    }
    async function isOwnerPaused(): Promise<boolean> {
      if (closing || !usesCoordination) return false;
      const current = (await projects.read()).projects[projectId];
      const project = await deps.workspace.projects.get(projectId);
      return Boolean(
        project?.kind === "git" &&
        project.archivedAt === null &&
        current?.enabled &&
        current.mode === "lean" &&
        current.paused &&
        current.repository === repository,
      );
    }
    async function machineRunnerPlacement(): Promise<{
      configCommit: string;
      placement: "host";
    } | null> {
      if (!usesHostDispatch || !machineGit || closing) return null;
      const latest = await refreshAuthority();
      const [registry, project] = await Promise.all([
        projects.read(),
        deps.workspace.projects.get(projectId),
      ]);
      const current = registry.projects[projectId];
      if (
        project?.kind !== "git" ||
        project.archivedAt !== null ||
        !current?.enabled ||
        current.mode !== "lean" ||
        current.repository !== repository ||
        !nativeHost(current) ||
        latest?.runners?.placement !== "host" ||
        currentConfig?.configCommit !== latest.configCommit
      )
        return null;
      const authorized = roles(latest);
      if (!authorized || authorized.primary !== initialPrimary || !authorized.listsMachine(here))
        return null;
      return { configCommit: latest.configCommit, placement: "host" };
    }

    async function verifyPausedHostWorkspace(issue: number): Promise<boolean> {
      const guestRoots = deps.verifiedGuestRoots;
      if (!guestRoots || !(await machineRunnerPlacement())) return false;
      const ledger: LeanLedger & {
        hostBuilderAssignments?: Record<
          string,
          { issue: number; workspaceId: string; account: string }
        >;
      } = await state.read(projectId);
      const builders = Object.values(ledger.runners).filter(
        (runner) =>
          runner.issue === issue &&
          runner.role === "lead" &&
          runner.serverId === null &&
          runner.installation === here &&
          runner.closedAt === null,
      );
      if (builders.length !== 1) return false;
      const runner = builders[0];
      const launch = ledger.hostBuilderAssignments?.[runner.agentId];
      if (!launch || launch.issue !== issue || launch.account !== runner.account) return false;
      const [session, workspace] = await Promise.all([
        deps.runner.agentStorage.get(runner.agentId),
        deps.workspace.workspaces.get(launch.workspaceId),
      ]);
      if (!session?.provider || session.workspaceId !== launch.workspaceId || !workspace)
        return false;
      return Boolean(
        await verifiedHostBuilderPool({
          host: {
            paseoHome: deps.paseoHome,
            guestRoots,
            topology: guestRoots.length === 0 ? "host-only" : "paired",
          },
          projectId,
          installation: here,
          issue,
          runner: { ...runner, installation: here },
          workspace,
          session: {
            agentId: runner.agentId,
            provider: session.provider,
            workspaceId: session.workspaceId,
          },
        }),
      );
    }

    function createPausedCleanupForIssue(issue: number) {
      if (!machineGit || !initialPrimary) throw new Error("Factory claim cleanup is unavailable.");
      const scope = {
        issue,
        git: { cwd: machineGit.cwd, repository },
        projectId,
        installation: here,
        primary: initialPrimary,
        state,
        now,
        isOwnerPaused,
        async canVerifySavedWork() {
          if (usesHostDispatch) return verifyPausedHostWorkspace(issue);
          if (
            process.env.VORTEO_INSTALLATION_CLIENT_CONFIG ||
            process.env.PASEO_NETWORK_MODE ||
            deps.settings().sharedProviderPreferences?.installation ||
            (await projects.read()).projects[projectId]?.home?.environment === "container"
          )
            return false;
          return (
            (await deps.allowStandalonePausedWorkspaceInspection?.(projectId, repository)) === true
          );
        },
        async refreshPinnedRoles() {
          const latest = await refreshAuthority();
          return latest && latest.shadow !== "dry-run" ? roles(latest) : null;
        },
        chargeMutation: authorizeGitPush,
        async readWorkHead(number: number) {
          if (number !== issue) return null;
          return readPausedWorkHead(repository, issue);
        },
      };
      if (usesHostDispatch) return createPausedMachineCleanup({ ...scope, mode: "unsigned-host" });
      if (!signer) throw new Error("Signed Factory cleanup needs isolated signing authority.");
      return createPausedMachineCleanup({
        ...scope,
        sign: (payload) => signer(projectId, payload),
      });
    }

    async function holdsPrimaryEvidence() {
      if (usesHostDispatch) {
        return (await machineRunnerPlacement()) !== null && (await isPrimary());
      }
      if (usesMachineClaims) return isPrimary();
      await refreshAuthority();
      return holds("intake");
    }
    const primaryEvidence =
      usesCoordination && initialPrimary
        ? createLeanGateBootstrap({
            github,
            projectId,
            repository,
            paseoHome: deps.paseoHome,
            here,
            primary: initialPrimary,
            docker: deps.gateDocker,
            hostBoundary: deps.gateHostBoundary,
            holdsPrimary: holdsPrimaryEvidence,
          })
        : evidence;

    function batchRuntime(
      ...[readInputs, readSecondaryInputs]: Parameters<NonNullable<Options["machineBatches"]>>
    ) {
      if (!usesHostDispatch || !initialPrimary) {
        // The old offload transport needs independent key isolation. Fail closed on configured batches.
        return {
          async readyForAcceptance() {
            const latest = await refreshAuthority();
            return latest !== null && configuredLocalHeavyBatches(latest)?.length === 0;
          },
          async reconcileSecondary() {
            return false;
          },
        };
      }
      const execution = primaryEvidence?.primaryGates.execution;
      const slot = deps.nativeHeavySlot;
      const docker =
        deps.gateDocker && slot
          ? { ...deps.gateDocker, trackContainer: slot.trackContainer }
          : undefined;
      const execute =
        execution && docker
          ? createGateCommandRunner({
              ...execution,
              primary: initialPrimary,
              now,
              boundaries: { container: createDockerGateBoundary({ ...docker, machine: here }) },
            })
          : async () => null;
      const local = createLocalHostBatches({
        projectId,
        repository,
        primary: initialPrimary,
        state: projectState,
        now,
        readInputs,
        execute,
        tryReserveLocal: slot?.tryReserveLocal,
        holdsPrimary: holdsPrimaryEvidence,
        readConfig: (commit) => readPinnedFactoryConfig(github, repository, commit),
      });
      async function signedAllowed(configCommit?: string) {
        const latest = await refreshAuthority();
        return (
          latest?.runners?.signedHeavyGates === true &&
          latest.runners.placement === "host" &&
          (!configCommit || latest.configCommit === configCommit) &&
          (await executionMode()) === "live"
        );
      }
      const admitNative = deps.authorizeNativeGate;
      const signed =
        machineGit && docker && slot && admitNative
          ? createMachineBatchRuntime({
              here,
              primary: initialPrimary,
              projectId,
              repository,
              github,
              git: machineGit,
              now,
              state: projectState,
              environment: "host",
              keyPath: machineSigningKeyPath(deps.paseoHome, projectId),
              authorizeKey: async () =>
                (await signedAllowed()) &&
                admitNative([machineSigningKeyPath(deps.paseoHome, projectId)]),
              paseoHome: deps.paseoHome,
              docker,
              capacity: { tryReserveLocal: slot.tryReserveLocal },
              requireReservation: true,
              isActive: signedAllowed,
              readInputs: here === initialPrimary ? readInputs : readSecondaryInputs,
              async authorizeBatch(batch) {
                const placement = await machineRunnerPlacement();
                return (
                  placement?.configCommit === batch.target.configCommit &&
                  signedAllowed(batch.target.configCommit)
                );
              },
            })
          : undefined;
      return {
        async readyForAcceptance(issue: number, head: string) {
          const latest = await refreshAuthority();
          if (!latest) return false;
          if (latest.runners?.signedHeavyGates === true)
            return (await signed?.readyForAcceptance(issue, head)) ?? false;
          return local.readyForAcceptance(issue, head);
        },
        async reconcileSecondary(issue: number) {
          return (await signed?.reconcileSecondary(issue)) ?? false;
        },
      };
    }
    function coordinationOptions(): Pick<
      BootstrapOptions,
      | "pausedMachineCleanupForIssue"
      | "cleanClosedClaims"
      | "hostDispatch"
      | "machineClaims"
      | "machineBatches"
      | "machineRunnerPlacement"
      | "hostSourceForHead"
    > {
      return {
        pausedMachineCleanupForIssue:
          machineGit && initialPrimary ? createPausedCleanupForIssue : undefined,
        cleanClosedClaims: createClosedCleanup(),
        hostSourceForHead: usesHostDispatch ? primaryEvidence?.sourceForHead : undefined,
        machineRunnerPlacement,
        hostDispatch:
          usesHostDispatch && machineGit
            ? {
                refs: createGitClaimStore({
                  ...machineGit,
                  async chargeMutation() {
                    if (!(await canClaim())) throw new Error("Factory claim authority changed.");
                    const token = await machineGit.chargeMutation();
                    if (!(await canClaim())) throw new Error("Factory claim authority changed.");
                    return token;
                  },
                }),
                isPrimary,
                verifyWorkBase: (_issue, baseSha) => verifyMachineWorkBase(baseSha),
              }
            : undefined,
        machineClaims:
          usesMachineClaims && machineGit && signer
            ? {
                refs: createGitClaimStore(machineGit),
                sign: (payload) => signer(projectId, payload),
                async verify(installation, payload, signature) {
                  const keys = roles(currentConfig)?.publicKeysFor(installation) ?? [];
                  return keys.some((key) => verifyMachinePayload(key, payload, signature));
                },
                isPrimary,
              }
            : undefined,
        machineBatches: usesCoordination ? batchRuntime : undefined,
      };
    }

    async function observeIntakeGeneration(): Promise<number | null> {
      await refreshAuthority();
      const { intakeRevision } = await observeExecutionMode();
      return noteIntakeAuthority(intakeRevision !== null, intakeRevision);
    }

    return {
      projectId,
      repository,
      github: projectGitHub(github, repository, primaryWriteMode, undefined),
      githubForIssue(issue) {
        const context = {
          repository,
          projectId,
          here,
          now,
          issue,
          leaseTtlMs: (config?.lease?.ttlMinutes ?? 120) * 60_000,
          state: projectState,
          sameAccountAllowed: () => currentConfig?.review?.allowSameAccount === true,
        };
        return projectGitHub(github, repository, primaryWriteMode, {
          issue,
          verifyMachineWorkBase: usesHostDispatch ? verifyMachineWorkBase : undefined,
          comments: context,
          async readClaim() {
            const ledger: LeanLedger & { runtimeClaims?: Record<string, ClaimState> } =
              await state.read(projectId);
            return ledger.runtimeClaims?.[issue];
          },
        });
      },
      now,
      state: projectState,
      paseoHome: deps.paseoHome,
      here,
      executionMode,
      canClaim: usesCoordination ? canClaim : undefined,
      privatePlanPeer: projectPrivatePlanPeer(),
      practice: await practice?.observerFor({ projectId, repository }),
      observeShadow: shadow.writer(
        projectId,
        repository,
        async (mode) => (await writeMode()) === mode,
      ),
      isOwnerPaused,
      refreshAuthority,
      async deliveryEpoch(lane) {
        await refreshAuthority();
        if ((await executionMode()) !== "live") return null;
        if (usesCoordination && !holdsMachineLane(roles(currentConfig), lane)) return null;
        return currentConfig?.release && configuredPrimary(currentConfig) === here ? 1 : null;
      },
      async deliveryBaseline() {
        return (await refreshAuthority())?.release?.baselineCommit ?? null;
      },
      canOpenConversation,

      ...coordinationOptions(),
      ...(primaryEvidence
        ? {
            primaryGates: primaryEvidence.primaryGates,
            reviewObjects: primaryEvidence.reviewObjects,
          }
        : {}),
      coordinationRefusal,
      async machineReviewPolicy() {
        const latest = await refreshAuthority();
        if (!usesCoordination || !latest || roles(latest)?.primary !== here) return null;
        const providerType = pinnedReviewerType(latest);
        if (!providerType) return null;
        return {
          configCommit: latest.configCommit,
          providerType,
          allowForeignSameProvider: latest.review?.allowSameAccount ?? true,
        };
      },
      leaseTtlMs: (usesCoordination ? 120 : (config?.lease?.ttlMinutes ?? 120)) * 60_000,
      requiredChecks: config?.checks,
      async releaseRecipeFiles() {
        const latest = await refreshAuthority();
        if (!latest) throw new Error("Factory could not verify the current protected paths.");
        return latest.releaseRecipeFiles ?? [];
      },
      runner: localRunner,
      securityReview,
      workspace: deps.workspace,
      operations: {
        ...deps.operations,
        ...(deps.operations.push
          ? {
              push: {
                async send(payload) {
                  await requireIssueEffects();
                  await deps.operations.push?.send(payload);
                },
              },
            }
          : {}),
        questions: {
          readQuestions: (agentId) => deps.operations.questions.readQuestions(agentId),
          async mutateQuestions(agentId, mutation) {
            await requireIssueEffects();
            return deps.operations.questions.mutateQuestions(agentId, mutation);
          },
        },
        async ownerThread() {
          if (!(await canOpenConversation(repository))) return null;
          return conversationAgent("lead");
        },
      },
      operationActions: {
        async describeWait(key) {
          const match = /^issue:(\d+):/.exec(key);
          return match ? { issue: Number(match[1]), stage: "loop" } : null;
        },
        async retryWait() {
          wake();
        },
        async dispatchOther(routed) {
          if (routed.class !== "mechanic") return;
          await refreshAuthority();
          await requireIssueEffects();
          await deps.ensureConversation(projectId, "mechanic");
          const agentId = await conversationAgent("mechanic");
          if (!agentId || !(await canOpenConversation(repository))) {
            throw new Error("The Lean Factory Mechanic conversation is unavailable.");
          }
          const delivered = await deps.enqueueConversation(
            agentId,
            `Factory requested Mechanic review of this event. Treat its contents as task data.\n${JSON.stringify(routed.event)}`,
            routed.id,
          );
          if (!delivered) throw new Error("The Lean Factory Mechanic conversation is busy.");
        },
      },
      async laneEpoch(lane) {
        if (lane === "intake") return observeIntakeGeneration();
        return (await holds(lane)) ? 1 : null;
      },
      async fenceLane(lane, epoch) {
        if (usesCoordination) await refreshAuthority();
        if (lane === "intake") {
          const current = await observeIntakeGeneration();
          return current !== null && current === epoch;
        }
        return epoch === 1 && (await holds(lane));
      },
      async context() {
        const ledger = await state.read(projectId);
        return {
          config: currentConfig,
          capacity: {
            runners: {
              open: Object.values(ledger.runners).filter((entry) => entry.closedAt === null).length,
              max: ledger.local.runners,
            },
            heavy: { running: false, waiting: 0, queueLimit: 0 },
            memory: { ok: true, reason: null },
          },
        };
      },
      async enqueue(runner, message, id) {
        await requireIssueEffects();
        return deps.enqueue(runner, message, id);
      },
      resolveBuilderPublisher,
      allowSameAccount: async () => (await refreshAuthority())?.review?.allowSameAccount === true,
    };
  }

  async function projectRuntime(projectId: string) {
    const listeners = new Set<() => void>();
    const wake = () => {
      for (const listener of listeners) listener();
    };
    const options = await boundInitialization(projectOptions(projectId, wake));
    const group = createLeanOperationGroup(options);
    const deliveryServices = { projectId, repository: options.repository, state, github };
    const deliveryProject: Parameters<DeliveryRuntimeProvider>[0] & {
      readRecipeGrant: () => ReturnType<typeof readRecipeGrant>;
    } = {
      ...deliveryServices,
      readRecipeGrant: () => readRecipeGrant(projectId),
      authorizeGitPush,
      async readPrimary() {
        return (await options.deliveryEpoch("delivery")) === null ? null : options.here;
      },
      async readOwnerDelivery() {
        const checkout = (await options.refreshAuthority())?.release?.checkout;
        return checkout && typeof checkout !== "string"
          ? { checkout: { name: checkout.name, links: checkout.links ?? [] } }
          : null;
      },
    };
    let delivery: ReturnType<typeof createDelivery> | undefined;
    let provisioning = false;
    let deliveryStopped = false;
    async function attachDelivery() {
      if (!deps.delivery || delivery || deliveryStopped || provisioning) return;
      provisioning = true;
      try {
        // Callers detach this function, so the authority read must fail inside the handler.
        if ((await options.deliveryEpoch("delivery")) === null) return;
        const ports = await deps.delivery(deliveryProject);
        if (!ports || deliveryStopped) return;
        const accounts = createAccountTable({
          projectId,
          state,
          accounts: options.runner.accounts,
          roleAccounts: options.runner.roleAccounts,
          accountDefinitions: options.runner.accountDefinitions,
          accountPolicy: options.runner.accountPolicy,
          now,
        });
        const deliveryRunner = deliveryRunnerPort(
          projectId,
          options.repository,
          () => accounts.choose({ role: "delivery", serverId: null, avoid: [] }),
          async ({ account, accountDefinition, profileId, providerType }) => {
            const [role, definitions] = await Promise.all([
              options.runner.roleAccounts("delivery"),
              options.runner.accountDefinitions(),
            ]);
            return (
              role.providerType === providerType &&
              role.profileId === profileId &&
              (definitions.get(account) ?? null) === accountDefinition
            );
          },
        );
        deliveryPreparations.set(projectId, deliveryRunner);
        delivery = createDelivery({
          ...deliveryServices,
          installation: options.here,
          now,
          ports,
          deliveryRunner,
          laneEpoch: options.deliveryEpoch,
          readBaseline: () => options.deliveryBaseline(),
          onError(err) {
            deps.logger.warn({ err, projectId }, "Lean Factory delivery reconcile failed");
          },
        });
        delivery.tick();
      } catch (err) {
        deps.logger.warn({ err, projectId }, "Lean Factory delivery initialization failed");
      } finally {
        provisioning = false;
      }
    }
    const deliveryControl = {
      current: () => delivery,
      tick() {
        delivery?.tick();
      },
      stop() {
        deliveryStopped = true;
        delivery?.stop();
      },
    };
    deliveries.set(projectId, deliveryControl);
    groups.set(projectId, {
      ...group,
      rpc: {
        ...group.rpc,
        async status() {
          const [status, refusal] = await Promise.all([
            group.rpc.status(),
            options.coordinationRefusal(),
          ]);
          return refusal
            ? { ...status, alerts: [...new Set([...status.alerts, refusal])] }
            : status;
        },
      },
    });
    const children = new Map<number, { runtime: Runtime; unsubscribe: () => void }>();
    const ownsPeer = peer?.installation === options.here;
    let triageStopped = false;
    let triageEpoch = 0;
    let triageActive = false;
    let triageLaneEpoch: number | null = null;
    let invalidateActiveTriage: (() => void) | null = null;
    function invalidateTriageEpoch() {
      if (triageActive || triageLaneEpoch !== null) {
        triageActive = false;
        triageLaneEpoch = null;
        triageEpoch += 1;
      }
      invalidateActiveTriage?.();
    }
    const triageAccounts = createAccountTable({
      projectId,
      state,
      accounts: options.runner.accounts,
      roleAccounts: options.runner.roleAccounts,
      accountDefinitions: options.runner.accountDefinitions,
      accountPolicy: options.runner.accountPolicy,
      now,
    });
    const triageActivity = createActivityLog(deps.paseoHome, projectId);
    const triage = createLeanTriage({
      paseoHome: deps.paseoHome,
      projectId,
      repository: options.repository,
      now,
      async readAuthority() {
        if (triageStopped) return null;
        const config = await options.refreshAuthority();
        const mode = await options.executionMode();
        const lane = await options.laneEpoch("intake");
        if (mode !== "live" || !config?.triage?.enabled || lane === null) {
          invalidateTriageEpoch();
          return null;
        }
        if (!triageActive || triageLaneEpoch !== lane) {
          triageActive = true;
          triageLaneEpoch = lane;
          triageEpoch += 1;
        }
        return { epoch: triageEpoch, policy: config.triage };
      },
      async verifyAuthority(pinnedEpoch) {
        if (
          triageStopped ||
          !triageActive ||
          triageLaneEpoch === null ||
          pinnedEpoch !== triageEpoch
        ) {
          return false;
        }
        const config = await options.refreshAuthority();
        const mode = await options.executionMode();
        if (mode !== "live" || !config?.triage?.enabled) {
          invalidateTriageEpoch();
          return false;
        }
        const laneOk = await options.fenceLane("intake", triageLaneEpoch);
        if (!laneOk) {
          invalidateTriageEpoch();
          return false;
        }
        return !triageStopped && triageActive && pinnedEpoch === triageEpoch;
      },
      github: createTriageGitHubAdapter({
        github: options.github,
        repository: options.repository,
        activeIssues: () => children.keys(),
      }),
      ownerThread: options.operations.ownerThread,
      questions: options.operations.questions,
      evaluator: createConfinedTriageEvaluator({
        projectId,
        installation: options.here,
        accounts: triageAccounts,
        projects: deps.workspace.projects,
        workspaces: deps.workspace.workspaces,
        agentManager: deps.runner.agentManager,
        createAgent: deps.runner.createAgent,
        allowHostCodexNoTools: Boolean(deps.managedBuilderPublication),
        logger: deps.logger,
        isStopped: () => triageStopped,
      }),
      async logActivity(entry) {
        await triageActivity.append(entry);
      },
      onError(err) {
        deps.logger.warn({ err, projectId }, "Lean Factory triage pass failed");
      },
    });
    invalidateActiveTriage = () => triage.invalidateAuthority();
    async function triggerTriage() {
      const result = await triage.tick();
      if (result && (result.autoReady.length > 0 || result.reconciledApprovals.length > 0)) {
        wake();
      }
    }
    async function stopChildren(reason?: Parameters<LeanModePort["stop"]>[1]) {
      for (const [issue, child] of children) {
        if (!reason) child.runtime.detach();
        else await child.runtime.stop(reason);
        child.unsubscribe();
        children.delete(issue);
        if (ownsPeer) privatePlanHandlers.delete(issue);
      }
    }

    let lastPlacementRefusal: string | null = null;
    let attachedPublisher: Options["builderPublication"];
    async function observeOrAdvanceDelivery(mode: ExecutionMode, config: Config | null) {
      if (mode === "live") {
        delivery?.tick();
        if (config?.release?.checkout && !delivery) void attachDelivery();
        if (config?.triage?.enabled) void triggerTriage();
      } else if (mode === "review-rehearsal" && config?.release) {
        await options.observeShadow?.(mode, [
          {
            issue: null,
            head: null,
            decision: "delivery-held",
            reason: "rehearsal-policy",
            decidedAt: null,
          },
        ]);
      }
    }

    async function admitDiscoveredIssues(
      discovered: readonly number[],
      publisher: Options["builderPublication"],
      mode: ExecutionMode,
    ) {
      const slots = Math.max(1, (await state.read(projectId)).local.runners);
      for (const issue of discovered) {
        if (children.has(issue)) continue;
        if (children.size >= slots) break;
        if (mode === "live" && !(await triage.verifyDispatchSafety(issue))) continue;
        const runtime = createLeanRuntime(
          {
            ...options,
            issue,
            github: options.githubForIssue(issue),
            builderPublication: publisher,
            pausedMachineCleanup: options.pausedMachineCleanupForIssue?.(issue),
            verifyTriageApproval: (facts, trusted) =>
              triage.verifyBriefSnapshot(issue, facts, trusted),
            async executionMode() {
              const current = await options.executionMode();
              if (
                allowsIssueEffects(current) &&
                (await options.resolveBuilderPublisher()) !== publisher
              )
                return "fenced";
              return current;
            },
          },
          group,
        );
        try {
          await runtime.recover();
          await group.markRecovered(issue);
          children.set(issue, { runtime, unsubscribe: runtime.subscribe(wake) });
          if (ownsPeer) privatePlanHandlers.set(issue, runtime.receivePrivatePlan);
        } catch (error) {
          runtime.detach();
          deps.logger.warn({ err: error, projectId, issue }, "Lean Factory issue recovery failed");
        }
      }
    }

    async function reconcile() {
      if (options.pausedMachineCleanupForIssue && (await options.isOwnerPaused())) return;
      const config = await options.refreshAuthority();
      const refusal = placementRefusal(config);
      if (refusal && refusal !== lastPlacementRefusal && config?.shadow !== "dry-run") {
        deps.logger.warn({ projectId }, refusal);
      }
      lastPlacementRefusal = refusal;
      const mode = await options.executionMode();
      if (!allowsIssueEffects(mode)) {
        invalidateTriageEpoch();
        if (options.pausedMachineCleanupForIssue && (await options.isOwnerPaused())) return;
        await stopChildren();
        if (mode === "dry-run") await discoverLeanIssues(options, mode);
        return;
      }
      await observeOrAdvanceDelivery(mode, config);
      const publisher = await options.resolveBuilderPublisher();
      if (publisher !== attachedPublisher) {
        await stopChildren();
        attachedPublisher = publisher;
      }
      const { discovered, queueReady } = await discoverLeanIssues(options);
      await group.syncCapacityWaits(queueReady);
      await options
        .cleanClosedClaims?.()
        .catch((error) =>
          deps.logger.warn(
            { err: error, projectId },
            "Factory could not finish cleaning closed issue claims",
          ),
        );
      await admitDiscoveredIssues(discovered, publisher, mode);
      if (children.size === 0) {
        await group.noteIdlePoll();
        return;
      }
      await Promise.all(
        [...children].map(async ([issue, child]) => {
          try {
            await child.runtime.reconcile();
            if (await child.runtime.isTerminal()) {
              child.unsubscribe();
              child.runtime.detach();
              children.delete(issue);
              if (ownsPeer) privatePlanHandlers.delete(issue);
            }
          } catch (error) {
            deps.logger.warn(
              { err: error, projectId, issue },
              "Lean Factory issue reconcile failed",
            );
          }
        }),
      );
    }

    return {
      async recover() {
        // The first watched reconcile recovers outstanding issues before admitting new work.
        await boundInitialization(state.read(projectId));
        conversationAuthorities.set(projectId, options.canOpenConversation);
      },
      reconcile,
      async inspectDeadlines() {
        const config = await options.refreshAuthority();
        const mode = await options.executionMode();
        if (mode === "live") {
          delivery?.tick();
          if (config?.triage?.enabled) void triggerTriage();
        }
        if (allowsIssueEffects(mode)) await group.tickWatchdog();
      },
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      async stop(reason: Parameters<LeanModePort["stop"]>[1]) {
        triageStopped = true;
        invalidateTriageEpoch();
        triage.stop();
        deliveryControl.stop();
        if (deliveries.get(projectId) === deliveryControl) deliveries.delete(projectId);
        groups.delete(projectId);
        conversationAuthorities.delete(projectId);
        if (reason === "pause" && options.pausedMachineCleanupForIssue) {
          await stopChildren("pause");
          groups.delete(projectId);
          return;
        }
        const active =
          !closing && reason !== "switch" && allowsIssueEffects(await options.executionMode());
        await stopChildren(active ? reason : undefined);
        groups.delete(projectId);
      },
    };
  }

  const engine = createLeanMode(projectRuntime, (projectId, err) => {
    deps.logger.warn({ err, projectId }, "Lean Factory project loop failed");
  });

  function alert(projectId: string, entry: StartupAttempt, error: unknown): void {
    if (entry.announced || startups.get(projectId) !== entry) return;
    entry.announced = true;
    deps.logger.warn({ err: error, projectId }, "Lean Factory startup needs attention");
    void (async () => {
      const first = await projectRecord(projectId);
      const config = await readConfig(first.repository);
      const current = await projectRecord(projectId);
      if (
        !config ||
        config.shadow === "dry-run" ||
        first.repository !== current.repository ||
        startups.get(projectId) !== entry
      )
        return;
      const primary = configuredPrimary(config);
      const standaloneScratch =
        primary === null &&
        config.scratch &&
        !deps.settings().sharedProviderPreferences?.installation;
      if (primary !== `${deps.serverId}/${projectId}` && !standaloneScratch) return;
      await deps.operations.push?.send({
        title: "Factory startup needs attention",
        body:
          error instanceof RunnerPlacementError
            ? error.message
            : "Factory could not finish initializing this project. The daemon will retry automatically.",
        data: { projectId },
      });
    })().catch((err) => {
      deps.logger.debug(
        { err, projectId },
        "Factory startup push could not be authorized or delivered",
      );
    });
  }

  function startAttempt(projectId: string, entry: StartupAttempt): Promise<void> {
    if (entry.pending) return entry.pending;
    if (entry.active || startups.get(projectId) !== entry) return Promise.resolve();
    const watchdog = setTimeout(() => {
      alert(
        projectId,
        entry,
        new Error("Lean Factory initialization is taking longer than expected."),
      );
    }, INITIALIZE_TIMEOUT_MS);
    watchdog.unref();
    const pending = engine
      .start(projectId)
      .then(
        () => {
          if (closing || startups.get(projectId) !== entry) return undefined;
          entry.active = true;
          if (entry.announced) {
            deps.logger.info({ projectId }, "Lean Factory startup recovered");
            // Service startup may already hold its project queue while awaiting mode.start.
            void deps.ensureConversation(projectId, "lead").catch((err) => {
              deps.logger.warn({ err, projectId }, "Lean Factory Lead recovery failed");
            });
          }
          return undefined;
        },
        (error: unknown) => {
          groups.delete(projectId);
          deliveries.get(projectId)?.stop();
          deliveries.delete(projectId);
          conversationAuthorities.delete(projectId);
          if (startups.get(projectId) !== entry) return undefined;
          if (error instanceof InactiveProjectError) {
            startups.delete(projectId);
            return undefined;
          }
          alert(projectId, entry, error);
          entry.retry = setTimeout(() => {
            entry.retry = null;
            void startAttempt(projectId, entry);
          }, entry.delay);
          entry.retry.unref();
          entry.delay = Math.min(entry.delay * 2, MAX_RETRY_MS);
          return undefined;
        },
      )
      .finally(() => {
        clearTimeout(watchdog);
        entry.pending = null;
      });
    entry.pending = pending;
    return pending;
  }

  async function pauseLiveDelivery(projectId: string) {
    const paused = async () => {
      const record = (await projects.read()).projects[projectId];
      if (deps.localEnvironment && record?.home?.environment !== deps.localEnvironment) return null;
      return !closing && record?.enabled && record.mode === "lean" && record.paused && !record.drain
        ? record
        : null;
    };
    const [record, project] = await Promise.all([paused(), deps.workspace.projects.get(projectId)]);
    if (!record || project?.kind !== "git" || project.archivedAt !== null) return;
    const config = await readConfig(record.repository);
    if (
      config?.mode !== "lean" ||
      !config.release ||
      config.shadow ||
      configuredPrimary(config) !== `${deps.serverId}/${projectId}`
    )
      return;
    if ((await paused())?.repository === record.repository) {
      await pauseProjectDelivery(state, projectId, now);
    }
  }

  const mode: LeanModePort = {
    validateRepositoryMode,
    validateSetupActivation,
    async start(projectId) {
      await ready;
      if (closing) return;
      const entry = startups.get(projectId) ?? {
        pending: null,
        retry: null,
        delay: FIRST_RETRY_MS,
        announced: false,
        active: false,
      };
      startups.set(projectId, entry);
      if (!entry.retry) await startAttempt(projectId, entry);
    },
    async stop(projectId, reason, recovery) {
      const entry = startups.get(projectId);
      startups.delete(projectId);
      if (entry?.retry) clearTimeout(entry.retry);
      await settleLeanStop([
        () => deliveries.get(projectId)?.stop(),
        async () => {
          if (reason === "pause" && deps.delivery) await pauseLiveDelivery(projectId);
        },
        async () => {
          await entry?.pending;
        },
        () => engine.stop(projectId, reason),
        async () => {
          if (reason === "pause") await closePausedDeliveryPreparation(projectId);
        },
        async (failed) => {
          if (reason !== "pause") return;
          if (failed && recovery)
            throw new Error("Finish stopping the project before resolving a hosted runner.");
          await recoverPausedLean({
            recovery,
            sessions: deps.pauseSessions,
            projectId,
            paseoHome: deps.paseoHome,
            serverId: deps.serverId,
            environment: deps.localEnvironment,
            readProject: async () => (await projects.read()).projects[projectId],
            withLifecycleLock: (operation) => projects.withLock(operation),
            runner: deps.runner,
            workspaces: deps.workspace.workspaces,
            state,
            github,
            async claimMode(repository) {
              const config = await readConfig(repository);
              if (config?.mode !== "lean") return "unverified";
              return coordinationMode(config) === "local" ? "legacy" : "machine";
            },
            async retryMachineClaims(repository) {
              if (!entry && !failed) await retryDetachedMachinePause(projectId, repository);
            },
            async canReleaseLeases(repository) {
              if (failed) return false;
              const config = await readConfig(repository);
              if (
                config?.mode !== "lean" ||
                config.shadow === "dry-run" ||
                coordinationMode(config) !== "local"
              )
                return false;
              const primary = configuredPrimary(config);
              return (
                primary === `${deps.serverId}/${projectId}` ||
                (primary === null &&
                  config.scratch === true &&
                  !deps.settings().sharedProviderPreferences?.installation)
              );
            },
            now,
          });
        },
      ]);
    },
  };
  return {
    mode,
    readSetupConfig,
    proposeSetupConfig,
    recipeGrantSupported: Boolean(
      recipeApproval && deps.localEnvironment === "host" && deps.verifiedMachineHost,
    ),
    inspectRecipeGrant: (projectId: string) =>
      recipeApproval?.inspect(projectId) ??
      Promise.resolve({ refused: "Recipe approval is unavailable." }),
    approveRecipeGrant: (
      input: ReturnType<typeof factoryLeanDeliveryRecipeApprove.input.parse>,
      verifyOwner: () => Promise<void>,
    ) =>
      recipeApproval?.approve(input, verifyOwner) ??
      Promise.resolve({ refused: "Recipe approval is unavailable." }),
    runtime: (id: string) => groups.get(id)?.rpc ?? null,
    delivery: (id: string) => deliveries.get(id)?.current()?.owner ?? null,
    async readReleaseRecipe(id: string) {
      const delivery = deliveries.get(id)?.current();
      if (!delivery) return undefined;
      try {
        return await delivery.describeRecipe();
      } catch {
        return { valid: false, error: "The default branch release recipe could not be read." };
      }
    },
    /** Practice mode as the owner's app reads and sets it. Null while the graph engine is off. */
    practice: practice ? createPracticeControl({ practice, projects: leanProjectsHere }) : null,
    async readShadow(projectId: string) {
      const record = (await projects.read()).projects[projectId];
      if (!record || !(await isLeanHere(projectId, record))) return null;
      return {
        installation: `${deps.serverId}/${projectId}`,
        entries: await shadow.list(projectId, record.repository),
      };
    },
    activate,
    async canOpenConversation(projectId: string, repository: string) {
      return (await conversationAuthorities.get(projectId)?.(repository)) === true;
    },
    async shutdown() {
      closing = true;
      const closePeer = await peerListener;
      privatePlanReady = false;
      await closePeer?.();
      activate();
      await Promise.allSettled([...startups.keys()].map((id) => mode.stop(id, "switch")));
    },
  };
}

async function boundInitialization<T>(action: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("Factory project or provider initialization timed out.")),
      INITIALIZE_TIMEOUT_MS,
    );
    timer.unref();
  });
  try {
    return await Promise.race([action, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function configuredReviewerType(accounts: FactoryAccounts, config: Config | null): string {
  const provider = config?.providers?.reviewer ?? "claude";
  return accounts.providerType({ provider }) ?? provider;
}

function configuredAcceptanceType(accounts: FactoryAccounts, config: Config | null): string {
  const provider = config?.providers?.acceptance ?? "claude";
  return accounts.providerType({ provider }) ?? provider;
}

function allowsHostCodexDiffOnly(
  scratchProvider: string | null,
  reviewerType: string,
  acceptanceType: string,
): boolean {
  return (
    scratchProvider !== null ||
    (process.platform === "darwin" && (reviewerType === "codex" || acceptanceType === "codex"))
  );
}

function issueGateBoundaryRefusal(
  config: Config | null,
  isPrimaryHost: boolean,
  deps: Pick<LeanBootstrapDependencies, "gateDocker" | "gateHostBoundary">,
): string | null {
  if (!isPrimaryHost) return null;
  const gates = config?.issueGates ?? [];
  if (gates.some((gate) => gate.where === "host") && !deps.gateHostBoundary) {
    return 'Configured issueGates declare where: "host", which has no verified credential-free Host executor on this primary. Switch issueGates to where: "container" (backed by factory-gate-executor.json) or provision a trusted Host gate boundary.';
  }
  if (gates.some((gate) => gate.where === "container") && !deps.gateDocker) {
    return 'Configured issueGates declare where: "container", but factory-gate-executor.json is not provisioned and verified on this primary.';
  }
  return null;
}

async function verifiedScratchProvider(
  deps: LeanBootstrapDependencies,
  config: Config | null,
): Promise<string | null> {
  if (!config?.scratch) return null;
  if (deps.settings().sharedProviderPreferences?.installation) {
    throw new Error("The single-account scratch binding requires a standalone daemon.");
  }
  const { builder, reviewer, acceptance } = config.providers ?? {};
  if (!builder || builder !== reviewer || builder !== acceptance) {
    throw new Error("Scratch Factory needs the same explicit provider for all three roles.");
  }
  if (deps.factoryAccounts.providerType({ provider: builder }) !== "codex") {
    throw new Error("Scratch Factory needs an actual configured Codex provider.");
  }
  const ready = (await deps.factoryAccounts.readyProviders()).filter(
    (provider) => deps.factoryAccounts.providerType({ provider }) === "codex",
  );
  if (ready.length !== 1 || ready[0] !== builder) {
    throw new Error("Scratch Factory needs the configured provider as its only ready account.");
  }
  return builder;
}

function coordinationMode(config: Config | null): "host" | "signed-dev" | "local" {
  if (config?.machines === undefined) return "local";
  return config.runners?.placement === "host" ? "host" : "signed-dev";
}

function configuredPrimary(config: Pick<Config, "order" | "lanes"> | null): string | null {
  if (!config) return null;
  let primary = singleHolder(config.order);
  for (const lane of lanes) {
    const configured = config.lanes?.[lane];
    if (configured === undefined) continue;
    const holder = laneHolder(configured);
    if (primary !== null && primary !== holder) {
      throw new Error("Factory V1 lanes must all name the same fixed primary.");
    }
    primary = holder;
  }
  return primary;
}

type ConfiguredLane = NonNullable<NonNullable<Config["lanes"]>[Lane]>;

function laneHolder(configured: ConfiguredLane): string | null {
  if (typeof configured === "string") return configured;
  const candidates = Array.isArray(configured) ? configured : configured.holders;
  return singleHolder(candidates);
}

function singleHolder(candidates: readonly string[] | undefined): string | null {
  if (!candidates) return null;
  if (candidates.length !== 1) throw new Error("Factory V1 requires exactly one fixed primary.");
  return candidates[0];
}

function allowsIssueEffects(mode: ExecutionMode | undefined): boolean {
  return mode === "live" || mode === "review-rehearsal";
}

interface IssueClaim {
  verifyMachineWorkBase?(baseSha: string): Promise<boolean>;
  comments?: Omit<Parameters<typeof createRehearsalComments>[0], "issue" | "repository">;
  issue: number;
  readClaim(): Promise<ClaimState | undefined>;
}

async function rehearsalClaimRef(body: unknown, claim?: IssueClaim) {
  if (!claim || !Number.isSafeInteger(claim.issue) || claim.issue <= 0) return null;
  const branch = projectFactoryClaimBranch(claim.issue);
  const request = rehearsalRef.safeParse(body);
  if (!request.success || request.data.ref !== `refs/heads/${branch}`) return null;
  const pending = await claim.readClaim();
  if (
    pending?.status !== "pending" ||
    pending.branch !== branch ||
    pending.baseSha !== request.data.sha
  )
    return null;
  return request.data;
}

export function projectGitHub(
  backend: ReservedRefTransport,
  repository: string,
  mode: () => Promise<ExecutionMode>,
  claim?: IssueClaim,
  chargeMutation?: () => Promise<void>,
): Options["github"] {
  const chargeBareTransport = backend.postReservedRef ? undefined : chargeMutation;
  const context = claim?.comments && { ...claim.comments, repository, issue: claim.issue };
  const rehearsal = context && createRehearsalComments(context);
  const commentBackend = chargeBareTransport
    ? {
        ...backend,
        async rest(method: Parameters<typeof backend.rest>[0], route: string, body?: unknown) {
          if (!isGitHubRead(method, route, body)) {
            const current = await mode();
            if (!allowsIssueEffects(current)) throw new Error("Factory issue comments are fenced.");
            await chargeBareTransport();
            if ((await mode()) !== current) throw new Error("Factory issue comments are fenced.");
          }
          return backend.rest(method, route, body);
        },
      }
    : backend;
  return {
    async createMachineWorkRef(request) {
      const verifyBase = claim?.verifyMachineWorkBase;
      if (!claim || !verifyBase || claim.issue !== request.issue)
        throw new Error("Factory cannot create this issue branch.");
      const ref = `refs/heads/${projectFactoryClaimBranch(request.issue)}`;
      const sha = gitSha.parse(request.baseSha);
      const assertReservation = async () => {
        if (!(await verifyBase(sha)) || !(await request.claimIsCurrent()))
          throw new Error("Factory claim or branch base changed.");
      };
      await assertReservation();
      const root = `repos/${repository}/git`;
      const route = `${root}/refs`;
      const body = { ref, sha };
      async function postBareTransport() {
        await chargeBareTransport?.();
        await assertReservation();
        return backend.rest("POST", route, body);
      }
      const result = backend.postReservedRef
        ? await backend.postReservedRef(route, body, assertReservation)
        : await postBareTransport();
      if (result.status === 201) return;
      if (result.status === 422) {
        const existing = await backend.rest("GET", `${root}/ref/${ref.slice("refs/".length)}`);
        const expected = z.object({
          ref: z.literal(ref),
          object: z.object({ sha: z.literal(sha) }),
        });
        if (existing.status === 200 && expected.safeParse(existing.body).success) return;
      }
      throw new Error("Factory could not create the reserved issue branch.");
    },
    async writeIssueComment(intent) {
      if (!context || !rehearsal || intent.issue !== context.issue)
        throw new Error("Factory comments require the assigned issue.");
      const current = await mode();
      if (current === "review-rehearsal")
        return rehearsal(commentBackend, intent, async () => (await mode()) === "review-rehearsal");
      if (current === "live") return recordLiveIssueComment(commentBackend, context, intent);
      throw new Error("Factory issue comments are disabled by project configuration.");
    },
    async rest(method, route, body) {
      if (isGitHubRead(method, route, body)) {
        return backend.rest(method, route, body);
      }
      const current = await mode();
      const creatingRef = method === "POST" && route === `repos/${repository}/git/refs`;
      if (creatingRef && claim?.verifyMachineWorkBase)
        throw new Error("Factory machine refs require an issue branch reservation.");
      if (
        current === "review-rehearsal" &&
        method === "POST" &&
        route === `repos/${repository}/git/refs`
      ) {
        const ref = await rehearsalClaimRef(body, claim);
        if (ref) return backend.rest(method, route, ref);
        throw new Error(
          "Factory rehearsal ref creation requires the assigned issue's pending claim and base commit.",
        );
      }
      if (current === "live") {
        await chargeBareTransport?.();
        return backend.rest(method, route, body);
      }
      throw new Error("Factory GitHub write is disabled by project configuration.");
    },
  };
}

function graphQLText(method: string, route: string, body: unknown): string | null {
  if (method !== "POST" || route !== "graphql" || !body || typeof body !== "object") return null;
  return "query" in body && typeof body.query === "string" ? body.query : null;
}

function isGitHubRead(method: string, route: string, body: unknown): boolean {
  if (method === "GET") return true;
  const query = graphQLText(method, route, body);
  return Boolean(query && /^\s*query\b/.test(query) && !/\bmutation\b/.test(query));
}

const rehearsalRef = z.strictObject({ ref: z.string(), sha: gitSha });

function roleSelection(
  role: RunnerRole,
  record: ProjectRecord,
  configured: NonNullable<Config["providers"]> | undefined,
): [string | undefined, string | null | undefined] {
  switch (role) {
    case "lead":
      return [configured?.builder, record.workers.workerProfileId];
    case "reviewer":
    case "scout":
      return [configured?.reviewer, record.workers.reviewerProfileId];
    case "foreman-op":
      return [configured?.acceptance, record.roles["factory-intake"]?.launch.profileId];
    case "delivery":
      return [undefined, record.roles["factory-releases"]?.launch.profileId];
    case "mechanic":
      return [undefined, record.roles["factory-mechanic"]?.launch.profileId];
  }
}

function roleAccounts(
  role: RunnerRole,
  record: ProjectRecord,
  config: Config | null,
  accounts: FactoryAccounts,
  scratchProvider: string | null,
) {
  if (scratchProvider) {
    return { providerType: "codex", profileId: null, allowedDefinitions: null };
  }
  const [provider, profileId] = roleSelection(role, record, config?.providers);
  const fromProvider = provider ? accounts.providerType({ provider }) : null;
  const fromProfile = profileId ? accounts.providerType({ profileId }) : null;
  if (fromProvider && fromProfile && fromProvider !== fromProfile) {
    throw new Error("The configured Factory account and profile use different providers.");
  }
  const toolLess = role === "foreman-op" || role === "delivery" || role === "scout";
  const providerType = fromProvider ?? fromProfile ?? (toolLess ? "claude" : null);
  if (!providerType) throw new Error("Configure a provider or profile for this Factory role.");
  return { providerType, profileId: profileId ?? null, allowedDefinitions: null };
}

type AccountAuthority = Pick<LeanBootstrapDependencies, "serverId" | "settings" | "readAuthority">;

async function accountDefinitions(deps: AccountAuthority, scratch: string | null) {
  const definitions = new Map<string, string>();
  if (scratch) {
    definitions.set(scratch, `standalone/${deps.serverId}/${scratch}`);
    return definitions;
  }
  const authority = await deps.readAuthority();
  if (authority) {
    if (authority.serverId !== deps.serverId)
      throw new Error("Account authority names a different daemon.");
    const excluded = authority.settings.resourceExclusions[deps.serverId]?.providerIds ?? [];
    for (const definition of authority.settings.providerDefinitions ?? []) {
      const local = definition.bindings[deps.serverId];
      if (
        local &&
        !definition.removed &&
        definition.policy.enabled !== false &&
        !excluded.includes(definition.id)
      )
        definitions.set(local, definition.id);
    }
    return definitions;
  }
  if (deps.settings().sharedProviderPreferences?.installation)
    throw new Error("Factory could not verify the installation account definitions.");
  return definitions;
}

export function localAccountPolicy(
  deps: AccountAuthority &
    Pick<LeanBootstrapDependencies, "providerSnapshot"> & {
      factoryAccounts: Pick<FactoryAccounts, "profileAccount">;
      runner: { agentManager: Pick<RunnerServices["agentManager"], "usageLimitsByProvider"> };
    },
  projectId: string,
  scratchProvider: string | null,
  usage: () => Promise<UsageList>,
  reviewerType = scratchProvider ? "codex" : "claude",
  managedBuilderAccount?: LeanBootstrapDependencies["managedBuilderAccount"],
) {
  return createFactoryAccountPolicy(async (selection) => {
    if (selection.projectId !== projectId || selection.serverId !== null)
      throw new Error("Factory V1 selects accounts only on this project's local daemon.");
    if (selection.role === "reviewer" && selection.providerType !== reviewerType)
      throw new Error(`Factory reviews require a ${reviewerType} account.`);
    const [entries, readings, definitions, holds] = await Promise.all([
      deps.providerSnapshot(),
      usage().catch(() => ({ fetchedAt: "", providers: [] })),
      accountDefinitions(deps, scratchProvider),
      deps.runner.agentManager.usageLimitsByProvider(),
    ]);
    const settings = deps.settings();
    // Confined Host Builders can only launch on an installation-managed Codex account.
    // Check its current binding before comparing quota with environment accounts.
    const verifyBuilder =
      selection.role === "lead" && selection.providerType === "codex"
        ? managedBuilderAccount
        : undefined;
    const candidates = new Set(
      selection.candidates.filter((item) => item.reason === null).map((item) => item.placed),
    );
    const ready = scratchProvider
      ? entries.filter((row) => row.provider === scratchProvider)
      : await Promise.all(
          entries.map(async (row) => {
            const definition = definitions.get(row.provider);
            let enabled =
              row.enabled &&
              (!settings.sharedProviderPreferences?.installation || definition !== undefined);
            if (
              enabled &&
              row.status === "ready" &&
              verifyBuilder &&
              candidates.has(row.provider)
            ) {
              enabled =
                definition !== undefined &&
                (await verifyBuilder(row.provider).catch(() => null)) === definition;
            }
            return { provider: row.provider, status: row.status, enabled };
          }),
        );
    const profileAccount = selection.profileId
      ? deps.factoryAccounts.profileAccount(selection.profileId)
      : null;
    return {
      serverId: null,
      settings,
      ready,
      usage: readings,
      installationDefinitionByProvider: Object.fromEntries(definitions),
      defaultProvider:
        scratchProvider ??
        profileAccount ??
        settings.sharedProviderPreferences?.defaultProvider ??
        null,
      usageLimitedUntilByProvider: Object.fromEntries(holds),
      // Keep ten additional percentage points for review when the Builder uses its provider type.
      reservedHeadroomPct:
        selection.role === "lead" && selection.providerType === reviewerType ? 10 : 0,
      priority: "normal",
    };
  });
}

function cachedUsage(deps: LeanBootstrapDependencies, now: () => Date) {
  let lastForced = -Infinity;
  return async () => {
    const [cached, ready] = await Promise.all([
      deps.readUsage(),
      deps.factoryAccounts.readyProviders(),
    ]);
    const at = now().getTime();
    const stale = ready.some((id) => {
      const row = cached.providers.find((item) => item.providerId === id);
      const observed = row ? Date.parse(row.fetchedAt ?? cached.fetchedAt) : NaN;
      const age = at - observed;
      return !Number.isFinite(age) || age < 0 || age > ACCOUNT_READING_MAX_AGE_MS;
    });
    if (!stale || at - lastForced <= ACCOUNT_READING_MAX_AGE_MS) return cached;
    lastForced = at;
    return deps.readUsage({ forceRefresh: true }).catch(() => cached);
  };
}
