import type { UsageLimitHold } from "@getpaseo/protocol/usage-limit";
import { isQuotaExhaustionMessage } from "@/agent-stream/quota-notice";
import { getStreamItemMessageId, type StreamItem } from "@/types/stream";

/**
 * A stop at an account's usage limit shows in two places. While the thread is held, one live card
 * above the message box says which account ran out and holds every action. The conversation keeps
 * one plain line per run of stops as history. Older hosts with account switching keep a recovery action there.
 */

export type UsageLimitActionKind = "switch_account" | "dont_resume" | "resume_now";

export interface UsageLimitAction {
  kind: UsageLimitActionKind;
  /** Don't resume and Resume now need the host; Switch account opens the local account picker. */
  enabled: boolean;
}

export interface UsageLimitNotice {
  message: string;
  /** The card's buttons, in the order they appear. */
  actions: UsageLimitAction[];
}

export interface UsageLimitClock {
  now: Date;
  timeZone?: string;
  locale?: string;
}

export interface UsageLimitNoticeOptions {
  queuedCount?: number;
  /** The label of the thread's account, so the card says which account ran out. */
  account?: string;
  /** The host can move the thread to another account. */
  canSwitch?: boolean;
  /** The app can reach the host. */
  connected?: boolean;
}

function heldQueueSuffix(queuedCount: number | undefined, untilThen: boolean): string {
  if (!queuedCount || queuedCount <= 0) return "";
  const noun = queuedCount === 1 ? "1 queued message is" : `${queuedCount} queued messages are`;
  return untilThen ? ` ${noun} held until then.` : ` ${noun} held.`;
}

/** The thread is waiting at its account's usage limit; queued messages are held meanwhile. */
export function isUsageLimitHeld(hold: UsageLimitHold | undefined): boolean {
  return Boolean(hold && !hold.releasedAt);
}

/** The card above the message box while the thread waits at a usage limit, or null once it has continued. */
export function usageLimitNotice(
  hold: UsageLimitHold | undefined,
  clock: UsageLimitClock,
  options: UsageLimitNoticeOptions = {},
): UsageLimitNotice | null {
  if (!hold || !isUsageLimitHeld(hold)) return null;
  const account = options.account?.trim() || "This account";
  const connected = options.connected ?? true;
  // Don't resume only makes sense while the daemon still plans to continue the thread.
  const waiting = !hold.gaveUp && !hold.optOut;
  const actions: UsageLimitAction[] = [
    ...(options.canSwitch ? [{ kind: "switch_account" as const, enabled: true }] : []),
    ...(waiting ? [{ kind: "dont_resume" as const, enabled: connected }] : []),
    { kind: "resume_now", enabled: connected },
  ];
  if (hold.gaveUp) {
    const resumes =
      hold.attempts === 1 ? "1 automatic resume" : `${hold.attempts} automatic resumes`;
    return {
      message: `${account} reached its usage limit again after ${resumes}. Continue when you're ready.${heldQueueSuffix(
        options.queuedCount,
        false,
      )}`,
      actions,
    };
  }
  if (hold.optOut) {
    return {
      message: `${account} has reached its usage limit. Automatic resume is off for this thread.${heldQueueSuffix(
        options.queuedCount,
        false,
      )}`,
      actions,
    };
  }
  const reset = formatUsageLimitReset(hold.resetsAt, clock);
  const base = reset
    ? `${account} has reached its usage limit. This thread resumes after the limit resets at ${reset}.`
    : `${account} has reached its usage limit. This thread resumes when the account has room again.`;
  return {
    message: `${base}${heldQueueSuffix(options.queuedCount, true)}`,
    actions,
  };
}

function formatClockTime(
  time: Date,
  { timeZone, locale }: UsageLimitClock,
  includeDate: boolean,
): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    ...(includeDate ? { weekday: "short", month: "short", day: "numeric" } : {}),
    hour: "numeric",
    minute: "2-digit",
  }).format(time);
}

function isSameDay(left: Date, right: Date, timeZone: string | undefined): boolean {
  const dayKey = new Intl.DateTimeFormat("en-CA", { timeZone, dateStyle: "short" });
  return dayKey.format(left) === dayKey.format(right);
}

/** The reset time alone when it falls today, otherwise with its weekday and date. Null once passed. */
export function formatUsageLimitReset(
  iso: string | undefined,
  clock: UsageLimitClock,
): string | null {
  if (!iso) return null;
  const reset = new Date(iso);
  if (!Number.isFinite(reset.getTime()) || reset.getTime() <= clock.now.getTime()) return null;
  return formatClockTime(reset, clock, !isSameDay(reset, clock.now, clock.timeZone));
}

/** One run of stops in the conversation, drawn as one line on its first stop. */
export interface UsageLimitStopRun {
  /** Stops in the run: the first, and every resume that hit the limit again. */
  count: number;
  stopIds: readonly string[];
  firstAt: Date;
  lastAt: Date;
  /** The reader opened the line, so the rows it stands for are shown beneath it. */
  expanded?: boolean;
}

export interface UsageLimitStopFold {
  rows: StreamItem[];
  /** Each run's line, by the id of its first stop. */
  runsByHostId: ReadonlyMap<string, UsageLimitStopRun>;
  /** Rows folded into a closed line, for preserving the reading position. */
  hostIdByHiddenRowId: ReadonlyMap<string, string>;
  /** The line each folded message belongs to, open or closed, so find and the outline can open it. */
  hostIdByFoldedMessageId: ReadonlyMap<string, string>;
}

export interface UsageLimitFoldOptions {
  /** Stop IDs that keep their run open, even if an older page changes the host row. */
  expandedHostIds?: ReadonlySet<string>;
  /** False for the Full display, which shows every row as it is. */
  foldRuns?: boolean;
}

interface UsageLimitExpansion {
  hostId: string;
  run: UsageLimitStopRun;
  expanded: boolean;
}

export function updateUsageLimitExpansion(
  previous: ReadonlySet<string>,
  { hostId, run, expanded }: UsageLimitExpansion,
): ReadonlySet<string> {
  const next = new Set(previous);
  for (const id of run.stopIds) next.delete(id);
  if (expanded) next.add(hostId);
  return next;
}

/** A turn stopped at the account's usage limit. */
export function isUsageLimitStop(item: StreamItem): boolean {
  return item.kind === "assistant_message" && isQuotaExhaustionMessage(item.text);
}

// The daemon queues a continuation with its stop timestamp, attempt and agent ID.
// Queue delivery can append a retry suffix to the client message ID.
const CONTINUATION_ID =
  /^usage-limit-\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z-\d+-[^:\s]+(?::retry:[1-9]\d*)?$/;

/** The message the daemon sent to continue a thread after a usage limit, not the owner's. */
export function isUsageLimitContinuation(item: StreamItem): boolean {
  if (item.kind !== "user_message" || item.sender) return false;
  return [item.clientMessageId, item.messageId].some(
    (id) => id !== undefined && CONTINUATION_ID.test(id),
  );
}

const EMPTY_RUNS: ReadonlyMap<string, UsageLimitStopRun> = new Map();
const EMPTY_IDS: ReadonlyMap<string, string> = new Map();
const NO_EXPANDED: ReadonlySet<string> = new Set();
// A host row is revised when its run grows or opens, so its mounted line redraws.
const revisedHosts = new WeakMap<StreamItem, { key: string; row: StreamItem }>();

function unfolded(rows: StreamItem[]): UsageLimitStopFold {
  return {
    rows,
    runsByHostId: EMPTY_RUNS,
    hostIdByHiddenRowId: EMPTY_IDS,
    hostIdByFoldedMessageId: EMPTY_IDS,
  };
}

/** The index of a run's last stop: later stops count while only resume messages come between. */
function lastStopOfRun(rows: StreamItem[], first: number): number {
  let lastStop = first;
  for (let next = first + 1; next < rows.length; next += 1) {
    const row = rows[next]!;
    if (isUsageLimitStop(row)) lastStop = next;
    else if (!isUsageLimitContinuation(row)) break;
  }
  return lastStop;
}

/** The row that draws a run's line, given a new identity whenever its count or state changes. */
function lineRow(host: StreamItem, count: number, expanded: boolean): StreamItem {
  if (count <= 1) return host;
  const key = `${count}:${expanded}`;
  const revised = revisedHosts.get(host);
  const row = revised?.key === key ? revised.row : { ...host };
  revisedHosts.set(host, { key, row });
  return row;
}

/**
 * Folds each run of usage-limit stops into its first stop. A run continues across the daemon's
 * own continuation messages while each one hits the limit again; any other row ends it, so an
 * owner message, a reply or a switch marker always stays. Continuations after a run's last stop
 * stay too: they are the attempt still in progress or the one that got through. An opened line
 * keeps its rows beneath it. Returns the same rows when nothing is folded.
 */
export function foldUsageLimitStops(
  rows: StreamItem[],
  { expandedHostIds = NO_EXPANDED, foldRuns = true }: UsageLimitFoldOptions = {},
): UsageLimitStopFold {
  if (!foldRuns || !rows.some(isUsageLimitStop)) return unfolded(rows);
  const output: StreamItem[] = [];
  const runsByHostId = new Map<string, UsageLimitStopRun>();
  const hostIdByHiddenRowId = new Map<string, string>();
  const hostIdByFoldedMessageId = new Map<string, string>();
  let index = 0;
  while (index < rows.length) {
    const host = rows[index]!;
    if (!isUsageLimitStop(host)) {
      output.push(host);
      index += 1;
      continue;
    }
    const lastStop = lastStopOfRun(rows, index);
    const folded = rows.slice(index + 1, lastStop + 1);
    const stopIds = [host.id];
    for (const member of folded) {
      if (isUsageLimitStop(member)) stopIds.push(member.id);
    }
    const count = stopIds.length;
    const expanded = count > 1 && stopIds.some((id) => expandedHostIds.has(id));
    const lastAt = rows[lastStop]!.timestamp;
    runsByHostId.set(host.id, {
      count,
      stopIds,
      firstAt: host.timestamp,
      lastAt,
      ...(expanded ? { expanded } : {}),
    });
    for (const member of folded) {
      hostIdByFoldedMessageId.set(getStreamItemMessageId(member), host.id);
      if (!expanded) hostIdByHiddenRowId.set(member.id, host.id);
    }
    output.push(lineRow(host, count, expanded), ...(expanded ? folded : []));
    index = lastStop + 1;
  }
  const fold = { runsByHostId, hostIdByHiddenRowId, hostIdByFoldedMessageId };
  return output.length === rows.length && output.every((row, at) => row === rows[at])
    ? { rows, ...fold }
    : { rows: output, ...fold };
}

/** The conversation line for a run of stops: when it was hit, and how often when it repeated. */
export function usageLimitLineLabel(
  run: Pick<UsageLimitStopRun, "count" | "firstAt" | "lastAt">,
  clock: UsageLimitClock,
): string {
  const includeDate = !isSameDay(run.firstAt, clock.now, clock.timeZone);
  const first = formatClockTime(run.firstAt, clock, includeDate);
  if (run.count <= 1) return `Usage limit reached · ${first}`;
  const lastIncludesDate = !isSameDay(run.lastAt, run.firstAt, clock.timeZone);
  const last = formatClockTime(run.lastAt, clock, lastIncludesDate);
  return `Usage limit reached ${run.count} times · ${first} to ${last}`;
}
