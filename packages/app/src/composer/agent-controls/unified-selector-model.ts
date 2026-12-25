import type {
  AgentFeature,
  AgentMode,
  ProviderSnapshotEntry,
} from "@getpaseo/protocol/agent-types";
import type { AgentProfile, SharedProviderPreferences } from "@getpaseo/protocol/messages";
import { profileModels } from "@getpaseo/protocol/agent-profile";
import {
  canonicalProfileId,
  resolveProviderType,
  type ProviderAncestry,
} from "@getpaseo/protocol/provider-preferences";
import {
  FAST_MODE_FEATURE_ID,
  PLAN_MODE_FEATURE_ID,
  SPEED_FEATURE_ID,
} from "@/agent-controls/policy";
import { shortModelName } from "@/agent-profiles/model-name";
import { findModelByReference } from "@/provider-selection/model-catalog";
import { isFeatureActive } from "./utils";
import { profileRequiresNodeAccessEnforcement } from "@/agent-profiles/internal/capabilities";
import type { AgentProfilePickerRow } from "@/agent-profiles/internal/use-agent-profile-picker";

export type SelectorWidthTier = "wide" | "medium" | "narrow";

/** Semantic status and accent tones for permission and feature glyphs. */
export type SemanticTone = "danger" | "warning" | "info" | "success" | "accent" | "muted";

export type ManualModeGlyphKind =
  | "shield-alert"
  | "plan"
  | "shield-check"
  | "shield-question"
  | "shield";

export interface ManualModeVisual {
  kind: ManualModeGlyphKind;
  tone: SemanticTone;
  shortLabel: string;
  fullLabel: string;
}

export interface ActiveManualFeatureGlyph {
  id: string;
  kind: "speed" | "chrome" | "auto" | "plan" | "feature";
  icon?: string;
  tone: SemanticTone;
  label: string;
}

export interface UnifiedProfileRow {
  id: string;
  name: string;
  subtitle: string;
  icon: string;
  provider: string;
  active: boolean;
  unavailable: boolean;
}

export function resolveSelectorWidthTier(
  width: number,
  isCompactLayout?: boolean,
  source: "window" | "container" = "window",
): SelectorWidthTier {
  if (isCompactLayout) return "narrow";
  if (source === "container") {
    if (width <= 320) return "narrow";
    if (width <= 480) return "medium";
    return "wide";
  }
  if (width <= 460) return "narrow";
  if (width <= 840) return "medium";
  return "wide";
}

/**
 * Resolves the effective canonical profile ID for an existing or draft thread.
 * Prefers the daemon-resolved `canonicalId` (from `agent.profile.canonicalId`) and falls back
 * to client-side canonicalization for older daemons that omit it.
 */
export function resolveCanonicalSelectedProfileId(input: {
  storedProfileId?: string;
  canonicalProfileId?: string;
  preferences?: SharedProviderPreferences;
  providers?: Readonly<Record<string, ProviderAncestry>>;
  accountIndependent?: boolean;
}): string | undefined {
  const canonical = input.canonicalProfileId?.trim();
  if (canonical) return canonical;
  const stored = input.storedProfileId?.trim();
  if (!stored) return undefined;
  if (input.preferences && input.accountIndependent) {
    return canonicalProfileId(stored, input.preferences, input.providers ?? {});
  }
  return stored;
}

/**
 * Formats the Model text shown on the Manual M1 button face.
 * Keeps readable model identity across wide, medium (720px), and narrow (390px) viewports.
 * Never outputs the word "Brain".
 */
export function formatManualModelLabel(
  rawLabel: string | null | undefined,
  tier: SelectorWidthTier,
): string {
  const cleaned = (rawLabel ?? "").trim();
  if (!cleaned) return "Model";
  if (tier !== "narrow" || cleaned.length <= 7) return cleaned;
  const parts = cleaned.split(/\s+/u).filter(Boolean);
  if (parts.length <= 1) return cleaned;
  const first = parts[0] ?? cleaned;
  const rest = parts.slice(1);
  if (/^[0-9]+(?:\.[0-9]+)*$/u.test(rest[0] ?? "") && rest.length === 1) {
    return first;
  }
  const nonNumeric = parts.filter((part) => !/^[0-9]+(?:\.[0-9]+)*$/u.test(part));
  const lastDistinctive = nonNumeric.at(-1);
  if (lastDistinctive && lastDistinctive.length >= 3 && lastDistinctive.length <= 10) {
    return lastDistinctive;
  }
  return first;
}

/** Formats the Effort label shown on the Manual M1 button face. */
export function formatManualEffortLabel(
  rawLabel: string | null | undefined,
  tier: SelectorWidthTier,
): string | null {
  const cleaned = (rawLabel ?? "").trim();
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  if (lower === "low") return "Low";
  if (lower === "high") return "High";
  if (lower === "medium") return "Med";
  if (lower === "extra high" || lower === "xhigh")
    return tier === "narrow" ? "XHigh" : "Extra High";
  if (lower === "minimum" || lower === "minimal") return "Min";
  if (lower === "maximum") return "Max";
  return cleaned;
}

interface ModeRule {
  tiers: readonly string[];
  idTokens: readonly string[];
  labelTokens: readonly string[];
  kind: ManualModeGlyphKind;
  tone: SemanticTone;
  fallbackLabel: string;
  shortLabel: (lowerId: string, lowerLabel: string) => string;
}

const MODE_RULES: readonly ModeRule[] = [
  {
    tiers: ["danger", "red"],
    idTokens: ["bypass", "full-access", "full_access", "danger", "yolo"],
    labelTokens: ["full access", "bypass"],
    kind: "shield-alert",
    tone: "danger",
    fallbackLabel: "Full access",
    // The entry in delete-check.tsx, so a closed picker shows which Bypass is on.
    shortLabel: (id) => (id.includes("deletecheckoff") ? "No delete check" : "Full"),
  },
  {
    tiers: ["planning", "info", "blue"],
    idTokens: ["plan"],
    labelTokens: ["plan"],
    kind: "plan",
    tone: "info",
    fallbackLabel: "Plan",
    shortLabel: () => "Plan",
  },
  {
    tiers: ["success", "green"],
    idTokens: ["auto", "acceptedits", "accept", "workspace-write", "dontask"],
    labelTokens: ["auto", "accept edits"],
    kind: "shield-check",
    tone: "success",
    fallbackLabel: "Auto",
    shortLabel: (id, label) => (id.includes("accept") || label.includes("edit") ? "Edits" : "Auto"),
  },
  {
    tiers: ["warning", "yellow", "amber"],
    idTokens: ["ask", "on-request"],
    labelTokens: ["ask"],
    kind: "shield-question",
    tone: "warning",
    fallbackLabel: "Ask",
    shortLabel: () => "Ask",
  },
];

function matchesModeRule(
  rule: ModeRule,
  tier: string,
  lowerId: string,
  lowerLabel: string,
): boolean {
  if (tier && rule.tiers.includes(tier)) return true;
  if (rule.idTokens.some((token) => lowerId.includes(token))) return true;
  return rule.labelTokens.some((token) => lowerLabel.includes(token));
}

function fallbackShortModeLabel(label: string, id: string): string {
  if (!label) return id;
  if (label.length <= 7) return label;
  return label.split(/\s+/u)[0] ?? label;
}

/**
 * Maps a mode ID and color tier to a permission glyph
 * semantic color contract (danger = Full/Bypass, info = Plan, success = Auto/Accept Edits,
 * warning = Ask, muted = Default/Read-only).
 */
export function resolveManualModeVisual(mode: {
  id?: string | null;
  label?: string | null;
  colorTier?: string | null;
}): ManualModeVisual | null {
  const id = (mode.id ?? "").trim();
  const label = (mode.label ?? "").trim();
  if (!id && !label) return null;
  const lowerId = id.toLowerCase();
  const lowerLabel = label.toLowerCase();
  const tier = (mode.colorTier ?? "").trim().toLowerCase();

  for (const rule of MODE_RULES) {
    if (matchesModeRule(rule, tier, lowerId, lowerLabel)) {
      return {
        kind: rule.kind,
        tone: rule.tone,
        shortLabel: rule.shortLabel(lowerId, lowerLabel),
        fullLabel: label || rule.fallbackLabel,
      };
    }
  }
  return {
    kind: "shield",
    tone: "muted",
    shortLabel: fallbackShortModeLabel(label, id),
    fullLabel: label || id,
  };
}

function mapActiveFeatureGlyph(feature: AgentFeature): ActiveManualFeatureGlyph {
  const optionLabel =
    feature.type === "select"
      ? feature.options.find((opt) => opt.id === feature.value)?.label
      : undefined;
  if (
    feature.id === FAST_MODE_FEATURE_ID ||
    feature.id === SPEED_FEATURE_ID ||
    feature.id === "speed"
  ) {
    return {
      id: feature.id,
      kind: "speed",
      icon: feature.icon ?? "zap",
      tone: "warning",
      label: optionLabel || feature.label || "Fast",
    };
  }
  if (feature.id === "chrome") {
    return {
      id: feature.id,
      kind: "chrome",
      icon: feature.icon ?? "globe",
      tone: "accent",
      label: feature.label || "Browser",
    };
  }
  if (feature.id === "auto_accept") {
    return {
      id: feature.id,
      kind: "auto",
      icon: feature.icon ?? "shield-check",
      tone: "success",
      label: optionLabel || feature.label,
    };
  }
  if (feature.id === PLAN_MODE_FEATURE_ID) {
    return {
      id: feature.id,
      kind: "plan",
      icon: feature.icon ?? "list-todo",
      tone: "info",
      label: optionLabel || feature.label,
    };
  }
  return {
    id: feature.id,
    kind: "feature",
    icon: feature.icon,
    tone: "accent",
    label: optionLabel ? `${feature.label}: ${optionLabel}` : feature.label,
  };
}

/**
 * Extracts active (non-default) manual features to render as compact semantic glyphs on the
 * Manual M1 button face (Speed bolt, Chrome globe, etc.). Inactive/default features stay hidden.
 */
export function resolveActiveManualFeatureGlyphs(
  features: readonly AgentFeature[] | undefined,
): ActiveManualFeatureGlyph[] {
  if (!features?.length) return [];
  return features.filter(isFeatureActive).map(mapActiveFeatureGlyph);
}

function summarizeProfileModels(
  profile: AgentProfile,
  entries: readonly ProviderSnapshotEntry[] | undefined,
  providers: Readonly<Record<string, ProviderAncestry>> | undefined,
): string {
  const resolveLabel = (modelId: string, providerHint?: string) => {
    const entry = entries?.find(
      (candidate) =>
        candidate.provider === providerHint ||
        (providerHint && resolveProviderType(candidate.provider, providers ?? {}) === providerHint),
    );
    return findModelByReference(entry?.models ?? null, modelId)?.label ?? shortModelName(modelId);
  };
  const models = profileModels(profile);
  if (models.length > 0) {
    return models
      .flatMap((m) => (m.model ? [resolveLabel(m.model, m.provider ?? profile.provider)] : []))
      .filter(Boolean)
      .slice(0, 3)
      .join(" → ");
  }
  if (profile.model?.trim()) {
    return resolveLabel(profile.model.trim(), profile.provider);
  }
  return "Account default";
}

function summarizeProfileDefinition(
  profile: AgentProfile | undefined,
  row: AgentProfilePickerRow,
  entries: readonly ProviderSnapshotEntry[] | undefined,
  providers: Readonly<Record<string, ProviderAncestry>> | undefined,
): string {
  if (!profile) return row.summary;
  const models = profileModels(profile);
  const modelChain = summarizeProfileModels(profile, entries, providers);
  const primary = models[0];
  const effortRaw = primary?.thinkingOptionId ?? profile.thinkingOptionId;
  const effort = effortRaw ? formatManualEffortLabel(effortRaw, "medium") : null;
  const modeId = primary?.modeId ?? profile.modeId;
  const modeVisual = modeId ? resolveManualModeVisual({ id: modeId }) : null;
  const parts = [modelChain, effort, modeVisual?.fullLabel].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : row.summary;
}

/**
 * Builds a clean, deduplicated list of profiles for the unified composer `Profiles` tab.
 * Never duplicates profiles per account — formula routing chooses the account automatically.
 */
export function buildUnifiedProfileRows(input: {
  rows: readonly AgentProfilePickerRow[];
  definitions: readonly AgentProfile[] | null;
  entries?: readonly ProviderSnapshotEntry[];
  providers?: Readonly<Record<string, ProviderAncestry>>;
  selectedProfileId?: string;
  canonicalProfileId?: string;
  supportsNodeAccess?: boolean;
}): UnifiedProfileRow[] {
  const seen = new Set<string>();
  const result: UnifiedProfileRow[] = [];
  const activeIds = new Set(
    [input.selectedProfileId, input.canonicalProfileId].filter((value): value is string =>
      Boolean(value && value.trim()),
    ),
  );

  for (const row of input.rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    const definition = input.definitions?.find((item) => item.id === row.id);
    if (!input.supportsNodeAccess && profileRequiresNodeAccessEnforcement(definition)) continue;
    const matchesLegacy = definition?.legacyIds?.some((legacy) => activeIds.has(legacy)) ?? false;
    result.push({
      id: row.id,
      name: row.name,
      subtitle: summarizeProfileDefinition(definition, row, input.entries, input.providers),
      icon: row.icon || definition?.icon || "",
      provider: row.provider,
      active: activeIds.has(row.id) || matchesLegacy,
      unavailable: Boolean(row.unavailable),
    });
  }
  return result;
}

/** Maps a semantic tone to the exact theme color token for the selected mode. */
export function resolveSemanticToneColor(
  tone: SemanticTone,
  colors: {
    statusDotDanger: string;
    statusDotWarning: string;
    statusDotRunning: string;
    statusDotSuccess: string;
    accentText: string;
    foregroundMuted: string;
  },
): string {
  switch (tone) {
    case "danger":
      return colors.statusDotDanger;
    case "warning":
      return colors.statusDotWarning;
    case "info":
      return colors.statusDotRunning;
    case "success":
      return colors.statusDotSuccess;
    case "accent":
      return colors.accentText;
    case "muted":
      return colors.foregroundMuted;
  }
}

export function resolveSelectedMode(
  modes: readonly AgentMode[] | undefined,
  selectedModeId: string | null | undefined,
): AgentMode | null {
  if (!modes?.length) return null;
  if (!selectedModeId) return modes[0] ?? null;
  return modes.find((mode) => mode.id === selectedModeId) ?? modes[0] ?? null;
}
