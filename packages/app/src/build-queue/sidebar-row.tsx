import { router, usePathname } from "expo-router";
import { ChartGantt } from "lucide-react-native";
import { useCallback, useLayoutEffect, useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import { SidebarSectionButton } from "@/agent-stream/card-disclosure";
import { CardTriageStrip } from "@/agent-stream/card-triage-strip";
import { TaskCardIcon } from "@/agent-stream/task-card-icon";
import { useIsDockedChrome } from "@/appearance/shape";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { SidebarPageRow } from "@/components/sidebar/sidebar-page-row";
import type { StatusBadgeVariant } from "@/components/ui/status-badge";
import type { Theme } from "@/styles/theme";
import { buildQueueCountSummary, currentJobCounts } from "./count-summary";
import { useBuildQueue } from "./use-build-queue";

const ThemedQueue = withUnistyles(ChartGantt);
const calmIconColor = (theme: Theme) => ({ color: theme.colors.foregroundExtraMuted });
const selectedIconColor = (theme: Theme) => ({ color: theme.colors.foreground });
const calmIcon = <ThemedQueue size={14} uniProps={calmIconColor} />;
const selectedIcon = <ThemedQueue size={14} uniProps={selectedIconColor} />;
const SECTION_ICON = <TaskCardIcon kind="buildQueue" size={14} calm />;
const TEST_ID = "sidebar-build-queue";

/**
 * Every connected computer's build queue as one link to the `/build-queue` page. It shows nothing
 * while nothing runs, waits or was refused anywhere, except on that page, where it shows which
 * page is open.
 */
export function useBuildQueueLink({ onBeforeNavigate }: { onBeforeNavigate?: () => void }): {
  shown: boolean;
  selected: boolean;
  title: string;
  /** The title with the counts, for screen readers and hints. */
  label: string;
  /** The running and waiting pills; null without jobs. */
  counts: ReactNode;
  /** Both together, for the icon of a link among others in a row. */
  total: number;
  /** Subtle status dot for compact/minimized sidebar icons. */
  state: StatusBadgeVariant | null;
  open: () => void;
} {
  const { t } = useTranslation();
  const active = useRetainedPanelActive();
  const selected = usePathname() === "/build-queue";
  // A link shows no timeline, so it reads at the folded card's pace.
  const view = useBuildQueue({ viewerServerId: "", viewerAgentId: "", active, expanded: false });
  const { runningCount, waitingCount } = currentJobCounts(view);
  const total = runningCount + waitingCount;
  const hasJobs = total > 0;
  const refused = view?.environments.some((environment) => environment.error !== null) ?? false;
  const open = useCallback(() => {
    onBeforeNavigate?.();
    router.navigate("/build-queue");
  }, [onBeforeNavigate]);
  const title = t("buildQueue.title");
  const countsText = t("buildQueue.counts", { running: runningCount, waiting: waitingCount });
  const counts = useMemo(
    () =>
      hasJobs ? (
        <CardTriageStrip
          compact={false}
          summary={buildQueueCountSummary({ runningCount, waitingCount }, countsText, TEST_ID)}
        />
      ) : null,
    [countsText, hasJobs, runningCount, waitingCount],
  );
  let state: StatusBadgeVariant | null = null;
  if (refused) state = "error";
  else if (runningCount > 0) state = "success";
  else if (waitingCount > 0) state = "warning";
  return {
    shown: hasJobs || refused || selected,
    selected,
    title,
    label: hasJobs ? `${title} (${countsText})` : title,
    counts,
    total,
    state,
    open,
  };
}

/** The build queue as a page row, after Schedules. */
export function SidebarBuildQueuePageRow({ onBeforeNavigate }: { onBeforeNavigate?: () => void }) {
  const { shown, selected, title, label, counts, total, open } = useBuildQueueLink({
    onBeforeNavigate,
  });
  if (!shown) return null;
  return (
    <SidebarPageRow
      label={title}
      accessibilityLabel={label}
      selected={selected}
      onPress={open}
      testID={TEST_ID}
      icon={selected ? selectedIcon : calmIcon}
      trailing={counts}
      total={total}
    />
  );
}

interface SidebarBuildQueueRowProps {
  onBeforeNavigate?: () => void;
  /** Lets the sections around the row leave room for it. */
  onShownChange: (shown: boolean) => void;
}

/**
 * The build queue as the first of a docked frame's global sections, which has no page rows. A
 * floating frame has {@link SidebarBuildQueuePageRow} instead.
 */
export function SidebarBuildQueueRow(props: SidebarBuildQueueRowProps) {
  return useIsDockedChrome() ? <BuildQueueSectionRow {...props} /> : null;
}

/** It never folds open: it opens its page. */
function BuildQueueSectionRow({ onBeforeNavigate, onShownChange }: SidebarBuildQueueRowProps) {
  const { shown, selected, title, label, counts, open } = useBuildQueueLink({ onBeforeNavigate });
  useLayoutEffect(() => {
    onShownChange(shown);
    return () => onShownChange(false);
  }, [onShownChange, shown]);
  if (!shown) return null;
  return (
    <SidebarSectionButton
      title={title}
      icon={SECTION_ICON}
      count={counts}
      accessibilityLabel={label}
      selected={selected}
      onPress={open}
      testID={TEST_ID}
    />
  );
}
