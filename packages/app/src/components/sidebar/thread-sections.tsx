import { ChevronRight } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, View, type LayoutChangeEvent } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { shallow } from "zustand/shallow";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { TaskCardIcon } from "@/agent-stream/task-card-icon";
import { useIsDockedChrome } from "@/appearance/shape";
import { FadingSingleLineText } from "@/components/ui/fading-single-line-text";
import { PressHighlight } from "@/components/ui/press-highlight";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control";
import { TrailingActionScrim } from "@/components/ui/trailing-action-scrim";
import { selectPendingArchiveAgentIds, usePendingArchiveState } from "@/hooks/use-archive-agent";
import {
  useThreadHeadingFocusStore,
  type ThreadHeadingFocusEntry,
} from "@/sidebar-focus/heading-focus-store";
import type { SidebarFocusCrumb, SidebarFocusTarget } from "@/sidebar-focus/model";
import { useSessionStore } from "@/stores/session-store";
import {
  openThreadSection,
  showThreadSection,
  useSidebarViewStore,
  type ThreadSection,
} from "@/stores/sidebar-view-store";
import {
  followRowSurface,
  groupHoverStyle,
  hoverGroup,
  hoverStyle,
  revealOnGroupHover,
} from "@/styles/hover";
import { LIST_ROW_TOUCH_ACTION_SIZE } from "@/styles/list-row-metrics";
import type { Theme } from "@/styles/theme";
import { threadRowBuilder } from "@/utils/workspace-agent-activity";
import { useVortonTouch } from "@/vorton-touch";
import { reportsFinishedTerminals } from "@/workspace-status";
import { SIDEBAR_UNIFIED_LEADING_SLOT } from "./icon-metrics";
import { SIDEBAR_ROW_INSET } from "./indent";
import { useSidebarScrollTop } from "./list-reach";
import { useSidebarModel } from "./sidebar-model";
import { SIDEBAR_COUNTS_WIDTH, useSidebarWidth } from "./sidebar-width";
import { SidebarRowFullHeightActions } from "./trailing-actions";

export const THREAD_SECTION_HEADING_ID = "thread-section-heading";
const HEADING_ICON = <TaskCardIcon kind="messages" sidebar />;
/** Icon slot (19px) + trailing gap (8px) needed to keep the Threads icon beside Active / All. */
const HEADING_ICON_MIN_WIDTH = SIDEBAR_UNIFIED_LEADING_SLOT + 8;
const THREADS_HEADING_HOVER_GROUP = "threads-heading-row";
const THREADS_CRUMB_HOVER_GROUP = "threads-heading-crumb";
const ThemedChevronRight = withUnistyles(ChevronRight);
const mutedChevronProps = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

// Remember the latest measured heading widths so StickyThreadSectionHeading mounts cleanly
// without flashing when the inline heading scrolls out of view.
const lastHeadingMetrics = { rowWidth: 0, choiceWidth: 0 };

/** The lists' full names, for where the choice stands without its heading. */
export const THREAD_SECTION_TITLES: Record<ThreadSection, string> = {
  active: "Active threads",
  all: "All threads",
};

/**
 * Whether one heading above the threads chooses between the two lists. A docked frame keeps its
 * one list and the grouping choice in its menu.
 */
export function useHasThreadSections(): boolean {
  return !useIsDockedChrome();
}

/** The chosen one of the two lists. The saved grouping is its only record, so one always is. */
export function useOpenThreadSection(): ThreadSection {
  return useSidebarViewStore((state) => openThreadSection(state.groupMode));
}

/** How many threads each list speaks for: every thread listed, and those not simply idle. */
function useThreadSectionCounts(): Record<ThreadSection, number> {
  const { projects, workspaceEntriesByKey } = useSidebarModel();
  const pending = usePendingArchiveState();
  const workspaces = useMemo(() => {
    const shown = new Map<string, { serverId: string; workspaceId: string }>();
    const add = (serverId: string, workspaceId: string) =>
      shown.set(JSON.stringify([serverId, workspaceId]), { serverId, workspaceId });
    for (const entry of workspaceEntriesByKey.values()) add(entry.serverId, entry.workspaceId);
    for (const placement of projects.flatMap((project) => project.workspaces)) {
      if (!workspaceEntriesByKey.has(placement.workspaceKey)) continue;
      for (const id of placement.managedWorkspaceIds ?? []) add(placement.serverId, id);
    }
    return [...shown.values()];
  }, [projects, workspaceEntriesByKey]);
  const pendingByServer = useMemo(
    () =>
      new Map(
        workspaces.map(({ serverId }) => [
          serverId,
          selectPendingArchiveAgentIds(pending, serverId),
        ]),
      ),
    [pending, workspaces],
  );
  return useStoreWithEqualityFn(
    useSessionStore,
    (state) => {
      const counts = { active: 0, all: 0 };
      for (const { serverId, workspaceId } of workspaces) {
        const session = state.sessions[serverId];
        if (!session?.agents) continue;
        const buildRows = threadRowBuilder(reportsFinishedTerminals(session));
        const rows = buildRows(session.agents, workspaceId, pendingByServer.get(serverId));
        counts.all += rows.length;
        counts.active += rows.filter((row) => row.state !== "done").length;
      }
      return counts;
    },
    shallow,
  );
}

function useThreadSectionOptions(): SegmentedControlOption<ThreadSection>[] {
  const { active, all } = useThreadSectionCounts();
  const showCounts = useSidebarWidth() >= SIDEBAR_COUNTS_WIDTH;
  return useMemo(
    () => [
      {
        value: "active",
        label: "Active",
        count: showCounts ? active : undefined,
        accessibilityLabel: `Active, ${active} not idle`,
        testID: "thread-section-active",
      },
      {
        value: "all",
        label: "All",
        count: showCounts ? all : undefined,
        accessibilityLabel: `All, ${all}`,
        testID: "thread-section-all",
      },
    ],
    [active, all, showCounts],
  );
}

function HeadingAncestorCrumb({
  crumb,
  touch,
  onSelect,
}: {
  crumb: SidebarFocusCrumb;
  touch: boolean;
  onSelect: (target: SidebarFocusTarget | null) => void;
}) {
  const handlePress = useCallback(() => onSelect(crumb.target), [crumb.target, onSelect]);
  return (
    <PressHighlight
      accessibilityRole="link"
      accessibilityLabel={crumb.label}
      onPress={handlePress}
      style={touch ? styles.touchCrumb : styles.crumbButton}
      highlightStyle={styles.crumbButtonPressed}
      testID={`sidebar-focus-crumb-${crumb.key}`}
    >
      <Text style={styles.crumbText} numberOfLines={1} ellipsizeMode="tail">
        {crumb.label}
      </Text>
    </PressHighlight>
  );
}

/**
 * Focused Threads heading: eliminates the separate `Top` breadcrumb row by making `Threads` the
 * root crumb with `>` immediately after it (`Threads > Terran Labs > Mira`), lets the trail and
 * `Active / All` wrap naturally (up to two lines when needed), and reveals `⋮` on desktop hover
 * over the right edge of `All` with a matching fade scrim.
 */
function FocusedThreadSectionHeading({
  focus,
  crumbs,
  inline,
  touch,
  open,
  options,
}: {
  focus: ThreadHeadingFocusEntry;
  crumbs: readonly SidebarFocusCrumb[];
  inline: boolean;
  touch: boolean;
  open: ThreadSection;
  options: SegmentedControlOption<ThreadSection>[];
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const lastCrumb = crumbs[crumbs.length - 1];
  const lastKey = lastCrumb?.key ?? "";
  useEffect(() => {
    setMenuOpen(false);
  }, [lastKey]);

  const handleRootPress = useCallback(() => focus.focusOn(null), [focus]);
  const actionNode = focus.renderActions
    ? focus.renderActions({ open: menuOpen, onOpenChange: setMenuOpen })
    : focus.actions;
  const hasActions = Boolean(actionNode);

  return (
    <View testID={THREAD_SECTION_HEADING_ID}>
      <View
        role="navigation"
        accessibilityLabel="Threads breadcrumb"
        style={[
          styles.focusedHeading,
          !touch && styles.focusedHeadingHoverGroup,
          inline && styles.headingSpaced,
          touch ? styles.focusedHeadingTouch : styles.focusedHeadingDesktop,
        ]}
        testID="sidebar-focus-breadcrumb"
      >
        <PressHighlight
          accessibilityRole="link"
          accessibilityLabel="Threads"
          onPress={handleRootPress}
          style={touch ? styles.rootTouchCrumb : styles.crumbButton}
          highlightStyle={styles.crumbButtonPressed}
          testID="sidebar-focus-crumb-all"
        >
          <View style={styles.rootCrumbContent}>
            {HEADING_ICON}
            <Text style={styles.crumbText} numberOfLines={1}>
              Threads
            </Text>
          </View>
        </PressHighlight>
        {crumbs.map((crumb, index) => {
          const isCurrent = index === crumbs.length - 1;
          return (
            <View key={crumb.key} style={styles.crumbPair}>
              <View style={styles.chevron}>
                <ThemedChevronRight size={14} uniProps={mutedChevronProps} />
              </View>
              {isCurrent ? (
                <Text
                  style={styles.currentCrumb}
                  numberOfLines={1}
                  ellipsizeMode="tail"
                  accessibilityRole="header"
                  testID="sidebar-focus-current"
                >
                  {crumb.label}
                </Text>
              ) : (
                <HeadingAncestorCrumb crumb={crumb} touch={touch} onSelect={focus.focusOn} />
              )}
            </View>
          );
        })}
        <View style={[styles.focusedChoiceWrap, touch ? styles.cellTouch : styles.cell]}>
          {touch && hasActions ? (
            <View style={styles.touchActions} testID="sidebar-focus-actions">
              {actionNode}
            </View>
          ) : null}
          <SegmentedControl
            options={options}
            value={open}
            onValueChange={showThreadSection}
            size="sm"
            compactTouch={touch}
            accessibilityLabel="Threads"
            testID="thread-section-choice"
          />
        </View>
        {!touch && hasActions ? (
          <View
            style={[styles.actionsOverlay, !menuOpen && styles.actionsReveal]}
            testID="sidebar-focus-actions"
          >
            <TrailingActionScrim
              backdrop="surfaceSidebar"
              variant="fade"
              testID="sidebar-focus-menu-fade"
            />
            <View style={styles.actionsSolid}>
              <SidebarRowFullHeightActions>{actionNode}</SidebarRowFullHeightActions>
            </View>
          </View>
        ) : null}
      </View>
    </View>
  );
}

/**
 * The one heading above the threads: a choice between the active ones and all of them, whose list
 * follows. When a folder or project is focused on standard themes, `Threads` becomes the root crumb
 * with `>` directly after it and `Active / All` wraps cleanly to the end of the trail.
 */
export function ThreadSectionHeading({ inline = true }: { inline?: boolean } = {}) {
  const open = useOpenThreadSection();
  const options = useThreadSectionOptions();
  const touch = useVortonTouch();
  const focus = useThreadHeadingFocusStore((state) => state.entry);
  const [rowWidth, setRowWidth] = useState(lastHeadingMetrics.rowWidth);
  const [choiceWidth, setChoiceWidth] = useState(lastHeadingMetrics.choiceWidth);
  const handleRowLayout = useCallback((event: LayoutChangeEvent) => {
    const next = Math.floor(event.nativeEvent.layout.width);
    if (next > 0) {
      lastHeadingMetrics.rowWidth = next;
      setRowWidth((current) => (current === next ? current : next));
    }
  }, []);
  const handleChoiceLayout = useCallback((event: LayoutChangeEvent) => {
    const next = Math.ceil(event.nativeEvent.layout.width);
    if (next > 0) {
      lastHeadingMetrics.choiceWidth = next;
      setChoiceWidth((current) => (current === next ? current : next));
    }
  }, []);

  const focusCrumbs = useMemo(
    () => (focus ? focus.trail.filter((crumb) => crumb.target !== null) : []),
    [focus],
  );
  if (focus && focusCrumbs.length > 0) {
    return (
      <FocusedThreadSectionHeading
        focus={focus}
        crumbs={focusCrumbs}
        inline={inline}
        touch={touch}
        open={open}
        options={options}
      />
    );
  }

  const availableWidth = Math.max(0, rowWidth - SIDEBAR_ROW_INSET);
  const showLeading =
    rowWidth === 0 || choiceWidth === 0 || choiceWidth + HEADING_ICON_MIN_WIDTH <= availableWidth;
  const cell = touch ? styles.cellTouch : styles.cell;
  return (
    <View
      onLayout={handleRowLayout}
      style={[
        styles.heading,
        !showLeading && styles.headingCentered,
        inline && styles.headingSpaced,
        touch ? styles.headingTouch : styles.headingDesktop,
      ]}
      testID={THREAD_SECTION_HEADING_ID}
    >
      {showLeading ? (
        <View style={[cell, styles.name]} aria-hidden>
          {HEADING_ICON}
          <FadingSingleLineText containerStyle={styles.titleClip} style={styles.title}>
            Threads
          </FadingSingleLineText>
        </View>
      ) : null}
      <View style={cell} onLayout={handleChoiceLayout}>
        <SegmentedControl
          options={options}
          value={open}
          onValueChange={showThreadSection}
          size="sm"
          compactTouch={touch}
          accessibilityLabel="Threads"
          testID="thread-section-choice"
        />
      </View>
    </View>
  );
}

/**
 * The same heading over the top of the list once its own has scrolled out of view. The phone
 * drawer uses it; on desktop, scrolled lists already show the chosen thread section.
 */
export function StickyThreadSectionHeading() {
  const pastTopBlock = useSidebarScrollTop((state) => state.pastTopBlock);
  if (!pastTopBlock) return null;
  return (
    <View style={styles.sticky} testID="thread-section-sticky">
      <ThreadSectionHeading inline={false} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  heading: {
    flexDirection: "row",
    flexWrap: "nowrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    overflow: "hidden",
    paddingLeft: SIDEBAR_ROW_INSET,
    paddingRight: 0,
  },
  headingCentered: {
    flexDirection: "row",
    flexWrap: "nowrap",
    justifyContent: "center",
    paddingLeft: theme.spacing[2],
    paddingRight: theme.spacing[2],
  },
  // Matches the visual breathing room between the collapse-sidebar toolbar button and Dashboard.
  headingSpaced: {
    marginTop: theme.docked ? 0 : theme.spacing[2],
    marginBottom: theme.docked ? 0 : theme.spacing[1.5],
  },
  headingDesktop: { height: 36 },
  headingTouch: { height: 44 },
  cell: { height: 36, justifyContent: "center", flexShrink: 0 },
  cellTouch: { height: 44, justifyContent: "center", flexShrink: 0 },
  // As the headings of the sections above it: the same icon column, gap and calm fading title.
  name: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flex: 1,
    minWidth: 0,
  },
  titleClip: {
    flex: 1,
    minWidth: 0,
  },
  title: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.base,
    flexShrink: 1,
    minWidth: 0,
  },
  focusedHeading: {
    position: "relative",
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: theme.spacing[1.5],
    rowGap: 2,
    overflow: "hidden",
    borderRadius: theme.borderRadius.lg,
    paddingLeft: SIDEBAR_ROW_INSET,
    paddingRight: 0,
  },
  focusedHeadingDesktop: {
    minHeight: 36,
  },
  focusedHeadingTouch: {
    minHeight: 44,
  },
  focusedHeadingHoverGroup: hoverGroup(THREADS_HEADING_HOVER_GROUP),
  rootCrumbContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexShrink: 0,
  },
  crumbPair: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    minWidth: 0,
    flexShrink: 1,
    maxWidth: "100%",
  },
  chevron: {
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  crumbButton: {
    borderRadius: theme.borderRadius.md,
    paddingHorizontal: theme.spacing[1],
    marginHorizontal: -theme.spacing[1],
    paddingVertical: 2,
    marginVertical: -2,
    flexShrink: 1,
    minWidth: 0,
    ...hoverGroup(
      THREADS_CRUMB_HOVER_GROUP,
      hoverStyle({ backgroundColor: theme.colors.surfaceSidebarHover })._web,
    ),
  },
  crumbButtonPressed: {
    backgroundColor: theme.colors.surfaceSidebarHover,
  },
  rootTouchCrumb: {
    minHeight: LIST_ROW_TOUCH_ACTION_SIZE,
    justifyContent: "center",
    flexShrink: 0,
  },
  touchCrumb: {
    minHeight: LIST_ROW_TOUCH_ACTION_SIZE,
    justifyContent: "center",
    flexShrink: 1,
    minWidth: 0,
  },
  crumbText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    lineHeight: 20,
    minWidth: 0,
    flexShrink: 1,
    ...groupHoverStyle(THREADS_CRUMB_HOVER_GROUP, { color: theme.colors.foreground }),
  },
  currentCrumb: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    lineHeight: 20,
    minWidth: 0,
    flexShrink: 1,
  },
  focusedChoiceWrap: {
    marginLeft: "auto",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  touchActions: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0,
  },
  actionsOverlay: {
    position: "absolute",
    bottom: 0,
    right: 0,
    height: 36,
    flexDirection: "row",
    alignItems: "stretch",
    zIndex: 2,
    _web: {
      transition: "opacity 120ms ease-out",
    },
  },
  actionsSolid: {
    flexDirection: "row",
    alignItems: "stretch",
    ...followRowSurface(theme.colors.surfaceSidebar),
  },
  actionsReveal: revealOnGroupHover(THREADS_HEADING_HOVER_GROUP),
  sticky: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    zIndex: 2,
    backgroundColor: theme.colors.surfaceSidebar,
  },
}));
