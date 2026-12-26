import { useCallback, useMemo, useState, type ReactNode } from "react";
import {
  Pressable,
  Text,
  View,
  type LayoutChangeEvent,
  type PressableStateCallbackType,
  type ViewStyle,
} from "react-native";
import { Hourglass } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { taskCardStyles, TASK_CARD_BODY_INSET } from "@/agent-stream/task-card-styles";
import {
  sectionDividerBleedStyle,
  useSectionDividerBleed,
} from "@/components/sidebar/global-card-shell";
import { FadeText } from "@/components/ui/fade-text";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { isWeb } from "@/constants/platform";
import { useAppSettings } from "@/hooks/use-settings";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { usePanelStore, type QuotaScale } from "@/stores/panel-store";
import { hoverStyle } from "@/styles/hover";
import { ICON_SIZE, type Theme } from "@/styles/theme";

import { compareAccounts } from "@/agent-profiles/account-presets";

import { AccountOrderBox } from "./account-order-box";
import { accountOrderLine, topOfQuotaList } from "./account-order-line";
import { bestChoice, rankedRows, type BestChoice, type RankedAccount } from "./best-account";
import { useAccountOrderStatus } from "./use-account-order";
import { burstWindowTag, deriveAccountMultiLimit } from "./multi-limit";
import { MultiLimitBadges, NextAccountBadge } from "./multi-limit-badges";
import { providerConnectionAction } from "./connection-action";
import { formatAmount } from "./format";
import {
  weeklyChartAccount,
  type QuotaAccount,
  type QuotaBalanceRow,
  type QuotaWindowRow,
} from "./global-quota";
import { HOUR_VIEW_HORIZON_MS, hourPlot, type HourPlot } from "./hour-view";
import { QuotaCaret } from "./quota-footer";
import { LIMIT_OBSERVATION_DETAIL_ID } from "./quota-reading";
import { quotaCellSeries } from "./quota-timeline";
import { ProviderReconnectControl } from "./reconnect-control";
import { ProviderResetControl } from "./reset-control";
import { resetExpiryCountdown, type ExpiringReset } from "./reset-state";
import { formatCountdown, formatResetMoment, formatUtcMoment } from "./reset-time";
import {
  accountPast,
  accountRunway,
  dayTicks,
  hourTicks,
  modelLimits,
  LANE_NOW,
  RUNWAY_HORIZON_MS,
  runwayDescription,
  runwayLabels,
  runwaySummary,
  type DayTick,
  type LaneLabel,
} from "./runway";
import { DayAxis, LANE_ROW_HEIGHT, RunwayLane, TALL_LANE_ROW_HEIGHT } from "./runway-lane";
import { useIsStrataTheme } from "@/styles/use-is-strata-theme";
import { usageTone } from "./tone";
import { useRecentHistoryAccounts } from "./use-recent-history";
import type { ProviderUsageTone, ProviderUsageView } from "./types";
import { resetAccountIds, useExpiringResets } from "./use-reset-expiry";

const ExpiryIcon = withUnistyles(Hourglass);
const expiryIconColor = (theme: Theme) => ({ color: theme.colors.destructive });

const OBSERVED_NOTE = "From last limit message";

type Tone = "ok" | "warning" | "danger" | "stale";

/** Matches the usage bars: amber when low or nearly out, red only when nothing is left. */
function toneOf(
  remaining: number | null,
  { stale = false, tone = null }: { stale?: boolean; tone?: ProviderUsageTone | null } = {},
): Tone {
  if (stale) return "stale";
  const derived = usageTone(remaining === null ? null : 100 - remaining, tone);
  if (derived === "danger" || derived === "warning") return derived;
  return "ok";
}

/** Space between a row's columns. */
const COLUMN_GAP = 8;
/** Bleed the row hover highlight out from the prose inset so it sits 4px inside the popover edges. */
const ROW_HOVER_BLEED = 8;
/** Space between a row's name and its disclosure arrow. */
const CARET_GAP = 4;
/** Room reserved in the name column for the trailing disclosure arrow. */
const CARET_ROOM = ICON_SIZE.sm + CARET_GAP;
/** A reset-expiry hourglass and the space before it, at the far right of every row. */
const EXPIRY_ICON = 11;
const EXPIRY_SLOT = EXPIRY_ICON + 10;
/** Room before the name in a two-line row, so it does not sit against the hover fill's edge. */
const NAME_LEAD = 6;
/** The list width from which a row has room to say what comes next beside the reading. */
const ROOMY_WIDTH = 420;
/** The trailing column of a two-line row: the reading, and under it what comes next. */
const TWO_LINE_TRAIL = 132;
const NO_RECENT_NOTE = "No recent readings";
const COARSE_NOTE =
  "This Host sends readings far apart, so the last 3 hours are approximate until it is updated.";
/** The same for whole-name rows, which also hold the whole name beside the lane. */
const WHOLE_NAME_ROOMY_WIDTH = 640;
/** Room for a reset with its window, such as "5-hour window resets 3:26 PM", on one line. */
const NEXT_WIDTH = 172;

/**
 * A row's fixed columns. The name and the trailing text never size to their content, so every
 * row's lane spans the same stretch and sits under the one axis.
 *
 * Every theme but Strata's keeps one row per account: a short name column, and a narrow trailing
 * column with the reading over the nearest thing ahead, in a row tall enough for both lines. The
 * Strata plugin's themes show the whole name on up to two lines and every reset time, and a
 * narrow list there gives the name a line of its own above the lane.
 */
interface RowColumns {
  /** The Strata layout: whole names and every reset time. */
  wholeNames: boolean;
  /** Room beside the lane for what comes next and, in whole-name rows, for the name. */
  roomy: boolean;
  /** Whole-name rows without that room: the name above the lane, the times below it. */
  stacked: boolean;
  /** The reading with what comes next under it, in a taller row. */
  twoLine: boolean;
  row: ViewStyle;
  /** The room before a row's name, inside the name column. */
  nameLead: ViewStyle;
  name: ViewStyle;
  trail: ViewStyle;
  axis: ViewStyle;
  /** The width left for a lane; 0 before the list is measured. */
  lane: number;
}

/** The name and trailing columns of one layout, before the arrow and the hourglass are added. */
function columnSizes(wholeNames: boolean, roomy: boolean) {
  if (wholeNames) return { name: 184, trail: roomy ? NEXT_WIDTH + COLUMN_GAP + 84 : 56 };
  if (!roomy) return { name: 84, trail: 38 };
  return { name: 104, trail: TWO_LINE_TRAIL };
}

function rowColumns(width: number, expirySlot: boolean, wholeNames: boolean): RowColumns {
  // Unmeasured counts as roomy: the popover is, and a narrow host settles a frame later.
  const roomy = width === 0 || width >= (wholeNames ? WHOLE_NAME_ROOMY_WIDTH : ROOMY_WIDTH);
  const stacked = wholeNames && !roomy;
  const twoLine = roomy && !wholeNames;
  const sizes = columnSizes(wholeNames, roomy);
  const lead = twoLine ? NAME_LEAD : 0;
  const name = CARET_ROOM + sizes.name + lead;
  // The hourglass slot is added to every row at once, so the readings stay in one column.
  const trail = sizes.trail + (expirySlot ? EXPIRY_SLOT : 0);
  const beside = trail + COLUMN_GAP + (stacked ? 0 : name + COLUMN_GAP);
  const lane = Math.max(0, width - 2 * TASK_CARD_BODY_INSET - beside);
  return {
    wholeNames,
    roomy,
    lane,
    stacked,
    twoLine,
    row: { minHeight: twoLine ? TALL_LANE_ROW_HEIGHT : LANE_ROW_HEIGHT },
    nameLead: { paddingLeft: lead },
    name: { width: stacked ? "100%" : name },
    trail: { width: trail },
    axis: {
      paddingLeft: TASK_CARD_BODY_INSET + (stacked ? 0 : name + COLUMN_GAP),
      paddingRight: TASK_CARD_BODY_INSET + trail + COLUMN_GAP,
    },
  };
}

/**
 * The card body: the account to use next, a shared day axis and one line per account: its name,
 * a lane with now in the middle, what comes next and what is left.
 */
export function QuotaAccountList({
  accounts,
  serverId,
  view,
  now,
}: {
  accounts: readonly QuotaAccount[];
  serverId: string | null;
  view: ProviderUsageView;
  now: number;
}) {
  const ranked = useMemo(() => rankedRows(accounts, now), [accounts, now]);
  // Best now keeps the ranking; the rows follow the profile selector so each account is where
  // the owner already expects it.
  const choice = useMemo(() => bestChoice(ranked, now), [ranked, now]);
  const rows = useMemo(
    () =>
      [...ranked].sort((left, right) =>
        compareAccounts(
          { label: left.account.name, provider: left.account.providerId },
          { label: right.account.name, provider: right.account.providerId },
        ),
      ),
    [ranked],
  );
  const scale = usePanelStore((state) => state.quotaScale);
  const { providerMark } = useAppSettings().settings;
  const shortLabels = useMemo(
    () =>
      new Map(
        quotaCellSeries(accounts, now, providerMark).map((entry) => [entry.key, entry.label]),
      ),
    [accounts, now, providerMark],
  );
  // While moves are on, the order's line takes Best now's place; never both, nothing while off.
  const { status: order } = useAccountOrderStatus(serverId);
  const line = useMemo(() => accountOrderLine(order, accounts), [order, accounts]);
  const top = topOfQuotaList(line, choice !== null);
  const [width, setWidth] = useState(0);
  const measure = useCallback((event: LayoutChangeEvent) => {
    setWidth(Math.round(event.nativeEvent.layout.width));
  }, []);
  const resetIds = useMemo(() => resetAccountIds(accounts), [accounts]);
  const expiring = useExpiringResets(serverId, resetIds, now);
  const expirySlot = expiring.size > 0;
  // The owner keeps one line per account everywhere but on the Strata plugin's own themes.
  const wholeNames = useIsStrataTheme();
  const columns = useMemo(
    () => rowColumns(width, expirySlot, wholeNames),
    [width, expirySlot, wholeNames],
  );
  // Quarter hours where an hour of lane has room for them, half hours below that, else hours only.
  const minorMinutes = minorTickMinutes(columns.lane);
  const ticks = useMemo(
    () =>
      scale === "hour"
        ? hourTicks(now, HOUR_VIEW_HORIZON_MS, LANE_NOW, minorMinutes)
        : dayTicks(now, RUNWAY_HORIZON_MS, LANE_NOW),
    [scale, now, minorMinutes],
  );
  const recent = useRecentHistoryAccounts(serverId, accounts, scale === "hour");
  const hourPlots = useMemo(
    () =>
      scale === "hour"
        ? new Map(recent.map((account) => [account.providerId, hourPlot(account, now)]))
        : null,
    [scale, recent, now],
  );
  const coarse = hourPlots ? [...hourPlots.values()].some((plot) => plot.coarse) : false;
  return (
    <View style={styles.list} onLayout={measure}>
      {top === "order" && line ? <AccountOrderBox line={line} now={now} /> : null}
      {top === "best" && choice ? <BestNow choice={choice} columns={columns} now={now} /> : null}
      <View style={[columns.axis, top === null && styles.axisTop]}>
        <DayAxis ticks={ticks} now={LANE_NOW} clock={scale === "hour"} />
      </View>
      {rows.map((row) => (
        <AccountRow
          key={row.account.providerId}
          row={row}
          shortLabel={shortLabels.get(row.account.providerId) ?? null}
          expiring={expiring.get(row.account.providerId) ?? null}
          expirySlot={expirySlot}
          only={rows.length === 1}
          serverId={serverId}
          view={view}
          now={now}
          ticks={ticks}
          columns={columns}
          scale={scale}
          hour={hourPlots?.get(row.account.providerId) ?? null}
        />
      ))}
      {coarse ? (
        <View style={taskCardStyles.proseInset}>
          <Text style={styles.coarseNote} testID="global-quota-coarse-note">
            {COARSE_NOTE}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

/** The spacing of the lighter clock marks for a six-hour lane of this width. */
function minorTickMinutes(laneWidth: number): number {
  const hourWidth = laneWidth / 6;
  if (hourWidth >= 48) return 15;
  return hourWidth >= 20 ? 30 : 60;
}

function BestNow({
  choice,
  columns,
  now,
}: {
  choice: BestChoice;
  columns: RowColumns;
  now: number;
}) {
  const { best, next, waiting } = choice;
  const multiLimit = useMemo(
    () => deriveAccountMultiLimit(best.account, best.runway, now),
    [best.account, best.runway, now],
  );
  const bleed = useSectionDividerBleed();
  return (
    <View
      style={[
        taskCardStyles.proseInset,
        sectionDividerBleedStyle(bleed, TASK_CARD_BODY_INSET),
        styles.best,
      ]}
      testID="global-quota-best"
    >
      <View style={columns.roomy ? columns.name : styles.bestLeadNarrow}>
        <Text style={styles.bestLabel}>{waiting ? "Next available" : "Best now"}</Text>
      </View>
      <View style={styles.bestBody}>
        <View style={styles.bestRow}>
          <FadeText style={styles.bestName}>
            {best.account.name}
            {best.account.plan ? (
              <Text style={styles.bestPlan}>{` · ${best.account.plan}`}</Text>
            ) : null}
          </FadeText>
          {multiLimit.kind === "dual" || multiLimit.modelCap ? (
            <MultiLimitBadges
              reading={multiLimit}
              showAccountLimit={multiLimit.kind === "dual"}
              testIDPrefix="global-quota-best"
            />
          ) : null}
        </View>
        <View style={styles.bestMetaRow}>
          <Text style={styles.bestReason} numberOfLines={2}>
            {best.reason}
          </Text>
          {next ? (
            <NextAccountBadge
              name={next.account.name}
              detail={next.reason}
              testID="global-quota-best-then"
            />
          ) : null}
        </View>
      </View>
    </View>
  );
}

function useConnection(account: QuotaAccount, serverId: string | null, view: ProviderUsageView) {
  const { config } = useDaemonConfig(serverId);
  const { entries } = useProvidersSnapshot(serverId);
  const usage =
    view.kind === "ready"
      ? view.payload.providers.find((entry) => entry.providerId === account.providerId)
      : undefined;
  const action = providerConnectionAction({
    providerId: account.providerId,
    providers: config?.providers,
    usage,
    snapshot: entries?.find((entry) => entry.provider === account.providerId),
  });
  return { action, usage };
}

/**
 * The far-right slot every row keeps while any account has a reset credit about to expire: a red
 * hourglass on the rows that do, nothing on the rest. Its tooltip and label say how long is left.
 */
function ResetExpirySlot({
  expiring,
  now,
  testID,
}: {
  expiring: ExpiringReset | null;
  now: number;
  testID: string;
}) {
  if (!expiring) return <View style={styles.expirySlot} />;
  const message = `Reset expires in ${resetExpiryCountdown(expiring, now)}`;
  return (
    <Tooltip delayDuration={200} enabledOnDesktop enabledOnMobile>
      <TooltipTrigger asChild>
        <View
          style={styles.expirySlot}
          accessibilityRole="image"
          accessibilityLabel={message}
          testID={testID}
        >
          <ExpiryIcon size={EXPIRY_ICON} strokeWidth={2} uniProps={expiryIconColor} />
        </View>
      </TooltipTrigger>
      <TooltipContent maxWidth={260}>
        <TooltipText label={message} />
      </TooltipContent>
    </Tooltip>
  );
}

function accountRowAccessibilityLabel(
  account: QuotaAccount,
  chartAccount: QuotaAccount,
  chartRunway: ReturnType<typeof accountRunway>,
  multiLimit: ReturnType<typeof deriveAccountMultiLimit>,
  expiring: ExpiringReset | null,
  now: number,
): string {
  const weeklySummary = runwaySummary(chartAccount, chartRunway, now);
  const summary =
    multiLimit.kind === "dual" && multiLimit.burst
      ? `${weeklySummary}; ${multiLimit.burst.detail}`
      : weeklySummary;
  const expiryLabel = expiring
    ? `, reset credit expires in ${resetExpiryCountdown(expiring, now)}`
    : "";
  return `${account.name}, ${summary}${expiryLabel}`;
}

function AccountRow({
  row,
  shortLabel,
  expiring,
  expirySlot,
  only,
  serverId,
  view,
  now,
  ticks,
  columns,
  scale,
  hour,
}: {
  row: RankedAccount;
  shortLabel: string | null;
  /** The account's reset credit that expires within the week, when it has one. */
  expiring: ExpiringReset | null;
  /** Whether rows keep the hourglass slot, which they do together. */
  expirySlot: boolean;
  only: boolean;
  serverId: string | null;
  view: ProviderUsageView;
  now: number;
  ticks: readonly DayTick[];
  columns: RowColumns;
  scale: QuotaScale;
  /** What the row draws in the Hour view; null in the week. */
  hour: HourPlot | null;
}) {
  const { account, runway } = row;
  const choice = usePanelStore((state) => state.quotaAccountExpanded[account.providerId]);
  // A lone account has nothing to make room for; otherwise its one line is the summary.
  const expanded = choice ?? only;
  const toggle = useCallback(() => {
    usePanelStore.getState().setQuotaAccountExpanded(account.providerId, !expanded);
  }, [account.providerId, expanded]);
  const toggleState = useMemo(() => ({ expanded }), [expanded]);
  // React Native Web does not map `accessibilityState.expanded` to `aria-expanded`.
  const webExpandedProps = useMemo(
    () => (isWeb ? ({ "aria-expanded": expanded } as const) : null),
    [expanded],
  );
  const { action, usage } = useConnection(account, serverId, view);

  const chartAccount = useMemo(() => weeklyChartAccount(account), [account]);
  const chartRunway = useMemo(
    () => (chartAccount === account ? runway : accountRunway(chartAccount, now)),
    [account, chartAccount, now, runway],
  );
  const limits = useMemo(
    () => modelLimits(chartAccount, chartRunway, now),
    [chartAccount, chartRunway, now],
  );
  const multiLimit = useMemo(
    () => deriveAccountMultiLimit(account, runway, now),
    [account, runway, now],
  );
  const labels = useMemo(
    () => runwayLabels(chartAccount, chartRunway, now),
    [chartAccount, chartRunway, now],
  );
  const shownLabels = rowLabels(chartAccount, labels, columns.wholeNames, hour);
  const next = (
    <ComingNext
      labels={shownLabels}
      columns={columns}
      testID={`global-quota-next-${account.providerId}`}
    />
  );
  const lane = laneView(hour, chartRunway, limits, null);
  const past = useMemo(
    () => (scale === "hour" ? [] : accountPast(chartAccount, chartRunway, now)),
    [scale, chartAccount, chartRunway, now],
  );
  const rowLabel = accountRowAccessibilityLabel(
    account,
    chartAccount,
    chartRunway,
    multiLimit,
    expiring,
    now,
  );
  const description = hour
    ? hourDescription(chartAccount, hour, limits, now)
    : [
        `${account.name}, 7-day runway centered on now: ${runwayDescription(chartRunway, now)}`,
        ...limits.gaps.map((gap) => gap.label),
        ...limits.chips.map((chip) => chip.text),
      ].join(". ");
  // A button cannot sit inside the row's own button, so Reconnect takes the trailing column
  // beside it, or a line of its own where that column only fits a reading.
  const reconnect: ReactNode = action ? (
    <ProviderReconnectControl
      usage={usage}
      serverId={serverId}
      providerId={account.providerId}
      name={account.name}
    />
  ) : null;
  const reconnectBeside = reconnect !== null && columns.roomy;
  const rowToggleStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.rowToggle,
      columns.row,
      columns.stacked && styles.rowToggleStacked,
      !reconnectBeside && styles.rowToggleFullBleed,
      styles.rowToggleHoverable,
      pressed && styles.rowTogglePressed,
    ],
    [columns.row, columns.stacked, reconnectBeside],
  );
  return (
    <View
      // No rule between accounts: they share one axis and one now line, and read as one chart.
      style={taskCardStyles.proseInset}
      testID={`global-quota-account-${account.providerId}`}
    >
      <View style={[styles.row, columns.row]}>
        <Pressable
          {...webExpandedProps}
          onPress={toggle}
          style={rowToggleStyle}
          accessibilityRole="button"
          accessibilityState={toggleState}
          accessibilityLabel={rowLabel}
          testID={`global-quota-toggle-${account.providerId}`}
        >
          <View style={[styles.nameCell, columns.name, columns.nameLead]}>
            <Text style={styles.name} numberOfLines={columns.wholeNames ? 2 : 1}>
              {account.name}
            </Text>
            {shortLabel ? (
              <Text
                style={[styles.shortTag, columns.wholeNames && styles.shortTagWhole]}
                numberOfLines={1}
                testID={`global-quota-tag-${account.providerId}`}
              >
                {shortLabel}
              </Text>
            ) : null}
            <QuotaCaret expanded={expanded} />
          </View>
          <View style={styles.laneCell}>
            <RunwayLane
              runway={lane.runway}
              past={hour ? hour.past : past}
              origin={LANE_NOW}
              ticks={ticks}
              label={description}
              models={lane.models}
              burstNotch={lane.burstNotch}
              range={lane.range}
              pastNote={lane.pastNote}
              tall={columns.twoLine}
              testID={`global-quota-lane-${account.providerId}`}
            />
          </View>
          {reconnectBeside ? null : (
            <View style={[styles.trail, columns.trail]}>
              {columns.roomy && !columns.twoLine ? next : null}
              <View style={readingStyle(columns)}>
                <MultiLimitBadges
                  reading={multiLimit}
                  compact={!columns.roomy}
                  testIDPrefix={`global-quota-${account.providerId}`}
                />
                {columns.twoLine ? next : null}
              </View>
              {expirySlot ? (
                <ResetExpirySlot
                  expiring={expiring}
                  now={now}
                  testID={`global-quota-reset-expiry-${account.providerId}`}
                />
              ) : null}
            </View>
          )}
          {columns.stacked ? next : null}
        </Pressable>
        {reconnectBeside ? <View style={[styles.trail, columns.trail]}>{reconnect}</View> : null}
      </View>
      {reconnect !== null && !reconnectBeside ? (
        <View style={styles.reconnectBelow}>{reconnect}</View>
      ) : null}
      {expanded ? (
        <AccountDetail account={account} now={now} serverId={serverId} canReset={!action} />
      ) : null}
    </View>
  );
}

/** The reading's place in the trailing column: alone, beside what comes next, or over it. */
function readingStyle(columns: RowColumns) {
  if (columns.twoLine) return styles.readingTwoLine;
  return columns.wholeNames ? styles.reading : styles.readingOneLine;
}

/**
 * What a row's lane draws: the week's runway with its model lines and burst notch, or the Hour
 * view's plot. The Hour lane is the short window itself, so it has no notch for one.
 */
function laneView(
  hour: HourPlot | null,
  runway: RankedAccount["runway"],
  limits: ReturnType<typeof modelLimits>,
  burstNotch: ReturnType<typeof deriveAccountMultiLimit>["burstNotch"],
) {
  if (!hour) {
    return { runway, models: limits.models, burstNotch, range: undefined, pastNote: null };
  }
  return {
    runway: hour.runway,
    models: hour.overlays,
    burstNotch: null,
    range: hour.range,
    pastNote: hour.noRecent ? NO_RECENT_NOTE : null,
  };
}

/** The Hour lane read aloud, with why its past half is empty or approximate. */
function hourDescription(
  account: QuotaAccount,
  hour: HourPlot,
  limits: ReturnType<typeof modelLimits>,
  now: number,
): string {
  const plotting = hour.label ? `, plotting ${hour.label}` : "";
  const notes: string[] = [];
  if (hour.noRecent) notes.push("No readings in the last 3 hours");
  if (hour.coarse) notes.push("Readings are far apart, so the past is approximate");
  return [
    `${account.name}, 6-hour view centered on now${plotting}: ${runwayDescription(hour.runway, now, HOUR_VIEW_HORIZON_MS)}`,
    ...notes,
    ...limits.chips.map((chip) => chip.text),
  ].join(". ");
}

/**
 * What a row says is ahead. The Hour view names what its plotted limit does next. In the week,
 * whole-name rows list every reset and one-line rows only the nearest thing ahead.
 */
function rowLabels(
  account: QuotaAccount,
  labels: readonly LaneLabel[],
  wholeNames: boolean,
  hour: HourPlot | null,
): readonly LaneLabel[] {
  if (hour) return hourLabels(hour);
  return wholeNames ? labels : nearestOnly(account, labels);
}

/** The Hour view's next moment, in the shape a row lists what is ahead. */
function hourLabels(hour: HourPlot): readonly LaneLabel[] {
  return hour.next ? [{ at: LANE_NOW, parts: [hour.next] }] : [];
}

/**
 * The nearest thing ahead with a short window named in short, "5h resets Thu 2:42 AM" for "5-hour
 * window resets Thu 2:42 AM", so a row's trailing column can say it whole. The weekly allowance
 * is what a row is about, so its name is dropped: "resets Sat 4:35 PM".
 */
function nearestOnly(account: QuotaAccount, labels: readonly LaneLabel[]): readonly LaneLabel[] {
  const first = labels[0];
  const next = first?.parts[0];
  if (!first || !next) return [];
  const named = account.windows.find((window) => next.text.startsWith(`${window.label} `));
  const text = named ? shortened(named, next.text.slice(named.label.length)) : next.text;
  return [{ ...first, parts: [{ ...next, text }] }];
}

/** Under the reading in a two-line row; otherwise where the row's layout puts it. */
function nextPlace<Style>(columns: RowColumns, otherwise: Style) {
  return columns.twoLine ? styles.nextUnder : otherwise;
}

function shortened(named: QuotaAccount["windows"][number], rest: string): string {
  const tag = burstWindowTag(named);
  return tag ? `${tag}${rest}` : rest.trimStart();
}

/**
 * When each limit resets or runs out: beside the lane, or on a line of its own below it. A
 * one-line row gives it what the reading leaves of the trail, cut short where it must be.
 */
function ComingNext({
  labels,
  columns,
  testID,
}: {
  labels: readonly LaneLabel[];
  columns: RowColumns;
  testID: string;
}) {
  if (labels.length === 0) return null;
  const oneLine = !columns.wholeNames;
  const beside = columns.roomy;
  const besideStyle = oneLine ? styles.nextOneLine : styles.nextBeside;
  return (
    <View style={nextPlace(columns, beside ? besideStyle : styles.nextBelow)} testID={testID}>
      {labels.map((label) => (
        <Text
          key={`${label.at}-${label.parts[0]?.text}`}
          style={[styles.next, beside && styles.nextTextBeside]}
          numberOfLines={oneLine ? 1 : undefined}
        >
          {label.parts.map((part) => (
            <Text
              key={part.text}
              style={[
                part.tone === "warning" && styles.warning,
                part.tone === "muted" && styles.nextMuted,
              ]}
            >
              {part.text}
            </Text>
          ))}
        </Text>
      ))}
    </View>
  );
}

/** Signed-out accounts show Reconnect in their header instead of reset credits. */
function AccountDetail({
  account,
  now,
  serverId,
  canReset,
}: {
  account: QuotaAccount;
  now: number;
  serverId: string | null;
  canReset: boolean;
}) {
  let status = account.status;
  if (account.disconnected && account.windows.length && account.fetchedAt) {
    status = `Account disconnected. Showing last known usage from ${formatResetMoment(account.fetchedAt)}.`;
  }
  return (
    <View style={styles.detail} testID={`global-quota-detail-${account.providerId}`}>
      {status ? <Text style={styles.status}>{status}</Text> : null}
      {account.observed ? (
        <Text style={styles.moment} testID={`global-quota-observed-${account.providerId}`}>
          {OBSERVED_NOTE}
        </Text>
      ) : null}
      {account.windows.map((window) => (
        <WindowRow
          key={window.id}
          window={window}
          account={account}
          stale={account.disconnected}
          now={now}
        />
      ))}
      {account.balances.map((balance) => (
        <BalanceRow key={balance.id} balance={balance} now={now} />
      ))}
      {account.running > 0 ? (
        <Fact
          label="Running"
          value={`${account.running} ${account.running === 1 ? "agent" : "agents"}`}
        />
      ) : null}
      {account.plan ? <Fact label="Plan" value={account.plan} /> : null}
      {/* The observation note above already says where the reading came from. */}
      {account.details
        .filter((detail) => detail.id !== LIMIT_OBSERVATION_DETAIL_ID)
        .map((detail) => (
          <Fact key={detail.id} label={detail.label} value={detail.value} tone={detail.tone} />
        ))}
      {account.source ? <Fact label="Source" value={account.source} /> : null}
      {canReset ? (
        <View style={styles.actions}>
          <ProviderResetControl
            serverId={serverId}
            providerId={account.providerId}
            name={account.name}
            now={now}
            compact
          />
        </View>
      ) : null}
    </View>
  );
}

function Fact({ label, value, tone }: { label: string; value: string; tone?: ProviderUsageTone }) {
  return (
    <View style={styles.fact}>
      <Text style={styles.factLabel} numberOfLines={1}>
        {label}
      </Text>
      <Text
        style={[
          styles.factValue,
          tone === "warning" && styles.warning,
          tone === "danger" && styles.danger,
        ]}
      >
        {value}
      </Text>
    </View>
  );
}

const METER_LEVEL_TEXT: Partial<Record<Tone, string>> = { warning: ", low", danger: ", very low" };

function Meter({ remaining, tone, label }: { remaining: number; tone: Tone; label: string }) {
  const fill = useMemo(
    () => [
      styles.fill,
      (tone === "warning" || tone === "danger") && styles.warningFill,
      tone === "stale" && styles.staleFill,
      { width: `${remaining}%` as `${number}%` },
    ],
    [remaining, tone],
  );
  const value = useMemo(() => ({ min: 0, max: 100, now: Math.round(remaining) }), [remaining]);
  // React Native Web drops `accessibilityValue`, so the web meter carries its value as aria
  // props. The level is in words as well as color.
  const webValue = useMemo(() => {
    if (!isWeb) return null;
    const level = METER_LEVEL_TEXT[tone] ?? "";
    return {
      "aria-valuemin": 0,
      "aria-valuemax": 100,
      "aria-valuenow": Math.round(remaining),
      "aria-valuetext": `${Math.round(remaining)}% left${level}`,
    } as object;
  }, [remaining, tone]);
  return (
    <View
      {...webValue}
      style={styles.meter}
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityValue={value}
    >
      <View style={fill} />
    </View>
  );
}

function WindowRow({
  window,
  account,
  stale,
  now,
}: {
  window: QuotaWindowRow;
  account: QuotaAccount;
  stale: boolean;
  now: number;
}) {
  const tone = toneOf(window.remaining, { stale, tone: window.tone });
  const passed = window.resetsAt !== null && Date.parse(window.resetsAt) <= now;
  const notStarted =
    window.resetsAt === null && window.remaining !== null && window.remaining >= 99.5;
  return (
    <View testID={`global-quota-window-${account.providerId}-${window.id}`}>
      <View style={styles.windowTop}>
        <Text style={styles.windowLabel} numberOfLines={1}>
          {window.label}
          {window.separate ? <Text style={styles.windowNote}> · separate</Text> : null}
        </Text>
        <Text
          style={[
            styles.pct,
            window.limiting && styles.pctLimiting,
            tone === "warning" && styles.warning,
            tone === "danger" && styles.danger,
          ]}
        >
          {window.remaining === null ? "Unknown" : `${Math.round(window.remaining)}%`}
        </Text>
      </View>
      {window.remaining !== null ? (
        <Meter
          remaining={window.remaining}
          tone={tone}
          label={`${account.name} ${window.label} remaining`}
        />
      ) : null}
      {notStarted ? (
        <Text style={styles.moment}>Not started. Opens with the first message.</Text>
      ) : (
        <MomentLine
          prefix={passed ? "Reset" : "Resets"}
          suffix={passed && stale ? " (awaiting refresh)" : ""}
          iso={window.resetsAt}
          now={now}
        />
      )}
      {window.runsOutAt && !stale ? (
        <MomentLine
          prefix="At this pace, runs out"
          iso={window.runsOutAt}
          now={now}
          warning
          testID={`global-quota-pace-${account.providerId}-${window.id}`}
        />
      ) : null}
    </View>
  );
}

function BalanceRow({ balance, now }: { balance: QuotaBalanceRow; now: number }) {
  if (balance.remaining === null) return null;
  if (balance.limit === null) {
    return (
      <Fact
        label={balance.label}
        value={`${formatAmount(balance.remaining, balance.unit)}${unitSuffix(balance)} left`}
      />
    );
  }
  const remainingPct = Math.max(0, Math.min(100, (100 * balance.remaining) / balance.limit));
  const tone = toneOf(remainingPct);
  return (
    <View>
      <View style={styles.windowTop}>
        <Text style={styles.windowLabel} numberOfLines={1}>
          {balance.label}
        </Text>
        <Text
          style={[
            styles.pct,
            tone === "warning" && styles.warning,
            tone === "danger" && styles.danger,
          ]}
        >
          {formatAmount(balance.remaining, balance.unit)}
          <Text style={styles.pctUnit}>
            {` of ${formatAmount(balance.limit, balance.unit)}${unitSuffix(balance)}`}
          </Text>
        </Text>
      </View>
      <Meter remaining={remainingPct} tone={tone} label={`${balance.label} remaining`} />
      <MomentLine prefix="Renews" iso={balance.resetsAt} now={now} />
    </View>
  );
}

function unitSuffix(balance: QuotaBalanceRow): string {
  if (balance.unit === "credits") return " credits";
  if (balance.unit === "requests") return " requests";
  return "";
}

/** An absolute moment with its countdown; hovering or pressing shows the same moment in UTC. */
function MomentLine({
  prefix,
  suffix = "",
  iso,
  now,
  warning = false,
  testID,
}: {
  prefix: string;
  suffix?: string;
  iso: string | null;
  now: number;
  warning?: boolean;
  testID?: string;
}) {
  const moment = formatResetMoment(iso);
  if (!moment) {
    return prefix === "Resets" ? <Text style={styles.moment}>Reset time unavailable</Text> : null;
  }
  const countdown = formatCountdown(iso, now);
  const utc = formatUtcMoment(iso);
  return (
    <Tooltip delayDuration={250} enabledOnDesktop enabledOnMobile>
      <TooltipTrigger asChild>
        <View style={styles.momentRow} testID={testID}>
          <Text style={[styles.moment, warning && styles.warning]}>
            {`${prefix} ${moment}${suffix}`}
            {countdown ? (
              // Non-breaking spaces keep the countdown on one line when the moment wraps.
              <Text style={styles.countdown}>{` · ${countdown.replace(/ /g, " ")}`}</Text>
            ) : null}
          </Text>
        </View>
      </TooltipTrigger>
      <TooltipContent maxWidth={320}>
        <TooltipText label={moment} description={utc ?? undefined} />
      </TooltipContent>
    </Tooltip>
  );
}

const styles = StyleSheet.create((theme) => ({
  list: { paddingBottom: theme.spacing[2] },
  axisTop: { paddingTop: theme.spacing[2] },
  // Flat header separated from the lanes by a full-width rule; balances the vertical inset with the footer.
  best: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: COLUMN_GAP,
    paddingTop: theme.spacing[1],
    paddingBottom: theme.spacing[3],
    marginBottom: theme.spacing[2],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.divider,
  },
  bestLeadNarrow: { flexShrink: 0 },
  bestBody: { flex: 1, minWidth: 0, gap: 2 },
  bestLabel: {
    paddingTop: 3,
    color: theme.colors.foregroundExtraMuted,
    fontSize: 10,
    letterSpacing: 0.6,
    textTransform: "uppercase",
  },
  bestName: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  bestRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    minWidth: 0,
  },
  bestMetaRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    minWidth: 0,
  },
  bestPlan: { color: theme.colors.foregroundMuted, fontWeight: theme.fontWeight.normal },
  bestReason: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm - 1,
    fontVariant: ["tabular-nums"],
  },
  // Rows have no space between them, so each one's now line meets the next.
  row: { flexDirection: "row", alignItems: "center", gap: COLUMN_GAP, minHeight: LANE_ROW_HEIGHT },
  rowToggle: {
    flex: 1,
    minWidth: 0,
    minHeight: LANE_ROW_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    gap: COLUMN_GAP,
    marginLeft: -ROW_HOVER_BLEED,
    paddingLeft: ROW_HOVER_BLEED,
    borderRadius: theme.borderRadius.md,
  },
  // The name takes the first line whole; the lane and the reading wrap under it.
  rowToggleStacked: { flexWrap: "wrap", rowGap: 0, paddingTop: theme.spacing[1] },
  shortTag: {
    flexShrink: 2,
    minWidth: 0,
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm - 2,
    fontWeight: theme.fontWeight.medium,
    fontVariant: ["tabular-nums"],
  },
  rowToggleFullBleed: {
    marginRight: -ROW_HOVER_BLEED,
    paddingRight: ROW_HOVER_BLEED,
  },
  rowToggleHoverable: hoverStyle({ backgroundColor: theme.colors.hoverFill }),
  rowTogglePressed: { backgroundColor: theme.colors.surface2 },
  nameCell: { flexDirection: "row", alignItems: "center", gap: CARET_GAP },
  name: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  laneCell: { flex: 1, minWidth: 0 },
  trail: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: COLUMN_GAP,
  },
  // A whole name leaves its short tag uncut.
  shortTagWhole: { flexShrink: 0 },
  reading: { flex: 1, minWidth: 0, alignItems: "flex-end" },
  // In a one-line row the reading keeps its size and what comes next takes the rest.
  readingOneLine: { flexShrink: 0 },
  // The reading over what comes next, both against the row's right edge.
  readingTwoLine: { flex: 1, minWidth: 0, alignItems: "flex-end", gap: 3 },
  nextUnder: { maxWidth: "100%" },
  nextBeside: { width: NEXT_WIDTH },
  nextOneLine: { flexShrink: 1, minWidth: 0 },
  nextTextBeside: { textAlign: "right" },
  // Two times share the line where they fit, and wrap whole where they do not.
  nextBelow: {
    width: "100%",
    flexDirection: "row",
    flexWrap: "wrap",
    columnGap: theme.spacing[3],
    paddingBottom: theme.spacing[1],
  },
  next: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm - 1,
    fontVariant: ["tabular-nums"],
  },
  nextMuted: { color: theme.colors.foregroundExtraMuted },
  // Pulled in against the trail's gap, so the slot costs exactly what the column grew by.
  expirySlot: {
    width: EXPIRY_ICON,
    marginLeft: EXPIRY_SLOT - EXPIRY_ICON - COLUMN_GAP,
    flexShrink: 0,
    alignItems: "flex-end",
    justifyContent: "center",
  },
  reconnectBelow: { flexDirection: "row", justifyContent: "flex-end", paddingBottom: 4 },
  detail: { gap: theme.spacing[3], paddingTop: theme.spacing[1], paddingBottom: theme.spacing[3] },
  status: { color: theme.colors.statusWarning, fontSize: theme.fontSize.sm - 1 },
  windowTop: { flexDirection: "row", alignItems: "baseline", gap: theme.spacing[1] },
  windowLabel: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm - 1,
  },
  windowNote: { color: theme.colors.foregroundExtraMuted },
  pct: {
    marginLeft: "auto",
    flexShrink: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm - 1,
    fontVariant: ["tabular-nums"],
  },
  pctLimiting: { color: theme.colors.foreground, fontWeight: theme.fontWeight.medium },
  pctUnit: { color: theme.colors.foregroundExtraMuted },
  meter: {
    height: 3,
    borderRadius: 1.5,
    overflow: "hidden",
    backgroundColor: theme.colors.surface3,
    marginVertical: 4,
  },
  fill: {
    height: 3,
    borderRadius: 1.5,
    backgroundColor: theme.colors.foregroundMuted,
    opacity: 0.55,
  },
  warningFill: { backgroundColor: theme.colors.statusDotWarning, opacity: 1 },
  staleFill: { backgroundColor: theme.colors.foregroundExtraMuted },
  momentRow: { alignSelf: "flex-start", maxWidth: "100%" },
  moment: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm - 2,
    fontVariant: ["tabular-nums"],
  },
  countdown: { color: theme.colors.foregroundExtraMuted },
  fact: { flexDirection: "row", gap: theme.spacing[2] },
  factLabel: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm - 1,
  },
  factValue: {
    flexShrink: 0,
    maxWidth: "65%",
    textAlign: "right",
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm - 1,
  },
  actions: { flexDirection: "row", gap: theme.spacing[2] },
  coarseNote: {
    paddingTop: theme.spacing[1],
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm - 2,
  },
  warning: { color: theme.colors.statusWarning },
  danger: { color: theme.colors.destructive },
}));
