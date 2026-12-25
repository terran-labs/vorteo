import type { AccountOrderRowStatus, AccountOrderStatus } from "@getpaseo/protocol/account-order";
import type { QuotaAccount } from "./global-quota";
import { formatShortMoment } from "./runway";

/**
 * The one line the usage panel shows about the account order while moves are on: what happens to
 * threads next. Built from the daemon's status read and the usage bars' own readings, and naming
 * only accounts that have a bar, by the bar's label. Null means nothing to say, so "Best now"
 * keeps its place.
 */
export type AccountOrderLine =
  | { kind: "idle" }
  | { kind: "move"; from: string; to: string }
  | { kind: "wait"; from: string; until: string | null; skipped: SkippedAccounts | null }
  | { kind: "soon"; account: string; at: string | null }
  | { kind: "all-out"; until: string | null }
  | { kind: "stale" };

export interface SkippedAccounts {
  names: string[];
  /** From the host's judged reading; unknown when it did not say (an older host). */
  why: "extra-usage" | "plan" | "mixed" | "unknown";
}

export function accountOrderLine(
  status: AccountOrderStatus | null,
  accounts: readonly QuotaAccount[],
): AccountOrderLine | null {
  if (!status?.enabled) return null;
  // Candidates: accounts the mover can move threads between (Claude web sign-ins today).
  const candidates = status.rows.filter((row) => row.movable);
  if (candidates.length < 2) return null;
  const bar = (row: AccountOrderRowStatus | undefined) =>
    accounts.find((account) => account.providerId === row?.providerId);
  const skippedRows = candidates.filter((row) => row.reason === "route");
  const counted = candidates.filter((row) => row.reason !== "route");

  const available = candidates.filter((row) => row.reason !== "not-ready");
  const busiest = available.reduce<AccountOrderRowStatus | null>(
    (best, row) => (row.threads > (best?.threads ?? 0) ? row : best),
    null,
  );
  if (!busiest) return { kind: "idle" };
  const from = bar(busiest)?.name;
  if (!from) return null;

  if (busiest.reason === "resets-soon")
    return { kind: "soon", account: from, at: busiest.resetsAt };
  const destination = status.rows.find((row) => row.eligible && row !== busiest);
  if (destination) {
    const to = bar(destination)?.name;
    return to ? { kind: "move", from, to } : null;
  }
  const until = earliestReturn(counted, bar);
  if (counted.length > 0 && counted.every((row) => row.reason === "out"))
    return { kind: "all-out", until };
  if (counted.some((row) => row !== busiest && row.reason === "unmeasured"))
    return { kind: "stale" };
  return { kind: "wait", from, until, skipped: skippedWithUsage(skippedRows, bar) };
}

/** The earliest time an account in the order is back: its limit's reset, else its bar's. */
function earliestReturn(
  rows: readonly AccountOrderRowStatus[],
  bar: (row: AccountOrderRowStatus) => QuotaAccount | undefined,
): string | null {
  const times = rows
    .map((row) => row.resetsAt ?? bar(row)?.resetsAt ?? null)
    .filter((iso): iso is string => iso !== null && Number.isFinite(Date.parse(iso)));
  if (times.length === 0) return null;
  return times.reduce((earliest, iso) => (Date.parse(iso) < Date.parse(earliest) ? iso : earliest));
}

/** Skipped accounts the bars show with usage left, which would otherwise read as a contradiction. */
function skippedWithUsage(
  rows: readonly AccountOrderRowStatus[],
  bar: (row: AccountOrderRowStatus) => QuotaAccount | undefined,
): SkippedAccounts | null {
  const shown = rows.flatMap((row) => {
    const account = bar(row);
    return account && (account.remaining ?? 0) > 0 ? [{ account, row }] : [];
  });
  if (shown.length === 0) return null;
  const reasons = new Set(shown.map(({ row }) => causeOf(row)));
  const why = reasons.size === 1 ? [...reasons][0]! : "mixed";
  return { names: shown.map(({ account }) => account.name), why };
}

/** One host's account-order status query. */
export function accountOrderStatusQueryKey(serverId: string | null) {
  return ["accountOrderStatus", serverId] as const;
}

/**
 * The status to show: only while the query may run and its last read succeeded, so a lost
 * host, an older host or a failed read shows no line and Best now comes back.
 */
export function currentAccountOrderStatus<T>(input: {
  enabled: boolean;
  failed: boolean;
  data: T | undefined;
}): T | null {
  return input.enabled && !input.failed ? (input.data ?? null) : null;
}

/** Every minute while moves are on (or not yet known); not at all once the host says off. */
export function accountOrderRefetchMs(last: AccountOrderStatus | undefined): number | false {
  return last?.enabled === false ? false : 60_000;
}

/** Exactly one of these sits at the top of the usage list. */
export function topOfQuotaList(
  line: AccountOrderLine | null,
  hasBestChoice: boolean,
): "order" | "best" | null {
  if (line) return "order";
  return hasBestChoice ? "best" : null;
}

/** The sentence for the line, and an optional second one about skipped accounts. */
export function accountOrderSentences(
  line: AccountOrderLine,
  now: number,
): { sentence: string; skipped: string | null } {
  const at = (iso: string | null) => formatShortMoment(iso, now);
  switch (line.kind) {
    case "idle":
      return { sentence: "Threads move in your order when an account runs out.", skipped: null };
    case "move":
      return {
        sentence: `When ${line.from} runs out, its threads move to ${line.to}.`,
        skipped: null,
      };
    case "soon": {
      const time = at(line.at);
      return {
        sentence: time
          ? `${line.account} is back at ${time}, so its threads stay on it.`
          : `${line.account} is back soon, so its threads stay on it.`,
        skipped: null,
      };
    }
    case "all-out": {
      const time = at(line.until);
      return {
        sentence: time
          ? `Every account in your order is out. Threads wait until ${time}.`
          : "Every account in your order is out. Threads wait until one has usage again.",
        skipped: null,
      };
    }
    case "stale":
      return {
        sentence: "Usage readings are out of date, so threads can't move right now.",
        skipped: null,
      };
    case "wait": {
      const time = at(line.until);
      return {
        sentence: time
          ? `When ${line.from} runs out, its threads wait until ${time}.`
          : `When ${line.from} runs out, its threads wait until an account in your order has usage again.`,
        skipped: line.skipped ? skippedSentence(line.skipped) : null,
      };
    }
  }
}

/** The cause the host found in the reading it judged; never guessed from another reading. */
function causeOf(row: AccountOrderRowStatus): "extra-usage" | "plan" | "unknown" {
  return row.routeCause === "extra-usage" || row.routeCause === "plan" ? row.routeCause : "unknown";
}

function skippedSentence({ names, why }: SkippedAccounts): string {
  if (why === "unknown")
    return names.length === 1
      ? `${names[0]} is skipped. Open to see why.`
      : `${names.length} accounts are skipped. Open to see why.`;
  if (names.length > 2 || why === "mixed")
    return `${names.length} accounts are skipped. Open to see why.`;
  const [first, second] = names;
  if (second)
    return why === "extra-usage"
      ? `${first} and ${second} are skipped while their extra usage is on.`
      : `${first} and ${second} are skipped: only Pro and Max plans take moved threads.`;
  return why === "extra-usage"
    ? `${first} is skipped while its extra usage is on.`
    : `${first} is skipped: only Pro and Max plans take moved threads.`;
}

/**
 * Why threads do not move onto one account, for Settings › Accounts while moves are on; null
 * when they can, or nothing the owner can act on applies. A setup-token sign-in is known from the
 * account itself; the others come from the daemon's status row and the account's usage reading.
 */
export function accountOrderSettingsReason(input: {
  setupToken: boolean;
  row: AccountOrderRowStatus | undefined;
}): string | null {
  if (input.setupToken)
    return "Threads don't move here until you sign in again, so Vorteo can read its usage.";
  if (input.row?.reason === "floor")
    return "Threads don't move here: it is at the floor you set, and the rest is kept for your own messages.";
  if (input.row?.reason !== "route") return null;
  const cause = causeOf(input.row);
  if (cause === "extra-usage") return "Threads don't move here while its extra usage is on.";
  if (cause === "plan")
    return "Threads don't move here: only Pro and Max plans take moved threads.";
  return null;
}

/** Moves on, but fewer than two accounts the mover can move threads between. */
export function needsSecondAccount(status: AccountOrderStatus | null, accounts: number): boolean {
  const candidates = status ? status.rows.filter((row) => row.movable).length : accounts;
  return candidates < 2;
}
