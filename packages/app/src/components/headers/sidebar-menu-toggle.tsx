import { useResponsiveSidebar } from "@/hooks/use-responsive-sidebar";
import { selectPendingArchiveAgentIds, usePendingArchiveState } from "@/hooks/use-archive-agent";
import { hasOwnerVisibleSafetyStop, type QuestionHostInput } from "@/open-questions/global-model";
import { useSessionStore } from "@/stores/session-store";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useShallow } from "zustand/shallow";
import { PanelLeft, PanelLeftClose } from "lucide-react-native";
import { HeaderToggleButton, headerIconSlotStyle } from "./header-toggle-button";
import { selectIsAgentListOpen, usePanelStore } from "@/stores/panel-store";
import { useIsCompactFormFactor } from "@/constants/layout";
import { getShortcutOs } from "@/utils/shortcut-platform";
import { useHasWindowChromeObstruction, useOwnsWindowChromeCorner } from "@/utils/desktop-window";
import {
  extraMutedIconColorMapping,
  iconButtonChromeGlyphSize,
  mutedIconColorMapping,
} from "@/components/ui/icon-button-chrome";
import { VorteoMarkIcon } from "@/components/ui/vorteo-mark-icon";
import { useLayoutSetting } from "@/layout-settings/use-layout-setting";

const ThemedPanelLeftClose = withUnistyles(PanelLeftClose);
const ThemedPanelLeft = withUnistyles(PanelLeft);
const ThemedVorteoMarkIcon = withUnistyles(VorteoMarkIcon);

type SessionState = ReturnType<typeof useSessionStore.getState>;
type HostSession = NonNullable<SessionState["sessions"][string]>;
type SafetyStopSources = Array<string | HostSession["agents"]>;

const EMPTY_SAFETY_STOP_SOURCES: SafetyStopSources = [];
const EMPTY_WORKSPACES: QuestionHostInput["workspaces"] = new Map();

function selectSafetyStopSources(state: SessionState): SafetyStopSources {
  const sources: SafetyStopSources = [];
  for (const [serverId, session] of Object.entries(state.sessions)) {
    if (!session?.serverInfo?.features?.agentCreatedBy) continue;
    sources.push(serverId, session.agents);
  }
  return sources;
}

/**
 * Whether any connected host has an owner-visible pending bypass-mode safety stop. Selects only
 * per-host `agents` map references so live stream events never re-render the menu button.
 */
function useHasPendingSafetyStop(enabled: boolean): boolean {
  const sources = useSessionStore(
    useShallow((state) => (enabled ? selectSafetyStopSources(state) : EMPTY_SAFETY_STOP_SOURCES)),
  );
  const pendingArchive = usePendingArchiveState();
  return useMemo(() => {
    if (!enabled || sources.length === 0) return false;
    const inputs: QuestionHostInput[] = [];
    for (let index = 0; index < sources.length; index += 2) {
      const serverId = sources[index] as string;
      const agents = sources[index + 1] as HostSession["agents"];
      inputs.push({
        serverId,
        hostLabel: serverId,
        agents: agents.values(),
        workspaces: EMPTY_WORKSPACES,
        pendingArchive: selectPendingArchiveAgentIds(pendingArchive, serverId),
        approvalsSupported: true,
      });
    }
    return hasOwnerVisibleSafetyStop(inputs);
  }, [enabled, pendingArchive, sources]);
}

interface SidebarMenuToggleProps {
  insideSidebar?: boolean;
  belowTabs?: boolean;
  style?: StyleProp<ViewStyle>;
  tooltipSide?: "left" | "right" | "top" | "bottom";
  testID?: string;
  nativeID?: string;
}

const MOBILE_MENU_LINE_WIDTH = 16;
const MOBILE_MENU_LINE_SHORT_WIDTH = 8;
const MOBILE_MENU_LINE_HEIGHT = 1.5;

/** The menu lines, or the Vorteo mark where the home links are icons, as in the sidebar's bar. */
function MobileMenuIcon({
  extraMuted,
  hasSafetyStop,
}: {
  extraMuted: boolean;
  hasSafetyStop: boolean;
}) {
  const drawsMark = useLayoutSetting("homeLinks") === "icons";
  const color = extraMuted ? styles.mobileMenuLineExtraMuted : styles.mobileMenuLineMuted;
  const lineStyle = useMemo(() => [styles.mobileMenuLine, color], [color]);
  const shortLineStyle = useMemo(
    () => [styles.mobileMenuLine, styles.mobileMenuLineShort, color],
    [color],
  );
  return (
    <View
      style={drawsMark ? styles.mobileMarkWrapper : styles.mobileMenuIconWrapper}
      pointerEvents="none"
    >
      {drawsMark ? (
        <ThemedVorteoMarkIcon
          size={18}
          uniProps={extraMuted ? extraMutedIconColorMapping : mutedIconColorMapping}
          testID="phone-home-vorteo-mark"
        />
      ) : (
        <View style={styles.mobileMenuIcon}>
          <View style={lineStyle} />
          <View style={lineStyle} />
          <View style={shortLineStyle} />
        </View>
      )}
      {hasSafetyStop ? <View style={styles.safetyDot} testID="sidebar-menu-safety-dot" /> : null}
    </View>
  );
}

function SidebarMenuToggleButton({
  isMobile,
  extraMutedIdleIcon = false,
  resolvedStyle,
  tooltipSide = "right",
  testID = "menu-button",
  nativeID = "menu-button",
}: Omit<SidebarMenuToggleProps, "style"> & {
  isMobile: boolean;
  extraMutedIdleIcon?: boolean;
  resolvedStyle: StyleProp<ViewStyle>;
}) {
  const { t } = useTranslation();
  const isOpen = usePanelStore((state) => selectIsAgentListOpen(state, { isCompact: isMobile }));
  const hasSafetyStop = useHasPendingSafetyStop(isMobile && !isOpen);
  const { sidebarCompact } = useResponsiveSidebar();
  const toggleAgentListForLayout = usePanelStore((state) => state.toggleAgentListForLayout);
  const toggleShortcutKeys = useMemo(
    () => (getShortcutOs() === "mac" ? ["mod", "B"] : ["mod", "."]),
    [],
  );

  const handlePress = useCallback(() => {
    toggleAgentListForLayout({ isCompact: isMobile });
  }, [toggleAgentListForLayout, isMobile]);

  const expanded = isMobile ? isOpen : !sidebarCompact;
  let toggleLabel = sidebarCompact ? "Expand sidebar" : "Use compact sidebar";
  if (isMobile) toggleLabel = isOpen ? t("shell.menu.close") : t("shell.menu.open");
  const accessibilityState = useMemo(() => ({ expanded }), [expanded]);

  let icon = (
    <ThemedPanelLeft
      size={iconButtonChromeGlyphSize("large")}
      strokeWidth={1.5}
      uniProps={extraMutedIdleIcon ? extraMutedIconColorMapping : mutedIconColorMapping}
    />
  );
  if (isMobile) {
    icon = isOpen ? (
      <ThemedPanelLeftClose
        size={iconButtonChromeGlyphSize("large")}
        strokeWidth={1.5}
        uniProps={mutedIconColorMapping}
      />
    ) : (
      <MobileMenuIcon extraMuted={extraMutedIdleIcon} hasSafetyStop={hasSafetyStop} />
    );
  }
  return (
    <HeaderToggleButton
      onPress={handlePress}
      tooltipLabel={toggleLabel}
      tooltipKeys={toggleShortcutKeys}
      tooltipSide={tooltipSide}
      testID={testID}
      nativeID={nativeID}
      style={resolvedStyle}
      accessible
      accessibilityRole="button"
      accessibilityLabel={toggleLabel}
      accessibilityHint={hasSafetyStop ? "A thread is stopped by a safety check" : undefined}
      accessibilityState={accessibilityState}
    >
      {icon}
    </HeaderToggleButton>
  );
}

export function SidebarMenuToggle({
  style,
  insideSidebar = false,
  belowTabs = false,
  ...props
}: SidebarMenuToggleProps = {}) {
  const isMobile = useIsCompactFormFactor();
  const ownsTopLeft = useOwnsWindowChromeCorner("top-left");
  const hasTopLeftWindowControls = useHasWindowChromeObstruction("top-left");
  const resolvedStyle = useMemo(() => [styles.leadingToggle, style], [style]);
  const placeholderStyle = useMemo(
    () => [headerIconSlotStyle.slot, resolvedStyle],
    [resolvedStyle],
  );

  const isOpen = usePanelStore((state) => selectIsAgentListOpen(state, { isCompact: isMobile }));
  if (insideSidebar)
    return <SidebarMenuToggleButton {...props} isMobile={isMobile} resolvedStyle={style} />;
  if (!isMobile && isOpen) return null;
  if (!isMobile && !ownsTopLeft && !belowTabs) {
    return null;
  }

  if (!isMobile && hasTopLeftWindowControls) {
    return (
      <View pointerEvents="none" style={placeholderStyle}>
        <View style={styles.desktopMenuIconSpace} />
      </View>
    );
  }

  return <SidebarMenuToggleButton {...props} isMobile={isMobile} resolvedStyle={resolvedStyle} />;
}

export function WindowSidebarMenuToggle({ style, ...props }: SidebarMenuToggleProps = {}) {
  const isOpen = usePanelStore((state) => selectIsAgentListOpen(state, { isCompact: false }));
  const resolvedStyle = useMemo(() => [styles.leadingToggle, style], [style]);
  if (isOpen) return null;
  return (
    <SidebarMenuToggleButton
      {...props}
      isMobile={false}
      extraMutedIdleIcon
      resolvedStyle={resolvedStyle}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  leadingToggle: {
    marginLeft: {
      xs: 0,
      md: -theme.spacing[2],
    },
  },
  mobileMenuIconWrapper: {
    position: "relative",
    width: MOBILE_MENU_LINE_WIDTH,
    height: 12,
    justifyContent: "center",
    alignItems: "center",
  },
  mobileMarkWrapper: {
    position: "relative",
    width: 20,
    height: 20,
    justifyContent: "center",
    alignItems: "center",
  },
  mobileMenuIcon: {
    width: MOBILE_MENU_LINE_WIDTH,
    height: 12,
    justifyContent: "space-between",
    alignItems: "flex-start",
  },
  safetyDot: {
    position: "absolute",
    top: -4,
    right: -4,
    width: 8,
    height: 8,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.statusDotWarning,
    borderWidth: 1.5,
    borderColor: theme.colors.surface0,
  },
  desktopMenuIconSpace: {
    width: theme.iconSize.md,
    height: theme.iconSize.md,
  },
  mobileMenuLine: {
    width: MOBILE_MENU_LINE_WIDTH,
    height: MOBILE_MENU_LINE_HEIGHT,
    borderRadius: theme.borderRadius.full,
  },
  mobileMenuLineMuted: {
    backgroundColor: theme.colors.foregroundMuted,
  },
  mobileMenuLineExtraMuted: {
    backgroundColor: theme.colors.foregroundExtraMuted,
  },
  mobileMenuLineShort: {
    width: MOBILE_MENU_LINE_SHORT_WIDTH,
  },
}));
