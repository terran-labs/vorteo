import { useMemo, type ReactNode } from "react";
import { View, type LayoutChangeEvent } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { shallow } from "zustand/shallow";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { TaskCardHeader } from "@/agent-stream/task-card";
import { TaskCardIcon } from "@/agent-stream/task-card-icon";
import { useIsDockedChrome } from "@/appearance/shape";
import { CountBadge } from "@/components/ui/count-badge";
import { selectPendingArchiveAgentIds, usePendingArchiveState } from "@/hooks/use-archive-agent";
import { useSessionStore } from "@/stores/session-store";
import {
  openThreadSection,
  toggleThreadSection,
  useSidebarViewStore,
  type ThreadSection,
} from "@/stores/sidebar-view-store";
import { SidebarSurfaceContext } from "@/styles/surface-backdrop";
import { buildWorkspaceThreadRows } from "@/utils/workspace-agent-activity";
import { GlobalSectionHeader } from "./global-card-shell";
import { useSidebarScrollTop } from "./list-reach";
import { useSidebarModel } from "./sidebar-model";

export const THREAD_SECTION_HEADINGS_ID = "thread-section-headings";

export const THREAD_SECTION_TITLES: Record<ThreadSection, string> = {
  active: "Active threads",
  all: "All threads",
};

const HEADING_ICONS: Record<ThreadSection, ReactNode> = {
  active: <TaskCardIcon kind="backgroundWork" size={14} calm />,
  all: <TaskCardIcon kind="messages" size={14} calm />,
};

/**
 * Whether the two thread lists fold under their own headings. A docked frame keeps its one list
 * and the grouping choice in its menu.
 */
export function useHasThreadSections(): boolean {
  return !useIsDockedChrome();
}

/** The open one of the two sections. The saved grouping is its only record, so one always is. */
export function useOpenThreadSection(): ThreadSection {
  return useSidebarViewStore((state) => openThreadSection(state.groupMode));
}

/** How many threads each section speaks for: every thread listed, and those not simply idle. */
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
        const agents = state.sessions[serverId]?.agents;
        if (!agents) continue;
        const rows = buildWorkspaceThreadRows(agents, workspaceId, pendingByServer.get(serverId));
        counts.all += rows.length;
        counts.active += rows.filter((row) => row.state !== "done").length;
      }
      return counts;
    },
    shallow,
  );
}

function countLabel(section: ThreadSection, count: number): string {
  const threads = count === 1 ? "thread" : "threads";
  return section === "all" ? `${count} ${threads}` : `${count} ${threads} not idle`;
}

/** One heading, drawn as the global sections above it draw theirs. A press always swaps the two. */
function ThreadSectionHeading({
  section,
  expanded,
  count,
}: {
  section: ThreadSection;
  expanded: boolean;
  count: number;
}) {
  const testID = `thread-section-${section}`;
  const toggle = useMemo(() => () => toggleThreadSection(section), [section]);
  const badge = useMemo(
    () => (
      <CountBadge
        count={count}
        label={String(count)}
        accessibilityLabel={countLabel(section, count)}
        testID={`${testID}-count`}
      />
    ),
    [count, section, testID],
  );
  return (
    <SidebarSurfaceContext.Provider value>
      <TaskCardHeader hoverless testID={testID}>
        <GlobalSectionHeader
          testID={testID}
          icon={HEADING_ICONS[section]}
          title={THREAD_SECTION_TITLES[section]}
          expanded={expanded}
          onPress={toggle}
          count={badge}
        />
      </TaskCardHeader>
    </SidebarSurfaceContext.Provider>
  );
}

/**
 * The headings that scroll with the sidebar, right above the open list: Active threads, then All
 * threads while its list is the open one.
 */
export function ThreadSectionHeadings({
  onLayout,
}: {
  onLayout?: (event: LayoutChangeEvent) => void;
}) {
  const open = useOpenThreadSection();
  const counts = useThreadSectionCounts();
  return (
    <View onLayout={onLayout} testID={THREAD_SECTION_HEADINGS_ID}>
      <ThreadSectionHeading section="active" expanded={open === "active"} count={counts.active} />
      {open === "all" ? <ThreadSectionHeading section="all" expanded count={counts.all} /> : null}
    </View>
  );
}

/**
 * All threads while folded: it stands still under the list of active threads, so the way back is
 * in one place however long that list is or how far it is scrolled.
 */
export function FoldedAllThreadsHeading() {
  const open = useOpenThreadSection();
  const counts = useThreadSectionCounts();
  if (open === "all") return null;
  return (
    <View style={styles.foldedBelow} testID="thread-section-folded-below">
      <ThreadSectionHeading section="all" expanded={false} count={counts.all} />
    </View>
  );
}

/**
 * Active threads while folded and scrolled out of view, over the top of the list. The phone drawer
 * uses it; the desktop sidebar's pinned icon row holds an icon for each section instead.
 */
export function StickyActiveThreadsHeading() {
  const pastTopBlock = useSidebarScrollTop((state) => state.pastTopBlock);
  const open = useOpenThreadSection();
  const counts = useThreadSectionCounts();
  if (!pastTopBlock || open === "active") return null;
  return (
    <View style={styles.sticky} testID="thread-section-sticky">
      <ThreadSectionHeading section="active" expanded={false} count={counts.active} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  foldedBelow: { flexShrink: 0, paddingTop: theme.spacing[1] },
  sticky: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    zIndex: 2,
    backgroundColor: theme.colors.surfaceSidebar,
  },
}));
