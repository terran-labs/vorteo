import { z } from "zod";
import {
  AgentProfileSwitchResultSchema,
  type AgentProfileSwitchRequestMessage,
  type AgentProfileSwitchResult,
  type MutableDaemonConfig,
} from "@getpaseo/protocol/messages";
import { ProfileSwitchError, type AgentProfileSwitchInput } from "../agent-manager.js";
import type { AgentMode, AgentSessionConfig, AgentRuntimeInfo } from "../agent-sdk-types.js";
import { buildConfigOverrides } from "../../persistence-hooks.js";
import type { ProviderSnapshotManager } from "../provider-snapshot-manager.js";
import {
  logRefusal,
  resolveProfileSwitchConfig,
  type CreateAgentCommandDependencies,
  type SwitchPreservation,
} from "../create-agent/create.js";
import { ProfileLaunchError } from "../create-agent/profile.js";
import {
  formatSwitchInstructions,
  newBoundaryToken,
  workerStandingInstructions,
  type SwitchInstructions,
  type SwitchInstructionsInput,
} from "./context.js";
import type { StoredAgentRecord } from "../agent-storage.js";
import type { PersistedWorkspaceRecord } from "../../workspace-registry.js";
import type { CrossProviderRescueContext } from "./cross-provider.js";
import type { SettingNotKept, ThreadSwitchSettings } from "./supported-settings.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isReadOnlyMode } from "../access-ceiling/levels.js";

/** What the switch tool answers: a wire result, or a switch waiting for the thread's turn to end. */
export const ProfileSwitchToolResultSchema = AgentProfileSwitchResultSchema.extend({
  outcome: z.enum([...AgentProfileSwitchResultSchema.shape.outcome.options, "queued"]),
});
export type ProfileSwitchToolResult = z.infer<typeof ProfileSwitchToolResultSchema>;

export interface ProfileSwitchBatchSelection {
  sourceProvider: string;
  workspaceId?: string;
  projectId?: string;
}

interface ProfileSwitchCandidatesInput {
  agents: Pick<StoredAgentRecord, "id" | "provider" | "workspaceId">[];
  workspaces: Pick<PersistedWorkspaceRecord, "workspaceId" | "projectId">[];
  selection: ProfileSwitchBatchSelection;
}

export function selectProfileSwitchCandidates(input: ProfileSwitchCandidatesInput): string[] {
  const { agents, workspaces, selection } = input;
  if (
    !selection.sourceProvider.trim() ||
    Boolean(selection.workspaceId) === Boolean(selection.projectId)
  ) {
    throw new ProfileSwitchError(
      "Select exactly one workspace or project and a source account.",
      "invalid-selection",
    );
  }
  const selectedWorkspaces = workspaces.filter((workspace) =>
    selection.workspaceId
      ? workspace.workspaceId === selection.workspaceId
      : workspace.projectId === selection.projectId,
  );
  const workspaceIds = new Set(selectedWorkspaces.map((workspace) => workspace.workspaceId));
  return agents
    .filter(
      (agent) =>
        agent.provider === selection.sourceProvider &&
        agent.workspaceId !== undefined &&
        workspaceIds.has(agent.workspaceId),
    )
    .map((agent) => agent.id);
}

export type ProfileSwitchTarget = Pick<
  AgentProfileSwitchRequestMessage,
  | "agentId"
  | "provider"
  | "profileId"
  | "routeProfile"
  | "accountChosenByOwner"
  | "model"
  | "thinkingOptionId"
  | "reason"
  | "recordedContext"
  | "expectedSwitchId"
  | "dryRun"
  | "explanation"
  | "strictFeatures"
>;

function describeAccount(
  settings: MutableDaemonConfig | undefined,
  provider: string,
  model: string | null | undefined,
): string {
  const label = settings?.providers?.[provider]?.label;
  const account = typeof label === "string" && label ? label : provider;
  return model ? `${account} (${model})` : account;
}

export type ProfileSwitchDependencies = CreateAgentCommandDependencies & {
  providerSnapshotManager: Pick<
    ProviderSnapshotManager,
    "resolveCreateConfig" | "readSessionHistory" | "listModels"
  >;
};

export interface ProfileSwitchOptions {
  expectedQuotaModel?: string;
  expectedQuotaProvider?: string;
  /** Instructions retained ahead of the carried context, such as a daemon role charter. */
  standingInstructions?: string;
  actor?: { kind: "agent" | "principal" | "daemon"; id: string; label?: string };
  /** Presence marks an account-order switch and records the first safe return. */
  accountOrderReturnAfter?: string | null;
  includeResult?: boolean;
  validateScope?: AgentProfileSwitchInput["validateScope"];
  /** A worker recovery keeps the source tool restrictions and rejects an active reserve. */
  workerRecovery?: boolean;
  /**
   * The owner's answer in the app's switch confirmation to whether the new session may look up
   * earlier history from another vendor. Only the session handler sets it, and only after
   * `admitOwnerHistoryAnswer`; never read from the request.
   */
  ownerHistoryLookups?: boolean;
  /** The agent that asked for the switch, when an agent asked through the session. */
  callerAgentId?: string;
  /** This daemon's id, which the access ceiling's comparison needs. */
  serverId?: string;
}

export function switchAgentProfileCommand(
  dependencies: ProfileSwitchDependencies,
  target: ProfileSwitchTarget,
  options: ProfileSwitchOptions & { includeResult: true },
): Promise<AgentProfileSwitchResult>;
export function switchAgentProfileCommand(
  dependencies: ProfileSwitchDependencies,
  target: ProfileSwitchTarget,
  options?: ProfileSwitchOptions & { includeResult?: false },
): Promise<void>;
export function switchAgentProfileCommand(
  dependencies: ProfileSwitchDependencies,
  target: ProfileSwitchTarget,
  options: ProfileSwitchOptions,
): Promise<AgentProfileSwitchResult | void>;
export async function switchAgentProfileCommand(
  dependencies: ProfileSwitchDependencies,
  target: ProfileSwitchTarget,
  options?: ProfileSwitchOptions,
): Promise<AgentProfileSwitchResult | void> {
  let refusal: AgentProfileSwitchResult = { agentId: target.agentId, outcome: "refused" };
  let eligibleDryRun = false;
  try {
    const result = await executeSwitchCommand(dependencies, target, options, (source) => {
      refusal = source;
    });
    if (options?.includeResult) return result;
    // Callers without structured results must not mistake an eligible dry run for a switch.
    if (target.dryRun) {
      eligibleDryRun = true;
      throw new ProfileSwitchError(result.error ?? DRY_RUN_TARGET_UNCHECKED);
    }
    return undefined;
  } catch (error) {
    if (eligibleDryRun) throw error;
    const failure = {
      error: error instanceof Error ? error.message : String(error),
      refusalCode: profileSwitchRefusalCode(error),
    };
    logRefusal(dependencies.logger, "Profile switch refused", {
      agentId: target.agentId,
      actor: options?.actor ? { kind: options.actor.kind, id: options.actor.id } : null,
      sourceProvider: refusal.provider ?? null,
      requestedProvider: target.provider,
      requestedModel: target.model ?? null,
      requestedProfileId: target.profileId ?? null,
      dryRun: target.dryRun ?? false,
      refusalCode: switchRefusalLogCode(error),
    });
    if (!options?.includeResult) throw error;
    // A dry run never reaches the target, so it reports no settings that could pass for the target's.
    return target.dryRun
      ? {
          agentId: target.agentId,
          outcome: "refused",
          ...failure,
          preview: { sourceEligible: false, targetChecked: false },
        }
      : { ...refusal, ...failure };
  }
}

const DRY_RUN_TARGET_UNCHECKED =
  "The thread is eligible to switch. The target account was not checked; a dry run never contacts providers.";

/** A code that is safe to log: the refusal code, a known class, or one fixed label. */
export function switchRefusalLogCode(error: unknown): string {
  if (error instanceof ProfileSwitchError || error instanceof ProfileLaunchError) return error.code;
  return "unclassified";
}

/** Machine-readable refusal reason; errors outside switch preparation report `error`. */
export function profileSwitchRefusalCode(error: unknown): string {
  return error instanceof ProfileSwitchError ? error.code : "error";
}

/** Shown instead of the busy refusal when the requesting app predates stop-turn switching. */
export const OUTDATED_APP_SWITCH_ERROR =
  "This Vorteo tab or app is out of date. Reload or update it, then try again.";

/**
 * An app from before stop-turn switching cancels the turn and then sends a plain switch. When the
 * thread is still busy, "wait for the turn" is advice its dialog cannot act on: the button keeps
 * failing until the page is reloaded. Say so. Current apps and non-app callers keep the refusal.
 */
export function explainOutdatedAppRefusal(
  result: AgentProfileSwitchResult,
  client: { ownerApp: boolean; stopsTurn: boolean },
): AgentProfileSwitchResult {
  if (result.outcome !== "refused" || result.refusalCode !== "busy") return result;
  if (!client.ownerApp || client.stopsTurn) return result;
  return { ...result, error: OUTDATED_APP_SWITCH_ERROR };
}

/**
 * Coordinator requests, from the agent tool or CLI, always carry an explanation for the journal.
 */
function isCoordinatorRequest(target: ProfileSwitchTarget): boolean {
  return target.explanation !== undefined;
}

async function executeSwitchCommand(
  dependencies: ProfileSwitchDependencies,
  target: ProfileSwitchTarget,
  options: ProfileSwitchOptions | undefined,
  captureSource: (result: AgentProfileSwitchResult) => void,
): Promise<AgentProfileSwitchResult> {
  const { agentManager } = dependencies;
  const prepared = await prepareCommand(dependencies, target, options ?? {}, captureSource);
  if (prepared.dryRun) {
    return {
      agentId: target.agentId,
      outcome: "refused",
      error: DRY_RUN_TARGET_UNCHECKED,
      preview: { sourceEligible: true, targetChecked: false },
    };
  }
  const { input, record, settings } = prepared;
  const switched = await agentManager.switchAgentProfile(target.agentId, input);
  // A switch onto a chat-only profile left the thread without tools. Clear its Nodes through
  // the ordinary update so the change also reaches its helpers (cascadeNodeChanges).
  if (switched.config.toolAccess === "none" && record.config?.attachedNodeIds?.length)
    await agentManager.updateAgentMetadata(target.agentId, {
      attachedNodeIds: [],
      primaryNodeId: null,
    });
  const result = switchResult(
    target.agentId,
    "switched",
    switched.config,
    switched.lifecycle,
    switched.runtimeInfo,
  );
  // The marker is the one record of what was not kept, including what only the new session showed.
  const notKept = switched.profileSwitches?.at(-1)?.marker.settingsNotKept ?? [];
  const droppedFeatures = notKept
    .filter((setting) => setting.kind === "feature")
    .map((setting) => setting.id);
  if (droppedFeatures.length > 0) result.droppedFeatures = droppedFeatures;
  const text = switchJournalText({
    who: options?.actor && describeActor(dependencies, options.actor),
    account: describeAccount(settings, switched.provider, result.model),
    explanation: target.explanation,
    dropped: notKept.map((setting) => setting.label ?? setting.id),
  });
  if (text) {
    try {
      await agentManager.appendJournal(target.agentId, {
        entryId: randomUUID(),
        text,
        machineContext: JSON.stringify({
          actor: options?.actor,
          reason: target.explanation,
          from: record.provider,
          to: switched.provider,
          settingsNotKept: notKept,
        }),
      });
    } catch (error) {
      result.auditError = error instanceof Error ? error.message : String(error);
    }
  }
  return result;
}

/**
 * The thread's journal line for a switch, or null when there is nothing to record. An explained
 * switch by a known actor is recorded, and so is any switch that dropped a feature.
 */
function switchJournalText(input: {
  who: string | undefined;
  account: string;
  explanation: string | undefined;
  dropped: string[];
}): string | null {
  const { who, account, explanation, dropped } = input;
  if (dropped.length === 0 && !(who && explanation)) return null;
  const sentences = [`${who ?? "Vorteo"} switched the account to ${account}.`];
  if (explanation) sentences.push(explanation);
  if (dropped.length > 0)
    sentences.push(
      `The new account does not offer ${dropped.join(", ")}, so the switch dropped it.`,
    );
  return sentences.join(" ");
}

function switchResult(
  agentId: string,
  outcome: AgentProfileSwitchResult["outcome"],
  config: AgentSessionConfig,
  status: string,
  runtime?: AgentRuntimeInfo,
): AgentProfileSwitchResult {
  return {
    agentId,
    outcome,
    provider: config.provider,
    status,
    model: runtime?.model ?? config.model ?? null,
    modeId: runtime?.modeId ?? config.modeId ?? null,
    thinkingOptionId: runtime?.thinkingOptionId ?? config.thinkingOptionId ?? null,
    features: config.featureValues ?? {},
  };
}

/** Capture the live settings that a preserving switch or preview must recheck. */
function captureSwitchSource(
  agentManager: ProfileSwitchDependencies["agentManager"],
  target: ProfileSwitchTarget,
  record: StoredAgentRecord,
  input: {
    alwaysPreserve: boolean;
    namedProfile: boolean;
    providers: MutableDaemonConfig["providers"] | undefined;
  },
) {
  const live = agentManager.getAgent(target.agentId);
  const currentConfig = live?.config ?? {
    ...buildConfigOverrides(record),
    // An unloaded thread's Nodes come from its stored record, as they do when it resumes.
    ...threadNodeBinding(record.config ?? {}),
    provider: record.provider,
    cwd: record.cwd,
    title: record.title ?? undefined,
  };
  const preserveSource =
    input.alwaysPreserve ||
    (input.namedProfile &&
      isSameSwitchFamily({
        agentManager,
        sourceProvider: currentConfig.provider,
        targetProvider: target.provider,
        crossProviderRescue: {
          sourceConfig: currentConfig,
          sourcePersistenceProvider: record.persistence?.provider,
          sharedProviders: input.providers,
        },
      }));
  const expectedSource =
    live && (preserveSource || target.dryRun)
      ? structuredClone({
          config: live.config,
          runtimeInfo: live.runtimeInfo,
          workspaceId: live.workspaceId,
          currentModeId: live.currentModeId,
          features: live.features,
        })
      : undefined;
  const sourceConfig = expectedSource?.config ?? currentConfig;
  const sourceResult = structuredClone(
    switchResult(
      target.agentId,
      "refused",
      sourceConfig,
      live ? live.lifecycle : "closed",
      live?.runtimeInfo,
    ),
  );
  return { live, expectedSource, sourceConfig, sourceResult, preserveSource };
}

/** Archived and Vorteo-managed threads never switch accounts. */
function assertSwitchableRecord(record: StoredAgentRecord): void {
  if (record.archivedAt)
    throw new ProfileSwitchError("Restore this thread before switching accounts.", "archived");
  if (record.internal || record.config?.controllerExecutionId)
    throw new ProfileSwitchError(
      "This thread is managed by Vorteo and cannot switch accounts.",
      "managed",
    );
}

/** An account-order move is automatic; any other switch keeps the requested reason. */
function switchReason(target: ProfileSwitchTarget, options: ProfileSwitchOptions) {
  return options.accountOrderReturnAfter !== undefined
    ? ("auto" as const)
    : (target.reason ?? ("manual" as const));
}

function isNamedProfileSwitch(target: ProfileSwitchTarget, options: ProfileSwitchOptions): boolean {
  return Boolean(
    target.profileId &&
    !target.recordedContext &&
    !options.workerRecovery &&
    options.accountOrderReturnAfter === undefined,
  );
}

function switchSelection(target: ProfileSwitchTarget, options: ProfileSwitchOptions) {
  const coordinator = isCoordinatorRequest(target);
  const recordedContextOnly = target.recordedContext === true;
  const namedProfile = isNamedProfileSwitch(target, options);
  const allowRoutedFamilyChange = target.routeProfile === true && namedProfile && !coordinator;
  return {
    recordedContextOnly,
    namedProfile,
    allowRoutedFamilyChange,
    alwaysPreserve: coordinator || recordedContextOnly || allowRoutedFamilyChange,
  };
}

async function prepareCommand(
  dependencies: ProfileSwitchDependencies,
  target: ProfileSwitchTarget,
  options: ProfileSwitchOptions,
  captureSource: (result: AgentProfileSwitchResult) => void,
) {
  const { agentManager, agentStorage, providerSnapshotManager } = dependencies;
  await agentManager.waitForAgentClose(target.agentId);
  const record = await agentStorage.get(target.agentId);
  if (!record) throw new ProfileSwitchError(`Agent not found: ${target.agentId}`, "not-found");
  const settings = dependencies.getSharedProviderConfig?.();
  const providers = settings?.providers;
  const selection = switchSelection(target, options);
  const { recordedContextOnly, allowRoutedFamilyChange } = selection;
  const { live, expectedSource, sourceConfig, sourceResult, preserveSource } = captureSwitchSource(
    agentManager,
    target,
    record,
    {
      ...selection,
      providers,
    },
  );
  captureSource(sourceResult);
  assertSwitchableRecord(record);
  if (target.dryRun) {
    await agentManager.previewAgentProfile(target.agentId, {
      expectedSource,
      validateScope: options.validateScope,
      storedSource: live ? undefined : { record },
    });
    return { dryRun: true as const };
  }
  const preservedSettings = preserveSource
    ? effectiveSwitchSettings(sourceConfig, expectedSource, record)
    : undefined;
  if (preservedSettings) {
    captureSource({
      ...sourceResult,
      ...switchResult(
        target.agentId,
        "refused",
        { ...sourceConfig, ...preservedSettings },
        sourceResult.status ?? "closed",
      ),
    });
  }
  const history = (async function* () {
    if (record.persistence) {
      yield* providerSnapshotManager.readSessionHistory(record.persistence, sourceConfig);
    }
  })();
  const storedSource = live
    ? undefined
    : {
        record,
        rows: await agentManager.readStoredSwitchHistory(record, history),
      };
  const sourceFamilyContext: CrossProviderRescueContext = {
    sourceConfig,
    sourcePersistenceProvider: record.persistence?.provider,
    sharedProviders: providers,
  };
  const crossProviderRescue: CrossProviderRescueContext | undefined =
    preservedSettings && !recordedContextOnly
      ? {
          ...sourceFamilyContext,
          explicitTargetSelected: Boolean(target.profileId || target.model),
        }
      : undefined;
  const thread = threadSwitchSettings(sourceConfig, live, record);
  thread.modeMustStay =
    sourceConfig.toolAccess !== "none" &&
    isReadOnlyMode(
      agentManager.resolveStoredProviderFamily(sourceConfig.provider, sourceFamilyContext),
      thread.modeId,
    );
  // The owner's plain move reads the settings before the target's catalog loads. One changed
  // meanwhile, such as Bypass set to Always ask, must not be overwritten by the earlier reading.
  const assertSourceSettings =
    preservedSettings || !live
      ? undefined
      : () => {
          const now = agentManager.getAgent(target.agentId);
          const current = now && threadSwitchSettings(now.config, now, record);
          if (!current || !sameSwitchSettings(current, thread))
            throw new ProfileSwitchError(
              "The thread's settings changed. Retry the account switch.",
              "source-changed",
            );
        };
  const settingsNotKept: SettingNotKept[] = [];
  const reportNotKept = (notKept: SettingNotKept[]) => {
    settingsNotKept.splice(0, settingsNotKept.length, ...notKept);
  };
  const from = switchOrigin(target, record, live?.runtimeInfo, sourceConfig);
  let admittedPreservedSettings: AgentProfileSwitchInput["preservedSettings"] | undefined;
  let admitted = false;
  const admitResolvedTarget = async (resolvedConfig: AgentSessionConfig) => {
    admittedPreservedSettings = await effectiveSwitchAdmission({
      agentManager,
      agentId: record.id,
      sourceProvider: sourceConfig.provider,
      selection,
      sourceFamilyContext,
      preservedSettings,
      options,
      config: resolvedConfig,
    });
    admitted = true;
  };
  const config = await resolveCommandTarget({
    dependencies,
    target,
    options,
    source: sourceConfig,
    sourceModel: sourceSwitchModel(expectedSource, record),
    preservedSettings,
    thread,
    reportNotKept,
    crossProviderRescue,
    allowRoutedFamilyChange,
    admitTarget: admitResolvedTarget,
  });
  // Recovery can use cached model sizes without waiting for catalog discovery.
  const targetModels = await dependencies.providerSnapshotManager
    .listModels({
      cwd: config.cwd,
      provider: config.provider,
      wait: !recordedContextOnly,
    })
    .catch((error: unknown) => {
      if (!recordedContextOnly) throw error;
      return [];
    });
  const effectivePreservedSettings = admitted
    ? admittedPreservedSettings
    : await effectiveSwitchAdmission({
        agentManager,
        agentId: record.id,
        sourceProvider: sourceConfig.provider,
        selection,
        sourceFamilyContext,
        preservedSettings,
        options,
        config,
      });
  const input = {
    validateScope: options.validateScope,
    expectedSource,
    preservedSettings: effectivePreservedSettings,
    settingsNotKept,
    assertSourceSettings,
    carriedFeatures: { sourceFeatures: thread.features, strict: target.strictFeatures === true },
    crossProviderRescue,
    storedSource,
    config,
    targetModels,
    reason: switchReason(target, options),
    accountOrderReturnAfter: options.accountOrderReturnAfter,
    carriedContextChars: 0,
    recordedContextOnly,
    expectedSwitchId: target.expectedSwitchId,
    ...(options.ownerHistoryLookups !== undefined
      ? { ownerHistoryLookups: options.ownerHistoryLookups }
      : {}),
    carryContext: (context: string) =>
      formatWithFreshBoundary({
        from: describeAccount(settings, from.provider, from.model),
        to:
          recordedContextOnly || target.routeProfile
            ? describeAccount(settings, config.provider, config.model)
            : describeAccount(settings, target.provider, target.model),
        context,
      }),
  };
  assertQuotaTarget(options, input.config);
  return { dryRun: false as const, input, record, settings };
}

/** Checks the settings the resolved account would run and returns the settings it must preserve. */
async function effectiveSwitchAdmission(input: {
  agentManager: ProfileSwitchDependencies["agentManager"];
  agentId: string;
  sourceProvider: AgentSessionConfig["provider"];
  selection: ReturnType<typeof switchSelection>;
  sourceFamilyContext: CrossProviderRescueContext;
  preservedSettings: AgentProfileSwitchInput["preservedSettings"];
  options: ProfileSwitchOptions;
  config: AgentSessionConfig;
}): Promise<AgentProfileSwitchInput["preservedSettings"]> {
  const { agentManager, agentId, sourceProvider, selection, sourceFamilyContext, config } = input;
  const sameFamily = isSameSwitchFamily({
    agentManager,
    sourceProvider,
    targetProvider: config.provider,
    crossProviderRescue: sourceFamilyContext,
  });
  const routedAcrossFamily = selection.allowRoutedFamilyChange && !sameFamily;
  const preserved = resolveEffectivePreservedSettings({
    ...selection,
    sameFamily,
    preservedSettings: input.preservedSettings,
    config,
  });
  // The thread takes the profile's settings, which may widen it: judge them first.
  await assertSwitchWithinCeiling(agentManager, agentId, routedAcrossFamily ? config : preserved, {
    options: input.options,
    providers: sourceFamilyContext.sharedProviders,
    preservedSettings: input.preservedSettings,
    targetProvider: routedAcrossFamily ? config.provider : undefined,
  });
  return input.preservedSettings && !routedAcrossFamily ? preserved : undefined;
}

function assertQuotaTarget(options: ProfileSwitchOptions, config: AgentSessionConfig): void {
  if (options.expectedQuotaProvider && config.provider !== options.expectedQuotaProvider)
    throw new ProfileSwitchError("The account changed after quota selection.", "source-changed");
  if (options.expectedQuotaModel && config.model !== options.expectedQuotaModel)
    throw new ProfileSwitchError(
      "The model changed after quota selection. Select the account again.",
      "source-changed",
    );
}

/**
 * A same-family named switch checks the resolved target's actual settings. Account moves use
 * the preserved source settings.
 */
function resolveEffectivePreservedSettings(input: {
  sameFamily: boolean;
  namedProfile: boolean;
  recordedContextOnly: boolean;
  preservedSettings: AgentProfileSwitchInput["preservedSettings"];
  config: AgentSessionConfig;
}): AgentProfileSwitchInput["preservedSettings"] {
  if (input.recordedContextOnly) return undefined;
  if (!input.namedProfile || !input.sameFamily) return input.preservedSettings;
  return {
    modeId: input.config.modeId,
    thinkingOptionId: input.config.thinkingOptionId,
    featureValues: input.config.featureValues,
    fromNamedProfile: true,
  };
}

function isSameSwitchFamily(input: {
  agentManager: ProfileSwitchDependencies["agentManager"];
  sourceProvider: AgentSessionConfig["provider"];
  targetProvider: AgentSessionConfig["provider"];
  crossProviderRescue: CrossProviderRescueContext | undefined;
}): boolean {
  if (input.sourceProvider === input.targetProvider) return true;
  const sourceFamily = input.agentManager.resolveStoredProviderFamily(
    input.sourceProvider,
    input.crossProviderRescue,
  );
  const targetFamily = input.agentManager.resolveStoredProviderFamily(input.targetProvider, {
    sharedProviders: input.crossProviderRescue?.sharedProviders,
  });
  return sourceFamily !== null && sourceFamily === targetFamily;
}

/** A switch onto a named profile may not raise the thread above its creator or the asker. */
async function assertSwitchWithinCeiling(
  agentManager: ProfileSwitchDependencies["agentManager"],
  agentId: string,
  next: Pick<AgentSessionConfig, "modeId" | "featureValues"> | undefined,
  context: {
    options: ProfileSwitchOptions;
    providers: MutableDaemonConfig["providers"] | undefined;
    /** The thread's own settings: when the switch keeps them, there is nothing to judge. */
    preservedSettings: Pick<AgentSessionConfig, "modeId" | "featureValues"> | undefined;
    targetProvider?: AgentSessionConfig["provider"];
  },
): Promise<void> {
  if (!next || next === context.preservedSettings) return;
  const { options } = context;
  const refusal = await agentManager.profileSwitchCeilingRefusal({
    agentId,
    callerAgentId:
      options.callerAgentId ?? (options.actor?.kind === "agent" ? options.actor.id : undefined),
    next: { modeId: next.modeId ?? null, featureValues: next.featureValues ?? {} },
    targetProvider: context.targetProvider,
    serverId: options.serverId,
    providers: context.providers,
  });
  if (refusal) throw new ProfileSwitchError(refusal, "incompatible-target");
}

/**
 * The account the new session is told the thread came from. Recorded context in place of a
 * carried session comes from the account that session was carried from, not the one it stays on.
 */
function switchOrigin(
  target: ProfileSwitchTarget,
  record: StoredAgentRecord,
  runtime: AgentRuntimeInfo | undefined,
  source: AgentSessionConfig,
): { provider: string; model?: string | null } {
  const carriedFrom = target.recordedContext
    ? record.profileSwitches?.at(-1)?.marker.from
    : undefined;
  return carriedFrom ?? { provider: record.provider, model: runtime?.model ?? source.model };
}

/** Bounds the redraws; the context holding even one random 128-bit token is not expected. */
const BOUNDARY_ATTEMPTS = 4;

/** Switch instructions behind a boundary token that the recorded context does not contain. */
function formatWithFreshBoundary(
  input: Omit<SwitchInstructionsInput, "boundary">,
): SwitchInstructions {
  for (let attempt = 0; attempt < BOUNDARY_ATTEMPTS; attempt += 1) {
    const instructions = formatSwitchInstructions({ ...input, boundary: newBoundaryToken() });
    if (instructions !== null) return instructions;
  }
  throw new Error("Could not draw a boundary token that the recorded context does not contain");
}

async function resolveCommandTarget(input: {
  dependencies: ProfileSwitchDependencies;
  target: ProfileSwitchTarget;
  options: ProfileSwitchOptions;
  source: AgentSessionConfig;
  sourceModel: string | undefined;
  preservedSettings: AgentProfileSwitchInput["preservedSettings"];
  /** The thread's own settings in force, with its account's feature definitions. */
  thread: ThreadSwitchSettings;
  reportNotKept: SwitchPreservation["report"];
  crossProviderRescue?: CrossProviderRescueContext;
  allowRoutedFamilyChange: boolean;
  admitTarget?: (config: AgentSessionConfig) => Promise<void>;
}): Promise<AgentSessionConfig> {
  const {
    dependencies,
    target,
    options,
    source,
    sourceModel,
    preservedSettings,
    thread,
    reportNotKept,
    crossProviderRescue,
    allowRoutedFamilyChange,
    admitTarget,
  } = input;
  if (options.workerRecovery && source.quotaReserve)
    throw new ProfileSwitchError(
      "This worker has a quota reserve. Reopen it through the owner's quota controls.",
      "incompatible-target",
    );
  if (target.recordedContext) {
    // Older clients still send target settings. Only the thread's own frozen launch and
    // current settings apply when it stays on the same account.
    const systemPrompt = workerStandingInstructions(source.systemPrompt);
    return { ...source, ...preservedSettings, model: sourceModel, systemPrompt };
  }
  const preserveProfile = options.workerRecovery || options.accountOrderReturnAfter !== undefined;
  // Without settings to preserve this is the owner's plain account move, which keeps each
  // setting the target offers and is never refused over a permission mode or thinking level.
  const preservation: SwitchPreservation = {
    sourceProvider: source.provider,
    sourceModel,
    settings: preservedSettings ?? {
      modeId: thread.modeId,
      thinkingOptionId: thread.thinkingOptionId,
      featureValues: thread.featureValues,
    },
    sourceFeatures: thread.features,
    sourceProviderOptions: source.providerOptions,
    strictFeatures: target.strictFeatures === true,
    frozenWorker: preserveProfile ? source.profileLaunch : undefined,
    rescueContext: crossProviderRescue,
    report: reportNotKept,
    keepOffered: preservedSettings ? undefined : thread,
  };
  return resolveProfileSwitchConfig(
    dependencies,
    switchTargetConfig(target, source, options),
    preservation,
    target.routeProfile === true
      ? {
          sourceProvider: source.provider,
          accountChosenByOwner: target.accountChosenByOwner === true,
          allowFamilyChange: allowRoutedFamilyChange,
        }
      : undefined,
    admitTarget,
  );
}

function switchTargetConfig(
  target: ProfileSwitchTarget,
  source: AgentSessionConfig,
  options: ProfileSwitchOptions,
): AgentSessionConfig {
  const keepRestrictions = options.workerRecovery || options.accountOrderReturnAfter !== undefined;
  return {
    provider: target.provider,
    cwd: source.cwd,
    title: source.title,
    mcpServers: source.mcpServers,
    systemPrompt: keepRestrictions
      ? workerStandingInstructions(source.systemPrompt)
      : options.standingInstructions,
    ...(keepRestrictions ? { toolAccess: source.toolAccess, toolPolicy: source.toolPolicy } : {}),
    ...(target.profileId ? { profileId: target.profileId } : {}),
    ...(target.model ? { model: target.model } : {}),
    ...(target.thinkingOptionId ? { thinkingOptionId: target.thinkingOptionId } : {}),
    ...threadNodeBinding(source),
  };
}

/**
 * Which Nodes a thread may use, the certificates they were pinned to, its primary Node and the
 * prefer-remote choice belong to the thread, not to the account it runs on. Every switch keeps
 * them exactly: by the owner, by an agent's tool call, or by Vorteo after a usage limit. It never
 * adds one, so a switch cannot widen what the thread can reach.
 */
function threadNodeBinding(
  source: Pick<
    AgentSessionConfig,
    | "nodePolicy"
    | "nodeSelectionAtCreate"
    | "attachedNodeIds"
    | "attachedNodeFingerprints"
    | "primaryNodeId"
    | "hostExcluded"
  >,
): Pick<
  AgentSessionConfig,
  | "nodePolicy"
  | "nodeSelectionAtCreate"
  | "attachedNodeIds"
  | "attachedNodeFingerprints"
  | "primaryNodeId"
  | "hostExcluded"
> {
  return {
    ...(source.nodePolicy ? { nodePolicy: { ...source.nodePolicy } } : {}),
    ...(source.nodeSelectionAtCreate ? { nodeSelectionAtCreate: true as const } : {}),
    ...(source.attachedNodeIds !== undefined
      ? { attachedNodeIds: [...source.attachedNodeIds] }
      : {}),
    ...(source.attachedNodeFingerprints !== undefined
      ? { attachedNodeFingerprints: { ...source.attachedNodeFingerprints } }
      : {}),
    ...(source.primaryNodeId !== undefined ? { primaryNodeId: source.primaryNodeId } : {}),
    ...(source.hostExcluded !== undefined ? { hostExcluded: source.hostExcluded } : {}),
  };
}

function describeActor(
  dependencies: ProfileSwitchDependencies,
  actor: NonNullable<ProfileSwitchOptions["actor"]>,
): string {
  if (actor.kind === "daemon") return "Vorteo";
  if (actor.kind === "agent") {
    const title = dependencies.agentManager.getAgent(actor.id)?.config.title;
    return title ? `Thread “${title}”` : "The requesting thread";
  }
  return actor.id === "owner"
    ? "The owner"
    : `Service principal “${actor.label ?? "unavailable label"}”`;
}

type LiveSwitchSettings = Pick<
  NonNullable<AgentProfileSwitchInput["expectedSource"]>,
  "runtimeInfo" | "currentModeId" | "features"
>;

/** The settings in force on the thread: what the session reports, over what was stored. */
function currentSwitchSettings(
  config: AgentSessionConfig,
  source: LiveSwitchSettings | undefined,
  record: StoredAgentRecord,
) {
  const runtime = source ? source.runtimeInfo : record.runtimeInfo;
  const currentModeId = source ? source.currentModeId : record.lastModeId;
  const features = (source ? source.features : record.features) ?? [];
  const featureValues: Record<string, unknown> = { ...config.featureValues };
  for (const feature of features) featureValues[feature.id] = feature.value;
  return { modeId: currentModeId ?? runtime?.modeId ?? config.modeId, features, featureValues };
}

/** The thread's own settings in force, with the names and defaults its account gives them. */
function threadSwitchSettings(
  config: AgentSessionConfig,
  live: (LiveSwitchSettings & { availableModes: readonly AgentMode[] }) | null | undefined,
  record: StoredAgentRecord,
): ThreadSwitchSettings {
  const { modeId, features, featureValues } = currentSwitchSettings(
    config,
    live ?? undefined,
    record,
  );
  return {
    modeId,
    modeLabel: live?.availableModes.find((mode) => mode.id === modeId)?.label,
    thinkingOptionId: config.thinkingOptionId,
    featureValues,
    features,
  };
}

function sameSwitchSettings(a: ThreadSwitchSettings, b: ThreadSwitchSettings): boolean {
  return (
    a.modeId === b.modeId &&
    a.thinkingOptionId === b.thinkingOptionId &&
    isDeepStrictEqual(a.featureValues, b.featureValues)
  );
}

function effectiveSwitchSettings(
  config: AgentSessionConfig,
  source: AgentProfileSwitchInput["expectedSource"],
  record: StoredAgentRecord,
): NonNullable<AgentProfileSwitchInput["preservedSettings"]> {
  const { modeId, featureValues } = currentSwitchSettings(config, source, record);
  for (const [id, value] of Object.entries(featureValues)) {
    // An empty value is no value: nothing to carry, so it never stops a switch.
    if (value === undefined || value === null) {
      delete featureValues[id];
    } else if (typeof value !== "boolean" && typeof value !== "string") {
      throw new ProfileSwitchError(
        `Cannot preserve feature '${id}': its value is neither on, off nor a named choice. Set it on the thread (update_agent settings.features), then switch again.`,
        "unknown-setting",
      );
    }
  }
  return {
    modeId,
    // Thinking follows the owner's stored choice; mode follows what is actually in force.
    thinkingOptionId: config.thinkingOptionId,
    featureValues,
  };
}

export function sourceSwitchModel(
  live:
    | Pick<NonNullable<AgentProfileSwitchInput["expectedSource"]>, "config" | "runtimeInfo">
    | null
    | undefined,
  record: StoredAgentRecord,
): string | undefined {
  const source = live ?? record;
  return source.config?.model ?? source.runtimeInfo?.model ?? undefined;
}
