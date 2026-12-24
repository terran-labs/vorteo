import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { useWindowDimensions } from "@/appearance/interface-geometry";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { CARD_NO_SHADOW } from "@/styles/depth";
import { router } from "expo-router";
import { ChevronDown } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { EnvironmentPresetMenu } from "@/agent-profiles/environment-preset-menu";
import {
  useAgentProfilePicker,
  type AgentProfileApplyTarget,
  type AgentProfilePicker,
  type ProfileApplyChoices,
} from "@/agent-profiles/internal/use-agent-profile-picker";
import { useAgentProfiles } from "@/agent-profiles/internal/use-agent-profiles";
import { PresetControls } from "@/agent-profiles/preset-controls";
import { StatusMark } from "@/components/status-mark";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { Button } from "@/components/ui/button";
import { Combobox, type ComboboxDesktopPlacement } from "@/components/ui/combobox";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useHostFeature } from "@/runtime/host-features";
import { readExecutionInstallation } from "@/execution-installation/policy";
import {
  isEnvironmentAllowed,
  isProfileAllowed,
  readProjectPolicy,
} from "@/projects/project-policy";
import { FLOATING_PANEL_INSET } from "@/styles/floating-panel";
import type { Theme } from "@/styles/theme";
import { useVortonTouch } from "@/vorton-touch";
import { resolveProviderRecoveryState } from "./recovery-state";

const PROFILE_SNAP_POINTS = ["90%"];
const PROFILE_PICKER_HEIGHT = 520;
const PROFILE_PICKER_INSET = 16;
const EMPTY_OPTIONS: [] = [];
const RecoverySpinner = withUnistyles(LoadingSpinner);
const mutedSpinner = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

interface LoadRecoveryProps {
  serverId: string;
  agentId: string;
  provider?: string;
  profile?: { id: string; name: string } | null;
  model?: string | null;
  errorMessage?: string | null;
  lastError?: string | null;
  onRecovered: () => void;
}

export function AgentProviderRecoveryFooter(props: LoadRecoveryProps) {
  const { t } = useTranslation();
  const canRecover = useHostFeature(props.serverId, "agentProviderRecovery");
  return (
    <View style={styles.footer} testID="agent-provider-recovery-footer">
      {canRecover ? (
        <AgentProviderRecovery {...props} />
      ) : (
        <Text style={styles.body}>{t("agentPanel.states.providerUnavailable")}</Text>
      )}
    </View>
  );
}

export function AgentProviderRecovery({
  serverId,
  agentId,
  provider,
  profile,
  model,
  errorMessage,
  lastError,
  onRecovered,
}: LoadRecoveryProps) {
  const stackActions = useVortonTouch();
  const { config } = useDaemonConfig(serverId);
  const { entries, isLoading } = useProvidersSnapshot(serverId, { cwd: null });
  const { profiles } = useAgentProfiles(serverId);
  const availableProviders = useMemo(
    () =>
      (entries ?? [])
        .filter(
          (entry) =>
            entry.enabled &&
            entry.status === "ready" &&
            config?.providers[entry.provider]?.enabled !== false &&
            config?.providers[entry.provider]?.removed !== true,
        )
        .map((entry) => entry.provider),
    [config?.providers, entries],
  );
  const target = useMemo<AgentProfileApplyTarget>(
    () => ({ kind: "agent", agentId, availableModeIds: null }),
    [agentId],
  );
  const recovery = useMemo(() => ({ onRecovered }), [onRecovered]);
  const picker = useAgentProfilePicker({ serverId, availableProviders, target, recovery });
  const state = resolveProviderRecoveryState({
    provider,
    profile,
    model,
    errorMessage,
    lastError,
    daemonConfig: config,
    providerEntries: entries,
    isLoadingProviders: isLoading,
    profiles,
    availableProviders,
  });

  const quickSwitch = getAllowedSwitch(state.recommendedSwitch, config, profiles, picker, serverId);

  return (
    <View style={styles.elevation} testID="agent-provider-recovery">
      <View style={styles.card}>
        <RecoveryExplanation state={state} />
        <RecoveryActions
          state={state}
          serverId={serverId}
          picker={picker}
          quickSwitch={quickSwitch}
          stackActions={stackActions}
        />
      </View>
      {picker?.handoffElement}
    </View>
  );
}

type RecoveryState = ReturnType<typeof resolveProviderRecoveryState>;

/** Any load error that can recover: pick another profile for the thread. */
export function AgentLoadRecovery({
  serverId,
  agentId,
  onRecovered,
}: Pick<LoadRecoveryProps, "serverId" | "agentId" | "onRecovered">) {
  const { t } = useTranslation();
  const { entries } = useProvidersSnapshot(serverId, { cwd: null });
  const availableProviders = useMemo(
    () =>
      (entries ?? [])
        .filter((entry) => entry.enabled && entry.status === "ready")
        .map((entry) => entry.provider),
    [entries],
  );
  const target = useMemo<AgentProfileApplyTarget>(
    () => ({ kind: "agent", agentId, availableModeIds: null }),
    [agentId],
  );
  const recovery = useMemo(() => ({ onRecovered }), [onRecovered]);
  const picker = useAgentProfilePicker({ serverId, availableProviders, target, recovery });
  return (
    <View style={styles.loadContainer} testID="agent-provider-recovery">
      <Text style={styles.loadMessage}>{t("agentPanel.states.providerRecovery")}</Text>
      {picker ? (
        <PresetControls serverId={serverId} profiles={picker} disabled={false} />
      ) : (
        <Text style={styles.loadMessage}>{t("agentPanel.states.loadingProviders")}</Text>
      )}
      {picker?.handoffElement}
    </View>
  );
}

function getAllowedSwitch(
  suggested: RecoveryState["recommendedSwitch"],
  config: ReturnType<typeof useDaemonConfig>["config"],
  profiles: ReturnType<typeof useAgentProfiles>["profiles"],
  picker: AgentProfilePicker | null,
  serverId: string,
) {
  if (!picker || !suggested) return null;
  const profile = profiles?.find((item) => item.id === suggested.profileId);
  if (!profile) return null;
  const policy = readProjectPolicy(config, picker.projectPath);
  const environment = readExecutionInstallation()?.environments.find(
    (item) => item.serverId === serverId,
  )?.kind;
  if (environment && profile.excludedEnvironments?.includes(environment)) return null;
  if (!isEnvironmentAllowed(policy, environment) || !isProfileAllowed(policy, profile)) return null;
  return isProfileAllowed(policy, { id: profile.id, provider: suggested.targetProvider })
    ? suggested
    : null;
}

function RecoveryExplanation({ state }: { state: RecoveryState }) {
  const { t } = useTranslation();
  const { diagnosis } = state;
  const warning =
    diagnosis === "noAccounts" || diagnosis === "disabled" || diagnosis === "not_ready";
  const pill = useMemo(() => [styles.pill, warning && styles.warningPill], [warning]);
  const status = useMemo(() => [styles.body, warning && styles.warningText], [warning]);
  const previous = useMemo(() => [styles.pill, styles.previousPill], []);
  const account = state.accountLabel ?? t("agentPanel.states.recovery.account");

  return (
    <>
      <View style={styles.header}>
        {diagnosis !== "loading" && (
          <View style={pill}>
            {warning && <StatusMark state="needs_input" surface="surface1" />}
            <Text style={status}>{t(`agentPanel.states.recovery.${diagnosis}.status`)}</Text>
          </View>
        )}
        <Text accessibilityRole="header" style={styles.headline}>
          {t(`agentPanel.states.recovery.${diagnosis}.headline`, { account })}
        </Text>
        {state.previousSummary && (
          <View style={previous}>
            <Text style={styles.body}>
              {t("agentPanel.states.recovery.previous", { summary: state.previousSummary })}
            </Text>
          </View>
        )}
      </View>
      <Text style={styles.body}>
        {t(`agentPanel.states.recovery.${diagnosis}.body`, { account })}
      </Text>
      {state.detail && <Text style={styles.body}>{state.detail}</Text>}
    </>
  );
}

interface RecoveryActionsProps {
  state: RecoveryState;
  serverId: string;
  picker: AgentProfilePicker | null;
  quickSwitch: RecoveryState["recommendedSwitch"];
  stackActions: boolean;
}

function RecoveryActions({
  state,
  serverId,
  picker,
  quickSwitch,
  stackActions,
}: RecoveryActionsProps) {
  const { t } = useTranslation();
  const { hasAnyReadyAccount, isCatalogSettling, settingsRoute } = state;
  const checkingAccounts = !hasAnyReadyAccount && isCatalogSettling;
  const noAccounts = state.diagnosis === "noAccounts";
  const openSettings = useCallback(() => router.push(settingsRoute), [settingsRoute]);
  const layout = useMemo(
    () => [styles.actions, stackActions && styles.stackedActions],
    [stackActions],
  );
  const settingsStyle = useMemo(
    () => (stackActions ? styles.touchButton : [styles.desktopButton, styles.desktopSettings]),
    [stackActions],
  );

  return (
    <View style={layout}>
      {(checkingAccounts || (hasAnyReadyAccount && !picker)) && (
        <View style={styles.checking} accessibilityLiveRegion="polite">
          <RecoverySpinner size="small" uniProps={mutedSpinner} />
          <Text style={styles.body}>
            {checkingAccounts
              ? t("agentPanel.states.recovery.checkingAccounts")
              : t("agentPanel.states.recovery.loadingProfiles")}
          </Text>
        </View>
      )}
      {noAccounts && (
        <Button
          variant="default"
          style={stackActions ? styles.touchButton : styles.desktopButton}
          onPress={openSettings}
          testID="agent-provider-recovery-settings"
        >
          {t("agentPanel.states.recovery.openSettings")}
        </Button>
      )}
      {hasAnyReadyAccount && picker && (
        <RecoveryProfileChooser
          serverId={serverId}
          picker={picker}
          quickSwitch={quickSwitch}
          stackActions={stackActions}
        />
      )}
      {hasAnyReadyAccount && state.canOpenAccountSettings && (
        <Button
          variant="ghost"
          style={settingsStyle}
          onPress={openSettings}
          testID="agent-provider-recovery-settings"
        >
          {t("agentPanel.states.recovery.settings")}
        </Button>
      )}
    </View>
  );
}

interface RecoveryProfileChooserProps {
  serverId: string;
  picker: AgentProfilePicker;
  quickSwitch: RecoveryState["recommendedSwitch"];
  stackActions: boolean;
}

function RecoveryProfileChooser({
  serverId,
  picker,
  quickSwitch,
  stackActions,
}: RecoveryProfileChooserProps) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const { width, height } = useWindowDimensions();
  const panelActive = useRetainedPanelActive();
  const [open, setOpen] = useState(false);
  const [fit, setFit] = useState<{ placement: ComboboxDesktopPlacement; height: number }>({
    placement: "top-start",
    height: PROFILE_PICKER_HEIGHT,
  });
  const [openedAt, setOpenedAt] = useState(0);
  const anchorRef = useRef<View>(null);
  const expanded = useMemo(() => ({ expanded: open }), [open]);
  const buttonStyle = stackActions ? styles.touchButton : styles.desktopButton;
  const closePicker = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (!panelActive) setOpen(false);
  }, [panelActive]);

  const openPicker = useCallback(() => {
    setOpenedAt(Date.now());
    const anchor = anchorRef.current;
    if (!anchor || isCompact) {
      setOpen(true);
      return;
    }
    anchor.measureInWindow((_x, top, _width, anchorHeight) => {
      const above = top - PROFILE_PICKER_INSET;
      const below = height - top - anchorHeight - PROFILE_PICKER_INSET;
      setFit({
        placement: above >= below ? "top-start" : "bottom-start",
        height: Math.max(0, Math.min(PROFILE_PICKER_HEIGHT, Math.max(above, below))),
      });
      setOpen(true);
    });
  }, [height, isCompact]);

  const select = useCallback(
    (id: string, choices?: ProfileApplyChoices) => {
      if (picker.isApplying) return;
      picker.applyProfile(id, choices);
      closePicker();
    },
    [picker, closePicker],
  );

  const applyQuickSwitch = useCallback(() => {
    if (quickSwitch) select(quickSwitch.profileId, { provider: quickSwitch.targetProvider });
  }, [quickSwitch, select]);

  return (
    <>
      {quickSwitch && (
        <Button
          variant="default"
          style={buttonStyle}
          disabled={picker.isApplying}
          onPress={applyQuickSwitch}
          testID="agent-provider-recovery-quick-switch"
        >
          {t("agentPanel.states.recovery.quickSwitch", {
            profile: quickSwitch.profileName,
            account: quickSwitch.targetAccountLabel,
          })}
        </Button>
      )}
      <View ref={anchorRef} collapsable={false} style={styles.anchor}>
        <Button
          variant={quickSwitch ? "secondary" : "default"}
          style={buttonStyle}
          leftIcon={ChevronDown}
          disabled={picker.isApplying}
          accessibilityState={expanded}
          onPress={openPicker}
          testID="agent-preset-selector"
        >
          {quickSwitch
            ? t("agentPanel.states.recovery.chooseAnotherProfile")
            : t("agentPanel.states.recovery.chooseProfile")}
        </Button>
      </View>
      <Combobox
        options={EMPTY_OPTIONS}
        value=""
        onSelect={select}
        open={open && panelActive}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        title=""
        mobileSnapPoints={PROFILE_SNAP_POINTS}
        desktopPlacement={fit.placement}
        desktopFixedHeight={fit.height}
        desktopMinWidth={Math.min(1040, width - 32)}
        desktopPreventInitialFlash
        desktopLockWidth
        desktopChildrenScrollEnabled={false}
        mobileChildrenScrollEnabled={false}
        keepOpenOnSelect
      >
        <EnvironmentPresetMenu
          key={`${open}-${isCompact}`}
          serverId={serverId}
          profiles={picker}
          compact={isCompact}
          disabled={Boolean(picker.isApplying)}
          now={openedAt}
          onApply={select}
          onClose={closePicker}
        />
      </Combobox>
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  loadContainer: {
    alignItems: "center",
    gap: theme.spacing[3],
    maxWidth: 480,
    marginTop: theme.spacing[4],
    paddingHorizontal: theme.spacing[4],
  },
  loadMessage: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    textAlign: "center",
  },
  footer: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    alignSelf: "center",
    paddingHorizontal: FLOATING_PANEL_INSET,
    paddingBottom: FLOATING_PANEL_INSET,
  },
  elevation: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    alignSelf: "center",
    borderRadius: theme.borderRadius["2xl"],
    backgroundColor: theme.colors.surface1,
    ...(theme.appearance ? CARD_NO_SHADOW : theme.shadow.md),
  },
  card: {
    overflow: "hidden",
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.controlBorder,
    borderRadius: theme.borderRadius["2xl"],
    padding: theme.spacing[3],
    gap: theme.spacing[2],
  },
  header: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  headline: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 1,
    gap: theme.spacing[1],
    maxWidth: "100%",
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.lg,
  },
  previousPill: { marginStart: "auto" },
  warningPill: { backgroundColor: theme.colors.statusWarningTint },
  warningText: { color: theme.colors.foreground },
  body: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  actions: {
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.divider,
    paddingTop: theme.spacing[3],
    marginTop: theme.spacing[1],
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  stackedActions: { flexDirection: "column", flexWrap: "nowrap", alignItems: "stretch" },
  anchor: { maxWidth: "100%" },
  touchButton: { minHeight: 44, width: "100%" },
  desktopButton: { minHeight: 36, maxWidth: "100%" },
  desktopSettings: { marginStart: "auto" },
  checking: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
}));
