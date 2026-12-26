import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { AgentProvider, AgentSessionConfig } from "@getpaseo/protocol/agent-types";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { mergeProviderPreferences, useFormPreferences } from "./use-form-preferences";
import {
  applyFeatureValues,
  pruneFeatureValues,
  resolveFeatureValues,
} from "./feature-preferences";

type DraftFeatureConfig = Pick<
  AgentSessionConfig,
  "provider" | "cwd" | "modeId" | "model" | "thinkingOptionId"
>;

/** Values set on this draft. They belong to one provider; null takes the draft's first one. */
interface LocalFeatureValues {
  provider: AgentProvider | null;
  values: Record<string, unknown>;
}

const NO_FEATURE_VALUES: Record<string, unknown> = {};

export function useDraftAgentFeatures(input: {
  serverId: string | null | undefined;
  provider: AgentProvider | null;
  cwd: string | null | undefined;
  modeId: string | null | undefined;
  modelId: string | null | undefined;
  thinkingOptionId: string | null | undefined;
  initialFeatureValues?: Record<string, unknown>;
}) {
  const { t } = useTranslation();
  const { serverId, provider, cwd, modeId, modelId, thinkingOptionId, initialFeatureValues } =
    input;
  const [local, setLocal] = useState<LocalFeatureValues>(() => ({
    provider: null,
    values: initialFeatureValues ?? NO_FEATURE_VALUES,
  }));
  const client = useHostRuntimeClient(serverId ?? "");
  const isConnected = useHostRuntimeIsConnected(serverId ?? "");
  const { preferences, updatePreferences } = useFormPreferences();
  const normalizedCwd = cwd?.trim() || "";
  const normalizedProvider = provider ?? null;
  const localFeatureValues =
    local.provider === null || local.provider === normalizedProvider
      ? local.values
      : NO_FEATURE_VALUES;
  const persistedFeatureValues = useMemo(
    () => (provider ? (preferences.providerPreferences?.[provider]?.featureValues ?? {}) : {}),
    [preferences.providerPreferences, provider],
  );

  const draftConfig = useMemo<DraftFeatureConfig | null>(() => {
    if (!normalizedProvider || !normalizedCwd) {
      return null;
    }

    return {
      provider: normalizedProvider,
      cwd: normalizedCwd,
      ...(modeId ? { modeId } : {}),
      ...(modelId ? { model: modelId } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
    };
  }, [modeId, modelId, normalizedCwd, normalizedProvider, thinkingOptionId]);

  const featuresQuery = useQuery({
    queryKey: [
      "providerFeatures",
      serverId ?? null,
      normalizedProvider,
      normalizedCwd || null,
      modeId ?? null,
      modelId ?? null,
      thinkingOptionId ?? null,
    ],
    enabled: Boolean(serverId && client && isConnected && draftConfig),
    staleTime: 5 * 60 * 1000,
    queryFn: async () => {
      if (!client || !draftConfig) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      const payload = await client.listProviderFeatures(draftConfig);
      if (payload.error) {
        throw new Error(payload.error);
      }
      return payload.features ?? [];
    },
  });
  const availableFeaturesRaw = featuresQuery.data;
  const availableFeatures = useMemo(() => availableFeaturesRaw ?? [], [availableFeaturesRaw]);
  const featureValues = useMemo(
    () =>
      resolveFeatureValues({
        features: availableFeaturesRaw,
        persistedFeatureValues,
        localFeatureValues,
      }),
    [availableFeaturesRaw, localFeatureValues, persistedFeatureValues],
  );

  const features = useMemo(() => {
    return applyFeatureValues(availableFeatures, featureValues);
  }, [availableFeatures, featureValues]);

  // Leaving a provider drops the values set for it. A profile can set the next provider's values
  // just before the draft moves there, so values of any other provider stay.
  const previousProviderRef = useRef<AgentProvider | null>(null);
  useEffect(() => {
    if (!normalizedProvider) return;
    const previousProvider = previousProviderRef.current;
    previousProviderRef.current = normalizedProvider;
    setLocal((current) => {
      if (current.provider === null) return { ...current, provider: normalizedProvider };
      if (current.provider === normalizedProvider || current.provider !== previousProvider) {
        return current;
      }
      return { provider: normalizedProvider, values: NO_FEATURE_VALUES };
    });
  }, [normalizedProvider]);

  useEffect(() => {
    if (availableFeaturesRaw === undefined) {
      return;
    }
    if (pruneFeatureValues(localFeatureValues, availableFeatures) === localFeatureValues) return;
    setLocal((current) => {
      if (current.provider !== null && current.provider !== normalizedProvider) return current;
      return {
        provider: normalizedProvider,
        values: pruneFeatureValues(current.values, availableFeatures),
      };
    });
  }, [availableFeatures, availableFeaturesRaw, localFeatureValues, normalizedProvider]);

  const effectiveFeatureValues = Object.keys(featureValues).length > 0 ? featureValues : undefined;
  const setFeatureValue = useCallback(
    (featureId: string, value: unknown) => {
      setLocal((current) => {
        const values =
          current.provider === null || current.provider === normalizedProvider
            ? current.values
            : NO_FEATURE_VALUES;
        return { provider: normalizedProvider, values: { ...values, [featureId]: value } };
      });
      if (!provider) {
        return;
      }
      void updatePreferences((current) =>
        mergeProviderPreferences({
          preferences: current,
          provider,
          updates: {
            featureValues: {
              [featureId]: value,
            },
          },
        }),
      ).catch((error) => {
        console.warn("[useDraftAgentFeatures] persist feature preference failed", error);
      });
    },
    [normalizedProvider, provider, updatePreferences],
  );

  const applyProfileFeatureValues = useCallback(
    (values: Record<string, unknown>, profileProvider: AgentProvider) => {
      setLocal({ provider: profileProvider, values });
    },
    [],
  );

  return {
    features,
    featureValues: effectiveFeatureValues,
    isLoading: featuresQuery.isLoading,
    setFeatureValue,
    applyProfileFeatureValues,
  };
}
