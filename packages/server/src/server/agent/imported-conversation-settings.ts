import type {
  AgentModelDefinition,
  ConversationSettings,
  ConversationSettingsReading,
} from "./agent-sdk-types.js";

function advertisedModel(
  models: readonly AgentModelDefinition[],
  id: string,
): AgentModelDefinition | undefined {
  return models.find((candidate) => candidate.id === id || candidate.aliases?.includes(id));
}

function advertisesLevel(model: AgentModelDefinition | undefined, level: string): boolean {
  return model?.thinkingOptions?.some((option) => option.id === level) ?? false;
}

// Provider API ids can carry a release date that the catalog's ids and aliases leave out.
const RELEASE_DATE = /-\d{8}$/;

function recordedModel(
  models: readonly AgentModelDefinition[],
  ids: readonly string[],
): AgentModelDefinition | undefined {
  for (const id of ids) {
    const match =
      advertisedModel(models, id) ?? advertisedModel(models, id.replace(RELEASE_DATE, ""));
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
