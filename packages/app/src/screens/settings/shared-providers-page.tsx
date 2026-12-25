import { accountPlaces, rankedOrder } from "./account-order-model";
import { AccountOrderMovesCard } from "./account-order-settings";
import { ManagedGatewaySettings } from "@/provider-gateway/managed-gateway-settings";
import type { GatewayAwareInstallationSettings } from "@/execution-installation/settings";
import { DisclosureCaret, disclosureProps } from "@/components/settings/disclosure";
import { DraggableList, type DraggableRenderItemInfo } from "@/components/draggable-list";
import type { DraggableListDragHandleProps } from "@/components/draggable-list.types";
import { ReorderHandle } from "./reorder-handle";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import {
  addProviderSections,
  providerSignInCommand,
  awaitingFirstConnection,
  connectionsNeedingSignIn,
  groupInstallationProviders,
  providerFamilyGroup,
  providerFamilyAction,
  providerInstallHint,
  providerInstallCommand,
  type ConnectionSignIn,
  type ProviderFamily,
} from "./shared-providers-model";
import { useProviderDetection, useSignInSources } from "./use-provider-detection";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View, type PressableStateCallbackType } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { CAN_HOVER, hoverGroup } from "@/styles/hover";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { useMutation } from "@tanstack/react-query";
import type { InstallationProvider } from "@getpaseo/protocol/installation-provider";
import type { InstallationEnvironment } from "@getpaseo/protocol/execution-installation";
import type {
  InstallationSettingsSnapshot,
  InstallationSettings,
  InstallationSettingsUpdate,
} from "@getpaseo/protocol/installation-settings";
import { SettingsInfoTip } from "@/components/settings/headings/settings-info-tip";
import { CardHeaderStatus } from "@/components/ui/card-header-status";
import { CONTROL_HEIGHTS } from "@/components/ui/control-geometry";
import { ProviderReconnectControl } from "@/provider-usage/reconnect-control";
import { ProviderLoginPanel, type ConnectionOutcome } from "@/provider-usage/login-panel";
import type { ProviderAccountMetadata } from "@getpaseo/protocol/provider-login";
import { useSessionStore } from "@/stores/session-store";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useReportActionError } from "@/hooks/use-action-error";
import * as Clipboard from "expo-clipboard";
import { Button } from "@/components/ui/button";
import { FadeText } from "@/components/ui/fade-text";
import { StatusBadge } from "@/components/ui/status-badge";
import { Switch } from "@/components/ui/switch";
import {
  confirmDisablePrimary,
  isPrimaryConnection,
  usePrimaryConnection,
} from "@/execution-installation/primary-connection";
import { confirmDialog } from "@/utils/confirm-dialog";
import { isWeb } from "@/constants/platform";
import { useInstallationSettings } from "@/execution-installation/settings";
import { settingsStyles } from "@/styles/settings";
import { ProvidersSection } from "./providers-section";
import { useIsCompactFormFactor } from "@/constants/layout";
import { SettingsSectionHeaderActions } from "./section-header-host";
import { ProviderSettingsRows } from "./plugin-settings-entries";
import {
  ProviderDetail,
  ProviderFamilyMenu,
  useProviderRemovalCapability,
  type ProviderCardRequest,
} from "./provider-detail-page";
import { accountsHealthLine } from "./accounts-health";
import { useProviderUsage } from "@/provider-usage/use-provider-usage";
import { providerRowAnchorId, useSettingsFocus } from "./settings-focus";

/** "2 connections", or what is wrong when nothing is enabled. */
function familySummary(family: ProviderFamily, awaitingConnection: boolean, t: TFunction): string {
  if (family.connected && !awaitingConnection) {
    const count = family.accounts.length;
    const connections = count === 1 ? "1 connection" : `${count} connections`;
    return family.enabled ? connections : `Off · ${connections}`;
  }
  if (family.controllable && !family.enabled && family.installed !== true)
    return t("settings.providers.statuses.disabled");
  if (family.installed === false) return t("settings.providers.statuses.notInstalled");
  if (family.installed === null) return "Checking";
  return t("settings.providers.setup.notConnected");
}

/**
 * A provider's row. Pressing its name expands the provider's connections,
 * profiles and model defaults underneath in the same card, set apart by spacing
 * rather than rules, and the chevron turns down. Its grip drags it to a new place
 * in the picker's order. Offer sign-in for a first connection.
 */
function ProviderFamilyCard({
  family,
  snapshot,
  busy,
  save,
  expanded,
  onToggleExpanded,
  drag,
  dragHandleProps,
  showDrag = false,
  primary = false,
  automaticSupported = false,
  serverId,
  firstConnection = null,
  onMove,
  request = null,
  onRequest,
  onRequestHandled,
  onRemoveProvider,
}: {
  /** A dialog this provider's menu asked for, opened inside its card. */
  request?: ProviderCardRequest | null;
  onRequest?(providerType: string, request: ProviderCardRequest): void;
  onRequestHandled?: () => void;
  /** Removes the provider after confirming; undefined where removal is not offered. */
  onRemoveProvider?(family: ProviderFamily): void;
  serverId?: string;
  /** The family holds the installation's primary connection. */
  primary?: boolean;
  /** Clearing the primary connection leaves system threads on Automatic. */
  automaticSupported?: boolean;
  family: ProviderFamily;
  snapshot: InstallationSettingsSnapshot;
  busy: boolean;
  save(update: InstallationSettingsUpdate): void;
  expanded: boolean;
  onToggleExpanded(providerType: string): void;
  drag(): void;
  dragHandleProps?: DraggableListDragHandleProps;
  showDrag?: boolean;
  /** Set while the provider's only connection is signed out. */
  firstConnection?: ConnectionSignIn | null;
  /** Moves the provider one place up (-1) or down (1) without dragging. */
  onMove?(providerType: string, offset: -1 | 1): void;
}) {
  const { t } = useTranslation();
  const moveBy = useCallback((offset: -1 | 1) => onMove?.(family.id, offset), [onMove, family.id]);
  const requestDialog = useCallback(
    (next: ProviderCardRequest) => onRequest?.(family.id, next),
    [onRequest, family.id],
  );
  const removeProvider = useCallback(() => onRemoveProvider?.(family), [onRemoveProvider, family]);
  const toggle = useCallback(
    async (enabled: boolean) => {
      if (
        !enabled &&
        primary &&
        !(await confirmDisablePrimary(family.name, confirmDialog, automaticSupported))
      )
        return;
      save(familyUpdate(snapshot, family.id, enabled));
      if (enabled && !family.connected && !expanded) onToggleExpanded(family.id);
    },
    [
      save,
      snapshot,
      family.id,
      family.name,
      family.connected,
      primary,
      automaticSupported,
      expanded,
      onToggleExpanded,
    ],
  );
  const toggleExpanded = useCallback(
    () => onToggleExpanded(family.id),
    [onToggleExpanded, family.id],
  );
  const open = expanded;
  const accessibilityState = useMemo(() => ({ expanded: open }), [open]);
  // React Native Web does not map `accessibilityState.expanded` to `aria-expanded`.
  const webExpandedProps = useMemo(
    () => (isWeb ? ({ "aria-expanded": open } as const) : null),
    [open],
  );

  const titleStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.title,
      styles.titleGroup,
      pressed && styles.titlePressed,
    ],
    [],
  );
  const cardStyle = useMemo(
    () => [providerFamilyGroup(family) !== "available" && settingsStyles.card, styles.item],
    [family],
  );
  const action = providerFamilyAction(family, firstConnection);
  const summary = familySummary(family, action === "interactive", t);
  const remove = useCallback(() => {
    save(familyUpdate(snapshot, family.id, undefined));
  }, [save, snapshot, family.id]);
  const showInstall = action === null && family.installed === false;
  const nameBlock = (
    <FamilyName
      expanded={open}
      id={family.id}
      name={family.name}
      primary={primary}
      summary={summary}
    />
  );
  return (
    <View
      style={cardStyle}
      nativeID={providerRowAnchorId(family.id)}
      testID={`provider-family-${family.id}`}
    >
      <View style={[styles.heading, styles.familyHeading, showDrag && styles.headingWithDrag]}>
        {showDrag ? (
          <ReorderHandle
            name={family.name}
            busy={busy}
            drag={drag}
            dragHandleProps={dragHandleProps}
            onMove={moveBy}
            testID={`provider-family-drag-${family.id}`}
          />
        ) : null}
        <Pressable
          {...webExpandedProps}
          onPress={toggleExpanded}
          style={titleStyle}
          accessibilityRole="button"
          accessibilityLabel={`${family.name}${primary ? ", primary" : ""} details, ${summary}`}
          accessibilityState={accessibilityState}
          testID={`provider-family-open-${family.id}`}
        >
          {nameBlock}
        </Pressable>
        <View style={styles.trailing}>
          <FamilyAction
            family={family}
            busy={busy}
            expanded={open}
            action={action}
            onSignIn={toggleExpanded}
            onToggle={toggle}
          />
          {onRequest && action === "switch" && providerFamilyGroup(family) !== "available" ? (
            <ProviderFamilyMenu
              id={family.id}
              name={family.name}
              disabled={busy}
              onRequest={requestDialog}
              onRemove={onRemoveProvider ? removeProvider : undefined}
            />
          ) : null}
          {showInstall ? (
            <Button
              {...disclosureProps(open)}
              variant="outline"
              size="sm"
              onPress={toggleExpanded}
              accessibilityState={accessibilityState}
              accessibilityLabel={`Show ${family.name} setup instructions`}
            >
              Setup instructions
            </Button>
          ) : null}
        </View>
      </View>
      {open ? (
        <View style={styles.detailBody} testID={`provider-family-detail-${family.id}`}>
          {showInstall ? <InstallCommand providerType={family.id} name={family.name} /> : null}
          <ProviderCardBody
            family={family}
            serverId={serverId}
            firstConnection={firstConnection}
            step={action === "switch" ? null : action}
            onRemove={remove}
            busy={busy}
            request={request}
            onRequestHandled={onRequestHandled}
          />
        </View>
      ) : null}
    </View>
  );
}

function familyUpdate(
  snapshot: InstallationSettingsSnapshot,
  providerType: string,
  enabled: boolean | undefined,
): InstallationSettingsUpdate {
  return {
    expectedRevision: snapshot.revision,
    settings: {
      providerDefinitions: snapshot.settings?.providerDefinitions?.map((entry) => {
        if (
          entry.providerType !== providerType ||
          entry.accountSetup?.provider === "gateway" ||
          entry.removed
        )
          return entry;
        const policy = { ...entry.policy };
        // Undo an unfinished Add without retiring the CLI or changing its other preferences.
        if (enabled === undefined) delete policy.enabled;
        else policy.enabled = enabled;
        return { ...entry, policy };
      }),
    },
  };
}

function FamilyAction({
  family,
  busy,
  expanded,
  action,
  onSignIn,
  onToggle,
}: {
  family: ProviderFamily;
  busy: boolean;
  expanded: boolean;
  action: ReturnType<typeof providerFamilyAction>;
  onSignIn(): void;
  onToggle(enabled: boolean): void;
}) {
  const { t } = useTranslation();
  if (!action) return null;
  if (action !== "switch")
    return expanded ? null : (
      <Button
        variant="outline"
        onPress={onSignIn}
        disabled={busy}
        testID={`provider-start-sign-in-${family.id}`}
      >
        {t("settings.providers.setup.signIn")}
      </Button>
    );
  return (
    <Switch
      value={family.enabled}
      onValueChange={onToggle}
      disabled={busy}
      accessibilityLabel={t("settings.providers.enableProvider", { name: family.name })}
    />
  );
}

function ProviderCardBody({
  family,
  serverId,
  firstConnection,
  step,
  onRemove,
  busy,
  request,
  onRequestHandled,
}: {
  family: ProviderFamily;
  serverId?: string;
  firstConnection: ConnectionSignIn | null;
  step: "interactive" | "host" | null;
  onRemove(): void;
  busy: boolean;
  request: ProviderCardRequest | null;
  onRequestHandled?: () => void;
}) {
  const { t } = useTranslation();
  if (providerFamilyGroup(family) === "available") return null;
  const remove = !family.connected ? (
    <Button
      variant="ghost"
      disabled={busy}
      onPress={onRemove}
      testID={`provider-remove-setup-${family.id}`}
    >
      {t("settings.providers.setup.remove")}
    </Button>
  ) : null;
  return (
    <>
      {step ? (
        <View
          style={styles.signIn}
          nativeID={signInAnchor(family.id)}
          tabIndex={-1}
          testID={`provider-sign-in-${family.id}`}
        >
          {firstConnection ? (
            <View style={styles.setupActions}>
              <ProviderReconnectControl
                serverId={firstConnection.serverId}
                providerId={firstConnection.providerId}
                name={family.name}
                usage={firstConnection.usage}
              />
              {remove}
            </View>
          ) : null}
          {step === "host" && serverId ? (
            <HostSignIn family={family} serverId={serverId}>
              {remove}
            </HostSignIn>
          ) : null}
        </View>
      ) : null}
      <ProviderSettingsRows providerId={family.id} />
      {!step ? (
        <ProviderDetail
          providerType={family.id}
          request={request}
          onRequestHandled={onRequestHandled}
        />
      ) : null}
    </>
  );
}

function signInAnchor(id: string) {
  return `provider-sign-in-step-${id}`;
}

/**
 * Sign-in on the Host for a provider with no saved connection. A Host that runs the provider
 * CLI's own login shows its link and code here; otherwise the owner runs the command there.
 */
function HostSignIn(props: { family: ProviderFamily; serverId: string; children: ReactNode }) {
  // COMPAT(pluginDeviceLogin): Hosts without the list keep the command instructions.
  const inApp = useSessionStore(
    (state) =>
      state.sessions[props.serverId]?.serverInfo?.features?.pluginDeviceLogin?.includes(
        props.family.id,
      ) === true,
  );
  return inApp ? <HostDeviceSignIn {...props} /> : <HostCommandSignIn {...props} />;
}

const HOST_DEVICE_LOGIN: ProviderAccountMetadata = { loginMode: "device-code" };

/** The CLI's own login, run by the Host: link, code and status live, then the card connects. */
function HostDeviceSignIn({
  family,
  serverId,
  children,
}: {
  family: ProviderFamily;
  serverId: string;
  children: ReactNode;
}) {
  const { refresh } = useProvidersSnapshot(serverId);
  const reportError = useReportActionError();
  // Detection decides the card's connection, so re-read it as soon as the sign-in succeeds.
  const onOutcome = useCallback(
    (outcome: ConnectionOutcome | null) => {
      if (outcome === "connected") void refresh([family.id]).catch(reportError);
    },
    [refresh, family.id, reportError],
  );
  return (
    <>
      <ProviderLoginPanel
        serverId={serverId}
        providerId={family.id}
        provider={family.id}
        name={family.name}
        providerLabel={family.name}
        accounts={HOST_DEVICE_LOGIN}
        hostDefault
        finishOnSuccess
        onOutcome={onOutcome}
      />
      {children ? <View style={styles.setupActions}>{children}</View> : null}
    </>
  );
}

/** Host-only instructions for a provider whose CLI signs in only in a terminal. */
function HostCommandSignIn({
  family,
  serverId,
  children,
}: {
  family: ProviderFamily;
  serverId: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const online = useHostRuntimeIsConnected(serverId);
  const command = providerSignInCommand(family.id);
  const { refresh, isRefreshing } = useProvidersSnapshot(serverId);
  const reportError = useReportActionError();
  const [copied, setCopied] = useState(false);
  const [checked, setChecked] = useState(false);
  const copy = useCallback(() => {
    if (command) void Clipboard.setStringAsync(command).then(setCopied).catch(reportError);
  }, [command, reportError]);
  const check = useCallback(() => {
    const providers = family.accounts.flatMap((account) =>
      account.definitions.flatMap((entry) => entry.bindings[serverId] ?? []),
    );
    setChecked(false);
    void refresh(providers.length ? providers : [family.id])
      .then(() => setChecked(true))
      .catch(reportError);
  }, [family, serverId, refresh, reportError]);
  return (
    <>
      <Text style={settingsStyles.rowHint}>
        {command
          ? t("settings.providers.setup.run")
          : t("settings.providers.setup.manual", { name: family.name })}
      </Text>
      {command ? (
        <Text selectable style={styles.signInCommand}>
          {command}
        </Text>
      ) : null}
      <View style={styles.setupActions}>
        {command ? (
          <Button variant="outline" onPress={copy}>
            {copied ? t("common.states.copied") : t("common.actions.copy")}
          </Button>
        ) : null}
        <Button
          onPress={check}
          disabled={!online}
          loading={isRefreshing}
          testID={`provider-check-${family.id}`}
        >
          {t("settings.providers.setup.check")}
        </Button>
        {children}
        {checked ? (
          <Text accessibilityLiveRegion="polite" style={settingsStyles.rowHint}>
            {t("settings.providers.setup.checked")}
          </Text>
        ) : null}
      </View>
    </>
  );
}

/** A provider that is installed nowhere: its install command, with a confirmed copy. */
function InstallCommand({ providerType, name }: { providerType: string; name: string }) {
  const [copied, setCopied] = useState(false);
  const command = providerInstallCommand(providerType);
  const copy = useCallback(() => {
    if (command) void Clipboard.setStringAsync(command).then((success) => setCopied(success));
  }, [command]);
  if (!command)
    return <Text style={settingsStyles.rowHint}>{providerInstallHint(providerType)}</Text>;
  return (
    <View style={styles.command}>
      <Text selectable style={styles.commandText}>
        {command}
      </Text>
      <Button
        variant="outline"
        size="sm"
        onPress={copy}
        accessibilityLabel={`Copy ${name} install command`}
      >
        {copied ? "Copied" : "Copy"}
      </Button>
      <Text accessibilityLiveRegion="polite" style={styles.copied}>
        {copied ? "Install command copied" : ""}
      </Text>
    </View>
  );
}

function FamilyName({
  expanded,
  id,
  name,
  primary,
  summary,
}: {
  expanded: boolean;
  id: string;
  name: string;
  primary: boolean;
  summary: string;
}) {
  return (
    <View style={styles.content}>
      <View style={styles.name}>
        <FadeText style={[settingsStyles.rowTitle, styles.familyTitle]}>{name}</FadeText>
        <DisclosureCaret expanded={expanded} />
        {primary ? (
          <View testID={`provider-family-primary-${id}`}>
            <StatusBadge label="Primary" size="xs" variant="success" />
          </View>
        ) : null}
      </View>
      <Text style={styles.summary}>{summary}</Text>
    </View>
  );
}

function RestoreProviderRow({
  family,
  restore,
  busy,
}: {
  family: ProviderFamily;
  restore(family: ProviderFamily): void;
  busy: boolean;
}) {
  const onRestore = useCallback(() => restore(family), [restore, family]);
  return (
    <View style={styles.heading}>
      <Text style={[settingsStyles.rowTitle, styles.content]}>{family.name}</Text>
      <Button variant="outline" onPress={onRestore} disabled={busy}>
        Restore provider
      </Button>
    </View>
  );
}

function familyKey(family: ProviderFamily) {
  return family.id;
}

type ProviderCatalogSnapshot = GatewayAwareInstallationSettings & {
  settings: InstallationSettings & {
    providerDefinitions: InstallationProvider[];
  };
};

export function SharedProvidersPage() {
  const { data, installation, save } = useInstallationSettings();
  const environments = useMemo(() => {
    const all = installation?.environments ?? [];
    const hosts = all.filter((environment) => environment.kind === "host");
    return hosts.length > 0 ? hosts : all;
  }, [installation]);
  const snapshot = useMemo(
    () =>
      data?.settings?.providerDefinitions
        ? {
            ...data,
            settings: {
              ...data.settings,
              providerDefinitions: data.settings.providerDefinitions,
            },
          }
        : null,
    [data],
  );
  if (!snapshot)
    return (
      <View
        style={[settingsStyles.card, styles.skeleton]}
        testID="shared-providers-loading"
        dataSet={loadingPane}
        accessibilityLabel={
          data
            ? "Shared provider list unavailable. Complete shared provider migration to manage the catalog."
            : "Loading providers"
        }
      >
        {data ? (
          <Text style={settingsStyles.rowHint}>
            The shared provider list is not available yet. Complete shared provider migration to
            manage the catalog.
          </Text>
        ) : null}
      </View>
    );
  return (
    <ProviderCatalog
      data={snapshot}
      environments={environments}
      allEnvironments={installation?.environments ?? NO_ENVIRONMENTS}
      save={save}
    />
  );
}

function ReadyProviderRow({
  family,
  busy,
  onAdd,
}: {
  family: ProviderFamily;
  busy: boolean;
  onAdd: (id: string) => void;
}) {
  const { t } = useTranslation();
  const add = useCallback(() => onAdd(family.id), [family.id, onAdd]);
  return (
    <View style={styles.heading} nativeID={providerRowAnchorId(family.id)}>
      <View style={styles.content}>
        <Text style={settingsStyles.rowTitle}>{family.name}</Text>
        <Text style={styles.summary}>{t("settings.providers.setup.installed")}</Text>
      </View>
      <Button variant="outline" onPress={add} disabled={busy} testID={`provider-add-${family.id}`}>
        {t("settings.providers.setup.add")}
      </Button>
    </View>
  );
}

const NO_ENVIRONMENTS: InstallationEnvironment[] = [];

function ProviderCatalog({
  data,
  environments,
  allEnvironments,
  save,
}: {
  data: ProviderCatalogSnapshot;
  environments: InstallationEnvironment[];
  /** Every environment, since removing a provider needs each of them to support it. */
  allEnvironments: InstallationEnvironment[];
  save: ReturnType<typeof useInstallationSettings>["save"];
}) {
  const { t } = useTranslation();
  const [adding, setAdding] = useState(false);
  const reportActionError = useReportActionError();
  const change = useMutation({ mutationFn: save, onError: reportActionError });
  const { primary, automatic } = usePrimaryConnection();
  // One provider open at a time; a provider address opens with it expanded.
  const focus = useSettingsFocus();
  const focusedType = focus?.kind === "provider" ? focus.providerType : null;
  const [expanded, setExpanded] = useState<string | null>(focusedType);
  useEffect(() => {
    if (focusedType) setExpanded(focusedType);
  }, [focusedType]);
  const toggleExpanded = useCallback(
    (providerType: string) =>
      setExpanded((current) => (current === providerType ? null : providerType)),
    [],
  );
  // A provider menu's dialog opens inside the provider's card, so the card opens with it.
  const [request, setRequest] = useState<{ id: string; kind: ProviderCardRequest } | null>(null);
  const requestDialog = useCallback((providerType: string, kind: ProviderCardRequest) => {
    setExpanded(providerType);
    setRequest({ id: providerType, kind });
  }, []);
  const clearRequest = useCallback(() => setRequest(null), []);
  const canRemove = useProviderRemovalCapability(allEnvironments);
  const definitions = useMemo(
    () =>
      [
        ...((!adding && change.isPending
          ? change.variables?.settings.providerDefinitions
          : undefined) ??
          data.settings.providerDefinitions ??
          []),
      ].sort(
        (left, right) =>
          (left.policy.order ?? Number.MAX_SAFE_INTEGER) -
          (right.policy.order ?? Number.MAX_SAFE_INTEGER),
      ),
    [data.settings.providerDefinitions, adding, change.isPending, change.variables],
  );
  // Installs and sign-ins run on Host.
  const host = environments.find((environment) => environment.kind === "host");
  const target = host ?? environments[0];
  const detection = useProviderDetection(environments);
  const removedFamilies = useMemo(
    () => groupInstallationProviders(definitions, "removed"),
    [definitions],
  );
  const restore = useCallback(
    (family: ProviderFamily) => {
      change.mutate({
        expectedRevision: data.revision,
        settings: {
          providerDefinitions: data.settings.providerDefinitions.map((entry) =>
            entry.providerType === family.id && entry.accountSetup?.provider !== "gateway"
              ? {
                  ...entry,
                  removed: false,
                  policy: { ...entry.policy, enabled: false },
                }
              : entry,
          ),
        },
      });
    },
    [data, change],
  );
  const families = useMemo(
    () => groupInstallationProviders(definitions, "active", detection),
    [definitions, detection],
  );
  const removeProvider = useCallback(
    async (family: ProviderFamily) => {
      const confirmed = await confirmDialog({
        title: `Remove ${family.name} from Vorteo?`,
        message: `${family.name} stops appearing for new threads in every environment. Saved profiles, credentials and thread history stay, and you can restore it from Add provider.`,
        confirmLabel: "Remove provider",
        destructive: true,
      });
      if (!confirmed) return;
      change.mutate({
        expectedRevision: data.revision,
        settings: {
          providerDefinitions: data.settings.providerDefinitions.map((entry) =>
            entry.providerType === family.id && entry.accountSetup?.provider !== "gateway"
              ? { ...entry, removed: true, policy: { ...entry.policy, enabled: false } }
              : entry,
          ),
        },
      });
    },
    [data, change],
  );
  const removeProviderFromMenu = useCallback(
    (family: ProviderFamily) => void removeProvider(family),
    [removeProvider],
  );
  const openAdd = useCallback(() => setAdding(true), []);
  const closeAdd = useCallback(() => setAdding(false), []);
  const addHeader = useMemo(() => ({ title: t("settings.providers.addProvider") }), [t]);
  const added = useRef<string | null>(null);
  const add = useCallback(
    (id: string) => {
      change.mutate(familyUpdate(data, id, true), {
        onSuccess: () => {
          added.current = id;
          setExpanded(id);
          setAdding(false);
        },
      });
    },
    [change, data],
  );
  const focusAdded = useCallback(() => {
    const id = added.current;
    added.current = null;
    if (!id || !isWeb) return;
    requestAnimationFrame(() => {
      const panel =
        document.getElementById(signInAnchor(id)) ??
        document.getElementById(providerRowAnchorId(id));
      panel?.focus({ preventScroll: true });
      panel?.scrollIntoView({ block: "nearest" });
    });
  }, []);
  const reorder = useCallback(
    (ordered: ProviderFamily[]) => {
      const ids = new Set(ordered.map((family) => family.id));
      let next = 0;
      const merged = families.map((family) => (ids.has(family.id) ? ordered[next++] : family));
      const rank = new Map(merged.map((family, index) => [family.id, index]));
      // Accounts keep their place inside the family, so the picker and moves keep the order.
      const places = accountPlaces(data.settings.providerDefinitions, detection);
      return change.mutateAsync({
        expectedRevision: data.revision,
        settings: {
          // Every account gets its family's rank plus its place in the family (one account order).
          // Gateways and hidden signed-out defaults take the family's rank in last place, so they
          // never bump visible subscription accounts.
          providerDefinitions: data.settings.providerDefinitions.map((entry) => ({
            ...entry,
            policy: {
              ...entry.policy,
              order: rankedOrder(
                rank.get(entry.providerType) ?? merged.length,
                entry.accountSetup?.provider === "gateway"
                  ? Number.MAX_SAFE_INTEGER
                  : (places.get(entry.id) ?? Number.MAX_SAFE_INTEGER),
              ),
            },
          })),
        },
      });
    },
    [data, change, detection, families],
  );
  const signInSources = useSignInSources(environments);
  // A provider drags only within its on or off list, and only when that list has another.
  const showDrag = useCallback(
    (item: ProviderFamily) =>
      item.controllable &&
      families.filter((family) => providerFamilyGroup(family) === providerFamilyGroup(item))
        .length > 1,
    [families],
  );
  // The drag alternative for screen readers: swap with the neighbour in the same on or off list.
  const move = useCallback(
    (providerType: string, offset: -1 | 1) => {
      const item = families.find((family) => family.id === providerType);
      if (!item) return;
      const list = families.filter(
        (family) => providerFamilyGroup(family) === providerFamilyGroup(item),
      );
      const from = list.indexOf(item);
      const to = from + offset;
      if (from < 0 || to < 0 || to >= list.length) return;
      const ordered = [...list];
      [ordered[from], ordered[to]] = [ordered[to]!, ordered[from]!];
      void reorder(ordered).catch(() => undefined);
    },
    [families, reorder],
  );
  const renderFamily = useCallback(
    ({ item, drag, dragHandleProps }: DraggableRenderItemInfo<ProviderFamily>) => (
      <ProviderFamilyCard
        family={item}
        serverId={target?.serverId}
        snapshot={data}
        busy={change.isPending}
        save={change.mutate}
        expanded={item.id === expanded}
        onToggleExpanded={toggleExpanded}
        primary={item.accounts.some((account) => isPrimaryConnection(primary, account.definitions))}
        automaticSupported={automatic.supported}
        firstConnection={awaitingFirstConnection(item, signInSources)}
        onMove={move}
        request={request?.id === item.id ? request.kind : null}
        onRequest={requestDialog}
        onRequestHandled={clearRequest}
        onRemoveProvider={canRemove ? removeProviderFromMenu : undefined}
        showDrag={showDrag(item)}
        drag={drag}
        dragHandleProps={dragHandleProps}
      />
    ),
    [
      data,
      change,
      target?.serverId,
      expanded,
      toggleExpanded,
      primary,
      automatic.supported,
      signInSources,
      move,
      showDrag,
      request,
      requestDialog,
      clearRequest,
      canRemove,
      removeProviderFromMenu,
    ],
  );
  const { ready, remaining } = useMemo(() => addProviderSections(families), [families]);
  const openedFocus = useRef<string | null>(null);
  useEffect(() => {
    if (!focusedType) {
      openedFocus.current = null;
    } else if (
      openedFocus.current !== focusedType &&
      (ready.some((family) => family.id === focusedType) ||
        remaining.some((family) => family.id === focusedType && family.installed !== null))
    ) {
      openedFocus.current = focusedType;
      setAdding(true);
    }
  }, [focusedType, ready, remaining]);
  const noDrag = useCallback(() => undefined, []);
  // Providers with nothing connected yet show their own Connect button, so the walkthrough
  // only covers connections that were working and have since expired or signed out.
  const expired = useMemo(
    () =>
      connectionsNeedingSignIn(
        families.filter((family) => !awaitingFirstConnection(family, signInSources)),
        signInSources,
      ),
    [families, signInSources],
  );
  const hostUsage = useProviderUsage(target?.serverId ?? null);
  const health = useMemo(
    () =>
      accountsHealthLine({
        families,
        needingSignIn: new Set(expired.map((connection) => connection.accountId)),
        serverId: target?.serverId ?? null,
        usage: hostUsage.view.kind === "ready" ? hostUsage.view.payload.providers : [],
      }),
    [families, expired, target?.serverId, hostUsage.view],
  );
  // A phone's title row has no room for both buttons, so they share a row of their own there.
  const compact = useIsCompactFormFactor();
  const actions = (
    <>
      <ReconnectAllControl connections={expired} />
      <Button variant="outline" onPress={openAdd} testID="shared-providers-add">
        {t("settings.providers.addProvider")}
      </Button>
    </>
  );
  return (
    <View testID="shared-providers">
      {/* The section title already names this page. Its explanation, save status and page
          actions join that title's row. */}
      <SettingsSectionHeaderActions inlineStyle={styles.toolbar}>
        <View style={styles.infoTip}>
          <SettingsInfoTip
            title="Accounts"
            info="Providers and their connections live on this Host. Expand a provider to manage its connections. Model upgrades, model defaults and removing a provider are in the provider's menu. Drag a provider by its grip to set its place in the picker; with a keyboard, focus the grip, press Space, move with the arrow keys and press Space again."
            testID="shared-providers-info"
          />
        </View>
        <CardHeaderStatus text={change.isPending ? "Saving provider settings..." : null} />
        {compact ? null : actions}
      </SettingsSectionHeaderActions>
      {compact ? <View style={styles.compactActions}>{actions}</View> : null}
      {health ? (
        <Text
          style={compact ? styles.health : styles.healthUnderTitle}
          testID="shared-providers-health"
        >
          {health}
        </Text>
      ) : null}
      <ManagedGatewaySettings snapshot={data} environments={environments} save={save} />
      <AccountOrderMovesCard
        snapshot={data}
        definitions={definitions}
        environments={environments}
        busy={change.isPending}
        save={change.mutate}
      />
      {[true, false].map((enabled) => (
        <DraggableList
          key={String(enabled)}
          data={families.filter(
            (family) => providerFamilyGroup(family) === (enabled ? "on" : "off"),
          )}
          keyExtractor={familyKey}
          renderItem={renderFamily}
          onDragEnd={reorder}
          scrollEnabled={false}
          useDragHandle
          testID={enabled ? "shared-provider-order-list" : "shared-provider-off-list"}
        />
      ))}
      <AdaptiveModalSheet
        compactFullScreen
        testID="provider-add-sheet"
        visible={adding}
        onClose={closeAdd}
        onDismiss={focusAdded}
        header={addHeader}
      >
        {ready.length ? (
          <View style={styles.addSection}>
            <Text accessibilityRole="header" style={settingsStyles.rowTitle}>
              {t("settings.providers.setup.ready")}
            </Text>
            {ready.map((family) => (
              <ReadyProviderRow
                key={family.id}
                family={family}
                busy={change.isPending}
                onAdd={add}
              />
            ))}
          </View>
        ) : null}
        {remaining.length ? (
          <View style={styles.addSection}>
            <Text accessibilityRole="header" style={settingsStyles.rowTitle}>
              {t("settings.providers.setup.remaining")}
            </Text>
            {remaining.map((family) => (
              <ProviderFamilyCard
                key={family.id}
                family={family}
                snapshot={data}
                busy={change.isPending}
                save={change.mutate}
                expanded={expanded === family.id}
                onToggleExpanded={toggleExpanded}
                drag={noDrag}
              />
            ))}
          </View>
        ) : null}
        {removedFamilies.map((family) => (
          <RestoreProviderRow
            key={family.id}
            family={family}
            restore={restore}
            busy={change.isPending}
          />
        ))}
        {target ? <ProvidersSection serverId={target.serverId} runtimeOnly /> : null}
      </AdaptiveModalSheet>
    </View>
  );
}

type PendingSignIn = ConnectionSignIn & { name: string };

/**
 * Walks the owner through every expired or signed-out connection, one at a time, through each
 * connection's own reconnect dialog. The dialog opens for each connection in turn. Signing in or
 * Skip moves on, cancelling the dialog or Stop ends the walkthrough, and a failure offers Try
 * again or Skip. Connections that sign in elsewhere before their turn are passed over.
 */
function ReconnectAllControl({ connections }: { connections: readonly PendingSignIn[] }) {
  // The queue is fixed when the walkthrough starts, so progress reads "2 of 4" throughout and
  // the current connection stays put while its dialog reports that it signed in.
  const [queue, setQueue] = useState<PendingSignIn[] | null>(null);
  const [position, setPosition] = useState(0);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const pending = useMemo(
    () => new Set(connections.map((connection) => connection.accountId)),
    [connections],
  );
  const advance = useCallback(
    (from: number) => {
      if (!queue) return;
      const next = queue.findIndex((item, index) => index > from && pending.has(item.accountId));
      setFailed(false);
      if (next < 0) {
        setQueue(null);
        setDialogOpen(false);
        return;
      }
      setPosition(next);
      setDialogOpen(true);
    },
    [queue, pending],
  );
  const start = useCallback(() => {
    setQueue([...connections]);
    setPosition(0);
    setFailed(false);
    setDialogOpen(true);
  }, [connections]);
  const stop = useCallback(() => {
    setQueue(null);
    setDialogOpen(false);
    setFailed(false);
  }, []);
  const skip = useCallback(() => advance(position), [advance, position]);
  // A new attempt clears the last failure, so "did not connect" never shows while it runs.
  const changeDialogOpen = useCallback((next: boolean) => {
    setDialogOpen(next);
    if (next) setFailed(false);
  }, []);
  const retry = useCallback(() => {
    setFailed(false);
    setDialogOpen(true);
  }, []);
  const finished = useCallback(
    (result: "connected" | "cancelled" | "failed") => {
      setDialogOpen(false);
      if (result === "connected") advance(position);
      else if (result === "cancelled") stop();
      else setFailed(true);
    },
    [advance, position, stop],
  );
  if (!queue) {
    if (connections.length === 0) return null;
    return (
      <Button variant="outline" onPress={start} testID="shared-providers-reconnect-all">
        {connections.length === 1
          ? "Reconnect 1 expired"
          : `Reconnect ${connections.length} expired`}
      </Button>
    );
  }
  const connection = queue[position];
  if (!connection) return null;
  const progress = `${position + 1} of ${queue.length}`;
  return (
    <View
      style={styles.walkthrough}
      accessibilityLabel={`Reconnecting expired connections, ${progress}`}
      testID="shared-providers-reconnect-walkthrough"
    >
      <Text
        style={failed ? styles.walkthroughError : styles.summary}
        numberOfLines={2}
        accessibilityLiveRegion="polite"
      >
        {failed
          ? `${progress}: ${connection.name} did not connect`
          : `${progress}: ${connection.name}`}
      </Text>
      {/* The control's own button stays visible, so the owner can reopen a closed dialog. */}
      <ProviderReconnectControl
        key={connection.accountId}
        serverId={connection.serverId}
        providerId={connection.providerId}
        name={connection.name}
        usage={connection.usage}
        open={dialogOpen}
        onOpenChange={changeDialogOpen}
        onFinished={finished}
      />
      {failed ? (
        <Button
          variant="default"
          onPress={retry}
          accessibilityLabel={`Try connecting ${connection.name} again`}
          testID="shared-providers-reconnect-retry"
        >
          Try again
        </Button>
      ) : null}
      <Button
        variant="outline"
        onPress={skip}
        accessibilityLabel={`Skip ${connection.name}`}
        testID="shared-providers-reconnect-skip"
      >
        Skip
      </Button>
      <Button
        variant="outline"
        onPress={stop}
        accessibilityLabel="Stop reconnecting"
        testID="shared-providers-reconnect-stop"
      >
        Stop
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  item: { marginBottom: theme.spacing[2] },
  // The page at a glance, on the title's inset.
  health: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    marginLeft: theme.spacing[1],
    marginBottom: theme.spacing[3],
  },
  // Beside a title row the line belongs to the title: pulled up against it, with the title's
  // own gap below, so what follows starts where it does on every other settings page.
  healthUnderTitle: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    marginLeft: theme.spacing[1],
    marginTop: theme.spacing[1] - theme.spacing[4],
    marginBottom: theme.spacing[4],
  },
  // The info tip stays beside the title; everything after it sits at the row's end.
  infoTip: { marginRight: "auto" },
  compactActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[2],
    marginBottom: theme.spacing[3],
  },
  toolbar: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
    marginBottom: theme.spacing[3],
    marginLeft: theme.spacing[1],
  },
  // The walkthrough takes its own line under the toolbar, so its controls never squeeze.
  walkthroughError: {
    flexShrink: 1,
    color: theme.colors.statusDanger,
    fontSize: theme.fontSize.sm,
  },
  walkthrough: {
    flexBasis: "100%",
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  // The chevron starts on the card's content inset, like the rows below it.
  heading: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    paddingHorizontal: theme.spacing[3],
  },
  // The drag handle's own width supplies the inset instead.
  headingWithDrag: { paddingLeft: 0 },
  // Hovering the name lights the whole header across the card, not an inset box. The switch
  // beside the name is a sibling, so the header matches a hovered descendant with :has().
  familyHeading: CAN_HOVER
    ? {
        _web: {
          "_has(.vorteo-hover-provider-family:hover)": {
            backgroundColor: theme.colors.interactionHighlight,
          },
        },
      }
    : {},
  title: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    // A full touch target in the compact layout; the pointer layout keeps the row tight.
    minHeight: CONTROL_HEIGHTS.md,
  },
  titleGroup: hoverGroup("provider-family"),
  titlePressed: { opacity: 0.7 },
  content: { flex: 1, minWidth: 0 },
  name: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  familyTitle: { flexShrink: 1, minWidth: 0 },
  summary: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  copied: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },

  trailing: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  // The provider's groups sit under its header with no rail or rules: spacing sets them apart.
  detailBody: { paddingBottom: theme.spacing[2] },
  skeleton: { height: 96, padding: theme.spacing[3], justifyContent: "center" },
  signIn: {
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingBottom: theme.spacing[3],
  },
  setupActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  addSection: { gap: theme.spacing[2] },
  command: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingBottom: theme.spacing[3],
  },
  signInCommand: { fontFamily: "monospace", color: theme.colors.foreground },
  commandText: { flex: 1, minWidth: 200, fontFamily: "monospace", color: theme.colors.foreground },
}));

const loadingPane = { settingsLoading: "true" };
