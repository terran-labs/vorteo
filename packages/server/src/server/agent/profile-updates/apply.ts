import { genericEntryServes } from "../create-agent/profile.js";
import { resolveProfileLineMode } from "@getpaseo/protocol/profile-permission-level";
import { isDeepStrictEqual } from "node:util";
import {
  profileModels,
  resolveProfileNodeAccess,
  withProfileModels,
  type AgentProfile,
  type ProfileLibrary,
  type ProfileModelEntry,
} from "@getpaseo/protocol/agent-profile";
import type {
  AgentProfileThreadSkillChange,
  AgentProfileThreadUpdateItem,
  MutableDaemonConfig,
} from "@getpaseo/protocol/messages";
import { resolveProfileReference } from "@getpaseo/protocol/profile-library-migration";
import {
  canonicalProfileId,
  resolveProviderType,
  sharedProfileDefinitions,
} from "@getpaseo/protocol/provider-preferences";
import {
  DEFAULT_QUOTA_RESERVE_POLICY,
  parseQuotaReservePolicy,
  type QuotaReserveConfig,
  type QuotaReservePolicy,
} from "@getpaseo/protocol/quota-reserve";
import type { SkillPolicy, SkillSnapshot } from "@getpaseo/protocol/skill-library";
import type { AdmittedProfileConfig } from "../../execution-installation/profiles/admission.js";
import {
  availableInstallationDefinitions,
  captureSkillPolicy,
  isRestricted,
  sessionSkillSnapshot,
  type InstallationSkillScope,
} from "../../orchestration-skills/internal/policy.js";
import {
  refreshSkillSnapshot,
  shippedSkillHashes,
} from "../../orchestration-skills/internal/refresh.js";
import type { AgentSessionConfig } from "../agent-sdk-types.js";
import { launchAntigravityHome, launchCodexHome } from "../create-agent/create.js";
import { ProfileLaunchError, resolveWorkerProfile } from "../create-agent/profile.js";
import { managedWorkerLimit } from "../worker-limit.js";
import { profileDelegationOff, profileWorkerLinks } from "@getpaseo/protocol/agent-profile";

const DEFAULT_SKILL_POLICY: SkillPolicy = { mode: "inherit", include: [], exclude: [] };

export interface ThreadProfileDrift {
  readonly instructionsChanged: boolean;
  readonly skillPolicyChanged: boolean;
  readonly helperCapsChanged: boolean;
  readonly quotaReserveChanged: boolean;
  readonly effortAndPermissionsChanged: boolean;
  readonly nodeAccessRequiresRecreate: boolean;
}

export interface EvaluatedHelperCapsUpdate {
  readonly maxWorkers: number | undefined;
  readonly uncappedWorkers: boolean | undefined;
  readonly workerProfileId: string | undefined;
  readonly workerProfileIds: string[] | undefined;
  /** The saved profile's delegation setting; `"off"` stops the thread starting workers. */
  readonly delegation: string | undefined;
  readonly worker: AgentProfile | undefined;
  readonly workers: AgentProfile[] | undefined;
}

export interface EvaluatedEffortAndPermissionsUpdate {
  readonly modeId: string | undefined;
  readonly modeChanged: boolean;
  readonly thinkingOptionId: string | undefined;
  readonly thinkingChanged: boolean;
  readonly featureValues: Record<string, unknown> | undefined;
  readonly featuresChanged: boolean;
  readonly matchedEntryIndex: number;
}

export interface EvaluatedThreadProfileUpdate {
  readonly item: AgentProfileThreadUpdateItem;
  readonly hasChanges: boolean;
  readonly nextSystemPrompt: string | undefined;
  readonly nextInstructions: string | undefined;
  readonly nextSkillPolicy: SkillPolicy | undefined;
  /** Defined when skills changed: a `SkillSnapshot` to record, or `null` to clear a prior snapshot. */
  readonly nextSkillSnapshot: SkillSnapshot | null | undefined;
  readonly nextHelperCaps: EvaluatedHelperCapsUpdate | undefined;
  readonly nextQuotaReservePolicy: QuotaReservePolicy | undefined;
  readonly nextQuotaReserve: QuotaReserveConfig | undefined;
  readonly nextEffortAndPermissions: EvaluatedEffortAndPermissionsUpdate | undefined;
  readonly nextProfileName: string;
  readonly nextProfileNotes: string | undefined;
}

export interface EvaluateThreadProfileUpdateOptions {
  readonly agentId: string;
  readonly config: AgentSessionConfig;
  readonly savedProfile: AgentProfile;
  readonly settings?: AdmittedProfileConfig;
  readonly installation?: InstallationSkillScope;
  readonly home?: string;
  readonly applyInstructions?: boolean;
  readonly applySkills?: boolean;
  readonly applyHelperCaps?: boolean;
  readonly applyQuotaReserve?: boolean;
  readonly applyEffortAndPermissions?: boolean;
  readonly shipped?: ReadonlyMap<string, string>;
  readonly nowIso?: string;
}

export interface ProfileDriftContext {
  readonly config?: Pick<
    AgentSessionConfig,
    "provider" | "model" | "modeId" | "thinkingOptionId" | "featureValues" | "quotaReserve"
  >;
  readonly providers?: MutableDaemonConfig["providers"];
}

/**
 * Replaces the leading profile `instructions` block in `currentSystemPrompt` while preserving any
 * custom thread `systemPrompt` and frozen worker-supervision instructions appended after it.
 */
export function replaceLeadingProfileInstructions(
  currentSystemPrompt: string | undefined,
  previousInstructions: string | undefined,
  nextInstructions: string | undefined,
): string | undefined {
  const current = currentSystemPrompt?.trim() ?? "";
  const prev = previousInstructions?.trim() ?? "";
  const next = nextInstructions?.trim() ?? "";
  let remainder = current;
  if (prev) {
    if (current === prev) remainder = "";
    else if (current.startsWith(`${prev}\n\n`)) remainder = current.slice(prev.length + 2).trim();
  }
  return [next, remainder].filter(Boolean).join("\n\n") || undefined;
}

function normalizeSkillPolicy(policy: SkillPolicy | undefined): SkillPolicy {
  if (!policy) return DEFAULT_SKILL_POLICY;
  if (policy.mode === "inherit") {
    return {
      mode: "inherit",
      include: [...new Set(policy.include)].sort(),
      exclude: [...new Set(policy.exclude)].sort(),
    };
  }
  if (policy.mode === "selected") {
    return {
      mode: "selected",
      skills: [...new Set(policy.skills)].sort(),
    };
  }
  return { mode: "none" };
}

type NormalizedWorkerTeam =
  | { kind: "none" }
  | { kind: "disabled" }
  | { kind: "single"; id: string }
  | { kind: "team"; ids: string[] };

function normalizeWorkerTeam(profile: AgentProfile): NormalizedWorkerTeam {
  // Only the profile's own setting disables. An empty list of links equals an absent one.
  if (profileDelegationOff(profile)) return { kind: "disabled" };
  const ids = [
    ...new Set((profile.workerProfileIds ?? []).map((id) => id.trim()).filter(Boolean)),
  ].sort();
  if (ids.length > 0) return { kind: "team", ids };
  // A saved list, even an empty one, replaces the older single slot.
  const single =
    profile.workerProfileIds === undefined ? profile.workerProfileId?.trim() : undefined;
  if (single) return { kind: "single", id: single };
  return { kind: "none" };
}

function normalizeQuotaReservePolicy(policy: QuotaReservePolicy | undefined): QuotaReservePolicy {
  return policy ? structuredClone(policy) : structuredClone(DEFAULT_QUOTA_RESERVE_POLICY);
}

function normalizeOptionalString(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeFeatureValues(
  values: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!values) return undefined;
  const entries = Object.entries(values)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return undefined;
  return Object.fromEntries(entries);
}

function findMatchingModelEntry(
  profile: AgentProfile,
  targetProvider: string,
  targetProviderType: string,
  targetModel: string | undefined,
  providers: MutableDaemonConfig["providers"] | undefined,
): { entry: ProfileModelEntry; index: number } | undefined {
  const models = profileModels(profile);
  const normalizedModel = normalizeOptionalString(targetModel);
  const exactProvider = (entry: ProfileModelEntry) => entry.provider === targetProvider;
  // Another account's line never serves this thread: only a generic line of its type does.
  const familyProvider = (entry: ProfileModelEntry) =>
    genericEntryServes(entry.provider, targetProvider, providers) &&
    resolveProviderType(entry.provider, providers ?? {}) === targetProviderType;

  if (normalizedModel) {
    // Check exact account/gateway ID before provider family so Direct Claude vs. Gateway entries
    // carrying the same model name never shadow each other.
    const exactAccountIndex = models.findIndex(
      (entry) => exactProvider(entry) && normalizeOptionalString(entry.model) === normalizedModel,
    );
    if (exactAccountIndex !== -1) {
      return { entry: models[exactAccountIndex]!, index: exactAccountIndex };
    }
    const familyIndex = models.findIndex(
      (entry) => familyProvider(entry) && normalizeOptionalString(entry.model) === normalizedModel,
    );
    if (familyIndex !== -1) {
      return { entry: models[familyIndex]!, index: familyIndex };
    }
  }
  const exactInheritIndex = models.findIndex(
    (entry) => exactProvider(entry) && !normalizeOptionalString(entry.model),
  );
  if (exactInheritIndex !== -1) {
    return { entry: models[exactInheritIndex]!, index: exactInheritIndex };
  }
  const familyInheritIndex = models.findIndex(
    (entry) => familyProvider(entry) && !normalizeOptionalString(entry.model),
  );
  if (familyInheritIndex !== -1) {
    return { entry: models[familyInheritIndex]!, index: familyInheritIndex };
  }
  return undefined;
}

function resolveMatchingModelPair(
  frozen: AgentProfile,
  saved: AgentProfile,
  context?: ProfileDriftContext,
): {
  frozenEntry: ProfileModelEntry | undefined;
  savedEntry: ProfileModelEntry | undefined;
  frozenIndex: number;
} {
  const providers = context?.providers;
  if (context?.config) {
    const providerType = resolveProviderType(context.config.provider, providers ?? {});
    const savedMatch = findMatchingModelEntry(
      saved,
      context.config.provider,
      providerType,
      context.config.model,
      providers,
    );
    if (!savedMatch) return { frozenEntry: undefined, savedEntry: undefined, frozenIndex: -1 };
    const frozenMatch = findMatchingModelEntry(
      frozen,
      context.config.provider,
      providerType,
      context.config.model,
      providers,
    );
    return {
      frozenEntry: frozenMatch?.entry,
      savedEntry: savedMatch.entry,
      frozenIndex: frozenMatch?.index ?? 0,
    };
  }
  const firstFrozen = profileModels(frozen)[0];
  if (!firstFrozen) return { frozenEntry: undefined, savedEntry: undefined, frozenIndex: -1 };
  const providerType = resolveProviderType(firstFrozen.provider, providers ?? {});
  const savedMatch = findMatchingModelEntry(
    saved,
    firstFrozen.provider,
    providerType,
    firstFrozen.model,
    providers,
  );
  if (!savedMatch) return { frozenEntry: undefined, savedEntry: undefined, frozenIndex: -1 };
  return { frozenEntry: firstFrozen, savedEntry: savedMatch.entry, frozenIndex: 0 };
}

function normalizedEntrySettings(entry: ProfileModelEntry | undefined) {
  return {
    modeId: normalizeOptionalString(entry?.modeId),
    thinkingOptionId: normalizeOptionalString(entry?.thinkingOptionId),
    featureValues: normalizeFeatureValues(entry?.featureValues),
  };
}

/**
 * The saved line's settings, with its mode under the profile's permission level: the same rule a
 * launch uses (resolveProfileLineMode). A line that cannot run at the level, or a level this
 * build does not know, is refused rather than applied.
 */
function savedEntrySettings(
  saved: AgentProfile,
  entry: ProfileModelEntry,
  context: ProfileDriftContext | undefined,
) {
  const settings = normalizedEntrySettings(entry);
  const provider = context?.config?.provider ?? entry.provider;
  const result = resolveProfileLineMode(
    saved,
    entry,
    resolveProviderType(provider, context?.providers ?? {}),
  );
  if (result.kind === "cannot-run" || result.kind === "unknown-level")
    throw new Error(
      "The saved profile's permission level has no mode for this thread's model. Change the profile.",
    );
  return { ...settings, modeId: normalizeOptionalString(result.modeId) };
}

/**
 * Detects drift between a thread's frozen `profileLaunch.profile` snapshot and the current saved
 * profile across all five lossless rules (instructions, skill policy, helper caps, quota reserve,
 * and default effort/permissions for the thread's matching model). Node access changes are
 * explicitly separated because they always require recreating the thread rather than mutating a
 * running session, and AI model swaps are intentionally never triggered here.
 */
export function detectProfileDrift(
  frozen: AgentProfile,
  saved: AgentProfile,
  context?: ProfileDriftContext,
): ThreadProfileDrift {
  const instructionsChanged =
    (frozen.instructions?.trim() ?? "") !== (saved.instructions?.trim() ?? "");
  const skillPolicyChanged = !isDeepStrictEqual(
    normalizeSkillPolicy(frozen.skillPolicy),
    normalizeSkillPolicy(saved.skillPolicy),
  );
  const helperCapsChanged =
    managedWorkerLimit(frozen) !== managedWorkerLimit(saved) ||
    !isDeepStrictEqual(normalizeWorkerTeam(frozen), normalizeWorkerTeam(saved));
  const currentEffectiveReserve = normalizeQuotaReservePolicy(
    context?.config?.quotaReserve?.policy ?? frozen.quotaReservePolicy,
  );
  const savedEffectiveReserve = normalizeQuotaReservePolicy(saved.quotaReservePolicy);
  const quotaReserveChanged = !isDeepStrictEqual(currentEffectiveReserve, savedEffectiveReserve);

  const pair = resolveMatchingModelPair(frozen, saved, context);
  const effortAndPermissionsChanged = pair.savedEntry
    ? !isDeepStrictEqual(
        normalizedEntrySettings(pair.frozenEntry),
        savedEntrySettings(saved, pair.savedEntry, context),
      )
    : false;

  const nodeAccessRequiresRecreate = !isDeepStrictEqual(
    resolveProfileNodeAccess(frozen.nodeAccess),
    resolveProfileNodeAccess(saved.nodeAccess),
  );
  return {
    instructionsChanged,
    skillPolicyChanged,
    helperCapsChanged,
    quotaReserveChanged,
    effortAndPermissionsChanged,
    nodeAccessRequiresRecreate,
  };
}

/** Computes concrete skill additions, updates, and removals between two snapshots. */
export function diffSkillSnapshots(
  before: SkillSnapshot | undefined,
  after: SkillSnapshot | null | undefined,
): AgentProfileThreadSkillChange[] {
  const prevByName = new Map((before?.skills ?? []).map((skill) => [skill.name, skill]));
  const nextByName = new Map((after?.skills ?? []).map((skill) => [skill.name, skill]));
  const changes: AgentProfileThreadSkillChange[] = [];
  for (const [name, next] of nextByName) {
    const prev = prevByName.get(name);
    if (!prev) {
      changes.push({ change: "added", name, version: next.sha256.slice(0, 7) });
    } else if (prev.sha256 !== next.sha256) {
      changes.push({ change: "updated", name, version: next.sha256.slice(0, 7) });
    }
  }
  for (const [name, prev] of prevByName) {
    if (!nextByName.has(name)) {
      changes.push({ change: "removed", name, version: prev.sha256.slice(0, 7) });
    }
  }
  return changes.sort((a, b) => a.name.localeCompare(b.name));
}

/** Finds the latest saved profile definition matching a canonical or earlier profile reference. */
export function resolveSavedProfileForUpdate(
  profileId: string,
  settings: AdmittedProfileConfig | undefined,
): AgentProfile | undefined {
  if (!settings) return undefined;
  const library: ProfileLibrary | undefined = settings.profileLibrary;
  if (library) {
    const resolved = resolveProfileReference(library, profileId, settings.providers);
    if (resolved) return resolved;
  }
  if (settings.sharedProviderPreferences) {
    const canonical = canonicalProfileId(
      profileId,
      settings.sharedProviderPreferences,
      settings.providers,
    );
    const shared = sharedProfileDefinitions(settings.sharedProviderPreferences, settings.providers);
    const found = shared.find((entry) => entry.id === canonical || entry.id === profileId);
    if (found) return found;
  }
  return (settings.agentProfiles ?? []).find((entry) => entry.id === profileId);
}

/** True when a thread's frozen launch profile matches a target canonical profile ID (including aliases). */
export function threadMatchesProfileId(
  config: AgentSessionConfig,
  targetProfileId: string,
  settings: AdmittedProfileConfig | undefined,
): boolean {
  const launchId = config.profileLaunch?.profile.id;
  if (!launchId) return false;
  if (launchId === targetProfileId) return true;
  const resolvedLaunch = resolveSavedProfileForUpdate(launchId, settings)?.id ?? launchId;
  const resolvedTarget =
    resolveSavedProfileForUpdate(targetProfileId, settings)?.id ?? targetProfileId;
  return resolvedLaunch === resolvedTarget;
}

function buildNextHelperCaps(
  frozenProfile: AgentProfile,
  savedProfile: AgentProfile,
  currentLaunch: NonNullable<AgentSessionConfig["profileLaunch"]>,
  settings: AdmittedProfileConfig | undefined,
): EvaluatedHelperCapsUpdate | { error: string } {
  const teamChanged = !isDeepStrictEqual(
    normalizeWorkerTeam(frozenProfile),
    normalizeWorkerTeam(savedProfile),
  );
  let workers = currentLaunch.workers ? structuredClone(currentLaunch.workers) : undefined;
  let worker = currentLaunch.worker ? structuredClone(currentLaunch.worker) : undefined;
  if (teamChanged) {
    workers = undefined;
    worker = undefined;
    const candidates = settings?.agentProfiles ?? [];
    try {
      const links = profileWorkerLinks(savedProfile);
      if (profileDelegationOff(savedProfile)) {
        // Delegation off freezes no workers.
      } else if (links) {
        workers = links.map((id) => resolveWorkerProfile(savedProfile, id, candidates, settings));
      } else if (
        savedProfile.workerProfileIds === undefined &&
        savedProfile.workerProfileId?.trim()
      ) {
        worker = resolveWorkerProfile(
          savedProfile,
          savedProfile.workerProfileId.trim(),
          candidates,
          settings,
        );
      }
    } catch (error) {
      if (!(error instanceof ProfileLaunchError)) throw error;
      // A member that cannot start would silently shrink the team, or switch delegation off.
      return { error: `Helper team not updated: ${error.message} (${error.profileId})` };
    }
  }
  return {
    maxWorkers: savedProfile.maxWorkers,
    uncappedWorkers: savedProfile.uncappedWorkers,
    workerProfileId: savedProfile.workerProfileId,
    workerProfileIds: savedProfile.workerProfileIds
      ? [...savedProfile.workerProfileIds]
      : undefined,
    delegation: savedProfile.delegation,
    worker,
    workers,
  };
}

function buildNextQuotaReserve(
  current: QuotaReserveConfig | undefined,
  savedPolicy: QuotaReservePolicy | undefined,
  nowIso: string,
): QuotaReserveConfig | undefined {
  const effectivePolicy = normalizeQuotaReservePolicy(savedPolicy);
  if (current) {
    const nextRevision = current.state.revision + 1;
    // Clearing reserve protection lifts an active cruise/usage hold back to ready while preserving
    // any explicit stopped state so a profile edit never silently bypasses a manual or redline stop.
    const nextState =
      effectivePolicy.kind === "off" && current.state.kind === "held"
        ? { kind: "ready" as const, revision: nextRevision, changedAt: nowIso }
        : { ...current.state, revision: nextRevision, changedAt: nowIso };
    return {
      policy: effectivePolicy,
      state: nextState,
    };
  }
  if (effectivePolicy.kind === "protected") {
    return {
      policy: effectivePolicy,
      state: { kind: "ready", revision: 1, changedAt: nowIso },
    };
  }
  return undefined;
}

async function evaluateSkillChanges(input: {
  config: AgentSessionConfig;
  savedProfile: AgentProfile;
  skillPolicyChanged: boolean;
  providerType: string;
  settings?: MutableDaemonConfig;
  installation?: InstallationSkillScope;
  home?: string;
  shipped?: ReadonlyMap<string, string>;
}): Promise<{
  changed: boolean;
  changes: AgentProfileThreadSkillChange[];
  nextSnapshot: SkillSnapshot | null | undefined;
}> {
  const { config, savedProfile, skillPolicyChanged, providerType, settings, installation, home } =
    input;
  if (config.toolAccess === "none") {
    return { changed: false, changes: [], nextSnapshot: undefined };
  }
  const previousSnapshot = sessionSkillSnapshot(config);
  const codexHome = launchCodexHome(providerType, settings, config.provider);
  const antigravityHome = launchAntigravityHome(providerType, settings, config.provider);

  if (skillPolicyChanged) {
    const cloned = structuredClone(config);
    if (cloned.profileLaunch) {
      cloned.profileLaunch.profile = {
        ...cloned.profileLaunch.profile,
        ...(savedProfile.skillPolicy
          ? { skillPolicy: structuredClone(savedProfile.skillPolicy) }
          : {}),
      };
      if (!savedProfile.skillPolicy) delete cloned.profileLaunch.profile.skillPolicy;
    }
    await captureSkillPolicy(cloned, providerType, {
      home,
      codexHome,
      antigravityHome,
      installation,
    });
    const captured = sessionSkillSnapshot(cloned) ?? null;
    const changes = diffSkillSnapshots(previousSnapshot, captured);
    const snapshotChanged = !isDeepStrictEqual(previousSnapshot ?? null, captured);
    const returningToUnrestricted =
      previousSnapshot !== undefined &&
      captured === null &&
      !isRestricted(savedProfile.skillPolicy);
    return {
      changed: snapshotChanged || returningToUnrestricted || changes.length > 0,
      changes,
      nextSnapshot: snapshotChanged || returningToUnrestricted ? captured : undefined,
    };
  }

  if (!previousSnapshot) {
    return { changed: false, changes: [], nextSnapshot: undefined };
  }

  const shipped = input.shipped ?? (await shippedSkillHashes());
  const shared = installation ? availableInstallationDefinitions(installation) : null;
  const refreshed = await refreshSkillSnapshot(
    config,
    { shipped, shared },
    { home, codexHome, antigravityHome },
  );
  if (!refreshed) {
    return { changed: false, changes: [], nextSnapshot: undefined };
  }
  return {
    changed: true,
    changes: [...refreshed.changes],
    nextSnapshot: refreshed.snapshot,
  };
}

function evaluateQuotaReservePlan(input: {
  applyQuotaReserve: boolean;
  drift: ThreadProfileDrift;
  config: AgentSessionConfig;
  savedProfile: AgentProfile;
  nowIso: string;
}): {
  changed: boolean;
  nextPolicy: QuotaReservePolicy | undefined;
  nextReserve: QuotaReserveConfig | undefined;
  error?: string;
} {
  if (!input.applyQuotaReserve || !input.drift.quotaReserveChanged) {
    return { changed: false, nextPolicy: undefined, nextReserve: undefined };
  }
  try {
    if (input.savedProfile.quotaReservePolicy) {
      parseQuotaReservePolicy(input.savedProfile.quotaReservePolicy);
    }
    return {
      changed: true,
      nextPolicy: input.savedProfile.quotaReservePolicy
        ? structuredClone(input.savedProfile.quotaReservePolicy)
        : undefined,
      nextReserve: buildNextQuotaReserve(
        input.config.quotaReserve,
        input.savedProfile.quotaReservePolicy,
        input.nowIso,
      ),
    };
  } catch (error) {
    return {
      changed: false,
      nextPolicy: undefined,
      nextReserve: undefined,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function evaluateEffortAndPermissionsPlan(input: {
  applyEffortAndPermissions: boolean;
  drift: ThreadProfileDrift;
  frozen: AgentProfile;
  savedProfile: AgentProfile;
  driftContext: ProfileDriftContext;
}): { changed: boolean; next: EvaluatedEffortAndPermissionsUpdate | undefined } {
  if (!input.applyEffortAndPermissions || !input.drift.effortAndPermissionsChanged) {
    return { changed: false, next: undefined };
  }
  const pair = resolveMatchingModelPair(input.frozen, input.savedProfile, input.driftContext);
  if (!pair.savedEntry) return { changed: false, next: undefined };
  const prevSettings = normalizedEntrySettings(pair.frozenEntry);
  const nextSettings = savedEntrySettings(input.savedProfile, pair.savedEntry, input.driftContext);
  return {
    changed: true,
    next: {
      modeId: nextSettings.modeId,
      modeChanged: prevSettings.modeId !== nextSettings.modeId,
      thinkingOptionId: nextSettings.thinkingOptionId,
      thinkingChanged: prevSettings.thinkingOptionId !== nextSettings.thinkingOptionId,
      featureValues: nextSettings.featureValues
        ? structuredClone(nextSettings.featureValues)
        : undefined,
      featuresChanged: !isDeepStrictEqual(prevSettings.featureValues, nextSettings.featureValues),
      matchedEntryIndex: pair.frozenIndex,
    },
  };
}

function buildSkippedEvaluation(
  agentId: string,
  config: AgentSessionConfig,
  savedProfile: AgentProfile,
): EvaluatedThreadProfileUpdate {
  return {
    item: {
      agentId,
      profileId: savedProfile.id,
      outcome: "skipped",
      instructionsChanged: false,
      skillsChanged: false,
      skillChanges: [],
      helperCapsChanged: false,
      quotaReserveChanged: false,
      effortAndPermissionsChanged: false,
      nodeAccessRequiresRecreate: false,
    },
    hasChanges: false,
    nextSystemPrompt: config.systemPrompt,
    nextInstructions: undefined,
    nextSkillPolicy: undefined,
    nextSkillSnapshot: undefined,
    nextHelperCaps: undefined,
    nextQuotaReservePolicy: undefined,
    nextQuotaReserve: undefined,
    nextEffortAndPermissions: undefined,
    nextProfileName: savedProfile.name,
    nextProfileNotes: savedProfile.notes,
  };
}

function buildErrorEvaluation(input: {
  agentId: string;
  config: AgentSessionConfig;
  frozen: AgentProfile;
  savedProfile: AgentProfile;
  drift: ThreadProfileDrift;
  instructionsChanged: boolean;
  helperCapsChanged: boolean;
  quotaReserveChanged: boolean;
  effortAndPermissionsChanged: boolean;
  error: string;
}): EvaluatedThreadProfileUpdate {
  return {
    item: {
      agentId: input.agentId,
      profileId: input.savedProfile.id,
      outcome: "error",
      instructionsChanged: input.instructionsChanged,
      skillsChanged: false,
      skillChanges: [],
      helperCapsChanged: input.helperCapsChanged,
      quotaReserveChanged: input.quotaReserveChanged,
      effortAndPermissionsChanged: input.effortAndPermissionsChanged,
      nodeAccessRequiresRecreate: input.drift.nodeAccessRequiresRecreate,
      error: input.error,
    },
    hasChanges: false,
    nextSystemPrompt: input.config.systemPrompt,
    nextInstructions: input.frozen.instructions,
    nextSkillPolicy: input.frozen.skillPolicy,
    nextSkillSnapshot: undefined,
    nextHelperCaps: undefined,
    nextQuotaReservePolicy: input.frozen.quotaReservePolicy,
    nextQuotaReserve: input.config.quotaReserve,
    nextEffortAndPermissions: undefined,
    nextProfileName: input.frozen.name,
    nextProfileNotes: input.frozen.notes,
  };
}

function resolveApplyFlags(options: EvaluateThreadProfileUpdateOptions) {
  return {
    applyInstructions: options.applyInstructions ?? true,
    applySkills: options.applySkills ?? true,
    applyHelperCaps: options.applyHelperCaps ?? true,
    applyQuotaReserve: options.applyQuotaReserve ?? true,
    applyEffortAndPermissions: options.applyEffortAndPermissions ?? true,
    nowIso: options.nowIso ?? new Date().toISOString(),
  };
}

async function evaluateSkillUpdatePlan(input: {
  applySkills: boolean;
  config: AgentSessionConfig;
  savedProfile: AgentProfile;
  skillPolicyChanged: boolean;
  settings?: AdmittedProfileConfig;
  installation?: InstallationSkillScope;
  home?: string;
  shipped?: ReadonlyMap<string, string>;
}): Promise<{
  changed: boolean;
  changes: AgentProfileThreadSkillChange[];
  nextSnapshot: SkillSnapshot | null | undefined;
  error?: string;
}> {
  if (!input.applySkills) {
    return { changed: false, changes: [], nextSnapshot: undefined };
  }
  const providerType = resolveProviderType(input.config.provider, input.settings?.providers ?? {});
  try {
    return await evaluateSkillChanges({
      config: input.config,
      savedProfile: input.savedProfile,
      skillPolicyChanged: input.skillPolicyChanged,
      providerType,
      settings: input.settings,
      installation: input.installation,
      home: input.home,
      shipped: input.shipped,
    });
  } catch (error) {
    return {
      changed: false,
      changes: [],
      nextSnapshot: undefined,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function buildFinalEvaluation(input: {
  agentId: string;
  config: AgentSessionConfig;
  frozen: AgentProfile;
  savedProfile: AgentProfile;
  drift: ThreadProfileDrift;
  instructionsChanged: boolean;
  nextSystemPrompt: string | undefined;
  helperCapsChanged: boolean;
  nextHelperCaps: EvaluatedHelperCapsUpdate | undefined;
  quotaPlan: ReturnType<typeof evaluateQuotaReservePlan>;
  effortPlan: ReturnType<typeof evaluateEffortAndPermissionsPlan>;
  skillPlan: Awaited<ReturnType<typeof evaluateSkillUpdatePlan>>;
}): EvaluatedThreadProfileUpdate {
  const hasChanges = [
    input.instructionsChanged,
    input.skillPlan.changed,
    input.helperCapsChanged,
    input.quotaPlan.changed,
    input.effortPlan.changed,
  ].some(Boolean);
  return {
    item: {
      agentId: input.agentId,
      profileId: input.savedProfile.id,
      outcome: hasChanges ? "would-update" : "up-to-date",
      instructionsChanged: input.instructionsChanged,
      skillsChanged: input.skillPlan.changed,
      skillChanges: input.skillPlan.changes,
      helperCapsChanged: input.helperCapsChanged,
      quotaReserveChanged: input.quotaPlan.changed,
      effortAndPermissionsChanged: input.effortPlan.changed,
      nodeAccessRequiresRecreate: input.drift.nodeAccessRequiresRecreate,
    },
    hasChanges,
    nextSystemPrompt: input.nextSystemPrompt,
    nextInstructions: input.instructionsChanged
      ? input.savedProfile.instructions
      : input.frozen.instructions,
    nextSkillPolicy: input.skillPlan.changed
      ? input.savedProfile.skillPolicy
      : input.frozen.skillPolicy,
    nextSkillSnapshot: input.skillPlan.nextSnapshot,
    nextHelperCaps: input.nextHelperCaps,
    nextQuotaReservePolicy: input.quotaPlan.changed
      ? input.quotaPlan.nextPolicy
      : input.frozen.quotaReservePolicy,
    nextQuotaReserve: input.quotaPlan.changed
      ? input.quotaPlan.nextReserve
      : input.config.quotaReserve,
    nextEffortAndPermissions: input.effortPlan.next,
    nextProfileName: input.savedProfile.name,
    nextProfileNotes: input.savedProfile.notes,
  };
}

/**
 * Evaluates a single thread against its current saved profile without mutating it.
 * Used for both `dryRun` diff inspection (Settings bulk count & Setup & skills card) and
 * live application on the thread's next message across all five lossless profile rules.
 */
export async function evaluateThreadProfileUpdate(
  options: EvaluateThreadProfileUpdateOptions,
): Promise<EvaluatedThreadProfileUpdate> {
  const { agentId, config, savedProfile, settings, installation, home, shipped } = options;
  const frozen = config.profileLaunch?.profile;
  if (!frozen) return buildSkippedEvaluation(agentId, config, savedProfile);

  const flags = resolveApplyFlags(options);
  const driftContext: ProfileDriftContext = { config, providers: settings?.providers };
  const drift = detectProfileDrift(frozen, savedProfile, driftContext);
  const instructionsChanged = flags.applyInstructions && drift.instructionsChanged;
  const nextSystemPrompt = instructionsChanged
    ? replaceLeadingProfileInstructions(
        config.systemPrompt,
        frozen.instructions,
        savedProfile.instructions,
      )
    : config.systemPrompt;

  const helperCapsChanged = flags.applyHelperCaps && drift.helperCapsChanged;
  const helperCapsPlan =
    helperCapsChanged && config.profileLaunch
      ? buildNextHelperCaps(frozen, savedProfile, config.profileLaunch, settings)
      : undefined;
  if (helperCapsPlan && "error" in helperCapsPlan) {
    return buildErrorEvaluation({
      agentId,
      config,
      frozen,
      savedProfile,
      drift,
      instructionsChanged,
      helperCapsChanged,
      quotaReserveChanged: false,
      effortAndPermissionsChanged: false,
      error: helperCapsPlan.error,
    });
  }
  const nextHelperCaps = helperCapsPlan;

  const quotaPlan = evaluateQuotaReservePlan({
    applyQuotaReserve: flags.applyQuotaReserve,
    drift,
    config,
    savedProfile,
    nowIso: flags.nowIso,
  });
  if (quotaPlan.error) {
    return buildErrorEvaluation({
      agentId,
      config,
      frozen,
      savedProfile,
      drift,
      instructionsChanged,
      helperCapsChanged,
      quotaReserveChanged: false,
      effortAndPermissionsChanged: false,
      error: quotaPlan.error,
    });
  }

  const effortPlan = evaluateEffortAndPermissionsPlan({
    applyEffortAndPermissions: flags.applyEffortAndPermissions,
    drift,
    frozen,
    savedProfile,
    driftContext,
  });

  const skillPlan = await evaluateSkillUpdatePlan({
    applySkills: flags.applySkills,
    config,
    savedProfile,
    skillPolicyChanged: drift.skillPolicyChanged,
    settings,
    installation,
    home,
    shipped,
  });
  if (skillPlan.error) {
    return buildErrorEvaluation({
      agentId,
      config,
      frozen,
      savedProfile,
      drift,
      instructionsChanged,
      helperCapsChanged,
      quotaReserveChanged: quotaPlan.changed,
      effortAndPermissionsChanged: effortPlan.changed,
      error: skillPlan.error,
    });
  }

  return buildFinalEvaluation({
    agentId,
    config,
    frozen,
    savedProfile,
    drift,
    instructionsChanged,
    nextSystemPrompt,
    helperCapsChanged,
    nextHelperCaps,
    quotaPlan,
    effortPlan,
    skillPlan,
  });
}

function applyEffortAndPermissionsToFrozenProfile(
  profile: AgentProfile,
  update: EvaluatedEffortAndPermissionsUpdate,
): AgentProfile {
  const models = profileModels(profile).map((entry) => structuredClone(entry));
  const index =
    update.matchedEntryIndex >= 0 && update.matchedEntryIndex < models.length
      ? update.matchedEntryIndex
      : 0;
  const target = models[index];
  if (!target) return profile;

  const nextEntry: ProfileModelEntry = { ...target };
  if (update.modeId !== undefined) nextEntry.modeId = update.modeId;
  else delete nextEntry.modeId;
  if (update.thinkingOptionId !== undefined) nextEntry.thinkingOptionId = update.thinkingOptionId;
  else delete nextEntry.thinkingOptionId;
  if (update.featureValues !== undefined) {
    nextEntry.featureValues = structuredClone(update.featureValues);
  } else {
    delete nextEntry.featureValues;
  }
  models[index] = nextEntry;

  if (profile.models && profile.models.length > 0) {
    return withProfileModels(profile, models);
  }
  const nextProfile: AgentProfile = { ...profile };
  if (nextEntry.modeId !== undefined) nextProfile.modeId = nextEntry.modeId;
  else delete nextProfile.modeId;
  if (nextEntry.thinkingOptionId !== undefined) {
    nextProfile.thinkingOptionId = nextEntry.thinkingOptionId;
  } else {
    delete nextProfile.thinkingOptionId;
  }
  if (nextEntry.featureValues !== undefined) {
    nextProfile.featureValues = structuredClone(nextEntry.featureValues);
  } else {
    delete nextProfile.featureValues;
  }
  return nextProfile;
}

function applySkillsToConfig(
  config: AgentSessionConfig,
  evaluated: EvaluatedThreadProfileUpdate,
): void {
  const launch = config.profileLaunch;
  if (!launch || !evaluated.item.skillsChanged) return;
  if (evaluated.nextSkillPolicy !== undefined) {
    launch.profile.skillPolicy = structuredClone(evaluated.nextSkillPolicy);
  } else {
    delete launch.profile.skillPolicy;
  }
  if (evaluated.nextSkillSnapshot === null) {
    delete config.skillSnapshot;
    delete launch.skillSnapshot;
  } else if (evaluated.nextSkillSnapshot !== undefined) {
    if (!config.skillSnapshot && launch.skillSnapshot) {
      config.profileLaunch = { ...launch, skillSnapshot: evaluated.nextSkillSnapshot };
    } else {
      config.skillSnapshot = evaluated.nextSkillSnapshot;
    }
  }
}

function applyHelperCapsToConfig(
  launch: NonNullable<AgentSessionConfig["profileLaunch"]>,
  caps: EvaluatedHelperCapsUpdate,
): void {
  if (caps.maxWorkers !== undefined) launch.profile.maxWorkers = caps.maxWorkers;
  else delete launch.profile.maxWorkers;
  if (caps.uncappedWorkers !== undefined) launch.profile.uncappedWorkers = caps.uncappedWorkers;
  else delete launch.profile.uncappedWorkers;
  if (caps.workerProfileId !== undefined) launch.profile.workerProfileId = caps.workerProfileId;
  else delete launch.profile.workerProfileId;
  if (caps.workerProfileIds !== undefined) {
    launch.profile.workerProfileIds = [...caps.workerProfileIds];
  } else {
    delete launch.profile.workerProfileIds;
  }
  if (caps.delegation !== undefined) launch.profile.delegation = caps.delegation;
  else delete launch.profile.delegation;
  if (caps.workers?.length) {
    launch.workers = structuredClone(caps.workers);
    delete launch.worker;
  } else if (caps.worker !== undefined) {
    launch.worker = structuredClone(caps.worker);
    delete launch.workers;
  } else {
    delete launch.worker;
    delete launch.workers;
  }
}

function applyEffortAndPermissionsToConfig(
  config: AgentSessionConfig,
  ep: EvaluatedEffortAndPermissionsUpdate,
): void {
  if (!config.profileLaunch) return;
  if (ep.modeChanged) {
    if (ep.modeId !== undefined) config.modeId = ep.modeId;
    else delete config.modeId;
  }
  if (ep.thinkingChanged) {
    if (ep.thinkingOptionId !== undefined) config.thinkingOptionId = ep.thinkingOptionId;
    else delete config.thinkingOptionId;
  }
  if (ep.featuresChanged) {
    if (ep.featureValues !== undefined) config.featureValues = structuredClone(ep.featureValues);
    else delete config.featureValues;
  }
  config.profileLaunch.profile = applyEffortAndPermissionsToFrozenProfile(
    config.profileLaunch.profile,
    ep,
  );
}

/** Mutates a thread's `AgentSessionConfig` in place with an evaluated profile update. */
export function applyEvaluatedProfileUpdateToConfig(
  config: AgentSessionConfig,
  evaluated: EvaluatedThreadProfileUpdate,
): void {
  if (!evaluated.hasChanges || !config.profileLaunch) return;
  if (evaluated.item.instructionsChanged) {
    if (evaluated.nextSystemPrompt !== undefined) config.systemPrompt = evaluated.nextSystemPrompt;
    else delete config.systemPrompt;
    if (evaluated.nextInstructions !== undefined) {
      config.profileLaunch.profile.instructions = evaluated.nextInstructions;
    } else {
      delete config.profileLaunch.profile.instructions;
    }
  }
  applySkillsToConfig(config, evaluated);
  if (evaluated.item.helperCapsChanged && evaluated.nextHelperCaps) {
    applyHelperCapsToConfig(config.profileLaunch, evaluated.nextHelperCaps);
  }
  if (evaluated.item.quotaReserveChanged) {
    if (evaluated.nextQuotaReservePolicy !== undefined) {
      config.profileLaunch.profile.quotaReservePolicy = structuredClone(
        evaluated.nextQuotaReservePolicy,
      );
    } else {
      delete config.profileLaunch.profile.quotaReservePolicy;
    }
    if (evaluated.nextQuotaReserve !== undefined) {
      config.quotaReserve = structuredClone(evaluated.nextQuotaReserve);
    }
  }
  if (evaluated.item.effortAndPermissionsChanged && evaluated.nextEffortAndPermissions) {
    applyEffortAndPermissionsToConfig(config, evaluated.nextEffortAndPermissions);
  }
  config.profileLaunch.profile.name = evaluated.nextProfileName;
  if (evaluated.nextProfileNotes !== undefined) {
    config.profileLaunch.profile.notes = evaluated.nextProfileNotes;
  } else {
    delete config.profileLaunch.profile.notes;
  }
}

function joinNaturalList(parts: readonly string[]): string {
  if (parts.length === 0) return "profile settings";
  if (parts.length === 1) return parts[0]!;
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
}

/** Quiet, factual timeline summary shown once a thread's setup is flipped forward. */
export function describeThreadProfileUpdateNotice(item: AgentProfileThreadUpdateItem): string {
  const parts: string[] = [];
  if (item.instructionsChanged) parts.push("custom instructions");
  if (item.skillsChanged) {
    if (item.skillChanges.length > 0) {
      const detail = item.skillChanges
        .map((change) =>
          change.change === "removed"
            ? `${change.name} removed`
            : `${change.name} ${change.change}`,
        )
        .join(", ");
      parts.push(`skills (${detail})`);
    } else {
      parts.push("skills");
    }
  }
  if (item.helperCapsChanged) parts.push("helper caps");
  if (item.quotaReserveChanged) parts.push("quota reserve");
  if (item.effortAndPermissionsChanged) parts.push("default effort & permissions");
  const summary = joinNaturalList(parts);
  const nodeNote = item.nodeAccessRequiresRecreate
    ? " Node access changes require starting a new thread."
    : "";
  return `Updated thread setup for next message: ${summary}.${nodeNote}`;
}
