import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import { FEATURE_TABLE, PERMISSION_MODE_TABLE, type AccessTier } from "../access-ceiling/levels.js";
import type {
  AgentFeature,
  AgentMode,
  AgentProvider,
  AgentSessionConfig,
} from "../agent-sdk-types.js";

export type CrossProviderRescueReason = "usage-limit-hold" | "provider-unavailable";

export interface CrossProviderRescueContext {
  sourceConfig?: Pick<AgentSessionConfig, "usageLimitHold" | "quotaPausedAt" | "profileLaunch">;
  sourcePersistenceProvider?: string;
  /** The model the thread runs now; a move inside its family may keep it (keepsRunningModel). */
  sourceModel?: string | null;
  explicitTargetSelected?: boolean;
  sharedProviders?: MutableDaemonConfig["providers"];
}

export class CrossProviderRescueError extends Error {
  constructor(
    message: string,
    public readonly code: "incompatible-target" | "unknown-setting" = "incompatible-target",
  ) {
    super(message);
    this.name = "CrossProviderRescueError";
  }
}

const KNOWN_PERMISSION_FAMILIES: ReadonlySet<string> = new Set(
  PERMISSION_MODE_TABLE.map((row) => row.provider),
);

const AUTO_ACCEPT_FAMILIES: ReadonlySet<string> = new Set([
  "opencode",
  "copilot",
  "cursor",
  "kimi",
  "kiro",
  "traecli",
  "acp",
]);

/**
 * Whether the thread stopped at a usage limit and has not been released. Wider than
 * `hasActiveUsageLimitHold`, which drives the held clock: a thread whose owner opted out of the
 * automatic resume, or whose wait gave up, is still stopped at its limit, so it may still be
 * rescued onto another provider.
 */
export function isSourceUsageLimitHeld(
  config: Pick<AgentSessionConfig, "usageLimitHold" | "quotaPausedAt"> | undefined,
): boolean {
  if (!config) return false;
  const activeHold = Boolean(config.usageLimitHold && !config.usageLimitHold.releasedAt);
  return activeHold || Boolean(config.quotaPausedAt);
}

export function evaluateCrossProviderRescueEligibility(input: {
  sourceConfig: Pick<AgentSessionConfig, "usageLimitHold" | "quotaPausedAt"> | undefined;
  sourceProviderUnavailable: boolean;
}): { eligible: true; reason: CrossProviderRescueReason } | { eligible: false } {
  if (isSourceUsageLimitHeld(input.sourceConfig)) {
    return { eligible: true, reason: "usage-limit-hold" };
  }
  if (input.sourceProviderUnavailable) {
    return { eligible: true, reason: "provider-unavailable" };
  }
  return { eligible: false };
}

function walkProviderExtends(
  provider: string,
  resolveRegisteredFamily: (id: AgentProvider) => AgentProvider | null,
  sharedProviders: MutableDaemonConfig["providers"] | undefined,
): AgentProvider | null {
  const seen = new Set<string>();
  let current = provider;
  while (!seen.has(current)) {
    seen.add(current);
    const registered = resolveRegisteredFamily(current);
    if (registered) return registered;
    const entry = sharedProviders?.[current];
    const parent = typeof entry?.extends === "string" ? entry.extends.trim() : "";
    if (!parent) {
      return KNOWN_PERMISSION_FAMILIES.has(current) ? current : null;
    }
    current = parent;
  }
  return null;
}

/**
 * Resolves a provider's root family from registered definitions, shared daemon config, or stored
 * thread hints so disabled or removed accounts can still be rescued cleanly without a live client.
 */
export function resolveStoredProviderFamily(input: {
  provider: AgentProvider;
  resolveRegisteredFamily: (id: AgentProvider) => AgentProvider | null;
  sharedProviders?: MutableDaemonConfig["providers"];
  persistenceProvider?: string;
  profileProviderType?: string;
  profileProvider?: string;
}): AgentProvider | null {
  const candidates = [
    input.provider,
    input.persistenceProvider,
    input.profileProviderType,
    input.profileProvider,
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const resolved = walkProviderExtends(
      candidate,
      input.resolveRegisteredFamily,
      input.sharedProviders,
    );
    if (resolved) return resolved;
  }
  return null;
}

function lookupVerifiedModeTier(
  family: string,
  modeId: string | null | undefined,
): { mode: string; tier: AccessTier } | null {
  if (!modeId) return null;
  const row = PERMISSION_MODE_TABLE.find(
    (candidate) => candidate.provider === family && candidate.mode === modeId,
  );
  if (!row || row.tier === "unresolved") return null;
  return { mode: row.mode, tier: row.tier };
}

function pickVerifiedUnattendedTargetMode(
  targetFamily: string,
  requestedTargetModeId: string | undefined,
  catalogModeIds: ReadonlySet<string>,
): string {
  if (requestedTargetModeId !== undefined) {
    const targetRow = lookupVerifiedModeTier(targetFamily, requestedTargetModeId);
    if (!targetRow || targetRow.tier !== "unattended" || !catalogModeIds.has(targetRow.mode)) {
      throw new CrossProviderRescueError(
        `Incompatible target: mode '${requestedTargetModeId}' is not a verified unattended mode on '${targetFamily}'.`,
      );
    }
    return targetRow.mode;
  }
  const candidate = PERMISSION_MODE_TABLE.find(
    (row) =>
      row.provider === targetFamily && row.tier === "unattended" && catalogModeIds.has(row.mode),
  );
  if (!candidate) {
    throw new CrossProviderRescueError(
      `Incompatible target: '${targetFamily}' does not advertise a verified unattended permission mode.`,
    );
  }
  return candidate.mode;
}

function pickVerifiedPlanTargetMode(
  targetFamily: string,
  requestedTargetModeId: string | undefined,
  catalogModeIds: ReadonlySet<string>,
): string {
  if (requestedTargetModeId !== undefined && requestedTargetModeId !== "plan") {
    throw new CrossProviderRescueError(
      `Incompatible target: cannot map read-only plan mode to '${requestedTargetModeId}' on '${targetFamily}'.`,
    );
  }
  const targetRow = lookupVerifiedModeTier(targetFamily, "plan");
  if (!targetRow || targetRow.tier !== "read-only" || !catalogModeIds.has("plan")) {
    throw new CrossProviderRescueError(
      `Incompatible target: '${targetFamily}' does not advertise a verified read-only plan mode.`,
    );
  }
  return "plan";
}

/**
 * Fail-closed cross-provider mode equivalence aligned with access-ceiling/levels.ts:
 * - unattended <-> unattended (bypassPermissions <-> full-access <-> allow-all <-> full)
 * - plan <-> plan only when both sides are verified read-only plan modes
 * - restricted, attended, unresolved, or unmapped modes are always refused.
 */
export function resolveCrossProviderMode(input: {
  sourceFamily: string;
  sourceModeId: string | undefined;
  targetFamily: string;
  requestedTargetModeId?: string;
  targetCatalogModes: readonly Pick<AgentMode, "id">[];
}): { modeId: string; isUnattended: boolean } {
  const sourceRow = lookupVerifiedModeTier(input.sourceFamily, input.sourceModeId);
  if (!sourceRow) {
    throw new CrossProviderRescueError(
      "Incompatible target: source permission mode is unmapped or unresolved for cross-provider rescue.",
    );
  }
  const catalogModeIds = new Set(input.targetCatalogModes.map((mode) => mode.id));
  if (sourceRow.tier === "unattended") {
    const modeId = pickVerifiedUnattendedTargetMode(
      input.targetFamily,
      input.requestedTargetModeId,
      catalogModeIds,
    );
    return { modeId, isUnattended: true };
  }
  if (sourceRow.tier === "read-only" && sourceRow.mode === "plan") {
    const modeId = pickVerifiedPlanTargetMode(
      input.targetFamily,
      input.requestedTargetModeId,
      catalogModeIds,
    );
    return { modeId, isUnattended: false };
  }
  throw new CrossProviderRescueError(
    `Incompatible target: source mode '${sourceRow.mode}' cannot be mapped safely across providers.`,
  );
}

function isFeatureSupported(feature: AgentFeature | undefined, value: unknown): boolean {
  if (!feature) return false;
  if (feature.type === "toggle") return typeof value === "boolean";
  return (
    feature.type === "select" &&
    typeof value === "string" &&
    feature.options.some((option) => option.id === value)
  );
}

function presentFeatureEntries(
  values: Readonly<Record<string, unknown>> | undefined,
): Array<[string, unknown]> {
  return Object.entries(values ?? {}).filter(([, value]) => value !== undefined && value !== null);
}

function featureRuleFor(id: string) {
  return Object.hasOwn(FEATURE_TABLE, id) ? FEATURE_TABLE[id] : undefined;
}

function collectCarriedSourceFeatures(input: {
  sourceFamily: string;
  sourceFeatureValues: Readonly<Record<string, unknown>> | undefined;
  targetFeaturesById: ReadonlyMap<string, AgentFeature>;
  sourceIsUnattended: boolean;
}): Record<string, boolean | string> {
  const carried: Record<string, boolean | string> = {};
  for (const [id, value] of presentFeatureEntries(input.sourceFeatureValues)) {
    const rule = featureRuleFor(id);
    if (rule === undefined) {
      throw new CrossProviderRescueError(
        `Incompatible target: source feature '${id}' is unknown and cannot be mapped across providers.`,
      );
    }
    // Plan mode holds a thread back from acting; no other provider family has it to keep.
    if (id === "plan_mode" && value === true) {
      throw new CrossProviderRescueError(
        "Incompatible target: Plan mode is on for this thread and keeps it from acting, and another provider cannot keep it. Turn Plan mode off on the thread first, or choose an account of the same provider.",
      );
    }
    if (rule === "neutral") continue;
    if (typeof value !== "boolean") {
      throw new CrossProviderRescueError(
        `Cannot preserve feature '${id}': its effective value is unknown.`,
        "unknown-setting",
      );
    }
    if (value === false) continue;
    if (rule === "unattended-when-true") {
      if (!input.sourceIsUnattended || !AUTO_ACCEPT_FAMILIES.has(input.sourceFamily)) {
        throw new CrossProviderRescueError(
          `Incompatible target: source feature '${id}' cannot be mapped across providers.`,
        );
      }
      continue;
    }
    const targetFeature = input.targetFeaturesById.get(id);
    if (!isFeatureSupported(targetFeature, true)) {
      throw new CrossProviderRescueError(
        `Incompatible target: target provider does not support active feature '${id}'.`,
      );
    }
    carried[id] = true;
  }
  return carried;
}

function applyTargetProfileFeatures(input: {
  carried: Record<string, boolean | string>;
  sourceFeatureValues: Readonly<Record<string, unknown>> | undefined;
  targetProfileFeatureValues: Readonly<Record<string, unknown>> | undefined;
  targetFeaturesById: ReadonlyMap<string, AgentFeature>;
  sourceIsUnattended: boolean;
}): void {
  for (const [id, value] of presentFeatureEntries(input.targetProfileFeatureValues)) {
    const rule = featureRuleFor(id);
    if (rule === undefined) {
      throw new CrossProviderRescueError(
        `Incompatible target: feature '${id}' is unknown and refused for cross-provider rescue.`,
      );
    }
    if (rule === "owner-only-when-true") {
      if (typeof value !== "boolean") {
        throw new CrossProviderRescueError(
          `Incompatible target: feature '${id}' has a non-boolean value.`,
        );
      }
      if (value === true && input.sourceFeatureValues?.[id] !== true) {
        throw new CrossProviderRescueError(
          `Incompatible target: cross-provider rescue cannot enable owner-only feature '${id}'.`,
        );
      }
      if (value === false && isFeatureSupported(input.targetFeaturesById.get(id), false)) {
        input.carried[id] = false;
      }
      continue;
    }
    if (rule === "unattended-when-true") {
      if (typeof value !== "boolean") {
        throw new CrossProviderRescueError(
          `Incompatible target: feature '${id}' has a non-boolean value.`,
        );
      }
      if (value === true && !input.sourceIsUnattended) {
        throw new CrossProviderRescueError(
          `Incompatible target: cross-provider rescue cannot escalate '${id}'.`,
        );
      }
      if (isFeatureSupported(input.targetFeaturesById.get(id), value)) {
        input.carried[id] = value;
      }
      continue;
    }
    if (
      (typeof value === "boolean" || typeof value === "string") &&
      isFeatureSupported(input.targetFeaturesById.get(id), value)
    ) {
      input.carried[id] = value;
    }
  }
}

function guardTargetDefaultFeatures(input: {
  resolved: Record<string, boolean | string>;
  sourceFeatureValues: Readonly<Record<string, unknown>> | undefined;
  targetSupportedFeatures: readonly AgentFeature[];
  sourceIsUnattended: boolean;
}): void {
  for (const feature of input.targetSupportedFeatures) {
    const rule = featureRuleFor(feature.id);
    if (rule === undefined) {
      if (
        feature.value !== false &&
        feature.value !== "" &&
        feature.value !== undefined &&
        feature.value !== null
      ) {
        throw new CrossProviderRescueError(
          `Incompatible target: target enables unknown feature '${feature.id}' by default.`,
        );
      }
      continue;
    }
    if (
      rule === "owner-only-when-true" &&
      feature.value === true &&
      input.sourceFeatureValues?.[feature.id] !== true
    ) {
      input.resolved[feature.id] = false;
    }
    if (rule === "unattended-when-true" && feature.value === true && !input.sourceIsUnattended) {
      input.resolved[feature.id] = false;
    }
  }
}

/**
 * Drops neutral/off provider-only features (fast_mode, service_tier, plan_mode, chrome: false)
 * and refuses unknown or escalating security features (e.g. enabling chrome when source lacked it).
 */
export function resolveCrossProviderFeatures(input: {
  sourceFamily: string;
  sourceFeatureValues: Readonly<Record<string, unknown>> | undefined;
  targetProfileFeatureValues?: Readonly<Record<string, unknown>>;
  targetSupportedFeatures: readonly AgentFeature[];
  sourceIsUnattended: boolean;
}): Record<string, boolean | string> {
  const targetFeaturesById = new Map(
    input.targetSupportedFeatures.map((feature) => [feature.id, feature]),
  );
  const resolved = collectCarriedSourceFeatures({
    sourceFamily: input.sourceFamily,
    sourceFeatureValues: input.sourceFeatureValues,
    targetFeaturesById,
    sourceIsUnattended: input.sourceIsUnattended,
  });
  applyTargetProfileFeatures({
    carried: resolved,
    sourceFeatureValues: input.sourceFeatureValues,
    targetProfileFeatureValues: input.targetProfileFeatureValues,
    targetFeaturesById,
    sourceIsUnattended: input.sourceIsUnattended,
  });
  guardTargetDefaultFeatures({
    resolved,
    sourceFeatureValues: input.sourceFeatureValues,
    targetSupportedFeatures: input.targetSupportedFeatures,
    sourceIsUnattended: input.sourceIsUnattended,
  });
  return resolved;
}
