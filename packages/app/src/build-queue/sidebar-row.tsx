import { router, usePathname } from "expo-router";
import { useCallback, useLayoutEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { SidebarSectionButton } from "@/agent-stream/card-disclosure";
import { CardTriageStrip } from "@/agent-stream/card-triage-strip";
import { TaskCardIcon } from "@/agent-stream/task-card-icon";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { buildQueueCountSummary, currentJobCounts } from "./count-summary";
import { useBuildQueue } from "./use-build-queue";

const HEADING_ICON = <TaskCardIcon kind="buildQueue" size={14} calm />;

/**
 * Every connected computer's build queue as one row of the sidebar's global sections. It never
 * folds open: it opens the `/build-queue` page. It hides while nothing runs, waits or was refused
 * anywhere, except on that page, where it shows which page is open.
 */
export function SidebarBuildQueueRow({
  onBeforeNavigate,
  onShownChange,
}: {
  onBeforeNavigate?: () => void;
  /** Lets the sections around the row leave room for it. */
  onShownChange: (shown: boolean) => void;
}) {
  const { t } = useTranslation();
  const active = useRetainedPanelActive();
  const selected = usePathname() === "/build-queue";
  // The row shows no timeline, so it reads at the folded card's pace.
  const view = useBuildQueue({ viewerServerId: "", viewerAgentId: "", active, expanded: false });
  const { runningCount, waitingCount } = currentJobCounts(view);
  const hasJobs = runningCount + waitingCount > 0;
  const refused = view?.environments.some((environment) => environment.error !== null) ?? false;
  const shown = hasJobs || refused || selected;
  useLayoutEffect(() => {
    onShownChange(shown);
    return () => onShownChange(false);
  }, [onShownChange, shown]);
  const open = useCallback(() => {
    onBeforeNavigate?.();
    router.navigate("/build-queue");
  }, [onBeforeNavigate]);
  const title = t("buildQueue.title");
  const countsText = t("buildQueue.counts", { running: runningCount, waiting: waitingCount });
  const count = useMemo(
    () =>
      hasJobs ? (
        <CardTriageStrip
          compact={false}
          summary={buildQueueCountSummary(
            { runningCount, waitingCount },
            countsText,
            "sidebar-build-queue",
          )}
        />
      ) : null,
    [countsText, hasJobs, runningCount, waitingCount],
  );
  if (!shown) return null;
  return (
    <SidebarSectionButton
      title={title}
      icon={HEADING_ICON}
      count={count}
      accessibilityLabel={hasJobs ? `${title} (${countsText})` : title}
      selected={selected}
      onPress={open}
      testID="sidebar-build-queue"
    />
  );
}
