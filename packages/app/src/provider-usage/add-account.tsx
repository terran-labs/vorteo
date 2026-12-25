import { OwnerSettingsGate } from "@/components/settings/owner-lock";
import { createSharedAccountDefinition } from "@/execution-installation/account-creation";
import {
  requestInstallationSettings,
  useInstallationSettings,
} from "@/execution-installation/settings";
import {
  readExecutionInstallation,
  findInstallationEnvironment,
} from "@/execution-installation/policy";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Text, View, type StyleProp, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useQueryClient } from "@tanstack/react-query";
import { useFetchQuery } from "@/data/query";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type {
  ProviderAccountCreated,
  ProviderAccountMetadata,
  ProviderAccountOptionField,
} from "@getpaseo/protocol/provider-login";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { Switch } from "@/components/ui/switch";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useHostFeature, useHostFeatureMap } from "@/runtime/host-features";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { useSessionStore } from "@/stores/session-store";
import {
  refreshAndApplyProvidersSnapshot,
  useProvidersSnapshot,
} from "@/hooks/use-providers-snapshot";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { daemonConfigQueryKey } from "@/data/daemon-config";

import { ProviderLoginPanel, type ConnectionOutcome } from "./login-panel";
import { LiveAnnouncement } from "@/components/ui/visually-hidden";
import { claudeFullSignInAvailable } from "./claude-setup-login";
import { openAccountForm, suggestedAccountName, type CreatedCodexAccount } from "./account-form";
import { useProviderUsage } from "./use-provider-usage";
import {
  ACCOUNT_PROVIDER_LABELS,
  accountProviderLabel,
  describeExistingConnection,
  existingConnections,
  type ExistingConnection,
} from "./existing-connection";

interface AddAccountProps {
  serverId: string;
  provider: "codex" | "claude";
  onCreated?: (account: CreatedCodexAccount) => void;
}
type AccountButtonProps = Omit<AddAccountProps, "provider"> & {
  catalog?: boolean;
  /** Replaces the default button text, for example "Connect" on the accounts first screen. */
  label?: string;
  /**
   * Called once when the dialog closes: connected when the new account signed in, failed when
   * its last sign-in attempt failed, otherwise cancelled.
   */
  onFinished?: (result: ConnectionOutcome) => void;
  style?: StyleProp<ViewStyle>;
};
export function AddCodexAccountButton(props: AccountButtonProps) {
  return <AddAccountButton {...props} provider="codex" />;
}
export function AddClaudeAccountButton(props: AccountButtonProps) {
  return <AddAccountButton {...props} provider="claude" />;
}

function AddAccountButton(props: Parameters<typeof UnlockedAddAccountButton>[0]) {
  return (
    <OwnerSettingsGate
      title="Add provider account"
      required={
        findInstallationEnvironment(readExecutionInstallation("constraints"), props.serverId) !==
        null
      }
    >
      <UnlockedAddAccountButton {...props} />
    </OwnerSettingsGate>
  );
}

function UnlockedAddAccountButton({
  catalog = false,
  label,
  style,
  onFinished,
  ...props
}: AddAccountProps & Omit<AccountButtonProps, keyof AddAccountProps>) {
  const installation = readExecutionInstallation();
  const belongsToInstallation = installation?.environments.some(
    (environment) => environment.serverId === props.serverId,
  );
  const hostId = installation?.environments.find(
    (environment) => environment.kind === "host",
  )?.serverId;
  const serverId = belongsToInstallation && hostId ? hostId : props.serverId;
  const [open, setOpen] = useState(false);
  const text =
    label ?? (catalog ? "Add" : `Add ${ACCOUNT_PROVIDER_LABELS[props.provider]} account`);
  // The sign-in panel's latest result, reported once through onFinished on close.
  const outcome = useRef<Exclude<ConnectionOutcome, "cancelled"> | null>(null);
  const reportOutcome = useCallback((next: Exclude<ConnectionOutcome, "cancelled"> | null) => {
    outcome.current = next;
  }, []);
  const show = useCallback(() => {
    outcome.current = null;
    setOpen(true);
  }, []);
  const close = useCallback(() => {
    setOpen(false);
    onFinished?.(outcome.current ?? "cancelled");
    outcome.current = null;
  }, [onFinished]);

  return (
    <>
      <Button
        variant={catalog ? "default" : "outline"}
        size={catalog ? "sm" : "md"}
        style={style}
        onPress={show}
        accessibilityLabel={accessibleAccountLabel(text, ACCOUNT_PROVIDER_LABELS[props.provider])}
        testID={`add-${props.provider}-account`}
      >
        {text}
      </Button>
      {open ? (
        <AccountSheet
          key={serverId}
          {...props}
          serverId={serverId}
          onClose={close}
          onOutcome={reportOutcome}
        />
      ) : null}
    </>
  );
}

/**
 * Short visible labels such as "Add" or "Connect" repeat across provider rows; the spoken name
 * always says which provider the new account is for.
 */
function accessibleAccountLabel(text: string, provider: string): string {
  if (text.includes(provider)) return text;
  if (text.endsWith(" account")) return `${text.slice(0, -" account".length)} ${provider} account`;
  return `${text} ${provider} account`;
}

interface SheetExtras {
  /** Spoken once: creation, a creation error, or a lost host connection. */
  announcement?: string | null;
  /** The `nativeID` that describes the dialog, such as the sign-in status line. */
  describedBy?: string;
}

type RenderSheet = (body: ReactNode, footer: ReactNode, extras?: SheetExtras) => ReactNode;

interface SheetCallbacks {
  onClose: () => void;
  onOutcome: (outcome: Exclude<ConnectionOutcome, "cancelled"> | null) => void;
}

function AccountSheet({ onClose, onOutcome, ...props }: AddAccountProps & SheetCallbacks) {
  const { config } = useDaemonConfig(props.serverId);
  const existing = useExistingConnections(props.serverId, props.provider);
  const another = existing.connections.length > 0;
  const header = useMemo(
    () => ({
      title: `Add ${another ? "another " : ""}${ACCOUNT_PROVIDER_LABELS[props.provider]} account`,
    }),
    [another, props.provider],
  );
  const supported = useHostFeature(
    props.serverId,
    props.provider === "claude" ? "claudeAccountCreation" : "codexAccountCreation",
  );
  const permissions = useSessionStore(
    (state) => state.sessions[props.serverId]?.serverInfo?.permissions,
  );
  const canManage = permissions?.includes("daemon.manage") !== false;
  const renderSheet = useCallback(
    (body: ReactNode, footer: ReactNode, extras: SheetExtras = {}) => (
      <AdaptiveModalSheet
        compactFullScreen
        visible
        header={header}
        onClose={onClose}
        desktopMaxWidth={520}
        accessibilityLabel={header.title}
        accessibilityDescribedBy={extras.describedBy}
        testID={`add-${props.provider}-account-dialog`}
        footer={footer}
      >
        <View style={styles.body}>
          {body}
          {/* Same position in every step, so the region exists before each message. */}
          <LiveAnnouncement message={extras.announcement ?? null} />
        </View>
      </AdaptiveModalSheet>
    ),
    [header, onClose, props.provider],
  );
  let message: string | null = null;
  if (!supported) message = "Update this host to add accounts here.";
  else if (!canManage)
    message = "This connection needs permission to manage the host before it can add an account.";
  if (!message && config) {
    return (
      <AccountForm
        {...props}
        existing={existing}
        initialName={suggestedAccountName(config.providers, props.provider)}
        onClose={onClose}
        onOutcome={onOutcome}
        renderSheet={renderSheet}
      />
    );
  }
  return renderSheet(<Text style={styles.text}>{message ?? "Loading accounts..."}</Text>, null);
}

function useAccountForm({
  serverId,
  onCreated,
  initialName,
  provider,
  signIn,
}: AddAccountProps & { initialName: string; signIn: "full" | undefined }) {
  const client = useHostRuntimeClient(serverId);
  const cache = useQueryClient();
  const live = useRef({ client, onCreated, signIn });
  live.current = { client, onCreated, signIn };
  const [model] = useState(() =>
    openAccountForm(globalThis.crypto.randomUUID(), {
      initialName,
      async create(creationId, name) {
        const current = live.current.client;
        if (!current) throw new Error("Reconnect to the host and try again.");
        const accountSignIn = provider === "claude" ? live.current.signIn : undefined;
        const installation = readExecutionInstallation();
        if (installation?.environments.some((environment) => environment.serverId === serverId)) {
          const shared = await createSharedAccountDefinition(
            {
              creationId,
              name,
              provider,
              serverIds: installation.environments.map((environment) => environment.serverId),
              ...(accountSignIn ? { signIn: accountSignIn } : {}),
            },
            { read: () => requestInstallationSettings(), save: requestInstallationSettings },
          );
          name = shared.name;
          await cache.invalidateQueries({
            queryKey: ["installation-settings", installation.installationId],
          });
        }
        const account =
          provider === "claude"
            ? await current.createClaudeAccount(creationId, name, accountSignIn)
            : await current.createCodexAccount(creationId, name);
        await cache.invalidateQueries({ queryKey: daemonConfigQueryKey(serverId) });
        await refreshAndApplyProvidersSnapshot({
          client: current,
          queryClient: cache,
          serverId,
          cwd: null,
          providers: [account.providerId],
        });
        return account;
      },
      created(account) {
        live.current.onCreated?.(account);
      },
    }),
  );
  useEffect(() => () => model.close(), [model]);
  return { model, state: useSyncExternalStore(model.subscribe, model.getState, model.getState) };
}

function AccountForm({
  onClose,
  onOutcome,
  renderSheet,
  existing,
  ...props
}: AddAccountProps &
  SheetCallbacks & {
    initialName: string;
    renderSheet: RenderSheet;
    existing: ExistingConnections;
  }) {
  const fullAvailable = useClaudeFullSignInAvailable(props.serverId, props.provider);
  const [signInChoice, setSignInChoice] = useState<"full" | "setup-token">("full");
  const signIn = fullAvailable && signInChoice === "full" ? "full" : undefined;
  const { model, state } = useAccountForm({ ...props, signIn });
  const connected = useHostRuntimeIsConnected(props.serverId);
  const size = useIsCompactFormFactor() ? "md" : "sm";
  const id = useId();
  const statusId = `${id}-status`;
  const typeHintId = `${id}-type-hint`;
  if (state.phase === "created")
    return renderSheet(
      <ProviderLoginPanel
        serverId={props.serverId}
        providerId={state.account.providerId}
        name={state.account.name}
        provider={props.provider}
        onOutcome={onOutcome}
        focusSignIn
        statusId={statusId}
      />,
      <Button variant="outline" onPress={onClose} testID={`${props.provider}-account-done`}>
        Done
      </Button>,
      { announcement: `${state.account.name} added. Sign in to finish.`, describedBy: statusId },
    );
  const creating = state.phase === "creating";
  const another = existing.connections.length > 0;
  return renderSheet(
    <>
      {another ? <ExistingConnectionNotice provider={props.provider} existing={existing} /> : null}
      <Field label={another ? "Additional account name" : "Account name"}>
        <FormTextInput
          initialValue={state.name}
          onChangeText={model.setName}
          editable={!creating}
          size={size}
          testID={`${props.provider}-account-name`}
        />
      </Field>
      {fullAvailable ? (
        <Field label="Sign-in type">
          <SegmentedControl
            options={[
              { value: "full", label: "Full sign-in", testID: "claude-sign-in-full" },
              { value: "setup-token", label: "Setup token", testID: "claude-sign-in-setup" },
            ]}
            value={signInChoice}
            onValueChange={setSignInChoice}
            accessibilityLabel="Sign-in type"
            aria-describedby={typeHintId}
            testID="claude-sign-in-type"
          />
          <Text nativeID={typeHintId} style={styles.muted}>
            {signInChoice === "full"
              ? `Shows usage, and the Host keeps the sign-in fresh. The type can't be changed later.`
              : "Uses a long-lived token without usage readings. The type can't be changed later."}
          </Text>
        </Field>
      ) : null}
      {state.error ? <Text style={styles.error}>{state.error}</Text> : null}
      {!connected ? (
        <Text style={styles.error}>Reconnect to the host to add this account.</Text>
      ) : null}
    </>,
    <Button
      onPress={model.submit}
      // Loading keeps the focused button focusable while the account is created.
      disabled={!connected}
      focusableWhenDisabled
      loading={creating}
      testID={`${props.provider}-account-create`}
    >
      {another ? "Create additional account" : "Create account"}
    </Button>,
    {
      announcement:
        state.error ?? (connected ? null : "Reconnect to the host to add this account."),
    },
  );
}

interface ExistingConnections {
  connections: ExistingConnection[];
  where: "Host" | "host";
}

/**
 * Connections the owner already has for this provider, read where sign-ins run: the Host in an
 * installation, otherwise this host. Shown before the form so a second account is a choice.
 */
function useExistingConnections(
  serverId: string,
  provider: string,
  providerLabel?: string,
): ExistingConnections {
  const installation = readExecutionInstallation();
  const inInstallation = Boolean(
    installation?.environments.some((environment) => environment.serverId === serverId),
  );
  const host = inInstallation
    ? (installation?.environments.find((environment) => environment.kind === "host")?.serverId ??
      serverId)
    : serverId;
  const settings = useInstallationSettings(inInstallation);
  const { view } = useProviderUsage(host);
  const { entries } = useProvidersSnapshot(host);
  const definitions = settings.data?.settings?.providerDefinitions;
  const usage = view.kind === "ready" ? view.payload.providers : undefined;
  const connections = useMemo(
    () =>
      existingConnections({
        provider,
        providerLabel,
        definitions: inInstallation ? (definitions ?? []) : undefined,
        serverId: host,
        usage,
        entries,
      }),
    [provider, providerLabel, inInstallation, definitions, host, usage, entries],
  );
  return { connections, where: inInstallation ? "Host" : "host" };
}

function ExistingConnectionNotice({
  provider,
  providerLabel,
  existing,
}: {
  provider: string;
  providerLabel?: string;
  existing: ExistingConnections;
}) {
  const label = accountProviderLabel(provider, providerLabel);
  const names = existing.connections
    .map((connection) => describeExistingConnection(connection, existing.where))
    .join(", ");
  return (
    <View style={styles.notice} testID={`${provider}-existing-connection`}>
      <Text style={styles.text}>{`${label} is already connected: ${names}.`}</Text>
      <Text style={styles.muted}>
        {`This adds a second, separate ${label} account with its own sign-in. Close this if you meant to use the existing connection.`}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  // The sheet owns the content inset; the body only spaces its parts.
  body: { gap: theme.spacing[4] },
  text: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  error: { color: theme.colors.destructive, fontSize: theme.fontSize.base },
  muted: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
  notice: {
    gap: theme.spacing[1],
    padding: theme.spacing[3],
    borderWidth: 1,
    borderColor: theme.colors.controlBorder,
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface2,
  },
}));

/**
 * Full sign-in needs the coordinator's Host refresh and every environment's daemon support:
 * older daemons reject the whole shared settings authority when a definition carries it.
 */
function useClaudeFullSignInAvailable(serverId: string, provider: "codex" | "claude") {
  const installation = readExecutionInstallation();
  const sharedClaude =
    provider === "claude" &&
    Boolean(installation?.environments.some((environment) => environment.serverId === serverId));
  // The descriptor is re-read each render; key the list on its contents, not its identity.
  const serverKey = installation?.environments
    .map((environment) => environment.serverId)
    .join("\n");
  const serverIds = useMemo(() => (serverKey ? serverKey.split("\n") : []), [serverKey]);
  const support = useHostFeatureMap(serverIds, "claudeFullSignIn");
  const daemonsReady = serverIds.length > 0 && serverIds.every((id) => support.get(id) === true);
  const coordinator = useFetchQuery({
    queryKey: ["claude-full-sign-in", installation?.installationId],
    queryFn: claudeFullSignInAvailable,
    enabled: sharedClaude && daemonsReady,
    staleTimeMs: 60_000,
    dataShape: "value",
    retry: false,
  });
  return sharedClaude && daemonsReady && coordinator.data === true;
}

export interface AddProviderAccountProps {
  serverId: string;
  baseProviderId: string;
  providerLabel: string;
  accounts: ProviderAccountMetadata;
  onCreated?: (account: ProviderAccountCreated) => void;
  catalog?: boolean;
  label?: string;
  onFinished?: (result: ConnectionOutcome) => void;
  style?: StyleProp<ViewStyle>;
}

/**
 * Adds a separate account for any plugin-defined provider that advertises `accounts` metadata.
 */
export function AddProviderAccountButton(props: AddProviderAccountProps) {
  return (
    <OwnerSettingsGate
      title="Add provider account"
      required={
        findInstallationEnvironment(readExecutionInstallation("constraints"), props.serverId) !==
        null
      }
    >
      <UnlockedAddProviderAccountButton {...props} />
    </OwnerSettingsGate>
  );
}

function UnlockedAddProviderAccountButton({
  catalog = false,
  label,
  style,
  onFinished,
  ...props
}: AddProviderAccountProps) {
  const installation = readExecutionInstallation();
  const belongsToInstallation = Boolean(
    installation?.environments.some((environment) => environment.serverId === props.serverId),
  );
  const hostId = installation?.environments.find(
    (environment) => environment.kind === "host",
  )?.serverId;
  const serverId = belongsToInstallation && hostId ? hostId : props.serverId;
  const [open, setOpen] = useState(false);
  const text = label ?? (catalog ? "Add" : `Add ${props.providerLabel} account`);
  const outcome = useRef<Exclude<ConnectionOutcome, "cancelled"> | null>(null);
  const reportOutcome = useCallback((next: Exclude<ConnectionOutcome, "cancelled"> | null) => {
    outcome.current = next;
  }, []);
  const show = useCallback(() => {
    outcome.current = null;
    setOpen(true);
  }, []);
  const close = useCallback(() => {
    setOpen(false);
    onFinished?.(outcome.current ?? "cancelled");
    outcome.current = null;
  }, [onFinished]);

  return (
    <>
      <Button
        variant={catalog ? "default" : "outline"}
        size={catalog ? "sm" : "md"}
        style={style}
        onPress={show}
        accessibilityLabel={accessibleAccountLabel(text, props.providerLabel)}
        testID={`add-${props.baseProviderId}-account`}
      >
        {text}
      </Button>
      {open ? (
        <GenericAccountSheet
          key={serverId}
          {...props}
          serverId={serverId}
          onClose={close}
          onOutcome={reportOutcome}
        />
      ) : null}
    </>
  );
}

function resolveGenericSheetGate(input: {
  supported: boolean;
  canManage: boolean;
  inInstallation: boolean;
  hasLegacyContainer: boolean;
  isContainerTarget: boolean;
  interactiveGeneric: boolean;
}): string | null {
  if (
    input.isContainerTarget ||
    (input.inInstallation && input.interactiveGeneric && input.hasLegacyContainer)
  ) {
    return "Additional accounts for this provider are only available after completing migration in Settings > System > Nodes.";
  }
  if (!input.supported) {
    return "Update this host to add accounts here.";
  }
  if (!input.canManage) {
    return "This connection needs permission to manage the host before it can add an account.";
  }
  return null;
}

function GenericAccountSheet({
  onClose,
  onOutcome,
  ...props
}: AddProviderAccountProps & SheetCallbacks) {
  const { config } = useDaemonConfig(props.serverId);
  const existing = useExistingConnections(
    props.serverId,
    props.baseProviderId,
    props.providerLabel,
  );
  const another = existing.connections.length > 0;
  const header = useMemo(
    () => ({
      title: `Add ${another ? "another " : ""}${props.providerLabel} account`,
    }),
    [another, props.providerLabel],
  );
  const installation = readExecutionInstallation("constraints");
  const installationServerIds = installation?.environments.map(({ serverId }) => serverId) ?? [];
  const inInstallation = installationServerIds.includes(props.serverId);
  const hostServerIds =
    installation?.environments
      .filter((environment) => environment.kind === "host")
      .map(({ serverId }) => serverId) ?? [];
  const hasLegacyContainer = Boolean(
    installation?.environments.some((environment) => environment.kind === "container"),
  );
  const isContainerTarget =
    findInstallationEnvironment(installation, props.serverId)?.kind === "container";
  // Generic plugin accounts live strictly on the Home Host; legacy Dev containers are excluded.
  const serverIds = inInstallation && hostServerIds.length > 0 ? hostServerIds : [props.serverId];
  const support = useHostFeatureMap(serverIds, "genericAccountCreation");
  const supported = serverIds.every((serverId) => support.get(serverId) === true);
  const interactiveGeneric =
    props.accounts.loginMode === "oauth-code" || props.accounts.loginMode === "device-code";
  const permissions = useSessionStore(
    (state) => state.sessions[props.serverId]?.serverInfo?.permissions,
  );
  const canManage = permissions?.includes("daemon.manage") !== false;
  const renderSheet = useCallback(
    (body: ReactNode, footer: ReactNode, extras: SheetExtras = {}) => (
      <AdaptiveModalSheet
        compactFullScreen
        visible
        header={header}
        onClose={onClose}
        desktopMaxWidth={520}
        accessibilityLabel={header.title}
        accessibilityDescribedBy={extras.describedBy}
        testID={`add-${props.baseProviderId}-account-dialog`}
        footer={footer}
      >
        <View style={styles.body}>
          {body}
          <LiveAnnouncement message={extras.announcement ?? null} />
        </View>
      </AdaptiveModalSheet>
    ),
    [header, onClose, props.baseProviderId],
  );
  const message = resolveGenericSheetGate({
    supported,
    canManage,
    inInstallation,
    hasLegacyContainer,
    isContainerTarget,
    interactiveGeneric,
  });
  if (!message && config) {
    return (
      <GenericAccountForm
        {...props}
        existing={existing}
        initialName={suggestedGenericAccountName(
          config.providers,
          props.baseProviderId,
          props.providerLabel,
        )}
        onClose={onClose}
        onOutcome={onOutcome}
        renderSheet={renderSheet}
      />
    );
  }
  return renderSheet(<Text style={styles.text}>{message ?? "Loading accounts..."}</Text>, null);
}

function suggestedGenericAccountName(
  providers: Record<string, { extends?: string; enabled?: boolean; label?: string }>,
  baseProviderId: string,
  providerLabel: string,
): string {
  const accounts = Object.entries(providers).filter(
    ([id, entry]) => id !== baseProviderId && entry.extends === baseProviderId,
  );
  const active = accounts.filter(([, entry]) => entry.enabled !== false);
  const names = new Set<string>();
  for (const [, entry] of accounts) {
    if (typeof entry.label === "string") names.add(entry.label.trim().toLowerCase());
  }
  let number = active.length + 1;
  while (names.has(`${providerLabel.toLowerCase()} ${number}`)) number += 1;
  return `${providerLabel} ${number}`;
}

function initialFieldValues(
  fields: readonly ProviderAccountOptionField[] | undefined,
): Record<string, string | boolean> {
  const values: Record<string, string | boolean> = {};
  for (const field of fields ?? []) {
    if (field.kind === "boolean") {
      values[field.key] = typeof field.defaultValue === "boolean" ? field.defaultValue : false;
    } else {
      values[field.key] = typeof field.defaultValue === "string" ? field.defaultValue : "";
    }
  }
  return values;
}

function buildValidatedOptions(
  fields: readonly ProviderAccountOptionField[] | undefined,
  values: Readonly<Record<string, string | boolean>>,
): Record<string, JsonValue> | undefined {
  if (!fields?.length) return undefined;
  const options: Record<string, JsonValue> = {};
  for (const field of fields) {
    if (field.kind === "boolean") {
      options[field.key] = Boolean(values[field.key]);
      continue;
    }
    const trimmed = String(values[field.key] ?? "").trim();
    if (field.required && !trimmed) {
      throw new Error(`${field.label} is required.`);
    }
    if (field.kind === "url" && trimmed) {
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          throw new Error(`Enter a valid URL for ${field.label}.`);
        }
      } catch {
        throw new Error(`Enter a valid URL for ${field.label}.`);
      }
    }
    if (trimmed) options[field.key] = trimmed;
  }
  return Object.keys(options).length > 0 ? options : undefined;
}

function useGenericAccountForm({
  serverId,
  onCreated,
  initialName,
  baseProviderId,
  accounts,
  fieldValues,
}: AddProviderAccountProps & {
  initialName: string;
  fieldValues: Record<string, string | boolean>;
}) {
  const client = useHostRuntimeClient(serverId);
  const cache = useQueryClient();
  const live = useRef({ client, onCreated, fieldValues });
  live.current = { client, onCreated, fieldValues };
  const [model] = useState(() =>
    openAccountForm(globalThis.crypto.randomUUID(), {
      initialName,
      async create(creationId, name) {
        const current = live.current.client;
        if (!current) throw new Error("Reconnect to the host and try again.");
        const options = buildValidatedOptions(accounts.fields, live.current.fieldValues);
        const installation = readExecutionInstallation();
        const hostServerIds =
          installation?.environments
            .filter((environment) => environment.kind === "host")
            .map((environment) => environment.serverId) ?? [];
        if (
          installation?.environments.some((environment) => environment.serverId === serverId) &&
          hostServerIds.length > 0
        ) {
          const shared = await createSharedAccountDefinition(
            {
              creationId,
              name,
              provider: "generic",
              baseProviderId,
              serverIds: hostServerIds,
              ...(options ? { options } : {}),
            },
            { read: () => requestInstallationSettings(), save: requestInstallationSettings },
          );
          name = shared.name;
          await cache.invalidateQueries({
            queryKey: ["installation-settings", installation.installationId],
          });
        }
        const account = await current.createProviderAccount(
          baseProviderId,
          creationId,
          name,
          options,
        );
        await cache.invalidateQueries({ queryKey: daemonConfigQueryKey(serverId) });
        await refreshAndApplyProvidersSnapshot({
          client: current,
          queryClient: cache,
          serverId,
          cwd: null,
          providers: [account.providerId],
        });
        return account;
      },
      created(account) {
        live.current.onCreated?.(account);
      },
    }),
  );
  useEffect(() => () => model.close(), [model]);
  return { model, state: useSyncExternalStore(model.subscribe, model.getState, model.getState) };
}

function GenericOptionField({
  field,
  baseProviderId,
  value,
  disabled,
  size,
  onChange,
}: {
  field: ProviderAccountOptionField;
  baseProviderId: string;
  value: string | boolean;
  disabled: boolean;
  size: "sm" | "md";
  onChange: (key: string, value: string | boolean) => void;
}) {
  const handleText = useCallback(
    (next: string) => onChange(field.key, next),
    [field.key, onChange],
  );
  const handleToggle = useCallback(
    (next: boolean) => onChange(field.key, next),
    [field.key, onChange],
  );
  if (field.kind === "boolean") {
    return (
      <Field label={field.label} hint={field.description}>
        <Switch
          value={Boolean(value)}
          onValueChange={handleToggle}
          disabled={disabled}
          accessibilityLabel={field.label}
          testID={`${baseProviderId}-account-field-${field.key}`}
        />
      </Field>
    );
  }
  return (
    <Field label={field.label} hint={field.description}>
      <FormTextInput
        initialValue={String(value)}
        onChangeText={handleText}
        editable={!disabled}
        size={size}
        placeholder={field.placeholder}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType={field.kind === "url" ? "url" : "default"}
        testID={`${baseProviderId}-account-field-${field.key}`}
      />
    </Field>
  );
}

function GenericAccountForm({
  onClose,
  onOutcome,
  renderSheet,
  existing,
  ...props
}: AddProviderAccountProps &
  SheetCallbacks & {
    initialName: string;
    renderSheet: RenderSheet;
    existing: ExistingConnections;
  }) {
  const [fieldValues, setFieldValues] = useState(() => initialFieldValues(props.accounts.fields));
  const setFieldValue = useCallback((key: string, value: string | boolean) => {
    setFieldValues((current) => ({ ...current, [key]: value }));
  }, []);
  const { model, state } = useGenericAccountForm({ ...props, fieldValues });
  const connected = useHostRuntimeIsConnected(props.serverId);
  const size = useIsCompactFormFactor() ? "md" : "sm";
  const id = useId();
  const statusId = `${id}-status`;
  const noInteractiveLogin = props.accounts.loginMode === "none";
  useEffect(() => {
    if (state.phase === "created" && noInteractiveLogin) {
      onOutcome("connected");
    }
  }, [state.phase, noInteractiveLogin, onOutcome]);
  if (state.phase === "created") {
    return renderSheet(
      noInteractiveLogin ? (
        <Text style={styles.text} testID={`${props.baseProviderId}-account-created`}>
          {`${state.account.name} added.`}
        </Text>
      ) : (
        <ProviderLoginPanel
          serverId={props.serverId}
          providerId={state.account.providerId}
          name={state.account.name}
          provider={props.baseProviderId}
          providerLabel={props.providerLabel}
          accounts={props.accounts}
          onOutcome={onOutcome}
          focusSignIn
          statusId={statusId}
        />
      ),
      <Button variant="outline" onPress={onClose} testID={`${props.baseProviderId}-account-done`}>
        Done
      </Button>,
      {
        announcement: noInteractiveLogin
          ? `${state.account.name} added.`
          : `${state.account.name} added. Sign in to finish.`,
        describedBy: noInteractiveLogin ? undefined : statusId,
      },
    );
  }
  const creating = state.phase === "creating";
  const another = existing.connections.length > 0;
  return renderSheet(
    <>
      {another ? (
        <ExistingConnectionNotice
          provider={props.baseProviderId}
          providerLabel={props.providerLabel}
          existing={existing}
        />
      ) : null}
      <Field label={another ? "Additional account name" : "Account name"}>
        <FormTextInput
          initialValue={state.name}
          onChangeText={model.setName}
          editable={!creating}
          size={size}
          testID={`${props.baseProviderId}-account-name`}
        />
      </Field>
      {props.accounts.fields?.map((field) => (
        <GenericOptionField
          key={field.key}
          field={field}
          baseProviderId={props.baseProviderId}
          value={fieldValues[field.key] ?? (field.kind === "boolean" ? false : "")}
          disabled={creating}
          size={size}
          onChange={setFieldValue}
        />
      ))}
      {state.error ? <Text style={styles.error}>{state.error}</Text> : null}
      {!connected ? (
        <Text style={styles.error}>Reconnect to the host to add this account.</Text>
      ) : null}
    </>,
    <Button
      onPress={model.submit}
      disabled={!connected}
      focusableWhenDisabled
      loading={creating}
      testID={`${props.baseProviderId}-account-create`}
    >
      {another ? "Create additional account" : "Create account"}
    </Button>,
    {
      announcement:
        state.error ?? (connected ? null : "Reconnect to the host to add this account."),
    },
  );
}
