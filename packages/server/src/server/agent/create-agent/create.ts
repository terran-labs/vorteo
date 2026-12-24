import { isClaudeChromeBridgeInstalled } from "../providers/claude/chrome-integration.js";
import { isChromeAvailableForCodex } from "../providers/codex/chrome-devtools.js";
import {
  assertLaunchAccountConfigured,
  routeNewThreadProfile,
  type ReadProfileRouteFacts,
} from "./profile-route-launch.js";
import { readProjectExclusions } from "./project-exclusions.js";
import { resolveProfileReference } from "@getpaseo/protocol/profile-library-migration";
import type { ProfileLibrary } from "@getpaseo/protocol/agent-profile";
import { buildComparison, withProviderType } from "../access-ceiling/admit.js";
import { compareChildAccess } from "../access-ceiling/levels.js";
import { randomUUID } from "node:crypto";
import { QuotaReserveAdmissionError } from "../quota-reserve/admission.js";
import { assertInstallationProviderLaunch } from "../../execution-installation/settings/provider-admission.js";
import {
  assertProjectLaunch,
  readProjectPolicy,
} from "../../execution-installation/settings/project-policies.js";
import {
  readInstallationSettingsForLaunch,
  type InstallationSettingsAdmission,
  type InstallationSettingsReader,
} from "../../execution-installation/settings/admission.js";
import {
  captureSkillPolicy,
  type InstallationSkillScope,
} from "../../orchestration-skills/internal/policy.js";
import {
  refreshSkillSnapshot,
  shippedSkillHashes,
  type SkillRefresher,
} from "../../orchestration-skills/internal/refresh.js";
import type { InstallationProjectPolicy } from "@getpaseo/protocol/installation-settings";
import {
  profilePolicyIdentity,
  resolveProviderType,
} from "@getpaseo/protocol/provider-preferences";
import { setAgentGoalWithContext } from "../agent-goal.js";
import type { FinishSubscriptions } from "../finish-subscriptions/index.js";
import type { AgentPromptSource } from "../agent-messages/index.js";
import type { CrossProviderRescueContext } from "../profile-switch/cross-provider.js";
import {
  featureRefusalMessage,
  keepSupportedSettings,
  modeRefusalMessage,
  profileFeaturesNotKept,
  type FittedFeatures,
  type SettingNotKept,
  type ThreadSwitchSettings,
} from "../profile-switch/supported-settings.js";
import type { Logger } from "pino";

import type { TerminalManager } from "../../../terminal/terminal-manager.js";
import type { CreatePaseoWorktreeInput } from "../../paseo-worktree-service.js";
import { expandUserPath, resolvePathFromBase } from "../../path-utils.js";
import { toWorktreeRequestError } from "../../worktree-errors.js";
import type {
  CreatePaseoWorktreeWorkflowFn,
  CreatePaseoWorktreeWorkflowResult,
} from "../../worktree-session.js";
import type { AgentAttachment, FirstAgentContext } from "../../messages.js";
import {
  ProfileSwitchError,
  WorkerLaunchRefusal,
  type AgentManager,
  type CreateAgentOptions,
  type ManagedAgent,
} from "../agent-manager.js";
import type {
  AgentFeature,
  AgentPromptInput,
  AgentRunOptions,
  AgentSessionConfig,
  DraftSkillCatalog,
} from "../agent-sdk-types.js";
import type { AgentStorage, WorkerGovernance } from "../agent-storage.js";
import type { AgentOwner } from "../agent-owner.js";
import type { ProviderSnapshotManager } from "../provider-snapshot-manager.js";
import { startCreatedAgentInitialPrompt } from "../agent-prompt.js";
import { resolveCreateAgentTitles } from "../create-agent-title.js";
import { buildAgentPrompt } from "../prompt-attachments.js";
import { normalizeClientMessageId, resolveClientMessageId } from "../../client-message-id.js";
import { resolveRequiredProviderModel, type ResolvedProviderModel } from "../mcp-shared.js";
import { resolveCreateAgentIntent } from "./intent.js";
import {
  launchStageOf,
  logLaunchFailure,
  markLaunchStage,
  noteLaunchFailureStage,
  type LaunchAttempt,
} from "./launch-log.js";
import { savedLabelsForFiling } from "../thread-folder-filing.js";
import { assertProfileEnvironment, ProfileLaunchError, resolveProfileLaunch } from "./profile.js";
import {
  applyProfileNodeSelection,
  profileNodeSelection,
  type ProfileNodeLaunch,
} from "./node-request.js";
import type { ExecutionNodeRegistry } from "../../nodes/registry.js";
import { checkPresetFence } from "../lead-launch/fence.js";
import { launchDelegationOff, linkedWorkers } from "../worker-limit.js";
import {
  holdWorkerSpread,
  placeByHeadroom,
  releaseWorkerSpread,
  spreadWorkerLaunch,
  workerSpreadLedger,
  type WorkerSpread,
  type WorkerSpreadCandidate,
  type WorkerSpreadLedger,
} from "./worker-spread.js";
import {
  LEAD_LAUNCH_ID_LABEL,
  LEAD_LAUNCH_REQUESTED_BY_LABEL,
  launchBinding,
  sameBinding,
  type ConfirmedLeadLaunch,
  type LeadLaunchBinding,
  type LeadLaunchRecord,
} from "../lead-launch/model.js";
import {
  readInstallationProfileConfig,
  type InstallationProfileReader,
} from "../../execution-installation/profiles/admission.js";
import type { AgentProfile, MutableDaemonConfig } from "@getpaseo/protocol/messages";
import { ProviderOverrideSchema } from "@getpaseo/protocol/provider-config";
import type { PersistedWorkspaceRecord } from "../../workspace-registry.js";
import { WorkspaceArchivedError } from "../../workspace-lifecycle/lock.js";

export interface TeamWorkerAccountRequest {
  worker: AgentProfile;
  launchModel?: string;
  supervisorProvider: string;
  requestedProvider?: string;
  avoidProvider?: string;
  settings: MutableDaemonConfig | undefined;
}

export interface TeamWorkerAccountChoice {
  provider: string | null;
  reason: string;
  earliestResetAt: string | null;
  droppedLowProviders?: string[];
  /** Every account the picker assessed; a thread's unlinked worker launch spreads by these. */
  candidates?: readonly WorkerSpreadCandidate[];
}

export interface CreateAgentCommandDependencies {
  pickTeamWorkerAccount?: (input: TeamWorkerAccountRequest) => Promise<TeamWorkerAccountChoice>;
  /** Tests only. The daemon counts placed workers in one shared ledger (worker-spread.ts). */
  workerSpread?: { ledger: WorkerSpreadLedger; now: () => number };
  getAgentProfiles?: () => readonly AgentProfile[];
  getSharedProviderConfig?: () => MutableDaemonConfig;
  /**
   * Account facts for routing a new thread's saved profile: an agent's helper, or a session
   * create that follows its profile (sessionRequest); absent keeps today's launch.
   */
  readProfileRouteFacts?: ReadProfileRouteFacts;
  installationProfileReader?: InstallationProfileReader;
  installationProfilesAdmitted?: boolean;
  installationSettingsReader?: InstallationSettingsReader;
  validateSharedConfiguration?: ProviderSnapshotManager["validateAgentConfiguration"];
  finishSubscriptions?: FinishSubscriptions;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  logger: Logger;
  paseoHome?: string;
  worktreesRoot?: string;
  terminalManager?: TerminalManager | null;
  providerSnapshotManager: Pick<ProviderSnapshotManager, "resolveCreateConfig">;
  createPaseoWorktree?: CreatePaseoWorktreeWorkflowFn;
  // Mints a fresh directory workspace for a cwd and returns its id.
  ensureWorkspaceForCreate?: EnsureWorkspaceForCreate;
  /** Looks up an existing workspace to verify it exists and is not archived before attaching. */
  getWorkspace?: (workspaceId: string) => Promise<PersistedWorkspaceRecord | null>;
  /** This daemon's server ID, so the preset fence can tell a remote parent from a missing one. */
  serverId?: string;
  /** Registered execution Nodes, to pin the ones a launch profile selects. */
  executionNodes?: Pick<ExecutionNodeRegistry, "listNodes">;
}

export type EnsureWorkspaceForCreate = (
  cwd: string,
  firstAgentContext?: FirstAgentContext,
  context?: { callerWorkspaceId?: string; background?: boolean },
) => Promise<string>;

export interface CreateAgentFromSessionInput {
  onCreated?: CreateAgentFromMcpInput["onCreated"];
  kind: "session";
  /**
   * A brand-new thread the owner starts from the app (session.ts isOwnerAppNewThread). It follows
   * its saved profile, and only here does `accountChosenByOwner` count as the owner's pick: that
   * account is the only one tried, and its later turns may go past the plan.
   */
  routeProfile?: boolean;
  /**
   * Set only by session.ts for a create_agent_request: the owner's app, a command-line client, or
   * an agent through a session. A saved profile then picks the account and model by the owner's
   * order (an account the request names is not kept), except for a supervisor's frozen worker and
   * a launch already admitted for quota. Factory and other daemon callers never set it, so they
   * keep their account.
   */
  sessionRequest?: boolean;
  origin?: AgentRunOptions["origin"];
  onAgentReady?: (agent: ManagedAgent) => Promise<void>;
  agentId?: string;
  config: AgentSessionConfig;
  workspaceId: string;
  initialPrompt?: string;
  initialGoal?: import("@getpaseo/protocol/agent-goals").AgentGoalSetInput;
  source?: AgentPromptSource;
  clientMessageId?: string;
  outputSchema?: Record<string, unknown>;
  images?: Array<{ data: string; mimeType: string }>;
  attachments?: AgentAttachment[];
  labels: Record<string, string>;
  env?: Record<string, string>;
  provisionalTitle: string | null;
  firstAgentContext: FirstAgentContext;
  /** Who starts the thread, for its profile's Node selection (applyProfileNodeSelection). */
  nodeLaunch?: {
    explicit: boolean;
    callerAgentId?: string;
    ownerApp: boolean;
    /** The session's principal is the owner (assertMayRequestToolAccess). */
    ownerPrincipal?: boolean;
  };
}

export interface CreateAgentFromMcpInput {
  /** Placement intent for a newly created workspace; never reclassifies a selected workspace. */
  background?: boolean;
  kind: "mcp";
  profileId?: string;
  /** Set only by daemon code: the thread must not start on this account. */
  avoidProvider?: string;
  /**
   * Set only by schedule/service.ts for a run of a schedule that names a saved profile and holds
   * no quota reservation: the profile's order picks the account, and the account the schedule
   * stored is not kept (nobody pressed it for this run). A profile that no longer exists refuses
   * the run.
   */
  scheduledProfile?: boolean;
  provider?: string;
  title: string;
  initialPrompt?: string;
  config?: Partial<AgentSessionConfig>;
  cwd?: string;
  workspaceId?: string;
  thinking?: string;
  features?: Record<string, unknown>;
  labels?: Record<string, string>;
  /** The sidebar folder an agent named; checked by thread-folder-filing.ts. */
  folderId?: string;
  mode?: string;
  unattended?: boolean;
  promptFailure?: CreateAgentPromptFailureMode;
  notifyOnFinish: boolean;
  internal?: boolean;
  detached?: boolean;
  owner?: AgentOwner;
  env?: Record<string, string>;
  onCreated?: (created: {
    agentId: string;
    createdWorktree: CreatePaseoWorktreeWorkflowResult | null;
  }) => void | Promise<void>;
  onWorktreeCreated?: (createdWorktree: CreatePaseoWorktreeWorkflowResult) => void;
  callerAgentId?: string;
  /**
   * Set only by daemon code for an owner-confirmed lead launch (#360); no tool or wire schema
   * carries it. `prepare` resolves the binding the owner will be shown without creating anything.
   * `launch` creates the thread only if the claimed record and the fresh resolution both match.
   */
  leadLaunch?: { phase: "prepare" } | { phase: "launch"; confirmed: ConfirmedLeadLaunch };
  callerContext?: {
    lockedCwd?: string;
    allowCustomCwd?: boolean;
    childAgentDefaultLabels?: Record<string, string>;
  } | null;

  worktree?: {
    worktreeName?: string;
    branchName?: string;
    baseBranch?: string;
    refName?: string;
    action?: "branch-off" | "checkout";
    githubPrNumber?: number;
  };
}

export type CreateAgentCommandInput = (CreateAgentFromSessionInput | CreateAgentFromMcpInput) & {
  /** Internal quota admission constraint, checked after authoritative profile resolution. */
  expectedQuotaModel?: string;
};
export type CreateAgentPromptFailureMode = "throw" | "log" | "return-error";

export interface CreateAgentCommandResult {
  snapshot: ManagedAgent;
  liveSnapshot: ManagedAgent;
  initialPromptStarted: boolean;
  initialPromptError: unknown | null;
  accountChoiceReason?: string;
  accountChoiceCode?: string;
  createdWorktree?: CreatePaseoWorktreeWorkflowResult;
}

export type BoundCreateAgentCommand = (
  input: CreateAgentCommandInput,
) => Promise<CreateAgentCommandResult>;

function requireResolvedWorkspaceId(workspaceId: string | undefined): string {
  if (!workspaceId) {
    throw new Error("createAgentCommand requires a resolved workspaceId");
  }
  return workspaceId;
}

export function formatProviderModel(provider: string, model: string | null | undefined): string {
  if (!model || provider.includes("/")) {
    return provider;
  }
  return `${provider}/${model}`;
}

function resolveProviderModel(providerValue: string): ResolvedProviderModel {
  const providerInput = providerValue.trim();
  if (providerInput.includes("/")) {
    return resolveRequiredProviderModel(providerInput);
  }
  if (!providerInput) {
    throw new Error("provider is required");
  }
  return { provider: providerInput, model: undefined };
}

interface ResolvedCreateAgent {
  /** A session create the saved profile's order placed (followsProfileOrder). */
  followsProfileOrder?: boolean;
  accountChoiceReason?: string;
  accountChoiceCode?: string;
  config: AgentSessionConfig;
  createOptions: CreateAgentOptions;
  prompt?: AgentPromptInput;
  source?: AgentPromptSource;
  runOptions?: AgentRunOptions;
  promptFailure: CreateAgentPromptFailureMode;
  promptLogger?: Logger;
  createdWorktree?: CreatePaseoWorktreeWorkflowResult;
}

/**
 * Carries source settings across an account move and fills omitted settings on a named profile.
 * Cross-family rescue maps the source settings through `profile-switch/cross-provider.ts`.
 * Resolves to true when the thread keeps a model the target does not list.
 */
async function applyProfileSwitchPreservation(input: {
  dependencies: CreateAgentCommandDependencies;
  config: AgentSessionConfig;
  resolved: AgentSessionConfig;
  settings: MutableDaemonConfig | undefined;
  preservation: SwitchPreservation;
  /** Set when account order chose the account: the routed account and model stand. */
  routing?: SwitchRouting;
}): Promise<boolean> {
  const { dependencies, config, resolved, settings, preservation, routing } = input;
  if (!routing && resolved.provider !== config.provider)
    throw new Error("The selected profile belongs to a different target account.");
  const rescueContext: CrossProviderRescueContext = {
    ...preservation.rescueContext,
    sourceModel: preservation.sourceModel,
    sharedProviders: preservation.rescueContext?.sharedProviders ?? settings?.providers,
  };
  const sourceFamily = dependencies.agentManager.resolveStoredProviderFamily(
    preservation.sourceProvider,
    rescueContext,
  );
  const targetFamily = dependencies.agentManager.resolveStoredProviderFamily(resolved.provider, {
    sharedProviders: rescueContext.sharedProviders,
  });
  const isSameFamily =
    preservation.sourceProvider === resolved.provider ||
    Boolean(sourceFamily && sourceFamily === targetFamily);
  carryProviderOptions(resolved, preservation, isSameFamily);
  refusePlanModeAcrossFamilies(preservation, isSameFamily);
  if (preservation.keepOffered)
    return keepOfferedSettings(dependencies, resolved, {
      thread: preservation.keepOffered,
      preservation,
      isSameFamily,
    });
  if (isSameFamily) {
    const namedProfile = Boolean(config.profileId && !preservation.frozenWorker);
    // The named profile's resolved model already includes the selected route.
    const requestedModel = routing || namedProfile ? undefined : config.model;
    resolved.model = requestedModel ?? resolved.model ?? preservation.sourceModel ?? undefined;
    if (!resolved.model) {
      throw new ProfileSwitchError(
        "Cannot establish the source model. Load the source thread to record its runtime model, or select an explicit model or a profile with a model before switching accounts.",
        "incompatible-target",
      );
    }
    const kept = namedProfile
      ? await applyNamedProfileSettings(dependencies, resolved, preservation)
      : await applyAccountMoveSettings(dependencies, resolved, preservation);
    return dependencies.agentManager.validateProfileSwitchSettings(
      preservation.sourceProvider,
      kept,
      resolved,
      undefined,
      rescueContext,
    );
  }
  // An ordinary owner switch to a named profile takes the routed line's settings.
  // An explained rescue still has to map the source settings across providers.
  if (routing?.allowFamilyChange) return false;
  await applyCrossProviderRescue({ dependencies, config, resolved, preservation, rescueContext });
  return false;
}

/**
 * A thread's provider options hold its own sandbox and tool limits, so they follow it to any
 * account of its provider family, which reads them the same way. A session that cannot start
 * with them fails the switch; the mode is never kept without them.
 */
function carryProviderOptions(
  resolved: AgentSessionConfig,
  preservation: SwitchPreservation,
  isSameFamily: boolean,
): void {
  if (!isSameFamily || !preservation.sourceProviderOptions) return;
  resolved.providerOptions = structuredClone(preservation.sourceProviderOptions);
}

/**
 * Plan mode keeps a thread from acting and no other provider family has it, so no route takes a
 * thread with it on to another family: not the owner's own move, nor a routed profile.
 */
function refusePlanModeAcrossFamilies(
  preservation: SwitchPreservation,
  isSameFamily: boolean,
): void {
  if (isSameFamily || preservation.settings.featureValues?.plan_mode !== true) return;
  throw new ProfileSwitchError(
    featureRefusalMessage({ id: "plan_mode", label: "Plan mode", value: true, why: "restricts" }),
    "incompatible-target",
  );
}

/** Refuses the move over a feature that may not be dropped; otherwise reports what was not kept. */
function settleUnkeptFeatures(
  preservation: SwitchPreservation,
  outcome: Pick<FittedFeatures, "notKept" | "refusal">,
): void {
  if (outcome.refusal)
    throw new ProfileSwitchError(featureRefusalMessage(outcome.refusal), "incompatible-target");
  preservation.report(outcome.notKept);
}

/**
 * The owner's plain account move. It never keeps an unlisted model: it runs the model the request
 * or the account names.
 */
async function keepOfferedSettings(
  dependencies: CreateAgentCommandDependencies,
  resolved: AgentSessionConfig,
  move: { thread: ThreadSwitchSettings; preservation: SwitchPreservation; isSameFamily: boolean },
): Promise<false> {
  const { thread, preservation, isSameFamily } = move;
  // Another provider family names its modes and features differently, so its defaults apply.
  // Those can write, so a thread held to a read-only mode does not go there.
  if (!isSameFamily && thread.modeMustStay && thread.modeId)
    throw new ProfileSwitchError(
      modeRefusalMessage(thread.modeLabel ?? thread.modeId),
      "incompatible-target",
    );
  if (!isSameFamily) return false;
  const offer = await dependencies.agentManager.readSwitchTargetOffer(resolved);
  const kept = keepSupportedSettings(thread, resolved.thinkingOptionId, offer);
  if (kept.refusedMode)
    throw new ProfileSwitchError(modeRefusalMessage(kept.refusedMode), "incompatible-target");
  settleUnkeptFeatures(preservation, kept);
  Object.assign(resolved, kept.settings);
  return false;
}

/** A named profile's settings, the thread's where the profile sets none; see the rule below. */
async function applyNamedProfileSettings(
  dependencies: CreateAgentCommandDependencies,
  resolved: AgentSessionConfig,
  preservation: SwitchPreservation,
): Promise<SwitchPreservation["settings"] & { fromNamedProfile: true }> {
  Object.assign(resolved, namedProfileSwitchSettings(preservation.settings, resolved));
  const featureValues = await dependencies.agentManager.resolveSameFamilyProfileSwitchFeatures(
    resolved,
    preservation.settings.featureValues,
  );
  settleUnkeptFeatures(
    preservation,
    profileFeaturesNotKept({
      thread: preservation.settings.featureValues,
      sourceFeatures: preservation.sourceFeatures,
      resolved: featureValues,
      setByProfile: resolved.profileLaunch?.profile.featureValues ?? {},
      strict: preservation.strictFeatures,
    }),
  );
  resolved.featureValues = featureValues;
  return {
    modeId: resolved.modeId,
    thinkingOptionId: resolved.thinkingOptionId,
    featureValues,
    fromNamedProfile: true,
  };
}

/**
 * An explained or automatic move keeps the thread's mode and thinking level exactly and fits its
 * features to the target. The fitted values are written back onto the command's own settings
 * object, because the later rechecks compare the target against it.
 */
async function applyAccountMoveSettings(
  dependencies: CreateAgentCommandDependencies,
  resolved: AgentSessionConfig,
  preservation: SwitchPreservation,
): Promise<SwitchPreservation["settings"]> {
  const fitted = await dependencies.agentManager.reconcileAccountMoveFeatures(
    { ...resolved, modeId: preservation.settings.modeId },
    preservation.settings.featureValues,
    { strict: preservation.strictFeatures, sourceFeatures: preservation.sourceFeatures },
  );
  preservation.settings.featureValues = fitted.featureValues;
  preservation.report(fitted.notKept);
  Object.assign(resolved, structuredClone(preservation.settings));
  return preservation.settings;
}

async function applyCrossProviderRescue(input: {
  dependencies: CreateAgentCommandDependencies;
  config: AgentSessionConfig;
  resolved: AgentSessionConfig;
  preservation: SwitchPreservation;
  rescueContext: CrossProviderRescueContext;
}): Promise<void> {
  const { dependencies, config, resolved, preservation, rescueContext } = input;
  const targetProfileModeId = resolved.modeId;
  const targetProfileThinkingOptionId = config.thinkingOptionId ?? resolved.thinkingOptionId;
  const targetProfileFeatureValues = resolved.featureValues;
  resolved.model = config.model ?? resolved.model;
  const mapped = await dependencies.agentManager.resolveCrossProviderRescueSettings({
    sourceProvider: preservation.sourceProvider,
    preserved: preservation.settings,
    target: resolved,
    targetProfileModeId,
    targetProfileThinkingOptionId,
    targetProfileFeatureValues,
    rescueContext,
  });
  resolved.modeId = mapped.modeId;
  resolved.thinkingOptionId = mapped.thinkingOptionId;
  resolved.featureValues = mapped.featureValues;
}

/** Resolves a profile switch target through the same admission as a new task. */
export async function resolveProfileSwitchConfig(
  dependencies: CreateAgentCommandDependencies,
  config: AgentSessionConfig,
  preservation?: SwitchPreservation,
  routing?: SwitchRouting,
  admitTarget?: (config: AgentSessionConfig) => Promise<void>,
): Promise<AgentSessionConfig> {
  const bindings = observeLaunchBindings(dependencies);
  dependencies = await admitProfileDependencies(bindings.dependencies, config.profileId);
  const settings = dependencies.getSharedProviderConfig?.();
  const frozen = preservation?.frozenWorker;
  if (routing && frozen)
    throw new ProfileSwitchError(
      "A frozen worker keeps its account selection.",
      "incompatible-target",
    );
  let resolved: AgentSessionConfig;
  if (frozen) {
    const { profileId: _, ...base } = config;
    assertProfileEnvironment(
      frozen.profile,
      settings?.sharedProviderPreferences?.installation?.environment,
    );
    resolved = {
      ...base,
      profileLaunch: { ...frozen, profile: { ...frozen.profile, provider: config.provider } },
    };
  } else {
    resolved = resolveProfileLaunch(
      config,
      dependencies.getAgentProfiles?.() ?? [],
      Date.now(),
      settings,
      undefined,
      {
        installationProfilesAdmitted: dependencies.installationProfilesAdmitted,
        deferLineCheck: routing !== undefined,
      },
    );
    if (routing)
      resolved = await routeSwitchProfile({ dependencies, config, resolved, settings, routing });
    // A switch keeps the thread's Nodes and never applies the target profile's selection; a
    // chat-only target only narrows: tools off, and the switch command clears the Nodes.
    if (profileNodeSelection(resolved.profileLaunch?.profile)?.kind === "chat-only")
      resolved.toolAccess = "none";
  }
  // Profile defaults must not replace the source settings before validation or policy capture.
  const keptModel =
    preservation !== undefined &&
    (await applyProfileSwitchPreservation({
      dependencies,
      config,
      resolved,
      settings,
      preservation,
      routing,
    }));
  const created = await dependencies.providerSnapshotManager.resolveCreateConfig({
    cwd: resolved.cwd,
    provider: resolved.provider,
    requestedMode: resolved.modeId,
    featureValues: resolved.featureValues,
    parent: null,
    unattended: false,
  });
  const sessionConfig: AgentSessionConfig = {
    ...resolved,
    modeId: created.modeId,
    featureValues: created.featureValues,
  };
  await validateSharedLaunch(dependencies, sessionConfig, keptModel);
  // Check switch admission (including access ceiling) before captureLaunchPolicy can spawn a
  // draft skill-catalog session on the target provider.
  await admitTarget?.(sessionConfig);
  await captureLaunchPolicy(dependencies, sessionConfig, { requestedProfileId: config.profileId });
  bindings.assertCurrent();
  return sessionConfig;
}

interface SwitchRouting {
  sourceProvider: string;
  accountChosenByOwner: boolean;
  allowFamilyChange: boolean;
}

export interface SwitchPreservation {
  sourceProvider: AgentSessionConfig["provider"];
  sourceModel?: string | null;
  settings: Pick<AgentSessionConfig, "modeId" | "thinkingOptionId" | "featureValues">;
  /** The source account's feature definitions: their names, and which choice is the default. */
  sourceFeatures: readonly AgentFeature[];
  /** The thread's own sandbox and tool limits; see carryProviderOptions. */
  sourceProviderOptions?: AgentSessionConfig["providerOptions"];
  /** Refuse, instead of dropping, a feature that is on and that the target does not offer. */
  strictFeatures?: boolean;
  frozenWorker?: AgentSessionConfig["profileLaunch"];
  rescueContext?: CrossProviderRescueContext;
  /** Receives the settings the target account could not keep, for the switch marker. */
  report: (notKept: SettingNotKept[]) => void;
  /**
   * Set for the owner's plain account move, to the thread's own settings. Such a move is never
   * refused over a permission mode or thinking level: the thread keeps each setting the target
   * offers, and the rest are reported.
   */
  keepOffered?: ThreadSwitchSettings;
}

async function routeSwitchProfile(input: {
  dependencies: CreateAgentCommandDependencies;
  config: AgentSessionConfig;
  resolved: AgentSessionConfig;
  settings: MutableDaemonConfig | undefined;
  routing: SwitchRouting;
}): Promise<AgentSessionConfig> {
  const { dependencies, config, settings, routing } = input;
  let resolved = input.resolved;
  const readRouteFacts = dependencies.readProfileRouteFacts;
  const providers = settings?.providers ?? {};
  const sourceType = resolveProviderType(routing.sourceProvider, providers);
  if (
    !readRouteFacts ||
    !config.profileId ||
    (!routing.allowFamilyChange && sourceType !== resolveProviderType(config.provider, providers))
  ) {
    throw new ProfileSwitchError(
      "Choose an account from the thread's provider to route this profile.",
      "incompatible-target",
    );
  }

  resolved = await routeNewThreadProfile({
    config: {
      profileId: config.profileId,
      provider: config.provider,
      accountChosenByOwner: routing.accountChosenByOwner,
    },
    built: resolved,
    settings,
    readFacts: async (request) => {
      const facts = await readRouteFacts(request);
      return routing.allowFamilyChange
        ? facts
        : {
            ...facts,
            accounts: facts.accounts.filter((account) => account.providerType === sourceType),
          };
    },
    readExclusions: (cwd) =>
      readProjectExclusions(settings, dependencies.installationSettingsReader, cwd),
    logger: dependencies.logger,
  });
  if (
    !routing.allowFamilyChange &&
    resolveProviderType(resolved.provider, providers) !== sourceType
  ) {
    throw new ProfileSwitchError(
      "The routed account uses a different provider.",
      "incompatible-target",
    );
  }
  return resolved;
}

/**
 * A thread put on a named saved profile of its own provider family runs with that profile's
 * settings: its permission mode and effort (features: resolveSameFamilyProfileSwitchFeatures).
 * Where the profile leaves one unset, the thread keeps its own. So such a switch may widen or
 * narrow; the access ceiling still judges the result (profile-switch/command.ts). The only copy
 * of this rule: the switch command reads the settings this produces.
 */
export function namedProfileSwitchSettings(
  thread: Pick<AgentSessionConfig, "modeId" | "thinkingOptionId">,
  profile: Pick<AgentSessionConfig, "modeId" | "thinkingOptionId">,
): Pick<AgentSessionConfig, "modeId" | "thinkingOptionId"> {
  return {
    modeId: profile.modeId ?? thread.modeId,
    thinkingOptionId: profile.thinkingOptionId ?? thread.thinkingOptionId,
  };
}

async function validateSharedLaunch(
  dependencies: CreateAgentCommandDependencies,
  config: AgentSessionConfig,
  /** The switch check let the thread keep a model, and its level, that no account lists. */
  keptModel = false,
): Promise<void> {
  if (config.profileLaunch?.configurationRevision === undefined) return;
  if (!dependencies.validateSharedConfiguration)
    throw new Error("Shared configuration validation is unavailable.");
  const issues = (await dependencies.validateSharedConfiguration(config)).filter(
    ({ path }) => !keptModel || (path[0] !== "model" && path[0] !== "thinkingOptionId"),
  );
  if (issues.length) throw new Error(issues.map((issue) => issue.message).join(" "));
}

async function admitProfileDependencies(
  dependencies: CreateAgentCommandDependencies,
  profileId: string | undefined,
  /** The launch uses the owner's default profile, so it reads the admitted settings too. */
  defaultProfile = false,
): Promise<CreateAgentCommandDependencies> {
  if ((profileId || defaultProfile) && dependencies.getSharedProviderConfig) {
    const local = dependencies.getSharedProviderConfig();
    const settings = await readInstallationProfileConfig(
      local,
      dependencies.installationProfileReader,
    );
    const installationProfilesAdmitted = Boolean(
      local.sharedProviderPreferences?.installation &&
      settings.sharedProviderPreferences?.installation,
    );
    dependencies = {
      ...dependencies,
      installationProfilesAdmitted,
      getSharedProviderConfig: () => settings,
    };
  }
  return dependencies;
}

function observeLaunchBindings(dependencies: CreateAgentCommandDependencies) {
  const readLocalConfig = dependencies.getSharedProviderConfig;
  let admittedLocalConfig: MutableDaemonConfig | undefined;
  if (readLocalConfig) {
    dependencies = {
      ...dependencies,
      getSharedProviderConfig: () => {
        const current = readLocalConfig();
        admittedLocalConfig ??= current;
        return current;
      },
    };
  }
  return {
    dependencies,
    assertCurrent() {
      if (
        admittedLocalConfig?.sharedProviderPreferences?.installation &&
        readLocalConfig?.() !== admittedLocalConfig
      ) {
        throw new Error(
          "Local account or settings bindings changed during launch. Retry with the current configuration.",
        );
      }
    },
  };
}

export async function createAgentCommand(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentCommandInput,
): Promise<CreateAgentCommandResult> {
  return createAndStartAgent(dependencies, input).catch((error: unknown) => {
    logLaunchFailure(dependencies.logger, launchAttempt(input), error);
    throw error;
  });
}

function mcpLaunchPath(input: CreateAgentFromMcpInput): LaunchAttempt["path"] {
  if (input.leadLaunch)
    return input.leadLaunch.phase === "prepare" ? "request_lead_launch" : "lead_launch";
  return input.scheduledProfile ? "schedule" : "create_agent";
}

/** Who asked for what, for the launch log. Never the prompt or title. */
function launchAttempt(input: CreateAgentCommandInput): LaunchAttempt {
  const stage = launchStageOf(input);
  if (input.kind === "session")
    return {
      path: "session",
      callerAgentId: input.nodeLaunch?.callerAgentId,
      profileId: input.config.profileId,
      provider: input.config.provider,
      stage,
    };
  return {
    path: mcpLaunchPath(input),
    callerAgentId: input.callerAgentId,
    profileId: input.profileId,
    provider: input.provider,
    stage,
  };
}

async function createAndStartAgent(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentCommandInput,
): Promise<CreateAgentCommandResult> {
  const admitted = await admitAndCreateAgent(dependencies, input).catch((error: unknown) => {
    logRefusedWorkerLaunch(dependencies, input, error);
    // No thread was registered: an account reserved for this worker is free again.
    releaseWorkerSpread(input);
    throw error;
  });
  const { resolved, snapshot } = admitted;
  dependencies = admitted.dependencies;
  await input.onCreated?.({
    agentId: snapshot.id,
    createdWorktree: resolved.createdWorktree ?? null,
  });

  if (input.kind === "mcp") resolved.createdWorktree?.startSetup?.();
  if (resolved.accountChoiceReason) {
    await dependencies.agentManager
      .appendTimelineItem(snapshot.id, {
        type: "notification",
        level: "info",
        message: `Worker account ${snapshot.provider}. ${resolved.accountChoiceReason}`,
      })
      .catch((error: unknown) => {
        dependencies.logger.warn(
          { err: error, agentId: snapshot.id },
          "Could not record worker account choice",
        );
      });
  }

  if (input.kind === "session") await input.onAgentReady?.(snapshot);

  let liveSnapshot = snapshot;
  let initialPromptStarted = false;
  let initialPromptError: unknown | null = null;
  const notificationRequest = initialPromptNotificationRequest(input, resolved, snapshot);
  const notification = notificationRequest
    ? await requireFinishSubscriptions(dependencies).register(notificationRequest, true)
    : undefined;

  if (input.kind === "session" && input.initialGoal) {
    liveSnapshot = await startInitialGoal(dependencies, input, resolved, snapshot);
    initialPromptStarted = true;
  } else if (resolved.prompt !== undefined) {
    const sendResult = await sendInitialPrompt(dependencies, resolved, snapshot).catch(
      async (error) => {
        await notification?.reject();
        throw error;
      },
    );
    notification?.accept();
    initialPromptStarted = sendResult.started;
    liveSnapshot = sendResult.liveSnapshot;
    initialPromptError = sendResult.error ?? null;
  }

  return {
    snapshot,
    liveSnapshot,
    initialPromptStarted,
    initialPromptError,
    ...(resolved.accountChoiceReason ? { accountChoiceReason: resolved.accountChoiceReason } : {}),
    ...(resolved.accountChoiceCode ? { accountChoiceCode: resolved.accountChoiceCode } : {}),
    ...(resolved.createdWorktree ? { createdWorktree: resolved.createdWorktree } : {}),
  };
}

/** Everything that can refuse a launch: admission, preset resolution, policy and registration. */
async function admitAndCreateAgent(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentCommandInput,
) {
  const admitted = await admitLaunch(dependencies, input);
  const { resolved, nodeLaunch } = admitted;
  dependencies = admitted.dependencies;
  markLaunchStage(input, "register");
  const snapshot = await dependencies.agentManager.createAgent(
    resolved.config,
    input.kind === "session" ? input.agentId : undefined,
    // The caller bounded these Nodes; registration checks it again (detached and lead launches).
    // A thread that starts with no Nodes has nothing to narrow.
    nodeLaunch.caller && resolved.config.attachedNodeIds?.length
      ? { ...resolved.createOptions, launchCallerAgentId: nodeLaunch.caller.id }
      : resolved.createOptions,
  );
  return finishAdmittedCreate(dependencies, input, resolved, snapshot);
}

/**
 * What the launch check leaves out. Kept beside `admitLaunch`, which is everything it covers.
 */
export const LAUNCH_CHECK_NEVER_COVERED: readonly string[] = [
  "Creating a new workspace or worktree: the check uses the caller's own workspace.",
  "A worker sent to another Host with serverId.",
];
export const LAUNCH_CHECK_NOT_COVERED: readonly string[] = [
  "Registering the thread and starting the provider's process, including the second Node check made at registration.",
  "The first prompt, so a quota or sign-in refusal on the first turn.",
  ...LAUNCH_CHECK_NEVER_COVERED,
];

/**
 * Runs a thread's launch through every refusal short of registering it: the preset fence,
 * profile admission and resolution, shared validation, policy, quota reserve, sign-in, and Node
 * selection and pinning. Throws what the launch would throw, with its stage noted on the error.
 * Creates no thread, workspace or worktree, so it needs an existing workspace, like a lead
 * preview. Policy capture may open a provider's draft session to read its skills, as a launch does.
 */
export async function checkAgentLaunch(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentFromMcpInput,
): Promise<void> {
  try {
    if (!input.workspaceId || input.worktree)
      throw new Error("A launch check needs an existing workspace and no new worktree.");
    await admitLaunch(dependencies, input);
  } catch (error) {
    noteLaunchFailureStage(error, launchStageOf(input));
    throw error;
  } finally {
    // A check starts nothing, so it must not count against an account.
    releaseWorkerSpread(input);
  }
}

/** Every refusal before registration, shared by a real launch and the launch check. */
async function admitLaunch(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentCommandInput,
) {
  if (input.kind === "mcp" && input.leadLaunch?.phase === "prepare")
    throw new Error("A lead launch preview never creates a thread.");
  markLaunchStage(input, "fence");
  await fenceInheritedWorkerLaunch(dependencies, input);
  const admitted = await admitAgent(dependencies, input);
  if (input.kind === "mcp" && input.leadLaunch?.phase === "launch") {
    markLaunchStage(input, "lead-confirmation");
    await assertConfirmedLeadLaunch(
      admitted.dependencies,
      input,
      input.leadLaunch.confirmed,
      admitted.resolved,
    );
  }
  const { resolved } = admitted;
  dependencies = admitted.dependencies;
  const nodeLaunch = profileNodeLaunch(dependencies, input);
  markLaunchStage(input, "nodes");
  resolved.config = await applyProfileNodeSelection({
    config: resolved.config,
    launch: nodeLaunch,
    registry: dependencies.executionNodes,
    logger: dependencies.logger,
  });
  return { dependencies, resolved, nodeLaunch };
}

function finishAdmittedCreate(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentCommandInput,
  resolved: ResolvedCreateAgent,
  snapshot: ManagedAgent,
) {
  // The owner pressed this account for the new thread in his own app: its later turns may go past
  // the plan on readable paid usage under every "When a plan runs out" setting
  // (account-quota-gate.ts). Only the owner app's new thread counts (routeProfile, set by
  // session.ts isOwnerAppNewThread): any session client can send accountChosenByOwner, and from a
  // command-line client, an agent (callerAgentId) or a schedule it must unlock nothing.
  if (
    input.kind === "session" &&
    ownerPickedAccount(input) &&
    snapshot.provider === input.config.provider
  )
    dependencies.agentManager.markAccountChosenByOwner(snapshot.id, snapshot.provider);
  // The profile route placed this new thread (nobody picked its account): if that account
  // refuses its first turn for quota before any work, the route is asked again
  // (account-order/refused-launch.ts). A manager that cannot remember it creates as before.
  if (
    input.kind === "session" &&
    resolved.followsProfileOrder === true &&
    input.config.profileId &&
    !ownerPickedAccount(input)
  )
    dependencies.agentManager.markProfileRoutedLaunch?.(snapshot.id, {
      profileId: input.config.profileId,
      provider: snapshot.provider,
    });
  markLaunchStage(input, "start");
  return { dependencies, resolved, snapshot };
}

function profileNodeLaunch(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentCommandInput,
): ProfileNodeLaunch {
  const callerAgentId =
    input.kind === "session" ? input.nodeLaunch?.callerAgentId : input.callerAgentId;
  // A caller that is not loaded holds no Nodes the profile could be cut to.
  const caller = callerAgentId
    ? { id: callerAgentId, config: dependencies.agentManager.getAgent(callerAgentId)?.config ?? {} }
    : null;
  return {
    explicit:
      input.kind === "session"
        ? input.nodeLaunch?.explicit === true
        : input.config?.attachedNodeIds !== undefined,
    caller,
    ownerApp: input.kind === "session" && !callerAgentId && input.nodeLaunch?.ownerApp === true,
    mayStartWithoutTools:
      caller !== null || input.kind !== "session" || input.nodeLaunch?.ownerPrincipal === true,
  };
}

/** The input both the preview and the launch of a confirmed lead resolve, so their bindings agree. */
export function leadLaunchCreateInput(params: {
  callerAgentId: string;
  launchId: string;
  profileId: string;
  provider: string;
  title: string;
  initialPrompt: string;
  cwd: string;
  workspaceId: string;
  leadLaunch: NonNullable<CreateAgentFromMcpInput["leadLaunch"]>;
}): CreateAgentFromMcpInput {
  return {
    kind: "mcp",
    profileId: params.profileId,
    provider: params.provider,
    title: params.title,
    initialPrompt: params.initialPrompt,
    cwd: params.cwd,
    workspaceId: params.workspaceId,
    // A lead is a peer, not the coordinator's worker. The labels keep its provenance.
    detached: true,
    labels: {
      [LEAD_LAUNCH_REQUESTED_BY_LABEL]: params.callerAgentId,
      [LEAD_LAUNCH_ID_LABEL]: params.launchId,
    },
    notifyOnFinish: false,
    promptFailure: "log",
    callerAgentId: params.callerAgentId,
    leadLaunch: params.leadLaunch,
  };
}

/** Starts a launch the owner confirmed. The create path re-checks the record and binding. */
export async function startConfirmedLeadLaunch(
  dependencies: CreateAgentCommandDependencies,
  confirmed: ConfirmedLeadLaunch,
  record: LeadLaunchRecord,
): Promise<{ agentId: string }> {
  const { binding } = confirmed.option;
  const created = await createAgentCommand(
    dependencies,
    leadLaunchCreateInput({
      callerAgentId: confirmed.callerAgentId,
      launchId: confirmed.launchId,
      profileId: confirmed.option.profileId,
      provider: binding.provider,
      title: record.title,
      initialPrompt: record.initialPrompt,
      cwd: binding.cwd,
      workspaceId: binding.workspaceId,
      leadLaunch: { phase: "launch", confirmed },
    }),
  );
  return { agentId: created.snapshot.id };
}

/**
 * Resolves and admits a lead launch exactly as the confirmed launch will, and returns its binding
 * without creating a thread or workspace. Refusals surface now, before the owner is asked.
 */
export async function prepareLeadLaunch(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentFromMcpInput,
): Promise<LeadLaunchBinding> {
  if (input.leadLaunch?.phase !== "prepare" || !input.workspaceId || input.worktree)
    throw new Error("A lead launch preview needs an existing workspace and no new worktree.");
  // A preview starts nothing, so it must not count against an account.
  const { resolved } = await admitAgent(dependencies, input)
    .catch((error: unknown) => {
      // Alternatives are probed and dropped silently; the tool logs the one it reports.
      noteLaunchFailureStage(error, launchStageOf(input));
      throw error;
    })
    .finally(() => releaseWorkerSpread(input));
  return resolvedBinding(input, resolved);
}

function resolvedBinding(input: CreateAgentFromMcpInput, resolved: ResolvedCreateAgent) {
  return launchBinding({
    config: resolved.config,
    workspaceId: requireResolvedWorkspaceId(resolved.createOptions.workspaceId),
    prompt: input.initialPrompt ?? "",
  });
}

/**
 * The gate for a confirmed launch, checked on the create path itself: the stored record must be
 * claimed for this exact option by the owner's answer, and the launch must resolve to the same
 * binding the owner saw. A preset, account or setting that changed since then refuses the launch.
 */
async function assertConfirmedLeadLaunch(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentFromMcpInput,
  confirmed: ConfirmedLeadLaunch,
  resolved: ResolvedCreateAgent,
): Promise<void> {
  if (input.callerAgentId !== confirmed.callerAgentId)
    throw new WorkerLaunchRefusal("The confirmed launch belongs to another thread.", "lead-caller");
  const record = await dependencies.agentManager.readLeadLaunch(
    confirmed.callerAgentId,
    confirmed.launchId,
  );
  const stored = record?.options.find((option) => option.optionId === confirmed.option.optionId);
  if (
    !record ||
    record.status !== "starting" ||
    record.chosenOptionId !== confirmed.option.optionId ||
    !record.approvedBy ||
    !stored ||
    !sameBinding(stored.binding, confirmed.option.binding)
  )
    throw new WorkerLaunchRefusal(
      "This launch has not been confirmed by the owner.",
      "lead-unconfirmed",
    );
  if (!sameBinding(resolvedBinding(input, resolved), stored.binding))
    throw new WorkerLaunchRefusal(
      "The preset or its settings changed after the owner confirmed this launch, so nothing was started. Ask again with request_lead_launch.",
      "lead-binding-changed",
    );
}

/**
 * A caller beneath a supervisor with a worker preset has no worker preset of its own, so the
 * refusal in resolveMcpProfileInput does not reach it. The preset fence reports it instead
 * (#360, log-only until slice C). The supervisor's own launches are refused there and skipped here.
 */
async function fenceInheritedWorkerLaunch(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentCommandInput,
): Promise<void> {
  if (input.kind !== "mcp" || !input.callerAgentId || input.leadLaunch) return;
  await checkPresetFence(
    {
      logger: dependencies.logger,
      getAgent: (id) => dependencies.agentManager.getAgent(id),
      directLegacyPresetCheck: true,
      getCached: (id) => dependencies.agentStorage.getLoadedRecord?.(id),
      getStored: (id) => dependencies.agentStorage.get(id),
      serverId: dependencies.serverId,
    },
    "create_agent",
    input.callerAgentId,
    { kind: "launch", profileId: input.profileId ?? null, detached: input.detached ?? false },
  );
}

const SIGNED_OUT_LAUNCH_MESSAGE =
  "This account is signed out, so nothing can start on it. Use another account, or ask the owner to sign it in again.";

/**
 * An agent that names neither a profile nor a provider launches on the owner's default profile,
 * read from the same admitted settings as a named profile (one read for the whole launch).
 */
function launchesOnDefaultProfile(input: CreateAgentFromMcpInput): boolean {
  return Boolean(input.callerAgentId && !input.provider && !input.profileId);
}

/** Admission, preset resolution and policy, without registering the agent. */
async function admitAgent(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentCommandInput,
) {
  const bindings = observeLaunchBindings(dependencies);
  markLaunchStage(input, "profile-admission");
  dependencies = await admitProfileDependencies(
    bindings.dependencies,
    input.kind === "session" ? input.config.profileId : input.profileId,
    input.kind !== "session" && launchesOnDefaultProfile(input),
  );
  markLaunchStage(input, "resolve");
  const resolved =
    input.kind === "session"
      ? await resolveSessionCreateAgent(dependencies, input)
      : await resolveMcpCreateAgent(dependencies, input);

  markLaunchStage(input, "validate");
  if (input.expectedQuotaModel && resolved.config.model !== input.expectedQuotaModel)
    throw new Error("The launch model changed after quota selection. Select the account again.");
  await validateSharedLaunch(dependencies, resolved.config);
  markLaunchStage(input, "policy");
  await captureLaunchPolicy(dependencies, resolved.config, {
    requestedProfileId: input.kind === "session" ? input.config.profileId : input.profileId,
  });

  markLaunchStage(input, "reserve");
  if (resolved.config.quotaReserve) {
    await dependencies.agentManager.checkQuotaReserveLaunch(resolved.config);
  }
  // A thread an agent or the daemon starts on a signed-out account would fail its first turn.
  // The owner's own new thread is not refused: they see the reconnect notice, and may be testing
  // the sign-in.
  markLaunchStage(input, "sign-in");
  const startedForOwner = input.kind === "session" && input.origin !== "agent";
  if (!startedForOwner && dependencies.agentManager.isAccountSignedOut(resolved.config.provider))
    throw new WorkerLaunchRefusal(SIGNED_OUT_LAUNCH_MESSAGE, "signed-out");

  markLaunchStage(input, "bindings");
  bindings.assertCurrent();
  return { dependencies, resolved };
}

const LOG_STRING_LIMIT = 200;

function boundLogValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return value.slice(0, LOG_STRING_LIMIT);
  if (value === null || typeof value !== "object") return value;
  if (depth > 1) return "[omitted]";
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, boundLogValue(entry, depth + 1)]),
  );
}

/**
 * Records a refusal without ever replacing it: strings are cut to a fixed length and a failing
 * logger is ignored. Callers pass codes, never error messages, which can carry paths or URLs.
 */
export function logRefusal(logger: Logger, message: string, fields: Record<string, unknown>): void {
  try {
    logger.warn(boundLogValue(fields), message);
  } catch {
    // The caller's own error matters more than this record.
  }
}

/** A refusal's loggable code; null for any other failure. */
function workerRefusalCode(error: unknown): string | null {
  if (error instanceof WorkerLaunchRefusal || error instanceof ProfileLaunchError) {
    return error.code;
  }
  return null;
}

/** A supervisor only sees the refusal text; the log keeps who asked for what. */
function logRefusedWorkerLaunch(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentCommandInput,
  error: unknown,
): void {
  const code = workerRefusalCode(error);
  // Other failures, such as a provider that will not start, are reported where they occur.
  if (!code || input.kind !== "mcp" || !input.callerAgentId) return;
  try {
    const caller = dependencies.agentManager.getAgent(input.callerAgentId);
    const launch = caller?.config.profileLaunch;
    const worker =
      launch?.workers?.find((member) => member.id === input.profileId) ?? launch?.worker;
    if (!caller || !worker) return;
    logRefusal(dependencies.logger, "Managed worker launch refused", {
      callerAgentId: caller.id,
      callerProvider: caller.provider,
      requestedProvider: input.provider,
      requestedProfileId: input.profileId ?? null,
      workerProfileId: worker.id,
      workerProvider: worker.provider,
      refusalCode: code,
    });
  } catch {
    // Never let the record replace the refusal.
  }
}

function initialPromptNotificationRequest(
  input: CreateAgentCommandInput,
  resolved: ResolvedCreateAgent,
  snapshot: ManagedAgent,
) {
  return input.kind === "mcp" &&
    input.notifyOnFinish &&
    input.callerAgentId &&
    resolved.prompt !== undefined
    ? {
        childAgentId: snapshot.id,
        callerAgentId: input.callerAgentId,
        requireParentOwnership: !(input.detached ?? false),
      }
    : undefined;
}

async function startInitialGoal(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentFromSessionInput,
  resolved: ResolvedCreateAgent,
  snapshot: ManagedAgent,
): Promise<ManagedAgent> {
  const initialGoal = input.initialGoal;
  if (!initialGoal) return snapshot;
  const hasAttachments = (input.images?.length ?? 0) > 0 || (input.attachments?.length ?? 0) > 0;
  await setAgentGoalWithContext({
    manager: dependencies.agentManager,
    agentId: snapshot.id,
    goal: initialGoal,
    clientMessageId: input.clientMessageId,
    sendContext: hasAttachments
      ? async () => {
          const sent = await sendInitialPrompt(
            dependencies,
            { ...resolved, runOptions: { ...resolved.runOptions, intent: "goal" } },
            snapshot,
          );
          if (sent.error || !sent.started)
            throw sent.error ?? new Error("Goal context was not accepted");
        }
      : undefined,
  });
  return dependencies.agentManager.getAgent(snapshot.id) ?? snapshot;
}

// Only the owner app can grant the logged-in browser by default. Resolve the
// actual account first, since routing may change provider families.
function ownerBrowserDefault(
  input: CreateAgentFromSessionInput,
  config: AgentSessionConfig,
  settings: MutableDaemonConfig | undefined,
) {
  const features = config.featureValues;
  if (!input.routeProfile || config.internal || config.factoryCodexBoundary) return features;
  if (input.config.featureValues?.chrome === false) return { ...features, chrome: false };
  if (features?.chrome !== undefined) return features;
  const providerType = resolveProviderType(config.provider, settings?.providers ?? {});
  const available =
    (providerType === "claude" && isClaudeChromeBridgeInstalled()) ||
    (providerType === "codex" && isChromeAvailableForCodex());
  return available ? { ...features, chrome: true } : features;
}

/** The owner pressed this account in his own app (see routeProfile); no other client's claim counts. */
function ownerPickedAccount(input: CreateAgentFromSessionInput): boolean {
  return (
    input.routeProfile === true &&
    (input.config as { accountChosenByOwner?: boolean }).accountChosenByOwner === true
  );
}

/**
 * Whether a session create follows its saved profile's order (see sessionRequest). Refused by
 * default: a caller this daemon does not hold, for example one delegated from another daemon,
 * may supervise a frozen team, so it keeps the account it names.
 */
function followsProfileOrder(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentFromSessionInput & { expectedQuotaModel?: string },
): boolean {
  if (input.routeProfile === true) return true;
  if (input.sessionRequest !== true || input.expectedQuotaModel) return false;
  const callerId = input.nodeLaunch?.callerAgentId;
  if (!callerId) return true;
  const caller = dependencies.agentManager.getAgent(callerId);
  const launch = caller?.config.profileLaunch;
  return Boolean(caller) && !launch?.worker && !linkedWorkers(launch);
}

/**
 * The facts reader a routed session create uses. A thread starting a thread through a session
 * request spreads like create_agent; the owner's own new thread (routeProfile) keeps "my account
 * order first". Having a facts reader is not a reason to route; only followsProfileOrder is.
 */
function sessionRouteFacts(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentFromSessionInput,
  settings: MutableDaemonConfig | undefined,
  routed: boolean,
): Pick<WorkerSpread, "record"> & { readFacts: ReadProfileRouteFacts | undefined } {
  const unspread = { readFacts: dependencies.readProfileRouteFacts, record: () => undefined };
  if (!routed) return { ...unspread, readFacts: undefined };
  const callerId = input.nodeLaunch?.callerAgentId;
  const caller = callerId ? dependencies.agentManager.getAgent(callerId) : undefined;
  if (!caller || input.routeProfile === true) return unspread;
  const spread = workerSpreadFor(dependencies, settings, input.config.provider, caller.provider);
  holdWorkerSpread(input, spread);
  return spread ?? unspread;
}

async function resolveSessionCreateAgent(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentFromSessionInput & { expectedQuotaModel?: string },
): Promise<ResolvedCreateAgent> {
  const trimmedPrompt = (input.initialGoal?.objective ?? input.initialPrompt)?.trim();
  if (input.initialGoal && !input.initialGoal.objective?.trim())
    throw new Error("A new goal requires an objective");
  const profileSettings = dependencies.getSharedProviderConfig?.();
  // The owner's new app thread: an account removed since the draft opened is refused by name
  // before the profile is resolved (resolving it would blame the profile's workflow instead).
  if (input.routeProfile === true)
    assertLaunchAccountConfigured(
      input.config.profileId,
      input.config.provider,
      profileSettings,
      (id) => dependencies.agentManager.getRegisteredProviderIds().includes(id),
    );
  const routed = followsProfileOrder(dependencies, input);
  const sessionFacts = sessionRouteFacts(dependencies, input, profileSettings, routed);
  const builtSessionConfig = await routeNewThreadProfile({
    config: {
      profileId: input.config.profileId,
      provider: input.config.provider,
      accountChosenByOwner: ownerPickedAccount(input),
    },
    built: resolveProfileLaunch(
      input.config,
      dependencies.getAgentProfiles?.() ?? [],
      Date.now(),
      profileSettings,
      undefined,
      {
        installationProfilesAdmitted: dependencies.installationProfilesAdmitted,
        deferLineCheck: routed,
      },
    ),
    settings: profileSettings,
    readFacts: sessionFacts.readFacts,
    readExclusions: (cwd) =>
      readProjectExclusions(profileSettings, dependencies.installationSettingsReader, cwd),
    logger: dependencies.logger,
  });
  sessionFacts.record(builtSessionConfig.provider);
  const resolvedCreateConfig = await dependencies.providerSnapshotManager.resolveCreateConfig({
    cwd: builtSessionConfig.cwd,
    provider: builtSessionConfig.provider,
    requestedMode: builtSessionConfig.modeId,
    featureValues: ownerBrowserDefault(input, builtSessionConfig, profileSettings),
    parent: null,
    unattended: false,
  });
  const sessionConfig: AgentSessionConfig = {
    ...builtSessionConfig,
    modeId: resolvedCreateConfig.modeId,
    featureValues: resolvedCreateConfig.featureValues,
  };
  const prompt = buildAgentPrompt(trimmedPrompt ?? "", input.images, input.attachments);
  const hasPromptContent = Array.isArray(prompt) ? prompt.length > 0 : prompt.length > 0;
  const clientMessageId = input.origin
    ? resolveClientMessageId(input.clientMessageId)
    : normalizeClientMessageId(input.clientMessageId);
  const runOptions: AgentRunOptions | undefined =
    input.outputSchema || clientMessageId
      ? { outputSchema: input.outputSchema, clientMessageId, origin: input.origin }
      : undefined;
  const workspaceId = input.workspaceId;

  return {
    config: sessionConfig,
    followsProfileOrder: routed,
    createOptions: {
      labels: input.labels,
      initialPrompt: trimmedPrompt,
      env: input.env,
      initialTitle: input.provisionalTitle,
      // Paseo never persists an internal agent, so nothing could resume its
      // provider session either. Same as the daemon's own ephemeral helpers.
      ...(sessionConfig.internal ? { persistSession: false } : {}),
      workspaceId: requireResolvedWorkspaceId(workspaceId),
    },
    prompt: hasPromptContent ? prompt : undefined,
    source: input.source,
    runOptions,
    // Registration commits creation. First-turn failures belong to the created agent.
    promptFailure: "return-error",
    promptLogger: dependencies.logger.child({
      clientMessageId: resolveClientMessageId(input.clientMessageId),
    }),
  };
}

function inheritWorkerRevision(config: AgentSessionConfig, caller: ManagedAgent | null): void {
  if (config.profileLaunch) {
    config.profileLaunch.configurationRevision =
      caller?.config.profileLaunch?.configurationRevision;
  }
}

interface McpProfileSelection {
  dependencies: CreateAgentCommandDependencies;
  input: CreateAgentFromMcpInput & { provider: string };
  worker: AgentProfile | undefined;
  caller: ManagedAgent | null;
  selectedWorkerProvider?: string;
}

/**
 * The account in a frozen worker preset is a default. A launch may instead ask for the account
 * the supervisor currently runs on, when both have one provider type, and runs the same preset
 * there; whether the supervisor ever moved is not checked. Any other account keeps the preset's
 * own, so the caller's request is refused by the checks that follow.
 */
function workerOnSupervisorAccount(
  worker: AgentProfile,
  caller: ManagedAgent | null,
  input: CreateAgentFromMcpInput & { provider: string },
  settings: MutableDaemonConfig | undefined,
): AgentProfile {
  const current = caller?.provider;
  const providers = settings?.providers;
  if (!current || !providers || current === worker.provider) return worker;
  if (resolveProviderModel(input.provider).provider !== current) return worker;
  if (resolveProviderType(current, providers) !== resolveProviderType(worker.provider, providers)) {
    return worker;
  }
  return { ...worker, provider: current };
}

function resolveMcpProfileSelection({
  dependencies,
  input,
  worker: frozen,
  caller,
  selectedWorkerProvider,
}: McpProfileSelection): AgentSessionConfig {
  const settings = dependencies.getSharedProviderConfig?.();
  let worker = frozen && workerOnSupervisorAccount(frozen, caller, input, settings);
  if (frozen && selectedWorkerProvider) worker = { ...frozen, provider: selectedWorkerProvider };
  if (frozen && worker) validateCurrentWorkerPreset(frozen, worker, settings, input.cwd);
  const profiles = worker ? [worker] : (dependencies.getAgentProfiles?.() ?? []);
  const resolved = resolveProfileLaunch(
    {
      ...input.config,
      ...(selectedWorkerProvider ? { modeId: undefined, model: undefined } : {}),
      provider: resolveProviderModel(input.provider).provider,
      cwd: input.cwd ?? "",
      profileId: input.profileId,
    },
    profiles,
    Date.now(),
    worker ? undefined : dependencies.getSharedProviderConfig?.(),
    settings?.sharedProviderPreferences?.installation?.environment,
    { installationProfilesAdmitted: dependencies.installationProfilesAdmitted },
  );
  if (worker) inheritWorkerRevision(resolved, caller);
  return resolved;
}

function validateCurrentWorkerPreset(
  frozen: AgentProfile,
  worker: AgentProfile,
  settings: MutableDaemonConfig | undefined,
  cwd: string | undefined,
): void {
  if (!settings?.sharedProviderPreferences?.installation) return;
  // Frozen workers keep their values, but every dispatch checks current exclusions.
  // Canonical presets check the selected account. Older references stay bound to the preset account.
  const account = worker.id.startsWith("shared-profile/") ? worker.provider : frozen.provider;
  resolveProfileLaunch(
    { provider: account, cwd: cwd ?? "", profileId: worker.id },
    [],
    Date.now(),
    settings,
  );
}

interface McpProfileInput {
  /** The launch took the owner's default profile: it must stay within the caller's access. */
  defaultProfile?: boolean;
  input: CreateAgentFromMcpInput & { provider: string };
  accountChoiceReason?: string;
  accountChoiceCode?: string;
  workerGovernance?: WorkerGovernance;
}

/**
 * A helper that names a saved profile and no provider, or repeats the profile's own provider
 * (repeatsProfileProvider), follows the profile's model and the owner's account order, like any
 * thread (routeNewThreadProfile, with no account pressed and no paid-usage exemption). An agent
 * that names neither gets the owner's default profile. The profile comes from this launch's one
 * admitted settings read, and that object is what launches.
 */
/**
 * A thread starting a thread on a profile, naming no account: the router walks the accounts by
 * headroom for the model instead of the owner's order (worker-spread.ts). Null when the daemon
 * has no picker or facts reader; the owner's order then stands.
 */
function workerSpreadFor(
  dependencies: CreateAgentCommandDependencies,
  settings: MutableDaemonConfig | undefined,
  profileProvider: string,
  supervisorProvider: string,
): WorkerSpread | null {
  const { readProfileRouteFacts: readFacts, pickTeamWorkerAccount: pick } = dependencies;
  if (!readFacts || !pick) return null;
  return spreadWorkerLaunch({
    readFacts,
    ledger: dependencies.workerSpread?.ledger,
    now: dependencies.workerSpread?.now,
    readCandidates: async (choice) => {
      const { candidates } = await pick({
        settings,
        worker: {
          id: "worker-spread",
          name: "Worker",
          provider: choice?.provider ?? profileProvider,
        },
        launchModel: choice?.model,
        supervisorProvider,
      });
      return candidates;
    },
  });
}

async function routeHelperProfile(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentFromMcpInput,
  caller: ManagedAgent | null,
  worker: AgentProfile | undefined,
): Promise<McpProfileInput | null> {
  const settings = dependencies.getSharedProviderConfig?.();
  const profile = helperRouteProfile(input, caller, worker, settings);
  if (!profile) return null;
  const built = resolveProfileLaunch(
    {
      ...scheduleNeutralConfig(input),
      provider: profile.provider,
      cwd: input.cwd ?? caller?.cwd ?? "",
      profileId: profile.id,
    },
    dependencies.getAgentProfiles?.() ?? [],
    Date.now(),
    settings,
    undefined,
    {
      installationProfilesAdmitted: dependencies.installationProfilesAdmitted,
      deferLineCheck: Boolean(dependencies.readProfileRouteFacts),
    },
  );
  // A schedule's run is not a thread's worker; it keeps the owner's order.
  const spread =
    caller && !input.scheduledProfile
      ? workerSpreadFor(dependencies, settings, profile.provider, caller.provider)
      : null;
  holdWorkerSpread(input, spread);
  const readFacts = spread?.readFacts ?? dependencies.readProfileRouteFacts;
  const { avoidProvider } = input;
  const routed = await routeNewThreadProfile({
    config: { profileId: profile.id, provider: profile.provider },
    built,
    settings,
    readFacts:
      readFacts && avoidProvider
        ? (request) =>
            readFacts({
              ...request,
              excludedAccounts: [...(request.excludedAccounts ?? []), avoidProvider],
            })
        : readFacts,
    readExclusions: (cwd) =>
      readProjectExclusions(settings, dependencies.installationSettingsReader, cwd),
    logger: dependencies.logger,
  });
  if (!routed.model) throw new Error("MCP launches require a preset with an explicit model.");
  spread?.record(routed.provider);
  const { cwd: _cwd, ...config } = withScheduleProviderOptions(routed, input, settings);
  return {
    defaultProfile: !input.profileId,
    input: {
      ...input,
      profileId: profile.id,
      provider: formatProviderModel(routed.provider, routed.model),
      config,
      ...(routed.modeId ? { mode: routed.modeId } : {}),
      thinking: routed.thinkingOptionId,
      features: routed.featureValues,
    },
  };
}

/**
 * What a routed scheduled run keeps of its schedule's stored settings on any route: its
 * instructions (after the profile's) and its MCP servers, whose shape every provider reads. An
 * agent's helper takes none of its tool config; the profile decides.
 */
function scheduleNeutralConfig(
  input: CreateAgentFromMcpInput,
): Pick<AgentSessionConfig, "systemPrompt" | "mcpServers"> {
  if (!input.scheduledProfile) return {};
  const { systemPrompt, mcpServers } = input.config ?? {};
  return { ...(systemPrompt ? { systemPrompt } : {}), ...(mcpServers ? { mcpServers } : {}) };
}

/**
 * A routed scheduled run keeps its schedule's provider options only on an account of the type
 * the schedule stored: each provider parses its options strictly (providers/*\/options.ts), so
 * another type's would refuse the run.
 */
function withScheduleProviderOptions(
  routed: AgentSessionConfig,
  input: CreateAgentFromMcpInput,
  settings: MutableDaemonConfig | undefined,
): AgentSessionConfig {
  const providerOptions = input.scheduledProfile ? input.config?.providerOptions : undefined;
  if (!providerOptions || !input.provider) return routed;
  const providers = settings?.providers ?? {};
  const stored = resolveProviderType(resolveProviderModel(input.provider).provider, providers);
  return resolveProviderType(routed.provider, providers) === stored
    ? { ...routed, providerOptions }
    : routed;
}

/** The saved profile a helper launch follows by the owner's order, or null for a pinned launch. */
function helperRouteProfile(
  input: CreateAgentFromMcpInput,
  caller: ManagedAgent | null,
  worker: AgentProfile | undefined,
  settings: MutableDaemonConfig | undefined,
): AgentProfile | null {
  if (input.leadLaunch || (!input.profileId && (!caller || input.provider))) return null;
  if (!input.profileId && worker)
    throw new WorkerLaunchRefusal(
      `This supervisor must launch its configured worker preset: ${worker.id}.`,
      "preset-required",
    );
  if (input.profileId && worker) return null;
  const profile = input.profileId
    ? routableHelperProfile(settings, input.profileId)
    : defaultHelperProfile(settings);
  if (!profile && input.scheduledProfile)
    throw new WorkerLaunchRefusal(
      "This schedule's profile no longer exists. Edit the schedule to choose another.",
      "scheduled-profile-gone",
    );
  if (!profile) return null;
  // An unreserved schedule follows the live profile even if the stored provider is stale.
  if (input.scheduledProfile || !input.provider) return profile;
  // Only an agent's helper may repeat its profile's provider; any other named account is pinned.
  return caller && repeatsProfileProvider(input.provider, profile, settings) ? profile : null;
}

/**
 * A helper's provider names its saved profile's own provider (for a shared profile, its provider
 * type) or that provider's type: it leaves the account to the route. An account of the same type
 * is the helper's explicit choice and keeps today's pinned launch. Another type is refused before
 * any account is read.
 */
function repeatsProfileProvider(
  provider: string,
  profile: AgentProfile,
  settings: MutableDaemonConfig | undefined,
): boolean {
  const requested = resolveProviderModel(provider).provider;
  const providers = settings?.providers ?? {};
  const type = resolveProviderType(profile.provider, providers);
  if (resolveProviderType(requested, providers) !== type)
    throw new WorkerLaunchRefusal(
      "The requested provider must match the preset provider.",
      "provider-mismatch",
    );
  return requested === profile.provider || requested === type;
}

function profileLibraryOf(settings: MutableDaemonConfig | undefined): ProfileLibrary | undefined {
  return (settings as { profileLibrary?: ProfileLibrary } | undefined)?.profileLibrary;
}

/** A named profile from the admitted list; a local daemon profile keeps today's launch. */
function routableHelperProfile(
  settings: MutableDaemonConfig | undefined,
  profileId: string,
): AgentProfile | undefined {
  const library = profileLibraryOf(settings);
  return library
    ? resolveProfileReference(library, profileId, settings?.providers ?? {})
    : undefined;
}

/** The owner's default profile ("Make default" in Settings, Profiles), or a refusal saying why. */
function defaultHelperProfile(settings: MutableDaemonConfig | undefined): AgentProfile {
  const library = profileLibraryOf(settings);
  const id = library?.defaultProfileId;
  if (!library || !id)
    throw new WorkerLaunchRefusal(
      "Set a default profile in Settings → Profiles, or pass profileId.",
      "no-default-profile",
    );
  const profile = resolveProfileReference(library, id, settings?.providers ?? {});
  if (!profile)
    throw new WorkerLaunchRefusal(
      "The default profile no longer exists. Set another in Settings → Profiles, or pass profileId.",
      "default-profile-gone",
    );
  return profile;
}

/**
 * A helper on the owner's default profile gets no more access than its caller has now (rows D5,
 * D6, D11, D12). Judged after the workspace is resolved, on the final mode, features and folder,
 * with the access table's truthful assertions: an agent can answer a helper's prompts, so an
 * asking helper counts as unattended. Account ids are judged by their provider type.
 */
async function assertDefaultProfileWithinCaller(
  dependencies: CreateAgentCommandDependencies,
  caller: ManagedAgent,
  config: AgentSessionConfig,
): Promise<void> {
  const providers = dependencies.getSharedProviderConfig?.()?.providers ?? {};
  const child = withProviderType(
    {
      id: "default-profile-helper",
      provider: config.provider,
      cwd: config.cwd,
      currentModeId: null,
      runtimeInfo: undefined,
      config,
      features: undefined,
    },
    providers,
  );
  const comparison = await buildComparison(
    {
      serverId: dependencies.serverId,
      paseoHome: dependencies.paseoHome,
      worktreesRoot: dependencies.worktreesRoot,
    },
    withProviderType(caller, providers),
    child,
  );
  const decision = compareChildAccess(
    comparison.supervisor,
    comparison.child,
    comparison.asserted,
    comparison.options,
  );
  if (decision.kind === "allowed") return;
  dependencies.logger.info(
    { callerAgentId: caller.id, decision },
    "Default profile refused: it would give the helper more access than its caller",
  );
  throw new WorkerLaunchRefusal(
    "This helper would get more access than you have. Name a profile or a provider/model.",
    "default-profile-access",
  );
}

async function resolveMcpProfileInput(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentFromMcpInput,
): Promise<McpProfileInput> {
  const caller = input.callerAgentId
    ? requireParentAgent(dependencies.agentManager, input.callerAgentId)
    : null;
  // An owner-confirmed lead is checked against its stored record instead; see
  // assertConfirmedLeadLaunch. It resolves against every preset, not only the worker's.
  const confirmedLead = Boolean(caller && input.leadLaunch);
  const launch = confirmedLead ? undefined : caller?.config.profileLaunch;
  // Only the profile's own setting refuses. No links, absent or empty, means free choice.
  if (caller && launchDelegationOff(caller.config.profileLaunch))
    throw new WorkerLaunchRefusal(
      "This profile has delegation turned off, so this thread cannot start workers.",
      "delegation-disabled",
    );
  const team = linkedWorkers(launch);
  if (caller && team) return await resolveTeamWorkerInput(dependencies, input, team, caller);
  const routed = await routeHelperProfile(dependencies, input, caller, launch?.worker);
  if (routed) return routed;
  const named = await onAccountOfSwitchedOffType(dependencies, input, caller, launch?.worker);
  return resolvePinnedMcpProfile(dependencies, named, caller, launch?.worker, confirmedLead);
}

/**
 * A thread names a provider type and model with no profile, on an installation where that type
 * is switched off because its accounts are separate providers ("claude" off, "claude-account-…"
 * on). The launch goes to the usable account of that type with the most room for the model; a
 * named account, a profile and a type that is on all stay as they were. Only the account is
 * chosen here: every later check on the launch still runs against it.
 */
async function onAccountOfSwitchedOffType(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentFromMcpInput,
  caller: ManagedAgent | null,
  worker: AgentProfile | undefined,
): Promise<CreateAgentFromMcpInput> {
  if (!caller || worker || input.profileId || input.leadLaunch || !input.provider) return input;
  const settings = dependencies.getSharedProviderConfig?.();
  const providers = settings?.providers ?? {};
  const { provider: type, model } = resolveProviderModel(input.provider);
  if (providers[type]?.enabled !== false || resolveProviderType(type, providers) !== type)
    return input;
  const account = await accountOfType(dependencies, input, settings, { type, model }, caller);
  if (!account)
    throw new WorkerLaunchRefusal(
      `No ${type} account can start this worker right now. Pass a profileId from list_profiles, or an account id from list_providers with the model.`,
      "no-account-of-type",
    );
  return { ...input, provider: model ? `${account}/${model}` : account };
}

/** The picker's usable account of a type with the most room per worker placed, else its own pick. */
async function accountOfType(
  dependencies: CreateAgentCommandDependencies,
  /** The request as createAgentCommand received it: a failed launch gives its place back by it. */
  launch: CreateAgentFromMcpInput,
  settings: MutableDaemonConfig | undefined,
  named: { type: string; model: string | undefined },
  caller: ManagedAgent,
): Promise<string | null> {
  const choice = await dependencies.pickTeamWorkerAccount?.({
    settings,
    worker: { id: "provider-type", name: named.type, provider: named.type },
    launchModel: named.model,
    supervisorProvider: caller.provider,
  });
  if (!choice) return null;
  const ledger = dependencies.workerSpread?.ledger ?? workerSpreadLedger;
  const nowMs = (dependencies.workerSpread?.now ?? Date.now)();
  const placed = choice.candidates ? placeByHeadroom(choice.candidates, ledger, nowMs) : null;
  holdWorkerSpread(launch, placed);
  return placed?.provider ?? choice.provider;
}

/** A launch that names its provider/model, or a supervisor's configured worker. */
function resolvePinnedMcpProfile(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentFromMcpInput,
  caller: ManagedAgent | null,
  worker: AgentProfile | undefined,
  confirmedLead: boolean,
): McpProfileInput {
  if (!input.provider) throw new Error("provider/model is required outside worker team launches");
  let selected = { ...input, provider: input.provider };
  if (worker && input.profileId !== worker.id) {
    throw new WorkerLaunchRefusal(
      `This supervisor must launch its configured worker preset: ${worker.id}. To start a lead thread on another preset, use request_lead_launch; the owner confirms it.`,
      "preset-required",
    );
  }
  if (confirmedLead && !input.profileId)
    throw new WorkerLaunchRefusal("A lead launch needs a preset.", "lead-preset-required");
  if (worker && input.detached)
    throw new WorkerLaunchRefusal(
      "Managed workers cannot be detached from their supervisor.",
      "detached",
    );
  if (input.profileId) {
    const resolved = resolveMcpProfileSelection({ dependencies, input: selected, worker, caller });
    if (!resolved.model) throw new Error("MCP launches require a preset with an explicit model.");
    if (resolveProviderModel(selected.provider).provider !== resolved.provider) {
      throw new WorkerLaunchRefusal(
        "The requested provider must match the preset provider.",
        "provider-mismatch",
      );
    }
    selected = {
      ...selected,
      provider: `${resolved.provider}/${resolved.model}`,
      config: resolved,
      thinking: resolved.thinkingOptionId,
      features: resolved.featureValues,
    };
  }
  return { input: selected };
}

function explainWorkerAccount(choice: TeamWorkerAccountChoice): string {
  const { reason, droppedLowProviders } = choice;
  const dropped = droppedLowProviders?.length
    ? ` Accounts without quota headroom: ${droppedLowProviders.join(", ")}.`
    : "";
  switch (reason) {
    case "known-headroom":
      return "This eligible account has the most remaining quota above its floor.";
    case "default-usage-unreadable":
      return `The daemon selected the preset's eligible default account without a quota reading.${dropped}`;
    case "alternate-usage-unreadable":
      return `The daemon selected an eligible account without a quota reading.${dropped}`;
    case "no-eligible-account":
      return "No eligible account is ready for this worker preset.";
    case "quota-below-floor":
      return "No eligible account has measured headroom above its quota floor.";
    case "usage-unreadable":
      return "Usage is unreadable and the preset's default account is unavailable.";
    case "quota-policy-unresolved":
      return "The daemon could not resolve the owner's quota policy.";
    default:
      return reason;
  }
}

async function resolveTeamWorkerInput(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentFromMcpInput,
  workers: readonly AgentProfile[],
  caller: ManagedAgent,
): Promise<McpProfileInput> {
  const serverId = dependencies.serverId;
  if (!serverId)
    throw new WorkerLaunchRefusal(
      "Worker team dispatch requires a local server identity.",
      "worker-governance-unavailable",
    );
  const worker = workers.find((member) => member.id === input.profileId);
  if (!worker)
    throw new WorkerLaunchRefusal(
      "Start workers only on this profile's linked profiles.",
      "preset-required",
    );
  if (input.detached)
    throw new WorkerLaunchRefusal(
      "Managed workers must stay attached to their supervisor.",
      "detached",
    );
  const requested = input.provider ? resolveProviderModel(input.provider) : undefined;
  if (requested?.model && requested.model !== worker.model)
    throw new WorkerLaunchRefusal(
      "The requested model must match the frozen worker preset.",
      "model-mismatch",
    );
  if (!dependencies.pickTeamWorkerAccount)
    throw new WorkerLaunchRefusal(
      "Worker team account selection is unavailable.",
      "account-selection-unavailable",
    );
  const settings = dependencies.getSharedProviderConfig?.();
  const choice = await dependencies.pickTeamWorkerAccount({
    settings,
    worker,
    launchModel: worker.model,
    supervisorProvider: caller.provider,
    requestedProvider: requested?.provider,
    avoidProvider: input.avoidProvider,
  });
  if (!choice.provider) {
    const reset = choice.earliestResetAt ? ` Earliest reset: ${choice.earliestResetAt}.` : "";
    throw new WorkerLaunchRefusal(
      `${explainWorkerAccount(choice)}${reset}`,
      "worker-account-unavailable",
    );
  }
  const { provider } = choice;
  const providers = settings?.providers ?? {};
  const expectedType = resolveProviderType(worker.provider, providers);
  if (
    resolveProviderType(provider, providers) !== expectedType ||
    (requested && provider !== requested.provider)
  ) {
    throw new WorkerLaunchRefusal(
      "The chosen account does not match the worker preset.",
      "provider-mismatch",
    );
  }
  const resolved = resolveMcpProfileSelection({
    dependencies,
    input: { ...input, provider },
    worker,
    selectedWorkerProvider: provider,
    caller,
  });
  if (!resolved.model) throw new Error("MCP launches require a preset with an explicit model.");
  const accountChoiceReason = explainWorkerAccount(choice);
  return {
    input: {
      ...input,
      provider: `${provider}/${resolved.model}`,
      config: resolved,
      mode: resolved.modeId,
      thinking: resolved.thinkingOptionId,
      features: resolved.featureValues,
    },
    accountChoiceReason,
    accountChoiceCode: choice.reason,
    workerGovernance: {
      supervisorAgentId: caller.id,
      serverId,
      workerProfileId: worker.id,
      accountChoice: { provider, reason: accountChoiceReason },
    },
  };
}

async function assertMcpWorkspaceActive(
  getWorkspace: CreateAgentCommandDependencies["getWorkspace"],
  workspaceId: string,
): Promise<void> {
  if (!getWorkspace) return;
  const workspace = await getWorkspace(workspaceId);
  if (!workspace || workspace.archivedAt) {
    throw new WorkspaceArchivedError(workspaceId);
  }
}

async function resolveMcpCreateAgent(
  dependencies: CreateAgentCommandDependencies,
  requestedInput: CreateAgentFromMcpInput,
): Promise<ResolvedCreateAgent> {
  const { input, accountChoiceReason, accountChoiceCode, workerGovernance, defaultProfile } =
    await resolveMcpProfileInput(dependencies, requestedInput);
  const resolvedProviderModel = resolveProviderModel(input.provider);
  const provider = resolvedProviderModel.provider;
  const parentAgent = input.callerAgentId
    ? requireParentAgent(dependencies.agentManager, input.callerAgentId)
    : null;
  const cwd = resolveMcpInitialCwd(input, parentAgent);
  const { resolvedCwd, createdWorkspaceId, createdWorktree } = await resolveMcpCwd({
    dependencies,
    cwd,
    worktree: input.worktree,
    background: input.background,
    initialPrompt: input.initialPrompt ?? "",
    callerWorkspaceId: parentAgent?.workspaceId,
  });
  if (createdWorktree) input.onWorktreeCreated?.(createdWorktree);
  const intent = await resolveMcpWorkspaceIntent({
    dependencies,
    input,
    parentAgent,
    resolvedCwd,
    createdWorkspaceId,
  });
  const resolvedCreateConfig = await resolveMcpProviderCreateConfig({
    dependencies,
    input,
    provider,
    resolvedCwd,
    parentAgent,
  });

  const trimmedPrompt = input.initialPrompt?.trim() ?? "";
  const mcpSessionConfig = buildMcpSessionConfig({
    input,
    resolvedProviderModel,
    provider,
    resolvedCwd: intent.cwd,
    trimmedPrompt,
    resolvedMode: resolvedCreateConfig.modeId,
    resolvedFeatures: resolvedCreateConfig.featureValues,
  });
  if (defaultProfile && parentAgent)
    await assertDefaultProfileWithinCaller(dependencies, parentAgent, mcpSessionConfig);
  return {
    config: mcpSessionConfig,
    createOptions: {
      ...(Object.keys(intent.labels).length > 0 ? { labels: intent.labels } : {}),
      workspaceId: intent.workspaceId,
      owner: input.owner,
      // The authenticated caller, never a label: whose prompts this thread's approvals reach.
      ...(intent.parentAgentId ? { createdByAgentId: intent.parentAgentId } : {}),
      env: input.env,
      workerGovernance,
    },
    prompt: trimmedPrompt ? trimmedPrompt : undefined,
    // MCP provenance does not depend on having a parent agent.
    runOptions: { origin: "agent", clientMessageId: randomUUID() },
    source: input.callerAgentId
      ? { kind: "agent-message", agentId: input.callerAgentId }
      : undefined,
    createdWorktree,
    promptFailure: input.promptFailure ?? "log",
    accountChoiceReason,
    accountChoiceCode,
  };
}

async function resolveMcpWorkspaceIntent(params: {
  dependencies: CreateAgentCommandDependencies;
  input: CreateAgentFromMcpInput;
  parentAgent: ManagedAgent | null;
  resolvedCwd: string;
  createdWorkspaceId: string | undefined;
}): ReturnType<typeof resolveCreateAgentIntent> {
  const { dependencies, input, parentAgent, resolvedCwd, createdWorkspaceId } = params;
  const intent = await resolveCreateAgentIntent({
    explicitWorkspaceId: createdWorkspaceId ?? input.workspaceId,
    caller: parentAgent
      ? {
          id: parentAgent.id,
          cwd: parentAgent.cwd,
          workspaceId: parentAgent.workspaceId,
          labels: await savedLabelsForFiling(dependencies.agentStorage, parentAgent),
        }
      : null,
    labels: input.labels,
    folderId: input.folderId,
    childAgentDefaultLabels: input.callerContext?.childAgentDefaultLabels,
    legacyDetached: input.detached ?? false,
    resolveWorkspace: async (workspaceId) => {
      if (workspaceId !== createdWorkspaceId) {
        await assertMcpWorkspaceActive(dependencies.getWorkspace, workspaceId);
      }
      return { workspaceId, cwd: resolvedCwd };
    },
    createWorkspace: async () => ({
      workspaceId: requireResolvedWorkspaceId(
        await ensureWorkspaceForMcpCreate(
          dependencies,
          resolvedCwd,
          input.initialPrompt ?? "",
          parentAgent?.workspaceId,
          input.background,
        ),
      ),
      cwd: resolvedCwd,
    }),
  });
  if (!createdWorkspaceId && !input.workspaceId && intent.workspaceId) {
    await assertMcpWorkspaceActive(dependencies.getWorkspace, intent.workspaceId);
  }
  return intent;
}

function resolveMcpInitialCwd(
  input: CreateAgentFromMcpInput,
  parentAgent: ManagedAgent | null,
): string {
  if (!parentAgent) {
    return expandUserPath(input.cwd ?? process.cwd());
  }
  return resolveChildAgentCwd({
    parentCwd: parentAgent.cwd,
    requestedCwd: input.cwd,
    lockedCwd: input.callerContext?.lockedCwd,
    allowCustomCwd: input.callerContext?.allowCustomCwd ?? true,
  });
}

async function resolveMcpProviderCreateConfig(params: {
  dependencies: CreateAgentCommandDependencies;
  input: CreateAgentFromMcpInput;
  provider: string;
  resolvedCwd: string;
  parentAgent: ManagedAgent | null;
}): Promise<{ modeId?: string; featureValues?: Record<string, unknown> }> {
  const passthroughConfig = params.input.config;
  return params.dependencies.providerSnapshotManager.resolveCreateConfig({
    cwd: params.resolvedCwd,
    provider: params.provider,
    requestedMode: params.input.mode ?? passthroughConfig?.modeId,
    featureValues: params.input.features ?? passthroughConfig?.featureValues,
    parent: params.parentAgent,
    unattended: params.input.unattended ?? false,
  });
}

function buildMcpSessionConfig(params: {
  input: CreateAgentFromMcpInput;
  resolvedProviderModel: ResolvedProviderModel;
  provider: string;
  resolvedCwd: string;
  trimmedPrompt: string;
  resolvedMode?: string;
  resolvedFeatures?: Record<string, unknown>;
}): AgentSessionConfig {
  const passthroughConfig = params.input.config;
  const { provisionalTitle } = resolveCreateAgentTitles({
    configTitle: passthroughConfig?.title ?? params.input.title,
    initialPrompt: params.trimmedPrompt,
  });
  const featureValues = params.resolvedFeatures ?? passthroughConfig?.featureValues;
  const config: AgentSessionConfig = {
    ...passthroughConfig,
    provider: params.provider,
    cwd: params.resolvedCwd,
    modeId: params.resolvedMode ?? passthroughConfig?.modeId,
    model: params.resolvedProviderModel.model ?? passthroughConfig?.model,
    thinkingOptionId: params.input.thinking ?? passthroughConfig?.thinkingOptionId,
    internal: params.input.internal ?? passthroughConfig?.internal,
  };
  if (provisionalTitle) {
    config.title = provisionalTitle;
  }
  if (featureValues) {
    config.featureValues = featureValues;
  }
  return config;
}

async function ensureWorkspaceForMcpCreate(
  dependencies: CreateAgentCommandDependencies,
  cwd: string,
  initialPrompt: string,
  callerWorkspaceId?: string,
  background?: boolean,
): Promise<string | undefined> {
  if (!dependencies.ensureWorkspaceForCreate) {
    return undefined;
  }
  return dependencies.ensureWorkspaceForCreate(
    cwd,
    { prompt: initialPrompt },
    { callerWorkspaceId, ...(background !== undefined ? { background } : {}) },
  );
}

async function sendInitialPrompt(
  dependencies: CreateAgentCommandDependencies,
  resolved: ResolvedCreateAgent,
  snapshot: ManagedAgent,
): Promise<{ started: boolean; liveSnapshot: ManagedAgent; error?: unknown }> {
  try {
    const prompt = resolved.prompt;
    if (prompt === undefined) {
      return { started: false, liveSnapshot: snapshot };
    }
    if (resolved.config.quotaReserve) {
      await dependencies.agentManager.prepareQuotaReserveAdmission(snapshot.id);
    }
    const liveSnapshot = await startCreatedAgentInitialPrompt({
      agentStorage: dependencies.agentStorage,
      agentManager: dependencies.agentManager,
      agentId: snapshot.id,
      snapshot,
      prompt,
      source: resolved.source,
      runOptions: resolved.runOptions,
      logger: resolved.promptLogger ?? dependencies.logger,
    });
    return { started: true, liveSnapshot };
  } catch (error) {
    if (resolved.promptFailure === "throw") {
      throw error;
    }
    if (resolved.promptFailure === "return-error") {
      // Admission refusal must reach the caller's creation cleanup.
      if (error instanceof QuotaReserveAdmissionError) throw error;
      return {
        started: false,
        liveSnapshot: dependencies.agentManager.getAgent(snapshot.id) ?? snapshot,
        error,
      };
    }
    dependencies.logger.error({ err: error, agentId: snapshot.id }, "Failed to run initial prompt");
    return { started: false, liveSnapshot: snapshot };
  }
}

function requireParentAgent(agentManager: AgentManager, parentAgentId: string): ManagedAgent {
  const parentAgent = agentManager.getAgent(parentAgentId);
  if (!parentAgent) {
    throw new Error(`Parent agent ${parentAgentId} not found`);
  }
  return parentAgent;
}

function resolveChildAgentCwd(params: {
  parentCwd: string;
  requestedCwd?: string;
  lockedCwd?: string;
  allowCustomCwd: boolean;
}): string {
  const lockedCwd = params.lockedCwd?.trim();
  if (lockedCwd) {
    return expandUserPath(lockedCwd);
  }

  const requestedCwd = params.requestedCwd?.trim();
  if (!requestedCwd || !params.allowCustomCwd) {
    return params.parentCwd;
  }

  return resolvePathFromBase(params.parentCwd, requestedCwd);
}

interface CreateMcpWorktreeOptions {
  input: CreatePaseoWorktreeInput;
  createPaseoWorktree: CreatePaseoWorktreeWorkflowFn | undefined;
  resolveDefaultBranch?: (repoRoot: string) => Promise<string>;
}

async function createMcpWorktree(
  options: CreateMcpWorktreeOptions,
): Promise<CreatePaseoWorktreeWorkflowResult> {
  try {
    if (!options.createPaseoWorktree) {
      throw new Error("Vorteo worktree service is not configured");
    }
    return await options.createPaseoWorktree(options.input, {
      deferSetup: true,
      ...(options.resolveDefaultBranch
        ? { resolveDefaultBranch: options.resolveDefaultBranch }
        : {}),
    });
  } catch (error) {
    throw toWorktreeRequestError(error);
  }
}

async function resolveMcpCwd(params: {
  dependencies: CreateAgentCommandDependencies;
  cwd: string;
  initialPrompt: string;
  callerWorkspaceId?: string;
  worktree: CreateAgentFromMcpInput["worktree"];
  background?: boolean;
}): Promise<{
  resolvedCwd: string;
  createdWorkspaceId?: string;
  createdWorktree?: CreatePaseoWorktreeWorkflowResult;
}> {
  const { dependencies, worktree } = params;
  if (!worktree) {
    return { resolvedCwd: params.cwd };
  }
  const shouldCreateWorktree = Boolean(
    worktree.worktreeName || worktree.refName || worktree.action || worktree.githubPrNumber,
  );
  if (!shouldCreateWorktree) {
    return { resolvedCwd: params.cwd };
  }
  if (
    worktree.worktreeName &&
    !worktree.baseBranch &&
    !worktree.refName &&
    !worktree.action &&
    worktree.githubPrNumber === undefined
  ) {
    throw new Error("baseBranch is required when creating a worktree");
  }
  const baseBranch = worktree.baseBranch;
  const createdWorktree = await createMcpWorktree({
    input: {
      cwd: params.cwd,
      callerWorkspaceId: params.callerWorkspaceId,
      background: params.background,
      worktreeSlug: worktree.worktreeName,
      branchName: worktree.branchName,
      refName: worktree.refName,
      action: worktree.action,
      githubPrNumber: worktree.githubPrNumber,
      firstAgentContext: { prompt: params.initialPrompt },

      paseoHome: dependencies.paseoHome,
      worktreesRoot: dependencies.worktreesRoot,
    },
    createPaseoWorktree: dependencies.createPaseoWorktree,
    resolveDefaultBranch: baseBranch ? async () => baseBranch : undefined,
  });
  return {
    resolvedCwd: createdWorktree.workspace.cwd,
    createdWorkspaceId: createdWorktree.workspace.workspaceId,
    createdWorktree,
  };
}

function requireFinishSubscriptions(
  dependencies: CreateAgentCommandDependencies,
): FinishSubscriptions {
  if (!dependencies.finishSubscriptions) throw new Error("Finish subscriptions are not configured");
  return dependencies.finishSubscriptions;
}

async function captureLaunchPolicy(
  dependencies: CreateAgentCommandDependencies,
  config: AgentSessionConfig,
  request: { requestedProfileId: string | undefined },
): Promise<void> {
  const settings = dependencies.getSharedProviderConfig?.();
  const provider = resolveProviderType(config.provider, settings?.providers ?? {});
  const authority = settings
    ? await readInstallationSettingsForLaunch(settings, dependencies.installationSettingsReader)
    : null;
  if (authority && settings) assertInstallationProviderLaunch(settings, config.provider, authority);
  const projectPolicy = authority ? await readProjectPolicy(authority, config.cwd) : null;
  if (authority && projectPolicy) {
    const profile = config.profileLaunch;
    const profileIds = [request.requestedProfileId, profile?.profile.id]
      .filter((id): id is string => Boolean(id))
      .map(profilePolicyIdentity);
    if (profile?.workflowId) profileIds.push(`workflow/${profile.workflowId}`);
    assertProjectLaunch({
      policy: projectPolicy,
      admission: authority,
      providerId: config.provider,
      profileIds,
    });
  }
  const installation = authority ? installationSkillScope(authority, projectPolicy) : undefined;
  let catalog: Promise<DraftSkillCatalog> | undefined;
  const readCatalog = () =>
    (catalog ??= dependencies.agentManager.listDraftSkillCatalog({
      ...config,
      profileLaunch: undefined,
      skillSnapshot: undefined,
    }));
  await captureSkillPolicy(config, provider, {
    installation,
    codexHome: launchCodexHome(provider, settings, config.provider),
    antigravityHome: launchAntigravityHome(provider, settings, config.provider),
    nativeDefaults: async () => (await readCatalog()).skills,
    providerBuiltins: async () => (await readCatalog()).builtinSkills,
  });
}

function installationSkillScope(
  authority: InstallationSettingsAdmission,
  projectPolicy: Required<InstallationProjectPolicy> | null,
): InstallationSkillScope {
  return {
    definitions: authority.settings.skillLibrary ?? [],
    // Project exclusions add to the environment's.
    excludedIdentities: [
      ...(authority.settings.resourceExclusions[authority.serverId]?.skillIdentities ?? []),
      ...(projectPolicy?.skillIdentities ?? []),
    ],
  };
}

/**
 * How running threads take up built-in Vorteo release skill changes before their next turn; see
 * refreshSkillSnapshot. Automatic pre-turn refresh passes `shared: null` so only Vorteo's own
 * bundled release skills refresh automatically on upgrade, while editable shared and personal
 * skills stay steady on existing threads until explicitly applied.
 */
export function createSkillRefresher(
  dependencies: Pick<CreateAgentCommandDependencies, "getSharedProviderConfig">,
  generation: () => number,
): SkillRefresher {
  return {
    generation,
    async refresh(config) {
      const settings = dependencies.getSharedProviderConfig?.();
      const provider = resolveProviderType(config.provider, settings?.providers ?? {});
      const trusted = { shipped: await shippedSkillHashes(), shared: null };
      const refresh = await refreshSkillSnapshot(config, trusted, {
        codexHome: launchCodexHome(provider, settings, config.provider),
        antigravityHome: launchAntigravityHome(provider, settings, config.provider),
      });
      return { refresh, complete: true };
    },
  };
}

/**
 * The HOME an Antigravity account session runs with (from the nearest provider override setting
 * `env.HOME`), or undefined when running under the daemon user's own home.
 */
export function launchAntigravityHome(
  provider: string,
  settings: Pick<MutableDaemonConfig, "providers"> | undefined,
  providerId: string,
): string | undefined {
  if (provider !== "antigravity") return undefined;
  const visited = new Set<string>();
  for (let current: string | undefined = providerId; current && !visited.has(current); ) {
    visited.add(current);
    const parsed = ProviderOverrideSchema.safeParse(settings?.providers?.[current]);
    if (!parsed.success) break;
    const home = parsed.data.env?.HOME;
    if (home !== undefined) return home || undefined;
    current = parsed.data.extends;
  }
  return undefined;
}

/**
 * The CODEX_HOME a Codex session's app-server inherits. The provider registry merges each
 * provider's env over the one it extends, so the nearest CODEX_HOME along that chain wins,
 * then the daemon's own. Account sessions list skills from that folder, so the skill
 * snapshot must read the same one. Codex treats an explicit empty value as its default
 * ~/.codex, so it stops inheritance too; undefined selects that default in the inventory.
 */
export function launchCodexHome(
  provider: string,
  settings: Pick<MutableDaemonConfig, "providers"> | undefined,
  providerId: string,
  daemonEnv: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (provider !== "codex") return undefined;
  const visited = new Set<string>();
  for (let current: string | undefined = providerId; current && !visited.has(current); ) {
    visited.add(current);
    const parsed = ProviderOverrideSchema.safeParse(settings?.providers?.[current]);
    if (!parsed.success) break;
    const home = parsed.data.env?.CODEX_HOME;
    if (home !== undefined) return home || undefined;
    current = parsed.data.extends;
  }
  return daemonEnv.CODEX_HOME || undefined;
}
