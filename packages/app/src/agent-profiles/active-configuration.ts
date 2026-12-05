import type { AgentProfile } from "@getpaseo/protocol/messages";
import type { AgentFeature, ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import {
  resolveProviderType,
  type ProviderAncestry,
} from "@getpaseo/protocol/provider-preferences";
import { filterSelectableModels, findModelByReference } from "@/provider-selection/model-catalog";
import { effectiveModel, effectiveReasoning } from "./shared-choices";

type CatalogEntry = Pick<ProviderSnapshotEntry, "models" | "modes" | "defaultModeId">;

/** What a running conversation is using, whether or not a profile set it. */
export interface ConversationSettings {
  provider?: string;
  model?: string | null;
  thinkingOptionId?: string | null;
  modeId?: string | null;
  features?: readonly Pick<AgentFeature, "id" | "value">[];
}

interface ActiveConfigurationInput {
  settings: ConversationSettings;
  entry: CatalogEntry | undefined;
  definitions: readonly AgentProfile[] | null;
  providers?: Readonly<Record<string, ProviderAncestry>>;
}

/** A profile names a provider type or an account of it; a broken ancestry compares as written. */
function providerType(provider: string, providers: ActiveConfigurationInput["providers"]) {
  try {
    return resolveProviderType(provider, providers ?? {});
  } catch {
    return provider;
  }
}

/**
 * The saved profile whose account type, model, reasoning, permissions and feature values equal
 * the conversation's. Unknown settings never match: a missing value is not evidence of equality.
 */
export function matchingProfile(input: ActiveConfigurationInput): AgentProfile | null {
  const { settings, entry } = input;
  const modelId = settings.model?.trim();
  if (!settings.provider || !modelId || !settings.modeId || !entry) return null;
  const type = providerType(settings.provider, input.providers);
  const model = findModelByReference(filterSelectableModels(entry.models ?? null), modelId);
  const reasoning = effectiveReasoning({
    entry,
    model: modelId,
    thinkingOptionId: settings.thinkingOptionId,
  })?.id;
  const matches = (profile: AgentProfile) => {
    if (providerType(profile.provider, input.providers) !== type) return false;
    const profileModel = effectiveModel(entry, profile.model);
    const sameModel =
      profileModel && model ? profileModel.id === model.id : profile.model?.trim() === modelId;
    if (!sameModel) return false;
    if ((profile.modeId?.trim() || entry.defaultModeId) !== settings.modeId) return false;
    const profileReasoning = effectiveReasoning({
      entry,
      model: profile.model,
      thinkingOptionId: profile.thinkingOptionId,
    })?.id;
    if (profileReasoning !== reasoning) return false;
    return Object.entries(profile.featureValues ?? {}).every(
      ([id, value]) => settings.features?.find((feature) => feature.id === id)?.value === value,
    );
  };
  // Prefer the profile that pins the most feature values over one that leaves them to defaults.
  const pinned = (profile: AgentProfile) => Object.keys(profile.featureValues ?? {}).length;
  return (
    input.definitions
      ?.filter(matches)
      .reduce<AgentProfile | null>(
        (best, profile) => (best && pinned(best) >= pinned(profile) ? best : profile),
        null,
      ) ?? null
  );
}

/** Catalog labels for the conversation's model and permissions, or the known IDs without them. */
export function activeConfiguration(input: ActiveConfigurationInput) {
  const { settings, entry } = input;
  const modelId = settings.model?.trim();
  const modeId = settings.modeId?.trim();
  // A running conversation can use a model the catalog no longer offers for new ones.
  const model = modelId
    ? (findModelByReference(entry?.models ?? null, modelId)?.label ?? modelId)
    : null;
  const mode = modeId
    ? (entry?.modes?.find((candidate) => candidate.id === modeId)?.label ?? modeId)
    : null;
  return { model, mode, matchingProfileName: matchingProfile(input)?.name ?? null };
}
