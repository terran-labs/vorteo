import {
  findAgentModel,
  withoutReleaseDate,
  type AgentModelDefinition,
  type ConversationSettings,
  type ConversationSettingsReading,
} from "./agent-sdk-types.js";

function advertisesLevel(model: AgentModelDefinition | undefined, level: string): boolean {
  return model?.thinkingOptions?.some((option) => option.id === level) ?? false;
}

function recordedModel(
  models: readonly AgentModelDefinition[],
  ids: readonly string[],
): AgentModelDefinition | undefined {
  for (const id of ids) {
    const match = findAgentModel(models, id) ?? findAgentModel(models, withoutReleaseDate(id));
    if (match) return match;
  }
  return undefined;
}

interface ImportModelSelection {
  reading: ConversationSettingsReading | null;
  models: readonly AgentModelDefinition[];
  fallbackModelId: string | undefined;
}

/** Resolve the launch model, its supported reasoning level and the default marker together. */
export function advertisedConversationSettings(input: ImportModelSelection): ConversationSettings {
  const { reading, models, fallbackModelId } = input;
  const recorded = recordedModel(models, reading?.modelIds ?? []);
  const running = recorded ?? models.find((model) => model.id === fallbackModelId);
  const level = reading?.thinkingOptionId;
  return {
    ...(running ? { model: running.id } : {}),
    ...(!recorded && running ? { defaultModelId: running.id } : {}),
    ...(level && advertisesLevel(running, level) ? { thinkingOptionId: level } : {}),
  };
}
