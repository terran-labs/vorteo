import { SettingsStatusLine } from "@/components/settings/settings-status-line";
import { formatPluginInstallation } from "@getpaseo/protocol/plugin-source-reference";
import { PluginSettingsMenuItems } from "@/plugins/settings";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useMutation } from "@tanstack/react-query";
import type { PluginListItem, PluginLogEntry } from "@getpaseo/protocol/messages";
import { MoreVertical, Trash2 } from "lucide-react-native";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { SettingsCard, SettingsRow } from "@/components/settings";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ExternalLink } from "@/components/ui/external-link";
import { Field } from "@/components/ui/form-field";
import { JoinedField } from "@/components/settings/joined-field";
import { SettingsListSummary, useCloseSettingsDialog } from "@/components/settings/list-summary";
import { StatusBadge } from "@/components/ui/status-badge";
import { Switch } from "@/components/ui/switch";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useFetchQuery } from "@/data/query";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { SettingsSection } from "@/components/settings/headings/settings-section";
import { resolvePluginPageState } from "@/screens/settings/plugins-page-state";
import { openPluginInstallForm } from "@/screens/settings/plugin-install-form-model";
import { pluginRegistry, useInstalledPlugins } from "@/plugins/registry";
import { settingsStyles } from "@/styles/settings";
import { confirmDialog } from "@/utils/confirm-dialog";
import { isConnectionError, toErrorMessage } from "@/utils/error-messages";
import { useReportActionError } from "@/hooks/use-action-error";

const pluginQueryKey = (serverId: string) => ["plugins", serverId] as const;
const PLUGIN_SOURCE_DOCS_URL = "https://paseo.sh/docs/plugins/reference#plugin-sources";
type PluginRowAction = "reload" | "enable" | "disable" | "remove";

function pluginRowAction(action: string | undefined): PluginRowAction | undefined {
  if (action === "reload" || action === "enable" || action === "disable" || action === "remove") {
    return action;
  }
  return undefined;
}

function PluginActionsMenu({
  plugin,
  serverId,
  pending,
  pendingAction,
  onAction,
  onOpenLogs,
  supportsLogs,
}: {
  plugin: PluginListItem;
  serverId: string;
  pending: boolean;
  pendingAction?: PluginRowAction;
  onAction(action: PluginRowAction, plugin: PluginListItem): void;
  onOpenLogs(pluginId: string): void;
  supportsLogs: boolean;
}) {
  const { t } = useTranslation();
  const reload = useCallback(() => onAction("reload", plugin), [onAction, plugin]);
  const remove = useCallback(() => onAction("remove", plugin), [onAction, plugin]);
  // Logs open their own dialog, so a surrounding Manage dialog closes first.
  const closeDialog = useCloseSettingsDialog();
  const openLogs = useCallback(() => {
    closeDialog();
    onOpenLogs(plugin.id);
  }, [closeDialog, onOpenLogs, plugin.id]);
  const removeIcon = useMemo(() => <Trash2 size={16} color={styles.dangerIcon.color} />, []);
  const menuLabel = t("settings.plugins.actions.menu", { id: plugin.id });

  return (
    <DropdownMenu compactMode="sheet">
      <DropdownMenuTrigger
        accessibilityRole="button"
        accessibilityLabel={menuLabel}
        disabled={pending}
        hitSlop={8}
        style={styles.menuButton}
      >
        <MoreVertical size={18} color={styles.menuIcon.color} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" width={220} sheetTitle={menuLabel}>
        <PluginSettingsMenuItems serverId={serverId} pluginId={plugin.id} disabled={pending} />
        {supportsLogs ? (
          <DropdownMenuItem onSelect={openLogs} disabled={pending}>
            {t("settings.plugins.logs.action")}
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem
          onSelect={reload}
          disabled={pending || !plugin.enabled}
          status={pendingAction === "reload" ? "pending" : "idle"}
          pendingLabel={t("settings.plugins.actions.reloading")}
        >
          {t("settings.plugins.actions.reload")}
        </DropdownMenuItem>
        <DropdownMenuItem
          destructive
          leading={removeIcon}
          onSelect={remove}
          disabled={pending}
          status={pendingAction === "remove" ? "pending" : "idle"}
          pendingLabel={t("settings.plugins.actions.removing")}
        >
          {t("settings.plugins.actions.remove")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function PluginRow({
  plugin,
  serverId,
  clientError,
  pending,
  pendingAction,
  onAction,
  onOpenLogs,
  supportsLogs,
}: {
  plugin: PluginListItem;
  serverId: string;
  clientError?: string;
  pending: boolean;
  pendingAction?: PluginRowAction;
  onAction(action: PluginRowAction, plugin: PluginListItem): void;
  onOpenLogs(pluginId: string): void;
  supportsLogs: boolean;
}) {
  const { t } = useTranslation();
  const toggle = useCallback(
    (enabled: boolean) => onAction(enabled ? "enable" : "disable", plugin),
    [onAction, plugin],
  );
  const status = clientError ? "failed" : plugin.status;
  let badgeVariant: "success" | "error" | "muted" = "muted";
  if (status === "running") badgeVariant = "success";
  else if (status === "failed") badgeVariant = "error";
  const statusLabel = t(`settings.plugins.status.${status}`);
  const statusBadge = useMemo(
    () => <StatusBadge label={statusLabel} variant={badgeVariant} />,
    [badgeVariant, statusLabel],
  );
  const hint = useMemo(
    () =>
      plugin.description || plugin.installation ? (
        <View>
          {plugin.description ? (
            <Text style={styles.pluginDescription}>{plugin.description}</Text>
          ) : null}
          {plugin.installation ? (
            <Text style={styles.pluginSource}>{formatPluginInstallation(plugin.installation)}</Text>
          ) : null}
        </View>
      ) : undefined,
    [plugin.description, plugin.installation],
  );
  // A stable name: the switch's own state says whether it is on.
  const toggleLabel = `${t("settings.plugins.actions.enable")} ${plugin.id}`;
  return (
    <SettingsRow
      label={plugin.id}
      labelAccessory={statusBadge}
      hint={hint}
      error={clientError ?? plugin.error}
      testID={`plugin-row-${plugin.id}`}
    >
      <View style={styles.pluginControls}>
        <Switch
          value={plugin.enabled}
          onValueChange={toggle}
          disabled={pending}
          accessibilityLabel={toggleLabel}
        />
        <PluginActionsMenu
          plugin={plugin}
          serverId={serverId}
          pending={pending}
          pendingAction={pendingAction}
          onAction={onAction}
          onOpenLogs={onOpenLogs}
          supportsLogs={supportsLogs}
        />
      </View>
    </SettingsRow>
  );
}

export function PluginLogsSheet({
  client,
  pluginId,
  serverId,
  onClose,
}: {
  client: NonNullable<ReturnType<typeof useHostRuntimeClient>>;
  pluginId: string;
  serverId: string;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const logs = useFetchQuery({
    queryKey: ["plugin-logs", serverId, pluginId],
    queryFn: () => client.getPluginLogs(pluginId),
    dataShape: "list",
    staleTimeMs: 0,
  });
  const refresh = useCallback(() => {
    void logs.refetch();
  }, [logs]);
  const header = useMemo<SheetHeader>(
    () => ({
      title: t("settings.plugins.logs.title", { id: pluginId }),
      actions: (
        <Button variant="outline" onPress={refresh} disabled={logs.isFetching}>
          {logs.isFetching
            ? t("settings.plugins.logs.refreshing")
            : t("settings.plugins.logs.refresh")}
        </Button>
      ),
    }),
    [logs.isFetching, pluginId, refresh, t],
  );

  let content = <Text style={styles.logsState}>{t("settings.plugins.logs.loading")}</Text>;
  if (logs.isError) {
    content = (
      <Alert
        size="sm"
        variant="error"
        title={t("settings.plugins.logs.errorTitle")}
        description={toErrorMessage(logs.error)}
      >
        <Button variant="outline" onPress={refresh}>
          {t("settings.plugins.logs.refresh")}
        </Button>
      </Alert>
    );
  } else if (!logs.isLoading) {
    content = logs.data?.length ? (
      <View style={styles.logList}>
        {logs.data.map((entry: PluginLogEntry) => (
          <View key={entry.sequence} style={styles.logEntry}>
            <Text style={entry.stream === "stderr" ? styles.logStderr : styles.logStdout}>
              {entry.timestamp} {entry.stream}
            </Text>
            <Text style={styles.logMessage}>{entry.message}</Text>
          </View>
        ))}
      </View>
    ) : (
      <Text style={styles.logsState}>{t("settings.plugins.logs.empty")}</Text>
    );
  }

  return (
    <AdaptiveModalSheet
      compactFullScreen
      header={header}
      visible
      onClose={onClose}
      testID="plugin-logs-sheet"
    >
      {content}
    </AdaptiveModalSheet>
  );
}

const PLUGIN_NOUN = { one: "plugin", other: "plugins" };

/** The install field spins while installing and locks while another plugin action runs. */
function installLockState(mutation: { isPending: boolean; variables?: { action?: string } }) {
  const busy = mutation.isPending && mutation.variables?.action === "install";
  return { busy, disabled: mutation.isPending && !busy };
}

export function HostPluginsPage({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const supported = useHostFeature(serverId, "pluginManagement");
  // COMPAT(pluginSourceInstallation): added in v0.8.0; remove gate after 2027-03-16 once daemon floor supports source identifiers.
  const sourceInstallSupported = useHostFeature(serverId, "pluginSourceInstallation");
  // COMPAT(pluginLogs): added in v0.4.0, remove gate after 2027-08-16.
  const logsSupported = useHostFeature(serverId, "pluginLogs");
  const { config, patchConfig } = useDaemonConfig(serverId);
  const refreshQueue = useRef(Promise.resolve());
  useInstalledPlugins();
  const queryKey = useMemo(() => pluginQueryKey(serverId), [serverId]);
  const [installForm] = useState(openPluginInstallForm);
  const installState = useSyncExternalStore(
    installForm.subscribe,
    installForm.getState,
    installForm.getState,
  );
  const sourceDocsLink = useMemo(
    () => (
      <ExternalLink
        href={PLUGIN_SOURCE_DOCS_URL}
        label={t("settings.plugins.docs")}
        testID="plugin-source-docs-link"
      />
    ),
    [t],
  );
  const [logsPluginId, setLogsPluginId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const plugins = useFetchQuery({
    queryKey,
    queryFn: async () => {
      if (!client) throw new Error("Plugin host is offline");
      return client.listPlugins();
    },
    enabled: Boolean(client && connected && supported),
    dataShape: "list",
    staleTimeMs: 1_000,
  });
  const refetchPlugins = plugins.refetch;
  const refresh = useCallback(async () => {
    if (!client) return;
    const refetch = async () => {
      await refetchPlugins();
    };
    refreshQueue.current = refreshQueue.current.then(refetch, refetch);
    await refreshQueue.current;
  }, [client, refetchPlugins]);
  useEffect(() => {
    return () => installForm.close();
  }, [installForm]);
  useEffect(() => {
    if (!client || !connected || !supported) return;
    const observation = client.observeEvents(["status.plugin_catalog_changed"]);
    observation.subscribe({
      snapshot: () => {},
      update: (message) => {
        if (message.type === "status" && message.payload.status === "plugin_catalog_changed")
          void refresh();
      },
    });
    return () => {
      void observation
        .release()
        .catch((error) => console.warn("[Plugins] Failed to release settings feed", error));
    };
  }, [client, connected, supported, refresh]);
  const reportActionError = useReportActionError();
  const mutation = useMutation({
    mutationFn: async (operation: {
      action: string;
      pluginId?: string;
      run: () => Promise<string>;
    }) => operation.run(),
    onMutate: () => setFeedback(null),
    onSuccess: async (message) => {
      setFeedback(message);
      await refresh();
    },
    onError: (error) => {
      if (isConnectionError(error)) reportActionError(error);
      else {
        setFeedback(toErrorMessage(error));
      }
    },
  });
  const install = useCallback(() => {
    if (!client || !sourceInstallSupported || !installState.canSubmit) return;
    const input = installForm.getSubmission();
    mutation.mutate({
      action: "install",
      run: async () => {
        const installed = await client.installPluginSource(input);
        installForm.reset();
        return t("settings.plugins.feedback.installed", { id: installed.id });
      },
    });
  }, [client, installForm, installState.canSubmit, mutation, sourceInstallSupported, t]);
  const action = useCallback(
    (name: PluginRowAction, plugin: PluginListItem) => {
      if (!client) return;
      const run = async () => {
        if (name === "remove") {
          const confirmed = await confirmDialog({
            title: t("settings.plugins.removeConfirmTitle", { id: plugin.id }),
            message: t("settings.plugins.removeConfirmMessage"),
            confirmLabel: t("settings.plugins.actions.remove"),
            destructive: true,
          });
          if (!confirmed) return t("settings.plugins.feedback.kept", { id: plugin.id });
          await client.removePlugin(plugin.id);
        } else {
          await client[`${name}Plugin`](plugin.id);
        }
        return t(`settings.plugins.feedback.${name}`, { id: plugin.id });
      };
      mutation.mutate({ action: name, pluginId: plugin.id, run });
    },
    [client, mutation, t],
  );
  const toggleGlobal = useCallback(
    (enabled: boolean) => {
      mutation.mutate({
        action: enabled ? "global-enable" : "global-disable",
        run: async () => {
          await patchConfig({ pluginsEnabled: enabled });
          return enabled
            ? t("settings.plugins.feedback.globalEnabled")
            : t("settings.plugins.feedback.globalDisabled");
        },
      });
    },
    [mutation, patchConfig, t],
  );
  const pageState = resolvePluginPageState({
    connected,
    supported,
    loading: plugins.isLoading,
    error: plugins.isError,
    pluginCount: plugins.data?.length ?? 0,
  });
  const retry = useCallback(() => {
    void refetchPlugins();
  }, [refetchPlugins]);
  const installLock = installLockState(mutation);
  const closeLogs = useCallback(() => setLogsPluginId(null), []);

  if (pageState === "offline") {
    return (
      <Alert
        size="md"
        variant="warning"
        title={t("settings.plugins.states.offlineTitle")}
        description={t("settings.plugins.states.offlineDescription")}
      />
    );
  }
  if (pageState === "unsupported") {
    return <Alert size="md" variant="warning" title={t("settings.plugins.states.updateTitle")} />;
  }

  let catalogContent = (
    <View style={reservedLayout1}>
      <SettingsStatusLine message={t("settings.plugins.states.loading")} />
    </View>
  );
  if (pageState === "error") {
    catalogContent = (
      <Alert
        size="sm"
        variant="error"
        title={t("settings.plugins.states.errorTitle")}
        description={toErrorMessage(plugins.error)}
      >
        <Button variant="outline" onPress={retry}>
          {t("settings.plugins.states.retry")}
        </Button>
      </Alert>
    );
  } else if (pageState !== "loading") {
    catalogContent = (
      <SettingsListSummary
        title={t("settings.plugins.title")}
        count={plugins.data?.length ?? 0}
        noun={PLUGIN_NOUN}
        preview={plugins.data?.map((plugin) => plugin.id)}
        testID="plugin-list"
      >
        <SettingsCard>
          {plugins.data?.length ? (
            plugins.data.map((plugin) => {
              const clientError = pluginRegistry.getEvaluationError(serverId, plugin.id);
              const pending = mutation.isPending && mutation.variables?.pluginId === plugin.id;
              return (
                <PluginRow
                  key={plugin.id}
                  serverId={serverId}
                  plugin={plugin}
                  clientError={clientError}
                  pending={mutation.isPending}
                  pendingAction={pending ? pluginRowAction(mutation.variables?.action) : undefined}
                  onAction={action}
                  onOpenLogs={setLogsPluginId}
                  supportsLogs={logsSupported}
                />
              );
            })
          ) : (
            <View style={styles.empty}>
              <Text style={settingsStyles.rowHint}>{t("settings.plugins.states.empty")}</Text>
            </View>
          )}
        </SettingsCard>
      </SettingsListSummary>
    );
  }

  return (
    <View>
      <SettingsSection
        title={t("settings.plugins.title")}
        info={`${t("settings.plugins.trustedTitle")}: ${t("settings.plugins.trustedDescription")}`}
      >
        <SettingsStatusLine testID="plugin-management-feedback" message={feedback} />
        <View style={settingsStyles.card}>
          <View style={settingsStyles.row}>
            <View style={settingsStyles.rowContent}>
              <Text style={settingsStyles.rowTitle}>{t("settings.plugins.globalTitle")}</Text>
              <Text style={settingsStyles.rowHint}>{t("settings.plugins.globalHint")}</Text>
            </View>
            <Switch
              value={config?.pluginsEnabled === true}
              onValueChange={toggleGlobal}
              disabled={mutation.isPending}
              accessibilityLabel={t("settings.plugins.globalTitle")}
            />
          </View>
        </View>
        {sourceInstallSupported ? (
          <View style={[settingsStyles.card, styles.install]}>
            <Field label={t("settings.plugins.sourceLabel")} trailing={sourceDocsLink}>
              {/* Installing runs plugin code, so it stays an explicit submit, not a save on blur. */}
              <JoinedField
                label={t("settings.plugins.sourceLabel")}
                initialValue=""
                resetKey={installState.resetKey}
                onChangeText={installForm.setSource}
                onSubmit={install}
                submitLabel={t("settings.plugins.install")}
                submitDisabled={!installState.canSubmit}
                busy={installLock.busy}
                disabled={installLock.disabled}
                placeholder={t("settings.plugins.sourcePlaceholder")}
                autoCapitalize="none"
                autoCorrect={false}
                testID="plugin-install-source"
                submitTestID="plugin-install-submit"
              />
            </Field>
          </View>
        ) : (
          <SettingsStatusLine message={t("settings.plugins.states.sourceUpdateTitle")} />
        )}
        {catalogContent}
      </SettingsSection>
      {client && logsPluginId ? (
        <PluginLogsSheet
          client={client}
          pluginId={logsPluginId}
          serverId={serverId}
          onClose={closeLogs}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  pluginDescription: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    marginTop: theme.spacing[1],
  },
  pluginSource: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
    marginTop: theme.spacing[1],
  },
  install: { padding: theme.spacing[4], gap: theme.spacing[3] },
  pluginControls: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  // A full touch target in the compact layout; the desktop pointer keeps the tight icon button.
  menuButton: {
    padding: theme.spacing[1],
    borderRadius: theme.borderRadius.sm,
    minWidth: { xs: 44, md: 32 },
    minHeight: { xs: 44, md: 32 },
    alignItems: "center",
    justifyContent: "center",
  },
  menuIcon: { color: theme.colors.foregroundMuted },
  dangerIcon: { color: theme.colors.statusDanger },
  empty: { padding: theme.spacing[4], alignItems: "center" },
  logsState: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    textAlign: "center",
    paddingVertical: theme.spacing[6],
  },
  logList: { gap: theme.spacing[2] },
  logEntry: {
    padding: theme.spacing[3],
    gap: theme.spacing[1],
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.md,
  },
  logStdout: {
    color: theme.colors.foregroundMuted,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.sm,
  },
  logStderr: {
    color: theme.colors.statusDanger,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.sm,
  },
  logMessage: {
    color: theme.colors.foreground,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.base,
  },
}));

const reservedLayout1 = { minHeight: 160 } as const;
