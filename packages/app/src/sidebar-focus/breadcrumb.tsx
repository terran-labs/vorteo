import { Fragment, useCallback, useId, useLayoutEffect, type ReactNode } from "react";
import { Pressable, Text, View, type PressableStateCallbackType } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ChevronRight, House } from "lucide-react-native";
import { densityIconBox } from "@/styles/density";
import { useSidebarRowDensity } from "@/components/sidebar/use-sidebar-row-density";
import { isWeb } from "@/constants/platform";
import { useIsDockedChrome } from "@/appearance/shape";
import { SIDEBAR_ROW_INSET } from "@/components/sidebar/indent";
import { SidebarRowFullHeightActions } from "@/components/sidebar/trailing-actions";
import type { Theme } from "@/styles/theme";
import { groupHoverStyle, hoverGroup, hoverStyle } from "@/styles/hover";
import { LIST_ROW_TOUCH_ACTION_SIZE } from "@/styles/list-row-metrics";
import { useVortonTouch } from "@/vorton-touch";
import { useSidebarFocus } from "./context";
import { reportThreadHeadingFocus, type ThreadHeadingMenuState } from "./heading-focus-store";
import type { SidebarFocusCrumb, SidebarFocusTarget } from "./model";

const ThemedChevronRight = withUnistyles(ChevronRight);
const ThemedHouse = withUnistyles(House);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
// On web the home glyph strokes with its slot's CSS color, so the crumb's group hover recolors it.
const homeIconMapping = isWeb ? () => ({ color: "currentColor" }) : mutedColorMapping;

/** A crumb is its label's and glyph's hover group. */
const CRUMB_HOVER_GROUP = "sidebar-crumb";

/**
 * Ghost-button chrome: a quiet fill on hover and press, never an underline. Hover is CSS, so it
 * clears when focusing a crumb moves the breadcrumb out from under a resting cursor.
 */
function crumbStyle(isRoot: boolean) {
  return ({ pressed }: PressableStateCallbackType) => [
    styles.crumbButton,
    isRoot ? styles.rootCrumb : styles.ancestorCrumb,
    pressed && styles.crumbButtonPressed,
  ];
}

function Crumb({
  crumb,
  onSelect,
}: {
  crumb: SidebarFocusCrumb;
  onSelect: (target: SidebarFocusTarget | null) => void;
}) {
  const touch = useVortonTouch();
  const isRoot = crumb.target === null;
  const handlePress = useCallback(() => onSelect(crumb.target), [onSelect, crumb.target]);
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={crumb.label}
      onPress={handlePress}
      style={
        touch
          ? [styles.touchCrumb, isRoot ? styles.rootCrumb : styles.ancestorCrumb]
          : crumbStyle(isRoot)
      }
      testID={`sidebar-focus-crumb-${crumb.key}`}
    >
      <View style={styles.crumbRow}>
        {/* All projects leads with a home glyph at the unindented leading rail. */}
        {isRoot ? (
          <View style={[styles.leadingSlot, styles.homeGlyph]}>
            <ThemedHouse size={12} uniProps={homeIconMapping} />
          </View>
        ) : null}
        <Text style={styles.crumb} numberOfLines={1} ellipsizeMode="tail">
          {crumb.label}
        </Text>
      </View>
    </Pressable>
  );
}

/**
 * The path from Top / All projects to the focused item. On standard themes (unless rendered
 * standalone), publishes the trail into `ThreadSectionHeading` so `Threads` itself serves as the
 * root crumb with `>` immediately after it and no separate `Top` row. On Strata (docked), keeps
 * its own single-row breadcrumb with an unindented home glyph and trailing ⋮ menu.
 */
export function SidebarFocusBreadcrumb({
  trail,
  actions,
  renderActions,
  standalone = false,
}: {
  trail: readonly SidebarFocusCrumb[];
  /** Single trailing actions menu (⋮), which includes New thread (+). */
  actions?: ReactNode;
  /** Controlled actions renderer so the merged Threads heading keeps ⋮ visible while open. */
  renderActions?: (menuState: ThreadHeadingMenuState) => ReactNode;
  /** Force standalone rendering (used by docked themes and isolated breadcrumb tests). */
  standalone?: boolean;
}) {
  const { t } = useTranslation();
  const controller = useSidebarFocus();
  const touch = useVortonTouch();
  const docked = useIsDockedChrome();
  const reporterId = useId();
  const last = trail[trail.length - 1];
  const density = useSidebarRowDensity();
  const mergedIntoHeading = !docked && !standalone;

  useLayoutEffect(() => {
    if (!mergedIntoHeading || !controller || !last) {
      reportThreadHeadingFocus(reporterId, null);
      return;
    }
    reportThreadHeadingFocus(reporterId, {
      trail,
      focusOn: controller.focusOn,
      actions,
      renderActions,
    });
    return () => reportThreadHeadingFocus(reporterId, null);
  }, [actions, controller, last, mergedIntoHeading, renderActions, reporterId, trail]);

  if (!controller || !last || mergedIntoHeading) return null;
  const resolvedActions = renderActions
    ? renderActions({ open: false, onOpenChange: NOOP })
    : actions;
  const ancestors = trail.slice(0, -1);
  const fillActions = !touch && !docked && Boolean(resolvedActions);
  return (
    <View
      role="navigation"
      accessibilityLabel={t("sidebar.focus.breadcrumb")}
      style={[
        styles.container,
        density,
        !docked && styles.containerUnderThreadsHeading,
        fillActions && styles.containerFlushRight,
      ]}
      testID="sidebar-focus-breadcrumb"
    >
      <View style={styles.trail}>
        {ancestors.map((crumb) => (
          <Fragment key={crumb.key}>
            <Crumb crumb={crumb} onSelect={controller.focusOn} />
            <View style={styles.chevron}>
              <ThemedChevronRight size={14} uniProps={mutedColorMapping} />
            </View>
          </Fragment>
        ))}
        <Text
          style={styles.current}
          numberOfLines={1}
          ellipsizeMode="tail"
          accessibilityRole="header"
          testID="sidebar-focus-current"
        >
          {last.label}
        </Text>
      </View>
      {resolvedActions ? (
        <View
          style={[styles.actions, fillActions && styles.actionsFullHeight]}
          testID="sidebar-focus-actions"
        >
          {fillActions ? (
            <SidebarRowFullHeightActions>{resolvedActions}</SidebarRowFullHeightActions>
          ) : (
            resolvedActions
          )}
        </View>
      ) : null}
    </View>
  );
}

const NOOP = () => {};

const styles = StyleSheet.create((theme) => ({
  // Always flush at level 0 (never indented), keeping the home glyph on the unindented rail.
  container: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingLeft: SIDEBAR_ROW_INSET,
    paddingRight: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
    marginBottom: theme.spacing[1],
  },
  // Pulls the breadcrumb up to pair tightly with the Threads Active / All heading as one dual-row
  // group while leaving normal All/Active lists with full breathing room below that heading.
  containerUnderThreadsHeading: {
    marginTop: -theme.spacing[1.5],
    marginBottom: theme.spacing[1.5],
  },
  containerFlushRight: {
    paddingRight: 0,
  },
  crumbRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    minWidth: 0,
    flexShrink: 1,
  },
  leadingSlot: {
    width: densityIconBox("md"),
    height: 20,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  trail: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    flexWrap: "nowrap",
    alignItems: "center",
    overflow: "hidden",
    columnGap: theme.spacing[1.5],
  },
  chevron: {
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  rootCrumb: {
    flexShrink: 0,
  },
  ancestorCrumb: {
    flexShrink: 1,
    minWidth: 28,
  },
  crumb: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    lineHeight: 20,
    minWidth: 0,
    flexShrink: 1,
    ...groupHoverStyle(CRUMB_HOVER_GROUP, { color: theme.colors.foreground }),
  },
  homeGlyph: groupHoverStyle(
    CRUMB_HOVER_GROUP,
    { color: theme.colors.foreground },
    { color: theme.colors.foregroundMuted },
  ),
  touchCrumb: {
    minHeight: LIST_ROW_TOUCH_ACTION_SIZE,
    justifyContent: "center",
  },
  // The negative margins let the hover fill reach past the label without moving it, so the
  // label stays aligned with the project title it replaces.
  crumbButton: {
    borderRadius: theme.borderRadius.md,
    paddingHorizontal: theme.spacing[1],
    marginHorizontal: -theme.spacing[1],
    paddingVertical: 2,
    marginVertical: -2,
    ...hoverGroup(
      CRUMB_HOVER_GROUP,
      hoverStyle({ backgroundColor: theme.colors.surfaceSidebarHover })._web,
    ),
  },
  crumbButtonPressed: { backgroundColor: theme.colors.surfaceSidebarHover },
  current: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    lineHeight: 20,
    minWidth: 0,
    flexShrink: 1,
  },
  actions: {
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
  },
  actionsFullHeight: {
    alignSelf: "stretch",
    alignItems: "center",
  },
}));
