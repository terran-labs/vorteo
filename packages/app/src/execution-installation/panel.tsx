import { LabPageStatus, labPageDescription } from "./lab-page-status";
import { disclosureProps, SettingsDisclosure } from "@/components/settings/disclosure";
import { toErrorMessage } from "@/utils/error-messages";
import { publishMaintenanceSource } from "./maintenance-model-source";
import { SettingsStatusLine } from "@/components/settings/settings-status-line";
import { useAgentActionReceipts, useInstallationUpgradeStatus } from "./use-installation-upgrades";
import { upgradesStillOpen } from "./installation-upgrades-model";
import type { AgentActionReceipt } from "@getpaseo/protocol/installation-upgrades";
import { systemAttentionSummary, systemHealthItems } from "@/screens/settings/system/health-model";
import { useHealthExtrasCount } from "@/screens/settings/system/health-extras";
import {
  requestSettingsJump,
  SYSTEM_HEALTH_ROUTE,
  SYSTEM_HEALTH_TARGET,
} from "@/screens/settings/settings-jump";
import { usePanelOwnerAccess } from "./panel-owner-access";
import { OwnerLockBadge, OwnerUnlockDialog } from "@/components/settings/owner-lock";
import type { CustomDomainStatus } from "@getpaseo/protocol/custom-domain";
import type { LiveDevStatus } from "@getpaseo/protocol/live-dev";
import { useToast } from "@/contexts/toast-api-context";
import type { BrokerReviewJob } from "./preview-broker-review";
import {
  brokerActionDisabledReason,
  brokerAdmissionDescription,
  brokerDeploymentResumeDescription,
  brokerReviewSummary,
  type BrokerAction,
} from "./preview-broker-review";
import { MaintenanceServiceQueue, type HealthDismissalControls } from "./maintenance-service-queue";
import { MaintenanceDashboard } from "./maintenance-dashboard";
import { RecoveryBookmark } from "./recovery-bookmark";
import { MaintenanceProvisioning } from "./maintenance-provisioning";
import { ClaimedRepairProvisioning } from "./claimed-repair-provisioning";
import { useCoordinatorDecisions } from "./use-coordinator-decisions";
import { SettingsExpansion } from "@/components/settings/settings-expansion";
import { SettingsInfoTip, SettingsRow } from "@/components/settings";
import { NestedSettingsRows } from "@/components/settings/row-density";
import { Switch } from "@/components/ui/switch";
import { plainReadiness } from "./maintenance-readiness-text";
import type { MaintenanceDelegationStatus } from "@getpaseo/protocol/maintenance-approval";
import type { PreviewMonitorJob } from "@getpaseo/protocol/preview-monitor-maintenance";
import {
  monitorActionDisabledReason,
  monitorReviewSummary,
  type MonitorAction,
} from "./preview-monitor-review";
import type { NativeHelperJob } from "@getpaseo/protocol/native-helper-maintenance";
import {
  helperActionDisabledReason,
  helperReviewSummary,
  helperRollbackSummary,
  type HelperReviewAction,
} from "./helper-review";
import type { SessionHostJob } from "@getpaseo/protocol/session-host-maintenance";
import { InstructionRequestReview, type InstructionRequest } from "./instruction-request-review";
import { maintenanceHeadline } from "./maintenance-dashboard-model";
import {
  instructionOwnerState,
  jobOwnerState,
  restartOwnerState,
  restartProgressLine,
  type OwnerState,
} from "./owner-waiting";
import {
  healthCardAnchorProps,
  useOnHealthCardReveal,
  type HealthCard,
  type HealthCardHost,
} from "./health-cards";
import {
  byTarget,
  byTargetAndOperation,
  instructionRequestIsStale,
  isSupersededFailure,
  latestRestart,
  recordsNeedingReview,
  withDismissals,
} from "./failure-review";
import type { HealthDismissalQueue } from "@getpaseo/protocol/health-dismissals";
import {
  sessionHostActionDisabledReason,
  sessionHostFailureResolved,
  sessionHostOperationTitle,
  sessionHostPlanLines,
  sessionHostRequestDisabledReason,
  sessionHostRestartWarning,
  sessionHostReviewSummary,
  sessionHostStatusLines,
  sessionHostUpgradeHolderLines,
  sessionHostUpgradeHolders,
  type SessionHostAction,
  type SessionHostOverview,
} from "./session-host-review";
import { ActionFooter } from "@/components/ui/action-footer";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
} from "react";
import { Pressable, Text, View } from "react-native";
import { CircleDot, Copy, TriangleAlert } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { isWeb } from "@/constants/platform";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { usePathname, useRouter } from "expo-router";
import { SettingsSection } from "@/components/settings/headings/settings-section";
import { settingsStyles } from "@/styles/settings";
import { groupHoverStyle, hoverGroup } from "@/styles/hover";
import { StatusBadge, type StatusBadgeVariant } from "@/components/ui/status-badge";

import { confirmDialog } from "@/utils/confirm-dialog";
import { JoinedField } from "@/components/settings/joined-field";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { Alert } from "@/components/ui/alert";
import { useTranslation } from "react-i18next";

import { getHostRuntimeStore, useHostRegistryLoaded } from "@/runtime/host-runtime";
import { startPolling, type PollCadence } from "@/runtime/polling";
import { useSessionStore } from "@/stores/session-store";
import { useVortonTouch } from "@/vorton-touch";
import { CONTROL_HEIGHTS } from "@/components/ui/control-geometry";
import {
  getBootstrapPanel,
  BootstrapHistory,
  BootstrapReview,
  CoordinatorRecoveryHistory,
  HistoryGroup,
  useCoordinatorHistoryCount,
  useCoordinatorUnavailable,
  getPreclaimRecoveryPanel,
  getClaimedRecoveryPanel,
  ClaimedRecoveryReview,
  PreclaimRecoveryReview,
} from "./bootstrap-panel";
import { installationHasDev, readExecutionInstallation } from "./policy";
import { isDemoSession } from "@/demo/mode";
import { InstallationClient, requestInstallationOwner, hasInstallationConnections } from "./client";
import { SafetySnapshotsCard } from "./safety-snapshots";
import { CoordinatorFollowCard, InstallationUpgradeCard } from "./installation-upgrade-card";
import { InstallationChangesCard } from "./installation-change-card";
import { SourceUpgradesCard } from "./source-upgrades-card";
import { CoordinatorSettingsCard } from "./coordinator-settings-card";
import {
  InstallationPanelModel,
  restartOwnerDetail,
  restartRequestSummary,
  restartForceDeadline,
  restartBlockingReason,
  restartRepairGuidance,
  restartActionDisabledReason,
  supervisorRepairNeedsImmediateApproval,
  passwordCopyCommand,
} from "./panel-model";
import { copyToClipboard } from "@/utils/copy-to-clipboard";
import type {
  MaintenanceService,
  ProfileSharingStatus,
  RestartJob,
} from "@getpaseo/protocol/execution-installation";
import { restartOperationView } from "./restart-operations";

let panelModel: InstallationPanelModel | null = null;
// The owner client behind the panel model, shared with owner cards outside the panel.
let panelClient: InstallationClient | null = null;
function getInstallationPanel(registryLoaded: boolean): InstallationPanelModel | null {
  const installation = readExecutionInstallation();
  if (!installation) return null;
  const runtime = getHostRuntimeStore();
  if (!registryLoaded) return null;
  if (!panelModel) {
    panelClient = new InstallationClient(installation, {
      request: requestInstallationOwner,
      register: runtime,
    });
    panelModel = new InstallationPanelModel(panelClient, {
      // Demo hosts connect in process, so the simulated installation never needs its
      // connections registered; otherwise every cold load would be sent to /welcome.
      connectionsRegistered:
        isDemoSession() || hasInstallationConnections(installation, runtime.getHosts()),
      openRequested:
        typeof window !== "undefined" &&
        new URL(window.location.href).searchParams.get("installation") === "1",
      deferAdminQueries: true,
    });
  }
  return panelModel;
}

const noSubscription = () => () => {};
const lockedState = () => false;

/** The installation owner client while controls are unlocked, otherwise null. */
export function useInstallationOwnerClient(): InstallationClient | null {
  const model = getInstallationPanel(useHostRegistryLoaded());
  const unlocked = useSyncExternalStore(
    model?.subscribe ?? noSubscription,
    model ? () => model.getState().unlocked : lockedState,
    model ? () => model.getState().unlocked : lockedState,
  );
  return model && unlocked ? panelClient : null;
}

/** Observe the existing app-wide session; every unlock affordance uses this model. */
export function useInstallationOwnerAccess() {
  return usePanelOwnerAccess({
    model: getInstallationPanel(useHostRegistryLoaded()),
    installationPresent: readExecutionInstallation() !== null,
  });
}

/** Loopback installations are reached without Tailscale. */
function installationIsLocal(): boolean {
  const origin = readExecutionInstallation()?.origin;
  if (!origin) return false;
  return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname);
}

export function InstallationWelcome({ wide = false }: { wide?: boolean }) {
  const model = getInstallationPanel(useHostRegistryLoaded());
  return model ? <InstallationWelcomeForm model={model} wide={wide} /> : null;
}

function InstallationWelcomeForm({
  model,
  wide,
}: {
  model: InstallationPanelModel;
  wide: boolean;
}) {
  // The model outlives this dialog; dismissed password drafts must not.
  useEffect(() => () => model.clearPasswordDraft(), [model]);
  const state = useSyncExternalStore(model.subscribe, model.getState, model.getState);
  const setPassword = useCallback((value: string) => model.setPassword(value), [model]);
  const connect = useCallback(() => {
    if (model.getState().password.trim()) void model.unlock();
  }, [model]);
  if (!state.initialized) {
    return <Text style={styles.text}>Checking owner access...</Text>;
  }
  if (state.unlocked) {
    return (
      <Text accessibilityLiveRegion="polite" style={styles.text}>
        {installationIsLocal()
          ? "Signed in. Connecting to your environments."
          : "Signed in. Connecting to your environments. Keep Tailscale connected on this device."}
      </Text>
    );
  }
  return (
    <View
      style={[styles.welcomeForm, wide && styles.welcomeFormWide]}
      testID="installation-welcome"
    >
      <View style={styles.welcomeSignIn}>
        <Field label="Owner password">
          <FormTextInput
            size="md"
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="current-password"
            textContentType="password"
            initialValue=""
            onChangeText={setPassword}
            onSubmitEditing={connect}
            returnKeyType="go"
            editable={!state.busy}
            accessibilityLabel="Owner password"
            testID="installation-password"
          />
        </Field>
        {state.error ? (
          <Text accessibilityRole="alert" style={styles.error}>
            {state.error}
          </Text>
        ) : null}
        <Button
          size="md"
          disabled={state.busy || !state.password.trim()}
          onPress={connect}
          testID="installation-unlock"
        >
          {state.busy ? "Connecting..." : "Connect"}
        </Button>
      </View>
      {state.passwordFile ? (
        <PasswordFileHint passwordFile={state.passwordFile} wide={wide} />
      ) : null}
    </View>
  );
}

const PasswordCopyIcon = withUnistyles(Copy, (theme) => ({ color: theme.colors.foreground }));

// The coordinator reports the path only when the file exists. The command runs
// on the Host; the password itself never passes through this page.
export function PasswordFileHint({ passwordFile, wide }: { passwordFile: string; wide: boolean }) {
  const command = passwordCopyCommand(passwordFile);
  const toast = useToast();
  const copy = useCallback(async () => {
    try {
      await copyToClipboard(command);
      toast.show("Command copied", {
        variant: "success",
        testID: "installation-command-copied",
      });
    } catch {
      toast.error("Could not copy. Select the command and copy it manually.");
    }
  }, [command, toast]);
  return (
    <View
      style={[styles.passwordHelp, wide && styles.passwordHelpWide]}
      testID="installation-password-hint"
    >
      <Text style={styles.passwordHelpTitle}>Find your password</Text>
      <Text style={styles.passwordHelpText}>
        Run this command in Terminal on the computer hosting Vorteo. Then paste it into the owner
        password field.
      </Text>
      <View style={styles.passwordCommandHover}>
        <Pressable
          style={styles.passwordCommand}
          accessibilityRole="button"
          accessibilityLabel="Copy command"
          onPress={copy}
          testID="installation-password-copy-command"
        >
          <Text
            selectable
            style={styles.passwordCommandText}
            testID="installation-password-command"
          >
            {command}
          </Text>
          <View style={[styles.passwordCopy, styles.passwordCopyHighlighted]} pointerEvents="none">
            <PasswordCopyIcon size={18} />
          </View>
        </Pressable>
      </View>
    </View>
  );
}

export function InstallationControls({ requestId = null }: { requestId?: string | null }) {
  const registryLoaded = useHostRegistryLoaded();
  const model = getInstallationPanel(registryLoaded);
  if (!model) return null;
  return <InstallationPanel model={model} requestId={requestId} />;
}

/** An approved restart can finish while the owner watches without input; keep its pace. */
function installationCadence(model: InstallationPanelModel): PollCadence {
  const restarting = model
    .getState()
    .jobs.some((job) => job.status === "approved" || job.status === "running");
  return { activeMs: 5000, idleMs: restarting ? 5000 : 60_000 };
}

// Session restoration stays app-wide. New devices sign in on the welcome page;
// incoming restart requests never interrupt another screen or open a dialog.
export function InstallationSessionHost() {
  const registryLoaded = useHostRegistryLoaded();
  const model = getInstallationPanel(registryLoaded);
  return model ? <InstallationSession model={model} /> : null;
}

function InstallationSession({ model }: { model: InstallationPanelModel }) {
  const state = useSyncExternalStore(model.subscribe, model.getState, model.getState);
  const [labUnlockOpen, setLabUnlockOpen] = useState(false);
  const openLabUnlock = useCallback(() => setLabUnlockOpen(true), []);
  const closeLabUnlock = useCallback(() => setLabUnlockOpen(false), []);
  const router = useRouter();
  const pathname = usePathname();
  const inSettings = pathname === "/settings" || pathname.startsWith("/settings/");
  useEffect(() => {
    if (!inSettings) return;
    return model.retainAdminQueries();
  }, [inSettings, model]);
  useEffect(() => {
    // Maintenance progress reads the model from this light registry, not the panel (#720).
    const installation = readExecutionInstallation();
    const servers: Partial<Record<"host" | "dev", string>> = {};
    for (const environment of installation?.environments ?? []) {
      servers[environment.kind === "host" ? "host" : "dev"] = environment.serverId;
    }
    publishMaintenanceSource({ model, servers });
    void model.initialize();
    void getBootstrapPanel()?.refresh();
    void getPreclaimRecoveryPanel()?.refresh();
    void getClaimedRecoveryPanel()?.refresh();
    return startPolling(
      () => {
        void model.pollRefresh();
        void getBootstrapPanel()?.refresh(true);
        void getPreclaimRecoveryPanel()?.refresh(true);
        void getClaimedRecoveryPanel()?.refresh(true);
      },
      () => installationCadence(model),
    );
  }, [model]);
  useEffect(() => {
    if (!state.initialized || state.busy || !state.visible) return;
    model.close();
    if (!inSettings) router.replace(state.unlocked ? "/settings/general" : "/welcome");
  }, [inSettings, model, router, state.busy, state.initialized, state.visible, state.unlocked]);
  const isLab = state.liveDev?.mode === "live" || state.liveDevFallbackMode === "live";
  const showLabStatus =
    !isDemoSession() && isLab && (state.unlocked || (state.initialized && !state.visible));
  const installation = readExecutionInstallation();
  const httpsOrigin =
    installation?.origin.startsWith("https://") === true ? installation.origin : null;
  return showLabStatus ? (
    <>
      <LabPageStatus
        ready={state.liveDev?.server.state === "ready"}
        locked={!state.unlocked}
        serverState={state.liveDev?.server.state ?? null}
        serverDetail={state.liveDev?.server.detail ?? null}
        httpsOrigin={httpsOrigin}
        onUnlock={openLabUnlock}
      />
      <OwnerUnlockDialog visible={labUnlockOpen} onClose={closeLabUnlock} />
    </>
  ) : null;
}

/** A restart's badge; a failure the owner dismissed reads Dismissed in history. */
function restartBadge(job: RestartJob, historical: boolean, dismissed: boolean) {
  return dismissed
    ? { label: DISMISSED_BADGE, variant: "muted" as const }
    : restartStatus(job, historical);
}

/** Dismiss for the failed restart that still counts on System Health. */
function RestartDismiss({
  job,
  model,
  busy,
  dismissible,
}: {
  job: RestartJob;
  model: InstallationPanelModel;
  busy: boolean;
  dismissible: boolean;
}) {
  if (!dismissible) return null;
  return (
    <DismissFailureButton
      model={model}
      busy={busy}
      queue="restart"
      id={job.id}
      noun="restart request"
    />
  );
}

function restartStatus(job: RestartJob, historical = false) {
  if (job.delegatedTo && !historical)
    return { label: `Being handled by ${job.delegatedTo}`, variant: "muted" as const };
  if (job.status === "pending") {
    if (historical) return { label: "Superseded", variant: "muted" as const };
    const batchStatus = job.sourceBatch?.status;
    if (batchStatus && batchStatus !== "ready") {
      const labels = {
        preparing: "Combining source",
        waiting: "Next batch",
        conflict: "Source repair needed",
      };
      return { label: labels[batchStatus], variant: "warning" as const };
    }
    if (job.delegationOverdue)
      return { label: "Waiting longer than expected", variant: "warning" as const };
    return { label: "Approval needed", variant: "warning" as const };
  }
  // The hold outlasted its deadline: the owner must restart now or cancel.
  if (job.status === "approved" && job.holdDeadlineExceeded)
    return { label: "Your decision needed", variant: "warning" as const };
  let approvedLabel = "Approved";
  if (job.whenIdle) approvedLabel = "Queued until idle";
  if (job.finishCurrentTurns) approvedLabel = "Finishing current turns";
  const labels = {
    approved: approvedLabel,
    running: job.update || job.sourceBatch ? "Updating" : "Restarting",
    succeeded: job.update || job.sourceBatch ? "Updated" : "Restarted",
    failed: "Failed",
    rejected: "Rejected",
  };
  let variant: StatusBadgeVariant = "muted";
  if (job.status === "succeeded") variant = "success";
  if (job.status === "failed") variant = "error";
  return { label: labels[job.status], variant };
}

function CoordinatorMaintenanceReviews() {
  const bootstrap = getBootstrapPanel();
  const recovery = getPreclaimRecoveryPanel();
  const claimedRecovery = getClaimedRecoveryPanel();
  return (
    <View {...healthCardAnchorProps("host", "coordinator")}>
      <MaintenanceProvisioning />
      <ClaimedRepairProvisioning />
      {claimedRecovery ? <ClaimedRecoveryReview model={claimedRecovery} /> : null}
      {recovery ? <PreclaimRecoveryReview model={recovery} /> : null}
      {bootstrap ? <BootstrapReview model={bootstrap} /> : null}
    </View>
  );
}

/**
 * A collapsed section of Host or Dev Details for what does not wait on the owner (#656). Its
 * header gives a count or a one-line summary in plain text, never an attention colour. It opens
 * for a Health Fix aimed at a card inside it, and when `open` says something inside waits.
 */
function SystemSection({
  title,
  count,
  summary,
  open: forced = false,
  revealHost,
  revealCards = NO_CARDS,
  testID,
  children,
}: {
  title: string;
  count?: number;
  summary?: string | null;
  open?: boolean;
  revealHost?: HealthCardHost;
  revealCards?: readonly HealthCard[];
  testID: string;
  children: ReactNode;
}) {
  const size = useVortonTouch() ? "md" : "sm";
  const [open, setOpen] = useState(forced);
  useEffect(() => {
    if (forced) setOpen(true);
  }, [forced]);
  const toggle = useCallback(() => setOpen((value) => !value), []);
  const reveal = useCallback(
    (card: HealthCard) => {
      if (revealCards.includes(card)) setOpen(true);
    },
    [revealCards],
  );
  useOnHealthCardReveal(revealHost ?? "host", reveal);
  return (
    <View style={[styles.cardBody, settingsStyles.rowBorder]} testID={testID}>
      <View style={styles.requestHeader}>
        <Button
          variant="ghost"
          size={size}
          onPress={toggle}
          {...disclosureProps(open)}
          testID={`${testID}-toggle`}
        >
          {count === undefined ? title : `${title} (${count})`}
        </Button>
      </View>
      {summary ? <Text style={styles.text}>{summary}</Text> : null}
      {open ? <SettingsExpansion testID={`${testID}-content`}>{children}</SettingsExpansion> : null}
    </View>
  );
}
const NO_CARDS: readonly HealthCard[] = [];

/** A restart that does not wait on the owner, in one plain line, or null to use its status. */
function quietLine(job: RestartJob): string | null {
  if (job.delegatedTo) return `Being handled by ${job.delegatedTo}`;
  return restartProgressLine(job);
}

/**
 * A restart that does not wait on the owner: its status in one plain line, with the requester's
 * reason behind a disclosure and no approval controls.
 */
function QuietRestart({ job }: { job: RestartJob }) {
  const size = useVortonTouch() ? "md" : "sm";
  const [reasonShown, setReasonShown] = useState(false);
  const toggle = useCallback(() => setReasonShown((value) => !value), []);
  const status = restartStatus(job);
  const line = quietLine(job) ?? status.label;
  return (
    <View style={styles.historyItem} testID={`restart-quiet-${job.id}`}>
      <View style={styles.requestHeader}>
        <Text style={settingsStyles.rowTitle}>{restartTargetLabel(job)}</Text>
        <StatusBadge label={status.label} variant="muted" />
      </View>
      <Text style={styles.text}>{line}</Text>
      <Button variant="ghost" size={size} onPress={toggle} {...disclosureProps(reasonShown)}>
        Show reason
      </Button>
      {reasonShown ? (
        <Text selectable style={styles.text}>
          {restartRequestSummary(job)}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * One history for everything finished: restarts and updates, coordinator
 * updates and coordinator recoveries. Only active work stays above it.
 */
function InstallationHistory({
  anchorHost,
  anchored,
  dismissal,
  history,
  model,
  busy,
  requestId,
  visible,
  onToggle,
  controlSize,
  state,
  serviceDismissal,
}: {
  anchorHost: HealthCardHost;
  /** A failed restart's Fix lands here when no restart is active. */
  anchored: boolean;
  dismissal: RestartDismissal | null;
  history: RestartJob[];
  model: InstallationPanelModel;
  busy: boolean;
  requestId: string | null;
  visible: boolean;
  onToggle: () => void;
  controlSize: "sm" | "md";
  /** For finished requests from the other maintenance queues, under their own heading. */
  state: PanelState;
  serviceDismissal: HealthDismissalControls | null;
}) {
  const extraCount = otherHistoryCount(state, anchorHost, serviceDismissal);
  const receipts = useAgentActionReceipts(useInstallationOwnerClient()).data ?? [];
  const historyCount = history.length + receipts.length + useCoordinatorHistoryCount() + extraCount;
  const bootstrapModel = getBootstrapPanel();
  return (
    <View
      testID="restart-history"
      style={[styles.cardBody, settingsStyles.rowBorder]}
      {...(anchored ? healthCardAnchorProps(anchorHost, "restarts") : null)}
    >
      <View style={styles.requestHeader}>
        <Button
          variant="ghost"
          size={controlSize}
          onPress={onToggle}
          {...disclosureProps(visible)}
          testID="restart-history-toggle"
          disabled={!historyCount}
        >
          {visible ? "Hide history" : `History (${historyCount})`}
        </Button>
      </View>
      {visible ? (
        <SettingsExpansion testID="restart-history-content">
          {history.length ? (
            <HistoryGroup title="Restarts and updates">
              {history.slice(0, 20).map((job) => (
                <RestartRequest
                  key={`${job.id}:${job.revision}`}
                  job={job}
                  model={model}
                  busy={busy}
                  historical
                  linked={job.id === requestId}
                  dismissible={dismissal?.dismissibleId === job.id}
                  dismissed={
                    job.status === "failed" && Boolean(dismissal?.dismissedIds.has(job.id))
                  }
                />
              ))}
            </HistoryGroup>
          ) : null}
          {extraCount ? (
            <HistoryGroup title="Maintenance requests">
              <OtherHistory
                model={model}
                state={state}
                target={anchorHost}
                serviceDismissal={serviceDismissal}
              />
            </HistoryGroup>
          ) : null}
          {bootstrapModel ? <BootstrapHistory model={bootstrapModel} /> : null}
          <CoordinatorRecoveryHistory />
          <AgentActionHistory receipts={receipts} />
        </SettingsExpansion>
      ) : null}
    </View>
  );
}

const AGENT_ACTION_OUTCOME: Record<AgentActionReceipt["outcome"], string> = {
  started: "is running",
  succeeded: "ran",
  failed: "tried",
  interrupted: "was interrupted while running",
};

/** Actions Host agents ran at once under the full maintenance grant, such as snapshots. */
function AgentActionHistory({ receipts }: { receipts: AgentActionReceipt[] }) {
  if (!receipts.length) return null;
  return (
    <HistoryGroup title="Agent actions" testID="agent-action-history">
      {receipts.slice(0, 20).map((receipt) => (
        <Text key={receipt.id} style={styles.text}>
          {new Date(receipt.at).toLocaleString()}: {receipt.requester ?? "A Host agent"}{" "}
          {AGENT_ACTION_OUTCOME[receipt.outcome]} {receipt.action}. {receipt.detail}
        </Text>
      ))}
    </HistoryGroup>
  );
}

function InstallationPanel({ model }: { model: InstallationPanelModel; requestId: string | null }) {
  useEffect(() => model.retainAdminQueries(), [model]);
  return (
    <SettingsSection title="Installation" testID="installation-panel">
      <View style={settingsStyles.card} testID="installation-card">
        <InstallationOwnerAccess />
      </View>
    </SettingsSection>
  );
}

/** System adapters share the installation session and its retained polling snapshot. */
export function useInstallationSystemModel(): InstallationPanelModel | null {
  return getInstallationPanel(useHostRegistryLoaded());
}
export function InstallationSystemDetails({
  target,
  requestId = null,
}: {
  target: "host" | "container-daemon";
  requestId?: string | null;
}) {
  const model = useInstallationSystemModel();
  return model ? (
    <InstallationSystemDetailsBody model={model} target={target} requestId={requestId} />
  ) : null;
}
export function InstallationSystemAdvanced() {
  const model = useInstallationSystemModel();
  return model ? <InstallationSystemAdvancedBody model={model} /> : null;
}
function InstallationSystemAdvancedBody({ model }: { model: InstallationPanelModel }) {
  useEffect(() => model.retainAdminQueries(), [model]);
  const state = useSyncExternalStore(model.subscribe, model.getState, model.getState);
  return state.unlocked ? (
    <SettingsSection title="Automation and domain" testID="installation-system-more">
      <View style={settingsStyles.card}>
        <DaemonAutomationControl model={model} state={state} />
        <CustomDomainCard model={model} state={state} />
      </View>
    </SettingsSection>
  ) : null;
}

const NO_PANEL_SUBSCRIPTION = () => () => {};
const NO_PANEL_STATE = () => null;

/** Whether this installation is a Lab, which serves its live checkout. Readable while locked. */
export function useIsLabInstallation(): boolean {
  const model = useInstallationSystemModel();
  const state = useSyncExternalStore(
    model?.subscribe ?? NO_PANEL_SUBSCRIPTION,
    model?.getState ?? NO_PANEL_STATE,
    model?.getState ?? NO_PANEL_STATE,
  );
  return state?.liveDev?.mode === "live" || state?.liveDevFallbackMode === "live";
}

/** What the Lab is serving and from where, on the Development page. */
export function InstallationLiveDevelopment() {
  const model = useInstallationSystemModel();
  return model ? <InstallationLiveDevelopmentBody model={model} /> : null;
}
function InstallationLiveDevelopmentBody({ model }: { model: InstallationPanelModel }) {
  useEffect(() => model.retainAdminQueries(), [model]);
  const state = useSyncExternalStore(model.subscribe, model.getState, model.getState);
  return state.unlocked && state.liveDev ? (
    <SettingsSection title="Live development" testID="installation-live-development">
      <View style={settingsStyles.card}>
        <DeliveryModeCard state={state} />
      </View>
    </SettingsSection>
  ) : null;
}

function InstallationActionStatus({
  model,
  state,
  target,
}: {
  model: InstallationPanelModel;
  state: ReturnType<InstallationPanelModel["getState"]>;
  target: "host" | "container-daemon";
}) {
  const { t } = useTranslation();
  const controlSize = useVortonTouch() ? "md" : "sm";
  const dismiss = useCallback(() => model.dismissHelperError(), [model]);
  // Helper, monitor and broker controls belong to Host even when Dev details are mounted.
  const helperError = target === "host" ? state.helperError : null;
  return (
    <>
      <SettingsStatusLine message={state.error} />
      {helperError ? (
        <Alert variant="error" description={helperError.split(/\r\n|\r|\n/, 1)[0]}>
          <Button variant="ghost" size={controlSize} onPress={dismiss}>
            {t("common.actions.dismiss")}
          </Button>
        </Alert>
      ) : null}
    </>
  );
}

interface RestartDismissal {
  /** The failed restart that is the latest for this environment and still counts. */
  dismissibleId: string | null;
  dismissedIds: ReadonlySet<string>;
}

/**
 * A failed restart counts on System Health while it is the latest for its environment, so that
 * one offers Dismiss. `state.jobs` already holds only this environment's restarts.
 */
function useRestartDismissal(
  state: ReturnType<InstallationPanelModel["getState"]>,
): RestartDismissal | null {
  const dismissals = state.healthDismissals;
  const jobs = state.jobs;
  return useMemo(() => {
    if (!dismissals) return null;
    const dismissedIds = new Set(
      dismissals.dismissals.filter((entry) => entry.queue === "restart").map((entry) => entry.id),
    );
    const latest = latestRestart(jobs);
    const dismissibleId =
      latest?.status === "failed" && !dismissedIds.has(latest.id) ? latest.id : null;
    return { dismissibleId, dismissedIds };
  }, [dismissals, jobs]);
}

/** Dismiss for failed service maintenance requests that still count on System Health. */
function useServiceDismissal(
  model: InstallationPanelModel,
  state: ReturnType<InstallationPanelModel["getState"]>,
): HealthDismissalControls | null {
  const dismissals = state.healthDismissals;
  const jobs = state.serviceQueue?.jobs;
  const onDismiss = useCallback(
    (job: { id: string }) => void model.dismissHealthFailure("maintenance-service", job.id),
    [model],
  );
  return useMemo(() => {
    if (!dismissals || !jobs) return null;
    const records = withDismissals(jobs, dismissals, "maintenance-service");
    return {
      counted: new Set(recordsNeedingReview(records, byTarget).map((job) => job.id)),
      dismissed: new Set(records.filter((job) => job.acknowledgedAt).map((job) => job.id)),
      onDismiss,
    };
  }, [dismissals, jobs, onDismiss]);
}

/** A failed restart's Fix lands in History, which has to be open to show it. */
function useRevealRestartHistory(
  target: HealthCardHost,
  restartsInHistory: boolean,
  show: (visible: boolean) => void,
) {
  const reveal = useCallback(
    (card: HealthCard) => {
      if (card === "restarts" && restartsInHistory) show(true);
    },
    [restartsInHistory, show],
  );
  useOnHealthCardReveal(target, reveal);
}

type PanelState = ReturnType<InstallationPanelModel["getState"]>;

/**
 * This environment's restarts by whether they wait on the owner. A pending request that a newer
 * one replaced is history; a failed one counts while it is the latest for the environment and
 * the owner has not dismissed it, and then it waits.
 */
function groupRestarts(state: PanelState, dismissal: RestartDismissal | null) {
  const pendingIds = new Set(state.pendingJobs.map((job) => job.id));
  const latest = latestRestart(state.jobs);
  const countedFailedId =
    latest?.status === "failed" && !dismissal?.dismissedIds.has(latest.id) ? latest.id : null;
  const decided = new Set(state.decidedIds);
  const stateOf = (job: RestartJob): OwnerState =>
    job.status === "pending" && !pendingIds.has(job.id)
      ? "history"
      : restartOwnerState(job, job.id === countedFailedId);
  const pick = (only: ShownState) =>
    state.jobs.filter((job) => inShown(stateOf(job), decided.has(job.id), only)).toReversed();
  return {
    decidedRestarts: pick("decided"),
    waitingRestarts: pick("waiting"),
    progressRestarts: pick("in-progress"),
    history: pick("history"),
  };
}

/** The service maintenance queue with only the records in one owner state, or null if none. */
function serviceQueueSlice(
  status: PanelState["serviceQueue"],
  only: OwnerState,
  dismissal: HealthDismissalControls | null,
): PanelState["serviceQueue"] {
  if (!status) return only === "waiting" ? status : null;
  const counted = dismissal?.counted ?? countedIds(status.jobs);
  const jobs = status.jobs.filter((job) => jobOwnerState(job, counted.has(job.id)) === only);
  // The waiting slice keeps an unavailable queue's notice even with nothing listed.
  if (!jobs.length && (only !== "waiting" || status.available)) return null;
  return { ...status, jobs };
}

/** Everything in Host or Dev Details that waits on the owner, open with its one action. */
function WaitingItems({
  model,
  state,
  target,
  restarts,
  decidedRestarts,
  requestId,
  restartDismissal,
  serviceDismissal,
}: {
  model: InstallationPanelModel;
  state: PanelState;
  target: HealthCardHost;
  restarts: RestartJob[];
  /** Restarts the owner decided in this visit, shown as one line until it ends. */
  decidedRestarts: RestartJob[];
  requestId: string | null;
  restartDismissal: RestartDismissal | null;
  serviceDismissal: HealthDismissalControls | null;
}) {
  return (
    <>
      <View {...healthCardAnchorProps(target, "services")}>
        <MaintenanceServiceQueue
          status={serviceQueueSlice(state.serviceQueue, "waiting", serviceDismissal)}
          error={state.serviceQueueError}
          refreshing={state.serviceQueueRefreshing}
          busy={state.busy}
          onRefresh={model.refreshServiceQueue}
          onCancel={model.cancelMaintenanceService}
          dismissal={serviceDismissal}
        />
      </View>
      {target === "host" ? (
        <InstallationServiceRequests model={model} state={state} only="waiting" />
      ) : null}
      {restarts.length ? (
        <View {...healthCardAnchorProps(target, "restarts")}>
          {restarts.map((job) => (
            <RestartRequest
              key={job.id}
              job={job}
              model={model}
              busy={state.busy}
              showActions={false}
              linked={job.id === requestId}
              dismissible={restartDismissal?.dismissibleId === job.id}
            />
          ))}
        </View>
      ) : null}
      {decidedRestarts.map((job) => (
        <DecidedLine
          key={job.id}
          label={restartTargetLabel(job)}
          job={job}
          detail={restartOwnerDetail(job)}
          status={restartStatus(job).label}
        />
      ))}
    </>
  );
}

/** Finished requests from the maintenance queues, for the History section. */
function OtherHistory({
  model,
  state,
  target,
  serviceDismissal,
}: {
  model: InstallationPanelModel;
  state: PanelState;
  target: HealthCardHost;
  serviceDismissal: HealthDismissalControls | null;
}) {
  return (
    <>
      <MaintenanceServiceQueue
        status={serviceQueueSlice(state.serviceQueue, "history", serviceDismissal)}
        error={null}
        refreshing={false}
        busy={state.busy}
        onRefresh={model.refreshServiceQueue}
        onCancel={model.cancelMaintenanceService}
        dismissal={serviceDismissal}
      />
      {target === "host" ? (
        <InstallationServiceRequests model={model} state={state} only="history" />
      ) : null}
    </>
  );
}

function otherHistoryCount(
  state: PanelState,
  target: HealthCardHost,
  serviceDismissal: HealthDismissalControls | null,
): number {
  const services = serviceQueueSlice(state.serviceQueue, "history", serviceDismissal);
  return (
    (services?.jobs.length ?? 0) + (target === "host" ? serviceRecordCount(state, "history") : 0)
  );
}

/** Requests the installation or an agent is carrying out; nothing here needs the owner. */
function InProgressSection({
  model,
  state,
  target,
  restarts,
  serviceDismissal,
}: {
  model: InstallationPanelModel;
  state: PanelState;
  target: HealthCardHost;
  restarts: RestartJob[];
  serviceDismissal: HealthDismissalControls | null;
}) {
  const services = serviceQueueSlice(state.serviceQueue, "in-progress", serviceDismissal);
  const count =
    restarts.length +
    (services?.jobs.length ?? 0) +
    (target === "host" ? serviceRecordCount(state, "in-progress") : 0);
  if (!count) return null;
  const summary = restarts[0] ? quietLine(restarts[0]) : null;
  return (
    <SystemSection
      title="In progress"
      count={count}
      summary={summary}
      testID={`system-in-progress-${target}`}
    >
      {restarts.map((job) => (
        <QuietRestart key={job.id} job={job} />
      ))}
      <MaintenanceServiceQueue
        status={services}
        error={null}
        refreshing={false}
        busy={state.busy}
        onRefresh={model.refreshServiceQueue}
        onCancel={model.cancelMaintenanceService}
        dismissal={serviceDismissal}
      />
      {target === "host" ? (
        <InstallationServiceRequests model={model} state={state} only="in-progress" />
      ) : null}
    </SystemSection>
  );
}

/** Unattended maintenance and the recovery bookmark; open only when something there waits. */
function MaintenanceSection({
  model,
  state,
  target,
}: {
  model: InstallationPanelModel;
  state: PanelState;
  target: HealthCardHost;
}) {
  const coordinatorUnavailable = useCoordinatorUnavailable() && target === "host";
  const headline = state.enrollmentStatus ? maintenanceHeadline(state.enrollmentStatus) : null;
  // A blocked service or a recovery to reconcile waits on the owner.
  const waiting = headline?.variant === "error";
  const summary = coordinatorUnavailable
    ? "Coordinator maintenance is unavailable"
    : maintenanceSummary(headline?.label ?? null);
  return (
    <SystemSection
      title="Maintenance"
      summary={summary}
      open={waiting}
      revealHost={target}
      revealCards={DASHBOARD_CARDS}
      testID={`system-maintenance-${target}`}
    >
      {coordinatorUnavailable ? (
        <Text style={styles.text}>
          Coordinator maintenance is unavailable on this installation, and the reason is not known
          yet. Restarts and updates still work and ask for your approval as usual.
        </Text>
      ) : null}
      <View {...healthCardAnchorProps(target, "dashboard")}>
        <MaintenanceDashboard
          status={state.enrollmentStatus}
          error={state.enrollmentError}
          refreshing={state.enrollmentRefreshing}
          onRefresh={model.refreshEnrollmentStatus}
        >
          <RecoveryBookmark
            status={state.recoveryAccess}
            error={state.recoveryAccessError}
            refreshing={state.recoveryAccessRefreshing}
            onRefresh={model.refreshRecoveryAccess}
          />
        </MaintenanceDashboard>
      </View>
    </SystemSection>
  );
}
const DASHBOARD_CARDS: readonly HealthCard[] = ["dashboard"];

/** The Maintenance header's one line, in plain words for an optional feature. */
function maintenanceSummary(label: string | null): string | null {
  if (label === "Ready") return "Unattended maintenance is ready";
  if (label === "Not activated") return "Unattended maintenance is off";
  return label;
}

function InstallationSystemDetailsBody({
  model,
  requestId,
  target,
}: {
  model: InstallationPanelModel;
  requestId: string | null;
  target: "host" | "container-daemon";
}) {
  useEffect(() => model.retainAdminQueries(), [model]);
  const controlSize = useVortonTouch() ? "md" : "sm";
  const snapshot = useSyncExternalStore(model.subscribe, model.getState, model.getState);
  const state = useMemo(
    () => ({
      ...snapshot,
      jobs: snapshot.jobs.filter((job) => job.target === target),
      pendingJobs: snapshot.pendingJobs.filter((job) => job.target === target),
    }),
    [snapshot, target],
  );
  const [historyVisible, setHistoryVisible] = useState(false);
  const [sharingVisible, setSharingVisible] = useState(false);
  const restartDismissal = useRestartDismissal(state);
  const { decidedRestarts, waitingRestarts, progressRestarts, history } = groupRestarts(
    state,
    restartDismissal,
  );
  const selectedHistory = history.find((job) => job.id === requestId);
  const selectedHistoryId = selectedHistory?.id;
  const visibleHistory = selectedHistory
    ? [selectedHistory, ...history.filter((job) => job.id !== selectedHistory.id)]
    : history;
  useEffect(() => {
    if (selectedHistoryId) setHistoryVisible(true);
  }, [selectedHistoryId]);
  const restartsInHistory = waitingRestarts.length === 0;
  const serviceDismissal = useServiceDismissal(model, state);
  useRevealRestartHistory(target, restartsInHistory, setHistoryVisible);
  const missingRequest =
    requestId &&
    state.lastUpdatedAt &&
    ![...state.jobs, ...state.helperJobs, ...state.monitorJobs, ...state.brokerJobs].some(
      (job) => job.id === requestId,
    );
  const conflicts = Object.values(state.profileSharing?.sources ?? {}).some(
    (source) => source.error || source.conflicts.length,
  );
  const toggleHistory = useCallback(() => setHistoryVisible((value) => !value), []);
  const toggleSharing = useCallback(() => setSharingVisible((value) => !value), []);
  // Profile sharing synchronizes Host and Dev; a Host-only installation has nothing to share.
  const hasDev = installationHasDev(readExecutionInstallation());
  let sharingLabel = state.profileSharing ? "Synchronized" : "Unavailable";
  let sharingVariant: StatusBadgeVariant = state.profileSharing ? "success" : "muted";
  if (conflicts) {
    sharingLabel = "Needs attention";
    sharingVariant = "warning";
  }
  return (
    <View testID={`system-installation-details-${target}`}>
      <View style={settingsStyles.card} testID="installation-card">
        <InstallationActionStatus model={model} state={state} target={target} />
        {target === "host" ? <CoordinatorMaintenanceReviews /> : null}
        {state.unlocked ? (
          <>
            {/* Waiting on the owner: open, each with its one action (#656). */}
            <WaitingItems
              model={model}
              state={state}
              target={target}
              restarts={waitingRestarts}
              decidedRestarts={decidedRestarts}
              requestId={requestId}
              restartDismissal={restartDismissal}
              serviceDismissal={serviceDismissal}
            />
            {missingRequest ? (
              <Text style={[styles.textInset, styles.text]}>
                This restart request is no longer available.
              </Text>
            ) : null}
            {target === "host" ? (
              <>
                <InstallationUpgradeCard client={panelClient} />
                <SafetySnapshotsCard client={panelClient} />
                <CoordinatorFollowCard client={panelClient} />
                <CoordinatorSettingsCard client={panelClient} />
                <InstallationChangesCard client={panelClient} />
                <SourceUpgradesCard client={panelClient} />
              </>
            ) : null}
            {hasDev && target === "host" ? (
              <View style={[styles.cardBody, settingsStyles.rowBorder]}>
                <View style={styles.requestHeader}>
                  <Button
                    variant="ghost"
                    size={controlSize}
                    onPress={toggleSharing}
                    {...disclosureProps(sharingVisible)}
                    testID="installation-sharing-toggle"
                  >
                    {sharingVisible ? "Hide profile sharing" : "Profile sharing"}
                  </Button>
                  <StatusBadge label={sharingLabel} variant={sharingVariant} />
                </View>
                {sharingVisible ? (
                  <SettingsExpansion testID="installation-sharing-content">
                    <ProfileSharingStatusView
                      status={state.profileSharing}
                      model={model}
                      busy={state.busy}
                    />
                  </SettingsExpansion>
                ) : null}
              </View>
            ) : null}
            <InProgressSection
              model={model}
              state={state}
              target={target}
              restarts={progressRestarts}
              serviceDismissal={serviceDismissal}
            />
            <MaintenanceSection model={model} state={state} target={target} />
            <InstallationHistory
              state={state}
              serviceDismissal={serviceDismissal}
              anchorHost={target}
              anchored={restartsInHistory}
              dismissal={restartDismissal}
              history={visibleHistory}
              model={model}
              busy={state.busy}
              requestId={requestId}
              visible={historyVisible}
              onToggle={toggleHistory}
              controlSize={controlSize}
            />
          </>
        ) : null}
      </View>
    </View>
  );
}

/**
 * The first record in a queue that still needs the owner, where its Health row's Fix lands.
 * With none, the Fix lands on the queue's first record instead.
 */
function firstNeedingReview<T extends { id: string; status: string; target?: string }>(
  jobs: readonly T[],
): string | undefined {
  return recordsNeedingReview(jobs, byTarget)[0]?.id ?? jobs[0]?.id;
}

/**
 * Where a record shows. "decided" lists, in addition, requests the owner decided during this
 * visit that no longer wait on them: one line each in the open area, so a tap on Approve
 * visibly did something (#656). Their full card, with any Cancel, stays in its section.
 */
type ShownState = OwnerState | "decided";

function inShown(base: OwnerState, decided: boolean, only: ShownState): boolean {
  return only === "decided" ? decided && base !== "waiting" : base === only;
}

/** Records that still count on System Health, after the owner's dismissals. */
function countedIds<T extends { id: string; status: string; target?: string }>(
  jobs: readonly T[],
): Set<string> {
  return new Set(recordsNeedingReview(jobs, byTarget).map((job) => job.id));
}

/** Each Host maintenance queue's records, split by whether they wait on the owner (#656). */
function classifyServiceRecords(state: ReturnType<InstallationPanelModel["getState"]>) {
  // The owner's dismissals apply before anything is counted, anchored or marked superseded.
  const dismissals = state.healthDismissals;
  const broker = withDismissals(state.brokerJobs, dismissals, "preview-broker");
  const monitor = withDismissals(state.monitorJobs, dismissals, "preview-monitor");
  const helper = withDismissals(state.helperJobs, dismissals, "native-helper");
  const decided = new Set(state.decidedIds);
  const split = <T extends { id: string; status: string; stage?: string; target?: string }>(
    jobs: readonly T[],
  ) => {
    const counted = countedIds(jobs);
    return (only: ShownState) =>
      jobs.filter((job) =>
        inShown(jobOwnerState(job, counted.has(job.id)), decided.has(job.id), only),
      );
  };
  return {
    all: { broker, monitor, helper },
    broker: split(broker),
    monitor: split(monitor),
    helper: split(helper),
  };
}

/** How many Host maintenance records, instruction changes included, are in one state. */
function serviceRecordCount(
  state: ReturnType<InstallationPanelModel["getState"]>,
  only: OwnerState,
): number {
  const records = classifyServiceRecords(state);
  return (
    records.broker(only).length +
    records.monitor(only).length +
    records.helper(only).length +
    sessionHostJobs(state, only).length +
    instructionRequests(state, only).length
  );
}

function InstallationServiceRequests({
  model,
  state,
  only,
}: {
  model: InstallationPanelModel;
  state: ReturnType<InstallationPanelModel["getState"]>;
  /** Which records to show: those waiting on the owner, in progress, or finished. */
  only: OwnerState;
}) {
  const records = classifyServiceRecords(state);
  const { broker: brokerJobs, monitor: monitorJobs, helper: helperJobs } = records.all;
  const waiting = only === "waiting";
  // A queue's Health Fix lands on its first record that still counts, which is always waiting.
  const brokerAnchor = waiting ? firstNeedingReview(brokerJobs) : undefined;
  const monitorAnchor = waiting ? firstNeedingReview(monitorJobs) : undefined;
  const helperAnchor = waiting ? firstNeedingReview(helperJobs) : undefined;
  // Older coordinators have no dismissal routes, so they get no Dismiss.
  const dismissible = state.healthDismissals !== null;
  return (
    <>
      {records.broker(only).map((job) => (
        <BrokerRequest
          key={`${job.id}:${job.revision}`}
          job={job}
          model={model}
          busy={state.busy}
          anchored={job.id === brokerAnchor}
          superseded={isSupersededFailure(job, brokerJobs, byTarget)}
          dismissQueue={dismissible ? "preview-broker" : null}
        />
      ))}
      {records.monitor(only).map((job) => (
        <MonitorRequest
          key={`${job.id}:${job.revision}`}
          job={job}
          model={model}
          busy={state.busy}
          anchored={job.id === monitorAnchor}
          superseded={isSupersededFailure(job, monitorJobs, byTarget)}
          dismissQueue={dismissible ? "preview-monitor" : null}
        />
      ))}
      {records.helper(only).map((job) => (
        <HelperRequest
          key={`${job.id}:${job.revision}`}
          job={job}
          model={model}
          busy={state.busy}
          helperJobs={helperJobs}
          anchored={job.id === helperAnchor}
          superseded={isSupersededFailure(job, helperJobs, byTarget)}
          dismissQueue={dismissible ? "native-helper" : null}
        />
      ))}
      <SessionHostCard model={model} state={state} only={only} />
      <InstructionRequestsCard model={model} state={state} only={only} />
      {waiting ? (
        <>
          {records.broker("decided").map((job) => (
            <DecidedLine key={job.id} label={DECIDED_LABELS.broker} job={job} />
          ))}
          {records.monitor("decided").map((job) => (
            <DecidedLine key={job.id} label={DECIDED_LABELS.monitor} job={job} />
          ))}
          {records.helper("decided").map((job) => (
            <DecidedLine key={job.id} label={DECIDED_LABELS.helper} job={job} />
          ))}
          {sessionHostJobs(state, "decided").map((job) => (
            <DecidedLine key={job.id} label={DECIDED_LABELS.sessionHost} job={job} />
          ))}
        </>
      ) : null}
    </>
  );
}

// Names of decided requests: one-line notes, not settings rows.
const DECIDED_LABELS = {
  broker: "Preview broker request",
  monitor: "Preview monitor request",
  helper: "Native helper request",
  sessionHost: "Session host request",
} as const;

const DECIDED_STATUS: Record<string, string> = {
  pending: "Waiting",
  approved: "Approved",
  running: "Running",
  succeeded: "Done",
  failed: "Failed",
  rejected: "Rejected",
  cancelled: "Cancelled",
};

/**
 * A request the owner decided during this visit, in one line: what it is and where it stands,
 * with its result once it finishes. It stays until the visit ends (#656).
 */
function DecidedLine({
  label,
  job,
  detail = job.detail,
  status,
}: {
  label: string;
  job: { id: string; status: string; detail?: string };
  detail?: string;
  /** Overrides the plain status word, such as a restart's own status label. */
  status?: string;
}) {
  const finished = !["pending", "approved", "running"].includes(job.status);
  return (
    <View style={[styles.cardBody, settingsStyles.rowBorder]} testID={`decided-${job.id}`}>
      <Text style={settingsStyles.rowTitle}>
        {`${label}: ${status ?? DECIDED_STATUS[job.status] ?? job.status}`}
      </Text>
      {finished && detail ? <Text style={styles.text}>{detail}</Text> : null}
    </View>
  );
}

/**
 * A card's saving, saved or error line. It takes no room while there is nothing to say; the live
 * region stays mounted, so its first message is announced.
 */
function CardStatus({
  message,
  error = false,
  testID,
}: {
  message: string | null;
  error?: boolean;
  testID?: string;
}) {
  return (
    <View accessibilityLiveRegion="polite" aria-live="polite">
      {message ? (
        <Text
          testID={testID}
          style={[error ? settingsStyles.rowError : settingsStyles.rowHint, styles.cardNote]}
        >
          {message}
        </Text>
      ) : null}
    </View>
  );
}

function MaintenancePermission({
  service,
  title,
  explanation,
  model,
  checked,
  disabled,
  delegated,
  readiness,
}: {
  service: MaintenanceService;
  title: string;
  explanation: string;
  model: InstallationPanelModel;
  checked: boolean;
  disabled: boolean;
  /** Full delegation already covers this service, so its own switch is on and locked. */
  delegated: boolean;
  readiness: string;
}) {
  const change = useCallback(
    (next: boolean) => void model.changeDaemonAutomation(next, service),
    [model, service],
  );
  const tip = useMemo(
    () => (
      <SettingsInfoTip
        title={title}
        info={`${explanation}\n\n${MAINTENANCE_PERMISSION_LIMITS}`}
        testID={`maintenance-info-${service}`}
      />
    ),
    [title, explanation, service],
  );
  const hint = useMemo(
    () => (
      <Text style={settingsStyles.rowHint} testID={`maintenance-readiness-${service}`}>
        {delegated ? `Included in full maintenance delegation. ${readiness}` : readiness}
      </Text>
    ),
    [delegated, readiness, service],
  );
  return (
    <SettingsRow label={title} labelAccessory={tip} hint={hint}>
      <Switch
        value={checked}
        onValueChange={change}
        disabled={disabled}
        accessibilityLabel={`${title} automatically`}
        testID={`maintenance-permission-${service}`}
      />
    </SettingsRow>
  );
}

type MaintenancePath = NonNullable<
  ReturnType<InstallationPanelModel["getState"]>["maintenanceStatus"]
>["paths"][number];

function maintenancePathLabel(path: MaintenancePath): string {
  const requester = path.requester === "host-agent" ? "Host" : "Legacy container";
  const target = path.target === "host" ? "Host" : "legacy container";
  return `${requester} agents ${path.operation === "restart" ? "restarting" : "updating"} the ${target}`;
}

function maintenancePathOutcome(path: MaintenancePath): string {
  if (path.readiness === "blocked") return "Blocked";
  return path.authorization === "automatic" ? "Automatic" : "Needs your approval";
}

/**
 * Which request paths are automatic or manual right now. It explains the
 * permissions above, so it stays folded until asked for.
 */
function RequestReadiness({
  status,
}: {
  status: ReturnType<InstallationPanelModel["getState"]>["maintenanceStatus"];
}) {
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((value) => !value), []);
  return (
    <SettingsDisclosure
      label="Request readiness"
      summary="Which requests run on their own right now, and which wait for you."
      expanded={open}
      onToggle={toggle}
      testID="maintenance-readiness-toggle"
      bodyTestID="maintenance-readiness"
    >
      <NestedSettingsRows>
        {status ? (
          status.paths.map((item) => (
            <SettingsRow
              key={`${item.requester}-${item.target}-${item.operation}`}
              label={maintenancePathLabel(item)}
              hint={plainReadiness(item.reason)}
            >
              <Text style={settingsStyles.rowHint}>{maintenancePathOutcome(item)}</Text>
            </SettingsRow>
          ))
        ) : (
          <Text style={[settingsStyles.rowHint, styles.cardNote]}>
            Checking. If this stays, update System services: the installed version cannot report it.
          </Text>
        )}
      </NestedSettingsRows>
    </SettingsDisclosure>
  );
}

/** What full delegation covers, what it never covers, and what turning it off does. */
function FullDelegationInfo({ delegation }: { delegation: MaintenanceDelegationStatus }) {
  return (
    <>
      {
        "While this is on, requests from trusted Host threads for any supported update, restart or recovery plan are approved for you. Each plan is still checked, you can cancel a request before it starts, and work that fails stops for you to inspect.\n\nIf Docker is failing, recovering it can interrupt work Vorteo cannot see.\n\n"
      }
      {delegation.managementAvailable ? (
        <Text testID="installation-management-status">
          {delegation.managementEnabled
            ? "Host agents can also cancel"
            : "This permission also lets Host agents cancel"}
          {
            " requests that are waiting or queued, and each cancellation is recorded. That does not let them approve requests that need your review, stop work that has started, or change this permission, accounts, credentials or settings.\n\n"
          }
        </Text>
      ) : null}
      Turning it off withdraws approvals for work that has not started. The permissions below keep
      their own settings.
    </>
  );
}

function FullMaintenanceDelegation({
  model,
  state,
  delegation,
}: {
  model: InstallationPanelModel;
  state: ReturnType<InstallationPanelModel["getState"]>;
  delegation: MaintenanceDelegationStatus;
}) {
  const change = useCallback(
    (next: boolean) => void model.changeMaintenanceDelegation(next),
    [model],
  );
  const info = useMemo(() => <FullDelegationInfo delegation={delegation} />, [delegation]);
  const tip = useMemo(
    () => (
      <SettingsInfoTip
        title="Full maintenance delegation"
        info={info}
        testID="maintenance-delegation-info"
      />
    ),
    [info],
  );
  return (
    <SettingsRow
      label="Full maintenance delegation"
      labelAccessory={tip}
      hint={
        delegation.enabled
          ? "Trusted Host agents can update, restart and recover this installation without asking you first."
          : "Host agents ask you before each update, restart or recovery, except what you allow below."
      }
    >
      <Switch
        value={delegation.enabled}
        onValueChange={change}
        disabled={state.busy || Boolean(state.maintenanceDelegationError)}
        accessibilityLabel="Full maintenance delegation"
        testID="maintenance-delegation-change"
      />
    </SettingsRow>
  );
}

const MAINTENANCE_PERMISSIONS = [
  [
    "host",
    "Maintain the Host",
    "Approves routine Host updates, their build scripts and Host restarts for you. Current turns finish first. Connections to the Host may drop briefly.",
  ],
  [
    "coordinator",
    "Maintain System services",
    "Approves maintenance of System services, the part of Vorteo that handles installation requests. These controls may be unavailable briefly. The work runs only with a separate recovery that has been verified and an exact plan for going back to a compatible version.",
  ],
] as const;

/** The limits both permissions share. */
const MAINTENANCE_PERMISSION_LIMITS =
  "Only Host threads that prove their identity qualify. Requests from containers, and updates that include a container agent's changes, always need your approval. You can see every request, and cancel it before it starts.\n\nTurning this off withdraws approvals for work that has not started. Work already running continues. If Vorteo cannot tell who asked, or recovery attempts run out, it stops approving that operation for you.";

export function DaemonAutomationControl({
  model,
  state,
}: {
  model: InstallationPanelModel;
  state: ReturnType<InstallationPanelModel["getState"]>;
}) {
  const automation = state.daemonAutomation;
  if (!automation)
    return (
      <SettingsRow
        label="Automatic updates and restarts"
        hint="Update System services to change this. Your current approval rules stay in effect."
        testID="daemon-automation-unavailable"
      />
    );
  const delegation = state.maintenanceDelegation?.available ? state.maintenanceDelegation : null;
  const delegated = Boolean(state.maintenanceDelegation?.enabled);
  const error = state.maintenanceDelegationError ?? state.daemonAutomationError;
  return (
    <View testID="daemon-automation-preference">
      {delegation ? (
        <FullMaintenanceDelegation model={model} state={state} delegation={delegation} />
      ) : null}
      {MAINTENANCE_PERMISSIONS.map(([service, title, explanation], index) => (
        // The first row in the card draws no divider above itself.
        <View key={service} style={delegation || index ? settingsStyles.rowBorder : undefined}>
          <MaintenancePermission
            service={service}
            title={title}
            explanation={explanation}
            model={model}
            checked={delegated || Boolean(automation.services?.[service])}
            disabled={state.busy || delegated || !automation.services}
            delegated={delegated}
            readiness={plainReadiness(
              state.maintenanceStatus?.services?.find((item) => item.service === service)?.reason ??
                "Checking whether this is ready…",
            )}
          />
        </View>
      ))}
      {!automation.services ? (
        <Text style={[settingsStyles.rowHint, styles.cardNote]}>
          Update System services to set these separately. Your current permissions stay in effect.
        </Text>
      ) : null}
      {automation.legacyHostOnly && !delegated ? (
        <Text style={[settingsStyles.rowHint, styles.cardNote]}>
          Your earlier Host-only permission still applies. System services need their own.
        </Text>
      ) : null}
      <CardStatus message={error ?? state.notice} error={Boolean(error) || state.noticeFailed} />
      <View style={settingsStyles.rowBorder}>
        <RequestReadiness status={state.maintenanceStatus} />
      </View>
    </View>
  );
}

function InstallationOwnerAccess() {
  return (
    <View style={styles.cardBody}>
      <Text style={settingsStyles.rowTitle}>Installation owner</Text>
      <OwnerLockBadge testIDPrefix="installation" />
    </View>
  );
}

function ProfileSharingStatusView({
  status,
  model,
  busy,
}: {
  status: ProfileSharingStatus | null;
  model: InstallationPanelModel;
  busy: boolean;
}) {
  if (!status)
    return (
      <View style={styles.historyItem}>
        <Text style={settingsStyles.rowTitle}>Waiting for compatible environments</Text>
        <Text style={styles.text}>
          Profile sharing starts when every environment is connected and supports shared workflows
        </Text>
      </View>
    );
  return (
    <View style={styles.sharedWorkflows}>
      <Text style={styles.text}>
        Workflows, model choices and provider defaults synchronize across environments. Account
        credentials and available providers stay local.
      </Text>
      {Object.entries(status.sources).map(([serverId, source]) => (
        <ProfileSharingEnvironment
          key={serverId}
          serverId={serverId}
          source={source}
          model={model}
          busy={busy}
        />
      ))}
    </View>
  );
}

function ProfileSharingEnvironment({
  serverId,
  source,
  model,
  busy,
}: {
  serverId: string;
  source: ProfileSharingStatus["sources"][string];
  model: InstallationPanelModel;
  busy: boolean;
}) {
  const installation = readExecutionInstallation();
  const label =
    installation?.environments.find((environment) => environment.serverId === serverId)?.kind ===
    "host"
      ? "Host"
      : "Legacy container";
  const useShared = useCallback(() => {
    void model.resolveProfileConflict(serverId, "shared");
  }, [model, serverId]);
  const useEnvironment = useCallback(() => {
    void model.resolveProfileConflict(serverId, "environment");
  }, [model, serverId]);
  return (
    <View style={styles.historyItem}>
      <View style={styles.requestHeader}>
        <Text style={settingsStyles.rowTitle}>{label}</Text>
        <StatusBadge
          label={source.error || source.conflicts.length ? "Needs attention" : "Synchronized"}
          variant={source.error || source.conflicts.length ? "warning" : "success"}
        />
      </View>
      {source.error ? <Text style={styles.text}>{source.error}</Text> : null}
      {source.conflicts.length ? (
        <>
          <Text style={styles.text}>
            Conflicting fields: {source.conflicts.join(", ")}. Independent edits are preserved.
          </Text>
          {source.conflictValues.map((value) => (
            <Text key={value.field} style={styles.text}>
              {value.field}
              {"\n"}Shared: {value.sharedValue}
              {"\n"}
              {label}: {value.environmentValue}
            </Text>
          ))}
          <Button variant="outline" disabled={busy} onPress={useShared}>
            Use shared values
          </Button>
          <Button variant="outline" disabled={busy} onPress={useEnvironment}>
            Use {label} values
          </Button>
        </>
      ) : null}
    </View>
  );
}

export function RestartRequest({
  job,
  model,
  busy,
  historical = false,
  linked = false,
  showActions = true,
  dismissible = false,
  dismissed = false,
}: {
  job: RestartJob;
  model: InstallationPanelModel;
  busy: boolean;
  historical?: boolean;
  linked?: boolean;
  showActions?: boolean;
  /** The failure still counts on System Health and the coordinator records dismissals. */
  dismissible?: boolean;
  /** The owner dismissed this failure; it stays in history. */
  dismissed?: boolean;
}) {
  const status = restartBadge(job, historical, dismissed);
  const summary = restartRepairGuidance(job) ?? restartRequestSummary(job);
  const detail = restartOwnerDetail(job);
  const source = Boolean(job.update || job.sourceBatch);
  useEffect(() => {
    if (!linked || !isWeb) return;
    const frame = requestAnimationFrame(() => {
      document.getElementById(`restart-request-${job.id}`)?.scrollIntoView({ block: "center" });
    });
    return () => cancelAnimationFrame(frame);
  }, [linked, job.id]);
  return (
    <View
      style={!historical && settingsStyles.rowBorder}
      nativeID={`restart-request-${job.id}`}
      testID={`restart-request-${job.id}`}
    >
      <View style={historical ? styles.historyItem : styles.cardBody}>
        <View style={styles.requestHeader}>
          <Text style={settingsStyles.rowTitle}>{restartTargetLabel(job)}</Text>
          <StatusBadge {...status} />
        </View>
        <Text style={styles.text} testID={`restart-summary-${job.id}`}>
          {summary}
          {source && job.status === "pending" && !restartBlockingReason(job)
            ? ` Approval lets the submitted code and build scripts run on ${job.target === "host" ? "Host" : "Legacy container"} and may interrupt its tasks and terminals.`
            : null}
          {source && job.status === "running"
            ? " The approved update is being built and installed."
            : null}
        </Text>
        {detail && detail !== summary ? (
          <Text selectable style={job.status === "failed" ? styles.error : styles.text}>
            {detail}
          </Text>
        ) : null}
        <RestartDismiss job={job} model={model} busy={busy} dismissible={dismissible} />
        <RestartDetails job={job} />
        {showActions ? (
          <RestartActions job={job} model={model} busy={busy} historical={historical} />
        ) : null}
      </View>
    </View>
  );
}

/**
 * A restart request still recorded for a retired container. The app no longer restarts that
 * container, so the owner can only clear the request, never approve it.
 */
export function RetiredContainerRequest({
  job,
  model,
  busy,
}: {
  job: RestartJob;
  model: InstallationPanelModel;
  busy: boolean;
}) {
  const cancellable =
    job.status === "pending" || (job.status === "approved" && Boolean(job.whenIdle));
  // "Approval needed" would ask for the one thing this card cannot do.
  const status =
    job.status === "pending"
      ? { label: "Left over", variant: "warning" as const }
      : restartStatus(job);
  const cancel = useCallback(() => {
    void model.decide(job, job.status === "pending" ? "reject" : "cancel");
  }, [job, model]);
  return (
    <View style={settingsStyles.rowBorder} testID={`retired-container-request-${job.id}`}>
      <View style={styles.cardBody}>
        <View style={styles.requestHeader}>
          <Text style={settingsStyles.rowTitle}>{restartTargetLabel(job)}</Text>
          <StatusBadge {...status} />
        </View>
        <Text style={styles.text}>
          {`This app no longer restarts the container, so the request can't be approved here. ${job.reason}`}
        </Text>
        <RestartDismiss
          job={job}
          model={model}
          busy={busy}
          dismissible={job.status === "failed" && Boolean(model.getState().healthDismissals)}
        />
        {cancellable ? (
          <ActionFooter style={styles.actions}>
            <Button variant="outline" disabled={busy} onPress={cancel}>
              Cancel request
            </Button>
          </ActionFooter>
        ) : null}
      </View>
    </View>
  );
}

// Status badges inside request cards, not settings rows.
const SUPERSEDED_BADGE = "Superseded";
const DISMISSED_BADGE = "Dismissed";

/** A request's status, or "Superseded" for a failure a later success replaced. */
function RequestStatusBadge({
  job,
  superseded,
  recoveryLabel,
}: {
  job: { status: string; stage?: string; acknowledgedAt?: string };
  superseded: boolean;
  recoveryLabel: string;
}) {
  if (job.stage === "recovery_required")
    return <StatusBadge label={recoveryLabel} variant="warning" />;
  if (superseded) return <StatusBadge label={SUPERSEDED_BADGE} variant="muted" />;
  if (job.status === "failed" && job.acknowledgedAt)
    return <StatusBadge label={DISMISSED_BADGE} variant="muted" />;
  return <StatusBadge label={job.status} variant={job.status === "failed" ? "warning" : "muted"} />;
}

/** Where a failed record's Dismiss is recorded, or null where the coordinator has none. */
type DismissQueue = HealthDismissalQueue | null;

/**
 * Why a failed request failed, shown on the card so the owner can judge it without opening
 * Details, with Dismiss when the failure still counts on System Health. A superseded failure
 * says it no longer needs them; a dismissed one keeps its detail in history.
 */
function FailedRequestNote({
  job,
  superseded,
  model,
  busy,
  dismissQueue,
  noun,
}: {
  job: { id: string; status: string; stage?: string; detail: string; acknowledgedAt?: string };
  superseded: boolean;
  model: InstallationPanelModel;
  busy: boolean;
  dismissQueue: DismissQueue;
  /** Names the record for the Dismiss button's accessibility label. */
  noun: string;
}) {
  if (job.status !== "failed") return null;
  if (superseded) return <Text style={styles.text}>A later request succeeded.</Text>;
  // A record that needs recovery is recovered, not dismissed; the coordinator refuses it too.
  const dismissible = dismissQueue && !job.acknowledgedAt && job.stage !== "recovery_required";
  return (
    <>
      {job.detail ? (
        <Text selectable style={styles.error}>
          {job.detail}
        </Text>
      ) : null}
      {dismissible ? (
        <DismissFailureButton
          model={model}
          busy={busy}
          queue={dismissQueue}
          id={job.id}
          noun={noun}
        />
      ) : null}
    </>
  );
}

/** Dismisses one failed record from System Health; the record stays in its history. */
function DismissFailureButton({
  model,
  busy,
  queue,
  id,
  noun,
}: {
  model: InstallationPanelModel;
  busy: boolean;
  queue: HealthDismissalQueue;
  id: string;
  noun: string;
}) {
  const size = useVortonTouch() ? "md" : "sm";
  const dismiss = useCallback(() => {
    void model.dismissHealthFailure(queue, id);
  }, [id, model, queue]);
  return (
    <ActionFooter style={styles.actions}>
      <RestartActionButton
        testID={`health-dismiss-${id}`}
        size={size}
        variant="outline"
        disabledReason={busy ? "Another installation action is running" : null}
        onPress={dismiss}
        accessibilityLabel={`Dismiss failed ${noun}`}
      >
        Dismiss
      </RestartActionButton>
    </ActionFooter>
  );
}

function BrokerRequest({
  job,
  model,
  busy,
  anchored = false,
  superseded = false,
  dismissQueue = null,
}: {
  job: BrokerReviewJob;
  model: InstallationPanelModel;
  busy: boolean;
  /** Where this queue's Health Fix lands. */
  anchored?: boolean;
  /** Failed, then replaced by a later success on the same target. */
  superseded?: boolean;
  dismissQueue?: DismissQueue;
}) {
  const [expanded, setExpanded] = useState(false);
  const size = useVortonTouch() ? "md" : "sm";
  const toggle = useCallback(() => setExpanded((value) => !value), []);
  return (
    <View
      style={[styles.cardBody, settingsStyles.rowBorder]}
      testID={`broker-request-${job.id}`}
      {...(anchored ? healthCardAnchorProps("host", "broker") : null)}
    >
      <View style={styles.requestHeader}>
        <Text style={settingsStyles.rowTitle}>
          {job.target === "preview-broker-deployment"
            ? "Preview broker consumer deployment"
            : "Preview broker channel trust"}
        </Text>
        <RequestStatusBadge job={job} superseded={superseded} recoveryLabel="Needs inspection" />
      </View>
      <FailedRequestNote
        job={job}
        superseded={superseded}
        model={model}
        busy={busy}
        dismissQueue={dismissQueue}
        noun="preview broker request"
      />
      <Text style={styles.text}>{brokerReviewSummary(job)}</Text>
      <Text style={styles.text}>{job.reason}</Text>
      <Button
        variant="ghost"
        size={size}
        style={styles.reviewControl(size === "md")}
        onPress={toggle}
        {...disclosureProps(expanded)}
      >
        Details
      </Button>
      {expanded ? (
        <SettingsExpansion>
          <Text selectable style={styles.text}>
            {job.detail}
            {"\n"}Source: {job.plan.sourceCommit}
            {"\n"}Plan: {job.planSha256}
            {job.target === "preview-broker-deployment"
              ? job.plan.targets.map(
                  (item) =>
                    `\nDeployment: ${item.root}\n` +
                    Object.entries(item.files)
                      .map(
                        ([name, file]) =>
                          `${name}: ${file.expected.kind === "present" ? file.expected.sha256 : "absent"} -> ${file.candidate.sha256}`,
                      )
                      .join("\n"),
                )
              : job.plan.brokers.map(
                  (item) =>
                    `\nConfig: ${item.configPath}\nBefore: ${item.expectedSha256}\nAfter: ${item.candidateSha256}\nAPFS volume: ${item.anchor.volumeUUID}`,
                )}
            {job.target === "preview-broker-deployment"
              ? job.plan.registrations.map(
                  (item) =>
                    `\nRegistration: ${item.domain}/${item.label} (${item.disposition})\nRoot: ${item.root}\nEnabled: ${item.enabled}; override: ${item.override}\nProcess: ${item.process ? `PID ${item.process.pid}; birth ${item.process.birth.join(":")}; UID ${item.process.uid}; argv ${JSON.stringify(item.process.argv)}` : "idle, no registered process"}\n${brokerAdmissionDescription(item.admission)}`,
                )
              : null}
            {job.target === "preview-broker-deployment"
              ? `\nScope: only the declared managed routes and ${job.plan.manualParticipants.length} manual participants are known. No new manual broker calls until release.\n${brokerDeploymentResumeDescription(job.plan.registrations)}`
              : null}
            {job.target === "preview-broker-deployment"
              ? job.plan.manualParticipants.map(
                  (item) =>
                    `\nManual participant: PID ${item.pid}; birth ${item.birth.join(":")}; UID ${item.uid}; argv ${JSON.stringify(item.argv)}`,
                )
              : null}
            {"\n"}Evidence and backups: {job.plan.evidenceDirectory}
            {"\n"}Sequential replacements. Backups and partial evidence are retained; no automatic
            rollback.
          </Text>
        </SettingsExpansion>
      ) : null}
      {["pending", "approved"].includes(job.status) ? (
        <ActionFooter style={styles.actions}>
          {(["approve", "cancel"] as BrokerAction[]).map((action) => (
            <BrokerActionButton key={action} job={job} model={model} action={action} busy={busy} />
          ))}
        </ActionFooter>
      ) : null}
    </View>
  );
}

function BrokerActionButton({
  job,
  model,
  action,
  busy,
}: {
  job: BrokerReviewJob;
  model: InstallationPanelModel;
  action: BrokerAction;
  busy: boolean;
}) {
  const size = useVortonTouch() ? "md" : "sm";
  const onPress = useCallback(() => {
    void model.decideBroker(job, action);
  }, [model, job, action]);
  const approveLabel =
    job.target === "preview-broker-deployment"
      ? "Approve consumer deployment"
      : "Approve channel identity migration";
  return (
    <RestartActionButton
      size={size}
      testID={`broker-${job.id}-${action}`}
      variant={action === "approve" ? "destructive" : "outline"}
      disabledReason={brokerActionDisabledReason(job, action, { busy, unlocked: true })}
      onPress={onPress}
    >
      {action === "approve" ? approveLabel : "Cancel"}
    </RestartActionButton>
  );
}

function MonitorRequest({
  job,
  model,
  busy,
  anchored = false,
  superseded = false,
  dismissQueue = null,
}: {
  job: PreviewMonitorJob;
  model: InstallationPanelModel;
  busy: boolean;
  /** Where this queue's Health Fix lands. */
  anchored?: boolean;
  /** Failed, then replaced by a later success on the same target. */
  superseded?: boolean;
  dismissQueue?: DismissQueue;
}) {
  const [expanded, setExpanded] = useState(false);
  const size = useVortonTouch() ? "md" : "sm";
  const toggle = useCallback(() => setExpanded((value) => !value), []);
  return (
    <View
      style={[styles.cardBody, settingsStyles.rowBorder]}
      testID={`monitor-request-${job.id}`}
      {...(anchored ? healthCardAnchorProps("host", "monitor") : null)}
    >
      <View style={styles.requestHeader}>
        <Text style={settingsStyles.rowTitle}>Legacy container preview monitor</Text>
        <RequestStatusBadge job={job} superseded={superseded} recoveryLabel="Needs inspection" />
      </View>
      <FailedRequestNote
        job={job}
        superseded={superseded}
        model={model}
        busy={busy}
        dismissQueue={dismissQueue}
        noun="preview monitor request"
      />
      <Text style={styles.text}>{monitorReviewSummary(job)}</Text>
      <Text style={styles.text}>{job.reason}</Text>
      <Button variant="ghost" size={size} onPress={toggle} {...disclosureProps(expanded)}>
        Details
      </Button>
      {expanded ? (
        <SettingsExpansion>
          <Text selectable style={styles.text}>
            {job.detail}
            {"\n"}Container: {job.plan.containerId}
            {"\n"}Target: {job.plan.destination}
            {"\n"}Source: {job.plan.sourceCommit}
            {"\n"}Candidate: {job.plan.candidate.sha256}
            {"\n"}Retained before: {job.plan.previous.sha256}
            {"\n"}Ancestry: {job.plan.ancestrySha256}
            {"\n"}Plan: {job.planSha256}
            {"\n"}Owner: root:root, mode 0755
          </Text>
        </SettingsExpansion>
      ) : null}
      {["pending", "approved"].includes(job.status) ? (
        <ActionFooter style={styles.actions}>
          {(["approve", "cancel"] as MonitorAction[]).map((action) => (
            <MonitorActionButton key={action} job={job} model={model} action={action} busy={busy} />
          ))}
        </ActionFooter>
      ) : null}
    </View>
  );
}

function MonitorActionButton({
  job,
  model,
  action,
  busy,
}: {
  job: PreviewMonitorJob;
  model: InstallationPanelModel;
  action: MonitorAction;
  busy: boolean;
}) {
  const size = useVortonTouch() ? "md" : "sm";
  const onPress = useCallback(() => {
    void model.decideMonitor(job, action);
  }, [model, job, action]);
  return (
    <RestartActionButton
      size={size}
      testID={`monitor-${job.id}-${action}`}
      variant={action === "approve" ? "destructive" : "outline"}
      disabledReason={monitorActionDisabledReason(job, action, { busy, unlocked: true })}
      onPress={onPress}
    >
      {action === "approve" ? "Replace preview monitor" : "Cancel"}
    </RestartActionButton>
  );
}

function HelperRequest({
  job,
  model,
  busy,
  helperJobs,
  anchored = false,
  superseded = false,
  dismissQueue = null,
}: {
  job: NativeHelperJob;
  model: InstallationPanelModel;
  busy: boolean;
  helperJobs: readonly NativeHelperJob[];
  /** Where this queue's Health Fix lands. */
  anchored?: boolean;
  /** Failed, then replaced by a later success on the same target. */
  superseded?: boolean;
  dismissQueue?: DismissQueue;
}) {
  const [expanded, setExpanded] = useState(false);
  const controlSize = useVortonTouch() ? "md" : "sm";
  const toggle = useCallback(() => setExpanded((value) => !value), []);
  let actions: HelperReviewAction[] = [];
  if (job.stage === "recovery_required") actions = ["verify-installed"];
  else if (job.status === "pending" || job.status === "approved") actions = ["approve", "cancel"];
  return (
    <View
      style={[styles.cardBody, settingsStyles.rowBorder]}
      testID={`helper-request-${job.id}`}
      {...(anchored ? healthCardAnchorProps("host", "helper") : null)}
    >
      <View style={styles.requestHeader}>
        <Text style={settingsStyles.rowTitle}>Native helper</Text>
        <RequestStatusBadge job={job} superseded={superseded} recoveryLabel="Needs recovery" />
      </View>
      <FailedRequestNote
        job={job}
        superseded={superseded}
        model={model}
        busy={busy}
        dismissQueue={job.stage === "recovered" ? null : dismissQueue}
        noun="native helper request"
      />
      <Text style={styles.text}>{helperReviewSummary(job)}</Text>
      <Button variant="ghost" size={controlSize} onPress={toggle} {...disclosureProps(expanded)}>
        Details
      </Button>
      {expanded ? (
        <SettingsExpansion>
          <Text style={styles.text}>{job.reason}</Text>
          <Text style={styles.text}>{job.detail}</Text>
          <Text selectable style={styles.text}>
            Source: {job.plan.candidate.sourceCommit}
            {"\n"}Artifact: {job.plan.candidate.artifactSha256}
            {"\n"}Plan: {job.planSha256}
          </Text>
          <Text selectable style={styles.text}>
            Signing:{" "}
            {job.plan.candidate.signingMode === "developer-id" ? "Developer ID" : "Local identity"}
            {"\n"}Helper identity: {job.plan.candidate.helperRequirement}
            {"\n"}Client identity: {job.plan.candidate.clientRequirement}
          </Text>
          <Text selectable style={styles.text}>
            {helperRollbackSummary(job.plan)}
          </Text>
        </SettingsExpansion>
      ) : null}
      <ActionFooter style={styles.actions}>
        {actions.map((action) => (
          <HelperActionButton
            key={action}
            job={job}
            model={model}
            busy={busy}
            helperJobs={helperJobs}
            action={action}
          />
        ))}
      </ActionFooter>
    </View>
  );
}

function HelperActionButton({
  job,
  model,
  busy,
  helperJobs,
  action,
}: {
  job: NativeHelperJob;
  model: InstallationPanelModel;
  busy: boolean;
  helperJobs: readonly NativeHelperJob[];
  action: HelperReviewAction;
}) {
  const size = useVortonTouch() ? "md" : "sm";
  const onPress = useCallback(() => {
    void model.decideHelper(job, action);
  }, [model, job, action]);
  const labels = {
    approve: job.operation === "native-helper-rollback" ? "Restore helper" : "Install helper",
    cancel: "Cancel",
    "verify-installed": "Verify installed helper",
  };
  return (
    <RestartActionButton
      testID={`helper-${job.id}-${action}`}
      size={size}
      variant={action === "approve" ? "destructive" : "outline"}
      disabledReason={helperActionDisabledReason(job, action, { busy, unlocked: true, helperJobs })}
      onPress={onPress}
    >
      {labels[action]}
    </RestartActionButton>
  );
}

/**
 * Agent-proposed changes to the shared agent instructions. Nothing changes until the owner presses
 * Apply, which applies exactly the text shown. Hidden for coordinators without instruction requests.
 */
/** Instruction change requests in one owner state; settled ones are the newest three. */
function instructionRequests(
  state: ReturnType<InstallationPanelModel["getState"]>,
  only: OwnerState,
): InstructionRequest[] {
  const overview = state.instructionRequests;
  if (!overview) return [];
  const settled = new Set(
    overview.requests
      .filter((request) => request.status !== "pending")
      .slice(-3)
      .map((request) => request.id),
  );
  return overview.requests.filter((request) => {
    if (request.status !== "pending" && !settled.has(request.id)) return false;
    const stale = instructionRequestIsStale(request, overview.revision);
    return instructionOwnerState(request, stale) === only;
  });
}

function InstructionRequestsCard({
  model,
  state,
  only,
}: {
  model: InstallationPanelModel;
  state: ReturnType<InstallationPanelModel["getState"]>;
  only: OwnerState;
}) {
  const size = useVortonTouch() ? "md" : "sm";
  const overview = state.instructionRequests;
  if (!overview) return null;
  const shown = instructionRequests(state, only);
  const pending = shown.filter((request) => request.status === "pending");
  const recent = shown.filter((request) => request.status !== "pending").toReversed();
  // A request error is something to act on, so it shows with the waiting requests.
  const error = only === "waiting" ? state.instructionError : null;
  if (!pending.length && !recent.length && !error) return null;
  // Stale requests were written against older instructions and can only be rejected; current
  // ones come first, so Fix lands on the one the owner can approve.
  const isStale = (request: InstructionRequest) =>
    instructionRequestIsStale(request, overview.revision);
  const current = pending.filter((request) => !isStale(request));
  const ordered = [...current, ...pending.filter(isStale)];
  return (
    <View
      style={[styles.cardBody, settingsStyles.rowBorder]}
      testID={only === "waiting" ? "instruction-requests-card" : `instruction-requests-${only}`}
      {...(only === "waiting" ? healthCardAnchorProps("host", "instructions") : null)}
    >
      <View style={styles.requestHeader}>
        <Text style={settingsStyles.rowTitle}>Agent instruction changes</Text>
        <StatusBadge
          label={current.length ? `${current.length} pending` : "None pending"}
          variant={current.length ? "warning" : "muted"}
        />
      </View>
      {error ? (
        <>
          <Text accessibilityRole="alert" style={styles.error}>
            {error}
          </Text>
          <Button variant="ghost" size={size} onPress={model.dismissInstructionError}>
            Dismiss
          </Button>
        </>
      ) : null}
      {ordered.map((request, index) => (
        <InstructionRequestReview
          key={request.id}
          request={request}
          current={overview.appendSystemPrompt ?? ""}
          stale={isStale(request)}
          divided={index > 0}
        >
          <InstructionRequestActions
            request={request}
            stale={isStale(request)}
            model={model}
            busy={state.busy}
          />
        </InstructionRequestReview>
      ))}
      {recent.map((request) => (
        <Text key={request.id} style={styles.text} testID={`instruction-${request.id}-settled`}>
          {`${request.environment === "container" ? "Legacy container" : "Host"} request: ${request.status}${request.detail ? ` (${request.detail})` : ""}`}
        </Text>
      ))}
    </View>
  );
}

function InstructionRequestActions({
  request,
  stale,
  model,
  busy,
}: {
  request: InstructionRequest;
  /** Written against older instructions: the coordinator would refuse to apply it. */
  stale: boolean;
  model: InstallationPanelModel;
  busy: boolean;
}) {
  const size = useVortonTouch() ? "md" : "sm";
  const approve = useCallback(() => {
    void model.decideInstructionRequest(request, "approve");
  }, [model, request]);
  const reject = useCallback(() => {
    void model.decideInstructionRequest(request, "reject");
  }, [model, request]);
  return (
    <ActionFooter style={styles.actions}>
      <RestartActionButton
        testID={`instruction-${request.id}-reject`}
        size={size}
        variant="outline"
        disabledReason={busy ? "Another installation action is running" : null}
        onPress={reject}
      >
        Reject
      </RestartActionButton>
      {stale ? null : (
        <RestartActionButton
          testID={`instruction-${request.id}-approve`}
          size={size}
          variant="destructive"
          disabledReason={busy ? "Another installation action is running" : null}
          onPress={approve}
        >
          Apply to all agents
        </RestartActionButton>
      )}
    </ActionFooter>
  );
}

/**
 * The session host's launchd job, owned by the coordinator. Hidden for coordinators without session
 * host jobs. Install and Remove only prepare a plan; each plan needs its own Approve.
 */
const LIVE_SERVER_TEXT: Record<LiveDevStatus["server"]["state"], string> = {
  stopped: "The live dev server is stopped.",
  starting: "The live dev server is starting.",
  ready: "The live dev server is ready. Reload to use it.",
  failed: "The live dev server is not running.",
};

/**
 * Delivery mode for General > About. It shares Installation controls' owner session and loads
 * its status on first show; nothing renders until controls are unlocked.
 */
export function DeliveryModeSetting() {
  const model = getInstallationPanel(useHostRegistryLoaded());
  return model ? <DeliveryModeSettingBody model={model} /> : null;
}

function DeliveryModeSettingBody({ model }: { model: InstallationPanelModel }) {
  const state = useSyncExternalStore(model.subscribe, model.getState, model.getState);
  const needsLoad = state.unlocked && !state.liveDev;
  // Once per unlock: a coordinator without live dev mode keeps reporting no status.
  const loaded = useRef(false);
  useEffect(() => {
    if (!needsLoad || loaded.current) return;
    loaded.current = true;
    void model.refresh();
  }, [model, needsLoad]);
  return <DeliveryModeCard state={state} />;
}

/** What a Lab is serving, or the one thing that stops it, then any notes. */
function LiveServingLines({ status }: { status: LiveDevStatus }) {
  // The coordinator orders the list, so the first unmet requirement is the one to fix.
  const unmet = status.requirements?.find((requirement) => !requirement.met);
  // A met requirement with a detail is a note: live mode runs, and something is worth knowing.
  const notes = (status.requirements ?? []).filter(
    (requirement) => requirement.met && requirement.detail,
  );
  // A coordinator without the list still reports an address it cannot use.
  const unavailable = !unmet && !status.available ? status.reason : null;
  return (
    <>
      {unmet ? (
        <Text style={styles.text} testID="delivery-mode-blocker">
          {`Not live yet. ${unmet.detail ?? `${unmet.label} is pending.`}`}
        </Text>
      ) : (
        <Text style={styles.text} testID="delivery-mode-server">
          {status.server.detail ?? LIVE_SERVER_TEXT[status.server.state]}
        </Text>
      )}
      {unavailable ? <Text style={styles.text}>{unavailable}</Text> : null}
      {notes.map((note) => (
        <Text key={note.id} style={styles.text} testID={`delivery-mode-note-${note.id}`}>
          {note.detail}
        </Text>
      ))}
    </>
  );
}

/**
 * Live development status. Lab serves the Host's live checkout and Stable the published
 * interface, so the installation type is the only switch; this card reports what is served.
 */
function DeliveryModeCard({ state }: { state: ReturnType<InstallationPanelModel["getState"]> }) {
  const status = state.liveDev;
  const live = status?.mode === "live";
  if (!status) return null;
  return (
    <View style={styles.cardBody} testID="delivery-mode-card">
      <Text style={styles.text}>
        {live
          ? (labPageDescription() ?? "This Lab serves the live interface to signed-in browsers.")
          : "Off. Every browser runs the published interface. Choose Lab as the installation type to turn on live development."}
      </Text>
      {live ? <LiveServingLines status={status} /> : null}
      {!live && !status.available && status.reason ? (
        <Text style={styles.text}>{status.reason}</Text>
      ) : null}
      {!live && status.available ? (
        <Text style={styles.text}>
          Live development runs uncommitted edits by Host agents in your signed-in browser without a
          publication step.
        </Text>
      ) : null}
      {live ? (
        <Text style={styles.text}>
          If a live edit breaks the interface, open the safe interface at /?interface=safe.
        </Text>
      ) : null}
      <SettingsStatusLine message={state.liveDevError} />
    </View>
  );
}

const CUSTOM_DOMAIN_TIP = (
  <SettingsInfoTip
    title="Custom domain"
    info="An extra HTTPS address for this installation, beside its main one. Saving restarts only System services: agents keep running and this page reconnects in a few seconds. If they do not come back, the previous address is restored."
    testID="custom-domain-info"
  />
);

const CUSTOM_DOMAIN_CHANGE_TEXT = {
  running: "System services are restarting with this domain. Agents keep running.",
  succeeded: "System services restarted with this domain.",
  "rolled-back": "System services failed on this domain and their previous settings were restored.",
  failed: "This change failed.",
} as const;

/** Trims the owner's entry and drops trailing slashes; the coordinator requires an exact origin. */
function normalizeCustomDomain(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

function customDomainChangeText(last: NonNullable<CustomDomainStatus["lastChange"]>): string {
  const text = CUSTOM_DOMAIN_CHANGE_TEXT[last.status];
  return last.status === "running" || last.status === "succeeded" ? text : `${text} ${last.detail}`;
}

/** Where this installation answers now, then what to do before saving or why it cannot change. */
function customDomainHint(status: CustomDomainStatus): string {
  const address = status.origin
    ? `This installation also answers at ${status.origin}.`
    : "This installation answers only at its main address.";
  if (status.available)
    return `${address} Point the domain's DNS and HTTPS proxy at this Host before you save.`;
  return status.reason ? `${address} ${status.reason}` : address;
}

function CustomDomainStatusLine({
  error,
  last,
}: {
  error: string | null;
  last: CustomDomainStatus["lastChange"];
}) {
  const failed = last?.status === "failed" || last?.status === "rolled-back";
  return (
    <CardStatus
      message={error ?? (last ? customDomainChangeText(last) : null)}
      error={Boolean(error) || failed}
      testID="custom-domain-last-change"
    />
  );
}

/**
 * The installation's extra HTTPS address beside its main one. Saving admits the domain to the
 * Host and Dev daemons and restarts only the coordinator, which restores its previous settings
 * if it does not come back. DNS, TLS and routing for the domain stay the operator's job.
 */
function CustomDomainCard({
  model,
  state,
}: {
  model: InstallationPanelModel;
  state: ReturnType<InstallationPanelModel["getState"]>;
}) {
  const status = state.customDomain;
  const [draft, setDraft] = useState<string | null>(null);
  const value = normalizeCustomDomain(draft ?? status?.origin ?? "");
  const origin = status?.origin ?? null;
  const save = useCallback(async () => {
    // Removing the domain restarts the coordinator and cuts off anyone using that address.
    if (value === "" && origin) {
      const confirmed = await confirmDialog({
        title: "Remove the custom domain?",
        message: `This installation stops answering at ${origin}. Saving restarts System services; agents keep running.`,
        confirmLabel: "Remove domain",
        destructive: true,
      });
      if (!confirmed) return;
    }
    await model.changeCustomDomain(value === "" ? null : value);
    setDraft(null);
  }, [model, origin, value]);
  const submit = useCallback(() => void save(), [save]);
  if (!status) return null;
  const last = status.lastChange;
  const running = last?.status === "running";
  const unchanged = value === (status.origin ?? "");
  const removing = value === "" && Boolean(status.origin);
  return (
    <View style={settingsStyles.rowBorder} testID="custom-domain-card">
      <SettingsRow
        label="Custom domain"
        labelAccessory={CUSTOM_DOMAIN_TIP}
        hint={customDomainHint(status)}
      >
        {status.available ? (
          // Saving restarts System services, so it stays an explicit submit.
          <View style={styles.domainField}>
            <JoinedField
              size="md"
              label="Custom domain"
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              placeholder="https://vorteo.example.com"
              initialValue={status.origin ?? ""}
              onChangeText={setDraft}
              onSubmit={submit}
              submitLabel={removing ? "Remove" : "Save"}
              submitAccessibilityLabel={removing ? "Remove domain" : "Save domain"}
              submitDisabled={unchanged}
              disabled={state.busy || running}
              testID="custom-domain-input"
              submitTestID="custom-domain-save"
            />
          </View>
        ) : null}
      </SettingsRow>
      <CustomDomainStatusLine error={state.customDomainError} last={last} />
    </View>
  );
}

/** Session host jobs in one owner state, newest first, with the owner's dismissals applied. */
function sessionHostJobs(
  state: ReturnType<InstallationPanelModel["getState"]>,
  only: ShownState,
): SessionHostJob[] {
  const overview = state.sessionHost;
  if (!overview) return [];
  const jobs = withDismissals(overview.jobs, state.healthDismissals, "session-host");
  const counted = new Set(
    recordsNeedingReview(jobs, byTargetAndOperation)
      .filter((job) => !sessionHostFailureResolved(job, overview.status))
      .map((job) => job.id),
  );
  const decided = new Set(state.decidedIds);
  return jobs
    .filter((job) => inShown(jobOwnerState(job, counted.has(job.id)), decided.has(job.id), only))
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function SessionHostCard({
  model,
  state,
  only,
}: {
  model: InstallationPanelModel;
  state: ReturnType<InstallationPanelModel["getState"]>;
  /** Waiting shows the controls and the requests waiting on the owner; others list requests. */
  only: OwnerState;
}) {
  const size = useVortonTouch() ? "md" : "sm";
  const install = useCallback(() => {
    void model.requestSessionHost("session-host-install");
  }, [model]);
  const remove = useCallback(() => {
    void model.requestSessionHost("session-host-remove");
  }, [model]);
  const restart = useCallback(() => {
    void model.requestSessionHost("session-host-restart");
  }, [model]);
  const overview = state.sessionHost;
  // The session host runs on Host, so only Host agents can hold its upgrade.
  const hostServerId =
    readExecutionInstallation()?.environments.find((environment) => environment.kind === "host")
      ?.serverId ?? "";
  const hostAgents = useSessionStore((store) => store.sessions[hostServerId]?.agents);
  const holderLines = useMemo(
    () =>
      sessionHostUpgradeHolderLines(
        sessionHostUpgradeHolders(overview?.status ?? null, hostAgents?.values() ?? []),
      ),
    [overview?.status, hostAgents],
  );
  if (!overview) return null;
  const review = { busy: state.busy, unlocked: state.unlocked };
  const jobs = withDismissals(overview.jobs, state.healthDismissals, "session-host");
  const shownJobs = sessionHostJobs(state, only);
  const dismissQueue = state.healthDismissals ? "session-host" : null;
  if (only !== "waiting")
    return (
      <>
        {shownJobs.map((job) => (
          <SessionHostRequest
            key={`${job.id}:${job.revision}`}
            job={job}
            model={model}
            busy={state.busy}
            superseded={isSupersededFailure(job, jobs, byTargetAndOperation)}
            dismissQueue={sessionHostFailureResolved(job, overview.status) ? null : dismissQueue}
          />
        ))}
      </>
    );
  // Fix lands on the request that needs the owner, or on the card when none does.
  const anchorJob = recordsNeedingReview(jobs, byTargetAndOperation).find((job) =>
    shownJobs.some((shown) => shown.id === job.id),
  )?.id;
  return (
    <>
      <View
        style={[styles.cardBody, settingsStyles.rowBorder]}
        testID="session-host-card"
        {...(anchorJob ? null : healthCardAnchorProps("host", "session-host"))}
      >
        <View style={styles.requestHeader}>
          <Text style={settingsStyles.rowTitle}>Session host</Text>
          <StatusBadge
            label={sessionHostBadge(overview.status)}
            variant={overview.status?.installed ? "success" : "muted"}
          />
        </View>
        <Text selectable style={styles.text} testID="session-host-status">
          {sessionHostStatusLines(overview.status).join("\n")}
        </Text>
        {holderLines.length > 0 ? (
          <Text selectable style={styles.text} testID="session-host-upgrade-holders">
            {holderLines.join("\n")}
          </Text>
        ) : null}
        {state.sessionHostError ? (
          <>
            <Text accessibilityRole="alert" style={styles.error}>
              {state.sessionHostError}
            </Text>
            <Button variant="ghost" size={size} onPress={model.dismissSessionHostError}>
              Dismiss
            </Button>
          </>
        ) : null}
        <ActionFooter style={styles.actions}>
          <RestartActionButton
            testID="session-host-install"
            size={size}
            variant="outline"
            disabledReason={sessionHostRequestDisabledReason(
              "session-host-install",
              overview,
              review,
            )}
            onPress={install}
          >
            Install
          </RestartActionButton>
          <RestartActionButton
            testID="session-host-remove"
            size={size}
            variant="outline"
            disabledReason={sessionHostRequestDisabledReason(
              "session-host-remove",
              overview,
              review,
            )}
            onPress={remove}
          >
            Remove
          </RestartActionButton>
          {overview.restartSupported ? (
            <RestartActionButton
              testID="session-host-restart"
              size={size}
              variant="outline"
              disabledReason={sessionHostRequestDisabledReason(
                "session-host-restart",
                overview,
                review,
              )}
              onPress={restart}
            >
              Restart
            </RestartActionButton>
          ) : null}
        </ActionFooter>
        {overview.restartSupported &&
        sessionHostRequestDisabledReason("session-host-restart", overview, review) === null ? (
          <Text style={styles.text} testID="session-host-restart-warning">
            {sessionHostRestartWarning(overview.status)}
          </Text>
        ) : null}
      </View>
      {shownJobs.map((job) => (
        <SessionHostRequest
          key={`${job.id}:${job.revision}`}
          job={job}
          model={model}
          busy={state.busy}
          anchored={job.id === anchorJob}
          superseded={isSupersededFailure(job, jobs, byTargetAndOperation)}
          dismissQueue={dismissQueue}
        />
      ))}
    </>
  );
}

function sessionHostBadge(status: SessionHostOverview["status"]): string {
  if (!status) return "Unknown";
  return status.installed ? "Installed" : "Not installed";
}

function SessionHostRequest({
  job,
  model,
  busy,
  anchored = false,
  superseded = false,
  dismissQueue = null,
}: {
  job: SessionHostJob;
  model: InstallationPanelModel;
  busy: boolean;
  anchored?: boolean;
  superseded?: boolean;
  dismissQueue?: DismissQueue;
}) {
  const [expanded, setExpanded] = useState(false);
  const size = useVortonTouch() ? "md" : "sm";
  const toggle = useCallback(() => setExpanded((value) => !value), []);
  // An open request shows its whole plan: the owner approves exactly these facts.
  const reviewing = job.status === "pending" || job.status === "approved";
  return (
    <View
      style={[styles.cardBody, settingsStyles.rowBorder]}
      testID={`session-host-request-${job.id}`}
      {...(anchored ? healthCardAnchorProps("host", "session-host") : null)}
    >
      <View style={styles.requestHeader}>
        <Text style={settingsStyles.rowTitle}>{sessionHostOperationTitle(job.operation)}</Text>
        <RequestStatusBadge job={job} superseded={superseded} recoveryLabel="Needs recovery" />
      </View>
      <FailedRequestNote
        job={job}
        superseded={superseded}
        model={model}
        busy={busy}
        dismissQueue={dismissQueue}
        noun="session host request"
      />
      <Text style={styles.text}>{sessionHostReviewSummary(job)}</Text>
      <Text style={styles.text}>{job.reason}</Text>
      {reviewing ? null : (
        <Button variant="ghost" size={size} onPress={toggle} {...disclosureProps(expanded)}>
          Details
        </Button>
      )}
      {reviewing || expanded ? (
        <Text selectable style={styles.text}>
          {[job.detail, ...sessionHostPlanLines(job)].join("\n")}
        </Text>
      ) : null}
      {reviewing ? (
        <ActionFooter style={styles.actions}>
          {(["approve", "cancel"] as SessionHostAction[]).map((action) => (
            <SessionHostActionButton
              key={action}
              job={job}
              model={model}
              action={action}
              busy={busy}
            />
          ))}
        </ActionFooter>
      ) : null}
    </View>
  );
}

function SessionHostActionButton({
  job,
  model,
  action,
  busy,
}: {
  job: SessionHostJob;
  model: InstallationPanelModel;
  action: SessionHostAction;
  busy: boolean;
}) {
  const size = useVortonTouch() ? "md" : "sm";
  const onPress = useCallback(() => {
    void model.decideSessionHost(job, action);
  }, [model, job, action]);
  return (
    <RestartActionButton
      testID={`session-host-${job.id}-${action}`}
      size={size}
      variant={action === "approve" ? "destructive" : "outline"}
      disabledReason={sessionHostActionDisabledReason(job, action, { busy, unlocked: true })}
      onPress={onPress}
    >
      {action === "approve" ? "Approve" : "Cancel"}
    </RestartActionButton>
  );
}

function RestartActionButton({
  disabledReason,
  ...props
}: ComponentProps<typeof Button> & { disabledReason: string | null }) {
  const touch = useVortonTouch();
  const style = useMemo(() => [styles.reviewControl(touch), props.style], [props.style, touch]);
  const textStyle = useMemo(() => [styles.reviewControlText, props.textStyle], [props.textStyle]);
  if (!disabledReason) return <Button {...props} style={style} textStyle={textStyle} />;
  // A separate hit target avoids browsers suppressing taps on a disabled descendant.
  return (
    <Tooltip enabledOnMobile>
      <View style={styles.disabledAction}>
        <Button
          {...props}
          style={style}
          textStyle={textStyle}
          disabled
          accessible={false}
          focusable={false}
        />
        <TooltipTrigger
          style={StyleSheet.absoluteFillObject}
          accessibilityRole="button"
          accessibilityLabel={`Why ${String(props.children)} is unavailable`}
          accessibilityHint={disabledReason}
          testID={`${props.testID}-explanation`}
        />
      </View>
      <TooltipContent maxWidth={360} testID={`${props.testID}-tooltip`}>
        <Text style={styles.text}>{disabledReason}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

function DevRepairAction({
  job,
  model,
  busy,
}: {
  job: RestartJob;
  model: InstallationPanelModel;
  busy: boolean;
}) {
  const state = useSyncExternalStore(model.subscribe, model.getState, model.getState);
  const prepare = useCallback(() => {
    void model.prepareDevRepair(job);
  }, [job, model]);
  if (
    job.target !== "container-daemon" ||
    job.sourceBatch?.status !== "conflict" ||
    !state.devRepair.available
  )
    return null;
  const preparing = state.devRepair.preparingIds.includes(job.id);
  return (
    <Button
      variant="outline"
      disabled={busy || preparing}
      onPress={prepare}
      testID={`dev-repair-${job.id}`}
    >
      {preparing ? "Preparing repair" : "Prepare container repair"}
    </Button>
  );
}

/** Reviewed plan operations run only after held turns finish, never when idle. */
function isPlanBound(job: RestartJob): boolean {
  return restartOperationView(job) !== undefined;
}

function finishLabel(job: RestartJob): string {
  return restartOperationView(job)?.finishLabel ?? "Finish turns and restart";
}

/** The approval a pending request without source offers: an immediate exact-plan
 * approval when there is no work to finish, otherwise Finish turns. */
function PendingApprovalAction({
  job,
  busy,
  gracefulRestarts,
  approve,
  finish,
}: {
  job: RestartJob;
  busy: boolean;
  gracefulRestarts: boolean;
  approve: () => void;
  finish: () => void;
}) {
  if (job.engineRecoveryPlanSha256)
    return (
      <RestartActionButton
        variant="destructive"
        disabledReason={busy ? "Request in progress" : null}
        onPress={approve}
        testID={`restart-recover-${job.id}`}
      >
        Recover Docker now, interrupt unknown work
      </RestartActionButton>
    );
  if (supervisorRepairNeedsImmediateApproval(job))
    return (
      <RestartActionButton
        variant="destructive"
        disabledReason={busy ? "Request in progress" : null}
        onPress={approve}
        testID={`restart-supervisor-now-${job.id}`}
      >
        Repair unresponsive legacy container now
      </RestartActionButton>
    );
  return (
    <RestartActionButton
      variant="outline"
      disabledReason={restartActionDisabledReason(
        job,
        "finish",
        busy,
        Boolean(gracefulRestarts && job.impact?.gracefulRestartSupported),
      )}
      onPress={finish}
      testID={`restart-finish-${job.id}`}
    >
      {finishLabel(job)}
    </RestartActionButton>
  );
}

export function RestartActions({
  job,
  model,
  busy,
  historical,
}: {
  job: RestartJob;
  model: InstallationPanelModel;
  busy: boolean;
  historical: boolean;
}) {
  const installation = readExecutionInstallation();
  const toast = useToast();
  const pending = job.status === "pending";
  const queued = job.status === "approved" && job.whenIdle;
  const source = Boolean(job.update || job.sourceBatch);
  const install = useCallback(() => {
    void confirmDialog({
      title: "Approve restart?",
      message: job.reason,
      confirmLabel: "Approve restart",
      destructive: true,
    })
      .then((confirmed) => (confirmed ? model.decide(job, "approve") : undefined))
      .catch((error) => toast.error(toErrorMessage(error)));
  }, [job, model, toast]);
  const queue = useCallback(() => {
    void model.decide(job, "approve-when-idle");
  }, [job, model]);
  const finish = useCallback(() => {
    void confirmDialog({
      title: "Finish turns and restart?",
      message: "Current turns can finish before this environment restarts. New work waits.",
      confirmLabel: "Finish turns and restart",
    })
      .then((confirmed) => (confirmed ? model.decide(job, "finish-current-turns") : undefined))
      .catch((error) => toast.error(toErrorMessage(error)));
  }, [job, model, toast]);
  const cancel = useCallback(() => {
    void model.decide(job, pending ? "reject" : "cancel");
  }, [job, model, pending]);
  if (historical) return null;
  return (
    <>
      {pending && source ? (
        <ActionFooter style={styles.actions}>
          <RestartActionButton
            variant="destructive"
            disabledReason={restartActionDisabledReason(job, "install", busy)}
            onPress={install}
            testID={`restart-install-${job.id}`}
          >
            Install update and restart
          </RestartActionButton>
          <DevRepairAction job={job} model={model} busy={busy} />
          <Button variant="ghost" disabled={busy} onPress={cancel}>
            Cancel update
          </Button>
        </ActionFooter>
      ) : null}
      {pending && !source ? (
        <ActionFooter style={styles.actions}>
          {!isPlanBound(job) ? (
            <RestartActionButton
              variant="outline"
              disabledReason={restartActionDisabledReason(
                job,
                "idle",
                busy,
                Boolean(installation?.idleRestarts && job.impact?.idleRestartSupported),
              )}
              onPress={queue}
              testID={`restart-queue-${job.id}`}
            >
              Restart when idle
            </RestartActionButton>
          ) : null}
          <PendingApprovalAction
            job={job}
            busy={busy}
            gracefulRestarts={Boolean(installation?.gracefulRestarts)}
            approve={install}
            finish={finish}
          />
          <Button variant="ghost" disabled={busy} onPress={cancel}>
            Cancel
          </Button>
        </ActionFooter>
      ) : null}
      {queued ? (
        <ActionFooter style={styles.actions}>
          <Button variant="ghost" disabled={busy} onPress={cancel}>
            Cancel
          </Button>
        </ActionFooter>
      ) : null}
      <RestartEscalation job={job} model={model} busy={busy} />
    </>
  );
}

function restartTargetLabel(job: RestartJob): string {
  const view = restartOperationView(job);
  return view?.cardTarget ?? view?.target ?? (job.target === "host" ? "Host" : "Legacy container");
}

function RestartDetails({ job }: { job: RestartJob }) {
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((value) => !value), []);
  const controlSize = useVortonTouch() ? "md" : "sm";
  const source = Boolean(job.update || job.sourceBatch);
  const operation = restartOperationView(job);
  return (
    <View>
      <Button
        variant="ghost"
        size={controlSize}
        onPress={toggle}
        {...disclosureProps(expanded)}
        testID={`restart-details-${job.id}`}
      >
        Details
      </Button>
      {expanded ? (
        <SettingsExpansion>
          {source ? <SourceUpdateDetails job={job} /> : <RestartActivity job={job} />}
          {!source ? <Text style={styles.text}>{job.reason}</Text> : null}
          {operation ? (
            <Text selectable style={styles.text}>
              {operation.detail(job[operation.field]!)}
            </Text>
          ) : null}
          {job.factoryRuntimeRecoveryOf ? (
            <Text selectable style={styles.text}>
              Recover the unresolved startup selection from request {job.factoryRuntimeRecoveryOf}.
              This plan must reconcile the retained selection before restarting the legacy
              container.
            </Text>
          ) : null}
          {job.factoryRuntimeRecoveredBy ? (
            <Text selectable style={styles.text}>
              Recovery verified by request {job.factoryRuntimeRecoveredBy}.
            </Text>
          ) : null}
        </SettingsExpansion>
      ) : null}
    </View>
  );
}

function SourceContribution({
  item,
}: {
  item: NonNullable<RestartJob["sourceBatch"]>["contributions"][number];
}) {
  return (
    <View>
      <Text style={styles.text}>
        {item.reason} ({item.status})
      </Text>
      <Text selectable style={styles.text}>
        {item.update.sourceCommit}
      </Text>
      {item.status === "conflict" || item.status === "invalid" ? (
        <Text selectable style={styles.error}>
          {item.detail}
        </Text>
      ) : null}
    </View>
  );
}

function SourceUpdateDetails({ job }: { job: RestartJob }) {
  const [historyVisible, setHistoryVisible] = useState(false);
  const toggleHistory = useCallback(() => setHistoryVisible((value) => !value), []);
  const controlSize = useVortonTouch() ? "md" : "sm";
  const contributions = job.sourceBatch?.contributions ?? [];
  const current = contributions.filter((item) => item.status !== "superseded");
  const history = contributions.filter((item) => item.status === "superseded");
  return (
    <View style={styles.historyItem}>
      {job.sourceBatch ? (
        <>
          {current.map((item) => (
            <SourceContribution key={item.id} item={item} />
          ))}
          {history.length ? (
            <View>
              <Button
                variant="ghost"
                size={controlSize}
                onPress={toggleHistory}
                {...disclosureProps(historyVisible)}
                testID={`source-history-${job.id}`}
              >
                {`Previous submissions (${history.length})`}
              </Button>
              {historyVisible ? (
                <SettingsExpansion>
                  {history.map((item) => (
                    <SourceContribution key={item.id} item={item} />
                  ))}
                </SettingsExpansion>
              ) : null}
            </View>
          ) : null}
        </>
      ) : null}
      {job.update ? (
        <Text selectable style={styles.text}>
          {job.target === "host"
            ? "Install interface and Host daemon"
            : "Install legacy container daemon"}{" "}
          from source {job.update.sourceCommit}
          {"\n"}Bundle SHA-256: {job.update.sha256}
          {"\n"}
          {job.target === "host"
            ? "Approval allows this code and its build scripts to run on Host. The coordinator stays on its current version."
            : "Approval allows this code and its build scripts to run inside the legacy container. The existing container and supervisor remain running. Host and the shared interface are not updated."}
        </Text>
      ) : null}
    </View>
  );
}

function RestartEscalation({
  job,
  model,
  busy,
}: {
  job: RestartJob;
  model: InstallationPanelModel;
  busy: boolean;
}) {
  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    setTimedOut(false);
    const deadline = restartForceDeadline(job);
    if (deadline === null) return;
    const delay = Math.max(0, deadline - Date.now());
    const timer = setTimeout(() => setTimedOut(true), delay);
    return () => clearTimeout(timer);
  }, [job]);
  return timedOut ? <ForceRestartButton job={job} model={model} busy={busy} /> : null;
}

function ForceRestartButton({
  job,
  model,
  busy,
}: {
  job: RestartJob;
  model: InstallationPanelModel;
  busy: boolean;
}) {
  const force = useCallback(async () => {
    const confirmed = await confirmDialog({
      title: `Force restart ${restartTargetLabel(job)}?`,
      message: "Running tasks will be interrupted and terminals may disconnect.",
      confirmLabel: "Force restart now",
      destructive: true,
    });
    if (confirmed) await model.decide(job, "approve");
  }, [job, model]);
  return (
    <Button
      variant="destructive"
      disabled={busy}
      onPress={force}
      testID={`restart-force-${job.id}`}
    >
      Force restart now
    </Button>
  );
}

const HOLDERS_SHOWN = 8;

/** The agents a waiting restart holds for, so the owner can see who to finish or stop. */
function RestartHolders({ agents }: { agents: NonNullable<RestartJob["impact"]>["agents"] }) {
  const hidden = agents.length - HOLDERS_SHOWN;
  return (
    <View testID="restart-holders">
      {agents.slice(0, HOLDERS_SHOWN).map((agent) => (
        <Text key={agent.id} style={styles.text} numberOfLines={1}>
          {agent.title === agent.id ? agent.id : `${agent.title} (${agent.id.slice(0, 8)})`}
        </Text>
      ))}
      {hidden > 0 ? <Text style={styles.text}>{`and ${hidden} more`}</Text> : null}
    </View>
  );
}

function RestartActivity({ job }: { job: RestartJob }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (job.status !== "approved" || !job.whenIdle) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [job.status, job.whenIdle]);
  const seconds = Math.max(
    0,
    Math.floor((now - Date.parse(job.approvedAt ?? job.createdAt)) / 1000),
  );
  const elapsed = `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m ${seconds % 60}s`;
  return (
    <View style={styles.historyItem}>
      {job.status === "approved" && job.whenIdle ? (
        <Text style={styles.text}>Waiting {elapsed}</Text>
      ) : null}
      {job.impact ? (
        <>
          <Text style={styles.text}>
            {job.impact.error ||
              `${job.impact.agents.length} active threads · ${job.impact.pendingStarts} starting`}
          </Text>
          {!job.impact.error && job.impact.agents.length > 0 ? (
            <RestartHolders agents={job.impact.agents} />
          ) : null}
          {!job.impact.idleRestartSupported && !job.impact.error ? (
            <Text style={styles.text}>
              This daemon needs an update before queued idle restarts can run.
            </Text>
          ) : null}
        </>
      ) : (
        <Text style={styles.text}>Checking affected agents…</Text>
      )}
    </View>
  );
}

const NO_SUBSCRIPTION = () => () => {};

/**
 * Restart requests waiting on the owner, for the Settings attention strip.
 * Locked controls only expose the summary count.
 */
export function useRestartsAwaitingApproval(): number {
  const model = getInstallationPanel(useHostRegistryLoaded());
  const getState = useCallback(() => model?.getState() ?? null, [model]);
  const state = useSyncExternalStore(model?.subscribe ?? NO_SUBSCRIPTION, getState, getState);
  if (!state) return 0;
  return state.unlocked ? state.pendingJobs.length : (state.restartSummary?.requested ?? 0);
}

export function InstallationRestartBanner({
  placement = "sidebar",
  onBeforeNavigate,
}: {
  placement?: "floating" | "sidebar" | "rail";
  onBeforeNavigate?: () => void;
}) {
  const model = useInstallationSystemModel();
  // The collapsed rail shows the System icon. The wide sidebar lists every System item as a row
  // of its Questions list instead, and the floating placement renders nothing.
  if (!model || placement !== "rail") return null;
  return <SystemAttentionNoticeBody model={model} onBeforeNavigate={onBeforeNavigate} />;
}

/**
 * What "System needs attention" counts and lists, by the same rules everywhere: the
 * installation's own items the sidebar does not ask elsewhere, plus the rows the Health list
 * last published. No provider query runs from here.
 */
export function useSystemAttention(model: InstallationPanelModel | null) {
  const getState = useCallback(() => model?.getState() ?? null, [model]);
  const state = useSyncExternalStore(model?.subscribe ?? NO_SUBSCRIPTION, getState, getState);
  const client = useInstallationOwnerClient();
  const upgrades = useInstallationUpgradeStatus(client);
  const extras = useHealthExtrasCount();
  const coordinator = useCoordinatorDecisions();
  const items = [
    ...coordinator,
    ...systemHealthItems(state, upgradesStillOpen(upgrades.data), upgrades.data),
  ];
  const { count, fault, title, label } = systemAttentionSummary(items, extras);
  // Access unlocks before the first refresh fills the lists; until then a missing item says nothing.
  const loaded = Boolean(state?.unlocked && state.lastUpdatedAt);
  return { items, count, fault, title, label, locked: !state?.unlocked, loaded };
}

/** Opens the System health list: an open settings page jumps there, else it is navigated to. */
export function useOpenSystemHealth(onBeforeNavigate?: () => void) {
  const router = useRouter();
  // An open settings page scrolls to the health list and focuses it. Pushing a route there would
  // stack a second settings page over the first, and do nothing when System is already named.
  return useCallback(() => {
    onBeforeNavigate?.();
    if (!requestSettingsJump(SYSTEM_HEALTH_TARGET)) router.push(SYSTEM_HEALTH_ROUTE);
  }, [onBeforeNavigate, router]);
}
export const SystemAttentionNotice = InstallationRestartBanner;
/** The collapsed sidebar shows only the warning icon; its message moves to the tooltip. */
function SystemAttentionNoticeBody({
  model,
  onBeforeNavigate,
}: {
  model: InstallationPanelModel;
  onBeforeNavigate?: () => void;
}) {
  const open = useOpenSystemHealth(onBeforeNavigate);
  const { count, fault, label } = useSystemAttention(model);
  if (!count) return null;
  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          onPress={open}
          leftIcon={fault ? TriangleAlert : CircleDot}
          accessibilityLabel={label}
          testID="installation-restart-banner"
        />
      </TooltipTrigger>
      <TooltipContent side="right" align="center" offset={8}>
        <Text style={styles.systemNoticeText}>{label}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

const styles = StyleSheet.create((theme) => ({
  systemNoticeText: { fontSize: theme.fontSize.sm, color: theme.colors.foregroundMuted },
  reviewControl: (touch: boolean) => ({
    minHeight: touch ? CONTROL_HEIGHTS.md.xs : CONTROL_HEIGHTS.md.md,
    maxWidth: "100%",
    height: "auto",
    paddingVertical: theme.spacing[2],
  }),
  reviewControlText: { flexShrink: 1, textAlign: "center" },
  disabledAction: { position: "relative", alignSelf: "flex-start", maxWidth: "100%" },
  unlockRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  passwordInput: { flexGrow: 1, flexBasis: 200 },
  textInset: { padding: theme.spacing[4] },
  cardBody: { padding: theme.spacing[4], gap: theme.spacing[2] },
  // A line under a settings row, on the row's own left and right edges.
  cardNote: {
    marginTop: 0,
    paddingHorizontal: { xs: theme.spacing[4], md: theme.spacing[3] },
    paddingBottom: theme.spacing[3],
  },
  // On phones the field has its own line; the limit cuts this width to that line.
  domainField: { width: { xs: 480, md: 320 }, maxWidth: "100%" },
  welcomeForm: { gap: theme.spacing[4] },
  welcomeFormWide: { flexDirection: "row", gap: theme.spacing[6], alignItems: "stretch" },
  welcomeSignIn: { flex: 1, minWidth: 0, gap: theme.spacing[4] },
  passwordHelpWide: {
    flex: 1,
    minWidth: 0,
    marginTop: 0,
    paddingTop: 0,
    borderTopWidth: 0,
    borderLeftWidth: 1,
    borderLeftColor: theme.colors.border,
    paddingLeft: theme.spacing[6],
  },
  // The command box is the copy icon's hover group; CSS hover clears without pointer movement.
  passwordCommandHover: { position: "relative", ...hoverGroup("password-command") },
  passwordCopyHighlighted: groupHoverStyle("password-command", {
    backgroundColor: theme.colors.hoverFill,
  }),
  passwordCopy: {
    position: "absolute",
    top: 0,
    right: 0,
    width: 44,
    height: 44,
    paddingHorizontal: 0,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.md,
  },
  passwordHelp: {
    marginTop: theme.spacing[2],
    paddingTop: theme.spacing[6],
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
    gap: theme.spacing[3],
  },
  passwordHelpTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
  },
  passwordHelpText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    lineHeight: theme.fontSize.base * 1.5,
  },
  passwordCommand: {
    paddingRight: 52,
    minHeight: 44,
    padding: theme.spacing[4],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface0,
  },
  passwordCommandText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontFamily: theme.fontFamily.mono,
  },
  historyItem: { gap: theme.spacing[2] },
  sharedWorkflows: { gap: theme.spacing[4] },
  requestHeader: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  label: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  input: {
    minHeight: 44,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.md,
    paddingHorizontal: theme.spacing[3],
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    backgroundColor: theme.colors.surface0,
  },
  text: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  error: { color: theme.colors.destructive, fontSize: theme.fontSize.base },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
}));
