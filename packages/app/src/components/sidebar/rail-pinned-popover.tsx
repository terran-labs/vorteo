import { useBottomSheetModalInternal } from "@gorhom/bottom-sheet";
import { Portal } from "@gorhom/portal";
import { ChevronsRight, Pin } from "lucide-react-native";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { TaskCardIcon } from "@/agent-stream/task-card-icon";
import { useWindowDimensions } from "@/appearance/interface-geometry";
import { getInterfaceScale } from "@/appearance/interface-zoom";
import { useIsDockedChrome } from "@/appearance/shape";
import { Button } from "@/components/ui/button";
import { FloatingSurface } from "@/components/ui/floating";
import { ScrollView } from "@/components/ui/scroll-view";
import type { StatusBadgeVariant } from "@/components/ui/status-badge";
import { isWeb } from "@/constants/platform";
import { PinnedRows } from "@/folders-view/list/pinned-rows";
import { useOptionalFolderSidebar } from "@/folders-view/state/folder-sidebar-provider";
import { hasActiveOverlay, useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { getOverlayRoot, OVERLAY_Z, OverlayLayerProvider } from "@/lib/overlay-root";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { expandGlobalCard, globalCardLayout, SidebarHeightContext } from "./global-card-shell";
import { useGlobalPinnedItems } from "./global-pinned-card";
import { SIDEBAR_UNIFIED_ICON_STROKE } from "./icon-metrics";
import { PinnedGroups } from "./pinned-rows";
import { SidebarCountBadge } from "./sidebar-count-badge";
import { SidebarInsetContext } from "./sidebar-separator";
import {
  SIDEBAR_EXPAND_NEEDS_ROOM,
  SidebarCanExpandContext,
  SidebarWidthContext,
} from "./sidebar-width";

const RAIL_ICON_SIZE = ICON_SIZE.md;
const PANEL_MAX_HEIGHT = 520;
const PANEL_MIN_HEIGHT = 120;
const HEADER_ICON = <TaskCardIcon kind="pin" sidebar />;
const ThemedPin = withUnistyles(Pin);
const mutedColor = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
  strokeWidth: theme.docked ? undefined : SIDEBAR_UNIFIED_ICON_STROKE,
});
const selectedColor = (theme: Theme) => ({
  color: theme.colors.foreground,
  strokeWidth: theme.docked ? undefined : SIDEBAR_UNIFIED_ICON_STROKE,
});

function formatPinnedRailLabel(count: number): string {
  return count > 0 ? `Pinned · ${count} ${count === 1 ? "item" : "items"}` : "Pinned";
}

/**
 * Anchored floating Pinned panel opened from the collapsed sidebar rail, letting the user
 * switch between pinned threads, workspaces, and folders without expanding the whole sidebar.
 */
export function SidebarRailPinnedPopover({
  onExpand,
  renderTrigger,
}: {
  onExpand?: () => void;
  renderTrigger: (props: {
    active: boolean;
    state: StatusBadgeVariant | null;
    label: string;
    onPress: () => void;
    glyph: ReactNode;
    tooltipDisabled: boolean;
  }) => ReactNode;
}) {
  const { t } = useTranslation();
  const docked = useIsDockedChrome();
  const bottomSheetInternal = useBottomSheetModalInternal(true);
  const pinned = useGlobalPinnedItems(false);
  const folderSidebar = useOptionalFolderSidebar();
  const canExpand = useContext(SidebarCanExpandContext);
  const { width, height } = useWindowDimensions();
  const railHeight = useContext(SidebarHeightContext) ?? height;

  const triggerRef = useRef<View>(null);
  const contentRef = useRef<View>(null);
  const requestRef = useRef(0);
  const [anchor, setAnchor] = useState<{ x: number; y: number; centerY: number } | null>(null);
  const [contentHeight, setContentHeight] = useState(0);
  const measureContent = useCallback((_w: number, h: number) => setContentHeight(h), []);

  const close = useCallback(() => {
    requestRef.current += 1;
    setAnchor(null);
  }, []);

  const toggle = useCallback(() => {
    if (anchor) {
      close();
      return;
    }
    const current = ++requestRef.current;
    if (triggerRef.current?.measureInWindow) {
      triggerRef.current.measureInWindow((x, y, w, h) => {
        if (current !== requestRef.current) return;
        const scale = getInterfaceScale();
        setAnchor({
          x: (x + w) / scale + 8,
          y: y / scale,
          centerY: (y + h / 2) / scale,
        });
      });
    } else if (isWeb) {
      const node = triggerRef.current as unknown as HTMLElement | null;
      const rect = node?.getBoundingClientRect?.();
      const scale = getInterfaceScale();
      setAnchor({
        x: (rect?.right ?? 56) / scale + 8,
        y: (rect?.top ?? 80) / scale,
        centerY: (rect ? rect.top + rect.height / 2 : 102) / scale,
      });
    } else {
      setAnchor({ x: 64, y: 80, centerY: 102 });
    }
  }, [anchor, close]);

  useEffect(() => close(), [width, height, close]);
  useEffect(() => {
    if (pinned.count === 0 && anchor) close();
  }, [anchor, close, pinned.count]);

  const handleOverlayKey = useCallback(
    (event: KeyboardInputEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
        (triggerRef.current as unknown as HTMLElement | null)
          ?.querySelector<HTMLElement>('[role="button"], button')
          ?.focus();
        return true;
      }
      return false;
    },
    [close],
  );
  const setOverlayScope = useOverlayRegistration({
    active: isWeb && Boolean(anchor),
    layer: OVERLAY_Z.floating,
    onKeyDown: handleOverlayKey,
    focusBehavior: "none",
    keys: ["Escape"],
  });

  useEffect(() => {
    if (!isWeb || !anchor) return undefined;
    const onOutsidePointerDown = (event: Event) => {
      if (hasActiveOverlay()) return;
      const target = event.target;
      if (!(target instanceof Node)) return;
      const inside = (ref: typeof triggerRef) =>
        (ref.current as unknown as HTMLElement | null)?.contains(target);
      if (!inside(triggerRef) && !inside(contentRef)) close();
    };
    document.addEventListener("pointerdown", onOutsidePointerDown);
    return () => {
      document.removeEventListener("pointerdown", onOutsidePointerDown);
    };
  }, [anchor, close]);

  const showInSidebar = useCallback(() => {
    close();
    expandGlobalCard("globalPinned", globalCardLayout(railHeight).exclusive);
    onExpand?.();
  }, [close, onExpand, railHeight]);

  const open = Boolean(anchor);
  const glyph = useMemo(
    () =>
      isWeb ? (
        <Pin
          size={RAIL_ICON_SIZE}
          strokeWidth={docked ? undefined : SIDEBAR_UNIFIED_ICON_STROKE}
          color="currentColor"
        />
      ) : (
        <ThemedPin size={RAIL_ICON_SIZE} uniProps={open ? selectedColor : mutedColor} />
      ),
    [docked, open],
  );

  const panelWidth = Math.min(360, width - 16);
  const chromeHeight = onExpand ? 104 : 60;
  const maxHeight = Math.min(PANEL_MAX_HEIGHT, height - 24);
  const panelHeight = Math.max(
    PANEL_MIN_HEIGHT,
    Math.min(
      maxHeight,
      contentHeight > 0 ? contentHeight + chromeHeight : Math.min(360, maxHeight),
    ),
  );
  const frame = useMemo(
    () => ({
      position: "absolute" as const,
      left: Math.max(8, Math.min(anchor?.x ?? 8, width - panelWidth - 8)),
      top: Math.max(8, Math.min(anchor?.y ?? 8, height - panelHeight - 8)),
    }),
    [anchor, height, panelHeight, panelWidth, width],
  );
  const tailStyle = useMemo(
    () => ({
      top: Math.max(16, Math.min((anchor?.centerY ?? 0) - frame.top - 5, panelHeight - 26)),
    }),
    [anchor?.centerY, frame.top, panelHeight],
  );

  if (pinned.count === 0) return null;

  const title = t("sidebar.pinned.title");
  const overlay = (
    <View ref={setOverlayScope} style={styles.overlay}>
      <FloatingSurface
        ref={contentRef}
        style={[styles.card, { width: panelWidth, height: panelHeight }]}
        frameStyle={frame}
        accessibilityRole="none"
        accessibilityLabel={title}
        testID="sidebar-rail-pinned-panel"
      >
        <View testID="sidebar-rail-pinned-tail" style={[styles.tail, tailStyle]} />
        <View style={styles.header}>
          <View style={styles.headerLeft}>
            {HEADER_ICON}
            <Text style={styles.headerTitle} numberOfLines={1}>
              {title}
            </Text>
          </View>
          <SidebarCountBadge
            label={String(pinned.count)}
            accessibilityLabel={`${pinned.count} pinned ${pinned.count === 1 ? "item" : "items"}`}
          />
        </View>
        <OverlayLayerProvider layer={OVERLAY_Z.floating}>
          <SidebarWidthContext.Provider value={panelWidth - 16}>
            <SidebarInsetContext.Provider value={0}>
              <ScrollView
                style={styles.list}
                contentContainerStyle={styles.listContent}
                onContentSizeChange={measureContent}
                testID="sidebar-rail-pinned-list"
              >
                {folderSidebar ? (
                  <PinnedRows
                    folders={pinned.folders}
                    workspaces={pinned.workspaces}
                    threads={pinned.threads}
                    onBeforeNavigate={close}
                  />
                ) : (
                  <PinnedGroups
                    folders={pinned.folders}
                    workspaces={pinned.workspaces}
                    threads={pinned.threads}
                    onBeforeNavigate={close}
                  />
                )}
              </ScrollView>
            </SidebarInsetContext.Provider>
          </SidebarWidthContext.Provider>
        </OverlayLayerProvider>
        {onExpand ? (
          <Button
            variant="ghost"
            leftIcon={ChevronsRight}
            onPress={showInSidebar}
            disabled={!canExpand}
            testID="sidebar-rail-pinned-show-in-sidebar"
          >
            {canExpand ? "Show pinned in sidebar" : SIDEBAR_EXPAND_NEEDS_ROOM}
          </Button>
        ) : null}
      </FloatingSurface>
    </View>
  );

  let portalOverlay: ReactNode = null;
  if (anchor) {
    portalOverlay = isWeb ? (
      createPortal(overlay, getOverlayRoot())
    ) : (
      <Portal hostName={bottomSheetInternal?.hostName}>{overlay}</Portal>
    );
  }

  return (
    <View ref={triggerRef} collapsable={false}>
      {renderTrigger({
        active: open,
        state: pinned.state,
        label: formatPinnedRailLabel(pinned.count),
        onPress: toggle,
        glyph,
        tooltipDisabled: open,
      })}
      {portalOverlay}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  overlay: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    zIndex: OVERLAY_Z.floating,
    pointerEvents: "box-none",
  },
  card: {
    padding: 8,
    gap: 6,
    borderRadius: theme.borderRadius["2xl"],
    borderWidth: 1,
    borderColor: theme.colors.popoverBorder,
    backgroundColor: theme.colors.popover,
    pointerEvents: "auto",
    ...theme.shadow.md,
  },
  tail: {
    position: "absolute",
    left: -5,
    width: 10,
    height: 10,
    backgroundColor: theme.colors.popover,
    borderColor: theme.colors.popoverBorder,
    borderLeftWidth: 1,
    borderBottomWidth: 1,
    transform: [{ rotate: "45deg" }],
    pointerEvents: "none",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
  },
  headerLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flex: 1,
    minWidth: 0,
  },
  headerTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
    flexShrink: 1,
  },
  list: {
    flex: 1,
    minHeight: 0,
  },
  listContent: {
    paddingBottom: theme.spacing[1],
  },
}));
