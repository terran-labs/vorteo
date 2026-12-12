import { useCallback, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { resolveProviderType } from "@getpaseo/protocol/provider-preferences";
import type { AgentModelDefinition } from "@getpaseo/protocol/agent-types";
import type { SharedProviderPreferences } from "@getpaseo/protocol/messages";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { readExecutionInstallation } from "@/execution-installation/policy";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { settingsStyles } from "@/styles/settings";
import { toErrorMessage } from "@/utils/error-messages";
import {
  useSharedProviderProfiles,
  sharedProviderGroup,
} from "./settings/use-shared-provider-profiles";
import { isSuccessor, releaseModels, recommendedReasoning, upgradeGroup } from "./model-upgrades";
import {
  scanWorkspaces,
  applyWorkspaceChanges,
  type WorkspaceChange,
} from "./workspace-model-upgrades";

interface Props {
  serverId: string;
  provider: string;
  initialModel?: string;
  onClose: () => void;
}

interface ReviewScope {
  serverId: string;
  label: string;
  plans: WorkspaceChange[];
  message: string;
}

const loadingHeader = { title: "Model upgrades" };
function selectionLabel(count: number, label: string) {
  return count + " " + label + (count === 1 ? "" : "s");
}
function profileStatus(
  current: string | undefined,
  id: string,
  level: string | undefined,
  reasoning: string,
) {
  if (current === id && level && reasoning && level !== reasoning)
    return "Reasoning change · " + level + " → " + reasoning;
  if (current === id) return "Already on this model";
  return isSuccessor(current, id) ? "Same family upgrade" : "Different model";
}
function ToggleChoice({
  selected,
  busy,
  id,
  onChange,
}: {
  selected: boolean;
  busy: boolean;
  id: string;
  onChange: React.Dispatch<React.SetStateAction<Set<string>>>;
}) {
  const change = useCallback(() => onChange((previous) => toggle(previous, id)), [id, onChange]);
  return (
    <Button variant={selected ? "default" : "outline"} disabled={busy} onPress={change}>
      {selected ? "Selected" : "Select"}
    </Button>
  );
}
export function ModelUpgradeReview(props: Props) {
  const { serverId, provider, onClose } = props;
  const { config } = useDaemonConfig(serverId);
  const { entries } = useProvidersSnapshot(serverId, { cwd: null });
  const { shared, providerType, error } = useSharedProviderProfiles(serverId, provider);
  const accounts = (entries ?? []).filter(
    (entry) => resolveProviderType(entry.provider, config?.providers ?? {}) === providerType,
  );
  const models = releaseModels(accounts);
  if (!shared || !models.length || !config)
    return (
      <AdaptiveModalSheet visible onClose={onClose} header={loadingHeader}>
        <Text style={settingsStyles.rowHint}>
          {error
            ? toErrorMessage(error)
            : "Waiting for saved profiles and a connected account with available models."}
        </Text>
      </AdaptiveModalSheet>
    );
  return (
    <ReviewForm
      {...props}
      provider={providerType}
      shared={shared}
      models={models}
      accounts={accounts.map((entry) => ({
        name: entry.label ?? entry.provider,
        models: releaseModels([entry]),
      }))}
    />
  );
}

function toggle(previous: Set<string>, id: string) {
  const next = new Set(previous);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

function ReviewForm({
  serverId,
  provider,
  shared,
  models,
  accounts,
  initialModel,
  onClose,
}: Props & {
  shared: SharedProviderPreferences;
  models: AgentModelDefinition[];
  accounts: { name: string; models: AgentModelDefinition[] }[];
}) {
  const { saveGroup } = useSharedProviderProfiles(serverId, provider);
  const [snapshot] = useState(shared);
  const group = sharedProviderGroup(snapshot, provider);
  const preferred = models.find(
    (model) =>
      group.workflows.some((profile) =>
        isSuccessor(profile.model ?? group.defaults.model, model.id),
      ) && !models.some((other) => isSuccessor(model.id, other.id)),
  );
  const [id, setId] = useState(() => initialModel ?? preferred?.id ?? models[0].id);
  const model = models.find((item) => item.id === id);
  const [reasoning, setReasoning] = useState(() => (model ? recommendedReasoning(model) : ""));
  const [standardSpeed, setSpeed] = useState(false);
  const [profiles, setProfiles] = useState(new Set<string>());
  const [scopes, setScopes] = useState<ReviewScope[]>([]);
  const [workspaces, setWorkspaces] = useState(new Set<string>());
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const [results, setResults] = useState<{ id: number; line: string }[] | null>(null);
  const [error, setError] = useState("");
  const target = useMemo(
    () => ({ provider, model: id, reasoning, standardSpeed }),
    [provider, id, reasoning, standardSpeed],
  );
  const header = useMemo(() => ({ title: "Review model upgrades" }), []);
  const recommended = model ? recommendedReasoning(model) : "";
  const levels = (model?.thinkingOptions ?? []).map((level) => ({
    id: level.id,
    value: level.id,
    label: level.label + (level.id === recommended ? " (model default)" : ""),
  }));
  const compatible = accounts.filter((account) =>
    account.models.some(
      (m) =>
        m.id === id && (!reasoning || m.thinkingOptions?.some((option) => option.id === reasoning)),
    ),
  );
  const options = models.map((item) => ({
    id: item.id,
    value: item.id,
    label: item.label,
    description: item.description,
  }));
  const resetScope = useCallback(() => {
    setScopes([]);
    setWorkspaces(new Set());
    setError("");
  }, []);
  const scan = useCallback(async () => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    resetScope();
    try {
      const installation = readExecutionInstallation();
      const environments = installation?.environments.some((e) => e.serverId === serverId)
        ? installation.environments
        : [{ serverId, kind: undefined }];
      const reviewed = await Promise.all(
        environments.map(async (environment) => {
          const label = environment.kind
            ? { host: "Host", container: "Dev container" }[environment.kind]
            : "Current environment";
          const client = getHostRuntimeStore().getClient(environment.serverId);
          const scopeId = environment.serverId;
          try {
            if (!client) throw new Error("Offline");
            const { plans, skipped } = await scanWorkspaces(
              client,
              environment.kind,
              group,
              target,
            );
            return {
              serverId: scopeId,
              label,
              plans,
              message: plans.length + " eligible workspaces · " + skipped + " threads skipped",
            };
          } catch (reason) {
            return { serverId: scopeId, label, plans: [], message: toErrorMessage(reason) };
          }
        }),
      );
      setScopes(reviewed);
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }, [resetScope, serverId, group, target]);
  const workspaceIds = useMemo(
    () => scopes.flatMap((scope) => scope.plans.map((plan) => scope.serverId + "/" + plan.id)),
    [scopes],
  );
  const apply = useCallback(async () => {
    if (locked.current || !model || !compatible.length) return;
    locked.current = true;
    setBusy(true);
    const report: string[] = [];
    try {
      if (profiles.size) {
        await saveGroup(snapshot, upgradeGroup(group, profiles, id, reasoning, standardSpeed));
        report.push("Saved " + profiles.size + " profiles");
      }
      for (const scope of scopes) {
        const selected = scope.plans.filter((plan) =>
          workspaces.has(scope.serverId + "/" + plan.id),
        );
        if (!selected.length) continue;
        const client = getHostRuntimeStore().getClient(scope.serverId);
        if (!client)
          report.push(scope.label + " disconnected. Skipped " + selected.length + " workspaces.");
        else report.push(...(await applyWorkspaceChanges(client, selected, target)));
      }
      setResults(report.map((line, index) => ({ line, id: index })));
    } catch (reason) {
      setError(toErrorMessage(reason));
    } finally {
      setBusy(false);
      locked.current = false;
    }
  }, [
    model,
    compatible.length,
    profiles,
    saveGroup,
    snapshot,
    group,
    id,
    reasoning,
    standardSpeed,
    scopes,
    workspaces,
    target,
  ]);
  const close = useCallback(() => {
    if (!locked.current) onClose();
  }, [onClose]);
  const changeModel = useCallback(
    (value: string) => {
      const next = models.find((item) => item.id === value);
      if (!next) return;
      setId(value);
      setReasoning(recommendedReasoning(next));
      setProfiles(new Set());
      setSpeed(false);
      resetScope();
    },
    [models, resetScope],
  );
  const changeReasoning = useCallback(
    (value: string) => {
      setReasoning(value);
      resetScope();
    },
    [resetScope],
  );
  const toggleSpeed = useCallback((value: string) => setSpeed(value === "standard"), []);
  const speedOptions = useMemo(
    () => [
      { id: "keep", value: "keep", label: "Keep current speed" },
      { id: "standard", value: "standard", label: "Standard (recommended)" },
    ],
    [],
  );
  const selectAll = useCallback(
    () =>
      setWorkspaces(
        (previous) => new Set(previous.size === workspaceIds.length ? [] : workspaceIds),
      ),
    [workspaceIds],
  );
  const selectedModel = useMemo(() => (model ? { label: model.label } : null), [model]);
  const disabled = useMemo(
    () =>
      busy ||
      (!profiles.size && !workspaces.size) ||
      !compatible.length ||
      snapshot.revision !== shared.revision,
    [busy, profiles.size, workspaces.size, compatible.length, snapshot.revision, shared.revision],
  );
  const summary = [model?.label, reasoning, standardSpeed ? "Standard speed" : ""]
    .filter(Boolean)
    .join(" · ");
  const footer = useMemo(
    () =>
      results ? (
        <Button onPress={close}>Done</Button>
      ) : (
        <View style={styles.actions}>
          <Text style={settingsStyles.rowHint}>{summary}</Text>
          <Button disabled={disabled} onPress={apply}>
            {busy
              ? "Working…"
              : "Apply to " +
                selectionLabel(profiles.size, "profile") +
                " and " +
                selectionLabel(workspaces.size, "workspace")}
          </Button>
        </View>
      ),
    [results, close, disabled, apply, busy, profiles.size, workspaces.size, summary],
  );
  return (
    <AdaptiveModalSheet
      visible
      header={header}
      footer={footer}
      onClose={close}
      testID="model-upgrade-review"
    >
      <View style={styles.body}>
        {results ? (
          results.map(({ line, id: resultId }) => (
            <Text key={resultId} style={settingsStyles.rowTitle}>
              {line}
            </Text>
          ))
        ) : (
          <>
            <SelectField
              label="Target model"
              value={id}
              options={options}
              selectedDisplay={selectedModel}
              placeholder="Select a model"
              emptyText="No available models"
              disabled={busy}
              onChange={changeModel}
            />
            {levels.length ? (
              <SelectField
                label="Reasoning"
                value={reasoning}
                options={levels}
                selectedDisplay={levels.find((level) => level.id === reasoning) ?? null}
                placeholder="Model default"
                emptyText="No available levels"
                disabled={busy}
                onChange={changeReasoning}
              />
            ) : null}
            <Text style={settingsStyles.rowHint}>
              {"Available on " +
                (compatible.map((account) => account.name).join(", ") || "no connected account")}
            </Text>
            {provider === "codex" ? (
              <SelectField
                label="Speed"
                value={standardSpeed ? "standard" : "keep"}
                options={speedOptions}
                selectedDisplay={speedOptions[Number(standardSpeed)]}
                placeholder="Choose speed"
                emptyText="No speeds"
                disabled={busy}
                onChange={toggleSpeed}
              />
            ) : null}
            <Text style={settingsStyles.rowTitle}>Saved profiles</Text>
            <Text style={settingsStyles.rowHint}>
              Profile edits apply to future launches across the installation. Permissions,
              instructions and worker settings stay as saved.
            </Text>
            {!group.workflows.length ? (
              <Text style={settingsStyles.rowHint}>No saved profiles for this provider.</Text>
            ) : null}
            {group.workflows.map((profile) => {
              const current = profile.model ?? group.defaults.model;
              const level = profile.thinkingOptionId ?? group.defaults.thinkingOptionId;
              const selected = profiles.has(profile.id);
              return (
                <View key={profile.id} style={settingsStyles.row}>
                  <View style={settingsStyles.rowContent}>
                    <Text style={settingsStyles.rowTitle}>{profile.name}</Text>
                    <Text style={settingsStyles.rowHint}>
                      {[current || "Provider default", level || "Model default"].join(" · ")}
                    </Text>
                    <Text style={settingsStyles.rowHint}>
                      {profileStatus(current, id, level, reasoning)}
                    </Text>
                  </View>
                  <ToggleChoice
                    selected={selected}
                    busy={busy}
                    id={profile.id}
                    onChange={setProfiles}
                  />
                </View>
              );
            })}
            <Text style={settingsStyles.rowTitle}>Existing workspaces</Text>
            <Text style={settingsStyles.rowHint}>
              Review idle and closed conversations using an older version in this family. The scan
              skips modified profiles, workers, active turns and unavailable accounts.
            </Text>
            <Button variant="outline" disabled={busy || !compatible.length} onPress={scan}>
              Scan workspaces
            </Button>
            {workspaceIds.length ? (
              <Button variant="outline" disabled={busy} onPress={selectAll}>
                {workspaces.size === workspaceIds.length
                  ? "Clear selection"
                  : "Select all eligible workspaces"}
              </Button>
            ) : null}
            {scopes.map((scope) => (
              <View key={scope.serverId}>
                <Text style={settingsStyles.rowHint}>{scope.label + " · " + scope.message}</Text>
                {scope.plans.map((plan) => {
                  const key = scope.serverId + "/" + plan.id;
                  const selected = workspaces.has(key);
                  return (
                    <View key={key} style={settingsStyles.row}>
                      <View style={settingsStyles.rowContent}>
                        <Text style={settingsStyles.rowTitle}>{plan.name}</Text>
                        {plan.threads.map((thread) => (
                          <Text key={thread.id} style={settingsStyles.rowHint}>
                            {[
                              thread.title || thread.profile?.name,
                              thread.model,
                              thread.thinkingOptionId,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </Text>
                        ))}
                      </View>
                      <ToggleChoice
                        selected={selected}
                        busy={busy}
                        id={key}
                        onChange={setWorkspaces}
                      />
                    </View>
                  );
                })}
              </View>
            ))}
            {snapshot.revision !== shared.revision ? (
              <Text style={settingsStyles.rowHint}>
                Profiles changed. Reopen this review to see the latest settings.
              </Text>
            ) : null}
            {error ? <Text style={settingsStyles.rowHint}>{error}</Text> : null}
          </>
        )}
      </View>
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { gap: theme.spacing[3] },
  actions: { gap: theme.spacing[1], maxWidth: "100%" },
}));
