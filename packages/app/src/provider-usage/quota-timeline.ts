import { bestChoice, rankedRows } from "./best-account";
import type { QuotaAccount } from "./global-quota";
import { formatShortMoment, runwaySummary, type Runway } from "./runway";

/**
 * One account's week for the sidebar footer: the same lane the quotas card draws, at a size
 * that only shows its shape. Now is the left edge and every cell covers the same seven days,
 * so cells compare.
 */
export interface QuotaCellSeries {
  key: string;
  /** Two or three characters under the cell, such as "C1". */
  label: string;
  name: string;
  family: string;
  runway: Runway;
  /** The account's line for speech, such as "54% left · resets Thu 6:00 AM". */
  summary: string;
  /** The account Best now would name. */
  best: boolean;
}

/** A cell as drawn: one account, or a provider family shown by its riskiest account. */
export interface QuotaCell {
  key: string;
  label: string;
  series: QuotaCellSeries;
  /** Accounts the cell stands for; above 1 for a family cell. */
  count: number;
}

export interface QuotaCellLayout {
  cells: QuotaCell[];
  cellWidth: number;
  /** Families left out for lack of room; shown as +N only when above zero. */
  overflow: number;
}

/** Filled lanes need more air between them than line charts did. */
export const QUOTA_CELL_GAP = 5;
/** Below this a cell cannot show its meter, a slope and a mark legibly. */
export const QUOTA_CELL_MIN_WIDTH = 22;
/** Room the +N count takes, including its gap. */
export const QUOTA_OVERFLOW_WIDTH = 24;

/** `claude-account-…` belongs to the Claude family. */
export function quotaProviderFamily(providerId: string): string {
  return providerId.split("-")[0] || providerId;
}

const FAMILY_LETTERS: Record<string, string> = { claude: "C", codex: "X" };

function familyLetter(family: string): string {
  return FAMILY_LETTERS[family] ?? family.charAt(0).toUpperCase();
}

function shortLabel(family: string, name: string, index: number): string {
  const number = /(\d+)(?!.*\d)/.exec(name)?.[1] ?? String(index + 1);
  return `${familyLetter(family)}${number}`;
}

/** Every signed-in account whose usage is known, in the quotas card's own order. */
export function quotaCellSeries(accounts: readonly QuotaAccount[], now: number): QuotaCellSeries[] {
  const rows = rankedRows(accounts, now);
  const best = bestChoice(rows, now)?.best.account.providerId ?? null;
  const perFamily = new Map<string, number>();
  return accounts.flatMap((account): QuotaCellSeries[] => {
    const runway = rows.find((row) => row.account === account)?.runway;
    if (!runway || account.disconnected || runway.state === "unknown") return [];
    const family = quotaProviderFamily(account.providerId);
    const index = perFamily.get(family) ?? 0;
    perFamily.set(family, index + 1);
    return [
      {
        key: account.providerId,
        label: shortLabel(family, account.name, index),
        name: account.name,
        family,
        runway,
        summary: footerSummary(account, runway, now),
        best: account.providerId === best,
      },
    ];
  });
}

function footerSummary(account: QuotaAccount, runway: Runway, now: number): string {
  const summary = runwaySummary(account, runway, now);
  const runOut = runway.events.find((event) => event.kind === "runsOut");
  if (!runOut) return summary;
  const time = formatShortMoment(runOut.time, now, undefined, { approximate: true });
  const change = runOut.after === "credits" ? "switches to credits" : "runs out";
  return `${summary} · ${change} around ${time}`;
}

const SPENT_NOW = -1;

/** When the account stops being able to work on its plan: now, at a run-out, or never. */
function spentAt(runway: Runway): number {
  if (runway.state === "out" || runway.state === "credits") return SPENT_NOW;
  return runway.events.find((event) => event.kind === "runsOut")?.at ?? Infinity;
}

/** Soonest out first, then least left: the order cells give way in when room runs short. */
function riskOrder(left: QuotaCellSeries, right: QuotaCellSeries): number {
  const leftOut = spentAt(left.runway);
  const rightOut = spentAt(right.runway);
  if (leftOut !== rightOut) return leftOut - rightOut;
  return (left.runway.segments[0]?.from ?? 0) - (right.runway.segments[0]?.from ?? 0);
}

function cellsFit(count: number, width: number): boolean {
  return count > 0 && (width - QUOTA_CELL_GAP * (count - 1)) / count >= QUOTA_CELL_MIN_WIDTH;
}

/** Cells split the chart's width evenly; the chart, not the cell, decides how wide they get. */
function cellWidthFor(count: number, width: number): number {
  const share = (width - QUOTA_CELL_GAP * (count - 1)) / Math.max(1, count);
  return Math.max(QUOTA_CELL_MIN_WIDTH, share);
}

/** The chart takes at least this share of the footer row. */
export const QUOTA_CHART_MIN_SHARE = 0.55;

/**
 * How wide the chart is: at least `QUOTA_CHART_MIN_SHARE` of the row, and the whole free room
 * when that is what keeps every account in its own cell. What is left is open space between the
 * installation name and the chart.
 */
export function quotaChartWidth(
  series: readonly QuotaCellSeries[],
  rowWidth: number,
  room: number,
): number {
  if (room <= 0) return 0;
  const preferred = Math.min(room, Math.round(rowWidth * QUOTA_CHART_MIN_SHARE));
  return cellsFit(series.length, preferred) ? preferred : room;
}

/**
 * Every account shares the width while each cell stays legible. When they do not fit, each
 * provider family takes one cell showing its riskiest account. Only when even the families do
 * not fit do the riskiest stay and the rest become a +N count.
 */
export function quotaCellLayout(
  series: readonly QuotaCellSeries[],
  width: number,
): QuotaCellLayout {
  if (series.length === 0 || width <= 0) return { cells: [], cellWidth: 0, overflow: 0 };
  if (cellsFit(series.length, width)) {
    const cells = series.map((entry) => ({
      key: entry.key,
      label: entry.label,
      series: entry,
      count: 1,
    }));
    return { cells, cellWidth: cellWidthFor(cells.length, width), overflow: 0 };
  }
  const families = new Map<string, QuotaCellSeries[]>();
  for (const entry of series)
    families.set(entry.family, [...(families.get(entry.family) ?? []), entry]);
  const groups = [...families.entries()]
    .map(([family, members]): QuotaCell => {
      const worst = [...members].sort(riskOrder)[0]!;
      return {
        key: family,
        label: members.length > 1 ? `${familyLetter(family)}·${members.length}` : worst.label,
        series: worst,
        count: members.length,
      };
    })
    .sort((left, right) => riskOrder(left.series, right.series));
  if (cellsFit(groups.length, width)) {
    return { cells: groups, cellWidth: cellWidthFor(groups.length, width), overflow: 0 };
  }
  const room = width - QUOTA_OVERFLOW_WIDTH;
  const fit = Math.max(
    1,
    Math.floor((room + QUOTA_CELL_GAP) / (QUOTA_CELL_MIN_WIDTH + QUOTA_CELL_GAP)),
  );
  const shown = groups.slice(0, fit);
  return {
    cells: shown,
    cellWidth: cellWidthFor(shown.length, room),
    overflow: groups.length - shown.length,
  };
}
