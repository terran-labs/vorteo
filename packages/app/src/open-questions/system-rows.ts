import { isSystemHealthFault, type SystemHealthItem } from "@/screens/settings/system/health-model";

/** The catalog entry of the skill selector, where a pending skill removal is reviewed. */
export const SKILL_SELECTOR_SETTING = {
  pane: "agents.skills",
  settingId: "agents.tools.orchestrationSkills",
};

/** At most this many items are named while owner controls are locked; more become one row. */
export const MAX_LOCKED_SYSTEM_ROWS = 3;

/**
 * One line in the global Questions list that comes from the installation rather than a thread.
 * It is built from the installation's own state and stored nowhere.
 *
 * - `decision`: something to approve or review, read as a question; opens its existing card.
 * - `fault`: something broken, drawn with the warning mark; opens where its Fix goes. It leaves
 *   the list when the fault clears.
 * - `unlock`: more locked items than can be named; asks to unlock.
 * - `more`: health checks only Settings can name; opens the System health list.
 */
export interface SystemRow {
  key: string;
  kind: "decision" | "fault" | "unlock" | "more";
  /** What it is, such as "2 restart requests". */
  label: string;
  /** Where it stands, such as "Waiting for approval"; empty when the label says it all. */
  status: string;
  /** How many requests or checks the row stands for, as the System health list counts them. */
  count: number;
  /** The item the row opens; absent for `unlock` and `more`, which open the list itself. */
  item?: SystemHealthItem;
  /** Pressing it asks for owner access first. */
  needsUnlock: boolean;
  /** A settings row the row opens when it has no health item, such as the skill selector. */
  setting?: { pane: string; settingId: string };
}

/**
 * The computers whose skill selection waits for the owner's review: every other shared setting is
 * applied there and only the skill change holds. Known only with owner access, since it is read
 * from the owner's settings snapshot.
 */
export function skillReviewComputers(
  sources: Readonly<Record<string, { error?: string | null } | undefined>> | null | undefined,
  environments: readonly { serverId: string; kind: string }[] | null | undefined,
): { serverId: string; label: string }[] {
  const computers: { serverId: string; label: string }[] = [];
  for (const [serverId, source] of Object.entries(sources ?? {})) {
    if (source?.error !== "skill_removal_review_required") continue;
    const kind = environments?.find((environment) => environment.serverId === serverId)?.kind;
    computers.push({ serverId, label: kind === "host" ? "Host" : "Legacy container" });
  }
  return computers;
}

/**
 * Every System item as a row of the Questions list.
 *
 * `updateListed` is true when the list already shows the installation's update as its own row
 * and that row stands for every update needing review, so the "upgrades" item would say the same
 * thing twice. An update item that covers anything else stays.
 *
 * `extras` are the health checks the Settings list last published by count only.
 */
export function collectSystemRows(input: {
  items: readonly SystemHealthItem[];
  extras: number;
  locked: boolean;
  updateListed: boolean;
  /** From `skillReviewComputers`; each is always its own named row. */
  skillReviews?: readonly { serverId: string; label: string }[];
}): SystemRow[] {
  const items = input.items.filter((item) => !(input.updateListed && item.id === "upgrades"));
  const rows: SystemRow[] = [];
  // Coordinator decisions are readable while locked, so they are never folded into a count.
  const folded = items.filter((item) => item.card !== "coordinator");
  const folds = input.locked && folded.length > MAX_LOCKED_SYSTEM_ROWS;
  for (const item of folds ? items.filter((entry) => !folded.includes(entry)) : items) {
    rows.push({
      key: `system:${item.id}`,
      kind: isSystemHealthFault(item) ? "fault" : "decision",
      label: item.label,
      status: item.status,
      count: item.count,
      item,
      needsUnlock: input.locked && item.needsUnlock === true,
    });
  }
  if (folds) {
    const count = folded.reduce((total, item) => total + item.count, 0);
    rows.push({
      key: "system:unlock",
      kind: "unlock",
      label: `${folded.length} system items`,
      status: "Unlock to review",
      count,
      needsUnlock: true,
    });
  }
  for (const computer of input.skillReviews ?? []) {
    rows.push({
      key: `system:skills:${computer.serverId}`,
      kind: "decision",
      label: `Skills need review on ${computer.label}`,
      status: "",
      count: 1,
      needsUnlock: false,
      setting: SKILL_SELECTOR_SETTING,
    });
  }
  if (input.extras > 0) {
    rows.push({
      key: "system:more",
      kind: "more",
      label:
        input.extras === 1
          ? "1 more system check needs attention"
          : `${input.extras} more system checks need attention`,
      status: "",
      count: input.extras,
      needsUnlock: false,
    });
  }
  return rows;
}

/** A row that says something is broken, as opposed to a decision waiting for the owner. */
export function isSystemFaultRow(row: SystemRow): boolean {
  // Checks nobody here can name are faults, as the System button treated them.
  return row.kind === "fault" || row.kind === "more";
}

/**
 * What the rows add to the Questions count, and whether the count takes the warning tone. Each
 * row counts once, as each item did on the System button, so the number matches the rows shown.
 */
export function systemRowsSummary(rows: readonly SystemRow[]): { count: number; fault: boolean } {
  return { count: rows.length, fault: rows.some(isSystemFaultRow) };
}

/** The row in one line. */
export function systemRowLine(row: SystemRow): string {
  return row.status ? `${row.label}: ${row.status}` : row.label;
}
