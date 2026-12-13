import type { AgentProfile } from "@getpaseo/protocol/messages";
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import { resolveProviderType } from "@getpaseo/protocol/provider-preferences";
import { findModelByReference } from "@/provider-selection/model-catalog";
import { permissionModeLabel, profilePermissionMismatch } from "./permission-mismatch";
import { effectiveReasoning } from "./shared-choices";

interface PresentationInput {
  existingConversation?: boolean;
  selectedProfileId?: string;
  definitions: AgentProfile[] | null;
  entries: readonly ProviderSnapshotEntry[] | undefined;
  currentProvider?: string;
  currentModeId?: string | null;
  currentModel?: string | null;
  currentThinkingOptionId?: string | null;
  accountIndependent: boolean;
  providers: Parameters<typeof resolveProviderType>[1];
}

export function presentationChoices(input: PresentationInput) {
  const definition = input.definitions?.find((row) => row.id === input.selectedProfileId);
  const provider = input.currentProvider ?? definition?.provider;
  const entry = input.entries?.find((row) => row.provider === provider);
  const reasoning = effectiveReasoning({
    entry,
    model: input.currentModel ?? definition?.model,
    thinkingOptionId: input.existingConversation
      ? input.currentThinkingOptionId
      : (input.currentThinkingOptionId ?? definition?.thinkingOptionId),
  });
  const conversation = input.existingConversation
    ? unmatchedConversation(input, definition, entry, reasoning?.id)
    : undefined;
  return { conversation, reasoningLabel: reasoning?.label };
}

function unmatchedConversation(
  input: PresentationInput,
  definition: AgentProfile | undefined,
  entry: ProviderSnapshotEntry | undefined,
  reasoningId?: string,
) {
  const { currentProvider, currentModel, currentModeId } = input;
  const modelId = currentModel ?? "";
  const models = entry?.models ?? null;
  const model = findModelByReference(models, modelId);
  const providerType = currentProvider && resolveProviderType(currentProvider, input.providers);
  if (input.selectedProfileId && !input.definitions) return undefined;
  if (definition) {
    const providerMatches = matchesAccount(input, definition.provider, providerType);
    const modelMatches = matchesModel(definition.model, modelId, model?.id, models);
    const reasoningMatches =
      !definition.thinkingOptionId || !reasoningId || definition.thinkingOptionId === reasoningId;
    const permissionsDiffer = profilePermissionMismatch(definition, currentModeId, entry);
    if (providerMatches && modelMatches && reasoningMatches && !permissionsDiffer) return undefined;
  }
  return {
    providerLabel: providerType?.split("-account-")[0],
    modelLabel: model?.label ?? modelId,
    modeLabel: currentModeId ? permissionModeLabel(currentModeId, entry) : undefined,
  };
}

function matchesModel(
  presetModel: string | undefined,
  modelId: string,
  canonicalId: string | undefined,
  models: ProviderSnapshotEntry["models"] | null,
) {
  if (!presetModel || !modelId) return true;
  return (
    (findModelByReference(models ?? null, presetModel)?.id ?? presetModel) ===
    (canonicalId ?? modelId)
  );
}

function matchesAccount(input: PresentationInput, presetProvider: string, providerType?: string) {
  if (!input.currentProvider || input.currentProvider === presetProvider) return true;
  return (
    input.accountIndependent &&
    resolveProviderType(presetProvider, input.providers) === providerType
  );
}
