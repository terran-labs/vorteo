import {
  DEFAULT_PROVIDER_MARK,
  providerLab,
  providerLabAndApp,
  type ProviderMark,
} from "@/components/provider-lab";
import { bestChoice, rankedRows } from "./best-account";
import { weeklyChartAccount, type QuotaAccount } from "./global-quota";
import {
  accountRunway,
  formatShortMoment,
  modelLimits,
  runwaySummary,
  type ModelLimitLane,
  type Runway,
} from "./runway";

/**
 * One account's week for the sidebar footer: the same lane the quotas card draws, at a size
 * that only shows its shape. Now is the left edge and every cell covers the same seven days,
 * so cells compare.
 */
export interface QuotaCellSeries {
  key: string;
  /** Two or three characters under the cell, such as "C1" or "A1". */
  label: string;
  name: string;
  family: string;
  /** What narrow cells gather by: the provider family, or its lab when accounts show by lab. */
  group: string;
  /** The label's letter: the app's, or the lab's when accounts show by lab and it is known. */
  letter: string;
  /** Lab and app for the hover, such as "Anthropic Claude": the same whichever the letter shows. */
  maker: string;
  runway: Runway;
  /** The account's line for speech, such as "54% left · resets Thu 6:00 AM". */
  summary: string;
  /** The account Best now would name. */
  best: boolean;
  /** Models whose own limit is below the account's, least left first. */
  models: ModelLimitLane[];
}

/** A cell as drawn: always one account, never a merged group. */
export interface QuotaCell {
  key: string;
  label: string;
  series: QuotaCellSeries;
}

export interface QuotaCellLayout {
  cells: QuotaCell[];
  cellWidth: number;
  /** Beside the installation name, or on rows of their own beneath it. */
  placement: "beside" | "below";
  /** Cells per row; with more accounts than this, they tile onto further rows. */
  columns: number;
  /** The width the rows of cells take. */
  width: number;
}

/** Filled lanes need more air between them than line charts did. */
export const QUOTA_CELL_GAP = 5;
/** Below this a cell cannot show its meter, a slope and a mark legibly. */
export const QUOTA_CELL_MIN_WIDTH = 22;

/** `claude-account-…` belongs to the Claude family. */
export function quotaProviderFamily(providerId: string): string {
  return providerId.split("-")[0] || providerId;
}

const FAMILY_LETTERS: Record<string, string> = { claude: "C", codex: "X" };

function familyLetter(family: string): string {
  return FAMILY_LETTERS[family] ?? family.charAt(0).toUpperCase();
}

function shortLabel(letter: string, name: string, index: number): string {
  const number = /(\d+)(?!.*\d)/.exec(name)?.[1] ?? String(index + 1);
  return `${letter}${number}`;
}

/**
 * Every signed-in account whose usage is known, in the quotas card's own order. Shown by lab,
 * an account takes its lab's letter and is numbered among that lab's accounts; a provider with
 * no known lab keeps its app's letter.
 */
export function quotaCellSeries(
  accounts: readonly QuotaAccount[],
  now: number,
  mark: ProviderMark = DEFAULT_PROVIDER_MARK,
): QuotaCellSeries[] {
  const rows = rankedRows(accounts, now);
  const best = bestChoice(rows, now)?.best.account.providerId ?? null;
  const perGroup = new Map<string, number>();
  return accounts.flatMap((account): QuotaCellSeries[] => {
    const baseRunway = rows.find((row) => row.account === account)?.runway;
    if (!baseRunway || account.disconnected || baseRunway.state === "unknown") return [];
    const chartAccount = weeklyChartAccount(account);
    const runway = chartAccount === account ? baseRunway : accountRunway(chartAccount, now);
    if (runway.state === "unknown") return [];
    const family = quotaProviderFamily(account.providerId);
    const lab = mark === "lab" ? providerLab(family) : null;
    const group = lab ?? family;
    const letter = lab ? lab.charAt(0).toUpperCase() : familyLetter(family);
    const index = perGroup.get(group) ?? 0;
    perGroup.set(group, index + 1);
    return [
      {
        key: account.providerId,
        label: shortLabel(letter, account.name, index),
        name: account.name,
        family,
        group,
        letter,
        maker: providerLabAndApp(family),
        runway,
        summary: footerSummary(chartAccount, runway, now),
        best: account.providerId === best,
        models: modelLimits(chartAccount, runway, now).models,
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

const EMPTY_LAYOUT: QuotaCellLayout = {
  cells: [],
  cellWidth: 0,
  placement: "beside",
  columns: 0,
  width: 0,
};

/**
 * Every account always has its own cell: none is merged, dropped or clipped. While they all fit
 * beside the installation name they share that room. When they do not, they move beneath it,
 * and tile onto as many rows as they need, filling each from the left at one width.
 *
 * `besideRoom` is what the name leaves on its row and `belowRoom` a full row of their own. Both
 * come from the footer's width and the name's steady width, neither of which this choice
 * changes, so it cannot flip back and forth while the sidebar is dragged.
 */
export function quotaCellLayout(
  series: readonly QuotaCellSeries[],
  rowWidth: number,
  besideRoom: number,
  belowRoom: number,
): QuotaCellLayout {
  if (series.length === 0 || rowWidth <= 0) return EMPTY_LAYOUT;
  const cells = series.map((entry) => ({ key: entry.key, label: entry.label, series: entry }));
  if (cellsFit(cells.length, besideRoom)) {
    const width = quotaChartWidth(series, rowWidth, besideRoom);
    return {
      cells,
      cellWidth: cellWidthFor(cells.length, width),
      placement: "beside",
      columns: cells.length,
      width,
    };
  }
  const columns = Math.min(
    cells.length,
    Math.max(1, Math.floor((belowRoom + QUOTA_CELL_GAP) / (QUOTA_CELL_MIN_WIDTH + QUOTA_CELL_GAP))),
  );
  // Whole pixels, so a row never rounds up past its room and sheds its last cell.
  const cellWidth = Math.floor(cellWidthFor(columns, belowRoom));
  return {
    cells,
    cellWidth,
    placement: "below",
    columns,
    width: columns * cellWidth + (columns - 1) * QUOTA_CELL_GAP,
  };
}
