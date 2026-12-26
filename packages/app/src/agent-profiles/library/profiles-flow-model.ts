import type { AgentProfile, ProfileLibrary } from "@getpaseo/protocol/agent-profile";
import type { SelectFieldDisplay, SelectFieldOption } from "@/components/ui/select-field";
import { findModelByReference } from "@/provider-selection/model-catalog";
import type { DeletionImpact } from "@/execution-installation/profile-library-request";
import type { SnapshotModel, UnifiedProviderCatalog } from "./unified-model-picker-model";

export function findProviderCatalog(
  catalogs: readonly UnifiedProviderCatalog[],
  provider: string,
): UnifiedProviderCatalog | undefined {
  return catalogs.find((catalog) => catalog.provider === provider);
}

export function findCatalogModel(
  catalog: UnifiedProviderCatalog | undefined,
  modelId: string | undefined,
): SnapshotModel | undefined {
  if (!catalog || !modelId) return undefined;
  // Saved profiles may name a model by one of its short or older names.
  return findModelByReference([...catalog.models], modelId) ?? undefined;
}

export function providerDisplay(
  catalogs: readonly UnifiedProviderCatalog[],
  provider: string,
): SelectFieldDisplay {
  const match = findProviderCatalog(catalogs, provider);
  if (!match) return { label: provider };
  return {
    label: match.isGateway ? `${match.label} (Gateway)` : match.label,
  };
}

export function modelDisplay(
  catalog: UnifiedProviderCatalog | undefined,
  modelId: string | undefined,
): SelectFieldDisplay {
  if (!modelId) return { label: "Account default" };
  const match = findCatalogModel(catalog, modelId);
  return { label: match?.label ?? modelId };
}

export function effortSelectOptions(model: SnapshotModel | undefined): SelectFieldOption<string>[] {
  const items = model?.thinkingOptions ?? [];
  if (items.length === 0) return [];
  return [
    { id: "", value: "", label: "Default effort" },
    ...items.map((opt) => ({ id: opt.id, value: opt.id, label: opt.label })),
  ];
}

export function effortDisplay(
  model: SnapshotModel | undefined,
  thinkingOptionId: string | undefined,
): SelectFieldDisplay {
  if (!thinkingOptionId) return { label: "Default" };
  const match = model?.thinkingOptions?.find((opt) => opt.id === thinkingOptionId);
  return { label: match?.label ?? thinkingOptionId };
}

export function modeSelectOptions(
  catalog: UnifiedProviderCatalog | undefined,
): SelectFieldOption<string>[] {
  const items = catalog?.modes ?? [];
  if (items.length === 0) return [];
  return [
    { id: "", value: "", label: "Default permissions" },
    ...items.map((mode) => ({ id: mode.id, value: mode.id, label: mode.label })),
  ];
}

export function modeDisplay(
  catalog: UnifiedProviderCatalog | undefined,
  modeId: string | undefined,
): SelectFieldDisplay {
  if (!modeId) return { label: "Default" };
  const match = catalog?.modes.find((mode) => mode.id === modeId);
  return { label: match?.label ?? modeId };
}

export function filterCatalogModels(
  models: readonly SnapshotModel[],
  query: string,
): readonly SnapshotModel[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return models;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  return models.filter((model) => {
    const haystack = `${model.label} ${model.id}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

/** An older coordinator cannot detach incoming references, including aliases. */
export function linkedProfiles(library: ProfileLibrary, target: AgentProfile): string[] {
  return library.profiles
    .filter(
      (profile) =>
        profile.id !== target.id &&
        [profile.workerProfileId, ...(profile.workerProfileIds ?? [])].some(
          (id) =>
            id &&
            (id === target.id ||
              library.aliases[id] === target.id ||
              target.legacyIds?.includes(id)),
        ),
    )
    .map((profile) => profile.name);
}

/** What Settings knows points at a profile. Threads and schedules keep ids it cannot count. */
export interface ProfileReferences {
  /** Earlier ids and aliases that older threads, schedules and roles still open it with. */
  earlierIds: string[];
  /** Names of the profiles that use it as a helper. */
  linkedFrom: string[];
  isDefault: boolean;
}

export function profileReferences(
  library: ProfileLibrary,
  target: AgentProfile,
): ProfileReferences {
  const aliases = Object.keys(library.aliases).filter((id) => library.aliases[id] === target.id);
  return {
    earlierIds: [...new Set([...(target.legacyIds ?? []), ...aliases])],
    linkedFrom: linkedProfiles(library, target),
    isDefault: library.defaultProfileId === target.id,
  };
}

export function hasReferences(references: ProfileReferences): boolean {
  return references.isDefault || references.earlierIds.length + references.linkedFrom.length > 0;
}

/** One plain line for each kind of reference, with its count. */
export function referenceLines(references: ProfileReferences): string[] {
  const lines: string[] = [];
  const { earlierIds, linkedFrom } = references;
  if (references.isDefault) lines.push("It is the default agent profile.");
  if (linkedFrom.length)
    lines.push(
      `${linkedFrom.length} ${linkedFrom.length === 1 ? "profile uses" : "profiles use"} it as a helper: ${linkedFrom.join(", ")}.`,
    );
  if (earlierIds.length)
    lines.push(
      `${earlierIds.length} earlier profile ${earlierIds.length === 1 ? "ID leads" : "IDs lead"} to it, so older threads, schedules and roles still open with it.`,
    );
  return lines;
}

/**
 * Where a deleted profile's references can go: every other profile. The default comes first as
 * the suggestion, or the next profile when the default is the one being deleted.
 */
export function replacementChoices(library: ProfileLibrary, target: AgentProfile): AgentProfile[] {
  const others = library.profiles.filter((profile) => profile.id !== target.id);
  const preferred = others.find((profile) => profile.id === library.defaultProfileId);
  return preferred ? [preferred, ...others.filter((profile) => profile !== preferred)] : others;
}

/**
 * A profile with helpers of its own cannot be a helper. Moving helper links to one removes them
 * instead; a link back to the deleted profile does not count, since it goes away too.
 */
export function cannotBeHelper(
  library: ProfileLibrary,
  heir: AgentProfile,
  target: AgentProfile,
): boolean {
  return [heir.workerProfileId, ...(heir.workerProfileIds ?? [])].some(
    (id) =>
      id &&
      id !== target.id &&
      library.aliases[id] !== target.id &&
      !target.legacyIds?.includes(id),
  );
}

function names(items: { name: string }[]) {
  return items.map((item) => item.name).join(", ") || "none";
}

export function deletionDetails(impact: DeletionImpact) {
  const lines: string[] = [];
  for (const profile of impact.affected) {
    lines.push(
      `${profile.name} loses the link to ${impact.target.name}. Remaining helpers: ${names(profile.remaining)}.`,
    );
  }
  if (impact.outgoingHelpers?.length) {
    lines.push(
      `Links from ${impact.target.name} to ${names(impact.outgoingHelpers)} will be removed.`,
    );
  }
  for (const change of impact.defaultChanges ?? []) {
    if (change.kind === "helpers") {
      lines.push(
        `${change.provider} default helpers: ${names(change.previous)} → ${names(change.replacement)}.`,
      );
    } else {
      const scope = change.kind === "provider" ? change.provider : "Installation";
      lines.push(
        `${scope} default: ${change.previous?.name ?? "none"} → ${change.replacement?.name ?? "none"}.`,
      );
    }
  }
  if (!impact.defaultChanges?.length) {
    if (impact.defaultChanged) {
      lines.push(`New default agent profile: ${impact.nextDefault?.name ?? "none"}.`);
    }
    if (impact.providerDefaults.length) {
      lines.push(`Default helpers change for ${impact.providerDefaults.join(", ")}.`);
    }
  }
  return lines.join("\n");
}
