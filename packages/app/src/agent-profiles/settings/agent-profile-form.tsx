import { useCallback, useMemo, useState, type ReactNode } from "react";
import { SettingsAdvancedGroup } from "@/components/settings/advanced-group";
import { Text, View, StyleSheet } from "react-native";
import { useTranslation } from "react-i18next";
import { ScrollView } from "@/components/ui/scroll-view";
import { isWeb } from "@/constants/platform";
import type { AgentFeature } from "@getpaseo/protocol/agent-types";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { SelectField } from "@/components/ui/select-field";
import { Switch } from "@/components/ui/switch";
import { AgentProfileSkillsRow } from "./agent-profile-skills-row";
import { AgentProfileAppearanceField } from "./agent-profile-appearance-field";
import { ProfileNodeAccessField } from "./profile-node-access-field";
import type {
  AgentProfileFormDisplay,
  AgentProfileFormModel,
  AgentProfileFormState,
  AgentProfileFormOption,
} from "../internal/profile-form-model";
import {
  useAgentProfileFormCatalog,
  useAgentProfileFormFeatures,
} from "../internal/use-profile-form-inputs";
import { useAgentProfiles } from "../internal/use-agent-profiles";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { resolveProviderType } from "@getpaseo/protocol/provider-preferences";
import { workerChoices, workerAccountProfiles, workerTeamChoices } from "./worker-choices";
import { PreferredChoicesField } from "./preferred-choices-field";
import { useHostFeature } from "@/runtime/host-features";
import { readExecutionInstallation } from "@/execution-installation/policy";
import { settingsStyles } from "@/styles/settings";

export interface ProfileSharedScope {
  providerType: string;
  kind: "defaults" | "workflow";
}
// React Native Web renders a header role without a level as h1. Form sections sit under the
// profile's own title, so they are level 3.
const SECTION_HEADING_LEVEL = isWeb ? ({ "aria-level": 3 } as object) : {};

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <View style={styles.section}>
      <Text
        accessibilityRole="header"
        {...SECTION_HEADING_LEVEL}
        style={settingsStyles.sectionHeaderTitle}
      >
        {title}
      </Text>
      {children}
    </View>
  );
}
const MAX_WORKER_OPTIONS = [
  ...Array.from({ length: 8 }, (_, index) => {
    const count = String(index + 1);
    return { id: count, value: count, label: count };
  }),
  { id: "uncapped", value: "uncapped", label: "No limit" },
];

export function TextField({
  label,
  value,
  onChange,
  multiline = false,
  disabled,
  testID,
  hint,
  error,
}: {
  testID?: string;
  hint?: string;
  /** Why the field blocks Save; shown under it and tied to the input. */
  error?: string | null;
  label: string;
  value: string;
  onChange: (value: string) => void;
  multiline?: boolean;
  disabled: boolean;
}) {
  return (
    <Field label={label} testID={testID} hint={hint} error={error}>
      <FormTextInput
        initialValue={value}
        onChangeText={onChange}
        multiline={multiline}
        editable={!disabled}
        accessibilityLabel={label}
      />
    </Field>
  );
}
function ChoiceField({
  label,
  value,
  selectedDisplay,
  options,
  onChange,
  disabled,
  hint,
}: {
  hint?: string;
  label: string;
  value: string;
  selectedDisplay?: AgentProfileFormDisplay | null;
  options: AgentProfileFormOption[];
  onChange: (value: string, display: { label: string }) => void;
  disabled: boolean;
}) {
  const display = useMemo(() => {
    if (selectedDisplay) return selectedDisplay;
    const match = options.find((option) => option.value === value);
    if (match) return { label: match.label };
    return value ? { label: value } : null;
  }, [options, selectedDisplay, value]);
  return (
    <SelectField
      label={label}
      hint={hint}
      testID={`agent-profile-${label.toLowerCase()}-field`}
      triggerTestID={`agent-profile-${label.toLowerCase()}-trigger`}
      value={value}
      selectedDisplay={display}
      options={options}
      onChange={onChange}
      placeholder="Choose"
      emptyText="No options available"
      disabled={disabled}
    />
  );
}
export function FeatureField({
  feature,
  model,
  disabled,
}: {
  feature: AgentFeature;
  model: AgentProfileFormModel;
  disabled: boolean;
}) {
  const onChange = useCallback(
    (value: string | boolean) => model.setFeatureValue(feature.id, value),
    [model, feature.id],
  );
  const options = useMemo(
    () =>
      feature.type === "select"
        ? feature.options.map((option) => ({
            ...option,
            value: option.id,
            testID: `agent-profile-feature-option-${feature.id}-${option.id}`,
          }))
        : [],
    [feature],
  );
  const display = useMemo(
    () => ({
      label:
        feature.type === "select"
          ? (feature.options.find((option) => option.id === feature.value)?.label ??
            feature.value ??
            "Choose")
          : "",
    }),
    [feature],
  );
  if (feature.type === "select")
    return (
      <SelectField
        label={feature.label}
        value={feature.value}
        selectedDisplay={display}
        options={options}
        onChange={onChange}
        placeholder="Choose"
        emptyText="No options"
        disabled={disabled}
        testID={`agent-profile-feature-field-${feature.id}`}
        triggerTestID={`agent-profile-feature-trigger-${feature.id}`}
      />
    );
  return (
    <Field label={feature.label}>
      <Switch
        value={feature.value === true}
        onValueChange={onChange}
        disabled={disabled}
        accessibilityLabel={feature.label}
      />
    </Field>
  );
}
/**
 * Everything runs on the Host, so a profile has no environment to choose. A profile that an older
 * version turned off for the Host keeps this one switch, which is the only way to bring it back.
 */
export function isTurnedOffForHost(state: AgentProfileFormState): boolean {
  return state.excludedEnvironments.includes("host");
}

export function HostAvailabilityField({
  state,
  model,
}: {
  state: AgentProfileFormState;
  model: AgentProfileFormModel;
}) {
  const label = "Available on the Host";
  const onChange = useCallback(
    (enabled: boolean) =>
      model.setExcludedEnvironments(
        enabled
          ? state.excludedEnvironments.filter((item) => item !== "host")
          : [...state.excludedEnvironments, "host"],
      ),
    [model, state.excludedEnvironments],
  );
  return (
    <Field label={label}>
      <Switch
        accessibilityLabel={label}
        value={!isTurnedOffForHost(state)}
        onValueChange={onChange}
        disabled={state.isSubmitting}
      />
    </Field>
  );
}
function WorkerFields({
  serverId,
  profileId,
  model,
  state,
  workerTeamStorageAvailable,
  ownerLocked,
}: {
  serverId: string;
  profileId: string;
  model: AgentProfileFormModel;
  state: AgentProfileFormState;
  workerTeamStorageAvailable?: boolean;
  ownerLocked: boolean;
}) {
  const { profiles, legacyProfiles } = useAgentProfiles(serverId);
  const { entries } = useProvidersSnapshot(serverId);
  const { config } = useDaemonConfig(serverId);
  const installation = readExecutionInstallation();
  const environment = installation?.environments.find((item) => item.serverId === serverId)?.kind;
  // COMPAT(workerTeams): installation profiles also require support from the profile authority.
  const daemonWorkerTeams = useHostFeature(serverId, "workerTeams");
  const supportsTeams = daemonWorkerTeams && workerTeamStorageAvailable === true;
  const [originalWorkerId] = useState(state.workerProfileId);
  const [workersEnabled, setWorkersEnabled] = useState(
    Boolean(state.workerProfileIds?.length ?? state.workerProfileId),
  );
  const workerInput = useMemo(
    () => ({
      profiles: workerAccountProfiles(
        config,
        entries ?? [],
        profiles ?? [],
        legacyProfiles,
        state.workerProfileId,
      ),
      entries: entries ?? [],
      providers: config?.providers ?? {},
      supervisor: { id: profileId, provider: state.provider },
      selectedWorkerId: state.workerProfileId,
      originalWorkerId,
      environment,
    }),
    [
      config,
      entries,
      profiles,
      legacyProfiles,
      profileId,
      state.provider,
      state.workerProfileId,
      originalWorkerId,
      environment,
    ],
  );
  const workers = useMemo(() => workerChoices(workerInput), [workerInput]);
  const teamOptions = useMemo(
    () =>
      supportsTeams
        ? workerTeamChoices(
            workerInput,
            config?.sharedProviderPreferences,
            state.workerProfileIds ?? [],
          )
        : [],
    [supportsTeams, workerInput, config?.sharedProviderPreferences, state.workerProfileIds],
  );
  const toggleTeamProfile = useCallback(
    (id: string) => {
      const current = state.workerProfileIds ?? [];
      model.setWorkerProfileIds(
        current.includes(id) ? current.filter((value) => value !== id) : [...current, id],
      );
    },
    [model, state.workerProfileIds],
  );
  const toggleWorkers = useCallback(
    (enabled: boolean) => {
      setWorkersEnabled(enabled);
      if (!enabled) {
        if (state.workerProfileIds !== undefined) model.setWorkerProfileIds([]);
        else model.setWorkerProfileId("");
      }
    },
    [model, state.workerProfileIds],
  );
  const changeLimit = useCallback(
    (value: string) => {
      if (value === "uncapped") {
        model.setMaxWorkers("uncapped");
        return;
      }
      const limit = Number(value);
      if (Number.isInteger(limit) && limit > 0) model.setMaxWorkers(limit);
    },
    [model],
  );
  // A saved limit above the usual choices stays selectable rather than showing as empty.
  const workerLimit = useMemo(() => {
    const current = String(state.maxWorkers);
    const standard = MAX_WORKER_OPTIONS.find((option) => option.value === current);
    if (standard) return { selected: standard, options: MAX_WORKER_OPTIONS };
    const saved = { id: current, value: current, label: current };
    return { selected: saved, options: [saved, ...MAX_WORKER_OPTIONS] };
  }, [state.maxWorkers]);
  if (!supportsTeams && state.workerProfileIds !== undefined) return null;
  const disabled = state.isSubmitting || ownerLocked;
  return (
    <Section title="Workers">
      <Switch
        accessibilityLabel="Enable workers"
        value={workersEnabled}
        onValueChange={toggleWorkers}
        disabled={disabled}
      />
      {workersEnabled ? (
        <>
          {supportsTeams ? (
            <PreferredChoicesField
              label={state.workerProfileId ? "Replace with worker team" : "Worker profiles"}
              testID="agent-profile-worker-team-field"
              options={teamOptions}
              preferred={state.workerProfileIds ?? []}
              onToggle={toggleTeamProfile}
              placeholder="Choose worker profiles"
              emptyText="No eligible profiles"
              disabled={disabled}
              keepOpenOnSelect
            />
          ) : null}
          {!supportsTeams || (state.workerProfileIds === undefined && originalWorkerId) ? (
            <>
              {/* No "Worker account": a helper gets its account like every thread. */}
              <SelectField
                label="Worker profile"
                testID="agent-profile-worker-field"
                value={state.workerProfileId}
                selectedDisplay={workers.profileDisplay}
                options={workers.profiles}
                onChange={model.setWorkerProfileId}
                placeholder="Choose profile"
                emptyText="No eligible profiles"
                disabled={disabled}
              />
            </>
          ) : null}
          {/* A fixed choice, so an invalid number can never be typed and silently ignored. */}
          <SelectField
            label="Maximum workers"
            testID="agent-profile-max-workers-field"
            value={workerLimit.selected.value}
            selectedDisplay={workerLimit.selected}
            options={workerLimit.options}
            onChange={changeLimit}
            placeholder="Choose a limit"
            emptyText="No options"
            disabled={disabled}
          />
        </>
      ) : null}
    </Section>
  );
}

export function AgentProfileForm({
  serverId,
  profileId,
  model,
  state,
  sharedScope,
  workerTeamStorageAvailable,
  ownerLocked,
  modelDetails,
}: {
  serverId: string;
  profileId: string;
  model: AgentProfileFormModel;
  state: AgentProfileFormState;
  sharedScope?: ProfileSharedScope;
  workerTeamStorageAvailable?: boolean;
  ownerLocked: boolean;
  modelDetails?: (disabled: boolean) => ReactNode;
}) {
  const { t } = useTranslation();
  useAgentProfileFormCatalog({ serverId, model, sharedScope });
  useAgentProfileFormFeatures({ serverId, model, state });
  const { config } = useDaemonConfig(serverId);
  const defaults = sharedScope?.kind === "defaults";
  const disabled = state.isSubmitting;
  const providerType = resolveProviderType(state.provider, config?.providers ?? {});
  return (
    <View>
      {!defaults ? (
        <Section title="Identity">
          {/* Save stays disabled until these hold, so each field says what is missing. */}
          <TextField
            label="Name"
            value={state.name}
            onChange={model.setName}
            disabled={disabled}
            error={state.name.trim() ? null : "Enter a name to save this profile"}
          />
          <AgentProfileAppearanceField
            label="Icon"
            icon={state.icon}
            color={state.color}
            onChange={model.setAppearance}
            disabled={disabled}
          />
          <TextField
            label="Nickname"
            value={state.nickname}
            onChange={model.setNickname}
            disabled={disabled}
          />
        </Section>
      ) : null}
      <Section title="Model">
        {sharedScope ? (
          <Text style={settingsStyles.rowHint}>
            Applies to all {sharedScope.providerType} accounts
          </Text>
        ) : (
          <ChoiceField
            label="Provider"
            value={state.provider}
            selectedDisplay={state.providerDisplay}
            options={state.providerOptions}
            onChange={model.setProvider}
            disabled={disabled}
          />
        )}
        <ChoiceField
          label="Model"
          hint={state.compatibilityWarnings.join(" ")}
          value={state.modelId}
          selectedDisplay={state.modelDisplay}
          options={state.modelOptions}
          onChange={model.setModel}
          disabled={disabled}
        />
        <ChoiceField
          label="Mode"
          value={state.modeId}
          selectedDisplay={state.modeDisplay}
          options={state.modeOptions}
          onChange={model.setMode}
          disabled={disabled}
        />
        {state.disclosure.showThinkingField ? (
          <ChoiceField
            label="Thinking"
            value={state.thinkingOptionId}
            selectedDisplay={state.thinkingDisplay}
            options={state.thinkingOptions}
            onChange={model.setThinking}
            disabled={disabled}
          />
        ) : null}
        <ScrollView style={styles.features} contentContainerStyle={styles.featureContent}>
          {state.features.map((feature) => (
            <FeatureField key={feature.id} feature={feature} model={model} disabled={disabled} />
          ))}
        </ScrollView>
      </Section>
      {modelDetails?.(disabled)}
      {!defaults ? (
        <Section title="Nodes">
          <ProfileNodeAccessField
            serverId={serverId}
            value={state.nodeAccess}
            onChange={model.setNodeAccess}
            disabled={disabled || ownerLocked}
          />
        </Section>
      ) : null}
      <Section title="Instructions">
        <TextField
          label="Launch instructions"
          value={state.instructions}
          onChange={model.setInstructions}
          multiline
          disabled={disabled}
        />
        {!defaults ? (
          <TextField
            label="When to use"
            testID="agent-profile-notes-field"
            hint={t("settings.host.agentProfiles.notesHint")}
            value={state.notes}
            onChange={model.setNotes}
            multiline
            disabled={disabled}
          />
        ) : null}
      </Section>
      <Section title="Skills">
        <AgentProfileSkillsRow
          serverId={serverId}
          provider={providerType}
          value={state.skillPolicy}
          onChange={model.setSkillPolicy}
        />
      </Section>
      {!defaults ? (
        <WorkerFields
          serverId={serverId}
          profileId={profileId}
          model={model}
          state={state}
          workerTeamStorageAvailable={workerTeamStorageAvailable}
          ownerLocked={ownerLocked}
        />
      ) : null}
      {!defaults && isTurnedOffForHost(state) ? (
        <SettingsAdvancedGroup testID="agent-profile-advanced">
          <Section title="Availability">
            <HostAvailabilityField state={state} model={model} />
          </Section>
        </SettingsAdvancedGroup>
      ) : null}
    </View>
  );
}
const styles = StyleSheet.create({
  section: { gap: 16, paddingVertical: 20 },
  features: { height: 180 },
  featureContent: { gap: 12 },
});
