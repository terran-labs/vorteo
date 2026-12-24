import { useCallback, useId, useMemo, useRef } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useRouter } from "expo-router";
import { useTranslation } from "react-i18next";
import type { TitleSuggestions } from "@getpaseo/client/internal/daemon-client";
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import { useFetchQuery } from "@/data/query";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { settingsLink } from "@/screens/settings/navigation-model";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useHostFeature } from "@/runtime/host-features";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import type { RenamableWorkspace } from "./workspace-rename-modal";
import { toErrorMessage } from "@/utils/error-messages";

// The naming model lives in Tools & Skills.
const NAMING_SETTING = settingsLink("tools", "agents.metadata.model");

/** The Settings row that chooses which model writes names and other metadata. */

interface Props {
  workspace: RenamableWorkspace;
  onSelect: (title: string) => void;
  disabled: boolean;
  /** Closes the rename dialog before Settings opens. */
  onOpenSettings?: () => void;
}

interface ListProps {
  serverId: string;
  queryKey: readonly unknown[];
  fetchTitles: (regenerate: boolean) => Promise<TitleSuggestions>;
  onSelect: (title: string) => void;
  disabled: boolean;
  onOpenSettings?: () => void;
  /** Prefix for test IDs, such as `workspace-title`. */
  testIDPrefix: string;
}

const SuggestionSpinner = withUnistyles(LoadingSpinner, (theme) => ({
  color: theme.colors.foregroundMuted,
}));

export function WorkspaceTitleSuggestions(props: Props) {
  // COMPAT(workspaceTitleSuggestions): added in v0.7.2, remove gate after 2027-03-10.
  const supported = useHostFeature(props.workspace.serverId, "workspaceTitleSuggestions");
  if (!supported) {
    return (
      <Alert
        variant="warning"
        tinted
        title="Title suggestions unavailable"
        description="Reconnect to refresh the host's capabilities. If suggestions remain unavailable, update the host and choose an available model in Auto-name threads."
        testID="workspace-title-warning"
      />
    );
  }
  return <AvailableSuggestions {...props} />;
}

function AvailableSuggestions({ workspace, onSelect, disabled, onOpenSettings }: Props) {
  const { serverId, workspaceId } = workspace;
  const fetchTitles = useCallback(
    async (regenerate: boolean) => {
      const client = getHostRuntimeStore().getClient(serverId);
      if (!client) throw new Error("Host disconnected. Reconnect and try again.");
      return client.fetchWorkspaceTitleSuggestions(workspaceId, regenerate);
    },
    [serverId, workspaceId],
  );
  return (
    <TitleSuggestionList
      serverId={serverId}
      onOpenSettings={onOpenSettings}
      queryKey={["workspace-title-suggestions", serverId, workspaceId]}
      fetchTitles={fetchTitles}
      onSelect={onSelect}
      disabled={disabled}
      testIDPrefix="workspace-title"
    />
  );
}

/**
 * Names for an agent's tab from its first message. Older hosts lack the request, and the
 * dialog renames without suggestions there, as it always has.
 */
export function AgentTitleSuggestions(props: {
  serverId: string;
  agentId: string;
  onSelect: (title: string) => void;
  disabled: boolean;
  onOpenSettings?: () => void;
}) {
  // COMPAT(agentTitleSuggestions): added 2026-12-19, remove gate after 2027-06-19.
  const supported = useHostFeature(props.serverId, "agentTitleSuggestions");
  const { serverId, agentId } = props;
  const fetchTitles = useCallback(
    async (regenerate: boolean) => {
      const client = getHostRuntimeStore().getClient(serverId);
      if (!client) throw new Error("Host disconnected. Reconnect and try again.");
      return client.fetchAgentTitleSuggestions(agentId, regenerate);
    },
    [serverId, agentId],
  );
  if (!supported) return null;
  return (
    <TitleSuggestionList
      serverId={serverId}
      onOpenSettings={props.onOpenSettings}
      queryKey={["agent-title-suggestions", serverId, agentId]}
      fetchTitles={fetchTitles}
      onSelect={props.onSelect}
      disabled={props.disabled}
      testIDPrefix="agent-title"
    />
  );
}

function TitleSuggestionList({
  serverId,
  queryKey,
  fetchTitles,
  onSelect,
  disabled,
  onOpenSettings,
  testIDPrefix,
}: ListProps) {
  // Only the host knows the current naming account. A reopened dialog must not
  // join even a still-pending request from an earlier opening.
  const dialogId = useId();
  const refreshRequested = useRef(false);
  const suggestions = useFetchQuery({
    dataShape: "value",
    queryKey: [...queryKey, dialogId],
    gcTime: 0,
    queryFn: async () => {
      // Only the Regenerate button requests new alternatives.
      const regenerate = refreshRequested.current;
      refreshRequested.current = false;
      return fetchTitles(regenerate);
    },
    staleTimeMs: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const { isError, refetch } = suggestions;
  const refresh = useCallback(() => {
    refreshRequested.current = !isError;
    void refetch({ cancelRefetch: false });
  }, [isError, refetch]);
  const showError = suggestions.isError && !suggestions.isFetching;
  const showTitles = !suggestions.isError && !suggestions.isFetching;
  return (
    <View style={styles.body} testID={`${testIDPrefix}-suggestions`}>
      <View style={styles.header}>
        <Text style={styles.hint}>Suggested titles</Text>
        <Button
          variant="ghost"
          size="md"
          onPress={refresh}
          disabled={disabled || suggestions.isFetching}
          testID={`${testIDPrefix}-regenerate`}
        >
          {suggestions.isError ? "Retry" : "Regenerate"}
        </Button>
      </View>
      <View style={styles.slots} testID={`${testIDPrefix}-suggestion-slots`}>
        {suggestions.isFetching ? (
          <View
            style={styles.status}
            accessibilityLiveRegion="polite"
            accessibilityLabel="Generating title suggestions"
          >
            <SuggestionSpinner size="small" />
            <Text style={styles.hint}>Generating suggestions...</Text>
          </View>
        ) : null}
        {showError ? (
          <Alert
            variant="warning"
            tinted
            title="Could not generate title suggestions"
            description={toErrorMessage(suggestions.error)}
            testID={`${testIDPrefix}-warning`}
          />
        ) : null}
        {showTitles
          ? suggestions.data?.titles.map((title) => (
              <SuggestedTitle key={title} title={title} disabled={disabled} onSelect={onSelect} />
            ))
          : null}
      </View>
      {suggestions.isFetching ? null : (
        <SuggestionSource
          serverId={serverId}
          writer={showTitles ? (suggestions.data?.writer ?? null) : null}
          onOpenSettings={onOpenSettings}
          testIDPrefix={testIDPrefix}
        />
      )}
    </View>
  );
}

/** The account and model shown for a set of names, from the host's provider catalog. */
function describeWriter(
  writer: TitleSuggestions["writer"],
  entries: readonly ProviderSnapshotEntry[] | undefined,
): { account: string; model: string | null } | null {
  if (!writer) return null;
  const entry = entries?.find((candidate) => candidate.provider === writer.provider);
  const model = entry?.models?.find((candidate) => candidate.id === writer.model);
  return { account: entry?.label ?? writer.provider, model: model?.label ?? writer.model };
}

/** One quiet line under the names: who wrote them, and where to choose that. */
function SuggestionSource({
  serverId,
  writer,
  onOpenSettings,
  testIDPrefix,
}: Pick<ListProps, "serverId" | "onOpenSettings" | "testIDPrefix"> & {
  writer: TitleSuggestions["writer"];
}) {
  const { t } = useTranslation();
  const router = useRouter();
  const snapshot = useProvidersSnapshot(writer ? serverId : null);
  const described = useMemo(
    () => describeWriter(writer, snapshot.entries),
    [writer, snapshot.entries],
  );
  const openSetting = useCallback(() => {
    onOpenSettings?.();
    router.push(NAMING_SETTING);
  }, [onOpenSettings, router]);
  let text = t("settings.metadataGeneration.namesSource");
  if (described?.model) {
    text = t("settings.metadataGeneration.writtenBy", described);
  } else if (described) {
    text = t("settings.metadataGeneration.writtenByAccount", described);
  }
  return (
    <View style={styles.source} testID={`${testIDPrefix}-source`}>
      <Text style={styles.sourceText} numberOfLines={2}>
        {text}
      </Text>
      <Button
        variant="ghost"
        size="sm"
        onPress={openSetting}
        testID={`${testIDPrefix}-settings-link`}
      >
        {t("settings.metadataGeneration.change")}
      </Button>
    </View>
  );
}

function SuggestedTitle({
  title,
  disabled,
  onSelect,
}: Pick<Props, "disabled" | "onSelect"> & { title: string }) {
  const select = useCallback(() => onSelect(title), [onSelect, title]);
  return (
    <Button
      variant="ghost"
      size="sm"
      style={styles.suggestion}
      textStyle={styles.suggestionText}
      disabled={disabled}
      onPress={select}
      accessibilityLabel={title}
    >
      <Text numberOfLines={2}>{title}</Text>
    </Button>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { marginVertical: theme.spacing[3] },
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  hint: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  source: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  sourceText: { flex: 1, color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  // Reserve room for three titles, but allow long warnings to wrap at larger text sizes.
  slots: { minHeight: Math.max(32, theme.fontSize.base * 2 + 4) * 3 },
  status: { flex: 1, alignItems: "center", justifyContent: "center", gap: theme.spacing[2] },
  suggestion: {
    justifyContent: "flex-start",
    minHeight: 32,
    height: Math.max(32, theme.fontSize.base * 2 + 4),
    paddingVertical: 0,
  },
  suggestionText: {
    textAlign: "left",
    flex: 1,
    lineHeight: theme.fontSize.base,
  },
}));
