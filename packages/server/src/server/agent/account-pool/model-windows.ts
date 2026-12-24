import {
  ClaudeModelFamilySchema,
  type ClaudeModelFamily,
  type UsageLimitHold,
} from "@getpaseo/protocol/usage-limit";
import type { ProviderUsage } from "@getpaseo/protocol/messages";
import { normalizeClaudeManifestModelId } from "../providers/claude/model-manifest.js";

/** The family of a Claude model ("opus", "fable", ...), whose usage Claude may limit on its own. */
export function claudeModelFamily(model: string | null | undefined): ClaudeModelFamily | null {
  const family = ClaudeModelFamilySchema.safeParse(
    normalizeClaudeManifestModelId(model)?.split("-")[1],
  );
  return family.success ? family.data : null;
}

interface ThreadQuotaModel {
  config?: { model?: string | null } | null;
  runtimeInfo?: { model?: string | null; provider: string };
}

/**
 * Existing Claude threads can resolve a default model after launch. Pass the provider type: a
 * connected Claude account's runtime provider is its own id, not "claude".
 */
export function quotaModelForThread(
  thread: ThreadQuotaModel,
  providerType = thread.runtimeInfo?.provider,
): string | undefined {
  if (providerType === "claude" && thread.runtimeInfo?.model) return thread.runtimeInfo.model;
  return thread.config?.model ?? undefined;
}

/** Classifies an Antigravity model ID into its quota bucket when unambiguous. */
export function antigravityTargetGroup(
  model: string | null | undefined,
): "gemini" | "third_party" | null {
  const trimmed = model?.trim().toLowerCase();
  if (!trimmed || /\borchestrator\b/.test(trimmed)) return null;
  if (/^gemini(?:[-_./]|$)/.test(trimmed)) return "gemini";
  if (/^(?:claude|gpt|o[134])(?:[-_./]|$)/.test(trimmed)) return "third_party";
  return null;
}

export function isGoogleThirdPartyWindow(providerType: string, window?: string): boolean {
  return providerType === "antigravity" && (window === "3p-5h" || window === "3p-weekly");
}

/** Keep every expiry until the destination profile and account aliases are resolved. */
export interface LaunchUsageLimits {
  account?: string;
  thirdParty?: string;
  /** Claude holds that cover one model family only, by family. The rest of the account is free. */
  claudeFamilies?: Partial<Record<ClaudeModelFamily, string>>;
}

export function launchLimitedUntil(
  limits: LaunchUsageLimits | undefined,
  providerType: string,
  model?: string | null,
): string | null {
  if (!limits) return null;
  const shared = sharedLimitedUntil(limits, providerType, model);
  const families = limits.claudeFamilies;
  if (providerType !== "claude" || !families) return shared;
  const family = claudeModelFamily(model);
  // An unknown model checks every family, as it checks every other allowance.
  const scoped = family ? [families[family]] : Object.values(families);
  let latest = shared;
  for (const end of scoped) if (end && (!latest || end > latest)) latest = end;
  return latest;
}

function sharedLimitedUntil(
  { account, thirdParty }: LaunchUsageLimits,
  providerType: string,
  model: string | null | undefined,
): string | null {
  if (
    !thirdParty ||
    (providerType === "antigravity" && antigravityTargetGroup(model) === "gemini")
  ) {
    return account ?? null;
  }
  return account && account > thirdParty ? account : thirdParty;
}

/** A saved reset and the usage reader's reset for the same limit can differ by rounding. */
const HOLD_RESET_MATCH_MS = 15 * 60 * 1000;

/**
 * The one model family a Claude hold covers, or null when it covers the whole account.
 *
 * A hold saved without a family covers the account, as it always has, with one exception: a
 * usage reading taken after the stop that shows exactly one used-up window, a model family's,
 * resetting when the hold does. The shared windows then had room after the stop, so the stop
 * was that family's limit and the account's other models are free.
 */
export function claudeHoldFamily(
  hold: Pick<UsageLimitHold, "stoppedAt" | "resetsAt" | "claudeModelFamily">,
  usage: { fetchedAt: string; providers: readonly ProviderUsage[] } | null | undefined,
  provider: string,
): ClaudeModelFamily | null {
  const named = ClaudeModelFamilySchema.safeParse(hold.claudeModelFamily);
  if (named.success) return named.data;
  const reading = usage?.providers.find((entry) => entry.providerId === provider);
  if (!usage || reading?.status !== "available") return null;
  const readAt = Date.parse(reading.fetchedAt ?? usage.fetchedAt);
  if (!(readAt >= Date.parse(hold.stoppedAt))) return null;
  const spent = reading.windows.filter(
    (window) => (window.usedPct ?? 0) >= 100 || window.remainingPct === 0,
  );
  const family = spent.length === 1 ? spent[0]?.claudeModelFamily : undefined;
  if (!family) return null;
  const apart = Date.parse(spent[0]?.resetsAt ?? "") - Date.parse(hold.resetsAt ?? "");
  return Math.abs(apart) <= HOLD_RESET_MATCH_MS ? family : null;
}

/** Display IDs may be lossy. Only the adapter's explicit family can exempt a window. */
export function usageForLaunchModel(
  reading: ProviderUsage,
  providerType: string,
  model: string | null | undefined,
): ProviderUsage {
  if (providerType === "antigravity") {
    const group = antigravityTargetGroup(model);
    if (!group) return reading;
    const windows = reading.windows.filter(
      ({ antigravityModelGroup }) => !antigravityModelGroup || antigravityModelGroup === group,
    );
    return windows.length === reading.windows.length ? reading : { ...reading, windows };
  }
  if (providerType !== "claude") return reading;
  return usageForClaudeFamily(reading, claudeModelFamily(model));
}

/** A retry reads the originating family's usage when known, then falls back to the thread's model. */
export function usageForClaudeRetry(
  reading: ProviderUsage,
  model: string | null | undefined,
  reportedFamily: string | undefined,
): ProviderUsage {
  const family = ClaudeModelFamilySchema.safeParse(reportedFamily);
  return usageForClaudeFamily(reading, family.success ? family.data : claudeModelFamily(model));
}

/** Provider-agnostic retry scoping so generic bootstrap stays free of provider names. */
export function usageForRetry(
  reading: ProviderUsage,
  providerType: string,
  model: string | null | undefined,
  reportedFamily: string | undefined,
): ProviderUsage {
  return providerType === "claude"
    ? usageForClaudeRetry(reading, model, reportedFamily)
    : usageForLaunchModel(reading, providerType, model);
}

/** Whether a recovered live stop should record a completion marker on the quota gate. */
export function recordsRecoveryCompletion(providerType: string): boolean {
  return providerType !== "claude";
}

function usageForClaudeFamily(
  reading: ProviderUsage,
  family: ClaudeModelFamily | null,
): ProviderUsage {
  if (!family) return reading;
  const windows = reading.windows.filter(
    (window) => !window.claudeModelFamily || window.claudeModelFamily === family,
  );
  return windows.length === reading.windows.length ? reading : { ...reading, windows };
}
