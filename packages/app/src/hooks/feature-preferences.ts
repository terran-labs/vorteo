import type { AgentFeature } from "@getpaseo/protocol/agent-types";

/** Settings the owner turns on for one thread at a time. */
const PER_THREAD_FEATURE_IDS: ReadonlySet<string> = new Set(["computer_use"]);

/** The settings a new draft takes over from an existing thread. */
export function carriedFeatureValues(
  features: readonly AgentFeature[] | undefined,
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const feature of features ?? []) {
    if (!PER_THREAD_FEATURE_IDS.has(feature.id)) values[feature.id] = feature.value;
  }
  return values;
}

export function pruneFeatureValues(
  featureValues: Record<string, unknown>,
  features: AgentFeature[],
): Record<string, unknown> {
  const allowedFeatureIds = new Set(features.map((feature) => feature.id));
  let changed = false;
  const next: Record<string, unknown> = {};

  for (const [featureId, value] of Object.entries(featureValues)) {
    if (!allowedFeatureIds.has(featureId)) {
      changed = true;
      continue;
    }
    next[featureId] = value;
  }

  return changed ? next : featureValues;
}

export function applyFeatureValues(
  features: AgentFeature[],
  featureValues: Record<string, unknown>,
): AgentFeature[] {
  if (Object.keys(featureValues).length === 0) {
    return features;
  }

  return features.map((feature) => {
    if (!Object.prototype.hasOwnProperty.call(featureValues, feature.id)) {
      return feature;
    }

    return {
      ...feature,
      value: featureValues[feature.id],
    } as AgentFeature;
  });
}

/**
 * The feature values a draft launches with. Until the Host lists the model's features, the values
 * set on this draft are kept as they are; saved ones may be from another model, so they wait.
 */
export function resolveFeatureValues(args: {
  features: AgentFeature[] | undefined;
  persistedFeatureValues: Record<string, unknown>;
  localFeatureValues: Record<string, unknown>;
}): Record<string, unknown> {
  if (!args.features) return args.localFeatureValues;
  const next: Record<string, unknown> = {};

  for (const feature of args.features) {
    if (Object.prototype.hasOwnProperty.call(args.localFeatureValues, feature.id)) {
      next[feature.id] = args.localFeatureValues[feature.id];
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(args.persistedFeatureValues, feature.id)) {
      next[feature.id] = args.persistedFeatureValues[feature.id];
    }
  }

  return next;
}
