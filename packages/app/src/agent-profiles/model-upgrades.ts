import type { AgentModelDefinition, ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type { AgentSnapshotPayload, ProviderPreferences } from "@getpaseo/protocol/messages";
import { isDelegatedAgent } from "@getpaseo/protocol/agent-labels";
import { filterSelectableModels } from "@/provider-selection/model-catalog";

// Only recommend an upgrade when the family and variant survive a numeric version bump.
// Unknown naming schemes still appear in the release notice and can be selected manually.
export function isSuccessor(previous: string | undefined, next: string) {
  const version = /^([^0-9]*?)(\d+(?:\.\d+)*)([-_][a-z][a-z-]*)?$/i;
  const from = previous?.match(version);
  const to = next.match(version);
  if (!from || !to || from[1] !== to[1] || from[3] !== to[3]) return false;
  const before = from[2].split(".").map(Number);
  const after = to[2].split(".").map(Number);
  for (let i = 0; i < Math.max(before.length, after.length); i++) {
    const delta = (after[i] ?? 0) - (before[i] ?? 0);
    if (delta) return delta > 0;
  }
  return false;
}

export function releaseModels(entries: ProviderSnapshotEntry[]) {
  const models = new Map<string, AgentModelDefinition>();
  for (const entry of entries) {
    if (!entry.enabled || entry.status !== "ready") continue;
    for (const model of filterSelectableModels(entry.models ?? null) ?? []) {
      if (!models.has(model.id)) models.set(model.id, model);
    }
  }
  return [...models.values()];
}

export function recommendedReasoning(model: AgentModelDefinition) {
  const choices = model.thinkingOptions ?? [];
  const preferred = [model.metadata?.defaultReasoningEffort, model.defaultThinkingOptionId];
  for (const id of preferred) {
    if (typeof id === "string" && choices.some((option) => option.id === id)) return id;
  }
  return choices.find((option) => option.isDefault)?.id ?? "";
}

export function upgradeGroup(
  group: ProviderPreferences,
  selected: ReadonlySet<string>,
  model: string,
  reasoning: string,
  standardSpeed: boolean,
) {
  return {
    ...group,
    workflows: group.workflows.map((profile) => {
      if (!selected.has(profile.id)) return profile;
      const updated = { ...profile, model, thinkingOptionId: reasoning };
      if (standardSpeed) {
        updated.featureValues = { ...profile.featureValues, service_tier: "default" };
        delete updated.featureValues.fast_mode;
      }
      return updated;
    }),
  };
}

export function canUpgradeThread(agent: AgentSnapshotPayload, modelId: string) {
  return Boolean(
    agent.workspaceId &&
    agent.profile &&
    !agent.archivedAt &&
    !agent.activeTurn &&
    (agent.status === "idle" || agent.status === "closed") &&
    !agent.createdByAgentId &&
    !isDelegatedAgent(agent) &&
    !agent.pendingPermissions.length &&
    !agent.profile.name.endsWith(" (modified)") &&
    isSuccessor(agent.model ?? undefined, modelId),
  );
}

export function newModelIds(
  known: readonly string[] | undefined,
  available: string[],
  configured: (string | undefined)[],
) {
  // Seed a new device quietly, except when a saved profile already has a clear successor.
  return available.filter((id) =>
    known
      ? !known.includes(id)
      : configured.some((source) => isSuccessor(source, id)) &&
        !available.some((other) => isSuccessor(id, other)),
  );
}
