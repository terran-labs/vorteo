import { managedWorkerLimit } from "../worker-limit.js";
import {
  profileDelegationOff,
  profileModels,
  profileWorkerLinks,
  type ProfileModelEntry,
} from "@getpaseo/protocol/agent-profile";
import { resolveProfileLineMode } from "@getpaseo/protocol/profile-permission-level";
import type {
  AgentProfile,
  MutableDaemonConfig,
  SharedProviderPreferences,
} from "@getpaseo/protocol/messages";
import {
  isSharedWorkflowProfile,
  canonicalProfileId,
  sharedWorkflowProfileId,
  resolveSharedWorkflow,
  materializeLegacyProfiles,
  resolveProviderType,
} from "@getpaseo/protocol/provider-preferences";
import type { AgentSessionConfig } from "../agent-sdk-types.js";
import type { ExecutionEnvironmentKind } from "@getpaseo/protocol/execution-installation";
import { resolveProfileReference } from "@getpaseo/protocol/profile-library-migration";
import type { AdmittedProfileConfig } from "../../execution-installation/profiles/admission.js";
import {
  DEFAULT_QUOTA_RESERVE_POLICY,
  parseQuotaReservePolicy,
} from "@getpaseo/protocol/quota-reserve";

export class ProfileLaunchError extends Error {
  constructor(
    readonly profileId: string,
    message: string,
    /** Safe to log, unlike the message. */
    readonly code = "profile-launch",
  ) {
    super(message);
    this.name = "ProfileLaunchError";
  }
}

function lookupWorkerProfile(
  workerId: string,
  profiles: readonly AgentProfile[],
  settings?: MutableDaemonConfig,
): AgentProfile | undefined {
  const direct = profiles.find((entry) => entry.id === workerId);
  if (direct) return direct;
  if (settings && isSharedWorkflowProfile(workerId)) {
    try {
      return resolveSharedReference(workerId, decodeURIComponent(workerId.split("/")[1]), settings);
    } catch (error) {
      if (!(error instanceof ProfileLaunchError)) throw error;
    }
  }
  const library = (settings as AdmittedProfileConfig | undefined)?.profileLibrary;
  return library ? resolveProfileReference(library, workerId, settings?.providers) : undefined;
}

/** A worker member as a launch resolves it; refuses what a launch would refuse. */
export function resolveWorkerProfile(
  profile: AgentProfile,
  workerId: string,
  profiles: readonly AgentProfile[],
  settings?: MutableDaemonConfig,
): AgentProfile {
  const worker = lookupWorkerProfile(workerId, profiles, settings);
  if (!worker) {
    throw new ProfileLaunchError(workerId, "Worker profile not found.");
  }
  if (
    worker.id === profile.id ||
    worker.workerProfileId?.trim() ||
    worker.workerProfileIds?.length
  ) {
    throw new ProfileLaunchError(worker.id, "A worker profile cannot supervise another team.");
  }
  if (!worker.model?.trim()) {
    throw new ProfileLaunchError(worker.id, "Select an explicit model for the worker profile.");
  }
  const snapshot = structuredClone(worker);
  if (profile.id.startsWith("shared-profile/") && settings?.sharedProviderPreferences) {
    snapshot.id = canonicalProfileId(
      snapshot.id,
      settings.sharedProviderPreferences,
      settings.providers,
    );
  }
  return snapshot;
}

type ProfileSelectionConfig = Pick<
  AgentSessionConfig,
  "provider" | "profileId" | "model" | "thinkingOptionId"
>;

function applySharedSelection(
  profile: AgentProfile,
  config: ProfileSelectionConfig,
  preferences: SharedProviderPreferences | undefined,
): void {
  if (profile.provider !== config.provider)
    throw new ProfileLaunchError(
      profile.id,
      "The selected workflow belongs to another account.",
      "another-account",
    );
  // Frozen worker snapshots resolve without mutable preferences and cannot be overridden.
  if (preferences && !preferences.installation) {
    profile.model = config.model ?? profile.model;
    profile.thinkingOptionId = config.thinkingOptionId ?? profile.thinkingOptionId;
  }
}

function resolveProfileSelection(
  config: ProfileSelectionConfig,
  profiles: readonly AgentProfile[],
  settings?: MutableDaemonConfig,
) {
  const profileId = config.profileId ?? "";
  const shared = isSharedWorkflowProfile(profileId);
  const preferences = settings?.sharedProviderPreferences;
  const candidates = legacyProfileCandidates(profiles, settings);
  let provenance = {};
  let resolvedProfileId = config.profileId;
  if (settings && preferences) {
    const binding = preferences.legacyProfiles[profileId];
    const requestedWorkflowId = decodeURIComponent(profileId.split("/")[2] ?? "");
    const canonical = canonicalProfileId(profileId, preferences, settings.providers);
    const workflowId = decodeURIComponent(canonical.split("/")[2] ?? requestedWorkflowId);
    if (shared) {
      const profile = resolveSharedReference(profileId, config.provider, settings);
      candidates.push(profile);
      resolvedProfileId = profile.id;
    }

    if (shared || binding) {
      provenance = {
        configurationRevision: preferences.revision,
        providerType:
          binding?.providerType ?? resolveProviderType(config.provider, settings.providers),
        workflowId: binding?.workflowId ?? workflowId,
      };
    }
  }
  const found = candidates.find((entry) => entry.id === resolvedProfileId);
  if (!found) throw new ProfileLaunchError(profileId, "Selected profile not found.", "not-found");
  const profile = structuredClone(found);
  if (shared) applySharedSelection(profile, config, preferences);

  return { profile, candidates, provenance, shared };
}

function findMatchingLibraryModelEntry(
  target: AgentProfile,
  provider: string,
  providers: MutableDaemonConfig["providers"] | undefined,
): ProfileModelEntry | undefined {
  const entries = profileModels(target);
  const exact = entries.find((entry) => entry.provider === provider);
  if (exact) return exact;
  return entries.find((entry) => genericEntryServes(entry.provider, provider, providers));
}

/**
 * Whether a profile line that does not name `provider` exactly still serves it: only a generic
 * line naming a provider type serves an account of that type. A line naming a specific account
 * or gateway serves that account only. Shared by launches and by profile updates (row U30).
 */
export function genericEntryServes(
  entryProvider: string,
  provider: string,
  providers: MutableDaemonConfig["providers"] | undefined,
): boolean {
  const providerMap = providers ?? {};
  const entryType = resolveProviderType(entryProvider, providerMap);
  if (entryProvider !== entryType) return false;
  return entryType === resolveProviderType(provider, providerMap);
}

function buildLibrarySelection(
  target: AgentProfile,
  config: ProfileSelectionConfig,
  profiles: readonly AgentProfile[],
  settings: AdmittedProfileConfig,
) {
  const entry = findMatchingLibraryModelEntry(target, config.provider, settings.providers);
  if (!entry) {
    throw new ProfileLaunchError(
      target.id,
      "The selected workflow belongs to another account.",
      "another-account",
    );
  }
  const profile: AgentProfile = {
    ...structuredClone(target),
    provider: config.provider,
  };
  delete profile.model;
  delete profile.modeId;
  delete profile.thinkingOptionId;
  delete profile.featureValues;
  if (entry.model !== undefined) profile.model = entry.model;
  if (entry.modeId !== undefined) profile.modeId = entry.modeId;
  if (entry.thinkingOptionId !== undefined) profile.thinkingOptionId = entry.thinkingOptionId;
  if (entry.featureValues !== undefined)
    profile.featureValues = structuredClone(entry.featureValues);
  const preferences = settings.sharedProviderPreferences;
  applySharedSelection(profile, config, preferences);
  const candidates = legacyProfileCandidates(profiles, settings);
  for (const libraryProfile of settings.profileLibrary?.profiles ?? []) {
    if (!candidates.some((candidate) => candidate.id === libraryProfile.id)) {
      candidates.push(structuredClone(libraryProfile));
    }
  }
  if (!candidates.some((candidate) => candidate.id === profile.id)) candidates.push(profile);
  const workflowId = isSharedWorkflowProfile(target.id)
    ? decodeURIComponent(target.id.split("/")[2] ?? "")
    : undefined;
  const provenance = preferences
    ? {
        configurationRevision: preferences.revision,
        providerType: resolveProviderType(config.provider, settings.providers),
        ...(workflowId ? { workflowId } : {}),
      }
    : {};
  return { profile, candidates, provenance, shared: true };
}

/**
 * COMPAT(profileLibrary): added 2026-12-09. Resolves earlier ids, moved profiles whose models
 * no longer include the provider in their id, and provider-neutral (`shared-profile/any/...`)
 * profiles through the admitted version 2 profile list.
 */
function resolveProfileSelectionWithLibrary(
  config: ProfileSelectionConfig,
  profiles: readonly AgentProfile[],
  settings?: AdmittedProfileConfig,
) {
  // KNOWN-LIMITATION(library-after-legacy): this lookup consults the library after the
  // per-provider lookup reports "not-found" or "another-account". The per-provider data
  // holds one model. Eligible session creates, helper launches and saved-profile scheduled
  // launches use routeNewThreadProfile to select across the library's models. The Lean
  // Factory account policy and system-thread launch selection call profileLaunchModel with the
  // daemon's stored settings, which do not hold the list. Those callers give no quota
  // exemption to an ID only the library knows, even when launch resolution can use it.
  try {
    return resolveProfileSelection(config, profiles, settings);
  } catch (error) {
    const library = settings?.profileLibrary;
    if (
      !(error instanceof ProfileLaunchError) ||
      (error.code !== "not-found" && error.code !== "another-account") ||
      !library ||
      !settings
    ) {
      throw error;
    }
    const target = config.profileId
      ? resolveProfileReference(library, config.profileId, settings.providers)
      : undefined;
    if (!target) throw error;
    if (target.id !== config.profileId && error.code === "not-found") {
      try {
        return resolveProfileSelection({ ...config, profileId: target.id }, profiles, settings);
      } catch (inner) {
        if (
          !(inner instanceof ProfileLaunchError) ||
          (inner.code !== "not-found" && inner.code !== "another-account")
        ) {
          throw inner;
        }
      }
    }
    return buildLibrarySelection(target, config, profiles, settings);
  }
}

/** Resolves the same model as profile launch; an unresolved preset gives no quota exemption. */
export function profileLaunchModel(
  provider: string,
  profileId: string | null | undefined,
  settings: MutableDaemonConfig,
): string | undefined {
  if (!profileId) return undefined;
  try {
    const { profile } = resolveProfileSelectionWithLibrary(
      { provider, profileId },
      settings.agentProfiles ?? [],
      settings,
    );
    return profile.provider === provider ? profile.model?.trim() : undefined;
  } catch {
    return undefined;
  }
}

function resolveSharedReference(
  reference: string,
  provider: string,
  settings: MutableDaemonConfig,
): AgentProfile {
  const parts = reference.split("/");
  if (parts.length !== 3) throw new ProfileLaunchError(reference, "Invalid profile reference.");
  const referenceProvider = decodeURIComponent(parts[1]);
  const providerType = resolveProviderType(provider, settings.providers);
  // Canonical references name the provider type. Old references remain bound to their account.
  const canonical = parts[0] === "shared-profile";
  const expectedProvider = canonical ? providerType : provider;
  if (referenceProvider !== expectedProvider)
    throw new ProfileLaunchError(
      reference,
      "The selected workflow belongs to another account.",
      "another-account",
    );
  const preferences = settings.sharedProviderPreferences;
  const profile =
    preferences &&
    resolveSharedWorkflow({
      preferences,
      providers: settings.providers,
      provider,
      workflowId: decodeURIComponent(parts[2]),
      accountBound: !canonical,
    });
  if (!profile) throw new ProfileLaunchError(reference, "Selected profile not found.", "not-found");
  if (!canonical) {
    const workflowId = decodeURIComponent(profile.id.split("/")[2]);
    profile.id = sharedWorkflowProfileId(referenceProvider, workflowId);
  }
  return profile;
}

function legacyProfileCandidates(
  profiles: readonly AgentProfile[],
  settings?: MutableDaemonConfig,
): AgentProfile[] {
  const preferences = settings?.sharedProviderPreferences;
  const legacy = preferences ? materializeLegacyProfiles(preferences, settings?.providers) : [];
  if (preferences?.installation) return legacy;
  const legacyIds = new Set(legacy.map((profile) => profile.id));
  return [...legacy, ...profiles.filter((profile) => !legacyIds.has(profile.id))];
}

interface ProfileWorkers {
  worker?: AgentProfile;
  workers?: AgentProfile[];
}

interface ProfileWorkerResolution {
  profile: AgentProfile;
  candidates: readonly AgentProfile[];
  settings?: MutableDaemonConfig;
  environment?: ExecutionEnvironmentKind;
  installationProfile: boolean;
}

function resolveProfileWorkers({
  profile,
  candidates,
  settings,
  environment,
  installationProfile,
}: ProfileWorkerResolution): ProfileWorkers {
  // Delegation off freezes no workers; switching it back on resolves them from the saved profile.
  if (profileDelegationOff(profile)) return {};
  // No links, whether the list is absent or empty: the thread chooses its workers itself.
  const teamIds = profileWorkerLinks(profile);
  if (teamIds !== undefined && !installationProfile) {
    throw new ProfileLaunchError(
      profile.id,
      "Worker teams require an authenticated installation profile.",
    );
  }
  const legacyId = profile.workerProfileId?.trim();
  const workers = teamIds?.map((id) => resolveWorkerProfile(profile, id, candidates, settings));
  // A saved list, even an empty one, replaces the older single slot.
  const worker =
    profile.workerProfileIds === undefined && legacyId
      ? resolveWorkerProfile(profile, legacyId, candidates, settings)
      : undefined;
  if (workers) {
    for (const member of workers) assertProfileEnvironment(member, environment);
    profile.workerProfileIds = [...new Set(workers.map((member) => member.id))];
    if (workers.length !== profile.workerProfileIds.length) {
      throw new ProfileLaunchError(profile.id, "Select each worker preset only once.");
    }
  }
  if (worker) {
    assertProfileEnvironment(worker, environment);
    profile.workerProfileId = worker.id;
  }
  return { worker, workers };
}

/** Frozen into a thread's instructions when its profile has delegation off. */
export const DELEGATION_OFF_INSTRUCTION = "Delegation is disabled for this thread.";

/** The sentence standing as a paragraph of its own: at the start, between paragraphs or last. */
const STALE_DELEGATION_OFF = new RegExp(
  `(^|\\n[ \\t]*\\n)${DELEGATION_OFF_INSTRUCTION.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*(?=\\n[ \\t]*\\n|\\s*$)`,
  "g",
);

/**
 * COMPAT(workerFreeChoice): a thread launched before 2026-12-23 on a profile with an empty list
 * of worker links was told delegation is disabled. It now chooses its workers freely, so the
 * frozen sentence is dropped unless the profile's own setting still switches delegation off.
 * The sentence is not always last: a profile switch appends its handoff after it, and a profile
 * with no instructions puts it first. The rest of the prompt is kept as it is.
 */
export function withoutStaleDelegationOff<
  T extends Pick<AgentSessionConfig, "systemPrompt" | "profileLaunch">,
>(config: T): T {
  const prompt = config.systemPrompt;
  if (
    !prompt?.includes(DELEGATION_OFF_INSTRUCTION) ||
    !config.profileLaunch ||
    profileDelegationOff(config.profileLaunch.profile)
  )
    return config;
  const stripped = prompt.replace(STALE_DELEGATION_OFF, "");
  if (stripped === prompt) return config;
  const rest = stripped.replace(/^(?:[ \t]*\n)+/, "").trimEnd();
  // Kept as an explicit undefined when nothing is left: a resume merges this config over the
  // provider's stored copy of the prompt, and an absent key would let the stale copy through.
  return { ...config, systemPrompt: rest || undefined };
}

function supervisionInstructions(
  profile: AgentProfile,
  { worker, workers }: ProfileWorkers,
): string {
  // A chat-only thread has no create_agent tool to supervise anyone with.
  if (profile.nodeAccess?.mode === "none") return "";
  if (profileDelegationOff(profile)) return DELEGATION_OFF_INSTRUCTION;
  const limit = managedWorkerLimit(profile);
  const count =
    limit === null
      ? "This profile imposes no managed-worker count cap. Provider limits, quota, ownership and authorization still apply. "
      : `At most ${limit} managed workers may run at once. `;
  const guidance =
    "Assign bounded tasks with explicit file ownership. Use separate worktrees for concurrent edits. " +
    "Review each worker's diff and run relevant tests before accepting it. " +
    count +
    "Worker instructions and tools do not grant permission beyond the user's task. ";
  const tool = "You supervise local workers using Vorteo's create_agent tool. ";
  if (workers?.length) {
    const choices = workers.map((member) => `${member.id} (${member.model})`).join(", ");
    return (
      tool +
      `Start workers only on your linked profiles: ${choices}. Pass one as profileId. ` +
      "Omit provider to let the daemon choose an eligible account using quota. Workers stay attached to this thread. " +
      "If a worker stops for a usage limit, reopen_worker_after_usage_limit can reopen the same thread on another eligible account. " +
      "To launch a peer lead, use request_lead_launch for owner confirmation. " +
      guidance +
      "If no eligible account has quota, preserve progress and report the refusal."
    );
  }
  // No links: DELEGATION_GUIDANCE and create_agent say the thread chooses its workers itself.
  if (!worker) return "";
  return (
    tool +
    `Use profileId ${JSON.stringify(worker.id)}. ` +
    // A profile names no account for its helpers: the daemon routes them like any thread.
    "Omit provider to let the daemon choose an eligible account. " +
    guidance +
    "On quota exhaustion stop, preserve progress, and ask the user to select another profile."
  );
}

/** Resolve only explicit launches. Resumes already contain their frozen instructions. */
function resolveProfileConfiguration(
  config: AgentSessionConfig,
  profiles: readonly AgentProfile[],
  sharedConfig?: MutableDaemonConfig,
  environment?: ExecutionEnvironmentKind,
  options?: ProfileLaunchOptions,
): AgentSessionConfig {
  if (!config.profileId) return config;
  const selection = resolveProfileSelectionWithLibrary(config, profiles, sharedConfig);
  const { profile, candidates, provenance, shared } = selection;
  assertProfileEnvironment(profile, environment);
  const installationProfile = shared && options?.installationProfilesAdmitted === true;
  const { worker, workers } = resolveProfileWorkers({
    profile,
    candidates,
    settings: sharedConfig,
    environment,
    installationProfile,
  });
  const instructions = [
    profile.instructions?.trim(),
    config.systemPrompt?.trim(),
    supervisionInstructions(profile, { worker, workers }),
  ];
  const presetMode = profileLineLaunchMode(profile, sharedConfig, options?.deferLineCheck === true);
  const modeId = shared ? presetMode : (config.modeId ?? presetMode);
  const compatibilityWorker = workers?.[0] ?? worker;
  const { profileId: _, ...base } = config;
  return {
    ...base,
    provider: profile.provider,
    modeId,
    model: profile.model?.trim() || config.model,
    thinkingOptionId: profile.thinkingOptionId?.trim() || undefined,
    featureValues: profile.featureValues ?? {},
    systemPrompt: instructions.filter(Boolean).join("\n\n") || undefined,
    profileLaunch: {
      profile,
      ...(compatibilityWorker ? { worker: compatibilityWorker } : {}),
      ...(workers ? { workers } : {}),
      ...provenance,
    },
  };
}

interface ProfileLaunchOptions {
  /** The daemon fetched the profile from the authenticated installation admission endpoint. */
  installationProfilesAdmitted?: boolean;
  /**
   * The launch is routed next (routeNewThreadProfile), which passes over a model line that
   * cannot run at the profile's permission level; the route checks the line it falls back to.
   */
  deferLineCheck?: boolean;
}

/**
 * The mode the selected model line launches with under the profile's permission level
 * (resolveProfileLineMode, rows P1 to P8). Refuses a level this build does not know, and a line
 * no mode of its provider fits, unless the route decides the line.
 */
export function profileLineLaunchMode(
  profile: AgentProfile,
  sharedConfig: MutableDaemonConfig | undefined,
  deferLineCheck = false,
): string | undefined {
  const type = resolveProviderType(profile.provider, sharedConfig?.providers ?? {});
  const result = resolveProfileLineMode(profile, profile, type);
  if (result.kind === "unknown-level")
    throw new ProfileLaunchError(profile.id, "This profile needs a newer Vorteo.", "unknown-level");
  if (result.kind === "cannot-run") {
    if (deferLineCheck) return profile.modeId?.trim() || undefined;
    throw new ProfileLaunchError(
      profile.id,
      `No permission mode of ${type} fits this profile's level. Change the profile's level or its model.`,
      "level-cannot-run",
    );
  }
  return result.modeId;
}

export function resolveProfileLaunch(
  config: AgentSessionConfig,
  profiles: readonly AgentProfile[],
  nowMs = Date.now(),
  sharedConfig?: MutableDaemonConfig,
  environment?: ExecutionEnvironmentKind,
  options?: ProfileLaunchOptions,
): AgentSessionConfig {
  environment ??= sharedConfig?.sharedProviderPreferences?.installation?.environment;
  const { quotaReservePolicy: requested, ...launchConfig } = config;
  if (!requested)
    return resolveProfileConfiguration(config, profiles, sharedConfig, environment, options);
  if (config.quotaReserve) throw new Error("Use task controls to change a frozen reserve policy.");
  const resolved = resolveProfileConfiguration(
    launchConfig,
    profiles,
    sharedConfig,
    environment,
    options,
  );
  const policy =
    requested.kind === "profile"
      ? (resolved.profileLaunch?.profile.quotaReservePolicy ?? DEFAULT_QUOTA_RESERVE_POLICY)
      : requested;
  return {
    ...resolved,
    quotaReserve: {
      policy: parseQuotaReservePolicy(policy),
      state: { kind: "ready", revision: 0, changedAt: new Date(nowMs).toISOString() },
    },
  };
}

export function assertProfileEnvironment(
  profile: AgentProfile,
  environment?: ExecutionEnvironmentKind,
): void {
  const exclusions = profile.excludedEnvironments ?? [];
  if (!exclusions.length) return;
  if (!environment)
    throw new ProfileLaunchError(
      profile.id,
      "Cannot verify the execution environment for this profile.",
    );
  if (exclusions.includes(environment))
    throw new ProfileLaunchError(
      profile.id,
      `This profile is excluded from the ${environment} environment.`,
    );
}
