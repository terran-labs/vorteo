import { router, usePathname, type Href } from "expo-router";
import { Factory } from "lucide-react-native";
import { useCallback, useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import {
  CardTriageStrip,
  type CardHeaderSummary,
  type CardTriagePill,
} from "@/agent-stream/card-triage-strip";
import { StatusBadge, type StatusBadgeVariant } from "@/components/ui/status-badge";
import { allFactoriesOverviewRoute } from "@/screens/factory/routes";
import type { Theme } from "@/styles/theme";
import { useAllFactories } from "./factory-all-section";
import {
  factoryOverviewPathTarget,
  factoryPipelineCounts,
  type FactoryStatePill,
} from "./factory-card-model";
import { aggregateFactories } from "./factory-global-model";
import { SidebarPageRow } from "./sidebar-page-row";

const ThemedFactory = withUnistyles(Factory);
const calmIconColor = (theme: Theme) => ({ color: theme.colors.foregroundExtraMuted });
const selectedIconColor = (theme: Theme) => ({ color: theme.colors.foreground });
const calmIcon = <ThemedFactory size={14} uniProps={calmIconColor} />;
const selectedIcon = <ThemedFactory size={14} uniProps={selectedIconColor} />;
const TEST_ID = "sidebar-all-factories";
const UNAVAILABLE: FactoryStatePill = { label: "unavailable", variant: "muted" };

/** Issues an agent works on and issues in the queue, with the marks threads use for the same. */
function issueSummary(
  active: number,
  queued: number,
  accessibilityLabel: string,
): CardHeaderSummary | null {
  const pills: CardTriagePill[] = [];
  if (active > 0) {
    pills.push({
      tone: "running",
      mark: "running",
      label: String(active),
      accessibilityLabel: `${active} running`,
      testID: `${TEST_ID}-running-count`,
    });
  }
  if (queued > 0) {
    pills.push({
      tone: "waiting",
      mark: "waiting",
      label: String(queued),
      accessibilityLabel: `${queued} waiting`,
      testID: `${TEST_ID}-waiting-count`,
    });
  }
  return pills.length > 0 ? { pills, accessibilityLabel } : null;
}

/**
 * Every Factory as one link to the All Factories page, which lists them. It shows nothing without
 * a Factory. A Factory that is simply on needs no word for it; any other state is named.
 */
export function useAllFactoriesLink({ onBeforeNavigate }: { onBeforeNavigate?: () => void }): {
  shown: boolean;
  selected: boolean;
  title: string;
  /** The title with the state and counts, for screen readers and hints. */
  label: string;
  /** The state, unless on, and the counts of issues; null with nothing to say. */
  status: ReactNode;
  /** The issues counted, together, for the icon of a link among others in a row. */
  total: number;
  /** The state `status` names; null for simply on. */
  notOn: StatusBadgeVariant | null;
  open: () => void;
} {
  const { t } = useTranslation();
  const { factories, errors, refetchFailed, visible, serverId } = useAllFactories(false);
  const target = factoryOverviewPathTarget(usePathname());
  const {
    chips,
    issues,
    pill: together,
  } = useMemo(() => aggregateFactories(factories), [factories]);
  const { active, queued, stalled, review } = useMemo(
    () => factoryPipelineCounts(issues),
    [issues],
  );
  const failed = errors.length > 0;
  // One Factory says its own state, such as held for an update; several share a common one.
  let state = chips.length === 1 ? chips[0]!.pill : together;
  if (failed) state = UNAVAILABLE;
  const stateLabel = t(`sidebar.factoryCard.states.${state.label}`);
  const { variant } = state;
  const quiet = variant === "success";
  const title = t("sidebar.factoryCard.allTitle");
  const pipeline = t("projectFactory.scope.pipelineSummary", { active, queued, stalled, review });
  const open = useCallback(() => {
    if (!serverId) return;
    onBeforeNavigate?.();
    refetchFailed();
    router.navigate(allFactoriesOverviewRoute(serverId) as Href);
  }, [onBeforeNavigate, refetchFailed, serverId]);
  const status = useMemo(() => {
    const summary = issueSummary(active, queued, pipeline);
    if (quiet && !summary) return null;
    return (
      <>
        {quiet ? null : <StatusBadge label={stateLabel} variant={variant} size="xs" />}
        {summary ? <CardTriageStrip compact={false} summary={summary} /> : null}
      </>
    );
  }, [active, pipeline, queued, quiet, stateLabel, variant]);
  return {
    shown: visible,
    selected: target !== null && target.projectId === null,
    title,
    label: `${title} (${stateLabel}${issues.length > 0 ? ` · ${pipeline}` : ""})`,
    status,
    total: active + queued,
    notOn: quiet ? null : variant,
    open,
  };
}

/** Every Factory as one page row, the last of them. */
export function SidebarAllFactoriesPageRow({
  onBeforeNavigate,
}: {
  onBeforeNavigate?: () => void;
}) {
  const { shown, selected, title, label, status, total, notOn, open } = useAllFactoriesLink({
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
      trailing={status}
      total={total}
      state={notOn}
    />
  );
}
