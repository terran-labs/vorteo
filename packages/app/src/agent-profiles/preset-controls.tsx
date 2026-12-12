import { EnvironmentPresetMenu } from "./environment-preset-menu";
import { AccountDisconnectedIcon } from "@/provider-usage/reconnect-control";
import { RemainingRing } from "@/provider-usage/remaining-ring";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import { Text, View } from "react-native";
import { useWindowDimensions } from "@/appearance/interface-geometry";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { ComboboxTrigger } from "@/components/ui/combobox-trigger";
import { Combobox, type ComboboxDesktopPlacement } from "@/components/ui/combobox";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useProviderIcon } from "@/components/provider-icons";
import { AgentProfileGlyph } from "./internal/agent-profile-glyph";
import { resolveAgentProfileIconKey } from "./internal/profile-appearance";
import { usePresetData } from "./use-preset-data";
import type { AgentProfilePicker } from "./internal/use-agent-profile-picker";
import { useAgentProfiles } from "./internal/use-agent-profiles";
import { NEW_WORKSPACE_CARD_HEIGHT, useIsCompactFormFactor } from "@/constants/layout";
import { useVortonTouch } from "@/vorton-touch";
import { useCompactProfileName } from "./use-compact-profile-name";
import { canonicalProfileId } from "@getpaseo/protocol/provider-preferences";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { selectedPresetPresentation } from "./selected-preset-presentation";
import { presentationChoices } from "./presentation-choices";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";

const PROFILE_SNAP_POINTS = ["90%"];
const PendingSpinner = withUnistyles(LoadingSpinner, (theme) => ({
  color: theme.colors.foregroundMuted,
}));
const EMPTY_OPTIONS: { id: string; label: string }[] = [];

function resolveSelectedProviderId(input: {
  currentProvider?: string;
  selectedProvider?: string;
  definitions: AgentProfile[] | null;
  selectedProfileId?: string;
}): string | undefined {
  if (input.currentProvider) return input.currentProvider;
  if (input.selectedProvider) return input.selectedProvider;
  return input.definitions?.find((row) => row.id === input.selectedProfileId)?.provider;
}

function resolveSelectedProfileIcon(input: {
  selectedIcon?: string;
  definitions: AgentProfile[] | null;
  selectedProfileId?: string;
}): string | null {
  const raw =
    input.selectedIcon ||
    input.definitions?.find((row) => row.id === input.selectedProfileId)?.icon;
  return resolveAgentProfileIconKey(raw);
}

function PresetProviderGlyph({
  profileIcon,
  providerId,
  serverId,
  size,
}: {
  profileIcon?: string | null;
  providerId?: string;
  serverId: string | null;
  size: number;
}) {
  const ProviderIcon = useProviderIcon(providerId ?? "", serverId);
  if (profileIcon) return <AgentProfileGlyph icon={profileIcon} color="none" size={size} />;
  if (!providerId) return null;
  return <ProviderIcon size={size} color={styles.providerIcon.color} />;
}

function PresetStatusIcon({
  waiting,
  showWarning,
  showRing,
  remaining,
  stale,
  profileIcon,
  providerId,
  serverId,
}: {
  waiting: boolean;
  showWarning: boolean;
  showRing: boolean;
  remaining: number | null;
  stale: boolean;
  profileIcon?: string | null;
  providerId?: string;
  serverId: string | null;
}) {
  if (waiting) return <PendingSpinner size="small" style={styles.pendingRing} />;
  if (showWarning) return <AccountDisconnectedIcon />;
  if (showRing) {
    return (
      <RemainingRing remaining={remaining} stale={stale}>
        <PresetProviderGlyph
          profileIcon={profileIcon}
          providerId={providerId}
          serverId={serverId}
          size={11}
        />
      </RemainingRing>
    );
  }
  return (
    <PresetProviderGlyph
      profileIcon={profileIcon}
      providerId={providerId}
      serverId={serverId}
      size={16}
    />
  );
}

interface PresetControlsProps {
  inline?: boolean;
  serverId: string | null;
  profiles: AgentProfilePicker;
  selectedProfileId?: string;
  selectedProfileName?: string;
  activeProfileId?: string;
  existingConversation?: boolean;
  currentProvider?: string;
  currentModeId?: string | null;
  currentModel?: string | null;
  currentThinkingOptionId?: string | null;
  quotaPausedAt?: string;
  onEdit?: () => void;
  disabled: boolean;
  /** Opens the picker on behalf of an action outside the composer. */
  openRequested?: boolean;
  onOpenRequestHandled?: () => void;
  /**
   * Where the desktop picker opens. Above suits the composer at the bottom of the screen. "fit"
   * suits a control anywhere on a page: the picker opens on the side with room for all of it, or
   * else on the larger side, shortened to that side's space. Its detail list then scrolls inside
   * the picker while the Activate button stays in the window.
   */
  desktopPlacement?: ComboboxDesktopPlacement | "fit";
}

const PICKER_HEIGHT = 520;
// The combobox's collision padding and offset, so a fitted picker never touches the window edge.
const PICKER_MARGIN = 16;
/** The side and height a picker anchored at `top`..`bottom` fits in a window `windowHeight` tall. */
export function fitPresetPicker(input: { top: number; bottom: number; windowHeight: number }): {
  placement: ComboboxDesktopPlacement;
  height: number;
} {
  const below = input.windowHeight - input.bottom - PICKER_MARGIN;
  const above = input.top - PICKER_MARGIN;
  if (below >= PICKER_HEIGHT) return { placement: "bottom-start", height: PICKER_HEIGHT };
  if (above >= PICKER_HEIGHT) return { placement: "top-start", height: PICKER_HEIGHT };
  // The picker is portaled, so it never scrolls with the page: it must fit the side it opens on.
  const placement = below >= above ? "bottom-start" : "top-start";
  return { placement, height: Math.max(below, above) };
}
export function activePresetPicker(input: {
  enabled?: boolean;
  supported: boolean;
  picker: AgentProfilePicker | null;
}) {
  return input.enabled && input.supported ? input.picker : null;
}
/** Opens the picker, first fitting it to the window when the placement is "fit". */
function usePickerFit(
  desktopPlacement: ComboboxDesktopPlacement | "fit",
  anchorRef: RefObject<View | null>,
  setOpen: (open: boolean) => void,
) {
  const { height: windowHeight } = useWindowDimensions();
  const [fitted, setFitted] = useState<ReturnType<typeof fitPresetPicker> | null>(null);
  const show = useCallback(() => {
    const anchor = anchorRef.current;
    if (desktopPlacement !== "fit" || !anchor) {
      setOpen(true);
      return;
    }
    anchor.measureInWindow((_x, y, _width, height) => {
      setFitted(fitPresetPicker({ top: y, bottom: y + height, windowHeight }));
      setOpen(true);
    });
  }, [anchorRef, desktopPlacement, setOpen, windowHeight]);
  if (desktopPlacement !== "fit")
    return { show, placement: desktopPlacement, height: PICKER_HEIGHT };
  return {
    show,
    placement: fitted?.placement ?? ("bottom-start" as const),
    height: fitted?.height ?? PICKER_HEIGHT,
  };
}

export function PresetControls({
  inline = false,
  serverId,
  profiles,
  selectedProfileId: storedProfileId,
  selectedProfileName,
  activeProfileId,
  existingConversation,
  currentProvider,
  currentModel,
  currentModeId,
  currentThinkingOptionId,
  disabled,
  openRequested = false,
  onOpenRequestHandled,
  desktopPlacement = "top-start",
}: PresetControlsProps) {
  const [openedHere, setOpenedHere] = useState(false);
  const open = openedHere || openRequested;
  const setOpen = useCallback(
    (next: boolean) => {
      setOpenedHere(next);
      if (!next && openRequested) onOpenRequestHandled?.();
    },
    [openRequested, onOpenRequestHandled],
  );
  const panelActive = useRetainedPanelActive();
  const touch = useVortonTouch();
  const selectionDisabled = disabled || Boolean(profiles.isApplying);
  const controlsRef = useRef<View>(null);
  const triggerAccessibilityState = useMemo(
    () => ({ expanded: open, busy: Boolean(profiles.isApplying) }),
    [open, profiles.isApplying],
  );
  const [now, setNow] = useState(Date.now);
  const anchorRef = useRef<View>(null);
  const isCompact = useIsCompactFormFactor();
  const controlsStyle = useMemo(
    () => [
      styles.controls,
      touch && styles.touchControls,
      touch && isCompact && styles.centerControls,
    ],
    [touch, isCompact],
  );
  const { width } = useWindowDimensions();
  const { profiles: definitions, accountIndependent } = useAgentProfiles(serverId);
  const { entries } = useProvidersSnapshot(serverId, { cwd: null });
  const { config } = useDaemonConfig(serverId);
  const preferences = config?.sharedProviderPreferences;
  const selectedProfileId =
    storedProfileId && preferences && accountIndependent
      ? canonicalProfileId(storedProfileId, preferences, config.providers)
      : storedProfileId;
  const hasLocalEndpoint = profiles.rows.some((row) => Boolean(row.localEndpoint));
  const active = panelActive;
  const { view, resetCounts } = usePresetData(serverId, active);
  // Refresh visible usage in the background without gating the menu.
  const refreshRef = useRef(profiles.refreshStatus);
  refreshRef.current = profiles.refreshStatus;
  const refreshingRef = useRef(profiles.isRefreshingStatus);
  refreshingRef.current = profiles.isRefreshingStatus;
  const lastRefresh = useRef(0);
  useEffect(() => {
    if (!active) return;
    const tick = () => {
      const timestamp = Date.now();
      setNow(timestamp);
      if (hasLocalEndpoint && !refreshingRef.current && timestamp - lastRefresh.current >= 60_000) {
        lastRefresh.current = timestamp;
        refreshRef.current?.();
      }
    };
    tick();
    const timer = setInterval(tick, 15_000);
    return () => clearInterval(timer);
  }, [active, hasLocalEndpoint, serverId]);
  useEffect(() => {
    if (!active) setOpen(false);
  }, [active, setOpen]);
  const selected = profiles.rows.find((row) => row.id === selectedProfileId);
  const selectedProviderId = resolveSelectedProviderId({
    currentProvider,
    selectedProvider: selected?.provider,
    definitions,
    selectedProfileId,
  });
  const selectedProfileIcon = resolveSelectedProfileIcon({
    selectedIcon: selected?.icon,
    definitions,
    selectedProfileId,
  });
  const compactName = useCompactProfileName(controlsRef, isCompact);
  const presentation = presentationChoices({
    existingConversation,
    selectedProfileId,
    accountIndependent,
    providers: config?.providers ?? {},
    definitions,
    entries,
    currentProvider,
    currentModel,
    currentModeId,
    currentThinkingOptionId,
  });
  const { triggerLabel, showWarning, showRing, remaining, statusLabel, accessibilityLabel } =
    selectedPresetPresentation({
      compactName,
      selectedProfileId,
      selectedProfileName,
      currentProvider,
      selected,
      definitions,
      entries,
      view,
      now,
      resetCounts,
      ...presentation,
    });
  const fit = usePickerFit(desktopPlacement, anchorRef, setOpen);
  const show = fit.show;
  const select = useCallback(
    (
      id: string,
      choices?: Partial<Pick<AgentProfile, "provider" | "model" | "thinkingOptionId">>,
    ) => {
      if (disabled || profiles.isApplying) return;
      profiles.applyProfile(id, choices);
      setOpen(false);
    },
    [disabled, profiles, setOpen],
  );
  const closeMenu = useCallback(() => setOpen(false), [setOpen]);
  if (inline)
    return (
      <View
        style={isCompact ? styles.inlineCompact : styles.inline}
        testID="new-workspace-profile-selector"
      >
        <EnvironmentPresetMenu
          inline
          now={now}
          serverId={serverId}
          profiles={profiles}
          selectedId={selectedProfileId}
          compact={isCompact}
          disabled={selectionDisabled}
          onApply={select}
          onClose={closeMenu}
          currentProvider={currentProvider}
          currentModel={currentModel}
          currentThinkingOptionId={currentThinkingOptionId}
        />
      </View>
    );
  return (
    <View ref={controlsRef} style={controlsStyle} testID="preset-controls">
      <View ref={anchorRef} collapsable={false} style={styles.trigger}>
        <ComboboxTrigger
          style={styles.toolbarTrigger}
          accessibilityRole="button"
          accessibilityState={triggerAccessibilityState}
          onPress={show}
          disabled={selectionDisabled}
          accessibilityLabel={accessibilityLabel}
          testID="agent-preset-selector"
        >
          <PresetStatusIcon
            waiting={Boolean(profiles.isApplying)}
            showWarning={showWarning}
            showRing={showRing}
            remaining={remaining}
            stale={Boolean(statusLabel)}
            profileIcon={selectedProfileIcon}
            providerId={selectedProviderId}
            serverId={serverId}
          />
          <Text style={styles.toolbarText} numberOfLines={1}>
            {triggerLabel}
          </Text>
        </ComboboxTrigger>
      </View>
      <Combobox
        options={EMPTY_OPTIONS}
        value={selectedProfileId ?? ""}
        onSelect={select}
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        title=""
        mobileSnapPoints={PROFILE_SNAP_POINTS}
        desktopPlacement={fit.placement}
        desktopMinWidth={Math.min(1040, width - 32)}
        desktopFixedHeight={fit.height}
        desktopPreventInitialFlash
        desktopLockWidth
        desktopChildrenScrollEnabled={false}
        mobileChildrenScrollEnabled={false}
        keepOpenOnSelect
      >
        <EnvironmentPresetMenu
          now={now}
          key={`${open}-${isCompact}`}
          serverId={serverId}
          profiles={profiles}
          selectedId={selectedProfileId}
          activeProfileId={
            activeProfileId && preferences && accountIndependent
              ? canonicalProfileId(activeProfileId, preferences, config.providers)
              : activeProfileId
          }
          compact={isCompact}
          disabled={selectionDisabled}
          onApply={select}
          onClose={closeMenu}
          currentProvider={currentProvider}
          currentModel={currentModel}
          currentThinkingOptionId={currentThinkingOptionId}
        />
      </Combobox>
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  inline: {
    height: NEW_WORKSPACE_CARD_HEIGHT,
    maxHeight: "100%",
    flexShrink: 1,
    minHeight: 0,
    width: "100%",
  },
  inlineCompact: { height: 340, maxHeight: "100%", flexShrink: 1, minHeight: 0, width: "100%" },
  touchControls: { flexShrink: 1, flexWrap: "nowrap" },
  centerControls: { flex: 1, justifyContent: "flex-start", marginHorizontal: 0 },
  controls: {
    minWidth: 0,
    flexShrink: 1,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  trigger: { minWidth: 0, maxWidth: 360, flexShrink: 1 },
  toolbarText: {
    minWidth: 0,
    flexShrink: 1,
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
  },
  toolbarTrigger: {
    gap: theme.spacing[1.5],
    height: 28,
    minHeight: 28,
    justifyContent: "center",
    paddingHorizontal: 0,
    borderWidth: 0,
    borderRadius: theme.borderRadius["2xl"],
  },
  pendingRing: { width: 22, height: 22 },
  providerIcon: { color: theme.colors.foregroundMuted },
}));
