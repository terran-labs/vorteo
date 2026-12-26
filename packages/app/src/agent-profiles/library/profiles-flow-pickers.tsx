import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ChevronRight } from "lucide-react-native";
import type { ProfileModelEntry } from "@getpaseo/protocol/agent-profile";
import { ActionFooter } from "@/components/ui/action-footer";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { PressHighlight } from "@/components/ui/press-highlight";
import { SelectField } from "@/components/ui/select-field";
import { hoverStyle } from "@/styles/hover";
import { settingsStyles } from "@/styles/settings";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { openAgentProfileForm } from "../internal/profile-form-model";
import { useAgentProfileFormFeatures } from "../internal/use-profile-form-inputs";
import { FeatureField } from "../settings/agent-profile-form";
import {
  filterCatalogModels,
  findProviderCatalog,
  findCatalogModel,
  effortDisplay,
  effortSelectOptions,
  modelDisplay,
  providerDisplay,
} from "./profiles-flow-model";
import type { UnifiedProviderCatalog } from "./unified-model-picker-model";

const Next = withUnistyles(ChevronRight);
const muted = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

export function DetailRow({
  title,
  hint,
  onOpen,
  disabled = false,
  testID,
}: {
  title: string;
  hint?: string;
  onOpen: () => void;
  disabled?: boolean;
  testID: string;
}) {
  return (
    <PressHighlight
      style={disabled ? styles.unavailable : styles.row}
      accessibilityRole="button"
      testID={testID}
      disabled={disabled}
      accessibilityLabel={title}
      onPress={onOpen}
    >
      <View style={styles.label}>
        <Text style={settingsStyles.rowTitle}>{title}</Text>
        {hint ? <Text style={settingsStyles.rowHint}>{hint}</Text> : null}
      </View>
      {!disabled ? <Next size={ICON_SIZE.sm} uniProps={muted} /> : null}
    </PressHighlight>
  );
}

interface ModelTaskProps {
  serverId: string;
  catalogs: readonly UnifiedProviderCatalog[];
  accountFor: (provider: string) => string;
  models: readonly ProfileModelEntry[];
  index: number;
  onDone: (entry: ProfileModelEntry) => void;
  onCancel: () => void;
  disabled: boolean;
}

function Configure({
  serverId,
  entry,
  catalog,
  account,
  onDone,
  onBack,
  onCancel,
  disabled,
}: {
  entry: ProfileModelEntry;
  catalog: UnifiedProviderCatalog | undefined;
  account: string;
  onBack?: () => void;
} & Pick<ModelTaskProps, "serverId" | "onDone" | "onCancel" | "disabled">) {
  const [form] = useState(() =>
    openAgentProfileForm({
      mode: "edit",
      inheritThinking: true,
      profile: { ...entry, id: "model", name: entry.model ?? entry.provider, provider: account },
    }),
  );
  const state = useSyncExternalStore(form.subscribe, form.getState);
  useAgentProfileFormFeatures({ serverId, model: form, state });
  const model = findCatalogModel(catalog, entry.model);
  const effort = useMemo(() => effortSelectOptions(model), [model]);
  const selectedEffort = useMemo(
    () => effortDisplay(model, state.thinkingOptionId),
    [model, state.thinkingOptionId],
  );
  const done = useCallback(() => {
    // Never drop saved provider options just because a catalog is incomplete or offline.
    const features = { ...entry.featureValues, ...state.featureValues };
    onDone({
      ...entry,
      thinkingOptionId: state.thinkingOptionId || undefined,
      // The line's mode is written from the profile's permission level when it is saved.
      modeId: entry.modeId,
      ...(Object.keys(features).length ? { featureValues: features } : {}),
    });
  }, [onDone, entry, state]);
  return (
    <View style={styles.task} testID="flow-configure">
      {onBack ? (
        <Button style={styles.back} variant="ghost" onPress={onBack}>
          Back to models
        </Button>
      ) : null}
      <View>
        <Text style={settingsStyles.sectionHeaderTitle}>{catalog?.label ?? entry.provider}</Text>
        <Text style={styles.title} accessibilityRole="header">
          {modelDisplay(catalog, entry.model).label}
        </Text>
      </View>
      {effort.length || state.thinkingOptionId ? (
        <SelectField
          label="Effort"
          value={state.thinkingOptionId}
          selectedDisplay={selectedEffort}
          options={effort}
          onChange={form.setThinking}
          disabled={disabled || !effort.length}
          placeholder="Default"
          emptyText="No effort options"
          triggerTestID="flow-effort"
        />
      ) : null}
      {/* Permissions are set once for the whole agent profile, above its models. */}
      {state.features.map((feature) => (
        <FeatureField key={feature.id} model={form} feature={feature} disabled={disabled} />
      ))}
      {!catalog || !model ? (
        <Text style={settingsStyles.rowHint}>
          Saved options are kept when a model is unavailable.
        </Text>
      ) : null}
      {model && !effort.length && !state.features.length ? (
        <Text style={settingsStyles.rowHint}>The provider supplies the model settings.</Text>
      ) : null}
      <ActionFooter>
        <Button style={styles.touch} variant="ghost" onPress={onCancel}>
          Cancel
        </Button>
        <Button style={styles.touch} onPress={done} disabled={disabled} testID="flow-model-done">
          Done
        </Button>
      </ActionFooter>
    </View>
  );
}

function PickRow({
  value,
  title,
  hint,
  disabled,
  onPick,
  testID,
}: {
  value: string;
  title: string;
  hint?: string;
  disabled: boolean;
  onPick: (id: string) => void;
  testID: string;
}) {
  const pick = useCallback(() => onPick(value), [onPick, value]);
  return <DetailRow title={title} hint={hint} onOpen={pick} disabled={disabled} testID={testID} />;
}

/** No row is inserted until Done. Back and Cancel only affect this local selection. */
export function ModelTask({
  serverId,
  catalogs,
  accountFor,
  models,
  index,
  onDone,
  onCancel,
  disabled,
}: ModelTaskProps) {
  const saved = models[index];
  const [provider, setProvider] = useState<string | undefined>(saved?.provider);
  const [selection, setSelection] = useState<ProfileModelEntry | undefined>(saved);
  const [query, setQuery] = useState("");
  const catalog = findProviderCatalog(catalogs, provider ?? "");
  const providers = useCallback(() => {
    setProvider(undefined);
    setQuery("");
  }, []);
  const back = useCallback(() => setSelection(undefined), []);
  const pick = useCallback(
    (model: string) => {
      if (provider) setSelection({ provider, model });
    },
    [provider],
  );
  if (selection)
    return (
      <Configure
        serverId={serverId}
        entry={selection}
        catalog={catalog}
        account={accountFor(selection.provider)}
        disabled={disabled}
        onBack={saved ? undefined : back}
        onDone={onDone}
        onCancel={onCancel}
      />
    );
  const results = filterCatalogModels(catalog?.models ?? [], query);
  return (
    <View style={styles.task}>
      <View style={styles.actions}>
        {provider ? (
          <Button style={styles.touch} variant="ghost" onPress={providers}>
            Back to providers
          </Button>
        ) : null}
        <Button style={styles.touch} variant="ghost" testID="flow-cancel" onPress={onCancel}>
          Cancel
        </Button>
      </View>
      <Text style={styles.title} accessibilityRole="header">
        {provider ? "Choose a model" : "Choose a provider"}
      </Text>
      {provider ? (
        <>
          <Text style={settingsStyles.sectionHeaderTitle}>{catalog?.label ?? provider}</Text>
          {(catalog?.models.length ?? 0) > 6 ? (
            <Field label="Search models">
              <FormTextInput
                accessibilityLabel="Search models"
                initialValue={query}
                onChangeText={setQuery}
              />
            </Field>
          ) : null}
          <View>
            {results.map((model) => {
              const added = models.some(
                (row) =>
                  row.provider === provider &&
                  findCatalogModel(catalog, row.model)?.id === model.id,
              );
              return (
                <PickRow
                  key={model.id}
                  value={model.id}
                  title={model.label}
                  hint={added ? "Already added" : undefined}
                  disabled={disabled || added}
                  onPick={pick}
                  testID={`flow-model-${model.id}`}
                />
              );
            })}
            {!results.length ? (
              <Text style={settingsStyles.rowHint}>
                {catalog?.models.length
                  ? "No matching models."
                  : "No models available for this provider."}
              </Text>
            ) : null}
          </View>
        </>
      ) : (
        <View>
          {catalogs.map((item) => (
            <PickRow
              key={item.provider}
              title={providerDisplay(catalogs, item.provider).label}
              value={item.provider}
              hint={item.models.length ? undefined : "No models available"}
              disabled={disabled || !item.models.length}
              onPick={setProvider}
              testID={`flow-provider-${item.provider}`}
            />
          ))}
          {!catalogs.length ? (
            <Text style={settingsStyles.rowHint}>
              Connect a provider in Accounts to add a model.
            </Text>
          ) : null}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme) => {
  const row = {
    flexDirection: "row" as const,
    alignItems: "center" as const,
    minHeight: 44,
    paddingVertical: theme.spacing[3],
    gap: theme.spacing[2],
    borderBottomColor: theme.colors.border,
    borderBottomWidth: 1,
  };
  return {
    task: { gap: theme.spacing[4] },
    row: { ...row, ...hoverStyle({ backgroundColor: theme.colors.hoverFill }) },
    unavailable: { ...row, opacity: 0.65 },
    label: { flex: 1, minWidth: 0 },
    title: {
      color: theme.colors.foreground,
      fontWeight: theme.fontWeight.medium,
      fontSize: theme.fontSize.lg,
    },
    actions: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      flexWrap: "wrap",
    },
    touch: { minHeight: 44 },
    back: { minHeight: 44, alignSelf: "flex-start" },
  };
});
