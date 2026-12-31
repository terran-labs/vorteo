import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { CloudOff } from "lucide-react-native";
import { Text, View, type PressableStateCallbackType } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { SidebarSeparator } from "@/components/sidebar/sidebar-separator";
import {
  iconButtonChromeGlyphSize,
  iconButtonHairlineFrameStyle,
  mutedIconColorMapping,
  useIconButtonChromeScope,
  useIconButtonChromeStyle,
} from "@/components/ui/icon-button-chrome";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { isWeb } from "@/constants/platform";
import { isDemoSession } from "@/demo/mode";
import { isIsolatedDemoPreview } from "@/demo/preview";
import {
  getHostRuntimeStore,
  useHosts,
  type HostRuntimeConnectionStatus,
} from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { hoverStyle } from "@/styles/hover";
import type { Theme } from "@/styles/theme";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import {
  isHostNotOnlineStatus,
  readDeviceOffline,
  resolveOfflineIndicatorCondition,
  subscribeDeviceOffline,
  type OfflineIndicatorCopy,
} from "./offline-indicator-model";
import { useIsSidebarSurfaceVisible } from "./sidebar-surface-visibility";
import { retrySidebarSync, useSidebarSyncStatus } from "./use-sidebar-sync";

const OfflineIcon = withUnistyles(CloudOff);
const Spinner = withUnistyles(LoadingSpinner);
const iconColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const BUSY_A11Y_STATE = { disabled: true, busy: true } as const;
const IDLE_A11Y_STATE = { disabled: false, busy: false } as const;
const NOOP = () => {};
const HEADER_HIT_AREA = isWeb ? <View style={StyleSheet.absoluteFill} /> : null;

export type SidebarSyncNoticeVariant = "footer" | "rail" | "header";

/**
 * Shared start timestamp for an active post-load disconnect condition so switching surfaces
 * (for example, collapsing the sidebar to the rail or closing the mobile drawer) preserves an
 * already-settled indicator without restarting the grace timer.
 */
let offlineConditionSinceMs: number | null = null;

/** Resets the module-level disconnect grace timer between unit tests. */
export function resetOfflineIndicatorGraceForTest(): void {
  offlineConditionSinceMs = null;
}

function useDeviceOffline(): boolean {
  return useSyncExternalStore(subscribeDeviceOffline, readDeviceOffline, () => false);
}

function readEffectiveHostConnectionStatus(
  store: ReturnType<typeof getHostRuntimeStore>,
  serverId: string | undefined,
  configuredServerIds: readonly string[],
): HostRuntimeConnectionStatus | undefined {
  if (serverId) return store.getSnapshot(serverId)?.connectionStatus;
  if (configuredServerIds.length === 0) return undefined;
  let sawOffline = false;
  let sawError = false;
  for (const id of configuredServerIds) {
    const status = store.getSnapshot(id)?.connectionStatus;
    if (!isHostNotOnlineStatus(status)) return status;
    if (status === "error") sawError = true;
    else if (status === "offline") sawOffline = true;
  }
  if (sawError) return "error";
  return sawOffline ? "offline" : "connecting";
}

function useAuthorityHostConnectionStatus(
  serverId: string | undefined,
): HostRuntimeConnectionStatus | undefined {
  const store = getHostRuntimeStore();
  const hosts = useHosts();
  const configuredServerIds = useMemo(() => hosts.map((host) => host.serverId), [hosts]);
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (serverId) {
        if (typeof store.subscribe !== "function") return NOOP;
        return store.subscribe(serverId, onStoreChange);
      }
      if (configuredServerIds.length === 0) return NOOP;
      if (typeof store.subscribeAll === "function") return store.subscribeAll(onStoreChange);
      if (typeof store.subscribe !== "function") return NOOP;
      const unsubscribers = configuredServerIds.map((id) => store.subscribe(id, onStoreChange));
      return () => {
        for (const unsubscribe of unsubscribers) unsubscribe();
      };
    },
    [configuredServerIds, serverId, store],
  );
  const read = useCallback(
    () => readEffectiveHostConnectionStatus(store, serverId, configuredServerIds),
    [configuredServerIds, serverId, store],
  );
  return useSyncExternalStore(subscribe, read, read);
}

function useHasHydratedHost(serverId: string | undefined): boolean {
  return useSessionStore((state) => {
    if (serverId) {
      const authority = state.sessions[serverId];
      if (authority?.hasHydratedWorkspaces && authority?.hasHydratedAgents) return true;
    }
    return Object.values(state.sessions).some((session) =>
      Boolean(session?.hasHydratedWorkspaces && session?.hasHydratedAgents),
    );
  });
}

function computeGraceRemainingMs(active: boolean, graceMs: number): number {
  if (!active) {
    offlineConditionSinceMs = null;
    return 0;
  }
  if (graceMs <= 0) return 0;
  const now = Date.now();
  if (offlineConditionSinceMs === null) offlineConditionSinceMs = now;
  return Math.max(0, graceMs - (now - offlineConditionSinceMs));
}

export interface OfflineIndicatorState {
  copy: OfflineIndicatorCopy;
  retry: () => void;
}

/**
 * Resolves the compact offline/host-unavailable indicator state shared across the bottom footer,
 * collapsed rail, and hidden-sidebar header fallback. Returns `null` while online, during initial
 * load (unless the device itself is offline), and during brief sub-grace reconnect blips.
 */
export function useOfflineIndicator(): OfflineIndicatorState | null {
  const status = useSidebarSyncStatus((state) => state.status);
  const error = useSidebarSyncStatus((state) => state.error);
  const retrying = useSidebarSyncStatus((state) => state.retrying);
  const serverId = useSidebarSyncStatus((state) => state.serverId);
  const hostSnapshotApplied = useSidebarSyncStatus((state) => state.hostSnapshotApplied);
  const hasSyncedOnce = useSidebarSyncStatus((state) => state.hasSyncedOnce);
  const deviceOffline = useDeviceOffline();
  const hostConnectionStatus = useAuthorityHostConnectionStatus(serverId);
  const hasHydratedHost = useHasHydratedHost(serverId);
  const queries = useQueryClient();

  const condition = useMemo(
    () =>
      resolveOfflineIndicatorCondition({
        demo: isDemoSession() || isIsolatedDemoPreview,
        deviceOffline,
        syncStatus: status,
        syncError: error,
        retrying,
        hasCompletedInitialLoad: hostSnapshotApplied || hasSyncedOnce || hasHydratedHost,
        hostConnectionStatus,
      }),
    [
      deviceOffline,
      error,
      hasHydratedHost,
      hasSyncedOnce,
      hostConnectionStatus,
      hostSnapshotApplied,
      retrying,
      status,
    ],
  );

  const initialRemaining = computeGraceRemainingMs(condition.active, condition.graceMs);
  const [settled, setSettled] = useState(() => condition.active && initialRemaining === 0);

  useEffect(() => {
    if (!condition.active) {
      offlineConditionSinceMs = null;
      setSettled(false);
      return;
    }
    const remaining = computeGraceRemainingMs(condition.active, condition.graceMs);
    if (remaining === 0) {
      setSettled(true);
      return;
    }
    setSettled(false);
    const timer = setTimeout(() => {
      setSettled(true);
    }, remaining);
    return () => clearTimeout(timer);
  }, [condition.active, condition.graceMs]);

  const retry = useCallback(() => {
    void retrySidebarSync({
      invalidate: () => queries.invalidateQueries({ queryKey: ["sidebar-state"] }),
    });
  }, [queries]);

  if (!condition.active || !condition.copy) return null;
  if (condition.graceMs > 0 && !settled) return null;

  return { copy: condition.copy, retry };
}

interface SidebarSyncNoticeButtonProps {
  indicator: OfflineIndicatorState;
  variant: SidebarSyncNoticeVariant;
  controlHeight?: number;
  tooltipSide?: "top" | "bottom" | "left" | "right";
  tooltipAlign?: "start" | "center" | "end";
}

function defaultTooltipSide(variant: SidebarSyncNoticeVariant): "top" | "bottom" | "right" {
  if (variant === "rail") return "right";
  if (variant === "header") return "bottom";
  return "top";
}

function HeaderOfflineTrigger({
  indicator,
  tooltipSide,
  tooltipAlign,
}: {
  indicator: OfflineIndicatorState;
  tooltipSide: "top" | "bottom" | "left" | "right";
  tooltipAlign: "start" | "center" | "end";
}) {
  const { copy, retry } = indicator;
  const combinedStyle = useIconButtonChromeStyle({
    size: "large",
    disabled: copy.busy,
    insetHeaderFrame: true,
  });
  const framed = useIconButtonChromeScope() === "header-hairline";
  const glyphSize = iconButtonChromeGlyphSize("large");
  const busy = copy.busy;

  const renderContent = useCallback(
    ({ pressed }: PressableStateCallbackType) => {
      const icon = busy ? (
        <Spinner size={glyphSize - 2} uniProps={mutedIconColorMapping} />
      ) : (
        <OfflineIcon size={glyphSize - 2} strokeWidth={1.6} uniProps={mutedIconColorMapping} />
      );
      if (!framed) {
        return (
          <>
            {HEADER_HIT_AREA}
            {icon}
          </>
        );
      }
      const frameStyle = iconButtonHairlineFrameStyle({ pressed, active: false });
      return (
        <>
          {HEADER_HIT_AREA}
          <View style={frameStyle} pointerEvents="none">
            {icon}
          </View>
        </>
      );
    },
    [busy, framed, glyphSize],
  );

  return (
    <Tooltip delayDuration={150}>
      <TooltipTrigger asChild>
        <PressHighlight
          style={combinedStyle}
          accessibilityRole="button"
          accessibilityLabel={`${copy.title}. ${copy.description}`}
          accessibilityState={copy.busy ? BUSY_A11Y_STATE : IDLE_A11Y_STATE}
          disabled={copy.busy}
          onPress={retry}
          testID={copy.testID}
        >
          {renderContent}
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent side={tooltipSide} align={tooltipAlign} offset={8}>
        <Text style={styles.title}>{copy.title}</Text>
        <Text style={styles.description}>{copy.description}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Renders the compact offline `CloudOff` icon button (or spinner while retrying) with an
 * explanatory tooltip and tap-to-retry action. Accepts a pre-resolved indicator so callers like
 * `SidebarIdentityFooter` can inspect visibility for sibling layout without duplicating hooks.
 */
export function SidebarSyncNoticeButton({
  indicator,
  variant,
  controlHeight = 36,
  tooltipSide,
  tooltipAlign,
}: SidebarSyncNoticeButtonProps) {
  const { copy, retry } = indicator;
  const resolvedSide = tooltipSide ?? defaultTooltipSide(variant);
  const resolvedAlign = tooltipAlign ?? (variant === "rail" ? "center" : "end");

  const footerDimensionStyle = useMemo(
    () => inlineUnistylesStyle({ minHeight: controlHeight, minWidth: controlHeight }),
    [controlHeight],
  );
  const footerStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.footerButton,
      footerDimensionStyle,
      styles.footerHoverable,
      pressed && styles.footerHovered,
    ],
    [footerDimensionStyle],
  );
  const railStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.rail,
      styles.footerHoverable,
      pressed && styles.footerHovered,
    ],
    [],
  );

  if (variant === "header") {
    return (
      <HeaderOfflineTrigger
        indicator={indicator}
        tooltipSide={resolvedSide}
        tooltipAlign={resolvedAlign}
      />
    );
  }

  return (
    <Tooltip delayDuration={150}>
      <TooltipTrigger asChild>
        <PressHighlight
          style={variant === "rail" ? railStyle : footerStyle}
          accessibilityRole="button"
          accessibilityLabel={`${copy.title}. ${copy.description}`}
          accessibilityState={copy.busy ? BUSY_A11Y_STATE : IDLE_A11Y_STATE}
          disabled={copy.busy}
          onPress={retry}
          testID={copy.testID}
        >
          {variant === "rail" ? <SidebarSeparator edge="top" /> : null}
          {copy.busy ? (
            <Spinner size={variant === "rail" ? 16 : 15} uniProps={iconColor} />
          ) : (
            <OfflineIcon size={variant === "rail" ? 14 : 15} uniProps={iconColor} />
          )}
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent side={resolvedSide} align={resolvedAlign}>
        <Text style={styles.title}>{copy.title}</Text>
        <Text style={styles.description}>{copy.description}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

export function SidebarSyncNotice({
  compact = false,
  variant,
  controlHeight,
  tooltipSide,
  tooltipAlign,
}: {
  compact?: boolean;
  variant?: SidebarSyncNoticeVariant;
  controlHeight?: number;
  tooltipSide?: "top" | "bottom" | "left" | "right";
  tooltipAlign?: "start" | "center" | "end";
}) {
  const indicator = useOfflineIndicator();
  if (!indicator) return null;
  const resolvedVariant = variant ?? (compact ? "rail" : "footer");
  return (
    <SidebarSyncNoticeButton
      indicator={indicator}
      variant={resolvedVariant}
      controlHeight={controlHeight}
      tooltipSide={tooltipSide}
      tooltipAlign={tooltipAlign}
    />
  );
}

/**
 * Compact header fallback for mobile portrait and hidden-sidebar desktop layouts. Stays hidden
 * whenever a sidebar surface (expanded sidebar, collapsed rail, open mobile drawer, or desktop
 * Settings split sidebar) is already on screen so the cloud icon never appears twice.
 */
export function SidebarOfflineHeaderFallback({
  tooltipSide = "bottom",
  tooltipAlign = "end",
}: {
  tooltipSide?: "top" | "bottom" | "left" | "right";
  tooltipAlign?: "start" | "center" | "end";
}) {
  const sidebarVisible = useIsSidebarSurfaceVisible();
  const indicator = useOfflineIndicator();
  if (sidebarVisible || !indicator) return null;
  return (
    <SidebarSyncNoticeButton
      indicator={indicator}
      variant="header"
      tooltipSide={tooltipSide}
      tooltipAlign={tooltipAlign}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  rail: {
    width: 44,
    height: 44,
    alignSelf: "center",
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.shape.controlRadius,
  },
  footerButton: {
    marginLeft: "auto",
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.shape.controlRadius,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: 2,
  },
  footerHovered: { backgroundColor: theme.colors.surfaceSidebarHover },
  footerHoverable: hoverStyle({
    backgroundColor: theme.colors.surfaceSidebarHover,
  }),
  title: { fontSize: theme.fontSize.sm, lineHeight: 16, color: theme.colors.foreground },
  description: { fontSize: theme.fontSize.sm, lineHeight: 16, color: theme.colors.foregroundMuted },
}));
