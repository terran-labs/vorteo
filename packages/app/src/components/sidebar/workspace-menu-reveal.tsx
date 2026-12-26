import type { ComponentProps, ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { isWeb } from "@/constants/platform";
import { MenuTrigger } from "@/components/ui/menu/menu-root";
import { followRowSurface } from "@/styles/hover";
import type { SidebarSurfaceBackdrop } from "@/styles/surface-backdrop";
import { useVortonTouch } from "@/vorton-touch";
import { SIDEBAR_OPTIONAL_MARKS_WIDTH, useSidebarWidth } from "./sidebar-width";
import { useSidebarActionSize } from "./use-sidebar-action-size";
import { SIDEBAR_CALM_OPACITY, SIDEBAR_LIT_OPACITY, useSidebarRowTone } from "./row-tone";

import { useSidebarWorkspaceBudget } from "./workspace-row-budget";

const FLEXIBLE_MARKS_DATA = { workspaceFlexibleMarks: "true" };
const RESTING_MENU_DATA = { workspaceMenuResting: "true" };
const OVERLAY_MENU_DATA = { workspaceMenuOverlay: "true" };

/** The row's trailing marks, then the kebab in a place of its own at the row's edge. */
export function SidebarWorkspaceTrailingActionSlot({ children }: { children: ReactNode }) {
  return (
    <View style={styles.trailingRail} testID="sidebar-trailing-rail">
      {children}
    </View>
  );
}

/** Fixed marks keep their space while optional marks yield to the sidebar width. */
export function SidebarWorkspaceTrailingMarks({
  leading,
  labels,
  activity,
  children,
  trailing,
  optionalTrailing,
}: {
  leading: ReactNode;
  labels: ReactNode;
  activity?: ReactNode;
  children: ReactNode;
  trailing: ReactNode;
  optionalTrailing: ReactNode;
}) {
  const width = useSidebarWidth();
  const tone = useSidebarRowTone();
  const calmMarks = tone === "calm" && styles.calmMarks;
  const showOptional = width >= SIDEBAR_OPTIONAL_MARKS_WIDTH;
  return (
    <View
      style={[
        styles.markRail,
        showOptional && styles.markRailInset,
        tone === "lit" && styles.litMarks,
      ]}
    >
      {leading || activity ? (
        <View style={[styles.markGroup, styles.leadingMarks, calmMarks]}>
          {leading}
          {activity ? (
            <View dataSet={FLEXIBLE_MARKS_DATA} style={styles.activityViewport}>
              <View style={styles.labels}>{activity}</View>
            </View>
          ) : null}
        </View>
      ) : null}
      {labels ? (
        <View dataSet={FLEXIBLE_MARKS_DATA} style={[styles.labelViewport, calmMarks]}>
          <View style={styles.labels}>{labels}</View>
        </View>
      ) : null}
      {children}
      {trailing || showOptional ? (
        <View style={[styles.markGroup, calmMarks]}>
          {trailing}
          {showOptional ? optionalTrailing : null}
        </View>
      ) : null}
    </View>
  );
}

export function SidebarWorkspaceMenuTrigger(props: ComponentProps<typeof MenuTrigger>) {
  return <MenuTrigger {...props} accessibilityRole="button" />;
}

export function SidebarWorkspaceMenuReveal({
  visible,
  reserved = false,
  pinned = false,
  backdrop,
  children,
}: {
  /** The row offers the kebab. */
  visible: boolean;
  /** Keep the kebab's place while it is not offered, so the row's marks do not move. */
  reserved?: boolean;
  /** The kebab's menu is open, so it stays at full strength after the pointer leaves the row. */
  pinned?: boolean;
  backdrop: SidebarSurfaceBackdrop;
  children: ReactNode;
}) {
  const actionSize = useSidebarActionSize();
  const touch = useVortonTouch();
  const overlay = useSidebarWorkspaceBudget()?.layout.overlayMenu === true;
  // The overlay uses the end of the title, keeping the trailing marks in place.
  if (!visible) {
    return reserved && !touch && !overlay ? (
      <View
        pointerEvents="none"
        style={[styles.menuSlot, actionSize]}
        testID="sidebar-menu-space"
      />
    ) : null;
  }
  const dimWhenResting = !touch && !pinned;
  const menuData = overlay ? OVERLAY_MENU_DATA : RESTING_MENU_DATA;
  return (
    <View
      testID="sidebar-menu-backdrop"
      dataSet={dimWhenResting ? menuData : undefined}
      style={[
        styles.menuSlot,
        overlay && styles.overlayMenu,
        styles.menuBackdrop(backdrop),
        actionSize,
      ]}
    >
      {children}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  trailingRail: {
    position: "relative",
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 1,
    minWidth: 0,
  },
  markRail: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    // On web, labels give way before the counts beside this rail. The large factor leaves the counts'
    // share too small to draw an ellipsis.
    flexShrink: isWeb ? 1_000_000 : 1,
    minWidth: "auto",
  },
  markRailInset: { marginLeft: theme.spacing[1] },
  markGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flexShrink: 0,
  },
  leadingMarks: { flexShrink: 1, minWidth: "auto" },
  activityViewport: { flexShrink: 1, minWidth: 0, overflow: "hidden" },
  labelViewport: { flexShrink: 1000, minWidth: 0, overflow: "hidden" },
  labels: { flexDirection: "row", gap: theme.spacing[1], minWidth: 0 },
  calmMarks: { opacity: SIDEBAR_CALM_OPACITY },
  litMarks: { opacity: SIDEBAR_LIT_OPACITY },
  menuSlot: {
    flexShrink: 0,
    marginLeft: 4,
    alignItems: "center",
    justifyContent: "center",
  },
  overlayMenu: { position: "absolute", end: "100%", zIndex: 1 },
  menuBackdrop: (backdrop: SidebarSurfaceBackdrop) => followRowSurface(theme.colors[backdrop]),
}));
