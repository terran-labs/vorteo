import type { AccountOrder } from "@getpaseo/protocol/account-order";
import type { ProviderUsageWindow } from "@getpaseo/protocol/messages";
import type { ProviderOverride } from "@getpaseo/protocol/provider-config";
import {
  ANTIGRAVITY_MIN_POLL_INTERVAL_MS,
  ANTIGRAVITY_USAGE_TIMEOUT_MS,
} from "../../../services/quota-fetcher/providers/antigravity.js";
import { HISTORY_SAMPLE_INTERVAL_MS } from "../../../services/quota-fetcher/service.js";
import { ACCOUNT_READING_MAX_AGE_MS } from "../../factory/project/account-choice.js";

const LOW_REMAINING_PCT = 1;
/**
 * How far above its floor a connection must read before a thread that left it at the floor may
 * return, so a reading that hovers around the floor never moves a thread back and forth.
 */
export const FLOOR_RETURN_MARGIN_PCT = 10;
export const NATURAL_RESET_WAIT_MS = 15 * 60_000;
const GOOGLE_READING_MAX_AGE_MS =
  ANTIGRAVITY_MIN_POLL_INTERVAL_MS + HISTORY_SAMPLE_INTERVAL_MS + ANTIGRAVITY_USAGE_TIMEOUT_MS;

/**
 * How old a last good reading may be while its provider throttles usage checks. Claude asks for
 * waits of tens of minutes; within this, room on that reading still takes a thread. A reading
 * that has since run out costs one refused turn, which records a stop and moves the thread on.
 */
export const THROTTLED_READING_MAX_AGE_MS = 30 * 60_000;

function readingMaxAgeMs(providerType: string, throttled: boolean): number {
  if (throttled) return THROTTLED_READING_MAX_AGE_MS;
  return providerType === "antigravity" ? GOOGLE_READING_MAX_AGE_MS : ACCOUNT_READING_MAX_AGE_MS;
}

export interface RowFacts {
  readonly ref: string;
  readonly providerId: string;
  readonly providerType: string;
  /** Enabled, signed in, ready and available in this environment. */
  readonly ready: boolean;
  /** Model the account is confirmed to serve exactly, including any provider aliases. */
  readonly exactModel: string | null;
  /**
   * subscription: a measured Pro or Max plan with extra usage off. manual: the reading shows
   * another plan or extra usage on. unknown: the reading does not say. Only subscription takes
   * a moved thread.
   */
  readonly route: "subscription" | "manual" | "unknown";
  /** For a manual route, what the same reading shows. */
  readonly routeCause?: "plan" | "extra-usage";
  /**
   * The subscription route rests on a Pro or Max plan whose reading does not say whether extra
   * usage is on. It takes a thread, but never replaces a reading that said it would bill.
   */
  readonly routeAssumed?: true;
  /** Freshness is checked here. Windows must already be scoped to the thread's model. */
  readonly usage: {
    readonly fetchedAt: string;
    readonly windows: readonly ProviderUsageWindow[];
    /** The last good reading, standing in while the provider throttles usage checks. */
    readonly throttled?: boolean;
  } | null;
  /** An active recorded stop or hold scoped to this thread's model. */
  readonly stop: { readonly resetsAt: string | null } | null;
  /**
   * The owner's floor for this connection: the percent left at or below which automatic work
   * stops using it. Absent: the connection is used until it is about to run out (1% left).
   */
  readonly floorPct?: number;
  /**
   * The floor is where threads move on, not a reserve: once no connection in the order has
   * room, what is left under it is used up. Only the last connection of its provider family in
   * the owner's order keeps its floor back, so this is absent there.
   */
  readonly floorYields?: true;
}

export interface ThreadAtBoundary {
  readonly providerId: string;
  readonly providerType: string;
  readonly model: string | null;
  /** Accounts the thread left automatically and when it may return to them. */
  readonly leftUntil: ReadonlyMap<string, number>;
  /**
   * The thread is on this account because the order moved it here, not because the owner chose
   * it. Such an account is judged for billing on every turn, like a destination.
   */
  readonly chosenByOrder?: boolean;
  /**
   * False for a family whose move starts a new session from a summary: such a thread moves only
   * after its provider refused it at a usage limit (a recorded stop), never early on a reading.
   * Absent means it moves at 1% left.
   */
  readonly movesBeforeRefusal?: boolean;
}

interface Binding {
  readonly windowId: string;
  readonly label: string;
  readonly remainingPct: number;
  readonly resetsAt: string | null;
}

export type Capacity =
  | { readonly kind: "unmeasured" }
  | { readonly kind: "room" }
  | {
      readonly kind: "limited";
      readonly exhausted: boolean;
      /**
       * A reading at or below the owner's floor limits the connection, and its provider has not
       * refused it: what is left is kept back from automatic work.
       */
      readonly atFloor?: true;
      /** At a floor that yields (RowFacts.floorYields): usable once nothing has room. */
      readonly spendable?: true;
      readonly binding: Binding | null;
      readonly resetAtMs: number | null;
    };

export type MoveDecision =
  | {
      readonly kind: "stay";
      readonly reason:
        | "order-off"
        | "left-out"
        | "room"
        | "unmeasured"
        | "resets-soon"
        | "no-room"
        | "not-refused";
    }
  | {
      readonly kind: "move";
      readonly fromRow: number;
      readonly toRow: number;
      readonly toProviderId: string;
      readonly model: string;
      /** billing: the order chose the current account, and its newest reading would bill per use. */
      readonly why: "below" | "out" | "billing";
      readonly binding: Binding | null;
      readonly fromResetsAt: string | null;
    }
  | {
      /** Every account in the order is out for this thread: it waits for the earliest return. */
      readonly kind: "wait";
      readonly earliestResetAt: string | null;
      /** The order chose the thread's account, and its newest reading would bill per use. */
      readonly billing?: true;
      /** For a billing wait, what that reading shows. */
      readonly cause?: "plan" | "extra-usage";
      /**
       * The thread's connection is at the owner's floor, not out, and no other account can take
       * the thread: turns Vorteo starts by itself wait; the owner's own message still goes out.
       */
      readonly floorPct?: number;
    };

interface MoveInput {
  readonly order: AccountOrder | null;
  readonly rows: readonly RowFacts[];
  readonly thread: ThreadAtBoundary;
  readonly nowMs: number;
}

/** Selects a route for an idle ordinary thread. The caller owns dispatch and account switching. */
export function decideMove({ order, rows, thread, nowMs }: MoveInput): MoveDecision {
  if (!order?.enabled) return { kind: "stay", reason: "order-off" };
  const rowByRef = new Map(rows.map((row) => [row.ref, row]));
  const ordered = order.rows.map(({ account }) => rowByRef.get(account));
  const fromRow = ordered.findIndex((row) => row?.providerId === thread.providerId);
  const here = ordered[fromRow];
  if (!here) return { kind: "stay", reason: "left-out" };
  if (here.providerType !== thread.providerType) return { kind: "stay", reason: "unmeasured" };

  // An account the order chose stays only while its newest reading still qualifies it: once it
  // shows extra usage on or another plan, the thread moves on, or waits, whatever room it has,
  // and even while the account is not ready.
  // A billing move records no quota cooldown (it may return from now on): the account it left
  // is excluded only while its readings would bill, which the destination check enforces.
  if (thread.chosenByOrder === true && here.route === "manual") {
    const next = nextDestination(ordered, thread, nowMs, Infinity);
    if ("row" in next)
      return moveTo(next, { fromRow, model: next.model, why: "billing", from: null, nowMs });
    return {
      kind: "wait",
      earliestResetAt: isoTime(next.earliestReset),
      billing: true,
      ...(here.routeCause ? { cause: here.routeCause } : {}),
    };
  }

  if (!here.ready) return { kind: "stay", reason: "unmeasured" };
  const current = capacityOf(here, nowMs);
  if (current.kind !== "limited") return { kind: "stay", reason: current.kind };
  if (waitsForRefusal(thread, here, current)) return { kind: "stay", reason: "not-refused" };
  if (current.resetAtMs !== null && current.resetAtMs - nowMs <= NATURAL_RESET_WAIT_MS)
    return { kind: "stay", reason: "resets-soon" };

  const next = nextDestination(ordered, thread, nowMs, current.resetAtMs ?? Infinity);
  if ("row" in next)
    return moveTo(next, {
      fromRow,
      model: next.model,
      why: current.exhausted ? "out" : "below",
      from: current,
      nowMs,
    });
  return (
    spendYieldingFloor({ ordered, thread, here, fromRow, current, nowMs }) ??
    withoutDestination(here, current, next.earliestReset)
  );
}

/**
 * Nothing has room. What a floor that yields held back is used now, in the owner's order: the
 * thread stays on its own connection when that is the first such one, or moves to it. Null when
 * no connection is under such a floor.
 */
function spendYieldingFloor(input: {
  ordered: readonly (RowFacts | undefined)[];
  thread: ThreadAtBoundary;
  here: RowFacts;
  fromRow: number;
  current: Extract<Capacity, { kind: "limited" }>;
  nowMs: number;
}): MoveDecision | null {
  const { ordered, thread, here, fromRow, current, nowMs } = input;
  const spend = firstSpendable(ordered, thread, nowMs);
  if (!spend || thread.model === null) return null;
  if (spend.row === here) return { kind: "stay", reason: "no-room" };
  return moveTo(spend, {
    fromRow,
    model: thread.model,
    why: current.exhausted ? "out" : "below",
    from: current,
    nowMs,
  });
}

/**
 * The first connection in the order, the thread's own included, that is under a floor that
 * yields and not out. A thread that left such a connection at its floor may come back to use it
 * up: the wait recorded when it left guards against a connection that ran out, and this reading
 * shows it has not.
 */
function firstSpendable(
  ordered: readonly (RowFacts | undefined)[],
  thread: ThreadAtBoundary,
  nowMs: number,
): { readonly row: RowFacts; readonly toRow: number } | null {
  for (const [toRow, row] of ordered.entries()) {
    if (!row) continue;
    const own = row.providerId === thread.providerId;
    if (!own && (thread.model === null || !eligibleDestination(row, thread, thread.model)))
      continue;
    const capacity = capacityOf(row, nowMs);
    if (capacity.kind === "limited" && capacity.spendable) return { row, toRow };
  }
  return null;
}

/**
 * A family whose move starts a new session waits for its provider's refusal. A floor is the
 * owner's instruction to move on a reading, in every family, so a reading at it is enough.
 */
function waitsForRefusal(
  thread: ThreadAtBoundary,
  here: RowFacts,
  current: Extract<Capacity, { kind: "limited" }>,
): boolean {
  const floorReading = here.floorPct !== undefined && current.binding !== null;
  return thread.movesBeforeRefusal === false && here.stop === null && !floorReading;
}

/** What a limited thread does when no account in the order takes it. */
function withoutDestination(
  here: RowFacts,
  current: Extract<Capacity, { kind: "limited" }>,
  earliestReset: number,
): MoveDecision {
  const earliestResetAt = isoTime(earliestReset);
  // At its floor, not out: what is left is kept back, so turns Vorteo starts wait here.
  if (current.atFloor && here.floorPct !== undefined)
    return { kind: "wait", earliestResetAt, floorPct: here.floorPct };
  if (!current.exhausted) return { kind: "stay", reason: "no-room" };
  return { kind: "wait", earliestResetAt };
}

type Destination =
  | { readonly row: RowFacts; readonly toRow: number; readonly model: string }
  | { readonly earliestReset: number };

/** The first account in the order that takes the thread now, or when the earliest one returns. */
function nextDestination(
  ordered: readonly (RowFacts | undefined)[],
  thread: ThreadAtBoundary,
  nowMs: number,
  earliest: number,
): Destination {
  const model = thread.model;
  let earliestReset = earliest;
  if (model === null) return { earliestReset };
  for (const [toRow, row] of ordered.entries()) {
    if (!row || !eligibleDestination(row, thread, model)) continue;
    const capacity = capacityOf(row, nowMs);
    const cooldown = thread.leftUntil.get(row.providerId) ?? 0;
    if (capacity.kind === "room" && cooldown <= nowMs) return { row, toRow, model };
    earliestReset = Math.min(earliestReset, nextAvailability(capacity, cooldown));
  }
  return { earliestReset };
}

function moveTo(
  destination: { readonly row: RowFacts; readonly toRow: number },
  move: {
    fromRow: number;
    model: string;
    why: "below" | "out" | "billing";
    from: Extract<Capacity, { kind: "limited" }> | null;
    nowMs: number;
  },
): MoveDecision {
  return {
    kind: "move",
    fromRow: move.fromRow,
    toRow: destination.toRow,
    toProviderId: destination.row.providerId,
    model: move.model,
    why: move.why,
    binding: move.from?.binding ?? null,
    fromResetsAt: isoTime(move.why === "billing" ? move.nowMs : (move.from?.resetAtMs ?? null)),
  };
}

export function eligibleDestination(
  row: RowFacts,
  thread: ThreadAtBoundary,
  model: string,
): boolean {
  return (
    row.ready &&
    row.providerId !== thread.providerId &&
    row.providerType === thread.providerType &&
    row.exactModel === model &&
    row.route === "subscription"
  );
}

/**
 * Windows that never limit a connection with a floor: Codex's code review allowance is no limit
 * on the thread's own turns, and used up it would otherwise hide the floor behind "out".
 */
const WINDOWS_WITHOUT_FLOOR: ReadonlySet<string> = new Set(["code_review"]);

type CapacityFacts = Pick<RowFacts, "usage" | "providerType" | "floorPct" | "floorYields" | "stop">;

/**
 * The owner's floor for a connection. The value arrives through the shared settings and is
 * checked again here; anything but a whole percent from 1 to 90 is no floor.
 */
export function floorOf(override: ProviderOverride | undefined): { floorPct?: number } {
  const floor = override?.moveOnAtPct;
  // 0 keeps nothing back, so it is no floor: the connection is used until it runs out.
  const valid = typeof floor === "number" && Number.isInteger(floor) && floor >= 1 && floor <= 90;
  return valid ? { floorPct: floor } : {};
}

/**
 * The percent left at or below which this window stops automatic work on the connection: the
 * owner's floor where one is set, otherwise the 1% every connection has. The floor is compared
 * with every window that limits the model, the five-hour one as well as the weekly one; to judge
 * the weekly window alone, return LOW_REMAINING_PCT here for every other window.
 */
function lowMark(row: CapacityFacts, _window: Binding): number {
  return Math.max(row.floorPct ?? LOW_REMAINING_PCT, LOW_REMAINING_PCT);
}

/**
 * The connection is at the owner's floor: a window the floor applies to limits it with something
 * still left, and its provider has not refused it. From the floor down to the last percent what
 * is left is kept back; at 0, or after a refusal, the connection is out as without a floor.
 */
function heldAtFloor(row: CapacityFacts, binding: Binding | null): boolean {
  if (row.floorPct === undefined || row.stop !== null || binding === null) return false;
  return binding.remainingPct > 0;
}

export function capacityOf(row: CapacityFacts, nowMs: number): Capacity {
  const windows = measuredWindows(row.usage, nowMs, row.providerType);
  const limits = windows.filter(
    (window) =>
      window.remainingPct <= lowMark(row, window) &&
      !(row.floorPct !== undefined && WINDOWS_WITHOUT_FLOOR.has(window.windowId)),
  );
  const binding = limits.reduce<Binding | null>(
    (current, window) =>
      current === null || window.remainingPct < current.remainingPct ? window : current,
    null,
  );
  const resets = limits.map(({ resetsAt }) => resetsAt);
  if (row.stop) resets.push(row.stop.resetsAt);
  if (resets.length > 0) {
    return {
      kind: "limited",
      exhausted: row.stop !== null || binding?.remainingPct === 0,
      ...(heldAtFloor(row, binding) ? { atFloor: true as const } : {}),
      ...(heldAtFloor(row, binding) && row.floorYields ? { spendable: true as const } : {}),
      binding,
      resetAtMs: latestKnownReset(resets, nowMs),
    };
  }
  const fullyMeasured = windows.length > 0 && windows.length === row.usage?.windows.length;
  return { kind: fullyMeasured ? "room" : "unmeasured" };
}

function measuredWindows(usage: RowFacts["usage"], nowMs: number, providerType: string): Binding[] {
  if (!usage) return [];
  const observedAt = Date.parse(usage.fetchedAt);
  const age = nowMs - observedAt;
  const maxAge = readingMaxAgeMs(providerType, usage.throttled === true);
  if (!Number.isFinite(age) || age < 0 || age > maxAge) return [];

  const measured: Binding[] = [];
  for (const { id, label, remainingPct, usedPct, resetsAt } of usage.windows) {
    const remaining = remainingPct ?? (usedPct === 100 ? 0 : null);
    if (remaining === null || !Number.isFinite(remaining) || remaining < 0 || remaining > 100)
      continue;
    const reset = Date.parse(resetsAt ?? "");
    // A sample taken before a reset no longer establishes either exhaustion or headroom.
    if (observedAt <= reset && reset <= nowMs) continue;
    measured.push({ windowId: id, label, remainingPct: remaining, resetsAt: resetsAt ?? null });
  }
  return measured;
}

function latestKnownReset(resets: readonly (string | null)[], nowMs: number): number | null {
  const times = resets.map((reset) => Date.parse(reset ?? ""));
  return times.every((time) => time > nowMs) ? Math.max(...times) : null;
}

function nextAvailability(capacity: Capacity, cooldown: number): number {
  if (capacity.kind === "room") return cooldown;
  if (capacity.kind === "limited" && capacity.resetAtMs !== null)
    return Math.max(capacity.resetAtMs, cooldown);
  return Infinity;
}

function isoTime(timestamp: number | null): string | null {
  return timestamp !== null && Number.isFinite(timestamp)
    ? new Date(timestamp).toISOString()
    : null;
}
